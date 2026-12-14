/**
 * Figures the document does not show (review findings M-1 and M-4).
 *
 * M-1: a GST the reader did not find was made up as the total less the subtotal, stored as if it had been read, and
 * the bill went through with nothing to tick. A figure the document does not print is now never taken for one it
 * does: the GST stays empty, and GST claimed on the strength of a tax code alone is put to the reviewer.
 *
 * M-4: a summary bill codes whatever its GST does not cover as GST-free. A balance brought forward, or a misread
 * figure, lands there just the same, and nothing said so. The reviewer is now told the amount, unless the document
 * itself marks that much as GST-free; and an amount due that is not the total is pointed out.
 *
 * Each block starts from the reviewers' own examples.
 */
import { describe, expect, it } from "vitest";
import { deriveBill, figuresRead, gstFreeOnDocument, type DeriveContext } from "@/lib/bills/derive";
import { canApprove, validateBill, type ValidateContext } from "@/lib/bills/validate";
import type { ExtractedInvoice } from "@/lib/extract/types";
import type { BillWithLines, Issue, LineMode, SupplierSettings } from "@/lib/types";
import { ACC_POULTRY, SUP, TODAY, bill, billLine, exLine, invoice, readingOf, refData, saved, settings, supplierSettings, ticksFor } from "./helpers";

const usual = (mode: LineMode, over: Partial<SupplierSettings> = {}) => supplierSettings({ line_mode: mode, default_account_list_id: ACC_POULTRY, ...over });
function derived(inv: ExtractedInvoice, mode: LineMode, supplier: Partial<SupplierSettings> = {}): BillWithLines {
  const ctx: DeriveContext = { documentId: "doc-1", createdBy: null, supplierListId: SUP, refData: refData(), settings: settings(), supplierSettings: usual(mode, supplier), rules: [], today: TODAY };
  return saved(deriveBill(inv, ctx));
}
function check(b: BillWithLines, over: Partial<ValidateContext> = {}): Issue[] {
  return validateBill(b, { refData: refData(), settings: settings(), supplierSettings: usual(b.line_mode), duplicates: [], today: TODAY, businessName: "G&T Chickens Pty Ltd", ...over });
}
const codes = (issues: Issue[]) => issues.map((i) => `${i.level}:${i.code}`);
const money = (b: BillWithLines) => b.lines.map((l) => [l.amount_ex_cents, l.gst_cents, l.tax_code]);
const only = (issues: Issue[], code: string) => {
  const found = issues.filter((i) => i.code === code);
  expect(found, `${code} among ${codes(issues).join(", ")}`).toHaveLength(1);
  return found[0];
};
/** Ticking every warning there is: what a reviewer in a hurry does. Errors still stop the bill. */
const everyTick = (issues: Issue[]) => ticksFor(issues, ...issues.map((i) => i.code));

const NOT_ON_DOCUMENT = "warning:gst_not_on_document";
const UNMARKED = "warning:gst_free_part_unexplained";

// ---------------------------------------------------------------------------------------------------------------------
// M-1 (blocker)
// ---------------------------------------------------------------------------------------------------------------------
describe("M-1: a GST the document does not show is never made up", () => {
  // the reviewers' document: subtotal $1,000.00, total $1,050.00, no GST printed (the $50.00 is freight)
  const noGst = (over: Partial<ExtractedInvoice> = {}) => invoice({ subtotal_ex_gst: 1000, gst_total: null, total_inc_gst: 1050, ...over });
  const goods = exLine({ description: "Goods", amount: 1000 });
  const freight = exLine({ description: "Freight", amount: 50 });

  it.each(["summary", "lines"] as const)("%s: the bill carries no GST figure, and cannot be approved until a person says how it is taxed", (mode) => {
    for (const lines of [[], [goods], [goods, freight]]) {
      const b = derived(noGst({ lines }), mode);
      expect(b.gst_cents).toBeNull(); // it used to be 5000: the total less the subtotal, stored as if printed
      expect([b.subtotal_cents, b.total_cents]).toEqual([100000, 105000]);
      // no GST is claimed and no line is given a tax code
      expect(b.lines.length).toBeGreaterThan(0);
      expect(b.lines.every((l) => l.gst_cents === 0 && l.tax_code === null)).toBe(true);
      const issues = check(b);
      expect(issues.some((i) => i.code === "line_no_tax_code")).toBe(true);
      // it used to go through with nothing to tick; now not even with everything ticked
      expect(canApprove(issues, everyTick(issues))).toBe(false);
    }
  });

  it("unmarked lines that add up to the subtotal no longer vouch for the total", () => {
    const b = derived(noGst({ lines: [goods] }), "summary");
    const issues = check(b);
    const off = only(issues, "reading_lines_mismatch");
    expect(off.message).toContain("$1,000.00");
    expect(off.message).toContain("$1,050.00");
    // (changed in the repair: "no GST is entered" read as if the bill claimed none, whatever its lines carried)
    expect(off.message).toContain("and the GST box is empty");
  });

  it("the way out is in the message: type the GST the document shows", () => {
    const b = derived(noGst(), "summary");
    expect(only(check(b), "line_no_tax_code").message).toBe(
      "Line 1 (Invoice INV-1001: goods and services) has no tax code. Choose whether it has GST or is GST-free. If the document shows a GST amount, type it into the GST box above and the line is worked out to match.",
    );
    // the hint is only for a summary with no GST entered: with a GST entered, or line by line, the box does not help
    const entered = { ...b, gst_cents: 5000 };
    expect(only(check(entered), "line_no_tax_code").message).toMatch(/GST-free\.$/);
    expect(only(check(derived(noGst({ lines: [goods] }), "lines")), "line_no_tax_code").message).toMatch(/GST-free\.$/);
  });

  it("a supplier's usual tax code may still claim GST, but the reviewer is told the document shows none and has to say", () => {
    // summary: one eleventh of the total
    const b = derived(noGst(), "summary", { default_tax_code: "NCG" });
    expect(b.gst_cents).toBeNull();
    expect(money(b)).toEqual([[95455, 9545, "NCG"]]);
    const issues = check(b);
    expect(codes(issues)).toEqual([NOT_ON_DOCUMENT]); // it used to be clean
    const told = issues[0];
    expect(told.field).toBe("gst_cents");
    expect(told.message).toBe(
      "The reader did not find a GST amount on this document, but this bill claims $95.45 of GST. That GST comes from the tax codes on the lines or was typed in here: it was not read from the document. " +
        "The subtotal ($1,000.00) and the total ($1,050.00) on the document are $50.00 apart, which is not this GST: that difference may be freight, a levy or a deposit. " +
        "Look at the document. If it shows this GST, or says that its total includes GST, tick this. If it shows no GST, change the lines to GST-free so that none is claimed.",
    );
    expect(canApprove(issues, [])).toBe(false);
    expect(canApprove(issues, ticksFor(issues, "gst_not_on_document"))).toBe(true);

    // every line: each line's share
    const byLine = derived(noGst({ lines: [goods, freight] }), "lines", { default_tax_code: "NCG" });
    expect(money(byLine)).toEqual([
      [90909, 9091, "NCG"],
      [4545, 455, "NCG"],
    ]);
    const lineIssues = check(byLine);
    expect(codes(lineIssues)).toEqual([NOT_ON_DOCUMENT]);
    expect(lineIssues[0].message).toContain("claims $95.46 of GST");
    expect(canApprove(lineIssues, [])).toBe(false);
  });

  it("says what the document's own subtotal and total point to", () => {
    const told = (inv: ExtractedInvoice) => only(check(derived(inv, "summary", { default_tax_code: "NCG" })), "gst_not_on_document").message;
    // a tenth apart: it agrees, and is still for a person to confirm
    expect(told(noGst({ total_inc_gst: 1100 }))).toContain("The subtotal ($1,000.00) and the total ($1,100.00) on the document are $100.00 apart, which agrees with it.");
    // the same figure twice: the other way the old guess went wrong (it coded the bill GST-free without a word)
    expect(told(noGst({ subtotal_ex_gst: 1050 }))).toContain("The subtotal and the total on the document are both $1,050.00, which points to no GST at all.");
    // only a total printed: nothing to compare
    expect(told(noGst({ subtotal_ex_gst: null }))).not.toContain("subtotal");
  });

  it("a subtotal that is the total is not taken to mean GST-free either", () => {
    const b = derived(noGst({ subtotal_ex_gst: 1050 }), "summary");
    expect(b.gst_cents).toBeNull(); // it used to be 0, and the bill went through coded GST-free
    expect(money(b)).toEqual([[105000, 0, null]]);
    expect(check(b).some((i) => i.code === "line_no_tax_code")).toBe(true);
  });

  it("no GST claimed, nothing to ask: a supplier whose usual tax code is GST-free", () => {
    const b = derived(noGst(), "summary", { default_tax_code: "NCF" });
    expect(money(b)).toEqual([[105000, 0, "NCF"]]);
    expect(check(b)).toEqual([]);
  });

  it("GST worked out from lines the document marks taxable is put to the reviewer too", () => {
    const marked = exLine({ description: "Cartons", amount: 1000, gst_treatment: "taxable", amount_includes_gst: false });
    for (const mode of ["summary", "lines"] as const) {
      const b = derived(invoice({ subtotal_ex_gst: 1000, gst_total: null, total_inc_gst: 1100, lines: [marked] }), mode);
      expect(b.gst_cents).toBeNull();
      expect(money(b)).toEqual([[100000, 10000, "NCG"]]);
      const issues = check(b);
      expect(codes(issues)).toEqual([NOT_ON_DOCUMENT]);
      expect(canApprove(issues, [])).toBe(false);
    }
  });

  it("the document does show GST when it is printed against the lines, even with no GST total", () => {
    const line = exLine({ description: "Cartons", amount: 1000, gst_amount: 100, amount_includes_gst: false });
    const b = derived(invoice({ subtotal_ex_gst: 1000, gst_total: null, total_inc_gst: 1100, lines: [line] }), "lines");
    expect(money(b)).toEqual([[100000, 10000, "NCG"]]);
    expect(check(b)).toEqual([]);
  });

  it("a bill stored before this was fixed, with the made-up GST in it, is caught as well", () => {
    // as the old code stored the reviewers' document: GST $50.00 "printed", $500.00 taxable and $500.00 GST-free
    const stored = bill({
      line_mode: "summary",
      extraction: noGst(),
      subtotal_cents: 100000,
      gst_cents: 5000,
      total_cents: 105000,
      lines: [billLine({ amount_ex_cents: 50000, gst_cents: 5000 }), billLine({ position: 1, amount_ex_cents: 50000, gst_cents: 0, tax_code: "NCF" })],
    });
    const issues = check(stored);
    expect(codes(issues)).toEqual([UNMARKED, NOT_ON_DOCUMENT]);
    expect(canApprove(issues, [])).toBe(false);
  });

  it("GST a person types in is still theirs to confirm: the reader found none on the document", () => {
    const typed = bill({ line_mode: "summary", extraction: noGst({ total_inc_gst: 1100 }), subtotal_cents: 100000, gst_cents: 10000, total_cents: 110000, lines: [billLine({ amount_ex_cents: 100000, gst_cents: 10000 })] });
    const issues = check(typed);
    expect(codes(issues)).toEqual([NOT_ON_DOCUMENT]);
    expect(canApprove(issues, ticksFor(issues, "gst_not_on_document"))).toBe(true);
  });

  it("says nothing when the reader found the GST, when no GST is claimed, or when there is no reading at all", () => {
    expect(check(bill())).toEqual([]);
    expect(check(bill({ extraction: null }))).toEqual([]); // entered by hand: no document was read
    const free = bill({ extraction: noGst({ subtotal_ex_gst: 110, total_inc_gst: 110 }), subtotal_cents: 11000, gst_cents: null, lines: [billLine({ amount_ex_cents: 11000, gst_cents: 0, tax_code: "NCF" })] });
    expect(check(free)).toEqual([]);
    // a credit note whose GST the reader did find, printed with minus signs
    const credit = derived(invoice({ kind: "credit_note", subtotal_ex_gst: -100, gst_total: -10, total_inc_gst: -110 }), "summary");
    expect(check(credit)).toEqual([]);
  });

  describe("a total the reader did not find", () => {
    const noTotal = (over: Partial<ExtractedInvoice> = {}) => invoice({ subtotal_ex_gst: 1000, gst_total: 100, total_inc_gst: null, ...over });

    it.each(["summary", "lines"] as const)("%s: is worked out as the subtotal plus the GST, marked as such, and has to be confirmed", (mode) => {
      const lines = mode === "lines" ? [exLine({ description: "Cartons", amount: 1000, gst_treatment: "taxable", amount_includes_gst: false })] : [];
      const b = derived(noTotal({ lines }), mode);
      expect([b.subtotal_cents, b.gst_cents, b.total_cents]).toEqual([100000, 10000, 110000]);
      expect(money(b)).toEqual([[100000, 10000, "NCG"]]);
      const issues = check(b);
      expect(codes(issues)).toEqual(["warning:total_not_read"]); // it used to be clean, with the total shown as printed
      expect(issues[0].field).toBe("total_cents");
      expect(issues[0].message).toBe(
        "The reader did not find a total on this document. The total here, $1,100.00, is the subtotal ($1,000.00) plus the GST ($100.00), added up by this app. Check the document: if it shows a different total, enter that one. Tick this once the total here is the one on the document.",
      );
      expect(canApprove(issues, [])).toBe(false);
      expect(canApprove(issues, ticksFor(issues, "total_not_read"))).toBe(true);
    });

    it("goes once a person has entered the total the document shows", () => {
      const b = derived(noTotal(), "summary");
      const corrected = { ...b, subtotal_cents: 105000, total_cents: 115000, lines: [{ ...b.lines[0], amount_ex_cents: 105000, gst_cents: 10000 }] };
      expect(check(corrected).some((i) => i.code === "total_not_read")).toBe(false);
    });

    it("is never worked out from anything else", () => {
      for (const over of [{ gst_total: null }, { subtotal_ex_gst: null }, { subtotal_ex_gst: null, gst_total: null }]) {
        const b = derived(noTotal(over), "summary");
        expect(b.total_cents).toBeNull();
        expect(check(b).some((i) => i.code === "total_missing")).toBe(true);
      }
    });
  });

  it("figuresRead gives the reader's own figures and nothing worked out", () => {
    expect(figuresRead(noGst())).toEqual({ subtotalCents: 100000, gstCents: null, totalCents: 105000, amountDueCents: null, gstOnLines: false });
    expect(figuresRead(readingOf({ amount_due: 60 }))).toEqual({ subtotalCents: 10000, gstCents: 1000, totalCents: 11000, amountDueCents: 6000, gstOnLines: false });
    // a credit's minus signs are taken off, as they are on the bill
    expect(figuresRead(invoice({ kind: "credit_note", subtotal_ex_gst: -100, gst_total: -10, total_inc_gst: -110 }))).toMatchObject({ subtotalCents: 10000, gstCents: 1000, totalCents: 11000 });
    // GST printed against a line counts as GST on the document; a zero does not
    expect(figuresRead(invoice({ lines: [exLine({ amount: 100, gst_amount: 10 })] }))?.gstOnLines).toBe(true);
    expect(figuresRead(invoice({ lines: [exLine({ amount: 100, gst_amount: 0 })] }))?.gstOnLines).toBe(false);
    // no reading to ask, and readings that are not what they should be
    for (const nothing of [null, undefined, "text", 7, []]) expect(figuresRead(nothing)).toBeNull();
    expect(figuresRead({})).toEqual({ subtotalCents: null, gstCents: null, totalCents: null, amountDueCents: null, gstOnLines: false });
    expect(figuresRead({ gst_total: "ten", total_inc_gst: 1e15, lines: "none" })).toEqual({ subtotalCents: null, gstCents: null, totalCents: null, amountDueCents: null, gstOnLines: false });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// M-4 (major)
// ---------------------------------------------------------------------------------------------------------------------
describe("M-4: what a summary bill codes GST-free is pointed out unless the document marks it", () => {
  const usage = exLine({ description: "Usage", amount: 300, gst_treatment: "taxable", amount_includes_gst: false });
  const broughtForward = exLine({ description: "Balance brought forward", amount: 500 });

  it("a balance brought forward read as part of the total: $500.00 is no longer coded GST-free without a word", () => {
    // the reviewers' document: usage $300.00 + GST $30.00, with $500.00 owing from before, read as a total of $830.00
    const b = derived(invoice({ subtotal_ex_gst: null, gst_total: 30, total_inc_gst: 830, lines: [] }), "summary");
    expect(money(b)).toEqual([
      [30000, 3000, "NCG"],
      [50000, 0, "NCF"],
    ]);
    const issues = check(b);
    expect(codes(issues)).toEqual([UNMARKED]); // it used to be clean
    expect(issues[0].field).toBe("total_cents");
    expect(issues[0].message).toBe(
      "$500.00 of this bill is treated as GST-free, because the GST ($30.00) only covers $300.00. Nothing read from the document marks that amount as GST-free. " +
        "A balance brought forward from an earlier invoice, or a total or GST that was misread, looks exactly the same. " +
        "Check the document: correct the total or the GST if one is wrong, or tick this once you have seen that $500.00 of it really is GST-free.",
    );
    expect(canApprove(issues, [])).toBe(false);
    expect(canApprove(issues, ticksFor(issues, "gst_free_part_unexplained"))).toBe(true);
  });

  it("fires when the reading only adds up because an unmarked line was assumed GST-free", () => {
    // the lines "bear the total out" once the unmarked balance line is taken to be GST-free: that is the app's guess
    const b = derived(invoice({ subtotal_ex_gst: null, gst_total: 30, total_inc_gst: 830, lines: [broughtForward, usage] }), "summary");
    expect(money(b)).toEqual([
      [30000, 3000, "NCG"],
      [50000, 0, "NCF"],
    ]);
    const issues = check(b);
    expect(codes(issues)).toEqual([UNMARKED]); // it used to be clean: the lines were held to vouch for the split
    expect(issues[0].message).toContain("$500.00 of this bill is treated as GST-free");
  });

  it("says nothing when the document itself marks that much as GST-free", () => {
    const eggs = exLine({ description: "Eggs", amount: 500, gst_treatment: "gst_free", amount_includes_gst: false });
    const b = derived(invoice({ subtotal_ex_gst: 800, gst_total: 30, total_inc_gst: 830, lines: [eggs, usage] }), "summary");
    expect(money(b)).toEqual([
      [30000, 3000, "NCG"],
      [50000, 0, "NCF"],
    ]);
    expect(check(b)).toEqual([]);
    // a zero printed in the document's GST column marks a line just as well
    const zero = exLine({ description: "Eggs", amount: 500, gst_amount: 0, amount_includes_gst: false });
    expect(check(derived(invoice({ subtotal_ex_gst: 800, gst_total: 30, total_inc_gst: 830, lines: [zero, usage] }), "summary"))).toEqual([]);
  });

  it("says how much the document does mark when it is not the amount coded GST-free", () => {
    const eggs = exLine({ description: "Eggs", amount: 500, gst_treatment: "gst_free", amount_includes_gst: false });
    const reading = invoice({ subtotal_ex_gst: 800, gst_total: 30, total_inc_gst: 830, lines: [eggs, usage] });
    // the reviewer has changed the split by hand: $400.00 GST-free where the document marks $500.00
    const changed = bill({
      line_mode: "summary",
      extraction: reading,
      subtotal_cents: 80000,
      gst_cents: 3000,
      total_cents: 83000,
      lines: [billLine({ amount_ex_cents: 40000, gst_cents: 3000 }), billLine({ position: 1, amount_ex_cents: 40000, gst_cents: 0, tax_code: "NCF" })],
    });
    const told = only(check(changed), "gst_free_part_unexplained");
    expect(told.message).toContain("The lines read from the document mark $500.00 as GST-free, not $400.00.");
  });

  it.each([
    ["GST $990.00 on $11,000.00", { gst_total: 990, total_inc_gst: 11000 }],
    ["GST $991.00 on $11,000.00", { gst_total: 991, total_inc_gst: 11000 }],
    ["GST $99.97 on $1,100.00", { gst_total: 99.97, total_inc_gst: 1100 }],
    ["$181.60 + $18.00 = $199.60", { subtotal_ex_gst: 181.6, gst_total: 18, total_inc_gst: 199.6 }],
    ["GST $30.00 on $830.00", { gst_total: 30, total_inc_gst: 830 }],
  ])("%s with no lines read: one taxable line, or the GST-free part is put to the reviewer", (_label, figures) => {
    const b = derived(invoice({ subtotal_ex_gst: null, ...figures, lines: [] }), "summary");
    const issues = check(b);
    expect(issues.filter((i) => i.level === "error")).toEqual([]);
    if (b.lines.length === 1) {
      expect(b.lines[0].tax_code).toBe("NCG");
      expect(issues).toEqual([]);
    } else {
      const free = b.lines[1].amount_ex_cents;
      expect(b.lines.map((l) => l.tax_code)).toEqual(["NCG", "NCF"]);
      expect(codes(issues)).toEqual([UNMARKED]);
      expect(issues[0].message).toContain(`$${(free / 100).toLocaleString("en-AU", { minimumFractionDigits: 2 })} of this bill is treated as GST-free`);
      expect(canApprove(issues, [])).toBe(false);
    }
    // the split is not skipped: the lines still add up to the document's total and GST to the cent
    expect(b.lines.reduce((a, l) => a + l.amount_ex_cents + l.gst_cents, 0)).toBe(b.total_cents);
    expect(b.lines.reduce((a, l) => a + l.gst_cents, 0)).toBe(b.gst_cents);
  });

  it("follows a correction made on screen", () => {
    const reading = invoice({ subtotal_ex_gst: null, gst_total: 30, total_inc_gst: 830, lines: [] });
    // the reviewer takes the old balance off the total: one taxable line, and nothing left to ask
    const corrected = bill({ line_mode: "summary", extraction: reading, subtotal_cents: null, gst_cents: 3000, total_cents: 33000, lines: [billLine({ amount_ex_cents: 30000, gst_cents: 3000 })] });
    expect(check(corrected)).toEqual([]);
  });

  it("is about bills with a GST-free part beside a taxable one, and nothing else", () => {
    // wholly GST-free: the document's GST of zero says so
    expect(check(derived(invoice({ gst_total: 0, total_inc_gst: 500, lines: [] }), "summary"))).toEqual([]);
    // wholly taxable
    expect(check(derived(invoice({ gst_total: 30, total_inc_gst: 330, lines: [] }), "summary"))).toEqual([]);
    // Changed in the repair of M-4: entered line by line, the balance row is on screen under its own name, but it is
    // coded GST-free only because the GST does not cover it, and nothing on the document says it is GST-free. That is
    // the same hole as on a summary bill, so the same tick is asked for, naming the line and the amount.
    const eachLine = derived(invoice({ subtotal_ex_gst: 800, gst_total: 30, total_inc_gst: 830, lines: [broughtForward, usage] }), "lines");
    expect(money(eachLine)).toEqual([
      [50000, 0, "NCF"],
      [30000, 3000, "NCG"],
    ]);
    const issues = check(eachLine);
    expect(codes(issues)).toEqual([UNMARKED]);
    expect(issues[0].message).toContain("Line 1 (Balance brought forward), $500.00, is treated as GST-free because the GST ($30.00) only covers $300.00.");
    expect(issues[0].line).toBe(0);
  });

  it("gstFreeOnDocument counts only what the document marks, and only when its lines bear the figures out", () => {
    const refs = { refData: refData(), settings: settings() };
    const eggs = exLine({ description: "Eggs", amount: 500, gst_treatment: "gst_free", amount_includes_gst: false });
    const figures = { totalCents: 83000, gstCents: 3000 };
    expect(gstFreeOnDocument(invoice({ lines: [eggs, usage] }), figures, refs)).toBe(50000);
    expect(gstFreeOnDocument(invoice({ lines: [broughtForward, usage] }), figures, refs)).toBe(0); // assumed, not marked
    expect(gstFreeOnDocument(invoice({ lines: [eggs, usage] }), { totalCents: 93000, gstCents: 3000 }, refs)).toBe(0); // the lines do not add up to this total
    expect(gstFreeOnDocument(invoice({ lines: [] }), figures, refs)).toBe(0);
    for (const nothing of [null, "text", [], {}]) expect(gstFreeOnDocument(nothing, figures, refs)).toBe(0);
  });

  describe("the amount due, when the document prints one that is not the total", () => {
    const withDue = (amount_due: number | null, mode: LineMode = "summary") =>
      derived(invoice({ subtotal_ex_gst: 300, gst_total: 30, total_inc_gst: 330, amount_due, lines: [usage] }), mode);

    it("more than the total: an earlier balance, or a total that was misread", () => {
      for (const mode of ["summary", "lines"] as const) {
        const issues = check(withDue(830, mode));
        expect(codes(issues)).toEqual(["warning:amount_due_differs"]); // the reader read it, and nothing used it
        expect(issues[0].field).toBe("total_cents");
        expect(issues[0].message).toBe(
          "The amount due on the document was read as $830.00, which is more than the total here ($330.00). An earlier balance added on would explain that, and it is not part of this bill. So would a total that was misread. Check the total against the document, then tick this.",
        );
        expect(canApprove(issues, [])).toBe(false);
        expect(canApprove(issues, ticksFor(issues, "amount_due_differs"))).toBe(true);
      }
    });

    it("less than the total: a part payment or a credit taken off", () => {
      const issues = check(withDue(230));
      expect(codes(issues)).toEqual(["warning:amount_due_differs"]);
      expect(issues[0].message).toBe(
        "The amount due on the document was read as $230.00, which is less than the total here ($330.00). A deposit, a part payment or a credit already taken off would explain that. So would a total that was misread. This bill goes into Reckon for the full $330.00. Check the total against the document, then tick this.",
      );
    });

    it("says nothing when there is no amount due, or it is the total; and follows the total as it is corrected", () => {
      expect(check(withDue(null))).toEqual([]);
      expect(check(withDue(330))).toEqual([]);
      const b = withDue(830);
      const corrected = { ...b, subtotal_cents: 80000, gst_cents: 3000, total_cents: 83000, lines: [{ ...b.lines[0], amount_ex_cents: 80000, gst_cents: 3000 }] };
      expect(check(corrected).some((i) => i.code === "amount_due_differs")).toBe(false);
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The repair round: what two warnings say
// ---------------------------------------------------------------------------------------------------------------------
describe("repair: the words of the amount due and reading warnings", () => {
  it("an amount due of $0.00 on a bill says plainly that it may already be paid", () => {
    const b = derived(invoice({ subtotal_ex_gst: 300, gst_total: 30, total_inc_gst: 330, amount_due: 0, lines: [] }), "summary");
    const issues = check(b);
    expect(codes(issues)).toEqual(["warning:amount_due_differs"]);
    expect(issues[0].message).toContain("The document shows nothing left to pay ($0.00): it may already be paid");
    expect(issues[0].message).toContain("This bill goes into Reckon for the full $330.00.");
    expect(issues[0].message).not.toMatch(/deposit|part payment/);
    expect(canApprove(issues, [])).toBe(false);
    expect(canApprove(issues, ticksFor(issues, "amount_due_differs"))).toBe(true);
  });

  it("on a credit note the words are a credit note's: nothing is owed on it", () => {
    const nothing = check(derived(invoice({ kind: "credit_note", invoice_number: "CN-77", subtotal_ex_gst: 100, gst_total: 10, total_inc_gst: 110, amount_due: 0, lines: [] }), "summary"));
    expect(codes(nothing)).toEqual(["warning:amount_due_differs"]);
    expect(nothing[0].message).toContain("which is usual on a credit note");
    expect(nothing[0].message).toContain("This credit note goes into Reckon for the full $110.00.");
    expect(nothing[0].message).not.toMatch(/deposit|part payment|amount due/);
    const other = check(derived(invoice({ kind: "credit_note", invoice_number: "CN-78", subtotal_ex_gst: 100, gst_total: 10, total_inc_gst: 110, amount_due: 40, lines: [] }), "summary"));
    expect(other[0].message).toContain("less than the total of this credit note ($110.00)");
    expect(other[0].message).not.toMatch(/deposit|part payment/);
  });

  it("a subtotal and a total that are the claimed GST apart: one tick for one fact, not two", () => {
    // default NCG, the document prints subtotal $1,000.00 and total $1,100.00 with no GST line, and one ex-GST line
    const inv = invoice({ subtotal_ex_gst: 1000, gst_total: null, total_inc_gst: 1100, lines: [exLine({ description: "Herbs", amount: 1000 })] });
    const b = derived(inv, "summary", { default_tax_code: "NCG" });
    expect(money(b)).toEqual([[100000, 10000, "NCG"]]);
    const issues = check(b, { supplierSettings: usual("summary", { default_tax_code: "NCG" }) });
    // it used to be reading_lines_mismatch ("no GST is entered", beside a line with $100.00 of GST) and this as well
    expect(codes(issues)).toEqual([NOT_ON_DOCUMENT]);
    expect(issues[0].message).toContain("are $100.00 apart, which agrees with it");
    // a total the document's own figures do not stand behind is still held against the lines read
    const noSubtotal = derived(invoice({ ...inv, subtotal_ex_gst: null }), "summary", { default_tax_code: "NCG" });
    expect(codes(check(noSubtotal, { supplierSettings: usual("summary", { default_tax_code: "NCG" }) }))).toEqual(["warning:reading_lines_mismatch", NOT_ON_DOCUMENT]);
    const misread = derived(invoice({ ...inv, total_inc_gst: 1700 }), "summary", { default_tax_code: "NCG" });
    expect(codes(check(misread, { supplierSettings: usual("summary", { default_tax_code: "NCG" }) }))).toContain("warning:reading_lines_mismatch");
  });
});
