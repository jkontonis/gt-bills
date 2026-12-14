import { describe, expect, it } from "vitest";
import { inAppDuplicateKey, MAX_TICK_KEY_LENGTH, tickCode, warningKey } from "@/lib/bills/ticks";
import { canApprove, validateBill, type ValidateContext } from "@/lib/bills/validate";
import type { Bill, BillWithLines, Issue } from "@/lib/types";
import { ABN_B, ACC_AP, ACC_FREIGHT, ACC_OLD, ACC_POULTRY, ACC_TAXED, CLASS_OLD, CLASS_PLANT, ITEM_CARTON, ITEM_OLD, TODAY, bill, billLine, readingOf, refData, settings, supplierSettings } from "./helpers";

function ctx(over: Partial<ValidateContext> = {}): ValidateContext {
  return { refData: refData(), settings: settings(), supplierSettings: supplierSettings(), duplicates: [], today: TODAY, businessName: "G&T Chickens Pty Ltd", ...over };
}
const codes = (issues: Issue[]) => issues.map((i) => i.code);
/** Runs the checks and returns the one issue expected, making sure it is the only one. */
function only(b: BillWithLines, code: string, c: ValidateContext = ctx()): Issue {
  const issues = validateBill(b, c);
  expect(codes(issues)).toEqual([code]);
  return issues[0];
}

describe("validateBill: a clean bill", () => {
  it("has no issues and can be approved", () => {
    const issues = validateBill(bill(), ctx());
    expect(issues).toEqual([]);
    expect(canApprove(issues, [])).toBe(true);
  });

  it("is clean as a credit note, as an item line, with a class and with no due date", () => {
    expect(validateBill(bill({ doc_type: "credit", due_date: null }), ctx())).toEqual([]);
    expect(validateBill(bill({ lines: [billLine({ target: "item", account_list_id: null, item_list_id: ITEM_CARTON, class_list_id: CLASS_PLANT })] }), ctx())).toEqual([]);
    expect(validateBill(bill({ due_date: null }), ctx())).toEqual([]);
  });

  it("writes every message as a plain sentence", () => {
    const messy = bill({
      supplier_list_id: null,
      ref_number: "",
      invoice_date: null,
      total_cents: null,
      lines: [billLine({ account_list_id: null, tax_code: null })],
      confidence: "low",
      reader_note: "Second page is cut off.",
    });
    const issues = validateBill(messy, ctx());
    expect(issues.length).toBeGreaterThan(5);
    for (const i of issues) {
      expect(i.message, i.code).toMatch(/^[A-Z0-9]/);
      expect(i.message.trim().length, i.code).toBeGreaterThan(15);
      expect(i.message, i.code).not.toMatch(/undefined|null|NaN|\[object/);
      expect(["error", "warning"]).toContain(i.level);
      expect(i.code).toMatch(/^[a-z_]+$/);
    }
    // errors come before warnings
    const firstWarning = issues.findIndex((i) => i.level === "warning");
    expect(issues.slice(firstWarning).every((i) => i.level === "warning")).toBe(true);
  });
});

describe("validateBill: errors", () => {
  it("supplier_missing", () => {
    const i = only(bill({ supplier_list_id: null }), "supplier_missing", ctx({ supplierSettings: null }));
    expect(i).toMatchObject({ level: "error", field: "supplier_list_id" });
  });

  it("supplier_unknown", () => {
    expect(only(bill({ supplier_list_id: "not-in-reckon" }), "supplier_unknown", ctx({ supplierSettings: null })).level).toBe("error");
  });

  it("supplier_inactive", () => {
    const i = only(bill({ supplier_list_id: "S-OLD", supplier_abn_printed: null, lines: [billLine({ gst_cents: 0, tax_code: "NCF", amount_ex_cents: 11000 })], gst_cents: 0, subtotal_cents: 11000 }), "supplier_inactive", ctx({ supplierSettings: null }));
    expect(i.message).toContain("Old Feed Co");
    expect(i.message).toContain("inactive");
  });

  it("ref_missing", () => {
    expect(only(bill({ ref_number: null }), "ref_missing")).toMatchObject({ level: "error", field: "ref_number" });
    only(bill({ ref_number: "   " }), "ref_missing");
  });

  it("ref_too_long: says Reckon allows 20 and suggests shortening", () => {
    const i = only(bill({ ref_number: "INV-2026-000012345678" }), "ref_too_long");
    expect(i.level).toBe("error");
    expect(i.message).toContain("21 characters");
    expect(i.message).toContain("Reckon allows 20");
    expect(i.message).toMatch(/[Ss]horten/);
    expect(i.message).toContain("INV-2026-000012345678");
    // exactly 20 is fine
    expect(validateBill(bill({ ref_number: "12345678901234567890" }), ctx())).toEqual([]);
  });

  it("ref_invalid: a line break or tab inside the Ref No.", () => {
    const i = only(bill({ ref_number: "INV\t1001" }), "ref_invalid");
    expect(i).toMatchObject({ level: "error", field: "ref_number" });
    only(bill({ ref_number: "INV\n1001" }), "ref_invalid");
    // spaces inside are fine, and so is white space at either end (it is trimmed before sending)
    expect(validateBill(bill({ ref_number: " INV 1001\n" }), ctx())).toEqual([]);
  });

  it("invoice_date_missing and invoice_date_invalid", () => {
    expect(only(bill({ invoice_date: null, due_date: null }), "invoice_date_missing").field).toBe("invoice_date");
    for (const bad of ["03/12/2026", "2026-02-30", "0026-12-03", "1999-12-03", "2026-12-3"]) only(bill({ invoice_date: bad, due_date: null }), "invoice_date_invalid");
  });

  it("due_date_invalid and due_before_invoice", () => {
    only(bill({ due_date: "31/12/2026" }), "due_date_invalid");
    const i = only(bill({ due_date: "2026-12-02" }), "due_before_invoice");
    expect(i).toMatchObject({ level: "error", field: "due_date" });
    expect(i.message).toContain("2 Dec 2026");
    expect(i.message).toContain("3 Dec 2026");
    // due on the invoice date is fine; a credit note's due date is not sent, so it is not checked
    expect(validateBill(bill({ due_date: "2026-12-03" }), ctx())).toEqual([]);
    expect(validateBill(bill({ doc_type: "credit", due_date: "2026-12-02" }), ctx())).toEqual([]);
  });

  it("total_missing and total_not_positive", () => {
    expect(only(bill({ total_cents: null }), "total_missing").field).toBe("total_cents");
    only(bill({ total_cents: 0, subtotal_cents: null }), "total_not_positive");
    const i = only(bill({ total_cents: -11000, subtotal_cents: null }), "total_not_positive");
    expect(i.message).toContain("-$110.00");
  });

  it("total_too_large and a line amount too large to be right: reported, never thrown", () => {
    const huge = bill({ subtotal_cents: 200_000_000_000, gst_cents: 20_000_000_000, total_cents: 220_000_000_000, lines: [billLine({ amount_ex_cents: 200_000_000_000, gst_cents: 20_000_000_000 })] });
    const issues = validateBill(huge, ctx());
    expect(codes(issues)).toEqual(["total_too_large", "line_amount_invalid"]);
    expect(issues[0].message).toContain("$2,200,000,000.00");
    expect(issues[1].message).toContain("too large");
    // a billion dollars exactly is the edge, and still adds up
    const edge = bill({ subtotal_cents: 90_909_090_909, gst_cents: 9_090_909_091, total_cents: 100_000_000_000, lines: [billLine({ amount_ex_cents: 90_909_090_909, gst_cents: 9_090_909_091 })] });
    expect(validateBill(edge, ctx())).toEqual([]);
  });

  it("no_lines", () => {
    expect(only(bill({ lines: [] }), "no_lines").level).toBe("error");
  });

  it("line_no_account, line_account_unknown, line_account_inactive", () => {
    const i = only(bill({ lines: [billLine({ account_list_id: null })] }), "line_no_account");
    expect(i).toMatchObject({ level: "error", line: 0 });
    expect(i.message).toContain("Line 1 (Whole birds)");
    only(bill({ lines: [billLine({ account_list_id: "nope" })] }), "line_account_unknown");
    expect(only(bill({ lines: [billLine({ account_list_id: ACC_OLD })] }), "line_account_inactive").message).toContain("Old Expenses");
  });

  it("line_no_item, line_item_unknown, line_item_inactive", () => {
    only(bill({ lines: [billLine({ target: "item", account_list_id: null, item_list_id: null })] }), "line_no_item");
    only(bill({ lines: [billLine({ target: "item", account_list_id: null, item_list_id: "nope" })] }), "line_item_unknown");
    only(bill({ lines: [billLine({ target: "item", account_list_id: null, item_list_id: ITEM_OLD })] }), "line_item_inactive");
    // an item line is not asked for an account, nor an account line for an item
    expect(validateBill(bill({ lines: [billLine({ target: "item", account_list_id: "nope", item_list_id: ITEM_CARTON })] }), ctx())).toEqual([]);
  });

  it("line_quantity_invalid: an item line's quantity with more than five decimal places", () => {
    const item = (quantity: number | null) => bill({ lines: [billLine({ target: "item", account_list_id: null, item_list_id: ITEM_CARTON, quantity })] });
    const i = only(item(2.3333333), "line_quantity_invalid");
    expect(i).toMatchObject({ level: "error", line: 0 });
    expect(i.message).toContain("2.3333333");
    expect(i.message).toContain("five decimal places");
    for (const fine of [null, 4, 25.5, 0.12345, 0.1 + 0.2, 0, -3]) expect(validateBill(item(fine), ctx()), String(fine)).toEqual([]);
    // the quantity of an account line is not sent to Reckon, so it is not checked
    expect(validateBill(bill({ lines: [billLine({ quantity: 2.3333333 })] }), ctx())).toEqual([]);
  });

  it("line_class_unknown and line_class_inactive", () => {
    only(bill({ lines: [billLine({ class_list_id: "nope" })] }), "line_class_unknown");
    only(bill({ lines: [billLine({ class_list_id: CLASS_OLD })] }), "line_class_inactive");
  });

  it("line_no_tax_code, line_tax_code_unknown, line_tax_code_inactive, line_tax_rate_unknown", () => {
    expect(only(bill({ lines: [billLine({ tax_code: null })] }), "line_no_tax_code").line).toBe(0);
    expect(only(bill({ lines: [billLine({ tax_code: "XYZ" })] }), "line_tax_code_unknown").message).toContain("XYZ");
    only(bill({ lines: [billLine({ tax_code: "OLD" })] }), "line_tax_code_inactive");
    only(bill({ lines: [billLine({ tax_code: "ODD" })] }), "line_tax_rate_unknown");
  });

  it("line_gst_on_zero_rate", () => {
    const i = only(bill({ lines: [billLine({ tax_code: "NCF" })] }), "line_gst_on_zero_rate");
    expect(i).toMatchObject({ level: "error", line: 0 });
    expect(i.message).toContain("$10.00");
    expect(i.message).toContain("NCF");
  });

  it("line_gst_mismatch: more than 2 cents and more than 1% away from the rate", () => {
    // GST-free amount coded as taxable with no GST
    const zero = bill({ gst_cents: 0, total_cents: 10000, lines: [billLine({ gst_cents: 0 })] });
    expect(only(zero, "line_gst_mismatch").message).toContain("10% of $100.00 is $10.00");
    // 3 cents out on a $20 line: more than 2 cents and more than 1% of the $2.00 GST
    const small = (gst: number) => bill({ subtotal_cents: 2000, gst_cents: gst, total_cents: 2000 + gst, lines: [billLine({ amount_ex_cents: 2000, gst_cents: gst })] });
    only(small(203), "line_gst_mismatch");
    only(small(197), "line_gst_mismatch");
    // 2 cents out is rounding, however small the line
    expect(validateBill(small(202), ctx())).toEqual([]);
    expect(validateBill(small(198), ctx())).toEqual([]);
    const tiny = bill({ subtotal_cents: 10, gst_cents: 3, total_cents: 13, lines: [billLine({ amount_ex_cents: 10, gst_cents: 3 })] });
    expect(validateBill(tiny, ctx())).toEqual([]);
    // on a large line a few cents is under 1% of the GST: a summary line that rolls up many rounded lines
    const big = (gst: number) => bill({ subtotal_cents: 1000000, gst_cents: gst, total_cents: 1000000 + gst, lines: [billLine({ amount_ex_cents: 1000000, gst_cents: gst })] });
    expect(validateBill(big(100007), ctx())).toEqual([]);
    expect(validateBill(big(101000), ctx())).toEqual([]); // exactly 1% out
    only(big(101001), "line_gst_mismatch");
    // on a summary bill the message says what to do when it is only line-by-line rounding
    const rolledUp = bill({ line_mode: "summary", subtotal_cents: 4560, gst_cents: 440, total_cents: 5000, lines: [billLine({ amount_ex_cents: 4560, gst_cents: 440 })] });
    expect(only(rolledUp, "line_gst_mismatch").message).toContain("switch this bill from summary to every line");
    expect(only(small(203), "line_gst_mismatch").message).not.toContain("summary");
    // GST with nothing to be GST on
    const orphan = bill({ subtotal_cents: 0, gst_cents: 500, total_cents: 500, lines: [billLine({ amount_ex_cents: 0, gst_cents: 500 })] });
    expect(codes(validateBill(orphan, ctx()))).toEqual(["line_gst_mismatch", "line_zero_amount"]);
  });

  it("line_amount_invalid", () => {
    const issues = validateBill(bill({ lines: [billLine({ amount_ex_cents: 100.5 })] }), ctx());
    expect(codes(issues)).toEqual(["line_amount_invalid"]);
  });

  it("total_mismatch: shows both figures and the difference", () => {
    const i = only(bill({ total_cents: 11500, subtotal_cents: 10500 }), "total_mismatch");
    expect(i.level).toBe("error");
    expect(i.message).toContain("$110.00");
    expect(i.message).toContain("$115.00");
    expect(i.message).toContain("$5.00");
    // one cent is enough
    only(bill({ total_cents: 11001, subtotal_cents: 10001 }), "total_mismatch");
  });

  it("gst_mismatch: the lines' GST against the GST printed on the document", () => {
    const b = bill({ subtotal_cents: 10001, gst_cents: 999, total_cents: 11000 });
    const i = only(b, "gst_mismatch");
    expect(i).toMatchObject({ level: "error", field: "gst_cents" });
    expect(i.message).toContain("$10.00");
    expect(i.message).toContain("$9.99");
    expect(i.message).toContain("$0.01");
    // when the document does not state its GST there is nothing to compare with
    expect(validateBill(bill({ subtotal_cents: null, gst_cents: null }), ctx())).toEqual([]);
  });

  it("currency_not_aud", () => {
    const i = only(bill({ extraction: readingOf({ currency: "usd" }) }), "currency_not_aud");
    expect(i.level).toBe("error");
    expect(i.message).toContain("USD");
    for (const fine of ["AUD", "aud", "A$", null]) expect(validateBill(bill({ extraction: readingOf({ currency: fine }) }), ctx())).toEqual([]);
  });

  it("ap_account_unknown, ap_account_inactive, ap_account_wrong_type", () => {
    only(bill(), "ap_account_unknown", ctx({ settings: settings({ ap_account_list_id: "nope" }) }));
    only(bill(), "ap_account_inactive", ctx({ settings: settings({ ap_account_list_id: ACC_OLD }) }));
    only(bill(), "ap_account_wrong_type", ctx({ settings: settings({ ap_account_list_id: ACC_FREIGHT }) }));
    expect(validateBill(bill(), ctx({ settings: settings({ ap_account_list_id: ACC_AP }) }))).toEqual([]);
  });

  it("reports each line separately, with its position", () => {
    const b = bill({
      subtotal_cents: 30000,
      gst_cents: 3000,
      total_cents: 33000,
      lines: [billLine({ position: 0 }), billLine({ position: 1, description: "Freight", account_list_id: null }), billLine({ position: 2, description: "", tax_code: null })],
    });
    const issues = validateBill(b, ctx());
    expect(issues.map((i) => [i.code, i.line])).toEqual([
      ["line_no_account", 1],
      ["line_no_tax_code", 2],
    ]);
    expect(issues[0].message).toContain("Line 2 (Freight)");
    expect(issues[1].message).toMatch(/^Line 3 has no tax code/);
  });
});

describe("validateBill: warnings", () => {
  const other = (over: Partial<Bill> = {}): Bill => {
    const { lines, ...header } = bill({ id: "bill-2", status: "posted", posted_at: "2026-12-10T03:00:00Z", ...over });
    expect(lines).toHaveLength(1); // the header alone is what the duplicate list holds
    return header;
  };

  it("duplicate_in_app: the same supplier and Ref No. is already in the app", () => {
    const i = only(bill(), "duplicate_in_app", ctx({ duplicates: [other()] }));
    expect(i).toMatchObject({ level: "warning", field: "ref_number" });
    expect(i.message).toContain("INV-1001");
    expect(i.message).toContain("already in Reckon");
    expect(i.message).toContain("10 Dec 2026");
    // Ref No. compared without regard to case or surrounding spaces
    only(bill({ ref_number: " inv-1001 " }), "duplicate_in_app", ctx({ duplicates: [other()] }));
    // several
    expect(only(bill(), "duplicate_in_app", ctx({ duplicates: [other(), other({ id: "bill-3", status: "needs_review" })] })).message).toContain("2 other documents");
    // words for the other statuses
    expect(only(bill(), "duplicate_in_app", ctx({ duplicates: [other({ status: "needs_review" })] })).message).toContain("waiting to be checked");
    expect(only(bill(), "duplicate_in_app", ctx({ duplicates: [other({ status: "post_unknown", doc_type: "credit" })] })).message).toContain("Another credit note");
  });

  it("duplicate_in_app ignores the bill itself, discarded bills and anything that is not really the same", () => {
    const not = [other({ id: "bill-1" }), other({ status: "discarded" }), other({ supplier_list_id: "S-VISY" }), other({ ref_number: "INV-1002", invoice_number: "INV-1002" })];
    expect(validateBill(bill(), ctx({ duplicates: not }))).toEqual([]);
  });

  it("invoice_date_future and invoice_date_old", () => {
    const future = only(bill({ invoice_date: "2026-12-15", due_date: null }), "invoice_date_future");
    expect(future).toMatchObject({ level: "warning", field: "invoice_date" });
    expect(validateBill(bill({ invoice_date: TODAY, due_date: null }), ctx())).toEqual([]);
    // 180 days ago is fine, 181 is old
    expect(validateBill(bill({ invoice_date: "2026-06-17", due_date: null }), ctx())).toEqual([]);
    const old = only(bill({ invoice_date: "2026-06-16", due_date: null }), "invoice_date_old");
    expect(old.message).toContain("181 days");
  });

  it("abn_invalid: the printed ABN fails the checksum", () => {
    const i = only(bill({ supplier_abn_printed: "51824753557" }), "abn_invalid");
    expect(i.level).toBe("warning");
    expect(i.message).toContain("51 824 753 557");
    // an ABN that could not even be read as 11 digits is on the reading, not the bill
    const short = only(bill({ supplier_abn_printed: null, extraction: readingOf({ supplier_abn: "51 824 753" }) }), "abn_invalid");
    expect(short.message).toContain("51 824 753");
  });

  it("abn_mismatch: the printed ABN is not the supplier's ABN in Reckon", () => {
    const i = only(bill({ supplier_abn_printed: ABN_B }), "abn_mismatch");
    expect(i.level).toBe("warning");
    expect(i.message).toContain("53 004 085 616");
    expect(i.message).toContain("51 824 753 556");
    expect(i.message).toContain("Hazeldene's Chicken Farm");
    // nothing to compare with when Reckon has no ABN for the supplier
    expect(validateBill(bill({ supplier_list_id: "S-NOABN", supplier_abn_printed: ABN_B }), ctx({ supplierSettings: null }))).toEqual([]);
  });

  it("gst_without_abn: GST is claimed but no ABN is printed", () => {
    const i = only(bill({ supplier_abn_printed: null, extraction: readingOf({ supplier_abn: null }) }), "gst_without_abn");
    expect(i.level).toBe("warning");
    // no GST claimed: no warning
    const free = bill({ supplier_abn_printed: null, extraction: readingOf({ supplier_abn: null }), subtotal_cents: 11000, gst_cents: 0, lines: [billLine({ amount_ex_cents: 11000, gst_cents: 0, tax_code: "NCF" })] });
    expect(validateBill(free, ctx())).toEqual([]);
  });

  it("bank_details_changed: worded as a possible payment-redirection scam", () => {
    const known = supplierSettings({ bank_bsb: "063000", bank_account: "12345678" });
    const i = only(bill({ bank_bsb_printed: "063000", bank_account_printed: "99998888" }), "bank_details_changed", ctx({ supplierSettings: known }));
    expect(i.level).toBe("warning");
    expect(i.message).toMatch(/payment-redirection scam/);
    expect(i.message).toMatch(/phone the supplier on a number you already have/);
    expect(i.message).toContain("BSB 063-000, account 99998888");
    expect(i.message).toContain("BSB 063-000, account 12345678");
    // a changed BSB alone is enough
    only(bill({ bank_bsb_printed: "033000", bank_account_printed: "12345678" }), "bank_details_changed", ctx({ supplierSettings: known }));
  });

  it("bank_details_changed stays quiet when the details match or there is nothing to compare", () => {
    const known = supplierSettings({ bank_bsb: "063000", bank_account: "12345678" });
    const quiet: Array<[Partial<BillWithLines>, ValidateContext]> = [
      [{ bank_bsb_printed: "063000", bank_account_printed: "12345678" }, ctx({ supplierSettings: known })],
      [{ bank_bsb_printed: "063000", bank_account_printed: "0012345678" }, ctx({ supplierSettings: known })], // leading zeros
      [{ bank_bsb_printed: null, bank_account_printed: null }, ctx({ supplierSettings: known })], // none printed
      [{ bank_bsb_printed: "033000", bank_account_printed: "99998888" }, ctx({ supplierSettings: supplierSettings() })], // none confirmed yet
      [{ bank_bsb_printed: "033000", bank_account_printed: "99998888" }, ctx({ supplierSettings: null })],
      // details confirmed for a different supplier are not this supplier's
      [{ bank_bsb_printed: "033000", bank_account_printed: "99998888" }, ctx({ supplierSettings: supplierSettings({ supplier_list_id: "S-VISY", bank_bsb: "063000", bank_account: "12345678" }) })],
    ];
    for (const [over, c] of quiet) expect(validateBill(bill(over), c)).toEqual([]);
  });

  it("low_confidence", () => {
    expect(only(bill({ confidence: "low" }), "low_confidence").level).toBe("warning");
    expect(validateBill(bill({ confidence: "medium" }), ctx())).toEqual([]);
  });

  it("reader_note", () => {
    const i = only(bill({ reader_note: "The total is partly covered by a stamp." }), "reader_note");
    expect(i.level).toBe("warning");
    expect(i.message).toContain("The total is partly covered by a stamp.");
  });

  it("addressed_to_other: the document is clearly addressed to someone else", () => {
    const i = only(bill({ extraction: readingOf({ bill_to_name: "Joe's Kebabs Pty Ltd" }) }), "addressed_to_other");
    expect(i.level).toBe("warning");
    expect(i.message).toContain("Joe's Kebabs Pty Ltd");
    expect(i.message).toContain("G&T Chickens Pty Ltd");
    for (const fine of ["G & T CHICKENS", "GT Chickens", "G&T Chickens (Flemington)", "G and T Chickens P/L", null]) {
      expect(validateBill(bill({ extraction: readingOf({ bill_to_name: fine }) }), ctx()), String(fine)).toEqual([]);
    }
    // with no business name to compare against, nothing is said
    expect(validateBill(bill({ extraction: readingOf({ bill_to_name: "Joe's Kebabs" }) }), ctx({ businessName: undefined }))).toEqual([]);
  });

  it("line_zero_amount", () => {
    const b = bill({ lines: [billLine(), billLine({ position: 1, description: "Pallet deposit", amount_ex_cents: 0, gst_cents: 0 })] });
    const i = only(b, "line_zero_amount");
    expect(i).toMatchObject({ level: "warning", line: 1 });
  });

  it("totals_inconsistent: subtotal plus GST is not the total", () => {
    // freight added after the subtotal: the lines are right, the printed subtotal is not the whole ex-GST amount
    const i = only(bill({ subtotal_cents: 9000 }), "totals_inconsistent");
    expect(i.level).toBe("warning");
    expect(i.message).toContain("$90.00");
    expect(i.message).toContain("$100.00");
    expect(i.message).toContain("$110.00");
  });

  it("gst_override_may_be_ignored: Reckon recalculates GST when the account has a default tax code", () => {
    // 10.05 ex with 1.00 GST (a cent moved): on an account with a default tax code Reckon would make it 1.01
    const moved = (accountId: string) => bill({ subtotal_cents: 1005, gst_cents: 100, total_cents: 1105, lines: [billLine({ amount_ex_cents: 1005, gst_cents: 100, account_list_id: accountId })] });
    const i = only(moved(ACC_TAXED), "gst_override_may_be_ignored");
    expect(i).toMatchObject({ level: "warning", line: 0 });
    expect(i.message).toContain("Packaging");
    // no default tax code on the account: Reckon takes the GST as given
    expect(validateBill(moved(ACC_POULTRY), ctx())).toEqual([]);
    // GST exactly at the rate: nothing for Reckon to disagree with
    expect(validateBill(bill({ lines: [billLine({ account_list_id: ACC_TAXED })] }), ctx())).toEqual([]);
  });

  it("gst_override_may_be_ignored follows the amounts mode: Reckon takes an eleventh of a gross amount", () => {
    const gross = ctx({ settings: settings({ amounts_mode: "gross" }) });
    const on = (ex: number, gst: number) => bill({ subtotal_cents: ex, gst_cents: gst, total_cents: ex + gst, lines: [billLine({ amount_ex_cents: ex, gst_cents: gst, account_list_id: ACC_TAXED })] });
    // 10.05 + 1.00: a tenth of 10.05 rounds to 1.01, so net mode warns; an eleventh of 11.05 is 1.00, so gross mode is quiet
    only(on(1005, 100), "gst_override_may_be_ignored");
    expect(validateBill(on(1005, 100), gross)).toEqual([]);
    // 10.04 + 1.01: Reckon makes it 1.00 from either amount
    expect(only(on(1004, 101), "gst_override_may_be_ignored", gross).message).toContain("$1.00");
    only(on(1004, 101), "gst_override_may_be_ignored");
    // 10.06 + 1.01 is what Reckon works out both ways
    expect(validateBill(on(1006, 101), gross)).toEqual([]);
    expect(validateBill(on(1006, 101), ctx())).toEqual([]);
  });

  it("copes with a bill that has no reading stored", () => {
    expect(validateBill(bill({ extraction: null }), ctx())).toEqual([]);
    expect(validateBill(bill({ extraction: "not an object" }), ctx())).toEqual([]);
  });
});

describe("canApprove", () => {
  const e: Issue = { code: "total_mismatch", level: "error", message: "x" };
  const w1: Issue = { code: "reader_note", level: "warning", message: "x" };
  const w2: Issue = { code: "line_zero_amount", level: "warning", message: "x", line: 1 };
  const w2b: Issue = { code: "line_zero_amount", level: "warning", message: "x", line: 2 };

  it("needs no errors and every warning ticked off", () => {
    // (a warning built by hand has no key of its own; its code stands in for one)
    expect(canApprove([], [])).toBe(true);
    expect(canApprove([e], [])).toBe(false);
    expect(canApprove([e], ["total_mismatch"])).toBe(false); // an error cannot be ticked away
    expect(canApprove([w1], [])).toBe(false);
    expect(canApprove([w1], ["reader_note"])).toBe(true);
    expect(canApprove([w1, w2], ["reader_note"])).toBe(false);
    expect(canApprove([w1, e], ["reader_note"])).toBe(false);
    expect(canApprove([w1], ["reader_note", "something_else"])).toBe(true);
  });

  it("takes a tick only for the warning it was given for, never for another with the same code", () => {
    const first: Issue = { ...w2, key: warningKey(w2, "line 1") };
    const second: Issue = { ...w2b, key: warningKey(w2b, "line 2") };
    expect(first.key).not.toBe(second.key);
    expect(canApprove([first, second], [first.key!])).toBe(false); // one tick does not cover the code
    expect(canApprove([first, second], ["line_zero_amount"])).toBe(false); // nor does the bare code
    expect(canApprove([first, second], [first.key!, second.key!])).toBe(true);
    // the same warning read again has the same key; one that reads differently has another
    expect(warningKey({ code: "x", message: "One thing.", field: "f" })).toBe(warningKey({ code: "x", message: "One thing.", field: "f" }));
    expect(warningKey({ code: "x", message: "One thing.", field: "f" })).not.toBe(warningKey({ code: "x", message: "Another thing.", field: "f" }));
    expect(tickCode(first.key!)).toBe("line_zero_amount");
  });

  it("works with a real bill end to end", () => {
    const b = bill({ reader_note: "Faint print.", confidence: "low" });
    const issues = validateBill(b, ctx());
    const key = (code: string) => issues.find((i) => i.code === code)!.key!;
    expect(issues.filter((i) => i.level === "warning").every((i) => typeof i.key === "string" && i.key.startsWith(`${i.code}#`))).toBe(true);
    expect(canApprove(issues, b.acknowledged_warnings)).toBe(false);
    expect(canApprove(issues, [key("reader_note")])).toBe(false);
    expect(canApprove(issues, ["reader_note", "low_confidence"])).toBe(false); // the codes alone are not ticks
    expect(canApprove(issues, [key("reader_note"), key("low_confidence")])).toBe(true);
    // a tick for the note as it read does not cover a note that reads differently
    const changed = validateBill({ ...b, reader_note: "Second page missing." }, ctx());
    expect(canApprove(changed, [key("reader_note"), key("low_confidence")])).toBe(false);
  });

  it("ties a tick for a possible duplicate to the other bills it was about, not to how they stand today", () => {
    const b = bill();
    const other = bill({ id: "bill-2", status: "approved" });
    const first = validateBill(b, { ...ctx(), duplicates: [other] });
    const tick = first.find((i) => i.code === "duplicate_in_app")!.key!;
    // the other bill moving on (approved -> in Reckon) changes the sentence, not what the warning is about
    const later = validateBill(b, { ...ctx(), duplicates: [{ ...other, status: "posted", reckon_txn_id: "T-1", posted_at: "2026-12-10T00:00:00Z" }] });
    expect(later.find((i) => i.code === "duplicate_in_app")!.message).not.toBe(first.find((i) => i.code === "duplicate_in_app")!.message);
    expect(canApprove(later, [tick])).toBe(true);
    // a second duplicate turning up, or a different one, is a different warning: the old tick does not cover it
    const more = validateBill(b, { ...ctx(), duplicates: [other, bill({ id: "bill-3" })] });
    expect(canApprove(more, [tick])).toBe(false);
    const another = validateBill(b, { ...ctx(), duplicates: [bill({ id: "bill-4" })] });
    expect(canApprove(another, [tick])).toBe(false);
  });

  it("does not make yesterday's tick for an old invoice date stale this morning", () => {
    const b = bill({ invoice_date: "2026-01-05" });
    const today = validateBill(b, { ...ctx(), today: "2026-12-14" });
    const tomorrow = validateBill(b, { ...ctx(), today: "2026-12-15" });
    const tick = today.find((i) => i.code === "invoice_date_old")!.key!;
    expect(tomorrow.find((i) => i.code === "invoice_date_old")!.message).not.toBe(today.find((i) => i.code === "invoice_date_old")!.message);
    expect(tomorrow.find((i) => i.code === "invoice_date_old")!.key).toBe(tick);
    expect(validateBill({ ...b, invoice_date: "2026-01-06" }, { ...ctx(), today: "2026-12-14" }).find((i) => i.code === "invoice_date_old")!.key).not.toBe(tick);
  });
});

// Repair of R8: the key of a possible duplicate names each other document, so a tick holds for any of those it was given for
describe("the key of the 'already in the app' warning", () => {
  it("names each other document: the same documents give the same key, in any order", () => {
    expect(inAppDuplicateKey(["b", "a"], [])).toBe(inAppDuplicateKey(["a", "b"], null));
    expect(inAppDuplicateKey(["a", "b"], [])).not.toBe(inAppDuplicateKey(["a", "c"], []));
    expect(tickCode(inAppDuplicateKey(["a"], []))).toBe("duplicate_in_app");
  });

  it("takes the key of a tick given for those documents and more; not of one given for fewer or others", () => {
    const both = inAppDuplicateKey(["a", "b"], []);
    expect(inAppDuplicateKey(["a"], [both])).toBe(both);
    expect(inAppDuplicateKey(["b"], ["something_else#x", both])).toBe(both);
    // a document that was not among them makes it another warning
    expect(inAppDuplicateKey(["a", "c"], [both])).not.toBe(both);
    expect(inAppDuplicateKey(["c"], [both])).not.toBe(both);
    // a tick for one does not stand for two
    const one = inAppDuplicateKey(["a"], []);
    expect(inAppDuplicateKey(["a", "b"], [one])).not.toBe(one);
    // a tick of another kind, however it is written, is not taken
    expect(inAppDuplicateKey(["a"], [`invoice_date_old#${both.split("#")[1]}`])).toBe(one);
  });

  it("keeps a tick recorded before keys named each document, for exactly the documents it was given for", () => {
    expect(inAppDuplicateKey(["a", "b"], ["duplicate_in_app#old"], "duplicate_in_app#old")).toBe("duplicate_in_app#old");
    expect(inAppDuplicateKey(["a", "b"], [], "duplicate_in_app#old")).not.toBe("duplicate_in_app#old");
  });

  it("stays short enough to be sent back with an approval, however many documents there are", () => {
    const many = Array.from({ length: 60 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
    for (const n of [1, 25, 26, 60]) expect(inAppDuplicateKey(many.slice(0, n), []).length).toBeLessThanOrEqual(MAX_TICK_KEY_LENGTH);
    // past 25 documents, the key is for all of them together: a tick then holds only for exactly those
    const all = inAppDuplicateKey(many, []);
    expect(inAppDuplicateKey(many.slice(1), [all])).not.toBe(all);
    expect(inAppDuplicateKey(many, [all])).toBe(all);
  });
});
