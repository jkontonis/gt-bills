/**
 * Where each box on the review form lives (its element id), and how a check from the server finds the box it is
 * about. The form and the Checks panel both use these, so "click the problem, land on the box" needs no wiring.
 */
import type { Issue } from "@/lib/types";

export const FIELD_ID = {
  supplier: "bill-supplier",
  printed: "bill-printed",
  ref: "bill-ref",
  invoiceDate: "bill-invoice-date",
  dueDate: "bill-due-date",
  po: "bill-po",
  memo: "bill-memo",
  subtotal: "bill-subtotal",
  gst: "bill-gst",
  total: "bill-total",
  addLine: "bill-add-line",
  balance: "bill-balance",
  checks: "bill-checks",
  /** The "someone else changed this bill" message at the top of the screen, with its Reload button. */
  stale: "bill-stale",
} as const;

export type LinePart = "description" | "amount" | "gst" | "target" | "coding" | "quantity" | "class" | "tax";

/** The id of one box on one line. `key` is the line's own key, so the id stays put when other lines come and go. */
export function lineFieldId(key: string, part: LinePart): string {
  return `bill-line-${key}-${part}`;
}

/**
 * Which box a check about one line is really about. Every check lib/bills/validate makes about a line is listed
 * (tests/service/issue-words.test.ts holds this table to the checks themselves); a code this table has never heard
 * of lands on the line's description.
 */
export const LINE_PART_BY_CODE: Record<string, LinePart> = {
  line_no_account: "coding",
  line_account_unknown: "coding",
  line_account_inactive: "coding",
  line_no_item: "coding",
  line_item_unknown: "coding",
  line_item_inactive: "coding",
  line_class_unknown: "class",
  line_class_inactive: "class",
  line_no_tax_code: "tax",
  line_tax_code_unknown: "tax",
  line_tax_code_inactive: "tax",
  line_tax_rate_unknown: "tax",
  line_gst_on_zero_rate: "gst",
  line_gst_mismatch: "gst",
  gst_override_may_be_ignored: "gst",
  line_amount_invalid: "amount",
  line_zero_amount: "amount",
  line_quantity_invalid: "quantity",
};

export function linePartFor(issue: Issue): LinePart {
  return LINE_PART_BY_CODE[issue.code] ?? "description";
}

/** The box for a check about one of the bill's own fields (Issue.field is the Bill field's name). */
const FIELD_ID_BY_NAME: Record<string, string> = {
  supplier_list_id: FIELD_ID.supplier,
  supplier_name_printed: FIELD_ID.printed,
  supplier_abn_printed: FIELD_ID.printed,
  bank_bsb_printed: FIELD_ID.printed,
  bank_account_printed: FIELD_ID.printed,
  ref_number: FIELD_ID.ref,
  invoice_number: FIELD_ID.ref,
  invoice_date: FIELD_ID.invoiceDate,
  due_date: FIELD_ID.dueDate,
  po_number: FIELD_ID.po,
  memo: FIELD_ID.memo,
  subtotal_cents: FIELD_ID.subtotal,
  gst_cents: FIELD_ID.gst,
  total_cents: FIELD_ID.total,
};

/**
 * The element id a check points at, or null when it is not about anything on the form (the currency of the document,
 * a setting only an admin can change). `lineKeys` are the keys of the lines the checks were worked out for, in
 * order: Issue.line counts along those.
 */
export function targetIdFor(issue: Issue, lineKeys: readonly string[]): string | null {
  if (typeof issue.line === "number") {
    const key = lineKeys[issue.line];
    return key ? lineFieldId(key, linePartFor(issue)) : null;
  }
  if (issue.field && FIELD_ID_BY_NAME[issue.field]) return FIELD_ID_BY_NAME[issue.field];
  if (issue.code === "no_lines") return FIELD_ID.addLine;
  return null;
}

/** Scrolls an element into the middle of the screen and puts the keyboard on it. False when it is not on the page. */
export function focusById(id: string | null): boolean {
  if (!id || typeof document === "undefined") return false;
  const el = document.getElementById(id);
  if (!el) return false;
  const calm = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  el.scrollIntoView({ block: "center", behavior: calm ? "auto" : "smooth" });
  el.focus({ preventScroll: true });
  return true;
}
