/**
 * Where to send someone once they have signed in. The sign-in screen is given the page they were trying to open as
 * `?next=...` (the proxy puts it there), and that value travels three ways: into the address the sign-in
 * email's link comes back to, into the browser's address bar after the code is typed in, and into the redirect
 * /auth/callback answers with. Anyone can put anything in an address, so all three go through safeNext() first.
 *
 * safeNext() only ever returns a path on this site: "/" followed by something that is not a second "/" or "\".
 * Anything else, including "javascript:...", "//other.site", "@other.site", "/\other.site", "/.//other.site" (which the
 * address parser tidies into "//other.site"), a tab or line break that browsers quietly drop, and the app's own
 * /api and /auth addresses, becomes "/" (the inbox).
 *
 * It is idempotent: safeNext(safeNext(x)) === safeNext(x), so it does not matter how many of the three places run it.
 * No imports, so the sign-in screen (in the browser) and the callback route (on the server) share it, and the proxy
 * its length cap.
 */

/** A stand-in origin to resolve against. Any fixed https origin would do: only "did it stay on it?" matters. */
const HERE = "https://this-app.invalid";
/**
 * Longer than any page address the app has; a longer one is not worth the risk of reading. The proxy leaves a longer
 * one off the sign-in address altogether, since it would come back here as "/" anyway.
 */
export const MAX_NEXT_LENGTH = 2000;

/** True for a path the browser reads as this site's own: one "/", then not "/" or "\" (which browsers treat as "/"). */
function plainPath(path: string): boolean {
  return path.startsWith("/") && path[1] !== "/" && path[1] !== "\\";
}

export function safeNext(value: unknown): string {
  if (typeof value !== "string" || value === "" || value.length > MAX_NEXT_LENGTH) return "/";
  // Browsers drop tabs and line breaks from an address and read "\" as "/", so "/\t/evil" and "/\evil" are
  // "//evil" to them. None of these belong in a page address the app makes, so any of them is refused outright.
  if (/[\u0000-\u001f\u007f\\]/.test(value)) return "/";
  if (!plainPath(value)) return "/";

  let url: URL;
  try {
    url = new URL(value, HERE);
  } catch {
    return "/";
  }
  if (url.origin !== HERE) return "/";

  // What the parser made of it: "/./", "/../" and "%2e" segments are worked out, so "/.//evil" is now "//evil".
  // Check it again, so what comes out is what any browser would read as a path here, and feeding it back in gives
  // the same answer.
  const path = `${url.pathname}${url.search}${url.hash}`;
  if (!plainPath(path) || path.includes("\\") || path.length > MAX_NEXT_LENGTH) return "/";

  // Signing in is for opening pages. The app's API and sign-in addresses are not pages to land on.
  const lower = url.pathname.toLowerCase();
  if (lower === "/api" || lower.startsWith("/api/") || lower === "/auth" || lower.startsWith("/auth/")) return "/";
  return path;
}

/**
 * The address the link in the sign-in email comes back to: this site's /auth/callback, carrying where to go after.
 * `origin` is the address the person is using (window.location.origin): the link must come back to the same one,
 * because the browser keeps the other half of the sign-in in a cookie for that address only.
 */
export function signInCallbackUrl(origin: string, next: unknown): string {
  const target = safeNext(next);
  const url = new URL("/auth/callback", origin);
  if (target !== "/") url.searchParams.set("next", target);
  return url.toString();
}

/**
 * The full address to open once the code has been accepted: always on `origin`, whatever `next` holds.
 * (A full address rather than a path, so there is nothing left for the browser to resolve.)
 */
export function landingUrl(origin: string, next: unknown): string {
  const home = new URL("/", origin);
  const url = new URL(safeNext(next), home);
  return url.origin === home.origin ? url.toString() : home.toString();
}
