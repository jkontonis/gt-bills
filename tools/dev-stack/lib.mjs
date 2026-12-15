/**
 * Shared by the dev stack's Node programs (gateway.mjs, mint-session.mjs, smoke.mjs): the settings in dev.env, the
 * local tokens (HS256 JWTs signed with the dev-only secret, which is also what PostgREST checks them with), sessions
 * in the shape Supabase's sign-in service returns them, and the cookie @supabase/ssr keeps a session in.
 *
 * Node's standard library only. Nothing here is of any use against a real Supabase project.
 */
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const STACK_DIR = dirname(fileURLToPath(import.meta.url));

/**
 * Where the database, stored files, logs and pid files live: the same rule as lib.sh. It is outside the project on
 * purpose, because "next dev" rebuilds the app whenever a file under the project changes.
 */
export function dataDir() {
  if (process.env.DEV_STACK_DATA) return process.env.DEV_STACK_DATA;
  if (typeof process.getuid === "function" && process.getuid() === 0) return "/var/tmp/gt-bills-dev-stack";
  return join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "gt-bills-dev-stack");
}

/**
 * dev.env as an object, or the copy DEV_STACK_ENV names (a second stack on other ports, as tools/e2e runs). A variable
 * of the same name in the environment wins (the shell scripts export them all, from the same file).
 */
export function loadDevEnv(file = process.env.DEV_STACK_ENV?.trim() || join(STACK_DIR, "dev.env")) {
  const out = {};
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2];
  }
  for (const name of Object.keys(out)) {
    const given = process.env[name];
    if (typeof given === "string" && given.trim() !== "") out[name] = given.trim();
  }
  return out;
}

export const env = loadDevEnv();

/** The "Supabase URL" of the local stack: the gateway. */
export const SUPABASE_URL = `http://127.0.0.1:${env.DEV_GATEWAY_PORT}`;

/** The two people tools/dev-stack/seed.sql puts in, with the fixed auth user ids it gives them. */
export const SEEDED_STAFF = [
  { email: env.DEV_ADMIN_EMAIL, id: "00000000-0000-4000-8000-000000000001", role: "admin" },
  { email: env.DEV_USER_EMAIL, id: "00000000-0000-4000-8000-000000000002", role: "user" },
];

/** How long an access token lasts, in seconds (Supabase's default). */
export const ACCESS_TOKEN_SECONDS = 3600;

// ---------------------------------------------------------------------------------------------------------------------
// JWTs (HS256)
// ---------------------------------------------------------------------------------------------------------------------
const b64url = (input) => Buffer.from(input).toString("base64url");

export function signJwt(payload, secret = env.DEV_JWT_SECRET) {
  const head = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64url(JSON.stringify(payload));
  const signature = createHmac("sha256", secret).update(`${head}.${body}`).digest("base64url");
  return `${head}.${body}.${signature}`;
}

/** Thrown by verifyJwt. `reason` is one of: malformed, signature, expired. */
export class JwtError extends Error {
  constructor(reason, message) {
    super(message);
    this.name = "JwtError";
    this.reason = reason;
  }
}

/** The payload of a token signed with the dev secret and not yet expired. Throws JwtError otherwise. */
export function verifyJwt(token, { secret = env.DEV_JWT_SECRET, now = Date.now() } = {}) {
  const parts = typeof token === "string" ? token.split(".") : [];
  if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p))) throw new JwtError("malformed", "jwt malformed");
  let header, payload;
  try {
    header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    throw new JwtError("malformed", "jwt malformed");
  }
  if (!header || header.alg !== "HS256" || !payload || typeof payload !== "object") throw new JwtError("malformed", "jwt malformed");
  const expected = createHmac("sha256", secret).update(`${parts[0]}.${parts[1]}`).digest();
  const given = Buffer.from(parts[2], "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new JwtError("signature", "invalid signature");
  if (typeof payload.exp === "number" && payload.exp * 1000 <= now) throw new JwtError("expired", "jwt expired");
  return payload;
}

// The two API keys never change (fixed issue and expiry dates), so they can be written into .env.local.example.
const KEY_ISSUED = 1767225600; // 2026-01-01T00:00:00Z
const KEY_EXPIRES = 2082758400; // 2036-01-01T00:00:00Z

/**
 * NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY for the local stack. A JWT in the style of Supabase's legacy anon key, not an
 * sb_publishable_ key: the gateway only understands JWTs, and the app accepts either kind (src/lib/supabase/keys.ts).
 */
export function anonKey() {
  return signJwt({ iss: "gt-bills-dev-stack", role: "anon", iat: KEY_ISSUED, exp: KEY_EXPIRES });
}

/** SUPABASE_SECRET_KEY for the local stack (bypasses row-level security, as the real one does). A legacy-style JWT, as above. */
export function serviceKey() {
  return signJwt({ iss: "gt-bills-dev-stack", role: "service_role", iat: KEY_ISSUED, exp: KEY_EXPIRES });
}

// ---------------------------------------------------------------------------------------------------------------------
// Sessions, in the shape Supabase Auth returns from /verify and /token
// ---------------------------------------------------------------------------------------------------------------------
/** The user object Supabase Auth returns, for a row of auth.users ({ id, email, created_at }). */
export function userObject(row, now = Date.now()) {
  const created = row.created_at ? new Date(row.created_at).toISOString() : new Date(now).toISOString();
  const seen = new Date(now).toISOString();
  const iso = (v) => (v ? new Date(v).toISOString() : null);
  // A row read from auth.users carries these columns; one written out by hand (mint-session) does not, and is taken
  // as a confirmed user signing in now.
  const confirmed = "email_confirmed_at" in row ? iso(row.email_confirmed_at) : created;
  const lastSignIn = "last_sign_in_at" in row ? iso(row.last_sign_in_at) : seen;
  const bannedUntil = iso(row.banned_until);
  return {
    id: row.id,
    aud: "authenticated",
    role: "authenticated",
    email: row.email,
    ...(confirmed ? { email_confirmed_at: confirmed, confirmed_at: confirmed } : {}),
    phone: "",
    ...(lastSignIn ? { last_sign_in_at: lastSignIn } : {}),
    // as Supabase Auth: only there while the user is (or was) banned
    ...(bannedUntil ? { banned_until: bannedUntil } : {}),
    app_metadata: { provider: "email", providers: ["email"] },
    user_metadata: { email: row.email, email_verified: !!confirmed, phone_verified: false, sub: row.id },
    identities: [],
    created_at: created,
    updated_at: seen,
    is_anonymous: false,
  };
}

const refreshSignature = (body) => createHmac("sha256", env.DEV_JWT_SECRET).update(`refresh:${body}`).digest("base64url").slice(0, 32);

/** A refresh token the gateway will honour: it names the user and the session, and is signed with the dev secret. */
export function refreshTokenFor(userId, sessionId) {
  const body = b64url(JSON.stringify({ u: userId, s: sessionId }));
  return `dev-refresh.${body}.${refreshSignature(body)}`;
}

/** { userId, sessionId } from a refresh token made by refreshTokenFor, or null for anything else. */
export function readRefreshToken(token) {
  const m = /^dev-refresh\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(typeof token === "string" ? token : "");
  if (!m) return null;
  const expected = Buffer.from(refreshSignature(m[1]));
  const given = Buffer.from(m[2]);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const { u, s } = JSON.parse(Buffer.from(m[1], "base64url").toString("utf8"));
    return typeof u === "string" && typeof s === "string" ? { userId: u, sessionId: s } : null;
  } catch {
    return null;
  }
}

/** A signed-in session for a row of auth.users. `sessionId` is kept when a session is being refreshed. */
export function sessionFor(row, { now = Date.now(), sessionId = randomUUID(), issuer = `${SUPABASE_URL}/auth/v1` } = {}) {
  const issued = Math.floor(now / 1000);
  const user = userObject(row, now);
  const access_token = signJwt({
    iss: issuer,
    sub: row.id,
    aud: "authenticated",
    exp: issued + ACCESS_TOKEN_SECONDS,
    iat: issued,
    email: row.email,
    phone: "",
    app_metadata: user.app_metadata,
    user_metadata: user.user_metadata,
    role: "authenticated",
    aal: "aal1",
    amr: [{ method: "otp", timestamp: issued }],
    session_id: sessionId,
    is_anonymous: false,
  });
  return {
    access_token,
    token_type: "bearer",
    expires_in: ACCESS_TOKEN_SECONDS,
    expires_at: issued + ACCESS_TOKEN_SECONDS,
    refresh_token: refreshTokenFor(row.id, sessionId),
    user,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// The session cookie, as @supabase/ssr 0.12 writes it
//   name      supabase-js: `sb-${new URL(supabaseUrl).hostname.split(".")[0]}-auth-token`  (so "sb-127-auth-token"
//             for http://127.0.0.1:54321 and "sb-localhost-auth-token" for http://localhost:54321)
//   value     "base64-" + base64url(JSON.stringify(session))   (ssr/dist/main/cookies.js, cookieEncoding "base64url")
//   chunking  when encodeURIComponent(value) is longer than 3180 characters the value is cut into pieces named
//             <name>.0, <name>.1 ... (ssr/dist/main/utils/chunker.js); a shorter value is one cookie called <name>
// ---------------------------------------------------------------------------------------------------------------------
export const MAX_CHUNK_SIZE = 3180;

export function cookieNameFor(supabaseUrl = SUPABASE_URL) {
  return `sb-${new URL(supabaseUrl).hostname.split(".")[0]}-auth-token`;
}

/** The cookies that sign a browser in with this session: [{ name, value }], one entry unless the session is long. */
export function sessionCookies(session, supabaseUrl = SUPABASE_URL) {
  const name = cookieNameFor(supabaseUrl);
  // base64url text and the "base64-" prefix are untouched by encodeURIComponent, so pieces can be cut anywhere
  const value = `base64-${b64url(JSON.stringify(session))}`;
  if (value.length <= MAX_CHUNK_SIZE) return [{ name, value }];
  const cookies = [];
  for (let at = 0, i = 0; at < value.length; at += MAX_CHUNK_SIZE, i++) {
    cookies.push({ name: `${name}.${i}`, value: value.slice(at, at + MAX_CHUNK_SIZE) });
  }
  return cookies;
}

/** The same cookies as one "Cookie:" request header value. */
export function cookieHeader(cookies) {
  return cookies.map((c) => `${c.name}=${c.value}`).join("; ");
}
