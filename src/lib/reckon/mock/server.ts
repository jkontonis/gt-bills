import { createHash, randomBytes, randomUUID } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { FileCredentials, ReckonConfig, TokenSet } from "@/lib/reckon/types";

/**
 * A stand-in for Reckon's two services (the identity server and the Accounts Hosted API) that runs on this machine,
 * for tests and for trying the app out without a Reckon account. Development only: it keeps everything in memory
 * and its "secrets" are made up.
 *
 * Statuses and wording are copied from Reckon's "Status Codes for API v4" table and the pages it links to. Where
 * the documentation gives only a status and a message (every error), the body here is the same envelope Reckon
 * documents for a success ({ RequestId, Data, Success, RetryLater, Message }) with Success false; that shape is an
 * assumption, and the real client does not depend on it (it reads the message whatever wraps it).
 */

// --- Reckon's wording ------------------------------------------------------------------------------------------------

export const MOCK_MESSAGES = {
  complete: "QBXML processing complete.",
  pending: "QBXML result not yet available. To retrieve result, try again later specifying the provided RequestId.",
  noSuchRequest: "No request exists for the provided Id.",
  fileMissing: "QBW Company file not specified.",
  operationMissing: "QBXML operation not specified.",
  badRequestObject: "Invalid request object. Failed to deserialize.",
  e01: "Error connecting to Reckon Accounts. E01: The Reckon Accounts company file User Name you have specified is already logged in to the company file. This User Name must be logged out of the company file or another User Name specified.",
  e02: "Error connecting to Reckon Accounts. E02: Reckon Accounts is currently open in Single User mode. You must switch to Multi-User mode for Hosted API access.",
  e03: "Error connecting to Reckon Accounts. E03: Failed to access the Reckon Accounts company file using the supplied credentials. Please verify the user exists and the username and password match those supplied.",
  e04: "Error connecting to Reckon Accounts. E04: Could not start Reckon Accounts to process your request. Please verify the path to the company file included in your request.",
  fileAccessDenied: "File access authorisation failed for RAH UserID. Access to requested file is denied.",
  blocked: "The request was blocked due to repeated processing errors associated with this company file.",
  // "Other unspecified fatal error: 500, Exception message text". For qbXML the SDK cannot read, that text is the
  // one Reckon's help centre has an article named after.
  invalidQbxml: "Reckon Accounts found an error when parsing the provided XML text stream.",
  tooLarge: "Server error",
  missingKey: "Access denied due to missing subscription key. Make sure to include subscription key when making requests to an API.",
  // Not in Reckon's pages: this is what Azure API Management (which fronts the API) says for a wrong key.
  invalidKey: "Access denied due to invalid subscription key. Make sure to provide a valid key for an active subscription.",
} as const;

// --- options ---------------------------------------------------------------------------------------------------------

export interface MockBehaviour {
  /** How long "Reckon Accounts" takes over each document. */
  processingMs: number;
  /** A POST still running after this long answers 202 with a RequestId ("approximately 2.5 minutes"). */
  pendingAfterMs: number;
  /** E02: someone has the company file open in single-user mode. */
  singleUserMode: boolean;
  /** E01: the API's company-file user is logged in to the file in the Hosted front end. */
  fileUserLoggedIn: boolean;
  /** 403: the signed-in Hosted user has no access to the (shared) file. */
  fileAccessDenied: boolean;
  /** 403: force "blocked due to repeated processing errors". Setting it back to false also forgets past errors. */
  blocked: boolean;
  /** Errors for one file within blockWindowMs before the mock blocks it by itself. 0 turns that off. */
  blockAfterErrors: number;
  blockWindowMs: number;
  /** Every access token is treated as expired (401) while this is on. */
  tokenExpired: boolean;
  /**
   * One-shot: forget every access and refresh token handed out so far, as when the sign-in is revoked in Reckon or
   * runs out (45 days unused, 12 months old). The app must then be connected again.
   */
  revokeTokens: boolean;
  /** One-shot: the next POST is processed, then the connection is cut without any answer. */
  dropResponse: boolean;
  /**
   * One-shot, for the next POST that adds a bill or a bill credit (a send's duplicate check before it goes through as
   * usual): "after" Reckon creates it and the answer never arrives; "before" the connection is cut before the request
   * reaches the company file, so nothing is created; "late" the connection is cut at once and the request is processed
   * `lateWriteMs` later, as Reckon finishing a queued request after the app has stopped waiting (a lookup in between
   * does not see it). null: off.
   */
  dropNextAdd: string | null;
  /** For dropNextAdd "late": how long after the cut the company file takes the request. */
  lateWriteMs: number;
  /** One-shot: the next API call gets this HTTP status (and forceBody) without being processed. */
  forceStatus: number | null;
  forceBody: string | null;
  /** Lifetimes handed out by the token endpoint, in seconds. */
  accessTokenLifetimeSec: number;
  refreshTokenLifetimeSec: number;
}

export interface MockReckonOptions extends Partial<MockBehaviour> {
  /** Stands in for the company file: takes the qbXML request, returns the qbXML response. Throw for unreadable qbXML. */
  process: (qbxml: string) => string | Promise<string>;
  port?: number;
  clientId?: string;
  clientSecret?: string;
  subscriptionKey?: string;
  /** Callback addresses "registered with Reckon". The first is the one in `config`. */
  redirectUris?: string[];
  /** The company file and the company-file user that exist in the mock. */
  file?: FileCredentials;
  /**
   * What GET /__mock/company answers with: what the pretend company file holds now (its bills, credits and suppliers),
   * so a browser test can check what a send really created. Not part of Reckon; leave it out and that address is a 404.
   */
  inspect?: () => unknown;
  /**
   * What POST /__mock/company does with its JSON body: a change made in Reckon's own screens (a supplier made inactive,
   * a bill typed in by hand), so a browser test can stage what people do in Reckon behind the app's back. Answers
   * with what it returns; a throw is a 400 with its message. Not part of Reckon; leave it out and POST is refused.
   */
  edit?: (body: unknown) => unknown;
}

export interface MockCall {
  method: string;
  /** Path only. The query string is left out because a subscription key may travel there. */
  path: string;
  /** The status the mock answered with; null when it never answered (dropResponse, or the caller hung up). */
  status: number | null;
  /** For a POST to the API: the qbXML it carried. */
  qbxml?: string;
}

export interface MockReckon {
  url: string;
  apiBase: string;
  identityBase: string;
  /** A ReckonConfig that points the real client at this mock. */
  config: ReckonConfig;
  /** The company-file details the mock accepts. */
  file: FileCredentials;
  /** Every request received, oldest first. Never holds tokens, keys or passwords. */
  calls: MockCall[];
  setBehaviour(patch: Partial<MockBehaviour>): void;
  /** Tokens straight from the mock, for tests that do not need the browser redirect. */
  issueTokens(): TokenSet;
  close(): Promise<void>;
}

const DEFAULT_BEHAVIOUR: MockBehaviour = {
  processingMs: 0,
  pendingAfterMs: 150_000,
  singleUserMode: false,
  fileUserLoggedIn: false,
  fileAccessDenied: false,
  blocked: false,
  // Reckon's Postman collection reproduces the block with "Send 3-4 times (5-10m)".
  blockAfterErrors: 3,
  blockWindowMs: 10 * 60_000,
  tokenExpired: false,
  revokeTokens: false,
  dropResponse: false,
  dropNextAdd: null,
  lateWriteMs: 15_000,
  forceStatus: null,
  forceBody: null,
  accessTokenLifetimeSec: 10_800, // "expires_in": 10800 (180 minutes)
  refreshTokenLifetimeSec: 45 * 24 * 3600, // "Refresh token: 45 days if not active"
};

const SCOPES = new Set(["openid", "read", "write", "offline_access"]);
const AUTH_CODE_LIFETIME_MS = 5 * 60_000;
/** "The payload size cannot be 5MB or more ... including header and body. Otherwise, you'll receive a 500 response." */
const PAYLOAD_LIMIT_BYTES = 5_000_000;

interface AuthCode {
  redirectUri: string;
  challenge: string | null;
  scope: string;
  expiresAt: number;
}

interface Job {
  id: string;
  done: boolean;
  status: number;
  data: string | null;
  message: string;
  finished: Promise<void>;
}

type Reply = (status: number, body: string, headers?: Record<string, string>) => void;

export async function startMockReckon(opts: MockReckonOptions): Promise<MockReckon> {
  const behaviour: MockBehaviour = { ...DEFAULT_BEHAVIOUR };
  applyBehaviour(opts);

  const clientId = opts.clientId ?? "mock-client-id";
  const clientSecret = opts.clientSecret ?? "mock-client-secret";
  const subscriptionKey = opts.subscriptionKey ?? "mock-subscription-key";
  const redirectUris = opts.redirectUris?.length ? opts.redirectUris : ["http://localhost:3000/api/reckon/callback"];
  const file: FileCredentials = opts.file ?? { filePath: "Q:\\Mock Company.QBW", username: "GT Bills", password: "mock-file-password" };

  const calls: MockCall[] = [];
  const codes = new Map<string, AuthCode>();
  const accessTokens = new Map<string, number>(); // token -> when it stops working (ms)
  const refreshTokens = new Map<string, { expiresAt: number; used: boolean; scope: string }>();
  const jobs = new Map<string, Job>();
  const queues = new Map<string, Promise<void>>(); // one document at a time per company file
  const errorTimes = new Map<string, number[]>();
  const timers = new Set<ReturnType<typeof setTimeout>>();

  function applyBehaviour(patch: Partial<MockBehaviour>) {
    const target = behaviour as unknown as Record<string, unknown>;
    for (const key of Object.keys(DEFAULT_BEHAVIOUR)) {
      const value = (patch as Record<string, unknown>)[key];
      if (value !== undefined) target[key] = value;
    }
  }

  function wait(ms: number): { done: Promise<void>; cancel: () => void } {
    if (ms <= 0) return { done: Promise.resolve(), cancel: () => {} };
    let timer: ReturnType<typeof setTimeout>;
    const done = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        timers.delete(timer);
        resolve();
      }, ms);
      timers.add(timer);
    });
    return {
      done,
      cancel: () => {
        clearTimeout(timer);
        timers.delete(timer);
      },
    };
  }

  // --- tokens --------------------------------------------------------------------------------------------------------

  function issue(scope: string) {
    const now = Date.now();
    const accessToken = `mock-access-${randomBytes(24).toString("hex")}`;
    accessTokens.set(accessToken, now + behaviour.accessTokenLifetimeSec * 1000);
    let refreshToken: string | null = null;
    // "Offline access allows you to use refresh tokens with the API."
    if (scope.split(" ").includes("offline_access")) {
      refreshToken = `mock-refresh-${randomBytes(24).toString("hex")}`;
      refreshTokens.set(refreshToken, { expiresAt: now + behaviour.refreshTokenLifetimeSec * 1000, used: false, scope });
    }
    return { accessToken, refreshToken, expiresAtMs: now + behaviour.accessTokenLifetimeSec * 1000 };
  }

  function bearerRefused(req: IncomingMessage): boolean {
    // "Authorization: Bearer {{token}}" (the FAQ's 401 was a token sent without the word Bearer)
    const match = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "");
    if (!match || behaviour.tokenExpired) return true;
    const expiresAt = accessTokens.get(match[1]);
    return expiresAt === undefined || expiresAt <= Date.now();
  }

  /** The key may come in the header or in the address ("in each of the call's header or in the URL"). */
  function keyRefusal(req: IncomingMessage, url: URL): string | null {
    const header = req.headers["ocp-apim-subscription-key"];
    const key = (Array.isArray(header) ? header[0] : header) || url.searchParams.get("subscription-key");
    if (!key) return gateway(401, MOCK_MESSAGES.missingKey);
    if (key !== subscriptionKey) return gateway(401, MOCK_MESSAGES.invalidKey);
    return null;
  }

  // --- identity server -------------------------------------------------------------------------------------------------

  function authorize(url: URL, reply: Reply) {
    const q = url.searchParams;
    const redirectUri = q.get("redirect_uri");
    // An unknown app or callback is never redirected to: "it will be rejected as its not a direct match".
    if (q.get("client_id") !== clientId || !redirectUri || !redirectUris.includes(redirectUri)) {
      return reply(400, "<html><body><h1>Error</h1><p>The client application is not known or is not authorized.</p></body></html>", {
        "Content-Type": "text/html; charset=utf-8",
      });
    }
    const state = q.get("state");
    // "http://127.0.0.1/?code=<>&state=random_state&session_state=..."
    const back = (params: Record<string, string>, after: Record<string, string> = {}) => {
      const target = new URL(redirectUri);
      for (const [k, v] of Object.entries(params)) target.searchParams.set(k, v);
      if (state !== null) target.searchParams.set("state", state);
      for (const [k, v] of Object.entries(after)) target.searchParams.set(k, v);
      reply(302, "", { Location: target.toString() });
    };
    if (q.get("response_type") !== "code") return back({ error: "unsupported_response_type" });
    const scope = (q.get("scope") ?? "").split(/\s+/).filter(Boolean);
    if (!scope.length || scope.some((s) => !SCOPES.has(s))) return back({ error: "invalid_scope" });
    const challenge = q.get("code_challenge");
    if (challenge !== null && (q.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(challenge))) {
      return back({ error: "invalid_request", error_description: "Transform algorithm not supported" });
    }
    // The mock has no sign-in page: it approves straight away, as if the user had signed in and clicked "Yes, Allow".
    const code = randomBytes(16).toString("hex");
    codes.set(code, { redirectUri, challenge, scope: scope.join(" "), expiresAt: Date.now() + AUTH_CODE_LIFETIME_MS });
    back({ code }, { session_state: randomBytes(16).toString("hex") });
  }

  async function token(req: IncomingMessage, reply: Reply) {
    const json = (status: number, body: Record<string, unknown>) =>
      reply(status, JSON.stringify(body), { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", Pragma: "no-cache" });
    const formText = (await readRequestBody(req)).text;
    // "Your token endpoints require the data to be in the body": Content-Type = application/x-www-form-urlencoded
    if (!(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/x-www-form-urlencoded")) return json(400, { error: "invalid_request" });
    const form = new URLSearchParams(formText);

    // "Authorization: Basic <<CLIENTID:CLIENTSECRET ENCODED IN BASE64>>"
    let id = form.get("client_id");
    let secret = form.get("client_secret");
    const basic = /^Basic (\S+)$/i.exec(req.headers.authorization ?? "");
    if (basic) {
      const decoded = Buffer.from(basic[1], "base64").toString("utf8");
      const colon = decoded.indexOf(":");
      id = colon < 0 ? decoded : decoded.slice(0, colon);
      secret = colon < 0 ? "" : decoded.slice(colon + 1);
    }
    if (id !== clientId || secret !== clientSecret) return json(400, { error: "invalid_client" });

    const grant = form.get("grant_type");
    if (grant === "authorization_code") {
      const code = form.get("code") ?? "";
      const entry = codes.get(code);
      codes.delete(code); // a code is spent by any attempt to redeem it, successful or not
      if (!entry || entry.expiresAt <= Date.now() || form.get("redirect_uri") !== entry.redirectUri) return json(400, { error: "invalid_grant" });
      if (entry.challenge !== null) {
        const verifier = form.get("code_verifier") ?? "";
        if (!verifier || createHash("sha256").update(verifier, "ascii").digest("base64url") !== entry.challenge) return json(400, { error: "invalid_grant" });
      }
      const issued = issue(entry.scope);
      return json(200, {
        id_token: `mock.${randomBytes(8).toString("hex")}.id`,
        access_token: issued.accessToken,
        expires_in: behaviour.accessTokenLifetimeSec,
        token_type: "Bearer",
        ...(issued.refreshToken ? { refresh_token: issued.refreshToken } : {}),
      });
    }
    if (grant === "refresh_token") {
      const entry = refreshTokens.get(form.get("refresh_token") ?? "");
      // Rotation: "a refresh token which can be used in the future to obtain another access token". Each one works once.
      if (!entry || entry.used || entry.expiresAt <= Date.now()) return json(400, { error: "invalid_grant" });
      entry.used = true;
      const issued = issue(entry.scope);
      return json(200, { access_token: issued.accessToken, expires_in: behaviour.accessTokenLifetimeSec, token_type: "Bearer", refresh_token: issued.refreshToken });
    }
    return json(400, { error: "unsupported_grant_type" });
  }

  // --- Accounts Hosted API ---------------------------------------------------------------------------------------------

  function recordError(fileKey: string) {
    const list = errorTimes.get(fileKey) ?? [];
    list.push(Date.now());
    errorTimes.set(fileKey, list);
  }

  /** "Application firewall (Web API) blocks requests due to repeated errors for a specific file during a specific timespan". */
  function isBlocked(fileKey: string): boolean {
    if (behaviour.blocked) return true;
    if (behaviour.blockAfterErrors <= 0) return false;
    const cutoff = Date.now() - behaviour.blockWindowMs;
    const recent = (errorTimes.get(fileKey) ?? []).filter((t) => t > cutoff);
    errorTimes.set(fileKey, recent);
    return recent.length >= behaviour.blockAfterErrors;
  }

  /**
   * Requests for one file run one after another. Reckon's pages do not say a second request is refused while one is
   * running; they describe requests being "inserted into the API DB for processing", i.e. queued. (E01 is about the
   * user being logged in "in RA Hosted front end"; switch fileUserLoggedIn on to get it.)
   */
  function startJob(fileKey: string, qbxml: string): Job {
    const job: Job = { id: randomUUID(), done: false, status: 0, data: null, message: "", finished: Promise.resolve() };
    const previous = queues.get(fileKey) ?? Promise.resolve();
    job.finished = previous.then(async () => {
      await wait(behaviour.processingMs).done;
      try {
        job.data = await opts.process(qbxml);
        job.status = 200;
        job.message = MOCK_MESSAGES.complete;
      } catch {
        recordError(fileKey);
        job.status = 500;
        job.message = MOCK_MESSAGES.invalidQbxml;
      }
      job.done = true;
    });
    queues.set(fileKey, job.finished);
    jobs.set(job.id, job);
    return job;
  }

  function jobBody(job: Job, requestId: string | null): string {
    return envelope({ RequestId: requestId, Data: job.data, Success: job.status === 200, RetryLater: false, Message: job.message });
  }

  async function submit(req: IncomingMessage, url: URL, body: { text: string; bytes: number }, parsed: unknown, readable: boolean, reply: Reply) {
    const refusedKey = keyRefusal(req, url);
    if (refusedKey) return reply(401, refusedKey);
    if (body.bytes + headerBytes(req) >= PAYLOAD_LIMIT_BYTES) return reply(500, failure(MOCK_MESSAGES.tooLarge));
    // "Error Status: 401 Unauthorised, Message: ''"
    if (bearerRefused(req)) return reply(401, "");

    // "The request object is null" is a 400; "Json Reader throws an exception during the deserialization" is a 500.
    if (!body.text.trim() || parsed === null) return reply(400, failure(MOCK_MESSAGES.badRequestObject));
    if (!readable || typeof parsed !== "object" || Array.isArray(parsed)) return reply(500, failure(MOCK_MESSAGES.badRequestObject));
    const fields = lowerKeys(parsed as Record<string, unknown>);
    const fileName = text(fields.get("filename"));
    const operation = text(fields.get("operation"));
    if (!fileName.trim()) return reply(400, failure(MOCK_MESSAGES.fileMissing));
    if (!operation.trim()) return reply(400, failure(MOCK_MESSAGES.operationMissing));

    const fileKey = fileName.toLowerCase();
    if (isBlocked(fileKey)) return reply(403, failure(MOCK_MESSAGES.blocked));
    const refuse = (status: number, message: string) => {
      recordError(fileKey);
      reply(status, failure(message));
    };
    if (fileKey !== file.filePath.toLowerCase()) return refuse(422, MOCK_MESSAGES.e04);
    if (behaviour.fileAccessDenied) return reply(403, failure(MOCK_MESSAGES.fileAccessDenied));
    if (behaviour.singleUserMode) return refuse(422, MOCK_MESSAGES.e02);
    if (behaviour.fileUserLoggedIn) return refuse(422, MOCK_MESSAGES.e01);
    // "Username and password are case-sensitive." A username over 21 characters also fails as E03.
    const username = text(fields.get("username"));
    if (username !== file.username || username.length > 21 || text(fields.get("password")) !== file.password) return refuse(401, MOCK_MESSAGES.e03);

    const adds = /<(Bill|VendorCredit)AddRq\b/.test(operation);
    const lost = adds ? behaviour.dropNextAdd : null;
    if (lost !== null) behaviour.dropNextAdd = null;
    if (lost === "before" || lost === "late") {
      req.socket.destroy();
      if (lost === "late") {
        const later = wait(behaviour.lateWriteMs);
        void later.done.then(() => startJob(fileKey, operation));
      }
      return;
    }
    const drop = behaviour.dropResponse || lost === "after";
    behaviour.dropResponse = false;
    const job = startJob(fileKey, operation);
    const deadline = wait(behaviour.pendingAfterMs);
    const finishedInTime = await Promise.race([job.finished.then(() => true), deadline.done.then(() => false)]);
    deadline.cancel();
    if (drop) {
      await job.finished;
      req.socket.destroy();
      return;
    }
    if (finishedInTime) return reply(job.status, jobBody(job, null));
    reply(202, envelope({ RequestId: job.id, Data: null, Success: true, RetryLater: true, Message: MOCK_MESSAGES.pending }));
  }

  function retrieve(req: IncomingMessage, url: URL, requestId: string, reply: Reply) {
    const refusedKey = keyRefusal(req, url);
    if (refusedKey) return reply(401, refusedKey);
    if (bearerRefused(req)) return reply(401, "");
    const job = jobs.get(requestId);
    if (!job) return reply(400, failure(MOCK_MESSAGES.noSuchRequest));
    if (!job.done) return reply(202, envelope({ RequestId: job.id, Data: null, Success: true, RetryLater: true, Message: MOCK_MESSAGES.pending }));
    reply(job.status, jobBody(job, job.id));
  }

  function userFiles(req: IncomingMessage, url: URL, reply: Reply) {
    const refusedKey = keyRefusal(req, url);
    if (refusedKey) return reply(401, refusedKey);
    if (bearerRefused(req)) return reply(401, "");
    const fileName = file.filePath.split("\\").pop() ?? file.filePath;
    reply(
      200,
      JSON.stringify({
        numberOfFiles: 2,
        availableFiles: [
          { fileName, filePath: file.filePath, lastWrite_datetime: new Date().toISOString() },
          // A shared file the signed-in user can see but this mock has no company file behind (sending to it is E04).
          { fileName: "Shared File.QBW", filePath: "\\\\RAH-HG-FSS-90\\063659-1573258-SharedFile\\Shared File.QBW", lastWrite_datetime: "2020-02-12T03:13:47.806Z" },
        ],
      }),
    );
  }

  async function api(req: IncomingMessage, url: URL, path: string, call: MockCall, reply: Reply) {
    const lower = path.toLowerCase();
    const method = call.method;
    let body = { text: "", bytes: 0 };
    let parsed: unknown;
    let readable = true;
    if (method === "POST") {
      body = await readRequestBody(req);
      try {
        parsed = body.text.trim() ? JSON.parse(body.text) : undefined;
      } catch {
        readable = false;
      }
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const operation = lowerKeys(parsed as Record<string, unknown>).get("operation");
        if (typeof operation === "string") call.qbxml = operation;
      }
    }

    if (behaviour.forceStatus !== null) {
      const status = behaviour.forceStatus;
      const forced = behaviour.forceBody ?? gateway(status, http.STATUS_CODES[status] ?? "Forced by the mock");
      behaviour.forceStatus = null;
      behaviour.forceBody = null;
      return reply(status, forced);
    }

    // The documentation writes the version both ways ("/RAH/v4" and "/RAH/V4"), so paths are matched without case.
    if (lower === "/rah/heartbeat" && method === "GET") {
      // "Authorisation Required: No", but "the Subscription Key would need to be included on all API calls".
      const refusedKey = keyRefusal(req, url);
      return refusedKey ? reply(401, refusedKey) : reply(200, JSON.stringify("OK"));
    }
    if (lower === "/rah/v4" && method === "POST") return submit(req, url, body, parsed, readable, reply);
    const poll = /^\/rah\/v4\/([^/]+)$/.exec(lower);
    if (poll && method === "GET") return retrieve(req, url, decodeURIComponent(poll[1]), reply);
    if (lower === "/rah/v2/userfiles" && method === "GET") return userFiles(req, url, reply);

    const refusedKey = keyRefusal(req, url);
    if (refusedKey) return reply(401, refusedKey);
    reply(404, JSON.stringify({ Message: `No HTTP resource was found that matches the request URI '${baseUrl}${path}'.` }));
  }

  /**
   * Development window onto the company file, never recorded in `calls`: GET answers from opts.inspect, POST hands its
   * JSON body to opts.edit (a change made in Reckon's own screens).
   */
  async function inspectCompany(req: IncomingMessage, res: ServerResponse) {
    const answer = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(body, null, 2));
    };
    const method = (req.method ?? "GET").toUpperCase();
    if (method === "POST" && opts.edit) {
      let body: unknown;
      try {
        body = JSON.parse((await readRequestBody(req)).text || "null");
      } catch {
        return answer(400, { error: "the body is not JSON" });
      }
      try {
        return answer(200, (await opts.edit(body)) ?? { ok: true });
      } catch (e) {
        return answer(400, { error: e instanceof Error ? e.message : String(e) });
      }
    }
    req.resume();
    if (!opts.inspect || method !== "GET") {
      return answer(opts.inspect ? 405 : 404, { error: opts.inspect ? (opts.edit ? "GET or POST only" : "GET only") : "this mock was started without a company file to show" });
    }
    answer(200, opts.inspect());
  }

  /** Development switchboard: GET shows the current behaviour, POST changes it. Not part of Reckon. */
  async function control(req: IncomingMessage, res: ServerResponse) {
    if (req.method === "POST") {
      try {
        const patch: unknown = JSON.parse((await readRequestBody(req)).text || "{}");
        if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new Error("not an object");
        for (const [key, value] of Object.entries(patch)) {
          if (!(key in DEFAULT_BEHAVIOUR)) throw new Error(`unknown setting ${key}`);
          const expected = DEFAULT_BEHAVIOUR[key as keyof MockBehaviour];
          const ok = expected === null ? value === null || typeof value === (key === "forceStatus" ? "number" : "string") : typeof value === typeof expected;
          if (!ok) throw new Error(`wrong kind of value for ${key}`);
          if (key === "dropNextAdd" && value !== null && !["after", "before", "late"].includes(value as string)) throw new Error('dropNextAdd is "after", "before", "late" or null');
        }
        setBehaviour(patch as Partial<MockBehaviour>);
      } catch (e) {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: (e as Error).message, settings: Object.keys(DEFAULT_BEHAVIOUR) }));
        return;
      }
    }
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(behaviour, null, 2));
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://mock.invalid");
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const lower = path.toLowerCase();
    if (lower === "/__mock/behaviour") return control(req, res);
    if (lower === "/__mock/company") return inspectCompany(req, res);

    const call: MockCall = { method: (req.method ?? "GET").toUpperCase(), path, status: null };
    calls.push(call);
    const reply: Reply = (status, body, headers) => {
      if (res.headersSent || res.destroyed) return;
      call.status = status;
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...headers });
      res.end(body);
    };

    if (lower === "/connect/authorize" && call.method === "GET") return authorize(url, reply);
    if (lower === "/connect/token" && call.method === "POST") return token(req, reply);
    if (lower === "/rah" || lower.startsWith("/rah/")) return api(req, url, path, call, reply);
    reply(404, "Not found", { "Content-Type": "text/plain; charset=utf-8" });
  }

  function setBehaviour(patch: Partial<MockBehaviour>) {
    applyBehaviour(patch);
    if (patch.blocked === false) errorTimes.clear();
    if (behaviour.revokeTokens) {
      behaviour.revokeTokens = false;
      accessTokens.clear();
      refreshTokens.clear();
    }
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => {
      // Usually the caller hanging up mid-request. Whatever it was, a mock must not take the process down.
      if (!res.headersSent && !res.destroyed) res.writeHead(500);
      res.end();
    });
  });
  server.on("clientError", (_err, socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, "127.0.0.1", () => resolve());
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    url: baseUrl,
    apiBase: `${baseUrl}/RAH`,
    identityBase: baseUrl,
    config: {
      apiBase: `${baseUrl}/RAH`,
      identityBase: baseUrl,
      clientId,
      clientSecret,
      redirectUri: redirectUris[0],
      subscriptionKey,
      scope: "openid read write offline_access",
    },
    file,
    calls,
    setBehaviour,
    issueTokens() {
      const issued = issue("openid read write offline_access");
      return { accessToken: issued.accessToken, refreshToken: issued.refreshToken, expiresAt: new Date(issued.expiresAtMs).toISOString() };
    },
    close() {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      return new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

// --- small helpers ---------------------------------------------------------------------------------------------------

/** The envelope Reckon documents for the v4 endpoint, fields in the order of their sample. */
function envelope(body: { RequestId: string | null; Data: string | null; Success: boolean; RetryLater: boolean; Message: string }): string {
  return JSON.stringify({ RequestId: body.RequestId, Data: body.Data, Success: body.Success, RetryLater: body.RetryLater, Message: body.Message });
}

function failure(message: string): string {
  return envelope({ RequestId: null, Data: null, Success: false, RetryLater: false, Message: message });
}

/** The shape the gateway in front of the API uses: { "statusCode": 401, "message": "Access denied due to missing subscription key. ..." } */
function gateway(statusCode: number, message: string): string {
  return JSON.stringify({ statusCode, message });
}

function lowerKeys(value: Record<string, unknown>): Map<string, unknown> {
  // Reckon's pages write the fields both as FileName/UserName/Password/Operation and as fileName/userName/..., so
  // the mock takes either.
  const out = new Map<string, unknown>();
  for (const [key, v] of Object.entries(value)) out.set(key.toLowerCase(), v);
  return out;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function headerBytes(req: IncomingMessage): number {
  return req.rawHeaders.reduce((total, part) => total + Buffer.byteLength(part) + 2, 0);
}

function readRequestBody(req: IncomingMessage): Promise<{ text: string; bytes: number }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    req.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes <= PAYLOAD_LIMIT_BYTES + 1_000_000) chunks.push(chunk); // keep counting past the limit, stop keeping
    });
    req.on("end", () => resolve({ text: Buffer.concat(chunks).toString("utf8"), bytes }));
    req.on("error", reject);
    req.on("aborted", () => reject(new Error("request aborted")));
  });
}
