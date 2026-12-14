/**
 * The housekeeping tick: what it finishes, what it releases, what it counts, and that it is safe to call from several
 * browsers at once or with no Reckon connection at all. (Collecting a pending send, checking unconfirmed sends and
 * finishing a list refresh are also covered where those stories are told: outcomes.test.ts and sync.test.ts.)
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { postBills } from "@/lib/bills/posting";
import { READING_STUCK_MS, tick } from "@/lib/tick";
import type { DocumentRow } from "@/lib/types";
import { approvedBill, attemptsOf, closeWorlds, fresh, isStaffSentence, MINUTE, posts, processedWith, sleep, world, type World } from "./helpers";

afterEach(async () => {
  vi.restoreAllMocks();
  await closeWorlds();
});

let files = 0;
async function documentBeingRead(w: World): Promise<DocumentRow> {
  const n = ++files;
  const doc = await w.repo.createDocument({
    storage_path: `2026/12/${w.ctx.newId()}-invoice-${n}.pdf`,
    file_name: `invoice-${n}.pdf`,
    content_type: "application/pdf",
    size_bytes: 1234,
    sha256: n.toString(16).padStart(64, "0"),
    source: "upload",
    source_ref: null,
    source_from: null,
    uploaded_by: w.staff.id,
  });
  const reading = await w.repo.transitionDocument(doc.id, ["uploaded"], "reading");
  if (!reading) throw new Error("The test could not put its document into reading.");
  return reading;
}

describe("documents left being read", () => {
  it("are marked failed after ten minutes, with a message to try again", async () => {
    const w = await world();
    const doc = await documentBeingRead(w);
    const waiting = await w.repo.createDocument({ storage_path: "2026/12/waiting.pdf", file_name: "waiting.pdf", content_type: "application/pdf", size_bytes: 1, sha256: "f".repeat(64), source: "upload", source_ref: null, source_from: null, uploaded_by: null });

    // counted as in flight, so the browser keeps asking while a document is being read
    expect(await tick(w.ctx)).toEqual({ changed: 0, in_flight: 1 });
    w.advance(READING_STUCK_MS - 1000);
    expect(await tick(w.ctx)).toEqual({ changed: 0, in_flight: 1 });
    expect((await w.repo.getDocument(doc.id))?.status).toBe("reading");

    w.advance(2000);
    expect(await tick(w.ctx)).toEqual({ changed: 1, in_flight: 0 });

    const after = (await w.repo.getDocument(doc.id))!;
    expect(after.status).toBe("failed");
    expect(after.error).toMatch(/Try reading it again/);
    expect(isStaffSentence(after.error)).toBe(true);
    // it can be read again from there, and a document nobody has started on is left alone
    expect(await w.repo.transitionDocument(doc.id, ["uploaded", "failed"], "reading")).not.toBeNull();
    expect((await w.repo.getDocument(waiting.id))?.status).toBe("uploaded");
    expect(await tick(w.ctx)).toEqual({ changed: 0, in_flight: 1 });
  });

  it("leaves a read that finishes in time exactly as the reader left it", async () => {
    const w = await world();
    const doc = await documentBeingRead(w);
    await tick(w.ctx);
    w.advance(3 * MINUTE);
    // the reader finishes, the way lib/intake does: the status first, then the rest
    await w.repo.transitionDocument(doc.id, ["reading"], "read");
    await w.repo.updateDocument(doc.id, { error: null, kind_note: null, read_at: w.ctx.now().toISOString() });

    w.advance(20 * MINUTE);
    expect(await tick(w.ctx)).toEqual({ changed: 0, in_flight: 0 });
    expect(await w.repo.getDocument(doc.id)).toMatchObject({ status: "read", error: null });
  });

  it("times a second read of the same file from when that read was first seen, not from the first one", async () => {
    const w = await world();
    const doc = await documentBeingRead(w);
    await tick(w.ctx);
    w.advance(11 * MINUTE);
    await tick(w.ctx);
    expect((await w.repo.getDocument(doc.id))?.status).toBe("failed");

    // someone presses "read again" much later
    w.advance(60 * MINUTE);
    await w.repo.transitionDocument(doc.id, ["failed"], "reading");
    expect(await tick(w.ctx)).toEqual({ changed: 0, in_flight: 1 });
    w.advance(9 * MINUTE);
    expect(await tick(w.ctx)).toEqual({ changed: 0, in_flight: 1 });
    w.advance(2 * MINUTE);
    expect(await tick(w.ctx)).toEqual({ changed: 1, in_flight: 0 });
  });
});

describe("what the tick counts", () => {
  it("in_flight is the bills being sent or unconfirmed plus the documents being read", async () => {
    const w = await world();
    await approvedBill(w);
    await approvedBill(w, { status: "needs_review" });
    await approvedBill(w, { status: "post_failed", post_error: "Reckon would not create this bill." });
    expect(await tick(w.ctx)).toEqual({ changed: 0, in_flight: 0 });

    // one sent with no answer and never received, one Reckon is still working on, one document being read
    const lost = await approvedBill(w);
    w.beforeSend = (out) => {
      if (out.qbxml?.includes("<BillAddRq")) w.mock.setBehaviour({ forceStatus: 504 });
    };
    await postBills(w.ctx, [lost.id], { id: w.staff.id });
    const slow = await approvedBill(w);
    w.beforeSend = (out) => {
      if (out.qbxml?.includes("<BillAddRq")) w.mock.setBehaviour({ processingMs: 300, pendingAfterMs: 10 });
    };
    await postBills(w.ctx, [slow.id], { id: w.staff.id });
    w.beforeSend = null;
    w.mock.setBehaviour({ processingMs: 0, pendingAfterMs: 150_000 });
    await documentBeingRead(w);

    expect(await tick(w.ctx)).toEqual({ changed: 0, in_flight: 3 });
    await sleep(400);
    expect(await tick(w.ctx)).toEqual({ changed: 1, in_flight: 2 });
    expect((await fresh(w, slow.id)).status).toBe("posted");
  });
});

describe("calling the tick from several places at once", () => {
  it("collects a pending answer once and settles each bill once", async () => {
    const w = await world();
    const slow = await approvedBill(w);
    w.beforeSend = (out) => {
      if (out.qbxml?.includes("<BillAddRq")) w.mock.setBehaviour({ processingMs: 60, pendingAfterMs: 10 });
    };
    await postBills(w.ctx, [slow.id], { id: w.staff.id });
    w.beforeSend = (out) => {
      if (out.qbxml?.includes("<BillAddRq")) w.mock.setBehaviour({ dropResponse: true });
    };
    w.mock.setBehaviour({ processingMs: 0, pendingAfterMs: 150_000 });
    await sleep(120);
    // collect the first so the second can be sent (the same tick first sees the document), then lose the second's answer
    const stuck = await documentBeingRead(w);
    expect(await tick(w.ctx)).toEqual({ changed: 1, in_flight: 1 });
    const lost = await approvedBill(w);
    await postBills(w.ctx, [lost.id], { id: w.staff.id });
    w.beforeSend = null;
    expect((await fresh(w, lost.id)).status).toBe("post_unknown");
    w.advance(READING_STUCK_MS + MINUTE);
    const queriesBefore = processedWith(w, "BillQueryRq");

    const results = await Promise.all([tick(w.ctx), tick(w.ctx), tick(w.ctx), tick(w.ctx), tick(w.ctx)]);

    // the lost bill is found and the stuck document released, each exactly once across all five calls
    expect(results.reduce((sum, r) => sum + r.changed, 0)).toBe(2);
    expect(processedWith(w, "BillQueryRq")).toBe(queriesBefore + 1);
    expect((await fresh(w, lost.id)).status).toBe("posted");
    expect((await w.repo.getDocument(stuck.id))?.status).toBe("failed");
    expect(w.company.bills).toHaveLength(2);
    expect((await w.repo.listEvents(lost.id)).filter((e) => e.type === "reconciled")).toHaveLength(1);
    expect((await attemptsOf(w, lost.id)).map((a) => a.outcome)).toEqual(["succeeded"]);
    expect(await tick(w.ctx)).toEqual({ changed: 0, in_flight: 0 });
  });

  it("polls for a pending send from one caller at a time", async () => {
    const w = await world();
    const slow = await approvedBill(w);
    w.beforeSend = (out) => {
      if (out.qbxml?.includes("<BillAddRq")) w.mock.setBehaviour({ processingMs: 60, pendingAfterMs: 10 });
    };
    await postBills(w.ctx, [slow.id], { id: w.staff.id });
    w.beforeSend = null;
    w.mock.setBehaviour({ processingMs: 0, pendingAfterMs: 150_000 });
    await sleep(120);
    const pollsBefore = w.mock.calls.filter((c) => c.method === "GET").length;

    const results = await Promise.all([tick(w.ctx), tick(w.ctx), tick(w.ctx)]);

    expect(results.reduce((sum, r) => sum + r.changed, 0)).toBe(1);
    expect(w.mock.calls.filter((c) => c.method === "GET").length).toBe(pollsBefore + 1);
    expect((await fresh(w, slow.id)).status).toBe("posted");
    expect((await w.repo.listEvents(slow.id)).filter((e) => e.type === "posted")).toHaveLength(1);
  });
});

describe("with no Reckon connection", () => {
  it("still does the local housekeeping, and calls nobody", async () => {
    const w = await world({ connected: false });
    const doc = await documentBeingRead(w);
    const abandoned = await approvedBill(w, { status: "posting" });
    const unknown = await approvedBill(w, { status: "post_unknown", post_error: "No answer came back from Reckon." });
    await w.repo.createAttempt({ bill_id: unknown.id, batch_id: "b", marker: "GTB-7K2M9QXA", outcome: "unknown", request_id: null, http_status: null, status_code: null, status_message: null, txn_id: null, started_by: null });
    const pending = await approvedBill(w, { status: "posting" });
    await w.repo.createAttempt({ bill_id: pending.id, batch_id: "c", marker: "GTB-7K2M9QXB", outcome: "pending", request_id: "9999da23-b388-43d6-9832-59bcebeedda0", http_status: 202, status_code: null, status_message: null, txn_id: null, started_by: null });

    expect(await tick(w.ctx)).toEqual({ changed: 0, in_flight: 4 });
    w.advance(READING_STUCK_MS + MINUTE);
    const result = await tick(w.ctx);

    // the document and the abandoned bill are released; what needs Reckon waits, untouched, for a connection
    expect(result).toEqual({ changed: 2, in_flight: 2 });
    expect((await w.repo.getDocument(doc.id))?.status).toBe("failed");
    expect((await fresh(w, abandoned.id)).status).toBe("approved");
    expect((await fresh(w, unknown.id)).status).toBe("post_unknown");
    expect((await fresh(w, pending.id)).status).toBe("posting");
    expect((await attemptsOf(w, unknown.id))[0].outcome).toBe("unknown");
    expect((await attemptsOf(w, pending.id))[0].outcome).toBe("pending");
    expect(w.mock.calls).toHaveLength(0);
  });

  it("does not fail when the app has not been set up for Reckon at all", async () => {
    const w = await world({ connected: false, env: { RECKON_CLIENT_ID: undefined, RECKON_CLIENT_SECRET: undefined, RECKON_REDIRECT_URI: undefined, RECKON_SUBSCRIPTION_KEY: undefined } });
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await documentBeingRead(w);
    expect(await tick(w.ctx)).toEqual({ changed: 0, in_flight: 1 });
    expect(errors).not.toHaveBeenCalled();
  });
});

describe("a request recorded on the connection", () => {
  it("is collected before anything else is sent, and a finished duplicate check is simply dropped", async () => {
    const w = await world({ behaviour: { processingMs: 80, pendingAfterMs: 10 } });
    const bill = await approvedBill(w);
    const [held] = await postBills(w.ctx, [bill.id], { id: w.staff.id });
    expect(held.status).toBe("approved");
    w.mock.setBehaviour({ processingMs: 0, pendingAfterMs: 150_000 });
    expect((await w.repo.getConnection()).pending_request_purpose).toBe("duplicate_check");
    await expect(postBills(w.ctx, [bill.id], { id: w.staff.id })).rejects.toMatchObject({ code: "busy" });

    await sleep(150);
    expect(await tick(w.ctx)).toEqual({ changed: 0, in_flight: 0 });

    expect((await w.repo.getConnection()).pending_request_id).toBeNull();
    const [sent] = await postBills(w.ctx, [bill.id], { id: w.staff.id });
    expect(sent.status).toBe("posted");
    expect(w.company.bills).toHaveLength(1);
    expect(posts(w)).toHaveLength(3);
  });

  it("gives up on one Reckon never finishes, two hours on", async () => {
    const w = await world({ behaviour: { processingMs: 5000, pendingAfterMs: 10 } });
    const bill = await approvedBill(w);
    await postBills(w.ctx, [bill.id], { id: w.staff.id });
    w.advance(119 * MINUTE);
    await tick(w.ctx);
    expect((await w.repo.getConnection()).pending_request_id).not.toBeNull();
    w.advance(2 * MINUTE);
    await tick(w.ctx);
    expect((await w.repo.getConnection()).pending_request_id).toBeNull();
  });
});
