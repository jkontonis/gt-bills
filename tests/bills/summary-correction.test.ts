/**
 * A summary bill whose total or GST a person corrects: the one or two lines built from those figures have to follow,
 * keeping the coding the reviewer chose. Also: a rebuild of the lines from the stored reading is held against the
 * bill's own (corrected) figures, not against the figures as first read.
 */
import { describe, expect, it } from "vitest";
import { draftFromBill, summaryLinesFollowing, toNewLines, type SummaryAnchor } from "@/components/review/editorModel";
import { deriveLines, summaryLines, summaryLinesAfterCorrection, type DeriveLinesContext, type SummaryCorrection } from "@/lib/bills/derive";
import { validateBill } from "@/lib/bills/validate";
import type { NewBillLine } from "@/lib/types";
import { ACC_FREIGHT, ACC_POULTRY, CLASS_PLANT, ITEM_CARTON, SUP, bill, billLine, exLine, invoice, refData, settings, supplierSettings } from "./helpers";

const ctx = (over: Partial<DeriveLinesContext> = {}): DeriveLinesContext => ({ supplierListId: SUP, refData: refData(), settings: settings(), supplierSettings: null, rules: [], ...over });

const line = (over: Partial<NewBillLine> = {}): NewBillLine => ({
  position: 0,
  description: "Invoice INV-1001: goods and services with GST",
  quantity: null,
  unit_price: null,
  amount_ex_cents: 10000,
  gst_cents: 1000,
  tax_code: "NCG",
  target: "account",
  account_list_id: ACC_POULTRY,
  item_list_id: null,
  class_list_id: null,
  ...over,
});
const free = (over: Partial<NewBillLine> = {}): NewBillLine => line({ position: 1, description: "Invoice INV-1001: goods and services GST-free", amount_ex_cents: 5000, gst_cents: 0, tax_code: "NCF", ...over });

const correction = (over: Partial<SummaryCorrection> = {}): SummaryCorrection => ({
  docType: "bill",
  refNumber: "INV-1001",
  from: { totalCents: 11000, gstCents: 1000 },
  to: { totalCents: 13200, gstCents: 1200 },
  lines: [line()],
  ...over,
});

const figures = (lines: NewBillLine[] | null) => (lines ?? []).map((l) => [l.amount_ex_cents, l.gst_cents, l.tax_code]);
const addsUp = (lines: NewBillLine[]) => ({ total: lines.reduce((a, l) => a + l.amount_ex_cents + l.gst_cents, 0), gst: lines.reduce((a, l) => a + l.gst_cents, 0) });

describe("summaryLinesAfterCorrection", () => {
  it("rebuilds the one line for the corrected total and GST", () => {
    const lines = summaryLinesAfterCorrection(correction(), ctx())!;
    expect(figures(lines)).toEqual([[12000, 1200, "NCG"]]);
    expect(addsUp(lines)).toEqual({ total: 13200, gst: 1200 });
  });

  it("keeps the account, class, tax code and wording the reviewer chose", () => {
    const mine = line({ description: "December birds", account_list_id: ACC_FREIGHT, class_list_id: CLASS_PLANT, tax_code: "CAG" });
    const [rebuilt] = summaryLinesAfterCorrection(correction({ lines: [mine] }), ctx())!;
    expect(rebuilt).toEqual({ ...mine, amount_ex_cents: 12000, gst_cents: 1200 });
  });

  it("keeps an item line an item line", () => {
    const mine = line({ target: "item", account_list_id: null, item_list_id: ITEM_CARTON });
    const [rebuilt] = summaryLinesAfterCorrection(correction({ lines: [mine] }), ctx())!;
    expect(rebuilt).toMatchObject({ target: "item", item_list_id: ITEM_CARTON, account_list_id: null, amount_ex_cents: 12000, gst_cents: 1200 });
  });

  it("follows a corrected total alone: what is not covered by the GST becomes a GST-free line, coded like the first", () => {
    // $110.00 with $10.00 GST, corrected to $160.00: the GST says $100.00 was taxable, so $50.00 was not
    const lines = summaryLinesAfterCorrection(correction({ to: { totalCents: 16000, gstCents: 1000 }, lines: [line({ account_list_id: ACC_FREIGHT, class_list_id: CLASS_PLANT })] }), ctx())!;
    expect(figures(lines)).toEqual([
      [10000, 1000, "NCG"],
      [5000, 0, "NCF"],
    ]);
    expect(lines.map((l) => [l.position, l.account_list_id, l.class_list_id])).toEqual([
      [0, ACC_FREIGHT, CLASS_PLANT],
      [1, ACC_FREIGHT, CLASS_PLANT],
    ]);
    expect(lines[1].description).toBe("Invoice INV-1001: goods and services GST-free");
  });

  it("follows a corrected GST alone", () => {
    // read as $160.00 with $1.00 GST (two lines: $10.00 taxable, $149.00 GST-free); the GST is really $10.00
    const before = [line({ amount_ex_cents: 1000, gst_cents: 100 }), free({ amount_ex_cents: 14900, account_list_id: ACC_FREIGHT })];
    const lines = summaryLinesAfterCorrection(correction({ from: { totalCents: 16000, gstCents: 100 }, to: { totalCents: 16000, gstCents: 1000 }, lines: before }), ctx())!;
    expect(figures(lines)).toEqual([
      [10000, 1000, "NCG"],
      [5000, 0, "NCF"],
    ]);
    // each rebuilt line keeps the account of the old line of its own kind
    expect(lines.map((l) => l.account_list_id)).toEqual([ACC_POULTRY, ACC_FREIGHT]);
  });

  it("goes from two lines to one when the corrected figures leave nothing GST-free, keeping the taxable line's coding", () => {
    const before = [line({ account_list_id: ACC_FREIGHT }), free()];
    const lines = summaryLinesAfterCorrection(correction({ from: { totalCents: 16000, gstCents: 1000 }, to: { totalCents: 11000, gstCents: 1000 }, lines: before }), ctx())!;
    expect(figures(lines)).toEqual([[10000, 1000, "NCG"]]);
    expect(lines[0].account_list_id).toBe(ACC_FREIGHT);
  });

  it("turns a GST-free bill into a taxable one when GST is entered, keeping the account", () => {
    const before = [free({ position: 0, amount_ex_cents: 11000, account_list_id: ACC_FREIGHT })];
    const lines = summaryLinesAfterCorrection(correction({ from: { totalCents: 11000, gstCents: 0 }, to: { totalCents: 11000, gstCents: 1000 }, lines: before }), ctx())!;
    expect(figures(lines)).toEqual([[10000, 1000, "NCG"]]);
    expect(lines[0].account_list_id).toBe(ACC_FREIGHT);
    expect(lines[0].description).toBe("Invoice INV-1001: goods and services with GST");
  });

  it("uses the tax code the reviewer chose when the document states no GST", () => {
    // no GST printed: the whole total sat on one line with no tax code until the reviewer chose one
    const taxable = [line({ description: "Invoice INV-1001: goods and services", amount_ex_cents: 10000, gst_cents: 1000, tax_code: "NCG" })];
    expect(figures(summaryLinesAfterCorrection(correction({ from: { totalCents: 11000, gstCents: null }, to: { totalCents: 22000, gstCents: null }, lines: taxable }), ctx()))).toEqual([[20000, 2000, "NCG"]]);
    const gstFree = [line({ amount_ex_cents: 11000, gst_cents: 0, tax_code: "NCF" })];
    expect(figures(summaryLinesAfterCorrection(correction({ from: { totalCents: 11000, gstCents: null }, to: { totalCents: 22000, gstCents: null }, lines: gstFree }), ctx()))).toEqual([[22000, 0, "NCF"]]);
    // and with no tax code chosen yet, the whole new total stays on the one open line
    const open = [line({ amount_ex_cents: 11000, gst_cents: 0, tax_code: null })];
    expect(figures(summaryLinesAfterCorrection(correction({ from: { totalCents: 11000, gstCents: null }, to: { totalCents: 22000, gstCents: null }, lines: open }), ctx()))).toEqual([[22000, 0, null]]);
  });

  it("builds lines for a bill that had none because no total could be read", () => {
    const lines = summaryLinesAfterCorrection(correction({ from: { totalCents: null, gstCents: null }, to: { totalCents: 11000, gstCents: 1000 }, lines: [] }), ctx({ supplierSettings: supplierSettings() }))!;
    expect(figures(lines)).toEqual([[10000, 1000, "NCG"]]);
    expect(lines[0].account_list_id).toBe(ACC_POULTRY); // the supplier's usual account
  });

  it("says a credit note is a credit note, and uses the Ref No. it is given", () => {
    const lines = summaryLinesAfterCorrection(correction({ docType: "credit", refNumber: " CN-7 ", to: { totalCents: 16000, gstCents: 1000 } }), ctx())!;
    expect(lines[1].description).toBe("Credit note CN-7: goods and services GST-free");
  });

  describe("leaves the lines alone", () => {
    it("when neither figure has changed", () => {
      expect(summaryLinesAfterCorrection(correction({ to: { totalCents: 11000, gstCents: 1000 } }), ctx())).toBeNull();
    });

    it("when the total has been cleared, or is not a figure a bill could carry", () => {
      expect(summaryLinesAfterCorrection(correction({ to: { totalCents: null, gstCents: 1000 } }), ctx())).toBeNull();
      expect(summaryLinesAfterCorrection(correction({ to: { totalCents: 110.5, gstCents: 1000 } }), ctx())).toBeNull();
      expect(summaryLinesAfterCorrection(correction({ to: { totalCents: Number.MAX_SAFE_INTEGER, gstCents: 1000 } }), ctx())).toBeNull();
    });

    it("when a person has split the bill over more lines than a summary has", () => {
      const three = [line({ amount_ex_cents: 5000, gst_cents: 500 }), line({ position: 1, amount_ex_cents: 3000, gst_cents: 300, account_list_id: ACC_FREIGHT }), line({ position: 2, amount_ex_cents: 2000, gst_cents: 200 })];
      expect(summaryLinesAfterCorrection(correction({ lines: three }), ctx())).toBeNull();
    });

    it("when its two lines are both of one kind (a hand-made split between two accounts)", () => {
      const split = [line({ amount_ex_cents: 6000, gst_cents: 600 }), line({ position: 1, amount_ex_cents: 4000, gst_cents: 400, account_list_id: ACC_FREIGHT })];
      expect(summaryLinesAfterCorrection(correction({ lines: split }), ctx())).toBeNull();
    });

    it("when the lines did not add up to the old figures (a person has been changing them)", () => {
      expect(summaryLinesAfterCorrection(correction({ lines: [line({ amount_ex_cents: 9000 })] }), ctx())).toBeNull();
      expect(summaryLinesAfterCorrection(correction({ lines: [line({ amount_ex_cents: 10500, gst_cents: 500 })] }), ctx())).toBeNull();
    });

    it("when the GST is cleared on a bill split over two lines", () => {
      const two = [line(), free()];
      expect(summaryLinesAfterCorrection(correction({ from: { totalCents: 16000, gstCents: 1000 }, to: { totalCents: 16000, gstCents: null }, lines: two }), ctx())).toBeNull();
    });

    it("and never throws, whatever is typed", () => {
      for (const total of [0, -1, 1, 5, -110000, 1e15, Number.NaN, Number.POSITIVE_INFINITY]) {
        for (const gst of [null, 0, -5, 1000, 1e15, Number.NaN]) {
          expect(() => summaryLinesAfterCorrection(correction({ to: { totalCents: total, gstCents: gst } }), ctx())).not.toThrow();
        }
      }
    });
  });

  it("always adds up to the corrected figures, for any pair of them it rebuilds", () => {
    let rebuilt = 0;
    for (let total = 1; total <= 40000; total += 373) {
      for (const gst of [0, 1, 37, 1000, Math.round(total / 11), total]) {
        const lines = summaryLinesAfterCorrection(correction({ to: { totalCents: total, gstCents: gst } }), ctx());
        if (!lines) continue;
        rebuilt++;
        expect(addsUp(lines), `total ${total}, GST ${gst}`).toEqual({ total, gst });
        expect(lines.length).toBeLessThanOrEqual(2);
      }
    }
    expect(rebuilt).toBeGreaterThan(500);
  });

  it("gives the same lines as building a summary afresh, when nothing was chosen on the old ones", () => {
    const fresh = summaryLines({ docType: "bill", refNumber: "INV-1001", totalCents: 16000, gstCents: 1000 }, ctx({ supplierSettings: supplierSettings() }));
    const followed = summaryLinesAfterCorrection(correction({ to: { totalCents: 16000, gstCents: 1000 } }), ctx({ supplierSettings: supplierSettings() }));
    expect(followed).toEqual(fresh);
  });

  it("leaves a bill that passes its checks once the three figures agree", () => {
    const before = bill({ line_mode: "summary", extraction: invoice({ subtotal_ex_gst: 100, gst_total: 10, total_inc_gst: 110 }) });
    const lines = summaryLinesAfterCorrection(correction({ lines: before.lines.map(({ id: _id, bill_id: _bill, ...rest }) => rest) }), ctx())!;
    const after = { ...before, subtotal_cents: 12000, gst_cents: 1200, total_cents: 13200, lines: lines.map((l) => ({ ...l, id: `l-${l.position}`, bill_id: before.id })) };
    const issues = validateBill(after, { refData: refData(), settings: settings(), supplierSettings: null, duplicates: [], today: "2026-12-14" });
    expect(issues.filter((i) => i.level === "error")).toEqual([]);
  });
});

describe("the review screen's lines following the figures as they are typed", () => {
  const saved = bill({ line_mode: "summary", lines: [billLine({ description: "Invoice INV-1001: goods and services with GST", account_list_id: ACC_FREIGHT })] });
  const base = draftFromBill(saved);
  const anchor: SummaryAnchor = { total_cents: base.total_cents, gst_cents: base.gst_cents, lines: base.lines };

  it("works every keystroke out from the lines as they were, so half-typed amounts cost nothing", () => {
    // typing "1320" into the total box of a bill with $10.00 GST, then correcting the GST to $120.00
    let lines = base.lines;
    for (const total of [1, 13, 132, 1320, 13200, 132000]) lines = summaryLinesFollowing(anchor, { ...base, total_cents: total }, ctx()) ?? base.lines;
    const done = summaryLinesFollowing(anchor, { ...base, total_cents: 132000, gst_cents: 12000 }, ctx())!;
    expect(toNewLines(done).map((l) => [l.amount_ex_cents, l.gst_cents, l.tax_code, l.account_list_id])).toEqual([[120000, 12000, "NCG", ACC_FREIGHT]]);
    expect(done[0].key).toBe(base.lines[0].key); // the same line on screen, not a new one
    expect(done[0].gst_typed).toBe(false);
    expect(lines.length).toBeGreaterThan(0);
  });

  it("hands the lines back as they were when the figure is put back, or the box is emptied", () => {
    expect(summaryLinesFollowing(anchor, { ...base }, ctx())).toBeNull();
    expect(summaryLinesFollowing(anchor, { ...base, total_cents: null }, ctx())).toBeNull();
  });

  it("gives a line that was not there before a key of its own", () => {
    const two = summaryLinesFollowing(anchor, { ...base, total_cents: 16000 }, ctx())!;
    expect(two).toHaveLength(2);
    expect(two[0].key).toBe(base.lines[0].key);
    expect(two[1].key).not.toBe(base.lines[0].key);
    expect(two[1].key).toMatch(/^new-/);
  });

  it("does nothing while a line has an empty amount box", () => {
    const empty: SummaryAnchor = { ...anchor, lines: [{ ...base.lines[0], amount_ex_cents: null }] };
    expect(summaryLinesFollowing(empty, { ...base, total_cents: 13200, gst_cents: 1200 }, ctx())).toBeNull();
  });

  it("uses the Ref No. as it is on the form for a line that is new", () => {
    const two = summaryLinesFollowing(anchor, { ...base, ref_number: " 0001001 ", total_cents: 16000 }, ctx())!;
    expect(two[1].description).toBe("Invoice 0001001: goods and services GST-free");
  });
});

describe("rebuilding the lines from the reading against the bill's own figures", () => {
  // The document: birds $100.00 + GST, a pallet deposit $50.00 GST-free. Total $160.00, which the reader took as $180.00.
  const reading = invoice({
    subtotal_ex_gst: 150,
    gst_total: 10,
    total_inc_gst: 180,
    lines: [
      exLine({ description: "Whole birds", amount: 100, amount_includes_gst: false, gst_treatment: "taxable" }),
      exLine({ description: "Pallet deposit", amount: 50, amount_includes_gst: false, gst_treatment: "gst_free" }),
    ],
  });
  const usual = ctx({ supplierSettings: supplierSettings() });

  it("as first read, a summary is built from the misread total", () => {
    const lines = deriveLines(reading, "summary", usual);
    expect(figures(lines)).toEqual([
      [10000, 1000, "NCG"],
      [7000, 0, "NCF"],
    ]);
  });

  it("once the total is corrected on the bill, a summary rebuilt from the reading uses it, split exactly as the lines say", () => {
    const lines = deriveLines(reading, "summary", usual, { totalCents: 16000, gstCents: 1000 });
    expect(figures(lines)).toEqual([
      [10000, 1000, "NCG"],
      [5000, 0, "NCF"],
    ]);
  });

  it("uses the lines for the split where the GST alone would put it a few cents out", () => {
    // three lines at $33.33 + GST of $3.33 each is $9.99 of GST on $99.99; worked back from the GST alone it would be $99.90
    const thirds = invoice({
      subtotal_ex_gst: 149.99,
      gst_total: 9.99,
      total_inc_gst: 999.98, // misread
      lines: [
        exLine({ description: "Tray A", amount: 33.33, gst_amount: 3.33, amount_includes_gst: false, gst_treatment: "taxable" }),
        exLine({ description: "Tray B", amount: 33.33, gst_amount: 3.33, amount_includes_gst: false, gst_treatment: "taxable" }),
        exLine({ description: "Tray C", amount: 33.33, gst_amount: 3.33, amount_includes_gst: false, gst_treatment: "taxable" }),
        exLine({ description: "Deposit", amount: 50, amount_includes_gst: false, gst_treatment: "gst_free" }),
      ],
    });
    expect(figures(deriveLines(thirds, "summary", usual, { totalCents: 15998, gstCents: 999 }))).toEqual([
      [9999, 999, "NCG"],
      [5000, 0, "NCF"],
    ]);
  });

  it("holds every invoice line against the corrected figures too", () => {
    const asRead = deriveLines(reading, "lines", usual);
    const corrected = deriveLines(reading, "lines", usual, { totalCents: 16000, gstCents: 1000 });
    expect(figures(corrected)).toEqual([
      [10000, 1000, "NCG"],
      [5000, 0, "NCF"],
    ]);
    expect(corrected.map((l) => l.description)).toEqual(asRead.map((l) => l.description));
  });

  it("changes nothing when the bill's figures are the reading's own", () => {
    const good = invoice({ subtotal_ex_gst: 150, gst_total: 10, total_inc_gst: 160, lines: reading.lines });
    for (const mode of ["summary", "lines"] as const) {
      expect(deriveLines(good, mode, usual, { totalCents: 16000, gstCents: 1000, docType: "bill", refNumber: "INV-1001" })).toEqual(deriveLines(good, mode, usual));
    }
  });

  it("goes by the reading's total when the bill has none", () => {
    expect(deriveLines(reading, "summary", usual, { totalCents: null, gstCents: null })).toEqual(deriveLines(reading, "summary", usual));
  });

  it("puts the bill's own Ref No. on a summary line, since that is the number Reckon will know it by", () => {
    const lines = deriveLines(reading, "summary", usual, { totalCents: 16000, gstCents: 1000, refNumber: "0001001" });
    expect(lines.map((l) => l.description)).toEqual(["Invoice 0001001: goods and services with GST", "Invoice 0001001: goods and services GST-free"]);
  });
});
