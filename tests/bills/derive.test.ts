import { describe, expect, it } from "vitest";
import { deriveBill, deriveLines, summaryLines, type DeriveContext } from "@/lib/bills/derive";
import type { NewBillLine } from "@/lib/types";
import { ACC_FREIGHT, ACC_POULTRY, CLASS_PLANT, ITEM_CARTON, SUP, TODAY, exLine, invoice, refData, rule, settings, supplierSettings, taxCode } from "./helpers";

function ctx(over: Partial<DeriveContext> = {}): DeriveContext {
  return { documentId: "doc-1", createdBy: "staff-1", supplierListId: SUP, refData: refData(), settings: settings(), supplierSettings: supplierSettings(), rules: [], today: TODAY, ...over };
}
const inLines = (over: Partial<DeriveContext> = {}) => ctx({ supplierSettings: supplierSettings({ line_mode: "lines" }), ...over });

const money = (lines: NewBillLine[]) => lines.map((l) => [l.amount_ex_cents, l.gst_cents, l.tax_code]);
const linesTotal = (lines: NewBillLine[]) => lines.reduce((a, l) => a + l.amount_ex_cents + l.gst_cents, 0);
const linesGst = (lines: NewBillLine[]) => lines.reduce((a, l) => a + l.gst_cents, 0);

describe("deriveBill: the header", () => {
  it("carries the reading across, tidied", () => {
    const inv = invoice({
      supplier_name: "  Hazeldene's  Chicken Farm Pty Ltd ",
      supplier_abn: "ABN 51 824 753 556",
      invoice_number: "  INV  1001 ",
      po_number: " PO 77 ",
      bank_bsb: "063-000",
      bank_account: "1234 5678",
      note: "Handwritten 'paid' across the total.",
      confidence: "medium",
      page_from: 2,
      page_to: 3,
      subtotal_ex_gst: 100,
      gst_total: 10,
      total_inc_gst: 110,
    });
    const { bill } = deriveBill(inv, ctx());
    expect(bill).toMatchObject({
      document_id: "doc-1",
      created_by: "staff-1",
      doc_type: "bill",
      status: "needs_review",
      supplier_list_id: SUP,
      supplier_name_printed: "Hazeldene's Chicken Farm Pty Ltd",
      supplier_abn_printed: "51824753556",
      invoice_number: "INV 1001",
      ref_number: "INV 1001",
      po_number: "PO 77",
      memo: null,
      subtotal_cents: 10000,
      gst_cents: 1000,
      total_cents: 11000,
      line_mode: "summary",
      page_from: 2,
      page_to: 3,
      reader_note: "Handwritten 'paid' across the total.",
      confidence: "medium",
      bank_bsb_printed: "063000",
      bank_account_printed: "12345678",
      acknowledged_warnings: [],
      approved_by: null,
      reckon_txn_id: null,
    });
    expect(bill.extraction).toBe(inv); // the reading is kept exactly as it was
  });

  it("lets the printed date win over the reader's conversion", () => {
    const { bill } = deriveBill(invoice({ invoice_date_printed: "03/04/26", invoice_date: "2026-03-04", due_date_printed: "3 May 2026", due_date: null }), ctx());
    expect(bill.invoice_date).toBe("2026-04-03");
    expect(bill.due_date).toBe("2026-05-03");
    const none = deriveBill(invoice({ invoice_date_printed: null, invoice_date: null }), ctx()).bill;
    expect(none.invoice_date).toBeNull();
    expect(none.due_date).toBeNull();
  });

  it("does not shorten an over-long invoice number", () => {
    const long = "INV-2026-000012345678-A";
    const { bill } = deriveBill(invoice({ invoice_number: long }), ctx());
    expect(bill.ref_number).toBe(long);
    expect(bill.ref_number!.length).toBeGreaterThan(20);
  });

  it("keeps an unreadable ABN and empty bank details as nothing", () => {
    const { bill } = deriveBill(invoice({ supplier_abn: "51 824 753", bank_bsb: " - ", bank_account: "" }), ctx());
    expect(bill.supplier_abn_printed).toBeNull();
    expect(bill.bank_bsb_printed).toBeNull();
    expect(bill.bank_account_printed).toBeNull();
  });

  // Changed for M-1. This test used to be "works out the one missing total, and only then", and held that a GST the
  // document does not print is the total less the subtotal, and that a missing subtotal is the total less the GST.
  // That made a GST up (the difference is as often freight or a levy) and stored it as if it had been read.
  it("keeps the three totals as the reader found them: a GST or a subtotal that was not read is never made up", () => {
    const totals = (over: object) => {
      const { bill } = deriveBill(invoice(over), ctx());
      return [bill.subtotal_cents, bill.gst_cents, bill.total_cents];
    };
    // the GST is not the total less the subtotal, whether the difference looks like GST (a tenth) or not
    expect(totals({ subtotal_ex_gst: 100, gst_total: null, total_inc_gst: 110 })).toEqual([10000, null, 11000]);
    expect(totals({ subtotal_ex_gst: 1000, gst_total: null, total_inc_gst: 1050 })).toEqual([100000, null, 105000]);
    expect(totals({ subtotal_ex_gst: 110, gst_total: null, total_inc_gst: 110 })).toEqual([11000, null, 11000]);
    // nor is a subtotal the total less the GST
    expect(totals({ subtotal_ex_gst: null, gst_total: 10, total_inc_gst: 110 })).toEqual([null, 1000, 11000]);
    // The one figure worked out is a total the reader did not find, as the subtotal plus the GST: no bill can be built
    // without one. Validation marks it (total_not_read), so it is never taken for a figure read from the document.
    expect(totals({ subtotal_ex_gst: 100, gst_total: 10, total_inc_gst: null })).toEqual([10000, 1000, 11000]);
    // two missing: nothing is invented
    expect(totals({ subtotal_ex_gst: null, gst_total: null, total_inc_gst: 110 })).toEqual([null, null, 11000]);
    expect(totals({ subtotal_ex_gst: 100, gst_total: null, total_inc_gst: null })).toEqual([10000, null, null]);
    expect(totals({ subtotal_ex_gst: null, gst_total: 10, total_inc_gst: null })).toEqual([null, 1000, null]);
    // a subtotal above the total
    expect(totals({ subtotal_ex_gst: 120, gst_total: null, total_inc_gst: 110 })).toEqual([12000, null, 11000]);
    // all three printed but inconsistent: kept as printed for validation to point out
    expect(totals({ subtotal_ex_gst: 100, gst_total: 10, total_inc_gst: 115 })).toEqual([10000, 1000, 11500]);
    // floats from the reader are converted exactly
    expect(totals({ subtotal_ex_gst: 1.1, gst_total: 0.11, total_inc_gst: 1.21 })).toEqual([110, 11, 121]);
  });

  it("refuses documents that are not invoices or credit notes", () => {
    expect(() => deriveBill(invoice({ kind: "statement" }), ctx())).toThrow(/invoice or a credit note/);
    expect(() => deriveBill(invoice({ kind: "other" }), ctx())).toThrow();
  });

  it("uses the supplier's line mode, and summary when there is none", () => {
    const inv = invoice({ subtotal_ex_gst: 100, gst_total: 10, total_inc_gst: 110, lines: [exLine({ amount: 100, gst_treatment: "taxable" })] });
    expect(deriveBill(inv, ctx()).bill.line_mode).toBe("summary");
    expect(deriveBill(inv, ctx({ supplierSettings: null })).bill.line_mode).toBe("summary");
    expect(deriveBill(inv, inLines()).bill.line_mode).toBe("lines");
    // settings that belong to a different supplier say nothing about this one
    expect(deriveBill(inv, ctx({ supplierSettings: supplierSettings({ supplier_list_id: "someone-else", line_mode: "lines" }) })).bill.line_mode).toBe("summary");
    expect(deriveBill(inv, ctx({ supplierListId: null, supplierSettings: supplierSettings({ line_mode: "lines" }) })).bill.line_mode).toBe("summary");
  });

  it("falls back to summary when a lines supplier's document has no readable lines", () => {
    const inv = invoice({ subtotal_ex_gst: 100, gst_total: 10, total_inc_gst: 110, lines: [exLine({ description: "Delivered to Flemington", amount: null })] });
    const { bill, lines } = deriveBill(inv, inLines());
    expect(bill.line_mode).toBe("summary");
    expect(money(lines)).toEqual([[10000, 1000, "NCG"]]);
    expect(deriveLines(inv, "lines", inLines())).toEqual([]);
  });
});

describe("credit notes", () => {
  it("become credits with positive amounts, however the supplier printed the signs", () => {
    const printed = [
      { subtotal_ex_gst: -100, gst_total: -10, total_inc_gst: -110, amount: -100 },
      { subtotal_ex_gst: 100, gst_total: 10, total_inc_gst: 110, amount: 100 },
      { subtotal_ex_gst: 100, gst_total: 10, total_inc_gst: -110, amount: -100 },
      { subtotal_ex_gst: -100, gst_total: -10, total_inc_gst: -110, amount: 100 },
    ];
    for (const p of printed) {
      const inv = invoice({ kind: "credit_note", subtotal_ex_gst: p.subtotal_ex_gst, gst_total: p.gst_total, total_inc_gst: p.total_inc_gst, lines: [exLine({ amount: p.amount, gst_treatment: "taxable" })] });
      for (const c of [ctx(), inLines()]) {
        const { bill, lines } = deriveBill(inv, c);
        expect(bill.doc_type).toBe("credit");
        expect([bill.subtotal_cents, bill.gst_cents, bill.total_cents]).toEqual([10000, 1000, 11000]);
        expect(money(lines)).toEqual([[10000, 1000, "NCG"]]);
      }
    }
  });

  it("keeps a charge on a credit note as a negative line", () => {
    // goods returned -100, restocking fee +10: a net credit of 90 + GST
    const inv = invoice({
      kind: "credit_note",
      subtotal_ex_gst: -90,
      gst_total: -9,
      total_inc_gst: -99,
      lines: [exLine({ description: "Goods returned", amount: -100, quantity: -5, unit_price: 20, gst_treatment: "taxable" }), exLine({ description: "Restocking fee", amount: 10, gst_treatment: "taxable" })],
    });
    const { bill, lines } = deriveBill(inv, inLines());
    expect(bill.total_cents).toBe(9900);
    expect(money(lines)).toEqual([
      [10000, 1000, "NCG"],
      [-1000, -100, "NCG"],
    ]);
    expect(lines[0].quantity).toBe(5);
    expect(lines[0].unit_price).toBe(20);
  });

  it("keeps the signs when a credit's GST runs the other way from its total", () => {
    // GST-free birds returned -1000.00, less a taxable restocking fee +100.00 (+10.00 GST): a credit of 890.00
    const lines = (sign: 1 | -1) => [exLine({ description: "Birds returned", amount: sign * 1000, gst_treatment: "gst_free" }), exLine({ description: "Restocking fee", amount: sign * -100, gst_treatment: "taxable" })];
    const printedAsMinus = invoice({ kind: "credit_note", subtotal_ex_gst: -900, gst_total: 10, total_inc_gst: -890, lines: lines(-1) });
    const printedAsPlus = invoice({ kind: "credit_note", subtotal_ex_gst: 900, gst_total: -10, total_inc_gst: 890, lines: lines(1) });
    for (const inv of [printedAsMinus, printedAsPlus]) {
      const { bill, lines: out } = deriveBill(inv, inLines());
      expect([bill.doc_type, bill.subtotal_cents, bill.gst_cents, bill.total_cents]).toEqual(["credit", 90000, -1000, 89000]);
      expect(money(out)).toEqual([
        [100000, 0, "NCF"],
        [-10000, -1000, "NCG"],
      ]);
      expect(linesTotal(out)).toBe(89000);
      expect(money(deriveBill(inv, ctx()).lines)).toEqual([
        [-10000, -1000, "NCG"],
        [100000, 0, "NCF"],
      ]);
    }
    // figures that add up neither way are left as bare amounts for validation to point out
    const muddled = deriveBill(invoice({ kind: "credit_note", subtotal_ex_gst: -900, gst_total: 10, total_inc_gst: -950 }), ctx()).bill;
    expect([muddled.subtotal_cents, muddled.gst_cents, muddled.total_cents]).toEqual([90000, 1000, 95000]);
  });

  it("treats an invoice with a negative total as a credit", () => {
    const inv = invoice({ kind: "invoice", subtotal_ex_gst: -50, gst_total: 0, total_inc_gst: -50, lines: [exLine({ amount: -50, gst_treatment: "gst_free" })] });
    const { bill, lines } = deriveBill(inv, ctx());
    expect(bill.doc_type).toBe("credit");
    expect(bill.total_cents).toBe(5000);
    expect(money(lines)).toEqual([[5000, 0, "NCF"]]);
    expect(lines[0].description).toBe("Credit note INV-1001: goods and services GST-free");
  });
});

describe("summary mode", () => {
  it("makes one line with GST when everything is taxable", () => {
    const inv = invoice({ subtotal_ex_gst: 100, gst_total: 10, total_inc_gst: 110, lines: [exLine({ amount: 100, gst_treatment: "taxable" })] });
    const { lines } = deriveBill(inv, ctx({ supplierSettings: supplierSettings({ default_class_list_id: CLASS_PLANT }) }));
    expect(lines).toEqual([
      {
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
        class_list_id: CLASS_PLANT,
      },
    ]);
  });

  it("makes one GST-free line when there is no GST", () => {
    const inv = invoice({ subtotal_ex_gst: 2500, gst_total: 0, total_inc_gst: 2500, lines: [exLine({ amount: 2500 })] });
    const { lines } = deriveBill(inv, ctx());
    expect(money(lines)).toEqual([[250000, 0, "NCF"]]);
    expect(lines[0].description).toBe("Invoice INV-1001: goods and services GST-free");
  });

  it("splits a mixed document using the invoice lines when they add up", () => {
    const inv = invoice({
      subtotal_ex_gst: 250,
      gst_total: 20,
      total_inc_gst: 270,
      lines: [exLine({ description: "Cartons", amount: 200, gst_treatment: "taxable" }), exLine({ description: "Whole birds", amount: 50, gst_treatment: "gst_free" })],
    });
    const { lines } = deriveBill(inv, ctx());
    expect(money(lines)).toEqual([
      [20000, 2000, "NCG"],
      [5000, 0, "NCF"],
    ]);
    expect(lines.map((l) => l.position)).toEqual([0, 1]);
    expect(lines.map((l) => l.description)).toEqual(["Invoice INV-1001: goods and services with GST", "Invoice INV-1001: goods and services GST-free"]);
  });

  it("splits a mixed document from the GST total when there are no usable lines", () => {
    const { lines } = deriveBill(invoice({ subtotal_ex_gst: 250, gst_total: 20, total_inc_gst: 270 }), ctx());
    expect(money(lines)).toEqual([
      [20000, 2000, "NCG"],
      [5000, 0, "NCF"],
    ]);
    // and the same when the lines are there but do not add up (one was misread)
    const misread = invoice({ subtotal_ex_gst: 250, gst_total: 20, total_inc_gst: 270, lines: [exLine({ amount: 200, gst_treatment: "taxable" }), exLine({ amount: 5, gst_treatment: "gst_free" })] });
    expect(money(deriveBill(misread, ctx()).lines)).toEqual([
      [20000, 2000, "NCG"],
      [5000, 0, "NCF"],
    ]);
  });

  it("uses the lines' own split rather than the GST total when rounding makes them differ", () => {
    // taxable 33.33 + 33.33 + 33.33 (GST 3.33 each = 9.99), GST-free 10.00: ten times the GST would say 99.90 was taxable
    const inv = invoice({
      subtotal_ex_gst: 109.99,
      gst_total: 9.99,
      total_inc_gst: 119.98,
      lines: [...[1, 2, 3].map(() => exLine({ amount: 33.33, gst_treatment: "taxable" })), exLine({ amount: 10, gst_treatment: "gst_free" })],
    });
    expect(money(deriveBill(inv, ctx()).lines)).toEqual([
      [9999, 999, "NCG"],
      [1000, 0, "NCF"],
    ]);
  });

  it("keeps everything on one taxable line when the GST is within two cents of 10%", () => {
    // 105.05 ex: 10% is 10.505. Whether the supplier printed 10.50 or 10.51, it is one taxable line with the printed GST.
    for (const gst of [10.5, 10.51, 10.49, 10.52]) {
      const total = Number((105.05 + gst).toFixed(2));
      const { lines } = deriveBill(invoice({ subtotal_ex_gst: 105.05, gst_total: gst, total_inc_gst: total }), ctx());
      expect(money(lines)).toEqual([[10505, Math.round(gst * 100), "NCG"]]);
    }
  });

  it("puts GST that is too high for the amount on one line as printed, for validation to catch", () => {
    const { lines } = deriveBill(invoice({ subtotal_ex_gst: 100, gst_total: 15, total_inc_gst: 115 }), ctx());
    expect(money(lines)).toEqual([[10000, 1500, "NCG"]]);
  });

  it("leaves the tax code open when the document does not state its GST", () => {
    const { bill, lines } = deriveBill(invoice({ total_inc_gst: 110 }), ctx());
    expect(bill.gst_cents).toBeNull();
    expect(money(lines)).toEqual([[11000, 0, null]]);
    expect(lines[0].description).toBe("Invoice INV-1001: goods and services");
  });

  it("uses the supplier's default tax code when the document does not state its GST", () => {
    const taxable = deriveBill(invoice({ total_inc_gst: 110 }), ctx({ supplierSettings: supplierSettings({ default_tax_code: "NCG" }) }));
    expect(taxable.bill.gst_cents).toBeNull(); // still "not stated" on the bill
    expect(money(taxable.lines)).toEqual([[10000, 1000, "NCG"]]);
    const free = deriveBill(invoice({ total_inc_gst: 110 }), ctx({ supplierSettings: supplierSettings({ default_tax_code: "NCF" }) }));
    expect(money(free.lines)).toEqual([[11000, 0, "NCF"]]);
    // a default code the app cannot find stays on the line for validation to report
    const unknown = deriveBill(invoice({ total_inc_gst: 110 }), ctx({ supplierSettings: supplierSettings({ default_tax_code: "XYZ" }) }));
    expect(money(unknown.lines)).toEqual([[11000, 0, "XYZ"]]);
  });

  it("uses fully marked lines when the GST total is not printed", () => {
    const inv = invoice({ total_inc_gst: 132, lines: [exLine({ amount: 110, amount_includes_gst: true, gst_treatment: "taxable" }), exLine({ amount: 22, amount_includes_gst: true, gst_treatment: "gst_free" })] });
    const { bill, lines } = deriveBill(inv, ctx());
    expect(bill.gst_cents).toBeNull();
    expect(money(lines)).toEqual([
      [10000, 1000, "NCG"],
      [2200, 0, "NCF"],
    ]);
  });

  it("uses the supplier's own code for the taxable line when its rate is the GST rate", () => {
    const { lines } = deriveBill(invoice({ subtotal_ex_gst: 100, gst_total: 10, total_inc_gst: 110 }), ctx({ supplierSettings: supplierSettings({ default_tax_code: "CAG" }) }));
    expect(money(lines)).toEqual([[10000, 1000, "CAG"]]);
    // a GST-free default does not turn a document with GST into a GST-free one
    const free = deriveBill(invoice({ subtotal_ex_gst: 100, gst_total: 10, total_inc_gst: 110 }), ctx({ supplierSettings: supplierSettings({ default_tax_code: "NCF" }) }));
    expect(money(free.lines)).toEqual([[10000, 1000, "NCG"]]);
  });

  it("gives no lines when there is no total, and leaves coding open without a supplier", () => {
    expect(deriveBill(invoice({ subtotal_ex_gst: 100 }), ctx()).lines).toEqual([]);
    const { lines } = deriveBill(invoice({ subtotal_ex_gst: 100, gst_total: 10, total_inc_gst: 110 }), ctx({ supplierListId: null, supplierSettings: null }));
    expect(lines[0].account_list_id).toBeNull();
    expect(lines[0].class_list_id).toBeNull();
  });

  it("handles a bill whose GST is negative because a taxable discount outweighs the taxable goods", () => {
    // GST-free birds 1000.00, taxable rebate -100.00 (GST -10.00)
    const { lines } = deriveBill(invoice({ subtotal_ex_gst: 900, gst_total: -10, total_inc_gst: 890 }), ctx());
    expect(money(lines)).toEqual([
      [-10000, -1000, "NCG"],
      [100000, 0, "NCF"],
    ]);
    expect(linesTotal(lines)).toBe(89000);
  });

  it("summaryLines can be called directly with corrected totals", () => {
    const c = ctx();
    expect(money(summaryLines({ docType: "bill", refNumber: "77", totalCents: 27000, gstCents: 2000 }, c))).toEqual([
      [20000, 2000, "NCG"],
      [5000, 0, "NCF"],
    ]);
    expect(money(summaryLines({ docType: "bill", refNumber: "77", totalCents: 27000, gstCents: 2000, taxableExCents: 19990 }, c))).toEqual([
      [19990, 2000, "NCG"],
      [5010, 0, "NCF"],
    ]);
    expect(summaryLines({ docType: "bill", refNumber: null, totalCents: 11000, gstCents: 1000 }, c)[0].description).toBe("Invoice: goods and services with GST");
    expect(summaryLines({ docType: "bill", refNumber: "77", totalCents: null, gstCents: 1000 }, c)).toEqual([]);
  });
});

describe("lines mode: amounts and GST", () => {
  it("keeps one line per invoice line, in order, with the supplier's default coding", () => {
    const inv = invoice({
      subtotal_ex_gst: 350,
      gst_total: 30,
      total_inc_gst: 380,
      lines: [
        exLine({ description: " Cartons  500mm ", quantity: 10, unit_price: 20, amount: 200, gst_treatment: "taxable" }),
        exLine({ description: "Delivered to Flemington", amount: null }), // a note, not a line
        exLine({ description: "Whole birds", quantity: 25.5, unit: "kg", unit_price: 1.9608, amount: 50, gst_treatment: "gst_free" }),
        exLine({ description: "", product_code: "FRT", amount: 100, gst_treatment: "taxable" }),
      ],
    });
    const { lines } = deriveBill(inv, inLines({ supplierSettings: supplierSettings({ line_mode: "lines", default_class_list_id: CLASS_PLANT }) }));
    expect(lines).toEqual([
      { position: 0, description: "Cartons 500mm", quantity: 10, unit_price: 20, amount_ex_cents: 20000, gst_cents: 2000, tax_code: "NCG", target: "account", account_list_id: ACC_POULTRY, item_list_id: null, class_list_id: CLASS_PLANT },
      { position: 1, description: "Whole birds", quantity: 25.5, unit_price: 1.9608, amount_ex_cents: 5000, gst_cents: 0, tax_code: "NCF", target: "account", account_list_id: ACC_POULTRY, item_list_id: null, class_list_id: CLASS_PLANT },
      { position: 2, description: "FRT", quantity: null, unit_price: null, amount_ex_cents: 10000, gst_cents: 1000, tax_code: "NCG", target: "account", account_list_id: ACC_POULTRY, item_list_id: null, class_list_id: CLASS_PLANT },
    ]);
  });

  it("the classic trap: GST rounded on the total, lines rounded one by one", () => {
    // three lines of $0.35: 3.5 cents of GST each rounds to 4 (12 cents), but the invoice says 10% of $1.05 = 11 cents
    const inv = invoice({ subtotal_ex_gst: 1.05, gst_total: 0.11, total_inc_gst: 1.16, lines: [1, 2, 3].map(() => exLine({ amount: 0.35, amount_includes_gst: false, gst_treatment: "taxable" })) });
    const { lines } = deriveBill(inv, inLines());
    expect(money(lines)).toEqual([
      [35, 3, "NCG"],
      [35, 4, "NCG"],
      [35, 4, "NCG"],
    ]);
    expect(linesTotal(lines)).toBe(116);
  });

  it("many small lines: the bill still lands on the printed total to the cent", () => {
    // 40 lines of $1.14 ex. Per line the GST rounds to 11 cents (4.40); on the total of 45.60 it is 4.56
    const inv = invoice({ subtotal_ex_gst: 45.6, gst_total: 4.56, total_inc_gst: 50.16, lines: Array.from({ length: 40 }, (_, i) => exLine({ description: `Item ${i}`, amount: 1.14, gst_treatment: "taxable" })) });
    const { lines } = deriveBill(inv, inLines());
    expect(lines).toHaveLength(40);
    expect(linesGst(lines)).toBe(456);
    expect(linesTotal(lines)).toBe(5016);
    for (const l of lines) expect([11, 12]).toContain(l.gst_cents);
    expect(lines.filter((l) => l.gst_cents === 12)).toHaveLength(16);
  });

  it("works out that unmarked amounts include GST when that is what adds up", () => {
    const inv = invoice({ subtotal_ex_gst: 2.73, gst_total: 0.27, total_inc_gst: 3, lines: [1, 2, 3].map(() => exLine({ amount: 1, gst_treatment: "taxable" })) });
    expect(money(deriveBill(inv, inLines()).lines)).toEqual([
      [91, 9, "NCG"],
      [91, 9, "NCG"],
      [91, 9, "NCG"],
    ]);
  });

  it("keeps the printed inclusive amount of each line when a cent of GST is moved", () => {
    // three inclusive lines of $0.35: an eleventh each is 3 cents (9), the invoice says an eleventh of $1.05 = 10
    const inv = invoice({ subtotal_ex_gst: 0.95, gst_total: 0.1, total_inc_gst: 1.05, lines: [1, 2, 3].map(() => exLine({ amount: 0.35, amount_includes_gst: true, gst_treatment: "taxable" })) });
    const { lines } = deriveBill(inv, inLines());
    expect(money(lines)).toEqual([
      [31, 4, "NCG"],
      [32, 3, "NCG"],
      [32, 3, "NCG"],
    ]);
    for (const l of lines) expect(l.amount_ex_cents + l.gst_cents).toBe(35);
  });

  it("uses GST printed against each line, and lets it settle how the line is taxed", () => {
    const inv = invoice({
      subtotal_ex_gst: 15,
      gst_total: 1,
      total_inc_gst: 16,
      lines: [exLine({ description: "Cartons", amount: 10, gst_amount: 1 }), exLine({ description: "Whole birds", amount: 5, gst_amount: 0 })],
    });
    expect(money(deriveBill(inv, inLines()).lines)).toEqual([
      [1000, 100, "NCG"],
      [500, 0, "NCF"],
    ]);
    // inclusive amounts with a GST column: the ex-GST amount is what is left
    const inc = invoice({ subtotal_ex_gst: 15, gst_total: 1, total_inc_gst: 16, lines: [exLine({ amount: 11, gst_amount: 1, amount_includes_gst: true }), exLine({ amount: 5, gst_amount: 0, amount_includes_gst: true })] });
    expect(money(deriveBill(inc, inLines()).lines)).toEqual([
      [1000, 100, "NCG"],
      [500, 0, "NCF"],
    ]);
    // GST printed on a line the reader called GST-free: the printed figure wins
    const contradiction = invoice({ subtotal_ex_gst: 10, gst_total: 1, total_inc_gst: 11, lines: [exLine({ amount: 10, gst_amount: 1, gst_treatment: "gst_free" })] });
    expect(money(deriveBill(contradiction, inLines()).lines)).toEqual([[1000, 100, "NCG"]]);
  });

  it("turns the reader's includes-GST flag around only when the other reading matches the document exactly", () => {
    // the amount is really inclusive, the reader said exclusive
    const inv = invoice({ subtotal_ex_gst: 100, gst_total: 10, total_inc_gst: 110, lines: [exLine({ amount: 110, amount_includes_gst: false, gst_treatment: "taxable" })] });
    expect(money(deriveBill(inv, inLines()).lines)).toEqual([[10000, 1000, "NCG"]]);
    // and the other way round
    const other = invoice({ subtotal_ex_gst: 100, gst_total: 10, total_inc_gst: 110, lines: [exLine({ amount: 100, amount_includes_gst: true, gst_treatment: "taxable" })] });
    expect(money(deriveBill(other, inLines()).lines)).toEqual([[10000, 1000, "NCG"]]);
    // neither reading adds up: the flag is left as the reader gave it
    const neither = invoice({ subtotal_ex_gst: 100, gst_total: 10, total_inc_gst: 110, lines: [exLine({ amount: 95, amount_includes_gst: true, gst_treatment: "taxable" })] });
    expect(money(deriveBill(neither, inLines()).lines)).toEqual([[8636, 864, "NCG"]]);
  });

  it("returns lines that do not add up as they were read, for the reviewer to fix", () => {
    const inv = invoice({ subtotal_ex_gst: 100, gst_total: 10, total_inc_gst: 110, lines: [exLine({ amount: 90, amount_includes_gst: false, gst_treatment: "taxable" })] });
    const { bill, lines } = deriveBill(inv, inLines());
    expect(money(lines)).toEqual([[9000, 900, "NCG"]]);
    expect(linesTotal(lines)).not.toBe(bill.total_cents);
  });

  it("handles a discount line", () => {
    const inv = invoice({
      subtotal_ex_gst: 180,
      gst_total: 18,
      total_inc_gst: 198,
      lines: [exLine({ description: "Cartons", amount: 200, gst_treatment: "taxable" }), exLine({ description: "Volume discount", amount: -20, gst_treatment: "taxable" })],
    });
    expect(money(deriveBill(inv, inLines()).lines)).toEqual([
      [20000, 2000, "NCG"],
      [-2000, -200, "NCG"],
    ]);
  });

  it("uses 10% when the GST tax code is missing from the list copied from Reckon", () => {
    const inv = invoice({ subtotal_ex_gst: 100, gst_total: 10, total_inc_gst: 110, lines: [exLine({ amount: 100 })] });
    const { lines } = deriveBill(inv, inLines({ refData: refData({ taxCodes: [] }) }));
    expect(money(lines)).toEqual([[10000, 1000, "NCG"]]);
  });
});

describe("lines mode: lines the document does not mark", () => {
  const unmarked = (amounts: number[], totals: { subtotal_ex_gst: number | null; gst_total: number | null; total_inc_gst: number | null }) =>
    invoice({ ...totals, lines: amounts.map((amount, i) => exLine({ description: ["Chicken breast fillets 15kg", "Freight", "Cartons"][i] ?? `Line ${i}`, amount })) });

  it("are taxable when that makes the GST reconcile", () => {
    const inv = unmarked([200, 50], { subtotal_ex_gst: 250, gst_total: 25, total_inc_gst: 275 });
    expect(money(deriveBill(inv, inLines()).lines)).toEqual([
      [20000, 2000, "NCG"],
      [5000, 500, "NCG"],
    ]);
  });

  it("are GST-free when the document's GST is zero", () => {
    const inv = unmarked([200, 50], { subtotal_ex_gst: 250, gst_total: 0, total_inc_gst: 250 });
    expect(money(deriveBill(inv, inLines()).lines)).toEqual([
      [20000, 0, "NCF"],
      [5000, 0, "NCF"],
    ]);
  });

  it("are left without a tax code when neither reading reconciles (a mixed document)", () => {
    const inv = unmarked([200, 50], { subtotal_ex_gst: 250, gst_total: 5, total_inc_gst: 255 });
    expect(money(deriveBill(inv, inLines()).lines)).toEqual([
      [20000, 0, null],
      [5000, 0, null],
    ]);
  });

  it("are left without a tax code when the document does not state its GST", () => {
    const inv = unmarked([200, 50], { subtotal_ex_gst: null, gst_total: null, total_inc_gst: 250 });
    expect(money(deriveBill(inv, inLines()).lines)).toEqual([
      [20000, 0, null],
      [5000, 0, null],
    ]);
  });

  it("are not called taxable on the strength of the cent-a-line allowance", () => {
    // ten taxable-looking lines, one of them really a 60 cent GST-free charge: treating all as taxable is 6 cents out,
    // which a cent a line would absorb. Rounding cannot explain 6 cents on ten lines, so nothing is assumed.
    const amounts = [...Array.from({ length: 9 }, () => 100), 0.6];
    const inv = invoice({ subtotal_ex_gst: 900.6, gst_total: 90, total_inc_gst: 990.6, lines: amounts.map((amount, i) => exLine({ description: `Line ${i}`, amount })) });
    const { lines } = deriveBill(inv, inLines());
    expect(lines.every((l) => l.tax_code === null)).toBe(true);
  });

  it("take the supplier's default tax code when there is one", () => {
    const free = deriveBill(unmarked([200, 50], { subtotal_ex_gst: 250, gst_total: 0, total_inc_gst: 250 }), inLines({ supplierSettings: supplierSettings({ line_mode: "lines", default_tax_code: "NCF" }) }));
    expect(money(free.lines)).toEqual([
      [20000, 0, "NCF"],
      [5000, 0, "NCF"],
    ]);
    // even when the document's GST then does not reconcile: the mismatch is for validation to report
    const clash = deriveBill(unmarked([200, 50], { subtotal_ex_gst: 250, gst_total: 25, total_inc_gst: 275 }), inLines({ supplierSettings: supplierSettings({ line_mode: "lines", default_tax_code: "NCF" }) }));
    expect(money(clash.lines)).toEqual([
      [20000, 0, "NCF"],
      [5000, 0, "NCF"],
    ]);
    // lines the document does mark follow the document, not the default
    const marked = invoice({ subtotal_ex_gst: 250, gst_total: 5, total_inc_gst: 255, lines: [exLine({ amount: 200 }), exLine({ amount: 50, gst_treatment: "taxable" })] });
    expect(money(deriveBill(marked, inLines({ supplierSettings: supplierSettings({ line_mode: "lines", default_tax_code: "NCF" }) })).lines)).toEqual([
      [20000, 0, "NCF"],
      [5000, 500, "NCG"],
    ]);
  });

  it("follow what was learnt last time when that makes the document reconcile", () => {
    const rules = [rule({ match_text: "chicken breast fillets", account_list_id: ACC_POULTRY, tax_code: "NCF" }), rule({ match_text: "freight", account_list_id: ACC_FREIGHT, tax_code: "NCG", class_list_id: CLASS_PLANT })];
    const inv = unmarked([200, 50], { subtotal_ex_gst: 250, gst_total: 5, total_inc_gst: 255 });
    const { lines } = deriveBill(inv, inLines({ rules }));
    expect(lines.map((l) => [l.amount_ex_cents, l.gst_cents, l.tax_code, l.account_list_id, l.class_list_id])).toEqual([
      [20000, 0, "NCF", ACC_POULTRY, null],
      [5000, 500, "NCG", ACC_FREIGHT, CLASS_PLANT],
    ]);
    // one remembered line is enough to settle the rest
    const one = deriveBill(inv, inLines({ rules: [rules[1]] }));
    expect(money(one.lines)).toEqual([
      [20000, 0, "NCF"],
      [5000, 500, "NCG"],
    ]);
    // what was learnt does not reconcile with this document: the account is still used, the tax code is not
    const changed = unmarked([200, 50], { subtotal_ex_gst: 250, gst_total: 12.34, total_inc_gst: 262.34 });
    const { lines: open } = deriveBill(changed, inLines({ rules }));
    expect(open.map((l) => [l.tax_code, l.account_list_id])).toEqual([
      [null, ACC_POULTRY],
      [null, ACC_FREIGHT],
    ]);
  });
});

describe("lines mode: coding from rules", () => {
  const twoLines = () =>
    invoice({
      subtotal_ex_gst: 250,
      gst_total: 20,
      total_inc_gst: 270,
      lines: [exLine({ description: "Freight - con note 445566 03/12/2026", amount: 200, gst_treatment: "taxable" }), exLine({ description: "Whole birds 25.5kg", amount: 50, gst_treatment: "gst_free" })],
    });

  it("a matching rule supplies the account and class, and the tax code when its rate fits the document", () => {
    const rules = [rule({ match_text: "freight con note", account_list_id: ACC_FREIGHT, class_list_id: CLASS_PLANT, tax_code: "CAG" })];
    const { lines } = deriveBill(twoLines(), inLines({ rules }));
    expect(lines.map((l) => [l.target, l.account_list_id, l.class_list_id, l.tax_code])).toEqual([
      ["account", ACC_FREIGHT, CLASS_PLANT, "CAG"],
      ["account", ACC_POULTRY, null, "NCF"], // no rule: the supplier's default account
    ]);
  });

  it("a rule's tax code is not used when the document says otherwise", () => {
    const rules = [rule({ match_text: "freight con note", account_list_id: ACC_FREIGHT, tax_code: "NCF" }), rule({ match_text: "whole birds", account_list_id: ACC_POULTRY, tax_code: "NCG" })];
    const { lines } = deriveBill(twoLines(), inLines({ rules }));
    expect(money(lines)).toEqual([
      [20000, 2000, "NCG"],
      [5000, 0, "NCF"],
    ]);
    expect(lines.map((l) => l.account_list_id)).toEqual([ACC_FREIGHT, ACC_POULTRY]);
  });

  it("a remembered tax code that has since been made inactive in Reckon is passed over", () => {
    // OLD is a 10% code marked inactive: the rule still supplies the account, the house code supplies the tax
    const rules = [rule({ match_text: "freight con note", account_list_id: ACC_FREIGHT, tax_code: "OLD" })];
    const { lines } = deriveBill(twoLines(), inLines({ rules }));
    expect([lines[0].account_list_id, lines[0].tax_code]).toEqual([ACC_FREIGHT, "NCG"]);
    const viaDefault = deriveBill(twoLines(), inLines({ supplierSettings: supplierSettings({ line_mode: "lines", default_tax_code: "OLD" }) }));
    expect(viaDefault.lines.map((l) => l.tax_code)).toEqual(["NCG", "NCF"]);
  });

  it("an item rule makes an item line", () => {
    const rules = [rule({ match_text: "freight con note", target: "item", account_list_id: null, item_list_id: ITEM_CARTON })];
    const { lines } = deriveBill(twoLines(), inLines({ rules }));
    expect([lines[0].target, lines[0].item_list_id, lines[0].account_list_id]).toEqual(["item", ITEM_CARTON, null]);
  });

  it("rules for another supplier are ignored, and the busiest rule wins a tie", () => {
    const other = rule({ match_text: "freight con note", supplier_list_id: "someone-else", account_list_id: ACC_FREIGHT });
    expect(deriveBill(twoLines(), inLines({ rules: [other] })).lines[0].account_list_id).toBe(ACC_POULTRY);
    const rules = [rule({ id: "a", match_text: "freight con note", account_list_id: ACC_POULTRY, uses: 1 }), rule({ id: "b", match_text: "freight con note", account_list_id: ACC_FREIGHT, uses: 7 })];
    expect(deriveBill(twoLines(), inLines({ rules })).lines[0].account_list_id).toBe(ACC_FREIGHT);
  });

  it("leaves the account open when there is neither a rule nor a default", () => {
    const { lines } = deriveBill(twoLines(), inLines({ supplierSettings: supplierSettings({ line_mode: "lines", default_account_list_id: null }) }));
    expect(lines.map((l) => l.account_list_id)).toEqual([null, null]);
    expect(lines.map((l) => l.target)).toEqual(["account", "account"]);
  });

  it("prefers the supplier's default tax code over the house code when the rate fits", () => {
    const { lines } = deriveBill(twoLines(), inLines({ supplierSettings: supplierSettings({ line_mode: "lines", default_tax_code: "CAG" }) }));
    expect(lines.map((l) => l.tax_code)).toEqual(["CAG", "NCF"]);
  });
});

describe("figures that cannot be right", () => {
  const BARCODE = 9312345678907; // thirteen digits read out of the wrong column

  it("treats an absurd line amount as not read, so the lines visibly do not add up", () => {
    const inv = invoice({ subtotal_ex_gst: 300, gst_total: 30, total_inc_gst: 330, lines: [exLine({ description: "Cartons", amount: 200, gst_treatment: "taxable" }), exLine({ description: "Tape", amount: BARCODE, gst_treatment: "taxable" })] });
    const { bill, lines } = deriveBill(inv, inLines());
    expect(money(lines)).toEqual([[20000, 2000, "NCG"]]);
    expect(linesTotal(lines)).not.toBe(bill.total_cents);
    // summary mode still has the document's own totals to build from
    expect(money(deriveBill(inv, ctx()).lines)).toEqual([[30000, 3000, "NCG"]]);
  });

  it("treats an absurd total as not read", () => {
    const { bill, lines } = deriveBill(invoice({ subtotal_ex_gst: 100, gst_total: 10, total_inc_gst: BARCODE }), ctx());
    // the one missing figure is then worked out from the two that were read
    expect([bill.subtotal_cents, bill.gst_cents, bill.total_cents]).toEqual([10000, 1000, 11000]);
    expect(money(lines)).toEqual([[10000, 1000, "NCG"]]);
    const alone = deriveBill(invoice({ total_inc_gst: BARCODE }), ctx({ supplierSettings: supplierSettings({ default_tax_code: "NCG" }) }));
    expect(alone.bill.total_cents).toBeNull();
    expect(alone.lines).toEqual([]);
  });

  it("summaryLines gives no lines for a total it cannot work with", () => {
    expect(summaryLines({ docType: "bill", refNumber: "77", totalCents: 5e14, gstCents: 1000 }, ctx())).toEqual([]);
    expect(summaryLines({ docType: "bill", refNumber: "77", totalCents: 110.5, gstCents: 10 }, ctx())).toEqual([]);
    // a GST figure it cannot work with counts as not stated
    expect(money(summaryLines({ docType: "bill", refNumber: "77", totalCents: 11000, gstCents: 5e14 }, ctx()))).toEqual([[11000, 0, null]]);
  });
});

describe("deriveLines: switching mode re-derives from the stored reading", () => {
  it("gives the same lines as deriveBill for either mode", () => {
    const inv = invoice({
      subtotal_ex_gst: 250,
      gst_total: 20,
      total_inc_gst: 270,
      lines: [exLine({ description: "Cartons", amount: 200, gst_treatment: "taxable" }), exLine({ description: "Whole birds", amount: 50, gst_treatment: "gst_free" })],
    });
    const summary = deriveBill(inv, ctx());
    const lines = deriveBill(inv, inLines());
    expect(deriveLines(inv, "summary", inLines())).toEqual(summary.lines);
    expect(deriveLines(inv, "lines", ctx())).toEqual(lines.lines);
    // from the reading as it is stored on the bill (through JSON, as the database would hand it back)
    const stored = JSON.parse(JSON.stringify(summary.bill.extraction));
    expect(deriveLines(stored, "lines", ctx())).toEqual(lines.lines);
  });

  it("copes with a reading whose lines are missing or malformed", () => {
    const broken = { ...invoice({ subtotal_ex_gst: 100, gst_total: 10, total_inc_gst: 110 }), lines: null } as unknown as Parameters<typeof deriveLines>[0];
    expect(deriveLines(broken, "lines", ctx())).toEqual([]);
    expect(deriveLines(broken, "summary", ctx())).toHaveLength(1);
    const junk = { ...invoice({ subtotal_ex_gst: 100, gst_total: 10, total_inc_gst: 110 }), lines: [null, "x", exLine({ amount: 100, gst_treatment: "taxable" })] } as unknown as Parameters<typeof deriveLines>[0];
    expect(deriveLines(junk, "lines", ctx())).toHaveLength(1);
  });
});

describe("a tax code list with only the basics", () => {
  it("still codes with the names from settings", () => {
    const data = refData({ taxCodes: [taxCode("GST", 10), taxCode("FRE", 0)] });
    const inv = invoice({ subtotal_ex_gst: 250, gst_total: 20, total_inc_gst: 270 });
    const { lines } = deriveBill(inv, ctx({ refData: data, settings: settings({ gst_tax_code: "GST", gst_free_tax_code: "FRE" }) }));
    expect(lines.map((l) => l.tax_code)).toEqual(["GST", "FRE"]);
  });
});
