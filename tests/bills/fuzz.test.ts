/**
 * Seeded tests of how the bill logic behaves when the reading is wrong, and of the seam with the qbXML layer.
 *
 * The reader's output is checked before it gets here, but a misread figure is still a figure. Whatever comes in, the
 * bill logic must never throw at the reviewer, never change a printed line amount, and never let a bill through that
 * does not add up. And whatever it lets through must be something the qbXML layer will actually build.
 */
import { describe, expect, it } from "vitest";
import { deriveBill, deriveLines, type DeriveContext } from "@/lib/bills/derive";
import { MappingError, mappedTotal, toBillAddInput, toVendorCreditAddInput } from "@/lib/bills/mapping";
import { matchSupplier } from "@/lib/bills/supplierMatch";
import { canApprove, validateBill } from "@/lib/bills/validate";
import type { ExtractedInvoice, ExtractedLine } from "@/lib/extract/types";
import { amountToCents, billAddRq, vendorCreditAddRq } from "@/lib/reckon/qbxml";
import type { XmlNode } from "@/lib/reckon/qbxml";
import type { LineMode } from "@/lib/types";
import { ACC_AP, ACC_FREIGHT, ACC_POULTRY, CLASS_PLANT, ITEM_CARTON, SUP, TODAY, dollars, exLine, invoice, refData, rng, rule, saved, settings, supplierSettings } from "./helpers";

type Rng = ReturnType<typeof rng>;

function ctx(mode: LineMode, over: Partial<DeriveContext> = {}): DeriveContext {
  return { documentId: "doc-1", createdBy: null, supplierListId: SUP, refData: refData(), settings: settings(), supplierSettings: supplierSettings({ line_mode: mode }), rules: [], today: TODAY, ...over };
}
const validateCtx = () => ({ refData: refData(), settings: settings(), supplierSettings: supplierSettings(), duplicates: [], today: TODAY, businessName: "G&T Chickens Pty Ltd" });
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

/** A reading with figures that need not agree with each other at all. */
function noisy(r: Rng): ExtractedInvoice {
  const amount = () => {
    const kind = r.int(0, 11);
    if (kind === 0) return null;
    if (kind === 1) return 0;
    if (kind === 2) return -dollars(r.int(1, 50000));
    if (kind === 3) return r.int(1, 99999) / 1000; // three decimals, as a unit price column might be misread
    if (kind === 4) return 9312345678907; // a barcode in the amount column
    return dollars(r.int(1, 500000));
  };
  const flag = () => r.pick([true, false, null]);
  const lines: ExtractedLine[] = Array.from({ length: r.int(0, 8) }, (_, i) =>
    exLine({
      description: r.pick(["Whole birds 20kg", "Freight", "Cartons 500mm", "", "Fuel levy", "Pallet hire x 4"]) + (r.chance(0.3) ? ` ${i}` : ""),
      quantity: r.pick([null, 0, -3, 2.5, 1 / 3]),
      unit_price: r.pick([null, 0, 12.3456, -4]),
      amount: amount(),
      amount_includes_gst: flag(),
      gst_amount: r.chance(0.2) ? amount() : null,
      gst_treatment: r.pick(["taxable", "gst_free", "unknown"]),
    }),
  );
  return invoice({
    kind: r.pick(["invoice", "invoice", "credit_note"]),
    invoice_number: r.pick(["INV-1", "  A  1 ", null, "X".repeat(30)]),
    invoice_date_printed: r.pick(["03/12/2026", "12/25/2026", "soon", null]),
    invoice_date: r.pick(["2026-12-03", "2026-02-30", null]),
    subtotal_ex_gst: amount(),
    gst_total: r.chance(0.7) ? amount() : null,
    total_inc_gst: amount(),
    supplier_abn: r.pick(["51 824 753 556", "51 824 753 557", "junk", null]),
    lines,
  });
}

describe("randomised: readings that do not add up", () => {
  it("1,000 noisy readings: nothing throws, no printed amount is changed, and nothing wrong can be approved", () => {
    const r = rng(6006);
    const rules = [rule({ match_text: "freight", account_list_id: ACC_FREIGHT, tax_code: "NCG" }), rule({ match_text: "whole birds", account_list_id: ACC_POULTRY, tax_code: "NCF" })];
    let approvable = 0;
    for (let n = 0; n < 1000; n++) {
      const inv = noisy(r);
      const label = `noisy case ${n}`;
      const mode: LineMode = r.pick(["summary", "lines"]);
      const c = ctx(mode, { rules: r.chance(0.5) ? rules : [], supplierSettings: supplierSettings({ line_mode: mode, default_tax_code: r.pick([null, null, "NCG", "NCF"]) }) });

      expect(() => matchSupplier(inv, refData().suppliers, []), label).not.toThrow();
      const derived = deriveBill(inv, c);
      const bill = saved(derived);
      for (const l of bill.lines) {
        expect(Number.isSafeInteger(l.amount_ex_cents) && Number.isSafeInteger(l.gst_cents), label).toBe(true);
        expect(Object.is(l.amount_ex_cents, -0) || Object.is(l.gst_cents, -0), label).toBe(false);
      }
      // the other mode can always be derived from the stored reading too
      expect(() => deriveLines(inv, mode === "summary" ? "lines" : "summary", c), label).not.toThrow();

      if (derived.bill.line_mode === "lines") {
        // one bill line per readable invoice line, and each printed amount is still there: either as the amount
        // excluding GST, or as the amount and its GST together
        const printed = inv.lines.map((l) => (typeof l.amount === "number" && Math.abs(l.amount) < 1e8 ? Math.round(l.amount * 100) : null)).filter((v): v is number => v !== null);
        expect(bill.lines, label).toHaveLength(printed.length);
        bill.lines.forEach((l, i) => {
          const p = Math.abs(printed[i]);
          // three-decimal figures are rounded to cents on the way in, so allow that one cent
          const kept = [Math.abs(l.amount_ex_cents), Math.abs(l.amount_ex_cents + l.gst_cents)].some((v) => Math.abs(v - p) <= 1);
          expect(kept, `${label} line ${i}: ${printed[i]} became ${l.amount_ex_cents} + ${l.gst_cents}`).toBe(true);
        });
      }

      const issues = validateBill(bill, validateCtx());
      for (const i of issues) expect(i.message, label).not.toMatch(/undefined|NaN|\[object/);
      const errors = issues.filter((i) => i.level === "error");
      const opts = { settings: settings({ amounts_mode: r.pick(["net", "gross"] as const) }), refData: refData(), marker: "GTB-7K2M9QXA", requestId: "r1", taxInclusiveAllowed: true };
      const map = () => (bill.doc_type === "credit" ? toVendorCreditAddInput(bill, opts) : toBillAddInput(bill, opts));
      if (errors.length === 0) {
        // nothing blocks it: then it really does add up, and it maps to exactly its total
        approvable++;
        expect(sum(bill.lines.map((l) => l.amount_ex_cents + l.gst_cents)), label).toBe(bill.total_cents);
        if (bill.gst_cents !== null) expect(sum(bill.lines.map((l) => l.gst_cents)), label).toBe(bill.gst_cents);
        expect(canApprove(issues, issues.map((i) => i.key ?? i.code)), label).toBe(true);
        expect(mappedTotal(map()), label).toBe(bill.total_cents);
      } else {
        expect(canApprove(issues, issues.map((i) => i.key ?? i.code)), label).toBe(false);
        // and the last check before Reckon either refuses it in plain words or agrees with the total; it never guesses
        try {
          expect(mappedTotal(map()), label).toBe(bill.total_cents);
        } catch (e) {
          if (!(e instanceof MappingError)) throw e;
          expect(e.message, label).toMatch(/^[A-Z]/);
        }
      }
    }
    // a fair share of the noise happens to be consistent, so both branches are exercised
    expect(approvable).toBeGreaterThan(10);
    expect(approvable).toBeLessThan(900);
  });

  it("copes with readings that are not shaped like readings at all", () => {
    const shapes: unknown[] = [
      { kind: "invoice" },
      { kind: "credit_note", lines: "none", total_inc_gst: "110.00", gst_total: "10.00" },
      { ...invoice(), lines: [null, 5, "x", {}, { amount: "12.00" }, { description: 7, amount: 5, gst_treatment: "exempt" }] },
      { ...invoice(), subtotal_ex_gst: {}, gst_total: [], total_inc_gst: true, invoice_number: 123, supplier_abn: 51824753556, bank_bsb: 63000, note: { text: "x" }, confidence: "certain", page_from: 1.5 },
      { ...invoice(), total_inc_gst: Infinity, gst_total: NaN, subtotal_ex_gst: -Infinity, lines: [exLine({ amount: NaN }), exLine({ amount: 1e300 })] },
    ];
    // no reading at all: nothing to derive lines from, and no bill to make
    for (const nothing of [null, undefined, "reading", 7]) {
      expect(deriveLines(nothing as unknown as ExtractedInvoice, "lines", ctx("lines"))).toEqual([]);
      expect(deriveLines(nothing as unknown as ExtractedInvoice, "summary", ctx("summary"))).toEqual([]);
      expect(() => deriveBill(nothing as unknown as ExtractedInvoice, ctx("summary"))).toThrow(/invoice or a credit note/);
    }
    // a tax code list with a rate that is not a rate
    const oddRates = refData({ taxCodes: [{ ...refData().taxCodes[0], purchase_rate_percent: 150 }, refData().taxCodes[1]] });
    const taxed = invoice({ subtotal_ex_gst: 100, gst_total: 10, total_inc_gst: 110, lines: [exLine({ amount: 100, gst_treatment: "taxable" })] });
    for (const mode of ["summary", "lines"] as const) {
      const derived = deriveBill(taxed, ctx(mode, { refData: oddRates }));
      expect(derived.lines.map((l) => [l.amount_ex_cents, l.gst_cents])).toEqual([[10000, 1000]]); // 10% by law when Reckon's rate is unusable
      const codes = validateBill(saved(derived), { ...validateCtx(), refData: oddRates }).map((i) => i.code);
      expect(codes).toEqual(["line_tax_rate_unknown"]);
    }

    for (const shape of shapes) {
      const inv = shape as ExtractedInvoice;
      for (const mode of ["summary", "lines"] as const) {
        const derived = deriveBill(inv, ctx(mode));
        expect(() => validateBill(saved(derived), validateCtx())).not.toThrow();
        expect(() => deriveLines(inv, mode, ctx(mode))).not.toThrow();
      }
      expect(() => matchSupplier(inv, refData().suppliers, [])).not.toThrow();
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The seam with the qbXML layer
// ---------------------------------------------------------------------------------------------------------------------
function leaves(node: XmlNode, name: string): string[] {
  const own = node.name === name && node.text !== undefined ? [node.text] : [];
  return [...own, ...(node.children ?? []).flatMap((c) => leaves(c, name))];
}
const centsOf = (texts: string[]) => sum(texts.map((t) => amountToCents(t) as number));

describe("randomised: what is mapped is what the qbXML layer builds", () => {
  it("300 bills and credit notes, both amount modes: the request builds and its amounts are the bill's", () => {
    const r = rng(7007);
    // remembered lines: cartons are an item with a class, freight is an account line
    const rules = [rule({ match_text: "cartons", target: "item", account_list_id: null, item_list_id: ITEM_CARTON, class_list_id: CLASS_PLANT, tax_code: "NCG" }), rule({ match_text: "freight", account_list_id: ACC_FREIGHT, tax_code: "NCG" })];
    for (let n = 0; n < 300; n++) {
      const label = `qbxml case ${n}`;
      const credit = r.chance(0.25);
      const sign = credit && r.chance(0.5) ? -1 : 1;
      const count = r.int(1, 10);
      const ex: number[] = [];
      const taxable: boolean[] = [];
      const lines: ExtractedLine[] = [];
      for (let i = 0; i < count; i++) {
        const kind = r.pick(["Cartons 500mm", "Freight", "Whole birds 20kg"]);
        taxable.push(kind !== "Whole birds 20kg");
        ex.push(r.int(100, 300000));
        lines.push(exLine({ description: `${kind} x ${r.int(1, 40)}`, quantity: r.pick([null, r.int(1, 40), r.int(1, 99999) / 1000]), amount: dollars(sign * ex[i]), gst_treatment: taxable[i] ? "taxable" : "gst_free", amount_includes_gst: false }));
      }
      const gst = sum(ex.map((e, i) => (taxable[i] ? Math.floor(e / 10) + (e % 10 >= 5 ? 1 : 0) : 0)));
      const total = sum(ex) + gst;
      const inv = invoice({
        kind: credit ? "credit_note" : "invoice",
        invoice_number: `Q${r.int(1, 99999)}`,
        po_number: r.pick([null, "PO 4501234"]),
        due_date: credit ? null : "2027-01-02",
        subtotal_ex_gst: dollars(sign * (total - gst)),
        gst_total: dollars(sign * gst),
        total_inc_gst: dollars(sign * total),
        lines,
      });
      const mode: LineMode = r.pick(["summary", "lines"]);
      const bill = saved(deriveBill(inv, ctx(mode, { rules })));
      expect(validateBill(bill, validateCtx()).filter((i) => i.level === "error"), label).toEqual([]);

      for (const amounts_mode of ["net", "gross"] as const) {
        const opts = { settings: settings({ amounts_mode, ap_account_list_id: r.pick([null, ACC_AP]) }), refData: refData(), marker: "GTB-7K2M9QXA", requestId: `gtb-${n}`, taxInclusiveAllowed: true };
        const rq = credit ? vendorCreditAddRq(toVendorCreditAddInput(bill, opts)) : billAddRq(toBillAddInput(bill, opts));
        expect(rq.name, label).toBe(credit ? "VendorCreditAddRq" : "BillAddRq");
        expect(rq.attrs?.requestID, label).toBe(`gtb-${n}`);
        const amounts = centsOf(leaves(rq, "Amount"));
        const tax = centsOf(leaves(rq, "TaxAmount"));
        expect(leaves(rq, "IsTaxIncluded"), label).toEqual([amounts_mode === "gross" ? "true" : "false"]);
        expect(amounts_mode === "gross" ? amounts : amounts + tax, label).toBe(total);
        expect(tax, label).toBe(gst);
        expect(leaves(rq, "RefNumber"), label).toEqual([bill.ref_number]);
        expect(leaves(rq, "Memo")[0], label).toMatch(/^GTB-7K2M9QXA/);
        expect(leaves(rq, "DueDate"), label).toEqual(credit ? [] : ["2027-01-02"]);
      }
    }
  });
});
