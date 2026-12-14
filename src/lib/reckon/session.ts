/**
 * The app's connection to Reckon, and the one safe way to put a qbXML document in front of the company file.
 *
 * Everything that talks to Reckon goes through here: the sign-in (tokens, kept encrypted), the company-file details,
 * runQbxml (send one document) and pollQbxml (collect the answer to one Reckon was still working on).
 *
 * What runQbxml guarantees:
 *   * One request at a time across every server instance: the "reckon" lock is held around each send, and nothing new
 *     is sent while Reckon is still working on an earlier request.
 *   * Every request is checked against the qbXML rules before it is written out; a document that fails is never sent.
 *   * A run of answers that point at our own setup pauses sending before Reckon blocks the company file.
 *   * Every call is written to the Reckon log, without the company-file password, the tokens or the keys.
 *   * A call never runs past the life of the server function that made it.
 *
 * It throws ReckonNotReadyError only when nothing was sent. Once a document has left, it always returns an outcome.
 */
import type { Ctx } from "@/lib/app/ctx";
import type { ReckonStatusResponse, TestConnectionResponse } from "@/lib/api/types";
import { decryptSecret, encryptSecret } from "@/lib/crypto";
import { storableText, storableTextOrNull } from "@/lib/outsideText";
import { listCompanyFiles, MAX_FILE_USERNAME_LENGTH, NOT_SENT, POLL_TIMEOUT_MS, pollRequest, ReckonApiError, submitQbxml, SUBMIT_TIMEOUT_MS } from "@/lib/reckon/client";
import { reckonConfigFromEnv } from "@/lib/reckon/config";
import { buildAuthorizeUrl, createPkcePair, createState, exchangeCode, refreshTokens } from "@/lib/reckon/oauth";
import { companyQueryRq, parseQbxml, serializeQbxml, toCompany, validateRequest } from "@/lib/reckon/qbxml";
import { missedSyncJob } from "@/lib/reckon/schedule";
import type { QbxmlResponse, XmlNode } from "@/lib/reckon/qbxml/types";
import { ReckonAuthError, ReckonConfigError, type CompanyFile, type FileCredentials, type RahErrorCode, type RahOutcome, type ReckonConfig, type TokenSet } from "@/lib/reckon/types";
import type { ReckonConnection, ReckonLogEntry } from "@/lib/types";

// ---------------------------------------------------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------------------------------------------------
/** A server function is given 300 seconds. Work is planned against this much of it, counted from when it starts. */
export const FUNCTION_BUDGET_MS = 270_000;
/** A call to Reckon is given no longer than the time left less this, so there is always time to record the answer. */
export const CALL_MARGIN_MS = 10_000;
/** Nothing is sent to Reckon with less than this left. */
export const MIN_TIME_TO_SEND_MS = 60_000;
/** An answer is not asked for (which changes nothing in Reckon) unless the call can be given at least this long. */
export const MIN_TIME_TO_ASK_MS = 5_000;
/** How long the "reckon" lock is held for when nobody lets go of it (a killed server): a little over one function's life. */
export const RECKON_LOCK_SECONDS = 330;
/** A "sending" attempt older than this was left behind by a server that was stopped mid-send. */
export const SENDING_STALE_MS = 6 * 60_000;
/** The access token is renewed when it has less than this left. */
export const TOKEN_REFRESH_WINDOW_MS = 5 * 60_000;
/** Answers in a row that point at our setup or our document before sending is paused. */
export const BREAKER_THRESHOLD = 3;
export const BREAKER_PAUSE_MS = 30 * 60_000;
/** Reckon says it has blocked the company file: stay well away for a while. */
export const BLOCKED_PAUSE_MS = 60 * 60_000;

const TOKEN_LOCK_SECONDS = 60;
const TOKEN_WAIT_MS = 250;
const TOKEN_WAIT_TRIES = 180; // 45 seconds: longer than one refresh can take
const LOCK_WAIT_MS = 250;
const LOCK_WAIT_TRIES = 12; // 3 seconds: enough to step around a quick query, not long enough to queue behind a send

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------------------------------
export type NotReadyCode = "not_configured" | "not_connected" | "no_file" | "paused" | "busy" | "reconnect";

const NOT_READY: Record<NotReadyCode, string> = {
  not_configured: "This app has not been set up to talk to Reckon yet. Ask whoever looks after the app to add the Reckon keys to its settings.",
  not_connected: "This app is not connected to Reckon yet. An admin needs to connect to Reckon in Settings.",
  no_file: "The Reckon company file details have not all been entered yet. An admin needs to choose the company file and enter its username and password in Settings.",
  paused: "Sending to Reckon is paused after several errors in a row, so nothing was sent. An admin needs to check the Reckon details in Settings and press Resume.",
  busy: "Reckon is still working on the last request, so nothing new was sent. Give it a minute or two, then try again.",
  reconnect: "The connection to Reckon has expired or been removed. An admin needs to connect to Reckon again in Settings.",
};

/**
 * Reckon cannot be used right now, and nothing was sent. `userMessage` (also the error's message) is a complete
 * sentence for staff that says what to do next.
 */
export class ReckonNotReadyError extends Error {
  readonly code: NotReadyCode;
  readonly userMessage: string;
  constructor(code: NotReadyCode, userMessage?: string) {
    const text = userMessage?.trim() || NOT_READY[code];
    super(text);
    this.name = "ReckonNotReadyError";
    this.code = code;
    this.userMessage = text;
  }
}

/**
 * A request to this module that could not be carried out, for a reason staff can act on.
 *   invalid_input  what was typed in is not usable (nothing was sent to Reckon);
 *   not_found      the thing asked about does not exist here;
 *   failed         Reckon said no, or could not be reached, and nothing was changed;
 *   unconfirmed    Reckon may or may not have done it; the message says how to find out.
 */
export class ReckonCallError extends Error {
  readonly code: "invalid_input" | "not_found" | "failed" | "unconfirmed";
  readonly userMessage: string;
  constructor(code: "invalid_input" | "not_found" | "failed" | "unconfirmed", userMessage: string) {
    super(userMessage);
    this.name = "ReckonCallError";
    this.code = code;
    this.userMessage = userMessage;
  }
}

const SECRETS_KEY_MESSAGE =
  "This app cannot keep the Reckon sign-in safe yet because its SECRETS_KEY setting is missing or not usable. Ask whoever looks after the app to set it, then try again.";
const UNREADABLE_SECRET_MESSAGE =
  "The app could not read its saved Reckon sign-in details. Ask whoever looks after the app to check its SECRETS_KEY setting. If that key has changed, an admin needs to connect to Reckon again and re-enter the company file password in Settings.";
const NO_OFFLINE_ACCESS_MESSAGE =
  "Reckon signed you in but did not give this app permission to stay connected, so the connection was not saved. Connect again and allow the access it asks for.";

/**
 * Every sentence beginConnect and completeConnect can fail with from this module, by a short name (the ones from the
 * sign-in itself are lib/reckon/oauth's OAUTH_SENTENCES). The Settings screen is sent the name, never the sentence:
 * see app/api/reckon/connectNotices.
 */
export const CONNECT_SENTENCES = {
  ...NOT_READY,
  secrets_key: SECRETS_KEY_MESSAGE,
  unreadable_secret: UNREADABLE_SECRET_MESSAGE,
  no_offline_access: NO_OFFLINE_ACCESS_MESSAGE,
} as const;

const OUT_OF_TIME_MESSAGE = "There was not enough time left to send this to Reckon safely, so nothing was sent. Try again.";
const OUT_OF_TIME_TO_ASK_MESSAGE = "There was not enough time left to ask Reckon for its answer this time. It will be asked again shortly.";
const INVALID_DOCUMENT_MESSAGE =
  "The app put together a request that Reckon would not accept, so nothing was sent. This is a fault in the app rather than anything you did. Contact support (whoever looks after the app) and tell them which bill it was.";
const UNREADABLE_ANSWER_MESSAGE =
  "Reckon answered, but the app could not read the answer. We can't tell from it what Reckon did, so it needs checking against Reckon before anything is sent again.";

// ---------------------------------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------------------------------
function requireConfig(ctx: Ctx): ReckonConfig {
  try {
    return reckonConfigFromEnv(ctx.env);
  } catch (e) {
    if (e instanceof ReckonConfigError) throw new ReckonNotReadyError("not_configured");
    throw e;
  }
}

/** Encrypts a secret for the connection row. */
function seal(plain: string): string {
  try {
    return encryptSecret(plain);
  } catch {
    throw new ReckonNotReadyError("not_configured", SECRETS_KEY_MESSAGE);
  }
}

/** Reads a secret back from the connection row. */
function unseal(enc: string): string {
  try {
    return decryptSecret(enc);
  } catch {
    throw new ReckonNotReadyError("not_configured", UNREADABLE_SECRET_MESSAGE);
  }
}

function secretsKeyUsable(): boolean {
  try {
    encryptSecret("check");
    return true;
  } catch {
    return false;
  }
}

/** Options for the HTTP layer. `fetchImpl` is only ever set by a test's Ctx; serverCtx() leaves it out. */
function httpOpts(ctx: Ctx): { fetchImpl?: typeof fetch } {
  return ctx.fetchImpl ? { fetchImpl: ctx.fetchImpl } : {};
}

function isPaused(conn: ReckonConnection, nowMs: number): boolean {
  if (!conn.paused_until) return false;
  const until = Date.parse(conn.paused_until);
  return !Number.isNaN(until) && until > nowMs;
}

/** A time of day as staff would say it, in Melbourne: "3:45 pm". */
function clockTime(iso: string): string {
  const text = new Intl.DateTimeFormat("en-AU", { timeZone: "Australia/Melbourne", hour: "numeric", minute: "2-digit", hour12: true }).format(new Date(iso));
  return text.replace(/\u202f|\u00a0/g, " ");
}

function pausedError(conn: ReckonConnection): ReckonNotReadyError {
  const until = conn.paused_until ? ` until ${clockTime(conn.paused_until)}` : "";
  return new ReckonNotReadyError(
    "paused",
    `Sending to Reckon is paused${until} after several errors in a row, so nothing was sent. An admin needs to check the Reckon details in Settings (the last error is shown there) and press Resume.`,
  );
}

/** The stored refresh token, or the reason there is none. */
function requireRefreshToken(conn: ReckonConnection): string {
  if (conn.refresh_token_enc) return conn.refresh_token_enc;
  // connected_at survives a sign-in that Reckon has ended; disconnect() clears it
  throw new ReckonNotReadyError(conn.connected_at ? "reconnect" : "not_connected");
}

function requireFile(conn: ReckonConnection): FileCredentials {
  if (!conn.file_path || !conn.file_username || !conn.file_password_enc) throw new ReckonNotReadyError("no_file");
  return { filePath: conn.file_path, username: conn.file_username, password: unseal(conn.file_password_enc) };
}

/**
 * Removes anything secret from text on its way to the log, however it is written, and anything the database cannot
 * hold (U+0000, half of a two-part character): the Repo refuses such text, and a refused log entry is a call to
 * Reckon with no record of it. The secrets go first, so that a secret cannot hide behind a character taken out.
 */
function scrub(text: string | null, secrets: string[]): string | null {
  if (text === null) return null;
  let out = text;
  for (let pass = 0; pass < 2; pass++) {
    for (const secret of secrets) {
      if (!secret) continue;
      for (const form of new Set([secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret)])) {
        if (form) out = out.split(form).join("[redacted]");
      }
    }
    // once more after the clean-up: a secret split by a padding character is whole again once the padding is gone
    const cleaned = storableText(out);
    if (cleaned === out) break;
    out = cleaned;
  }
  return out;
}

/**
 * An answer from Reckon as the rest of the app may use it: the same answer, with the characters the database cannot
 * hold taken out of every piece of text in it. This is the door Reckon's text comes in by (the HTTP client hands
 * the body over as it arrived), so everything read from the answer afterwards can be stored: supplier names and the
 * other lists, the reason a bill was refused, the connection's last error, the log.
 */
export function cleanOutcome(outcome: RahOutcome): RahOutcome {
  switch (outcome.kind) {
    case "complete":
      return { ...outcome, data: storableText(outcome.data) };
    case "pending":
      return { ...outcome, requestId: storableText(outcome.requestId) };
    case "rejected":
      return { ...outcome, message: storableText(outcome.message), raw: storableTextOrNull(outcome.raw) };
    case "unknown":
      return { ...outcome, message: storableText(outcome.message), raw: storableTextOrNull(outcome.raw) };
  }
}

async function writeLog(ctx: Ctx, entry: Omit<ReckonLogEntry, "id" | "created_at">, secrets: string[]): Promise<void> {
  try {
    await ctx.repo.logReckonCall({
      ...entry,
      batch_id: storableTextOrNull(entry.batch_id),
      request_id: storableTextOrNull(entry.request_id),
      request_xml: scrub(entry.request_xml, secrets),
      response_xml: scrub(entry.response_xml, secrets),
      error: scrub(entry.error, secrets),
    });
  } catch (e) {
    // The log must never be the reason an answer from Reckon is lost.
    console.error("Reckon log: the entry could not be written", e instanceof Error ? e.message : e);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Status, connecting and disconnecting
// ---------------------------------------------------------------------------------------------------------------------
/** What the Settings screen may know about the connection. Never includes a token, a key or the password. */
export async function getStatus(ctx: Ctx): Promise<ReckonStatusResponse> {
  const conn = await ctx.repo.getConnection();
  const missing: string[] = [];
  try {
    reckonConfigFromEnv(ctx.env);
  } catch (e) {
    if (e instanceof ReckonConfigError) missing.push(...e.missing);
    else throw e;
  }
  if (!secretsKeyUsable()) missing.push("SECRETS_KEY");
  return {
    connected: conn.refresh_token_enc !== null,
    file_path: conn.file_path,
    file_username: conn.file_username,
    has_file_password: conn.file_password_enc !== null,
    connected_at: conn.connected_at,
    company_name: conn.company_name,
    last_sync_at: conn.last_sync_at,
    last_sync_error: conn.last_sync_error,
    sync_in_progress: conn.pending_request_id !== null && conn.pending_request_purpose === "sync",
    last_sync_job_at: conn.last_sync_job_at,
    // only once Reckon is connected: before that the scheduled copy has nothing to copy, and nothing is overdue
    sync_job_missed_at: conn.refresh_token_enc !== null ? missedSyncJob(ctx.now(), conn.last_sync_job_at, conn.connected_at) : null,
    paused_until: isPaused(conn, ctx.now().getTime()) ? conn.paused_until : null,
    last_error: conn.last_error,
    refresh_token_obtained_at: conn.refresh_token_obtained_at,
    configured: missing.length === 0,
    missing_env: missing,
  };
}

/**
 * Starts the sign-in with Reckon. Send the admin's browser to `url`; keep `state` and `codeVerifier` on the server
 * side of the session (an httpOnly cookie) and hand the verifier back to completeConnect once `state` has been
 * compared with what Reckon returns.
 */
export function beginConnect(ctx: Ctx): { url: string; state: string; codeVerifier: string } {
  const cfg = requireConfig(ctx);
  seal("check"); // no point sending anyone to Reckon if the tokens could not be stored afterwards
  const pkce = createPkcePair();
  const state = createState();
  return { url: buildAuthorizeUrl(cfg, { state, codeChallenge: pkce.challenge }), state, codeVerifier: pkce.verifier };
}

/** Runs `work` holding the "token" lock, so it cannot interleave with a token refresh on another instance. */
async function withTokenLock<T>(ctx: Ctx, work: () => Promise<T>): Promise<T> {
  const owner = ctx.newId();
  let held = false;
  for (let i = 0; i < TOKEN_WAIT_TRIES && !held; i++) {
    held = await ctx.repo.acquireLock("token", owner, TOKEN_LOCK_SECONDS);
    if (!held) await sleep(TOKEN_WAIT_MS);
  }
  // After that long the holder is gone or stuck; a person's sign-in or sign-out goes ahead regardless.
  try {
    return await work();
  } finally {
    if (held) await ctx.repo.releaseLock("token", owner).catch(() => undefined);
  }
}

/** Finishes the sign-in: swaps Reckon's code for tokens and stores them encrypted. */
export async function completeConnect(ctx: Ctx, p: { code: string; codeVerifier: string; staffId: string }): Promise<void> {
  const cfg = requireConfig(ctx);
  seal("check");
  let tokens: TokenSet;
  try {
    tokens = await exchangeCode(cfg, { code: p.code, codeVerifier: p.codeVerifier }, { ...httpOpts(ctx), now: () => ctx.now() });
  } catch (e) {
    if (e instanceof ReckonAuthError) throw new ReckonCallError("failed", e.message);
    throw e;
  }
  const refreshToken = tokens.refreshToken;
  if (!refreshToken) {
    throw new ReckonCallError("failed", NO_OFFLINE_ACCESS_MESSAGE);
  }
  const now = ctx.now().toISOString();
  await withTokenLock(ctx, async () => {
    await ctx.repo.saveConnection({
      access_token_enc: seal(tokens.accessToken),
      access_token_expires_at: tokens.expiresAt,
      refresh_token_enc: seal(refreshToken),
      refresh_token_obtained_at: now,
      connected_by: p.staffId,
      connected_at: now,
      consecutive_errors: 0,
      paused_until: null,
      last_error: null,
    });
  });
}

/** Forgets the Reckon sign-in and the company-file password. The file location and username are kept. */
export async function disconnect(ctx: Ctx): Promise<void> {
  await withTokenLock(ctx, async () => {
    await ctx.repo.saveConnection({
      access_token_enc: null,
      access_token_expires_at: null,
      refresh_token_enc: null,
      refresh_token_obtained_at: null,
      file_password_enc: null,
      connected_by: null,
      connected_at: null,
      last_error: null,
    });
  });
}

/** Lifts a pause and forgets the errors that led to it. */
export async function resume(ctx: Ctx): Promise<void> {
  await ctx.repo.saveConnection({ paused_until: null, consecutive_errors: 0, last_error: null });
}

// ---------------------------------------------------------------------------------------------------------------------
// The access token
// ---------------------------------------------------------------------------------------------------------------------
/** The stored access token when it is good for at least five more minutes, else null. */
function usableToken(ctx: Ctx, conn: ReckonConnection): string | null {
  if (!conn.access_token_enc || !conn.access_token_expires_at) return null;
  const expires = Date.parse(conn.access_token_expires_at);
  if (Number.isNaN(expires) || expires - ctx.now().getTime() <= TOKEN_REFRESH_WINDOW_MS) return null;
  return unseal(conn.access_token_enc);
}

async function saveWithRetries(ctx: Ctx, patch: Parameters<Ctx["repo"]["saveConnection"]>[0]): Promise<void> {
  // Reckon has already replaced the refresh token; losing the new one means a person has to connect again.
  let last: unknown;
  for (let i = 0; i < 3; i++) {
    try {
      await ctx.repo.saveConnection(patch);
      return;
    } catch (e) {
      last = e;
      await sleep(200 * (i + 1));
    }
  }
  throw last;
}

/**
 * A valid access token, renewed first when it has less than five minutes left.
 *
 * Reckon's refresh token works once: each renewal returns a new one that replaces it. So only one instance renews at
 * a time (the "token" lock), the connection is read again once the lock is held (another instance may just have
 * renewed), and the new refresh token is saved before the access token is handed back.
 *
 * `forceRefresh` renews even though the stored token looks current (Reckon has just refused it). `rejectedToken` is
 * the token that was refused; when the stored one is already a different token, that one is returned instead.
 *
 * Throws ReckonNotReadyError: "reconnect" when Reckon no longer accepts the refresh token (recorded as last_error),
 * "not_connected" when there has never been a sign-in, "busy" when the sign-in service cannot be reached right now.
 */
export async function getAccessToken(ctx: Ctx, opts: { forceRefresh?: boolean; rejectedToken?: string } = {}): Promise<string> {
  const cfg = requireConfig(ctx);
  const force = opts.forceRefresh === true;
  let rejected: string | null | undefined = opts.rejectedToken;
  const good = (token: string | null): token is string => token !== null && !(force && token === rejected);

  for (let attempt = 0; attempt < TOKEN_WAIT_TRIES; attempt++) {
    const conn = await ctx.repo.getConnection();
    if (force && rejected === undefined) rejected = conn.access_token_enc ? unseal(conn.access_token_enc) : null;
    const current = usableToken(ctx, conn);
    if (good(current)) return current;
    requireRefreshToken(conn);

    const owner = ctx.newId();
    if (!(await ctx.repo.acquireLock("token", owner, TOKEN_LOCK_SECONDS))) {
      // Another instance is renewing. Wait for it and read what it saved.
      await sleep(TOKEN_WAIT_MS);
      continue;
    }
    try {
      const latest = await ctx.repo.getConnection();
      const already = usableToken(ctx, latest);
      if (good(already)) return already;
      const refreshEnc = requireRefreshToken(latest);

      let tokens: TokenSet;
      try {
        tokens = await refreshTokens(cfg, unseal(refreshEnc), { ...httpOpts(ctx), now: () => ctx.now() });
      } catch (e) {
        if (!(e instanceof ReckonAuthError)) throw e;
        if (!e.reconnect) throw new ReckonNotReadyError("busy", e.message);
        // Reckon will not take this refresh token again. Unless someone has stored a newer one meanwhile, the
        // connection is over until an admin signs in again.
        const after = await ctx.repo.getConnection();
        if (after.refresh_token_enc !== null && after.refresh_token_enc !== refreshEnc) continue;
        await ctx.repo.saveConnection({
          access_token_enc: null,
          access_token_expires_at: null,
          refresh_token_enc: null,
          refresh_token_obtained_at: null,
          last_error: storableText(e.message),
        });
        throw new ReckonNotReadyError("reconnect", e.message);
      }

      const now = ctx.now().toISOString();
      const rotated = tokens.refreshToken !== null && tokens.refreshToken !== unseal(refreshEnc);
      await saveWithRetries(ctx, {
        access_token_enc: seal(tokens.accessToken),
        access_token_expires_at: tokens.expiresAt,
        ...(rotated && tokens.refreshToken ? { refresh_token_enc: seal(tokens.refreshToken), refresh_token_obtained_at: now } : {}),
      });
      return tokens.accessToken;
    } finally {
      await ctx.repo.releaseLock("token", owner).catch(() => undefined);
    }
  }
  throw new ReckonNotReadyError("busy", "The app is still renewing its sign-in with Reckon. Try again in a minute.");
}

// ---------------------------------------------------------------------------------------------------------------------
// Company file details
// ---------------------------------------------------------------------------------------------------------------------
/** The company files the signed-in Reckon user can open, for the pick list in Settings. */
export async function listFiles(ctx: Ctx): Promise<CompanyFile[]> {
  const cfg = requireConfig(ctx);
  let token = await getAccessToken(ctx);
  const started = Date.now();
  const note = "GET v2/userfiles (the list of company files)";
  const log = (error: string | null, status: number | null, secrets: string[]) =>
    writeLog(ctx, { purpose: "test", batch_id: null, request_xml: note, http_status: status, request_id: null, response_xml: null, error, duration_ms: Date.now() - started }, secrets);
  try {
    let files: CompanyFile[];
    try {
      files = await listCompanyFiles(cfg, token, httpOpts(ctx));
    } catch (e) {
      if (!(e instanceof ReckonApiError) || e.code !== "token_invalid") throw e;
      const refused = token;
      token = await getAccessToken(ctx, { forceRefresh: true, rejectedToken: refused });
      files = await listCompanyFiles(cfg, token, httpOpts(ctx));
    }
    await log(null, 200, [token, cfg.subscriptionKey, cfg.clientSecret]);
    return files;
  } catch (e) {
    if (e instanceof ReckonApiError) {
      await log(e.message, e.httpStatus, [token, cfg.subscriptionKey, cfg.clientSecret]);
      if (e.code === "token_invalid") throw new ReckonNotReadyError("reconnect", e.message);
      throw new ReckonCallError("failed", e.message);
    }
    throw e;
  }
}

const hasControl = (text: string) => /[\u0000-\u001f\u007f]/.test(text);

/**
 * Saves which company file to use and the company-file user the app signs in as. The location and username are
 * trimmed; the password is stored encrypted and is kept as it was when it is left out.
 * Throws ReckonCallError("invalid_input") with a sentence for the person at the keyboard when something is not usable.
 */
export async function saveFileDetails(ctx: Ctx, details: { file_path: string; file_username: string; file_password?: string }): Promise<void> {
  const invalid = (message: string) => new ReckonCallError("invalid_input", message);
  const path = typeof details.file_path === "string" ? details.file_path.trim() : "";
  const username = typeof details.file_username === "string" ? details.file_username.trim() : "";
  const password = details.file_password;

  if (!path) throw invalid("Enter the company file location, for example Q:\\Company.QBW. In Reckon, open the company file and press Ctrl+1 to see it.");
  if (hasControl(path) || path.length > 260) throw invalid("That company file location is not usable. It should be one line such as Q:\\Company.QBW.");
  if (!/\.qbw$/i.test(path)) {
    throw invalid("The company file location should be the full path ending in .QBW, for example Q:\\Company.QBW. In Reckon, open the company file and press Ctrl+1 to see it.");
  }
  if (!username) throw invalid("Enter the company file username this app should sign in with.");
  if (hasControl(username)) throw invalid("That company file username is not usable. Type it again on one line.");
  if (username.length > MAX_FILE_USERNAME_LENGTH) {
    throw invalid(
      `Reckon only accepts company file usernames of up to ${MAX_FILE_USERNAME_LENGTH} characters. Shorten the username in Reckon (Company > Users > Set Up Users and Roles), then enter the new one here.`,
    );
  }
  if (password !== undefined) {
    if (typeof password !== "string" || password === "") {
      throw invalid("Enter the company file password. Reckon will not let this app in without one, so that user needs a password in Reckon.");
    }
    if (hasControl(password) || password !== password.trim()) {
      throw invalid("The company file password starts or ends with a space, or has a line break in it. Type it again without them.");
    }
  }

  const conn = await ctx.repo.getConnection();
  if (password === undefined && !conn.file_password_enc) {
    throw invalid("Enter the company file password. Reckon will not let this app in without one.");
  }
  const sameFile = (conn.file_path ?? "").toLowerCase() === path.toLowerCase();
  await ctx.repo.saveConnection({
    file_path: path,
    file_username: username,
    ...(password !== undefined ? { file_password_enc: seal(password) } : {}),
    ...(sameFile ? {} : { company_name: null }),
    // new details deserve a fresh count; a pause stays until it runs out or an admin presses Resume
    consecutive_errors: 0,
    last_error: null,
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Sending a document
// ---------------------------------------------------------------------------------------------------------------------
export type ReckonPurpose = ReckonLogEntry["purpose"];
export type SubmitPurpose = Exclude<ReckonPurpose, "poll">;

export interface RunOptions {
  /** Bills sent together share this; it is written to the log, and the caller's own "sending" attempts are told apart by it. */
  batchId?: string;
  /** What Reckon does with the rest of the document after one request fails. Default continueOnError. */
  onError?: "continueOnError" | "stopOnError";
  /** When the server function making this call must be finished. Default: 270 seconds from now. */
  deadline?: Date;
}

export interface RunResult {
  outcome: RahOutcome;
  /** The parsed answer, one entry per request, when the outcome is "complete"; otherwise null. */
  responses: QbxmlResponse[] | null;
}

/** Rejections that say something is wrong with our setup or with what we sent. Three in a row pause sending. */
const COUNTED: ReadonlySet<RahErrorCode> = new Set<RahErrorCode>(["bad_file_path", "bad_file_credentials", "invalid_request", "invalid_qbxml", "other"]);

/** Keeps the count of setup errors on the connection row, and pauses sending when it gets high. Never throws. */
async function recordOutcome(ctx: Ctx, outcome: RahOutcome): Promise<void> {
  try {
    if (outcome.kind !== "complete" && outcome.kind !== "rejected") return;
    const conn = await ctx.repo.getConnection();
    const nowMs = ctx.now().getTime();
    if (outcome.kind === "complete") {
      if (conn.consecutive_errors !== 0 || conn.last_error !== null) await ctx.repo.saveConnection({ consecutive_errors: 0, last_error: null });
      return;
    }
    if (outcome.code === "blocked") {
      await ctx.repo.saveConnection({ paused_until: new Date(nowMs + BLOCKED_PAUSE_MS).toISOString(), last_error: outcome.message });
      return;
    }
    // Someone else being in the company file says nothing about our setup.
    if (outcome.code === "file_user_logged_in" || outcome.code === "single_user_mode") return;
    if (COUNTED.has(outcome.code) && outcome.httpStatus !== NOT_SENT) {
      const count = conn.consecutive_errors + 1;
      await ctx.repo.saveConnection({
        consecutive_errors: count,
        last_error: outcome.message,
        ...(count >= BREAKER_THRESHOLD ? { paused_until: new Date(nowMs + BREAKER_PAUSE_MS).toISOString() } : {}),
      });
      return;
    }
    // The sign-in, the subscription key, access to the file, a request we refused to send: shown in Settings, not counted.
    await ctx.repo.saveConnection({ last_error: outcome.message });
  } catch (e) {
    console.error("Reckon: the outcome could not be recorded on the connection", e instanceof Error ? e.message : e);
  }
}

function logFields(outcome: RahOutcome): Pick<ReckonLogEntry, "http_status" | "request_id" | "response_xml" | "error"> {
  switch (outcome.kind) {
    case "complete":
      return { http_status: outcome.httpStatus, request_id: null, response_xml: outcome.data, error: null };
    case "pending":
      return { http_status: outcome.httpStatus, request_id: outcome.requestId, response_xml: null, error: null };
    case "rejected":
      return { http_status: outcome.httpStatus === NOT_SENT ? null : outcome.httpStatus, request_id: null, response_xml: outcome.raw, error: `[${outcome.code}] ${outcome.message}` };
    case "unknown":
      return { http_status: outcome.httpStatus, request_id: null, response_xml: outcome.raw, error: outcome.message };
  }
}

/** Reads a complete answer. An answer that cannot be read leaves the question open, so it becomes "unknown". */
function readAnswer(outcome: RahOutcome): { result: RunResult; parseProblem: string | null } {
  if (outcome.kind !== "complete") return { result: { outcome, responses: null }, parseProblem: null };
  try {
    return { result: { outcome, responses: parseQbxml(outcome.data) }, parseProblem: null };
  } catch (e) {
    return {
      result: { outcome: { kind: "unknown", httpStatus: outcome.httpStatus, message: UNREADABLE_ANSWER_MESSAGE, raw: outcome.data.slice(0, 2000) }, responses: null },
      parseProblem: e instanceof Error ? e.message : "The answer could not be read.",
    };
  }
}

/** Everything wrong with a request document, in words for whoever reads the log. Empty when it may be sent. */
function documentProblems(requests: XmlNode[]): string[] {
  if (!Array.isArray(requests) || requests.length === 0) return ["The document holds no requests."];
  const problems: string[] = [];
  requests.forEach((node, index) => {
    let found: string[];
    try {
      found = validateRequest(node);
    } catch (e) {
      found = [e instanceof Error ? e.message : "The request could not be checked."];
    }
    for (const problem of found) problems.push(`Request ${index + 1} (${typeof node?.name === "string" ? node.name : "unnamed"}): ${problem}`);
  });
  return problems;
}

/** Refuses (without sending) when the connection is not in a state to take a new request. */
function assertConnectionUsable(ctx: Ctx, conn: ReckonConnection): void {
  requireRefreshToken(conn);
  if (!conn.file_path || !conn.file_username || !conn.file_password_enc) throw new ReckonNotReadyError("no_file");
  if (isPaused(conn, ctx.now().getTime())) throw pausedError(conn);
  if (conn.pending_request_id) throw new ReckonNotReadyError("busy");
}

/** Refuses when Reckon is still working on a send, or another instance is in the middle of one. */
async function assertNothingOutstanding(ctx: Ctx, ownBatchId: string | undefined): Promise<void> {
  const open = await ctx.repo.listAttemptsByOutcome(["pending", "sending"]);
  const nowMs = ctx.now().getTime();
  for (const attempt of open) {
    if (attempt.outcome === "pending") throw new ReckonNotReadyError("busy");
    // "sending" from another batch: that request is on its way or its answer is being written down right now.
    // (Older than six minutes, it was left by a server that stopped; the tick checks those against Reckon.)
    if (attempt.batch_id !== ownBatchId && nowMs - Date.parse(attempt.started_at) < SENDING_STALE_MS) throw new ReckonNotReadyError("busy");
  }
}

/**
 * Checks, without sending anything, that a request could go to Reckon right now: the keys are set, there is a
 * sign-in and a company file, sending is not paused, and Reckon is not still working on something.
 * Throws ReckonNotReadyError otherwise.
 */
export async function assertReckonReady(ctx: Ctx): Promise<void> {
  requireConfig(ctx);
  assertConnectionUsable(ctx, await ctx.repo.getConnection());
  await assertNothingOutstanding(ctx, undefined);
}

function timeLeft(ctx: Ctx, deadlineMs: number): number {
  return deadlineMs - ctx.now().getTime();
}

/**
 * Sends one qbXML document to the company file and returns what became of it.
 *
 * `outcome.kind`:
 *   complete   Reckon processed it; `responses` holds the answer to each request (each has its own status).
 *   pending    Reckon is still working. The document must not be sent again; collect the answer with pollQbxml.
 *              For every purpose except "post" the RequestId is recorded on the connection row, and nothing else is
 *              sent until the tick has collected it. For "post" the caller records it on its attempts.
 *   rejected   Reckon definitely did not process it; `message` is for staff. A request document that fails the qbXML
 *              checks comes back like this too (code invalid_request, HTTP status 0) without ever being sent.
 *   unknown    No usable answer. The document may or may not have been processed.
 *
 * Throws ReckonNotReadyError when nothing could be sent at all: not configured, not connected, no company file,
 * paused, or busy (another request is in progress, or there is too little time left to send safely).
 */
export async function runQbxml(ctx: Ctx, purpose: SubmitPurpose, requests: XmlNode[], opts: RunOptions = {}): Promise<RunResult> {
  const cfg = requireConfig(ctx);
  const batchId = opts.batchId ?? null;
  const deadlineMs = opts.deadline ? opts.deadline.getTime() : ctx.now().getTime() + FUNCTION_BUDGET_MS;

  // An invalid document is a fault in the app. It is never sent.
  const problems = documentProblems(requests);
  let xml = "";
  if (problems.length === 0) {
    try {
      xml = serializeQbxml(requests, { onError: opts.onError ?? "continueOnError" });
    } catch (e) {
      problems.push(e instanceof Error ? e.message : "The document could not be written out.");
    }
  }
  if (problems.length > 0) {
    let attempted: string | null = null;
    try {
      attempted = serializeQbxml(requests, { onError: opts.onError ?? "continueOnError" });
    } catch {
      attempted = null;
    }
    console.error(`Reckon (${purpose}): a request document failed its checks and was not sent.`, problems.slice(0, 10));
    await writeLog(
      ctx,
      {
        purpose,
        batch_id: batchId,
        request_xml: attempted,
        http_status: null,
        request_id: null,
        response_xml: null,
        error: `Not sent: the request document failed its checks. ${problems.join(" ")}`.slice(0, 4000),
        duration_ms: 0,
      },
      [cfg.subscriptionKey, cfg.clientSecret],
    );
    return { outcome: { kind: "rejected", httpStatus: NOT_SENT, code: "invalid_request", message: INVALID_DOCUMENT_MESSAGE, raw: null }, responses: null };
  }

  assertConnectionUsable(ctx, await ctx.repo.getConnection());
  if (timeLeft(ctx, deadlineMs) < MIN_TIME_TO_SEND_MS) throw new ReckonNotReadyError("busy", OUT_OF_TIME_MESSAGE);

  // One request at a time, across every instance.
  const owner = ctx.newId();
  let held = false;
  for (let i = 0; i <= LOCK_WAIT_TRIES && !held; i++) {
    held = await ctx.repo.acquireLock("reckon", owner, RECKON_LOCK_SECONDS);
    if (!held && i < LOCK_WAIT_TRIES) await sleep(LOCK_WAIT_MS);
  }
  if (!held) throw new ReckonNotReadyError("busy");

  try {
    const conn = await ctx.repo.getConnection();
    assertConnectionUsable(ctx, conn);
    await assertNothingOutstanding(ctx, opts.batchId);
    const file = requireFile(conn);
    let token = await getAccessToken(ctx);
    const secrets = [token, file.password, cfg.subscriptionKey, cfg.clientSecret];

    const send = async (accessToken: string): Promise<{ outcome: RahOutcome; durationMs: number }> => {
      const left = timeLeft(ctx, deadlineMs);
      if (left < MIN_TIME_TO_SEND_MS) throw new ReckonNotReadyError("busy", OUT_OF_TIME_MESSAGE);
      const timeoutMs = Math.min(SUBMIT_TIMEOUT_MS, left - CALL_MARGIN_MS);
      const started = Date.now();
      const outcome = cleanOutcome(await submitQbxml(cfg, accessToken, file, xml, { ...httpOpts(ctx), timeoutMs }));
      return { outcome, durationMs: Date.now() - started };
    };

    let sent = await send(token);
    if (sent.outcome.kind === "rejected" && sent.outcome.code === "token_invalid") {
      // Reckon turned the sign-in away before looking at the document. Renew it and send the same document once more.
      await writeLog(ctx, { purpose, batch_id: batchId, request_xml: xml, ...logFields(sent.outcome), duration_ms: sent.durationMs }, secrets);
      const refused = token;
      try {
        token = await getAccessToken(ctx, { forceRefresh: true, rejectedToken: refused });
      } catch (e) {
        await recordOutcome(ctx, sent.outcome);
        throw e;
      }
      secrets.push(token);
      sent = await send(token);
    }

    // From here on a document has been sent (or definitely turned away): nothing below may throw.
    const { result, parseProblem } = readAnswer(sent.outcome);
    const fields = logFields(sent.outcome);
    await writeLog(ctx, { purpose, batch_id: batchId, request_xml: xml, ...fields, error: parseProblem ?? fields.error, duration_ms: sent.durationMs }, secrets);
    await recordOutcome(ctx, sent.outcome);
    if (sent.outcome.kind === "pending" && purpose !== "post") {
      try {
        await ctx.repo.saveConnection({
          pending_request_id: sent.outcome.requestId,
          pending_request_purpose: purpose,
          pending_request_started_at: ctx.now().toISOString(),
        });
      } catch (e) {
        console.error("Reckon: a request that is still running could not be recorded on the connection", e instanceof Error ? e.message : e);
      }
    }
    return result;
  } finally {
    await ctx.repo.releaseLock("reckon", owner).catch((e) => console.error("Reckon: the lock could not be released", e instanceof Error ? e.message : e));
  }
}

/**
 * Asks Reckon for the answer to a request it was still working on. Asking is always allowed and changes nothing in
 * Reckon, so it takes no lock and ignores a pause.
 *
 * `outcome.kind`: complete (with `responses`), pending (ask again later), rejected (the original document was never
 * processed), or unknown (the check itself got nowhere: the original request is still an open question; see
 * isRequestGone for the case where Reckon no longer knows the RequestId).
 * Throws ReckonNotReadyError when there is no usable sign-in to ask with, or (code "busy") when `opts.deadline` is
 * given and too little of the server function's life is left to wait for the answer: like every call to Reckon, the
 * question is given no longer than the time left less CALL_MARGIN_MS.
 */
export async function pollQbxml(ctx: Ctx, purpose: ReckonPurpose, requestId: string, batchId?: string, opts: { deadline?: Date } = {}): Promise<RunResult> {
  const cfg = requireConfig(ctx);
  requireRefreshToken(await ctx.repo.getConnection());
  let token = await getAccessToken(ctx);
  const secrets = [token, cfg.subscriptionKey, cfg.clientSecret];

  const ask = async (accessToken: string): Promise<{ outcome: RahOutcome; durationMs: number }> => {
    let timeoutMs = POLL_TIMEOUT_MS;
    if (opts.deadline) {
      const allowed = timeLeft(ctx, opts.deadline.getTime()) - CALL_MARGIN_MS;
      if (allowed < MIN_TIME_TO_ASK_MS) throw new ReckonNotReadyError("busy", OUT_OF_TIME_TO_ASK_MESSAGE);
      timeoutMs = Math.min(POLL_TIMEOUT_MS, allowed);
    }
    const started = Date.now();
    const outcome = cleanOutcome(await pollRequest(cfg, accessToken, requestId, { ...httpOpts(ctx), timeoutMs }));
    return { outcome, durationMs: Date.now() - started };
  };
  const entry = (asked: { outcome: RahOutcome; durationMs: number }, error?: string | null) => {
    const fields = logFields(asked.outcome);
    return { purpose, batch_id: batchId ?? null, request_xml: null, ...fields, request_id: requestId, error: error ?? fields.error, duration_ms: asked.durationMs };
  };

  let asked = await ask(token);
  const signInRefused = asked.outcome.kind === "unknown" && asked.outcome.httpStatus === 401 && !/subscription key/i.test(asked.outcome.raw ?? "");
  if (signInRefused) {
    await writeLog(ctx, entry(asked), secrets);
    token = await getAccessToken(ctx, { forceRefresh: true, rejectedToken: token });
    secrets.push(token);
    asked = await ask(token);
  }

  const { result, parseProblem } = readAnswer(asked.outcome);
  await writeLog(ctx, entry(asked, parseProblem), secrets);
  await recordOutcome(ctx, asked.outcome);
  return result;
}

/**
 * True when a poll came back saying Reckon has no such request any more ("No request exists for the provided Id."),
 * or that it gave up on it after its own hard limit. Asking again will never produce the answer; the only way to
 * find out what happened is to look in the company file.
 */
export function isRequestGone(outcome: RahOutcome): boolean {
  if (outcome.kind !== "unknown") return false;
  if (outcome.httpStatus === 408) return true;
  return /no request exists|invalid requestid|request processing timeout/i.test(outcome.raw ?? "");
}

// ---------------------------------------------------------------------------------------------------------------------
// Testing the connection
// ---------------------------------------------------------------------------------------------------------------------
/** Asks Reckon for the company's name using the saved details, and remembers it. Never throws for a Reckon problem. */
export async function testConnection(ctx: Ctx): Promise<TestConnectionResponse> {
  const no = (message: string): TestConnectionResponse => ({ ok: false, company_name: null, message });
  let run: RunResult;
  try {
    run = await runQbxml(ctx, "test", [companyQueryRq(ctx.newId())]);
  } catch (e) {
    if (e instanceof ReckonNotReadyError) return no(e.userMessage);
    throw e;
  }
  const { outcome, responses } = run;
  if (outcome.kind === "pending") {
    return no("Reckon is taking longer than usual to answer. Give it a few minutes, then test the connection again.");
  }
  if (outcome.kind === "rejected") return no(outcome.message);
  if (outcome.kind === "unknown" || !responses) {
    return no("Reckon did not give a usable answer just now, so the connection could not be confirmed. Try again in a few minutes.");
  }
  const answer = responses.find((r) => r.name === "CompanyQueryRs");
  if (!answer || answer.statusSeverity === "Error" || !answer.rets.some((r) => r.name === "CompanyRet")) {
    return no("Reckon opened the company file but did not send back the company details. Try again; if it keeps happening, check that the company file user has Full Access in Reckon.");
  }
  let name: string | null;
  try {
    const company = toCompany(answer);
    name = company.companyName?.trim() || company.legalCompanyName?.trim() || null;
  } catch {
    return no("Reckon opened the company file but the company details could not be read. Try again in a few minutes.");
  }
  await ctx.repo.saveConnection({ company_name: name });
  return { ok: true, company_name: name, message: name ? `Connected. Reckon opened the company file for ${name}.` : "Connected. Reckon opened the company file." };
}
