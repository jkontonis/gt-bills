/**
 * lib/api/server on its own: who may call a route, what a route's failures look like to the browser, the check that
 * a change was asked for by the app's own pages, and the shape every body has to have.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ who: { staff: null, email: null } as { staff: unknown; email: string | null } }));
vi.mock("@/lib/supabase/server", () => ({
  currentStaff: async () => h.who,
  supabaseAdmin: () => {
    throw new Error("there is no database in this test");
  },
  supabaseServer: async () => {
    throw new Error("there is no database in this test");
  },
}));

import {
  ApiFailure,
  approveBody,
  comesFromThisApp,
  cronBody,
  discardBody,
  handle,
  listParam,
  notFound,
  postBillsBody,
  readBody,
  recheckBody,
  rederiveBody,
  registerDocumentBody,
  requireAdmin,
  requireStaff,
  rowId,
  saveBillBody,
  saveSettingsBody,
  saveSupplierSettingsBody,
  textParam,
  wholeParam,
} from "@/lib/api/server";
import { NotApprovable, Refusal } from "@/lib/bills/service";
import { ReaderError } from "@/lib/extract/types";
import { ReckonCallError, ReckonNotReadyError } from "@/lib/reckon/session";
import { BillNotEditableError, NotFoundError, RepoDatabaseError, RepoInputError, StaleVersionError } from "@/lib/repo";
import { memoryStaff } from "@/lib/repo/memory";
import { bill as billFixture } from "../bills/helpers";
import { SITE, read, refused, request, signedInAs, signedOut, stranger } from "./helpers";

const mary = memoryStaff("Mary Office");
const john = memoryStaff("John Owner", { role: "admin" });
let errorLog: ReturnType<typeof vi.spyOn>;
let warnLog: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  h.who = signedOut;
  errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
  warnLog = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function failure(work: Promise<unknown>): Promise<ApiFailure> {
  try {
    await work;
  } catch (e) {
    expect(e).toBeInstanceOf(ApiFailure);
    return e as ApiFailure;
  }
  throw new Error("expected the call to be refused, and it went through");
}

/** The answer a route gives when its handler throws `e`. */
const thrown = (e: unknown) =>
  handle(async () => {
    throw e;
  })(request("GET", "/api/anything"), undefined);

// ---------------------------------------------------------------------------------------------------------------------
describe("requireStaff and requireAdmin", () => {
  it("answers 401 to someone who is signed out", async () => {
    expect(await failure(requireStaff())).toMatchObject({ status: 401, code: "signed_out", message: "Your sign-in has run out. Sign in again, then try that once more." });
    expect(await failure(requireAdmin())).toMatchObject({ status: 401, code: "signed_out" });
  });

  it("answers 403 to someone signed in who is not on the staff list", async () => {
    h.who = stranger;
    expect(await failure(requireStaff())).toMatchObject({ status: 403, code: "not_staff", message: "Your sign-in is not on the staff list for this app. Ask an admin to add you." });
    expect(await failure(requireAdmin())).toMatchObject({ status: 403, code: "not_staff" });
  });

  it("answers 403 to a staff member who has been switched off", async () => {
    h.who = signedInAs({ ...john, active: false });
    expect(await failure(requireStaff())).toMatchObject({ status: 403, code: "not_staff" });
    expect(await failure(requireAdmin())).toMatchObject({ status: 403, code: "not_staff" });
  });

  it("lets active staff in, and only admins where an admin is needed", async () => {
    h.who = signedInAs(mary);
    expect(await requireStaff()).toEqual(mary);
    expect(await failure(requireAdmin())).toMatchObject({ status: 403, code: "admin_only", message: "Only an admin can do that. Ask an admin to do it for you." });
    h.who = signedInAs(john);
    expect(await requireStaff()).toEqual(john);
    expect(await requireAdmin()).toEqual(john);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("handle: answers", () => {
  it("sends what the handler returns as JSON that is never cached", async () => {
    const response = await handle(async () => ({ ok: true, n: 3 }))(request("GET", "/api/x"), undefined);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await read(response)).toEqual({ ok: true, n: 3 });
  });

  it("answers 204 when there is nothing to send back", async () => {
    const response = await handle(async () => undefined)(request("POST", "/api/x"), undefined);
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
  });

  it("passes a Response through as it is", async () => {
    const response = await handle(async () => new Response("made by the route", { status: 201 }))(request("POST", "/api/x"), undefined);
    expect(response.status).toBe(201);
    expect(await response.text()).toBe("made by the route");
  });

  it("hands the handler the request and the route's params", async () => {
    const route = handle(async (req: Request, context: { params: Promise<{ id: string }> }) => ({ id: (await context.params).id, method: req.method }));
    expect(await read(await route(request("PUT", "/api/bills/7", { body: {} }), { params: Promise.resolve({ id: "7" }) }))).toEqual({ id: "7", method: "PUT" });
  });
});

describe("handle: what goes wrong, as the browser sees it", () => {
  it("a planned refusal keeps its status, sentence, code and extra fields", async () => {
    const body = await refused(await thrown(new ApiFailure(409, "This exact file has already been added.", "duplicate_file", { duplicate_of: { id: "d1" }, bill_ids: ["b1"] })), 409);
    expect(body).toEqual({ error: "This exact file has already been added.", code: "duplicate_file", duplicate_of: { id: "d1" }, bill_ids: ["b1"] });
  });

  it("someone signed out gets 401; someone not allowed gets 403", async () => {
    const guarded = handle(async () => {
      await requireAdmin();
      return { secret: true };
    });
    expect((await refused(await guarded(request("GET", "/api/x"), undefined), 401)).code).toBe("signed_out");
    h.who = signedInAs(mary);
    expect((await refused(await guarded(request("GET", "/api/x"), undefined), 403)).code).toBe("admin_only");
    h.who = signedInAs(john);
    expect(await read(await guarded(request("GET", "/api/x"), undefined))).toEqual({ secret: true });
  });

  it("a save from an old copy of a bill is 409 'stale'", async () => {
    expect(await refused(await thrown(new StaleVersionError()), 409)).toEqual({ error: "This bill was changed by someone else. Reload it and try again.", code: "stale" });
  });

  it("a bill that can no longer be changed is 409 with the Repo's own sentence", async () => {
    expect(await refused(await thrown(new BillNotEditableError("posted")), 409)).toEqual({ error: "This bill is already in Reckon, so it can no longer be changed here.", code: "not_editable" });
  });

  it("a row that is not there is 404, from the Repo or from the route", async () => {
    expect(await refused(await thrown(new NotFoundError("Bill")), 404)).toEqual({ error: "That could not be found. It may have been removed. Refresh the page.", code: "not_found" });
    expect(await refused(await thrown(notFound("That bill could not be found. It may have been removed. Refresh the page.")), 404)).toMatchObject({ code: "not_found" });
    expect(await refused(await thrown(new Refusal("That file could not be found. It may already have been removed.", "not_found")), 404)).toMatchObject({ code: "not_found" });
  });

  it("something the Repo will not store is 400, with its developer's wording kept to the log", async () => {
    const body = await refused(await thrown(new RepoInputError("bill.total_cents must be a whole number of cents.")), 400);
    expect(body).toEqual({ error: "The app sent something the server could not accept. Refresh the page and try again.", code: "invalid" });
    expect(warnLog).toHaveBeenCalled();
  });

  it("a bill that fails its checks is 422 'not_approvable' with the issues and the bill as saved", async () => {
    const issues = [{ code: "line_no_account", level: "error" as const, message: "Line 1 has no account. Choose the account it belongs to.", line: 0 }];
    const saved = billFixture({ version: 4 });
    const body = await refused(await thrown(new NotApprovable(issues, saved, [])), 422);
    expect(body.code).toBe("not_approvable");
    expect(body.error).toBe("This bill cannot be approved yet. 1 thing needs fixing first.");
    expect(body.issues).toEqual(issues);
    expect(body.bill).toMatchObject({ id: saved.id, version: 4 });
  });

  it("a refusal from the app's own rules maps its kind to the status", async () => {
    expect((await thrown(new Refusal("Line 1 has an amount that is not a whole number of cents. Enter the amount again.", "invalid"))).status).toBe(400);
    expect((await thrown(new Refusal("This file is 30 MB, and the most the app takes is 25 MB.", "too_large", "too_large"))).status).toBe(413);
    expect(await refused(await thrown(new Refusal("This file is already being read. Give it a minute.", "conflict", "busy")), 409)).toEqual({ error: "This file is already being read. Give it a minute.", code: "busy" });
    expect(await refused(await thrown(new Refusal("This bill has already been approved.")), 409)).toEqual({ error: "This bill has already been approved." });
  });

  it("Reckon not being ready is 409 with its code and its sentence", async () => {
    for (const code of ["not_configured", "not_connected", "no_file", "paused", "busy", "reconnect"] as const) {
      const e = new ReckonNotReadyError(code);
      expect(await refused(await thrown(e), 409)).toEqual({ error: e.userMessage, code });
    }
    expect(await refused(await thrown(new ReckonNotReadyError("busy", "The app is still renewing its sign-in with Reckon. Try again in a minute.")), 409)).toEqual({
      error: "The app is still renewing its sign-in with Reckon. Try again in a minute.",
      code: "busy",
    });
  });

  it("a request the Reckon modules could not carry out keeps their sentence", async () => {
    expect(await refused(await thrown(new ReckonCallError("invalid_input", "Enter the supplier's name.")), 400)).toEqual({ error: "Enter the supplier's name.", code: "invalid_input" });
    expect((await refused(await thrown(new ReckonCallError("not_found", "That bill could not be found. It may have been removed; refresh the page.")), 404)).code).toBe("not_found");
    expect((await refused(await thrown(new ReckonCallError("failed", "Reckon would not open the company file. Check the password.")), 409)).code).toBe("failed");
    expect((await refused(await thrown(new ReckonCallError("unconfirmed", "We can't tell whether Reckon added it. Don't add it again yet.")), 409)).code).toBe("unconfirmed");
  });

  it("the reader failing is 422 with the sentence written for staff", async () => {
    const body = await refused(await thrown(new ReaderError("The AI reader is busy right now. Try again in a minute.", new Error("529 overloaded_error req_123"))), 422);
    expect(body).toEqual({ error: "The AI reader is busy right now. Try again in a minute.", code: "reader" });
  });

  it("anything nobody planned for is 500 with a general sentence, and the real cause goes to the log only", async () => {
    const cause = Object.assign(new Error("connect ECONNREFUSED 10.0.0.5:5432 password=hunter2"), { config: { headers: { authorization: "Bearer sk-live-123" } } });
    const response = await thrown(cause);
    const body = await refused(response, 500);
    expect(body).toEqual({ error: "Something went wrong on the server. Try again in a moment; if it keeps happening, let an admin know." });
    expect(JSON.stringify(body)).not.toContain("hunter2");

    expect(errorLog).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(errorLog.mock.calls[0]);
    expect(logged).toContain("GET /api/anything");
    expect(logged).toContain("ECONNREFUSED");
    expect(logged).not.toContain("sk-live-123"); // fields hung on an error are not written out
  });

  it("treats a database failure and a thrown non-error the same way", async () => {
    expect((await refused(await thrown(new RepoDatabaseError('duplicate key value violates unique constraint "documents_storage_path_key"', "23505")), 500)).error).not.toContain("duplicate key");
    expect((await thrown("just a string")).status).toBe(500);
    expect((await thrown(null)).status).toBe(500);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("changes must be asked for by the app's own pages", () => {
  const route = () => {
    const work = vi.fn(async () => ({ done: true }));
    return { work, call: handle(work) };
  };

  it.each(["POST", "PUT", "PATCH", "DELETE"])("refuses a %s made by a page on another site", async (method) => {
    const { work, call } = route();
    const body = await refused(await call(request(method, "/api/bills/1/approve", { origin: "https://evil.example" }), undefined), 403);
    expect(body).toEqual({ error: "That request did not come from this app, so it was not carried out. Open the app in your browser and try again.", code: "bad_origin" });
    expect(work).not.toHaveBeenCalled();
  });

  it("refuses an Origin that is not an address at all", async () => {
    const { work, call } = route();
    expect((await call(request("POST", "/api/x", { origin: "null" }), undefined)).status).toBe(403);
    expect((await call(request("POST", "/api/x", { origin: "" }), undefined)).status).toBe(403);
    expect(work).not.toHaveBeenCalled();
  });

  it("is not fooled by an address that merely starts or ends like the app's", async () => {
    for (const origin of ["https://bills.test.evil.example", "https://evil-bills.test", "https://bills.test:8443", "https://evil.example/https://bills.test"]) {
      expect(comesFromThisApp(request("POST", "/api/x", { origin }))).toBe(false);
    }
  });

  it("lets the app's own pages through, and callers that send no Origin", async () => {
    const { work, call } = route();
    expect((await call(request("POST", "/api/x", { origin: SITE }), undefined)).status).toBe(200);
    expect((await call(request("POST", "/api/x", { origin: null }), undefined)).status).toBe(200);
    expect(work).toHaveBeenCalledTimes(2);
  });

  it("knows the app's public name when it sits behind the hosting platform's proxy", () => {
    const behindProxy = new Request("http://localhost:3000/api/x", { method: "POST", headers: { origin: "https://bills.gtchickens.example", "x-forwarded-host": "bills.gtchickens.example" } });
    expect(comesFromThisApp(behindProxy)).toBe(true);
    const elsewhere = new Request("http://localhost:3000/api/x", { method: "POST", headers: { origin: "https://evil.example", "x-forwarded-host": "bills.gtchickens.example" } });
    expect(comesFromThisApp(elsewhere)).toBe(false);
  });

  it("does not hold up a GET, which changes nothing", async () => {
    const { call } = route();
    expect((await call(request("GET", "/api/x", { origin: "https://evil.example" }), undefined)).status).toBe(200);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("readBody", () => {
  const NOT_ACCEPTED = "The app sent something the server could not accept. Refresh the page and try again.";

  it("reads a body in the expected form and drops fields the route does not know", async () => {
    const body = await readBody(request("POST", "/api/x", { body: { version: 2, line_mode: "lines", status: "posted", is_admin: true } }), rederiveBody);
    expect(body).toEqual({ version: 2, line_mode: "lines" });
  });

  it("refuses a body that is not JSON, or is missing", async () => {
    expect(await failure(readBody(request("POST", "/api/x", { raw: "{not json" }), rederiveBody))).toMatchObject({ status: 400, message: NOT_ACCEPTED });
    expect(await failure(readBody(request("POST", "/api/x"), rederiveBody))).toMatchObject({ status: 400 });
    expect(await failure(readBody(request("POST", "/api/x", { raw: "   " }), rederiveBody))).toMatchObject({ status: 400 });
  });

  it("reads no body as an empty one where a route says the body is optional", async () => {
    expect(await readBody(request("POST", "/api/x"), recheckBody, { optional: true })).toEqual({});
    expect(await readBody(request("POST", "/api/x", { body: { give_up: true } }), recheckBody, { optional: true })).toEqual({ give_up: true });
  });

  it("refuses a body far larger than any honest one", async () => {
    const huge = JSON.stringify({ version: 1, line_mode: "lines", padding: "x".repeat(2_100_000) });
    expect(await failure(readBody(request("POST", "/api/x", { raw: huge }), rederiveBody))).toMatchObject({ status: 413, code: "too_large" });
  });

  it("answers 400 through a route, with the detail kept to the log", async () => {
    const route = handle(async (req: Request) => readBody(req, rederiveBody));
    const body = await refused(await route(request("POST", "/api/x", { body: { version: "2", line_mode: "sideways" } }), undefined), 400);
    expect(body).toEqual({ error: NOT_ACCEPTED, code: "invalid" });
    expect(warnLog).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("the shape of each body", () => {
  const line = { position: 0, description: "Whole birds", quantity: null, unit_price: null, amount_ex_cents: 10000, gst_cents: 1000, tax_code: "NCG", target: "account", account_list_id: "A1", item_list_id: null, class_list_id: null };
  /** The sentence a route would answer with for this body: the plain one written for the check that failed, or null for the general one. */
  const sentence = (schema: { safeParse(v: unknown): { success: boolean; error?: { issues: Array<{ message: string }> } } }, value: unknown): string | null | undefined => {
    const result = schema.safeParse(value);
    if (result.success) return undefined;
    return result.error!.issues.map((i) => i.message).find((m) => /^[A-Z].*\.$/.test(m) && !/^(Invalid|Too|Unrecognized|Expected)/.test(m)) ?? null;
  };
  const accepts = (schema: { safeParse(v: unknown): { success: boolean } }, value: unknown) => schema.safeParse(value).success;

  it("a save takes the fields a reviewer may change, and nothing else", () => {
    const parsed = saveBillBody.parse({
      version: 3,
      patch: { memo: "Paid by card", total_cents: 11000, invoice_date: "2026-12-03", due_date: null, acknowledged_warnings: ["reader_note"], status: "posted", approved_by: "me", reckon_txn_id: "X" },
      lines: [{ ...line, id: "line-1", bill_id: "other-bill" }],
      extra: true,
    });
    expect(parsed).toEqual({ version: 3, patch: { memo: "Paid by card", total_cents: 11000, invoice_date: "2026-12-03", due_date: null }, lines: [line] });
  });

  it("money has to be whole cents", () => {
    expect(sentence(saveBillBody, { version: 1, patch: { total_cents: 110.5 } })).toBe("The total must be a whole number of cents. Enter the amount again.");
    expect(sentence(saveBillBody, { version: 1, patch: { gst_cents: 0.1 } })).toBe("The GST must be a whole number of cents. Enter the amount again.");
    expect(sentence(saveBillBody, { version: 1, patch: {}, lines: [{ ...line, amount_ex_cents: 99.99 }] })).toBe("A line's amount must be a whole number of cents. Enter the amount again.");
    expect(sentence(saveBillBody, { version: 1, patch: {}, lines: [{ ...line, gst_cents: 1e20 }] })).toBe("A line's GST must be a whole number of cents. Enter the amount again.");
    expect(accepts(saveBillBody, { version: 1, patch: { total_cents: "11000" } })).toBe(false);
    expect(accepts(saveBillBody, { version: 1, patch: { total_cents: null, subtotal_cents: -500 } })).toBe(true);
  });

  it("text has a length it may not pass", () => {
    expect(sentence(saveBillBody, { version: 1, patch: { memo: "m".repeat(4001) } })).toBe("The memo is too long. Shorten it to 4000 characters or fewer.");
    expect(sentence(saveBillBody, { version: 1, patch: { ref_number: "r".repeat(101) } })).toBe("The Ref No. is too long. Shorten it to 100 characters or fewer.");
    expect(sentence(saveBillBody, { version: 1, patch: {}, lines: [{ ...line, description: "d".repeat(4001) }] })).toBe("A line's description is too long. Shorten it to 4000 characters or fewer.");
    expect(sentence(discardBody, { reason: "r".repeat(501) })).toBe("The reason is too long. Shorten it to 500 characters or fewer.");
    expect(accepts(saveBillBody, { version: 1, patch: { supplier_list_id: "s".repeat(101) } })).toBe(false);
    expect(accepts(saveBillBody, { version: 1, patch: { memo: "m".repeat(4000) } })).toBe(true);
  });

  it("a date has to be a real day, written yyyy-mm-dd", () => {
    const said = "The invoice date is not a date the app can use. Enter it again as day, month and year.";
    expect(sentence(saveBillBody, { version: 1, patch: { invoice_date: "03/12/2026" } })).toBe(said);
    expect(sentence(saveBillBody, { version: 1, patch: { invoice_date: "2026-02-30" } })).toBe(said);
    expect(sentence(saveBillBody, { version: 1, patch: { due_date: "tomorrow" } })).toBe("The due date is not a date the app can use. Enter it again as day, month and year.");
    expect(accepts(saveBillBody, { version: 1, patch: { invoice_date: "2026-12-03", due_date: "" } })).toBe(true);
  });

  it("refuses values outside the lists the app knows", () => {
    expect(accepts(saveBillBody, { version: 1, patch: { doc_type: "refund" } })).toBe(false);
    expect(accepts(saveBillBody, { version: 1, patch: { line_mode: "both" } })).toBe(false);
    expect(accepts(saveBillBody, { version: 1, patch: {}, lines: [{ ...line, target: "customer" }] })).toBe(false);
    expect(accepts(rederiveBody, { version: 1, line_mode: "LINES" })).toBe(false);
    expect(accepts(cronBody, { job: "tick" })).toBe(true);
    expect(accepts(cronBody, { job: "drop tables" })).toBe(false);
    expect(accepts(saveSettingsBody, { amounts_mode: "inclusive" })).toBe(false);
    expect(accepts(saveSupplierSettingsBody, { line_mode: "auto" })).toBe(false);
  });

  it("a save needs the version it was made from, and a patch", () => {
    expect(accepts(saveBillBody, { patch: {} })).toBe(false);
    expect(accepts(saveBillBody, { version: 0, patch: {} })).toBe(false);
    expect(accepts(saveBillBody, { version: 1.5, patch: {} })).toBe(false);
    expect(accepts(saveBillBody, { version: 1 })).toBe(false);
    expect(accepts(saveBillBody, { version: 1, patch: {} })).toBe(true);
  });

  it("a bill has 500 lines at most", () => {
    const lines = Array.from({ length: 501 }, (_, position) => ({ ...line, position }));
    expect(sentence(saveBillBody, { version: 1, patch: {}, lines })).toBe("A bill can have 500 lines at most here. Enter it as a summary instead.");
    expect(accepts(saveBillBody, { version: 1, patch: {}, lines: lines.slice(0, 500) })).toBe(true);
  });

  it("an approval carries the ticks as a list of codes", () => {
    expect(accepts(approveBody, { version: 1, patch: {} })).toBe(false);
    expect(accepts(approveBody, { version: 1, patch: {}, acknowledged: "reader_note" })).toBe(false);
    expect(accepts(approveBody, { version: 1, patch: {}, acknowledged: [1] })).toBe(false);
    expect(approveBody.parse({ version: 1, patch: { acknowledged_warnings: ["x"] }, acknowledged: ["reader_note"] })).toEqual({ version: 1, patch: {}, acknowledged: ["reader_note"] });
  });

  it("an upload is registered by path, name, type and size", () => {
    const ok = { storage_path: "2026/12/3f2b8c1e-9a4d-4c7b-8e21-5d6f7a8b9c0d-a.pdf", file_name: "a.pdf", content_type: "application/pdf", size_bytes: 1200 };
    expect(registerDocumentBody.parse({ ...ok, allow_duplicate: true, uploaded_by: "someone-else" })).toEqual({ ...ok, allow_duplicate: true });
    expect(accepts(registerDocumentBody, { ...ok, size_bytes: 1200.5 })).toBe(false);
    expect(accepts(registerDocumentBody, { ...ok, size_bytes: -1 })).toBe(false);
    expect(accepts(registerDocumentBody, { ...ok, storage_path: "" })).toBe(false);
    expect(accepts(registerDocumentBody, { ...ok, allow_duplicate: "yes" })).toBe(false);
    expect(sentence(registerDocumentBody, { ...ok, file_name: "n".repeat(301) })).toBe("The file name is too long. Shorten it to 300 characters or fewer.");
  });

  it("bills are sent by id: at least one, 200 at most, each once", () => {
    const a = "3f2b8c1e-9a4d-4c7b-8e21-5d6f7a8b9c0d";
    const b = "7b0c5a3e-52d1-4d0e-9a36-0c7f1e2d3a4b";
    expect(postBillsBody.parse({ bill_ids: [a, b, a.toUpperCase()] })).toEqual({ bill_ids: [a, b] });
    expect(sentence(postBillsBody, { bill_ids: [] })).toBe("Choose at least one bill to send.");
    expect(accepts(postBillsBody, { bill_ids: ["1; drop table bills"] })).toBe(false);
    expect(accepts(postBillsBody, { bill_ids: a })).toBe(false);
    expect(sentence(postBillsBody, { bill_ids: Array.from({ length: 201 }, () => a) })).toBe("That is too many bills to send in one go. Send 200 at most, then send the rest.");
  });

  it("settings take a whole number of minutes", () => {
    expect(sentence(saveSettingsBody, { unknown_grace_minutes: 45.5 })).toBe("Enter the waiting time as a whole number of minutes.");
    expect(saveSettingsBody.parse({ unknown_grace_minutes: 45, id: 1, updated_at: "x" })).toEqual({ unknown_grace_minutes: 45 });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("what the address says", () => {
  const url = (query: string) => new URL(`${SITE}/api/bills${query}`);
  const STATUSES = ["needs_review", "approved", "posted"] as const;

  it("reads a list of statuses, once each", () => {
    expect(listParam(url("?status=needs_review,approved"), "status", STATUSES)).toEqual(["needs_review", "approved"]);
    expect(listParam(url("?status=approved&status=approved, posted"), "status", STATUSES)).toEqual(["approved", "posted"]);
    expect(listParam(url(""), "status", STATUSES)).toBeUndefined();
    expect(listParam(url("?status="), "status", STATUSES)).toBeUndefined();
  });

  it("refuses a status the app does not know", async () => {
    expect(() => listParam(url("?status=needs_review,deleted"), "status", STATUSES)).toThrow(ApiFailure);
    const route = handle(async (req: Request) => ({ status: listParam(new URL(req.url), "status", STATUSES) }));
    expect((await refused(await route(request("GET", "/api/bills?status=everything"), undefined), 400)).code).toBe("invalid");
  });

  it("reads a whole number within its limits, and text within its length", () => {
    expect(wholeParam(url("?limit=50"), "limit", 1, 500)).toBe(50);
    expect(wholeParam(url(""), "limit", 1, 500)).toBeUndefined();
    for (const bad of ["0", "501", "-5", "ten", "1.5", "1e3"]) expect(() => wholeParam(url(`?limit=${bad}`), "limit", 1, 500)).toThrow(ApiFailure);
    expect(textParam(url("?search=%20hazeldene%20"), "search", 200)).toBe("hazeldene");
    expect(textParam(url("?search="), "search", 200)).toBeUndefined();
    expect(() => textParam(url(`?search=${"x".repeat(201)}`), "search", 200)).toThrow(ApiFailure);
  });

  it("takes an id only when it could be the id of a row", () => {
    expect(rowId("3F2B8C1E-9A4D-4C7B-8E21-5D6F7A8B9C0D")).toBe("3f2b8c1e-9a4d-4c7b-8e21-5d6f7a8b9c0d");
    for (const bad of ["", "7", "../../etc/passwd", "3f2b8c1e-9a4d-4c7b-8e21-5d6f7a8b9c0d; drop table bills", undefined]) {
      expect(() => rowId(bad, "That bill could not be found. It may have been removed. Refresh the page.")).toThrow(ApiFailure);
    }
    try {
      rowId("nope");
    } catch (e) {
      expect(e).toMatchObject({ status: 404, code: "not_found" });
    }
  });
});
