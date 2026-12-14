/**
 * Sending bills to Reckon: the happy paths, the race for a bill, the duplicate check, a bill Reckon refuses, the
 * check of Reckon's total, and a request document that fails its checks. The real code, the in-memory Repo, and the
 * mock of Reckon with the fake company file behind it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { findMarker } from "@/lib/bills/mapping";
import { applyPostResponses, DUPLICATE_IN_RECKON, duplicateInReckonIssue, MAX_BILLS_PER_DOCUMENT, postBills } from "@/lib/bills/posting";
import { saveBillEdits } from "@/lib/bills/service";
import { tickedCodes } from "@/lib/bills/ticks";
import { ReckonNotReadyError } from "@/lib/reckon/session";
import {
  accountId,
  approveAgain,
  approvedBill,
  attemptsOf,
  closeWorlds,
  ELECTRICITY,
  enterInReckon,
  fresh,
  inReckon,
  IRONBARK,
  isStaffSentence,
  itemId,
  line,
  LIVE_BIRDS,
  MALLEE,
  PACKAGING,
  posts,
  processedWith,
  vendorId,
  WATTLE,
  world,
} from "./helpers";

afterEach(async () => {
  vi.restoreAllMocks();
  await closeWorlds();
});

describe("sending one bill", () => {
  it("creates it in Reckon once, with the marker first in the memo and the same total to the cent", async () => {
    const w = await world();
    const bill = await approvedBill(w, { po_number: "4501234", memo: "Paid by card" });

    const results = await postBills(w.ctx, [bill.id], { id: w.staff.id });

    expect(results).toEqual([{ bill_id: bill.id, status: "posted", message: null, check_in_reckon: null }]);
    const inFile = inReckon(w, bill.ref_number!);
    expect(inFile.total).toBe(11000);
    expect(inFile.vendor.fullName).toBe(MALLEE);

    const after = await fresh(w, bill.id);
    expect(after.status).toBe("posted");
    expect(after.reckon_txn_id).toBe(inFile.txnId);
    expect(after.reckon_total_cents).toBe(11000);
    expect(after.posted_by).toBe(w.staff.id);
    expect(after.posted_at).toBe(w.ctx.now().toISOString());
    expect(after.post_error).toBeNull();

    const attempts = await attemptsOf(w, bill.id);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ outcome: "succeeded", txn_id: inFile.txnId, started_by: w.staff.id, http_status: 200, status_code: 0 });
    expect(attempts[0].resolved_at).not.toBeNull();
    // R2: the marker is the first thing in the memo
    expect(attempts[0].marker).toMatch(/^GTB-[0-9A-Z]{8}$/);
    expect(inFile.memo).toBe(`${attempts[0].marker} | PO 4501234 | Paid by card`);
    expect(inFile.memo!.startsWith(attempts[0].marker)).toBe(true);

    // one duplicate check, one send, nothing else
    expect(processedWith(w, "BillQueryRq")).toBe(1);
    expect(processedWith(w, "BillAddRq")).toBe(1);
    expect(posts(w)).toHaveLength(2);

    const events = (await w.repo.listEvents(bill.id)).map((e) => e.type);
    expect(events).toContain("posted");
  });

  it("writes the attempt, marked as sending with its marker, before the request leaves (R2)", async () => {
    const w = await world();
    const bill = await approvedBill(w);
    let seen: { status: string; attempts: Array<{ outcome: string; marker: string }>; memoMarker: string | null } | null = null;
    w.beforeSend = async (out) => {
      if (!out.qbxml?.includes("<BillAddRq")) return;
      const attempts = await attemptsOf(w, bill.id);
      seen = {
        status: (await fresh(w, bill.id)).status,
        attempts: attempts.map((a) => ({ outcome: a.outcome, marker: a.marker })),
        memoMarker: findMarker(/<Memo>([^<]*)<\/Memo>/.exec(out.qbxml)?.[1] ?? null),
      };
    };

    await postBills(w.ctx, [bill.id], { id: w.staff.id });

    expect(seen).not.toBeNull();
    expect(seen!.status).toBe("posting");
    expect(seen!.attempts).toHaveLength(1);
    expect(seen!.attempts[0].outcome).toBe("sending");
    expect(seen!.memoMarker).toBe(seen!.attempts[0].marker);
  });

  it("uses the attempt's id as the requestID, so Reckon's answer is paired with the bill", async () => {
    const w = await world();
    const bill = await approvedBill(w);
    await postBills(w.ctx, [bill.id], { id: w.staff.id });
    const [attempt] = await attemptsOf(w, bill.id);
    const sent = w.processed.find((xml) => xml.includes("<BillAddRq"))!;
    expect(sent).toContain(`requestID="${attempt.id}"`);
  });
});

describe("sending a batch", () => {
  it("sends mixed bills and a credit note in one document, each landing with its own total", async () => {
    const w = await world();
    const freight = await approvedBill(w);
    const cartons = await approvedBill(w, {
      supplier: IRONBARK,
      lines: [
        line(w, { position: 0, description: "Cartons 15kg", amount_ex_cents: 123457, gst_cents: 12346, account_list_id: accountId(w, PACKAGING) }),
        line(w, { position: 1, description: "Delivery", amount_ex_cents: 4500, gst_cents: 450 }),
        line(w, { position: 2, description: "Carton 15kg", target: "item", account_list_id: null, item_list_id: itemId(w, "Cartons:Carton 15kg"), quantity: 200, amount_ex_cents: 30000, gst_cents: 3000 }),
      ],
    });
    const birds = await approvedBill(w, {
      supplier: WATTLE,
      lines: [line(w, { description: "Live birds", amount_ex_cents: 1876543, gst_cents: 0, tax_code: "NCF", account_list_id: accountId(w, LIVE_BIRDS) })],
    });
    const credit = await approvedBill(w, {
      doc_type: "credit",
      supplier: IRONBARK,
      lines: [line(w, { description: "Damaged cartons returned", amount_ex_cents: 5000, gst_cents: 500, account_list_id: accountId(w, PACKAGING) })],
    });
    const all = [freight, cartons, birds, credit];

    const results = await postBills(w.ctx, all.map((b) => b.id), { id: w.staff.id });

    expect(results.map((r) => r.bill_id)).toEqual(all.map((b) => b.id));
    expect(results.every((r) => r.status === "posted" && r.message === null)).toBe(true);
    // one duplicate-check document and one document of bills for the lot
    expect(posts(w)).toHaveLength(2);
    expect(w.company.bills).toHaveLength(3);
    expect(w.company.vendorCredits).toHaveLength(1);

    for (const bill of all) {
      const after = await fresh(w, bill.id);
      const inFile = inReckon(w, bill.ref_number!, bill.doc_type === "credit" ? "VendorCredit" : "Bill");
      expect(inFile.total).toBe(bill.total_cents);
      expect(after.reckon_total_cents).toBe(bill.total_cents);
      expect(after.reckon_txn_id).toBe(inFile.txnId);
      const [attempt] = await attemptsOf(w, bill.id);
      expect(inFile.memo!.startsWith(attempt.marker)).toBe(true);
    }
    // every bill in the document shares one batch, and every marker is its own
    const attempts = (await Promise.all(all.map((b) => attemptsOf(w, b.id)))).flat();
    expect(new Set(attempts.map((a) => a.batch_id)).size).toBe(1);
    expect(new Set(attempts.map((a) => a.marker)).size).toBe(4);
  });

  it("puts at most 25 bills in one document and sends the rest in the next", async () => {
    const w = await world();
    const bills = [];
    for (let i = 0; i < MAX_BILLS_PER_DOCUMENT + 2; i++) bills.push(await approvedBill(w));

    const results = await postBills(w.ctx, bills.map((b) => b.id), { id: w.staff.id });

    expect(results.every((r) => r.status === "posted")).toBe(true);
    expect(w.company.bills).toHaveLength(MAX_BILLS_PER_DOCUMENT + 2);
    const adds = w.processed.filter((xml) => xml.includes("<BillAddRq")).map((xml) => xml.split("<BillAddRq").length - 1);
    expect(adds).toEqual([MAX_BILLS_PER_DOCUMENT, 2]);
  });

  it("answers for every bill asked about, including ones that are not in a state to be sent", async () => {
    const w = await world();
    const good = await approvedBill(w);
    const unchecked = await approvedBill(w, { status: "needs_review" });
    const thrownOut = await approvedBill(w, { status: "discarded", discard_reason: "Not ours" });
    const alreadyIn = await approvedBill(w, { status: "posted", reckon_txn_id: "ABC-123" });
    const missing = "00000000-0000-4000-8000-000000000000";

    const results = await postBills(w.ctx, [unchecked.id, good.id, thrownOut.id, missing, alreadyIn.id, "not-an-id"], { id: w.staff.id });

    expect(results.map((r) => [r.bill_id, r.status])).toEqual([
      [unchecked.id, "needs_review"],
      [good.id, "posted"],
      [thrownOut.id, "discarded"],
      [missing, "post_failed"],
      [alreadyIn.id, "posted"],
      ["not-an-id", "post_failed"],
    ]);
    for (const r of results.filter((x) => x.bill_id !== good.id)) expect(isStaffSentence(r.message), r.message ?? "").toBe(true);
    expect(results[0].message).toMatch(/not been approved/);
    expect(results[4].message).toMatch(/already in Reckon/);
    expect(w.company.bills).toHaveLength(1);
    expect((await fresh(w, unchecked.id)).status).toBe("needs_review");
    expect(await attemptsOf(w, unchecked.id)).toHaveLength(0);
  });
});

describe("a bill is sent at most once (R1)", () => {
  it("two sends of the same bill at the same moment create exactly one bill in Reckon", async () => {
    const w = await world({ behaviour: { processingMs: 30 } });
    const bill = await approvedBill(w);

    const [a, b] = await Promise.allSettled([postBills(w.ctx, [bill.id], { id: w.staff.id }), postBills(w.ctx, [bill.id], { id: w.admin.id })]);

    expect(w.company.bills).toHaveLength(1);
    expect(processedWith(w, "BillAddRq")).toBe(1);
    expect(await attemptsOf(w, bill.id)).toHaveLength(1);
    expect((await fresh(w, bill.id)).status).toBe("posted");
    // one of the two did the work; the other found the bill taken and did nothing at all: no check, no send
    const done = [a, b].filter((r) => r.status === "fulfilled").map((r) => (r as PromiseFulfilledResult<Awaited<ReturnType<typeof postBills>>>).value[0]);
    expect(done.length).toBeGreaterThanOrEqual(1);
    for (const r of [a, b]) if (r.status === "rejected") expect(r.reason).toBeInstanceOf(ReckonNotReadyError);
    expect(posts(w)).toHaveLength(2);
    expect(processedWith(w, "BillQueryRq")).toBe(1);
    const loser = done.find((r) => r.status === "posting");
    if (done.length === 2) expect(loser?.message).toMatch(/already being sent/);
    expect((await w.repo.listEvents(bill.id)).filter((e) => e.type === "posted")).toHaveLength(1);
  });

  it("a second send while the first is still on its way does nothing to the bill", async () => {
    const w = await world();
    const bill = await approvedBill(w);
    const seen: { second: Awaited<ReturnType<typeof postBills>> | Error | null } = { second: null };
    w.beforeSend = async (out) => {
      if (!out.qbxml?.includes("<BillAddRq") || seen.second) return;
      seen.second = await postBills(w.ctx, [bill.id], { id: w.admin.id }).catch((e: Error) => e);
    };

    const first = await postBills(w.ctx, [bill.id], { id: w.staff.id });

    expect(first[0].status).toBe("posted");
    const second = seen.second;
    expect(second).not.toBeNull();
    // the loser is told why, in one of two ways, and never touches the bill
    if (second instanceof Error) expect(second).toBeInstanceOf(ReckonNotReadyError);
    else expect(second![0]).toMatchObject({ bill_id: bill.id, status: "posting" });
    expect(w.company.bills).toHaveLength(1);
    expect(await attemptsOf(w, bill.id)).toHaveLength(1);
  });

  it("a bill that is already posted is not sent again", async () => {
    const w = await world();
    const bill = await approvedBill(w);
    await postBills(w.ctx, [bill.id], { id: w.staff.id });
    const again = await postBills(w.ctx, [bill.id], { id: w.staff.id });
    expect(again[0].status).toBe("posted");
    expect(w.company.bills).toHaveLength(1);
    expect(processedWith(w, "BillAddRq")).toBe(1);
  });

  it("applying the same answer twice changes nothing the second time", async () => {
    const w = await world();
    const bill = await approvedBill(w);
    await postBills(w.ctx, [bill.id], { id: w.staff.id });
    const [attempt] = await attemptsOf(w, bill.id);
    const before = await fresh(w, bill.id);
    const changed = await applyPostResponses(w.ctx, attempt.batch_id, [
      { name: "BillAddRs", requestId: attempt.id, statusCode: 3180, statusSeverity: "Error", statusMessage: "A late and contradictory answer.", rets: [] },
    ]);
    expect(changed).toBe(0);
    expect(await fresh(w, bill.id)).toEqual(before);
    expect((await attemptsOf(w, bill.id))[0].outcome).toBe("succeeded");
  });
});

describe("checking a bill again before it is sent", () => {
  it("fails a bill that no longer passes the checks, with the first error, and sends nothing for it", async () => {
    const w = await world();
    const bill = await approvedBill(w);
    // the supplier was made inactive in Reckon after the bill was approved
    const supplier = (await w.repo.getSupplier(bill.supplier_list_id!))!;
    await w.repo.syncSuppliers([{ ...supplier, is_active: false }], false);

    const [result] = await postBills(w.ctx, [bill.id], { id: w.staff.id });

    expect(result.status).toBe("post_failed");
    expect(result.message).toMatch(/marked inactive in Reckon/);
    expect(result.message).toMatch(/was not sent/);
    expect(isStaffSentence(result.message)).toBe(true);
    expect(posts(w)).toHaveLength(0);
    expect(await attemptsOf(w, bill.id)).toHaveLength(0);
    expect((await fresh(w, bill.id)).post_error).toBe(result.message);
  });

  it("holds back the same document entered twice in the app until the warning is ticked", async () => {
    const w = await world();
    const first = await approvedBill(w, { ref_number: "INV-TWICE" });
    const second = await approvedBill(w, { ref_number: " inv-twice " });

    const [result] = await postBills(w.ctx, [second.id], { id: w.staff.id });
    expect(result.status).toBe("post_failed");
    expect(result.message).toMatch(/already in the app/);
    expect(posts(w)).toHaveLength(0);
    expect((await fresh(w, first.id)).status).toBe("approved");
  });

  it("holds back the same invoice entered under a Ref No. written differently, which an exact match cannot see", async () => {
    const w = await world();
    // approved a moment apart by two people: each passed its checks before the other existed
    const first = await approvedBill(w, { ref_number: "INV-00123", invoice_number: "INV-00123" });
    const second = await approvedBill(w, { ref_number: "INV 00123", invoice_number: "INV 00123" });
    expect(await w.repo.findBillsBySupplierRef(second.supplier_list_id!, "INV 00123", second.id)).toEqual([]);

    const [result] = await postBills(w.ctx, [second.id], { id: w.staff.id });
    expect(result.status).toBe("post_failed");
    expect(result.message).toMatch(/looks like this same document with its number written differently: Ref No\. INV-00123/);
    expect(result.message).toMatch(/was not sent/);
    expect(isStaffSentence(result.message)).toBe(true);
    expect(posts(w)).toHaveLength(0);
    expect(w.company.bills).toHaveLength(0);
    expect((await fresh(w, first.id)).status).toBe("approved");

    // once a person has looked and ticked the warning (approving the bill again with it ticked), it goes
    const ticked = await approveAgain(w, second.id);
    expect(ticked.bill.status).toBe("approved");
    expect(tickedCodes(ticked.bill.acknowledged_warnings)).toContain("duplicate_in_app");
    expect((await postBills(w.ctx, [second.id], { id: w.staff.id }))[0]).toEqual({ bill_id: second.id, status: "posted", message: null, check_in_reckon: null });
  });

  it("does not hold a bill back over an unrelated bill of the same supplier", async () => {
    const w = await world();
    await approvedBill(w, { ref_number: "INV-00123" });
    const second = await approvedBill(w, { ref_number: "INV-00124" });
    expect((await postBills(w.ctx, [second.id], { id: w.staff.id }))[0]).toEqual({ bill_id: second.id, status: "posted", message: null, check_in_reckon: null });
  });
});

describe("the duplicate check (R5)", () => {
  it("does not send a bill Reckon already holds under the same supplier and Ref No., whatever the case or spacing", async () => {
    const w = await world();
    enterInReckon(w, { refNumber: "inv-77", txnDate: "2026-11-20" });
    const bill = await approvedBill(w, { ref_number: "  INV-77 " });

    const [result] = await postBills(w.ctx, [bill.id], { id: w.staff.id });

    expect(result.status).toBe("post_failed");
    expect(result.message).toMatch(/Reckon already has a bill from this supplier with Ref No\. inv-77/);
    expect(result.message).toContain("dated 20 Nov 2026");
    expect(result.message).toMatch(/\$275\.00/);
    expect(result.message).toMatch(/tick the duplicate warning/);
    expect(isStaffSentence(result.message)).toBe(true);
    expect(w.company.bills).toHaveLength(1);
    expect(processedWith(w, "BillAddRq")).toBe(0);
    expect(await attemptsOf(w, bill.id)).toHaveLength(0);
    // the checking screen can offer the warning to tick
    expect(duplicateInReckonIssue(await fresh(w, bill.id))).toMatchObject({ code: DUPLICATE_IN_RECKON, level: "warning" });
  });

  it("lets the bill through once the reviewer has ticked the duplicate warning", async () => {
    const w = await world();
    enterInReckon(w, { refNumber: "INV-78" });
    const bill = await approvedBill(w, { ref_number: "INV-78" });
    expect((await postBills(w.ctx, [bill.id], { id: w.staff.id }))[0].status).toBe("post_failed");

    // the reviewer opens it, ticks "Reckon already has this Ref No." and approves it again
    const ticked = await approveAgain(w, bill.id);
    expect(ticked.bill.status).toBe("approved");
    expect(tickedCodes(ticked.bill.acknowledged_warnings)).toContain(DUPLICATE_IN_RECKON);
    const [result] = await postBills(w.ctx, [bill.id], { id: w.staff.id });

    expect(result).toEqual({ bill_id: bill.id, status: "posted", message: null, check_in_reckon: null });
    expect(w.company.bills.filter((b) => b.refNumber === "INV-78")).toHaveLength(2);
    // the hold is over: the posted bill carries no warning to tick
    expect((await fresh(w, bill.id)).reckon_duplicate).toBeNull();
  });

  it("is not fooled by the same Ref No. under a different supplier", async () => {
    const w = await world();
    enterInReckon(w, { refNumber: "INV-79", vendorName: IRONBARK, expenseLines: [{ account: { fullName: PACKAGING }, amount: 5000, taxCode: "NCG" }] });
    const bill = await approvedBill(w, { ref_number: "INV-79" });
    const [result] = await postBills(w.ctx, [bill.id], { id: w.staff.id });
    expect(result.status).toBe("posted");
    // the question Reckon was asked named this bill's supplier and its Ref No.
    const asked = w.processed.find((xml) => xml.includes("BillQueryRq"))!;
    expect(asked).toContain(`<EntityFilter><ListID>${vendorId(w, MALLEE)}</ListID></EntityFilter>`);
    expect(asked).toContain("<FromRefNumber>INV-79</FromRefNumber><ToRefNumber>INV-79</ToRefNumber>");
  });

  it("goes by the supplier on each bill Reckon returns, not only by the supplier it was asked about", async () => {
    const w = await world();
    enterInReckon(w, { refNumber: "INV-81" });
    const bill = await approvedBill(w, { ref_number: "INV-81" });
    // Reckon's answer to the check holds a bill with that Ref No. under another supplier
    w.rewriteAnswer = (rq, answer) => (rq.includes("AddRq") ? answer : answer.replace(`<ListID>${vendorId(w, MALLEE)}</ListID>`, `<ListID>${vendorId(w, IRONBARK)}</ListID>`));

    const [result] = await postBills(w.ctx, [bill.id], { id: w.staff.id });

    expect(result).toEqual({ bill_id: bill.id, status: "posted", message: null, check_in_reckon: null });
  });

  it("marks a bill as sent, without sending, when Reckon holds it under one of the bill's own earlier markers", async () => {
    const w = await world();
    const bill = await approvedBill(w, { ref_number: "INV-80", status: "post_failed", post_error: "An earlier send was written off." });
    // an earlier send that was given up on although it had in fact gone through
    const earlier = await w.repo.createAttempt({
      bill_id: bill.id,
      batch_id: "earlier-batch",
      marker: "GTB-7K2M9QXA",
      outcome: "failed",
      request_id: null,
      http_status: null,
      status_code: null,
      status_message: "Not found in Reckon after the waiting period.",
      txn_id: null,
      started_by: w.admin.id,
    });
    const rs = enterInReckon(w, { refNumber: "INV-80", memo: "GTB-7K2M9QXA | PO 1", expenseLines: [{ account: { fullName: "Freight:Inbound" }, amount: 10000, taxCode: "NCG" }] });
    const txnId = w.company.bills[0].txnId;
    expect(rs.statusSeverity).not.toBe("Error");

    const [result] = await postBills(w.ctx, [bill.id], { id: w.staff.id });

    expect(result.status).toBe("posted");
    expect(result.message).toMatch(/already in Reckon from an earlier send/);
    expect(w.company.bills).toHaveLength(1);
    expect(processedWith(w, "BillAddRq")).toBe(0);
    const after = await fresh(w, bill.id);
    expect(after.reckon_txn_id).toBe(txnId);
    expect(after.reckon_total_cents).toBe(11000);
    expect(after.post_error).toBeNull();
    // credited to whoever sent it the first time, and the old attempt is the one that succeeded
    expect(after.posted_by).toBe(w.admin.id);
    const attempts = await attemptsOf(w, bill.id);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ id: earlier.id, outcome: "succeeded", txn_id: txnId });
  });

  it("sends nothing and puts the bills back to approved when the duplicate check cannot be completed", async () => {
    const w = await world();
    const bill = await approvedBill(w);
    // the answer to the duplicate check is lost on the way back
    w.mock.setBehaviour({ dropResponse: true });

    const [result] = await postBills(w.ctx, [bill.id], { id: w.staff.id });

    expect(result.status).toBe("approved");
    expect(result.message).toMatch(/nothing was sent/);
    expect(isStaffSentence(result.message)).toBe(true);
    expect(processedWith(w, "BillAddRq")).toBe(0);
    expect(w.company.bills).toHaveLength(0);
    expect(await attemptsOf(w, bill.id)).toHaveLength(0);
    expect((await fresh(w, bill.id)).status).toBe("approved");
  });

  it("holds back a bill whose part of the check Reckon left unanswered, and still sends the ones it answered", async () => {
    const w = await world();
    const unanswered = await approvedBill(w);
    const answered = await approvedBill(w);
    // the answer to the duplicate check comes back without the part for the first bill
    w.rewriteAnswer = (rq, answer) => (rq.includes("AddRq") ? answer : answer.replace(new RegExp(`<BillQueryRs requestID="${unanswered.id}"[^>]*/>`), ""));

    const results = await postBills(w.ctx, [unanswered.id, answered.id], { id: w.staff.id });

    expect(results[0].status).toBe("approved");
    expect(results[0].message).toMatch(/did not say whether it already has this one/);
    expect(isStaffSentence(results[0].message)).toBe(true);
    expect(results[1]).toEqual({ bill_id: answered.id, status: "posted", message: null, check_in_reckon: null });
    expect(w.company.bills.map((b) => b.refNumber)).toEqual([answered.ref_number]);
    expect(await attemptsOf(w, unanswered.id)).toHaveLength(0);
  });

  it("does not send a bill unchecked when Reckon answers its part of the check with an error", async () => {
    const w = await world();
    const bill = await approvedBill(w);
    w.rewriteAnswer = (rq, answer) =>
      rq.includes("AddRq")
        ? answer
        : answer.replace(/<BillQueryRs([^>]*)statusCode="\d+" statusSeverity="\w+" statusMessage="[^"]*"/, '<BillQueryRs$1statusCode="3120" statusSeverity="Error" statusMessage="Object specified in the request cannot be found."');

    const [result] = await postBills(w.ctx, [bill.id], { id: w.staff.id });

    expect(result.status).toBe("post_failed");
    expect(result.message).toMatch(/could not look up this supplier's existing bills/);
    expect(result.message).toMatch(/Refresh the lists from Reckon in Settings/);
    expect(isStaffSentence(result.message)).toBe(true);
    expect(processedWith(w, "BillAddRq")).toBe(0);
    expect(w.company.bills).toHaveLength(0);
    expect(await attemptsOf(w, bill.id)).toHaveLength(0);
  });

  it("records a duplicate check Reckon is still working on, so it is collected before anything else is sent", async () => {
    const w = await world({ behaviour: { processingMs: 120, pendingAfterMs: 20 } });
    const bill = await approvedBill(w);

    const [result] = await postBills(w.ctx, [bill.id], { id: w.staff.id });

    expect(result.status).toBe("approved");
    expect(result.message).toMatch(/nothing was sent/);
    const conn = await w.repo.getConnection();
    expect(conn.pending_request_id).not.toBeNull();
    expect(conn.pending_request_purpose).toBe("duplicate_check");
    expect(processedWith(w, "BillAddRq")).toBe(0);
    // while that is outstanding, nothing new goes to Reckon
    await expect(postBills(w.ctx, [bill.id], { id: w.staff.id })).rejects.toMatchObject({ code: "busy" });
    expect(posts(w)).toHaveLength(1);
  });
});

describe("Reckon refusing one bill of a batch", () => {
  it("fails that bill only, with Reckon's reason, and posts the others", async () => {
    const w = await world();
    const good = await approvedBill(w);
    // an account the app still lists but Reckon no longer has (deleted there since the last refresh of the lists)
    const gone = "80000999-1700000999";
    await w.repo.syncAccounts([{ list_id: gone, full_name: "Sundry Expenses", account_type: "Expense", account_number: null, tax_code: null, description: null, is_active: true }], false);
    const bad = await approvedBill(w, { lines: [line(w, { account_list_id: gone })] });
    const alsoGood = await approvedBill(w, { supplier: IRONBARK });

    const results = await postBills(w.ctx, [good.id, bad.id, alsoGood.id], { id: w.staff.id });

    expect(results.map((r) => r.status)).toEqual(["posted", "post_failed", "posted"]);
    expect(results[1].message).toMatch(/Reckon would not create this bill/);
    expect(results[1].message).toMatch(/Refresh the lists from Reckon/);
    expect(isStaffSentence(results[1].message)).toBe(true);
    expect(w.company.bills.map((b) => b.refNumber).sort()).toEqual([good.ref_number, alsoGood.ref_number].sort());
    const [attempt] = await attemptsOf(w, bad.id);
    expect(attempt.outcome).toBe("failed");
    expect(attempt.status_code).not.toBe(0);
    expect(attempt.resolved_at).not.toBeNull();
    expect((await w.repo.listEvents(bad.id)).map((e) => e.type)).toContain("post_failed");
    // a complete answer from Reckon is not a strike against the connection
    expect((await w.repo.getConnection()).consecutive_errors).toBe(0);

    // once the bill is fixed AND approved again as it now stands, it can be sent again, with a new marker.
    // Fixing it alone is not enough: a save puts it back to be checked, and "Send again" sends nothing for it.
    const fixedOnly = await saveBillEdits(w.ctx, bad.id, { version: (await fresh(w, bad.id)).version, patch: {}, lines: [line(w)] }, w.staff.id);
    expect(fixedOnly.bill.status).toBe("needs_review");
    const [notYet] = await postBills(w.ctx, [bad.id], { id: w.staff.id });
    expect(notYet).toMatchObject({ bill_id: bad.id, status: "needs_review", message: "This bill has not been approved yet, so it was not sent." });
    expect(await attemptsOf(w, bad.id)).toHaveLength(1);
    expect(processedWith(w, "BillAddRq")).toBe(1); // the one document that carried all three bills, and nothing since
    expect((await approveAgain(w, bad.id)).bill.status).toBe("approved");
    const [again] = await postBills(w.ctx, [bad.id], { id: w.staff.id });
    expect(again.status).toBe("posted");
    const attempts = await attemptsOf(w, bad.id);
    expect(attempts.map((a) => a.outcome)).toEqual(["failed", "succeeded"]);
    expect(attempts[0].marker).not.toBe(attempts[1].marker);
  });
});

describe("checking Reckon's total after sending (R8)", () => {
  it("leaves the bill posted and says so plainly, with both figures, when Reckon's total differs", async () => {
    // The fake does what Reckon documents: on an account with a default tax code it ignores the GST it is given.
    const w = await world({ company: { ignoreTaxAmountWhenDefaultTaxCode: true } });
    const bill = await approvedBill(w, {
      supplier: "Bass Coast Energy",
      lines: [line(w, { description: "Electricity", amount_ex_cents: 10000, gst_cents: 1001, account_list_id: accountId(w, ELECTRICITY) })],
    });
    expect(bill.total_cents).toBe(11001);

    const [result] = await postBills(w.ctx, [bill.id], { id: w.staff.id });

    expect(result.status).toBe("posted");
    expect(result.message).toMatch(/totals differ/);
    expect(result.message).toContain("$110.00");
    expect(result.message).toContain("$110.01");
    expect(isStaffSentence(result.message)).toBe(true);
    const after = await fresh(w, bill.id);
    expect(after.status).toBe("posted");
    expect(after.reckon_total_cents).toBe(11000);
    expect(after.total_cents).toBe(11001);
    expect(after.post_error).toBe(result.message);
    expect(inReckon(w, bill.ref_number!).total).toBe(11000);
    const posted = (await w.repo.listEvents(bill.id)).find((e) => e.type === "posted");
    expect(posted?.detail).toMatch(/totals differ/);
  });

  it("says nothing when the totals agree", async () => {
    const w = await world({ company: { ignoreTaxAmountWhenDefaultTaxCode: false } });
    const bill = await approvedBill(w, {
      supplier: "Bass Coast Energy",
      lines: [line(w, { description: "Electricity", amount_ex_cents: 10000, gst_cents: 1001, account_list_id: accountId(w, ELECTRICITY) })],
    });
    const [result] = await postBills(w.ctx, [bill.id], { id: w.staff.id });
    expect(result).toEqual({ bill_id: bill.id, status: "posted", message: null, check_in_reckon: null });
    expect((await fresh(w, bill.id)).reckon_total_cents).toBe(11001);
  });
});

describe("a request document that fails its checks (R7)", () => {
  it("is never sent: the bill fails with a message to contact support, and the problem is logged", async () => {
    const w = await world();
    const good = await approvedBill(w);
    const bad = await approvedBill(w);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    // The builders refuse everything they can, so the only way to see the last check work is a builder with a fault
    // in it: here it hands back a request with an element qbXML does not have. validateRequest must stop it.
    const qbxml = await import("@/lib/reckon/qbxml");
    const real = qbxml.billAddRq;
    vi.spyOn(qbxml, "billAddRq").mockImplementation((input) => {
      const node = real(input);
      if (input.refNumber !== bad.ref_number) return node;
      const add = node.children![0];
      return { ...node, children: [{ ...add, children: [...add.children!, { name: "NotAnElement", text: "x" }] }] };
    });

    const results = await postBills(w.ctx, [good.id, bad.id], { id: w.staff.id });

    expect(results[0].status).toBe("posted");
    expect(results[1].status).toBe("post_failed");
    expect(results[1].message).toMatch(/Contact support/);
    expect(isStaffSentence(results[1].message)).toBe(true);
    // nothing of the bad bill ever left the app
    expect(w.processed.some((xml) => xml.includes("NotAnElement"))).toBe(false);
    expect(w.processed.some((xml) => xml.includes("<BillAddRq") && xml.includes(`>${bad.ref_number}<`))).toBe(false);
    expect(w.company.bills.map((b) => b.refNumber)).toEqual([good.ref_number]);
    const [attempt] = await attemptsOf(w, bad.id);
    expect(attempt.outcome).toBe("failed");
    expect(attempt.status_message).toMatch(/^Not sent:/);
    expect(errors).toHaveBeenCalled();
    expect((await fresh(w, bad.id)).post_error).toBe(results[1].message);
  });
});
