/**
 * Seeded randomised tests of the one rule everything rests on: whatever a consistent invoice looks like, the lines
 * derived from it add up to its printed total and GST to the cent, pass validation once coded, and map to Reckon
 * inputs whose total is the bill total in both amount modes.
 *
 * The generator builds invoices the way suppliers really print them: amounts excluding or including GST, GST rounded
 * line by line or once on the total, discounts as negative lines, credit notes with either sign convention, and with
 * or without the per-line markings the reader may or may not have seen.
 */
import { describe, expect, it } from "vitest";
import { deriveBill, deriveLines, type DeriveContext } from "@/lib/bills/derive";
import { gstAtRate, rateFor, splitInclusive } from "@/lib/bills/gst";
import { mappedTotal, toBillAddInput, toVendorCreditAddInput } from "@/lib/bills/mapping";
import { canApprove, validateBill } from "@/lib/bills/validate";
import type { ExtractedInvoice, ExtractedLine } from "@/lib/extract/types";
import type { BillWithLines, LineMode, NewBillLine } from "@/lib/types";
import { ACC_FREIGHT, ACC_POULTRY, SUP, TODAY, dollars, exLine, invoice, refData, rng, rule, saved, settings, supplierSettings, ticksFor } from "./helpers";

type Rng = ReturnType<typeof rng>;
type Mix = "taxable" | "free" | "mixed";

interface Generated {
  inv: ExtractedInvoice;
  mix: Mix;
  credit: boolean;
  inclusive: boolean;
  /** What the document says, as positive cents. */
  total: number;
  gst: number;
  /** Per line, positive-document sign: the printed amount, and whether the line is taxable. */
  printed: number[];
  taxable: boolean[];
  taxableEx: number; // sum of the taxable lines excluding GST, when amounts are printed excluding GST
  /** The one of the three totals the reader did not find, if any. */
  hide: "subtotal" | "gst" | "total" | null;
}

const round = (n: number, d: number) => {
  // half away from zero, on whole numbers
  const q = Math.floor(Math.abs(n) / d);
  const up = (Math.abs(n) - q * d) * 2 >= d ? 1 : 0;
  return Math.sign(n) * (q + up);
};
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

function generate(r: Rng, opts: { markTreatment?: boolean } = {}): Generated {
  const mix: Mix = r.pick(["taxable", "taxable", "free", "mixed", "mixed"]);
  const credit = r.chance(0.2);
  const inclusive = r.chance(0.4);
  const gstOnTotal = r.chance(0.5); // the supplier rounds GST once on the total rather than line by line
  const count = mix === "mixed" ? r.int(2, 12) : r.int(1, 12);

  // amounts excluding GST, $20.00 to $5,000.00, with the odd cents that make rounding interesting
  const ex: number[] = [];
  const taxable: boolean[] = [];
  for (let i = 0; i < count; i++) {
    ex.push(r.int(2000, r.chance(0.5) ? 9999 : 500000));
    taxable.push(mix === "taxable" ? true : mix === "free" ? false : i === 0 ? true : i === 1 ? false : r.chance(0.5));
  }
  // sometimes a discount: a negative line of up to 30% of the lines it is taken off
  if (r.chance(0.3)) {
    const discountTaxable = mix === "mixed" ? r.chance(0.5) : mix === "taxable";
    const base = sum(ex.filter((_, i) => taxable[i] === discountTaxable));
    ex.push(-r.int(100, Math.max(100, Math.floor(base * 0.3))));
    taxable.push(discountTaxable);
  }

  let printed: number[];
  let total: number;
  let gst: number;
  if (!inclusive) {
    printed = ex.slice();
    const taxableSum = sum(ex.filter((_, i) => taxable[i]));
    gst = gstOnTotal ? round(taxableSum, 10) : sum(ex.map((e, i) => (taxable[i] ? round(e, 10) : 0)));
    total = sum(ex) + gst;
  } else {
    printed = ex.map((e, i) => (taxable[i] ? e + round(e, 10) : e));
    total = sum(printed);
    const taxableInc = sum(printed.filter((_, i) => taxable[i]));
    gst = gstOnTotal ? round(taxableInc, 11) : sum(printed.map((p, i) => (taxable[i] ? round(p, 11) : 0)));
  }
  const subtotal = total - gst;

  // what the reader saw: a mixed document must mark its lines (or the app has to be told another way)
  const markTreatment = opts.markTreatment ?? (mix === "mixed" ? true : r.chance(0.5));
  const markIncludes = r.chance(0.5);
  const sign = credit && r.chance(0.5) ? -1 : 1; // credit notes are printed with or without minus signs
  const lines: ExtractedLine[] = printed.map((p, i) =>
    exLine({
      description: `${taxable[i] ? "Packaging" : "Poultry"} line ${i + 1}`,
      amount: dollars(sign * p),
      amount_includes_gst: markIncludes ? inclusive : null,
      gst_treatment: markTreatment ? (taxable[i] ? "taxable" : "gst_free") : "unknown",
    }),
  );

  // one of the three totals is sometimes not printed
  const hide: Generated["hide"] = r.chance(0.25) ? r.pick(["subtotal", "gst", "total"] as const) : null;
  const inv = invoice({
    kind: credit ? "credit_note" : "invoice",
    invoice_number: `R${r.int(1000, 999999)}`,
    subtotal_ex_gst: hide === "subtotal" ? null : dollars(sign * subtotal),
    gst_total: hide === "gst" ? null : dollars(sign * gst),
    total_inc_gst: hide === "total" ? null : dollars(sign * total),
    lines,
  });
  return { inv, mix, credit, inclusive, total, gst, printed, taxable, taxableEx: sum(ex.filter((_, i) => taxable[i])), hide };
}

function ctx(mode: LineMode, over: Partial<DeriveContext> = {}): DeriveContext {
  return {
    documentId: "doc-1",
    createdBy: null,
    supplierListId: SUP,
    refData: refData(),
    settings: settings(),
    supplierSettings: supplierSettings({ line_mode: mode, default_account_list_id: ACC_POULTRY }),
    rules: [],
    today: TODAY,
    ...over,
  };
}

const validateCtx = () => ({ refData: refData(), settings: settings(), supplierSettings: supplierSettings(), duplicates: [], today: TODAY, businessName: "G&T Chickens Pty Ltd" });
const lineSum = (lines: Array<Pick<NewBillLine, "amount_ex_cents" | "gst_cents">>) => sum(lines.map((l) => l.amount_ex_cents + l.gst_cents));
const gstSum = (lines: Array<Pick<NewBillLine, "gst_cents">>) => sum(lines.map((l) => l.gst_cents));

/**
 * A document whose GST the reader did not find (M-1). Nothing is made up for it: the bill carries no GST figure, and
 * whatever the lines then come to, it never goes through without a person. Either something still has to be decided
 * (a line the document does not mark has no tax code), or GST worked out from the document's own markings is put to
 * the reviewer as not read from the document. Only a document that carries no GST at all can be clean.
 */
function checkGstNotRead(g: Generated, bill: BillWithLines, label: string) {
  expect(bill.gst_cents, label).toBeNull();
  const issues = validateBill(bill, validateCtx());
  const blocked = issues.some((i) => i.level === "error");
  if (gstSum(bill.lines) !== 0) {
    expect(blocked || issues.some((i) => i.code === "gst_not_on_document"), `${label}: ${issues.map((i) => i.code).join(", ")}`).toBe(true);
    expect(canApprove(issues, []), label).toBe(false);
  } else if (!blocked) {
    expect(g.gst, label).toBe(0);
  }
  if (g.gst !== 0) expect(canApprove(issues, []), label).toBe(false);
}

/**
 * The checks every derived bill must pass, whatever the mode. Answers false for a document whose GST was not read:
 * its lines are not settled by the app, so the checks that follow in each test do not apply to it.
 */
function checkBill(g: Generated, bill: BillWithLines, label: string): boolean {
  // The header is the document's, as positive amounts. Changed for M-1: a GST or a subtotal the reader did not find
  // used to be worked out from the other two figures; now it stays empty. A total that was not found is still the
  // subtotal plus the GST, and is marked as worked out (below).
  expect(bill.doc_type, label).toBe(g.credit ? "credit" : "bill");
  expect(bill.total_cents, label).toBe(g.total);
  expect(bill.gst_cents, label).toBe(g.hide === "gst" ? null : g.gst);
  expect(bill.subtotal_cents, label).toBe(g.hide === "subtotal" ? null : g.total - g.gst);
  if (g.hide === "gst") {
    checkGstNotRead(g, bill, label);
    return false;
  }

  // the invariant
  expect(lineSum(bill.lines), label).toBe(g.total);
  expect(gstSum(bill.lines), label).toBe(g.gst);
  for (const l of bill.lines) {
    expect(Number.isInteger(l.amount_ex_cents) && Number.isInteger(l.gst_cents), label).toBe(true);
    expect(l.tax_code, label).not.toBeNull();
    expect(l.account_list_id, label).toBe(ACC_POULTRY);
  }

  // it passes validation as it stands (it is already coded to the supplier's account), with nothing to tick off,
  // except that a total the app worked out has to be confirmed against the document
  const issues = validateBill(bill, validateCtx());
  expect(issues.map((i) => i.code), `${label}: ${issues.map((i) => i.message).join(" | ")}`).toEqual(g.hide === "total" ? ["total_not_read"] : []);
  expect(canApprove(issues, []), label).toBe(g.hide !== "total");
  expect(canApprove(issues, ticksFor(issues, "total_not_read")), label).toBe(true);

  // and maps to Reckon inputs whose total is the bill total, in both amount modes
  for (const amounts_mode of ["net", "gross"] as const) {
    const opts = { settings: settings({ amounts_mode }), refData: refData(), marker: "GTB-7K2M9QXA", requestId: "r1", taxInclusiveAllowed: true };
    const input = g.credit ? toVendorCreditAddInput(bill, opts) : toBillAddInput(bill, opts);
    const all = [...input.expenseLines, ...input.itemLines];
    expect(all, label).toHaveLength(bill.lines.length);
    const amounts = sum(all.map((l) => l.amount));
    const tax = sum(all.map((l) => l.taxAmount ?? 0));
    if (amounts_mode === "net") {
      expect(input.isTaxIncluded, label).toBe(false);
      expect(amounts + tax, label).toBe(g.total);
      expect(amounts, label).toBe(g.total - g.gst);
    } else {
      expect(input.isTaxIncluded, label).toBe(true);
      expect(amounts, label).toBe(g.total);
    }
    expect(tax, label).toBe(g.gst);
    expect(mappedTotal(input), label).toBe(g.total);
    // GST is stated for every line that can carry it and for no other
    all.forEach((l) => expect(l.taxAmount !== undefined, label).toBe(rateFor(l.taxCode, refData().taxCodes)! > 0));
  }
  return true;
}

describe("randomised: deriveBill in lines mode", () => {
  it("400 consistent invoices: the lines add up, validate and map", () => {
    const r = rng(1001);
    const seen = { taxable: 0, free: 0, mixed: 0, credit: 0, inclusive: 0, moved: 0 };
    for (let n = 0; n < 400; n++) {
      const g = generate(r);
      const label = `lines case ${n}`;
      const derived = deriveBill(g.inv, ctx("lines"));
      expect(derived.bill.line_mode, label).toBe("lines");
      const bill = saved(derived);
      // one bill line per invoice line, whatever was read of the totals
      expect(bill.lines, label).toHaveLength(g.printed.length);
      if (!checkBill(g, bill, label)) continue;

      // each line keeping its printed amount and its own tax treatment
      bill.lines.forEach((l, i) => {
        expect(l.position, label).toBe(i);
        expect(l.tax_code, label).toBe(g.taxable[i] ? "NCG" : "NCF");
        if (g.inclusive) expect(l.amount_ex_cents + l.gst_cents, label).toBe(g.printed[i]);
        else expect(l.amount_ex_cents, label).toBe(g.printed[i]);
        // GST is what the printed amount works out to (a tenth of an ex-GST amount, an eleventh of an inclusive
        // one), give or take the one cent that may have been moved onto the line
        const worked = !g.taxable[i] ? 0 : g.inclusive ? splitInclusive(g.printed[i], 10).gst : gstAtRate(g.printed[i], 10);
        expect(Math.abs(l.gst_cents - worked), label).toBeLessThanOrEqual(1);
        if (!g.taxable[i]) expect(l.gst_cents, label).toBe(0);
        if (l.gst_cents !== worked) seen.moved++;
        // and never more than the two cents validation allows away from the rate on the ex-GST amount
        if (g.taxable[i]) expect(Math.abs(l.gst_cents - gstAtRate(l.amount_ex_cents, 10)), label).toBeLessThanOrEqual(2);
      });
      seen[g.mix]++;
      if (g.credit) seen.credit++;
      if (g.inclusive) seen.inclusive++;
    }
    // every kind of document really was exercised, and so was the moving of cents
    for (const [kind, count] of Object.entries(seen)) expect(count, kind).toBeGreaterThan(30);
  });
});

describe("randomised: deriveBill in summary mode", () => {
  it("400 consistent invoices: one or two lines that add up, validate and map", () => {
    const r = rng(2002);
    let two = 0;
    for (let n = 0; n < 400; n++) {
      const g = generate(r);
      const label = `summary case ${n}`;
      const derived = deriveBill(g.inv, ctx("summary"));
      expect(derived.bill.line_mode, label).toBe("summary");
      const bill = saved(derived);
      expect(bill.lines.length, label).toBeLessThanOrEqual(2);
      if (!checkBill(g, bill, label)) continue;

      const codes = bill.lines.map((l) => l.tax_code);
      if (g.gst === 0) {
        // nothing carries GST (or what does nets to nothing)
        expect(codes, label).toEqual(["NCF"]);
      } else if (g.mix === "taxable") {
        expect(codes, label).toEqual(["NCG"]);
        expect(bill.lines[0].gst_cents, label).toBe(g.gst);
      } else {
        expect(g.mix, label).toBe("mixed");
        expect(codes, label).toEqual(["NCG", "NCF"]);
        expect(bill.lines[0].gst_cents, label).toBe(g.gst);
        expect(bill.lines[1].gst_cents, label).toBe(0);
        // the split is the invoice's own: exactly the taxable lines
        if (!g.inclusive) expect(bill.lines[0].amount_ex_cents, label).toBe(g.taxableEx);
        two++;
      }
    }
    expect(two).toBeGreaterThan(80);
  });

  it("300 invoices with no lines read at all: built from the totals alone", () => {
    const r = rng(3003);
    let splits = 0;
    for (let n = 0; n < 300; n++) {
      const g = generate(r);
      const label = `totals-only case ${n}`;
      const derived = deriveBill({ ...g.inv, lines: [] }, ctx("summary"));
      const bill = saved(derived);
      // without lines the sign of a credit note's lines is unknown, but the header still settles everything needed
      expect(lineSum(bill.lines), label).toBe(g.total);
      const issues = validateBill(bill, validateCtx());
      if (g.hide === "gst") {
        // (M-1) no GST read and no lines to go by: the whole total sits on one line with no tax code, for a person to decide
        expect(bill.lines.map((l) => [l.gst_cents, l.tax_code]), label).toEqual([[0, null]]);
        expect(issues.filter((i) => i.level === "error").map((i) => i.code), label).toEqual(["line_no_tax_code"]);
        continue;
      }
      expect(gstSum(bill.lines), label).toBe(g.gst);
      expect(bill.lines.length, label).toBeLessThanOrEqual(2);
      expect(issues.filter((i) => i.level === "error"), `${label}: ${issues.map((i) => i.message).join(" | ")}`).toEqual([]);
      // (M-4) a part coded GST-free with no lines read to say so is always put to the reviewer
      const split = bill.lines.length === 2;
      expect(issues.some((i) => i.code === "gst_free_part_unexplained"), label).toBe(split);
      if (split) splits++;
      const opts = { settings: settings(), refData: refData(), marker: "GTB-7K2M9QXA", requestId: "r1" };
      const input = g.credit ? toVendorCreditAddInput(bill, opts) : toBillAddInput(bill, opts);
      expect(mappedTotal(input), label).toBe(g.total);
    }
    expect(splits).toBeGreaterThan(50);
  });
});

describe("randomised: switching mode on a stored bill", () => {
  it("300 bills: re-deriving the other mode from the stored reading keeps the invariant", () => {
    const r = rng(4004);
    for (let n = 0; n < 300; n++) {
      const g = generate(r);
      const start: LineMode = r.pick(["summary", "lines"]);
      const other: LineMode = start === "summary" ? "lines" : "summary";
      const derived = deriveBill(g.inv, ctx(start));
      // the reading as the database hands it back
      const stored = JSON.parse(JSON.stringify(derived.bill.extraction)) as ExtractedInvoice;
      const lines = deriveLines(stored, other, ctx(start));
      // (M-1) with no GST read the lines are not settled by the app, so there is no sum to hold them to
      if (g.hide !== "gst") {
        expect(lineSum(lines), `switch case ${n}`).toBe(g.total);
        expect(gstSum(lines), `switch case ${n}`).toBe(g.gst);
      }
      // and switching back gives exactly what was there before
      expect(deriveLines(stored, start, ctx(start)), `switch case ${n}`).toEqual(derived.lines);
    }
  });
});

describe("randomised: mixed invoices the document does not mark, settled by what was learnt", () => {
  it("300 invoices: remembered lines make the GST reconcile, and nothing is assumed without them", () => {
    const r = rng(5005);
    let settledByRules = 0;
    let leftOpen = 0;
    let notRead = 0;
    for (let n = 0; n < 300; n++) {
      let g = generate(r, { markTreatment: false });
      while (g.mix !== "mixed") g = generate(r, { markTreatment: false });
      const label = `learnt case ${n}`;

      // without rules: the lines cannot all be taxable and cannot all be GST-free, so no tax code is assumed
      const bare = deriveBill(g.inv, ctx("lines"));
      if (bare.lines.every((l) => l.tax_code === null)) leftOpen++;
      else {
        // the only way a mixed document reconciles as "all one thing" is when the other part carries no GST at all
        expect(gstSum(bare.lines), label).toBe(g.gst);
        expect(lineSum(bare.lines), label).toBe(g.total);
      }

      // with what was learnt from an earlier bill: "packaging line" is NCG to Freight, "poultry line" is NCF to Poultry
      const rules = [rule({ match_text: "packaging line", account_list_id: ACC_FREIGHT, tax_code: "NCG" }), rule({ match_text: "poultry line", account_list_id: ACC_POULTRY, tax_code: "NCF" })];
      const derived = deriveBill(g.inv, ctx("lines", { rules }));
      const bill = saved(derived);
      if (g.hide === "gst") {
        // (M-1) With no GST read there is nothing to test what was learnt against, so no tax code is taken from it
        // (the accounts still are). This used to settle, against a GST made up from the other two totals.
        bill.lines.forEach((l, i) => {
          expect([l.tax_code, l.gst_cents], label).toEqual([null, 0]);
          expect(l.account_list_id, label).toBe(g.taxable[i] ? ACC_FREIGHT : ACC_POULTRY);
        });
        expect(validateBill(bill, validateCtx()).some((i) => i.code === "line_no_tax_code"), label).toBe(true);
        notRead++;
        continue;
      }
      expect(lineSum(bill.lines), label).toBe(g.total);
      expect(gstSum(bill.lines), label).toBe(g.gst);
      bill.lines.forEach((l, i) => {
        expect(l.tax_code, label).toBe(g.taxable[i] ? "NCG" : "NCF");
        expect(l.account_list_id, label).toBe(g.taxable[i] ? ACC_FREIGHT : ACC_POULTRY);
      });
      expect(validateBill(bill, validateCtx()).filter((i) => i.level === "error"), label).toEqual([]);
      settledByRules++;
    }
    expect(settledByRules + notRead).toBe(300);
    expect(notRead).toBeGreaterThan(10);
    expect(leftOpen).toBeGreaterThan(280);
  });
});
