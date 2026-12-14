/**
 * The second repair round (LINES-GSTFREE): on a bill entered line by line, which GST-free lines a person is asked to
 * look at.
 *
 * The warning gst_free_part_unexplained was added for a line that is GST-free only because the sums need it: a
 * "Balance brought forward" copied as a line, say, coded GST-free because the GST does not cover it. After the first
 * repair it also came up on the everyday invoice of a poultry processor: whole birds (GST-free) and cartons (taxable),
 * with only the cartons marked on the document, the birds coded GST-free by a remembered line or by the supplier's
 * usual tax code. Every such invoice asked for a tick, so staff would learn to tick it without reading.
 *
 * Now a GST-free line is put to a person only when nothing but the sums stands behind it: the document does not mark
 * it, and no person has coded it GST-free before (a remembered line, learnt from a line a person approved, or the
 * supplier's usual tax code). A line that reads as a balance carried over from an earlier invoice is always asked about.
 */
import { describe, expect, it } from "vitest";
import { deriveBill, type DeriveContext } from "@/lib/bills/derive";
import { canApprove, validateBill, type ValidateContext } from "@/lib/bills/validate";
import { normaliseDescription } from "@/lib/text";
import type { BillWithLines, SupplierLineRule } from "@/lib/types";
import type { ExtractedInvoice } from "@/lib/extract/types";
import { ACC_FREIGHT, ACC_POULTRY, SUP, TODAY, exLine, invoice, refData, rule, saved, settings, supplierSettings, ticksFor } from "./helpers";

const lines = supplierSettings({ line_mode: "lines" });
const deriveCtx = (over: Partial<DeriveContext> = {}): DeriveContext => ({
  documentId: "doc-1",
  createdBy: null,
  supplierListId: SUP,
  refData: refData(),
  settings: settings(),
  supplierSettings: lines,
  rules: [],
  today: TODAY,
  ...over,
});
const validateCtx = (over: Partial<ValidateContext> = {}): ValidateContext => ({
  refData: refData(),
  settings: settings(),
  supplierSettings: lines,
  duplicates: [],
  today: TODAY,
  businessName: "G&T Chickens Pty Ltd",
  ...over,
});
const codes = (issues: ReturnType<typeof validateBill>) => issues.map((i) => `${i.level}:${i.code}`);
const UNMARKED = "warning:gst_free_part_unexplained";

/** How learn remembers a line: by its description reduced to the kind of thing it is. */
const remembered = (description: string, over: Partial<SupplierLineRule> = {}) => rule({ match_text: normaliseDescription(description), account_list_id: ACC_POULTRY, ...over });
const birdsGstFree = remembered("Whole birds size 16", { tax_code: "NCF" });

// The everyday invoice: $4,000.00 of whole birds and $200.00 of cartons, GST $20.00, only the cartons marked taxable.
const everyday = (birds = 4000, cartons = 200, over: Partial<ExtractedInvoice> = {}) =>
  invoice({
    subtotal_ex_gst: birds + cartons,
    gst_total: cartons / 10,
    total_inc_gst: birds + cartons + cartons / 10,
    lines: [exLine({ description: "Whole birds size 16", amount: birds }), exLine({ description: "Cartons 20kg", amount: cartons, gst_treatment: "taxable" })],
    ...over,
  });

/** The bill a document becomes, and its checks, with what the app knows about the supplier. */
function bothWays(reading: ExtractedInvoice, known: { rules?: readonly SupplierLineRule[]; defaultTaxCode?: string | null } = {}): { bill: BillWithLines; issues: ReturnType<typeof validateBill> } {
  const supplier = supplierSettings({ line_mode: "lines", default_tax_code: known.defaultTaxCode ?? null });
  const rules = [...(known.rules ?? [])];
  const bill = saved(deriveBill(reading, deriveCtx({ supplierSettings: supplier, rules })));
  return { bill, issues: validateBill(bill, validateCtx({ supplierSettings: supplier, rules })) };
}
const money = (b: BillWithLines) => b.lines.map((l) => [l.amount_ex_cents, l.gst_cents, l.tax_code]);

describe("LINES-GSTFREE: a GST-free line a person has coded before is not put to them again", () => {
  it("the first time, the birds are GST-free only because the GST covers just the cartons: a person looks", () => {
    const { bill, issues } = bothWays(everyday());
    expect(money(bill)).toEqual([
      [400000, 0, "NCF"],
      [20000, 2000, "NCG"],
    ]);
    expect(codes(issues)).toEqual([UNMARKED]);
    expect(issues[0].message).toContain("Line 1 (Whole birds size 16), $4,000.00, is treated as GST-free because the GST ($20.00) only covers $200.00.");
  });

  it("once the birds are remembered as GST-free, the everyday invoice goes through with nothing to tick, whatever the amounts", () => {
    for (const [birds, cartons] of [
      [4000, 200],
      [3650.4, 310],
      [12875.15, 90],
    ]) {
      const { bill, issues } = bothWays(everyday(birds, cartons), { rules: [birdsGstFree] });
      expect(bill.lines.map((l) => l.tax_code)).toEqual(["NCF", "NCG"]);
      expect(issues).toEqual([]);
      expect(canApprove(issues, [])).toBe(true);
    }
  });

  it("the same when the cartons are not marked either, and both lines are remembered", () => {
    const reading = everyday(4000, 200, { lines: [exLine({ description: "Whole birds size 16", amount: 4000 }), exLine({ description: "Cartons 20kg", amount: 200 })] });
    const { bill, issues } = bothWays(reading, { rules: [birdsGstFree, remembered("Cartons 20kg", { account_list_id: ACC_FREIGHT, tax_code: "NCG" })] });
    expect(money(bill)).toEqual([
      [400000, 0, "NCF"],
      [20000, 2000, "NCG"],
    ]);
    expect(issues).toEqual([]);
  });

  it("or when the supplier's usual tax code is GST-free (set on the supplier's page)", () => {
    const { bill, issues } = bothWays(everyday(), { defaultTaxCode: "NCF" });
    expect(money(bill)).toEqual([
      [400000, 0, "NCF"],
      [20000, 2000, "NCG"],
    ]);
    expect(issues).toEqual([]);
  });

  it("it is the remembered line that stands behind the birds: without it the same bill is put to a person", () => {
    const { bill } = bothWays(everyday(), { rules: [birdsGstFree] });
    expect(codes(validateBill(bill, validateCtx()))).toEqual([UNMARKED]);
    expect(validateBill(bill, validateCtx({ rules: [birdsGstFree] }))).toEqual([]);
  });

  it("what is remembered has to be GST-free, for this supplier, for this kind of line", () => {
    const { bill } = bothWays(everyday());
    for (const [what, rules] of [
      ["remembered as taxable", [remembered("Whole birds size 16", { tax_code: "NCG" })]],
      ["remembered with no tax code", [remembered("Whole birds size 16", { tax_code: null })]],
      ["remembered for another supplier", [remembered("Whole birds size 16", { tax_code: "NCF", supplier_list_id: "S-VISY" })]],
      ["another kind of line remembered", [remembered("Whole legs", { tax_code: "NCF" })]],
      ["a tax code Reckon does not know", [remembered("Whole birds size 16", { tax_code: "XYZ" })]],
    ] as const) {
      expect(codes(validateBill(bill, validateCtx({ rules: [...rules] }))), what).toEqual([UNMARKED]);
    }
    // a usual tax code that carries GST, or another supplier's settings, say nothing about the birds either
    expect(codes(validateBill(bill, validateCtx({ supplierSettings: supplierSettings({ line_mode: "lines", default_tax_code: "NCG" }) })))).toEqual([UNMARKED]);
    expect(codes(validateBill(bill, validateCtx({ supplierSettings: supplierSettings({ supplier_list_id: "S-VISY", line_mode: "lines", default_tax_code: "NCF" }) })))).toEqual([UNMARKED]);
  });

  it("only the line a person has not coded is named, and only its amount", () => {
    // the birds are remembered; a $150.00 "Pallet hire" row is unmarked, unremembered and GST-free only by the sums
    const reading = invoice({
      subtotal_ex_gst: 4350,
      gst_total: 20,
      total_inc_gst: 4370,
      lines: [exLine({ description: "Whole birds size 16", amount: 4000 }), exLine({ description: "Pallet hire", amount: 150 }), exLine({ description: "Cartons 20kg", amount: 200, gst_treatment: "taxable" })],
    });
    const { bill, issues } = bothWays(reading, { rules: [birdsGstFree] });
    expect(money(bill)).toEqual([
      [400000, 0, "NCF"],
      [15000, 0, "NCF"],
      [20000, 2000, "NCG"],
    ]);
    expect(codes(issues)).toEqual([UNMARKED]);
    expect(issues[0].message).toContain("Line 2 (Pallet hire), $150.00, is treated as GST-free");
    expect(issues[0].message).not.toContain("Whole birds");
    expect(issues[0].line).toBe(1);
  });
});

describe("LINES-GSTFREE: a balance carried over from an earlier invoice is always put to a person", () => {
  // the case the warning was added for (M-4): $500.00 owing from before, copied as a line, coded GST-free by the sums
  const usage = exLine({ description: "Usage and supply", amount: 300, gst_treatment: "taxable", amount_includes_gst: false });
  const withBalance = (description: string, amount = 500) => invoice({ subtotal_ex_gst: null, gst_total: 30, total_inc_gst: 300 + amount + 30, lines: [exLine({ description, amount }), usage] });

  it("however the line came to be GST-free: by the sums, a remembered line, or the supplier's usual tax code", () => {
    const description = "Balance brought forward";
    for (const [how, known] of [
      ["the sums alone", {}],
      ["remembered as GST-free after an earlier tick", { rules: [remembered(description, { tax_code: "NCF" })] }],
      ["the supplier's usual tax code", { defaultTaxCode: "NCF" }],
    ] as const) {
      const { bill, issues } = bothWays(withBalance(description, 730), known);
      expect(money(bill), how).toEqual([
        [73000, 0, "NCF"],
        [30000, 3000, "NCG"],
      ]);
      expect(codes(issues), how).toEqual([UNMARKED]);
      expect(issues[0].message, how).toContain("Line 1 (Balance brought forward), $730.00, is treated as GST-free because the GST ($30.00) only covers $300.00.");
      expect(canApprove(issues, ticksFor(issues, "gst_free_part_unexplained")), how).toBe(true);
    }
  });

  it.each(["Balance brought forward", "Bal b/f", "Balance B/F from October", "Previous balance", "Opening balance", "Balance owing", "Overdue amount", "Unpaid invoices", "Arrears", "Prior account balance"])(
    '"%s", remembered as GST-free, is still asked about',
    (description) => {
      const { issues } = bothWays(withBalance(description), { rules: [remembered(description, { tax_code: "NCF" })], defaultTaxCode: "NCF" });
      expect(codes(issues)).toEqual([UNMARKED]);
    },
  );

  it.each(["Whole birds size 16", "Container deposit", "Wheel balance and alignment", "Balance scales hire", "Outstanding service"])('"%s" is an ordinary line', (description) => {
    const { issues } = bothWays(withBalance(description), { rules: [remembered(description, { tax_code: "NCF" })] });
    expect(issues).toEqual([]);
  });
});
