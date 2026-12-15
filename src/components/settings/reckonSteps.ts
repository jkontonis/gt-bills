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

/**
 * What step 2 says and what its button reads while the app has no sign-in: the first time, "Connect to Reckon"; once
 * Reckon has ended a sign-in that worked (run out, or revoked: connected_at outlives it, only Disconnect clears it),
 * that it has ended and "Connect again", the words the setup guide and the inbox use.
 */
export function connectStepWords(status: Pick<ReckonStatusResponse, "connected_at">): { summary: string; button: string } {
  return status.connected_at
    ? { summary: "Reckon has ended the app's sign-in, so nothing can be sent. Connect again: the company file details below are kept.", button: "Connect again" }
    : { summary: "Sign in to Reckon once so the app can send bills for you.", button: "Connect to Reckon" };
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
