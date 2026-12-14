/**
 * Where the Reckon set-up stands, worked out from GET /api/reckon/status. Nothing here draws anything or looks at the
 * clock: the screen (ReckonConnectionTab) passes in what it knows and shows what comes back.
 *
 * The five steps, in order, and what each one needs before it:
 *
 *   keys      the hosting settings hold the Reckon keys          needs nothing
 *   connect   an admin has signed in to Reckon for the app       needs keys
 *   file      company file location, user name and password      needs connect
 *   test      Reckon answered with the company's name            needs file
 *   lists     suppliers, accounts and tax codes are copied in    needs file (a copy made earlier stays "done" while
 *                                                                the test is being repeated)
 *
 * A step is "done" when its own condition holds and so does everything it needs; the first step that is not done is
 * "current" (do this next); the rest are "waiting", and their controls are switched off.
 */
import type { ReckonStatusResponse, SyncResponse } from "@/lib/api/types";

export type StepId = "keys" | "connect" | "file" | "test" | "lists";
export type StepState = "done" | "current" | "waiting";

export const STEP_ORDER: readonly StepId[] = ["keys", "connect", "file", "test", "lists"];

export const STEP_TITLES: Record<StepId, { title: string; short: string }> = {
  keys: { title: "Keys installed", short: "Keys" },
  connect: { title: "Connect to Reckon", short: "Connect" },
  file: { title: "Company file", short: "Company file" },
  test: { title: "Test the connection", short: "Test" },
  lists: { title: "Copy lists from Reckon", short: "Copy lists" },
};

const NEEDS: Record<StepId, StepId | null> = { keys: null, connect: "keys", file: "connect", test: "file", lists: "file" };

const filled = (s: string | null | undefined) => typeof s === "string" && s.trim() !== "";

/**
 * `needsRetest` is true when the company-file details were changed in this visit and the connection has not been
 * tested since: the name Reckon reported earlier says nothing about the new details.
 */
export function stepStates(status: ReckonStatusResponse, opts: { needsRetest?: boolean } = {}): Record<StepId, StepState> {
  const own: Record<StepId, boolean> = {
    keys: status.configured,
    connect: status.connected,
    file: filled(status.file_path) && filled(status.file_username) && status.has_file_password,
    test: filled(status.company_name) && !opts.needsRetest,
    lists: filled(status.last_sync_at),
  };
  const done = {} as Record<StepId, boolean>;
  for (const id of STEP_ORDER) {
    const needs = NEEDS[id];
    done[id] = own[id] && (needs === null || done[needs]);
  }
  const next = STEP_ORDER.find((id) => !done[id]) ?? null;
  const out = {} as Record<StepId, StepState>;
  for (const id of STEP_ORDER) out[id] = done[id] ? "done" : id === next ? "current" : "waiting";
  return out;
}

/** True when every step is done: bills can be sent. */
export function allDone(states: Record<StepId, StepState>): boolean {
  return STEP_ORDER.every((id) => states[id] === "done");
}

/** True while sending is paused after repeated errors. `nowMs` is the current time in milliseconds. */
export function isPaused(status: Pick<ReckonStatusResponse, "paused_until">, nowMs: number): boolean {
  const until = status.paused_until ? Date.parse(status.paused_until) : NaN;
  return !Number.isNaN(until) && until > nowMs;
}

const DAY_MS = 86_400_000;
/** Reckon's published limits: the sign-in can be renewed for 12 months, and lapses after 45 days without use. */
const SIGN_IN_LASTS_DAYS = 365;
const IDLE_LASTS_DAYS = 45;

/**
 * The date by which Reckon will want an admin to connect again, going by Reckon's published limits, and how many whole
 * days are left. Null when not connected or the dates are not known.
 */
export function reconnectBy(
  status: Pick<ReckonStatusResponse, "connected" | "connected_at" | "refresh_token_obtained_at">,
  nowMs: number,
): { iso: string; daysLeft: number; reason: "year" | "idle" } | null {
  if (!status.connected) return null;
  const connected = status.connected_at ? Date.parse(status.connected_at) : NaN;
  const lastUsed = status.refresh_token_obtained_at ? Date.parse(status.refresh_token_obtained_at) : NaN;
  const byYear = Number.isNaN(connected) ? Infinity : connected + SIGN_IN_LASTS_DAYS * DAY_MS;
  const byIdle = Number.isNaN(lastUsed) ? Infinity : lastUsed + IDLE_LASTS_DAYS * DAY_MS;
  const at = Math.min(byYear, byIdle);
  if (!Number.isFinite(at)) return null;
  return { iso: new Date(at).toISOString(), daysLeft: Math.floor((at - nowMs) / DAY_MS), reason: byYear <= byIdle ? "year" : "idle" };
}

/** "212 suppliers, 148 accounts, 9 tax codes, 35 items and 4 classes". */
export function describeCounts(counts: NonNullable<SyncResponse["counts"]>): string {
  const n = (value: number, one: string, many: string) => `${String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",")} ${value === 1 ? one : many}`;
  const parts = [
    n(counts.suppliers, "supplier", "suppliers"),
    n(counts.accounts, "account", "accounts"),
    n(counts.taxCodes, "tax code", "tax codes"),
    n(counts.items, "item", "items"),
    n(counts.classes, "class", "classes"),
  ];
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/** What standard sign-in refusals mean, for when the address carries a short code and not a sentence. */
const CONNECT_ERRORS: Record<string, string> = {
  access_denied: "The sign-in at Reckon was cancelled, so nothing was connected. Press Connect to Reckon to try again.",
  cancelled: "The sign-in at Reckon was cancelled, so nothing was connected. Press Connect to Reckon to try again.",
  state: "The sign-in took too long or was started in another window, so it was not accepted. Press Connect to Reckon and finish signing in within a few minutes.",
  state_mismatch: "The sign-in took too long or was started in another window, so it was not accepted. Press Connect to Reckon and finish signing in within a few minutes.",
  invalid_state: "The sign-in took too long or was started in another window, so it was not accepted. Press Connect to Reckon and finish signing in within a few minutes.",
  expired: "The sign-in took too long, so it was not accepted. Press Connect to Reckon and finish signing in within a few minutes.",
  invalid_grant: "Reckon did not accept the sign-in (it may have taken too long or been used already). Press Connect to Reckon to try again.",
  server_error: "Reckon's sign-in service is having trouble right now. Try again in a few minutes.",
  temporarily_unavailable: "Reckon's sign-in service is having trouble right now. Try again in a few minutes.",
  not_configured: "The app is missing its Reckon keys, so it could not connect. They are added in the hosting settings (step 1).",
  forbidden: "Only an admin can connect the app to Reckon.",
  not_admin: "Only an admin can connect the app to Reckon.",
};

const CONNECT_ERROR_FALLBACK = "Reckon was not connected. Press Connect to Reckon to try again. If it keeps failing, the Reckon log tab shows what Reckon answered.";

/**
 * The sentence to show for `?reckon_error=...` after Reckon sends the admin back. The server normally puts a complete
 * sentence there, which is shown as it is; a bare code is put into words, and anything unrecognised gets a general
 * message (a code is never shown).
 */
export function describeConnectError(value: string | null | undefined): string {
  const text = (value ?? "").replace(/\s+/g, " ").trim();
  if (!text) return CONNECT_ERROR_FALLBACK;
  const known = CONNECT_ERRORS[text.toLowerCase()];
  if (known) return known;
  // a sentence has spaces in it; a code does not
  if (text.includes(" ") && text.length >= 12) return text.slice(0, 400);
  return CONNECT_ERROR_FALLBACK;
}
