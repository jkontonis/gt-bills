/**
 * Review finding M-2, before the send: a bill that Reckon would land with a different total is put to the reviewer
 * with both totals, not only when the line's account has a default tax code but also when Reckon is set to take tax
 * codes from its suppliers.
 *
 * Reckon's known issue: with a default tax code on the supplier or the account, the GST sent on a bill line is ignored
 * and Reckon's own sum takes its place. The app used to know about the account only, and said the bill "may land a
 * cent or so out". It now reads Reckon's own "use supplier tax code" setting (copied with the lists into
 * settings.reckon_uses_supplier_tax_code) and says what the bill would come to.
 */
import { describe, expect, it } from "vitest";
import { EARLIER_SEND, checkItems, heldTwiceMessage, reckonCheckView, totalMismatchMessage, totalsByAccountsMessage, totalsNoteIn } from "@/lib/bills/inReckon";
import { accountsExplainingTotal, canApprove, validateBill, type ReckonLandings, type ValidateContext } from "@/lib/bills/validate";
import type { Bill, BillLine, BillWithLines, Issue } from "@/lib/types";
import { ACC_POULTRY, ACC_TAXED, ITEM_CARTON, TODAY, bill, billLine, readingOf, refData, settings, ticksFor } from "./helpers";

const CODE = "gst_override_may_be_ignored";
const bySupplier = settings({ reckon_uses_supplier_tax_code: true });
/** A bill of the supplier in Reckon with Reckon's total, carrying the note the send left on it when the totals differ. */
function landed(over: Partial<BillWithLines> & { total_cents: number; reckon_total_cents: number }): BillWithLines {
  const b = bill({ status: "posted", invoice_number: over.ref_number ?? null, ...over });
  return { ...b, post_error: over.post_error !== undefined ? over.post_error : totalMismatchMessage(b, b.reckon_total_cents!) };
}
/**
 * An earlier bill from the same supplier that went into Reckon for $110.01 when $110.00 was sent: what tells the app
 * that Reckon works this supplier's GST out again (changed in the repair of M-2: the setting alone no longer warns).
 * Changed in the second repair round (R3-EVIDENCE): it carries the note the send left on it, which nobody has marked
 * "Checked in Reckon" yet. A bill with no note open is no longer counted.
 */
const landedOut = landed({ id: "earlier-bill", ref_number: "INV-0990", invoice_number: "INV-0990", total_cents: 11000, reckon_total_cents: 11001, posted_at: "2026-11-02T01:00:00.000Z" });
const onRecord: Partial<ValidateContext> = { settings: bySupplier, duplicates: [landedOut] };

function check(b: BillWithLines, over: Partial<ValidateContext> = {}): Issue[] {
  return validateBill(b, { refData: refData(), settings: settings(), supplierSettings: null, duplicates: [], today: TODAY, businessName: "G&T Chickens Pty Ltd", ...over });
}
/** A bill of these lines ([ex, GST] in cents), read from a document that shows the same figures. */
function billOf(lines: Array<Partial<BillLine> & { amount_ex_cents: number; gst_cents: number }>, over: Partial<BillWithLines> = {}): BillWithLines {
  const ex = lines.reduce((a, l) => a + l.amount_ex_cents, 0);
  const gst = lines.reduce((a, l) => a + l.gst_cents, 0);
  return bill({
    subtotal_cents: ex,
    gst_cents: gst,
    total_cents: ex + gst,
    extraction: readingOf({ subtotal_ex_gst: ex / 100, gst_total: gst / 100, total_inc_gst: (ex + gst) / 100 }),
    lines: lines.map((l, i) => billLine({ position: i, id: `line-${i}`, ...l })),
    ...over,
  });
}
// $10.05 with $1.00 of GST: a tenth of $10.05 is $1.005, which Reckon rounds to $1.01
const centMoved = { amount_ex_cents: 1005, gst_cents: 100 };

describe("M-2: a bill Reckon would land with a different total is warned about before it is sent", () => {
  it("warns on any line, whatever its account, when Reckon takes tax codes from its suppliers and has done so for this one", () => {
    // the account has no default tax code, so the app used to say nothing at all
    const b = billOf([{ ...centMoved, account_list_id: ACC_POULTRY }]);
    expect(check(b)).toEqual([]);
    expect(check(b, { settings: settings({ reckon_uses_supplier_tax_code: false }), duplicates: [landedOut] })).toEqual([]);
    // Changed in the repair of M-2: the setting alone says nothing about this supplier (Reckon's supplier list does not
    // say which suppliers carry a tax code), and on its own it put about one clean invoice in eleven to a person. With
    // nothing on record the bill goes, and the comparison after the send asks for a check if Reckon's total differs.
    expect(check(b, { settings: bySupplier })).toEqual([]);

    const issues = check(b, onRecord);

    expect(issues.map((i) => `${i.level}:${i.code}`)).toEqual([`warning:${CODE}`]);
    expect(issues[0]).toMatchObject({ line: 0 });
    expect(issues[0].message).toBe(
      "Line 1 (Whole birds): the GST here is $1.00, but Reckon's own sum for this line is $1.01. " +
        "Reckon is set to use supplier tax codes, and for a supplier that has a tax code of its own it ignores the GST it is given and works it out itself. " +
        "That looks to be happening with this supplier: an earlier bill from them (Ref No. INV-0990) went into Reckon with a total of $110.01, not the $110.00 sent. " +
        "If it does that here, this bill will land in Reckon with a total of $11.06 and GST of $1.01, not the $11.05 and $1.00 shown here. " +
        // changed in the second repair round (R3-EVIDENCE): an earlier bill's total says the supplier's tax code is the
        // likely cause, not that it is the cause
        "If the supplier has a tax code of its own in Reckon, that is the likely cause: whoever looks after Reckon can check the supplier there. " +
        "Or tick this to send it as it is: the app compares the total Reckon comes back with, and will ask you to check the bill in Reckon if it is different.",
    );
    // it has to be ticked: nobody sends this bill without having been told
    expect(canApprove(issues, [])).toBe(false);
    expect(canApprove(issues, ticksFor(issues, CODE))).toBe(true);
  });

  it("warns on an item line too: the supplier's tax code is not a matter of the account", () => {
    const item = { ...centMoved, target: "item" as const, account_list_id: null, item_list_id: ITEM_CARTON };
    expect(check(billOf([item]))).toEqual([]);
    const issues = check(billOf([item]), onRecord);
    expect(issues.map((i) => i.code)).toEqual([CODE]);
    expect(issues[0].message).toContain("a total of $11.06 and GST of $1.01, not the $11.05 and $1.00 shown here");
  });

  it("says nothing when the GST is already Reckon's own sum: there is nothing for Reckon to change", () => {
    expect(check(billOf([{ amount_ex_cents: 1006, gst_cents: 101 }]), onRecord)).toEqual([]);
    expect(check(bill(), onRecord)).toEqual([]);
    // a GST-free line carries no GST either way
    expect(check(billOf([{ amount_ex_cents: 1005, gst_cents: 0, tax_code: "NCF" }]), onRecord)).toEqual([]);
  });

  it("an account with a default tax code: names the account and gives both totals, with the setting on or off", () => {
    const b = billOf([{ ...centMoved, account_list_id: ACC_TAXED }]);
    for (const s of [settings(), settings({ reckon_uses_supplier_tax_code: false }), bySupplier]) {
      const issues = check(b, { settings: s });
      expect(issues.map((i) => i.code)).toEqual([CODE]);
      expect(issues[0].message).toBe(
        "Line 1 (Whole birds): the GST here is $1.00, but Reckon's own sum for this line is $1.01. " +
          "Reckon ignores the GST it is given when the account has a default tax code, as Packaging does. " +
          "If it does that here, this bill will land in Reckon with a total of $11.06 and GST of $1.01, not the $11.05 and $1.00 shown here. " +
          "To stop this, remove the default tax code from that account in Reckon, then refresh the lists in Settings. " +
          "Or tick this to send it as it is: the app compares the total Reckon comes back with, and will ask you to check the bill in Reckon if it is different.",
      );
      // the old words promised "a cent or so", which is not a figure anyone can check
      expect(issues[0].message).not.toMatch(/a cent or so/);
    }
  });

  it("adds up every line Reckon would change: the totals given are what the whole bill would come to", () => {
    // three lines, each a cent under Reckon's own sum; a fourth that Reckon would leave alone
    const b = billOf([
      { ...centMoved, description: "Cartons" },
      { ...centMoved, description: "Liners" },
      { ...centMoved, description: "Tape" },
      { amount_ex_cents: 2000, gst_cents: 200, description: "Freight" },
    ]);
    const issues = check(b, onRecord);
    expect(issues.map((i) => [i.code, i.line])).toEqual([
      [CODE, 0],
      [CODE, 1],
      [CODE, 2],
    ]);
    // $50.15 + $5.00 = $55.15 here; Reckon would make the GST $5.03 and the total $55.18
    for (const i of issues) expect(i.message).toContain("will land in Reckon with a total of $55.18 and GST of $5.03, not the $55.15 and $5.00 shown here");
    expect(issues[1].message).toMatch(/^Line 2 \(Liners\): the GST here is \$1\.00, but Reckon's own sum for this line is \$1\.01\./);
  });

  it("says so when the differences cancel out: the totals stay, the GST on the line does not", () => {
    // one line a cent under Reckon's sum and one a cent over
    const b = billOf([
      { amount_ex_cents: 1005, gst_cents: 100 },
      { amount_ex_cents: 1004, gst_cents: 101 },
    ]);
    const issues = check(b, onRecord);
    expect(issues.map((i) => i.code)).toEqual([CODE, CODE]);
    expect(issues[0].message).toContain("If it does that here, this line will land in Reckon with GST of $1.01. The bill's total ($22.10) and GST ($2.01) stay the same.");
    expect(issues[1].message).toContain("If it does that here, this line will land in Reckon with GST of $1.00. The bill's total ($22.10) and GST ($2.01) stay the same.");
  });

  it("when amounts are sent including GST, the total cannot move, and the warning says which figure does", () => {
    const gross = settings({ amounts_mode: "gross", reckon_uses_supplier_tax_code: true });
    // $10.04 + $1.01: an eleventh of $11.05 is $1.00
    const issues = check(billOf([{ amount_ex_cents: 1004, gst_cents: 101 }]), { ...onRecord, settings: gross });
    expect(issues.map((i) => i.code)).toEqual([CODE]);
    expect(issues[0].message).toContain("the GST here is $1.01, but Reckon's own sum for this line is $1.00.");
    expect(issues[0].message).toContain("this bill will land in Reckon with GST of $1.00, not the $1.01 shown here. The total stays $11.05.");
  });

  it("calls a credit note a credit note", () => {
    const issues = check(billOf([centMoved], { doc_type: "credit", due_date: null }), onRecord);
    expect(issues.map((i) => i.code)).toEqual([CODE]);
    expect(issues[0].message).toContain("this credit note will land in Reckon with a total of $11.06 and GST of $1.01");
    expect(issues[0].message).toContain("check the credit note in Reckon");
  });

  it("a tick given for one pair of totals does not let another through", () => {
    const first = check(billOf([centMoved]), onRecord);
    const ticks = ticksFor(first, CODE);
    // the reviewer then changes the line: the bill would now land somewhere else
    const second = check(billOf([{ amount_ex_cents: 2005, gst_cents: 200 }]), onRecord);
    expect(second.map((i) => i.code)).toEqual([CODE]);
    expect(second[0].message).toContain("a total of $22.06 and GST of $2.01, not the $22.05 and $2.00 shown here");
    expect(canApprove(second, ticks)).toBe(false);
    expect(canApprove(second, ticksFor(second, CODE))).toBe(true);
  });

  it("counts only a bill of this supplier that is in Reckon with a total other than the one sent", () => {
    const b = billOf([centMoved]);
    const others: Array<[string, Partial<BillWithLines>]> = [
      ["another supplier's", { supplier_list_id: "S-OTHER" }],
      ["one whose totals agree", { reckon_total_cents: 11000 }],
      ["one not in Reckon", { status: "approved", reckon_total_cents: null }],
      ["one Reckon has given no total for", { reckon_total_cents: null }],
    ];
    for (const [what, over] of others) expect(check(b, { settings: bySupplier, duplicates: [{ ...landedOut, ...over }] }), what).toEqual([]);
    // the latest one is named
    const later = landed({ id: "later-bill", ref_number: "INV-0995", invoice_number: "INV-0995", total_cents: 22000, reckon_total_cents: 21999, posted_at: "2026-12-01T01:00:00.000Z" });
    const issues = check(b, { settings: bySupplier, duplicates: [landedOut, later] });
    expect(issues[0].message).toContain("an earlier bill from them (Ref No. INV-0995) went into Reckon with a total of $219.99, not the $220.00 sent.");
  });

  it("leaves a GST that is plainly wrong for its tax code to the error that already stops the bill", () => {
    const issues = check(billOf([{ amount_ex_cents: 10000, gst_cents: 500 }]), onRecord);
    expect(issues.map((i) => `${i.level}:${i.code}`)).toEqual(["error:line_gst_mismatch"]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Second repair round, R3-EVIDENCE: an earlier bill whose total in Reckon differs is evidence about the supplier only
// when nothing else explains the difference and nobody has looked at it in Reckon since.
describe("R3-EVIDENCE: which earlier bills count as evidence that Reckon works this supplier's GST out itself", () => {
  const b = billOf([{ ...centMoved, account_list_id: ACC_POULTRY }]);
  const noLandings: ReckonLandings = { checkedAt: new Map() };
  const warnedAbout = (duplicates: Bill[], landings: ReckonLandings = noLandings) =>
    check(b, { settings: bySupplier, duplicates, landings }).map((i) => /\(Ref No\. ([^)]*)\) went into Reckon/.exec(i.message)?.[1] ?? i.code);

  it("the earlier bill as it was sent counts, with or without what was looked up about it", () => {
    expect(warnedAbout([landedOut])).toEqual(["INV-0990"]);
    expect(check(b, { settings: bySupplier, duplicates: [landedOut] }).map((i) => i.code)).toEqual([CODE]);
  });

  it("a bill that went in on an earlier send, before it was changed here, does not count: the change is the difference", () => {
    const resent = landed({
      id: "resent-bill",
      ref_number: "INV-0991",
      total_cents: 22000,
      reckon_total_cents: 11000,
      posted_at: "2026-11-05T01:00:00.000Z",
      post_error: `This bill ${EARLIER_SEND}, before it was changed here, so it was not sent again. Open it in Reckon and make the same changes there, so that it matches this bill.`,
    });
    expect(warnedAbout([resent])).toEqual([]);
    // nor one Reckon holds twice
    const twice = landed({ id: "twice-bill", ref_number: "INV-0992", total_cents: 11000, reckon_total_cents: 22000, posted_at: "2026-11-06T01:00:00.000Z" });
    expect(warnedAbout([{ ...twice, post_error: heldTwiceMessage(twice) }])).toEqual([]);
    // an older bill whose note is still the totals one is found behind them
    expect(warnedAbout([resent, landedOut])).toEqual(["INV-0990"]);
  });

  // Changed after the second attack: whether the default tax codes of a bill's accounts explain its difference is
  // decided when its note is written, at the send (accountsExplainingTotal, below), and kept on the note
  // (totalsByAccountsMessage). It used to be worked out here, from the bill's lines against today's account list, so a
  // bill stopped being explained once staff removed the account's default tax code as the app told them to.
  it("a difference the note puts down to the bill's accounts does not count: that is the account, not the supplier", () => {
    const byAccount: BillWithLines = { ...landedOut, post_error: totalsByAccountsMessage(landedOut, 11001, ["Packaging"]) };
    expect(warnedAbout([byAccount])).toEqual([]);
    // whatever the accounts are today: nothing is worked out again from them
    expect(check(b, { settings: bySupplier, duplicates: [byAccount], refData: refData({ accounts: refData().accounts.map((a) => ({ ...a, tax_code: null })) }) }).map((i) => i.code)).toEqual([]);
    // the plain note counts, and an older plain one is found behind an explained one
    const older = landed({ id: "older-bill", ref_number: "INV-0980", total_cents: 5500, reckon_total_cents: 5501, posted_at: "2026-10-02T01:00:00.000Z" });
    expect(warnedAbout([byAccount, older])).toEqual(["INV-0980"]);
  });

  it("accountsExplainingTotal: the accounts whose default tax codes make Reckon's total, to the cent, or null", () => {
    // $10.05 + $1.00 on Packaging (default tax code NCG: Reckon makes the GST $1.01), and $89.95 + $9.00 on Poultry
    const lines = [
      billLine({ id: "e-0", position: 0, description: "Cartons", account_list_id: ACC_TAXED, amount_ex_cents: 1005, gst_cents: 100 }),
      billLine({ id: "e-1", position: 1, description: "Whole birds", account_list_id: ACC_POULTRY, amount_ex_cents: 8995, gst_cents: 900 }),
    ];
    const sent = { total_cents: 11000, lines };
    const ctx = { refData: refData(), settings: settings() };
    expect(accountsExplainingTotal(sent, 11001, ctx)).toEqual(["Packaging"]);
    // a cent more than the account explains: not explained (the supplier is the likely cause again)
    expect(accountsExplainingTotal(sent, 11002, ctx)).toBeNull();
    // the totals agree, or no account has a default tax code: nothing to explain, or nothing that explains it
    expect(accountsExplainingTotal(sent, 11000, ctx)).toBeNull();
    expect(accountsExplainingTotal({ ...sent, lines: lines.map((l) => ({ ...l, account_list_id: ACC_POULTRY })) }, 11001, ctx)).toBeNull();
    // amounts sent including GST keep their total: nothing there is explained by an account
    expect(accountsExplainingTotal(sent, 11001, { ...ctx, settings: settings({ amounts_mode: "gross" }) })).toBeNull();
    // never throws
    expect(accountsExplainingTotal({ total_cents: null, lines: [] }, 11001, ctx)).toBeNull();
    expect(accountsExplainingTotal({ total_cents: 11000, lines: null as never }, 11001, ctx)).toBeNull();
  });

  it("the note that puts the difference down to the accounts: its words, its kind, and the steps on the bill's screen", () => {
    const note = totalsByAccountsMessage(landedOut, 11001, ["Packaging"])!;
    expect(note).toBe(
      "This bill is in Reckon, but the totals differ: Reckon has $110.01 and this bill is for $110.00. Open it in Reckon and check the GST on each line. " +
        "The difference is exactly the GST Reckon works out itself on the lines coded to Packaging, an account with a default tax code of its own in Reckon. " +
        "To stop that happening on the next bill, remove the default tax code from the account in Reckon, then refresh the lists in Settings.",
    );
    expect(totalsByAccountsMessage(landedOut, 11001, ["Packaging", "Electricity"])).toContain("coded to Packaging and Electricity, accounts with a default tax code of their own in Reckon");
    expect(totalsByAccountsMessage(landedOut, 11001, [])).toBe(totalMismatchMessage(landedOut, 11001));
    expect(totalsByAccountsMessage(landedOut, 11000, ["Packaging"])).toBeNull();
    const posted = { ...landedOut, post_error: note };
    expect(checkItems(posted).map((i) => i.kind)).toEqual(["totals_account"]);
    expect(checkItems({ ...posted, post_error: `${note} ${heldTwiceMessage(posted)}` }).map((i) => i.kind)).toEqual(["totals_account", "held_twice"]);
    expect(checkItems(landedOut).map((i) => i.kind)).toEqual(["totals"]);
    // the screen gives the steps to correct the GST in Reckon for it, as for the plain note
    expect(reckonCheckView(posted, "Hazeldene's")?.gst?.steps.length).toBeGreaterThan(0);
    // and it can be told apart inside a history entry that quotes it
    expect(totalsNoteIn(posted, `Marked as checked in Reckon. What it said: ${note}`)).toBe("totals_account");
    expect(totalsNoteIn(posted, `Marked as checked in Reckon. What it said: ${totalMismatchMessage(posted, 11001)}`)).toBe("totals");
    expect(totalsNoteIn(posted, "Marked as checked in Reckon. What it said: something else")).toBeNull();
  });

  it("a bill marked Checked in Reckon does not count, nor any sent before it was checked; one sent after does", () => {
    // INV-0993 went in for a different total and a person has since marked it "Checked in Reckon"
    const checked = landed({ id: "checked-bill", ref_number: "INV-0993", total_cents: 5500, reckon_total_cents: 5501, posted_at: "2026-11-20T01:00:00.000Z", post_error: null });
    const checkedOn = (at: string): ReckonLandings => ({ checkedAt: new Map([[checked.id, at]]) });
    expect(warnedAbout([checked])).toEqual([]);
    expect(warnedAbout([checked], checkedOn("2026-11-25T03:00:00.000Z"))).toEqual([]);
    // the older bill's note is still open, but it was sent before the supplier was looked at in Reckon
    expect(warnedAbout([checked, landedOut], checkedOn("2026-11-25T03:00:00.000Z"))).toEqual([]);
    // without the record of the check it counts as before
    expect(warnedAbout([checked, landedOut])).toEqual(["INV-0990"]);
    // a bill that went in after the check, for a different total, counts again
    const after = landed({ id: "after-bill", ref_number: "INV-0996", total_cents: 3300, reckon_total_cents: 3301, posted_at: "2026-11-26T01:00:00.000Z" });
    expect(warnedAbout([after, checked, landedOut], checkedOn("2026-11-25T03:00:00.000Z"))).toEqual(["INV-0996"]);
    // (a check of a note that put the difference down to the bill's accounts says nothing about the supplier: such a
    // check is not in `checkedAt` at all; lib/bills/duplicates reckonLandings, tests/app/reckon-total.test.ts)
  });
});
