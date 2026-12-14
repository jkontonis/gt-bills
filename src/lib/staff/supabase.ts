/**
 * The real stores behind lib/staff/service: the public.staff table and Supabase Auth's admin side, both through the
 * secret-key client. Server only.
 */
import type { SupabaseClient, User } from "@supabase/supabase-js";
import { publishableKey, supabaseUrl } from "@/lib/supabase/keys";
import { supabaseAdmin } from "@/lib/supabase/server";
import type { Staff } from "@/lib/types";
import { SignInServiceError, type SignInAccount, type SignIns, type StaffDeps, type StaffRows } from "./service";

/** How long a block lasts: Supabase Auth takes a duration, so "for good" is a hundred years. */
export const BLOCK_FOR_GOOD = "876000h";
const PAGE = 1000;
const MAX_PAGES = 50;

interface AuthErrorLike {
  name?: string;
  code?: string;
  status?: number;
  message?: string;
}

/** A sign-in as lib/staff/service sees it, from Supabase Auth's user record. */
export function accountFromUser(user: User, now = Date.now()): SignInAccount {
  const banned = user.banned_until ? Date.parse(user.banned_until) : NaN;
  return {
    id: user.id,
    email: (user.email ?? "").trim().toLowerCase(),
    confirmed: !!(user.email_confirmed_at ?? user.confirmed_at),
    lastSignInAt: user.last_sign_in_at ?? null,
    blocked: Number.isFinite(banned) && banned > now,
  };
}

function failed(what: string, error: AuthErrorLike | null | undefined): SignInServiceError {
  return new SignInServiceError(`${what}: ${[error?.code, error?.status, error?.message].filter(Boolean).join(" ") || "no answer"}`);
}

/** Supabase Auth refuses to make a second sign-in for an address that has one. */
export function alreadyRegistered(error: AuthErrorLike | null | undefined): boolean {
  return error?.code === "email_exists" || (error?.status === 422 && /already (been )?registered|already exists/i.test(error?.message ?? ""));
}

export function supabaseSignIns(client: SupabaseClient, fetchImpl: typeof fetch = fetch): SignIns {
  const admin = client.auth.admin;
  return {
    async list() {
      const out: SignInAccount[] = [];
      for (let page = 1; page <= MAX_PAGES; page += 1) {
        const { data, error } = await admin.listUsers({ page, perPage: PAGE });
        if (error) throw failed("listing the sign-ins", error);
        const users = data?.users ?? [];
        out.push(...users.map((u) => accountFromUser(u)));
        if (users.length < PAGE) return out;
      }
      throw new SignInServiceError(`more than ${PAGE * MAX_PAGES} sign-ins`);
    },
    async create(email) {
      // No password: the only way in is a code emailed to this address. Confirmed, because an unconfirmed sign-in
      // cannot be signed in to while sign-ups are off (and the database links only confirmed ones to the staff list).
      const { data, error } = await admin.createUser({ email, email_confirm: true });
      if (error) {
        if (alreadyRegistered(error)) return null;
        throw failed("making a sign-in", error);
      }
      if (!data?.user) throw new SignInServiceError("making a sign-in: no user came back");
      return accountFromUser(data.user);
    },
    async setEmail(id, email) {
      const { data, error } = await admin.updateUserById(id, { email, email_confirm: true });
      if (error || !data?.user) throw failed("changing a sign-in's address", error);
      return accountFromUser(data.user);
    },
    async setBlocked(id, blocked) {
      const { error } = await admin.updateUserById(id, { ban_duration: blocked ? BLOCK_FOR_GOOD : "none" });
      if (error) throw failed(blocked ? "blocking a sign-in" : "unblocking a sign-in", error);
    },
    async remove(id) {
      const { error } = await admin.deleteUser(id);
      if (error && !(error.status === 404 || error.code === "user_not_found")) throw failed("deleting a sign-in", error);
    },
    async signUpsOpen() {
      // Supabase Auth's public settings: what anyone holding the publishable key can find out anyway
      const answer = await fetchImpl(`${supabaseUrl().replace(/\/+$/, "")}/auth/v1/settings`, {
        headers: { apikey: publishableKey() },
        cache: "no-store",
        signal: AbortSignal.timeout(5000),
      });
      if (!answer.ok) throw new SignInServiceError(`reading the sign-in settings: ${answer.status}`);
      const settings = (await answer.json()) as { disable_signup?: unknown };
      if (typeof settings.disable_signup !== "boolean") throw new SignInServiceError("reading the sign-in settings: no disable_signup");
      return !settings.disable_signup;
    },
  };
}

const DUPLICATE = "23505";
const IN_USE = "23503";

export function supabaseStaffRows(client: SupabaseClient): StaffRows {
  const table = () => client.from("staff");
  return {
    async list() {
      const { data, error } = await table().select("*").order("full_name");
      if (error) throw new Error(`The staff list could not be read: ${error.message}`);
      return (data as Staff[] | null) ?? [];
    },
    async get(id) {
      const { data, error } = await table().select("*").eq("id", id).maybeSingle();
      if (error) throw new Error(`A staff row could not be read: ${error.message}`);
      return (data as Staff | null) ?? null;
    },
    async insert(row) {
      const { data, error } = await table().insert(row).select("*").single();
      if (error?.code === DUPLICATE) return "duplicate";
      if (error) throw new Error(`A staff row could not be added: ${error.message}`);
      return data as Staff;
    },
    async update(id, patch) {
      const { data, error } = await table().update(patch).eq("id", id).select("*").maybeSingle();
      if (error?.code === DUPLICATE) return "duplicate";
      if (error) throw new Error(`A staff row could not be changed: ${error.message}`);
      return (data as Staff | null) ?? null;
    },
    async remove(id) {
      const { data, error } = await table().delete().eq("id", id).select("id");
      if (error?.code === IN_USE) return "in_use";
      if (error) throw new Error(`A staff row could not be removed: ${error.message}`);
      return (data ?? []).length > 0 ? "removed" : "missing";
    },
  };
}

/** The real stores, through the secret-key client. */
export function supabaseStaffDeps(client: SupabaseClient = supabaseAdmin()): StaffDeps {
  return { rows: supabaseStaffRows(client), signIns: supabaseSignIns(client) };
}
