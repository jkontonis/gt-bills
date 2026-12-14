/**
 * Fixtures shared by the bills tests: a small copy of a Reckon company (suppliers, accounts, tax codes), default
 * settings, and builders for readings and bills. Not a test file itself.
 */
import type { ExtractedInvoice, ExtractedLine } from "@/lib/extract/types";
import type {
  AppSettings,
  Bill,
  BillLine,
  BillWithLines,
  NewBill,
  NewBillLine,
  ReckonAccount,
  ReckonSupplier,
  ReckonTaxCode,
  RefData,
  SupplierAlias,
  SupplierLineRule,
  SupplierSettings,
} from "@/lib/types";

export const TODAY = "2026-12-14";
const SYNCED = "2026-12-14T00:00:00Z";

/** Valid ABNs (they pass the checksum). */
export const ABN_A = "51824753556";
export const ABN_B = "53004085616";
export const ABN_C = "33051775556";

export function supplier(over: Partial<ReckonSupplier> & { list_id: string; name: string }): ReckonSupplier {
  return { company_name: null, abn: null, terms_name: null, is_active: true, time_modified: null, synced_at: SYNCED, ...over };
}

export function account(over: Partial<ReckonAccount> & { list_id: string; full_name: string }): ReckonAccount {
  return { account_type: "Expense", account_number: null, tax_code: null, description: null, is_active: true, synced_at: SYNCED, ...over };
}

export function taxCode(name: string, rate: number | null, over: Partial<ReckonTaxCode> = {}): ReckonTaxCode {
  return { list_id: `TC-${name}`, name, description: null, is_taxable: rate === null ? true : rate > 0, purchase_rate_percent: rate, is_active: true, synced_at: SYNCED, ...over };
}

export const SUP = "80000001-1700000001"; // Hazeldene's
export const ACC_POULTRY = "80000010-1700000010";
export const ACC_FREIGHT = "80000011-1700000011";
export const ACC_AP = "80000012-1700000012";
export const ACC_OLD = "80000013-1700000013";
export const ACC_TAXED = "80000014-1700000014";
export const ITEM_CARTON = "80000020-1700000020";
export const ITEM_OLD = "80000021-1700000021";
export const CLASS_PLANT = "80000030-1700000030";
export const CLASS_OLD = "80000031-1700000031";

export function refData(over: Partial<RefData> = {}): RefData {
  return {
    suppliers: [
      supplier({ list_id: SUP, name: "Hazeldene's Chicken Farm", company_name: "Hazeldene's Chicken Farm Pty Ltd", abn: ABN_A }),
      supplier({ list_id: "S-VISY", name: "Visy Board", abn: ABN_B }),
      supplier({ list_id: "S-OLD", name: "Old Feed Co", is_active: false, abn: ABN_C }),
      supplier({ list_id: "S-NOABN", name: "Flemington Cleaning Supplies" }),
    ],
    accounts: [
      account({ list_id: ACC_POULTRY, full_name: "Cost of Goods Sold:Poultry", account_type: "CostOfGoodsSold" }),
      account({ list_id: ACC_FREIGHT, full_name: "Freight" }),
      account({ list_id: ACC_AP, full_name: "Accounts Payable", account_type: "AccountsPayable" }),
      account({ list_id: ACC_OLD, full_name: "Old Expenses", is_active: false }),
      account({ list_id: ACC_TAXED, full_name: "Packaging", tax_code: "NCG" }),
    ],
    taxCodes: [taxCode("NCG", 10), taxCode("NCF", 0), taxCode("CAG", 10), taxCode("OLD", 10, { is_active: false }), taxCode("ODD", null)],
    items: [
      { list_id: ITEM_CARTON, full_name: "Cartons", item_type: "NonInventory", description: null, purchase_tax_code: "NCG", is_active: true, synced_at: SYNCED },
      { list_id: ITEM_OLD, full_name: "Old item", item_type: "NonInventory", description: null, purchase_tax_code: null, is_active: false, synced_at: SYNCED },
    ],
    classes: [
      { list_id: CLASS_PLANT, full_name: "Plant", is_active: true, synced_at: SYNCED },
      { list_id: CLASS_OLD, full_name: "Old class", is_active: false, synced_at: SYNCED },
    ],
    ...over,
  };
}

export function settings(over: Partial<AppSettings> = {}): AppSettings {
  return { gst_tax_code: "NCG", gst_free_tax_code: "NCF", amounts_mode: "net", ap_account_list_id: null, unknown_grace_minutes: 30, reckon_uses_supplier_tax_code: null, ...over };
}

export function supplierSettings(over: Partial<SupplierSettings> = {}): SupplierSettings {
  return {
    supplier_list_id: SUP,
    line_mode: "summary",
    default_account_list_id: ACC_POULTRY,
    default_class_list_id: null,
    default_tax_code: null,
    notes: null,
    bank_bsb: null,
    bank_account: null,
    updated_at: SYNCED,
    ...over,
  };
}

export function rule(over: Partial<SupplierLineRule> & { match_text: string }): SupplierLineRule {
  return { id: `rule-${over.match_text}`, supplier_list_id: SUP, target: "account", account_list_id: ACC_FREIGHT, item_list_id: null, class_list_id: null, tax_code: null, uses: 1, updated_at: SYNCED, ...over };
}

export function alias(over: Partial<SupplierAlias> & { alias: string; supplier_list_id: string }): SupplierAlias {
  return { id: `alias-${over.alias}`, abn: null, created_at: SYNCED, ...over };
}

export function exLine(over: Partial<ExtractedLine> = {}): ExtractedLine {
  return { description: "Whole birds", product_code: null, quantity: null, unit: null, unit_price: null, amount: null, amount_includes_gst: null, gst_amount: null, gst_treatment: "unknown", ...over };
}

export function invoice(over: Partial<ExtractedInvoice> = {}): ExtractedInvoice {
  return {
    kind: "invoice",
    kind_note: null,
    page_from: 1,
    page_to: 1,
    supplier_name: "Hazeldene's Chicken Farm Pty Ltd",
    supplier_abn: "51 824 753 556",
    supplier_list_id: null,
    bill_to_name: "G&T Chickens Pty Ltd",
    invoice_number: "INV-1001",
    invoice_date_printed: "03/12/2026",
    invoice_date: "2026-12-03",
    due_date_printed: null,
    due_date: null,
    po_number: null,
    currency: null,
    subtotal_ex_gst: null,
    gst_total: null,
    total_inc_gst: null,
    amount_due: null,
    bank_bsb: null,
    bank_account: null,
    lines: [],
    note: null,
    confidence: "high",
    ...over,
  };
}

export function billLine(over: Partial<BillLine> = {}): BillLine {
  return {
    id: `line-${over.position ?? 0}`,
    bill_id: "bill-1",
    position: 0,
    description: "Whole birds",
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
  };
}

/**
 * The reading behind the default bill below: a document that prints $100.00 + $10.00 GST = $110.00. Validation holds a
 * bill's figures against what the reader found (GST claimed that was not read from the document is put to the
 * reviewer), so a test about something else needs a reading that shows the GST its bill claims.
 */
export function readingOf(over: Partial<ExtractedInvoice> = {}): ExtractedInvoice {
  return invoice({ subtotal_ex_gst: 100, gst_total: 10, total_inc_gst: 110, ...over });
}

/** A bill that passes every check as it stands: one taxable line of $100 + $10 GST, read from a document that shows just that. */
export function bill(over: Partial<BillWithLines> = {}): BillWithLines {
  return {
    id: "bill-1",
    document_id: "doc-1",
    doc_type: "bill",
    status: "needs_review",
    version: 1,
    supplier_list_id: SUP,
    supplier_name_printed: "Hazeldene's Chicken Farm Pty Ltd",
    supplier_abn_printed: ABN_A,
    invoice_number: "INV-1001",
    ref_number: "INV-1001",
    invoice_date: "2026-12-03",
    due_date: "2027-01-02",
    po_number: null,
    memo: null,
    subtotal_cents: 10000,
    gst_cents: 1000,
    total_cents: 11000,
    line_mode: "lines",
    page_from: 1,
    page_to: 1,
    extraction: readingOf(),
    reader_note: null,
    confidence: "high",
    bank_bsb_printed: null,
    bank_account_printed: null,
    acknowledged_warnings: [],
    approved_by: null,
    approved_at: null,
    approved_version: null,
    posted_by: null,
    posted_at: null,
    reckon_txn_id: null,
    reckon_total_cents: null,
    post_error: null,
    reckon_duplicate: null,
    discard_reason: null,
    created_by: null,
    created_at: SYNCED,
    updated_at: SYNCED,
    lines: [billLine()],
    ...over,
  };
}

/** What ticking the warnings with these codes is recorded as: each warning's own key (its code, for a warning that has none). */
export function ticksFor(issues: ReadonlyArray<{ code: string; level: string; key?: string }>, ...codes: string[]): string[] {
  return issues.filter((i) => i.level === "warning" && codes.includes(i.code)).map((i) => i.key ?? i.code);
}

/** Saves a derived draft the way the repo would: ids and a version added. */
export function saved(derived: { bill: NewBill; lines: NewBillLine[] }, id = "bill-1"): BillWithLines {
  const header: Bill = { approved_version: null, reckon_duplicate: null, ...derived.bill, id, version: 1, created_at: SYNCED, updated_at: SYNCED };
  return { ...header, lines: derived.lines.map((l) => ({ ...l, id: `${id}-line-${l.position}`, bill_id: id })) };
}

/** A small seeded random number generator (mulberry32), so the randomised tests run the same way every time. */
export function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (min: number, max: number) => min + Math.floor(next() * (max - min + 1)),
    pick: <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)],
    chance: (p: number) => next() < p,
  };
}

/** Cents as the dollars figure a reader would hand over (a float, the way JSON carries it). */
export const dollars = (cents: number): number => Number((cents / 100).toFixed(2));
