/**
 * The files a person has added in this browser tab, and where each one is up to: uploading, waiting to be read,
 * being read, ready to check, not an invoice, or failed.
 *
 * The list lives here, outside React, on purpose. Reading a document can take a minute or two, and people do not
 * wait on the inbox while it happens: they open the first bill and start checking. Because the queue is not tied to
 * the inbox being on screen, uploads and reads carry on while the person works elsewhere in the app, and the list is
 * still there when they come back. A full page reload (or closing the tab) does drop it; the browser asks first while
 * a file is still uploading or waiting, and anything already stored shows under "Files that need attention".
 *
 * For each file, in order: describeRejection, prepareImage, upload to the private bucket, POST /api/documents,
 * POST /api/documents/[id]/read. Three uploads and three reads run at a time; the rest wait their turn.
 *
 *   const uploads = useUploads();                       // components/inbox/UploadList draws them
 *   addFiles(files);                                    // from a drop or the file picker
 *   onUploadsSettled(() => router.refresh());           // a file finished: the lists on the page are out of date
 */
import { useSyncExternalStore } from "react";
import { api, apiErrorMessage, hasApiCode } from "@/lib/api/client";
import type { DuplicateFileError, ReadDocumentResponse, RegisterDocumentBody, RegisterDocumentResponse } from "@/lib/api/types";
import { DOCUMENT_STATUS } from "@/lib/status";
import { supabaseBrowser } from "@/lib/supabase/client";
import type { DocumentRow } from "@/lib/types";
import { STORAGE_BUCKET, contentTypeFor, describeRejection, makeStoragePath, prepareImage } from "@/lib/upload";

export type UploadStage =
  | "rejected" // turned away before anything was uploaded; `detail` says why
  | "uploading" // being made smaller, uploaded and registered
  | "duplicate" // the same file is already here; waiting for the person to choose
  | "queued" // stored, waiting for a free reading slot
  | "reading" // the AI is reading it now
  | "ready" // read; `billIds` are the bills made from it
  | "no_bill" // read, but it is not an invoice; `detail` is what it looks like
  | "failed"; // something went wrong at `failedStep`; `detail` says what

export interface UploadItem {
  key: string;
  fileName: string;
  sizeBytes: number;
  stage: UploadStage;
  /** A complete sentence for rejected and failed; the kind note for no_bill; otherwise null. */
  detail: string | null;
  /** Where a failed file stopped, which decides what "Try again" does. */
  failedStep: "upload" | "register" | "read" | null;
  /** Set once the file is registered: from then on the server knows about it too. */
  documentId: string | null;
  billIds: string[];
  duplicate: { document: DocumentRow; billIds: string[] } | null;
}

/** How many files are uploaded at once, and how many are read at once. */
const MAX_UPLOADS = 3;
const MAX_READS = 3;

const NETWORK_MESSAGE = "Could not reach the server. Check the internet connection and try again.";
const UPLOAD_MESSAGE = "The file could not be uploaded. Try again, and if it keeps happening let an admin know.";
const REGISTER_MESSAGE = "The file was uploaded but could not be added to the inbox. Try again.";
const READ_MESSAGE = "The file could not be read this time. Try again.";

/** What the queue needs to carry a file through, kept out of the list React draws. */
interface Work {
  file: File | null; // dropped once the bytes are in storage
  stored: { path: string; fileName: string; contentType: string; sizeBytes: number } | null;
}

const EMPTY: readonly UploadItem[] = [];
let items: readonly UploadItem[] = EMPTY;
const work = new Map<string, Work>();
const listeners = new Set<() => void>();
const settledListeners = new Set<() => void>();
let unseenChanges = false;
let seq = 0;
let guarding = false;

// --- the list ------------------------------------------------------------------------------------------------------------

function publish(next: readonly UploadItem[]) {
  items = next;
  guardAgainstLeaving();
  listeners.forEach((l) => l());
}

function find(key: string): UploadItem | undefined {
  return items.find((i) => i.key === key);
}

function patch(key: string, change: Partial<UploadItem>) {
  if (!find(key)) return;
  publish(items.map((i) => (i.key === key ? { ...i, ...change } : i)));
}

function fail(key: string, step: NonNullable<UploadItem["failedStep"]>, detail: string) {
  patch(key, { stage: "failed", failedStep: step, detail });
}

export function isActive(stage: UploadStage): boolean {
  return stage === "uploading" || stage === "queued" || stage === "reading";
}

/** A row that needs nothing more from the person here: it can be cleared away without losing anything. */
function isCleared(item: UploadItem): boolean {
  return item.stage === "ready" || item.stage === "no_bill" || item.stage === "rejected" || (item.stage === "failed" && item.failedStep === "read");
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
const snapshot = () => items;
const serverSnapshot = () => EMPTY;

/** This browser tab's files, oldest first. Redraws when any of them moves on. */
export function useUploads(): readonly UploadItem[] {
  return useSyncExternalStore(subscribe, snapshot, serverSnapshot);
}

/**
 * Runs `listener` each time a file finishes being read (whatever the outcome), which is when the bills and files
 * listed on the page are out of date. Returns the clean-up.
 */
export function onUploadsSettled(listener: () => void): () => void {
  settledListeners.add(listener);
  return () => settledListeners.delete(listener);
}

/** True (once) when a file finished while nothing was listening: the inbox was not on screen at the time. */
export function takeUnseenUploadChanges(): boolean {
  const had = unseenChanges;
  unseenChanges = false;
  return had;
}

function settled() {
  if (settledListeners.size === 0) unseenChanges = true;
  else settledListeners.forEach((l) => l());
}

// --- leaving the page ---------------------------------------------------------------------------------------------------

function beforeUnload(e: BeforeUnloadEvent) {
  e.preventDefault();
  e.returnValue = ""; // older browsers need this before they will ask
}

/** While a file is still uploading or waiting to be read, closing the tab would strand it: have the browser ask first. */
function guardAgainstLeaving() {
  if (typeof window === "undefined") return;
  const needed = items.some((i) => i.stage === "uploading" || i.stage === "queued");
  if (needed === guarding) return;
  guarding = needed;
  if (needed) window.addEventListener("beforeunload", beforeUnload);
  else window.removeEventListener("beforeunload", beforeUnload);
}

// --- doing the work -----------------------------------------------------------------------------------------------------

/** Lets `max` jobs run at once; the rest wait in the order they arrived. A finished job hands its place straight on. */
function createLimiter(max: number) {
  let running = 0;
  const waiting: Array<() => void> = [];
  return async function run<T>(job: () => Promise<T>): Promise<T> {
    if (running >= max) await new Promise<void>((resolve) => waiting.push(resolve));
    else running += 1;
    try {
      return await job();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running -= 1;
    }
  };
}

const uploadSlot = createLimiter(MAX_UPLOADS);
const readSlot = createLimiter(MAX_READS);

class UploadFailed extends Error {}

/** Storage answers in its own words ("new row violates row-level security policy"); staff get a plain sentence. */
function storageMessage(error: unknown): string {
  const e = (typeof error === "object" && error !== null ? error : {}) as { message?: unknown; status?: unknown; statusCode?: unknown; name?: unknown };
  const status = Number(e.status ?? e.statusCode);
  const text = typeof e.message === "string" ? e.message.toLowerCase() : "";
  if (status === 401 || status === 403 || text.includes("row-level security") || text.includes("jwt") || text.includes("unauthorized")) {
    return "The file could not be uploaded because your sign-in has run out. Refresh the page, sign in again, then add the file again.";
  }
  if (status === 413 || text.includes("maximum allowed size") || text.includes("too large")) {
    return "The file is too large to store. Scan it again at a lower quality, or split it into smaller files.";
  }
  if (e.name === "StorageUnknownError" || text.includes("failed to fetch") || text.includes("network") || text.includes("load failed")) return NETWORK_MESSAGE;
  return UPLOAD_MESSAGE;
}

async function upload(key: string): Promise<void> {
  const w = work.get(key);
  if (!w?.file) return;
  const file = w.file;
  patch(key, { stage: "uploading", detail: null, failedStep: null });
  try {
    await uploadSlot(async () => {
      const ready = await prepareImage(file);
      const path = makeStoragePath(ready, new Date());
      const contentType = contentTypeFor(ready);
      const { error } = await supabaseBrowser().storage.from(STORAGE_BUCKET).upload(path, ready, { contentType, upsert: false });
      if (error) throw new UploadFailed(storageMessage(error));
      // the prepared file's own name, size and type: they are the ones that match the bytes in storage
      w.stored = { path, fileName: ready.name, contentType, sizeBytes: ready.size };
    });
  } catch (e) {
    fail(key, "upload", e instanceof UploadFailed ? e.message : e instanceof TypeError ? NETWORK_MESSAGE : UPLOAD_MESSAGE);
    return;
  }
  w.file = null;
  await register(key, false);
}

async function register(key: string, allowDuplicate: boolean): Promise<void> {
  const w = work.get(key);
  if (!w?.stored) return;
  patch(key, { stage: "uploading", detail: null, failedStep: null, duplicate: null });
  let document: DocumentRow;
  try {
    const body: RegisterDocumentBody = {
      storage_path: w.stored.path,
      file_name: w.stored.fileName,
      content_type: w.stored.contentType,
      size_bytes: w.stored.sizeBytes,
      ...(allowDuplicate ? { allow_duplicate: true } : {}),
    };
    const answer = await api<RegisterDocumentResponse>("/api/documents", { body });
    document = answer.document;
  } catch (e) {
    if (hasApiCode(e, "duplicate_file")) {
      const dup = e.body as Partial<DuplicateFileError> | null;
      if (dup?.duplicate_of) {
        patch(key, { stage: "duplicate", duplicate: { document: dup.duplicate_of, billIds: Array.isArray(dup.bill_ids) ? dup.bill_ids : [] } });
        return;
      }
    }
    fail(key, "register", apiErrorMessage(e, REGISTER_MESSAGE));
    return;
  }
  if (!document?.id) {
    fail(key, "register", REGISTER_MESSAGE);
    return;
  }
  patch(key, { documentId: document.id });
  await read(key);
}

async function read(key: string): Promise<void> {
  const documentId = find(key)?.documentId;
  if (!documentId) return;
  patch(key, { stage: "queued", detail: null, failedStep: null, billIds: [] });
  await readSlot(async () => {
    if (!find(key)) return;
    patch(key, { stage: "reading" });
    try {
      const answer = await api<ReadDocumentResponse>(`/api/documents/${encodeURIComponent(documentId)}/read`, { method: "POST" });
      const billIds = Array.isArray(answer?.bill_ids) ? answer.bill_ids : [];
      const status = answer?.document?.status;
      if (status === "no_bill") patch(key, { stage: "no_bill", detail: answer.document.kind_note?.trim() || null });
      else if (status === "failed") fail(key, "read", answer.document.error?.trim() || DOCUMENT_STATUS.failed.explanation);
      else if (billIds.length > 0) patch(key, { stage: "ready", billIds });
      else fail(key, "read", READ_MESSAGE);
    } catch (e) {
      fail(key, "read", apiErrorMessage(e, READ_MESSAGE));
    }
  });
  settled();
}

// --- what the screen can ask for -----------------------------------------------------------------------------------------

/** Takes files from a drop or the file picker. Each one is checked first; a file that cannot be read is listed with the reason. */
export function addFiles(files: Iterable<File>): void {
  const added: UploadItem[] = [];
  for (const file of files) {
    const key = `u${++seq}`;
    const reason = describeRejection(file);
    added.push({
      key,
      fileName: file.name || "Unnamed file",
      sizeBytes: file.size,
      stage: reason ? "rejected" : "uploading",
      detail: reason,
      failedStep: null,
      documentId: null,
      billIds: [],
      duplicate: null,
    });
    if (!reason) work.set(key, { file, stored: null });
  }
  if (added.length === 0) return;
  publish([...items, ...added]);
  for (const item of added) if (item.stage === "uploading") void upload(item.key);
}

/** "Try again" on a failed file: picks up from the step that failed, so a stored file is not uploaded twice. */
export function retryUpload(key: string): void {
  const item = find(key);
  if (!item || item.stage !== "failed") return;
  if (item.failedStep === "read") void read(key);
  else if (item.failedStep === "register") void register(key, false);
  else void upload(key);
}

/** "Add it again anyway" on a file that is already here. */
export function addDuplicateAnyway(key: string): void {
  if (find(key)?.stage === "duplicate") void register(key, true);
}

/** Takes a row off the list. Rows still in progress stay. */
export function dismissUpload(key: string): void {
  const item = find(key);
  if (!item || isActive(item.stage)) return;
  work.delete(key);
  publish(items.filter((i) => i.key !== key));
}

/** Takes away every row that needs nothing more from the person. */
export function clearFinishedUploads(): void {
  const gone = items.filter(isCleared);
  if (gone.length === 0) return;
  for (const item of gone) work.delete(item.key);
  publish(items.filter((i) => !isCleared(i)));
}

export function hasFinishedUploads(list: readonly UploadItem[]): boolean {
  return list.some(isCleared);
}

/**
 * Reads a document that is already stored ("Try again" or "Read it now" under Files that need attention). It joins
 * the same queue, so it shows its progress in the same list and counts towards the three reads at a time.
 */
export function readStoredDocument(document: Pick<DocumentRow, "id" | "file_name" | "size_bytes">): void {
  const existing = items.find((i) => i.documentId === document.id);
  if (existing) {
    if (!isActive(existing.stage)) void read(existing.key);
    return;
  }
  const key = `u${++seq}`;
  work.set(key, { file: null, stored: null });
  publish([
    ...items,
    { key, fileName: document.file_name, sizeBytes: document.size_bytes, stage: "queued", detail: null, failedStep: null, documentId: document.id, billIds: [], duplicate: null },
  ]);
  void read(key);
}
