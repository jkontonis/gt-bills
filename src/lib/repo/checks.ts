/**
 * What may be stored, checked in one place before either implementation of the Repo writes anything.
 *
 * Why this exists when the database has its own constraints (supabase/schema.sql):
 *   * Some mistakes never reach a constraint. JSON turns NaN into null, so an amount that went wrong in arithmetic
 *     would be stored as "no amount"; Postgres reads the date 01/02/2026 the American way. Those are refused here.
 *   * Some things Postgres cannot store at all: the character U+0000 (it can turn up in text taken out of a
 *     document, or as padding after an answer from Reckon) and half of a two-part character such as half an emoji.
 *     The database would refuse them with a message that names no field; here they are refused first, by name.
 *     Nothing is ever taken out of the text quietly: what is stored is what the caller handed over, or nothing.
 *     A caller that wants such text stored must clean it itself, knowingly.
 *   * The in-memory Repo has no database behind it, and must refuse the same things the real one does. Both call
 *     the same functions, so they refuse the same input with the same words.
 * The value lists below mirror the check constraints in schema.sql. Keep the two in step.
 *
 * Every function returns a clean copy holding only the columns it knows, so a stray key on the caller's object is
 * never written. Messages name the field, never its contents (a field may hold a secret).
 */
import type {
  AppSettings,
  AttemptOutcome,
  Bill,
  BillDocType,
  BillStatus,
  DocumentRow,
  LineMode,
  LineTarget,
  NewBill,
  NewBillLine,
  PostAttempt,
  ReckonAccount,
  ReckonClass,
  ReckonConnection,
  ReckonDuplicate,
  ReckonItem,
  ReckonLogEntry,
  ReckonSupplier,
  ReckonTaxCode,
  SupplierAlias,
  SupplierLineRule,
  SupplierSettings,
} from "@/lib/types";
import { RepoInputError } from "./errors";
import type { BillFilter, BillPatch, BillSystemPatch, NewDocument } from "./types";

// ---------------------------------------------------------------------------------------------------------------------
// The value lists (the check constraints in schema.sql)
// ---------------------------------------------------------------------------------------------------------------------
export const BILL_STATUSES: readonly BillStatus[] = ["needs_review", "approved", "posting", "posted", "post_failed", "post_unknown", "discarded"];
/** The statuses in which save_bill accepts a reviewer's edits. */
export const SAVEABLE_STATUSES: readonly BillStatus[] = ["needs_review", "approved", "post_failed"];
export const DOC_TYPES: readonly BillDocType[] = ["bill", "credit"];
export const LINE_MODES: readonly LineMode[] = ["summary", "lines"];
export const CONFIDENCES: readonly NonNullable<Bill["confidence"]>[] = ["high", "medium", "low"];
export const LINE_TARGETS: readonly LineTarget[] = ["account", "item"];
export const DOCUMENT_STATUSES: readonly DocumentRow["status"][] = ["uploaded", "reading", "read", "no_bill", "failed"];
export const DOCUMENT_SOURCES: readonly DocumentRow["source"][] = ["upload", "email"];
export const ATTEMPT_OUTCOMES: readonly AttemptOutcome[] = ["sending", "pending", "succeeded", "failed", "unknown"];
export const LOG_PURPOSES: readonly ReckonLogEntry["purpose"][] = ["post", "duplicate_check", "reconcile", "sync", "test", "poll"];
export const AMOUNTS_MODES: readonly AppSettings["amounts_mode"][] = ["net", "gross"];
export const PENDING_PURPOSES: readonly NonNullable<ReckonConnection["pending_request_purpose"]>[] = ["sync", "duplicate_check", "test", "reconcile"];

/** What an encrypted secret looks like (lib/crypto writes "v1.<iv>.<tag>.<ciphertext>"); the database insists on it too. */
const ENCRYPTED = /^v[0-9]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INT4_MAX = 2147483647;

// ---------------------------------------------------------------------------------------------------------------------
// Small pieces
// ---------------------------------------------------------------------------------------------------------------------
function bad(message: string): never {
  throw new RepoInputError(message);
}

/** True for an id as the database writes one. Anything else cannot be the id of a row. */
export function isUuid(v: unknown): v is string {
  return typeof v === "string" && UUID.test(v);
}

function record(v: unknown, name: string): Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) bad(`${name} must be an object.`);
  return v as Record<string, unknown>;
}

/**
 * What Postgres cannot hold in a text or JSON column: "nul" for the character U+0000, "half" for one half of a
 * surrogate pair on its own (JSON cannot carry it). Null when the text is fine.
 */
function unstorable(s: string): "nul" | "half" | null {
  // Ordinary text has neither a NUL nor any surrogate: one quick look settles it without walking the string.
  if (!/[\u0000\ud800-\udfff]/.test(s)) return null;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0) return "nul";
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1; // a whole pair (an emoji, say): fine
      else return "half";
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return "half";
    }
  }
  return null;
}

/**
 * True for text the database could hold. Text that fails this can never have been stored, so as a key or a search
 * text it matches no row: reads answer "nothing there" for it without asking the database.
 */
export function isStorableText(v: unknown): v is string {
  return typeof v === "string" && unstorable(v) === null;
}

/** Refuses text the database cannot store, naming the field and never quoting it. */
function storable(v: string, name: string): string {
  const why = unstorable(v);
  if (why === "nul") bad(`${name} contains a NUL character (U+0000), which the database cannot store. Take it out before saving.`);
  if (why === "half") {
    bad(`${name} contains half of a two-part character (an unpaired surrogate), which the database cannot store. Take it out before saving.`);
  }
  return v;
}

function text(v: unknown, name: string): string {
  if (typeof v !== "string") bad(`${name} must be text.`);
  return storable(v, name);
}

function filledText(v: unknown, name: string): string {
  if (typeof v !== "string" || v === "") bad(`${name} must be text and cannot be empty.`);
  return storable(v, name);
}

function optText(v: unknown, name: string): string | null {
  return v === null || v === undefined ? null : text(v, name);
}

/** An id that points at another row. Stored in lower case, as the database writes it. */
function id(v: unknown, name: string): string {
  if (!isUuid(v)) bad(`${name} must be an id (a UUID).`);
  return v.toLowerCase();
}

function optId(v: unknown, name: string): string | null {
  return v === null || v === undefined ? null : id(v, name);
}

function oneOf<T extends string>(v: unknown, allowed: readonly T[], name: string): T {
  if (typeof v !== "string" || !(allowed as readonly string[]).includes(v)) {
    bad(`${name} must be one of: ${allowed.join(", ")}.`);
  }
  return v as T;
}

function optOneOf<T extends string>(v: unknown, allowed: readonly T[], name: string): T | null {
  return v === null || v === undefined ? null : oneOf(v, allowed, name);
}

function flag(v: unknown, name: string): boolean {
  if (typeof v !== "boolean") bad(`${name} must be true or false.`);
  return v;
}

/** A whole number that fits a Postgres integer column. */
function int(v: unknown, name: string, min = -INT4_MAX - 1): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > INT4_MAX) {
    bad(`${name} must be a whole number${min === 0 ? " of zero or more" : min === 1 ? " of one or more" : ""}.`);
  }
  return v;
}

function optInt(v: unknown, name: string, min?: number): number | null {
  return v === null || v === undefined ? null : int(v, name, min);
}

/** Money: whole cents. Never a fraction, never NaN (which JSON would quietly turn into "no amount"). */
function cents(v: unknown, name: string): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v)) bad(`${name} must be a whole number of cents.`);
  return v;
}

function optCents(v: unknown, name: string): number | null {
  return v === null || v === undefined ? null : cents(v, name);
}

function optNumber(v: unknown, name: string): number | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== "number" || !Number.isFinite(v)) bad(`${name} must be a number.`);
  return v;
}

/** True when the calendar has this day (30 February does not exist; nor does anything in the year 0000). */
function dayExists(year: number, month: number, day: number): boolean {
  const d = new Date(Date.UTC(2000, month - 1, day));
  d.setUTCFullYear(year);
  return year >= 1 && d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

/** yyyy-mm-dd and a day that exists. Anything else is refused, so Postgres never gets to guess at 01/02/2026. */
function optIsoDate(v: unknown, name: string): string | null {
  if (v === null || v === undefined) return null;
  const m = typeof v === "string" ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(v) : null;
  if (!m) bad(`${name} must be a date written yyyy-mm-dd.`);
  if (!dayExists(Number(m[1]), Number(m[2]), Number(m[3]))) bad(`${name} is not a day that exists.`);
  return v as string;
}

/** A date that has to be given: yyyy-mm-dd and a day that exists. */
export function checkedIsoDate(v: unknown, name: string): string {
  const date = optIsoDate(v, name);
  if (date === null) bad(`${name} must be a date written yyyy-mm-dd.`);
  return date;
}

const TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-](\d{2})(?::?\d{2})?)$/;
/** Postgres takes a time zone offset of up to 15:59 either side of UTC (no clock on Earth is further out than 14:00). */
const MAX_OFFSET_HOURS = 15;

/**
 * An ISO timestamp that says which time zone it is in (ends in Z or an offset). One without a zone would mean
 * different moments to the database and to JavaScript, so it is refused.
 *
 * So is one that only JavaScript or only the database would take, because then a test on the in-memory Repo would
 * pass where the real one fails: JavaScript reads 30 February as 2 March and accepts an offset of +23:00; the
 * database refuses both.
 */
function optTimestamp(v: unknown, name: string): string | null {
  if (v === null || v === undefined) return null;
  const m = typeof v === "string" ? TIMESTAMP.exec(v) : null;
  if (!m || Number.isNaN(Date.parse(v as string))) {
    bad(`${name} must be an ISO timestamp with a time zone, like 2026-12-14T02:00:00Z.`);
  }
  if (!dayExists(Number(m[1]), Number(m[2]), Number(m[3]))) bad(`${name} is not a day that exists.`);
  if (m[4] !== undefined && Number(m[4]) > MAX_OFFSET_HOURS) bad(`${name} has a time zone offset further from UTC than the database accepts.`);
  return v as string;
}

/** A timestamp that has to be given, held to the same rules as optTimestamp. */
export function checkedTimestamp(v: unknown, name: string): string {
  const at = optTimestamp(v, name);
  if (at === null) bad(`${name} must be an ISO timestamp with a time zone, like 2026-12-14T02:00:00Z.`);
  return at;
}

function textList(v: unknown, name: string): string[] {
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) bad(`${name} must be a list of text.`);
  return (v as string[]).map((x) => storable(x, name));
}

/**
 * A value on its way into a jsonb column: what JSON makes of it, or null. Refuses what JSON cannot hold, and text
 * anywhere inside it (a value or a key, however deep) that the database cannot store.
 */
function jsonValue(v: unknown, name: string): unknown {
  if (v === null || v === undefined) return null;
  let written: string | undefined;
  try {
    written = JSON.stringify(v);
  } catch {
    bad(`${name} cannot be stored as JSON.`);
  }
  if (written === undefined) return null;
  const clean: unknown = JSON.parse(written);
  // (a list of what is still to be looked at, not a function calling itself, so depth is never a problem)
  const todo: unknown[] = [clean];
  while (todo.length > 0) {
    const part = todo.pop();
    if (typeof part === "string") storable(part, name);
    else if (Array.isArray(part)) todo.push(...part);
    else if (part !== null && typeof part === "object") {
      for (const [key, value] of Object.entries(part)) {
        storable(key, name);
        todo.push(value);
      }
    }
  }
  return clean;
}

/** A secret column: empty, or something lib/crypto's encryptSecret wrote. The value itself is never quoted. */
function optSecret(v: unknown, name: string): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== "string" || !ENCRYPTED.test(v)) {
    bad(`${name} must be encrypted with encryptSecret before it is stored (or null to clear it).`);
  }
  return v;
}

/** Copies the checked value for each key of `spec` that is present (and not undefined) in the patch. */
function patchOf<T>(patch: unknown, name: string, spec: { [K in keyof T]-?: (v: unknown, name: string) => T[K] }): Partial<T> {
  const given = record(patch ?? {}, name);
  const out: Partial<T> = {};
  for (const key of Object.keys(spec) as (keyof T & string)[]) {
    if (given[key] !== undefined) out[key] = spec[key](given[key], `${name}.${key}`);
  }
  return out;
}

const required =
  <T extends string>(allowed: readonly T[]) =>
  (v: unknown, name: string) =>
    oneOf(v, allowed, name);
const optional =
  <T extends string>(allowed: readonly T[]) =>
  (v: unknown, name: string) =>
    optOneOf(v, allowed, name);
const wholeFrom = (min: number) => (v: unknown, name: string) => int(v, name, min);
/** A yes or no that may also be unknown (null). */
function optFlag(v: unknown, name: string): boolean | null {
  if (v === null) return null;
  if (typeof v !== "boolean") bad(`${name} must be true, false or null.`);
  return v;
}

// ---------------------------------------------------------------------------------------------------------------------
// Documents
// ---------------------------------------------------------------------------------------------------------------------
export function checkedNewDocument(doc: NewDocument): NewDocument {
  const d = record(doc, "document");
  if (typeof d.size_bytes !== "number" || !Number.isSafeInteger(d.size_bytes) || d.size_bytes < 0) {
    bad("document.size_bytes must be a whole number of zero or more.");
  }
  return {
    storage_path: filledText(d.storage_path, "document.storage_path"),
    file_name: text(d.file_name, "document.file_name"),
    content_type: text(d.content_type, "document.content_type"),
    size_bytes: d.size_bytes,
    sha256: text(d.sha256, "document.sha256"),
    source: oneOf(d.source, DOCUMENT_SOURCES, "document.source"),
    source_ref: optText(d.source_ref, "document.source_ref"),
    source_from: optText(d.source_from, "document.source_from"),
    uploaded_by: optId(d.uploaded_by, "document.uploaded_by"),
  };
}

export type DocumentPatch = Partial<Pick<DocumentRow, "status" | "error" | "kind_note" | "read_at">>;

export function checkedDocumentPatch(patch: DocumentPatch): DocumentPatch {
  return patchOf<Required<DocumentPatch>>(patch, "document", {
    status: required(DOCUMENT_STATUSES),
    error: optText,
    kind_note: optText,
    read_at: optTimestamp,
  });
}

export function checkedDocumentStatus(v: unknown, name: string): DocumentRow["status"] {
  return oneOf(v, DOCUMENT_STATUSES, name);
}

// ---------------------------------------------------------------------------------------------------------------------
// Bills
// ---------------------------------------------------------------------------------------------------------------------
/**
 * The check constraint in schema.sql that says a posted bill carries Reckon's transaction id. The Supabase Repo
 * recognises the database's refusal by this name (tools/sql/05_bills.sql checks the name is in the message).
 */
export const POSTED_HAS_TXN_CONSTRAINT = "bills_posted_has_txn";

/** The refusal both Repos give for a bill that would end up posted with no transaction id. */
export function postedWithoutTxn(): RepoInputError {
  return new RepoInputError("A bill cannot be marked posted without the transaction id Reckon gave it.");
}

/** "Posted" means it is in Reckon, so it must carry the transaction id Reckon gave it (bills_posted_has_txn). */
export function checkPostedHasTxn(status: BillStatus, reckonTxnId: string | null): void {
  if (status === "posted" && !reckonTxnId) throw postedWithoutTxn();
}

/**
 * The check constraint in schema.sql that says a bill being sent is approved exactly as it stands. The Supabase Repo
 * recognises the database's refusal by this name (tools/sql/05_bills.sql checks the name is in the message).
 */
export const SENDING_AS_APPROVED_CONSTRAINT = "bills_sending_as_approved";

/** The refusal both Repos give for a bill that would be on its way to Reckon without being approved as it stands. */
export function sendingUnapproved(): RepoInputError {
  return new RepoInputError("A bill cannot be sent to Reckon unless it is approved exactly as it now stands.");
}

/**
 * "Posting" means the bill is on its way to Reckon, so the version approved must be the version it has
 * (bills_sending_as_approved). Every save moves the version on, so a bill changed after approval can never be here.
 */
export function checkSendingAsApproved(status: BillStatus, approvedVersion: number | null | undefined, version: number): void {
  if (status === "posting" && (approvedVersion === null || approvedVersion === undefined || approvedVersion !== version)) throw sendingUnapproved();
}

/** The "Reckon already has this Ref No." hold kept on a bill (Bill.reckon_duplicate): every part checked, or null. */
function optReckonDuplicate(v: unknown, name: string): ReckonDuplicate | null {
  if (v === null || v === undefined) return null;
  const d = record(v, name);
  if (!Array.isArray(d.txn_ids) || d.txn_ids.some((x) => typeof x !== "string")) bad(`${name}.txn_ids must be a list of text.`);
  const hold: ReckonDuplicate = {
    supplier_list_id: filledText(d.supplier_list_id, `${name}.supplier_list_id`),
    ref_number: filledText(d.ref_number, `${name}.ref_number`),
    doc_type: oneOf(d.doc_type, DOC_TYPES, `${name}.doc_type`),
    txn_ids: (d.txn_ids as string[]).map((x) => storable(x, `${name}.txn_ids`)),
    message: text(d.message, `${name}.message`),
  };
  // (what Reckon held, for the screen: left out entirely when it was not given, so an older hold reads back as it was)
  if (d.found !== undefined && d.found !== null) {
    if (!Array.isArray(d.found)) bad(`${name}.found must be a list.`);
    hold.found = (d.found as unknown[]).map((entry, i) => {
      const f = record(entry, `${name}.found ${i}`);
      return {
        txn_id: filledText(f.txn_id, `${name}.found ${i}.txn_id`),
        doc_type: oneOf(f.doc_type, DOC_TYPES, `${name}.found ${i}.doc_type`),
        ref_number: optText(f.ref_number, `${name}.found ${i}.ref_number`),
        txn_date: optIsoDate(f.txn_date, `${name}.found ${i}.txn_date`),
        total_cents: optCents(f.total_cents, `${name}.found ${i}.total_cents`),
      };
    });
  }
  return hold;
}

export function checkedNewBill(bill: NewBill): NewBill {
  const b = record(bill, "bill");
  const out: NewBill = {
    document_id: optId(b.document_id, "bill.document_id"),
    doc_type: oneOf(b.doc_type, DOC_TYPES, "bill.doc_type"),
    status: oneOf(b.status, BILL_STATUSES, "bill.status"),
    supplier_list_id: optText(b.supplier_list_id, "bill.supplier_list_id"),
    supplier_name_printed: optText(b.supplier_name_printed, "bill.supplier_name_printed"),
    supplier_abn_printed: optText(b.supplier_abn_printed, "bill.supplier_abn_printed"),
    invoice_number: optText(b.invoice_number, "bill.invoice_number"),
    ref_number: optText(b.ref_number, "bill.ref_number"),
    invoice_date: optIsoDate(b.invoice_date, "bill.invoice_date"),
    due_date: optIsoDate(b.due_date, "bill.due_date"),
    po_number: optText(b.po_number, "bill.po_number"),
    memo: optText(b.memo, "bill.memo"),
    subtotal_cents: optCents(b.subtotal_cents, "bill.subtotal_cents"),
    gst_cents: optCents(b.gst_cents, "bill.gst_cents"),
    total_cents: optCents(b.total_cents, "bill.total_cents"),
    line_mode: oneOf(b.line_mode, LINE_MODES, "bill.line_mode"),
    page_from: optInt(b.page_from, "bill.page_from"),
    page_to: optInt(b.page_to, "bill.page_to"),
    extraction: jsonValue(b.extraction, "bill.extraction"),
    reader_note: optText(b.reader_note, "bill.reader_note"),
    confidence: optOneOf(b.confidence, CONFIDENCES, "bill.confidence"),
    bank_bsb_printed: optText(b.bank_bsb_printed, "bill.bank_bsb_printed"),
    bank_account_printed: optText(b.bank_account_printed, "bill.bank_account_printed"),
    acknowledged_warnings: textList(b.acknowledged_warnings, "bill.acknowledged_warnings"),
    approved_by: optId(b.approved_by, "bill.approved_by"),
    approved_at: optTimestamp(b.approved_at, "bill.approved_at"),
    approved_version: optInt(b.approved_version, "bill.approved_version", 1),
    posted_by: optId(b.posted_by, "bill.posted_by"),
    posted_at: optTimestamp(b.posted_at, "bill.posted_at"),
    reckon_txn_id: optText(b.reckon_txn_id, "bill.reckon_txn_id"),
    reckon_total_cents: optCents(b.reckon_total_cents, "bill.reckon_total_cents"),
    post_error: optText(b.post_error, "bill.post_error"),
    reckon_duplicate: optReckonDuplicate(b.reckon_duplicate, "bill.reckon_duplicate"),
    discard_reason: optText(b.discard_reason, "bill.discard_reason"),
    created_by: optId(b.created_by, "bill.created_by"),
  };
  checkPostedHasTxn(out.status, out.reckon_txn_id);
  checkSendingAsApproved(out.status, out.approved_version, 1); // a new bill is at version 1
  return out;
}

export function checkedLines(lines: NewBillLine[]): NewBillLine[] {
  if (!Array.isArray(lines)) bad("The lines must be a list.");
  const taken = new Set<number>();
  return lines.map((line, i) => {
    const l = record(line, `line ${i}`);
    const position = int(l.position, `line ${i}.position`, 0);
    if (taken.has(position)) bad(`Two lines share position ${position}.`);
    taken.add(position);
    return {
      position,
      description: text(l.description, `line ${i}.description`),
      quantity: optNumber(l.quantity, `line ${i}.quantity`),
      unit_price: optNumber(l.unit_price, `line ${i}.unit_price`),
      amount_ex_cents: cents(l.amount_ex_cents, `line ${i}.amount_ex_cents`),
      gst_cents: cents(l.gst_cents, `line ${i}.gst_cents`),
      tax_code: optText(l.tax_code, `line ${i}.tax_code`),
      target: oneOf(l.target, LINE_TARGETS, `line ${i}.target`),
      account_list_id: optText(l.account_list_id, `line ${i}.account_list_id`),
      item_list_id: optText(l.item_list_id, `line ${i}.item_list_id`),
      class_list_id: optText(l.class_list_id, `line ${i}.class_list_id`),
    };
  });
}

/**
 * A reviewer's edits: only the columns save_bill accepts (its `patchable` list), each checked. A key that is
 * present is applied (null clears the column); a key that is absent or undefined leaves the column alone.
 */
export function checkedBillPatch(patch: BillPatch): BillPatch {
  return patchOf<Required<BillPatch>>(patch, "bill", {
    doc_type: required(DOC_TYPES),
    supplier_list_id: optText,
    invoice_number: optText,
    ref_number: optText,
    invoice_date: optIsoDate,
    due_date: optIsoDate,
    po_number: optText,
    memo: optText,
    subtotal_cents: optCents,
    gst_cents: optCents,
    total_cents: optCents,
    line_mode: required(LINE_MODES),
    acknowledged_warnings: textList,
  });
}

/** The columns the system sets alongside a status change, each checked. Nothing else can ride along. */
export function checkedBillSystemPatch(patch: BillSystemPatch | undefined): BillSystemPatch {
  return patchOf<Required<BillSystemPatch>>(patch, "bill", {
    approved_by: optId,
    approved_at: optTimestamp,
    approved_version: (v, name) => optInt(v, name, 1),
    posted_by: optId,
    posted_at: optTimestamp,
    reckon_txn_id: optText,
    reckon_total_cents: optCents,
    post_error: optText,
    reckon_duplicate: optReckonDuplicate,
    discard_reason: optText,
  });
}

export function checkedBillStatus(v: unknown, name: string): BillStatus {
  return oneOf(v, BILL_STATUSES, name);
}

/** What listBills was asked for, checked and spelt out, so both Repos read a filter the same way. */
export interface CheckedBillFilter {
  /** The statuses wanted, or null for any status. */
  statuses: BillStatus[] | null;
  /** The supplier wanted, or null for any supplier. */
  supplierListId: string | null;
  /** The search text with the white space around it removed; "" for no search. */
  search: string;
  limit: number;
  offset: number;
  /** True when no bill could match (an empty list of statuses, or text the database cannot hold): no need to look. */
  matchesNothing: boolean;
}

/**
 * A part of the filter that is missing, undefined or null is not filtered on. That goes for the supplier too:
 * `supplierListId: null` means "any supplier", never "bills with no supplier", so a caller that passes a value it
 * might not have gets the same list from both Repos.
 */
export function checkedBillFilter(filter: BillFilter | null | undefined): CheckedBillFilter {
  const f = record(filter ?? {}, "filter");
  let statuses: BillStatus[] | null = null;
  if (f.status !== undefined && f.status !== null) {
    if (!Array.isArray(f.status)) bad("filter.status must be a list of statuses.");
    statuses = f.status.map((s) => checkedBillStatus(s, "The bill status to list"));
  }
  if (f.supplierListId !== undefined && f.supplierListId !== null && typeof f.supplierListId !== "string") bad("filter.supplierListId must be text.");
  if (f.search !== undefined && f.search !== null && typeof f.search !== "string") bad("filter.search must be text.");
  const supplierListId = typeof f.supplierListId === "string" ? f.supplierListId : null;
  const search = typeof f.search === "string" ? f.search.trim() : "";
  return {
    statuses,
    supplierListId,
    search,
    limit: pageNumber(f.limit as number | undefined, 200, "limit"),
    offset: pageNumber(f.offset as number | undefined, 0, "offset"),
    matchesNothing: statuses?.length === 0 || !isStorableText(search) || (supplierListId !== null && !isStorableText(supplierListId)),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Sending to Reckon
// ---------------------------------------------------------------------------------------------------------------------
/** A send attempt to record. What the bill was sent as may be left out (it is then stored as "not kept"). */
export type NewAttempt = Omit<PostAttempt, "id" | "started_at" | "resolved_at" | "sent_supplier_list_id" | "sent_ref_number" | "sent_doc_type" | "sent_fingerprint"> &
  Partial<Pick<PostAttempt, "sent_supplier_list_id" | "sent_ref_number" | "sent_doc_type" | "sent_fingerprint">>;
export type AttemptPatch = Partial<
  Pick<PostAttempt, "outcome" | "request_id" | "http_status" | "status_code" | "status_message" | "txn_id" | "resolved_at">
>;

export function checkedNewAttempt(attempt: NewAttempt): NewAttempt {
  const a = record(attempt, "attempt");
  return {
    bill_id: id(a.bill_id, "attempt.bill_id"),
    batch_id: filledText(a.batch_id, "attempt.batch_id"),
    marker: filledText(a.marker, "attempt.marker"),
    outcome: oneOf(a.outcome, ATTEMPT_OUTCOMES, "attempt.outcome"),
    request_id: optText(a.request_id, "attempt.request_id"),
    http_status: optInt(a.http_status, "attempt.http_status"),
    status_code: optInt(a.status_code, "attempt.status_code"),
    status_message: optText(a.status_message, "attempt.status_message"),
    txn_id: optText(a.txn_id, "attempt.txn_id"),
    started_by: optId(a.started_by, "attempt.started_by"),
    sent_supplier_list_id: optText(a.sent_supplier_list_id, "attempt.sent_supplier_list_id"),
    sent_ref_number: optText(a.sent_ref_number, "attempt.sent_ref_number"),
    sent_doc_type: optOneOf(a.sent_doc_type, DOC_TYPES, "attempt.sent_doc_type"),
    sent_fingerprint: optFingerprint(a.sent_fingerprint, "attempt.sent_fingerprint"),
  };
}

/** The digest of what a send put to Reckon: 64 lower-case hex digits (SHA-256), or null when it is not kept. */
function optFingerprint(v: unknown, what: string): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== "string" || !/^[0-9a-f]{64}$/.test(v)) throw new RepoInputError(`${what} has to be a SHA-256 digest in lower-case hex, or left out.`);
  return v;
}

export function checkedAttemptPatch(patch: AttemptPatch): AttemptPatch {
  return patchOf<Required<AttemptPatch>>(patch, "attempt", {
    outcome: required(ATTEMPT_OUTCOMES),
    request_id: optText,
    http_status: optInt,
    status_code: optInt,
    status_message: optText,
    txn_id: optText,
    resolved_at: optTimestamp,
  });
}

export function checkedOutcomes(outcomes: AttemptOutcome[]): AttemptOutcome[] {
  if (!Array.isArray(outcomes)) bad("The outcomes must be a list.");
  return outcomes.map((o) => oneOf(o, ATTEMPT_OUTCOMES, "outcome"));
}

export type NewLogEntry = Omit<ReckonLogEntry, "id" | "created_at">;

export function checkedLogEntry(entry: NewLogEntry): NewLogEntry {
  const e = record(entry, "log entry");
  return {
    purpose: oneOf(e.purpose, LOG_PURPOSES, "log entry.purpose"),
    batch_id: optText(e.batch_id, "log entry.batch_id"),
    request_xml: optText(e.request_xml, "log entry.request_xml"),
    http_status: optInt(e.http_status, "log entry.http_status"),
    request_id: optText(e.request_id, "log entry.request_id"),
    response_xml: optText(e.response_xml, "log entry.response_xml"),
    error: optText(e.error, "log entry.error"),
    duration_ms: optInt(e.duration_ms, "log entry.duration_ms"),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Reference data copied from Reckon
// ---------------------------------------------------------------------------------------------------------------------
function refRows<T extends { list_id: string }>(rows: unknown, what: string, shape: (r: Record<string, unknown>, name: string) => T): T[] {
  if (!Array.isArray(rows)) bad(`The ${what} to sync must be a list.`);
  const seen = new Set<string>();
  return rows.map((row, i) => {
    const out = shape(record(row, `${what} ${i}`), `${what} ${i}`);
    // One statement cannot write the same entry twice, and which copy should win would be a guess.
    if (seen.has(out.list_id)) bad(`The ${what} to sync list the same list_id twice.`);
    seen.add(out.list_id);
    return out;
  });
}

export function checkedSuppliers(rows: Omit<ReckonSupplier, "synced_at">[]): Omit<ReckonSupplier, "synced_at">[] {
  return refRows(rows, "suppliers", (r, n) => ({
    list_id: filledText(r.list_id, `${n}.list_id`),
    name: text(r.name, `${n}.name`),
    company_name: optText(r.company_name, `${n}.company_name`),
    abn: optText(r.abn, `${n}.abn`),
    terms_name: optText(r.terms_name, `${n}.terms_name`),
    is_active: flag(r.is_active, `${n}.is_active`),
    time_modified: optText(r.time_modified, `${n}.time_modified`),
  }));
}

export function checkedAccounts(rows: Omit<ReckonAccount, "synced_at">[]): Omit<ReckonAccount, "synced_at">[] {
  return refRows(rows, "accounts", (r, n) => ({
    list_id: filledText(r.list_id, `${n}.list_id`),
    full_name: text(r.full_name, `${n}.full_name`),
    account_type: text(r.account_type, `${n}.account_type`),
    account_number: optText(r.account_number, `${n}.account_number`),
    tax_code: optText(r.tax_code, `${n}.tax_code`),
    description: optText(r.description, `${n}.description`),
    is_active: flag(r.is_active, `${n}.is_active`),
  }));
}

export function checkedTaxCodes(rows: Omit<ReckonTaxCode, "synced_at">[]): Omit<ReckonTaxCode, "synced_at">[] {
  return refRows(rows, "tax codes", (r, n) => ({
    list_id: filledText(r.list_id, `${n}.list_id`),
    name: text(r.name, `${n}.name`),
    description: optText(r.description, `${n}.description`),
    is_taxable: flag(r.is_taxable, `${n}.is_taxable`),
    purchase_rate_percent: optNumber(r.purchase_rate_percent, `${n}.purchase_rate_percent`),
    is_active: flag(r.is_active, `${n}.is_active`),
  }));
}

export function checkedItems(rows: Omit<ReckonItem, "synced_at">[]): Omit<ReckonItem, "synced_at">[] {
  return refRows(rows, "items", (r, n) => ({
    list_id: filledText(r.list_id, `${n}.list_id`),
    full_name: text(r.full_name, `${n}.full_name`),
    item_type: text(r.item_type, `${n}.item_type`),
    description: optText(r.description, `${n}.description`),
    purchase_tax_code: optText(r.purchase_tax_code, `${n}.purchase_tax_code`),
    is_active: flag(r.is_active, `${n}.is_active`),
  }));
}

export function checkedClasses(rows: Omit<ReckonClass, "synced_at">[]): Omit<ReckonClass, "synced_at">[] {
  return refRows(rows, "classes", (r, n) => ({
    list_id: filledText(r.list_id, `${n}.list_id`),
    full_name: text(r.full_name, `${n}.full_name`),
    is_active: flag(r.is_active, `${n}.is_active`),
  }));
}

// ---------------------------------------------------------------------------------------------------------------------
// What the app has learnt about suppliers
// ---------------------------------------------------------------------------------------------------------------------
export type SupplierSettingsPatch = Partial<Omit<SupplierSettings, "supplier_list_id" | "updated_at">>;

export function checkedSupplierListId(v: unknown): string {
  return filledText(v, "supplier_list_id");
}

export function checkedSupplierSettingsPatch(patch: SupplierSettingsPatch): SupplierSettingsPatch {
  return patchOf<Required<SupplierSettingsPatch>>(patch, "supplier settings", {
    line_mode: required(LINE_MODES),
    default_account_list_id: optText,
    default_class_list_id: optText,
    default_tax_code: optText,
    notes: optText,
    bank_bsb: optText,
    bank_account: optText,
  });
}

export type NewLineRule = Omit<SupplierLineRule, "id" | "uses" | "updated_at">;

export function checkedLineRule(rule: NewLineRule): NewLineRule {
  const r = record(rule, "rule");
  return {
    supplier_list_id: filledText(r.supplier_list_id, "rule.supplier_list_id"),
    match_text: filledText(r.match_text, "rule.match_text"),
    target: oneOf(r.target, LINE_TARGETS, "rule.target"),
    account_list_id: optText(r.account_list_id, "rule.account_list_id"),
    item_list_id: optText(r.item_list_id, "rule.item_list_id"),
    class_list_id: optText(r.class_list_id, "rule.class_list_id"),
    tax_code: optText(r.tax_code, "rule.tax_code"),
  };
}

export type NewAlias = Omit<SupplierAlias, "id" | "created_at">;

export function checkedAlias(alias: NewAlias): NewAlias {
  const a = record(alias, "alias");
  return {
    alias: filledText(a.alias, "alias.alias"),
    abn: optText(a.abn, "alias.abn"),
    supplier_list_id: filledText(a.supplier_list_id, "alias.supplier_list_id"),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Settings and the Reckon connection
// ---------------------------------------------------------------------------------------------------------------------
export function checkedSettingsPatch(patch: Partial<AppSettings>): Partial<AppSettings> {
  return patchOf<AppSettings>(patch, "settings", {
    gst_tax_code: filledText,
    gst_free_tax_code: filledText,
    amounts_mode: required(AMOUNTS_MODES),
    ap_account_list_id: optText,
    unknown_grace_minutes: wholeFrom(0),
    reckon_uses_supplier_tax_code: optFlag,
  });
}

export type ConnectionPatch = Partial<Omit<ReckonConnection, "id" | "updated_at">>;

export function checkedConnectionPatch(patch: ConnectionPatch): ConnectionPatch {
  return patchOf<Required<ConnectionPatch>>(patch, "connection", {
    access_token_enc: optSecret,
    access_token_expires_at: optTimestamp,
    refresh_token_enc: optSecret,
    refresh_token_obtained_at: optTimestamp,
    file_path: optText,
    file_username: optText,
    file_password_enc: optSecret,
    connected_by: optId,
    connected_at: optTimestamp,
    company_name: optText,
    last_sync_at: optTimestamp,
    last_sync_error: optText,
    last_sync_job_at: optTimestamp,
    pending_request_id: optText,
    pending_request_purpose: optional(PENDING_PURPOSES),
    pending_request_started_at: optTimestamp,
    consecutive_errors: wholeFrom(0),
    paused_until: optTimestamp,
    last_error: optText,
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Locks, the audit trail, list options
// ---------------------------------------------------------------------------------------------------------------------
export function checkedLock(name: string, owner: string): void {
  filledText(name, "The lock's name");
  filledText(owner, "The lock's owner");
}

/** How long a lock is held for when nobody releases it: a whole number of seconds, one or more. */
export function checkedLockSeconds(ttlSeconds: number): number {
  return int(ttlSeconds, "The lock's time to live in seconds", 1);
}

export interface NewEvent {
  bill_id: string | null;
  document_id: string | null;
  actor_id: string | null;
  type: string;
  detail: string | null;
}

export function checkedEvent(event: NewEvent): NewEvent {
  const e = record(event, "event");
  return {
    bill_id: optId(e.bill_id, "event.bill_id"),
    document_id: optId(e.document_id, "event.document_id"),
    actor_id: optId(e.actor_id, "event.actor_id"),
    type: filledText(e.type, "event.type"),
    detail: optText(e.detail, "event.detail"),
  };
}

/** A page size or an offset: missing means the default, and anything below zero counts as zero. */
export function pageNumber(v: number | undefined, fallback: number, name: string): number {
  if (v === undefined || v === null) return fallback;
  if (typeof v !== "number" || !Number.isFinite(v)) bad(`${name} must be a number.`);
  return Math.min(Math.max(0, Math.trunc(v)), INT4_MAX);
}

/**
 * A Ref No. as the duplicate check compares it: without the white space around it, in lower case. Anything that is
 * not text has no key ("").
 *
 * "White space" is exactly what trim() removes, because trim() is how the rest of the app tidies a Ref No. before
 * it is compared, shown or sent to Reckon: a Ref No. stored with a non-breaking space after it (common in text
 * copied out of a PDF) goes to Reckon without it, so it must count as the same Ref No. here.
 * ref_key() in schema.sql is the same rule in SQL, and REF_WHITE_SPACE below is the list it works from; a test
 * holds trim(), this list and the SQL to each other.
 */
export function refKey(refNumber: string | null | undefined): string {
  return typeof refNumber === "string" ? refNumber.trim().toLowerCase() : "";
}

/**
 * Every character trim() removes (the white space and line ends of the JavaScript language), as code points.
 * The same list is spelt out in ref_key() in supabase/schema.sql. Keep the two in step.
 */
export const REF_WHITE_SPACE: readonly number[] = [
  0x0009, 0x000a, 0x000b, 0x000c, 0x000d, 0x0020, 0x00a0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007,
  0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff,
];
