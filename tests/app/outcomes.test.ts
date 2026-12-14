/**
 * What becomes of a send that does not end with a plain answer: Reckon still working (pending), no answer at all
 * (unknown), a server stopped mid-send, and the checks against Reckon that settle them. Also the rules that keep
 * requests apart: one at a time, nothing new while one is outstanding, and never past the life of the function.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { postBills, UNCONFIRMED_MESSAGE } from "@/lib/bills/posting";
import { tickedCodes } from "@/lib/bills/ticks";
import { reconcileBill, reconcileOutstanding } from "@/lib/bills/reconcile";
import * as client from "@/lib/reckon/client";
import { companyQueryRq } from "@/lib/reckon/qbxml";
import { ReckonCallError, ReckonNotReadyError, runQbxml, testConnection } from "@/lib/reckon/session";
import { NO_TIME_TO_REFRESH, syncReferenceData } from "@/lib/reckon/sync";
import { tick } from "@/lib/tick";
import type { BillWithLines } from "@/lib/types";
import { approveAgain, approvedBill, attemptsOf, closeWorlds, enterInReckon, fresh, inReckon, isStaffSentence, MINUTE, posts, processedWith, sleep, world, type World } from "./helpers";

afterEach(async () => {
  vi.restoreAllMocks();
  await closeWorlds();
});

/** Changes the mock just as the document of bills is about to leave (the duplicate check before it is left alone). */
function whenBillsLeave(w: World, change: () => void): void {
  w.beforeSend = (out) => {
    if (out.qbxml?.includes("AddRq")) change();
  };
}

/** Back to a Reckon that answers at once, with nothing more changed as requests leave. */
const back = (w: World) => {
  w.beforeSend = null;
  w.mock.setBehaviour({ processingMs: 0, pendingAfterMs: 150_000 });
};

/** A bill sent with the answer lost on the way back: Reckon has it, the app does not know. */
async function sentWithoutAnswer(w: World): Promise<BillWithLines> {
  const bill = await approvedBill(w);
  whenBillsLeave(w, () => w.mock.setBehaviour({ dropResponse: true }));
  const [result] = await postBills(w.ctx, [bill.id], { id: w.staff.id });
  w.beforeSend = null;
  expect(result.status).toBe("post_unknown");
  return bill;
}

/** A bill whose request never reached Reckon, though the app cannot tell: a gateway in between gave up. */
async function sentIntoTheVoid(w: World): Promise<BillWithLines> {
  const bill = await approvedBill(w);
  whenBillsLeave(w, () => w.mock.setBehaviour({ forceStatus: 504 }));
  const [result] = await postBills(w.ctx, [bill.id], { id: w.staff.id });
  w.beforeSend = null;
  expect(result.status).toBe("post_unknown");
  return bill;
}

describe("Reckon still working on a send (pending)", () => {
  it("keeps the bill in posting, never sends the document again, and the tick collects the answer", async () => {
    const w = await world();
    const bill = await approvedBill(w);
    const other = await approvedBill(w);
    whenBillsLeave(w, () => w.mock.setBehaviour({ processingMs: 250, pendingAfterMs: 20 }));

    const [result] = await postBills(w.ctx, [bill.id], { id: w.staff.id });
    back(w);

    expect(result.status).toBe("posting");
    expect(result.message).toMatch(/still working/);
    expect(result.message).toMatch(/Do not send it again/);
    let [attempt] = await attemptsOf(w, bill.id);
    expect(attempt.outcome).toBe("pending");
    expect(attempt.request_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(attempt.http_status).toBe(202);
    expect((await fresh(w, bill.id)).status).toBe("posting");

    // R6: nothing new is submitted while that is outstanding
    await expect(postBills(w.ctx, [other.id], { id: w.staff.id })).rejects.toMatchObject({ code: "busy", userMessage: expect.stringMatching(/still working on the last request/) });
    expect((await fresh(w, other.id)).status).toBe("approved");
    expect((await testConnection(w.ctx)).ok).toBe(false);
    // ... however long Reckon takes: a send it is still working on does not go stale the way an interrupted one does
    w.advance(7 * MINUTE);
    await expect(postBills(w.ctx, [other.id], { id: w.staff.id })).rejects.toMatchObject({ code: "busy" });
    expect((await fresh(w, other.id)).status).toBe("approved");
    const sentSoFar = posts(w).length;

    // polling is always allowed: Reckon has not finished, so nothing changes yet
    const early = await tick(w.ctx);
    expect(early).toEqual({ changed: 0, in_flight: 1 });
    expect((await fresh(w, bill.id)).status).toBe("posting");

    await sleep(350);
    const later = await tick(w.ctx);
    expect(later).toEqual({ changed: 1, in_flight: 0 });

    const after = await fresh(w, bill.id);
    expect(after.status).toBe("posted");
    expect(after.reckon_txn_id).toBe(inReckon(w, bill.ref_number!).txnId);
    expect(after.reckon_total_cents).toBe(11000);
    expect(after.posted_by).toBe(w.staff.id);
    [attempt] = await attemptsOf(w, bill.id);
    expect(attempt.outcome).toBe("succeeded");
    // the document went to Reckon once, and collecting the answer sent nothing new
    expect(processedWith(w, "BillAddRq")).toBe(1);
    expect(posts(w)).toHaveLength(sentSoFar);
    expect(w.company.bills).toHaveLength(1);

    // and with nothing outstanding, sending works again
    const [next] = await postBills(w.ctx, [other.id], { id: w.staff.id });
    expect(next.status).toBe("posted");
  });

  it("applies each bill's own answer when a pending document held a bill Reckon refused", async () => {
    const w = await world();
    const good = await approvedBill(w);
    const gone = "80000999-1700000999";
    await w.repo.syncAccounts([{ list_id: gone, full_name: "Sundry Expenses", account_type: "Expense", account_number: null, tax_code: null, description: null, is_active: true }], false);
    const bad = await approvedBill(w, { lines: [{ position: 0, description: "Sundries", quantity: null, unit_price: null, amount_ex_cents: 5000, gst_cents: 500, tax_code: "NCG", target: "account", account_list_id: gone, item_list_id: null, class_list_id: null }] });
    whenBillsLeave(w, () => w.mock.setBehaviour({ processingMs: 60, pendingAfterMs: 10 }));

    const results = await postBills(w.ctx, [good.id, bad.id], { id: w.staff.id });
    back(w);
    expect(results.map((r) => r.status)).toEqual(["posting", "posting"]);

    await sleep(120);
    expect(await tick(w.ctx)).toEqual({ changed: 2, in_flight: 0 });
    expect((await fresh(w, good.id)).status).toBe("posted");
    const failed = await fresh(w, bad.id);
    expect(failed.status).toBe("post_failed");
    expect(failed.post_error).toMatch(/Reckon would not create this bill/);
  });

  it("checks Reckon for the bill when Reckon no longer knows the RequestId", async () => {
    const w = await world();
    const bill = await approvedBill(w);
    whenBillsLeave(w, () => w.mock.setBehaviour({ processingMs: 60, pendingAfterMs: 10 }));
    await postBills(w.ctx, [bill.id], { id: w.staff.id });
    back(w);
    const [attempt] = await attemptsOf(w, bill.id);
    // Reckon has lost the request (the mock is told about one it never issued)
    await w.repo.updateAttempt(attempt.id, { request_id: "9999da23-b388-43d6-9832-59bcebeedda0" });
    await sleep(120);

    const result = await tick(w.ctx);

    // the bill did go in, and the check by marker finds it; nothing is sent again
    expect(result.in_flight).toBe(0);
    expect(result.changed).toBeGreaterThanOrEqual(1);
    const after = await fresh(w, bill.id);
    expect(after.status).toBe("posted");
    expect(after.reckon_txn_id).toBe(inReckon(w, bill.ref_number!).txnId);
    expect(processedWith(w, "BillAddRq")).toBe(1);
    expect(w.company.bills).toHaveLength(1);
  });
});

describe("no answer from Reckon (unknown)", () => {
  it("finds the bill in Reckon by its marker and marks it as sent, creating nothing new", async () => {
    const w = await world();
    const bill = await sentWithoutAnswer(w);

    // Reckon has it; the app does not know yet
    expect(w.company.bills).toHaveLength(1);
    const waiting = await fresh(w, bill.id);
    expect(waiting.status).toBe("post_unknown");
    expect(waiting.post_error).toBe(UNCONFIRMED_MESSAGE);
    expect(isStaffSentence(waiting.post_error)).toBe(true);
    expect((await attemptsOf(w, bill.id))[0].outcome).toBe("unknown");

    // it is never sent again on a guess
    const [again] = await postBills(w.ctx, [bill.id], { id: w.staff.id });
    expect(again.status).toBe("post_unknown");
    expect(again.message).toMatch(/will not be sent again/);
    expect(processedWith(w, "BillAddRq")).toBe(1);

    expect(await tick(w.ctx)).toEqual({ changed: 1, in_flight: 0 });

    const after = await fresh(w, bill.id);
    expect(after.status).toBe("posted");
    expect(after.reckon_txn_id).toBe(inReckon(w, bill.ref_number!).txnId);
    expect(after.reckon_total_cents).toBe(11000);
    expect(after.posted_by).toBe(w.staff.id);
    expect(after.post_error).toBeNull();
    const [attempt] = await attemptsOf(w, bill.id);
    expect(attempt).toMatchObject({ outcome: "succeeded", txn_id: after.reckon_txn_id });
    expect(w.company.bills).toHaveLength(1);
    expect(processedWith(w, "BillAddRq")).toBe(1);
    expect((await w.repo.listEvents(bill.id)).map((e) => e.type)).toContain("reconciled");
  });

  it("reconcileBill settles one bill on request", async () => {
    const w = await world();
    const bill = await sentWithoutAnswer(w);
    const after = await reconcileBill(w.ctx, bill.id);
    expect(after.status).toBe("posted");
    expect(after.reckon_txn_id).toBe(inReckon(w, bill.ref_number!).txnId);
    expect(w.company.bills).toHaveLength(1);
    // a bill with nothing unconfirmed is returned as it is, without asking Reckon
    const sent = posts(w).length;
    expect((await reconcileBill(w.ctx, bill.id)).status).toBe("posted");
    expect(posts(w)).toHaveLength(sent);
  });

  it("when Reckon never received it: stays unconfirmed until the waiting period passes, then fails, then a resend works", async () => {
    const w = await world();
    // the waiting period is the one in Settings, not a figure built into the code
    const grace = (await w.repo.saveSettings({ unknown_grace_minutes: 20 })).unknown_grace_minutes;
    expect(grace).toBe(20);
    const bill = await sentIntoTheVoid(w);
    expect(w.company.bills).toHaveLength(0);

    // checked straight away: not there, but Reckon may still be working, so it is left alone
    expect(await tick(w.ctx)).toEqual({ changed: 0, in_flight: 1 });
    expect((await fresh(w, bill.id)).status).toBe("post_unknown");
    expect((await attemptsOf(w, bill.id))[0].outcome).toBe("unknown");
    const queries = processedWith(w, "BillQueryRq");

    // Reckon is asked at most once a minute, however often the tick runs
    await tick(w.ctx);
    await tick(w.ctx);
    expect(processedWith(w, "BillQueryRq")).toBe(queries);
    w.advance(MINUTE + 1000);
    expect(await tick(w.ctx)).toEqual({ changed: 0, in_flight: 1 });
    expect(processedWith(w, "BillQueryRq")).toBe(queries + 1);

    // one second short of the waiting period: still left alone
    w.advance(grace * MINUTE - (MINUTE + 1000) - 1000);
    expect(await tick(w.ctx)).toEqual({ changed: 0, in_flight: 1 });
    expect((await fresh(w, bill.id)).status).toBe("post_unknown");

    w.advance(MINUTE + 2000);
    expect(await tick(w.ctx)).toEqual({ changed: 1, in_flight: 0 });
    const failed = await fresh(w, bill.id);
    expect(failed.status).toBe("post_failed");
    expect(failed.post_error).toMatch(/safe to send it again/);
    expect(isStaffSentence(failed.post_error)).toBe(true);
    const [gaveUp] = await attemptsOf(w, bill.id);
    expect(gaveUp.outcome).toBe("failed");
    expect(gaveUp.resolved_at).not.toBeNull();
    expect(w.company.bills).toHaveLength(0);

    const [resent] = await postBills(w.ctx, [bill.id], { id: w.staff.id });
    expect(resent).toEqual({ bill_id: bill.id, status: "posted", message: null, check_in_reckon: null });
    expect(w.company.bills).toHaveLength(1);
    const attempts = await attemptsOf(w, bill.id);
    expect(attempts.map((a) => a.outcome)).toEqual(["failed", "succeeded"]);
    expect(inReckon(w, bill.ref_number!).memo!.startsWith(attempts[1].marker)).toBe(true);
  });

  it("a person who has looked in Reckon can end the wait, but only once Reckon has confirmed the bill is not there", async () => {
    const w = await world();
    const missing = await sentIntoTheVoid(w);
    const present = await sentWithoutAnswer(w);

    const gaveUp = await reconcileBill(w.ctx, missing.id, { giveUp: true });
    expect(gaveUp.status).toBe("post_failed");
    expect(gaveUp.post_error).toMatch(/safe to send it again/);

    // "it is not there" from a person does not outvote Reckon holding the bill under our marker
    const found = await reconcileBill(w.ctx, present.id, { giveUp: true });
    expect(found.status).toBe("posted");
    expect(w.company.bills).toHaveLength(1);
  });

  it("leaves everything as it is while Reckon cannot answer, however long that takes", async () => {
    const w = await world({ behaviour: { blockAfterErrors: 0 } });
    const grace = (await w.repo.getSettings()).unknown_grace_minutes;
    const bill = await sentIntoTheVoid(w);
    w.advance((grace + 5) * MINUTE);
    const before = { bill: await fresh(w, bill.id), attempts: await attemptsOf(w, bill.id) };

    // someone has the company file open in single-user mode
    w.mock.setBehaviour({ singleUserMode: true });
    expect(await tick(w.ctx)).toEqual({ changed: 0, in_flight: 1 });
    await expect(reconcileBill(w.ctx, bill.id)).rejects.toMatchObject({ code: "failed", userMessage: expect.stringMatching(/single-user mode/) });
    await expect(reconcileBill(w.ctx, bill.id, { giveUp: true })).rejects.toBeInstanceOf(ReckonCallError);
    expect({ bill: await fresh(w, bill.id), attempts: await attemptsOf(w, bill.id) }).toEqual(before);

    // Reckon answers, but with an error for this bill's query
    w.mock.setBehaviour({ singleUserMode: false });
    w.rewriteAnswer = (_rq, answer) => answer.replace(/<BillQueryRs([^>]*)statusCode="\d+" statusSeverity="\w+"/, '<BillQueryRs$1statusCode="3120" statusSeverity="Error"');
    w.advance(2 * MINUTE);
    expect(await tick(w.ctx)).toEqual({ changed: 0, in_flight: 1 });
    await expect(reconcileBill(w.ctx, bill.id, { giveUp: true })).rejects.toBeInstanceOf(ReckonCallError);
    expect({ bill: await fresh(w, bill.id), attempts: await attemptsOf(w, bill.id) }).toEqual(before);

    // the answer never arrives
    w.rewriteAnswer = null;
    w.advance(2 * MINUTE);
    w.mock.setBehaviour({ dropResponse: true });
    expect(await tick(w.ctx)).toEqual({ changed: 0, in_flight: 1 });
    expect({ bill: await fresh(w, bill.id), attempts: await attemptsOf(w, bill.id) }).toEqual(before);

    // and once Reckon can be asked, the wait is over
    w.advance(2 * MINUTE);
    expect(await tick(w.ctx)).toEqual({ changed: 1, in_flight: 0 });
    expect((await fresh(w, bill.id)).status).toBe("post_failed");
  });

  it("does not take somebody else's bill with the same Ref No. for ours", async () => {
    const w = await world();
    const grace = (await w.repo.getSettings()).unknown_grace_minutes;
    const bill = await sentIntoTheVoid(w);
    // typed into Reckon by hand meanwhile: same supplier, same Ref No., no marker of ours
    enterInReckon(w, { refNumber: bill.ref_number! });

    expect(await tick(w.ctx)).toEqual({ changed: 0, in_flight: 1 });
    w.advance((grace + 1) * MINUTE);
    await tick(w.ctx);
    const after = await fresh(w, bill.id);
    expect(after.status).toBe("post_failed");
    expect(after.reckon_txn_id).toBeNull();
  });
});

describe("sending again after a send was written off", () => {
  const NO_MATCH = 'statusCode="1" statusSeverity="Info" statusMessage="A query request did not find a matching object in QuickBooks"';
  /** Reckon holds the bill but is still writing it: for now a query for it finds nothing. */
  const notShownYet = (w: World) => {
    w.rewriteAnswer = (_rq, answer) => answer.replace(/<BillQueryRs\b([^>]*?)statusCode="[^"]*" statusSeverity="[^"]*"(?: statusMessage="[^"]*")?([^>]*?)>[\s\S]*?<\/BillQueryRs>/g, `<BillQueryRs$1${NO_MATCH}$2/>`);
  };
  const shown = (w: World) => {
    w.rewriteAnswer = null;
  };
  it("an admin marked it not sent while Reckon was still writing it: the resend finds it there and creates nothing", async () => {
    const w = await world();
    const bill = await sentWithoutAnswer(w);
    expect(w.company.bills).toHaveLength(1);
    back(w);

    notShownYet(w);
    const gaveUp = await reconcileBill(w.ctx, bill.id, { giveUp: true });
    expect(gaveUp.status).toBe("post_failed");
    expect((await attemptsOf(w, bill.id)).map((a) => a.outcome)).toEqual(["failed"]);
    shown(w);

    // the reviewer approves it again and it is sent again
    const again = await approveAgain(w, bill.id);
    expect(again.bill.status).toBe("approved");
    const [resent] = await postBills(w.ctx, [bill.id], { id: w.staff.id });

    expect(resent.status).toBe("posted");
    expect(resent.message).toMatch(/already in Reckon from an earlier send/);
    expect(w.company.bills).toHaveLength(1);
    expect(processedWith(w, "BillAddRq")).toBe(1);
    const after = await fresh(w, bill.id);
    expect(after.reckon_txn_id).toBe(inReckon(w, bill.ref_number!).txnId);
    // the send that was written off is the one that went through; no second send was ever started
    expect((await attemptsOf(w, bill.id)).map((a) => [a.outcome, a.txn_id])).toEqual([["succeeded", after.reckon_txn_id]]);
  });

  it("the waiting period ran out while Reckon was still writing it: sending it again creates nothing", async () => {
    const w = await world();
    const grace = (await w.repo.getSettings()).unknown_grace_minutes;
    const bill = await sentWithoutAnswer(w);
    back(w);

    notShownYet(w);
    w.advance((grace + 1) * MINUTE);
    expect(await tick(w.ctx)).toEqual({ changed: 1, in_flight: 0 });
    expect((await fresh(w, bill.id)).status).toBe("post_failed");
    shown(w);

    // "Send again" straight from the inbox, without opening the bill
    const [resent] = await postBills(w.ctx, [bill.id], { id: w.admin.id });
    expect(resent.status).toBe("posted");
    expect(w.company.bills).toHaveLength(1);
    expect(processedWith(w, "BillAddRq")).toBe(1);
    // and a third press changes nothing either
    const [third] = await postBills(w.ctx, [bill.id], { id: w.admin.id });
    expect(third.status).toBe("posted");
    expect(w.company.bills).toHaveLength(1);
    expect(processedWith(w, "BillAddRq")).toBe(1);
  });

  it("the same, sent again in a batch with other bills: only the others are created", async () => {
    const w = await world();
    const bill = await sentWithoutAnswer(w);
    back(w);
    notShownYet(w);
    expect((await reconcileBill(w.ctx, bill.id, { giveUp: true })).status).toBe("post_failed");
    shown(w);
    const other = await approvedBill(w);

    const results = await postBills(w.ctx, [bill.id, other.id], { id: w.staff.id });
    expect(results.map((r) => r.status)).toEqual(["posted", "posted"]);
    expect(w.company.bills.map((b) => b.refNumber).sort()).toEqual([bill.ref_number, other.ref_number].sort());
    expect(processedWith(w, "BillAddRq")).toBe(2);
  });

  for (const how of ["an admin marked it not sent", "the waiting period ran out"] as const) {
    it(`${how}, and somebody had typed the same bill into Reckon by hand: it is held back, not created a second time`, async () => {
      const w = await world();
      const grace = (await w.repo.getSettings()).unknown_grace_minutes;
      const bill = await sentIntoTheVoid(w);
      back(w);
      // typed into Reckon by hand meanwhile: same supplier, same Ref No., no marker of ours
      enterInReckon(w, { refNumber: bill.ref_number!.toLowerCase(), txnDate: "2026-12-03" });
      expect(w.company.bills).toHaveLength(1);

      if (how === "an admin marked it not sent") {
        expect((await reconcileBill(w.ctx, bill.id, { giveUp: true })).status).toBe("post_failed");
      } else {
        w.advance((grace + 1) * MINUTE);
        expect(await tick(w.ctx)).toEqual({ changed: 1, in_flight: 0 });
      }
      const failed = await fresh(w, bill.id);
      expect(failed.status).toBe("post_failed");
      expect(failed.reckon_txn_id).toBeNull();

      // sent again as it stands, and again after being approved again without ticking anything
      const [resent] = await postBills(w.ctx, [bill.id], { id: w.staff.id });
      expect(resent.status).toBe("post_failed");
      expect(resent.message).toMatch(/Reckon already has a bill from this supplier with Ref No\. .*tick the duplicate warning/);
      expect(isStaffSentence(resent.message)).toBe(true);
      const refused = await approveAgain(w, bill.id, { leaveUnticked: ["duplicate_in_reckon"] });
      // (an approval that is turned down has still saved the bill, so it is back to be checked and cannot be sent as it is)
      expect(refused.bill.status).toBe("needs_review");
      expect(refused.bill.approved_version).toBeNull();
      expect(refused.stoppedBy).toEqual(["duplicate_in_reckon"]);
      expect((await postBills(w.ctx, [bill.id], { id: w.staff.id }))[0].status).toBe("needs_review");
      expect(w.company.bills).toHaveLength(1);
      expect(processedWith(w, "BillAddRq")).toBe(0); // the app has created nothing; the one bill there was typed by hand

      // only a person saying it really is a separate bill lets it through
      const ticked = await approveAgain(w, bill.id);
      expect(ticked.bill.status).toBe("approved");
      expect(tickedCodes(ticked.bill.acknowledged_warnings)).toContain("duplicate_in_reckon");
      const [sent] = await postBills(w.ctx, [bill.id], { id: w.staff.id });
      expect(sent.status).toBe("posted");
      expect(w.company.bills).toHaveLength(2);
      expect(processedWith(w, "BillAddRq")).toBe(1);
    });
  }

  it("does not mark a bill not sent, whoever asks, while Reckon shows it under the app's marker", async () => {
    const w = await world();
    const grace = (await w.repo.getSettings()).unknown_grace_minutes;
    const bill = await sentWithoutAnswer(w);
    back(w);
    w.advance((grace + 30) * MINUTE);
    const after = await reconcileBill(w.ctx, bill.id, { giveUp: true });
    expect(after.status).toBe("posted");
    const [resent] = await postBills(w.ctx, [bill.id], { id: w.staff.id });
    expect(resent.status).toBe("posted");
    expect(w.company.bills).toHaveLength(1);
    expect(processedWith(w, "BillAddRq")).toBe(1);
  });
});

describe("a server stopped in the middle of a send", () => {
  it("is recovered from the database: the bill is found in Reckon and nothing is sent twice", async () => {
    const w = await world();
    const bill = await approvedBill(w);
    const other = await approvedBill(w);
    // The answer to the send is held back for good, as it is for a server function that is killed while waiting.
    let reached!: () => void;
    const arrived = new Promise<void>((resolve) => (reached = resolve));
    let letGo!: () => void;
    const held = new Promise<void>((resolve) => (letGo = resolve));
    w.afterReceive = async (out) => {
      if (!out.qbxml?.includes("<BillAddRq")) return;
      reached();
      await held;
    };
    const stopped = postBills(w.ctx, [bill.id], { id: w.staff.id });
    await arrived;
    w.afterReceive = null;

    // what the stopped server left behind
    expect((await fresh(w, bill.id)).status).toBe("posting");
    expect((await attemptsOf(w, bill.id))[0].outcome).toBe("sending");
    expect(w.company.bills).toHaveLength(1);

    // for the first six minutes that send may still be on its way: nothing is touched and nothing new is sent
    w.advance(5 * MINUTE);
    expect(await tick(w.ctx)).toEqual({ changed: 0, in_flight: 1 });
    await expect(postBills(w.ctx, [other.id], { id: w.staff.id })).rejects.toBeInstanceOf(ReckonNotReadyError);
    expect((await fresh(w, other.id)).status).toBe("approved");

    w.advance(MINUTE + 1000);
    const result = await tick(w.ctx);
    expect(result).toEqual({ changed: 1, in_flight: 0 });
    const after = await fresh(w, bill.id);
    expect(after.status).toBe("posted");
    expect(after.reckon_txn_id).toBe(inReckon(w, bill.ref_number!).txnId);
    expect((await attemptsOf(w, bill.id))[0].outcome).toBe("succeeded");
    expect(processedWith(w, "BillAddRq")).toBe(1);

    // If the first server was only slow and wakes up now, its late answer changes nothing.
    const settled = await fresh(w, bill.id);
    letGo();
    const late = await stopped;
    expect(late[0].status).toBe("posted");
    expect(await fresh(w, bill.id)).toEqual(settled);
    expect(w.company.bills).toHaveLength(1);
    expect(await attemptsOf(w, bill.id)).toHaveLength(1);
  });

  it("when the request never reached Reckon: unconfirmed after six minutes, failed after the waiting period, then sent again", async () => {
    const w = await world();
    const grace = (await w.repo.getSettings()).unknown_grace_minutes;
    const bill = await approvedBill(w, { status: "posting" });
    await w.repo.createAttempt({
      bill_id: bill.id,
      batch_id: w.ctx.newId(),
      marker: "GTB-7K2M9QXA",
      outcome: "sending",
      request_id: null,
      http_status: null,
      status_code: null,
      status_message: null,
      txn_id: null,
      started_by: w.staff.id,
    });

    w.advance(6 * MINUTE - 1000);
    expect(await tick(w.ctx)).toEqual({ changed: 0, in_flight: 1 });
    expect((await attemptsOf(w, bill.id))[0].outcome).toBe("sending");

    w.advance(2000);
    expect(await tick(w.ctx)).toEqual({ changed: 1, in_flight: 1 });
    const unknown = await fresh(w, bill.id);
    expect(unknown.status).toBe("post_unknown");
    expect(unknown.post_error).toBe(UNCONFIRMED_MESSAGE);
    expect((await attemptsOf(w, bill.id))[0].outcome).toBe("unknown");

    w.advance(grace * MINUTE);
    expect(await tick(w.ctx)).toEqual({ changed: 1, in_flight: 0 });
    expect((await fresh(w, bill.id)).status).toBe("post_failed");

    const [resent] = await postBills(w.ctx, [bill.id], { id: w.staff.id });
    expect(resent.status).toBe("posted");
    expect(w.company.bills).toHaveLength(1);
  });

  it("puts a bill back to approved when the server stopped after locking it but before anything was sent", async () => {
    const w = await world();
    const bill = await approvedBill(w, { status: "posting" });

    w.advance(6 * MINUTE - 1000);
    expect(await tick(w.ctx)).toEqual({ changed: 0, in_flight: 1 });
    w.advance(2000);
    expect(await tick(w.ctx)).toEqual({ changed: 1, in_flight: 0 });
    expect((await fresh(w, bill.id)).status).toBe("approved");
    expect(posts(w)).toHaveLength(0);
    expect((await postBills(w.ctx, [bill.id], { id: w.staff.id }))[0].status).toBe("posted");
  });
});

describe("one request to Reckon at a time (R6)", () => {
  it("holds the reckon lock while a request is out and lets go of it afterwards", async () => {
    const w = await world();
    const bill = await approvedBill(w);
    const whileOut: boolean[] = [];
    w.beforeSend = async () => {
      whileOut.push(await w.repo.acquireLock("reckon", "another-instance", 10));
      // still held nearly five and a half minutes on: longer than a server function can live
      w.advance(329_000);
      whileOut.push(await w.repo.acquireLock("reckon", "another-instance", 10));
      w.advance(-329_000);
    };

    await postBills(w.ctx, [bill.id], { id: w.staff.id });

    expect(whileOut).toEqual([false, false, false, false]);
    expect(await w.repo.acquireLock("reckon", "another-instance", 10)).toBe(true);
  });

  it("never has two requests out at once, however many are started together", async () => {
    const w = await world({ behaviour: { processingMs: 40 } });
    let out = 0;
    let most = 0;
    w.beforeSend = () => {
      out++;
      most = Math.max(most, out);
    };
    w.afterReceive = () => {
      out--;
    };

    const answers = await Promise.all([testConnection(w.ctx), testConnection(w.ctx), testConnection(w.ctx), testConnection(w.ctx)]);

    expect(most).toBe(1);
    expect(answers.map((a) => a.ok)).toEqual([true, true, true, true]);
    expect(posts(w)).toHaveLength(4);
  });

  it("sends nothing while another instance holds the lock, and the bills go back to approved", async () => {
    const w = await world();
    const bill = await approvedBill(w);
    expect(await w.repo.acquireLock("reckon", "another-instance", 330)).toBe(true);

    const [result] = await postBills(w.ctx, [bill.id], { id: w.staff.id });

    expect(result.status).toBe("approved");
    expect(result.message).toMatch(/still working on the last request/);
    expect(posts(w)).toHaveLength(0);
    expect(await attemptsOf(w, bill.id)).toHaveLength(0);
    // a lock left by a server that stopped runs out by itself
    w.advance(331_000);
    expect((await postBills(w.ctx, [bill.id], { id: w.staff.id }))[0].status).toBe("posted");
  });
});

describe("never running past the life of the server function (R11)", () => {
  it("gives each call to Reckon no longer than the time left less ten seconds", async () => {
    const w = await world();
    const given: Array<number | undefined> = [];
    const real = client.submitQbxml;
    vi.spyOn(client, "submitQbxml").mockImplementation((cfg, token, file, qbxml, opts) => {
      given.push(opts?.timeoutMs);
      return real(cfg, token, file, qbxml, opts);
    });

    await runQbxml(w.ctx, "test", [companyQueryRq("a")]);
    await runQbxml(w.ctx, "test", [companyQueryRq("b")], { deadline: new Date(w.ctx.now().getTime() + 100_000) });
    await runQbxml(w.ctx, "test", [companyQueryRq("c")], { deadline: new Date(w.ctx.now().getTime() + 60_000) });

    // 270 seconds for the function, less the ten kept back to record the answer
    expect(given).toEqual([260_000, 90_000, 50_000]);
  });

  /** Records the time limit every call to Reckon is given (a submit and a poll), with the time left when it was made. */
  function watchTimeLimits(w: World, deadline: () => number): Array<{ call: "submit" | "poll"; given: number | undefined; left: number }> {
    const seen: Array<{ call: "submit" | "poll"; given: number | undefined; left: number }> = [];
    const submit = client.submitQbxml;
    const poll = client.pollRequest;
    vi.spyOn(client, "submitQbxml").mockImplementation((cfg, token, file, qbxml, opts) => {
      seen.push({ call: "submit", given: opts?.timeoutMs, left: deadline() - w.ctx.now().getTime() });
      return submit(cfg, token, file, qbxml, opts);
    });
    vi.spyOn(client, "pollRequest").mockImplementation((cfg, token, requestId, opts) => {
      seen.push({ call: "poll", given: opts?.timeoutMs, left: deadline() - w.ctx.now().getTime() });
      return poll(cfg, token, requestId, opts);
    });
    return seen;
  }

  /** One send Reckon is still working on and one whose answer was lost: the tick has a poll and a query to make. */
  async function somethingToCollectAndSomethingToCheck(w: World): Promise<{ pending: BillWithLines; unknown: BillWithLines }> {
    const unknown = await sentWithoutAnswer(w);
    back(w);
    const pending = await approvedBill(w);
    whenBillsLeave(w, () => w.mock.setBehaviour({ processingMs: 150, pendingAfterMs: 20 }));
    expect((await postBills(w.ctx, [pending.id], { id: w.staff.id }))[0].status).toBe("posting");
    back(w);
    await sleep(250); // Reckon has finished by now; the answer is there to collect
    return { pending, unknown };
  }

  // X-2: the housekeeping is held to the same rule as a send, against the deadline of the function it runs in.
  it("the tick gives Reckon no longer than the time left less ten seconds, whatever deadline it is run with", async () => {
    for (const budget of [270_000, 100_000, 65_000]) {
      const w = await world();
      const { pending, unknown } = await somethingToCollectAndSomethingToCheck(w);
      w.advance(2 * MINUTE); // (the check against Reckon is made at most once a minute)
      const deadline = w.ctx.now().getTime() + budget;
      const seen = watchTimeLimits(w, () => deadline);

      const answer = await tick(w.ctx, { deadline: new Date(deadline) });

      expect(seen.map((c) => c.call).sort(), String(budget)).toEqual(["poll", "submit"]);
      for (const c of seen) {
        expect(c.given, `${budget} ${c.call}`).toBeDefined();
        expect(c.given!, `${budget} ${c.call}`).toBeLessThanOrEqual(c.left - 10_000);
        expect(c.given!, `${budget} ${c.call}`).toBeGreaterThan(0);
      }
      // with time enough for both, both are settled
      expect(answer.changed, String(budget)).toBe(2);
      expect((await fresh(w, pending.id)).status).toBe("posted");
      expect((await fresh(w, unknown.id)).status).toBe("posted");
      vi.restoreAllMocks();
    }
  });

  it("the tick plans against 270 seconds when it is given no deadline, which is why its route is allowed 300", async () => {
    const w = await world();
    await somethingToCollectAndSomethingToCheck(w);
    w.advance(2 * MINUTE);
    const started = w.ctx.now().getTime();
    const seen = watchTimeLimits(w, () => started + 270_000);
    await tick(w.ctx);
    expect(seen.find((c) => c.call === "submit")?.given).toBe(260_000);
    expect(seen.find((c) => c.call === "poll")?.given).toBe(60_000); // a poll is never given longer than a minute
  });

  it("with almost no time left the tick asks Reckon nothing, changes nothing, and the next tick does the work", async () => {
    const w = await world();
    const { pending, unknown } = await somethingToCollectAndSomethingToCheck(w);
    w.advance(2 * MINUTE);
    const deadline = w.ctx.now().getTime() + 12_000;
    const seen = watchTimeLimits(w, () => deadline);

    expect(await tick(w.ctx, { deadline: new Date(deadline) })).toEqual({ changed: 0, in_flight: 2 });
    expect(seen).toEqual([]);
    expect((await fresh(w, pending.id)).status).toBe("posting");
    expect((await fresh(w, unknown.id)).status).toBe("post_unknown");
    expect((await attemptsOf(w, pending.id)).map((a) => a.outcome)).toEqual(["pending"]);

    // forty seconds left: enough to collect an answer (which changes nothing in Reckon), not enough to send a query
    const later = w.ctx.now().getTime() + 40_000;
    const collected = await tick(w.ctx, { deadline: new Date(later) });
    expect(collected.changed).toBe(1);
    expect((await fresh(w, pending.id)).status).toBe("posted");
    expect((await fresh(w, unknown.id)).status).toBe("post_unknown");
    expect(seen.map((c) => [c.call, c.given])).toEqual([["poll", 30_000]]);

    vi.restoreAllMocks();
    w.advance(2 * MINUTE);
    await tick(w.ctx);
    expect((await fresh(w, unknown.id)).status).toBe("posted");
  });

  it("the scheduled refresh of the lists shares the housekeeping's deadline, and with too little left says so without recording a failed refresh", async () => {
    const w = await world();
    await somethingToCollectAndSomethingToCheck(w);
    w.advance(2 * MINUTE);
    const before = await w.repo.getConnection();
    const started = w.ctx.now().getTime();
    const deadline = new Date(started + 270_000); // as /api/cron sets it, once, for both
    const seen = watchTimeLimits(w, () => deadline.getTime());
    // the housekeeping's check against Reckon takes 215 seconds of the 270
    w.whileProcessing = (xml) => {
      if (xml.includes("QueryRq") && !xml.includes("VendorQueryRq")) w.advance(215_000);
    };
    await tick(w.ctx, { deadline });
    w.whileProcessing = null;
    const sentBefore = posts(w).length;

    const synced = await syncReferenceData(w.ctx, { deadline });

    expect(synced).toEqual({ ok: false, pending: false, counts: null, message: NO_TIME_TO_REFRESH });
    expect(synced.message).toMatch(/not enough time/);
    expect(synced.message).toMatch(/next scheduled run/);
    expect(isStaffSentence(synced.message)).toBe(true);
    // nothing went to Reckon for it, and it is not on record as a refresh that failed
    expect(posts(w)).toHaveLength(sentBefore);
    expect(processedWith(w, "VendorQueryRq")).toBe(0);
    const after = await w.repo.getConnection();
    expect(after.last_sync_error).toBe(before.last_sync_error);
    expect(after.last_sync_error).toBeNull();
    expect(after.last_sync_at).toBe(before.last_sync_at);
    for (const c of seen) expect(c.given!).toBeLessThanOrEqual(c.left - 10_000);

    // with time in hand the same call does the refresh, inside what is left of the shared deadline
    vi.restoreAllMocks();
    const w2 = await world();
    const started2 = w2.ctx.now().getTime();
    const shared = new Date(started2 + 270_000);
    const seen2 = watchTimeLimits(w2, () => shared.getTime());
    await tick(w2.ctx, { deadline: shared });
    w2.advance(100_000);
    expect((await syncReferenceData(w2.ctx, { deadline: shared })).ok).toBe(true);
    expect(seen2.filter((c) => c.call === "submit").map((c) => c.given)).toEqual([160_000]);
  });

  it("does not start a send with less than sixty seconds left", async () => {
    const w = await world();
    await expect(runQbxml(w.ctx, "test", [companyQueryRq("a")], { deadline: new Date(w.ctx.now().getTime() + 59_000) })).rejects.toMatchObject({
      code: "busy",
      userMessage: expect.stringMatching(/not enough time/),
    });
    expect(posts(w)).toHaveLength(0);
    // and the lock was not left held
    expect(await w.repo.acquireLock("reckon", "another-instance", 10)).toBe(true);
  });

  it("does not send the bills when the duplicate check used up the time; they stay approved", async () => {
    const w = await world();
    const bill = await approvedBill(w);
    w.whileProcessing = (xml) => {
      if (xml.includes("<BillQueryRq")) w.advance(215_000); // 55 seconds of the 270 left
    };

    const [result] = await postBills(w.ctx, [bill.id], { id: w.staff.id });

    expect(result.status).toBe("approved");
    expect(result.message).toMatch(/not enough time/);
    expect(processedWith(w, "BillAddRq")).toBe(0);
    expect(await attemptsOf(w, bill.id)).toHaveLength(0);
    expect((await fresh(w, bill.id)).status).toBe("approved");
  });

  it("sends further documents only while time remains; bills not reached go back to approved untouched", async () => {
    const w = await world();
    const bills = [];
    for (let i = 0; i < 27; i++) bills.push(await approvedBill(w));
    w.whileProcessing = (xml) => {
      if (xml.includes("<BillAddRq")) w.advance(215_000);
    };

    const results = await postBills(w.ctx, bills.map((b) => b.id), { id: w.staff.id });

    expect(results.slice(0, 25).every((r) => r.status === "posted")).toBe(true);
    for (const r of results.slice(25)) {
      expect(r.status).toBe("approved");
      expect(r.message).toMatch(/not enough time/);
      const left = await fresh(w, r.bill_id);
      expect(left.post_error).toBeNull();
      expect(await attemptsOf(w, r.bill_id)).toHaveLength(0);
    }
    expect(w.company.bills).toHaveLength(25);
    expect(processedWith(w, "BillAddRq")).toBe(1);
  });
});

describe("reconcileOutstanding", () => {
  it("covers every unconfirmed send in one query document", async () => {
    const w = await world();
    const a = await sentWithoutAnswer(w);
    const b = await sentIntoTheVoid(w);
    const c = await sentWithoutAnswer(w);
    const before = posts(w).length;

    const changed = await reconcileOutstanding(w.ctx);

    expect(changed).toBe(2);
    expect(posts(w)).toHaveLength(before + 1);
    expect((await fresh(w, a.id)).status).toBe("posted");
    expect((await fresh(w, b.id)).status).toBe("post_unknown");
    expect((await fresh(w, c.id)).status).toBe("posted");
    expect(w.company.bills).toHaveLength(2);
  });
});
