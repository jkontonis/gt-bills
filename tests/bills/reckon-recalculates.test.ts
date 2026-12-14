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
import { canApprove, validateBill, type ValidateContext } from "@/lib/bills/validate";
import type { BillLine, BillWithLines, Issue } from "@/lib/types";
import { ACC_POULTRY, ACC_TAXED, ITEM_CARTON, TODAY, bill, billLine, readingOf, refData, settings, ticksFor } from "./helpers";

const CODE = "gst_override_may_be_ignored";
const bySupplier = settings({ reckon_uses_supplier_tax_code: true });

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
  it("warns on any line, whatever its account, when Reckon is set to take tax codes from its suppliers", () => {
    // the account has no default tax code, so the app used to say nothing at all
    const b = billOf([{ ...centMoved, account_list_id: ACC_POULTRY }]);
    expect(check(b)).toEqual([]);
    expect(check(b, { settings: settings({ reckon_uses_supplier_tax_code: false }) })).toEqual([]);

    const issues = check(b, { settings: bySupplier });

    expect(issues.map((i) => `${i.level}:${i.code}`)).toEqual([`warning:${CODE}`]);
    expect(issues[0]).toMatchObject({ line: 0 });
    expect(issues[0].message).toBe(
      "Line 1 (Whole birds): the GST here is $1.00, but Reckon's own sum for this line is $1.01. " +
        "Reckon is set to use supplier tax codes, and for a supplier that has a tax code of its own it ignores the GST it is given and works it out itself. " +
        "If it does that here, this bill will land in Reckon with a total of $11.06 and GST of $1.01, not the $11.05 and $1.00 shown here. " +
        "To stop this, remove the tax code from the supplier in Reckon. " +
        "Or tick this to send it as it is: the app compares the total Reckon comes back with, and will ask you to check the bill in Reckon if it is different.",
    );
    // it has to be ticked: nobody sends this bill without having been told
    expect(canApprove(issues, [])).toBe(false);
    expect(canApprove(issues, ticksFor(issues, CODE))).toBe(true);
  });

  it("warns on an item line too: the supplier's tax code is not a matter of the account", () => {
    const item = { ...centMoved, target: "item" as const, account_list_id: null, item_list_id: ITEM_CARTON };
    expect(check(billOf([item]))).toEqual([]);
    const issues = check(billOf([item]), { settings: bySupplier });
    expect(issues.map((i) => i.code)).toEqual([CODE]);
    expect(issues[0].message).toContain("a total of $11.06 and GST of $1.01, not the $11.05 and $1.00 shown here");
  });

  it("says nothing when the GST is already Reckon's own sum: there is nothing for Reckon to change", () => {
    expect(check(billOf([{ amount_ex_cents: 1006, gst_cents: 101 }]), { settings: bySupplier })).toEqual([]);
    expect(check(bill(), { settings: bySupplier })).toEqual([]);
    // a GST-free line carries no GST either way
    expect(check(billOf([{ amount_ex_cents: 1005, gst_cents: 0, tax_code: "NCF" }]), { settings: bySupplier })).toEqual([]);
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
    const issues = check(b, { settings: bySupplier });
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
    const issues = check(b, { settings: bySupplier });
    expect(issues.map((i) => i.code)).toEqual([CODE, CODE]);
    expect(issues[0].message).toContain("If it does that here, this line will land in Reckon with GST of $1.01. The bill's total ($22.10) and GST ($2.01) stay the same.");
    expect(issues[1].message).toContain("If it does that here, this line will land in Reckon with GST of $1.00. The bill's total ($22.10) and GST ($2.01) stay the same.");
  });

  it("when amounts are sent including GST, the total cannot move, and the warning says which figure does", () => {
    const gross = settings({ amounts_mode: "gross", reckon_uses_supplier_tax_code: true });
    // $10.04 + $1.01: an eleventh of $11.05 is $1.00
    const issues = check(billOf([{ amount_ex_cents: 1004, gst_cents: 101 }]), { settings: gross });
    expect(issues.map((i) => i.code)).toEqual([CODE]);
    expect(issues[0].message).toContain("the GST here is $1.01, but Reckon's own sum for this line is $1.00.");
    expect(issues[0].message).toContain("this bill will land in Reckon with GST of $1.00, not the $1.01 shown here. The total stays $11.05.");
  });

  it("calls a credit note a credit note", () => {
    const issues = check(billOf([centMoved], { doc_type: "credit", due_date: null }), { settings: bySupplier });
    expect(issues.map((i) => i.code)).toEqual([CODE]);
    expect(issues[0].message).toContain("this credit note will land in Reckon with a total of $11.06 and GST of $1.01");
    expect(issues[0].message).toContain("check the credit note in Reckon");
  });

  it("a tick given for one pair of totals does not let another through", () => {
    const first = check(billOf([centMoved]), { settings: bySupplier });
    const ticks = ticksFor(first, CODE);
    // the reviewer then changes the line: the bill would now land somewhere else
    const second = check(billOf([{ amount_ex_cents: 2005, gst_cents: 200 }]), { settings: bySupplier });
    expect(second.map((i) => i.code)).toEqual([CODE]);
    expect(second[0].message).toContain("a total of $22.06 and GST of $2.01, not the $22.05 and $2.00 shown here");
    expect(canApprove(second, ticks)).toBe(false);
    expect(canApprove(second, ticksFor(second, CODE))).toBe(true);
  });

  it("leaves a GST that is plainly wrong for its tax code to the error that already stops the bill", () => {
    const issues = check(billOf([{ amount_ex_cents: 10000, gst_cents: 500 }]), { settings: bySupplier });
    expect(issues.map((i) => `${i.level}:${i.code}`)).toEqual(["error:line_gst_mismatch"]);
  });
});
