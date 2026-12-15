/**
 * A bill that is in Reckon but not as it should be (M-2): Reckon worked the GST out itself and the total it holds is
 * not the bill's. The send must say so apart from its ordinary message, the bill must be counted and listed until a
 * person marks it as checked, and marking it must be exact about what was seen and leave a record of who did it.
 * The real code, the in-memory Repo, and the mock of Reckon with the fake company file behind it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { markCheckedInReckon } from "@/lib/bills/checked";
import { CHECKED_IN_RECKON_EVENT, needsCheckInReckon, totalsApart } from "@/lib/bills/inReckon";
import { postBills } from "@/lib/bills/posting";
import { reconcileBill } from "@/lib/bills/reconcile";
import { billAnswer, Refusal } from "@/lib/bills/service";
import type { BillWithLines } from "@/lib/types";
import { accountId, approveAgain, approvedBill, closeWorlds, copyLists, ELECTRICITY, enterInReckon, FREIGHT_IN, fresh, inReckon, isStaffSentence, line, MALLEE, processedWith, world, type World } from "./helpers";

afterEach(async () => {
  vi.restoreAllMocks();
  await closeWorlds();
});

const NO_SUCH_ID = "7b0c5a3e-52d1-4d0e-9a36-0c7f1e2d3a4b";

/** A Reckon that does what Reckon documents: on an account with a default tax code it ignores the GST it is given. */
const recalculatingWorld = () => world({ company: { ignoreTaxAmountWhenDefaultTaxCode: true } });

/** An approved electricity bill whose GST is a cent more than Reckon's own sum: $100.00 + $10.01. */
const electricityBill = (w: World, over: Parameters<typeof approvedBill>[1] = {}) =>
  approvedBill(w, {
    supplier: "Bass Coast Energy",
    lines: [line(w, { description: "Electricity", amount_ex_cents: 10000, gst_cents: 1001, account_list_id: accountId(w, ELECTRICITY) })],
    ...over,
  });

/** Sends the electricity bill; it lands in Reckon for $110.00, not $110.01. Returns the bill and the note recorded. */
async function landedForADifferentTotal(w: World): Promise<{ bill: BillWithLines; note: string }> {
  const bill = await electricityBill(w);
  const [result] = await postBills(w.ctx, [bill.id], { id: w.staff.id });
  expect(result.status).toBe("posted");
  expect(result.check_in_reckon).toBeTruthy();
  return { bill: await fresh(w, bill.id), note: result.check_in_reckon! };
}

/** The same for an electricity bill with this Ref No. */
async function landedForADifferentTotalAs(w: World, ref: string): Promise<{ bill: BillWithLines; note: string }> {
  const bill = await electricityBill(w, { ref_number: ref });
  const [result] = await postBills(w.ctx, [bill.id], { id: w.staff.id });
  expect(result.status).toBe("posted");
  expect(result.check_in_reckon).toContain(`coded to ${ELECTRICITY},`);
  return { bill: await fresh(w, bill.id), note: result.check_in_reckon! };
}

const checkedEvents = async (w: World, billId: string) => (await w.repo.listEvents(billId)).filter((e) => e.type === CHECKED_IN_RECKON_EVENT);

// ---------------------------------------------------------------------------------------------------------------------
describe("the result of a send, for a bill Reckon created with a different total", () => {
  it("says what to check in Reckon in a field of its own, with both totals", async () => {
    const w = await recalculatingWorld();
    const bill = await electricityBill(w);

    const [result] = await postBills(w.ctx, [bill.id], { id: w.staff.id });

    expect(result.status).toBe("posted");
    expect(result.check_in_reckon).toMatch(/totals differ/);
    expect(result.check_in_reckon).toContain("$110.00"); // Reckon's
    expect(result.check_in_reckon).toContain("$110.01"); // the bill's
    expect(isStaffSentence(result.check_in_reckon)).toBe(true);
    expect(result.check_in_reckon).toBe(result.message);
    const after = await fresh(w, bill.id);
    expect(after.post_error).toBe(result.check_in_reckon);
    expect(needsCheckInReckon(after)).toBe(true);
    expect(totalsApart(after)).toEqual({ ours: 11001, reckons: 11000, over: -1 });
    expect(inReckon(w, bill.ref_number!).total).toBe(11000);
  });

  it("is null for a bill that went in exactly as it was sent", async () => {
    const w = await recalculatingWorld();
    const fine = await approvedBill(w); // freight: no default tax code on the account, GST exactly 10%
    const [result] = await postBills(w.ctx, [fine.id], { id: w.staff.id });
    expect(result).toEqual({ bill_id: fine.id, status: "posted", message: null, check_in_reckon: null });
    expect(await w.repo.listPostedToCheck()).toEqual({ count: 0, bills: [] });
  });

  it("is null for a bill that was simply already in Reckon from an earlier send, although that send has a message", async () => {
    const w = await world();
    const bill = await approvedBill(w, { ref_number: "INV-80", status: "post_failed", post_error: "An earlier send was written off." });
    await w.repo.createAttempt({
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
    enterInReckon(w, { refNumber: "INV-80", memo: "GTB-7K2M9QXA | PO 1", expenseLines: [{ account: { fullName: "Freight:Inbound" }, amount: 10000, taxCode: "NCG" }] });

    const [result] = await postBills(w.ctx, [bill.id], { id: w.staff.id });

    // a message, but nothing for anyone to do: this is the case "posted with a message" must not be mistaken for
    expect(result.status).toBe("posted");
    expect(result.message).toMatch(/already in Reckon from an earlier send/);
    expect(result.check_in_reckon).toBeNull();
    expect(processedWith(w, "BillAddRq")).toBe(0);
    expect((await fresh(w, bill.id)).post_error).toBeNull();
    expect(await w.repo.listPostedToCheck()).toEqual({ count: 0, bills: [] });
  });

  it("is null for bills that are not in Reckon, whatever their message says", async () => {
    const w = await recalculatingWorld();
    const bill = await electricityBill(w, { status: "needs_review", approved_by: null, approved_at: null, approved_version: null });
    const results = await postBills(w.ctx, [bill.id, NO_SUCH_ID], { id: w.staff.id });
    expect(results.map((r) => r.status)).toEqual(["needs_review", "post_failed"]);
    expect(results.every((r) => typeof r.message === "string" && r.message.length > 0)).toBe(true);
    expect(results.map((r) => r.check_in_reckon)).toEqual([null, null]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("the bills waiting to be checked in Reckon", () => {
  it("count and list a bill from the moment it lands for a different total, among others that went in cleanly", async () => {
    const w = await recalculatingWorld();
    const clean = await approvedBill(w);
    const off = await electricityBill(w);
    expect((await w.repo.listPostedToCheck()).count).toBe(0);

    const results = await postBills(w.ctx, [clean.id, off.id], { id: w.staff.id });

    expect(results.map((r) => [r.status, r.check_in_reckon === null])).toEqual([["posted", true], ["posted", false]]);
    const waiting = await w.repo.listPostedToCheck();
    expect(waiting.count).toBe(1);
    expect(waiting.bills.map((b) => b.id)).toEqual([off.id]);
    expect(waiting.bills[0]).toMatchObject({ status: "posted", total_cents: 11001, reckon_total_cents: 11000, supplier_name: "Bass Coast Energy", post_error: results[1].check_in_reckon });
    // the counts by status know nothing of it: both bills are simply "posted" there
    expect((await w.repo.countBillsByStatus()).posted).toBe(2);
  });

  it("include a bill whose answer was lost and which is found in Reckon later with a different total", async () => {
    const w = await recalculatingWorld();
    const bill = await electricityBill(w);
    w.beforeSend = (out) => {
      if (out.qbxml?.includes("AddRq")) w.mock.setBehaviour({ dropResponse: true });
    };
    const [result] = await postBills(w.ctx, [bill.id], { id: w.staff.id });
    w.beforeSend = null;
    w.mock.setBehaviour({ dropResponse: false });
    expect(result.status).toBe("post_unknown");
    expect(result.check_in_reckon).toBeNull(); // not known to be in Reckon yet
    expect((await w.repo.listPostedToCheck()).count).toBe(0);

    // nobody is looking at a result now: the check against Reckon settles it in the background
    const after = await reconcileBill(w.ctx, bill.id);

    expect(after.status).toBe("posted");
    expect(after.reckon_total_cents).toBe(11000);
    expect(after.post_error).toMatch(/totals differ/);
    const waiting = await w.repo.listPostedToCheck();
    expect(waiting.count).toBe(1);
    expect(waiting.bills[0].id).toBe(bill.id);
  });

  it("keep what was already recorded when Reckon is then found to hold the bill twice", async () => {
    const w = await world();
    const DIFFERS = "This bill is in Reckon, but the totals differ: Reckon has $110.00 and this bill is for $110.01. Open it in Reckon and check the GST on each line.";
    const bill = await approvedBill(w, {
      ref_number: "INV-90",
      status: "posted",
      posted_by: w.staff.id,
      posted_at: w.ctx.now().toISOString(),
      reckon_txn_id: "TXN-FIRST",
      reckon_total_cents: 11000,
      total_cents: 11001,
      gst_cents: 1001,
      post_error: DIFFERS,
    });
    // a second send of the same bill that nobody heard back about, and which Reckon turns out to hold as well
    await w.repo.createAttempt({
      bill_id: bill.id,
      batch_id: "second-batch",
      marker: "GTB-7K2M9QXA",
      outcome: "unknown",
      request_id: null,
      http_status: null,
      status_code: null,
      status_message: null,
      txn_id: null,
      started_by: w.staff.id,
    });
    enterInReckon(w, { refNumber: "INV-90", memo: "GTB-7K2M9QXA", expenseLines: [{ account: { fullName: "Freight:Inbound" }, amount: 10000, taxCode: "NCG" }] });

    await reconcileBill(w.ctx, bill.id);

    const after = await fresh(w, bill.id);
    expect(after.status).toBe("posted");
    expect(after.post_error).toContain(DIFFERS);
    expect(after.post_error).toMatch(/Reckon holds this bill twice \(Ref No\. INV-90\)/);
    expect((await w.repo.listPostedToCheck()).count).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("marking a bill as checked in Reckon", () => {
  it("clears the note, keeps both totals, takes the bill off the list and records who did it and what it said", async () => {
    const w = await recalculatingWorld();
    const { bill, note } = await landedForADifferentTotal(w);
    const versionBefore = bill.version;

    const answer = await markCheckedInReckon(w.ctx, bill.id, note, w.admin.id);

    expect(answer.bill).toMatchObject({ id: bill.id, status: "posted", post_error: null, total_cents: 11001, reckon_total_cents: 11000, reckon_txn_id: bill.reckon_txn_id, version: versionBefore });
    expect(answer.bill.lines).toHaveLength(1);
    expect(Array.isArray(answer.issues)).toBe(true);
    const after = await fresh(w, bill.id);
    expect(after.post_error).toBeNull();
    expect(needsCheckInReckon(after)).toBe(false);
    expect(totalsApart(after)).toEqual({ ours: 11001, reckons: 11000, over: -1 }); // the figures still say what happened
    expect(await w.repo.listPostedToCheck()).toEqual({ count: 0, bills: [] });
    const events = await checkedEvents(w, bill.id);
    expect(events).toHaveLength(1);
    expect(events[0].actor_id).toBe(w.admin.id);
    expect(events[0].detail).toContain(note);
    expect(isStaffSentence(events[0].detail)).toBe(true);
    // nothing was sent to Reckon for it
    expect(processedWith(w, "BillAddRq")).toBe(1);
  });

  it("is not an error when someone has already marked it, and writes no second entry in the history", async () => {
    const w = await recalculatingWorld();
    const { bill, note } = await landedForADifferentTotal(w);
    await markCheckedInReckon(w.ctx, bill.id, note, w.admin.id);

    const again = await markCheckedInReckon(w.ctx, bill.id, note, w.staff.id);

    expect(again.bill).toMatchObject({ status: "posted", post_error: null });
    const events = await checkedEvents(w, bill.id);
    expect(events).toHaveLength(1);
    expect(events[0].actor_id).toBe(w.admin.id);
  });

  it("clears nothing when the bill says something other than what the person was shown", async () => {
    const w = await recalculatingWorld();
    const { bill, note } = await landedForADifferentTotal(w);
    // since the person opened the bill, something more has been recorded against it
    const more = `${note} Reckon holds this bill twice (Ref No. ${bill.ref_number}). Open the supplier in Reckon and delete one of the two.`;
    await w.repo.transitionBill(bill.id, ["posted"], "posted", { post_error: more });

    const refused = await markCheckedInReckon(w.ctx, bill.id, note, w.staff.id).catch((e: unknown) => e);

    expect(refused).toBeInstanceOf(Refusal);
    expect(refused).toMatchObject({ kind: "conflict", code: "stale" });
    expect(isStaffSentence((refused as Refusal).message)).toBe(true);
    expect((await fresh(w, bill.id)).post_error).toBe(more);
    expect((await w.repo.listPostedToCheck()).count).toBe(1);
    expect(await checkedEvents(w, bill.id)).toHaveLength(0);

    // shown the whole of it, the person can mark it
    expect((await markCheckedInReckon(w.ctx, bill.id, more, w.staff.id)).bill.post_error).toBeNull();
    expect((await w.repo.listPostedToCheck()).count).toBe(0);
  });

  it("marks once when two people press at the same moment", async () => {
    const w = await recalculatingWorld();
    const { bill, note } = await landedForADifferentTotal(w);

    const answers = await Promise.all([markCheckedInReckon(w.ctx, bill.id, note, w.staff.id), markCheckedInReckon(w.ctx, bill.id, note, w.admin.id)]);

    expect(answers.map((a) => a.bill.post_error)).toEqual([null, null]);
    expect(await checkedEvents(w, bill.id)).toHaveLength(1);
  });

  it("never clears the reason a bill was not sent: it applies only to a bill that is in Reckon", async () => {
    const w = await world();
    const WHY = "Reckon would not create this bill. Refresh the lists from Reckon in Settings, check the bill, then send it again.";
    const failed = await approvedBill(w, { status: "post_failed", post_error: WHY });
    const approved = await approvedBill(w);

    for (const bill of [failed, approved]) {
      const refused = await markCheckedInReckon(w.ctx, bill.id, WHY, w.admin.id).catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(Refusal);
      expect(refused).toMatchObject({ kind: "conflict", code: "wrong_state" });
      expect(isStaffSentence((refused as Refusal).message)).toBe(true);
    }
    expect(await fresh(w, failed.id)).toMatchObject({ status: "post_failed", post_error: WHY });
    expect(await checkedEvents(w, failed.id)).toHaveLength(0);
  });

  it("says so when the bill is not there", async () => {
    const w = await world();
    const refused = await markCheckedInReckon(w.ctx, NO_SUCH_ID, "anything", w.staff.id).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(Refusal);
    expect(refused).toMatchObject({ kind: "not_found" });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The repair of M-2's warning before the send: Reckon's "use supplier tax codes" setting alone no longer puts a bill to
// the reviewer (it did for about one clean invoice in eleven, for every supplier). A bill of the same supplier that
// has already gone into Reckon with a different total is what makes the app expect it again.
describe("before the next bill from a supplier whose last one landed with a different total", () => {
  const nextOne = (w: World, supplier: string, ref: string) =>
    approvedBill(w, {
      supplier,
      ref_number: ref,
      status: "needs_review",
      approved_by: null,
      approved_at: null,
      approved_version: null,
      // $10.05 + $1.00: Reckon's own sum is $1.01, and the account (freight) has no default tax code
      lines: [line(w, { description: "Delivery", amount_ex_cents: 1005, gst_cents: 100, account_list_id: accountId(w, FREIGHT_IN) })],
    });
  const warned = async (w: World, id: string) => (await billAnswer(w.ctx, id)).issues.filter((i) => i.code === "gst_override_may_be_ignored");

  /** The tax code Bass Coast has of its own in Reckon (set the way an admin would there). */
  const bassCoastTaxCode = (w: World, code: string | null) => {
    const list = (w.company as unknown as { vendorList: Array<{ name: string; defaultTaxCode: string | null }> }).vendorList;
    list.find((v) => v.name === "Bass Coast Energy")!.defaultTaxCode = code;
  };
  /** Bass Coast has a tax code of its own in Reckon: Reckon then works out the GST on every line of theirs itself. */
  const supplierCarriesATaxCode = (w: World) => bassCoastTaxCode(w, "NCG");
  /** A Bass Coast delivery bill sent and landed: $10.05 + $1.00 sent, $10.05 + $1.01 in Reckon. */
  const landedBySupplierCode = async (w: World, ref: string) => {
    const bill = await approvedBill(w, { supplier: "Bass Coast Energy", ref_number: ref, lines: [line(w, { description: "Delivery", amount_ex_cents: 1005, gst_cents: 100, account_list_id: accountId(w, FREIGHT_IN) })] });
    const [result] = await postBills(w.ctx, [bill.id], { id: w.staff.id });
    expect(result.status).toBe("posted");
    expect(result.check_in_reckon).toMatch(/totals differ/);
    return fresh(w, bill.id);
  };

  // Changed in the second repair round (R3-EVIDENCE): the earlier bill used to be the electricity bill, whose total
  // differed because its account (Electricity) has a default tax code. That says nothing about the supplier, and no
  // longer counts (see "a difference its account explains" below). The earlier bill here differs because the supplier
  // itself carries a tax code in Reckon.
  it("warns, naming the earlier bill, once Reckon is set to use supplier tax codes and has done so for this supplier", async () => {
    const w = await recalculatingWorld();
    await w.repo.saveSettings({ reckon_uses_supplier_tax_code: true });
    supplierCarriesATaxCode(w);
    const before = await nextOne(w, "Bass Coast Energy", "BCE-100");
    expect(await warned(w, before.id)).toEqual([]); // nothing on record yet: the setting alone says nothing about this supplier

    const earlier = await landedBySupplierCode(w, "BCE-090");

    const issues = await warned(w, before.id);
    expect(issues).toHaveLength(1);
    expect(issues[0].message).toContain(`an earlier bill from them (Ref No. ${earlier.ref_number}) went into Reckon with a total of $11.06, not the $11.05 sent.`);
    expect(issues[0].message).toContain("If the supplier has a tax code of its own in Reckon, that is the likely cause: whoever looks after Reckon can check the supplier there.");
    expect(issues[0].message).not.toContain("removing it stops this");
    expect(isStaffSentence(issues[0].message)).toBe(true);
    // another supplier's bill with the same figures is not touched by it
    const other = await nextOne(w, MALLEE, "MAL-100");
    expect(await warned(w, other.id)).toEqual([]);
    // and with the setting off, the supplier's record says nothing either
    await w.repo.saveSettings({ reckon_uses_supplier_tax_code: false });
    expect(await warned(w, before.id)).toEqual([]);
  });

  it("R3-EVIDENCE: a difference its account explains is not counted against the supplier", async () => {
    const w = await recalculatingWorld();
    await w.repo.saveSettings({ reckon_uses_supplier_tax_code: true });
    // the electricity bill lands for $110.00, not $110.01: the Electricity account has a default tax code
    const { bill: electricity } = await landedForADifferentTotal(w);
    expect(needsCheckInReckon(electricity)).toBe(true);
    const next = await nextOne(w, "Bass Coast Energy", "BCE-200");
    expect(await warned(w, next.id)).toEqual([]);
    // the electricity line of the next bill is still warned about, for its account
    const alsoPower = await approvedBill(w, { supplier: "Bass Coast Energy", ref_number: "BCE-201", status: "needs_review", approved_by: null, approved_at: null, approved_version: null, lines: [line(w, { description: "Electricity", amount_ex_cents: 10000, gst_cents: 1001, account_list_id: accountId(w, ELECTRICITY) })] });
    const onAccount = await warned(w, alsoPower.id);
    expect(onAccount).toHaveLength(1);
    expect(onAccount[0].message).toContain("Reckon ignores the GST it is given when the account has a default tax code");
  });

  it("R3-EVIDENCE: a bill marked Checked in Reckon no longer counts, nor any of the supplier's sent before it was checked", async () => {
    const w = await recalculatingWorld();
    await w.repo.saveSettings({ reckon_uses_supplier_tax_code: true });
    supplierCarriesATaxCode(w);
    const older = await landedBySupplierCode(w, "BCE-301");
    w.advance(60_000);
    const newer = await landedBySupplierCode(w, "BCE-302");
    const next = await nextOne(w, "Bass Coast Energy", "BCE-310");
    expect((await warned(w, next.id))[0].message).toContain("(Ref No. BCE-302)");

    // staff take the tax code off the supplier in Reckon, correct the newer bill there and mark it checked
    bassCoastTaxCode(w, null);
    w.advance(60_000);
    await markCheckedInReckon(w.ctx, newer.id, newer.post_error!, w.staff.id);
    expect(needsCheckInReckon(await fresh(w, older.id))).toBe(true); // still on the list to check, on its own account
    expect(await warned(w, next.id)).toEqual([]); // but it was sent before the check, so it is no evidence now

    // a bill that lands differently after the check counts again
    supplierCarriesATaxCode(w);
    w.advance(60_000);
    const later = await landedBySupplierCode(w, "BCE-303");
    expect((await warned(w, next.id))[0].message).toContain(`(Ref No. ${later.ref_number})`);
  });

  it("R3-EVIDENCE: a bill that went in on an earlier send, before it was changed here, is not counted", async () => {
    const w = await recalculatingWorld();
    await w.repo.saveSettings({ reckon_uses_supplier_tax_code: true });
    const next = await nextOne(w, "Bass Coast Energy", "BCE-400");
    // $110.00 sent, the answer lost, written off while Reckon did not show it yet, changed to $220.00 and sent again:
    // Reckon has the first send, so the bill is in Reckon for $110.00 against $220.00 here
    const bill = await approvedBill(w, { supplier: "Bass Coast Energy", ref_number: "BCE-399" });
    w.beforeSend = (out) => {
      if (out.qbxml?.includes("AddRq")) w.mock.setBehaviour({ dropResponse: true });
    };
    expect((await postBills(w.ctx, [bill.id], { id: w.staff.id }))[0].status).toBe("post_unknown");
    w.beforeSend = null;
    w.mock.setBehaviour({ dropResponse: false });
    w.rewriteAnswer = (_rq, answer) =>
      answer.replace(/<BillQueryRs\b([^>]*?)(?:\/>|>[\s\S]*?<\/BillQueryRs>)/g, (_all, attrs: string) => `<BillQueryRs requestID="${/requestID="([^"]*)"/.exec(attrs)?.[1] ?? ""}" statusCode="1" statusSeverity="Info" statusMessage="A query request did not find a matching object in QuickBooks"/>`);
    expect((await reconcileBill(w.ctx, bill.id, { giveUp: true })).status).toBe("post_failed");
    w.rewriteAnswer = null;
    const again = await approveAgain(w, bill.id, { patch: { subtotal_cents: 20000, gst_cents: 2000, total_cents: 22000 }, lines: [line(w, { amount_ex_cents: 20000, gst_cents: 2000 })] });
    expect(again.bill.status).toBe("approved");
    const [resent] = await postBills(w.ctx, [bill.id], { id: w.staff.id });
    expect(resent.check_in_reckon).toContain("went into Reckon on an earlier send");
    expect(totalsApart(await fresh(w, bill.id))).toEqual({ ours: 22000, reckons: 11000, over: -11000 });
    expect(await warned(w, next.id)).toEqual([]);
  });

  // -------------------------------------------------------------------------------------------------------------------
  // After the second attack (R3-EVIDENCE): whether the accounts explain a difference is decided when the note is
  // written, at the send, and kept on it. It used to be worked out each time from the bill's lines against today's
  // account list, and only for the 20 newest such bills.
  // -------------------------------------------------------------------------------------------------------------------
  /** The default tax code of an account in Reckon (set the way an admin would there). */
  const accountTaxCode = (w: World, fullName: string, code: string | null) => {
    (w.company as unknown as { accountList: Array<{ fullName: string; taxCode: string | null }> }).accountList.find((a) => a.fullName === fullName)!.taxCode = code;
  };

  it("R3-EVIDENCE: the note says the account explains the difference, and names it", async () => {
    const w = await recalculatingWorld();
    const { note } = await landedForADifferentTotal(w);
    expect(note).toBe(
      "This bill is in Reckon, but the totals differ: Reckon has $110.00 and this bill is for $110.01. Open it in Reckon and check the GST on each line. " +
        `The difference is exactly the GST Reckon works out itself on the lines coded to ${ELECTRICITY}, an account with a default tax code of its own in Reckon. ` +
        "To stop that happening on the next bill, remove the default tax code from the account in Reckon, then refresh the lists in Settings.",
    );
    expect(isStaffSentence(note)).toBe(true);
    // a difference the supplier's own tax code made is written as before
    supplierCarriesATaxCode(w);
    const byCode = await landedBySupplierCode(w, "BCE-500");
    expect(byCode.post_error).toBe("This bill is in Reckon, but the totals differ: Reckon has $11.06 and this bill is for $11.05. Open it in Reckon and check the GST on each line.");
  });

  it("R3-EVIDENCE: once staff remove the account's default tax code as the note says, the bill still says nothing about the supplier", async () => {
    const w = await recalculatingWorld();
    await w.repo.saveSettings({ reckon_uses_supplier_tax_code: true });
    const { bill: power } = await landedForADifferentTotal(w);
    const next = await nextOne(w, "Bass Coast Energy", "BCE-600");
    expect(await warned(w, next.id)).toEqual([]);
    // "remove the default tax code from the account in Reckon, then refresh the lists in Settings"; the note stays open
    accountTaxCode(w, ELECTRICITY, null);
    await copyLists(w);
    expect((await w.repo.getRefData({ includeInactive: true })).accounts.find((a) => a.full_name === ELECTRICITY)?.tax_code).toBeNull();
    expect(needsCheckInReckon(await fresh(w, power.id))).toBe(true);
    expect(await warned(w, next.id)).toEqual([]);
    // the next electricity bill is not warned for its account either now: the account has no default tax code
    const alsoPower = await electricityBill(w, { ref_number: "BCE-601", status: "needs_review", approved_by: null, approved_at: null, approved_version: null });
    expect(await warned(w, alsoPower.id)).toEqual([]);
  });

  it("R3-EVIDENCE: however many of them are open, bills the accounts explained are never counted against the supplier", async () => {
    const w = await recalculatingWorld();
    await w.repo.saveSettings({ reckon_uses_supplier_tax_code: true });
    for (let i = 0; i < 23; i++) {
      w.advance(60_000);
      await landedForADifferentTotalAs(w, `BCE-M${i}`);
    }
    const next = await nextOne(w, "Bass Coast Energy", "BCE-NEXT");
    expect(await warned(w, next.id)).toEqual([]);
    // nothing about those bills is looked up to know it: no bill is read again
    const reads = vi.spyOn(w.repo, "getBill");
    const events = vi.spyOn(w.repo, "listEvents");
    await billAnswer(w.ctx, next.id);
    expect(reads.mock.calls.map(([id]) => id)).toEqual([next.id]);
    expect(events).not.toHaveBeenCalled();
    // and a bill the supplier's own tax code landed differently, sent before all of them, is found behind them
    const w2 = await recalculatingWorld();
    await w2.repo.saveSettings({ reckon_uses_supplier_tax_code: true });
    bassCoastTaxCode(w2, "NCG");
    const byCode = await landedBySupplierCode(w2, "BCE-OLD");
    bassCoastTaxCode(w2, null);
    for (let i = 0; i < 23; i++) {
      w2.advance(60_000);
      await landedForADifferentTotalAs(w2, `BCE-N${i}`);
    }
    const next2 = await nextOne(w2, "Bass Coast Energy", "BCE-NEXT");
    expect((await warned(w2, next2.id))[0]?.message).toContain(`(Ref No. ${byCode.ref_number})`);
  });

  it("R3-EVIDENCE: marking a bill the accounts explained as checked does not clear the supplier's other bills", async () => {
    const w = await recalculatingWorld();
    await w.repo.saveSettings({ reckon_uses_supplier_tax_code: true });
    supplierCarriesATaxCode(w);
    const byCode = await landedBySupplierCode(w, "BCE-700");
    bassCoastTaxCode(w, null);
    w.advance(60_000);
    const { bill: power, note } = await landedForADifferentTotalAs(w, "BCE-701");
    const next = await nextOne(w, "Bass Coast Energy", "BCE-710");
    expect((await warned(w, next.id))[0].message).toContain(`(Ref No. ${byCode.ref_number})`);
    // the electricity bill is corrected in Reckon and marked checked: that is about the account, not the supplier
    w.advance(60_000);
    await markCheckedInReckon(w.ctx, power.id, note, w.staff.id);
    expect(needsCheckInReckon(await fresh(w, power.id))).toBe(false);
    expect((await warned(w, next.id))[0].message).toContain(`(Ref No. ${byCode.ref_number})`);
    // marking the supplier's own bill checked does
    w.advance(60_000);
    await markCheckedInReckon(w.ctx, byCode.id, byCode.post_error!, w.staff.id);
    expect(await warned(w, next.id)).toEqual([]);
  });

  it("R3-EVIDENCE: when the lists cannot be read at the send, the plain note is written and the bill counts", async () => {
    const w = await recalculatingWorld();
    await w.repo.saveSettings({ reckon_uses_supplier_tax_code: true });
    const bill = await electricityBill(w, { ref_number: "BCE-800" });
    const real = w.repo.getRefData.bind(w.repo);
    let calls = 0;
    // the first read of the lists after the bill is claimed (by the note) fails; everything before it works
    vi.spyOn(console, "error").mockImplementation(() => {});
    const spy = vi.spyOn(w.repo, "getRefData").mockImplementation(async (opts) => {
      if (w.mock.calls.some((c) => c.qbxml?.includes("<BillAddRq")) && calls++ === 0) throw new Error("lists unavailable");
      return real(opts);
    });
    const [result] = await postBills(w.ctx, [bill.id], { id: w.staff.id });
    spy.mockRestore();
    expect(result.check_in_reckon).toBe("This bill is in Reckon, but the totals differ: Reckon has $110.00 and this bill is for $110.01. Open it in Reckon and check the GST on each line.");
    const next = await nextOne(w, "Bass Coast Energy", "BCE-810");
    expect((await warned(w, next.id))[0].message).toContain("(Ref No. BCE-800)");
  });
});
