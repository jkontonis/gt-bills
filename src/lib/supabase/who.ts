/**
 * Who is signed in, worked out from the two lookups that say so: the sign-in service ("which user is this session?")
 * and the staff list ("is that user on it?"). Either can fail to answer. A lookup that failed is not a "no": the
 * person is not signed out and is not "not on the staff list"; the app simply could not check, and says that.
 *
 *   signed out            { staff: null, email: null }         -> the sign-in page
 *   not on the list       { staff: null, email }               -> "Not on the staff list"
 *   switched off          { staff (active false), email }      -> "Not on the staff list"
 *   staff                 { staff, email }
 *   could not check       throws StaffCheckFailed              -> "cannot reach its database, try again" (never /not-staff)
 *
 * No Next or Supabase imports here, so it can be tested with plain stand-ins. lib/supabase/server builds the real
 * lookups and exports currentStaff().
 */
import type { Staff } from "@/lib/types";

/** The app could not find out who is signed in (the sign-in service or the database did not answer properly). */
export class StaffCheckFailed extends Error {
  /** Which lookup failed. */
  readonly step: "sign-in" | "staff list";
  /** A sentence for staff. */
  readonly userMessage = "The app could not check who is signed in just now. This is usually a short interruption: wait a minute, then try again.";
  constructor(step: "sign-in" | "staff list", cause: unknown) {
    super(`Could not check who is signed in (${step}): ${describe(cause)}`);
    this.name = "StaffCheckFailed";
    this.step = step;
  }
}

export function isStaffCheckFailed(e: unknown): e is StaffCheckFailed {
  return e instanceof StaffCheckFailed || (typeof e === "object" && e !== null && (e as { name?: unknown }).name === "StaffCheckFailed");
}

function describe(cause: unknown): string {
  if (cause instanceof Error) return cause.message || cause.name;
  if (typeof cause === "object" && cause !== null) {
    const c = cause as { message?: unknown; code?: unknown; status?: unknown };
    return [c.code, c.status, c.message].filter((v) => typeof v === "string" || typeof v === "number").join(" ") || "no details";
  }
  return String(cause);
}

/** What a lookup's error looks like: Supabase's auth and database errors both fit. */
export interface LookupError {
  name?: string;
  status?: number;
  code?: string;
  message?: string;
}

/** The answers the sign-in service gives when the session is simply not good any more. */
const SIGNED_OUT_STATUSES = new Set([400, 401, 403, 404, 422]);

/**
 * True when the sign-in service's error means "nobody is signed in" (no session, or a session it no longer accepts);
 * false when it means the service could not be asked or could not answer (network, timeout, 5xx, too many requests).
 */
export function meansSignedOut(error: LookupError | null | undefined): boolean {
  if (!error) return true;
  if (error.name === "AuthSessionMissingError") return true;
  if (error.name === "AuthRetryableFetchError" || error.name === "AuthUnknownError") return false;
  return typeof error.status === "number" && SIGNED_OUT_STATUSES.has(error.status);
}

export interface WhoLookups {
  /** The user this session belongs to, as the sign-in service says. */
  getUser(): Promise<{ user: { id: string; email?: string | null } | null; error: LookupError | null }>;
  /** That user's row on the staff list, or null when there is none. */
  findStaff(userId: string): Promise<{ data: unknown; error: LookupError | null }>;
}

export interface Who {
  staff: Staff | null;
  email: string | null;
}

/** See the table at the top of this file. */
export async function whoIsThis(lookups: WhoLookups): Promise<Who> {
  let auth: Awaited<ReturnType<WhoLookups["getUser"]>>;
  try {
    auth = await lookups.getUser();
  } catch (e) {
    throw new StaffCheckFailed("sign-in", e);
  }
  const user = auth?.user ?? null;
  if (!user) {
    if (auth?.error && !meansSignedOut(auth.error)) throw new StaffCheckFailed("sign-in", auth.error);
    return { staff: null, email: null };
  }

  let row: Awaited<ReturnType<WhoLookups["findStaff"]>>;
  try {
    row = await lookups.findStaff(user.id);
  } catch (e) {
    throw new StaffCheckFailed("staff list", e);
  }
  // no row with no error is the only "not on the staff list"; an error is "could not check", whatever came with it
  if (!row || row.error) throw new StaffCheckFailed("staff list", row?.error ?? "no answer");
  const staff = row.data && typeof row.data === "object" ? (row.data as Staff) : null;
  // a signed-in user with no address on record is still signed in: the pages tell signed out by the missing email
  return { staff, email: user.email?.trim() || `user ${user.id}` };
}
