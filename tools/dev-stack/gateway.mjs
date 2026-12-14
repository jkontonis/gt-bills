#!/usr/bin/env node
/**
 * The local stack's gateway: listens on 127.0.0.1:54321 and makes the local Postgres + PostgREST pair look like a
 * Supabase project to @supabase/supabase-js and @supabase/ssr. Started by start.sh; Node's standard library only.
 * NEVER a stand-in for production: every token is signed with the published dev-only secret in dev.env.
 *
 * What it serves, and which client call each route is there for (request shapes read from the installed
 * @supabase/auth-js 2.120, @supabase/storage-js 2.120 and @supabase/ssr 0.12 in node_modules):
 *
 *   /rest/v1/*                                  every supabase.from(...) and supabase.rpc(...): passed to PostgREST
 *                                               unchanged, so row-level security decides exactly as it does on Supabase
 *
 *   GET    /auth/v1/user                        auth.getUser() (the middleware and currentStaff call it on every request)
 *   POST   /auth/v1/token?grant_type=refresh_token   the session renewal auth-js does when the access token is about to run out
 *   POST   /auth/v1/token?grant_type=pkce       auth.exchangeCodeForSession(code)   (/auth/callback, after the emailed link)
 *   POST   /auth/v1/otp                         auth.signInWithOtp({ email, options: { shouldCreateUser: false } })
 *                                               (the sign-in screen, "Email me a sign-in code")
 *   POST   /auth/v1/verify                      auth.verifyOtp({ email, token, type: "email" })  (the code; always 000000 here)
 *                                               and auth.verifyOtp({ token_hash, type })
 *   GET    /auth/v1/verify?token=&type=&redirect_to=   the link in the "email" (printed in the gateway's log instead of sent)
 *   POST   /auth/v1/logout                      auth.signOut()
 *   GET    /auth/v1/settings                    the public sign-in settings (Settings > Staff asks whether sign-ups are open)
 *   GET    /auth/v1/health                      start.sh and status.sh, to see that the gateway is up
 *
 *   POST   /auth/v1/admin/users                 auth.admin.createUser({ email, email_confirm })  (Settings > Staff, "Add person")
 *   GET    /auth/v1/admin/users?page=&per_page= auth.admin.listUsers()
 *   GET    /auth/v1/admin/users/<id>            auth.admin.getUserById(id)   (auth.admin.deleteUser asks it first)
 *   PUT    /auth/v1/admin/users/<id>            auth.admin.updateUserById(id, { email, email_confirm, ban_duration })
 *   DELETE /auth/v1/admin/users/<id>            auth.admin.deleteUser(id)
 *                                               (the admin routes need the service-role key, as Supabase Auth's do)
 *
 *   POST   /storage/v1/object/<bucket>/<path>   storage.from(bucket).upload(path, file)          (x-upsert: true to replace)
 *   PUT    /storage/v1/object/<bucket>/<path>   storage.from(bucket).update(path, file)
 *   GET    /storage/v1/object/<bucket>/<path>   storage.from(bucket).download(path)
 *   GET    /storage/v1/object/authenticated/<bucket>/<path>   the same download, by its other address
 *   POST   /storage/v1/object/sign/<bucket>/<path>            storage.from(bucket).createSignedUrl(path, seconds)
 *   GET    /storage/v1/object/sign/<bucket>/<path>?token=     opening a signed link (no sign-in needed: the token is the permission)
 *   DELETE /storage/v1/object/<bucket>          storage.from(bucket).remove([paths])              (body { prefixes: [...] })
 *   DELETE /storage/v1/object/<bucket>/<path>   deleting one file by its address
 *
 * Who may do what in storage mirrors the rules at the end of supabase/schema.sql, and is decided by the database
 * itself: the caller's token is handed to PostgREST with a call to is_staff() (upload, read, sign) or is_admin()
 * (delete), the same two functions the storage rules call. The service-role key skips the rules, as it does on
 * Supabase. There is no rule for replacing a file, so only the service role can. The bucket's size limit and
 * allowed file types are read from storage.buckets. Files are kept in the stack's data folder, under storage/.
 *
 * Signing in: auth users live in the real auth.users table, so the schema's own triggers decide who may be created
 * (only an active email on the staff list) and link a confirmed user to the staff row. As on a Supabase project with
 * "Allow new users to sign up" off, nobody is created by signing in: the app makes each person's user (Settings >
 * Staff, through the admin routes), and a sign-in email is refused for an address with no confirmed user. A banned user
 * (someone switched off in Settings > Staff) cannot finish signing in or renew a session. The code is always 000000.
 *
 * Anything else answers 404 with a message naming the route, so a missing piece is obvious rather than mysterious.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createReadStream, existsSync, promises as fs } from "node:fs";
import http from "node:http";
import path from "node:path";
import { JwtError, SUPABASE_URL, dataDir, env, readRefreshToken, sessionFor, signJwt, userObject, verifyJwt } from "./lib.mjs";

const PORT = Number(env.DEV_GATEWAY_PORT);
const PGRST_PORT = Number(env.DEV_PGRST_PORT);
const DATA = dataDir();
const LOG_FILE = path.join(DATA, "logs", "gateway.log");
const OBJECTS = path.join(DATA, "storage", "objects");
const META = path.join(DATA, "storage", "meta");
const PSQL = (() => {
  const inPgbin = path.join(process.env.PGBIN || "/usr/lib/postgresql/16/bin", "psql");
  return existsSync(inPgbin) ? inPgbin : "psql";
})();
/** The sign-in code that works for every staff email on the local stack. */
const DEV_CODE = "000000";
/** When a bucket sets no limit of its own (Supabase's default upload limit). */
const DEFAULT_FILE_LIMIT = 50 * 1024 * 1024;

const log = (...parts) => console.log(new Date().toISOString(), ...parts);

// ---------------------------------------------------------------------------------------------------------------------
// Small pieces
// ---------------------------------------------------------------------------------------------------------------------
function json(res, status, body, headers = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(text), ...headers });
  res.end(text);
}

/** The whole request body, up to `cap` bytes. Past the cap the rest is read and thrown away, and tooLarge is true. */
function readBody(req, cap) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > cap) {
        tooLarge = true;
        chunks.length = 0;
      } else if (!tooLarge) chunks.push(chunk);
    });
    req.on("end", () => resolve({ bytes: tooLarge ? Buffer.alloc(0) : Buffer.concat(chunks), tooLarge, size }));
    req.on("error", reject);
  });
}

async function readJson(req) {
  const { bytes, tooLarge } = await readBody(req, 1024 * 1024);
  if (tooLarge) return null;
  try {
    const parsed = JSON.parse(bytes.toString("utf8") || "{}");
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function bearerOf(req) {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.authorization ?? "");
  return m ? m[1] : null;
}

/** Runs one statement through psql as the database superuser. Values go in as psql variables (:'name'), never as text. */
function sql(text, vars = {}) {
  return new Promise((resolve, reject) => {
    const args = ["-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-h", "127.0.0.1", "-p", String(env.DEV_PG_PORT), "-U", "postgres", "-d", env.DEV_DB];
    for (const [name, value] of Object.entries(vars)) args.push("-v", `${name}=${value}`);
    const child = spawn(PSQL, args, {
      env: { ...process.env, PGPASSWORD: env.DEV_PG_PASSWORD, PGOPTIONS: "-c client_min_messages=warning" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => reject(new Error(`could not run psql (${PSQL}): ${e.message}`)));
    child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(err.trim().split("\n")[0] || `psql ended with code ${code}`))));
    child.stdin.end(text);
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// CORS. Supabase answers browsers on any origin; here only pages served from this machine are let in, which covers
// http://localhost:3000 (and the app on any other local port), with credentials and whatever headers supabase-js sends.
// ---------------------------------------------------------------------------------------------------------------------
const DEFAULT_ALLOWED_HEADERS =
  "authorization, apikey, content-type, x-client-info, x-supabase-api-version, accept-profile, content-profile, prefer, range, x-upsert, cache-control, x-metadata, accept";

function corsHeaders(req) {
  const origin = req.headers.origin;
  if (typeof origin !== "string" || !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin)) return {};
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-credentials": "true",
    "access-control-allow-methods": "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS",
    "access-control-allow-headers": req.headers["access-control-request-headers"] || DEFAULT_ALLOWED_HEADERS,
    "access-control-expose-headers": "content-range, content-location, preference-applied, content-profile, location, x-total-count, content-disposition, etag",
    "access-control-max-age": "3600",
    vary: "Origin",
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// The API key every /rest/v1 and /auth/v1 request must carry, as Supabase's own gateway insists
// ---------------------------------------------------------------------------------------------------------------------
function hasApiKey(req, res) {
  const key = req.headers.apikey;
  if (typeof key !== "string" || key === "") {
    json(res, 401, { message: "No API key found in request", hint: "No `apikey` request header or url param was found." });
    return false;
  }
  try {
    const claims = verifyJwt(key);
    if (claims.role === "anon" || claims.role === "service_role") return true;
  } catch {
    // falls through
  }
  json(res, 401, { message: "Invalid API key", hint: "The local stack's keys are printed by: node tools/dev-stack/mint-session.mjs" });
  return false;
}

// ---------------------------------------------------------------------------------------------------------------------
// /rest/v1/* : PostgREST, untouched
// ---------------------------------------------------------------------------------------------------------------------
function rest(req, res) {
  if (!hasApiKey(req, res)) {
    req.resume();
    return;
  }
  // the raw address as it arrived (never re-encoded), minus the /rest/v1 in front
  let upstreamPath = req.url.slice("/rest/v1".length);
  if (!upstreamPath.startsWith("/")) upstreamPath = `/${upstreamPath}`;
  const headers = { ...req.headers, host: `127.0.0.1:${PGRST_PORT}` };
  delete headers.connection;
  const upstream = http.request(
    { host: "127.0.0.1", port: PGRST_PORT, method: req.method, path: upstreamPath, headers },
    (answer) => {
      const out = { ...answer.headers };
      // PostgREST answers browsers with its own CORS headers; the gateway's are the ones that apply here
      for (const name of Object.keys(out)) if (name.startsWith("access-control-")) delete out[name];
      delete out.connection;
      for (const [name, value] of Object.entries(corsHeaders(req))) out[name] = value;
      res.writeHead(answer.statusCode ?? 502, out);
      answer.pipe(res);
    },
  );
  upstream.on("error", (e) => {
    log("PostgREST did not answer:", e.message);
    if (!res.headersSent) json(res, 503, { code: "PGRST000", message: `The local PostgREST is not answering on port ${PGRST_PORT}. Run tools/dev-stack/start.sh.`, details: null, hint: null });
    else res.destroy();
  });
  req.pipe(upstream);
}

// ---------------------------------------------------------------------------------------------------------------------
// /auth/v1/* : sign-in
// Error bodies are Supabase Auth's own ({ code, error_code, msg }), so the app shows locally what it would show live.
// ---------------------------------------------------------------------------------------------------------------------
const authError = (res, status, errorCode, msg) => json(res, status, { code: status, error_code: errorCode, msg });
const EMAIL = /^[^\s@"'<>]+@[^\s@"'<>]+\.[^\s@"'<>]+$/;

/** Sessions that have signed out. Kept in memory: forgotten when the gateway restarts, which only un-signs-out a dev. */
const signedOut = new Set();
/** token_hash -> what /otp was asked for, so the link in the "email" works: { email, codeChallenge, method, at } */
const pendingLinks = new Map();
/** auth code -> { userId, codeChallenge, method, at }, between the link being opened and /token?grant_type=pkce */
const authCodes = new Map();
const LINK_MINUTES = 60;
const fresh = (entry) => entry && Date.now() - entry.at < LINK_MINUTES * 60 * 1000;

const userCache = new Map(); // auth user id -> { row, at }
/** The columns of auth.users a user is made from (lib.mjs userObject). */
const USER_COLUMNS = "id, email, created_at, email_confirmed_at, last_sign_in_at, banned_until";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function firstRow(out) {
  const line = out.trim().split("\n")[0];
  if (!line) return null;
  const row = JSON.parse(line);
  userCache.set(row.id, { row, at: Date.now() });
  return row;
}

/** The user with this email, or null. Never makes one: signing in does not create users (sign-ups are off). */
async function userByEmail(email) {
  return firstRow(await sql(`select row_to_json(u) from (select ${USER_COLUMNS} from auth.users where lower(email) = lower(:'email') limit 1) u;`, { email }));
}

async function userById(id, { fresh: noCache = false } = {}) {
  if (!UUID.test(String(id))) return null;
  const cached = userCache.get(id);
  if (!noCache && cached && Date.now() - cached.at < 30_000) return cached.row;
  const row = firstRow(await sql(`select row_to_json(u) from (select ${USER_COLUMNS} from auth.users where id = :'id') u;`, { id }));
  if (!row) userCache.delete(id);
  return row;
}

const isBanned = (row) => Boolean(row?.banned_until) && Date.parse(row.banned_until) > Date.now();

/** Notes the sign-in (Settings > Staff shows who has signed in) and answers with the user as it now is. */
async function markSignedIn(row) {
  return firstRow(await sql(`with u as (update auth.users set last_sign_in_at = now() where id = :'id' returning ${USER_COLUMNS}) select row_to_json(u) from u;`, { id: row.id })) ?? row;
}

/** The claims of a signed-in person's access token, or null after answering the way Supabase Auth does. */
function accessClaims(req, res) {
  const token = bearerOf(req);
  if (!token) {
    authError(res, 401, "no_authorization", "This endpoint requires a valid Bearer token");
    return null;
  }
  let claims;
  try {
    claims = verifyJwt(token);
  } catch (e) {
    const why = e instanceof JwtError && e.reason === "expired" ? "token is expired" : "token is malformed or its signature is not valid";
    authError(res, 403, "bad_jwt", `invalid JWT: unable to parse or verify signature, ${why}`);
    return null;
  }
  if (typeof claims.sub !== "string" || claims.sub === "") {
    // the anon key or the service-role key in place of a session
    authError(res, 403, "bad_jwt", "invalid claim: missing sub claim");
    return null;
  }
  if (typeof claims.session_id === "string" && signedOut.has(claims.session_id)) {
    authError(res, 403, "session_not_found", "Session from session_id claim in JWT does not exist");
    return null;
  }
  return claims;
}

function redirectWithParams(res, target, params) {
  let url;
  try {
    url = new URL(target);
  } catch {
    return json(res, 400, { code: 400, error_code: "validation_failed", msg: "redirect_to is not a full address" });
  }
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  res.writeHead(303, { location: url.toString() });
  res.end();
}

async function auth(req, res, url) {
  const route = `${req.method} ${url.pathname.slice("/auth/v1".length)}`;

  if (route === "GET /health") {
    return json(res, 200, { name: "gt-bills dev gateway", description: "A local stand-in for Supabase Auth, Storage and the REST gateway. Not for production.", version: "dev" });
  }

  // the link in the "email": opened by a browser, so no API key (Supabase leaves /verify open in the same way)
  if (route === "GET /verify") {
    const pending = pendingLinks.get(url.searchParams.get("token") ?? "");
    const target = url.searchParams.get("redirect_to") || "http://localhost:3000/auth/callback";
    if (!fresh(pending)) {
      return redirectWithParams(res, target, { error: "access_denied", error_code: "otp_expired", error_description: "Email link is invalid or has expired" });
    }
    pendingLinks.delete(url.searchParams.get("token"));
    const user = await userByEmail(pending.email);
    if (!user || !user.email_confirmed_at || !pending.codeChallenge) {
      return redirectWithParams(res, target, { error: "access_denied", error_code: "otp_expired", error_description: "Email link is invalid or has expired" });
    }
    if (isBanned(user)) return redirectWithParams(res, target, { error: "access_denied", error_code: "user_banned", error_description: "User is banned" });
    const code = randomUUID();
    authCodes.set(code, { userId: user.id, codeChallenge: pending.codeChallenge, method: pending.method, at: Date.now() });
    return redirectWithParams(res, target, { code });
  }

  if (!hasApiKey(req, res)) {
    req.resume();
    return;
  }

  if (route === "GET /settings") {
    // what the local stack stands in for: a project with sign-ups off, signing in by email only
    return json(res, 200, { external: { email: true, phone: false, anonymous_users: false }, disable_signup: true, mailer_autoconfirm: false, phone_autoconfirm: false, sms_provider: "", saml_enabled: false });
  }

  if (url.pathname.startsWith("/auth/v1/admin/")) return admin(req, res, url);

  if (route === "GET /user") {
    const claims = accessClaims(req, res);
    if (!claims) return;
    const user = await userById(claims.sub);
    if (!user) return authError(res, 403, "user_not_found", "User from sub claim in JWT does not exist");
    return json(res, 200, userObject(user));
  }

  if (route === "POST /logout") {
    await readBody(req, 1024 * 1024);
    const claims = accessClaims(req, res);
    if (!claims) return;
    if (typeof claims.session_id === "string") signedOut.add(claims.session_id);
    res.writeHead(204);
    return res.end();
  }

  if (route === "POST /otp") {
    const body = await readJson(req);
    const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
    if (!EMAIL.test(email)) return authError(res, 400, "validation_failed", "Unable to validate email address: invalid format");
    // As Supabase Auth with "Allow new users to sign up" off: no user is ever made here. With shouldCreateUser: false
    // (what the app sends) an unknown address is refused as otp_disabled; otherwise, and for a user who was never
    // confirmed (which Supabase sends down the sign-up path), as signup_disabled.
    const user = await userByEmail(email);
    if (!user && body.create_user === false) {
      log(`sign-in email refused for ${email}: no user`);
      return authError(res, 422, "otp_disabled", "Signups not allowed for otp");
    }
    if (!user || !user.email_confirmed_at) {
      log(`sign-in email refused for ${email}: ${user ? "not confirmed" : "no user"}`);
      return authError(res, 422, "signup_disabled", "Signups not allowed for this instance");
    }

    const tokenHash = randomBytes(24).toString("hex");
    const codeChallenge = typeof body.code_challenge === "string" && body.code_challenge ? body.code_challenge : null;
    pendingLinks.set(tokenHash, { email, codeChallenge, method: body.code_challenge_method === "plain" ? "plain" : "s256", at: Date.now() });
    const link = new URL(`${SUPABASE_URL}/auth/v1/verify`);
    link.searchParams.set("token", tokenHash);
    link.searchParams.set("type", "magiclink");
    const redirectTo = url.searchParams.get("redirect_to");
    if (redirectTo) link.searchParams.set("redirect_to", redirectTo);
    // This line is the "email". Nothing is ever sent.
    log(`sign-in email for ${email}: the code is ${DEV_CODE}${codeChallenge ? `, or open (in the same browser) ${link}` : ""}`);
    return json(res, 200, {});
  }

  if (route === "POST /verify") {
    const body = await readJson(req);
    const invalid = () => authError(res, 403, "otp_expired", "Token has expired or is invalid");
    if (!body) return authError(res, 400, "validation_failed", "Could not read the request");
    let email;
    if (typeof body.token_hash === "string" && body.token_hash) {
      const pending = pendingLinks.get(body.token_hash);
      if (!fresh(pending)) return invalid();
      pendingLinks.delete(body.token_hash);
      email = pending.email;
    } else {
      email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      if (!EMAIL.test(email) || body.token !== DEV_CODE) return invalid();
    }
    // never makes a user: a code only works for someone the app has made a confirmed user for
    const user = await userByEmail(email);
    if (!user || !user.email_confirmed_at) return invalid();
    if (isBanned(user)) {
      log(`sign-in refused for ${email}: banned`);
      return authError(res, 403, "user_banned", "User is banned");
    }
    log(`signed in ${email}`);
    return json(res, 200, sessionFor(await markSignedIn(user)));
  }

  if (route === "POST /token") {
    const body = await readJson(req);
    const grant = url.searchParams.get("grant_type");
    if (grant === "refresh_token") {
      const known = readRefreshToken(body?.refresh_token);
      const user = known && !signedOut.has(known.sessionId) ? await userById(known.userId, { fresh: true }) : null;
      if (!user) return authError(res, 400, "refresh_token_not_found", "Invalid Refresh Token: Refresh Token Not Found");
      if (isBanned(user)) return authError(res, 400, "user_banned", "User is banned");
      return json(res, 200, sessionFor(user, { sessionId: known.sessionId }));
    }
    if (grant === "pkce") {
      const entry = authCodes.get(typeof body?.auth_code === "string" ? body.auth_code : "");
      const verifier = typeof body?.code_verifier === "string" ? body.code_verifier : "";
      const challenge = entry?.method === "plain" ? verifier : createHash("sha256").update(verifier).digest("base64url");
      if (!fresh(entry) || !verifier || challenge !== entry.codeChallenge) {
        return authError(res, 400, "flow_state_not_found", "invalid flow state, no valid flow state found");
      }
      authCodes.delete(body.auth_code);
      const user = await userById(entry.userId, { fresh: true });
      if (!user) return authError(res, 400, "flow_state_not_found", "invalid flow state, no valid flow state found");
      if (isBanned(user)) return authError(res, 403, "user_banned", "User is banned");
      log(`signed in ${user.email} (by link)`);
      return json(res, 200, sessionFor(await markSignedIn(user)));
    }
    return authError(res, 400, "invalid_request", `The local gateway does not do grant_type=${grant ?? ""}. It does refresh_token and pkce.`);
  }

  return notServed(req, res, url);
}

// ---------------------------------------------------------------------------------------------------------------------
// /auth/v1/admin/users : the users, for the server's service-role key only (Settings > Staff makes and manages them)
// ---------------------------------------------------------------------------------------------------------------------
/** True when the request carries the service-role key as its bearer token, as Supabase Auth's admin routes insist. */
function isServiceRole(req) {
  try {
    return verifyJwt(bearerOf(req) ?? "").role === "service_role";
  } catch {
    return false;
  }
}

/** A Go-style duration as Supabase Auth takes it for ban_duration ("876000h", "30m"), as a Postgres interval. */
function banInterval(value) {
  const m = /^(\d{1,7})(h|m|s)$/.exec(String(value));
  return m ? `${m[1]} ${{ h: "hours", m: "minutes", s: "seconds" }[m[2]]}` : null;
}

async function admin(req, res, url) {
  const rest = url.pathname.slice("/auth/v1/admin".length);
  if (!isServiceRole(req)) {
    req.resume();
    return authError(res, 403, "not_admin", "User not allowed");
  }
  const one = /^\/users\/([^/]+)$/.exec(rest);
  const userJson = (row) => userObject(row);
  const asked = (row) => (row ? json(res, 200, userJson(row)) : authError(res, 404, "user_not_found", "User not found"));

  if (req.method === "POST" && rest === "/users") {
    const body = await readJson(req);
    const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
    if (!EMAIL.test(email)) return authError(res, 400, "validation_failed", "Unable to validate email address: invalid format");
    if (await userByEmail(email)) return authError(res, 422, "email_exists", "A user with this email address has already been registered");
    let row;
    try {
      // the insert runs the schema's triggers: auth_user_gate refuses an address that is not active on the staff list,
      // auth_user_link links a confirmed user to its staff row
      row = firstRow(await sql(
        `with u as (insert into auth.users (email, email_confirmed_at) values (:'email', case when :'confirm' = 'yes' then now() end)
                    returning ${USER_COLUMNS})
         select row_to_json(u) from u;`,
        { email, confirm: body.email_confirm === true ? "yes" : "no" },
      ));
    } catch (e) {
      log(`user not made for ${email}: ${e.message}`);
      return authError(res, 500, "unexpected_failure", "Database error creating new user");
    }
    log(`user made for ${email}${body.email_confirm === true ? " (confirmed)" : ""}`);
    return json(res, 200, userJson(row));
  }

  if (req.method === "GET" && rest === "/users") {
    const perPage = Math.min(Math.max(Number.parseInt(url.searchParams.get("per_page") || "50", 10) || 50, 1), 1000);
    const page = Math.max(Number.parseInt(url.searchParams.get("page") || "1", 10) || 1, 1);
    const out = await sql(
      `select coalesce(json_agg(row_to_json(u)), '[]'::json) from (select ${USER_COLUMNS} from auth.users order by created_at, id limit :'limit' offset :'offset') u;
       select count(*) from auth.users;`,
      { limit: String(perPage), offset: String((page - 1) * perPage) },
    );
    const [rowsLine, countLine] = out.trim().split("\n");
    const total = Number(countLine);
    const last = Math.max(Math.ceil(total / perPage), 1);
    const links = [...(page < last ? [`</admin/users?page=${page + 1}&per_page=${perPage}>; rel="next"`] : []), `</admin/users?page=${last}&per_page=${perPage}>; rel="last"`];
    return json(res, 200, { users: JSON.parse(rowsLine).map(userJson), aud: "authenticated" }, { "x-total-count": String(total), link: links.join(", ") });
  }

  if (one && req.method === "GET") return asked(await userById(one[1], { fresh: true }));

  if (one && req.method === "PUT") {
    const body = (await readJson(req)) ?? {};
    const id = one[1];
    if (!(await userById(id, { fresh: true }))) return authError(res, 404, "user_not_found", "User not found");
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : null;
    if (email !== null && !EMAIL.test(email)) return authError(res, 400, "validation_failed", "Unable to validate email address: invalid format");
    let ban = "keep";
    let banFor = "0 seconds";
    if (body.ban_duration !== undefined) {
      const interval = body.ban_duration === "none" ? null : banInterval(body.ban_duration);
      if (body.ban_duration !== "none" && !interval) return authError(res, 400, "validation_failed", `invalid format for ban duration: ${String(body.ban_duration).slice(0, 40)}`);
      ban = interval ? "set" : "none";
      banFor = interval ?? banFor;
    }
    let row;
    try {
      row = firstRow(await sql(
        `with u as (
           update auth.users set
             email = case when :'set_email' = 'yes' then :'email' else email end,
             email_confirmed_at = case when :'confirm' = 'yes' then coalesce(email_confirmed_at, now()) else email_confirmed_at end,
             banned_until = case :'ban' when 'keep' then banned_until when 'none' then null else now() + (:'ban_for')::interval end
           where id = :'id'
           returning ${USER_COLUMNS})
         select row_to_json(u) from u;`,
        { id, set_email: email === null ? "no" : "yes", email: email ?? "", confirm: body.email_confirm === true ? "yes" : "no", ban, ban_for: banFor },
      ));
    } catch (e) {
      if (/duplicate key/i.test(e.message)) return authError(res, 422, "email_exists", "A user with this email address has already been registered");
      throw e;
    }
    log(`user ${id} changed${email ? " (email)" : ""}${ban === "set" ? ` (banned for ${banFor})` : ban === "none" ? " (ban lifted)" : ""}`);
    return asked(row);
  }

  if (one && req.method === "DELETE") {
    await readBody(req, 1024 * 1024);
    const id = one[1];
    if (!UUID.test(id)) return authError(res, 404, "user_not_found", "User not found");
    const out = await sql(`delete from auth.users where id = :'id' returning id;`, { id });
    userCache.delete(id);
    if (!out.trim()) return authError(res, 404, "user_not_found", "User not found");
    log(`user ${id} deleted`);
    return json(res, 200, {});
  }

  return notServed(req, res, url);
}

// ---------------------------------------------------------------------------------------------------------------------
// /storage/v1/* : the stored files
// Error bodies are Supabase Storage's own ({ statusCode, error, message }). Like the hosted service, every refusal
// is sent as HTTP 400 with the real status in the body's statusCode, except "too large" (413).
// ---------------------------------------------------------------------------------------------------------------------
function storageError(res, statusCode, error, message) {
  json(res, statusCode === 413 || statusCode >= 500 ? statusCode : 400, { statusCode: String(statusCode), error, message });
}
const notFound = (res) => storageError(res, 404, "not_found", "Object not found");
const rlsRefused = (res) => storageError(res, 403, "Unauthorized", "new row violates row-level security policy");

/** The characters Supabase Storage allows in an object's name. */
const KEY_CHARS = /^(\w|\/|!|-|\.|\*|'|\(|\)| |&|\$|@|=|;|:|\+|,|\?)*$/;
const BUCKET_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;

/** { bucket, name, file, meta } for the part of the address after /object/..., or null when it is not a usable key. */
function objectAt(rest) {
  let parts;
  try {
    parts = rest.split("/").map((p) => decodeURIComponent(p));
  } catch {
    return null;
  }
  const [bucket, ...segments] = parts;
  if (!bucket || !BUCKET_NAME.test(bucket)) return null;
  const name = segments.join("/");
  if (name.length > 1024 || !KEY_CHARS.test(name)) return null;
  if (segments.length === 0) return { bucket, name: "", file: null, meta: null }; // the bucket itself
  // nothing that could step outside the bucket's folder
  if (segments.some((s) => s === "" || s === "." || s === ".." || s.includes("/") || s.includes("\\") || s.includes("\0"))) return null;
  const file = path.join(OBJECTS, bucket, ...segments);
  if (!file.startsWith(path.join(OBJECTS, bucket) + path.sep)) return null;
  return { bucket, name, file, meta: `${path.join(META, bucket, ...segments)}.json` };
}

const bucketCache = new Map(); // id -> { bucket, at }
async function bucketConfig(id) {
  const cached = bucketCache.get(id);
  if (cached && Date.now() - cached.at < 60_000) return cached.bucket;
  const out = await sql(`select row_to_json(b) from (select id, public, file_size_limit, allowed_mime_types from storage.buckets where id = :'id') b;`, { id });
  const line = out.trim().split("\n")[0];
  const bucket = line ? JSON.parse(line) : null;
  bucketCache.set(id, { bucket, at: Date.now() });
  return bucket;
}

/** Asks the database, as the caller, one of the yes/no questions the storage rules in schema.sql ask. */
async function ask(fn, token) {
  try {
    const res = await fetch(`http://127.0.0.1:${PGRST_PORT}/rpc/${fn}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: "{}",
    });
    return res.ok && (await res.json()) === true;
  } catch {
    return false;
  }
}

/**
 * Who is calling: { role: "service" } for the service-role key (the rules do not apply to it), { role: "user", token,
 * sub } for anyone else with a valid token (the rules decide), or null after answering as Supabase Storage does.
 */
function caller(req, res) {
  const token = bearerOf(req);
  if (!token) {
    storageError(res, 400, "Error", "headers must have required property 'authorization'");
    return null;
  }
  try {
    const claims = verifyJwt(token);
    if (claims.role === "service_role") return { role: "service" };
    return { role: "user", token, sub: typeof claims.sub === "string" ? claims.sub : null };
  } catch (e) {
    storageError(res, 403, "Unauthorized", e instanceof JwtError ? e.message : "jwt malformed");
    return null;
  }
}

const mayRead = async (who) => who.role === "service" || (await ask("is_staff", who.token));
const mayInsert = mayRead; // bill_docs_read and bill_docs_insert ask the same question
const mayDelete = async (who) => who.role === "service" || (await ask("is_admin", who.token));

/** The file inside a multipart/form-data body, which is how supabase-js sends a File or Blob. */
function filePart(body, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  if (!m) return null;
  const boundary = Buffer.from(`--${m[1] ?? m[2]}`);
  const fields = {};
  let file = null;
  let at = body.indexOf(boundary);
  while (at !== -1) {
    const start = at + boundary.length;
    if (body.subarray(start, start + 2).toString() === "--") break; // the closing boundary
    const headEnd = body.indexOf("\r\n\r\n", start);
    const next = body.indexOf(boundary, start);
    if (headEnd === -1 || next === -1 || headEnd > next) break;
    const head = body.subarray(start, headEnd).toString("utf8");
    const content = body.subarray(headEnd + 4, next - 2); // minus the line break before the next boundary
    const name = /content-disposition:[^\r\n]*\bname="([^"]*)"/i.exec(head)?.[1] ?? "";
    if (/content-disposition:[^\r\n]*\bfilename=/i.test(head)) {
      if (!file) file = { bytes: content, contentType: /content-type:\s*([^\r\n]+)/i.exec(head)?.[1]?.trim() || "application/octet-stream" };
    } else fields[name] = content.toString("utf8");
    at = next;
  }
  return file ? { ...file, fields } : null;
}

const baseType = (contentType) => String(contentType ?? "").split(";")[0].trim().toLowerCase();

function typeAllowed(bucket, contentType) {
  const allowed = bucket.allowed_mime_types;
  if (!Array.isArray(allowed) || allowed.length === 0) return true;
  const type = baseType(contentType);
  return allowed.some((a) => a === type || a === "*/*" || (a.endsWith("/*") && type.startsWith(a.slice(0, -1))));
}

async function readMeta(at) {
  try {
    return JSON.parse(await fs.readFile(at.meta, "utf8"));
  } catch {
    return null;
  }
}

/** What Supabase Storage lists for a file. */
function describe(at, meta) {
  return {
    name: at.name,
    bucket_id: at.bucket,
    owner: meta?.owner ?? null,
    id: meta?.id ?? null,
    updated_at: meta?.updated_at ?? null,
    created_at: meta?.created_at ?? null,
    last_accessed_at: meta?.updated_at ?? null,
    metadata: meta ? { eTag: meta.etag, size: meta.size, mimetype: meta.content_type, cacheControl: meta.cache_control, lastModified: meta.updated_at, contentLength: meta.size, httpStatusCode: 200 } : null,
  };
}

async function upload(req, res, at, replace) {
  // the body is always read to the end before answering, so the browser gets the answer rather than a dropped connection
  const bucketPromise = bucketConfig(at.bucket).catch(() => undefined);
  const hardCap = 64 * 1024 * 1024;
  const { bytes: raw, tooLarge } = await readBody(req, hardCap);

  const who = caller(req, res);
  if (!who) return;
  const bucket = await bucketPromise;
  if (bucket === undefined) return storageError(res, 500, "Internal", "The local database is not answering, so the bucket could not be looked up.");
  if (!bucket) return storageError(res, 404, "Bucket not found", "Bucket not found");
  if (!at.file) return storageError(res, 400, "InvalidKey", "Invalid key: a file needs a name");

  let bytes = raw;
  let contentType = req.headers["content-type"] || "application/octet-stream";
  let cacheControl = /max-age=(\d+)/.exec(req.headers["cache-control"] ?? "")?.[1] ?? "3600";
  if (!tooLarge && baseType(contentType) === "multipart/form-data") {
    const part = filePart(raw, contentType);
    if (!part) return storageError(res, 400, "Error", "The upload held no file.");
    bytes = part.bytes;
    contentType = part.contentType;
    if (part.fields.cacheControl) cacheControl = part.fields.cacheControl;
  }

  const limit = typeof bucket.file_size_limit === "number" && bucket.file_size_limit > 0 ? bucket.file_size_limit : DEFAULT_FILE_LIMIT;
  if (tooLarge || bytes.length > limit) return storageError(res, 413, "Payload too large", "The object exceeded the maximum allowed size");
  if (!typeAllowed(bucket, contentType)) return storageError(res, 415, "invalid_mime_type", `mime type ${baseType(contentType)} is not supported`);

  const exists = existsSync(at.file);
  if (who.role === "user") {
    // bill_docs_insert lets active staff add a file; there is no rule for replacing one, so nobody but the server can
    if (!(await mayInsert(who))) return rlsRefused(res);
    if (replace && exists) return rlsRefused(res);
  }
  if (req.method === "PUT" && !exists) return notFound(res);
  if (exists && !replace) return storageError(res, 409, "Duplicate", "The resource already exists");

  const now = new Date().toISOString();
  const before = exists ? await readMeta(at) : null;
  const meta = {
    id: before?.id ?? randomUUID(),
    owner: who.role === "user" ? who.sub : null,
    content_type: baseType(contentType) || "application/octet-stream",
    size: bytes.length,
    cache_control: `max-age=${cacheControl}`,
    etag: `"${createHash("md5").update(bytes).digest("hex")}"`,
    created_at: before?.created_at ?? now,
    updated_at: now,
  };
  try {
    await fs.mkdir(path.dirname(at.file), { recursive: true });
    await fs.mkdir(path.dirname(at.meta), { recursive: true });
    // "wx": two uploads to one new address cannot both succeed
    await fs.writeFile(at.file, bytes, { flag: exists ? "w" : "wx" });
    await fs.writeFile(at.meta, JSON.stringify(meta, null, 2));
  } catch (e) {
    if (e.code === "EEXIST") return storageError(res, 409, "Duplicate", "The resource already exists");
    log(`could not store ${at.bucket}/${at.name}: ${e.message}`);
    return storageError(res, 500, "Internal", `The local gateway could not write the file to ${path.join(DATA, "storage")}.`);
  }
  return json(res, 200, { Id: meta.id, Key: `${at.bucket}/${at.name}` });
}

async function sendFile(req, res, at, { download = null } = {}) {
  let size;
  try {
    const stat = await fs.stat(at.file);
    if (!stat.isFile()) return notFound(res);
    size = stat.size;
  } catch {
    return notFound(res);
  }
  const meta = await readMeta(at);
  const headers = {
    "content-type": meta?.content_type || "application/octet-stream",
    "content-length": size,
    "cache-control": meta?.cache_control || "no-cache",
    ...(meta?.etag ? { etag: meta.etag } : {}),
    ...(meta?.updated_at ? { "last-modified": new Date(meta.updated_at).toUTCString() } : {}),
  };
  if (download !== null) {
    const fileName = (download || path.basename(at.name)).replace(/[^\w. ()-]/g, "_");
    headers["content-disposition"] = `attachment; filename="${fileName}"`;
  }
  res.writeHead(200, headers);
  if (req.method === "HEAD") return res.end();
  createReadStream(at.file).on("error", () => res.destroy()).pipe(res);
}

async function removeOne(at) {
  const meta = await readMeta(at);
  try {
    await fs.unlink(at.file);
  } catch {
    return null; // not there
  }
  await fs.unlink(at.meta).catch(() => {});
  return describe(at, meta);
}

async function storage(req, res, url) {
  const p = url.pathname.slice("/storage/v1".length);
  if (!p.startsWith("/object/")) return notServed(req, res, url);
  const rest = p.slice("/object/".length);
  const method = req.method;

  // signed links
  if (rest.startsWith("sign/")) {
    const at = objectAt(rest.slice("sign/".length));
    if (method === "POST") {
      const body = await readJson(req);
      const who = caller(req, res);
      if (!who) return;
      if (!at?.file) return storageError(res, 400, "InvalidKey", "Invalid key");
      const seconds = Number(body?.expiresIn);
      if (!Number.isFinite(seconds) || seconds <= 0) return storageError(res, 400, "Error", "body/expiresIn must be >= 1");
      if (!(await mayRead(who)) || !existsSync(at.file)) return notFound(res);
      const issued = Math.floor(Date.now() / 1000);
      const token = signJwt({ url: `${at.bucket}/${at.name}`, iat: issued, exp: issued + Math.floor(seconds) });
      return json(res, 200, { signedURL: `/object/sign/${at.bucket}/${at.name}?token=${token}` });
    }
    if (method === "GET" || method === "HEAD") {
      if (!at?.file) return notFound(res);
      try {
        const claims = verifyJwt(url.searchParams.get("token") ?? "");
        if (claims.url !== `${at.bucket}/${at.name}`) throw new JwtError("signature", "invalid signature");
      } catch (e) {
        return storageError(res, 400, "InvalidJWT", e instanceof JwtError ? e.message : "jwt malformed");
      }
      return sendFile(req, res, at, { download: url.searchParams.has("download") ? url.searchParams.get("download") : null });
    }
    return notServed(req, res, url);
  }

  if (rest.startsWith("public/")) {
    // only for buckets marked public; the app's one bucket is private
    const at = objectAt(rest.slice("public/".length));
    const bucket = at ? await bucketConfig(at.bucket).catch(() => null) : null;
    if ((method !== "GET" && method !== "HEAD") || !at?.file || !bucket?.public) return notFound(res);
    return sendFile(req, res, at);
  }

  if (method === "GET" || method === "HEAD") {
    const at = objectAt(rest.startsWith("authenticated/") ? rest.slice("authenticated/".length) : rest);
    const who = caller(req, res);
    if (!who) return;
    // a file the rules hide looks exactly like a file that is not there
    if (!at?.file || !(await mayRead(who))) return notFound(res);
    return sendFile(req, res, at);
  }

  if (method === "POST" || method === "PUT") {
    const at = objectAt(rest);
    if (!at) {
      await readBody(req, 0);
      return storageError(res, 400, "InvalidKey", `Invalid key: ${rest}`);
    }
    return upload(req, res, at, method === "PUT" || String(req.headers["x-upsert"]).toLowerCase() === "true");
  }

  if (method === "DELETE") {
    const body = await readJson(req);
    const who = caller(req, res);
    if (!who) return;
    const at = objectAt(rest);
    if (!at) return storageError(res, 400, "InvalidKey", `Invalid key: ${rest}`);
    const allowed = await mayDelete(who);
    if (at.file) {
      // one file, by its address
      const removed = allowed ? await removeOne(at) : null;
      return removed ? json(res, 200, { message: "Successfully deleted" }) : notFound(res);
    }
    // a list of files in the bucket. A file the rules will not let the caller delete is skipped without an error,
    // which is what row-level security does on Supabase: the answer lists only what was really deleted.
    const prefixes = Array.isArray(body?.prefixes) ? body.prefixes.filter((x) => typeof x === "string") : null;
    if (!prefixes) return storageError(res, 400, "Error", "body must have required property 'prefixes'");
    const removed = [];
    if (allowed) {
      for (const prefix of prefixes) {
        const target = objectAt(`${at.bucket}/${prefix.split("/").map(encodeURIComponent).join("/")}`);
        const gone = target?.file ? await removeOne(target) : null;
        if (gone) removed.push(gone);
      }
    }
    return json(res, 200, removed);
  }

  return notServed(req, res, url);
}

// ---------------------------------------------------------------------------------------------------------------------
function notServed(req, res, url) {
  if (!req.readableEnded) req.resume();
  log(`NOT SERVED: ${req.method} ${url.pathname}`);
  json(res, 404, {
    message: `The local dev gateway does not serve ${req.method} ${url.pathname}. It covers what the app uses of Supabase (the list is at the top of tools/dev-stack/gateway.mjs).`,
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`);
  // path only: a signed link's token is in the query string and is never logged
  res.on("finish", () => log(req.method, url.pathname, res.statusCode));
  const cors = corsHeaders(req);

  if (req.method === "OPTIONS") {
    res.writeHead(204, cors);
    return res.end();
  }
  if (url.pathname === "/rest/v1" || url.pathname.startsWith("/rest/v1/")) return rest(req, res);

  for (const [name, value] of Object.entries(cors)) res.setHeader(name, value);
  const section = url.pathname.startsWith("/auth/v1/") ? auth : url.pathname.startsWith("/storage/v1/") ? storage : notServed;
  Promise.resolve(section(req, res, url)).catch((e) => {
    log(`error in ${req.method} ${url.pathname}: ${e instanceof Error ? e.message : String(e)}`);
    if (!res.headersSent) json(res, 500, { code: 500, error_code: "unexpected_failure", msg: `The local dev gateway hit an error. See ${LOG_FILE}.`, message: `The local dev gateway hit an error. See ${LOG_FILE}.` });
    else res.destroy();
  });
});

server.on("error", (e) => {
  console.error(e.code === "EADDRINUSE" ? `Port ${PORT} is already in use, so the gateway cannot start.` : `The gateway could not start: ${e.message}`);
  process.exit(1);
});
server.listen(PORT, "127.0.0.1", () => log(`gateway listening on ${SUPABASE_URL} (PostgREST on ${PGRST_PORT}, files in ${path.join(DATA, "storage")})`));

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.closeAllConnections();
    server.close(() => process.exit(0));
  });
}
