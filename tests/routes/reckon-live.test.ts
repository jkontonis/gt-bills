/**
 * The routes with the real modules underneath them, talking over real HTTP to the mock of Reckon on this machine with
 * the fake company file behind it: an admin connects through Reckon's sign-in, picks the company file and copies the
 * lists; a bill is read, checked, approved and sent; a send whose answer is lost is settled by the recheck route.
 * Only three things are stand-ins: who is signed in, the database (the in-memory Repo) and the AI reader.
 * Nothing here leaves this machine.
 */
import { randomUUID } from "node:crypto";
import { get } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  who: { staff: null, email: null } as { staff: unknown; email: string | null },
  ctx: null as unknown as import("@/lib/app/ctx").Ctx,
  store: null as unknown as import("../service/helpers").MemoryStore,
  reader: null as unknown as import("../service/helpers").FakeReader,
}));

vi.mock("@/lib/supabase/server", () => ({
  currentStaff: async () => h.who,
  supabaseAdmin: () => {
    throw new Error("there is no database in this test");
  },
  supabaseServer: async () => {
    throw new Error("there is no database in this test");
  },
}));
vi.mock("@/lib/app/ctx", () => ({ serverCtx: () => h.ctx }));
vi.mock("@/lib/intake", async (original) => {
  const real = await original<typeof import("@/lib/intake")>();
  return {
    ...real,
    supabaseDocStore: () => h.store,
    readDocumentIntoBills: (ctx: Parameters<typeof real.readDocumentIntoBills>[0], store: Parameters<typeof real.readDocumentIntoBills>[1], id: string, staffId: string) =>
      real.readDocumentIntoBills(ctx, store, id, staffId, { read: h.reader.read }),
  };
});

import { POST as approveRoute } from "@/app/api/bills/[id]/approve/route";
import { POST as recheckRoute } from "@/app/api/bills/[id]/recheck/route";
import { GET as getBillRoute, PUT as putBillRoute } from "@/app/api/bills/[id]/route";
import { POST as cronRoute } from "@/app/api/cron/route";
import { POST as readRoute } from "@/app/api/documents/[id]/read/route";
import { POST as registerRoute } from "@/app/api/documents/route";
import { GET as callbackRoute } from "@/app/api/reckon/callback/route";
import { GET as connectRoute } from "@/app/api/reckon/connect/route";
import { PUT as connectionRoute } from "@/app/api/reckon/connection/route";
import { POST as disconnectRoute } from "@/app/api/reckon/disconnect/route";
import { GET as filesRoute } from "@/app/api/reckon/files/route";
import { GET as logRoute } from "@/app/api/reckon/log/route";
import { connectNoticeText } from "@/app/api/reckon/connectNotices";
import { OAUTH_COOKIE } from "@/app/api/reckon/oauthCookie";
import { POST as postRoute } from "@/app/api/reckon/post/route";
import { GET as statusRoute } from "@/app/api/reckon/status/route";
import { POST as suppliersRoute } from "@/app/api/reckon/suppliers/route";
import { POST as syncRoute } from "@/app/api/reckon/sync/route";
import { POST as testRoute } from "@/app/api/reckon/test/route";
import { POST as tickRoute } from "@/app/api/reckon/tick/route";
import { PUT as putSupplierRoute } from "@/app/api/suppliers/[listId]/route";
import type {
  BillDetail,
  CompanyFilesResponse,
  CreateSupplierResponse,
  PostBillsResponse,
  ReadDocumentResponse,
  ReckonLogResponse,
  ReckonStatusResponse,
  RegisterDocumentResponse,
  SaveBillResponse,
  SyncResponse,
  TestConnectionResponse,
  TickResponse,
} from "@/lib/api/types";
import { sendOnce } from "@/lib/reckon/client";
import { FakeCompanyFile } from "@/lib/reckon/mock/company";
import { startMockReckon, type MockReckon } from "@/lib/reckon/mock/server";
import { createMemoryRepo, memoryStaff, type MemoryRepo } from "@/lib/repo/memory";
import type { Staff } from "@/lib/types";
import { BUSINESS, NOW, bytes, exLine, fakeReader, invoice, memoryStore } from "../service/helpers";
import { SITE, params, read, refused, request, signedInAs } from "./helpers";

const MALLEE = "Mallee Transport & Logistics";
const FREIGHT_IN = "Freight:Inbound";
const CRON_SECRET = "a-long-secret-only-the-scheduled-jobs-know";

let mock: MockReckon;
let company: FakeCompanyFile;
let repo: MemoryRepo;
let staff: Staff;
let admin: Staff;
let fileNumber = 0;
/** When set, Reckon enters the next bill it is sent and the answer is lost on the way back. */
let loseAnswerToNextBill = false;
/** When set, the next bill sent never reaches Reckon: a gateway in between gives up, and the app cannot tell. */
let nextBillNeverArrives = false;

beforeEach(async () => {
  loseAnswerToNextBill = false;
  nextBillNeverArrives = false;
  vi.stubEnv("SECRETS_KEY", Buffer.alloc(32, 7).toString("base64"));
  vi.stubEnv("CRON_SECRET", CRON_SECRET);
  let now = NOW.getTime();
  const clock = () => new Date((now += 1000)); // every look at the clock is a second later, so rows made in turn sort in turn
  company = new FakeCompanyFile({}, { now: clock });
  mock = await startMockReckon({ process: (qbxml) => company.process(qbxml), redirectUris: [`${SITE}/api/reckon/callback`] });
  repo = createMemoryRepo({ now: clock });
  staff = memoryStaff("Mary Office");
  admin = memoryStaff("John Owner", { role: "admin" });
  repo._state.staff.push(staff, admin);
  h.ctx = {
    repo,
    now: clock,
    env: {
      RECKON_API_BASE: mock.apiBase,
      RECKON_IDENTITY_BASE: mock.identityBase,
      RECKON_CLIENT_ID: mock.config.clientId,
      RECKON_CLIENT_SECRET: mock.config.clientSecret,
      RECKON_REDIRECT_URI: mock.config.redirectUri,
      RECKON_SUBSCRIPTION_KEY: mock.config.subscriptionKey,
      BUSINESS_NAME: BUSINESS,
    },
    // the app's own send-once sender, with a hook so a test can lose the answer to one particular request
    fetchImpl: (input, init) => {
      if (loseAnswerToNextBill && typeof init?.body === "string" && init.body.includes("BillAddRq")) {
        loseAnswerToNextBill = false;
        mock.setBehaviour({ dropResponse: true });
      }
      if (nextBillNeverArrives && typeof init?.body === "string" && init.body.includes("BillAddRq")) {
        nextBillNeverArrives = false;
        mock.setBehaviour({ forceStatus: 504 });
      }
      return sendOnce(input, init);
    },
    newId: () => randomUUID(),
  };
  h.store = memoryStore();
  h.reader = fakeReader([]);
  h.who = signedInAs(admin);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  await mock.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** Where the mock of Reckon's sign-in page sends the browser (it approves straight away, as if "Allow" was clicked). */
const reckonSendsBrowserTo = (url: string) =>
  new Promise<URL>((resolve, reject) => {
    get(url, (res) => {
      res.resume();
      if (res.statusCode !== 302 || !res.headers.location) reject(new Error(`the mock's sign-in page answered ${res.statusCode}`));
      else resolve(new URL(res.headers.location));
    }).on("error", reject);
  });

/** The first half of a sign-in: the app sends the browser to Reckon, and Reckon sends it back. */
async function startSignIn(): Promise<{ cookie: string; back: URL }> {
  const begun = await connectRoute(request("GET", "/api/reckon/connect"));
  expect(begun.status).toBe(302);
  const cookie = begun.headers.getSetCookie().find((c) => c.startsWith(`${OAUTH_COOKIE}=`))!.split(";")[0];
  const back = await reckonSendsBrowserTo(begun.headers.get("location")!);
  expect(back.origin + back.pathname).toBe(`${SITE}/api/reckon/callback`);
  return { cookie, back };
}

const finishSignIn = (search: string, cookie: string) => callbackRoute(request("GET", `/api/reckon/callback${search}`, { headers: { cookie } }));
const tokenSwaps = () => mock.calls.filter((c) => c.method === "POST" && c.path.toLowerCase() === "/connect/token").length;
const sendsToReckon = () => mock.calls.filter((c) => c.method === "POST" && c.path.toLowerCase() === "/rah/v4").length;

/** Everything an admin does in Settings before the first bill can be sent, through the routes. */
async function connectAndCopyLists(): Promise<SyncResponse> {
  const { cookie, back } = await startSignIn();
  const done = await finishSignIn(back.search, cookie);
  expect(done.headers.get("location")).toBe(`${SITE}/settings?reckon=connected`);
  const saved = await connectionRoute(
    request("PUT", "/api/reckon/connection", { body: { file_path: mock.file.filePath, file_username: mock.file.username, file_password: mock.file.password } }),
  );
  expect(saved.status).toBe(204);
  const synced = await syncRoute(request("POST", "/api/reckon/sync"));
  expect(synced.status).toBe(200);
  return read<SyncResponse>(synced);
}

/** Mallee's freight invoice for $110.00, read from an uploaded file and approved, all through the routes. */
async function approvedFreightBill(invoiceNumber: string): Promise<string> {
  const refData = await repo.getRefData();
  const mallee = refData.suppliers.find((s) => s.name === MALLEE)!;
  const freight = refData.accounts.find((a) => a.full_name === FREIGHT_IN)!;
  const coded = await putSupplierRoute(request("PUT", `/api/suppliers/${mallee.list_id}`, { body: { default_account_list_id: freight.list_id } }), params({ listId: mallee.list_id }));
  expect(coded.status).toBe(200);

  const content = bytes(`%PDF-1.4 ${invoiceNumber} ${++fileNumber}`);
  const path = h.store.put(content, `${invoiceNumber}.pdf`);
  const registered = await registerRoute(request("POST", "/api/documents", { body: { storage_path: path, file_name: `${invoiceNumber}.pdf`, content_type: "application/pdf", size_bytes: content.length } }));
  expect(registered.status).toBe(201);
  const { document } = await read<RegisterDocumentResponse>(registered);

  h.reader = fakeReader([
    invoice({
      supplier_name: `${MALLEE} Pty Ltd`,
      supplier_abn: null,
      bill_to_name: BUSINESS,
      invoice_number: invoiceNumber,
      subtotal_ex_gst: 100,
      gst_total: 10,
      total_inc_gst: 110,
      lines: [exLine({ description: "Freight, Mildura to Flemington", amount: 100, amount_includes_gst: false, gst_treatment: "taxable" })],
    }),
  ]);
  const wasRead = await readRoute(request("POST", `/api/documents/${document.id}/read`), params({ id: document.id }));
  expect(wasRead.status).toBe(200);
  const [id] = (await read<ReadDocumentResponse>(wasRead)).bill_ids;

  const detail = await read<BillDetail>(await getBillRoute(request("GET", `/api/bills/${id}`), params({ id })));
  expect(detail.bill.supplier_list_id).toBe(mallee.list_id);
  expect(detail.issues.filter((i) => i.level === "error")).toEqual([]);
  // (the screen ticks a warning by its key: the warning as it was shown, not the name of its kind)
  const acknowledged = detail.issues.filter((i) => i.level === "warning").map((i) => i.key ?? i.code);
  const approved = await approveRoute(request("POST", `/api/bills/${id}/approve`, { body: { version: detail.bill.version, patch: {}, acknowledged } }), params({ id }));
  expect(approved.status).toBe(200);
  expect((await read<SaveBillResponse>(approved)).bill.status).toBe("approved");
  return id;
}

const post = (ids: string[]) => postRoute(request("POST", "/api/reckon/post", { body: { bill_ids: ids } }));
const billStatus = async (id: string) => (await repo.getBill(id))!.status;

// ---------------------------------------------------------------------------------------------------------------------
describe("connecting to Reckon through the routes", () => {
  it("signs in at Reckon, stores the sign-in encrypted, and reports the app as connected", async () => {
    const before = await read<ReckonStatusResponse>(await statusRoute(request("GET", "/api/reckon/status")));
    expect(before).toMatchObject({ configured: true, missing_env: [], connected: false, has_file_password: false });

    const { cookie, back } = await startSignIn();
    expect(back.searchParams.get("code")).toBeTruthy();
    const done = await finishSignIn(back.search, cookie);
    expect(done.headers.get("location")).toBe(`${SITE}/settings?reckon=connected`);
    expect(tokenSwaps()).toBe(1);

    const conn = await repo.getConnection();
    expect(conn.connected_by).toBe(admin.id);
    expect(conn.refresh_token_enc).toBeTruthy();
    expect(conn.access_token_enc).toBeTruthy();
    const after = await read<ReckonStatusResponse>(await statusRoute(request("GET", "/api/reckon/status")));
    expect(after.connected).toBe(true);
    expect(JSON.stringify(after)).not.toContain(conn.refresh_token_enc!);
  });

  it("does not swap Reckon's code for tokens when the state is not the one this browser was given", async () => {
    const { cookie, back } = await startSignIn();
    const forged = new URL(back);
    forged.searchParams.set("state", "state-from-someone-else");
    const refusedSignIn = await finishSignIn(forged.search, cookie);
    expect(connectNoticeText(new URL(refusedSignIn.headers.get("location")!).searchParams.get("reckon_error"))).toMatch(/did not match the sign-in this browser started/);

    // a cookie from one sign-in does not let another sign-in's answer through either
    const second = await startSignIn();
    const crossed = await finishSignIn(second.back.search, cookie);
    expect(connectNoticeText(new URL(crossed.headers.get("location")!).searchParams.get("reckon_error"))).toMatch(/did not match/);

    expect(tokenSwaps()).toBe(0);
    expect((await repo.getConnection()).refresh_token_enc).toBeNull();
  });

  it("says so in a sentence when Reckon will not accept the code a second time", async () => {
    const { cookie, back } = await startSignIn();
    await finishSignIn(back.search, cookie);
    await disconnectRoute(request("POST", "/api/reckon/disconnect"));
    const again = await finishSignIn(back.search, cookie); // the browser's Back button, or a replayed link
    const sentence = connectNoticeText(new URL(again.headers.get("location")!).searchParams.get("reckon_error"));
    expect(sentence).toMatch(/^[A-Z][\s\S]*\.$/);
    expect(sentence).not.toMatch(/invalid_grant|\b400\b/);
    expect((await repo.getConnection()).refresh_token_enc).toBeNull();
  });

  it("lists the company files, saves the one chosen, proves the details work and copies the lists", async () => {
    const { cookie, back } = await startSignIn();
    await finishSignIn(back.search, cookie);

    const files = await read<CompanyFilesResponse>(await filesRoute(request("GET", "/api/reckon/files")));
    expect(files.files.length).toBeGreaterThan(0);
    for (const file of files.files) expect(file).toEqual({ name: expect.any(String), path: expect.any(String) });

    // nothing can be asked of the company file until its details are in: both say so in the answer itself
    const tooSoon = await testRoute(request("POST", "/api/reckon/test"));
    expect(tooSoon.status).toBe(200);
    expect(await read<TestConnectionResponse>(tooSoon)).toMatchObject({ ok: false, company_name: null, message: expect.stringMatching(/company file details have not all been entered/) });
    const notYet = await syncRoute(request("POST", "/api/reckon/sync"));
    expect(notYet.status).toBe(200);
    expect(await read<SyncResponse>(notYet)).toMatchObject({ ok: false, pending: false, counts: null, message: expect.stringMatching(/company file details have not all been entered/) });
    expect(sendsToReckon()).toBe(0);

    const bad = await refused(await connectionRoute(request("PUT", "/api/reckon/connection", { body: { file_path: "Books", file_username: mock.file.username, file_password: mock.file.password } })), 400);
    expect(bad.code).toBe("invalid_input");
    expect(bad.error).toMatch(/\.QBW/);

    const saved = await connectionRoute(
      request("PUT", "/api/reckon/connection", { body: { file_path: mock.file.filePath, file_username: mock.file.username, file_password: mock.file.password } }),
    );
    expect(saved.status).toBe(204);
    const conn = await repo.getConnection();
    expect(conn.file_password_enc).toBeTruthy();
    expect(conn.file_password_enc).not.toContain(mock.file.password);

    const tested = await read<TestConnectionResponse>(await testRoute(request("POST", "/api/reckon/test")));
    expect(tested.ok).toBe(true);
    expect(tested.company_name).toBeTruthy();

    h.who = signedInAs(staff); // refreshing the lists is open to whoever is checking bills
    const synced = await read<SyncResponse>(await syncRoute(request("POST", "/api/reckon/sync")));
    expect(synced).toMatchObject({ ok: true, pending: false });
    const lists = await repo.getRefData({ includeInactive: true });
    expect(synced.counts).toEqual({ suppliers: lists.suppliers.length, accounts: lists.accounts.length, taxCodes: lists.taxCodes.length, items: lists.items.length, classes: lists.classes.length });
    expect(lists.suppliers.map((s) => s.name)).toContain(MALLEE);
    expect(lists.suppliers.length).toBe(company.vendors.length);

    const status = await read<ReckonStatusResponse>(await statusRoute(request("GET", "/api/reckon/status")));
    expect(status).toMatchObject({ connected: true, has_file_password: true, file_username: null, sync_in_progress: false });
    expect(status.last_sync_at).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("sending a bill through the routes", () => {
  it("reads, approves and sends a bill, and Reckon holds it exactly once", async () => {
    await connectAndCopyLists();
    h.who = signedInAs(staff);
    const id = await approvedFreightBill("MT-7781");

    const response = await post([id]);
    expect(response.status).toBe(200);
    const { results } = await read<PostBillsResponse>(response);
    expect(results).toEqual([{ bill_id: id, status: "posted", message: null, check_in_reckon: null }]);

    expect(company.bills).toHaveLength(1);
    const detail = await read<BillDetail>(await getBillRoute(request("GET", `/api/bills/${id}`), params({ id })));
    expect(detail.bill.status).toBe("posted");
    expect(detail.bill.reckon_txn_id).toBe(company.bills[0].txnId);
    expect(detail.attempts).toHaveLength(1);

    // asking again sends nothing more
    const again = await read<PostBillsResponse>(await post([id]));
    expect(again.results[0].status).toBe("posted");
    expect(company.bills).toHaveLength(1);

    const ticked = await read<TickResponse>(await tickRoute(request("POST", "/api/reckon/tick")));
    expect(ticked).toEqual({ changed: 0, in_flight: 0 });
  });

  it("settles a send whose answer never arrived with the recheck route, without sending it twice", async () => {
    await connectAndCopyLists();
    h.who = signedInAs(staff);
    const id = await approvedFreightBill("MT-7782");

    loseAnswerToNextBill = true; // Reckon enters the bill, and the answer is lost on the way back
    const { results } = await read<PostBillsResponse>(await post([id]));
    expect(results[0].bill_id).toBe(id);
    expect(results[0].status).toBe("post_unknown");
    expect(results[0].message).toMatch(/[.]$/);
    expect(company.bills).toHaveLength(1);
    expect(await billStatus(id)).toBe("post_unknown");

    // not sent again while nobody knows what happened to it
    const sentSoFar = sendsToReckon();
    const held = await read<PostBillsResponse>(await post([id]));
    expect(held.results[0].status).toBe("post_unknown");
    expect(company.bills).toHaveLength(1);

    // giving up is an admin's call
    expect((await refused(await recheckRoute(request("POST", `/api/bills/${id}/recheck`, { body: { give_up: true } }), params({ id })), 403)).code).toBe("admin_only");
    expect(await billStatus(id)).toBe("post_unknown");

    const rechecked = await recheckRoute(request("POST", `/api/bills/${id}/recheck`), params({ id }));
    expect(rechecked.status).toBe(200);
    const answer = await read<SaveBillResponse>(rechecked);
    expect(answer.bill.status).toBe("posted");
    expect(answer.bill.reckon_txn_id).toBe(company.bills[0].txnId);
    expect(Array.isArray(answer.issues)).toBe(true);
    expect(company.bills).toHaveLength(1);
    expect(sendsToReckon()).toBeGreaterThan(sentSoFar); // the recheck asked Reckon; it did not send the bill again
  });

  it("does not send a bill that was changed after Reckon refused it, until someone approves it as it now stands", async () => {
    await connectAndCopyLists();
    h.who = signedInAs(staff);
    const id = await approvedFreightBill("MT-7784");

    // Reckon no longer has the account the bill is coded to, so it refuses the bill
    const accounts = (company as unknown as { accountList: Array<{ fullName: string }> }).accountList;
    const at = accounts.findIndex((a) => a.fullName === FREIGHT_IN);
    expect(at).toBeGreaterThanOrEqual(0);
    const [gone] = accounts.splice(at, 1);
    const first = await read<PostBillsResponse>(await post([id]));
    expect(first.results[0]).toMatchObject({ bill_id: id, status: "post_failed" });
    expect(company.bills).toHaveLength(0);
    accounts.splice(at, 0, gone); // the account is back: from here on only the app's own rule stands in the way

    // Someone opens the bill Reckon did not take, makes it nine times the money, and presses Save (not Approve).
    const failed = await read<BillDetail>(await getBillRoute(request("GET", `/api/bills/${id}`), params({ id })));
    expect(failed.bill.status).toBe("post_failed");
    const [line] = failed.bill.lines;
    const bigger = {
      version: failed.bill.version,
      patch: { subtotal_cents: 90000, gst_cents: 9000, total_cents: 99000 },
      lines: [
        {
          position: line.position,
          description: line.description,
          quantity: line.quantity,
          unit_price: line.unit_price,
          amount_ex_cents: 90000,
          gst_cents: 9000,
          tax_code: line.tax_code,
          target: line.target,
          account_list_id: line.account_list_id,
          item_list_id: line.item_list_id,
          class_list_id: line.class_list_id,
        },
      ],
    };
    const saved = await putBillRoute(request("PUT", `/api/bills/${id}`, { body: bigger }), params({ id }));
    expect(saved.status).toBe(200);
    const afterSave = await read<SaveBillResponse>(saved);
    expect(afterSave.bill).toMatchObject({ status: "needs_review", approved_by: null, approved_at: null, total_cents: 99000 });
    // the answer says what the save did to the bill, so the screen can tell the person in plain words
    expect(afterSave.back_to_check_from).toBe("post_failed");

    // "Send again", from a screen that still lists it as not sent: nothing goes, and Reckon is not even asked
    const sentSoFar = sendsToReckon();
    const again = await post([id]);
    expect(again.status).toBe(200);
    const { results } = await read<PostBillsResponse>(again);
    expect(results[0]).toMatchObject({ bill_id: id, status: "needs_review", message: "This bill has not been approved yet, so it was not sent." });
    expect(company.bills).toHaveLength(0);
    expect(sendsToReckon()).toBe(sentSoFar);
    expect(await billStatus(id)).toBe("needs_review");

    // A person approves it as it now stands (each warning ticked as it is now shown), and then it goes, once.
    const detail = await read<BillDetail>(await getBillRoute(request("GET", `/api/bills/${id}`), params({ id })));
    expect(detail.issues.filter((i) => i.level === "error")).toEqual([]);
    const acknowledged = detail.issues.filter((i) => i.level === "warning").map((i) => i.key ?? i.code);
    const approved = await approveRoute(request("POST", `/api/bills/${id}/approve`, { body: { version: detail.bill.version, patch: {}, acknowledged } }), params({ id }));
    expect(approved.status).toBe(200);
    const sent = await read<PostBillsResponse>(await post([id]));
    expect(sent.results[0]).toMatchObject({ bill_id: id, status: "posted" });
    expect(company.bills).toHaveLength(1);
    expect(company.bills[0].total).toBe(99000);
  });

  it("an 'Approve again' that is turned down leaves the changed bill to be checked, and 'Send again' then sends nothing", async () => {
    await connectAndCopyLists();
    h.who = signedInAs(staff);
    const id = await approvedFreightBill("MT-7790");

    // Reckon refuses the bill (the account it is coded to has gone from Reckon), then the account comes back
    const accounts = (company as unknown as { accountList: Array<{ fullName: string }> }).accountList;
    const at = accounts.findIndex((a) => a.fullName === FREIGHT_IN);
    const [gone] = accounts.splice(at, 1);
    expect((await read<PostBillsResponse>(await post([id]))).results[0]).toMatchObject({ bill_id: id, status: "post_failed" });
    accounts.splice(at, 0, gone);

    // Someone opens it, makes it nine times the money, takes the account off the line, and presses Approve again.
    // The approval is turned down (a line with no account), but the changes were saved on the way.
    const failed = await read<BillDetail>(await getBillRoute(request("GET", `/api/bills/${id}`), params({ id })));
    expect(failed.bill).toMatchObject({ status: "post_failed", total_cents: 11000 });
    const [line] = failed.bill.lines;
    const body = {
      version: failed.bill.version,
      patch: { subtotal_cents: 90000, gst_cents: 9000, total_cents: 99000 },
      lines: [
        {
          position: line.position,
          description: line.description,
          quantity: line.quantity,
          unit_price: line.unit_price,
          amount_ex_cents: 90000,
          gst_cents: 9000,
          tax_code: line.tax_code,
          target: line.target,
          account_list_id: null,
          item_list_id: line.item_list_id,
          class_list_id: line.class_list_id,
        },
      ],
      acknowledged: [],
    };
    const turnedDown = await refused(await approveRoute(request("POST", `/api/bills/${id}/approve`, { body }), params({ id })), 422);
    expect(turnedDown.code).toBe("not_approvable");
    // the answer carries the bill as it now stands: changed, back to be checked, and with nobody's approval on it
    expect(turnedDown.bill).toMatchObject({ status: "needs_review", total_cents: 99000, approved_by: null, approved_at: null, approved_version: null });
    expect(await billStatus(id)).toBe("needs_review");

    // a colleague's "Send again" (or "Send all again"), from a list that still shows it as not sent: nothing goes
    const sentSoFar = sendsToReckon();
    const { results } = await read<PostBillsResponse>(await post([id]));
    expect(results[0]).toMatchObject({ bill_id: id, status: "needs_review", message: "This bill has not been approved yet, so it was not sent." });
    expect(company.bills).toHaveLength(0);
    expect(sendsToReckon()).toBe(sentSoFar);
    // and the history says why it is back in the list
    const events = await repo.listEvents(id);
    expect(events.map((e) => e.detail ?? "").join(" | ")).toMatch(/was not approved again as it now stands, so it is back in the list to be checked/);
  });

  it("does not send an approved bill that was changed and saved before it was sent", async () => {
    await connectAndCopyLists();
    h.who = signedInAs(staff);
    const id = await approvedFreightBill("MT-7785");

    const approved = await read<BillDetail>(await getBillRoute(request("GET", `/api/bills/${id}`), params({ id })));
    const saved = await putBillRoute(request("PUT", `/api/bills/${id}`, { body: { version: approved.bill.version, patch: { memo: "Hold until the driver's docket turns up" } } }), params({ id }));
    expect(saved.status).toBe(200);
    const afterSave = await read<SaveBillResponse>(saved);
    expect(afterSave.bill).toMatchObject({ status: "needs_review", approved_by: null, approved_at: null });
    // the screen is told the bill had been approved and is now back to be checked, whatever it believed before
    expect(afterSave.back_to_check_from).toBe("approved");
    // a further save of the same bill, now simply waiting to be checked, says nothing of the kind
    const second = await putBillRoute(request("PUT", `/api/bills/${id}`, { body: { version: afterSave.bill.version, patch: { memo: "Docket found" } } }), params({ id }));
    expect(await read<SaveBillResponse>(second)).not.toHaveProperty("back_to_check_from");

    const sentSoFar = sendsToReckon();
    const { results } = await read<PostBillsResponse>(await post([id]));
    expect(results[0]).toMatchObject({ bill_id: id, status: "needs_review", message: "This bill has not been approved yet, so it was not sent." });
    expect(company.bills).toHaveLength(0);
    expect(sendsToReckon()).toBe(sentSoFar);
  });

  it("settles an unconfirmed bill that has no send left open, from the recheck route and from the housekeeping", async () => {
    await connectAndCopyLists();
    h.who = signedInAs(staff);

    // the state an interrupted settle could leave behind: the bill still "Checking with Reckon", its send already closed
    const orphan = async (invoiceNumber: string) => {
      const id = await approvedFreightBill(invoiceNumber);
      loseAnswerToNextBill = true;
      expect((await read<PostBillsResponse>(await post([id]))).results[0].status).toBe("post_unknown");
      for (const attempt of await repo.listAttempts(id)) {
        await repo.updateAttempt(attempt.id, { outcome: "failed", status_message: "Not found in Reckon after the waiting period.", resolved_at: h.ctx.now().toISOString() });
      }
      expect(await billStatus(id)).toBe("post_unknown");
      return id;
    };

    const first = await orphan("MT-7786");
    const rechecked = await recheckRoute(request("POST", `/api/bills/${first}/recheck`), params({ id: first }));
    expect(rechecked.status).toBe(200);
    const answer = await read<SaveBillResponse>(rechecked);
    expect(answer.bill.status).toBe("posted");
    expect(answer.bill.reckon_txn_id).toBe(company.bills[0].txnId);

    const second = await orphan("MT-7787");
    const ticked = await read<TickResponse>(await tickRoute(request("POST", "/api/reckon/tick")));
    expect(ticked).toEqual({ changed: 1, in_flight: 0 });
    expect(await billStatus(second)).toBe("posted");
    expect(company.bills).toHaveLength(2); // each is in Reckon once: nothing was sent a second time
  });

  it("gives an admin a way out when Reckon answers every lookup with an error, and that way out still looks in Reckon first", async () => {
    await connectAndCopyLists();
    h.who = signedInAs(staff);
    const id = await approvedFreightBill("MT-7788");
    loseAnswerToNextBill = true; // Reckon enters the bill, and the answer is lost on the way back
    expect((await read<PostBillsResponse>(await post([id]))).results[0].status).toBe("post_unknown");
    expect(company.bills).toHaveLength(1);

    // the supplier's record is merged into another in Reckon: every lookup by supplier and Ref No. is now an error
    const bill = (await repo.getBill(id))!;
    const vendors = (company as unknown as { vendorList: Array<{ listId: string }> }).vendorList;
    vendors.splice(vendors.findIndex((v) => v.listId === bill.supplier_list_id), 1);

    // "Check with Reckon again" changes nothing, and says what can be done
    const stuck = await recheckRoute(request("POST", `/api/bills/${id}/recheck`), params({ id }));
    expect(stuck.status).toBeGreaterThanOrEqual(400);
    const said = await read<{ error: string }>(stuck);
    expect(said.error).toMatch(/nothing was changed/);
    expect(said.error).toMatch(/an admin can use Mark as not sent/);
    expect(await billStatus(id)).toBe("post_unknown");

    // staff cannot take the way out; an admin can, and it asks Reckon by the Ref No. alone before it concedes anything
    expect((await refused(await recheckRoute(request("POST", `/api/bills/${id}/recheck`, { body: { give_up: true } }), params({ id })), 403)).code).toBe("admin_only");
    h.who = signedInAs(admin);
    const settled = await recheckRoute(request("POST", `/api/bills/${id}/recheck`, { body: { give_up: true } }), params({ id }));
    expect(settled.status).toBe(200);
    const answer = await read<SaveBillResponse>(settled);
    // Reckon does hold the bill, so "Mark as not sent" did not write it off: it is recorded as sent, and is not sent twice
    expect(answer.bill.status).toBe("posted");
    expect(answer.bill.reckon_txn_id).toBe(company.bills[0].txnId);
    expect(company.bills).toHaveLength(1);
  });

  it("an admin's way out writes the bill off only when Reckon, asked by Ref No. alone, has nothing of ours, and says what it looked for", async () => {
    await connectAndCopyLists();
    h.who = signedInAs(staff);
    const id = await approvedFreightBill("MT-7791");
    nextBillNeverArrives = true; // the request is lost before Reckon sees it; the app cannot tell
    expect((await read<PostBillsResponse>(await post([id]))).results[0].status).toBe("post_unknown");
    expect(company.bills).toHaveLength(0);

    // the supplier's record goes from Reckon: every lookup by supplier and Ref No. is now an error
    const bill = (await repo.getBill(id))!;
    const vendors = (company as unknown as { vendorList: Array<{ listId: string }> }).vendorList;
    vendors.splice(vendors.findIndex((v) => v.listId === bill.supplier_list_id), 1);

    // staff may look ("Check with Reckon again": nothing changes), but may not let go
    expect((await recheckRoute(request("POST", `/api/bills/${id}/recheck`), params({ id }))).status).toBeGreaterThanOrEqual(400);
    expect((await refused(await recheckRoute(request("POST", `/api/bills/${id}/recheck`, { body: { give_up: true } }), params({ id })), 403)).code).toBe("admin_only");
    expect(await billStatus(id)).toBe("post_unknown");

    // an admin lets go: Reckon is asked by the Ref No. alone, has nothing from this app, and the bill is written off
    h.who = signedInAs(admin);
    const sentSoFar = sendsToReckon();
    const settled = await recheckRoute(request("POST", `/api/bills/${id}/recheck`, { body: { give_up: true } }), params({ id }));
    expect(settled.status).toBe(200);
    const answer = await read<SaveBillResponse>(settled);
    expect(answer.bill.status).toBe("post_failed");
    expect(sendsToReckon()).toBe(sentSoFar + 2); // the lookup by supplier and Ref No., then the one by Ref No. alone
    // the reason on the bill says what was looked for, what was found, and what to do next
    expect(answer.bill.post_error).toMatch(/Reckon could not look up this supplier, so it was asked by Ref No\. alone/);
    expect(answer.bill.post_error).toMatch(/nothing there with Ref No\. MT-7791 came from this app/);
    expect(answer.bill.post_error).toMatch(/choose the supplier again, then approve it and send it again/);
    expect((await repo.listAttempts(id)).map((a) => a.outcome)).toEqual(["failed"]);
    expect(company.bills).toHaveLength(0);

    // "Send again" as it stands does not go on a guess either: Reckon cannot check this supplier for a bill it already has
    h.who = signedInAs(staff);
    const again = await read<PostBillsResponse>(await post([id]));
    expect(again.results[0]).toMatchObject({ bill_id: id, status: "post_failed" });
    expect(again.results[0].message).toMatch(/could not look up this supplier's existing bills, so the bill was not sent/);
    expect(company.bills).toHaveLength(0);
  });

  it("adds a supplier to Reckon and to the app's list, and keeps secrets out of the log an admin can read", async () => {
    await connectAndCopyLists();
    h.who = signedInAs(staff);
    const added = await suppliersRoute(request("POST", "/api/reckon/suppliers", { body: { name: "Flemington Ice Works" } }));
    expect(added.status).toBe(201);
    const { supplier } = await read<CreateSupplierResponse>(added);
    expect(supplier.name).toBe("Flemington Ice Works");
    expect(company.vendors.map((v) => v.name)).toContain("Flemington Ice Works");
    expect((await repo.getSupplier(supplier.list_id))?.name).toBe("Flemington Ice Works");
    expect(repo._state.events.some((e) => e.type === "supplier_created" && e.actor_id === staff.id)).toBe(true);

    const twice = await refused(await suppliersRoute(request("POST", "/api/reckon/suppliers", { body: { name: "Flemington Ice Works" } })), 400);
    expect(twice.code).toBe("invalid_input");
    expect(twice.error).toMatch(/already a supplier called Flemington Ice Works/);
    expect(company.vendors.filter((v) => v.name === "Flemington Ice Works")).toHaveLength(1);

    expect((await refused(await logRoute(request("GET", "/api/reckon/log")), 403)).code).toBe("admin_only");
    h.who = signedInAs(admin);
    const log = await read<ReckonLogResponse>(await logRoute(request("GET", "/api/reckon/log")));
    expect(log.entries.length).toBeGreaterThan(0);
    const conn = await repo.getConnection();
    const text = JSON.stringify(log);
    for (const secret of [mock.file.password, mock.config.clientSecret, mock.config.subscriptionKey, conn.access_token_enc!, conn.refresh_token_enc!]) {
      expect(text).not.toContain(secret);
    }
  });

  it("refuses to send once the app is disconnected, and the scheduled job's door still answers", async () => {
    await connectAndCopyLists();
    const id = await approvedFreightBill("MT-7783");
    expect((await disconnectRoute(request("POST", "/api/reckon/disconnect"))).status).toBe(204);

    const body = await refused(await post([id]), 409);
    expect(body.code).toBe("not_connected");
    expect(await billStatus(id)).toBe("approved");
    expect(company.bills).toHaveLength(0);

    const job = (name: string) => cronRoute(request("POST", "/api/cron", { body: { job: name }, origin: null, headers: { authorization: `Bearer ${CRON_SECRET}` } }));
    const ticked = await job("tick");
    expect(ticked.status).toBe(200);
    expect(await read(ticked)).toEqual({ job: "tick", tick: { changed: 0, in_flight: 0 } });
    // the morning copy of the lists says why it could not run, in the answer the job's log keeps
    const synced = await job("sync");
    expect(synced.status).toBe(200);
    expect(await read(synced)).toMatchObject({ job: "sync", tick: { changed: 0, in_flight: 0 }, sync: { ok: false, pending: false, counts: null, message: expect.stringMatching(/not connected to Reckon/) } });
  });
});
