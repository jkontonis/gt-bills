/**
 * GET /api/reckon/callback   Reckon sends the admin's browser back here after the sign-in.
 * Admin only.
 *
 * The `state` Reckon returns must be the one /api/reckon/connect put in this browser's cookie; only then is the code
 * swapped for tokens (lib/reckon/session's completeConnect, which stores them encrypted). The cookie is cleared
 * whatever happens. Ends at /settings?reckon=connected, or at /settings?reckon_error=<a code> on any failure,
 * including the person pressing "Deny" at Reckon. The Settings page turns the code into a sentence (../connectNotices).
 */
import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api/server";
import { serverCtx } from "@/lib/app/ctx";
import { completeConnect } from "@/lib/reckon/session";
import { connectNoticeFor } from "../connectNotices";
import { OAUTH_COOKIE, oauthCookieOptions, readCookie, sameText, settingsUrl, unpackOauth } from "../oauthCookie";

export const runtime = "nodejs";
// swapping Reckon's code for tokens can take 30 seconds, and saving them may wait for a token refresh to finish
export const maxDuration = 120;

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
    if (refused) return finish(request, { error: refused === "access_denied" ? "declined" : "reckon_said_no" });

    const remembered = unpackOauth(readCookie(request, OAUTH_COOKIE));
    if (!remembered) return finish(request, { error: "timed_out" });
    const state = query.get("state") ?? "";
    if (!state || !sameText(state, remembered.state)) return finish(request, { error: "state_mismatch" });
    const code = query.get("code") ?? "";
    if (!code) return finish(request, { error: "reckon_said_no" });

    await completeConnect(serverCtx(), { code, codeVerifier: remembered.codeVerifier, staffId: staff.id });
    return finish(request, { connected: true });
  } catch (e) {
    const notice = connectNoticeFor(e, "could_not_finish");
    if (notice === "could_not_finish") console.error("GET /api/reckon/callback: could not finish the sign-in", e instanceof Error ? `${e.name}: ${e.message}` : typeof e);
    return finish(request, { error: notice });
  }
}
