import { createHash, randomBytes } from "node:crypto";
import { sendOnce } from "@/lib/reckon/client";
import { ReckonAuthError, type ReckonConfig, type TokenSet } from "@/lib/reckon/types";

/**
 * Signing in to Reckon (OAuth 2, Authorization Code flow) against the Reckon Identity Server.
 *
 * From Reckon's authorisation guide:
 *   Get Authorization code:
 *     https://identity.reckon.com/connect/authorize?client_id=<<CLIENTID>>&response_type=code
 *       &scope=openid+read+write+offline_access&redirect_uri=<<REDIRECT URL>>&state=random_state&nonce=random_nonce
 *   Obtain access and refresh tokens:
 *     URL https://identity.reckon.com/connect/token   Type POST
 *     Body grant_type=authorization_code&code=<<CODE>>&redirect_uri=<<REDIRECT URI>>
 *     Headers Content-Type = application/x-www-form-urlencoded
 *             Authorization: Basic <<CLIENTID:CLIENTSECRET ENCODED IN BASE64>>
 *   To get a new access token:
 *     Body grant_type=refresh_token&refresh_token=<<REFRESH TOKEN>>&redirect_uri=<<REDIRECT URI>>
 *     (FAQ: "When making a refresh token request call you must include the same headers you use when making your
 *      original token request call.")
 *
 * Nothing here retries. A refresh token works once ("the response will again include an access token ... and a
 * refresh token which can be used in the future"), so the caller must save the returned TokenSet straight away and
 * must not run two refreshes at the same time.
 */

/** How long we wait for the sign-in service before giving up. */
export const TOKEN_TIMEOUT_MS = 30_000;
/** Taken off the access token's life so we never start a slow Reckon call with a token about to lapse. */
export const EXPIRY_MARGIN_SECONDS = 120;
/**
 * Used only if a successful token answer carries no usable expires_in (Reckon documents 10800, i.e. 180 minutes).
 * Throwing there would lose the refresh token Reckon has just rotated and force a person to connect again, so we
 * keep the tokens and treat the access token as short-lived instead.
 */
const FALLBACK_LIFETIME_SECONDS = 300;

export interface OAuthCallOptions {
  /** For tests only. Leave it out in the app: the built-in sender never repeats or redirects a request. */
  fetchImpl?: typeof fetch;
  /** The clock, for tests. */
  now?: () => Date;
}

export interface PkcePair {
  verifier: string;
  challenge: string;
}

const RECONNECT_MESSAGE = "The connection to Reckon has expired or been removed. An admin needs to connect to Reckon again in Settings.";
const SIGN_IN_REFUSED_MESSAGE = "Reckon didn't accept the sign-in (it may have taken too long or been used already). Go to Settings and connect to Reckon again.";
const APP_NOT_RECOGNISED_MESSAGE =
  "Reckon didn't recognise this app's client ID, client secret or callback address. Ask whoever looks after the app to check its Reckon keys.";
const SERVICE_TROUBLE_MESSAGE = "Reckon's sign-in service is having trouble right now. Try again in a few minutes.";
const UNREACHABLE_MESSAGE = "Couldn't reach Reckon's sign-in service. Check the internet connection and try again in a few minutes.";
const TOO_SLOW_MESSAGE = "Reckon's sign-in service took too long to answer. Try again in a few minutes.";
const UNREADABLE_MESSAGE = "Reckon's sign-in service sent back an answer we couldn't read. Try again in a few minutes.";
const NO_CODE_MESSAGE = "Reckon didn't send back a sign-in code. Go to Settings and connect to Reckon again.";
const REFUSED_MESSAGE =
  "Reckon's sign-in service refused the request. Try again in a few minutes; if it keeps happening, let whoever looks after the app know.";

/**
 * Every sentence a ReckonAuthError from this module can carry, by a short name. After a sign-in with Reckon the
 * browser goes back to Settings with the name only (app/api/reckon/connectNotices), never the sentence itself, so
 * nobody can put words of their own on that page by sending an admin a link.
 */
export const OAUTH_SENTENCES = {
  reconnect: RECONNECT_MESSAGE,
  sign_in_refused: SIGN_IN_REFUSED_MESSAGE,
  app_not_recognised: APP_NOT_RECOGNISED_MESSAGE,
  service_trouble: SERVICE_TROUBLE_MESSAGE,
  unreachable: UNREACHABLE_MESSAGE,
  too_slow: TOO_SLOW_MESSAGE,
  unreadable: UNREADABLE_MESSAGE,
  no_code: NO_CODE_MESSAGE,
  refused: REFUSED_MESSAGE,
} as const;

/**
 * A fresh PKCE verifier and its S256 challenge (RFC 7636). Keep the verifier on the server (for example in an
 * httpOnly cookie) between sending the person to Reckon and Reckon sending them back.
 */
export function createPkcePair(): PkcePair {
  const verifier = randomBytes(32).toString("base64url"); // 43 characters from the unreserved set
  return { verifier, challenge: pkceChallenge(verifier) };
}

/** BASE64URL(SHA256(verifier)), the S256 transform. */
export function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

/** An unguessable value for the `state` parameter; compare it with what Reckon sends back before using the code. */
export function createState(): string {
  return randomBytes(24).toString("base64url");
}

/**
 * The address to send an admin's browser to so they can sign in at Reckon and approve the app.
 *
 * PKCE: Reckon's written guide does not mention it, and their Postman collection uses the plain authorization_code
 * grant with the client secret in the Basic header (it only carries Postman's default "challengeAlgorithm: S256").
 * We send a code_challenge as well as authenticating with the secret: an identity server that knows PKCE ties the
 * code to this browser session, and one that does not must ignore the extra parameters (RFC 6749 section 3.1).
 */
export function buildAuthorizeUrl(cfg: ReckonConfig, p: { state: string; codeChallenge: string; nonce?: string }): string {
  if (!p.state) throw new Error("buildAuthorizeUrl needs a state value (it is what stops a forged sign-in being accepted)");
  if (!p.codeChallenge) throw new Error("buildAuthorizeUrl needs a PKCE code challenge (see createPkcePair)");
  const query = new URLSearchParams({
    client_id: cfg.clientId,
    response_type: "code",
    scope: cfg.scope, // URLSearchParams writes the spaces as "+", as in Reckon's sample
    redirect_uri: cfg.redirectUri,
    state: p.state,
    // In Reckon's sample call. We never read the id_token, so nothing checks it afterwards; it is there to match.
    nonce: p.nonce || randomBytes(16).toString("base64url"),
    code_challenge: p.codeChallenge,
    code_challenge_method: "S256",
  });
  return `${cfg.identityBase}/connect/authorize?${query.toString()}`;
}

/** Swaps the code Reckon sent to the callback address for an access token and a refresh token. */
export async function exchangeCode(cfg: ReckonConfig, p: { code: string; codeVerifier: string }, opts: OAuthCallOptions = {}): Promise<TokenSet> {
  if (!p.code) throw new ReckonAuthError(NO_CODE_MESSAGE, true, "no code");
  if (!p.codeVerifier) throw new ReckonAuthError(SIGN_IN_REFUSED_MESSAGE, true, "no PKCE verifier for this sign-in");
  const startedAt = (opts.now?.() ?? new Date()).getTime();
  const json = await requestTokens(
    cfg,
    { grant_type: "authorization_code", code: p.code, redirect_uri: cfg.redirectUri, code_verifier: p.codeVerifier },
    SIGN_IN_REFUSED_MESSAGE,
    [p.code, p.codeVerifier],
    opts,
  );
  return toTokenSet(json, startedAt, null);
}

/**
 * Gets a new access token. Reckon answers with a new refresh token too; it replaces the one passed in, which stops
 * working. Throws ReckonAuthError with reconnect = true when Reckon says the refresh token is no good (expired
 * after 45 days unused or 12 months in total, revoked by the user, or already used), and reconnect = false for
 * anything that might pass (network trouble, Reckon's service being down), in which case the stored token should
 * be kept.
 */
export async function refreshTokens(cfg: ReckonConfig, refreshToken: string, opts: OAuthCallOptions = {}): Promise<TokenSet> {
  if (!refreshToken) throw new ReckonAuthError(RECONNECT_MESSAGE, true, "no refresh token stored");
  const startedAt = (opts.now?.() ?? new Date()).getTime();
  const json = await requestTokens(
    cfg,
    { grant_type: "refresh_token", refresh_token: refreshToken, redirect_uri: cfg.redirectUri },
    RECONNECT_MESSAGE,
    [refreshToken],
    opts,
  );
  // RFC 6749 section 6: when no new refresh token is issued the one just used stays valid.
  return toTokenSet(json, startedAt, refreshToken);
}

async function requestTokens(
  cfg: ReckonConfig,
  form: Record<string, string>,
  refusedMessage: string,
  sensitive: string[],
  opts: OAuthCallOptions,
): Promise<Record<string, unknown>> {
  // sendOnce: one request, never repeated or redirected (see its note in client.ts).
  const doFetch = opts.fetchImpl ?? sendOnce;
  // "For example, if your client id is 1234 and your secret is 5678 the correct authorization header is
  //  Authorization: Basic <<1234:5678 ENCODED IN BASE64>>"
  const basic = Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`, "utf8").toString("base64");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TOKEN_TIMEOUT_MS);
  let status: number;
  let text: string;
  try {
    const res = await doFetch(`${cfg.identityBase}/connect/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: `Basic ${basic}`, Accept: "application/json" },
      body: new URLSearchParams(form).toString(),
      redirect: "manual", // never carry the client secret to wherever a redirect points
      cache: "no-store",
      signal: controller.signal,
    });
    status = res.status;
    text = await res.text();
  } catch (e) {
    if (controller.signal.aborted) throw new ReckonAuthError(TOO_SLOW_MESSAGE, false, `no answer within ${TOKEN_TIMEOUT_MS / 1000} seconds`);
    throw new ReckonAuthError(UNREACHABLE_MESSAGE, false, describeFailure(e));
  } finally {
    clearTimeout(timer);
  }

  const json = parseObject(text);
  if (status >= 200 && status < 300) {
    // The body holds tokens, so nothing from it goes into the error.
    if (!json || typeof json.access_token !== "string" || !json.access_token) {
      throw new ReckonAuthError(UNREADABLE_MESSAGE, false, `HTTP ${status} without an access_token`);
    }
    return json;
  }

  const error = json && typeof json.error === "string" ? json.error : null;
  const description = json && typeof json.error_description === "string" ? json.error_description : null;
  const detail = scrub(`HTTP ${status}${error ? ` ${error}` : ""}${description ? `: ${description.slice(0, 200)}` : ""}`, [
    cfg.clientSecret,
    basic,
    ...sensitive,
  ]);

  // invalid_grant is OAuth's answer for a code or refresh token that is "invalid, expired, revoked" or was issued
  // to someone else (RFC 6749 section 5.2). Only a person signing in again fixes it.
  if (error === "invalid_grant") throw new ReckonAuthError(refusedMessage, true, detail);
  // "You may also get a 'invalid_client' response. This can occur if clientId /clientSecret/ redirectURI are wrong
  //  ... OR if you have set the Base64 encryption incorrectly." Connecting again would not help, and the stored
  // refresh token may still be good, so this is not a reconnect.
  if (error === "invalid_client" || error === "unauthorized_client" || status === 401) throw new ReckonAuthError(APP_NOT_RECOGNISED_MESSAGE, false, detail);
  if (status >= 500) throw new ReckonAuthError(SERVICE_TROUBLE_MESSAGE, false, detail);
  throw new ReckonAuthError(REFUSED_MESSAGE, false, detail);
}

function toTokenSet(json: Record<string, unknown>, startedAtMs: number, refreshTokenInUse: string | null): TokenSet {
  const expiresIn = Number(json.expires_in);
  const lifetime = Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : FALLBACK_LIFETIME_SECONDS;
  const issued = typeof json.refresh_token === "string" && json.refresh_token ? json.refresh_token : null;
  return {
    accessToken: json.access_token as string,
    refreshToken: issued ?? refreshTokenInUse,
    // Counted from before the request left, so time spent on the wire only ever makes this earlier, never later.
    expiresAt: new Date(startedAtMs + (lifetime - EXPIRY_MARGIN_SECONDS) * 1000).toISOString(),
  };
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** What went wrong reaching the server, for the log. Built from the error's name and code only. */
function describeFailure(e: unknown): string {
  const err = e as { name?: unknown; code?: unknown; cause?: { code?: unknown } } | null;
  const name = typeof err?.name === "string" ? err.name : "Error";
  // Node's own errors carry the code themselves; fetch tucks it away in `cause`.
  const code = typeof err?.code === "string" ? err.code : typeof err?.cause?.code === "string" ? err.cause.code : null;
  return code ? `${name} (${code})` : name;
}

function scrub(text: string, secrets: string[]): string {
  let out = text;
  for (const secret of secrets) if (secret) out = out.split(secret).join("[redacted]");
  return out;
}
