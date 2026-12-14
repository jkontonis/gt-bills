import http from "node:http";
import https from "node:https";
import type { CompanyFile, FileCredentials, RahErrorCode, RahOutcome, ReckonConfig } from "@/lib/reckon/types";

/**
 * The Reckon Accounts Hosted API over HTTP.
 *
 * It is "the Reckon Accounts desktop SDK wrapped in a RESTful API": one endpoint takes a qbXML document plus the
 * company-file details and hands it to a copy of Reckon Accounts. Sending and checking back use API v4; the list of
 * company files is still on v2 ("VERSION API v2: GET List of Company Files ... API v4: POST Submit request, GET
 * Request ID").
 *
 * The rule everything here is built around: a document is POSTed once and only once. Whatever happens after the
 * request has left (no answer, a dropped connection, an answer we cannot read) is reported as "unknown" so the
 * caller can check Reckon before anything is sent again. "rejected" is kept for answers that Reckon's documentation
 * says mean the document was not processed.
 *
 * submitQbxml and pollRequest never throw; they always resolve to a RahOutcome.
 */

/** Our server functions run for up to 300 s, and Reckon answers "still running" at roughly 150 s. */
export const SUBMIT_TIMEOUT_MS = 280_000;
/** Checking on a request answers straight away, finished or not. */
export const POLL_TIMEOUT_MS = 60_000;
export const LIST_TIMEOUT_MS = 60_000;
export const HEARTBEAT_TIMEOUT_MS = 15_000;

/**
 * "The payload size cannot be 5MB or more. Your payload's size has to be 4.9MB or less, including header and body.
 *  Otherwise, you'll receive a 500 response." That 500 only says "Server error", so we stop an oversized request
 * here, where we can say what is wrong and be certain nothing was sent.
 */
export const MAX_REQUEST_BYTES = 4_900_000;
const HEADER_ALLOWANCE_BYTES = 16_384; // generous: the bearer token is a few kilobytes at most

/** "The maximum characters allowed of the username object is 21 characters." (longer ones fail as E03) */
export const MAX_FILE_USERNAME_LENGTH = 21;

/** httpStatus on a "rejected" outcome for a request we refused to send at all. */
export const NOT_SENT = 0;

/**
 * How the subscription key travels. Reckon: "all third party applications NEED to pass subscription key in each of
 * the call's header or in the URL". Their URL form is ?subscription-key=...; the header name is the one in their
 * own FAQ sample (client.DefaultRequestHeaders.Add("Ocp-Apim-Subscription-Key", ...)). We use the header so the
 * key never sits in an address, where it would end up in logs and in Reckon's "No HTTP resource was found that
 * matches the request URI '<URL>'" message.
 */
const SUBSCRIPTION_KEY_HEADER = "Ocp-Apim-Subscription-Key";

export interface RahCallOptions {
  /** How long to wait for Reckon's whole answer, in milliseconds. */
  timeoutMs?: number;
  /**
   * For tests only. Leave it out in the app: the built-in sender (sendOnce, below) puts each request on the wire
   * exactly once, which Node's own fetch does not promise.
   */
  fetchImpl?: typeof fetch;
}

/** The JSON body of a v4 request, with Reckon's field names and capitals (as in their Postman collection). */
export interface RahRequestBody {
  FileName: string;
  UserName: string;
  Password: string;
  Operation: string;
}

/** Thrown by listCompanyFiles. `message` is plain language, safe to show staff. */
export class ReckonApiError extends Error {
  constructor(
    message: string,
    public readonly code: RahErrorCode,
    public readonly httpStatus: number | null,
  ) {
    super(message);
    this.name = "ReckonApiError";
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// What we tell staff
// ---------------------------------------------------------------------------------------------------------------------

const NEEDS_CHECKING = "We can't tell whether Reckon received it, so it needs checking against Reckon before it is sent again.";
const STILL_WAITING = "We don't know yet whether the earlier request went through. Don't send it again; it will be checked again shortly.";

const TOKEN_MESSAGE =
  "Reckon didn't accept this app's sign-in, so nothing was sent. An admin needs to connect to Reckon again in Settings (sign in with the Reckon Hosted User ID, which looks like 123456-1, not the username), then try again.";
const SUBSCRIPTION_KEY_MESSAGE =
  "Reckon didn't accept this app's subscription key, so nothing was sent. Ask whoever looks after the app to check the key against the Reckon developer portal (under Profile), then try again.";
const USER_LOGGED_IN_MESSAGE =
  "The Reckon user this app signs in with is already logged in to the company file, so nothing was sent. If someone is using that login in Reckon, ask them to log off (File > Close Company/Logoff). If the app has only just sent something, give Reckon a few minutes to finish. Then try again.";
const SINGLE_USER_MESSAGE =
  "Someone has the company file open in single-user mode, so nothing was sent. Ask them to switch it to multi-user mode (File > Switch to Multi-user Mode) or close it, then try again.";
const FILE_CREDENTIALS_MESSAGE =
  "Reckon didn't accept the company file username and password saved in this app, so nothing was sent. Check them in Settings before trying again: they are case-sensitive, and that user must still exist in the company file with Full Access. Reckon blocks the file for a while after a few wrong attempts.";
const FILE_PATH_MESSAGE =
  "Reckon couldn't open the company file, so nothing was sent. Check that the company file location in Settings matches the one Reckon shows (open the file in Reckon and press Ctrl+1), then try again.";
const FILE_ACCESS_MESSAGE =
  "The Reckon login used to connect this app isn't allowed to open that company file, so nothing was sent. An admin needs to connect to Reckon again in Settings with the Hosted User ID that has the file (it looks like 123456-1), or choose a different company file.";
const BLOCKED_MESSAGE =
  "Reckon has temporarily blocked this company file after several failed requests in a row, so nothing was sent. Don't keep retrying. Fix what caused the earlier errors (usually the company file username or password), leave it for 15 minutes or so, then try again.";
const INCOMPLETE_MESSAGE =
  "Reckon said the request was incomplete, so nothing was sent. Check the company file details in Settings. If they look right, this is a fault in the app; let whoever looks after it know.";
const UNREADABLE_DOCUMENT_MESSAGE =
  "Reckon couldn't read what the app sent, so nothing was created. This is a fault in the app rather than anything you did; let whoever looks after it know.";
const TOO_LARGE_MESSAGE = "That is too much to send to Reckon in one go (Reckon's limit is just under 5 MB), so nothing was sent. Send fewer bills at a time.";
const WRONG_ADDRESS = "The app is pointed at the wrong address for Reckon";
const WRONG_ADDRESS_FIX = "Ask whoever looks after the app to check its Reckon settings.";
const WRONG_ADDRESS_MESSAGE = `${WRONG_ADDRESS}, so nothing was sent. ${WRONG_ADDRESS_FIX}`;

// ---------------------------------------------------------------------------------------------------------------------
// Reading Reckon's answers
// ---------------------------------------------------------------------------------------------------------------------

/**
 * One documented answer that means "not processed".
 * `storedResult` marks answers about the document itself (Reckon could not get into the company file, or could not
 * read the qbXML). Only those can come back later as the result of a request that first answered "still running",
 * so only those may turn a poll into "rejected"; see classifyRahResponse.
 */
interface Refusal {
  code: RahErrorCode;
  message: string;
  storedResult: boolean;
}

/**
 * Reckon's own wording, from "Status Codes for API v4", "Error codes of Hosted API" and the troubleshooting page.
 * Matched on the text before the HTTP status because the same E-code arrives under different statuses (E03 is 401
 * in v4, was 400 in v2) and because "an HTTP 200 whose body says the request failed" must be read the same way.
 * Order matters: the specific E-codes come before the general "Error connecting to Reckon Accounts".
 */
const DOCUMENTED_REFUSALS: Array<{ test: RegExp; refusal: (said: string) => Refusal }> = [
  // "E01: The Reckon Accounts company file User Name you have specified is already logged in to the company file."
  { test: /\bE01\b|already logged in/i, refusal: () => ({ code: "file_user_logged_in", message: USER_LOGGED_IN_MESSAGE, storedResult: true }) },
  // "E02: Reckon Accounts is currently open in Single User mode. You must switch to Multi-User mode for Hosted API access."
  { test: /\bE02\b|single[\s-]?user mode/i, refusal: () => ({ code: "single_user_mode", message: SINGLE_USER_MESSAGE, storedResult: true }) },
  // "E03: Failed to access the Reckon Accounts company file using the supplied credentials." Also the older
  // "you'll get an error that contains 'Could not access Reckon Accounts'".
  {
    test: /\bE03\b|supplied credentials|could not access reckon accounts/i,
    refusal: () => ({ code: "bad_file_credentials", message: FILE_CREDENTIALS_MESSAGE, storedResult: true }),
  },
  // "E04: Could not start Reckon Accounts to process your request. Please verify the path to the company file
  //  included in your request." Also the shared-file FAQ: "Please ensure the file exists and you have the correct
  //  file path set."
  {
    test: /\bE04\b|could not start reckon accounts|ensure the file exists/i,
    refusal: () => ({ code: "bad_file_path", message: FILE_PATH_MESSAGE, storedResult: true }),
  },
  // 403 "The request was blocked due to repeated processing errors associated with this company file."
  { test: /repeated processing errors|request was blocked/i, refusal: () => ({ code: "blocked", message: BLOCKED_MESSAGE, storedResult: false }) },
  // 403 "File access authorisation failed for RAH UserID. Access to requested file is denied."
  {
    test: /file access authori[sz]ation failed|access to requested file is denied/i,
    refusal: () => ({ code: "file_access_denied", message: FILE_ACCESS_MESSAGE, storedResult: false }),
  },
  // 401 { "statusCode": 401, "message": "Access denied due to missing subscription key. Make sure to include
  //       subscription key when making requests to an API." }
  { test: /subscription key/i, refusal: () => ({ code: "subscription_key", message: SUBSCRIPTION_KEY_MESSAGE, storedResult: false }) },
  // 400 "QBW Company file not specified." / "QBXML operation not specified." / "Invalid request object. Failed to
  //     deserialize." (the last one is a 500 when the JSON itself cannot be read). The v2 wordings are kept too.
  {
    test: /file not specified|operation not specified|failed to deserialize|failed deserialization|invalid json/i,
    refusal: () => ({ code: "invalid_request", message: INCOMPLETE_MESSAGE, storedResult: false }),
  },
  // 404 "No HTTP resource was found that matches the request URI '<URL>'."
  { test: /no http resource was found/i, refusal: () => ({ code: "not_found", message: WRONG_ADDRESS_MESSAGE, storedResult: false }) },
  // 500 with the SDK's parse failure. Reckon's help centre files it as "Reckon Accounts found an error when parsing
  // the provided XML text stream" (linked from the error-codes page); the Postman collection's "500 - Invalid QBXML
  // Operation", "No QBXML Version" and "Incorrect QBXML version" requests are the cases that produce it. The SDK
  // parses the whole document before it runs any of it, so nothing has been created.
  {
    test: /error when parsing|xml text stream/i,
    refusal: () => ({ code: "invalid_qbxml", message: UNREADABLE_DOCUMENT_MESSAGE, storedResult: true }),
  },
  // 500 "Failed to insert request for processing. Please retry": it never reached the queue.
  {
    test: /failed to insert request/i,
    refusal: () => ({ code: "other", message: "Reckon couldn't take the request just now, so nothing was sent to the company file. Try again in a minute.", storedResult: false }),
  },
  // Pre-2020 wording still on the troubleshooting page: "Error accessing your Reckon Accounts company file. The
  // user account used to connect is either logged in to your company file already, or the username or password
  // details are wrong. Please resolve before trying again."
  {
    test: /error accessing your reckon accounts company file/i,
    refusal: () => ({
      code: "other",
      message:
        "Reckon couldn't get into the company file, so nothing was sent. Either the Reckon user this app signs in with is already logged in to the file, or the company file username or password in Settings is wrong. Check both, make sure the file is in multi-user mode, then try again.",
      storedResult: true,
    }),
  },
  // Any other "Error connecting to Reckon Accounts. Exx: ...": Reckon never got into the file.
  {
    test: /error connecting to reckon accounts/i,
    refusal: (said) => ({ code: "other", message: `Reckon couldn't connect to the company file, so nothing was sent.${quote(said)}`, storedResult: true }),
  },
];

export interface ClassifyContext {
  /** "submit" for the answer to a POST; "poll" for the answer to a check on an earlier RequestId. */
  phase: "submit" | "poll";
  /** poll only: the RequestId being checked (used when a "still running" answer does not repeat it). */
  requestId?: string;
  /** Values that must never appear in `message` or `raw` (access token, company-file password, subscription key). */
  secrets?: string[];
}

/**
 * Turns one HTTP answer from the v4 endpoint into a RahOutcome. This is the only place the documentation's status
 * table is written down.
 *
 * For a poll, "rejected" is used only when the answer is the stored result of the original document (Reckon could
 * not get into the company file, or could not read the qbXML). A poll that is itself turned away (sign-in expired,
 * wrong subscription key, "No request exists for the provided Id.") says nothing about the original document, so it
 * is "unknown": treating it as "not processed" could lead to the same bill being sent twice.
 */
export function classifyRahResponse(httpStatus: number, bodyText: string, ctx: ClassifyContext): RahOutcome {
  const secrets = ctx.secrets ?? [];
  const raw = toRaw(bodyText, secrets);
  const body = readBody(bodyText);
  const said = scrub(body.message, secrets);
  const unsure = ctx.phase === "poll" ? STILL_WAITING : NEEDS_CHECKING;

  // Still running. v4: HTTP 202 "QBXML result not yet available. To retrieve result, try again later specifying the
  // provided RequestId." (v2 said the same thing with a 200 and "RetryLater": true; Reckon's Postman tests still
  // read data.RequestId and data.RetryLater, so both signals are honoured.)
  if (httpStatus === 202 || (httpStatus === 200 && body.retryLater === true)) {
    const requestId = body.requestId ?? (ctx.phase === "poll" ? ctx.requestId : undefined);
    if (requestId) return { kind: "pending", httpStatus, requestId };
    return {
      kind: "unknown",
      httpStatus,
      message: "Reckon says it is still working on this but gave no reference number to check back with. It needs checking against Reckon before it is sent again.",
      raw,
    };
  }

  // Finished. { "RequestId": null, "Data": "<?xml ...", "Success": true, "RetryLater": false, "Message": "QBXML
  // processing complete." } Each request inside Data carries its own statusCode; that is the qbXML layer's job.
  if (httpStatus === 200) {
    if (body.isObject && body.success !== false && typeof body.data === "string" && body.data.trim()) {
      return { kind: "complete", httpStatus, data: body.data };
    }
    if (!body.isObject) {
      return { kind: "unknown", httpStatus, message: `Reckon sent back an answer we couldn't read. ${unsure}`, raw };
    }
    // A 200 that carries no result: read what it says, below.
  }

  const refusal = documentedRefusal(httpStatus, said);
  if (refusal) {
    if (ctx.phase === "submit" || refusal.storedResult) {
      return { kind: "rejected", httpStatus, code: refusal.code, message: refusal.message, raw };
    }
    return { kind: "unknown", httpStatus, message: pollTurnedAwayMessage(refusal.code, said), raw };
  }

  // "No request exists for the provided Id." (400). Reckon no longer knows the RequestId; that is not the same as
  // the document never having run.
  if (/no request exists|invalid requestid/i.test(said)) {
    return {
      kind: "unknown",
      httpStatus,
      message: "Reckon has no record of the request we were waiting on, so we can't tell whether it went through. It needs checking against Reckon before it is sent again.",
      raw,
    };
  }
  // 408 "Request processing timeout. Reckon Accounts Hosted will be forced to close." after the hard limit
  // ("currently 60 mins"). It ran for an hour first, so some of the document may already be in the file.
  if (httpStatus === 408 || /request processing timeout/i.test(said)) {
    return {
      kind: "unknown",
      httpStatus,
      message: "Reckon gave up on this request after working on it for a very long time. Part of it may have gone through, so it needs checking against Reckon before anything is sent again.",
      raw,
    };
  }
  // Everything else, including a bare 500 ("Other unspecified fatal error ... Exception message text"), which can
  // be raised part-way through a document.
  const what = httpStatus >= 500 ? "Reckon had a problem on its side" : httpStatus === 200 ? "Reckon answered without a result" : "Reckon sent back an answer we didn't expect";
  return { kind: "unknown", httpStatus, message: `${what} (HTTP ${httpStatus}).${quote(said)} ${unsure}`, raw };
}

function documentedRefusal(httpStatus: number, said: string): Refusal | null {
  for (const rule of DOCUMENTED_REFUSALS) if (rule.test.test(said)) return rule.refusal(said);
  // No wording we know: fall back on the statuses whose meaning does not depend on it.
  // 401 with nothing in it is the sign-in ("Error Status: 401 Unauthorised, Message: ''").
  if (httpStatus === 401) return { code: "token_invalid", message: TOKEN_MESSAGE, storedResult: false };
  if (httpStatus === 403) return { code: "other", message: `Reckon refused the request, so nothing was sent.${quote(said)}`, storedResult: false };
  if (httpStatus === 404) return { code: "not_found", message: WRONG_ADDRESS_MESSAGE, storedResult: false };
  // An unrecognised 400, 422 or 5xx is deliberately not here: without Reckon's documented wording we cannot be
  // sure the document was left alone.
  return null;
}

function pollTurnedAwayMessage(code: RahErrorCode, said: string): string {
  if (code === "token_invalid") {
    return "Reckon is no longer accepting this app's sign-in, so we couldn't check on a request it was still working on. An admin needs to connect to Reckon again in Settings. Don't send it again in the meantime.";
  }
  if (code === "subscription_key") {
    return "Reckon didn't accept this app's subscription key, so we couldn't check on a request it was still working on. Ask whoever looks after the app to check the key. Don't send it again in the meantime.";
  }
  return `We couldn't check on a request Reckon was still working on.${quote(said)} ${STILL_WAITING}`;
}

interface ReadBody {
  isObject: boolean; // the body was a JSON object
  requestId: string | null;
  data: unknown;
  success: unknown;
  retryLater: unknown;
  message: string; // Reckon's own words, "" when there were none
}

/** A RequestId is a GUID ("9999da23-b388-43d6-9832-59bcebeedda0"); anything stranger is not one. */
const REQUEST_ID = /^[A-Za-z0-9._~-]{1,128}$/;

function readBody(text: string): ReadBody {
  const empty: ReadBody = { isObject: false, requestId: null, data: undefined, success: undefined, retryLater: undefined, message: "" };
  const trimmed = text.trim();
  if (!trimmed) return empty;
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return { ...empty, message: trimmed.slice(0, 1000) }; // plain text from a gateway or proxy
  }
  if (typeof value === "string") return { ...empty, message: value };
  if (!value || typeof value !== "object" || Array.isArray(value)) return empty;
  // Reckon writes RequestId/Data/Success/RetryLater/Message with capitals and the gateway writes statusCode/message
  // without, so names are compared without regard to case.
  const fields = new Map<string, unknown>();
  for (const [key, v] of Object.entries(value)) fields.set(key.toLowerCase(), v);
  const id = fields.get("requestid");
  const message = fields.get("message");
  return {
    isObject: true,
    requestId: typeof id === "string" && REQUEST_ID.test(id) && id.toLowerCase() !== "null" ? id : null,
    data: fields.get("data"),
    success: fields.get("success"),
    retryLater: fields.get("retrylater"),
    message: typeof message === "string" ? message : "",
  };
}

/** Reckon's own words, when they are short and plain enough to put in front of staff. */
function quote(said: string): string {
  const text = said.replace(/\s+/g, " ").trim();
  if (!text || text.length > 300 || /[<>{}]/.test(text)) return "";
  return ` Reckon said: "${text}"`;
}

function toRaw(text: string, secrets: string[]): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  // Scrub first, then cut, so a secret can never survive as a fragment at the cut.
  return scrub(trimmed, secrets).slice(0, 2000);
}

/** Removes each secret however it could be written in an answer: as is, inside JSON, or inside an address. */
function scrub(text: string, secrets: string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (!secret) continue;
    for (const form of new Set([secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret)])) {
      out = out.split(form).join("[redacted]");
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------------------------------------------------

type SendResult =
  | { type: "answer"; status: number; text: string }
  /** `status` is set when the headers arrived but the body did not. */
  | { type: "no-answer"; reason: "timeout" | "connection"; status: number | null };

interface SendRequest {
  method: "GET" | "POST";
  url: string;
  accessToken: string | null;
  body?: string;
  contentType?: boolean;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
}

/** The status line of an answer arrived, then the answer stopped before its end (or our time ran out). */
class AnswerCutOff extends Error {
  constructor(public readonly status: number) {
    super("The answer stopped before its end");
    this.name = "AnswerCutOff";
  }
}

/**
 * A fetch that sends one HTTP request exactly once, for every call this app makes to Reckon.
 *
 * Node's built-in fetch is not used because it can send a request twice without being asked: on an HTTP 421 it
 * repeats the request, body and all, on a new connection (the Fetch standard allows that for a body it can replay;
 * seen with a POST against the local mock, which received the document twice), and it re-sends on a 307/308 unless
 * told otherwise. Next.js also wraps fetch with its own caching and de-duplication. All fine for a web page and
 * not for a ledger. Here there is no retry, no redirect following, no cache and no connection reuse (a fresh
 * connection each time, so a request can never be written to a socket the other end has already closed). The body
 * goes out with a Content-Length, as Postman and Reckon's samples send it.
 *
 * Only what this app needs is supported: a string body (or none), headers, method and an abort signal. The answer
 * is read in full before the promise settles. Needs the Node.js runtime (not Edge).
 */
export const sendOnce: typeof fetch = (input, init) =>
  new Promise<Response>((resolve, reject) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const transport = url.protocol === "https:" ? https : url.protocol === "http:" ? http : null;
    if (!transport) throw new TypeError("Only http and https addresses can be called");
    const body = init?.body;
    if (body !== undefined && body !== null && typeof body !== "string") throw new TypeError("Only a text body can be sent");
    const signal = init?.signal ?? null;
    const aborted = () => new DOMException("This operation was aborted", "AbortError");
    if (signal?.aborted) throw aborted();

    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value;
    });
    const payload = typeof body === "string" ? Buffer.from(body, "utf8") : null;
    if (payload) headers["content-length"] = String(payload.length);

    let settled = false;
    let answerStatus: number | null = null;
    const onAbort = () => request.destroy(aborted());
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      settle();
    };
    // Once a status has arrived it is passed on even though the rest was lost: "Reckon answered 200 and then the
    // line dropped" is worth knowing when someone has to work out what happened to a bill.
    const fail = (e: unknown) => finish(() => reject(answerStatus !== null ? new AnswerCutOff(answerStatus) : signal?.aborted ? aborted() : e));

    // `agent: false` gives this request a connection of its own, closed afterwards.
    const request = transport.request(url, { method: init?.method ?? "GET", headers, agent: false }, (res) => {
      const status = res.statusCode ?? 0;
      answerStatus = status;
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("error", fail);
      // A connection that closes before the whole answer is in must never pass for a complete answer.
      res.on("close", () => {
        if (!res.complete) fail(new Error("closed early"));
      });
      res.on("end", () =>
        finish(() => {
          const responseHeaders = new Headers();
          for (const [name, value] of Object.entries(res.headers)) {
            for (const one of Array.isArray(value) ? value : [value]) if (one !== undefined) responseHeaders.append(name, one);
          }
          try {
            // Response refuses a body on these statuses, and any status outside 200-599.
            const bodiless = status === 204 || status === 205 || status === 304;
            resolve(new Response(bodiless ? null : Buffer.concat(chunks), { status, statusText: res.statusMessage ?? "", headers: responseHeaders }));
          } catch (e) {
            reject(e);
          }
        }),
      );
    });
    request.on("error", fail);
    signal?.addEventListener("abort", onAbort, { once: true });
    request.end(payload ?? undefined);
  });

/** One HTTP request, once. Never retries and never follows a redirect. */
async function send(cfg: ReckonConfig, req: SendRequest): Promise<SendResult> {
  const doFetch = req.fetchImpl ?? sendOnce;
  const headers: Record<string, string> = { Accept: "application/json", [SUBSCRIPTION_KEY_HEADER]: cfg.subscriptionKey };
  if (req.accessToken) headers.Authorization = `Bearer ${req.accessToken}`;
  if (req.body !== undefined || req.contentType) headers["Content-Type"] = "application/json";

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), req.timeoutMs);
  let status: number | null = null;
  try {
    const res = await doFetch(req.url, {
      method: req.method,
      headers,
      body: req.body,
      // sendOnce never follows a redirect or caches. These two are for a fetch passed in by a test: a redirect
      // would either re-send the document (307/308) or carry the token and password somewhere else.
      redirect: "manual",
      cache: "no-store",
      signal: controller.signal,
    });
    status = res.status;
    const text = await res.text(); // the timeout covers the body as well
    return { type: "answer", status, text };
  } catch (e) {
    // Nothing from the error object is kept (it can quote the request), bar the status of an answer that broke off.
    if (e instanceof AnswerCutOff) status = e.status;
    return { type: "no-answer", reason: controller.signal.aborted ? "timeout" : "connection", status };
  } finally {
    clearTimeout(timer);
  }
}

function timeoutOf(opts: RahCallOptions, fallback: number): number {
  return typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : fallback;
}

/** A value fit to go in an HTTP header: printable, no spaces or line breaks. */
function headerSafe(value: string): boolean {
  return /^[\x21-\x7e]+$/.test(value);
}

function notSent(code: RahErrorCode, message: string): RahOutcome {
  return { kind: "rejected", httpStatus: NOT_SENT, code, message, raw: null };
}

function describeWait(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 90) return `${seconds} second${seconds === 1 ? "" : "s"}`;
  return `${Math.round(seconds / 60)} minutes`;
}

/** The body exactly as it is sent. JSON.stringify doubles the backslashes in the path, as Reckon requires. */
export function buildRequestBody(file: FileCredentials, qbxml: string): RahRequestBody {
  return { FileName: file.filePath, UserName: file.username, Password: file.password, Operation: qbxml };
}

/**
 * Sends one qbXML document to the company file. Sent once: there is no retry of any kind in here, and callers must
 * not add one around an "unknown" or "pending" outcome.
 *
 * The things Reckon would refuse anyway are checked first, without sending. That is not just tidiness: a request
 * with a blank or wrong username or password counts towards Reckon blocking the file ("403 - Login: No Password
 * x3-4" in their Postman collection).
 */
export async function submitQbxml(
  cfg: ReckonConfig,
  accessToken: string,
  file: FileCredentials,
  qbxml: string,
  opts: RahCallOptions = {},
): Promise<RahOutcome> {
  if (!accessToken || !headerSafe(accessToken)) return notSent("token_invalid", TOKEN_MESSAGE);
  if (!cfg.subscriptionKey || !headerSafe(cfg.subscriptionKey)) return notSent("subscription_key", SUBSCRIPTION_KEY_MESSAGE);
  if (!file.filePath.trim()) {
    return notSent("invalid_request", "No company file has been chosen yet, so nothing was sent. An admin needs to pick the company file in Settings.");
  }
  if (!file.username || !file.password) {
    // "NB. The password is NOT optional for API users."
    return notSent("bad_file_credentials", "The company file username and password haven't both been entered, so nothing was sent. An admin needs to enter them in Settings.");
  }
  if (file.username.length > MAX_FILE_USERNAME_LENGTH) {
    return notSent(
      "bad_file_credentials",
      `Reckon only accepts company file usernames of up to ${MAX_FILE_USERNAME_LENGTH} characters, so nothing was sent. Shorten the username in Reckon (Company > Users > Set Up Users and Roles), then update it in Settings.`,
    );
  }
  if (!qbxml.trim()) return notSent("invalid_request", "There was nothing to send to Reckon. This is a fault in the app; let whoever looks after it know.");

  const body = JSON.stringify(buildRequestBody(file, qbxml));
  if (Buffer.byteLength(body, "utf8") + HEADER_ALLOWANCE_BYTES > MAX_REQUEST_BYTES) return notSent("payload_too_large", TOO_LARGE_MESSAGE);

  const timeoutMs = timeoutOf(opts, SUBMIT_TIMEOUT_MS);
  const result = await send(cfg, { method: "POST", url: `${cfg.apiBase}/v4`, accessToken, body, timeoutMs, fetchImpl: opts.fetchImpl });
  if (result.type === "answer") {
    return classifyRahResponse(result.status, result.text, { phase: "submit", secrets: [accessToken, file.password, cfg.subscriptionKey] });
  }
  const what =
    result.reason === "timeout"
      ? `Reckon didn't answer within ${describeWait(timeoutMs)}.`
      : result.status === null
        ? "The connection to Reckon failed before an answer came back."
        : "The connection to Reckon dropped part-way through its answer.";
  return { kind: "unknown", httpStatus: result.status, message: `${what} ${NEEDS_CHECKING}`, raw: null };
}

/**
 * Asks Reckon whether a request that answered "still running" has finished ("Send that requestID next time instead
 * of sending the payload again"). GET {apiBase}/v4/{RequestId}.
 *
 * Outcomes: "complete" with the qbXML answer; "pending" (ask again later); "rejected" only when Reckon reports that
 * the original document was never processed; "unknown" when the check itself got nowhere, in which case the
 * original request is still an open question and must not be resent. A 401 here shows up as "unknown" with
 * httpStatus 401.
 */
export async function pollRequest(cfg: ReckonConfig, accessToken: string, requestId: string, opts: RahCallOptions = {}): Promise<RahOutcome> {
  if (!REQUEST_ID.test(requestId)) {
    return { kind: "unknown", httpStatus: null, message: `There is no usable Reckon reference number to check back with. ${NEEDS_CHECKING}`, raw: null };
  }
  if (!accessToken || !headerSafe(accessToken)) {
    return { kind: "unknown", httpStatus: null, message: pollTurnedAwayMessage("token_invalid", ""), raw: null };
  }
  if (!cfg.subscriptionKey || !headerSafe(cfg.subscriptionKey)) {
    return { kind: "unknown", httpStatus: null, message: pollTurnedAwayMessage("subscription_key", ""), raw: null };
  }
  const request: SendRequest = {
    method: "GET",
    url: `${cfg.apiBase}/v4/${encodeURIComponent(requestId)}`,
    accessToken,
    timeoutMs: timeoutOf(opts, POLL_TIMEOUT_MS),
    fetchImpl: opts.fetchImpl,
  };
  let result = await send(cfg, request);
  // Asking twice is harmless (it is a GET and changes nothing), so one more go when the connection let us down.
  // Not after a timeout: the caller will be back soon enough, and doubling a long wait helps nobody.
  if (result.type === "no-answer" && result.reason === "connection") result = await send(cfg, request);
  if (result.type === "answer") {
    return classifyRahResponse(result.status, result.text, { phase: "poll", requestId, secrets: [accessToken, cfg.subscriptionKey] });
  }
  const what = result.reason === "timeout" ? "Reckon took too long to say whether an earlier request has finished." : "We couldn't reach Reckon to check on an earlier request.";
  return { kind: "unknown", httpStatus: result.status, message: `${what} ${STILL_WAITING}`, raw: null };
}

/**
 * The company files the signed-in Reckon Hosted user can open, for a pick list.
 * GET {apiBase}/v2/userfiles -> { "numberOfFiles": 2, "availableFiles": [{ "fileName": "File 1.QBW",
 * "filePath": "Q:\\File 1.QBW", "lastWrite_datetime": "..." }] }. "You will then map the selected item's filePath to
 * the FileName object for the subsequent Hosted API payloads."
 * Throws ReckonApiError (code "token_invalid" means refresh or reconnect).
 */
export async function listCompanyFiles(cfg: ReckonConfig, accessToken: string, opts: RahCallOptions = {}): Promise<CompanyFile[]> {
  const tokenMessage = "Reckon didn't accept this app's sign-in. An admin needs to connect to Reckon again in Settings.";
  if (!accessToken || !headerSafe(accessToken)) throw new ReckonApiError(tokenMessage, "token_invalid", null);
  const result = await send(cfg, {
    method: "GET",
    url: `${cfg.apiBase}/v2/userfiles`,
    accessToken,
    contentType: true, // Reckon lists "Content-Type: application/json" among this call's headers
    timeoutMs: timeoutOf(opts, LIST_TIMEOUT_MS),
    fetchImpl: opts.fetchImpl,
  });
  const fallback = "Reckon couldn't give us the list of company files just now. Try again in a few minutes, or type the company file location in by hand.";
  if (result.type === "no-answer") throw new ReckonApiError(fallback, "other", result.status);
  if (result.status !== 200) {
    const refusal = documentedRefusal(result.status, scrub(readBody(result.text).message, [accessToken, cfg.subscriptionKey]));
    if (refusal?.code === "token_invalid") throw new ReckonApiError(tokenMessage, "token_invalid", result.status);
    if (refusal?.code === "subscription_key") {
      throw new ReckonApiError("Reckon didn't accept this app's subscription key. Ask whoever looks after the app to check the key against the Reckon developer portal.", "subscription_key", result.status);
    }
    if (refusal?.code === "not_found") throw new ReckonApiError(`${WRONG_ADDRESS}. ${WRONG_ADDRESS_FIX}`, "not_found", result.status);
    throw new ReckonApiError(fallback, "other", result.status);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.text);
  } catch {
    parsed = null;
  }
  const list = parsed && typeof parsed === "object" ? (parsed as { availableFiles?: unknown }).availableFiles : null;
  if (!Array.isArray(list)) throw new ReckonApiError(fallback, "other", result.status);
  const files: CompanyFile[] = [];
  for (const entry of list) {
    const path = entry && typeof entry === "object" ? (entry as { filePath?: unknown }).filePath : null;
    if (typeof path !== "string" || !path.trim()) continue; // without a path there is nothing to send as FileName
    const name = (entry as { fileName?: unknown }).fileName;
    files.push({ name: typeof name === "string" && name.trim() ? name : (path.split("\\").pop() ?? path), path });
  }
  return files;
}

/**
 * Is the Hosted API up? GET {apiBase}/Heartbeat: "You should get a response of OK if the API is currently up".
 * No sign-in is needed, but the subscription key is ("the Subscription Key would need to be included on all API
 * calls"). Never throws; any failure is `false`.
 */
export async function heartbeat(cfg: ReckonConfig, opts: RahCallOptions = {}): Promise<boolean> {
  if (!cfg.subscriptionKey || !headerSafe(cfg.subscriptionKey)) return false;
  const result = await send(cfg, {
    method: "GET",
    url: `${cfg.apiBase}/Heartbeat`,
    accessToken: null,
    timeoutMs: timeoutOf(opts, HEARTBEAT_TIMEOUT_MS),
    fetchImpl: opts.fetchImpl,
  });
  return result.type === "answer" && result.status === 200;
}

// ---------------------------------------------------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------------------------------------------------

const REDACTED = "[redacted]";
/** Field names whose values are secrets, in request bodies and headers alike (compared without case or punctuation). */
const SECRET_FIELDS = new Set(["password", "authorization", "ocpapimsubscriptionkey", "subscriptionkey", "clientsecret", "accesstoken", "refreshtoken", "idtoken", "codeverifier"]);

function isSecretField(name: string): boolean {
  return SECRET_FIELDS.has(name.toLowerCase().replace(/[^a-z]/g, ""));
}

function redactValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactValue);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) out[key] = isSecretField(key) ? REDACTED : redactValue(v);
    return out;
  }
  return value;
}

/**
 * A copy of a request body that is safe to write to the request log: the company-file password is replaced with
 * "[redacted]" (as is any token or key that has found its way in). The file path, username and qbXML are kept; they
 * are what makes the log useful. Give it the body object and get an object back, or the JSON text and get text back.
 */
export function redactRequestForLog<T extends object>(body: T): T;
export function redactRequestForLog(body: string): string;
export function redactRequestForLog(body: string | object): string | object {
  if (typeof body !== "string") return redactValue(body) as object;
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === "object") return JSON.stringify(redactValue(parsed));
  } catch {
    // not JSON: fall through to the pattern below
  }
  // Text we could not parse still must not leak a password, so blank anything that looks like a secret field.
  return body.replace(
    /("(?:password|authorization|client_secret|access_token|refresh_token|id_token|code_verifier|subscription-key|ocp-apim-subscription-key)"\s*:\s*)"(?:[^"\\]|\\.)*"?/gi,
    `$1"${REDACTED}"`,
  );
}
