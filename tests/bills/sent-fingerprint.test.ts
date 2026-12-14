/**
 * Second repair round, FINGERPRINT-HARMLESS: the digest kept on each send (lib/bills/posting sentFingerprint) is made
 * of what lib/bills/mapping puts to Reckon about the bill, and nothing else.
 *
 * A bill written off while Reckon was still writing it, and then changed and sent again, is found in Reckon from the
 * first send. The digest tells the app whether what went in then is the bill as it stands: if it is, the bill is
 * simply in Reckon; if not, staff are asked to make the same changes in Reckon. So every field that is sent must
 * change the digest, and a change that sends nothing different must not.
 *
 * Each case below is held against the request itself: toBillAddInput (or toVendorCreditAddInput) with the marker and
 * request ID fixed, so that the only difference between two requests is the bill.
 */
import { describe, expect, it } from "vitest";
import { toBillAddInput, toVendorCreditAddInput, type MappingOptions } from "@/lib/bills/mapping";
import { sentFingerprint } from "@/lib/bills/posting";
import { billAddRq, vendorCreditAddRq } from "@/lib/reckon/qbxml";
import type { BillLine, BillWithLines } from "@/lib/types";
import { ACC_FREIGHT, ACC_POULTRY, CLASS_PLANT, ITEM_CARTON, bill, billLine, refData, settings, supplier } from "./helpers";

const OTHER_SUPPLIER = "80000002-1700000002";
const ITEM_LINERS = "80000022-1700000022";
const SYNCED = "2026-12-14T00:00:00Z";
const company = refData();
company.suppliers.push(supplier({ list_id: OTHER_SUPPLIER, name: "Visy Board Pty Ltd" }));
company.items.push({ list_id: ITEM_LINERS, full_name: "Carton liners", item_type: "NonInventory", description: null, purchase_tax_code: "NCG", is_active: true, synced_at: SYNCED });

function opts(over: Partial<MappingOptions> = {}): MappingOptions {
  return { settings: settings(), refData: company, marker: "GTB-7K2M9QXA", requestId: "req-1", ...over };
}

/** A bill with two account lines (one GST-free, one with a class) and an item line with a quantity: 100 + 10, 50, 40 + 4. */
function base(): BillWithLines {
  return bill({
    subtotal_cents: 19000,
    gst_cents: 1400,
    total_cents: 20400,
    po_number: "4501234",
    memo: "Paid by card",
    lines: [
      billLine({ id: "l0", position: 0, description: "Cartons", amount_ex_cents: 10000, gst_cents: 1000, tax_code: "NCG", account_list_id: ACC_FREIGHT, class_list_id: CLASS_PLANT }),
      billLine({ id: "l1", position: 1, description: "Whole birds", amount_ex_cents: 5000, gst_cents: 0, tax_code: "NCF", account_list_id: ACC_POULTRY }),
      billLine({ id: "l2", position: 2, description: "Carton liners", quantity: 4, unit_price: 10, amount_ex_cents: 4000, gst_cents: 400, tax_code: "NCG", target: "item", account_list_id: null, item_list_id: ITEM_CARTON }),
    ],
  });
}

/** The bill as the request to Reckon carries it. */
function request(b: BillWithLines, o: MappingOptions = opts()): unknown {
  return b.doc_type === "credit" ? toVendorCreditAddInput(b, o) : toBillAddInput(b, o);
}

/** The request as the qbXML layer writes it for Reckon (a quantity, for one, is written to five decimal places). */
function written(b: BillWithLines, o: MappingOptions = opts()): unknown {
  return b.doc_type === "credit" ? vendorCreditAddRq(toVendorCreditAddInput(b, o)) : billAddRq(toBillAddInput(b, o));
}

/** The bill with one line changed, and the totals kept to the lines. */
function withLine(b: BillWithLines, at: number, change: Partial<BillLine>): BillWithLines {
  const lines = b.lines.map((l) => (l.position === at ? { ...l, ...change } : l));
  const ex = lines.reduce((a, l) => a + l.amount_ex_cents, 0);
  const gst = lines.reduce((a, l) => a + l.gst_cents, 0);
  return { ...b, lines, subtotal_cents: ex, gst_cents: gst, total_cents: ex + gst };
}

/** Every value in a request, by where it is ("expenseLines.0.amount"). */
function leaves(value: unknown, at = "", out = new Map<string, unknown>()): Map<string, unknown> {
  if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) leaves(v, at ? `${at}.${k}` : k, out);
  } else {
    out.set(at, value);
  }
  return out;
}
function differences(a: unknown, b: unknown): string[] {
  const left = leaves(a);
  const right = leaves(b);
  return Array.from(new Set([...left.keys(), ...right.keys()])).filter((k) => left.get(k) !== right.get(k));
}

const changes: Array<[string, (b: BillWithLines) => BillWithLines]> = [
  ["the supplier", (b) => ({ ...b, supplier_list_id: OTHER_SUPPLIER })],
  ["the Ref No.", (b) => ({ ...b, ref_number: "INV-1002" })],
  ["the invoice date", (b) => ({ ...b, invoice_date: "2026-12-04" })],
  ["the due date", (b) => ({ ...b, due_date: "2027-01-09" })],
  ["the due date taken off", (b) => ({ ...b, due_date: null })],
  ["the PO number", (b) => ({ ...b, po_number: "4509999" })],
  ["the memo", (b) => ({ ...b, memo: "Paid by EFT" })],
  ["the memo taken off", (b) => ({ ...b, memo: null, po_number: null })],
  ["an account line's account", (b) => withLine(b, 1, { account_list_id: ACC_FREIGHT })],
  ["an account line's class", (b) => withLine(b, 0, { class_list_id: null })],
  ["an account line's tax code", (b) => withLine(b, 0, { tax_code: "CAG" })],
  ["an account line's amount", (b) => withLine(b, 1, { amount_ex_cents: 5100 })],
  ["an account line's GST", (b) => withLine(b, 0, { gst_cents: 1001 })],
  ["an account line's description", (b) => withLine(b, 0, { description: "Cartons, large" })],
  ["an account line's description taken off", (b) => withLine(b, 1, { description: "" })],
  ["an item line's item", (b) => withLine(b, 2, { item_list_id: ITEM_LINERS })],
  ["an item line's class", (b) => withLine(b, 2, { class_list_id: CLASS_PLANT })],
  ["an item line's tax code", (b) => withLine(b, 2, { tax_code: "CAG" })],
  ["an item line's amount", (b) => withLine(b, 2, { amount_ex_cents: 4004 })],
  ["an item line's GST", (b) => withLine(b, 2, { gst_cents: 401 })],
  ["an item line's description", (b) => withLine(b, 2, { description: "Carton liners, blue" })],
  ["an item line's quantity", (b) => withLine(b, 2, { quantity: 5 })],
  ["an item line's quantity taken off", (b) => withLine(b, 2, { quantity: null })],
  ["a line sent against an account instead of an item", (b) => withLine(b, 2, { target: "account", account_list_id: ACC_FREIGHT, item_list_id: null })],
  ["two account lines the other way round", (b) => ({ ...b, lines: b.lines.map((l) => (l.position === 0 ? { ...l, position: 1 } : l.position === 1 ? { ...l, position: 0 } : l)) })],
  ["a line more", (b) => ({ ...b, lines: [...b.lines, billLine({ id: "l3", position: 3, description: "Freight", amount_ex_cents: 1000, gst_cents: 100, account_list_id: ACC_FREIGHT })], subtotal_cents: 20000, gst_cents: 1500, total_cents: 21500 })],
];

const harmless: Array<[string, (b: BillWithLines) => BillWithLines]> = [
  ["a quantity typed on an account line (only an item line's quantity is sent)", (b) => withLine(b, 0, { quantity: 3 })],
  ['the PO number "4501234" typed as "PO 4501234" (the memo reads "PO 4501234" either way)', (b) => ({ ...b, po_number: "PO 4501234" })],
  ["the GST box at the top cleared (the GST on the lines is what is sent)", (b) => ({ ...b, gst_cents: null })],
  ["the totals at the top cleared (the lines are what is sent)", (b) => ({ ...b, subtotal_cents: null })],
  ["a unit price changed (it is not sent)", (b) => withLine(b, 2, { unit_price: 11 })],
  ["a description with its spaces doubled (it goes on one line, spaced once)", (b) => withLine(b, 0, { description: "  Cartons " })],
  ["a Ref No. with a space after it (sent trimmed)", (b) => ({ ...b, ref_number: "INV-1001 " })],
  ["a tax code typed in lower case (Reckon's own name for it is sent)", (b) => withLine(b, 0, { tax_code: "ncg" })],
  ["an item kept on an account line (only the account is sent)", (b) => withLine(b, 1, { item_list_id: ITEM_CARTON })],
  ["an account kept on an item line (only the item is sent)", (b) => withLine(b, 2, { account_list_id: ACC_POULTRY })],
  ["the invoice number as read (the Ref No. is what is sent)", (b) => ({ ...b, invoice_number: "1001" })],
  ["approved again, ticked, saved", (b) => ({ ...b, version: b.version + 4, acknowledged_warnings: ["x#y"], approved_at: "2027-01-01T00:00:00Z", status: "approved" })],
];

describe("FINGERPRINT-HARMLESS: the digest of a send is what the send puts to Reckon", () => {
  it("the bill used here is one that can be sent", () => {
    expect(() => request(base())).not.toThrow();
    expect(sentFingerprint(base())).toMatch(/^[0-9a-f]{64}$/);
    expect(sentFingerprint(base())).toBe(sentFingerprint(base()));
  });

  for (const [what, change] of changes) {
    it(`${what}: a different request, and a different digest`, () => {
      const before = base();
      const after = change(base());
      expect(differences(request(before), request(after)), "the change is sent").not.toEqual([]);
      expect(written(after)).not.toEqual(written(before));
      expect(sentFingerprint(after)).not.toBe(sentFingerprint(before));
    });
  }

  for (const [what, change] of harmless) {
    it(`${what}: the same request, and the same digest`, () => {
      const before = base();
      const after = change(base());
      expect(request(after)).toEqual(request(before));
      expect(written(after)).toEqual(written(before));
      expect(sentFingerprint(after)).toBe(sentFingerprint(before));
    });
  }

  it("every value a request carries about the bill is changed by one of the cases above", () => {
    const sent = request(base());
    const changed = new Set(changes.flatMap(([, change]) => differences(sent, request(change(base())))));
    // what is not the bill's: the send's own ID, and what Settings say (amounts including GST or not, the Accounts
    // Payable account), which is the same for every send of every bill until an administrator changes it
    const fromTheBill = Array.from(leaves(sent).keys()).filter((k) => !["requestId", "isTaxIncluded"].includes(k) && !k.startsWith("apAccount"));
    expect(fromTheBill.filter((k) => !changed.has(k))).toEqual([]);
  });

  it("a quantity that differs only past the fifth decimal place (0.1 + 0.2 for 0.3) is sent the same, and has the same digest", () => {
    const typed = withLine(base(), 2, { quantity: 0.3 });
    const added = withLine(base(), 2, { quantity: 0.1 + 0.2 });
    expect(added.lines[2].quantity).not.toBe(0.3);
    expect(written(added)).toEqual(written(typed));
    expect(sentFingerprint(added)).toBe(sentFingerprint(typed));
  });

  it("a credit note: the kind is part of it, and it has no due date to change", () => {
    const credit = { ...base(), doc_type: "credit" as const, due_date: null };
    expect(() => request(credit)).not.toThrow();
    expect(sentFingerprint(credit)).not.toBe(sentFingerprint({ ...base(), due_date: null }));
    // a due date left on a credit note is not sent
    expect(request({ ...credit, due_date: "2027-01-09" })).toEqual(request(credit));
    expect(sentFingerprint({ ...credit, due_date: "2027-01-09" })).toBe(sentFingerprint(credit));
  });

  it("amounts sent including GST: a different split of the same amount is a different request, and a different digest", () => {
    const gross = opts({ settings: settings({ amounts_mode: "gross" }), taxInclusiveAllowed: true });
    // $110.00 sent with $10.00 of GST, against $110.00 sent with $10.01: the amount is the same, the GST is not
    const moved = withLine(withLine(base(), 0, { amount_ex_cents: 9999 }), 0, { gst_cents: 1001 });
    expect(differences(request(base(), gross), request(moved, gross))).toEqual(["expenseLines.0.taxAmount"]);
    expect(sentFingerprint(moved)).not.toBe(sentFingerprint(base()));
  });
});
