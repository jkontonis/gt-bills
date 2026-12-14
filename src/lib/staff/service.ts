/**
 * The staff list and the sign-ins that go with it (S-2). Server only: the /api/staff routes and the Settings page call
 * these with the real stores (./supabase); the tests call them with stand-ins.
 *
 * The rules, enforced here rather than on the screen:
 *   - Adding a person puts their row on the list and makes their sign-in in Supabase Auth: confirmed, with no
 *     password (auth.admin.createUser({ email, email_confirm: true })), and linked to the row by its id. Nobody can
 *     make a sign-in any other way once "Allow new users to sign up" is off.
 *   - Switching a person off blocks their sign-in (a ban in Supabase Auth), so they cannot sign in at all; the row is
 *     changed first, which already shuts them out of the app (the database's is_staff() needs `active`). Switching
 *     them back on lifts the block.
 *   - Removing a person (only someone who has never signed in) takes the row off and deletes the sign-in.
 *   - An email address can be corrected only until the person has signed in; the sign-in's address follows.
 *   - An admin cannot take away their own admin role, switch themselves off or remove themselves.
 *   - A sign-in the app did not make (unconfirmed: a sign-up from outside) is never linked; "Fix sign-in" deletes it
 *     and makes a proper one.
 * When the row is saved but the sign-in service does not answer, the answer says so (`warning`) and the row shows
 * "Set up sign-in" or "Fix sign-in", which runs setUpSignIn to bring it into line.
 */
import { z } from "zod";
import { ApiFailure, badRequest, notFound } from "@/lib/api/server";
import type { Staff } from "@/lib/types";
import {
  MAX_STAFF_EMAIL,
  MAX_STAFF_NAME,
  STAFF_EMAIL,
  tidyStaffEmail,
  tidyStaffName,
  type AddStaffBody,
  type SaveStaffBody,
  type SignInState,
  type StaffChangeResult,
  type StaffList,
  type StaffMember,
  type StaffRemoveResult,
} from "./types";

// ---------------------------------------------------------------------------------------------------------------------
// What this needs from outside
// ---------------------------------------------------------------------------------------------------------------------
/** A sign-in in Supabase Auth, as much of it as the rules need. */
export interface SignInAccount {
  id: string;
  /** In lower case. */
  email: string;
  /** Email address confirmed. The app only makes confirmed sign-ins. */
  confirmed: boolean;
  /** When the person last signed in; null if they never have. */
  lastSignInAt: string | null;
  /** Blocked from signing in (banned until some time in the future). */
  blocked: boolean;
}

/** Supabase Auth's admin side. Every method throws SignInServiceError when the service does not answer properly. */
export interface SignIns {
  list(): Promise<SignInAccount[]>;
  /** Makes a confirmed sign-in with no password. Null when there is already one for this address. */
  create(email: string): Promise<SignInAccount | null>;
  setEmail(id: string, email: string): Promise<SignInAccount>;
  setBlocked(id: string, blocked: boolean): Promise<void>;
  remove(id: string): Promise<void>;
  /** True when anyone can still make a sign-in for themselves ("Allow new users to sign up" is on). */
  signUpsOpen(): Promise<boolean>;
}

export type StaffPatch = Partial<Pick<Staff, "email" | "full_name" | "role" | "active" | "user_id">>;

/** The public.staff table, written with the service role. Database failures other than the ones named here throw. */
export interface StaffRows {
  list(): Promise<Staff[]>;
  get(id: string): Promise<Staff | null>;
  insert(row: AddStaffBody): Promise<Staff | "duplicate">;
  /** Null when there is no such row. */
  update(id: string, patch: StaffPatch): Promise<Staff | "duplicate" | null>;
  /** "in_use" when other records point at the person (bills they handled). */
  remove(id: string): Promise<"removed" | "in_use" | "missing">;
}

export interface StaffDeps {
  rows: StaffRows;
  signIns: SignIns;
}

/** The sign-in service (Supabase Auth) did not answer, or answered with something other than what was asked. */
export class SignInServiceError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "SignInServiceError";
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Sentences
// ---------------------------------------------------------------------------------------------------------------------
export const STAFF_SENTENCES = {
  duplicate: "That email address is already on the list.",
  notFound: "That person is no longer on the list. Refresh the page.",
  selfRole: "You cannot take away your own admin role. Another admin can.",
  selfOff: "You cannot switch yourself off. Another admin can.",
  selfRemove: "You cannot remove yourself from the list. Another admin can.",
  emailLocked: "The email address cannot be changed once the person has signed in. Add them again under the new address and untick Active here.",
  hasSignedIn: "This person has signed in before, so they cannot be removed. Untick Active to stop them signing in.",
  inUse: "This person has handled bills, so they cannot be removed. Untick Active to stop them signing in.",
  serviceDown: "The sign-in service did not answer, so nothing was changed. Try again in a minute.",
  badEmail: "That does not look like an email address.",
  noName: "Enter the person's name.",
} as const;

const addedWithoutSignIn = (name: string) =>
  `${name} was added, but their sign-in could not be set up just now. Press "Set up sign-in" on their row in a minute.`;
const savedWithoutSignIn = (name: string) =>
  `The change was saved, but ${name}'s sign-in could not be updated just now. Press "Fix sign-in" on their row in a minute.`;
const removedButSignInLeft = (name: string) =>
  `${name} was taken off the list, but their sign-in could not be deleted just now. They still cannot use the app.`;

// ---------------------------------------------------------------------------------------------------------------------
// What the routes accept
// ---------------------------------------------------------------------------------------------------------------------
// Only the shape is checked here; the service checks the values (cleanEmail, cleanName) so that what is wrong can be
// said in a sentence.
const role = z.enum(["admin", "user"]);
export const addStaffBody: z.ZodType<AddStaffBody> = z.object({
  email: z.string().max(MAX_STAFF_EMAIL * 4),
  full_name: z.string().max(MAX_STAFF_NAME * 4),
  role: role.default("user"),
});
export const saveStaffBody: z.ZodType<SaveStaffBody> = z.object({
  email: z.string().max(MAX_STAFF_EMAIL * 4).optional(),
  full_name: z.string().max(MAX_STAFF_NAME * 4).optional(),
  role: role.optional(),
  active: z.boolean().optional(),
});

function cleanEmail(value: string): string {
  const email = tidyStaffEmail(value);
  if (email.length > MAX_STAFF_EMAIL || !STAFF_EMAIL.test(email)) throw badRequest(STAFF_SENTENCES.badEmail);
  return email;
}

function cleanName(value: string): string {
  const name = tidyStaffName(value).slice(0, MAX_STAFF_NAME).trim();
  if (!name) throw badRequest(STAFF_SENTENCES.noName);
  return name;
}

// ---------------------------------------------------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------------------------------------------------
/** The person's sign-in: the one linked to the row, or else one under the row's address. */
export function accountFor(row: Staff, accounts: SignInAccount[]): SignInAccount | null {
  return (row.user_id ? accounts.find((a) => a.id === row.user_id) : undefined) ?? accounts.find((a) => a.email === tidyStaffEmail(row.email)) ?? null;
}

export function signInStateOf(row: Staff, account: SignInAccount | null): SignInState {
  if (!row.active) return account && !account.blocked ? "out_of_step" : "ready";
  if (!account) return "not_set_up";
  if (!account.confirmed || account.blocked || account.email !== tidyStaffEmail(row.email) || row.user_id !== account.id) return "out_of_step";
  return "ready";
}

function member(row: Staff, accounts: SignInAccount[] | null): StaffMember {
  if (!accounts) return { ...row, signed_in: null, sign_in: "unknown" };
  const account = accountFor(row, accounts);
  return { ...row, signed_in: !!account?.lastSignInAt, sign_in: signInStateOf(row, account) };
}

async function accountsOrNull(deps: StaffDeps): Promise<SignInAccount[] | null> {
  try {
    return await deps.signIns.list();
  } catch (e) {
    console.error("[gt-bills] staff: the sign-in service could not list the sign-ins", describe(e));
    return null;
  }
}

/** Accounts, or the 503 answer when they are needed to decide and cannot be had. */
async function accountsOrRefuse(deps: StaffDeps): Promise<SignInAccount[]> {
  const accounts = await accountsOrNull(deps);
  if (!accounts) throw new ApiFailure(503, STAFF_SENTENCES.serviceDown, "sign_in_service");
  return accounts;
}

/** The list for Settings > Staff, sorted active first, then by name. */
export async function listStaff(deps: StaffDeps): Promise<StaffList> {
  const rows = await deps.rows.list();
  const accounts = await accountsOrNull(deps);
  let open: boolean | null = null;
  try {
    open = await deps.signIns.signUpsOpen();
  } catch (e) {
    console.warn("[gt-bills] staff: could not ask whether sign-ups are open", describe(e));
  }
  const members = rows
    .map((row) => member(row, accounts))
    .sort((a, b) => Number(b.active) - Number(a.active) || a.full_name.localeCompare(b.full_name, "en-AU", { sensitivity: "base" }));
  return { members, sign_ins_checked: accounts !== null, sign_ups_open: open };
}

// ---------------------------------------------------------------------------------------------------------------------
// Bringing a sign-in into line with its row
// ---------------------------------------------------------------------------------------------------------------------
/**
 * Makes the sign-in match the row: for someone active, a confirmed, unblocked sign-in under their address, linked to
 * the row; for someone switched off, no sign-in that works. Throws SignInServiceError when the service fails.
 */
async function bringIntoLine(deps: StaffDeps, row0: Staff, accounts: SignInAccount[]): Promise<{ row: Staff; account: SignInAccount | null }> {
  let row = row0;
  let account = accountFor(row, accounts);
  if (!row.active) {
    if (account && !account.blocked) {
      await deps.signIns.setBlocked(account.id, true);
      account = { ...account, blocked: true };
    }
    return { row, account };
  }

  for (let attempt = 0; attempt < 2 && (!account || !account.confirmed); attempt += 1) {
    // Not made by the app (the app makes them confirmed), so it may carry a password someone else chose. It has never
    // been used: an unconfirmed sign-in cannot sign in while sign-ups are off.
    if (account && !account.confirmed) {
      await deps.signIns.remove(account.id);
      account = null;
    }
    account = (await deps.signIns.create(tidyStaffEmail(row.email))) ?? accountFor(row, await deps.signIns.list());
  }
  if (!account || !account.confirmed) throw new SignInServiceError("a sign-in could not be made for this address");

  if (account.email !== tidyStaffEmail(row.email) && !account.lastSignInAt) {
    account = await deps.signIns.setEmail(account.id, tidyStaffEmail(row.email));
  }
  if (account.blocked) {
    await deps.signIns.setBlocked(account.id, false);
    account = { ...account, blocked: false };
  }
  if (row.user_id !== account.id) {
    const linked = await deps.rows.update(row.id, { user_id: account.id });
    if (!linked || linked === "duplicate") throw new SignInServiceError("the sign-in could not be linked to the row");
    row = linked;
  }
  return { row, account };
}

/** The accounts, with `account` as it is now in place of what was listed. */
function withAccount(accounts: SignInAccount[], account: SignInAccount | null): SignInAccount[] {
  return account ? [account, ...accounts.filter((a) => a.id !== account.id)] : accounts;
}

/**
 * Brings the row's sign-in into line, and says so in a warning (rather than failing: the row is saved) when the
 * service lets it down. `mustSettle` false (a change of name or role) leaves out the warning when the service could
 * not even be asked, since nothing about the sign-in needed to change.
 */
async function settle(deps: StaffDeps, row: Staff, accounts: SignInAccount[] | null, warning: (name: string) => string, mustSettle = true): Promise<StaffChangeResult> {
  if (accounts) {
    try {
      const done = await bringIntoLine(deps, row, accounts);
      return { member: member(done.row, withAccount(accounts, done.account)), warning: null };
    } catch (e) {
      console.error(`[gt-bills] staff: the sign-in for staff row ${row.id} could not be brought into line`, describe(e));
    }
  } else if (!mustSettle) {
    return { member: member(row, null), warning: null };
  }
  const fresh = (await deps.rows.get(row.id)) ?? row;
  return { member: member(fresh, await accountsOrNull(deps)), warning: warning(fresh.full_name) };
}

// ---------------------------------------------------------------------------------------------------------------------
// Changing
// ---------------------------------------------------------------------------------------------------------------------
/** POST /api/staff */
export async function addStaff(deps: StaffDeps, body: AddStaffBody): Promise<StaffChangeResult> {
  const row = await deps.rows.insert({ email: cleanEmail(body.email), full_name: cleanName(body.full_name), role: body.role });
  if (row === "duplicate") throw new ApiFailure(409, STAFF_SENTENCES.duplicate, "duplicate");
  return settle(deps, row, await accountsOrNull(deps), addedWithoutSignIn);
}

/** PATCH /api/staff/[id] */
export async function saveStaff(deps: StaffDeps, me: Staff, id: string, body: SaveStaffBody): Promise<StaffChangeResult> {
  const row = await deps.rows.get(id);
  if (!row) throw notFound(STAFF_SENTENCES.notFound);
  const mine = row.id === me.id;
  if (mine && body.role !== undefined && body.role !== row.role && row.role === "admin") throw new ApiFailure(409, STAFF_SENTENCES.selfRole, "self");
  if (mine && body.active === false && row.active) throw new ApiFailure(409, STAFF_SENTENCES.selfOff, "self");

  const patch: StaffPatch = {};
  const name = body.full_name === undefined ? undefined : cleanName(body.full_name);
  if (name !== undefined && name !== row.full_name) patch.full_name = name;
  if (body.role !== undefined && body.role !== row.role) patch.role = body.role;
  if (body.active !== undefined && body.active !== row.active) patch.active = body.active;

  let accounts: SignInAccount[] | null = null;
  const email = body.email === undefined ? undefined : cleanEmail(body.email);
  if (email !== undefined && email !== tidyStaffEmail(row.email)) {
    // whether they have signed in decides it, so the sign-in service has to answer first
    accounts = await accountsOrRefuse(deps);
    if (accountFor(row, accounts)?.lastSignInAt) throw new ApiFailure(409, STAFF_SENTENCES.emailLocked, "email_locked");
    patch.email = email;
  }

  let saved = row;
  if (Object.keys(patch).length > 0) {
    const updated = await deps.rows.update(id, patch);
    if (updated === "duplicate") throw new ApiFailure(409, STAFF_SENTENCES.duplicate, "duplicate");
    if (!updated) throw notFound(STAFF_SENTENCES.notFound);
    saved = updated;
  }
  return settle(deps, saved, accounts ?? (await accountsOrNull(deps)), savedWithoutSignIn, patch.active !== undefined || patch.email !== undefined);
}

/** POST /api/staff/[id]/sign-in: "Set up sign-in" and "Fix sign-in". Refuses (nothing changed) when the service is down. */
export async function setUpSignIn(deps: StaffDeps, id: string): Promise<StaffChangeResult> {
  const row = await deps.rows.get(id);
  if (!row) throw notFound(STAFF_SENTENCES.notFound);
  const accounts = await accountsOrRefuse(deps);
  try {
    const done = await bringIntoLine(deps, row, accounts);
    return { member: member(done.row, withAccount(accounts, done.account)), warning: null };
  } catch (e) {
    if (e instanceof ApiFailure) throw e;
    console.error(`[gt-bills] staff: setting up the sign-in for staff row ${row.id} failed`, describe(e));
    throw new ApiFailure(503, STAFF_SENTENCES.serviceDown, "sign_in_service");
  }
}

/** DELETE /api/staff/[id]: only someone who has never signed in. Their sign-in is deleted with them. */
export async function removeStaff(deps: StaffDeps, me: Staff, id: string): Promise<StaffRemoveResult> {
  if (id === me.id) throw new ApiFailure(409, STAFF_SENTENCES.selfRemove, "self");
  const row = await deps.rows.get(id);
  if (!row) throw notFound(STAFF_SENTENCES.notFound);
  const account = accountFor(row, await accountsOrRefuse(deps));
  if (account?.lastSignInAt) throw new ApiFailure(409, STAFF_SENTENCES.hasSignedIn, "has_signed_in");

  const gone = await deps.rows.remove(id);
  if (gone === "in_use") throw new ApiFailure(409, STAFF_SENTENCES.inUse, "in_use");
  if (gone === "missing") throw notFound(STAFF_SENTENCES.notFound);
  if (!account) return { warning: null };
  try {
    await deps.signIns.remove(account.id);
    return { warning: null };
  } catch (e) {
    console.error(`[gt-bills] staff: the sign-in of removed staff row ${row.id} could not be deleted`, describe(e));
  }
  // not deleted: at least make sure it cannot be used (it has no staff row, so the app would turn it away anyway)
  try {
    await deps.signIns.setBlocked(account.id, true);
  } catch (e) {
    console.error(`[gt-bills] staff: the sign-in of removed staff row ${row.id} could not be blocked either`, describe(e));
  }
  return { warning: removedButSignInLeft(row.full_name) };
}

function describe(e: unknown): string {
  if (e instanceof Error) {
    const cause = (e as { cause?: unknown }).cause;
    return `${e.name}: ${e.message.slice(0, 300)}${cause instanceof Error ? ` (${cause.name}: ${cause.message.slice(0, 300)})` : ""}`;
  }
  return typeof e;
}
