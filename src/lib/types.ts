/**
 * Shared domain types. These mirror the database tables (supabase/migrations) one to one:
 * a field here is a column there, with the same name.
 *
 * Money is always whole cents in a `number` (columns end in `_cents`). Dates are ISO `yyyy-mm-dd` strings,
 * timestamps are ISO strings. Reckon list entries (suppliers, accounts, items, classes) are referred to by their
 * Reckon ListID; tax codes are referred to by their Reckon name (for example `NCG`).
 */

export type Cents = number;

// ---------------------------------------------------------------------------------------------------------------------
// Staff (the sign-in allow-list)
// ---------------------------------------------------------------------------------------------------------------------
export interface Staff {
  id: string;
  email: string;
  full_name: string;
  role: "admin" | "user";
  active: boolean;
  user_id: string | null;
  created_at: string;
}

// ---------------------------------------------------------------------------------------------------------------------
// Documents: the original file a person dropped in (or that arrived by email)
// ---------------------------------------------------------------------------------------------------------------------
export type DocumentStatus =
  | "uploaded" // stored, not read yet
  | "reading" // the AI is reading it now
  | "read" // one or more bills were made from it
  | "no_bill" // read, but it is not an invoice or credit note (statement, remittance, delivery docket ...)
  | "failed"; // could not be read; `error` says why

export interface DocumentRow {
  id: string;
  storage_path: string; // object path inside the private `bill-documents` bucket
  file_name: string;
  content_type: string;
  size_bytes: number;
  sha256: string; // of the file bytes; the same file dropped twice is caught by this
  source: "upload" | "email";
  source_ref: string | null; // for email: the message id
  source_from: string | null; // for email: who sent it
  status: DocumentStatus;
  error: string | null;
  kind_note: string | null; // when status is no_bill: what it looks like ("supplier statement")
  uploaded_by: string | null; // staff.id
  created_at: string;
  read_at: string | null;
}

// ---------------------------------------------------------------------------------------------------------------------
// Bills: one supplier invoice or credit note on its way into Reckon
// ---------------------------------------------------------------------------------------------------------------------
export type BillStatus =
  | "needs_review" // read by the AI, waiting for a person to check it
  | "approved" // checked by a person, waiting to be sent to Reckon
  | "posting" // being sent to Reckon right now (locked against a second send)
  | "posted" // in Reckon; `reckon_txn_id` is set
  | "post_failed" // Reckon definitely did not create it; it can be fixed and sent again
  | "post_unknown" // sent, but the outcome is not confirmed yet; it is checked against Reckon before any resend
  | "discarded"; // thrown out by a person (not a bill, a duplicate, sent to us by mistake)

export type BillDocType = "bill" | "credit";

/** How the bill is coded: one line per tax treatment using the supplier's usual account, or every invoice line. */
export type LineMode = "summary" | "lines";

export interface Bill {
  id: string;
  document_id: string | null;
  doc_type: BillDocType;
  status: BillStatus;
  version: number; // goes up by one on every save; a save with a stale version is refused

  supplier_list_id: string | null; // Reckon supplier, once matched or chosen
  supplier_name_printed: string | null; // as printed on the document
  supplier_abn_printed: string | null; // 11 digits, no spaces

  invoice_number: string | null; // as printed
  ref_number: string | null; // what goes to Reckon as the bill's Ref No. (20 characters at most)
  invoice_date: string | null; // yyyy-mm-dd
  due_date: string | null; // yyyy-mm-dd
  po_number: string | null;
  memo: string | null;

  // the totals printed on the document (credit notes are stored as positive amounts)
  subtotal_cents: Cents | null; // before GST
  gst_cents: Cents | null;
  total_cents: Cents | null; // including GST

  line_mode: LineMode;
  page_from: number | null; // where it sits inside the document, when one file holds several invoices
  page_to: number | null;

  extraction: unknown | null; // the AI's reading, kept as it was (an ExtractedInvoice), for re-deriving lines
  reader_note: string | null; // anything odd the AI noticed, shown to the reviewer
  confidence: "high" | "medium" | "low" | null;
  bank_bsb_printed: string | null; // payment details printed on the document, digits only
  bank_account_printed: string | null;
  /**
   * The warnings the reviewer ticked off, each recorded as the warning's key (lib/bills/ticks): its code, then "#" and a
   * fingerprint of what the warning was about when it was ticked. A tick counts only for that same warning.
   */
  acknowledged_warnings: string[];

  approved_by: string | null; // staff.id
  approved_at: string | null;
  /**
   * The `version` the bill had when it was approved. A bill may only be sent while this is still its version: any
   * save moves the version on (and takes the approval back), so what goes to Reckon is what a person approved.
   */
  approved_version: number | null;
  posted_by: string | null;
  posted_at: string | null;
  reckon_txn_id: string | null;
  reckon_total_cents: Cents | null; // the total Reckon reported back for the created bill
  post_error: string | null; // plain-language reason for post_failed / post_unknown
  /** Set when a send was held back because Reckon already has a bill with this supplier and Ref No.; null otherwise. */
  reckon_duplicate: ReckonDuplicate | null;
  discard_reason: string | null;

  created_by: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * What a send was held back for: Reckon already had a transaction with the bill's supplier and Ref No. Kept on the
 * bill so the warning the reviewer ticks ("this really is a separate bill") is about exactly these transactions, and
 * stops counting when the bill's supplier, Ref No. or type changes or Reckon shows something else.
 */
export interface ReckonDuplicate {
  supplier_list_id: string; // the supplier the bill had when it was held back
  ref_number: string; // its Ref No. then, as compared (trimmed, lower case)
  doc_type: BillDocType;
  txn_ids: string[]; // Reckon's TxnIDs of the transactions found, sorted
  message: string; // the sentence shown to staff
  /**
   * What Reckon held, as Reckon described it, so the reviewer can be shown what a tick is about: one entry for each of
   * the first ten of `txn_ids`, in that order (the rest are only counted). Not there on a hold recorded before this
   * was kept; the sentence in `message` then has to do. The tick itself is tied to `txn_ids`, never to this list.
   */
  found?: ReckonHeldTxn[];
}

/** One transaction Reckon already held under a bill's supplier and Ref No. when a send was held back. */
export interface ReckonHeldTxn {
  txn_id: string;
  doc_type: BillDocType; // Reckon's Bill or Bill Credit
  ref_number: string | null; // as Reckon has it
  txn_date: string | null; // yyyy-mm-dd
  total_cents: Cents | null; // including GST
}

export type LineTarget = "account" | "item";

/** A line exactly as it will be sent to Reckon. Summary mode simply has fewer, synthesised lines. */
export interface BillLine {
  id: string;
  bill_id: string;
  position: number; // 0-based order on the bill
  description: string;
  quantity: number | null; // informational for account lines; sent to Reckon for item lines
  unit_price: number | null; // dollars, informational (can have more than two decimals)
  amount_ex_cents: Cents; // excluding GST; negative for a discount line
  gst_cents: Cents; // GST on this line
  tax_code: string | null; // Reckon tax code name, e.g. NCG
  target: LineTarget;
  account_list_id: string | null; // when target = account
  item_list_id: string | null; // when target = item
  class_list_id: string | null;
}

/** A bill to create. The approval record and the Reckon hold may be left out: a new bill normally has neither. */
export type NewBill = Omit<Bill, "id" | "version" | "created_at" | "updated_at" | "approved_version" | "reckon_duplicate"> &
  Partial<Pick<Bill, "approved_version" | "reckon_duplicate">>;
export type NewBillLine = Omit<BillLine, "id" | "bill_id">;
export interface BillWithLines extends Bill {
  lines: BillLine[];
}

/** One row of the inbox / history lists. */
export interface BillListItem extends Bill {
  supplier_name: string | null; // Reckon supplier name when matched, else the printed name
  document_file_name: string | null;
}

// ---------------------------------------------------------------------------------------------------------------------
// Sending to Reckon
// ---------------------------------------------------------------------------------------------------------------------
export type AttemptOutcome =
  | "sending" // written before the request leaves, so a crash mid-send is visible
  | "pending" // Reckon accepted it and is still working (HTTP 202); `request_id` is the handle to poll
  | "succeeded" // Reckon created the bill
  | "failed" // Reckon definitely did not create it
  | "unknown"; // no usable answer came back; must be reconciled against Reckon

export interface PostAttempt {
  id: string;
  bill_id: string;
  batch_id: string; // bills sent together in one request share this
  marker: string; // short unique tag written into the Reckon memo, e.g. "GTB-7K2M9QXA"; used to find the bill again
  outcome: AttemptOutcome;
  request_id: string | null; // Reckon's RequestId for a 202
  http_status: number | null;
  status_code: number | null; // qbXML statusCode of this bill's response
  status_message: string | null;
  txn_id: string | null;
  started_by: string | null; // staff.id
  /**
   * What the bill was sent as: its supplier, Ref No. and type at that moment. A bill changed after a send that was
   * written off can still be looked for in Reckon under what it was sent as. Null on attempts from before this was kept.
   */
  sent_supplier_list_id: string | null;
  sent_ref_number: string | null;
  sent_doc_type: BillDocType | null;
  /**
   * A digest of what this send put to Reckon (lib/bills/posting sentFingerprint: the supplier, Ref No., kind, dates,
   * memo and lines). A bill that no longer gives the same digest was changed after this send: if the send turns out to
   * have gone in after all, Reckon holds the bill as it was then, not as it is now. Null on attempts from before this
   * was kept.
   */
  sent_fingerprint: string | null;
  started_at: string;
  resolved_at: string | null;
}

/** Raw request/response log, admin only. Never contains the company-file password or tokens. */
/**
 * A Reckon log entry as a screen gets it: request_xml and response_xml may be only the start of what was recorded
 * (the list sends the first few thousand characters of each; GET /api/reckon/log/[id] sends one entry in full).
 */
export interface ReckonLogEntryShown extends ReckonLogEntry {
  /** True when request_xml or response_xml here stops short of what was recorded. */
  cut_short: boolean;
  /** How many characters were recorded, whether or not all of them are here. */
  request_xml_length: number;
  response_xml_length: number;
}

export interface ReckonLogEntry {
  id: string;
  purpose: "post" | "duplicate_check" | "reconcile" | "sync" | "test" | "poll";
  batch_id: string | null;
  request_xml: string | null;
  http_status: number | null;
  request_id: string | null;
  response_xml: string | null;
  error: string | null;
  duration_ms: number | null;
  created_at: string;
}

// ---------------------------------------------------------------------------------------------------------------------
// Reference data copied from Reckon
// ---------------------------------------------------------------------------------------------------------------------
export interface ReckonSupplier {
  list_id: string;
  name: string;
  company_name: string | null;
  abn: string | null; // 11 digits when Reckon has one
  terms_name: string | null;
  is_active: boolean;
  time_modified: string | null;
  synced_at: string;
}

export interface ReckonAccount {
  list_id: string;
  full_name: string; // "Parent:Child"
  account_type: string; // Reckon AccountType, e.g. Expense, CostOfGoodsSold, FixedAsset
  account_number: string | null;
  tax_code: string | null; // the account's default tax code, if any
  description: string | null;
  is_active: boolean;
  synced_at: string;
}

export interface ReckonTaxCode {
  list_id: string;
  name: string; // e.g. NCG
  description: string | null;
  is_taxable: boolean;
  purchase_rate_percent: number | null; // e.g. 10 for NCG, 0 for NCF; null when Reckon gives no rate
  is_active: boolean;
  synced_at: string;
}

export interface ReckonItem {
  list_id: string;
  full_name: string;
  item_type: string; // Service, Inventory, NonInventory, OtherCharge ...
  description: string | null; // purchase description when there is one
  purchase_tax_code: string | null;
  is_active: boolean;
  synced_at: string;
}

export interface ReckonClass {
  list_id: string;
  full_name: string;
  is_active: boolean;
  synced_at: string;
}

export interface RefData {
  suppliers: ReckonSupplier[];
  accounts: ReckonAccount[];
  taxCodes: ReckonTaxCode[];
  items: ReckonItem[];
  classes: ReckonClass[];
}

// ---------------------------------------------------------------------------------------------------------------------
// What the app has learnt about each supplier
// ---------------------------------------------------------------------------------------------------------------------
export interface SupplierSettings {
  supplier_list_id: string;
  line_mode: LineMode;
  default_account_list_id: string | null;
  default_class_list_id: string | null;
  default_tax_code: string | null; // null = follow what the invoice shows
  notes: string | null; // plain-English reading notes handed to the AI for this supplier's documents
  bank_bsb: string | null; // payment details last confirmed by a person, digits only
  bank_account: string | null;
  updated_at: string;
}

/** "For this supplier, a line reading X is coded to account Y with tax code Z." Learnt when a person approves a bill. */
export interface SupplierLineRule {
  id: string;
  supplier_list_id: string;
  match_text: string; // normalised description (see normaliseDescription)
  target: LineTarget;
  account_list_id: string | null;
  item_list_id: string | null;
  class_list_id: string | null;
  tax_code: string | null;
  uses: number;
  updated_at: string;
}

/** "A document printed with this name / ABN belongs to this Reckon supplier." Learnt when a person picks the supplier. */
export interface SupplierAlias {
  id: string;
  alias: string; // normalised printed name
  abn: string | null;
  supplier_list_id: string;
  created_at: string;
}

// ---------------------------------------------------------------------------------------------------------------------
// Settings and the Reckon connection
// ---------------------------------------------------------------------------------------------------------------------
export interface AppSettings {
  gst_tax_code: string; // tax code for purchases with GST, normally NCG
  gst_free_tax_code: string; // tax code for GST-free purchases, normally NCF
  amounts_mode: "net" | "gross"; // how amounts are sent to Reckon; net (excluding GST) is the safe default
  ap_account_list_id: string | null; // Accounts Payable account to use; null lets Reckon pick its default
  unknown_grace_minutes: number; // how long a send may stay unconfirmed before "not found in Reckon" means it failed
  /**
   * Reckon's own "use supplier tax code" preference, copied with the lists (never set by staff). When true, Reckon
   * takes a bill line's tax code from the supplier and works the GST out itself, ignoring the GST amount it is sent,
   * so a bill whose GST is not Reckon's own sum can land with a different total. null until Reckon has said.
   */
  reckon_uses_supplier_tax_code: boolean | null;
}

/**
 * The single Reckon connection. Only the server (service role) can read this table.
 * Fields ending in `_enc` are encrypted with SECRETS_KEY (see lib/crypto).
 */
export interface ReckonConnection {
  id: 1;
  access_token_enc: string | null;
  access_token_expires_at: string | null;
  refresh_token_enc: string | null;
  refresh_token_obtained_at: string | null;
  file_path: string | null; // e.g. Q:\G&T Chickens.QBW
  file_username: string | null;
  file_password_enc: string | null;
  connected_by: string | null; // staff.id
  connected_at: string | null;
  company_name: string | null; // the company name Reckon reported when the connection was last tested
  last_sync_at: string | null;
  last_sync_error: string | null;
  /**
   * When the scheduled 6:05 am weekday copy of the lists (supabase/cron.sql, POST /api/cron {job: "sync"}) last
   * reached the app with the right secret, whatever became of the copy itself. Recorded so that a scheduled job that
   * has stopped arriving (a wrong secret or address in cron.sql) can be noticed.
   */
  last_sync_job_at: string | null;
  /**
   * A request other than a bill send that Reckon is still working on (HTTP 202). Nothing else may be sent to Reckon
   * until it has been collected; `pending_request_purpose` says what to do with the answer.
   */
  pending_request_id: string | null;
  pending_request_purpose: "sync" | "duplicate_check" | "test" | "reconcile" | null;
  pending_request_started_at: string | null;
  consecutive_errors: number; // processing errors in a row; sending pauses when this gets high
  paused_until: string | null;
  last_error: string | null;
  updated_at: string;
}

/** What the browser is allowed to know about the connection. */
export interface ReckonConnectionStatus {
  connected: boolean; // has a refresh token
  file_path: string | null;
  file_username: string | null;
  has_file_password: boolean;
  connected_at: string | null;
  company_name: string | null;
  last_sync_at: string | null;
  last_sync_error: string | null;
  sync_in_progress: boolean;
  /** When the scheduled weekday copy of the lists last arrived (see ReckonConnection.last_sync_job_at). */
  last_sync_job_at: string | null;
  /**
   * The scheduled weekday 6:05 am copy of the lists that should have arrived by now and did not: the time it was
   * due. null when the latest one arrived, or when it is not yet worth a warning (see lib/reckon/schedule).
   */
  sync_job_missed_at: string | null;
  paused_until: string | null;
  last_error: string | null;
  refresh_token_obtained_at: string | null;
}

// ---------------------------------------------------------------------------------------------------------------------
// Audit trail
// ---------------------------------------------------------------------------------------------------------------------
export interface BillEvent {
  id: string;
  bill_id: string | null;
  document_id: string | null;
  actor_id: string | null; // staff.id; null for the system
  actor_name: string | null;
  type: string; // uploaded, read, edited, approved, unapproved, sent, posted, post_failed, reconciled, discarded, restored ...
  detail: string | null;
  created_at: string;
}

// ---------------------------------------------------------------------------------------------------------------------
// Checks shown to the reviewer
// ---------------------------------------------------------------------------------------------------------------------
export interface Issue {
  code: string; // stable machine code, e.g. "total_mismatch"
  level: "error" | "warning"; // errors block approval; warnings must be ticked off
  message: string; // plain language, complete sentence
  line?: number; // BillLine.position when it is about one line
  field?: string; // Bill field name when it is about one field
  /**
   * On a warning: what a tick against it is recorded as (lib/bills/ticks). The code, then "#" and a fingerprint of
   * what this warning is about, so a tick given for one warning is never taken for another with the same code.
   */
  key?: string;
}
