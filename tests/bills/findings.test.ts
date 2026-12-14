/**
 * Regression tests for the findings of the independent review of the bill logic (BD-1 to BD-11). Each block starts
 * from the reviewer's own example: the reading or bill that went wrong, and what has to happen to it now.
 *
 * The ordinary behaviour of each function is tested in the file for its area; what is here is what must not come back.
 */
import { describe, expect, it } from "vitest";
import { deriveBill, readingBearsOut, readingMismatch, type DeriveContext } from "@/lib/bills/derive";
import { aliasFromBill } from "@/lib/bills/learn";
import { MappingError, mappedTotal, toBillAddInput, toVendorCreditAddInput, type MappingOptions } from "@/lib/bills/mapping";
import { matchSupplier } from "@/lib/bills/supplierMatch";
import { billErrors, canApprove, validateBill, type ValidateContext } from "@/lib/bills/validate";
import { parseAuDate, resolveReaderDate } from "@/lib/dates";
import type { ExtractedInvoice, ExtractedLine } from "@/lib/extract/types";
import { billAddRq, QbxmlBuildError } from "@/lib/reckon/qbxml";
import type { Bill, BillWithLines, Issue, LineMode } from "@/lib/types";
import { ABN_A, ABN_B, ACC_FREIGHT, ACC_OLD, ACC_POULTRY, CLASS_OLD, ITEM_CARTON, ITEM_OLD, SUP, TODAY, alias, bill, billLine, dollars, exLine, invoice, readingOf, refData, rng, rule, saved, settings, supplier, supplierSettings, taxCode, ticksFor } from "./helpers";

function deriveCtx(mode: LineMode, over: Partial<DeriveContext> = {}): DeriveContext {
  return { documentId: "doc-1", createdBy: null, supplierListId: SUP, refData: refData(), settings: settings(), supplierSettings: supplierSettings({ line_mode: mode }), rules: [], today: TODAY, ...over };
}
function validateCtx(over: Partial<ValidateContext> = {}): ValidateContext {
  return { refData: refData(), settings: settings(), supplierSettings: supplierSettings(), duplicates: [], today: TODAY, businessName: "G&T Chickens Pty Ltd", ...over };
}
function mapOpts(over: Partial<MappingOptions> = {}): MappingOptions {
  return { settings: settings(), refData: refData(), marker: "GTB-7K2M9QXA", requestId: "req-1", ...over };
}
const derived = (inv: ExtractedInvoice, mode: LineMode) => saved(deriveBill(inv, deriveCtx(mode)));
const check = (b: BillWithLines, over: Partial<ValidateContext> = {}) => validateBill(b, validateCtx(over));
const codes = (issues: Issue[]) => issues.map((i) => `${i.level}:${i.code}`);
const money = (b: BillWithLines) => b.lines.map((l) => [l.amount_ex_cents, l.gst_cents, l.tax_code]);
/** Maps the bill the way the posting layer would, and returns the refusal, or null when a request would be built. */
function refusal(b: BillWithLines, o: MappingOptions = mapOpts()): string | null {
  try {
    if (b.doc_type === "credit") toVendorCreditAddInput(b, o);
    else toBillAddInput(b, o);
    return null;
  } catch (e) {
    if (!(e instanceof MappingError)) throw e;
    return e.message;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// BD-1 (blocker): summary mode silently absorbed a misread total or GST even when the read lines contradicted it
// ---------------------------------------------------------------------------------------------------------------------
describe("BD-1: a summary bill is held against the lines the reader saw", () => {
  // the document: two taxable lines, $600 + $400, GST $100, total $1,100
  const two = [
    exLine({ description: "Cartons", amount: 600, gst_treatment: "taxable", amount_includes_gst: false }),
    exLine({ description: "Freight", amount: 400, gst_treatment: "taxable", amount_includes_gst: false }),
  ];
  const reading = (over: Partial<ExtractedInvoice>) => invoice({ lines: two, ...over });
  const MISMATCH = "warning:reading_lines_mismatch";
  // M-4: whatever the GST does not cover lands on a GST-free line, and unless the document marks that much as GST-free
  // the reviewer is told so as well (a balance brought forward or a misread figure looks the same)
  const UNMARKED = "warning:gst_free_part_unexplained";

  it("says nothing when the lines bear the totals out", () => {
    const b = derived(reading({ subtotal_ex_gst: 1000, gst_total: 100, total_inc_gst: 1100 }), "summary");
    expect(b.line_mode).toBe("summary");
    expect(money(b)).toEqual([[100000, 10000, "NCG"]]);
    expect(check(b)).toEqual([]);
    expect(refusal(b)).toBeNull();
  });

  it("with no lines read there is nothing to hold the totals against, but the part coded GST-free is still pointed out", () => {
    const b = derived(invoice({ subtotal_ex_gst: null, gst_total: 100, total_inc_gst: 1700, lines: [] }), "summary");
    expect(money(b)).toEqual([
      [100000, 10000, "NCG"],
      [60000, 0, "NCF"],
    ]);
    // Changed for M-4. This used to be clean; $600 coded GST-free on the strength of nothing now has to be looked at.
    const issues = check(b);
    expect(codes(issues)).toEqual([UNMARKED]);
    expect(issues[0].message).toContain("$600.00");
    // a bill with no GST-free part has nothing to point out
    expect(check(derived(invoice({ subtotal_ex_gst: null, gst_total: 100, total_inc_gst: 1100, lines: [] }), "summary"))).toEqual([]);
  });

  it.each([
    ["the total misread as $1,700", 1700, "$1,700.00", "$600.00"],
    ["a balance brought forward read as the total ($1,450)", 1450, "$1,450.00", "$350.00"],
    ["the total misread as $1,160", 1160, "$1,160.00", "$60.00"],
  ])("%s: the reviewer is made to look before the bill can go", (_label, total, shown, gap) => {
    const b = derived(reading({ subtotal_ex_gst: null, gst_total: 100, total_inc_gst: total }), "summary");
    // the summary lines still add up to the misread total, which is why nothing else notices
    expect(b.lines.reduce((a, l) => a + l.amount_ex_cents + l.gst_cents, 0)).toBe(total * 100);
    const issues = check(b);
    expect(codes(issues)).toEqual([MISMATCH, UNMARKED]);
    expect(issues[0].field).toBe("total_cents");
    expect(issues[0].message).toContain("$1,100.00"); // what the lines come to
    expect(issues[0].message).toContain(shown);
    expect(issues[0].message).toContain(gap);
    expect(issues[1].message).toContain(gap); // and that much is being coded GST-free
    expect(canApprove(issues, [])).toBe(false);
    expect(canApprove(issues, ticksFor(issues, "reading_lines_mismatch"))).toBe(false);
    expect(canApprove(issues, ticksFor(issues, "reading_lines_mismatch", "gst_free_part_unexplained"))).toBe(true); // a person has looked and says the figures are right
  });

  it("the GST misread as $10: flagged against the GST, not waved through as a mostly GST-free bill", () => {
    const b = derived(reading({ subtotal_ex_gst: null, gst_total: 10, total_inc_gst: 1100 }), "summary");
    expect(money(b)).toEqual([
      [10000, 1000, "NCG"],
      [99000, 0, "NCF"],
    ]);
    const issues = check(b);
    expect(codes(issues)).toEqual([MISMATCH, UNMARKED]);
    expect(issues[1].message).toContain("$990.00");
    expect(issues[0].field).toBe("gst_cents");
    expect(issues[0].message).toContain("$100.00"); // the GST the lines carry
    expect(issues[0].message).toContain("$10.00");
    expect(issues[0].message).toContain("$90.00");
    expect(canApprove(issues, [])).toBe(false);
  });

  it("with the subtotal printed as well, three figures that disagree block a summary bill outright", () => {
    const b = derived(reading({ subtotal_ex_gst: 1000, gst_total: 100, total_inc_gst: 1700 }), "summary");
    const issues = check(b);
    expect(codes(issues)).toEqual(["error:totals_inconsistent", MISMATCH, UNMARKED]);
    expect(issues[0].message).toContain("$1,100.00");
    expect(issues[0].message).toContain("$1,700.00");
    // an error cannot be ticked away, and the last check before Reckon refuses the bill too
    expect(canApprove(issues, [...ticksFor(issues, "reading_lines_mismatch", "gst_free_part_unexplained"), "totals_inconsistent"])).toBe(false);
    expect(billErrors(b, { refData: refData(), settings: settings() }).map((i) => i.code)).toEqual(["totals_inconsistent"]);
    expect(refusal(b)).toContain("$1,700.00");
  });

  it("a subtotal that leaves the freight out is a warning, not a block, when the lines read bear the total and GST out", () => {
    // printed: goods $1,000.00, sub-total $1,000.00, freight $50.00, GST $105.00, total $1,155.00
    const lines = [...two.slice(0, 1).map((l): ExtractedLine => ({ ...l, amount: 1000 })), exLine({ description: "Freight", amount: 50, gst_treatment: "taxable", amount_includes_gst: false })];
    const figures = { subtotal_ex_gst: 1000, gst_total: 105, total_inc_gst: 1155 };
    const b = derived(invoice({ ...figures, lines }), "summary");
    expect(money(b)).toEqual([[105000, 10500, "NCG"]]);
    const issues = check(b);
    expect(codes(issues)).toEqual(["warning:totals_inconsistent"]);
    expect(issues[0].message).toContain("$1,105.00"); // subtotal plus GST
    expect(issues[0].message).toContain("$1,155.00");
    expect(issues[0].message).toContain("freight");
    expect(canApprove(issues, ticksFor(issues, "totals_inconsistent"))).toBe(true);
    expect(billErrors(b, { refData: refData(), settings: settings() })).toEqual([]);
    expect(refusal(b)).toBeNull();
    // the same three figures with no lines read have nothing behind them, and block
    const bare = derived(invoice({ ...figures, lines: [] }), "summary");
    expect(codes(check(bare))).toEqual(["error:totals_inconsistent"]);
    expect(refusal(bare)).toContain("$1,155.00");
    // and so they do when the freight line was not read, so that the lines stop short of the total
    const short = derived(invoice({ ...figures, lines: lines.slice(0, 1) }), "summary");
    expect(codes(check(short))).toEqual(["error:totals_inconsistent", MISMATCH]);
    // a reading that cannot be read vouches for nothing
    const hostile = {
      get lines(): never {
        throw new Error("boom");
      },
    };
    expect(codes(check({ ...b, extraction: hostile }))).toEqual(["error:totals_inconsistent", MISMATCH]);
  });

  it("three figures that disagree stay a warning on a bill entered line by line, where the lines are the check", () => {
    // freight added after the subtotal: the lines are right and add up to the total
    const b = bill({ line_mode: "lines", subtotal_cents: 9000 });
    expect(codes(check(b))).toEqual(["warning:totals_inconsistent"]);
    expect(billErrors(b, { refData: refData(), settings: settings() })).toEqual([]);
    // the same header on a summary bill is an error
    expect(codes(check(bill({ line_mode: "summary", subtotal_cents: 9000 })))).toEqual(["error:totals_inconsistent"]);
  });

  it("lines the document does not mark for GST are still held against the total", () => {
    const unmarked = two.map((l): ExtractedLine => ({ ...l, gst_treatment: "unknown", amount_includes_gst: null }));
    const wrong = derived(invoice({ subtotal_ex_gst: null, gst_total: 100, total_inc_gst: 1700, lines: unmarked }), "summary");
    const issues = check(wrong);
    expect(codes(issues)).toEqual([MISMATCH, UNMARKED]);
    expect(issues[0].message).toContain("$1,000.00"); // the amounts as printed
    expect(issues[0].message).toContain("$1,600.00"); // the total less GST they should have come to
    // amounts that are the total less GST (printed excluding GST) or the total (printed including it) are fine
    expect(check(derived(invoice({ subtotal_ex_gst: null, gst_total: 100, total_inc_gst: 1100, lines: unmarked }), "summary"))).toEqual([]);
    const inclusive = unmarked.map((l, i): ExtractedLine => ({ ...l, amount: [660, 440][i] }));
    expect(check(derived(invoice({ subtotal_ex_gst: null, gst_total: 100, total_inc_gst: 1100, lines: inclusive }), "summary"))).toEqual([]);
    // A mixed document whose unmarked lines add up is not held to be misread. Changed for M-4: it used to be clean, but
    // the $50 coded GST-free is this app's assumption (an unmarked "balance brought forward" would look the same), so
    // the reviewer is told. Only the document marking the line GST-free settles it.
    const mixed = [exLine({ description: "Cartons", amount: 200 }), exLine({ description: "Whole birds", amount: 50 })];
    const assumed = check(derived(invoice({ subtotal_ex_gst: 250, gst_total: 20, total_inc_gst: 270, lines: mixed }), "summary"));
    expect(codes(assumed)).toEqual([UNMARKED]);
    expect(assumed[0].message).toContain("$50.00");
    const marked = [mixed[0], { ...mixed[1], gst_treatment: "gst_free" as const }];
    expect(check(derived(invoice({ subtotal_ex_gst: 250, gst_total: 20, total_inc_gst: 270, lines: marked }), "summary"))).toEqual([]);
  });

  it("follows a correction made on screen: the bill's own figures are compared, not the reading's", () => {
    const misread = reading({ subtotal_ex_gst: null, gst_total: 100, total_inc_gst: 1700 });
    const corrected = bill({ line_mode: "summary", extraction: misread, subtotal_cents: 100000, gst_cents: 10000, total_cents: 110000, lines: [billLine({ amount_ex_cents: 100000, gst_cents: 10000 })] });
    expect(check(corrected)).toEqual([]);
    // and the other way: a right reading, with the total then changed on screen to something the lines do not bear out
    const right = reading({ subtotal_ex_gst: 1000, gst_total: 100, total_inc_gst: 1100 });
    const changed = bill({
      line_mode: "summary",
      extraction: right,
      subtotal_cents: 160000,
      gst_cents: 10000,
      total_cents: 170000,
      lines: [billLine({ amount_ex_cents: 100000, gst_cents: 10000 }), billLine({ position: 1, amount_ex_cents: 60000, gst_cents: 0, tax_code: "NCF" })],
    });
    expect(codes(check(changed))).toEqual([MISMATCH, UNMARKED]);
  });

  it("applies to credit notes, and never to a bill entered line by line", () => {
    const credit = derived(reading({ kind: "credit_note", subtotal_ex_gst: null, gst_total: -100, total_inc_gst: -1700, lines: two.map((l): ExtractedLine => ({ ...l, amount: -(l.amount as number) })) }), "summary");
    expect(credit.doc_type).toBe("credit");
    const issues = check(credit);
    expect(codes(issues)).toEqual([MISMATCH, UNMARKED]);
    expect(issues[0].message).toContain("summary credit note");
    expect(issues[1].message).toContain("of this credit note is treated as GST-free");
    // in lines mode the same misread total is the ordinary hard error, as it always was
    const lines = derived(reading({ subtotal_ex_gst: null, gst_total: 100, total_inc_gst: 1700 }), "lines");
    expect(codes(check(lines))).toEqual(["error:total_mismatch"]);
    expect(refusal(lines)).toContain("do not add up");
  });

  it("a stored reading that cannot be compared is itself something to look at, and nothing throws", () => {
    const hostile = {
      get lines(): never {
        throw new Error("boom");
      },
    };
    const b = bill({ line_mode: "summary", extraction: hostile });
    const issues = check(b);
    expect(codes(issues)).toEqual([MISMATCH]);
    expect(issues[0].message).toContain("could not be compared");
    // no reading at all, or one with no lines, is nothing to compare
    for (const extraction of [null, "text", [], readingOf(), { ...readingOf(), lines: "none" }]) expect(check(bill({ line_mode: "summary", extraction }))).toEqual([]);
    // (M-1) a reading that shows no GST figure has no lines to compare either, but the GST the bill claims is then put to the reviewer
    for (const extraction of [{}, { lines: "none" }, invoice()]) expect(codes(check(bill({ line_mode: "summary", extraction })))).toEqual(["warning:gst_not_on_document"]);
  });

  it("readingMismatch says how the lines disagree", () => {
    const refs = { refData: refData(), settings: settings() };
    const inv = reading({ subtotal_ex_gst: 1000, gst_total: 100, total_inc_gst: 1100 });
    expect(readingMismatch(inv, { totalCents: 110000, gstCents: 10000 }, refs)).toBeNull();
    expect(readingMismatch(inv, { totalCents: 170000, gstCents: 10000 }, refs)).toEqual({ kind: "total", linesCents: 110000 });
    expect(readingMismatch(inv, { totalCents: 110000, gstCents: 1000 }, refs)).toEqual({ kind: "gst", linesCents: 10000 });
    const unmarked = invoice({ lines: two.map((l): ExtractedLine => ({ ...l, gst_treatment: "unknown" })) });
    expect(readingMismatch(unmarked, { totalCents: 170000, gstCents: 10000 }, refs)).toEqual({ kind: "amounts", linesCents: 100000 });
    expect(readingMismatch(unmarked, { totalCents: 170000, gstCents: null }, refs)).toEqual({ kind: "amounts", linesCents: 100000 });
    // nothing to compare: no reading, no lines with an amount, no usable total
    expect(readingMismatch(null, { totalCents: 110000, gstCents: 10000 }, refs)).toBeNull();
    expect(readingMismatch(invoice(), { totalCents: 110000, gstCents: 10000 }, refs)).toBeNull();
    expect(readingMismatch(invoice({ lines: [exLine({ description: "Delivered Tuesday", amount: null })] }), { totalCents: 110000, gstCents: 10000 }, refs)).toBeNull();
    expect(readingMismatch(inv, { totalCents: null, gstCents: 10000 }, refs)).toBeNull();
    expect(readingMismatch(inv, { totalCents: 0, gstCents: 0 }, refs)).toBeNull();

    // readingBearsOut: the lines are there and agree. "Nothing to compare" is not agreement.
    expect(readingBearsOut(inv, { totalCents: 110000, gstCents: 10000 }, refs)).toBe(true);
    expect(readingBearsOut(inv, { totalCents: 170000, gstCents: 10000 }, refs)).toBe(false);
    expect(readingBearsOut(inv, { totalCents: 110000, gstCents: 1000 }, refs)).toBe(false);
    expect(readingBearsOut(unmarked, { totalCents: 110000, gstCents: 10000 }, refs)).toBe(true);
    expect(readingBearsOut(unmarked, { totalCents: 170000, gstCents: 10000 }, refs)).toBe(false);
    for (const nothing of [null, "text", [], {}, invoice()]) expect(readingBearsOut(nothing, { totalCents: 110000, gstCents: 10000 }, refs)).toBe(false);
    expect(readingBearsOut(inv, { totalCents: null, gstCents: null }, refs)).toBe(false);
  });

  it("asks only the document: what the app has learnt about the supplier does not change the answer", () => {
    // No GST printed, and one unmarked line of $1,000 against a total of $1,100. A supplier default tax code with GST
    // would make that line "add up" (1,000 + 100), but the document does not say so, and a learnt default must not be
    // what vouches for a total.
    const inv = invoice({ subtotal_ex_gst: null, gst_total: null, total_inc_gst: 1100, lines: [exLine({ description: "Cartons", amount: 1000 })] });
    const learnt = supplierSettings({ default_tax_code: "NCG" });
    const b = saved(deriveBill(inv, deriveCtx("summary", { supplierSettings: learnt })));
    expect(money(b)).toEqual([[100000, 10000, "NCG"]]);
    const issues = check(b, { supplierSettings: learnt });
    // (M-1) and the GST that default tax code claims is not on the document either: the reviewer is told that as well
    expect(codes(issues)).toEqual([MISMATCH, "warning:gst_not_on_document"]);
    // (changed in the repair: it said "no GST is entered" beside a line carrying $100.00 of GST)
    expect(issues[0].message).toContain("The GST box is empty: the $100.00 of GST on the lines comes from their tax code, not from the document.");
    // once the reviewer enters the GST the document implies, the amounts are the total less GST and that warning goes.
    // Changed for M-1: the bill used to be clean then. The reader still found no GST on the document, so the GST
    // stays something a person has to confirm against it.
    const entered = check({ ...b, gst_cents: 10000, subtotal_cents: 100000 }, { supplierSettings: learnt });
    expect(codes(entered)).toEqual(["warning:gst_not_on_document"]);
    expect(canApprove(entered, ticksFor(entered, "gst_not_on_document"))).toBe(true);
  });

  it("300 seeded invoices with one figure misread: a summary bill is never clean", () => {
    const r = rng(1101);
    let totals = 0;
    let gsts = 0;
    for (let n = 0; n < 300; n++) {
      const label = `misread case ${n}`;
      const count = r.int(1, 8);
      const ex = Array.from({ length: count }, () => r.int(1000, 300000)); // $10 and up, so nothing here is a rounding question
      const taxable = ex.map(() => r.chance(0.7));
      const gst = ex.reduce((a, e, i) => a + (taxable[i] ? Math.round(e / 10) : 0), 0);
      const total = ex.reduce((a, e) => a + e, 0) + gst;
      const lines = ex.map((e, i) => exLine({ description: `Line ${i + 1}`, amount: dollars(e), gst_treatment: taxable[i] ? "taxable" : "gst_free", amount_includes_gst: false }));
      const truth = { subtotal_ex_gst: null, gst_total: dollars(gst), total_inc_gst: dollars(total), lines };

      // as printed: clean
      expect(check(derived(invoice(truth), "summary")), label).toEqual([]);

      let misread: Partial<ExtractedInvoice>;
      if (r.chance(0.5)) {
        // the total read wrong, by anything from a cent to thousands of dollars either way
        let delta = r.pick([1, 10, 100, r.int(1, 500000)]) * r.pick([1, -1]);
        if (total + delta <= gst || delta === -gst) delta = Math.abs(delta) + 1; // keep it a total a bill could have
        misread = { ...truth, total_inc_gst: dollars(total + delta) };
        totals++;
      } else {
        // the GST read wrong, by more than moving a cent a line could ever explain
        const delta = count + r.int(1, 5000);
        misread = { ...truth, gst_total: dollars(gst + delta <= total ? gst + delta : Math.max(0, gst - delta)) };
        if (misread.gst_total === dollars(gst)) continue;
        gsts++;
      }
      const b = derived(invoice(misread), "summary");
      const issues = check(b);
      expect(issues.length, label).toBeGreaterThan(0);
      expect(canApprove(issues, []), label).toBe(false);
      // either it is blocked outright, or the reviewer is told the lines do not bear the figures out
      const blocked = issues.some((i) => i.level === "error");
      expect(blocked || issues.some((i) => i.code === "reading_lines_mismatch"), `${label}: ${codes(issues).join(", ")}`).toBe(true);
    }
    expect(totals).toBeGreaterThan(100);
    expect(gsts).toBeGreaterThan(100);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// BD-2 (major): an invoice whose total alone was read as negative became a supplier credit with no issue
// ---------------------------------------------------------------------------------------------------------------------
describe("BD-2: one stray minus sign does not turn a bill into a credit", () => {
  it("an invoice with a positive subtotal, GST and line but a negative total stays a bill, and is stopped", () => {
    const inv = invoice({ kind: "invoice", subtotal_ex_gst: 100, gst_total: 10, total_inc_gst: -110, lines: [exLine({ amount: 100, gst_treatment: "taxable", amount_includes_gst: false })] });
    for (const mode of ["summary", "lines"] as const) {
      const b = derived(inv, mode);
      expect(b.doc_type, mode).toBe("bill");
      expect([b.subtotal_cents, b.gst_cents, b.total_cents], mode).toEqual([10000, 1000, -11000]); // as read, nothing turned over
      const issues = check(b);
      expect(codes(issues), mode).toContain("error:total_not_positive");
      expect(canApprove(issues, issues.map((i) => i.code)), mode).toBe(false);
      // neither a bill nor a bill credit can be built from it
      expect(refusal(b), mode).toContain("no total above zero");
      expect(() => toVendorCreditAddInput(b, mapOpts()), mode).toThrow(MappingError);
    }
  });

  it.each<[string, Partial<ExtractedInvoice>]>([
    ["only the total is negative, with a positive subtotal", { subtotal_ex_gst: 100, gst_total: 10, total_inc_gst: -110 }],
    ["only the total is negative, with a positive GST and nothing else read", { subtotal_ex_gst: null, gst_total: 10, total_inc_gst: -110 }],
    ["only the total is negative, with positive lines", { subtotal_ex_gst: null, gst_total: null, total_inc_gst: -110, lines: [exLine({ amount: 110, gst_treatment: "gst_free" })] }],
    ["only the subtotal is negative", { subtotal_ex_gst: -100, gst_total: 10, total_inc_gst: 110, lines: [exLine({ amount: 100, gst_treatment: "taxable" })] }],
    ["only the lines are negative", { subtotal_ex_gst: 100, gst_total: 10, total_inc_gst: 110, lines: [exLine({ amount: -100, gst_treatment: "taxable" })] }],
  ])("signs that disagree are not a credit: %s", (_label, figures) => {
    for (const mode of ["summary", "lines"] as const) {
      const b = derived(invoice({ kind: "invoice", ...figures }), mode);
      expect(b.doc_type, mode).toBe("bill");
      const issues = check(b);
      // every one of these is stopped or put to the reviewer; none goes through clean
      expect(issues.length, mode).toBeGreaterThan(0);
      expect(canApprove(issues, []), mode).toBe(false);
    }
  });

  it("figures that agree on the minus sign are still a credit, stored as positive amounts", () => {
    const printed: Array<Partial<ExtractedInvoice>> = [
      { subtotal_ex_gst: -100, gst_total: -10, total_inc_gst: -110, lines: [exLine({ amount: -100, gst_treatment: "taxable", amount_includes_gst: false })] },
      { subtotal_ex_gst: null, gst_total: -10, total_inc_gst: -110, lines: [] },
      { subtotal_ex_gst: -100, gst_total: -10, total_inc_gst: -110, lines: [] },
    ];
    for (const figures of printed) {
      const b = derived(invoice({ kind: "invoice", ...figures }), "summary");
      // (M-1) a subtotal the document does not print is no longer worked out from the other two: it stays empty
      const subtotal = figures.subtotal_ex_gst === null ? null : 10000;
      expect([b.doc_type, b.subtotal_cents, b.gst_cents, b.total_cents]).toEqual(["credit", subtotal, 1000, 11000]);
      expect(money(b)).toEqual([[10000, 1000, "NCG"]]);
      expect(check(b)).toEqual([]);
    }
  });

  it("a document the reader calls a credit note is a credit whichever figures carry the sign", () => {
    const b = derived(invoice({ kind: "credit_note", subtotal_ex_gst: 100, gst_total: 10, total_inc_gst: -110, lines: [exLine({ amount: 100, gst_treatment: "taxable", amount_includes_gst: false })] }), "lines");
    expect([b.doc_type, b.total_cents]).toEqual(["credit", 11000]);
    expect(check(b)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// BD-3 (major): the reader's supplier pick was accepted against an exact name match to another supplier, and on one shared word
// ---------------------------------------------------------------------------------------------------------------------
describe("BD-3: the reader's supplier pick needs the printed name behind it", () => {
  const FLEM = supplier({ list_id: "FLEM", name: "Reece Plumbing Flemington" });
  const PRES = supplier({ list_id: "PRES", name: "Reece Plumbing Preston" });
  const MP = supplier({ list_id: "MP", name: "Melbourne Packaging" });
  const SM = supplier({ list_id: "SM", name: "Smith Meats" });
  const read = (supplier_name: string | null, supplier_list_id: string | null) => invoice({ supplier_name, supplier_abn: null, supplier_list_id });
  const ids = (m: ReturnType<typeof matchSupplier>) => m.candidates.map((c) => c.listId);

  it("is refused when the printed name is exactly another supplier's: both are offered, neither is picked", () => {
    const m = matchSupplier(read("Reece Plumbing Preston", "FLEM"), [FLEM, PRES], []);
    expect([m.listId, m.how]).toEqual([null, "none"]);
    expect(ids(m)).toEqual(["PRES", "FLEM"]);
    expect(m.candidates[0].score).toBe(1);
    // with no pick from the reader, the exact name is taken as before
    expect(matchSupplier(read("Reece Plumbing Preston", null), [FLEM, PRES], [])).toMatchObject({ listId: "PRES", how: "name" });
    // and when the reader and the name agree, so is the pick
    expect(matchSupplier(read("Reece Plumbing Preston", "PRES"), [FLEM, PRES], [])).toMatchObject({ listId: "PRES", how: "reader" });
  });

  it("is refused when the printed name fits another supplier just as well", () => {
    const m = matchSupplier(read("Reece Plumbing", "FLEM"), [FLEM, PRES], []);
    expect([m.listId, m.how]).toEqual([null, "none"]);
    expect(ids(m).sort()).toEqual(["FLEM", "PRES"]);
    // with only one such supplier in the list, the shortened name is enough
    expect(matchSupplier(read("Reece Plumbing", "FLEM"), [FLEM, MP], [])).toMatchObject({ listId: "FLEM", how: "reader" });
  });

  it.each([
    ["Melbourne Water", "MP"],
    ["Smith Transport Pty Ltd", "SM"],
    ["Melbourne", "MP"],
    ["Meats", "SM"],
  ])("is refused on one shared word: '%s' is not %s", (printed, pick) => {
    const m = matchSupplier(read(printed, pick), [MP, SM], []);
    expect([m.listId, m.how]).toEqual([null, "none"]);
    expect(ids(m)).toContain(pick); // still shown to the reviewer as a suggestion
  });

  it("is refused when no name was printed at all", () => {
    for (const printed of [null, "", "   "]) {
      const m = matchSupplier(read(printed, "SM"), [MP, SM], []);
      expect([m.listId, m.how], String(printed)).toEqual([null, "none"]);
      expect(m.candidates).toEqual([{ listId: "SM", name: "Smith Meats", score: 0 }]);
      // not even when it is the only supplier there is
      expect(matchSupplier(read(printed, "SM"), [SM], []), String(printed)).toMatchObject({ listId: null, how: "none" });
    }
  });

  it("keeps its place among the suggestions even when five other names score higher", () => {
    const many = Array.from({ length: 6 }, (_, i) => supplier({ list_id: `W-${i}`, name: `Melbourne Water Supplies ${i}` }));
    const m = matchSupplier(read("Melbourne Water", "SM"), [...many, SM], []);
    expect(m.listId).toBeNull();
    expect(m.candidates).toHaveLength(5);
    expect(ids(m)).toContain("SM");
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// BD-4 (minor): the billed business itself could be picked as the supplier, and its name or a heading learnt as an alias
// ---------------------------------------------------------------------------------------------------------------------
describe("BD-4: the business is never its own supplier, and a heading is nobody's name", () => {
  const GT = supplier({ list_id: "GT", name: "G & T Chickens", abn: ABN_B });
  const HAZ = supplier({ list_id: "HAZ", name: "Hazeldene's Chicken Farm", abn: ABN_A });
  const VIS = supplier({ list_id: "VIS", name: "Visy Board" });
  const US = "G&T Chickens Pty Ltd";

  it("does not pick the business's own record when the reader took the bill-to block for the supplier", () => {
    // by name
    expect(matchSupplier(invoice({ supplier_name: US, bill_to_name: US, supplier_abn: null }), [GT, HAZ], [])).toMatchObject({ listId: null, how: "none" });
    // by the reader's own pick
    expect(matchSupplier(invoice({ supplier_name: "G&T Chickens", bill_to_name: US, supplier_abn: null, supplier_list_id: "GT" }), [GT, HAZ], [])).toMatchObject({ listId: null, how: "none" });
    // by ABN, with the name on the document saying nothing useful
    expect(matchSupplier(invoice({ supplier_name: null, bill_to_name: US, supplier_abn: ABN_B }), [GT, HAZ], [])).toMatchObject({ listId: null, how: "none" });
  });

  it("the buyer's ABN read as the supplier's does not beat the supplier's own printed name", () => {
    const m = matchSupplier(invoice({ supplier_name: "Hazeldene's Chicken Farm Pty Ltd", bill_to_name: US, supplier_abn: "53 004 085 616" }), [GT, HAZ], []);
    expect([m.listId, m.how]).toEqual(["HAZ", "name"]);
  });

  it("knows the business from what it is told as well as from the document", () => {
    // nothing on the reading says who the document is addressed to; the name and ABN come from the app's own settings
    const own = { businessName: US, businessAbn: ABN_B };
    const reading = (over: Partial<ExtractedInvoice>) => invoice({ bill_to_name: null, supplier_abn: null, ...over });
    expect(matchSupplier(reading({ supplier_name: "G & T CHICKENS" }), [GT, HAZ], [], own)).toMatchObject({ listId: null, how: "none" });
    expect(matchSupplier(reading({ supplier_name: "G & T CHICKENS" }), [GT, HAZ], [])).toMatchObject({ listId: "GT", how: "name" }); // not told, so it cannot know
    // the business's own ABN is not evidence for anyone, even a supplier wrongly carrying it in Reckon
    const wrong = supplier({ list_id: "WRONG", name: "Somebody Else", abn: ABN_B });
    expect(matchSupplier(reading({ supplier_name: "Visy Board", supplier_abn: ABN_B }), [wrong, VIS], [], own)).toMatchObject({ listId: "VIS", how: "name" });
    expect(matchSupplier(reading({ supplier_name: null, supplier_abn: ABN_B }), [wrong, VIS], [], own)).toMatchObject({ listId: null, how: "none" });
    // read as the supplier's ABN with no record of the business in the supplier list: it counts as not printed, so it
    // does not stand in the way of the supplier whose name is on the document (whose own ABN in Reckon is another one)
    const misread = reading({ supplier_name: "Hazeldene's Chicken Farm Pty Ltd", supplier_abn: ABN_B });
    expect(matchSupplier(misread, [HAZ, VIS], [], own)).toMatchObject({ listId: "HAZ", how: "name" });
    expect(matchSupplier(misread, [HAZ, VIS], [])).toMatchObject({ listId: null, how: "none" }); // not told: a different, valid ABN is a conflict
    // and an ordinary supplier is matched just as before
    expect(matchSupplier(reading({ supplier_name: "Anything", supplier_abn: ABN_A }), [GT, HAZ], [], own)).toMatchObject({ listId: "HAZ", how: "abn" });
  });

  it("learns no alias from the business's own name", () => {
    const confused = bill({ supplier_name_printed: US, supplier_abn_printed: null, supplier_list_id: "HAZ", extraction: invoice({ supplier_name: US, bill_to_name: US }) });
    expect(aliasFromBill(confused)).toBeNull();
    // the name known from settings, with nothing on the reading
    const bare = bill({ supplier_name_printed: "G & T CHICKENS", supplier_abn_printed: null, supplier_list_id: "HAZ", extraction: invoice({ bill_to_name: null }) });
    expect(aliasFromBill(bare, { businessName: US })).toBeNull();
    expect(aliasFromBill(bare)).toEqual({ alias: "gt chickens", abn: null, supplier_list_id: "HAZ" }); // not told, so it cannot know
    // the business's own ABN is not remembered against a supplier's name
    const withOurAbn = bill({ supplier_name_printed: "Hazeldene's", supplier_abn_printed: ABN_B, supplier_list_id: "HAZ" });
    expect(aliasFromBill(withOurAbn, { businessAbn: "53 004 085 616" })).toEqual({ alias: "hazeldenes", abn: null, supplier_list_id: "HAZ" });
    expect(aliasFromBill(withOurAbn)).toEqual({ alias: "hazeldenes", abn: ABN_B, supplier_list_id: "HAZ" });
  });

  it("learns no alias from the heading of a document", () => {
    for (const heading of ["Tax Invoice", "TAX INVOICE", "Invoice", "Statement", "Credit Note", "Tax Invoice 12345", "Adjustment Note"]) {
      expect(aliasFromBill(bill({ supplier_name_printed: heading, supplier_list_id: "HAZ" })), heading).toBeNull();
    }
    // a real name with a heading word in it is still learnt
    expect(aliasFromBill(bill({ supplier_name_printed: "Invoice Factoring Australia", supplier_abn_printed: null, supplier_list_id: "HAZ" }))?.alias).toBe("invoice factoring australia");
  });

  it("an alias learnt before the fix is not followed: the same confusion on the next document picks nobody", () => {
    const stale = [alias({ alias: "gt chickens", supplier_list_id: "HAZ" }), alias({ alias: "tax invoice", supplier_list_id: "HAZ" })];
    // really from Visy, with the bill-to name read as the supplier again
    expect(matchSupplier(invoice({ supplier_name: "G & T CHICKENS", bill_to_name: US, supplier_abn: null }), [HAZ, VIS], stale)).toMatchObject({ listId: null, how: "none" });
    // any supplier's document with its heading read as the name
    const headed = matchSupplier(invoice({ supplier_name: "TAX INVOICE", supplier_abn: null }), [HAZ, VIS], stale);
    expect(headed).toEqual({ listId: null, how: "none", candidates: [] });
    // a heading is not matched to a supplier that happens to be called that, either
    const oddlyNamed = supplier({ list_id: "ODD", name: "Tax Invoice" });
    expect(matchSupplier(invoice({ supplier_name: "TAX INVOICE", supplier_abn: null }), [oddlyNamed, VIS], [])).toMatchObject({ listId: null, how: "none" });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// BD-5 (minor): addressed_to_other was not raised for clearly different entities that share a word
// ---------------------------------------------------------------------------------------------------------------------
describe("BD-5: a document addressed to a different entity is pointed out, even when the names share a word", () => {
  const addressedTo = (bill_to_name: string | null) => check(bill({ extraction: readingOf({ bill_to_name }) }));

  it.each(["G&T Holdings Pty Ltd", "GT Meats Pty Ltd", "Flemington Chickens", "T&G Chickens", "G and T Poultry", "G&T Property Trust", "John Kontonis", "Chickens R Us", "The Trustee for G&T Family Trust", "G T", "Accounts Payable"])(
    "'%s' is not G&T Chickens Pty Ltd",
    (name) => {
      const issues = addressedTo(name);
      expect(codes(issues)).toEqual(["warning:addressed_to_other"]);
      expect(issues[0].message).toContain(name);
    },
  );

  it.each(["G&T Chickens", "G & T Chickens Pty. Ltd.", "GT Chickens", "G and T Chickens P/L", "G&T Chickens (Flemington) Pty Ltd", "g&t chickens pty ltd", null])("'%s' is the business, written another way", (name) => {
    expect(addressedTo(name)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// BD-6 (minor): duplicate_in_app missed the same invoice when its Ref No. was shortened or punctuated differently
// ---------------------------------------------------------------------------------------------------------------------
describe("BD-6: the same invoice entered twice is noticed however its Ref No. was written", () => {
  const header = (over: Partial<Bill>): Bill => {
    // the duplicate list holds bill headers, without their lines
    const withLines: Partial<BillWithLines> = bill({ id: "earlier", status: "posted", posted_at: "2026-12-10T03:00:00Z", ...over });
    delete withLines.lines;
    return withLines as Bill;
  };
  const against = (mine: Partial<BillWithLines>, others: Bill[]) => check(bill(mine), { duplicates: others });

  it("an over-long invoice number shortened two different ways", () => {
    const first = header({ invoice_number: "INV-2026-000123456789", ref_number: "000123456789" });
    const issues = against({ invoice_number: "INV-2026-000123456789", ref_number: "2026-000123456789" }, [first]);
    expect(codes(issues)).toEqual(["warning:duplicate_in_app"]);
    expect(issues[0].field).toBe("ref_number");
    expect(issues[0].message).toContain("000123456789");
    expect(issues[0].message).toContain("INV-2026-000123456789");
    expect(issues[0].message).toContain("already in Reckon");
    // it is a warning: a person who knows they are two documents can tick it (the tick is for this warning, not for
    // every possible duplicate: the bare code is not a tick)
    expect(canApprove(issues, ["duplicate_in_app"])).toBe(false);
    expect(canApprove(issues, ticksFor(issues, "duplicate_in_app"))).toBe(true);
  });

  it.each<[string, Partial<Bill>, Partial<Bill>]>([
    ["a space for a hyphen", { ref_number: "INV 1001" }, { ref_number: "INV-1001" }],
    ["a slash and different case", { ref_number: "inv/1001", invoice_number: "inv/1001" }, { ref_number: "INV-1001" }],
    ["the printed invoice numbers match though both Ref Nos. were retyped", { ref_number: "A-778812", invoice_number: "SI-00778812" }, { ref_number: "778812/1", invoice_number: "SI 00778812" }],
    ["one bill's Ref No. is the other's printed invoice number", { ref_number: "778812", invoice_number: "SI-00778812" }, { ref_number: "SI-00778812", invoice_number: "SI-00778812" }],
    ["a shortened Ref No. that is the tail of the other's number", { ref_number: "00778812", invoice_number: "INV-2026-SI-00778812" }, { ref_number: "2026-SI-00778812", invoice_number: null }],
  ])("%s", (_label, mine, theirs) => {
    const issues = against(mine, [header(theirs)]);
    expect(codes(issues)).toEqual(["warning:duplicate_in_app"]);
    expect(issues[0].message).toContain("written differently");
  });

  it("different numbers are not called the same", () => {
    const not: Array<[Partial<Bill>, Partial<Bill>]> = [
      [{ ref_number: "INV-1001" }, { ref_number: "INV-1002", invoice_number: "INV-1002" }],
      [{ ref_number: "INV-1001" }, { ref_number: "INV-11001", invoice_number: "INV-11001" }],
      // a short tail is too little to go on: "1001" is the end of a great many numbers
      [{ ref_number: "1001", invoice_number: "INV-2026-1001" }, { ref_number: "X-51001", invoice_number: "X-51001" }],
      // a common tail means nothing when neither number was shortened by hand
      [{ ref_number: "A-00778812", invoice_number: "A-00778812" }, { ref_number: "00778812", invoice_number: "00778812" }],
      [{ ref_number: "INV-1001" }, { ref_number: null, invoice_number: null }],
    ];
    for (const [mine, theirs] of not) expect(against(mine, [header(theirs)]), JSON.stringify([mine, theirs])).toEqual([]);
    // and never across suppliers, against a discarded bill, or against the bill itself
    expect(against({ ref_number: "INV 1001" }, [header({ supplier_list_id: "S-VISY" }), header({ status: "discarded" }), header({ id: "bill-1" })])).toEqual([]);
  });

  it("says how many when several look the same, and keeps the plain wording for an exact match", () => {
    const exact = against({}, [header({})]);
    expect(exact[0].message).toContain("with Ref No. INV-1001 is already in the app");
    const several = against({ ref_number: "INV 1001" }, [header({}), header({ id: "third", ref_number: "inv1001", status: "needs_review" })]);
    expect(codes(several)).toEqual(["warning:duplicate_in_app"]);
    expect(several[0].message).toContain("2 other documents");
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// BD-7 (minor): a small unmarked GST-free line was absorbed as taxable by the rounding slack
// ---------------------------------------------------------------------------------------------------------------------
describe("BD-7: rounding slack does not make a small GST-free line taxable", () => {
  // forty unmarked lines of $55.50 and an unmarked $1.50 container deposit that carries no GST: GST printed $222.00
  const trays = Array.from({ length: 40 }, (_, i) => exLine({ description: `Tray ${i + 1}`, amount: 55.5 }));
  const deposit = exLine({ description: "Container deposit (GST-free)", amount: 1.5 });
  const reading = invoice({ subtotal_ex_gst: 2221.5, gst_total: 222, total_inc_gst: 2443.5, lines: [...trays, deposit] });

  it("nothing is assumed: the deposit is not coded taxable and no line has a cent moved onto it", () => {
    const b = derived(reading, "lines");
    expect(b.lines).toHaveLength(41);
    expect(b.lines[40].tax_code).toBeNull(); // the reviewer says how the deposit is taxed
    expect(b.lines[40].gst_cents).toBe(0);
    expect(b.lines.every((l) => l.tax_code === null && l.gst_cents === 0)).toBe(true);
    expect(b.lines.slice(0, 40).every((l) => l.amount_ex_cents === 5550)).toBe(true);
    const issues = check(b);
    expect(issues.some((i) => i.code === "line_no_tax_code")).toBe(true);
    expect(canApprove(issues, issues.map((i) => i.code))).toBe(false);
  });

  it("once the deposit is known to be GST-free, the document reconciles to the cent with no line nudged", () => {
    const learnt = [rule({ match_text: "container deposit gst free", account_list_id: ACC_FREIGHT, tax_code: "NCF" })];
    const b = saved(deriveBill(reading, deriveCtx("lines", { rules: learnt })));
    expect(b.lines.slice(0, 40).every((l) => l.amount_ex_cents === 5550 && l.gst_cents === 555 && l.tax_code === "NCG")).toBe(true);
    expect([b.lines[40].amount_ex_cents, b.lines[40].gst_cents, b.lines[40].tax_code]).toEqual([150, 0, "NCF"]);
    // Changed again in the second repair round (LINES-GSTFREE). The remembered line codes the deposit GST-free; the
    // document does not mark it (the reader left every line unmarked), but a person coded that line GST-free on a bill
    // they approved, and the checks are given the supplier's remembered lines as the review screen's are: nothing to
    // ask. Asked without them, the deposit is GST-free only because the GST does not cover it, and the reviewer is shown
    // the line and its amount, as on the summary of the same document.
    expect(check(b, { supplierSettings: supplierSettings({ line_mode: "lines" }), rules: learnt })).toEqual([]);
    const issues = check(b);
    expect(codes(issues)).toEqual(["warning:gst_free_part_unexplained"]);
    expect(issues[0].message).toContain("Line 41 (Container deposit (GST-free)), $1.50, is treated as GST-free");
    expect(canApprove(issues, ticksFor(issues, "gst_free_part_unexplained"))).toBe(true);
    // with the deposit marked GST-free on the document there is nothing to ask
    const marked = invoice({ ...reading, lines: [...trays, { ...deposit, gst_treatment: "gst_free" }] });
    expect(check(saved(deriveBill(marked, deriveCtx("lines", { rules: learnt }))))).toEqual([]);
  });

  it("the summary of the same document splits it the right way", () => {
    const b = derived(reading, "summary");
    expect(money(b)).toEqual([
      [222000, 22200, "NCG"],
      [150, 0, "NCF"],
    ]);
    // Changed for M-4: the split is right, but nothing on the document marks the $1.50 as GST-free (the lines are
    // unmarked), so it is put to the reviewer and no longer goes through without a word.
    const issues = check(b);
    expect(codes(issues)).toEqual(["warning:gst_free_part_unexplained"]);
    expect(issues[0].message).toContain("$1.50");
    // with the deposit marked GST-free on the document there is nothing to ask
    const marked = invoice({ ...reading, lines: [...trays.map((l): ExtractedLine => ({ ...l, gst_treatment: "taxable" })), { ...deposit, gst_treatment: "gst_free" }] });
    expect(check(derived(marked, "summary"))).toEqual([]);
  });

  it("nor when the trays' own GST does not round evenly, and the deposit hides a cent inside the rounding", () => {
    // forty trays at $55.54 (GST 5.554 each) and the $1.50 deposit, GST worked on the taxable total: 2,221.60 / 10 = 222.16.
    // Every line taxable gives 222.15 line by line and 222.31 on the total: a cent from the printed GST, which looks
    // like rounding. With the deposit GST-free the GST is 222.16 exactly, so the document does not say "all taxable".
    const lines = [...Array.from({ length: 40 }, (_, i) => exLine({ description: `Tray ${i + 1}`, amount: 55.54 })), deposit];
    const b = derived(invoice({ subtotal_ex_gst: 2223.1, gst_total: 222.16, total_inc_gst: 2445.26, lines }), "lines");
    expect(b.lines.every((l) => l.tax_code === null && l.gst_cents === 0)).toBe(true);
    expect(check(b).some((i) => i.code === "line_no_tax_code")).toBe(true);
    // marked lines are not assumptions: with the trays marked taxable, the one unmarked line is settled by the GST, exactly
    const marked = lines.map((l, i): ExtractedLine => (i < 40 ? { ...l, gst_treatment: "taxable" } : l));
    const settled = derived(invoice({ subtotal_ex_gst: 2223.1, gst_total: 222.16, total_inc_gst: 2445.26, lines: marked }), "lines");
    expect([settled.lines[40].amount_ex_cents, settled.lines[40].gst_cents, settled.lines[40].tax_code]).toEqual([150, 0, "NCF"]);
    expect(settled.lines.slice(0, 40).every((l) => l.tax_code === "NCG")).toBe(true);
    // Changed in the repair of M-4: the deposit is GST-free only because the GST does not cover it, and the document
    // does not mark it so: the reviewer is shown the line and its amount, and ticks it.
    expect(codes(check(settled))).toEqual(["warning:gst_free_part_unexplained"]);
    expect(check(settled)[0].message).toContain("Line 41 (Container deposit (GST-free)), $1.50");
    // and a deposit that does carry GST is taxable, exactly: (2,221.60 + 1.50) / 10 = 222.31
    const taxed = derived(invoice({ subtotal_ex_gst: 2223.1, gst_total: 222.31, total_inc_gst: 2445.41, lines }), "lines");
    expect(taxed.lines.every((l) => l.tax_code === "NCG")).toBe(true);
    expect(check(taxed)).toEqual([]);
  });

  it("a cent that no other reading explains is still rounding", () => {
    // three unmarked lines of $10.04: 3.00 line by line, 3.01 on the total. A supplier printing 3.02 is a cent out from
    // the nearer of the two, and taxing any one line the other way is nowhere near, so the lines are taxable and the
    // printed GST is kept to the cent.
    const three = ["Bags", "Ties", "Labels"].map((description) => exLine({ description, amount: 10.04 }));
    const b = derived(invoice({ subtotal_ex_gst: 30.12, gst_total: 3.02, total_inc_gst: 33.14, lines: three }), "lines");
    expect(b.lines.map((l) => [l.amount_ex_cents, l.tax_code])).toEqual([
      [1004, "NCG"],
      [1004, "NCG"],
      [1004, "NCG"],
    ]);
    expect(b.lines.reduce((sum, l) => sum + l.gst_cents, 0)).toBe(302);
    expect(check(b)).toEqual([]);
  });

  it("real rounding is still recognised, whether the supplier rounded each line or the total", () => {
    // forty unmarked lines of $1.14: 11c a line is $4.40, a tenth of the total is $4.56
    const small = Array.from({ length: 40 }, (_, i) => exLine({ description: `Item ${i + 1}`, amount: 1.14 }));
    for (const gst of [440, 456]) {
      const b = derived(invoice({ subtotal_ex_gst: 45.6, gst_total: gst / 100, total_inc_gst: (4560 + gst) / 100, lines: small }), "lines");
      expect(b.lines.every((l) => l.tax_code === "NCG"), String(gst)).toBe(true);
      expect(b.lines.reduce((a, l) => a + l.gst_cents, 0), String(gst)).toBe(gst);
      expect(check(b), String(gst)).toEqual([]);
    }
    // well outside both: 30c more than either way of rounding gives
    const out = derived(invoice({ subtotal_ex_gst: 45.6, gst_total: 4.86, total_inc_gst: 50.46, lines: small }), "lines");
    expect(out.lines.every((l) => l.tax_code === null)).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// BD-8 (minor): mapping did not defend its own seam
// ---------------------------------------------------------------------------------------------------------------------
describe("BD-8: the last stop before Reckon refuses whatever validation would have stopped", () => {
  const errorCodes = (b: BillWithLines, s = settings()) => billErrors(b, { refData: refData(), settings: s }).map((i) => i.code);

  it("a request ID the qbXML layer cannot take is refused in plain words, not left to blow up in the builder", () => {
    for (const requestId of ["bill 1", "bïll", "id\t1", "id\n", " id", "", "   "]) {
      const message = refusal(bill(), mapOpts({ requestId }));
      expect(message, JSON.stringify(requestId)).not.toBeNull();
      expect(message, JSON.stringify(requestId)).toMatch(/^The (ID|request)/);
    }
    // the forms the posting layer uses (a UUID) go through and are accepted by the builder itself
    const input = toBillAddInput(bill(), mapOpts({ requestId: "0b9f5a52-7c1e-4a55-9d0e-3f6a1c2b4d5e" }));
    expect(() => billAddRq(input)).not.toThrow();
  });

  it("a GST or subtotal that is not whole cents is an error, not 'no GST stated'", () => {
    const fractionalGst = bill({ gst_cents: 1000.5 });
    expect(errorCodes(fractionalGst)).toEqual(["gst_invalid"]);
    expect(check(fractionalGst)[0]).toMatchObject({ level: "error", code: "gst_invalid", field: "gst_cents" });
    expect(refusal(fractionalGst)).toContain("GST");
    const fractionalSubtotal = bill({ subtotal_cents: 10000.5 });
    expect(errorCodes(fractionalSubtotal)).toEqual(["subtotal_invalid"]);
    expect(refusal(fractionalSubtotal)).not.toBeNull();
    for (const junk of [NaN, Infinity, "1000"]) expect(errorCodes(bill({ gst_cents: junk as unknown as number })), String(junk)).toEqual(["gst_invalid"]);
    // truly not stated is still fine
    expect(check(bill({ gst_cents: null, subtotal_cents: null }))).toEqual([]);
    expect(refusal(bill({ gst_cents: null, subtotal_cents: null }))).toBeNull();
  });

  it("refuses what only validation used to catch, for a caller that maps without validating", () => {
    const wrongAp = settings({ ap_account_list_id: ACC_POULTRY }); // a real, active account, but not Accounts Payable
    const cases: Array<[string, BillWithLines, MappingOptions, string]> = [
      ["an invoice date in 1999", bill({ invoice_date: "1999-12-31", due_date: null }), mapOpts(), "invoice_date_invalid"],
      ["an invoice date in 2150", bill({ invoice_date: "2150-01-01", due_date: null }), mapOpts(), "invoice_date_invalid"],
      [
        "a total over a billion dollars",
        bill({ total_cents: 220000000000, subtotal_cents: 200000000000, gst_cents: 20000000000, lines: [billLine({ amount_ex_cents: 100000000000, gst_cents: 10000000000 }), billLine({ position: 1, amount_ex_cents: 100000000000, gst_cents: 10000000000 })] }),
        mapOpts(),
        "total_too_large",
      ],
      ["an Accounts Payable account of the wrong type", bill(), mapOpts({ settings: wrongAp }), "ap_account_wrong_type"],
      ["a tax code made inactive in Reckon", bill({ lines: [billLine({ tax_code: "OLD" })] }), mapOpts(), "line_tax_code_inactive"],
      ["GST left off a taxable line", bill({ subtotal_cents: 11000, gst_cents: 0, lines: [billLine({ amount_ex_cents: 11000, gst_cents: 0 })] }), mapOpts(), "line_gst_mismatch"],
      ["a foreign currency", bill({ extraction: invoice({ currency: "USD" }) }), mapOpts(), "currency_not_aud"],
      ["a summary bill whose three figures disagree", bill({ line_mode: "summary", subtotal_cents: 9000 }), mapOpts(), "totals_inconsistent"],
    ];
    for (const [label, b, o, code] of cases) {
      expect(errorCodes(b, o.settings), label).toContain(code);
      expect(refusal(b, o), label).not.toBeNull();
    }
  });

  it("every error validation can raise is a refusal here: neither check knows something the other does not", () => {
    const item = (over: Partial<BillWithLines["lines"][number]>) => billLine({ target: "item", account_list_id: null, item_list_id: ITEM_CARTON, ...over });
    const broken: Array<[string, BillWithLines]> = [
      ["supplier_missing", bill({ supplier_list_id: null })],
      ["supplier_unknown", bill({ supplier_list_id: "nope" })],
      ["supplier_inactive", bill({ supplier_list_id: "S-OLD" })],
      ["ref_missing", bill({ ref_number: " " })],
      ["ref_too_long", bill({ ref_number: "123456789012345678901" })],
      ["ref_invalid", bill({ ref_number: "INV\t1001" })],
      ["invoice_date_missing", bill({ invoice_date: null })],
      ["invoice_date_invalid", bill({ invoice_date: "2026-02-30" })],
      ["due_date_invalid", bill({ due_date: "soon" })],
      ["due_before_invoice", bill({ due_date: "2026-12-02" })],
      ["total_missing", bill({ total_cents: null })],
      ["total_not_positive", bill({ total_cents: -11000 })],
      ["gst_invalid", bill({ gst_cents: 999.5 })],
      ["no_lines", bill({ lines: [] })],
      ["line_amount_invalid", bill({ lines: [billLine({ amount_ex_cents: 100.5 })] })],
      ["line_no_account", bill({ lines: [billLine({ account_list_id: null })] })],
      ["line_account_unknown", bill({ lines: [billLine({ account_list_id: "nope" })] })],
      ["line_account_inactive", bill({ lines: [billLine({ account_list_id: ACC_OLD })] })],
      ["line_no_item", bill({ lines: [item({ item_list_id: null })] })],
      ["line_item_unknown", bill({ lines: [item({ item_list_id: "nope" })] })],
      ["line_item_inactive", bill({ lines: [item({ item_list_id: ITEM_OLD })] })],
      ["line_quantity_invalid", bill({ lines: [item({ quantity: 1 / 3 })] })],
      ["line_class_unknown", bill({ lines: [billLine({ class_list_id: "nope" })] })],
      ["line_class_inactive", bill({ lines: [billLine({ class_list_id: CLASS_OLD })] })],
      ["line_no_tax_code", bill({ lines: [billLine({ tax_code: null })] })],
      ["line_tax_code_unknown", bill({ lines: [billLine({ tax_code: "XYZ" })] })],
      ["line_tax_code_inactive", bill({ lines: [billLine({ tax_code: "OLD" })] })],
      ["line_tax_rate_unknown", bill({ lines: [billLine({ tax_code: "ODD" })] })],
      ["line_gst_on_zero_rate", bill({ lines: [billLine({ tax_code: "NCF" })] })],
      ["line_gst_mismatch", bill({ subtotal_cents: 10500, gst_cents: 500, lines: [billLine({ amount_ex_cents: 10500, gst_cents: 500 })] })],
      ["total_mismatch", bill({ total_cents: 11001 })],
      ["gst_mismatch", bill({ subtotal_cents: 10001, gst_cents: 999 })],
      ["currency_not_aud", bill({ extraction: invoice({ currency: "NZD" }) })],
    ];
    for (const [code, b] of broken) {
      expect(errorCodes(b), code).toContain(code);
      expect(check(b).filter((i) => i.level === "error").map((i) => i.code), code).toEqual(errorCodes(b)); // billErrors is validateBill's errors, no more and no fewer
      const message = refusal(b);
      expect(message, code).not.toBeNull();
      expect(message, code).toMatch(/^[A-Z]/);
      expect(message, code).not.toMatch(/undefined|NaN|\[object/);
    }
    // and a bill with nothing wrong goes through
    expect(errorCodes(bill())).toEqual([]);
    expect(mappedTotal(toBillAddInput(bill(), mapOpts()))).toBe(11000);
  });

  it("a quantity that is too large is called too large, not blamed on its decimals", () => {
    const huge = bill({ lines: [billLine({ target: "item", account_list_id: null, item_list_id: ITEM_CARTON, quantity: 1e15 })] });
    const issue = check(huge).find((i) => i.code === "line_quantity_invalid");
    expect(issue?.message).toContain("too large");
    expect(issue?.message).not.toContain("five decimal places");
    expect(refusal(huge)).toContain("too large");
    const thirds = bill({ lines: [billLine({ target: "item", account_list_id: null, item_list_id: ITEM_CARTON, quantity: 2.3333333 })] });
    expect(refusal(thirds)).toContain("five decimal places");
  });

  it("values the builder would choke on are refused here first: a tax code name over six characters, an ID not in Reckon's form", () => {
    const longCode = refData({ taxCodes: [taxCode("GSTPURCH", 10), taxCode("NCF", 0)] });
    const b = bill({ lines: [billLine({ tax_code: "GSTPURCH" })] });
    expect(refusal(b, mapOpts({ refData: longCode }))).toContain("GSTPURCH");
    // S-NOABN is an active supplier in the test company, but no ID Reckon ever gave out looks like that
    expect(refusal(bill({ supplier_list_id: "S-NOABN" }))).toContain("not in the form Reckon gives");
    // whatever mapping lets through, the builder builds: it never meets a value it has to throw at
    for (const good of [bill(), bill({ ref_number: "  INV  1001 " }), bill({ lines: [billLine({ description: "a\u0001b\tc\nd" })] }), bill({ memo: "m".repeat(5000) })]) {
      let built: unknown;
      try {
        built = billAddRq(toBillAddInput(good, mapOpts()));
      } catch (e) {
        expect(e).not.toBeInstanceOf(QbxmlBuildError);
        throw e;
      }
      expect(built).toBeTruthy();
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// BD-9 (minor): a printed date without a year could resolve to next year
// ---------------------------------------------------------------------------------------------------------------------
describe("BD-9: an invoice date printed without its year is the latest such date, not one in the future", () => {
  it("the reviewer's examples, read on 14 December 2026", () => {
    for (const [printed, expected] of [
      ["14/6", "2026-06-14"],
      ["3/4", "2026-04-03"],
      ["1 March", "2026-03-01"],
      ["20 June", "2026-06-20"],
      ["14/12", "2026-12-14"],
    ]) {
      expect(parseAuDate(printed, TODAY, "past"), printed).toBe(expected);
      const b = derived(invoice({ invoice_date_printed: printed, invoice_date: null, subtotal_ex_gst: 100, gst_total: 10, total_inc_gst: 110 }), "summary");
      expect(b.invoice_date, printed).toBe(expected);
      expect(check(b).map((i) => i.code), printed).not.toContain("invoice_date_future");
    }
  });

  it("allows a date a few days ahead, and no further", () => {
    expect(parseAuDate("18/12", TODAY, "past")).toBe("2026-12-18");
    expect(parseAuDate("21/12", TODAY, "past")).toBe("2026-12-21"); // a week ahead: an invoice dated for a delivery to come
    expect(parseAuDate("22/12", TODAY, "past")).toBe("2025-12-22");
    expect(parseAuDate("25 Dec", TODAY, "past")).toBe("2025-12-25");
    // read in the first days of January, a late December date is last month's
    expect(parseAuDate("20 Dec", "2027-01-05", "past")).toBe("2026-12-20");
    expect(parseAuDate("2/1", "2026-12-28", "past")).toBe("2027-01-02");
  });

  it("leaves a printed year alone, and stays 'nearest' unless told otherwise", () => {
    expect(parseAuDate("14/06/2027", TODAY, "past")).toBe("2027-06-14"); // the year is printed: it stands, and validation warns
    expect(parseAuDate("14/6", TODAY)).toBe("2027-06-14");
    expect(parseAuDate("14/6", TODAY, "nearest")).toBe("2027-06-14");
    expect(parseAuDate("29/2", TODAY, "past")).toBeNull(); // no 29 February within reach: not guessed at
    expect(parseAuDate("29/2", "2028-03-10", "past")).toBe("2028-02-29");
  });

  it("does not keep a future year from the reader when the printed text has none", () => {
    expect(resolveReaderDate("14/6", "2027-06-14", TODAY, "past")).toBe("2026-06-14");
    expect(resolveReaderDate("14/6", "2025-06-14", TODAY, "past")).toBe("2025-06-14"); // an older year from the reader is believable
    expect(resolveReaderDate("14/6", "2027-06-14", TODAY)).toBe("2027-06-14"); // unchanged without the hint
    const b = derived(invoice({ invoice_date_printed: "14/6", invoice_date: "2027-06-14" }), "summary");
    expect(b.invoice_date).toBe("2026-06-14");
  });

  it("a due date without a year is the first such date on or after the invoice date", () => {
    expect(parseAuDate("14/1", TODAY, { after: "2026-12-03" })).toBe("2027-01-14");
    expect(parseAuDate("3/12", TODAY, { after: "2026-12-03" })).toBe("2026-12-03");
    // a few days before the invoice date stays in the same year, where it is caught as an error; further back is next year
    expect(parseAuDate("30/11", TODAY, { after: "2026-12-03" })).toBe("2026-11-30");
    expect(parseAuDate("25/11", TODAY, { after: "2026-12-03" })).toBe("2027-11-25");
    // an old invoice entered late: its due date belongs with it, not near today
    expect(parseAuDate("31 Jan", TODAY, { after: "2025-12-20" })).toBe("2026-01-31");
    expect(parseAuDate("14/6", TODAY, { after: "not a date" })).toBe("2027-06-14"); // a hint that is not a date is no hint

    const due = (invoicePrinted: string | null, duePrinted: string) => derived(invoice({ invoice_date_printed: invoicePrinted, invoice_date: null, due_date_printed: duePrinted, due_date: null }), "summary");
    expect([due("3/12", "14/1").invoice_date, due("3/12", "14/1").due_date]).toEqual(["2026-12-03", "2027-01-14"]);
    expect([due("14/6", "14/7").invoice_date, due("14/6", "14/7").due_date]).toEqual(["2026-06-14", "2026-07-14"]);
    // an invoice from March entered in December: due at the end of that March, not the March nearest today
    expect([due("1 March", "31 March").invoice_date, due("1 March", "31 March").due_date]).toEqual(["2026-03-01", "2026-03-31"]);
    expect(due(null, "14/1").due_date).toBe("2027-01-14"); // no invoice date to follow: nearest to today
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// BD-10 (minor): currency_not_aud was a dead end for Australian-dollar labels outside a fixed list
// ---------------------------------------------------------------------------------------------------------------------
describe("BD-10: the currency label is read for what it means", () => {
  const withCurrency = (currency: unknown) => check(bill({ extraction: { ...readingOf(), currency } }));

  it.each(["AUD", "aud", "AUD$", "$AUD", "AU", "A$", "AU$", "$", "Australian Dollars (AUD)", "AUD (inc GST)", "Australian dollars", " aud ", "", null, undefined])("'%s' is Australian dollars", (label) => {
    expect(withCurrency(label)).toEqual([]);
  });

  it.each(["NZD", "usd", "US$", "USD $", "NZ$", "EUR", "€", "GBP", "£", "US Dollars", "New Zealand dollars", "JPY", "ZAR"])("'%s' is another currency: blocked, with the reason", (label) => {
    const issues = withCurrency(label);
    expect(codes(issues)).toEqual(["error:currency_not_aud"]);
    expect(issues[0].message).toContain(label.toUpperCase());
    expect(issues[0].message).toContain("by hand");
  });

  it.each(["dollars", "XYZ", "AUD/USD", "local currency", "CAU", "AUDIT"])("'%s' cannot be told: the reviewer decides, and is not stuck", (label) => {
    const issues = withCurrency(label);
    expect(codes(issues)).toEqual(["warning:currency_unclear"]);
    expect(issues[0].message).toContain(label);
    expect(canApprove(issues, [])).toBe(false);
    expect(canApprove(issues, ticksFor(issues, "currency_unclear"))).toBe(true);
    // a warning is not an error, so the last check before Reckon does not refuse it once approved
    expect(refusal(bill({ extraction: { ...invoice(), currency: label } }))).toBeNull();
  });

  it("copes with a label that is not text", () => {
    for (const odd of [36, {}, [], true]) expect(withCurrency(odd)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// BD-11 (minor): gross mode could not be guarded against the company's tax-inclusive preference being off
// ---------------------------------------------------------------------------------------------------------------------
describe("BD-11: amounts including GST are only sent to a company file known to take them", () => {
  const gross = settings({ amounts_mode: "gross" });

  it("gross mode is refused unless Reckon has confirmed the preference", () => {
    for (const taxInclusiveAllowed of [undefined, null, false]) {
      const message = refusal(bill(), mapOpts({ settings: gross, taxInclusiveAllowed }));
      expect(message, String(taxInclusiveAllowed)).toContain("including GST");
      expect(message, String(taxInclusiveAllowed)).toContain("10% too high");
    }
    const credit = bill({ doc_type: "credit", due_date: null });
    expect(refusal(credit, mapOpts({ settings: gross }))).toContain("credit note");
  });

  it("with the preference confirmed, gross amounts go with the tax-inclusive flag", () => {
    const input = toBillAddInput(bill(), mapOpts({ settings: gross, taxInclusiveAllowed: true }));
    expect(input.isTaxIncluded).toBe(true);
    expect(input.expenseLines.map((l) => [l.amount, l.taxAmount])).toEqual([[11000, 1000]]);
    expect(mappedTotal(input)).toBe(11000);
  });

  it("net mode, the default, does not depend on the preference at all", () => {
    for (const taxInclusiveAllowed of [undefined, null, false, true]) {
      const input = toBillAddInput(bill(), mapOpts({ taxInclusiveAllowed }));
      expect(input.isTaxIncluded).toBe(false);
      expect(input.expenseLines.map((l) => [l.amount, l.taxAmount])).toEqual([[10000, 1000]]);
    }
  });
});
