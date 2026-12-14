/**
 * The contract between the browser and the route handlers under /api. Every mutation goes through one of these
 * routes (the browser never writes to the database directly); the server checks the signed-in staff member first.
 *
 * Errors: any non-2xx answer has the body `ApiError`. `error` is a complete plain-language sentence that can be shown
 * to staff as it is.
 */

import type {
  AppSettings,
  Bill,
  BillEvent,
  BillListItem,
  BillStatus,
  BillWithLines,
  DocumentRow,
  Issue,
  LineMode,
  NewBillLine,
  PostAttempt,
  ReckonConnectionStatus,
  ReckonLogEntryShown,
  ReckonSupplier,
  SupplierLineRule,
  SupplierSettings,
} from "@/lib/types";
import type { FiguresRead } from "@/lib/bills/derive";
import type { BillPatch } from "@/lib/repo/types";
import type { CompanyFile } from "@/lib/reckon/types";

export interface ApiError {
  error: string;
  code?: string; // machine code where the UI reacts differently: "stale", "duplicate_file", "not_approvable", "busy" ...
}

// --- documents -------------------------------------------------------------------------------------------------------

/** POST /api/documents — called after the browser has uploaded the file to the `bill-documents` bucket. */
export interface RegisterDocumentBody {
  storage_path: string;
  file_name: string;
  content_type: string;
  size_bytes: number;
  allow_duplicate?: boolean; // set after staff confirm "upload it again anyway"
}
export interface RegisterDocumentResponse {
  document: DocumentRow;
}
/** 409 from POST /api/documents when the same file is already here. */
export interface DuplicateFileError extends ApiError {
  code: "duplicate_file";
  duplicate_of: DocumentRow;
  bill_ids: string[];
}

/** POST /api/documents/[id]/read — has the AI read the document and creates the draft bill(s). Can take a minute. */
export interface ReadDocumentResponse {
  document: DocumentRow;
  bill_ids: string[];
}

/** GET /api/documents?status=uploaded,reading,failed,no_bill — documents that have not (yet) become bills. */
export interface DocumentsResponse {
  documents: DocumentRow[];
}
// DELETE /api/documents/[id] — removes a document that has no bills (a failed read, a statement). 204.

// --- bills -----------------------------------------------------------------------------------------------------------

/** GET /api/bills?status=needs_review,approved&search=&supplier=&limit= */
export interface BillsResponse {
  bills: BillListItem[];
  counts: Record<BillStatus, number>;
}

/** GET /api/bills/[id] */
export interface BillDetail {
  bill: BillWithLines;
  issues: Issue[];
  document: DocumentRow | null;
  document_url: string | null; // short-lived signed link to the original file
  supplier: ReckonSupplier | null;
  supplier_settings: SupplierSettings | null;
  candidates: Array<{ list_id: string; name: string; score: number }>; // likely suppliers when none is matched
  duplicates: Bill[]; // other bills here with the same supplier and Ref No.
  attempts: PostAttempt[];
  events: BillEvent[];
  next_id: string | null; // the next bill waiting to be checked, for "approve and next"
  /**
   * The figures the reader itself found on the document (lib/bills/derive figuresRead), worked out on the server.
   * The review screen marks a total box "Not read from the document" from these. The page sends the browser the bill
   * without its reading (bill.extraction is null there), so the marks must not depend on it. Null: no reading.
   */
  figures_read: FiguresRead | null;
}

/**
 * PUT /api/bills/[id] — save edits. 409 with code "stale" when someone else saved first.
 * Saving always leaves the bill "to check": a bill that was approved, or that Reckon did not take, loses its approval
 * when it is changed and is not sent until someone approves it again as it now stands.
 */
export interface SaveBillBody {
  version: number;
  patch: BillPatch;
  lines?: NewBillLine[]; // when present, replaces all lines
}
export interface SaveBillResponse {
  bill: BillWithLines;
  issues: Issue[];
  /**
   * Set by a save (PUT, rederive) that took the bill out of "approved" or "not sent" and put it back in the list to
   * be checked, as every save of such a bill does: which of the two it had been. The screen says so in plain words,
   * whatever it believed the bill's status to be when Save was pressed.
   */
  back_to_check_from?: "approved" | "post_failed";
}

/**
 * POST /api/bills/[id]/rederive — rebuild the lines from the AI's reading: after switching between summary and
 * line-by-line, or after choosing a different supplier (so that supplier's usual coding applies).
 */
export interface RederiveBody {
  version: number;
  line_mode: LineMode;
}

/**
 * POST /api/bills/[id]/approve — saves any last edits, re-checks everything, and marks the bill ready to send.
 * 422 with code "not_approvable" and the issues when a check fails. The edits are saved first, so a refused approval
 * leaves the bill "to check" like any other save: a bill Reckon did not take ("not sent") is then back in the list to
 * be checked, and is not sent until an approval succeeds.
 */
export interface ApproveBody extends SaveBillBody {
  /**
   * The warnings the reviewer ticked, each by its `Issue.key` (the warning exactly as it was shown), not by its code.
   * A tick counts only while a warning with that key is still there, when the bill is approved and again when it is sent.
   */
  acknowledged: string[];
}
export interface NotApprovableError extends ApiError {
  code: "not_approvable";
  /**
   * Everything the checks found for the bill as it now stands. A warning among them whose `key` is not one of the
   * `acknowledged` keys that were sent still needs its tick: either it was never ticked, or it is not the warning
   * that was ticked any more (the screen says which, see components/review/editorModel lapsedTickCodes).
   */
  issues: Issue[];
  bill?: BillWithLines; // the bill as saved (the edits sent with the approval were kept, so its version and perhaps its status have moved on)
}
// POST /api/bills/[id]/unapprove — back to needs_review (from approved or post_failed). Answers SaveBillResponse.
// POST /api/bills/[id]/discard  { reason: string } — answers SaveBillResponse.
// POST /api/bills/[id]/restore — discarded back to needs_review. Answers SaveBillResponse.

/**
 * POST /api/bills/[id]/recheck — looks in Reckon for a bill whose send was never confirmed ("Checking with Reckon")
 * and settles it one way or the other. The body is optional. Answers SaveBillResponse: the bill as it now stands.
 * Any staff member may ask; `give_up: true` (stop waiting and treat the send as not having happened, so the bill can
 * be sent again) is for an admin only, 403 with code "admin_only" otherwise. Can take a few minutes.
 *
 * Either way Reckon is asked first, for the bill's supplier and Ref No., and a bill carrying the reference this app
 * wrote in its Memo is marked "posted", never "not sent". When Reckon answers that lookup with an error (the supplier
 * was merged or removed there, say), a plain recheck changes nothing and says so (409, code "failed"); with `give_up` Reckon is then
 * asked by the Ref No. alone, and only if nothing of this app's is there does the bill become "post_failed". When
 * Reckon cannot be asked at all, nothing changes.
 */
export interface RecheckBody {
  give_up?: boolean;
}
export type RecheckResponse = SaveBillResponse;

/**
 * POST /api/bills/[id]/checked — a person says that what is recorded against a bill already in Reckon (Reckon's total
 * differs from the bill's, Reckon holds it twice ...) has been dealt with in Reckon. `seen` is that note exactly as
 * they were shown it: if the bill says something else by now, nothing is cleared (409, code "stale"). Any signed-in
 * staff member; who did it goes into the bill's history. Answers SaveBillResponse: the bill as it now stands.
 */
export interface CheckedInReckonBody {
  seen: string;
}

// --- sending to Reckon -------------------------------------------------------------------------------------------------

/** POST /api/reckon/post — send approved bills to Reckon in one request. Can take a few minutes. */
export interface PostBillsBody {
  bill_ids: string[];
}
export interface PostResult {
  bill_id: string;
  status: BillStatus; // where the bill ended up: posted, posting (Reckon still working), post_failed, post_unknown ...
  message: string | null; // plain-language explanation when it is not simply "posted"
  /**
   * Set for a bill that is in Reckon but not as it should be: what a person has to check there (Reckon's total is
   * not the bill's, say; see lib/bills/inReckon). null when there is nothing to check. This is not `message`, which
   * for a posted bill may just as well be a harmless remark ("this was already in Reckon from an earlier send"):
   * a send whose results carry one of these is never reported as "nothing more to do".
   */
  check_in_reckon: string | null;
}
export interface PostBillsResponse {
  results: PostResult[];
}

/**
 * POST /api/reckon/tick — housekeeping the browser calls every few seconds while anything is in flight (and a
 * scheduled job calls regardless): collects answers Reckon was still working on, checks unconfirmed sends against
 * Reckon, finishes a pending sync, and releases documents stuck in "reading".
 */
export interface TickResponse {
  changed: number; // how many bills/documents changed state; the UI refreshes when this is above zero
  in_flight: number; // bills still posting or unconfirmed, plus documents being read right now
}

// --- Reckon connection (admin) -------------------------------------------------------------------------------------------

/** GET /api/reckon/status */
export interface ReckonStatusResponse extends ReckonConnectionStatus {
  configured: boolean; // the hosting environment has the Reckon keys
  missing_env: string[]; // names of the settings that are missing, for the setup screen
}
// GET /api/reckon/connect — browser navigation; redirects to Reckon's sign-in. Admin only.
// GET /api/reckon/callback — Reckon redirects back here; ends at /settings?reckon=connected or ?reckon_error=...
/** GET /api/reckon/files */
export interface CompanyFilesResponse {
  files: CompanyFile[];
}
/** PUT /api/reckon/connection */
export interface SaveConnectionBody {
  file_path: string;
  file_username: string;
  file_password?: string; // omitted = keep the stored one
}
/** POST /api/reckon/test — asks Reckon for the company name using the saved details. */
export interface TestConnectionResponse {
  ok: boolean;
  company_name: string | null;
  message: string;
}
/** POST /api/reckon/sync — copies suppliers, accounts, tax codes, items and classes from Reckon. */
export interface SyncResponse {
  ok: boolean;
  pending: boolean; // Reckon is still working; the tick will finish it
  counts: { suppliers: number; accounts: number; taxCodes: number; items: number; classes: number } | null;
  message: string;
}
// POST /api/reckon/disconnect — forgets the tokens and company-file password. Admin only. 204.
// POST /api/reckon/resume — clears a pause after repeated errors. Admin only. 204.
/** GET /api/reckon/log — request_xml and response_xml cut to their first few thousand characters (cut_short says so). */
export interface ReckonLogResponse {
  entries: ReckonLogEntryShown[];
}
/** GET /api/reckon/log/[id] — one entry in full (cut only if it is too big to send at all). Admin only. */
export interface ReckonLogEntryResponse {
  entry: ReckonLogEntryShown;
}
/** POST /api/reckon/suppliers — creates a supplier in Reckon and in the local list. */
export interface CreateSupplierBody {
  name: string;
  abn?: string;
}
export interface CreateSupplierResponse {
  supplier: ReckonSupplier;
}

// --- suppliers and settings --------------------------------------------------------------------------------------------

/** GET /api/suppliers/[listId] */
export interface SupplierDetail {
  supplier: ReckonSupplier;
  settings: SupplierSettings | null;
  rules: SupplierLineRule[];
}
/** PUT /api/suppliers/[listId] — body is the fields to change; answers the saved SupplierSettings. */
export type SaveSupplierSettingsBody = Partial<Omit<SupplierSettings, "supplier_list_id" | "updated_at">>;
// DELETE /api/suppliers/rules/[id] — forget one learnt line rule. 204.

/** GET /api/settings (any staff) and PUT /api/settings (admin; body is the fields to change). */
export type SettingsResponse = AppSettings;
