/**
 * What the Settings screen says after a sign-in with Reckon did not work, and how the two routes that run that
 * sign-in (/api/reckon/connect and /api/reckon/callback) tell it which sentence to show.
 *
 * Those routes end with a redirect to /settings, so the outcome has to ride on the address. It rides as a short code
 * (`/settings?reckon_error=state_mismatch`), and the page looks the code up here. The page never shows text taken from
 * its address: anyone can send an admin a link to the genuine Settings page with words of their own in it, and an
 * unknown code (or a sentence) shows the general fallback instead.
 *
 * The sentences are the ones the sign-in code itself throws (lib/reckon/oauth's OAUTH_SENTENCES and lib/reckon/session's
 * CONNECT_SENTENCES), referred to rather than copied, so a change of wording there carries through here.
 * Not a route: shared by the two routes beside it and the Settings page.
 */
import { ApiFailure, sentenceFor } from "@/lib/api/server";
import { OAUTH_SENTENCES } from "@/lib/reckon/oauth";
import { CONNECT_SENTENCES } from "@/lib/reckon/session";

/** The routes' own sentences. */
const OWN = {
  declined: "Reckon was not connected, because the sign-in at Reckon was cancelled or not allowed. Connect again when you are ready.",
  reckon_said_no: "Reckon did not finish the sign-in, so nothing was connected. Go to Settings and connect to Reckon again.",
  timed_out:
    "The sign-in with Reckon took longer than ten minutes, or was started in a different browser or from a different address. Go to Settings and connect to Reckon again.",
  state_mismatch: "The answer from Reckon did not match the sign-in this browser started, so it was not accepted. Go to Settings and connect to Reckon again.",
  could_not_finish: "Reckon could not be connected. Try again; if it keeps happening, let whoever looks after the app know.",
  could_not_start: "The sign-in with Reckon could not be started. Try again; if it keeps happening, let whoever looks after the app know.",
  // who is asking (requireAdmin's refusals, put for this screen)
  signed_out: "Your sign-in to this app has run out. Sign in again, then connect to Reckon.",
  not_staff: "Only an admin on the staff list can connect the app to Reckon.",
  admin_only: "Only an admin can connect the app to Reckon.",
  unavailable: "The app could not check who is signed in just now, so Reckon was not connected. Wait a minute, then connect again.",
} as const;

const prefixed = <T extends Record<string, string>>(prefix: string, table: T) =>
  Object.fromEntries(Object.entries(table).map(([k, v]) => [`${prefix}${k}`, v])) as Record<string, string>;

/** Every code the routes can send, and the sentence each one shows. */
export const CONNECT_NOTICES: Readonly<Record<string, string>> = Object.freeze({
  ...OWN,
  ...prefixed("signin_", OAUTH_SENTENCES),
  ...prefixed("setup_", CONNECT_SENTENCES),
});

/** What the screen says for a code it does not know (or for anything that is not a code). */
export const CONNECT_NOTICE_FALLBACK =
  "Reckon was not connected. Press Connect to Reckon to try again. If it keeps failing, the Reckon log tab shows what Reckon answered.";

const has = (code: string) => Object.prototype.hasOwnProperty.call(CONNECT_NOTICES, code);

/** The sentence for `?reckon_error=...`: one of the sentences above, never the text itself. */
export function connectNoticeText(code: string | null | undefined): string {
  return typeof code === "string" && has(code) ? CONNECT_NOTICES[code] : CONNECT_NOTICE_FALLBACK;
}

/** Sentence -> code, for the sentences the sign-in code throws. The first code listed wins for a shared sentence. */
const CODE_FOR_SENTENCE = new Map<string, string>();
for (const [code, sentence] of Object.entries(CONNECT_NOTICES)) if (!CODE_FOR_SENTENCE.has(sentence)) CODE_FOR_SENTENCE.set(sentence, code);

/**
 * The code for something a connect route caught: requireAdmin's refusal by its own code, a planned failure from the
 * Reckon modules by its sentence, and `fallback` for anything else (which is then also written to the server log).
 */
export function connectNoticeFor(e: unknown, fallback: "could_not_finish" | "could_not_start"): string {
  if (e instanceof ApiFailure && e.code && has(e.code)) return e.code;
  const sentence = sentenceFor(e);
  const code = sentence ? CODE_FOR_SENTENCE.get(sentence) : undefined;
  if (code) return code;
  if (sentence) console.warn(`Reckon sign-in: no code for the sentence "${sentence.slice(0, 120)}"; the Settings screen shows the general one`);
  return fallback;
}
