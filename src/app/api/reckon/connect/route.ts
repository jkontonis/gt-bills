/**
 * GET /api/reckon/connect   an admin's browser comes here to start signing the app in to Reckon.
 * Admin only.
 *
 * Remembers the sign-in's `state` and PKCE verifier in a ten-minute httpOnly cookie and sends the browser on to
 * Reckon. This is a page the browser navigates to, so a "no" is not answered with JSON: it goes back to Settings
 * with a sentence to show (?reckon_error=...), the same way /api/reckon/callback reports a failure.
 */
import { NextResponse } from "next/server";
import { requireAdmin, sentenceFor } from "@/lib/api/server";
import { serverCtx } from "@/lib/app/ctx";
import { beginConnect } from "@/lib/reckon/session";
import { OAUTH_COOKIE, OAUTH_COOKIE_SECONDS, oauthCookieOptions, packOauth, settingsUrl } from "../oauthCookie";

export const runtime = "nodejs";

const COULD_NOT_START = "The sign-in with Reckon could not be started. Try again; if it keeps happening, let whoever looks after the app know.";

export async function GET(request: Request): Promise<Response> {
  try {
    await requireAdmin();
    const begun = await beginConnect(serverCtx());
    const response = NextResponse.redirect(begun.url, 302);
    response.cookies.set(OAUTH_COOKIE, packOauth(begun), oauthCookieOptions(OAUTH_COOKIE_SECONDS));
    response.headers.set("Cache-Control", "no-store");
    return response;
  } catch (e) {
    const sentence = sentenceFor(e);
    if (!sentence) console.error("GET /api/reckon/connect: could not start the sign-in", e instanceof Error ? `${e.name}: ${e.message}` : typeof e);
    const response = NextResponse.redirect(settingsUrl(request, { error: sentence ?? COULD_NOT_START }), 302);
    response.headers.set("Cache-Control", "no-store");
    return response;
  }
}
