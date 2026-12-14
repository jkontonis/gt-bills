/**
 * What the app remembers when a person approves a bill, so the next document from the same supplier needs less
 * typing: how each kind of line was coded, and which Reckon supplier a printed name belongs to.
 *
 * Only clear-cut things are remembered. Two lines that read the same but were coded to different accounts teach
 * nothing, and a summary bill has no real invoice lines to learn from.
 */
import { isValidAbn, normaliseAbn } from "@/lib/abn";
import { normaliseDescription, normaliseName } from "@/lib/text";
import type { BillWithLines, SupplierAlias, SupplierLineRule } from "@/lib/types";

export type NewLineRule = Omit<SupplierLineRule, "id" | "uses" | "updated_at">;
export type NewSupplierAlias = Omit<SupplierAlias, "id" | "created_at">;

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
 */
export function aliasFromBill(bill: BillWithLines): NewSupplierAlias | null {
  if (!bill.supplier_list_id) return null;
  const alias = normaliseName(bill.supplier_name_printed);
  if (!alias) return null;
  const abn = isValidAbn(bill.supplier_abn_printed) ? normaliseAbn(bill.supplier_abn_printed) : null;
  return { alias, abn, supplier_list_id: bill.supplier_list_id };
}
