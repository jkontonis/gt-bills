/**
 * What every route handler under /api shares: who is asking, reading what they sent, and turning whatever goes wrong
 * into an answer the browser's api() helper understands (see ./types.ts: every non-2xx answer is an ApiError whose
 * `error` is a complete sentence that can be shown to staff as it is).
 *
 *   export const runtime = "nodejs";
 *   export const POST = handle(async (request, { params }: { params: Promise<{ id: string }> }) => {
 *     const staff = await requireStaff();
 *     const body = await readBody(request, saveBillBody);
 *     return saveBillEdits(serverCtx(), billId((await params).id), body, staff.id);
 *   });
 *
 * handle() answers with the returned value as JSON (nothing returned: 204; a Response: sent as it is). The real cause
 * of a failure nobody planned for is written to the server log and never sent to the browser.
 */
import { NextResponse } from "next/server";
import { z, ZodError } from "zod";
import { storableDeep } from "@/lib/outsideText";
import type {
  ApiError,
  ApproveBody,
  CheckedInReckonBody,
  CreateSupplierBody,
  PostBillsBody,
  RecheckBody,
  RederiveBody,
  RegisterDocumentBody,
  SaveBillBody,
  SaveConnectionBody,
  SaveSupplierSettingsBody,
} from "@/lib/api/types";
import { NotApprovable, Refusal, type RefusalKind } from "@/lib/bills/service";
import { MAX_TICK_KEY_LENGTH } from "@/lib/bills/ticks";
import { isIsoDate } from "@/lib/dates";
import { ReaderError } from "@/lib/extract/types";
import { BillNotEditableError, NotFoundError, RepoInputError, StaleVersionError, isUuid } from "@/lib/repo";
import { currentStaff } from "@/lib/supabase/server";
import { isStaffCheckFailed } from "@/lib/supabase/who";
import type { AppSettings, Staff } from "@/lib/types";

// ---------------------------------------------------------------------------------------------------------------------
// Answers
// ---------------------------------------------------------------------------------------------------------------------
const NO_STORE = { "Cache-Control": "no-store" } as const;

const GENERIC_FAILURE = "Something went wrong on the server. Try again in a moment; if it keeps happening, let an admin know.";
const COULD_NOT_ACCEPT = "The app sent something the server could not accept. Refresh the page and try again.";
const SIGNED_OUT = "Your sign-in has run out. Sign in again, then try that once more.";
const NOT_STAFF = "Your sign-in is not on the staff list for this app. Ask an admin to add you.";
const ADMIN_ONLY = "Only an admin can do that. Ask an admin to do it for you.";
const WRONG_ORIGIN = "That request did not come from this app, so it was not carried out. Open the app in your browser and try again.";
const NOT_FOUND = "That could not be found. It may have been removed. Refresh the page.";

/** A JSON answer that is never cached. */
export function json(body: unknown, status = 200): Response {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

/** "Done, and there is nothing to send back." */
export function noContent(): Response {
  return new NextResponse(null, { status: 204, headers: NO_STORE });
}

/**
 * A planned "no": the HTTP status, a sentence for staff, and optionally a machine code and more fields for the body
 * (the duplicate-file answer carries the document it duplicates, for example).
 */
export class ApiFailure extends Error {
  readonly status: number;
  readonly code: string | undefined;
  readonly extra: Record<string, unknown> | undefined;
  constructor(status: number, sentence: string, code?: string, extra?: Record<string, unknown>) {
    super(sentence);
    this.name = "ApiFailure";
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

/** Throw this for a thing that is not there: `throw notFound("That bill could not be found. ...")`. */
export function notFound(sentence: string = NOT_FOUND): ApiFailure {
  return new ApiFailure(404, sentence, "not_found");
}

/** Throw this for something sent that cannot be acted on. */
export function badRequest(sentence: string, code = "invalid"): ApiFailure {
  return new ApiFailure(400, sentence, code);
}

function errorBody(sentence: string, code?: string, extra?: Record<string, unknown>): ApiError {
  return { ...extra, error: sentence, ...(code ? { code } : {}) };
}

// ---------------------------------------------------------------------------------------------------------------------
// Who is asking
// ---------------------------------------------------------------------------------------------------------------------
/**
 * The signed-in staff member. Throws the 401 (signed out) or 403 (not on the staff list, or switched off) answer, and
 * the 503 answer when the app could not find out who is signed in.
 */
export async function requireStaff(): Promise<Staff> {
  let who: Awaited<ReturnType<typeof currentStaff>>;
  try {
    who = await currentStaff();
  } catch (e) {
    if (!isStaffCheckFailed(e)) throw e;
    // "could not check" is not "not on the staff list": nothing was done, and the same request will work in a minute
    console.error(`requireStaff: ${e.message}`);
    throw new ApiFailure(503, e.userMessage, "unavailable");
  }
  const { staff, email } = who;
  if (!staff && !email) throw new ApiFailure(401, SIGNED_OUT, "signed_out");
  if (!staff || staff.active !== true) throw new ApiFailure(403, NOT_STAFF, "not_staff");
  return staff;
}

/** The signed-in staff member, who must be an admin. Throws the 401 or 403 answer otherwise. */
export async function requireAdmin(): Promise<Staff> {
  const staff = await requireStaff();
  if (staff.role !== "admin") throw new ApiFailure(403, ADMIN_ONLY, "admin_only");
  return staff;
}

// ---------------------------------------------------------------------------------------------------------------------
// Requests that change something must come from this app's own pages
// ---------------------------------------------------------------------------------------------------------------------
const CHANGING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function hostOf(value: string | null): string | null {
  const first = value?.split(",")[0]?.trim().toLowerCase();
  return first || null;
}

/**
 * False when the browser says the request was made by a page on another site. A browser always sends Origin with a
 * POST, PUT or DELETE made from a page; a request with no Origin (the scheduled job, a command-line tool) has no
 * sign-in cookie riding along unasked, so there is nothing to protect it from.
 */
export function comesFromThisApp(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (origin === null) return true;
  let asked: string;
  try {
    asked = new URL(origin).host.toLowerCase();
  } catch {
    return false; // "null" (a sandboxed page) or anything else that is not an address
  }
  let urlHost: string | null = null;
  try {
    urlHost = new URL(request.url).host.toLowerCase();
  } catch {
    urlHost = null;
  }
  // Behind the hosting platform's proxy the public name arrives in x-forwarded-host; a page on another site cannot
  // set either header on a request the browser makes for it.
  const here = [hostOf(request.headers.get("x-forwarded-host")), hostOf(request.headers.get("host")), urlHost];
  return here.some((host) => host !== null && host === asked);
}

// ---------------------------------------------------------------------------------------------------------------------
// Turning a failure into an answer
// ---------------------------------------------------------------------------------------------------------------------
const REFUSAL_STATUS: Record<RefusalKind, number> = { invalid: 400, too_large: 413, not_found: 404, conflict: 409 };

/** The states lib/reckon/session's ReckonNotReadyError can name. */
const NOT_READY_CODES = new Set(["not_configured", "not_connected", "no_file", "paused", "busy", "reconnect"]);

/** lib/reckon/session's ReckonCallError: what kind of "could not be carried out" it is, and the status that goes with it. */
const CALL_ERROR_STATUS: Record<string, number> = { invalid_input: 400, not_found: 404, failed: 409, unconfirmed: 409 };

/**
 * An error that carries a sentence written for staff. The Reckon modules and the reader all follow the same habit:
 * `userMessage` is safe to show as it is, and `code` says what kind of trouble it was.
 */
function staffSentence(e: unknown): { sentence: string; code: string | undefined } | null {
  if (!(e instanceof Error)) return null;
  const { code, userMessage } = e as { code?: unknown; userMessage?: unknown };
  if (typeof userMessage !== "string" || userMessage.trim() === "") return null;
  return { sentence: userMessage.trim(), code: typeof code === "string" && /^[a-z][a-z0-9_]{0,40}$/.test(code) ? code : undefined };
}

/**
 * True for lib/reckon/session's ReckonNotReadyError, told by its shape rather than by importing the class: this file
 * is loaded by every route, and most of them have no business loading the Reckon client.
 */
export function isReckonNotReady(e: unknown): e is Error & { code: string; userMessage: string } {
  const said = staffSentence(e);
  return said !== null && said.code !== undefined && NOT_READY_CODES.has(said.code) && (e as Error).name !== "ReckonCallError";
}

/** True for lib/reckon/session's ReckonCallError (told by its shape, as above). */
export function isReckonCallError(e: unknown): e is Error & { code: string; userMessage: string } {
  const said = staffSentence(e);
  return said !== null && (e as Error).name === "ReckonCallError" && said.code !== undefined && said.code in CALL_ERROR_STATUS;
}

/**
 * The sentence to show for a failure, when the failure brought one of its own. Used where the answer is a redirect
 * rather than JSON (the Reckon sign-in). Null for a failure nobody planned for.
 */
export function sentenceFor(e: unknown): string | null {
  if (e instanceof ApiFailure || e instanceof Refusal || e instanceof StaleVersionError || e instanceof BillNotEditableError) return e.message;
  return staffSentence(e)?.sentence ?? null;
}

/** Sentences written in this file for the checks below. Only these are passed on from a failed check; the rest of what zod says is for developers. */
const PLAIN_SENTENCES = new Set<string>();
function plain(sentence: string): string {
  PLAIN_SENTENCES.add(sentence);
  return sentence;
}

/** What to write in the server log about an error: its kind, its message and where it came from. Never its other fields. */
function describe(e: unknown): Record<string, unknown> {
  if (!(e instanceof Error)) return { thrown: typeof e === "string" ? e.slice(0, 500) : typeof e };
  const cause = (e as { cause?: unknown }).cause;
  return {
    name: e.name,
    message: e.message.slice(0, 2000),
    stack: e.stack?.split("\n").slice(0, 12).join("\n"),
    ...(cause instanceof Error ? { cause: `${cause.name}: ${cause.message.slice(0, 500)}` } : {}),
  };
}

/** The answer for anything a route handler threw. */
export function failureResponse(e: unknown, where = "api"): Response {
  if (e instanceof ApiFailure) return json(errorBody(e.message, e.code, e.extra), e.status);

  if (e instanceof ZodError) {
    const said = e.issues.find((issue) => PLAIN_SENTENCES.has(issue.message));
    if (!said) console.warn(`${where}: the request was not in the expected form`, e.issues.slice(0, 5).map((i) => `${i.path.join(".")}: ${i.message}`));
    return json(errorBody(said?.message ?? COULD_NOT_ACCEPT, "invalid"), 400);
  }
  if (e instanceof RepoInputError) {
    console.warn(`${where}: the database layer refused what it was given: ${e.message}`);
    return json(errorBody(COULD_NOT_ACCEPT, "invalid"), 400);
  }
  if (e instanceof StaleVersionError) return json(errorBody(e.message, "stale"), 409);
  if (e instanceof BillNotEditableError) return json(errorBody(e.message, "not_editable"), 409);
  if (e instanceof NotFoundError) return json(errorBody(NOT_FOUND, "not_found"), 404);
  if (e instanceof NotApprovable) {
    // `bill` rides along so the screen has the version the next save must name (the edits were saved before the checks ran)
    return json(errorBody(e.message, "not_approvable", { issues: e.issues, bill: e.bill }), 422);
  }
  if (e instanceof Refusal) return json(errorBody(e.message, e.code ?? (e.kind === "not_found" ? "not_found" : undefined)), REFUSAL_STATUS[e.kind] ?? 409);
  if (e instanceof ReaderError) return json(errorBody(e.userMessage, "reader"), 422);
  if (isReckonNotReady(e)) return json(errorBody(e.userMessage, e.code), 409);
  if (isReckonCallError(e)) return json(errorBody(e.userMessage, e.code), CALL_ERROR_STATUS[e.code]);
  const said = staffSentence(e);
  if (said) {
    // some other module's planned "no": its sentence is for staff, so it is passed on; noted here in case it wants a status of its own
    console.warn(`${where}: answered 409 for ${(e as Error).name}`);
    return json(errorBody(said.sentence, said.code), 409);
  }

  console.error(`${where}: failed`, describe(e));
  return json(errorBody(GENERIC_FAILURE), 500);
}

type Answer = Response | object | null | undefined | void;

/** What Next calls: a route with a dynamic segment is handed its params; one without has no use for the second argument. */
export type RouteHandler<C> = unknown extends C ? (request: Request, context?: unknown) => Promise<Response> : (request: Request, context: C) => Promise<Response>;

/**
 * Wraps a route handler: refuses a change asked for by another site's page, runs the handler, and answers with what
 * it returned or with the answer for what it threw.
 */
export function handle<C = unknown>(fn: (request: Request, context: C) => Answer | Promise<Answer>): RouteHandler<C> {
  const route = async (request: Request, context: C): Promise<Response> => {
    let where = "api";
    try {
      where = `${request.method} ${new URL(request.url).pathname}`;
    } catch {
      // keep the plain label
    }
    try {
      if (CHANGING_METHODS.has(request.method.toUpperCase()) && !comesFromThisApp(request)) {
        throw new ApiFailure(403, WRONG_ORIGIN, "bad_origin");
      }
      const result = await fn(request, context);
      if (result instanceof Response) return result;
      if (result === undefined || result === null) return noContent();
      return json(result);
    } catch (e) {
      return failureResponse(e, where);
    }
  };
  return route as RouteHandler<C>;
}

// ---------------------------------------------------------------------------------------------------------------------
// Reading what was sent
// ---------------------------------------------------------------------------------------------------------------------
/** The most a JSON body may hold. The largest honest one is a bill with a few hundred lines. */
const MAX_BODY_CHARS = 2_000_000;

/**
 * The JSON body, checked against `schema` (which also drops any field the route does not know). Throws the 400 answer
 * when it is not JSON or not in the expected form. With `optional`, no body at all is read as an empty object.
 */
export async function readBody<T>(request: Request, schema: z.ZodType<T>, opts: { optional?: boolean } = {}): Promise<T> {
  let text: string;
  try {
    text = await request.text();
  } catch {
    throw badRequest(COULD_NOT_ACCEPT);
  }
  if (text.length > MAX_BODY_CHARS) throw new ApiFailure(413, "That is too much to send in one go. Refresh the page and try again.", "too_large");
  let value: unknown;
  if (text.trim() === "") {
    if (!opts.optional) throw badRequest(COULD_NOT_ACCEPT);
    value = {};
  } else {
    try {
      // text a browser sends is text from outside: what the database cannot hold is taken out here (see lib/outsideText)
      value = storableDeep(JSON.parse(text));
    } catch {
      throw badRequest(COULD_NOT_ACCEPT);
    }
  }
  return schema.parse(value);
}

/** The id from the address, when it could be the id of a row. Anything else cannot exist, so it is "not found". */
export function rowId(value: string | undefined, sentence?: string): string {
  if (!isUuid(value)) throw notFound(sentence);
  return value.toLowerCase();
}

/** `?status=a,b` as a list, each value one of `allowed`. Undefined when the address does not say. An unknown value is refused. */
export function listParam<T extends string>(url: URL, name: string, allowed: readonly T[]): T[] | undefined {
  const raw = url.searchParams.getAll(name).join(",");
  const values = raw.split(",").map((v) => v.trim()).filter(Boolean);
  if (values.length === 0) return undefined;
  for (const value of values) {
    if (!(allowed as readonly string[]).includes(value)) throw badRequest(COULD_NOT_ACCEPT);
  }
  return Array.from(new Set(values)) as T[];
}

/** `?limit=50` as a whole number between `min` and `max`. Undefined when the address does not say. */
export function wholeParam(url: URL, name: string, min: number, max: number): number | undefined {
  const raw = url.searchParams.get(name);
  if (raw === null || raw.trim() === "") return undefined;
  if (!/^\d{1,9}$/.test(raw.trim())) throw badRequest(COULD_NOT_ACCEPT);
  const n = Number(raw.trim());
  if (n < min || n > max) throw badRequest(COULD_NOT_ACCEPT);
  return n;
}

/** `?search=...` trimmed; undefined when empty. Over-long text is refused rather than cut. */
export function textParam(url: URL, name: string, max: number): string | undefined {
  const raw = url.searchParams.get(name)?.trim() ?? "";
  if (raw === "") return undefined;
  if (raw.length > max) throw badRequest(COULD_NOT_ACCEPT);
  return raw;
}

// ---------------------------------------------------------------------------------------------------------------------
// The shape of every body (see ./types.ts). Fields a route does not know are dropped, never stored.
// ---------------------------------------------------------------------------------------------------------------------
const text = (what: string, max: number) => z.string().max(max, plain(`${what} is too long. Shorten it to ${max} characters or fewer.`));
const optionalText = (what: string, max: number) => text(what, max).nullable().optional();
/** A Reckon ListID or tax code name: short, one line. */
const listId = (what: string) => z.string().max(100, plain(`${what} is not one the app knows. Choose it again.`)).nullable().optional();
const cents = (what: string) => z.number().refine((n) => Number.isSafeInteger(n), plain(`${what} must be a whole number of cents. Enter the amount again.`));
const isoDate = (what: string) =>
  z
    .string()
    .refine((s) => s.trim() === "" || isIsoDate(s.trim()), plain(`${what} is not a date the app can use. Enter it again as day, month and year.`))
    .nullable()
    .optional();
const version = z.number().int().min(1).max(2147483647);
const lineMode = z.enum(["summary", "lines"]);

export const registerDocumentBody: z.ZodType<RegisterDocumentBody> = z.object({
  storage_path: z.string().min(1).max(300),
  file_name: text("The file name", 300),
  content_type: z.string().max(200),
  size_bytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  allow_duplicate: z.boolean().optional(),
});

/** The fields a reviewer may change. `acknowledged_warnings` is not among them: ticks are only taken by the approve route. */
const billPatch = z.object({
  doc_type: z.enum(["bill", "credit"]).optional(),
  supplier_list_id: listId("That supplier"),
  invoice_number: optionalText("The invoice number", 100),
  ref_number: optionalText("The Ref No.", 100),
  invoice_date: isoDate("The invoice date"),
  due_date: isoDate("The due date"),
  po_number: optionalText("The PO number", 100),
  memo: optionalText("The memo", 4000),
  subtotal_cents: cents("The subtotal").nullable().optional(),
  gst_cents: cents("The GST").nullable().optional(),
  total_cents: cents("The total").nullable().optional(),
  line_mode: lineMode.optional(),
});

const billLine = z.object({
  position: z.number().int().min(0).max(100000),
  description: text("A line's description", 4000),
  quantity: z.number().nullable(),
  unit_price: z.number().nullable(),
  amount_ex_cents: cents("A line's amount"),
  gst_cents: cents("A line's GST"),
  tax_code: z.string().max(100).nullable(),
  target: z.enum(["account", "item"]),
  account_list_id: z.string().max(100).nullable(),
  item_list_id: z.string().max(100).nullable(),
  class_list_id: z.string().max(100).nullable(),
});

const billLines = z.array(billLine).max(500, plain("A bill can have 500 lines at most here. Enter it as a summary instead."));

export const saveBillBody: z.ZodType<SaveBillBody> = z.object({
  version,
  patch: billPatch,
  lines: billLines.optional(),
});

export const rederiveBody: z.ZodType<RederiveBody> = z.object({ version, line_mode: lineMode });

export const approveBody: z.ZodType<ApproveBody> = z.object({
  version,
  patch: billPatch,
  lines: billLines.optional(),
  acknowledged: z.array(z.string().max(MAX_TICK_KEY_LENGTH)).max(100),
});

/** POST /api/bills/[id]/discard. The reason is optional: a bill can be thrown out without saying why. */
export const discardBody: z.ZodType<{ reason?: string | null }> = z.object({
  reason: text("The reason", 500).nullable().optional(),
});

/** POST /api/bills/[id]/recheck. */
export const recheckBody: z.ZodType<RecheckBody> = z.object({ give_up: z.boolean().optional() });

/** POST /api/bills/[id]/checked: the note against the bill, exactly as the person was shown it. */
export const checkedInReckonBody: z.ZodType<CheckedInReckonBody> = z.object({ seen: z.string().min(1).max(4000) });

export const postBillsBody: z.ZodType<PostBillsBody> = z.object({
  bill_ids: z
    .array(z.string().refine((id) => isUuid(id)))
    .min(1, plain("Choose at least one bill to send."))
    .max(200, plain("That is too many bills to send in one go. Send 200 at most, then send the rest."))
    .transform((ids) => Array.from(new Set(ids.map((id) => id.toLowerCase())))),
});

/** Only the shape is checked here: lib/reckon/session's saveFileDetails says what is wrong with a path or a user name in its own words. */
export const saveConnectionBody: z.ZodType<SaveConnectionBody> = z.object({
  file_path: z.string().max(1000),
  file_username: z.string().max(500),
  file_password: z.string().max(1000).optional(),
});

/** Only the shape is checked here: lib/reckon/sync's createSupplierInReckon says what is wrong with a name or an ABN in its own words. */
export const createSupplierBody: z.ZodType<CreateSupplierBody> = z.object({
  name: z.string().max(200),
  abn: z.string().max(40).optional(),
});

export const saveSupplierSettingsBody: z.ZodType<SaveSupplierSettingsBody> = z.object({
  line_mode: lineMode.optional(),
  default_account_list_id: listId("That account"),
  default_class_list_id: listId("That class"),
  default_tax_code: listId("That tax code"),
  notes: optionalText("The reading notes", 2000),
  bank_bsb: optionalText("The BSB", 20),
  bank_account: optionalText("The account number", 30),
});

export const saveSettingsBody: z.ZodType<Partial<AppSettings>> = z.object({
  gst_tax_code: z.string().min(1).max(100).optional(),
  gst_free_tax_code: z.string().min(1).max(100).optional(),
  amounts_mode: z.enum(["net", "gross"]).optional(),
  ap_account_list_id: z.string().max(100).nullable().optional(),
  unknown_grace_minutes: z.number().int(plain("Enter the waiting time as a whole number of minutes.")).optional(),
});

/** POST /api/cron. */
export const cronBody: z.ZodType<{ job: "tick" | "sync" }> = z.object({ job: z.enum(["tick", "sync"]) });
