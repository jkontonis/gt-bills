/**
 * What the app says to someone whose sign-in has run out, and how the proxy (src/proxy.ts) tells a page visit from a
 * call a screen makes to the API. Kept apart from lib/api so that the proxy, which runs before every request, loads
 * nothing else.
 */
export const SIGNED_OUT_MESSAGE = "Your sign-in has run out. Sign in again, then try that once more.";

/**
 * True when the browser itself is going to this address (a link, a typed address, Reckon sending the admin back):
 * such a visit is sent to the sign-in page. A call made by a screen's script (fetch) is not a visit: it gets a plain
 * "signed out" answer it can act on, rather than the sign-in page's HTML.
 */
export function isPageVisit(headers: Headers): boolean {
  const mode = headers.get("sec-fetch-mode");
  if (mode) return mode === "navigate";
  // a browser too old to say: a visit asks for a page, a script's call does not
  return (headers.get("accept") ?? "").includes("text/html");
}
