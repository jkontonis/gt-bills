/**
 * The Repo kept in memory: for tests of the logic that sits on top of it (sending, syncing, the route handlers) and
 * for trying the app without a database. It follows the real one (lib/repo/supabase + supabase/schema.sql) rule
 * for rule: version checks, the statuses a bill can be saved in, the conditional status change, how Ref Nos. are
 * compared, lock expiry, what a "complete" sync does. tests/repo/contract.ts runs the same checks against both.
 *
 * Where it is knowingly looser than the database:
 *   * A staff id (uploaded_by, approved_by, actor_id ...) must look like an id but does not have to be on the staff
 *     list. An event's actor_name is taken from `_state.staff` when the person is there, and is null otherwise.
 *   * Text is ordered the way JavaScript's English collation orders it; Postgres uses the database's collation.
 *
 * Everything handed in is copied, and everything handed back is a copy, so nothing outside can change what is stored
 * except through the methods (or deliberately, through `_state`, which tests may read and poke).
 */
import { randomUUID } from "node:crypto";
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
  ReckonItem,
  ReckonLogEntry,
  ReckonSupplier,
  ReckonTaxCode,
  Staff,
  SupplierAlias,
  SupplierLineRule,
  SupplierSettings,
} from "@/lib/types";
import {
  BILL_STATUSES,
  SAVEABLE_STATUSES,
  checkPostedHasTxn,
  checkSendingAsApproved,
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
  pageNumber,
  refKey,
} from "./checks";
import { BillNotEditableError, NotFoundError, RepoDatabaseError, RepoInputError } from "./errors";
import { StaleVersionError, type Repo } from "./types";

export interface MemoryLock {
  owner: string;
  expires_at: string;
}

/** Everything the in-memory Repo holds. Tests may read it and change it directly. */
export interface MemoryState {
  /** The staff list the audit trail takes names from. Empty to start with; push to it (see memoryStaff). */
  staff: Staff[];
  documents: Map<string, DocumentRow>;
  bills: Map<string, Bill>;
  /** A bill's lines by bill id, in position order. */
  lines: Map<string, BillLine[]>;
  attempts: Map<string, PostAttempt>;
  reckonLog: ReckonLogEntry[];
  suppliers: Map<string, ReckonSupplier>;
  accounts: Map<string, ReckonAccount>;
  taxCodes: Map<string, ReckonTaxCode>;
  items: Map<string, ReckonItem>;
  classes: Map<string, ReckonClass>;
  supplierSettings: Map<string, SupplierSettings>;
  lineRules: Map<string, SupplierLineRule>;
  aliases: Map<string, SupplierAlias>;
  settings: AppSettings;
  connection: ReckonConnection;
  locks: Map<string, MemoryLock>;
  events: BillEvent[];
}

export type MemoryRepo = Repo & { _state: MemoryState };

/** The settings a new database starts with (the defaults of the app_settings table). */
export const DEFAULT_SETTINGS: Readonly<AppSettings> = Object.freeze({
  gst_tax_code: "NCG",
  gst_free_tax_code: "NCF",
  amounts_mode: "net",
  ap_account_list_id: null,
  unknown_grace_minutes: 65,
  reckon_uses_supplier_tax_code: null,
});

/** A staff member to push onto `_state.staff` in a test. */
export function memoryStaff(fullName: string, overrides: Partial<Staff> = {}): Staff {
  const id = overrides.id ?? randomUUID();
  return {
    id,
    email: `${fullName.toLowerCase().replace(/[^a-z0-9]+/g, ".")}@gt.test`,
    full_name: fullName,
    role: "user",
    active: true,
    user_id: null,
    created_at: new Date().toISOString(),
    ...overrides,
  };
}

function copy<T>(value: T): T {
  return structuredClone(value);
}

/** English order for text, falling back to plain character order so the result never depends on input order. */
function byText(a: string, b: string): number {
  return a.localeCompare(b, "en") || (a < b ? -1 : a > b ? 1 : 0);
}

export function createMemoryRepo(opts: { now?: () => Date } = {}): MemoryRepo {
  const clock = opts.now ?? (() => new Date());
  function nowMs(): number {
    const ms = clock().getTime();
    if (Number.isNaN(ms)) throw new Error("createMemoryRepo: the clock returned an invalid date.");
    return ms;
  }
  const now = () => new Date(nowMs()).toISOString();
  /** A timestamp a caller supplied (already checked), written the one way this Repo writes timestamps. */
  const stamp = (v: string | null | undefined) => (v === null || v === undefined ? null : new Date(v).toISOString());
  /** Ids are compared the way the database compares them: without regard to case. */
  const key = (id: unknown) => (typeof id === "string" ? id.toLowerCase() : "");

  // The order rows were created in, to settle "newest first" between rows made in the same millisecond.
  const born = new Map<string, number>();
  let sequence = 0;
  function newId(): string {
    const id = randomUUID();
    born.set(id, ++sequence);
    return id;
  }
  const newestFirst =
    <T extends { id: string }>(at: (row: T) => string) =>
    (a: T, b: T) =>
      Date.parse(at(b)) - Date.parse(at(a)) || (born.get(b.id) ?? 0) - (born.get(a.id) ?? 0);
  const oldestFirst =
    <T extends { id: string }>(at: (row: T) => string) =>
    (a: T, b: T) =>
      Date.parse(at(a)) - Date.parse(at(b)) || (born.get(a.id) ?? 0) - (born.get(b.id) ?? 0);

  const state: MemoryState = {
    staff: [],
    documents: new Map(),
    bills: new Map(),
    lines: new Map(),
    attempts: new Map(),
    reckonLog: [],
    suppliers: new Map(),
    accounts: new Map(),
    taxCodes: new Map(),
    items: new Map(),
    classes: new Map(),
    supplierSettings: new Map(),
    lineRules: new Map(),
    aliases: new Map(),
    settings: { ...DEFAULT_SETTINGS },
    connection: {
      id: 1,
      access_token_enc: null,
      access_token_expires_at: null,
      refresh_token_enc: null,
      refresh_token_obtained_at: null,
      file_path: null,
      file_username: null,
      file_password_enc: null,
      connected_by: null,
      connected_at: null,
      company_name: null,
      last_sync_at: null,
      last_sync_error: null,
      last_sync_job_at: null,
      pending_request_id: null,
      pending_request_purpose: null,
      pending_request_started_at: null,
      consecutive_errors: 0,
      paused_until: null,
      last_error: null,
      updated_at: now(),
    },
    locks: new Map(),
    events: [],
  };

  function linesOf(billId: string): BillLine[] {
    return copy(state.lines.get(billId) ?? []);
  }

  function withLines(bill: Bill): BillWithLines {
    return { ...copy(bill), lines: linesOf(bill.id) };
  }

  function makeLines(billId: string, lines: ReturnType<typeof checkedLines>): BillLine[] {
    return [...lines].sort((a, b) => a.position - b.position).map((l) => ({ id: newId(), bill_id: billId, ...l }));
  }

  /** Replace-style sync of one list (sync_reckon_list in schema.sql). */
  function sync<T extends { list_id: string; is_active: boolean }>(
    list: Map<string, T & { synced_at: string }>,
    rows: T[],
    complete: boolean,
  ): void {
    if (typeof complete !== "boolean") throw new RepoInputError("A sync must say whether it is the complete list.");
    const syncedAt = now();
    for (const row of rows) list.set(row.list_id, { ...row, synced_at: syncedAt });
    if (!complete) return;
    const present = new Set(rows.map((r) => r.list_id));
    for (const [listId, row] of list) {
      if (row.is_active && !present.has(listId)) list.set(listId, { ...row, is_active: false });
    }
  }

  function refList<T extends { list_id: string; is_active: boolean }>(list: Map<string, T>, includeInactive: boolean, name: (row: T) => string): T[] {
    return [...list.values()]
      .filter((row) => includeInactive || row.is_active)
      .sort((a, b) => byText(name(a), name(b)) || byText(a.list_id, b.list_id))
      .map(copy);
  }

  const repo: Repo = {
    // --- documents --------------------------------------------------------------------------------------------------
    async createDocument(doc) {
      const d = checkedNewDocument(doc);
      for (const other of state.documents.values()) {
        if (other.storage_path === d.storage_path) {
          throw new RepoDatabaseError("A document is already stored at this storage path.", "23505");
        }
      }
      const row: DocumentRow = { id: newId(), ...d, status: "uploaded", error: null, kind_note: null, created_at: now(), read_at: null };
      state.documents.set(row.id, row);
      return copy(row);
    },

    async getDocument(id) {
      const row = state.documents.get(key(id));
      return row ? copy(row) : null;
    },

    async findDocumentBySha(sha256) {
      const matches = [...state.documents.values()].filter((d) => d.sha256 === sha256).sort(oldestFirst((d) => d.created_at));
      return matches.length ? copy(matches[0]) : null;
    },

    async updateDocument(id, patch) {
      const p = checkedDocumentPatch(patch);
      const row = state.documents.get(key(id));
      if (!row) throw new NotFoundError("Document");
      const next: DocumentRow = { ...row, ...p };
      if (p.read_at !== undefined) next.read_at = stamp(p.read_at);
      state.documents.set(row.id, next);
      return copy(next);
    },

    async transitionDocument(id, from, to, patch) {
      const target = checkedDocumentStatus(to, "The status to move the document to");
      const allowed = from.map((s) => checkedDocumentStatus(s, "The status to move the document from"));
      const p = checkedDocumentPatch(patch ?? {});
      const row = state.documents.get(key(id));
      if (!row || !allowed.includes(row.status)) return null;
      const next: DocumentRow = { ...row, ...p, status: target };
      if (p.read_at !== undefined) next.read_at = stamp(p.read_at);
      state.documents.set(row.id, next);
      return copy(next);
    },

    async listDocuments(filter = {}) {
      const statuses = filter.status?.map((s) => checkedDocumentStatus(s, "The document status to list"));
      const limit = pageNumber(filter.limit, 200, "limit");
      return [...state.documents.values()]
        .filter((d) => !statuses || statuses.includes(d.status))
        .sort(newestFirst((d) => d.created_at))
        .slice(0, limit)
        .map(copy);
    },

    // --- bills ------------------------------------------------------------------------------------------------------
    async createBill(bill, lines) {
      const b = checkedNewBill(bill);
      const ls = checkedLines(lines);
      if (b.document_id && !state.documents.has(b.document_id)) {
        throw new RepoDatabaseError("The bill points at a document that does not exist.", "23503");
      }
      const id = newId();
      const createdAt = now();
      const row: Bill = {
        id,
        version: 1,
        ...b,
        approved_version: b.approved_version ?? null,
        reckon_duplicate: b.reckon_duplicate ?? null,
        approved_at: stamp(b.approved_at),
        posted_at: stamp(b.posted_at),
        created_at: createdAt,
        updated_at: createdAt,
      };
      state.bills.set(id, row);
      state.lines.set(id, makeLines(id, ls));
      return withLines(row);
    },

    async getBill(id) {
      const row = state.bills.get(key(id));
      return row ? withLines(row) : null;
    },

    async listBills(filter) {
      const f = checkedBillFilter(filter);
      if (f.matchesNothing) return [];
      const search = f.search.toLowerCase();
      const supplierName = (b: Bill) => (b.supplier_list_id === null ? undefined : state.suppliers.get(b.supplier_list_id)?.name);
      return [...state.bills.values()]
        .filter((b) => f.statuses === null || f.statuses.includes(b.status))
        // no supplier asked for means any supplier (list_bills: "p_supplier is null or ..."), never "bills with none"
        .filter((b) => f.supplierListId === null || b.supplier_list_id === f.supplierListId)
        .filter(
          (b) =>
            search === "" ||
            [supplierName(b), b.supplier_name_printed, b.invoice_number, b.ref_number].some((v) => (v ?? "").toLowerCase().includes(search)),
        )
        .sort(newestFirst((b) => b.created_at))
        .slice(f.offset, f.offset + f.limit)
        .map(
          (b): BillListItem => ({
            ...copy(b),
            supplier_name: supplierName(b) ?? b.supplier_name_printed,
            document_file_name: b.document_id === null ? null : (state.documents.get(b.document_id)?.file_name ?? null),
          }),
        );
    },

    async countBillsByStatus() {
      const counts = Object.fromEntries(BILL_STATUSES.map((s) => [s, 0])) as Record<BillStatus, number>;
      for (const b of state.bills.values()) counts[b.status] += 1;
      return counts;
    },

    async listPostedToCheck(opts) {
      const limit = pageNumber(opts?.limit, 200, "limit");
      const toCheck = [...state.bills.values()]
        .filter((b) => b.status === "posted" && b.post_error !== null && b.post_error !== "")
        .sort(newestFirst((b) => b.posted_at ?? "1970-01-01T00:00:00Z"));
      return {
        count: toCheck.length,
        bills: toCheck.slice(0, limit).map(
          (b): BillListItem => ({
            ...copy(b),
            extraction: null,
            supplier_name: (b.supplier_list_id === null ? undefined : state.suppliers.get(b.supplier_list_id)?.name) ?? b.supplier_name_printed,
            document_file_name: b.document_id === null ? null : (state.documents.get(b.document_id)?.file_name ?? null),
          }),
        ),
      };
    },

    async clearPostedNote(id, seen) {
      // As the database does it: one step, and only while the bill still says exactly what the person was shown.
      const row = state.bills.get(key(id));
      if (!row || row.status !== "posted" || typeof seen !== "string" || seen === "" || row.post_error !== seen) return null;
      const next: Bill = { ...row, post_error: null, updated_at: now() };
      state.bills.set(row.id, next);
      return copy(next);
    },

    async saveBill(id, expectedVersion, patch, lines) {
      const p = checkedBillPatch(patch);
      const ls = lines === undefined || lines === null ? null : checkedLines(lines);
      const row = state.bills.get(key(id));
      if (!row) throw new NotFoundError("Bill");
      // Same order as save_bill: someone else's save is reported before "it can no longer be changed".
      if (row.version !== expectedVersion) throw new StaleVersionError();
      if (!SAVEABLE_STATUSES.includes(row.status)) throw new BillNotEditableError(row.status);
      // As save_bill: an approval never outlives a change. The bill goes (back) to be checked in the same step.
      const next: Bill = { ...row, ...p, version: row.version + 1, status: "needs_review", approved_by: null, approved_at: null, approved_version: null, updated_at: now() };
      state.bills.set(row.id, next);
      if (ls) state.lines.set(row.id, makeLines(row.id, ls));
      return withLines(next);
    },

    async transitionBill(id, from, to, patch) {
      const target = checkedBillStatus(to, "The status to move the bill to");
      const allowed = from.map((s) => checkedBillStatus(s, "The status to move the bill from"));
      const p = checkedBillSystemPatch(patch);
      // Everything from here to the write happens without a pause, so of two callers racing for the same bill
      // exactly one finds it still in `from`.
      const row = state.bills.get(key(id));
      if (!row || !allowed.includes(row.status)) return null;
      const next: Bill = { ...row, ...p, status: target, updated_at: now() };
      if (p.approved_at !== undefined) next.approved_at = stamp(p.approved_at);
      if (p.posted_at !== undefined) next.posted_at = stamp(p.posted_at);
      checkPostedHasTxn(next.status, next.reckon_txn_id);
      checkSendingAsApproved(next.status, next.approved_version, next.version);
      state.bills.set(row.id, next);
      return copy(next);
    },

    async claimBill(id) {
      // As claim_bill: one step, so of two callers exactly one gets the bill, and only a bill approved as it stands.
      const row = state.bills.get(key(id));
      if (!row || (row.status !== "approved" && row.status !== "post_failed")) return null;
      if (row.approved_at === null || row.approved_version === null || row.approved_version !== row.version) return null;
      const next: Bill = { ...row, status: "posting", post_error: null, updated_at: now() };
      state.bills.set(row.id, next);
      return copy(next);
    },

    async findBillsBySupplierRef(supplierListId, refNumber, excludeBillId) {
      const wanted = refKey(refNumber);
      // (a supplier that is not text matches nothing: in the database "supplier_list_id = null" is never true, so
      //  asking with no supplier must not hand back the bills that have none)
      if (typeof supplierListId !== "string" || wanted === "") return [];
      const excluded = key(excludeBillId);
      return [...state.bills.values()]
        .filter((b) => b.supplier_list_id === supplierListId && b.status !== "discarded" && b.id !== excluded && refKey(b.ref_number) === wanted)
        .sort(newestFirst((b) => b.created_at))
        .map(copy);
    },

    async listSupplierBillsSince(supplierListId, sinceDate, opts) {
      const since = checkedIsoDate(sinceDate, "sinceDate");
      const limit = pageNumber(opts?.limit, 500, "limit");
      // (as in findBillsBySupplierRef: asking with no supplier never hands back the bills that have none)
      if (typeof supplierListId !== "string" || supplierListId === "") return [];
      const excluded = key(opts?.excludeBillId);
      return [...state.bills.values()]
        .filter((b) => b.supplier_list_id === supplierListId && b.status !== "discarded" && b.id !== excluded)
        .filter((b) => b.invoice_date === null || b.invoice_date >= since)
        .sort(newestFirst((b) => b.created_at))
        .slice(0, limit)
        .map((b) => ({ ...copy(b), extraction: null }));
    },

    // --- sending to Reckon ------------------------------------------------------------------------------------------
    async createAttempt(attempt) {
      const a = checkedNewAttempt(attempt);
      if (!state.bills.has(a.bill_id)) throw new RepoDatabaseError("The send attempt points at a bill that does not exist.", "23503");
      const row: PostAttempt = {
        id: newId(),
        ...a,
        sent_supplier_list_id: a.sent_supplier_list_id ?? null,
        sent_ref_number: a.sent_ref_number ?? null,
        sent_doc_type: a.sent_doc_type ?? null,
        sent_fingerprint: a.sent_fingerprint ?? null,
        started_at: now(),
        resolved_at: null,
      };
      state.attempts.set(row.id, row);
      return copy(row);
    },

    async updateAttempt(id, patch) {
      const p = checkedAttemptPatch(patch);
      const row = state.attempts.get(key(id));
      if (!row) throw new NotFoundError("Send attempt");
      const next: PostAttempt = { ...row, ...p };
      if (p.resolved_at !== undefined) next.resolved_at = stamp(p.resolved_at);
      state.attempts.set(row.id, next);
      return copy(next);
    },

    async listAttempts(billId) {
      const wanted = key(billId);
      return [...state.attempts.values()]
        .filter((a) => a.bill_id === wanted)
        .sort(newestFirst((a) => a.started_at))
        .map(copy);
    },

    async listAttemptsByOutcome(outcomes) {
      const wanted = checkedOutcomes(outcomes);
      return [...state.attempts.values()]
        .filter((a) => wanted.includes(a.outcome))
        .sort(oldestFirst((a) => a.started_at))
        .map(copy);
    },

    async logReckonCall(entry) {
      const e = checkedLogEntry(entry);
      state.reckonLog.push({ id: newId(), ...e, created_at: now() });
    },

    async listReckonLog(limit) {
      const max = pageNumber(limit, 100, "limit");
      return [...state.reckonLog]
        .sort(newestFirst((e) => e.created_at))
        .slice(0, max)
        .map(copy);
    },

    async getReckonLogEntry(id) {
      const found = state.reckonLog.find((e) => key(e.id) === key(id));
      return found ? copy(found) : null;
    },

    async deleteReckonLogBefore(before) {
      const cutoff = Date.parse(checkedTimestamp(before, "before"));
      const kept = state.reckonLog.filter((e) => Date.parse(e.created_at) >= cutoff);
      const removed = state.reckonLog.length - kept.length;
      state.reckonLog = kept;
      return removed;
    },

    // --- reference data copied from Reckon --------------------------------------------------------------------------
    async syncSuppliers(rows, complete) {
      sync(state.suppliers, checkedSuppliers(rows), complete);
    },
    async syncAccounts(rows, complete) {
      sync(state.accounts, checkedAccounts(rows), complete);
    },
    async syncTaxCodes(rows, complete) {
      sync(state.taxCodes, checkedTaxCodes(rows), complete);
    },
    async syncItems(rows, complete) {
      sync(state.items, checkedItems(rows), complete);
    },
    async syncClasses(rows, complete) {
      sync(state.classes, checkedClasses(rows), complete);
    },

    async getRefData(opts = {}) {
      const all = opts.includeInactive === true;
      return {
        suppliers: refList(state.suppliers, all, (r) => r.name),
        accounts: refList(state.accounts, all, (r) => r.full_name),
        taxCodes: refList(state.taxCodes, all, (r) => r.name),
        items: refList(state.items, all, (r) => r.full_name),
        classes: refList(state.classes, all, (r) => r.full_name),
      };
    },

    async getSupplier(listId) {
      const row = state.suppliers.get(listId);
      return row ? copy(row) : null;
    },

    // --- what the app has learnt about suppliers --------------------------------------------------------------------
    async getSupplierSettings(supplierListId) {
      const row = state.supplierSettings.get(supplierListId);
      return row ? copy(row) : null;
    },

    async listSupplierSettings() {
      return [...state.supplierSettings.values()].sort((a, b) => byText(a.supplier_list_id, b.supplier_list_id)).map(copy);
    },

    async saveSupplierSettings(supplierListId, patch) {
      const listId = checkedSupplierListId(supplierListId);
      const p = checkedSupplierSettingsPatch(patch);
      const next: SupplierSettings = {
        supplier_list_id: listId,
        line_mode: "summary",
        default_account_list_id: null,
        default_class_list_id: null,
        default_tax_code: null,
        notes: null,
        bank_bsb: null,
        bank_account: null,
        ...state.supplierSettings.get(listId),
        ...p,
        updated_at: now(),
      };
      state.supplierSettings.set(listId, next);
      return copy(next);
    },

    async listLineRules(supplierListId) {
      return [...state.lineRules.values()]
        .filter((r) => r.supplier_list_id === supplierListId)
        .sort((a, b) => byText(a.match_text, b.match_text))
        .map(copy);
    },

    async upsertLineRule(rule) {
      const r = checkedLineRule(rule);
      const existing = [...state.lineRules.values()].find((x) => x.supplier_list_id === r.supplier_list_id && x.match_text === r.match_text);
      if (existing) {
        state.lineRules.set(existing.id, { ...existing, ...r, uses: existing.uses + 1, updated_at: now() });
      } else {
        const id = newId();
        state.lineRules.set(id, { id, ...r, uses: 1, updated_at: now() });
      }
    },

    async deleteLineRule(id) {
      state.lineRules.delete(key(id));
    },

    async listAliases() {
      return [...state.aliases.values()]
        .sort((a, b) => byText(a.alias, b.alias) || byText(a.abn ?? "", b.abn ?? "") || oldestFirst<SupplierAlias>((x) => x.created_at)(a, b))
        .map(copy);
    },

    async upsertAlias(alias) {
      const a = checkedAlias(alias);
      // one alias per printed name and ABN, where "no ABN" (null or empty) is a value of its own
      const existing = [...state.aliases.values()].find((x) => x.alias === a.alias && (x.abn ?? "") === (a.abn ?? ""));
      if (existing) {
        state.aliases.set(existing.id, { ...existing, supplier_list_id: a.supplier_list_id });
      } else {
        const id = newId();
        state.aliases.set(id, { id, ...a, created_at: now() });
      }
    },

    // --- settings and connection ------------------------------------------------------------------------------------
    async getSettings() {
      return copy(state.settings);
    },

    async saveSettings(patch) {
      state.settings = { ...state.settings, ...checkedSettingsPatch(patch) };
      return copy(state.settings);
    },

    async getConnection() {
      return copy(state.connection);
    },

    async saveConnection(patch) {
      const p = checkedConnectionPatch(patch);
      if (Object.keys(p).length === 0) return copy(state.connection);
      const next: ReckonConnection = { ...state.connection, ...p, updated_at: now() };
      for (const column of ["access_token_expires_at", "refresh_token_obtained_at", "connected_at", "last_sync_at", "last_sync_job_at", "pending_request_started_at", "paused_until"] as const) {
        if (p[column] !== undefined) next[column] = stamp(p[column]);
      }
      state.connection = next;
      return copy(next);
    },

    // --- locks ------------------------------------------------------------------------------------------------------
    async acquireLock(name, owner, ttlSeconds) {
      checkedLock(name, owner);
      const seconds = checkedLockSeconds(ttlSeconds);
      const at = nowMs();
      const held = state.locks.get(name);
      if (held && held.owner !== owner && Date.parse(held.expires_at) > at) return false;
      state.locks.set(name, { owner, expires_at: new Date(at + seconds * 1000).toISOString() });
      return true;
    },

    async releaseLock(name, owner) {
      checkedLock(name, owner);
      if (state.locks.get(name)?.owner === owner) state.locks.delete(name);
    },

    // --- audit ------------------------------------------------------------------------------------------------------
    async addEvent(event) {
      const e = checkedEvent(event);
      if (e.bill_id && !state.bills.has(e.bill_id)) throw new RepoDatabaseError("The event points at a bill that does not exist.", "23503");
      if (e.document_id && !state.documents.has(e.document_id)) {
        throw new RepoDatabaseError("The event points at a document that does not exist.", "23503");
      }
      // The name is taken from the staff list, never from the caller (the bill_events_set_actor trigger).
      const actor = e.actor_id === null ? undefined : state.staff.find((s) => s.id.toLowerCase() === e.actor_id);
      state.events.push({ id: newId(), ...e, actor_name: actor?.full_name ?? null, created_at: now() });
    },

    async listEvents(billId) {
      const wanted = key(billId);
      if (wanted === "") return [];
      return state.events
        .filter((e) => e.bill_id === wanted)
        .sort(oldestFirst((e) => e.created_at))
        .map(copy);
    },
  };

  return Object.assign(repo, { _state: state });
}
