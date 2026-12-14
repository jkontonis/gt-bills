/**
 * What the app remembers when a person approves a bill, so the next document from the same supplier needs less
 * typing: how each kind of line was coded, and which Reckon supplier a printed name belongs to.
 *
 * Only clear-cut things are remembered. Two lines that read the same but were coded to different accounts teach
 * nothing, and a summary bill has no real invoice lines to learn from.
 */
import { isValidAbn, normaliseAbn } from "@/lib/abn";
import { isDocumentHeading, normaliseDescription, normaliseName, sameBusinessName } from "@/lib/text";
import type { AppSettings, BillWithLines, SupplierAlias, SupplierLineRule, SupplierSettings } from "@/lib/types";
import type { OwnBusiness } from "./supplierMatch";

export type NewLineRule = Omit<SupplierLineRule, "id" | "uses" | "updated_at">;
export type NewSupplierAlias = Omit<SupplierAlias, "id" | "created_at">;
/** How a supplier's bills are coded when nothing more particular is known: the part of SupplierSettings a bill can teach. */
export type SupplierDefaults = Partial<Pick<SupplierSettings, "line_mode" | "default_account_list_id" | "default_class_list_id" | "default_tax_code">>;

/** A description has to keep at least this much after clean-up to be worth remembering ("kg 12" keeps nothing). */
const MIN_MATCH_TEXT = 3;

/**
 * The line-coding rules an approved bill teaches: one for each distinct kind of line (by normaliseDescription).
 * Nothing for a summary bill, a bill with no supplier, or a line that is not coded. When lines that read the same were
 * coded to different accounts or items, that description is skipped; when only their class or tax code differs, the
 * rule is kept and the part they disagree on is left open.
 */
export function rulesFromBill(bill: BillWithLines): NewLineRule[] {
  if (bill.line_mode !== "lines" || !bill.supplier_list_id) return [];
  const rules = new Map<string, NewLineRule>();
  const conflicting = new Set<string>();

  for (const line of bill.lines.slice().sort((a, b) => a.position - b.position)) {
    const matchText = normaliseDescription(line.description);
    if (matchText.length < MIN_MATCH_TEXT || conflicting.has(matchText)) continue;
    const isItem = line.target === "item";
    const accountId = isItem ? null : line.account_list_id;
    const itemId = isItem ? line.item_list_id : null;
    if (!(isItem ? itemId : accountId)) continue; // not coded: nothing to learn

    const rule: NewLineRule = {
      supplier_list_id: bill.supplier_list_id,
      match_text: matchText,
      target: line.target,
      account_list_id: accountId,
      item_list_id: itemId,
      class_list_id: line.class_list_id,
      tax_code: line.tax_code,
    };
    const earlier = rules.get(matchText);
    if (!earlier) {
      rules.set(matchText, rule);
    } else if (earlier.target !== rule.target || earlier.account_list_id !== rule.account_list_id || earlier.item_list_id !== rule.item_list_id) {
      rules.delete(matchText);
      conflicting.add(matchText);
    } else {
      if (earlier.class_list_id !== rule.class_list_id) earlier.class_list_id = null;
      if (earlier.tax_code !== rule.tax_code) earlier.tax_code = null;
    }
  }
  return Array.from(rules.values());
}

/**
 * "A document printed with this name (and ABN) belongs to this supplier": learnt from a bill whose supplier a person
 * has settled. Null when the bill has no supplier or no printed name. The ABN is only kept when it is a valid one.
 *
 * Nothing is learnt from a name that is nobody's: the heading of the document ("Tax Invoice"), or the name of the
 * business the document is addressed to, which the reader took from the wrong block. Remembering either would send
 * the next document misread the same way to this supplier, whoever it was really from. The business's own ABN is
 * dropped for the same reason. Pass `own` when the business's name and ABN are known; the name the stored reading
 * says the document is addressed to is checked either way.
 */
export function aliasFromBill(bill: BillWithLines, own: OwnBusiness = {}): NewSupplierAlias | null {
  if (!bill.supplier_list_id) return null;
  const printed = bill.supplier_name_printed;
  const alias = normaliseName(printed);
  if (!alias || isDocumentHeading(printed)) return null;

  const reading = bill.extraction && typeof bill.extraction === "object" ? (bill.extraction as { bill_to_name?: unknown }) : {};
  const billTo = typeof reading.bill_to_name === "string" ? reading.bill_to_name : null;
  if ([own?.businessName, billTo].some((buyer) => sameBusinessName(printed, buyer))) return null;

  const ownAbn = isValidAbn(own?.businessAbn) ? normaliseAbn(own?.businessAbn) : null;
  const printedAbn = isValidAbn(bill.supplier_abn_printed) ? normaliseAbn(bill.supplier_abn_printed) : null;
  return { alias, abn: printedAbn !== null && printedAbn === ownAbn ? null : printedAbn, supplier_list_id: bill.supplier_list_id };
}

/** True when it has already been settled how this supplier's bills are coded, by a person or by an earlier bill. */
export function codingDecided(known: SupplierSettings | null | undefined): boolean {
  return !!known && (!!known.default_account_list_id || known.line_mode === "lines" || !!known.default_class_list_id || !!known.default_tax_code?.trim());
}

/**
 * What the first approved bill from a supplier teaches about the supplier as a whole, so that the next one arrives
 * already coded. Null when there is nothing to remember.
 *
 * Only a supplier whose coding nobody has settled yet is taught anything (`known` has no usual account, class or tax
 * code and is not set to "every line"): what a person chose on the supplier's own page, or what an earlier bill
 * taught, is never changed behind their back. And only what the bill is clear about is remembered:
 *
 *   * A bill approved line by line teaches that this supplier's bills are entered line by line. Its lines are
 *     remembered one by one (rulesFromBill), so no usual account is taken from it.
 *   * A summary bill teaches the usual account when all its lines went to one account, and the usual class likewise.
 *   * A summary bill teaches a usual tax code only where the document could not: when it states no GST at all (so the
 *     reviewer's choice is the only thing that says how the supplier's bills are taxed), or when the reviewer chose a
 *     code other than the two everyday ones from Settings (capital purchases, say). Otherwise the tax code is left to
 *     follow what each invoice shows.
 */
export function defaultsFromBill(bill: BillWithLines, known: SupplierSettings | null | undefined, house: Pick<AppSettings, "gst_tax_code" | "gst_free_tax_code">): SupplierDefaults | null {
  if (!bill.supplier_list_id || bill.lines.length === 0 || codingDecided(known)) return null;
  if (bill.line_mode === "lines") return { line_mode: "lines" };

  /** The one value every line has, or null when they differ or a line has none. */
  const shared = (values: Array<string | null>): string | null => {
    const first = values[0]?.trim() || null;
    return first !== null && values.every((v) => (v?.trim() || null) === first) ? first : null;
  };
  const taught: SupplierDefaults = {};
  const onAccounts = bill.lines.every((l) => l.target === "account");
  const account = onAccounts ? shared(bill.lines.map((l) => l.account_list_id)) : null;
  if (account) taught.default_account_list_id = account;
  const cls = shared(bill.lines.map((l) => l.class_list_id));
  if (cls) taught.default_class_list_id = cls;
  const taxCode = shared(bill.lines.map((l) => l.tax_code));
  const everyday = [house.gst_tax_code, house.gst_free_tax_code].map((c) => c?.trim().toLowerCase());
  if (taxCode && (bill.gst_cents === null || !everyday.includes(taxCode.toLowerCase()))) taught.default_tax_code = taxCode;
  return Object.keys(taught).length > 0 ? taught : null;
}
