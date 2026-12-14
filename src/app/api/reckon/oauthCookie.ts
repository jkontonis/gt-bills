/**
 * The short-lived cookie that carries one Reckon sign-in from /api/reckon/connect to /api/reckon/callback: the
 * `state` value Reckon must hand back unchanged, and the PKCE verifier that goes with the code it returns. The
 * browser's scripts cannot read it (httpOnly), it is only sent to /api/reckon, and it lasts ten minutes.
 * Not a route: shared by the two routes beside it.
 */
import { timingSafeEqual } from "node:crypto";

export const OAUTH_COOKIE = "gtb_reckon_oauth";
export const OAUTH_COOKIE_SECONDS = 600;

export function oauthCookieOptions(maxAge: number) {
  return { httpOnly: true, sameSite: "lax" as const, secure: process.env.NODE_ENV === "production", path: "/api/reckon", maxAge };
}

export function packOauth(v: { state: string; codeVerifier: string }): string {
  return Buffer.from(JSON.stringify({ s: v.state, v: v.codeVerifier }), "utf8").toString("base64url");
}

/** What packOauth wrote, or null for anything else (no cookie, a cookie from an older version, a tampered one). */
export function unpackOauth(value: string | null | undefined): { state: string; codeVerifier: string } | null {
  if (!value || value.length > 2000) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    const { s, v } = parsed as { s?: unknown; v?: unknown };
    return typeof s === "string" && s !== "" && typeof v === "string" && v !== "" ? { state: s, codeVerifier: v } : null;
  } catch {
    return null;
  }
}

/** One cookie from the request's Cookie header. */
export function readCookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === name) {
      const raw = part.slice(at + 1).trim();
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    }
  }
  return null;
}

/** True when the two are the same text. Takes the same time whether or not they match. */
export function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Where a sign-in ends: the Settings screen, told how it went. A failure is told by its code from ./connectNotices
 * (never a sentence: the page shows only its own sentences for whatever its address says).
 */
export function settingsUrl(request: Request, outcome: { connected: true } | { error: string }): URL {
  const url = new URL("/settings", request.url);
  if ("connected" in outcome) url.searchParams.set("reckon", "connected");
  else url.searchParams.set("reckon_error", /^[a-z][a-z0-9_]{0,60}$/.test(outcome.error) ? outcome.error : "could_not_finish");
  return url;
}
