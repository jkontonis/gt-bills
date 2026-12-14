/**
 * The refusals a caller may want to tell apart from "the database is broken". Both implementations of the Repo
 * (lib/repo/supabase and lib/repo/memory) throw exactly these, with the same wording.
 *
 * StaleVersionError lives in lib/repo/types (it is part of the contract) and is re-exported here so everything can
 * be imported from one place.
 */
import type { BillStatus } from "@/lib/types";
import { StaleVersionError } from "./types";

export { StaleVersionError };

const NOT_EDITABLE: Record<string, string> = {
  posting: "This bill is being sent to Reckon right now, so it cannot be changed.",
  post_unknown: "This bill has been sent to Reckon and is waiting to be confirmed, so it cannot be changed yet.",
  posted: "This bill is already in Reckon, so it can no longer be changed here.",
  discarded: "This bill has been discarded. Restore it before changing it.",
};

/**
 * saveBill on a bill that is not needs_review, approved or post_failed (SQLSTATE GT002 from save_bill).
 * The message can be shown to staff as it is.
 */
export class BillNotEditableError extends Error {
  /** The status the bill was found in, when known. */
  readonly status: BillStatus | null;
  constructor(status: BillStatus | null) {
    super((status && NOT_EDITABLE[status]) || "This bill can no longer be changed.");
    this.name = "BillNotEditableError";
    this.status = status;
  }
}

/** An update aimed at a row that is not there (a bill, a document or a send attempt that does not exist). */
export class NotFoundError extends Error {
  constructor(what: "Bill" | "Document" | "Send attempt") {
    super(`${what} not found.`);
    this.name = "NotFoundError";
  }
}

/**
 * The database refused or failed: a constraint (a second document at the same storage path, an attempt for a bill
 * that does not exist), no connection, a missing table. `code` is the Postgres SQLSTATE when there is one
 * (23505 unique, 23503 foreign key, 23514 check). The in-memory Repo raises the same class with the code the real
 * database would give. The message carries the database's own words and is for logs, not for staff.
 */
export class RepoDatabaseError extends Error {
  readonly code: string | null;
  constructor(message: string, code: string | null = null) {
    super(message);
    this.name = "RepoDatabaseError";
    this.code = code;
  }
}

/**
 * What a caller handed the Repo cannot be stored as it is: an amount that is not whole cents, a date that is not
 * yyyy-mm-dd, a status the app does not know, two lines in the same position, a secret that is not encrypted.
 * Raised before anything is written. The message is for developers and logs, not for staff.
 */
export class RepoInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RepoInputError";
  }
}
