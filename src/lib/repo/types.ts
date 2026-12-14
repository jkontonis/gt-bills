/**
 * Data access contract. Server code (route handlers, the posting and sync logic) talks to the database only through
 * this interface, so the logic can be tested against the in-memory implementation and run on Supabase in production.
 *
 * Two implementations: `createSupabaseRepo(client)` (lib/repo/supabase) and `createMemoryRepo()` (lib/repo/memory).
 * All methods throw on unexpected database errors; "not found" is `null`, never a throw.
 */

import type {
  AppSettings,
  AttemptOutcome,
  Bill,
  BillEvent,
  BillListItem,
  BillStatus,
  BillWithLines,
  DocumentRow,
  NewBill,
  NewBillLine,
  PostAttempt,
  ReckonAccount,
  ReckonClass,
  ReckonConnection,
  ReckonItem,
  ReckonLogEntry,
  ReckonSupplier,
  ReckonTaxCode,
  RefData,
  SupplierAlias,
  SupplierLineRule,
  SupplierSettings,
} from "@/lib/types";

export type NewDocument = Omit<DocumentRow, "id" | "created_at" | "read_at" | "status" | "error" | "kind_note">;

export interface BillFilter {
  status?: BillStatus[];
  supplierListId?: string;
  search?: string; // matches supplier name, printed name, invoice number
  limit?: number; // default 200
  offset?: number;
}

/** Fields a reviewer may change on a bill. Status, posting results and audit fields are changed by dedicated methods. */
export type BillPatch = Partial<
  Pick<
    Bill,
    | "doc_type"
    | "supplier_list_id"
    | "invoice_number"
    | "ref_number"
    | "invoice_date"
    | "due_date"
    | "po_number"
    | "memo"
    | "subtotal_cents"
    | "gst_cents"
    | "total_cents"
    | "line_mode"
    | "acknowledged_warnings"
  >
>;

/** Fields the system sets alongside a status change. */
export type BillSystemPatch = Partial<
  Pick<
    Bill,
    | "approved_by"
    | "approved_at"
    | "posted_by"
    | "posted_at"
    | "reckon_txn_id"
    | "reckon_total_cents"
    | "post_error"
    | "discard_reason"
  >
>;

export class StaleVersionError extends Error {
  constructor() {
    super("This bill was changed by someone else. Reload it and try again.");
    this.name = "StaleVersionError";
  }
}

export interface Repo {
  // --- documents ----------------------------------------------------------------------------------------------------
  createDocument(doc: NewDocument): Promise<DocumentRow>;
  getDocument(id: string): Promise<DocumentRow | null>;
  findDocumentBySha(sha256: string): Promise<DocumentRow | null>;
  updateDocument(
    id: string,
    patch: Partial<Pick<DocumentRow, "status" | "error" | "kind_note" | "read_at">>,
  ): Promise<DocumentRow>;
  /**
   * Atomically moves a document from one of `from` to `to` and returns it, or returns null when it was not in `from`
   * (someone else got there first). Used so one document is never read twice at once.
   * `patch` changes those fields in the same step, so a document is never seen in its new status with what the old
   * one left behind (a failed read still carrying the note kept while it was being read, for one). Nothing in it is
   * written when the move does not happen.
   */
  transitionDocument(
    id: string,
    from: DocumentRow["status"][],
    to: DocumentRow["status"],
    patch?: Partial<Pick<DocumentRow, "error" | "kind_note" | "read_at">>,
  ): Promise<DocumentRow | null>;
  listDocuments(filter?: { status?: DocumentRow["status"][]; limit?: number }): Promise<DocumentRow[]>;

  // --- bills --------------------------------------------------------------------------------------------------------
  createBill(bill: NewBill, lines: NewBillLine[]): Promise<BillWithLines>;
  getBill(id: string): Promise<BillWithLines | null>;
  listBills(filter?: BillFilter): Promise<BillListItem[]>;
  countBillsByStatus(): Promise<Record<BillStatus, number>>;
  /**
   * Saves a reviewer's edits (and, when given, replaces all the lines) in one step, bumping `version`.
   * Throws StaleVersionError when `expectedVersion` is not the stored version. Only allowed while the bill is
   * needs_review, approved or post_failed; throws otherwise.
   */
  saveBill(id: string, expectedVersion: number, patch: BillPatch, lines?: NewBillLine[]): Promise<BillWithLines>;
  /**
   * Atomic compare-and-set on status: moves the bill from one of `from` to `to`, applying `patch`, and returns it;
   * returns null when the bill was not in `from`. This is the only way status changes.
   */
  transitionBill(id: string, from: BillStatus[], to: BillStatus, patch?: BillSystemPatch): Promise<Bill | null>;
  /** Other bills (any status except discarded) for the same supplier and Ref No. (case-insensitive, trimmed). */
  findBillsBySupplierRef(supplierListId: string, refNumber: string, excludeBillId?: string): Promise<Bill[]>;
  /**
   * Other bills of one supplier (any status except discarded) recent enough that one of them might be the same
   * document entered before: those with an invoice date on or after `sinceDate` (yyyy-mm-dd), and those with no
   * invoice date yet. Newest first (by when they were created), `limit` at most (default 500).
   * The AI's reading is left out of every row (`extraction` is null): it is large, and nothing that looks for a
   * possible duplicate needs it. Used for the looser duplicate check: the same invoice number with its Ref No.
   * shortened or punctuated differently, which findBillsBySupplierRef cannot see.
   */
  listSupplierBillsSince(supplierListId: string, sinceDate: string, opts?: { excludeBillId?: string; limit?: number }): Promise<Bill[]>;

  // --- sending to Reckon ----------------------------------------------------------------------------------------------
  createAttempt(a: Omit<PostAttempt, "id" | "started_at" | "resolved_at">): Promise<PostAttempt>;
  updateAttempt(
    id: string,
    patch: Partial<Pick<PostAttempt, "outcome" | "request_id" | "http_status" | "status_code" | "status_message" | "txn_id" | "resolved_at">>,
  ): Promise<PostAttempt>;
  listAttempts(billId: string): Promise<PostAttempt[]>; // newest first
  listAttemptsByOutcome(outcomes: AttemptOutcome[]): Promise<PostAttempt[]>; // oldest first
  logReckonCall(entry: Omit<ReckonLogEntry, "id" | "created_at">): Promise<void>;
  listReckonLog(limit?: number): Promise<ReckonLogEntry[]>; // newest first

  // --- reference data copied from Reckon -----------------------------------------------------------------------------
  /**
   * Replace-style sync for one list: upserts `rows` by list_id and, when `complete` is true, marks every entry not in
   * `rows` as inactive (it was deleted or made inactive in Reckon). Never deletes rows that bills may point at.
   */
  syncSuppliers(rows: Omit<ReckonSupplier, "synced_at">[], complete: boolean): Promise<void>;
  syncAccounts(rows: Omit<ReckonAccount, "synced_at">[], complete: boolean): Promise<void>;
  syncTaxCodes(rows: Omit<ReckonTaxCode, "synced_at">[], complete: boolean): Promise<void>;
  syncItems(rows: Omit<ReckonItem, "synced_at">[], complete: boolean): Promise<void>;
  syncClasses(rows: Omit<ReckonClass, "synced_at">[], complete: boolean): Promise<void>;
  getRefData(opts?: { includeInactive?: boolean }): Promise<RefData>;
  getSupplier(listId: string): Promise<ReckonSupplier | null>;

  // --- what the app has learnt about suppliers -------------------------------------------------------------------------
  getSupplierSettings(supplierListId: string): Promise<SupplierSettings | null>;
  listSupplierSettings(): Promise<SupplierSettings[]>;
  saveSupplierSettings(
    supplierListId: string,
    patch: Partial<Omit<SupplierSettings, "supplier_list_id" | "updated_at">>,
  ): Promise<SupplierSettings>;
  listLineRules(supplierListId: string): Promise<SupplierLineRule[]>;
  /** Insert, or update the coding and add one to `uses`, keyed by (supplier_list_id, match_text). */
  upsertLineRule(rule: Omit<SupplierLineRule, "id" | "uses" | "updated_at">): Promise<void>;
  deleteLineRule(id: string): Promise<void>;
  listAliases(): Promise<SupplierAlias[]>;
  /** Insert or repoint, keyed by (alias, abn). */
  upsertAlias(alias: Omit<SupplierAlias, "id" | "created_at">): Promise<void>;

  // --- settings and connection ----------------------------------------------------------------------------------------
  getSettings(): Promise<AppSettings>;
  saveSettings(patch: Partial<AppSettings>): Promise<AppSettings>;
  /** Service role only. Returns the single connection row (created empty on first use). */
  getConnection(): Promise<ReckonConnection>;
  saveConnection(patch: Partial<Omit<ReckonConnection, "id" | "updated_at">>): Promise<ReckonConnection>;

  // --- locks -------------------------------------------------------------------------------------------------------------
  /**
   * Cross-instance mutex with expiry. Returns true when `owner` now holds `name` (it was free or expired).
   * "reckon" serialises every call to the Reckon API; "token" serialises token refresh.
   */
  acquireLock(name: string, owner: string, ttlSeconds: number): Promise<boolean>;
  releaseLock(name: string, owner: string): Promise<void>;

  // --- audit -------------------------------------------------------------------------------------------------------------
  addEvent(e: Omit<BillEvent, "id" | "created_at" | "actor_name">): Promise<void>;
  listEvents(billId: string): Promise<BillEvent[]>; // oldest first
}
