/**
 * The routes under /api/bills and /api/documents, called the way Next calls them: the exported functions, with a
 * Request and the route's params. Behind them is the in-memory Repo, an in-memory bucket and a reader with canned
 * answers; who is signed in is whoever the test says.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  who: { staff: null, email: null } as { staff: unknown; email: string | null },
  world: null as unknown as import("../service/helpers").TestWorld,
  reader: null as unknown as import("../service/helpers").FakeReader,
  db: null as unknown,
  reconcile: null as unknown as (...args: unknown[]) => Promise<unknown>,
}));

vi.mock("@/lib/supabase/server", () => ({
  currentStaff: async () => h.who,
  supabaseAdmin: () => h.db,
  supabaseServer: async () => {
    throw new Error("there is no database in this test");
  },
}));
vi.mock("@/lib/app/ctx", () => ({ serverCtx: () => h.world.ctx }));
vi.mock("@/lib/intake", async (original) => {
  const real = await original<typeof import("@/lib/intake")>();
  return {
    ...real,
    supabaseDocStore: () => h.world.store,
    // the route's own call, with the canned reader in place of the real one
    readDocumentIntoBills: (ctx: Parameters<typeof real.readDocumentIntoBills>[0], store: Parameters<typeof real.readDocumentIntoBills>[1], id: string, staffId: string) =>
      real.readDocumentIntoBills(ctx, store, id, staffId, { read: h.reader.read }),
  };
});
vi.mock("@/lib/bills/reconcile", () => ({ reconcileBill: (...args: unknown[]) => h.reconcile(...args) }));

import { POST as approveRoute } from "@/app/api/bills/[id]/approve/route";
import { POST as discardRoute } from "@/app/api/bills/[id]/discard/route";
import { POST as recheckRoute } from "@/app/api/bills/[id]/recheck/route";
import { POST as rederiveRoute } from "@/app/api/bills/[id]/rederive/route";
import { POST as restoreRoute } from "@/app/api/bills/[id]/restore/route";
import { GET as getBillRoute, PUT as putBillRoute } from "@/app/api/bills/[id]/route";
import { POST as unapproveRoute } from "@/app/api/bills/[id]/unapprove/route";
import { GET as listBillsRoute } from "@/app/api/bills/route";
import { POST as readRoute } from "@/app/api/documents/[id]/read/route";
import { DELETE as deleteDocumentRoute } from "@/app/api/documents/[id]/route";
import { GET as listDocumentsRoute, POST as registerRoute } from "@/app/api/documents/route";
import type { BillDetail, BillsResponse, DocumentsResponse, ReadDocumentResponse, RegisterDocumentResponse, SaveBillResponse } from "@/lib/api/types";
import { ReaderError } from "@/lib/extract/types";
import { ReckonNotReadyError } from "@/lib/reckon/session";
import type { BillWithLines, DocumentRow } from "@/lib/types";
import { SUP, bytes, codeHazeldene, fakeReader, hazeldene, world } from "../service/helpers";
import { fakeAdminDb, params, read, refused, request, signedInAs, signedOut, stranger } from "./helpers";

const NO_SUCH_ID = "7b0c5a3e-52d1-4d0e-9a36-0c7f1e2d3a4b";
let fileNumber = 0;

beforeEach(async () => {
  h.world = await world();
  await codeHazeldene(h.world.repo);
  h.who = signedInAs(h.world.staff);
  h.reader = fakeReader([hazeldene()]);
  h.db = fakeAdminDb(h.world.repo);
  h.reconcile = vi.fn(async () => {
    throw new Error("reconcileBill was not expected to be called");
  });
  vi.stubEnv("ANTHROPIC_BASE_URL", "http://127.0.0.1:9");
  vi.stubEnv("ANTHROPIC_API_KEY", "test");
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** Uploads a file to the in-memory bucket and registers it through the route. */
async function upload(name = `invoice-${++fileNumber}.pdf`, content = bytes(`%PDF-1.4 file ${name} ${fileNumber}`)) {
  const path = h.world.store.put(content, name.replace(/[^A-Za-z0-9._-]/g, "-")); // the browser stores it under a safe name
  const body = { storage_path: path, file_name: name, content_type: "application/pdf", size_bytes: content.length };
  return { path, body, content, response: await registerRoute(request("POST", "/api/documents", { body })) };
}

/** A bill made the whole way through the routes: upload, register, read. */
async function billThroughRoutes(invoice = hazeldene({ invoice_number: `INV-${2000 + ++fileNumber}` })): Promise<BillWithLines> {
  const { response } = await upload();
  const { document } = await read<RegisterDocumentResponse>(response);
  h.reader = fakeReader([invoice]);
  const answer = await read<ReadDocumentResponse>(await readRoute(request("POST", `/api/documents/${document.id}/read`), params({ id: document.id })));
  h.world.tick();
  return (await h.world.repo.getBill(answer.bill_ids[0]))!;
}

const billRequest = (method: string, id: string, action = "", body?: unknown) => request(method, `/api/bills/${id}${action ? `/${action}` : ""}`, body === undefined ? {} : { body });

// ---------------------------------------------------------------------------------------------------------------------
describe("who may call these routes", () => {
  const id = NO_SUCH_ID;
  const routes: Array<[string, () => Promise<Response>]> = [
    ["GET /api/bills", () => listBillsRoute(request("GET", "/api/bills"))],
    ["GET /api/bills/[id]", () => getBillRoute(billRequest("GET", id), params({ id }))],
    ["PUT /api/bills/[id]", () => putBillRoute(billRequest("PUT", id, "", { version: 1, patch: {} }), params({ id }))],
    ["POST /api/bills/[id]/rederive", () => rederiveRoute(billRequest("POST", id, "rederive", { version: 1, line_mode: "lines" }), params({ id }))],
    ["POST /api/bills/[id]/approve", () => approveRoute(billRequest("POST", id, "approve", { version: 1, patch: {}, acknowledged: [] }), params({ id }))],
    ["POST /api/bills/[id]/unapprove", () => unapproveRoute(billRequest("POST", id, "unapprove"), params({ id }))],
    ["POST /api/bills/[id]/discard", () => discardRoute(billRequest("POST", id, "discard", { reason: "x" }), params({ id }))],
    ["POST /api/bills/[id]/restore", () => restoreRoute(billRequest("POST", id, "restore"), params({ id }))],
    ["POST /api/bills/[id]/recheck", () => recheckRoute(billRequest("POST", id, "recheck", {}), params({ id }))],
    ["GET /api/documents", () => listDocumentsRoute(request("GET", "/api/documents"))],
    ["POST /api/documents", () => registerRoute(request("POST", "/api/documents", { body: { storage_path: "x", file_name: "x", content_type: "x", size_bytes: 1 } }))],
    ["POST /api/documents/[id]/read", () => readRoute(request("POST", `/api/documents/${id}/read`), params({ id }))],
    ["DELETE /api/documents/[id]", () => deleteDocumentRoute(request("DELETE", `/api/documents/${id}`), params({ id }))],
  ];

  it.each(routes)("%s answers 401 when nobody is signed in", async (_name, call) => {
    h.who = signedOut;
    expect((await refused(await call(), 401)).code).toBe("signed_out");
  });

  it.each(routes)("%s answers 403 to a sign-in that is not on the staff list", async (_name, call) => {
    h.who = stranger;
    expect((await refused(await call(), 403)).code).toBe("not_staff");
  });

  it.each(routes)("%s answers 403 to a staff member who has been switched off", async (_name, call) => {
    h.who = signedInAs({ ...h.world.admin, active: false });
    expect((await refused(await call(), 403)).code).toBe("not_staff");
  });

  it("nothing was read or changed by any of those calls", async () => {
    h.who = signedOut;
    for (const [, call] of routes) await call();
    expect(h.world.store.downloads).toEqual([]);
    expect(h.world.repo._state.documents.size).toBe(0);
    expect(h.reconcile).not.toHaveBeenCalled();
  });

  it("a change asked for by a page on another site is refused before anything else", async () => {
    const bill = await billThroughRoutes();
    const response = await discardRoute(request("POST", `/api/bills/${bill.id}/discard`, { body: { reason: "x" }, origin: "https://evil.example" }), params({ id: bill.id }));
    expect((await refused(response, 403)).code).toBe("bad_origin");
    expect((await h.world.repo.getBill(bill.id))!.status).toBe("needs_review");
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("documents", () => {
  it("registers an upload and answers 201 with the document", async () => {
    const { response, path, content } = await upload("Invoice 1001.pdf");
    expect(response.status).toBe(201);
    const { document } = await read<RegisterDocumentResponse>(response);
    expect(document).toMatchObject({ storage_path: path, file_name: "Invoice 1001.pdf", size_bytes: content.length, status: "uploaded", uploaded_by: h.world.staff.id });
  });

  it("answers 409 'duplicate_file' with the earlier document and its bills when the same file is added again", async () => {
    const same = bytes("%PDF-1.4 the very same file");
    const first = await read<RegisterDocumentResponse>((await upload("a.pdf", same)).response);
    const read1 = await read<ReadDocumentResponse>(await readRoute(request("POST", `/api/documents/${first.document.id}/read`), params({ id: first.document.id })));

    const again = await upload("b.pdf", same);
    const body = await refused(again.response, 409);
    expect(body.code).toBe("duplicate_file");
    expect((body.duplicate_of as DocumentRow).id).toBe(first.document.id);
    expect(body.bill_ids).toEqual(read1.bill_ids);

    const anyway = await registerRoute(request("POST", "/api/documents", { body: { ...again.body, allow_duplicate: true } }));
    expect(anyway.status).toBe(201);
  });

  it("refuses a path outside the upload folder, and a file over 25 MB", async () => {
    const outside = await registerRoute(request("POST", "/api/documents", { body: { storage_path: "../other-bucket/secret.pdf", file_name: "x.pdf", content_type: "application/pdf", size_bytes: 10 } }));
    expect((await refused(outside, 400)).code).toBe("bad_path");
    expect(h.world.store.downloads).toEqual([]);

    const big = await upload("big.pdf", new Uint8Array(25 * 1024 * 1024 + 1));
    expect((await refused(big.response, 413)).code).toBe("too_large");
  });

  it("refuses a body that is not in the expected form", async () => {
    const response = await registerRoute(request("POST", "/api/documents", { body: { storage_path: 7, file_name: "x.pdf", content_type: "application/pdf", size_bytes: "big" } }));
    expect((await refused(response, 400)).code).toBe("invalid");
  });

  it("reads a document into a bill", async () => {
    const { document } = await read<RegisterDocumentResponse>((await upload()).response);
    const response = await readRoute(request("POST", `/api/documents/${document.id}/read`), params({ id: document.id }));
    expect(response.status).toBe(200);
    const answer = await read<ReadDocumentResponse>(response);
    expect(answer.document).toMatchObject({ id: document.id, status: "read" });
    expect(answer.bill_ids).toHaveLength(1);
    expect(await h.world.repo.getBill(answer.bill_ids[0])).toMatchObject({ supplier_list_id: SUP, total_cents: 11000, created_by: h.world.staff.id });
  });

  it("answers with the failed document, and a sentence in it, when the reader cannot read the file", async () => {
    const { document } = await read<RegisterDocumentResponse>((await upload()).response);
    h.reader = fakeReader(new ReaderError("This file is password-protected, so it could not be read. Save a copy without the password and add that."));
    const answer = await read<ReadDocumentResponse>(await readRoute(request("POST", `/api/documents/${document.id}/read`), params({ id: document.id })));
    expect(answer.bill_ids).toEqual([]);
    expect(answer.document).toMatchObject({ status: "failed", error: "This file is password-protected, so it could not be read. Save a copy without the password and add that." });
  });

  it("answers 409 'busy' while the document is already being read, and 404 for one that is not there", async () => {
    const { document } = await read<RegisterDocumentResponse>((await upload()).response);
    await h.world.repo.transitionDocument(document.id, ["uploaded"], "reading");
    expect((await refused(await readRoute(request("POST", `/api/documents/${document.id}/read`), params({ id: document.id })), 409)).code).toBe("busy");
    expect(h.reader.calls).toHaveLength(0);

    expect((await refused(await readRoute(request("POST", `/api/documents/${NO_SUCH_ID}/read`), params({ id: NO_SUCH_ID })), 404)).code).toBe("not_found");
    expect((await refused(await readRoute(request("POST", "/api/documents/not-an-id/read"), params({ id: "not-an-id" })), 404)).code).toBe("not_found");
  });

  it("lists the files that have not become bills, unless asked for others", async () => {
    const waiting = (await read<RegisterDocumentResponse>((await upload()).response)).document;
    const bill = await billThroughRoutes();

    const listed = await read<DocumentsResponse>(await listDocumentsRoute(request("GET", "/api/documents")));
    expect(listed.documents.map((d) => d.id)).toEqual([waiting.id]);

    const readOnes = await read<DocumentsResponse>(await listDocumentsRoute(request("GET", "/api/documents?status=read")));
    expect(readOnes.documents.map((d) => d.id)).toEqual([bill.document_id]);

    expect((await refused(await listDocumentsRoute(request("GET", "/api/documents?status=uploaded,shredded")), 400)).code).toBe("invalid");
    expect((await refused(await listDocumentsRoute(request("GET", "/api/documents?limit=0")), 400)).code).toBe("invalid");
  });

  it("removes a file no bill was made from: the stored file first, then its history and its row", async () => {
    const { response, path } = await upload();
    const { document } = await read<RegisterDocumentResponse>(response);
    const db = fakeAdminDb(h.world.repo);
    h.db = db;

    const gone = await deleteDocumentRoute(request("DELETE", `/api/documents/${document.id}`), params({ id: document.id }));
    expect(gone.status).toBe(204);
    expect(h.world.store.removed).toEqual([path]);
    expect(db.calls).toEqual(["count bills where document_id", "delete bill_events where document_id", "delete documents where id"]);
    expect(await h.world.repo.getDocument(document.id)).toBeNull();
    expect(h.world.repo._state.events.at(-1)).toMatchObject({ type: "document_removed", actor_id: h.world.staff.id });

    expect((await refused(await deleteDocumentRoute(request("DELETE", `/api/documents/${document.id}`), params({ id: document.id })), 404)).code).toBe("not_found");
  });

  it("keeps a file a bill was made from, even a discarded bill", async () => {
    const bill = await billThroughRoutes();
    await discardRoute(billRequest("POST", bill.id, "discard", { reason: "Not ours" }), params({ id: bill.id }));
    const response = await deleteDocumentRoute(request("DELETE", `/api/documents/${bill.document_id}`), params({ id: bill.document_id! }));
    expect((await refused(response, 409)).code).toBe("has_bills");
    expect(h.world.store.removed).toEqual([]);
    expect(await h.world.repo.getDocument(bill.document_id!)).not.toBeNull();
  });

  it("removes nothing when it cannot tell whether a bill was made from the file", async () => {
    const { document } = await read<RegisterDocumentResponse>((await upload()).response);
    h.db = fakeAdminDb(h.world.repo, { failCount: true });
    const response = await deleteDocumentRoute(request("DELETE", `/api/documents/${document.id}`), params({ id: document.id }));
    const body = await refused(response, 500);
    expect(body.error).not.toContain("database is down");
    expect(h.world.store.removed).toEqual([]);
    expect(await h.world.repo.getDocument(document.id)).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("bills", () => {
  it("lists bills with the count in each state, filtered by what the address says", async () => {
    const a = await billThroughRoutes(hazeldene({ invoice_number: "INV-A" }));
    const b = await billThroughRoutes(hazeldene({ invoice_number: "INV-B" }));
    await discardRoute(billRequest("POST", b.id, "discard", { reason: "Twice" }), params({ id: b.id }));

    const all = await read<BillsResponse>(await listBillsRoute(request("GET", "/api/bills")));
    expect(all.bills.map((x) => x.id).sort()).toEqual([a.id, b.id].sort());
    expect(all.counts).toMatchObject({ needs_review: 1, discarded: 1, approved: 0 });
    expect(all.bills[0]).toHaveProperty("supplier_name");

    const waiting = await read<BillsResponse>(await listBillsRoute(request("GET", "/api/bills?status=needs_review,approved&limit=10")));
    expect(waiting.bills.map((x) => x.id)).toEqual([a.id]);
    const found = await read<BillsResponse>(await listBillsRoute(request("GET", "/api/bills?search=INV-B")));
    expect(found.bills.map((x) => x.id)).toEqual([b.id]);
    const bySupplier = await read<BillsResponse>(await listBillsRoute(request("GET", `/api/bills?supplier=${encodeURIComponent("S-VISY")}`)));
    expect(bySupplier.bills).toEqual([]);
  });

  it("refuses a status it does not know rather than listing everything", async () => {
    expect((await refused(await listBillsRoute(request("GET", "/api/bills?status=needs_review,gone")), 400)).code).toBe("invalid");
    expect((await refused(await listBillsRoute(request("GET", "/api/bills?limit=100000")), 400)).code).toBe("invalid");
  });

  it("opens a bill with everything the checking screen shows", async () => {
    const bill = await billThroughRoutes();
    const response = await getBillRoute(billRequest("GET", bill.id), params({ id: bill.id }));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const detail = await read<BillDetail>(response);
    expect(detail.bill.id).toBe(bill.id);
    expect(detail.issues).toEqual([]);
    expect(detail.document_url).toContain("expires_in=3600");
    expect(detail.supplier).toMatchObject({ list_id: SUP });
    expect(detail.events.map((e) => e.type)).toEqual(["read"]);
  });

  it("answers 404 with a sentence for a bill that is not there", async () => {
    const said = "That bill could not be found. It may have been removed. Refresh the page.";
    expect(await refused(await getBillRoute(billRequest("GET", NO_SUCH_ID), params({ id: NO_SUCH_ID })), 404)).toEqual({ error: said, code: "not_found" });
    expect(await refused(await getBillRoute(billRequest("GET", "17"), params({ id: "17" })), 404)).toEqual({ error: said, code: "not_found" });
    expect((await refused(await putBillRoute(billRequest("PUT", NO_SUCH_ID, "", { version: 1, patch: {} }), params({ id: NO_SUCH_ID })), 404)).code).toBe("not_found");
    expect((await refused(await unapproveRoute(billRequest("POST", NO_SUCH_ID, "unapprove"), params({ id: NO_SUCH_ID })), 404)).code).toBe("not_found");
  });

  it("saves edits, and answers 409 'stale' to a save made from an old copy", async () => {
    const bill = await billThroughRoutes();
    const saved = await read<SaveBillResponse>(await putBillRoute(billRequest("PUT", bill.id, "", { version: bill.version, patch: { memo: "Paid by card" } }), params({ id: bill.id })));
    expect(saved.bill).toMatchObject({ memo: "Paid by card", version: bill.version + 1 });
    expect(saved.issues).toEqual([]);

    const late = await putBillRoute(billRequest("PUT", bill.id, "", { version: bill.version, patch: { memo: "Too late" } }), params({ id: bill.id }));
    expect(await refused(late, 409)).toEqual({ error: "This bill was changed by someone else. Reload it and try again.", code: "stale" });
    expect((await h.world.repo.getBill(bill.id))!.memo).toBe("Paid by card");
  });

  it("refuses money that is not whole cents with a sentence about the field, and saves nothing", async () => {
    const bill = await billThroughRoutes();
    const response = await putBillRoute(billRequest("PUT", bill.id, "", { version: bill.version, patch: { total_cents: 110.5 } }), params({ id: bill.id }));
    expect(await refused(response, 400)).toEqual({ error: "The total must be a whole number of cents. Enter the amount again.", code: "invalid" });
    expect(await h.world.repo.getBill(bill.id)).toEqual(bill);

    const notJson = await putBillRoute(request("PUT", `/api/bills/${bill.id}`, { raw: "version=1" }), params({ id: bill.id }));
    expect((await refused(notJson, 400)).code).toBe("invalid");
  });

  it("never takes a status, an approval or a tick from a save", async () => {
    const bill = await billThroughRoutes(hazeldene({ invoice_number: "INV-T", note: "The total is handwritten." }));
    const body = { version: bill.version, patch: { memo: "x", status: "posted", approved_by: h.world.admin.id, reckon_txn_id: "FAKE", acknowledged_warnings: ["reader_note"] } };
    const saved = await read<SaveBillResponse>(await putBillRoute(billRequest("PUT", bill.id, "", body), params({ id: bill.id })));
    expect(saved.bill).toMatchObject({ status: "needs_review", approved_by: null, reckon_txn_id: null, acknowledged_warnings: [], memo: "x" });
  });

  it("answers 409 with the reason when the bill can no longer be changed", async () => {
    const bill = await billThroughRoutes();
    await h.world.repo.transitionBill(bill.id, ["needs_review"], "approved", { approved_at: "2026-12-14T02:00:00Z", approved_version: bill.version });
    expect(await h.world.repo.claimBill(bill.id)).not.toBeNull(); // picked up for sending
    const response = await putBillRoute(billRequest("PUT", bill.id, "", { version: bill.version, patch: { memo: "x" } }), params({ id: bill.id }));
    expect(await refused(response, 409)).toEqual({ error: "This bill is being sent to Reckon right now, so it cannot be changed.", code: "not_editable" });
  });

  it("answers 422 'not_approvable' with the issues and the bill as saved, then approves once it is fixed", async () => {
    const bill = await billThroughRoutes(hazeldene({ invoice_number: "INV-N", note: "The total is handwritten." }));
    const lines = bill.lines.map(({ id: _id, bill_id: _bill, ...rest }) => ({ ...rest, account_list_id: null }));

    const first = await approveRoute(billRequest("POST", bill.id, "approve", { version: bill.version, patch: { memo: "Checked" }, lines, acknowledged: [] }), params({ id: bill.id }));
    const no = await refused(first, 422);
    expect(no.code).toBe("not_approvable");
    const issues = no.issues as Array<{ code: string; key?: string }>;
    expect(issues.map((i) => i.code).sort()).toEqual(["line_no_account", "reader_note"]);
    expect(no.bill).toMatchObject({ id: bill.id, version: bill.version + 1, memo: "Checked", status: "needs_review" });
    // every warning comes with the key the screen sends back to tick it
    const readerNote = issues.find((i) => i.code === "reader_note")!.key!;
    expect(readerNote).toMatch(/^reader_note#/);

    const fixed = bill.lines.map(({ id: _id, bill_id: _bill, ...rest }) => rest);
    // the name of the kind of warning is not a tick
    const byKind = await approveRoute(
      billRequest("POST", bill.id, "approve", { version: bill.version + 1, patch: {}, lines: fixed, acknowledged: ["reader_note", "not_a_real_warning"] }),
      params({ id: bill.id }),
    );
    const stillNo = await refused(byKind, 422);
    expect(stillNo.code).toBe("not_approvable");
    const version = (stillNo.bill as { version: number }).version;

    const second = await approveRoute(
      billRequest("POST", bill.id, "approve", { version, patch: {}, acknowledged: [readerNote, "not_a_real_warning"] }),
      params({ id: bill.id }),
    );
    expect(second.status).toBe(200);
    const yes = await read<SaveBillResponse>(second);
    expect(yes.bill).toMatchObject({ status: "approved", approved_by: h.world.staff.id, acknowledged_warnings: [readerNote] });
    expect(yes.bill.approved_version).toBe(yes.bill.version);
  });

  it("takes an approval back, discards and restores, each answering with the bill as it now stands", async () => {
    const bill = await billThroughRoutes();
    await approveRoute(billRequest("POST", bill.id, "approve", { version: bill.version, patch: {}, acknowledged: [] }), params({ id: bill.id }));

    const back = await read<SaveBillResponse>(await unapproveRoute(billRequest("POST", bill.id, "unapprove"), params({ id: bill.id })));
    expect(back.bill).toMatchObject({ status: "needs_review", approved_by: null });

    const gone = await read<SaveBillResponse>(await discardRoute(billRequest("POST", bill.id, "discard", { reason: "  Sent to us by mistake " }), params({ id: bill.id })));
    expect(gone.bill).toMatchObject({ status: "discarded", discard_reason: "Sent to us by mistake" });

    const again = await discardRoute(billRequest("POST", bill.id, "discard", { reason: "again" }), params({ id: bill.id }));
    expect(await refused(again, 409)).toEqual({ error: "This bill has already been discarded.", code: "wrong_state" });

    const restored = await read<SaveBillResponse>(await restoreRoute(billRequest("POST", bill.id, "restore"), params({ id: bill.id })));
    expect(restored.bill).toMatchObject({ status: "needs_review", discard_reason: null });
    expect((await refused(await restoreRoute(billRequest("POST", bill.id, "restore"), params({ id: bill.id })), 409)).code).toBe("wrong_state");
  });

  it("discards without a reason when none is sent", async () => {
    const bill = await billThroughRoutes();
    const gone = await read<SaveBillResponse>(await discardRoute(billRequest("POST", bill.id, "discard"), params({ id: bill.id })));
    expect(gone.bill).toMatchObject({ status: "discarded", discard_reason: null });
  });

  it("rebuilds the lines, and says why when it cannot", async () => {
    const bill = await billThroughRoutes();
    const rebuilt = await read<SaveBillResponse>(await rederiveRoute(billRequest("POST", bill.id, "rederive", { version: bill.version, line_mode: "lines" }), params({ id: bill.id })));
    expect(rebuilt.bill).toMatchObject({ line_mode: "lines", version: bill.version + 1 });

    h.world.repo._state.bills.get(bill.id)!.extraction = null;
    const no = await rederiveRoute(billRequest("POST", bill.id, "rederive", { version: bill.version + 1, line_mode: "summary" }), params({ id: bill.id }));
    expect((await refused(no, 409)).code).toBe("no_reading");
    expect((await refused(await rederiveRoute(billRequest("POST", bill.id, "rederive", { version: bill.version + 1, line_mode: "everything" }), params({ id: bill.id })), 400)).code).toBe("invalid");
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("POST /api/bills/[id]/recheck", () => {
  it("has the bill looked for in Reckon and answers with the bill as it then stands", async () => {
    const bill = await billThroughRoutes();
    h.reconcile = vi.fn(async () => {
      await h.world.repo.saveBill(bill.id, bill.version, { memo: "Found in Reckon" });
      return h.world.repo.getBill(bill.id);
    });
    const response = await recheckRoute(billRequest("POST", bill.id, "recheck"), params({ id: bill.id }));
    expect(response.status).toBe(200);
    const answer = await read<SaveBillResponse>(response);
    expect(answer.bill).toMatchObject({ id: bill.id, memo: "Found in Reckon" });
    expect(answer.bill.lines).toHaveLength(1);
    expect(answer.issues).toEqual([]);
    expect(h.reconcile).toHaveBeenCalledWith(h.world.ctx, bill.id, undefined);
  });

  it("lets only an admin stop waiting for Reckon", async () => {
    const bill = await billThroughRoutes();
    h.reconcile = vi.fn(async () => h.world.repo.getBill(bill.id));

    const byStaff = await recheckRoute(billRequest("POST", bill.id, "recheck", { give_up: true }), params({ id: bill.id }));
    expect(await refused(byStaff, 403)).toEqual({ error: "Only an admin can stop waiting for Reckon on a bill. Ask an admin to look at this one.", code: "admin_only" });
    expect(h.reconcile).not.toHaveBeenCalled();

    h.who = signedInAs(h.world.admin);
    expect((await recheckRoute(billRequest("POST", bill.id, "recheck", { give_up: true }), params({ id: bill.id }))).status).toBe(200);
    expect(h.reconcile).toHaveBeenCalledWith(h.world.ctx, bill.id, { giveUp: true });

    h.who = signedInAs(h.world.staff);
    expect((await recheckRoute(billRequest("POST", bill.id, "recheck", { give_up: false }), params({ id: bill.id }))).status).toBe(200);
    expect(h.reconcile).toHaveBeenLastCalledWith(h.world.ctx, bill.id, undefined);
  });

  it("takes give_up only as true or false", async () => {
    const bill = await billThroughRoutes();
    h.who = signedInAs(h.world.admin);
    expect((await refused(await recheckRoute(billRequest("POST", bill.id, "recheck", { give_up: "yes" }), params({ id: bill.id })), 400)).code).toBe("invalid");
    expect(h.reconcile).not.toHaveBeenCalled();
  });

  it("does not ask Reckon about a bill that is not there", async () => {
    expect((await refused(await recheckRoute(billRequest("POST", NO_SUCH_ID, "recheck"), params({ id: NO_SUCH_ID })), 404)).code).toBe("not_found");
    expect(h.reconcile).not.toHaveBeenCalled();
  });

  it("says so when Reckon cannot be asked right now", async () => {
    const bill = await billThroughRoutes();
    h.reconcile = vi.fn(async () => {
      throw new ReckonNotReadyError("busy");
    });
    const body = await refused(await recheckRoute(billRequest("POST", bill.id, "recheck"), params({ id: bill.id })), 409);
    expect(body).toEqual({ error: "Reckon is still working on the last request, so nothing new was sent. Give it a minute or two, then try again.", code: "busy" });
  });
});
