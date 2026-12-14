/**
 * GET /api/reckon/connect   an admin's browser comes here to start signing the app in to Reckon.
 * Admin only.
 *
 * Remembers the sign-in's `state` and PKCE verifier in a ten-minute httpOnly cookie and sends the browser on to
 * Reckon. This is a page the browser navigates to, so a "no" is not answered with JSON: it goes back to Settings
 * with the code of a sentence to show (?reckon_error=..., see ../connectNotices), the same way /api/reckon/callback
 * reports a failure.
 */
import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api/server";
import { serverCtx } from "@/lib/app/ctx";
import { beginConnect } from "@/lib/reckon/session";
import { connectNoticeFor } from "../connectNotices";
import { OAUTH_COOKIE, OAUTH_COOKIE_SECONDS, oauthCookieOptions, packOauth, settingsUrl } from "../oauthCookie";

export const runtime = "nodejs";

export async function GET(request: Request): Promise<Response> {
  try {
    await requireAdmin();
    const begun = await beginConnect(serverCtx());
    const response = NextResponse.redirect(begun.url, 302);
    response.cookies.set(OAUTH_COOKIE, packOauth(begun), oauthCookieOptions(OAUTH_COOKIE_SECONDS));
    response.headers.set("Cache-Control", "no-store");
    return response;
  } catch (e) {
    const notice = connectNoticeFor(e, "could_not_start");
    if (notice === "could_not_start") console.error("GET /api/reckon/connect: could not start the sign-in", e instanceof Error ? `${e.name}: ${e.message}` : typeof e);
    const response = NextResponse.redirect(settingsUrl(request, { error: notice }), 302);
    response.headers.set("Cache-Control", "no-store");
    return response;
  }
}
