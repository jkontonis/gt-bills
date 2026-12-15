/**
 * The second repair round (LINES-GSTFREE), after the second attack: money carried over from an earlier invoice.
 *
 * A row like "Brought forward $500.00" does not belong on a bill. When the reader copies it as a line all the same,
 * it is coded GST-free (the GST does not cover it), and approved it would be booked a second time in Reckon. The
 * first repair excused a GST-free line that a person had coded before (a remembered line, or the supplier's usual tax
 * code), except for a line that reads as such a balance. Only some wordings were caught: "Balance brought forward"
 * was, "Brought forward", "B/F", "Balance due", "Opening bal", "Amount overdue", "Past due" and "Outstanding" were
 * not. On Hazeldene's, whose usual tax code is GST-free, every one of those went through with nothing to tick.
 *
 * Now (lib/bills/balances readsAsEarlierBalance) the common Australian wordings are caught with or without "balance"
 * in front, and a GST-free line that reads like that is always put to a person: whatever codes it GST-free (the sums,
 * a remembered line, the supplier's usual tax code, or the document marking it), and on a bill that claims no GST.
 */
import { describe, expect, it } from "vitest";
import { readsAsEarlierBalance } from "@/lib/bills/balances";
import { deriveBill, earlierBalancesRead, gstFreeLinesOnDocument, gstFreeOnDocument, type DeriveContext } from "@/lib/bills/derive";
import { canApprove, validateBill } from "@/lib/bills/validate";
import type { ExtractedInvoice, ExtractedLine } from "@/lib/extract/types";
import { normaliseDescription } from "@/lib/text";
import type { BillWithLines, LineMode, SupplierLineRule } from "@/lib/types";
import { ACC_POULTRY, SUP, TODAY, exLine, invoice, refData, rule, saved, settings, supplierSettings, ticksFor } from "./helpers";

const UNMARKED = "warning:gst_free_part_unexplained";
const codes = (issues: ReturnType<typeof validateBill>) => issues.map((i) => `${i.level}:${i.code}`);
const remembered = (description: string, taxCode = "NCF"): SupplierLineRule => rule({ match_text: normaliseDescription(description), account_list_id: ACC_POULTRY, tax_code: taxCode });

/** The bill a reading becomes, and its checks, with what the app knows about the supplier. */
function checked(reading: ExtractedInvoice, mode: LineMode = "lines", known: { rules?: SupplierLineRule[]; defaultTaxCode?: string | null } = {}): { bill: BillWithLines; issues: ReturnType<typeof validateBill> } {
  const supplier = supplierSettings({ line_mode: mode, default_tax_code: known.defaultTaxCode ?? null });
  const rules = known.rules ?? [];
  const ctx: DeriveContext = { documentId: "doc-1", createdBy: null, supplierListId: SUP, refData: refData(), settings: settings(), supplierSettings: supplier, rules, today: TODAY };
  const bill = saved(deriveBill(reading, ctx));
  return { bill, issues: validateBill(bill, { refData: refData(), settings: settings(), supplierSettings: supplier, duplicates: [], today: TODAY, businessName: "G&T Chickens Pty Ltd", rules }) };
}
const money = (b: BillWithLines) => b.lines.map((l) => [l.description, l.amount_ex_cents, l.gst_cents, l.tax_code]);

const cartons = exLine({ description: "Cartons 20kg", amount: 300, gst_treatment: "taxable", amount_includes_gst: false });
/** $500.00 carried over, copied as a line, beside $300.00 of cartons with GST $30.00. */
const withCarried = (words: string, amount = 500, over: Partial<ExtractedLine> = {}) =>
  invoice({ subtotal_ex_gst: null, gst_total: 30, total_inc_gst: amount + 330, lines: [exLine({ description: words, amount, amount_includes_gst: false, ...over }), cartons] });

/** What Australian statements and invoices call money carried over (the checker's list, and the ones caught before). */
const CARRIED = [
  "Balance brought forward",
  "Brought forward",
  "Brought fwd",
  "B/F",
  "B/Fwd balance",
  "Bal b/f",
  "Balance B/F from October",
  "bfwd",
  "Amount brought forward",
  "Carried forward",
  "C/F",
  "Balance carried over",
  "Balance due",
  "Balance from last statement",
  "Balance owing",
  "Balance as at 30/09/2026",
  "Previous invoice",
  "Previous balance",
  "Prev. balance",
  "Prior account balance",
  "Opening balance",
  "Opening bal",
  "Last month's account",
  "Last statement",
  "Amount overdue",
  "Overdue amount",
  "Past due",
  "Unpaid invoice INV-1001",
  "Unpaid invoices",
  "Outstanding",
  "Outstanding amount",
  "O/S balance",
  "Amount due",
  "Arrears",
  "Payment received - thank you",
  "Less payment",
];

/** Ordinary GST-free lines, a poultry processor's own shorthand among them. */
const ORDINARY = [
  "Whole birds size 16",
  "WHOLE BIRDS SIZE 14",
  "Chicken thigh fillet",
  "Chicken BF 5kg",
  "Chicken B/F 2kg",
  "Chicken B/S fillet",
  "Whole birds O/S",
  "Container deposit",
  "Wheel balance and alignment",
  "Balance scales hire",
  "Balance of order",
  "Outstanding service",
  "Sundry adjustment",
  "Statement adjustment",
  "Freight",
];

describe("readsAsEarlierBalance", () => {
  it.each(CARRIED)('"%s" reads as carried over', (words) => {
    expect(readsAsEarlierBalance(words)).toBe(true);
    expect(readsAsEarlierBalance(words.toUpperCase())).toBe(true);
  });
  it.each(ORDINARY)('"%s" is an ordinary line', (words) => {
    expect(readsAsEarlierBalance(words)).toBe(false);
  });
  it("reads nothing into what is not text", () => {
    for (const nothing of [null, undefined, 12, "", "  ", "500.00", {}]) expect(readsAsEarlierBalance(nothing)).toBe(false);
  });
});

describe("a GST-free line that reads as carried over is asked about, however it came to be GST-free", () => {
  it.each(CARRIED)('"%s": with the supplier\'s usual tax code GST-free (Hazeldene\'s, the everyday poultry supplier)', (words) => {
    const { bill, issues } = checked(withCarried(words), "lines", { defaultTaxCode: "NCF" });
    expect(money(bill)).toEqual([
      [words, 50000, 0, "NCF"],
      ["Cartons 20kg", 30000, 3000, "NCG"],
    ]);
    expect(codes(issues)).toEqual([UNMARKED]);
    expect(issues[0].message).toContain(`Line 1 (${words}), $500.00, is treated as GST-free because the GST ($30.00) only covers $300.00.`);
    expect(issues[0].message).toContain("It reads as money carried over from an earlier invoice");
    expect(canApprove(issues, [])).toBe(false);
  });

  it.each(CARRIED)('"%s": remembered as GST-free from a month when it was ticked and approved', (words) => {
    const { bill, issues } = checked(withCarried(words, 730), "lines", { rules: [remembered(words)] });
    expect(bill.lines.map((l) => l.tax_code)).toEqual(["NCF", "NCG"]);
    expect(codes(issues)).toEqual([UNMARKED]);
    expect(issues[0].message).toContain(`Line 1 (${words}), $730.00, is treated as GST-free`);
  });

  it.each(ORDINARY)('"%s", remembered as GST-free, goes through with nothing to tick', (words) => {
    expect(checked(withCarried(words), "lines", { rules: [remembered(words)] }).issues).toEqual([]);
  });

  it("a balance row the document marks GST-free (a legend that marks only the taxable rows) is asked about, line by line or as a summary", () => {
    // "* includes GST": the cartons carry the asterisk; the reader calls the unmarked rows GST-free and copies the balance
    const reading = invoice({
      subtotal_ex_gst: null,
      gst_total: 30,
      total_inc_gst: 830,
      lines: [exLine({ description: "Balance brought forward", amount: 500, gst_treatment: "gst_free", amount_includes_gst: false }), { ...cartons, description: "Cartons 20kg *" }],
    });
    const lines = checked(reading, "lines");
    expect(codes(lines.issues)).toEqual([UNMARKED]);
    expect(lines.issues[0].message).toContain("Line 1 (Balance brought forward), $500.00, is treated as GST-free because the GST ($30.00) only covers $300.00.");
    expect(lines.issues[0].message).toContain("however it is marked or was coded before");

    const summary = checked(reading, "summary");
    expect(money(summary.bill).map((l) => l.slice(1))).toEqual([
      [30000, 3000, "NCG"],
      [50000, 0, "NCF"],
    ]);
    expect(codes(summary.issues)).toEqual([UNMARKED]);
    expect(summary.issues[0].message).toBe(
      '$500.00 of this bill is treated as GST-free, because the GST ($30.00) only covers $300.00. Among the lines read from the document, "Balance brought forward" ($500.00) reads as money carried over from an earlier invoice (a balance brought forward, an amount overdue, or a payment), and the total here includes it. That is not part of this invoice, however the document marks it: the earlier invoice\'s bill already has it, and entered here it would be in Reckon twice. Check the document: take that amount off the total if it is owed on an earlier invoice, or tick this once you have seen that $500.00 of this bill really is GST-free and part of this invoice.',
    );
    expect(canApprove(summary.issues, ticksFor(summary.issues, "gst_free_part_unexplained"))).toBe(true);

    // the same reading with an ordinary GST-free row marked the same way asks nothing, either way
    const eggs = { ...reading, lines: [{ ...reading.lines[0], description: "Eggs 700g" }, reading.lines[1]] };
    expect(checked(eggs, "lines").issues).toEqual([]);
    expect(checked(eggs, "summary").issues).toEqual([]);
  });

  it("a balance row does not answer for another GST-free line of the same amount, nor take a mark from one", () => {
    // the document marks "Eggs" $500.00 GST-free; the balance row is $500.00 too: one mark, two lines
    const reading = invoice({
      subtotal_ex_gst: null,
      gst_total: 30,
      total_inc_gst: 1330,
      lines: [exLine({ description: "Eggs 700g", amount: 500, gst_treatment: "gst_free", amount_includes_gst: false }), exLine({ description: "Brought forward", amount: 500, amount_includes_gst: false }), cartons],
    });
    const { issues } = checked(reading, "lines");
    expect(codes(issues)).toEqual([UNMARKED]);
    expect(issues[0].message).toContain("Line 2 (Brought forward), $500.00, is treated as GST-free");
    expect(issues[0].message).not.toContain("Eggs");
  });

  it("names the plain and the carried-over lines apart when both are asked about", () => {
    const reading = invoice({
      subtotal_ex_gst: null,
      gst_total: 30,
      total_inc_gst: 980,
      lines: [exLine({ description: "Pallet hire", amount: 150, amount_includes_gst: false }), exLine({ description: "Opening bal", amount: 500, amount_includes_gst: false }), cartons],
    });
    const { issues } = checked(reading, "lines");
    expect(codes(issues)).toEqual([UNMARKED]);
    expect(issues[0].message).toContain("Line 1 (Pallet hire), $150.00 and Line 2 (Opening bal), $500.00 ($650.00 in all), are treated as GST-free");
    expect(issues[0].message).toContain("Nothing read from the document marks Line 1 (Pallet hire) as GST-free.");
    expect(issues[0].message).toContain("Line 2 (Opening bal) reads as money carried over from an earlier invoice");
    expect(issues[0].line).toBe(0);
  });
});

describe("a bill that claims no GST at all", () => {
  // Hazeldene's invoice of whole birds only, GST $0.00, with last month's $500.00 copied as a row
  const birdsOnly = (extra?: ExtractedLine) =>
    invoice({
      subtotal_ex_gst: null,
      gst_total: 0,
      total_inc_gst: 4000 + (typeof extra?.amount === "number" ? extra.amount : 0),
      lines: [exLine({ description: "Whole birds size 16", amount: 4000, amount_includes_gst: false }), ...(extra ? [extra] : [])],
    });
  const forward = exLine({ description: "Brought forward", amount: 500, amount_includes_gst: false });

  it("line by line: the carried-over line is asked about; the birds are not", () => {
    const { bill, issues } = checked(birdsOnly(forward), "lines", { defaultTaxCode: "NCF" });
    expect(money(bill)).toEqual([
      ["Whole birds size 16", 400000, 0, "NCF"],
      ["Brought forward", 50000, 0, "NCF"],
    ]);
    expect(codes(issues)).toEqual([UNMARKED]);
    expect(issues[0].message).toContain("Line 2 (Brought forward), $500.00, is coded GST-free. It reads as money carried over from an earlier invoice");
    expect(issues[0].line).toBe(1);
    // without it the everyday all-GST-free invoice has nothing to tick, as before
    expect(checked(birdsOnly(), "lines", { defaultTaxCode: "NCF" }).issues).toEqual([]);
    expect(checked(birdsOnly(), "lines").issues).toEqual([]);
  });

  it("as a summary: the total holds the carried-over row, so the GST-free total is asked about", () => {
    const { bill, issues } = checked(birdsOnly(forward), "summary");
    expect(money(bill).map((l) => l.slice(1))).toEqual([[450000, 0, "NCF"]]);
    expect(codes(issues)).toEqual([UNMARKED]);
    expect(issues[0].message).toContain('$4,500.00 of this bill is treated as GST-free: this bill claims no GST. Among the lines read from the document, "Brought forward" ($500.00) reads as money carried over');
    // nothing to ask when the reading has no such row, or when the total does not hold it (reading_lines_mismatch says so)
    expect(checked(birdsOnly(), "summary").issues).toEqual([]);
    const outside = invoice({ ...birdsOnly(forward), total_inc_gst: 4000 });
    expect(codes(checked(outside, "summary").issues)).toEqual(["warning:reading_lines_mismatch"]);
  });
});

describe("what the document marks GST-free never includes a carried-over row", () => {
  const refs = { refData: refData(), settings: settings() };
  const figures = { totalCents: 83000, gstCents: 3000 };

  it("gstFreeOnDocument and gstFreeLinesOnDocument leave it out", () => {
    const marked = (description: string) => invoice({ lines: [exLine({ description, amount: 500, gst_treatment: "gst_free", amount_includes_gst: false }), cartons] });
    expect(gstFreeLinesOnDocument(marked("Eggs 700g"), figures, refs)).toEqual([50000]);
    expect(gstFreeOnDocument(marked("Eggs 700g"), figures, refs)).toBe(50000);
    for (const words of ["Balance brought forward", "B/F", "Amount overdue", "Payment received"]) {
      expect(gstFreeLinesOnDocument(marked(words), figures, refs), words).toEqual([]);
      expect(gstFreeOnDocument(marked(words), figures, refs), words).toBe(0);
    }
  });

  it("earlierBalancesRead lists the rows of the reading that read as carried over, with their amounts", () => {
    const reading = invoice({
      lines: [exLine({ description: "Whole birds", amount: 4000 }), exLine({ description: "Bal b/f", amount: 500 }), exLine({ description: "Payment received", amount: -200 }), exLine({ description: "Overdue", amount: null })],
    });
    expect(earlierBalancesRead(reading)).toEqual([
      { description: "Bal b/f", amountCents: 50000 },
      { description: "Payment received", amountCents: -20000 },
    ]);
    for (const nothing of [null, undefined, "text", [], { lines: "x" }]) expect(earlierBalancesRead(nothing)).toEqual([]);
  });
});
