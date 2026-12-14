/**
 * GET /api/reckon/callback   Reckon sends the admin's browser back here after the sign-in.
 * Admin only.
 *
 * The `state` Reckon returns must be the one /api/reckon/connect put in this browser's cookie; only then is the code
 * swapped for tokens (lib/reckon/session's completeConnect, which stores them encrypted). The cookie is cleared
 * whatever happens. Ends at /settings?reckon=connected, or at /settings?reckon_error=<a sentence to show> on any
 * failure, including the person pressing "Deny" at Reckon.
 */
import { NextResponse } from "next/server";
import { requireAdmin, sentenceFor } from "@/lib/api/server";
import { serverCtx } from "@/lib/app/ctx";
import { completeConnect } from "@/lib/reckon/session";
import { OAUTH_COOKIE, oauthCookieOptions, readCookie, sameText, settingsUrl, unpackOauth } from "../oauthCookie";

export const runtime = "nodejs";
// swapping Reckon's code for tokens can take 30 seconds, and saving them may wait for a token refresh to finish
export const maxDuration = 120;

const DECLINED = "Reckon was not connected, because the sign-in at Reckon was cancelled or not allowed. Connect again when you are ready.";
const RECKON_SAID_NO = "Reckon did not finish the sign-in, so nothing was connected. Go to Settings and connect to Reckon again.";
const NO_COOKIE =
  "The sign-in with Reckon took longer than ten minutes, or was started in a different browser or from a different address. Go to Settings and connect to Reckon again.";
const STATE_MISMATCH = "The answer from Reckon did not match the sign-in this browser started, so it was not accepted. Go to Settings and connect to Reckon again.";
const COULD_NOT_FINISH = "Reckon could not be connected. Try again; if it keeps happening, let whoever looks after the app know.";

function finish(request: Request, outcome: { connected: true } | { error: string }): Response {
  const response = NextResponse.redirect(settingsUrl(request, outcome), 302);
  response.cookies.set(OAUTH_COOKIE, "", oauthCookieOptions(0)); // one sign-in, one use
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export async function GET(request: Request): Promise<Response> {
  try {
    const staff = await requireAdmin();
    const query = new URL(request.url).searchParams;

    const refused = query.get("error");
    if (refused) return finish(request, { error: refused === "access_denied" ? DECLINED : RECKON_SAID_NO });

    const remembered = unpackOauth(readCookie(request, OAUTH_COOKIE));
    if (!remembered) return finish(request, { error: NO_COOKIE });
    const state = query.get("state") ?? "";
    if (!state || !sameText(state, remembered.state)) return finish(request, { error: STATE_MISMATCH });
    const code = query.get("code") ?? "";
    if (!code) return finish(request, { error: RECKON_SAID_NO });

    await completeConnect(serverCtx(), { code, codeVerifier: remembered.codeVerifier, staffId: staff.id });
    return finish(request, { connected: true });
  } catch (e) {
    const sentence = sentenceFor(e);
    if (!sentence) console.error("GET /api/reckon/callback: could not finish the sign-in", e instanceof Error ? `${e.name}: ${e.message}` : typeof e);
    return finish(request, { error: sentence ?? COULD_NOT_FINISH });
  }
}
