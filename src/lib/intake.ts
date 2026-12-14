/**
 * Getting documents in. The browser uploads a file straight into the private bucket and then tells the server about
 * it; from there this module does the rest:
 *
 *   registerDocument       checks the stored file is really there (and what it really is), notices a file that has
 *                          been added before, and records the document
 *   readDocumentIntoBills  has the AI read it and turns every invoice and credit note in it into a draft bill
 *   removeDocument         takes away a document that never became a bill
 *
 * A document is read by one request at a time. The claim (uploaded or failed -> reading) is one atomic step in the
 * database, and so is the step that ends the read (reading -> read or no_bill), which is taken before any bill is
 * made: of two readers that somehow overlap, only one ever creates bills. Whatever goes wrong, the document is moved
 * on to "failed" with a sentence for staff; it is never left sitting in "reading" by an error thrown here.
 */
import Anthropic from "@anthropic-ai/sdk";
import type { Ctx } from "@/lib/app/ctx";
import type { ReadDocumentResponse, RegisterDocumentBody } from "@/lib/api/types";
import { deriveBill } from "@/lib/bills/derive";
import { Refusal } from "@/lib/bills/service";
import { matchSupplier, ownBusinessFrom, type SupplierMatch } from "@/lib/bills/supplierMatch";
import { melbourneToday } from "@/lib/dates";
import { readDocument } from "@/lib/extract";
import { storableDeep, storableText } from "@/lib/outsideText";
import { ReaderError, type ExtractedInvoice, type Extraction, type ReaderContext } from "@/lib/extract/types";
import { RepoDatabaseError, type Repo } from "@/lib/repo";
import { BUCKET, downloadDocument, sha256Hex, signedUrl } from "@/lib/storage";
import { supabaseAdmin } from "@/lib/supabase/server";
import type { DocumentRow, NewBill, NewBillLine, SupplierLineRule } from "@/lib/types";
import { MAX_FILE_BYTES, formatFileSize } from "@/lib/upload";

// ---------------------------------------------------------------------------------------------------------------------
// The stored files
// ---------------------------------------------------------------------------------------------------------------------
/** The bucket of original documents, as far as this module needs it. Tests hand in one kept in memory. */
export interface DocStore {
  /** The file's bytes. Throws when there is no such file. */
  download(path: string): Promise<Uint8Array>;
  /** A link that opens the file for `seconds` seconds. */
  signedUrl(path: string, seconds: number): Promise<string>;
  /** Deletes the file. Removing a file that is already gone is not an error. */
  remove(path: string): Promise<void>;
}

/** The real bucket, through the service-role key. Server only; the caller has already checked who is signed in. */
export function supabaseDocStore(): DocStore {
  const client = supabaseAdmin();
  return {
    download: (path) => downloadDocument(client, path),
    signedUrl: (path, seconds) => signedUrl(client, path, seconds),
    async remove(path) {
      const { error } = await client.storage.from(BUCKET).remove([path]);
      if (error) throw new Error(`Could not remove the stored file: ${error.message || "storage gave no reason"}`);
    },
  };
}

/**
 * True for a path the browser's uploader makes (lib/upload makeStoragePath): "yyyy/mm/<uuid>-<safe name>", where the
 * safe name holds letters, digits, dot, dash and underscore. Nothing else is ever read from, or removed from, the
 * bucket on a browser's say-so: no "..", no leading slash, no other folder.
 */
export function isUploadPath(path: unknown): path is string {
  if (typeof path !== "string" || path.length > 200 || path.includes("..")) return false;
  const m = /^(\d{4})\/(\d{2})\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-[A-Za-z0-9._-]{1,120}$/i.exec(path);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  return year >= 2020 && year <= 2100 && month >= 1 && month <= 12;
}

/**
 * The bills made from one document, oldest first (the order they sit in the file). The Repo has no direct question
 * for this, so the bill list is walked page by page; it is only asked on the rare paths (a file added twice, a read
 * asked for twice).
 */
export async function billIdsForDocument(repo: Repo, documentId: string): Promise<string[]> {
  const PAGE = 500;
  const wanted = documentId.toLowerCase();
  const found: string[] = [];
  for (let offset = 0; ; offset += PAGE) {
    const page = await repo.listBills({ limit: PAGE, offset });
    for (const bill of page) if (bill.document_id?.toLowerCase() === wanted) found.push(bill.id);
    if (page.length < PAGE) break;
  }
  return found.reverse(); // the list comes newest first
}

// ---------------------------------------------------------------------------------------------------------------------
// Registering an upload
// ---------------------------------------------------------------------------------------------------------------------
export type RegisterOutcome =
  | { document: DocumentRow }
  /** The same file (byte for byte) is already here, and the person has not yet said "add it again anyway". */
  | { duplicateOf: DocumentRow; billIds: string[] };

/** What the person called the file, on one line and without any folder in front of it. */
function displayName(fileName: unknown, storagePath: string): string {
  const typed = typeof fileName === "string" ? fileName : "";
  // (a control character becomes a space; half of a two-part character, which the database cannot hold, is dropped)
  const lastPart = storableText((typed.split(/[\\/]/).pop() ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ")).replace(/\s+/g, " ").trim();
  // with no usable name, the stored one: everything after "yyyy/mm/<uuid>-"
  return (lastPart || storagePath.slice(storagePath.lastIndexOf("/") + 38) || "document").slice(0, 255);
}

function contentTypeOf(claimed: unknown): string {
  const type = typeof claimed === "string" ? claimed.split(";")[0].trim().toLowerCase() : "";
  return /^[a-z0-9][a-z0-9.+-]{0,60}\/[a-z0-9][a-z0-9.+-]{0,60}$/.test(type) ? type : "application/octet-stream";
}

/**
 * POST /api/documents: records a file the browser has just uploaded. The stored file is fetched, so what is recorded
 * (size, fingerprint) is what is really there, whatever the browser claimed.
 */
export async function registerDocument(ctx: Ctx, store: DocStore, body: RegisterDocumentBody, staffId: string): Promise<RegisterOutcome> {
  const { repo } = ctx;
  const path = body.storage_path;
  if (!isUploadPath(path)) {
    throw new Refusal("The file was not stored where the app expects uploads to be, so it has not been added. Add the file again.", "invalid", "bad_path");
  }
  const fileName = displayName(body.file_name, path);

  let bytes: Uint8Array;
  try {
    bytes = await store.download(path);
  } catch (e) {
    console.error("registerDocument: the uploaded file could not be fetched from storage", e);
    throw new Refusal(`${fileName} could not be found in storage, so it has not been added. Add the file again.`, "invalid", "not_stored");
  }

  if (bytes.length === 0 || bytes.length > MAX_FILE_BYTES) {
    // nothing will ever be made from it, so it is not left behind in the bucket
    await store.remove(path).catch((e) => console.error("registerDocument: could not remove a refused upload", e));
    if (bytes.length === 0) {
      throw new Refusal(`${fileName} is empty. Check the file opens on your computer, then add it again.`, "invalid", "empty_file");
    }
    throw new Refusal(
      // a file a few bytes over would read "is 25.0 MB, and the largest ... is 25 MB"
      `${fileName} is ${formatFileSize(bytes.length) === formatFileSize(MAX_FILE_BYTES) ? "just over 25 MB" : formatFileSize(bytes.length)}, and the largest file that can be added is 25 MB. Scan it again at a lower quality, or split it into smaller files.`,
      "too_large",
      "too_large",
    );
  }

  const sha256 = sha256Hex(bytes);
  if (!body.allow_duplicate) {
    const existing = await repo.findDocumentBySha(sha256);
    if (existing) {
      // the very same upload registered twice (a retry after a lost answer): hand back what is already recorded
      if (existing.storage_path === path) return { document: existing };
      return { duplicateOf: existing, billIds: await billIdsForDocument(repo, existing.id) };
    }
  }

  let document: DocumentRow;
  try {
    document = await repo.createDocument({
      storage_path: path,
      file_name: fileName,
      content_type: contentTypeOf(body.content_type),
      size_bytes: bytes.length,
      sha256,
      source: "upload",
      source_ref: null,
      source_from: null,
      uploaded_by: staffId,
    });
  } catch (e) {
    // one stored file is one document: a second registration of the same path is refused by the database
    if (e instanceof RepoDatabaseError && e.code === "23505") {
      throw new Refusal(`${fileName} has already been added. Refresh the page to see it.`, "conflict", "already_registered");
    }
    throw e;
  }
  await repo.addEvent({ bill_id: null, document_id: document.id, actor_id: staffId, type: "uploaded", detail: fileName });
  return { document };
}

// ---------------------------------------------------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------------------------------------------------
/** How long the reader's client waits for Claude to start answering before it gives up on an attempt. */
export const READER_TIMEOUT_MS = 240_000;
/** One retry at most: a second and third would run past the life of the server function. */
export const READER_MAX_RETRIES = 1;
/**
 * How long one read may take from start to finish. The route is allowed 300 seconds; stopping here leaves time to
 * record the outcome, so a slow read ends as "failed, try again" and not as a document stuck in "reading".
 */
export const READ_BUDGET_MS = 275_000;

export interface ReadDeps {
  /** The reader to use. Tests hand in one with canned answers; left out, Claude reads the document. */
  read?: typeof readDocument;
  /** Overrides READ_BUDGET_MS (tests). */
  budgetMs?: number;
}

/** Something this module itself found wrong during a read, in words for staff. */
class ReadProblem extends Error {}

const TOOK_TOO_LONG = "The AI reader took too long to answer. Try again in a minute. If it keeps happening with this file, split it into smaller files.";
const GENERIC_FAILURE = "Something went wrong while this file was being read. Try again; if it keeps happening, let an admin know.";
const INTERRUPTED = "Reading the file was interrupted before all of its bills were made, so these were set aside. Read the file again.";

/**
 * Claude, through a client made the way lib/extract makes its own (key and address from the environment) but one
 * that does not outlive the server function: the SDK's own defaults are a ten minute wait and two retries.
 * `cancel` drops the request if it is still going when the time for the read has run out.
 */
function claudeReader(): { read: typeof readDocument; cancel: () => void } {
  const stop = new AbortController();
  const client = new Anthropic({
    timeout: READER_TIMEOUT_MS,
    maxRetries: READER_MAX_RETRIES,
    fetch: (url, init) => fetch(url, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, stop.signal]) : stop.signal }),
  });
  return { read: (input, readerCtx, deps) => readDocument(input, readerCtx, { ...deps, client }), cancel: () => stop.abort() };
}

/** `work`, or a ReadProblem once `ms` have passed. The SDK's timeout covers the wait for an answer to start, not a long answer. */
async function withinBudget<T>(work: Promise<T>, ms: number, onLate: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new ReadProblem(TOOK_TOO_LONG));
      onLate();
    }, Math.max(1, ms));
  });
  work.catch(() => {}); // if the time runs out first, the late failure of the abandoned read has nowhere to go
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

const HOW_MATCHED: Record<SupplierMatch["how"], string> = {
  abn: "Supplier matched by the ABN on the document.",
  alias: "Supplier matched by a name it has been matched to before.",
  reader: "Supplier picked from the supplier list by the reader.",
  name: "Supplier matched by its name.",
  none: "No supplier could be matched, so one has to be chosen.",
};

/** What a document that is not a bill looks like, in a few words, for the "not an invoice" list. */
function kindNote(invoices: ExtractedInvoice[]): string {
  const notes = invoices
    .filter((inv) => inv && inv.kind !== "invoice" && inv.kind !== "credit_note")
    .map((inv) => (typeof inv.kind_note === "string" && inv.kind_note.trim()) || (inv.kind === "statement" ? "Supplier statement" : "Not an invoice or credit note"));
  const distinct = Array.from(new Set(notes.map((n) => n.replace(/\s+/g, " ").trim())));
  return (distinct.join("; ") || "Nothing that looks like an invoice was found in this file").slice(0, 300);
}

function pagesWords(inv: ExtractedInvoice): string {
  const from = Number.isInteger(inv.page_from) ? inv.page_from : null;
  const to = Number.isInteger(inv.page_to) ? inv.page_to : null;
  if (from === null) return "";
  return to !== null && to !== from ? `, pages ${from} to ${to}` : `, page ${from}`;
}

/** Where the document is up to now, for a caller that did not get to read it. */
async function alreadyHandled(repo: Repo, documentId: string): Promise<ReadDocumentResponse> {
  const now = await repo.getDocument(documentId);
  if (!now) throw new Refusal("That file could not be found. It may have been removed. Refresh the page.", "not_found");
  if (now.status === "reading") {
    throw new Refusal("This file is already being read. Give it a minute: its bills will appear in the inbox when the read has finished.", "conflict", "busy");
  }
  // read or no_bill: the work is done, so the answer is what the first read produced
  return { document: now, bill_ids: now.status === "read" ? await billIdsForDocument(repo, now.id) : [] };
}

/**
 * POST /api/documents/[id]/read: has the AI read the document and makes a draft bill from every invoice and credit
 * note in it. Statements and anything else that is not a bill make nothing; a document with no bills in it becomes
 * "no_bill" with a note of what it looks like. A failed read is recorded on the document and can be tried again.
 */
export async function readDocumentIntoBills(ctx: Ctx, store: DocStore, documentId: string, staffId: string, deps: ReadDeps = {}): Promise<ReadDocumentResponse> {
  const { repo } = ctx;
  const startedAt = Date.now();

  const claimed = await repo.transitionDocument(documentId, ["uploaded", "failed"], "reading");
  if (!claimed) return alreadyHandled(repo, documentId);

  /** Which status this request holds the document in; decides how a failure is recorded. */
  let holding: "reading" | "read" = "reading";
  const createdBillIds: string[] = [];
  try {
    let bytes: Uint8Array;
    try {
      bytes = await store.download(claimed.storage_path);
    } catch (e) {
      console.error("readDocumentIntoBills: the stored file could not be fetched", e);
      throw new ReadProblem("The stored copy of this file could not be opened. Try again; if it keeps happening, remove the file and add it again.");
    }

    const [refData, settings, supplierSettings, aliases] = await Promise.all([
      repo.getRefData({ includeInactive: true }),
      repo.getSettings(),
      repo.listSupplierSettings(),
      repo.listAliases(),
    ]);
    const settingsFor = new Map(supplierSettings.map((s) => [s.supplier_list_id, s]));
    const today = melbourneToday(ctx.now());
    const own = ownBusinessFrom(ctx.env);
    const readerCtx: ReaderContext = {
      // left empty when it is not set: the reader refuses to guess who "we" are, and says so in words for staff
      businessName: own.businessName ?? "",
      businessAbn: own.businessAbn,
      suppliers: refData.suppliers
        .filter((s) => s.is_active)
        .map((s) => ({ list_id: s.list_id, name: s.name, abn: s.abn, notes: settingsFor.get(s.list_id)?.notes ?? null })),
      today,
    };

    const reader = deps.read ? { read: deps.read, cancel: () => {} } : claudeReader();
    const budget = (deps.budgetMs ?? READ_BUDGET_MS) - (Date.now() - startedAt);
    // What the reader hands back is text lifted from somebody else's document. A scan's text layer can hold a stray
    // U+0000 or half of a two-part character, which the database refuses to store; they are taken out here, once,
    // so that neither can be the reason a document cannot be read or its bill cannot be saved (see lib/outsideText).
    const extraction: Extraction = storableDeep(
      await withinBudget(reader.read({ bytes, contentType: claimed.content_type, fileName: claimed.file_name }, readerCtx), budget, reader.cancel),
    );
    const invoices = Array.isArray(extraction?.invoices) ? extraction.invoices : [];

    // Every bill is worked out before any is saved, so a reading that cannot be turned into bills saves nothing.
    const rulesFor = new Map<string, SupplierLineRule[]>();
    const drafts: Array<{ bill: NewBill; lines: NewBillLine[]; detail: string }> = [];
    for (const inv of invoices) {
      if (!inv || (inv.kind !== "invoice" && inv.kind !== "credit_note")) continue;
      // (the business's own name and ABN go in, so that it is never picked as the supplier of its own bill)
      const match = matchSupplier(inv, refData.suppliers, aliases, own);
      const supplierListId = match.listId;
      if (supplierListId && !rulesFor.has(supplierListId)) rulesFor.set(supplierListId, await repo.listLineRules(supplierListId));
      const draft = deriveBill(inv, {
        documentId: claimed.id,
        createdBy: staffId,
        supplierListId,
        refData,
        settings,
        supplierSettings: supplierListId ? (settingsFor.get(supplierListId) ?? null) : null,
        rules: supplierListId ? (rulesFor.get(supplierListId) ?? []) : [],
        today,
      });
      drafts.push({ ...draft, detail: `Read from ${claimed.file_name}${pagesWords(inv)}. ${HOW_MATCHED[match.how]}` });
    }

    const readAt = ctx.now().toISOString();
    const model = typeof extraction?.model === "string" && extraction.model ? extraction.model : "the AI reader";

    if (drafts.length === 0) {
      const note = kindNote(invoices);
      const document = await repo.transitionDocument(claimed.id, ["reading"], "no_bill", { error: null, kind_note: note, read_at: readAt });
      if (!document) return alreadyHandled(repo, claimed.id);
      await repo.addEvent({ bill_id: null, document_id: claimed.id, actor_id: staffId, type: "no_bill", detail: `Read by ${model}: ${note}.` });
      return { document, bill_ids: [] };
    }

    // Ending the read is the claim on making the bills: whoever moves the document out of "reading" makes them.
    if (!(await repo.transitionDocument(claimed.id, ["reading"], "read", { error: null }))) return alreadyHandled(repo, claimed.id);
    holding = "read";
    for (const draft of drafts) {
      const bill = await repo.createBill(draft.bill, draft.lines);
      createdBillIds.push(bill.id);
      await repo.addEvent({ bill_id: bill.id, document_id: claimed.id, actor_id: staffId, type: "read", detail: draft.detail });
    }
    const document = await repo.updateDocument(claimed.id, { error: null, kind_note: null, read_at: readAt });
    const skipped = invoices.length - drafts.length;
    await repo.addEvent({
      bill_id: null,
      document_id: claimed.id,
      actor_id: staffId,
      type: "read",
      detail: `Read by ${model}: ${drafts.length === 1 ? "1 bill" : `${drafts.length} bills`} made${skipped > 0 ? `; also in the file and not a bill: ${kindNote(invoices)}` : ""}.`,
    });
    return { document, bill_ids: createdBillIds };
  } catch (e) {
    const message = storableText(e instanceof ReaderError ? e.userMessage : e instanceof ReadProblem ? e.message : GENERIC_FAILURE);
    if (!(e instanceof ReaderError) && !(e instanceof ReadProblem)) console.error("readDocumentIntoBills: the read failed", e);

    // Bills made before the failure are set aside, so reading the file again cannot double them up.
    for (const billId of createdBillIds) {
      try {
        await repo.transitionBill(billId, ["needs_review"], "discarded", { discard_reason: INTERRUPTED });
        await repo.addEvent({ bill_id: billId, document_id: claimed.id, actor_id: null, type: "discarded", detail: INTERRUPTED });
      } catch (undo) {
        console.error("readDocumentIntoBills: could not set aside a bill made before the read failed", undo);
      }
    }

    let document: DocumentRow | null;
    if (holding === "reading") {
      // only if it is still ours: a read that was given up on and started again belongs to the newer request
      // the reason goes on in the same step, so the file is never "could not be read" without it
      document = (await repo.transitionDocument(claimed.id, ["reading"], "failed", { error: message })) ?? (await repo.getDocument(claimed.id));
    } else {
      document = await repo.updateDocument(claimed.id, { status: "failed", error: message });
    }
    if (!document) throw new Refusal("That file could not be found. It may have been removed. Refresh the page.", "not_found");
    await repo
      .addEvent({ bill_id: null, document_id: claimed.id, actor_id: staffId, type: "read_failed", detail: message })
      .catch((log) => console.error("readDocumentIntoBills: could not record the failed read in the history", log));
    return { document, bill_ids: [] };
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Removing a document that never became a bill
// ---------------------------------------------------------------------------------------------------------------------
/**
 * The two things removing a document needs that the Repo does not offer. The route builds them on the service-role
 * client; tests build them on the in-memory Repo's state.
 */
export interface DocumentRows {
  /** How many bills, in any status (discarded ones too), were made from this document. */
  countBills(documentId: string): Promise<number>;
  /** Deletes the document's own history entries and then its row. */
  deleteRow(documentId: string): Promise<void>;
}

/**
 * DELETE /api/documents/[id]: removes a file no bill was made from (a failed read, a statement, a file added by
 * mistake). The stored file goes first, then the row: if the second step fails the row is still listed and "Remove"
 * can simply be pressed again. A document that has a bill, even a discarded one, stays as that bill's record.
 */
export async function removeDocument(ctx: Ctx, store: DocStore, rows: DocumentRows, documentId: string, staffId: string): Promise<void> {
  const { repo } = ctx;
  const document = await repo.getDocument(documentId);
  if (!document) throw new Refusal("That file could not be found. It may already have been removed.", "not_found");
  if (document.status === "reading") {
    throw new Refusal("This file is being read right now. Wait for the read to finish, then remove it.", "conflict", "busy");
  }
  if ((await rows.countBills(document.id)) > 0) {
    throw new Refusal("A bill was made from this file, so the file cannot be removed: it is that bill's record. Discard the bill instead.", "conflict", "has_bills");
  }
  await store.remove(document.storage_path);
  await rows.deleteRow(document.id);
  await repo.addEvent({ bill_id: null, document_id: null, actor_id: staffId, type: "document_removed", detail: `${document.file_name} was removed. No bill had been made from it.` });
}
