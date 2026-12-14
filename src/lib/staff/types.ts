/**
 * The staff list as Settings > Staff shows it, and what the /api/staff routes take and give back. No server imports:
 * the Staff tab uses these types and the browser-side checks too.
 *
 * Each person on the list has a sign-in in Supabase Auth, made by the server (lib/staff/service) when an admin adds
 * them: already confirmed and with no password, so the only way in is a code emailed to that address. Nobody can make
 * a sign-in for themselves ("Allow new users to sign up" is off in Supabase, and the sign-in screen asks with
 * shouldCreateUser: false).
 */
import type { Staff } from "@/lib/types";

/**
 * How a person's sign-in stands against their row on the list:
 *   ready        it matches: someone active can sign in, someone switched off cannot
 *   not_set_up   active, but no sign-in has been made yet (a row put in with SQL, or one whose sign-in failed to be made)
 *   out_of_step  there is a sign-in, but it does not match the row (blocked while active, open while switched off,
 *                not linked, under another address, or not made by the app)
 *   unknown      the sign-in service could not be asked just now
 */
export type SignInState = "ready" | "not_set_up" | "out_of_step" | "unknown";

export interface StaffMember extends Staff {
  /** True once the person has signed in at least once; null when the sign-in service could not be asked. */
  signed_in: boolean | null;
  sign_in: SignInState;
}

export interface StaffList {
  members: StaffMember[];
  /** False when the sign-in service could not be asked: the list is still shown, without the sign-in columns. */
  sign_ins_checked: boolean;
  /** True when Supabase still lets anyone make a sign-in ("Allow new users to sign up" is on); null when not known. */
  sign_ups_open: boolean | null;
}

/** What adding, changing or fixing a person answers with. */
export interface StaffChangeResult {
  member: StaffMember;
  /** Set when the change was saved but the person's sign-in could not be brought into line: says what to do next. */
  warning: string | null;
}

/** What removing a person answers with. */
export interface StaffRemoveResult {
  warning: string | null;
}

export type StaffRole = Staff["role"];

/** POST /api/staff */
export interface AddStaffBody {
  email: string;
  full_name: string;
  role: StaffRole;
}

/** PATCH /api/staff/[id]: only the fields to change. */
export interface SaveStaffBody {
  email?: string;
  full_name?: string;
  role?: StaffRole;
  active?: boolean;
}

export const STAFF_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const MAX_STAFF_EMAIL = 254;
export const MAX_STAFF_NAME = 120;
export const tidyStaffName = (s: string) => s.replace(/\s+/g, " ").trim();
export const tidyStaffEmail = (s: string) => s.trim().toLowerCase();

/** What the sign-in column says for a person. */
export function signInLabel(m: Pick<StaffMember, "active" | "signed_in" | "sign_in">): string {
  if (m.sign_in === "unknown") return "Could not check";
  if (m.sign_in === "not_set_up") return "No sign-in yet";
  if (m.sign_in === "out_of_step") return m.active ? "Sign-in needs fixing" : "Still able to sign in";
  return m.signed_in ? "Yes" : "Not yet";
}

/** The button that brings a person's sign-in into line, when one is needed. */
export function signInAction(m: Pick<StaffMember, "sign_in">): string | null {
  if (m.sign_in === "not_set_up") return "Set up sign-in";
  if (m.sign_in === "out_of_step") return "Fix sign-in";
  return null;
}
