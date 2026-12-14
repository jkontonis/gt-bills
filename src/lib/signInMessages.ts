/**
 * Everything the sign-in screen says when something goes wrong, in one place.
 *
 * The screen never shows text it was handed in its own address. /auth/callback sends it back with a short code
 * (`/login?error=link_expired`), and the screen looks the code up here; anything else (an unknown code, or a sentence
 * someone wrote into a link they sent) shows the plain fallback below. What the sign-in service says when asked for an
 * email or a code is put into words here too, rather than shown as it comes: its own wording is for developers.
 *
 * No imports, so the screen (in the browser), its page and the callback route (on the server) share it.
 */

/** The codes /auth/callback can send the sign-in screen, and the sentence each one shows. */
export const SIGN_IN_PROBLEMS = {
  link_expired: "That sign-in link has run out or has already been used. Ask for a new sign-in email below.",
  other_device:
    "That sign-in link was opened in a different browser or on a different device from the one that asked for it. Type the code from the email on the device you asked from, or ask for a new sign-in email here.",
  link_failed: "That sign-in link did not work. Ask for a new sign-in email below and type the code from it.",
  link_incomplete: "That sign-in link was incomplete. Ask for a new sign-in email below.",
  not_active: "That email address is not active on the G&T staff list, so it cannot sign in. Ask John if you need to.",
} as const;

export type SignInProblem = keyof typeof SIGN_IN_PROBLEMS;

/** What the screen says for a code it does not know. */
export const SIGN_IN_PROBLEM_FALLBACK = "Signing in did not work. Ask for a new sign-in email below.";

/** The sentence for `?error=...` on the sign-in screen: null when there is none, a fixed sentence otherwise. */
export function signInProblemText(code: string | null | undefined): string | null {
  if (code === null || code === undefined || code === "") return null;
  return Object.prototype.hasOwnProperty.call(SIGN_IN_PROBLEMS, code) ? SIGN_IN_PROBLEMS[code as SignInProblem] : SIGN_IN_PROBLEM_FALLBACK;
}

/** True for a code from SIGN_IN_PROBLEMS. */
export function isSignInProblem(code: unknown): code is SignInProblem {
  return typeof code === "string" && Object.prototype.hasOwnProperty.call(SIGN_IN_PROBLEMS, code);
}

/** What an error from the sign-in service looks like (supabase-js AuthError, or the error fields of a redirect). */
export interface AuthProblem {
  name?: string;
  code?: string;
  status?: number;
  message?: string;
}

const codeOf = (e: AuthProblem | null | undefined) => (typeof e?.code === "string" ? e.code : "");

/**
 * The code for a sign-in link that did not work, from what the sign-in service said: an error from swapping the link's
 * one-time code (or token) for a session, or the error_code it put on the address when it refused the link itself.
 */
export function linkProblem(e: AuthProblem | null | undefined): SignInProblem {
  const code = codeOf(e);
  // the other half of the sign-in lives in a cookie in the browser that asked for the email
  if (e?.name === "AuthPKCECodeVerifierMissingError" || code === "pkce_code_verifier_not_found" || code === "bad_code_verifier") return "other_device";
  if (code === "otp_expired" || code === "flow_state_expired" || code === "flow_state_not_found") return "link_expired";
  if (code === "user_banned") return "not_active";
  return "link_failed";
}

const NOT_ON_LIST = "That email address is not on the G&T staff list. Ask John to add you, then try again.";
const NO_CONNECTION = "Could not reach the sign-in service. Check the internet connection and try again.";

/** What to say when asking for a sign-in email did not work. */
export function sendProblemText(e: AuthProblem | null | undefined): string {
  const code = codeOf(e);
  // With new sign-ups turned off, the sign-in service only sends an email to an address that already has a sign-in,
  // and the app makes one for each person an admin adds to the staff list. So "no such sign-in" is "not on the list".
  if (code === "otp_disabled" || code === "signup_disabled" || code === "user_not_found") return NOT_ON_LIST;
  if (code === "user_banned") return SIGN_IN_PROBLEMS.not_active;
  if (code === "email_address_invalid" || code === "validation_failed") return "That does not look like an email address. Check it and try again.";
  if (code === "email_address_not_authorized") {
    return "The sign-in email could not be sent, because the app's email settings have not been finished. Let John know.";
  }
  if (code.startsWith("over_") || e?.status === 429) return "Too many sign-in emails have been asked for. Wait a few minutes, then try again.";
  if (e?.name === "AuthRetryableFetchError" || e?.status === 0) return NO_CONNECTION;
  return "The sign-in email could not be sent. Try again in a minute; if it keeps happening, let John know.";
}

/** What to say when the code typed in was not accepted. */
export function codeProblemText(e: AuthProblem | null | undefined): string {
  const code = codeOf(e);
  if (code === "user_banned") return SIGN_IN_PROBLEMS.not_active;
  if (code.startsWith("over_") || e?.status === 429) return "Too many tries. Wait a few minutes, then ask for a new sign-in email.";
  if (e?.name === "AuthRetryableFetchError" || e?.status === 0) return NO_CONNECTION;
  // the sign-in service gives one answer ("Token has expired or is invalid") for a mistyped code and an old one
  return "That code did not work. Check it against the newest sign-in email and try again, or ask for a new email.";
}

/** The fewest and most digits a sign-in code can have (Supabase's "Email OTP Length" setting allows 6 to 10). */
export const CODE_MIN_DIGITS = 6;
export const CODE_MAX_DIGITS = 10;

/** True when `code` is all digits and as long as a sign-in code can be. */
export function isCodeShaped(code: string): boolean {
  return new RegExp(`^[0-9]{${CODE_MIN_DIGITS},${CODE_MAX_DIGITS}}$`).test(code);
}
