/**
 * The one way the browser talks to the route handlers under /api (see ./types.ts for every route and its shapes).
 *
 * How to use it (client components only):
 *
 *   import { api, apiErrorMessage, hasApiCode } from "@/lib/api/client";
 *   import type { SaveBillBody, SaveBillResponse, NotApprovableError } from "@/lib/api/types";
 *
 *   try {
 *     const saved = await api<SaveBillResponse>(`/api/bills/${id}`, { method: "PUT", body: { version, patch } satisfies SaveBillBody });
 *     ...
 *   } catch (e) {
 *     if (hasApiCode(e, "stale")) { ...someone else saved first: reload the bill... }
 *     else if (hasApiCode(e, "not_approvable")) { const { issues } = e.body as NotApprovableError; ... }
 *     else toast({ kind: "error", text: apiErrorMessage(e) });
 *   }
 *
 * - `body` is sent as JSON. With a body and no `method` the request is a POST; with neither it is a GET.
 * - A 2xx answer is parsed as JSON and returned. 204 (and any empty answer) returns `undefined`, so type those calls
 *   as `api<void>(...)`.
 * - Any other answer throws `ApiClientError`. Its `message` is the server's own plain-language sentence (the `error`
 *   field of the ApiError body) and can be shown to staff as it is; `code` is the machine code when the server sent
 *   one ("stale", "duplicate_file", "not_approvable", "busy" ...); `body` is the whole parsed body for the errors that
 *   carry more (DuplicateFileError, NotApprovableError).
 * - When the server cannot be reached, `status` is 0 and `code` is "network". When the sign-in has run out, `status`
 *   is 401 and `code` is "signed_out".
 * - A request cancelled through `signal` rethrows the browser's AbortError untouched; test for it with isAbortError()
 *   and say nothing to the user.
 */

import type { ApiError } from "./types";

export interface ApiInit {
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
}

export class ApiClientError extends Error {
  /** HTTP status of the answer; 0 when no answer came back at all. */
  readonly status: number;
  /** The server's machine code ("stale", "duplicate_file", ...), or "network" / "signed_out" / "bad_answer" set here. */
  readonly code: string | null;
  /** The parsed JSON body of the answer, when there was one. */
  readonly body: unknown;

  constructor(message: string, status: number, code: string | null = null, body: unknown = null) {
    super(message);
    this.name = "ApiClientError";
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

const NETWORK_MESSAGE = "Could not reach the server. Check the internet connection and try again.";
const SIGNED_OUT_MESSAGE = "Your sign-in has run out. Sign in again, then try that once more.";
const UNREADABLE_MESSAGE = "The server sent back something the app could not read. Refresh the page and try again.";
const GENERIC_MESSAGE = "Something went wrong. Try again in a moment.";

/** What to say when the server gave no sentence of its own. */
function fallbackMessage(status: number): string {
  if (status === 401) return SIGNED_OUT_MESSAGE;
  if (status === 403) return "You do not have permission to do that. Ask an admin if you need it.";
  if (status === 404) return "That could not be found. It may have been removed. Refresh the page.";
  if (status === 409) return "That changed while you were working on it. Refresh the page and try again.";
  if (status === 413) return "That is too large to send.";
  if (status === 429) return "Too many requests at once. Wait a few seconds and try again.";
  // the hosting platform cut the request off: the work may well have finished on the server
  if (status === 408 || status === 502 || status === 503 || status === 504) {
    return "The server took too long to answer. It may still have finished the job: refresh the page and check before trying again.";
  }
  return GENERIC_MESSAGE;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

/** True for the error fetch throws when a request is cancelled through its AbortSignal. */
export function isAbortError(e: unknown): boolean {
  return isRecord(e) && e.name === "AbortError";
}

/** True when `e` came from api() and the server (or this helper) tagged it with `code`. */
export function hasApiCode(e: unknown, code: string): e is ApiClientError {
  return e instanceof ApiClientError && e.code === code;
}

/** The sentence to show in a toast for anything caught around an api() call. */
export function apiErrorMessage(e: unknown, fallback: string = GENERIC_MESSAGE): string {
  if (e instanceof ApiClientError) return e.message || fallback;
  if (isAbortError(e)) return "That was cancelled.";
  // a failed fetch outside api(), for example an upload straight to storage
  if (e instanceof TypeError) return NETWORK_MESSAGE;
  if (e instanceof Error && e.message && e.message.length < 300) return e.message;
  return fallback;
}

export async function api<T = unknown>(path: string, init: ApiInit = {}): Promise<T> {
  const hasBody = init.body !== undefined;
  const method = (init.method ?? (hasBody ? "POST" : "GET")).toUpperCase();
  const headers: Record<string, string> = { accept: "application/json" };
  if (hasBody) headers["content-type"] = "application/json";

  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers,
      body: hasBody ? JSON.stringify(init.body) : undefined,
      signal: init.signal,
      credentials: "same-origin",
      cache: "no-store",
    });
  } catch (e) {
    if (isAbortError(e)) throw e;
    throw new ApiClientError(NETWORK_MESSAGE, 0, "network");
  }

  // A sign-in that has run out is answered with a redirect to the sign-in page, which fetch follows without a word.
  if (res.redirected && safePathname(res.url) === "/login") {
    throw new ApiClientError(SIGNED_OUT_MESSAGE, 401, "signed_out");
  }

  let text = "";
  if (res.status !== 204 && res.status !== 205) {
    try {
      text = await res.text();
    } catch (e) {
      if (isAbortError(e)) throw e;
      // the connection dropped part way through the answer
      throw new ApiClientError(res.ok ? NETWORK_MESSAGE : fallbackMessage(res.status), res.ok ? 0 : res.status, res.ok ? "network" : null);
    }
  }

  let parsed: unknown = null;
  let isJson = false;
  if (text.trim()) {
    try {
      parsed = JSON.parse(text);
      isJson = true;
    } catch {
      isJson = false;
    }
  }

  if (!res.ok) {
    const body = isJson && isRecord(parsed) ? (parsed as Partial<ApiError> & Record<string, unknown>) : null;
    const message = body && typeof body.error === "string" && body.error.trim() ? body.error.trim() : fallbackMessage(res.status);
    const code = body && typeof body.code === "string" ? body.code : res.status === 401 ? "signed_out" : null;
    throw new ApiClientError(message, res.status, code, isJson ? parsed : null);
  }

  if (!text.trim()) return undefined as T;
  if (!isJson) throw new ApiClientError(UNREADABLE_MESSAGE, res.status, "bad_answer");
  return parsed as T;
}

function safePathname(url: string): string | null {
  try {
    return new URL(url).pathname;
  } catch {
    return null;
  }
}
