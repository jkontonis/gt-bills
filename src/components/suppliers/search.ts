/**
 * Finding suppliers by typing, and the small facts the Suppliers screens share. Safe to import in the server pages
 * and in the browser.
 */
import type { LineMode, ReckonSupplier, SupplierSettings } from "@/lib/types";

/** Where a supplier's own page is. */
export function supplierHref(listId: string): string {
  return `/suppliers/${encodeURIComponent(listId)}`;
}

/** Where the server keeps one supplier's settings: GET and PUT /api/suppliers/[listId]. */
export function supplierApiPath(listId: string): string {
  return `/api/suppliers/${encodeURIComponent(listId)}`;
}

/**
 * What the list needs to know about the coding saved for a supplier. The page sends only this to the browser: the
 * full row also holds the supplier's bank details, which a list has no use for.
 */
export interface SupplierCoding {
  line_mode: LineMode;
  account_list_id: string | null;
  has_notes: boolean;
}

/**
 * The coding saved for a supplier, or null when nothing a person would call coding is saved. (A row can exist only
 * because the bank details were recorded when a bill was approved.)
 */
export function codingOf(s: SupplierSettings): SupplierCoding | null {
  const hasNotes = !!s.notes?.trim();
  const anything = !!s.default_account_list_id || s.line_mode === "lines" || !!s.default_class_list_id || !!s.default_tax_code?.trim() || hasNotes;
  return anything ? { line_mode: s.line_mode, account_list_id: s.default_account_list_id, has_notes: hasNotes } : null;
}

/** A BSB the way banks print it: 063-000. Anything that is not six digits comes back as it was. */
export function formatBsb(bsb: string | null | undefined): string {
  const digits = (bsb ?? "").replace(/\D/g, "");
  return digits.length === 6 ? `${digits.slice(0, 3)}-${digits.slice(3)}` : (bsb ?? "").trim();
}

/** Lower case, with accents removed, so "cafe" finds "Café". */
export function fold(s: string): string {
  return s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

const collator = new Intl.Collator("en-AU", { sensitivity: "base", numeric: true });

/**
 * The suppliers that match what was typed, best matches first. Every word typed must appear somewhere in the name, the
 * company name or the ABN, in any order ("poultry baiada" finds "Baiada Poultry"); an ABN can be typed with or without
 * spaces. Nothing typed gives every supplier, by name.
 */
export function searchSuppliers(suppliers: readonly ReckonSupplier[], query: string): ReckonSupplier[] {
  const words = fold(query).split(/\s+/).filter(Boolean);
  const byName = (a: ReckonSupplier, b: ReckonSupplier) => collator.compare(a.name, b.name);
  if (words.length === 0) return [...suppliers].sort(byName);

  // "51 824 753 556" typed with spaces is one number, not four words
  const digits = query.replace(/\s+/g, "");
  const asNumber = /^\d{3,11}$/.test(digits) ? digits : null;

  const scored: { s: ReckonSupplier; rank: number }[] = [];
  for (const s of suppliers) {
    const name = fold(s.name);
    const abn = (s.abn ?? "").replace(/\D/g, "");
    if (asNumber && abn.includes(asNumber)) {
      scored.push({ s, rank: abn.startsWith(asNumber) ? 0 : 1 });
      continue;
    }
    const all = `${name} ${fold(s.company_name ?? "")} ${abn}`;
    if (!words.every((w) => all.includes(w))) continue;
    const first = words[0];
    const rank = name.startsWith(first) ? 0 : name.split(/[^a-z0-9]+/).some((part) => part.startsWith(first)) ? 1 : 2;
    scored.push({ s, rank });
  }
  return scored.sort((a, b) => a.rank - b.rank || byName(a.s, b.s)).map((x) => x.s);
}
