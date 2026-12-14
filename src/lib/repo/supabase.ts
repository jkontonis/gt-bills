/**
 * The Repo on Supabase. Server only: hand it the service-role client (see serverRepo in lib/repo), because every
 * write in this app is made by the server after it has checked who is signed in, and the functions below are
 * granted to the service role alone (supabase/schema.sql).
 *
 * It talks to the database through supabase-js (PostgREST) only:
 *   * plain table reads and writes;
 *   * the functions in schema.sql for anything that must happen in one step (create_bill, save_bill, acquire_lock,
 *     sync_reckon_list ...) or that returns more rows than the API hands back at once (list_bills, ref_data);
 *   * status changes as one conditional statement, "update ... where id = $1 and status in (...) returning *",
 *     which the database runs atomically: of two callers racing for the same row, exactly one gets it back.
 *
 * Things about PostgREST this file leans on:
 *   * A bigint column comes back as a JSON number. Cents are checked on the way out all the same (toWhole), so a
 *     value JavaScript cannot hold exactly is an error, never a rounded amount.
 *   * Supabase caps how many rows one request returns (1000 unless changed). Lists read from tables are therefore
 *     fetched page by page until the total PostgREST reports has been read (allRows).
 *   * An update with no columns does nothing and returns no rows, which would look like "not found". Empty patches
 *     never reach the database.
 *   * An error raised in a function arrives with its SQLSTATE in `error.code` (GT001 stale version, GT002 not
 *     editable, GT003 no such bill).
 *   * A check constraint's refusal arrives as SQLSTATE 23514 with the constraint's name in `error.message`
 *     (used for one constraint only: a posted bill must carry Reckon's transaction id).
 *
 * Text the database cannot hold (the character U+0000, half of a surrogate pair) never reaches it: the shared checks
 * refuse it in anything to be written, and a read keyed on such text answers "nothing there" without a request.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type {
  AppSettings,
  Bill,
  BillEvent,
  BillLine,
  BillListItem,
  BillStatus,
  BillWithLines,
  DocumentRow,
  PostAttempt,
  ReckonAccount,
  ReckonClass,
  ReckonConnection,
  ReckonDuplicate,
  ReckonHeldTxn,
  ReckonItem,
  ReckonLogEntry,
  ReckonSupplier,
  ReckonTaxCode,
  RefData,
  SupplierAlias,
  SupplierLineRule,
  SupplierSettings,
} from "@/lib/types";
import {
  BILL_STATUSES,
  POSTED_HAS_TXN_CONSTRAINT,
  SENDING_AS_APPROVED_CONSTRAINT,
  checkedAccounts,
  checkedAlias,
  checkedAttemptPatch,
  checkedBillFilter,
  checkedBillPatch,
  checkedBillStatus,
  checkedBillSystemPatch,
  checkedClasses,
  checkedConnectionPatch,
  checkedDocumentPatch,
  checkedDocumentStatus,
  checkedEvent,
  checkedIsoDate,
  checkedItems,
  checkedLineRule,
  checkedLines,
  checkedLock,
  checkedTimestamp,
  checkedLockSeconds,
  checkedLogEntry,
  checkedNewAttempt,
  checkedNewBill,
  checkedNewDocument,
  checkedOutcomes,
  checkedSettingsPatch,
  checkedSupplierListId,
  checkedSupplierSettingsPatch,
  checkedSuppliers,
  checkedTaxCodes,
  isStorableText,
  isUuid,
  pageNumber,
  postedWithoutTxn,
  sendingUnapproved,
  refKey,
} from "./checks";
import { BillNotEditableError, NotFoundError, RepoDatabaseError, RepoInputError } from "./errors";
import { StaleVersionError, type Repo } from "./types";

type Row = Record<string, unknown>;

/** What supabase-js reports when a request fails. Only the message and the SQLSTATE are used. */
interface DbError {
  message?: string | null;
  code?: string | null;
}

/** Rows asked for per request when reading a whole list. PostgREST may hand back fewer; allRows copes. */
const PAGE_SIZE = 1000;
const INT4_MAX = 2147483647;

// ---------------------------------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------------------------------
/**
 * Throws with the database's own message and SQLSTATE. The `details` PostgREST sends are left out on purpose:
 * for a constraint failure they quote the row, which may hold things that do not belong in a log.
 */
function fail(what: string, error: DbError | null | undefined): never {
  throw new RepoDatabaseError(`${what}: ${error?.message || "the database gave no reason"}`, error?.code || null);
}

// ---------------------------------------------------------------------------------------------------------------------
// Rows on the way out: numbers are checked, never trusted
// ---------------------------------------------------------------------------------------------------------------------
/** A whole number from a bigint or integer column. Refuses anything JavaScript cannot hold exactly. */
function toWhole(v: unknown, column: string): number {
  const n = typeof v === "string" && /^-?\d+$/.test(v) ? Number(v) : v;
  if (typeof n !== "number" || !Number.isSafeInteger(n)) {
    throw new RepoDatabaseError(`The database returned ${column} as something other than a whole number this app can hold exactly.`);
  }
  return n;
}

function toWholeOrNull(v: unknown, column: string): number | null {
  return v === null || v === undefined ? null : toWhole(v, column);
}

/** A number from a numeric column (a quantity, a unit price, a tax rate). */
function toNumberOrNull(v: unknown, column: string): number | null {
  if (v === null || v === undefined) return null;
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isFinite(n)) throw new RepoDatabaseError(`The database returned ${column} as something other than a number.`);
  return n;
}

function asRow(v: unknown, what: string): Row {
  if (v === null || typeof v !== "object" || Array.isArray(v)) throw new RepoDatabaseError(`${what}: the database returned something unexpected.`);
  return v as Row;
}

function asRows(v: unknown, what: string): Row[] {
  if (!Array.isArray(v)) throw new RepoDatabaseError(`${what}: the database returned something unexpected.`);
  return v.map((r) => asRow(r, what));
}

function toDocument(r: Row): DocumentRow {
  return { ...(r as unknown as DocumentRow), size_bytes: toWhole(r.size_bytes, "documents.size_bytes") };
}

function toBill(r: Row): Bill {
  return {
    ...(r as unknown as Bill),
    version: toWhole(r.version, "bills.version"),
    subtotal_cents: toWholeOrNull(r.subtotal_cents, "bills.subtotal_cents"),
    gst_cents: toWholeOrNull(r.gst_cents, "bills.gst_cents"),
    total_cents: toWholeOrNull(r.total_cents, "bills.total_cents"),
    reckon_total_cents: toWholeOrNull(r.reckon_total_cents, "bills.reckon_total_cents"),
    page_from: toWholeOrNull(r.page_from, "bills.page_from"),
    page_to: toWholeOrNull(r.page_to, "bills.page_to"),
    acknowledged_warnings: Array.isArray(r.acknowledged_warnings) ? (r.acknowledged_warnings as string[]) : [],
    approved_version: toWholeOrNull(r.approved_version, "bills.approved_version"),
    reckon_duplicate: toReckonDuplicate(r.reckon_duplicate),
  };
}

/** The "Reckon already has this Ref No." hold as stored, or null when there is none (or it is not in a form the app wrote). */
function toReckonDuplicate(v: unknown): ReckonDuplicate | null {
  if (v === null || v === undefined || typeof v !== "object" || Array.isArray(v)) return null;
  const d = v as Record<string, unknown>;
  if (typeof d.supplier_list_id !== "string" || typeof d.ref_number !== "string" || (d.doc_type !== "bill" && d.doc_type !== "credit")) return null;
  const hold: ReckonDuplicate = {
    supplier_list_id: d.supplier_list_id,
    ref_number: d.ref_number,
    doc_type: d.doc_type,
    txn_ids: Array.isArray(d.txn_ids) ? d.txn_ids.filter((x): x is string => typeof x === "string") : [],
    message: typeof d.message === "string" ? d.message : "",
  };
  // what Reckon held, when it was kept: only for the screen, so an entry that is not in the form the app writes is left out
  if (Array.isArray(d.found)) {
    hold.found = d.found.flatMap((entry): ReckonHeldTxn[] => {
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return [];
      const f = entry as Record<string, unknown>;
      if (typeof f.txn_id !== "string" || (f.doc_type !== "bill" && f.doc_type !== "credit")) return [];
      return [
        {
          txn_id: f.txn_id,
          doc_type: f.doc_type,
          ref_number: typeof f.ref_number === "string" ? f.ref_number : null,
          txn_date: typeof f.txn_date === "string" ? f.txn_date : null,
          total_cents: typeof f.total_cents === "number" && Number.isSafeInteger(f.total_cents) ? f.total_cents : null,
        },
      ];
    });
  }
  return hold;
}

/**
 * Every column of a bill except the AI's reading, for the list that is only searched for possible duplicates.
 * Written as a record so that a field added to Bill and forgotten here stops the build.
 */
const BILL_FIELDS_WITHOUT_READING: Record<Exclude<keyof Bill, "extraction">, true> = {
  id: true, document_id: true, doc_type: true, status: true, version: true,
  supplier_list_id: true, supplier_name_printed: true, supplier_abn_printed: true,
  invoice_number: true, ref_number: true, invoice_date: true, due_date: true, po_number: true, memo: true,
  subtotal_cents: true, gst_cents: true, total_cents: true,
  line_mode: true, page_from: true, page_to: true,
  reader_note: true, confidence: true, bank_bsb_printed: true, bank_account_printed: true, acknowledged_warnings: true,
  approved_by: true, approved_at: true, approved_version: true, posted_by: true, posted_at: true,
  reckon_txn_id: true, reckon_total_cents: true, post_error: true, reckon_duplicate: true, discard_reason: true,
  created_by: true, created_at: true, updated_at: true,
};
const BILL_COLUMNS_WITHOUT_READING = Object.keys(BILL_FIELDS_WITHOUT_READING).join(",");

function toLine(r: Row): BillLine {
  return {
    ...(r as unknown as BillLine),
    position: toWhole(r.position, "bill_lines.position"),
    quantity: toNumberOrNull(r.quantity, "bill_lines.quantity"),
    unit_price: toNumberOrNull(r.unit_price, "bill_lines.unit_price"),
    amount_ex_cents: toWhole(r.amount_ex_cents, "bill_lines.amount_ex_cents"),
    gst_cents: toWhole(r.gst_cents, "bill_lines.gst_cents"),
  };
}

/** What get_bill and save_bill return: the bill as JSON with its lines, in position order, under "lines". */
function toBillWithLines(v: unknown, what: string): BillWithLines {
  const { lines, ...bill } = asRow(v, what);
  return { ...toBill(bill), lines: asRows(lines ?? [], what).map(toLine) };
}

function toAttempt(r: Row): PostAttempt {
  return {
    ...(r as unknown as PostAttempt),
    http_status: toWholeOrNull(r.http_status, "post_attempts.http_status"),
    status_code: toWholeOrNull(r.status_code, "post_attempts.status_code"),
    sent_supplier_list_id: typeof r.sent_supplier_list_id === "string" ? r.sent_supplier_list_id : null,
    sent_ref_number: typeof r.sent_ref_number === "string" ? r.sent_ref_number : null,
    sent_doc_type: r.sent_doc_type === "bill" || r.sent_doc_type === "credit" ? r.sent_doc_type : null,
    sent_fingerprint: typeof r.sent_fingerprint === "string" ? r.sent_fingerprint : null,
  };
}

function toLogEntry(r: Row): ReckonLogEntry {
  return {
    ...(r as unknown as ReckonLogEntry),
    http_status: toWholeOrNull(r.http_status, "reckon_log.http_status"),
    duration_ms: toWholeOrNull(r.duration_ms, "reckon_log.duration_ms"),
  };
}

function toTaxCode(r: Row): ReckonTaxCode {
  return { ...(r as unknown as ReckonTaxCode), purchase_rate_percent: toNumberOrNull(r.purchase_rate_percent, "reckon_tax_codes.purchase_rate_percent") };
}

function toLineRule(r: Row): SupplierLineRule {
  return { ...(r as unknown as SupplierLineRule), uses: toWhole(r.uses, "supplier_line_rules.uses") };
}

/** The settings without the row's id (AppSettings has no id; the table's single row is always id 1). */
function toSettings(r: Row): AppSettings {
  return {
    gst_tax_code: String(r.gst_tax_code),
    gst_free_tax_code: String(r.gst_free_tax_code),
    amounts_mode: r.amounts_mode === "gross" ? "gross" : "net",
    ap_account_list_id: r.ap_account_list_id === null || r.ap_account_list_id === undefined ? null : String(r.ap_account_list_id),
    unknown_grace_minutes: toWhole(r.unknown_grace_minutes, "app_settings.unknown_grace_minutes"),
    reckon_uses_supplier_tax_code: typeof r.reckon_uses_supplier_tax_code === "boolean" ? r.reckon_uses_supplier_tax_code : null,
  };
}

function toConnection(r: Row): ReckonConnection {
  return { ...(r as unknown as ReckonConnection), id: 1, consecutive_errors: toWhole(r.consecutive_errors, "reckon_connection.consecutive_errors") };
}

// ---------------------------------------------------------------------------------------------------------------------
// Reading a whole list
// ---------------------------------------------------------------------------------------------------------------------
interface Page {
  data: unknown[] | null;
  error: DbError | null;
  count: number | null;
}

/**
 * Reads a list from a table page by page, up to `max` rows. `fetchPage(from, to)` must build the same query each
 * time, in a fixed order that ends in a unique column, select with { count: "exact" } and end in .range(from, to).
 * It stops when the total PostgREST reported has been read, or when a page comes back empty; it never assumes how
 * many rows the server is willing to return at once.
 */
async function allRows(what: string, fetchPage: (from: number, to: number) => PromiseLike<Page>, max = Number.POSITIVE_INFINITY): Promise<Row[]> {
  const rows: Row[] = [];
  while (rows.length < max) {
    const want = Math.min(PAGE_SIZE, max - rows.length);
    const { data, error, count } = await fetchPage(rows.length, rows.length + want - 1);
    if (error) {
      // "Requested range not satisfiable": the list got shorter while it was being read, and this is its end.
      if (error.code === "PGRST103") break;
      fail(what, error);
    }
    const got = asRows(data ?? [], what);
    rows.push(...got);
    if (got.length === 0) break;
    if (typeof count === "number" && rows.length >= count) break;
  }
  return rows;
}

export function createSupabaseRepo(client: SupabaseClient): Repo {
  const db = client;

  /** Calls one of the functions in schema.sql and returns what it returned. */
  async function call(fn: string, args: Row, what: string): Promise<unknown> {
    const { data, error } = await db.rpc(fn, args);
    if (error) fail(what, error);
    return data;
  }

  async function syncList(list: string, rows: unknown[], complete: boolean, what: string): Promise<void> {
    if (typeof complete !== "boolean") throw new RepoInputError("A sync must say whether it is the complete list.");
    await call("sync_reckon_list", { p_list: list, p_rows: rows, p_complete: complete }, what);
  }

  /** The single row (id 1) of a one-row table, created with its defaults if someone has deleted it. */
  async function singleRow(table: "app_settings" | "reckon_connection", what: string): Promise<Row> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const { data, error } = await db.from(table).select("*").eq("id", 1).maybeSingle();
      if (error) fail(what, error);
      if (data) return asRow(data, what);
      const created = await db.from(table).upsert({ id: 1 }, { onConflict: "id", ignoreDuplicates: true });
      if (created.error) fail(what, created.error);
    }
    throw new RepoDatabaseError(`${what}: the row is missing and could not be created.`);
  }

  /** Writes columns of the single row (id 1), creating the row first if it is missing. One statement. */
  async function saveSingleRow(table: "app_settings" | "reckon_connection", patch: Row, what: string): Promise<Row> {
    const { data, error } = await db
      .from(table)
      .upsert({ id: 1, ...patch }, { onConflict: "id" })
      .select()
      .single();
    if (error || !data) fail(what, error);
    return asRow(data, what);
  }

  const repo: Repo = {
    // --- documents --------------------------------------------------------------------------------------------------
    async createDocument(doc) {
      const what = "Could not record the document";
      const { data, error } = await db.from("documents").insert(checkedNewDocument(doc)).select().single();
      if (error || !data) fail(what, error);
      return toDocument(asRow(data, what));
    },

    async getDocument(id) {
      if (!isUuid(id)) return null;
      const what = "Could not read the document";
      const { data, error } = await db.from("documents").select("*").eq("id", id).maybeSingle();
      if (error) fail(what, error);
      return data ? toDocument(asRow(data, what)) : null;
    },

    async findDocumentBySha(sha256) {
      if (!isStorableText(sha256)) return null;
      const what = "Could not look for the document";
      // the same file can have been recorded more than once: the first one uploaded is the one to point at
      const { data, error } = await db.from("documents").select("*").eq("sha256", sha256).order("created_at").order("id").limit(1);
      if (error) fail(what, error);
      const rows = asRows(data ?? [], what);
      return rows.length ? toDocument(rows[0]) : null;
    },

    async updateDocument(id, patch) {
      const what = "Could not update the document";
      const p = checkedDocumentPatch(patch);
      if (!isUuid(id)) throw new NotFoundError("Document");
      if (Object.keys(p).length === 0) {
        const unchanged = await repo.getDocument(id);
        if (!unchanged) throw new NotFoundError("Document");
        return unchanged;
      }
      const { data, error } = await db.from("documents").update(p).eq("id", id).select();
      if (error) fail(what, error);
      const rows = asRows(data ?? [], what);
      if (rows.length === 0) throw new NotFoundError("Document");
      return toDocument(rows[0]);
    },

    async transitionDocument(id, from, to, patch) {
      const what = "Could not change the document's status";
      const target = checkedDocumentStatus(to, "The status to move the document to");
      const allowed = from.map((s) => checkedDocumentStatus(s, "The status to move the document from"));
      const p = checkedDocumentPatch(patch ?? {});
      if (!isUuid(id) || allowed.length === 0) return null;
      const { data, error } = await db.from("documents").update({ ...p, status: target }).eq("id", id).in("status", allowed).select();
      if (error) fail(what, error);
      const rows = asRows(data ?? [], what);
      return rows.length ? toDocument(rows[0]) : null;
    },

    async listDocuments(filter = {}) {
      const statuses = filter.status?.map((s) => checkedDocumentStatus(s, "The document status to list"));
      const limit = pageNumber(filter.limit, 200, "limit");
      if (statuses && statuses.length === 0) return [];
      const rows = await allRows(
        "Could not list the documents",
        (from, to) => {
          let query = db.from("documents").select("*", { count: "exact" });
          if (statuses) query = query.in("status", statuses);
          return query.order("created_at", { ascending: false }).order("id", { ascending: false }).range(from, to);
        },
        limit,
      );
      return rows.map(toDocument);
    },

    // --- bills ------------------------------------------------------------------------------------------------------
    async createBill(bill, lines) {
      const what = "Could not create the bill";
      const id = await call("create_bill", { p_bill: checkedNewBill(bill), p_lines: checkedLines(lines) }, what);
      if (!isUuid(id)) throw new RepoDatabaseError(`${what}: the database did not return the new bill's id.`);
      const created = await repo.getBill(id);
      if (!created) throw new RepoDatabaseError(`${what}: it was created but could not be read back.`);
      return created;
    },

    async getBill(id) {
      if (!isUuid(id)) return null;
      const what = "Could not read the bill";
      const data = await call("get_bill", { p_id: id }, what);
      return data === null || data === undefined ? null : toBillWithLines(data, what);
    },

    async listBills(filter) {
      const what = "Could not list the bills";
      const f = checkedBillFilter(filter);
      if (f.matchesNothing) return [];
      const data = await call(
        "list_bills",
        { p_status: f.statuses, p_supplier: f.supplierListId, p_search: f.search === "" ? null : f.search, p_limit: f.limit, p_offset: f.offset },
        what,
      );
      return asRows(data ?? [], what).map((r): BillListItem => {
        const { supplier_name, document_file_name, ...bill } = r;
        return {
          ...toBill(bill),
          supplier_name: typeof supplier_name === "string" ? supplier_name : null,
          document_file_name: typeof document_file_name === "string" ? document_file_name : null,
        };
      });
    },

    async countBillsByStatus() {
      const what = "Could not count the bills";
      const counts = Object.fromEntries(BILL_STATUSES.map((s) => [s, 0])) as Record<BillStatus, number>;
      for (const r of asRows((await call("bill_status_counts", {}, what)) ?? [], what)) {
        if ((BILL_STATUSES as readonly unknown[]).includes(r.status)) counts[r.status as BillStatus] = toWhole(r.count, "bill_status_counts.count");
      }
      return counts;
    },

    async listPostedToCheck(opts) {
      const what = "Could not list the bills to check in Reckon";
      const limit = pageNumber(opts?.limit, 200, "limit");
      // (bills_posted_to_check_idx covers exactly these rows, so this stays quick however many bills are in Reckon)
      const toCheck = () => db.from("bills").select(BILL_COLUMNS_WITHOUT_READING, { count: "exact", head: limit === 0 }).eq("status", "posted").not("post_error", "is", null).neq("post_error", "");
      const { data, error, count } =
        limit === 0
          ? await toCheck()
          : await toCheck()
              .order("posted_at", { ascending: false, nullsFirst: false })
              .order("id", { ascending: false })
              .range(0, limit - 1);
      if (error) fail(what, error);
      const rows = asRows(data ?? [], what);
      const bills = rows.map((r) => toBill({ ...r, extraction: null }));

      // The names a list shows: the supplier's name in Reckon and the document's file name, a few ids at a time.
      const lookup = async (table: string, idColumn: string, nameColumn: string, ids: Array<string | null>): Promise<Map<string, string>> => {
        const wanted = Array.from(new Set(ids.filter((id): id is string => typeof id === "string" && /^[A-Za-z0-9_-]+$/.test(id))));
        const found = new Map<string, string>();
        for (let at = 0; at < wanted.length; at += 50) {
          const answer = await db.from(table).select(`${idColumn},${nameColumn}`).in(idColumn, wanted.slice(at, at + 50));
          if (answer.error) fail(what, answer.error);
          for (const r of asRows(answer.data ?? [], what)) {
            if (typeof r[idColumn] === "string" && typeof r[nameColumn] === "string") found.set(r[idColumn] as string, r[nameColumn] as string);
          }
        }
        return found;
      };
      const suppliers = await lookup("reckon_suppliers", "list_id", "name", bills.map((b) => b.supplier_list_id));
      const files = await lookup("documents", "id", "file_name", bills.map((b) => b.document_id));
      return {
        count: typeof count === "number" ? count : bills.length,
        bills: bills.map(
          (b): BillListItem => ({
            ...b,
            supplier_name: (b.supplier_list_id === null ? undefined : suppliers.get(b.supplier_list_id)) ?? b.supplier_name_printed,
            document_file_name: b.document_id === null ? null : (files.get(b.document_id) ?? null),
          }),
        ),
      };
    },

    async clearPostedNote(id, seen) {
      const what = "Could not mark the bill as checked in Reckon";
      if (!isUuid(id) || typeof seen !== "string" || seen === "" || !isStorableText(seen)) return null;
      // One statement: update bills set post_error = null where id = $1 and status = 'posted' and post_error = $2
      const { data, error } = await db.from("bills").update({ post_error: null }).eq("id", id).eq("status", "posted").eq("post_error", seen).select();
      if (error) fail(what, error);
      const rows = asRows(data ?? [], what);
      return rows.length ? toBill(rows[0]) : null;
    },

    async saveBill(id, expectedVersion, patch, lines) {
      const what = "Could not save the bill";
      const p = checkedBillPatch(patch);
      const ls = lines === undefined || lines === null ? null : checkedLines(lines);
      if (!isUuid(id)) throw new NotFoundError("Bill");
      // A version that is not a whole number cannot be the stored one. Sent as null, save_bill answers exactly as
      // it does for any other wrong version (and still says "not found" first when there is no such bill).
      const version = Number.isInteger(expectedVersion) && Math.abs(expectedVersion) <= INT4_MAX ? expectedVersion : null;
      const args: Row = { p_id: id, p_expected_version: version, p_patch: p };
      if (ls) args.p_lines = ls;
      const { data, error } = await db.rpc("save_bill", args);
      if (error) {
        if (error.code === "GT001") throw new StaleVersionError();
        if (error.code === "GT002") {
          const status = (BILL_STATUSES as readonly unknown[]).includes(error.details) ? (error.details as BillStatus) : null;
          throw new BillNotEditableError(status);
        }
        if (error.code === "GT003") throw new NotFoundError("Bill");
        fail(what, error);
      }
      return toBillWithLines(data, what);
    },

    async transitionBill(id, from, to, patch) {
      const what = "Could not change the bill's status";
      const target = checkedBillStatus(to, "The status to move the bill to");
      const allowed = from.map((s) => checkedBillStatus(s, "The status to move the bill from"));
      const p = checkedBillSystemPatch(patch);
      if (!isUuid(id) || allowed.length === 0) return null;
      // One statement: update bills set ... where id = $1 and status in (...) returning *
      const { data, error } = await db
        .from("bills")
        .update({ ...p, status: target })
        .eq("id", id)
        .in("status", allowed)
        .select();
      if (error) {
        // Whether the bill would end up posted without Reckon's transaction id depends on the row (the id may be
        // on it already), so only the database can say, and it says so through its check constraint. That refusal
        // is passed on as the same error, in the same words, as the in-memory Repo gives. The constraint is
        // looked for by name, which is in the message whatever language the database speaks.
        if (error.code === "23514" && (error.message ?? "").includes(POSTED_HAS_TXN_CONSTRAINT)) throw postedWithoutTxn();
        // The same for a bill that would be on its way to Reckon without being approved as it stands.
        if (error.code === "23514" && (error.message ?? "").includes(SENDING_AS_APPROVED_CONSTRAINT)) throw sendingUnapproved();
        fail(what, error);
      }
      const rows = asRows(data ?? [], what);
      return rows.length ? toBill(rows[0]) : null;
    },

    async claimBill(id) {
      const what = "Could not claim the bill for sending";
      if (!isUuid(id)) return null;
      // One statement in the database (claim_bill): approved or post_failed -> posting, and only while the version
      // approved is the version the bill has. Of two requests racing for the same bill, one gets the row back.
      const data = await call("claim_bill", { p_id: id }, what);
      const rows = Array.isArray(data) ? asRows(data, what) : data === null || data === undefined ? [] : [asRow(data, what)];
      return rows.length ? toBill(rows[0]) : null;
    },

    async findBillsBySupplierRef(supplierListId, refNumber, excludeBillId) {
      const what = "Could not look for bills with the same Ref No.";
      // (text the database cannot hold matches no stored Ref No. or supplier: nothing to ask)
      if (!isStorableText(supplierListId) || !isStorableText(refNumber) || refKey(refNumber) === "") return [];
      const data = await call(
        "find_bills_by_supplier_ref",
        { p_supplier: supplierListId, p_ref: refNumber, p_exclude: isUuid(excludeBillId) ? excludeBillId : null },
        what,
      );
      return asRows(data ?? [], what).map(toBill);
    },

    async listSupplierBillsSince(supplierListId, sinceDate, opts) {
      const what = "Could not list the supplier's recent bills";
      const since = checkedIsoDate(sinceDate, "sinceDate");
      const limit = pageNumber(opts?.limit, 500, "limit");
      // (text the database cannot hold matches no supplier, and asking with no supplier never means "bills with none")
      if (!isStorableText(supplierListId) || supplierListId === "") return [];
      const exclude = isUuid(opts?.excludeBillId) ? opts.excludeBillId : null;
      const rows = await allRows(
        what,
        (from, to) => {
          let query = db
            .from("bills")
            .select(BILL_COLUMNS_WITHOUT_READING, { count: "exact" })
            .eq("supplier_list_id", supplierListId)
            .neq("status", "discarded")
            .or(`invoice_date.gte.${since},invoice_date.is.null`);
          if (exclude) query = query.neq("id", exclude);
          return query.order("created_at", { ascending: false }).order("id", { ascending: false }).range(from, to);
        },
        limit,
      );
      return rows.map((r) => toBill({ ...r, extraction: null }));
    },

    // --- sending to Reckon ------------------------------------------------------------------------------------------
    async createAttempt(attempt) {
      const what = "Could not record the send attempt";
      const { data, error } = await db.from("post_attempts").insert(checkedNewAttempt(attempt)).select().single();
      if (error || !data) fail(what, error);
      return toAttempt(asRow(data, what));
    },

    async updateAttempt(id, patch) {
      const what = "Could not update the send attempt";
      const p = checkedAttemptPatch(patch);
      if (!isUuid(id)) throw new NotFoundError("Send attempt");
      // (an update with nothing to change would return no rows, which must not be mistaken for "not found")
      const { data, error } =
        Object.keys(p).length === 0
          ? await db.from("post_attempts").select("*").eq("id", id)
          : await db.from("post_attempts").update(p).eq("id", id).select();
      if (error) fail(what, error);
      const rows = asRows(data ?? [], what);
      if (rows.length === 0) throw new NotFoundError("Send attempt");
      return toAttempt(rows[0]);
    },

    async listAttempts(billId) {
      if (!isUuid(billId)) return [];
      const rows = await allRows("Could not list the send attempts", (from, to) =>
        db
          .from("post_attempts")
          .select("*", { count: "exact" })
          .eq("bill_id", billId)
          .order("started_at", { ascending: false })
          .order("id", { ascending: false })
          .range(from, to),
      );
      return rows.map(toAttempt);
    },

    async listAttemptsByOutcome(outcomes) {
      const wanted = checkedOutcomes(outcomes);
      if (wanted.length === 0) return [];
      const rows = await allRows("Could not list the send attempts", (from, to) =>
        db.from("post_attempts").select("*", { count: "exact" }).in("outcome", wanted).order("started_at").order("id").range(from, to),
      );
      return rows.map(toAttempt);
    },

    async logReckonCall(entry) {
      const { error } = await db.from("reckon_log").insert(checkedLogEntry(entry));
      if (error) fail("Could not write to the Reckon log", error);
    },

    async listReckonLog(limit) {
      const rows = await allRows(
        "Could not read the Reckon log",
        (from, to) =>
          db
            .from("reckon_log")
            .select("*", { count: "exact" })
            .order("created_at", { ascending: false })
            .order("id", { ascending: false })
            .range(from, to),
        pageNumber(limit, 100, "limit"),
      );
      return rows.map(toLogEntry);
    },

    async getReckonLogEntry(id) {
      if (!isUuid(id)) return null;
      const what = "Could not read the Reckon log entry";
      const { data, error } = await db.from("reckon_log").select("*").eq("id", id).maybeSingle();
      if (error) fail(what, error);
      return data ? toLogEntry(asRow(data, what)) : null;
    },

    async deleteReckonLogBefore(before) {
      const cutoff = checkedTimestamp(before, "before");
      const { count, error } = await db.from("reckon_log").delete({ count: "exact" }).lt("created_at", cutoff);
      if (error) fail("Could not clear old entries from the Reckon log", error);
      return count ?? 0;
    },

    // --- reference data copied from Reckon --------------------------------------------------------------------------
    async syncSuppliers(rows, complete) {
      await syncList("suppliers", checkedSuppliers(rows), complete, "Could not save the suppliers from Reckon");
    },
    async syncAccounts(rows, complete) {
      await syncList("accounts", checkedAccounts(rows), complete, "Could not save the accounts from Reckon");
    },
    async syncTaxCodes(rows, complete) {
      await syncList("tax_codes", checkedTaxCodes(rows), complete, "Could not save the tax codes from Reckon");
    },
    async syncItems(rows, complete) {
      await syncList("items", checkedItems(rows), complete, "Could not save the items from Reckon");
    },
    async syncClasses(rows, complete) {
      await syncList("classes", checkedClasses(rows), complete, "Could not save the classes from Reckon");
    },

    async getRefData(opts = {}) {
      const what = "Could not read the lists copied from Reckon";
      const data = asRow(await call("ref_data", { p_include_inactive: opts.includeInactive === true }, what), what);
      const refData: RefData = {
        suppliers: asRows(data.suppliers ?? [], what) as unknown as ReckonSupplier[],
        accounts: asRows(data.accounts ?? [], what) as unknown as ReckonAccount[],
        taxCodes: asRows(data.taxCodes ?? [], what).map(toTaxCode),
        items: asRows(data.items ?? [], what) as unknown as ReckonItem[],
        classes: asRows(data.classes ?? [], what) as unknown as ReckonClass[],
      };
      return refData;
    },

    async getSupplier(listId) {
      if (!isStorableText(listId)) return null;
      const what = "Could not read the supplier";
      const { data, error } = await db.from("reckon_suppliers").select("*").eq("list_id", listId).maybeSingle();
      if (error) fail(what, error);
      return data ? (asRow(data, what) as unknown as ReckonSupplier) : null;
    },

    // --- what the app has learnt about suppliers --------------------------------------------------------------------
    async getSupplierSettings(supplierListId) {
      if (!isStorableText(supplierListId)) return null;
      const what = "Could not read the supplier's settings";
      const { data, error } = await db.from("supplier_settings").select("*").eq("supplier_list_id", supplierListId).maybeSingle();
      if (error) fail(what, error);
      return data ? (asRow(data, what) as unknown as SupplierSettings) : null;
    },

    async listSupplierSettings() {
      const rows = await allRows("Could not list the supplier settings", (from, to) =>
        db.from("supplier_settings").select("*", { count: "exact" }).order("supplier_list_id").range(from, to),
      );
      return rows as unknown as SupplierSettings[];
    },

    async saveSupplierSettings(supplierListId, patch) {
      const what = "Could not save the supplier's settings";
      const listId = checkedSupplierListId(supplierListId);
      const p = checkedSupplierSettingsPatch(patch);
      // Insert with the table's defaults, or change just the columns given: one statement either way.
      const { data, error } = await db
        .from("supplier_settings")
        .upsert({ supplier_list_id: listId, ...p }, { onConflict: "supplier_list_id" })
        .select()
        .single();
      if (error || !data) fail(what, error);
      return asRow(data, what) as unknown as SupplierSettings;
    },

    async listLineRules(supplierListId) {
      if (!isStorableText(supplierListId)) return [];
      const rows = await allRows("Could not list the supplier's coding rules", (from, to) =>
        db
          .from("supplier_line_rules")
          .select("*", { count: "exact" })
          .eq("supplier_list_id", supplierListId)
          .order("match_text")
          .order("id")
          .range(from, to),
      );
      return rows.map(toLineRule);
    },

    async upsertLineRule(rule) {
      const r = checkedLineRule(rule);
      await call(
        "upsert_line_rule",
        {
          p_supplier_list_id: r.supplier_list_id,
          p_match_text: r.match_text,
          p_target: r.target,
          p_account_list_id: r.account_list_id,
          p_item_list_id: r.item_list_id,
          p_class_list_id: r.class_list_id,
          p_tax_code: r.tax_code,
        },
        "Could not save the coding rule",
      );
    },

    async deleteLineRule(id) {
      if (!isUuid(id)) return;
      const { error } = await db.from("supplier_line_rules").delete().eq("id", id);
      if (error) fail("Could not delete the coding rule", error);
    },

    async listAliases() {
      const rows = await allRows("Could not list the supplier name aliases", (from, to) =>
        db
          .from("supplier_aliases")
          .select("*", { count: "exact" })
          .order("alias")
          .order("abn", { ascending: true, nullsFirst: true })
          .order("created_at")
          .order("id")
          .range(from, to),
      );
      return rows as unknown as SupplierAlias[];
    },

    async upsertAlias(alias) {
      const a = checkedAlias(alias);
      await call("upsert_alias", { p_alias: a.alias, p_abn: a.abn, p_supplier_list_id: a.supplier_list_id }, "Could not save the supplier name alias");
    },

    // --- settings and connection ------------------------------------------------------------------------------------
    async getSettings() {
      return toSettings(await singleRow("app_settings", "Could not read the settings"));
    },

    async saveSettings(patch) {
      const p = checkedSettingsPatch(patch);
      if (Object.keys(p).length === 0) return repo.getSettings();
      return toSettings(await saveSingleRow("app_settings", p, "Could not save the settings"));
    },

    async getConnection() {
      return toConnection(await singleRow("reckon_connection", "Could not read the Reckon connection"));
    },

    async saveConnection(patch) {
      const p = checkedConnectionPatch(patch);
      if (Object.keys(p).length === 0) return repo.getConnection();
      return toConnection(await saveSingleRow("reckon_connection", p, "Could not save the Reckon connection"));
    },

    // --- locks ------------------------------------------------------------------------------------------------------
    async acquireLock(name, owner, ttlSeconds) {
      checkedLock(name, owner);
      const seconds = checkedLockSeconds(ttlSeconds);
      const what = "Could not take the lock";
      const got = await call("acquire_lock", { p_name: name, p_owner: owner, p_ttl_seconds: seconds }, what);
      // Anything but a clear yes or no is an error: guessing "yes" here could let two requests talk to Reckon at once.
      if (typeof got !== "boolean") throw new RepoDatabaseError(`${what}: the database returned something unexpected.`);
      return got;
    },

    async releaseLock(name, owner) {
      checkedLock(name, owner);
      await call("release_lock", { p_name: name, p_owner: owner }, "Could not release the lock");
    },

    // --- audit ------------------------------------------------------------------------------------------------------
    async addEvent(event) {
      // actor_name is not sent: the database fills it in from the staff list (the bill_events_set_actor trigger)
      const { error } = await db.from("bill_events").insert(checkedEvent(event));
      if (error) fail("Could not write to the history", error);
    },

    async listEvents(billId) {
      if (!isUuid(billId)) return [];
      const rows = await allRows("Could not read the history", (from, to) =>
        db.from("bill_events").select("*", { count: "exact" }).eq("bill_id", billId).order("created_at").order("id").range(from, to),
      );
      return rows as unknown as BillEvent[];
    },
  };

  return repo;
}
