/**
 * Works out which Reckon supplier a document is from.
 *
 * A supplier is only chosen automatically on hard evidence, tried in this order: the printed ABN, a name a person has
 * matched before, the reader's own pick (when the names do not plainly disagree), then an exact name match. A name that
 * merely looks similar is never chosen: it is offered to the reviewer as a suggestion instead. Getting this wrong
 * would put a bill, and later a payment, against the wrong supplier.
 */
import { isValidAbn, normaliseAbn } from "@/lib/abn";
import type { ExtractedInvoice } from "@/lib/extract/types";
import { namesPlainlyDifferent, nameVariants, normaliseName, similarity } from "@/lib/text";
import type { ReckonSupplier, SupplierAlias } from "@/lib/types";

export interface SupplierCandidate {
  listId: string;
  name: string;
  score: number; // 0..1, how alike the names are (1 when the ABN matches)
}

export interface SupplierMatch {
  listId: string | null;
  how: "abn" | "alias" | "reader" | "name" | "none";
  candidates: SupplierCandidate[]; // up to five, best first, for the reviewer to pick from
}

const MAX_CANDIDATES = 5;
/** Below this a name has too little in common to be worth suggesting. */
const MIN_CANDIDATE_SCORE = 0.2;

/** Every normalised name a Reckon supplier answers to (its list name and its company name). */
function supplierNames(s: ReckonSupplier): string[] {
  return Array.from(new Set([...nameVariants(s.name), ...nameVariants(s.company_name)]));
}

export function matchSupplier(inv: ExtractedInvoice, suppliers: ReckonSupplier[], aliases: SupplierAlias[]): SupplierMatch {
  const active = suppliers.filter((s) => s.is_active);
  const byId = new Map(active.map((s) => [s.list_id, s]));

  const printedName = typeof inv.supplier_name === "string" ? inv.supplier_name : null;
  const printedKey = normaliseName(printedName);
  const printedVariants = nameVariants(printedName);
  // an ABN that fails its checksum is a misread, not evidence: it is treated as not printed at all
  const printedAbn = isValidAbn(inv.supplier_abn) ? normaliseAbn(inv.supplier_abn) : null;

  const abnOf = (s: ReckonSupplier) => normaliseAbn(s.abn);
  const abnHits = printedAbn ? active.filter((s) => abnOf(s) === printedAbn) : [];
  /** A supplier whose ABN in Reckon is a different one from the ABN printed on the document is never picked automatically. */
  const abnConflict = (s: ReckonSupplier) => printedAbn !== null && abnOf(s) !== null && abnOf(s) !== printedAbn;
  /** When several suppliers share the printed ABN (branches, say), the other evidence may only choose between those. */
  const allowed = (s: ReckonSupplier) => !abnConflict(s) && (abnHits.length < 2 || abnHits.includes(s));

  const aliasTargets = new Set(printedKey ? aliases.filter((a) => a.alias === printedKey).map((a) => a.supplier_list_id) : []);

  const score = (s: ReckonSupplier): number => {
    if (printedAbn && abnOf(s) === printedAbn) return 1;
    let best = 0;
    for (const a of printedVariants) for (const b of supplierNames(s)) best = Math.max(best, similarity(a, b));
    if (aliasTargets.has(s.list_id)) best = Math.max(best, 0.95);
    return Math.round(best * 1000) / 1000;
  };

  const result = (picked: ReckonSupplier | null, how: SupplierMatch["how"]): SupplierMatch => {
    const ranked = active
      .map((s) => ({ listId: s.list_id, name: s.name, score: score(s) }))
      .filter((c) => c.score >= MIN_CANDIDATE_SCORE && c.listId !== picked?.list_id)
      .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
    const first = picked ? [{ listId: picked.list_id, name: picked.name, score: score(picked) }] : [];
    return { listId: picked ? picked.list_id : null, how, candidates: [...first, ...ranked].slice(0, MAX_CANDIDATES) };
  };

  // 1. the printed ABN, when it is a real ABN and belongs to exactly one active supplier
  if (abnHits.length === 1) return result(abnHits[0], "abn");

  // 2. a printed name a person has matched to a supplier before
  if (printedKey) {
    const named = aliases.filter((a) => a.alias === printedKey && byId.has(a.supplier_list_id));
    let pool = named;
    if (printedAbn) {
      // the alias learnt with this very ABN wins; one learnt without an ABN will do; one learnt with a different ABN will not
      const sameAbn = named.filter((a) => normaliseAbn(a.abn) === printedAbn);
      pool = sameAbn.length ? sameAbn : named.filter((a) => normaliseAbn(a.abn) === null);
    }
    const targets = Array.from(new Set(pool.map((a) => a.supplier_list_id)));
    const s = targets.length === 1 ? byId.get(targets[0]) : undefined;
    if (s && allowed(s)) return result(s, "alias");
  }

  // 3. the reader's own pick from the supplier list, unless the names plainly belong to different businesses
  const picked = typeof inv.supplier_list_id === "string" ? byId.get(inv.supplier_list_id) : undefined;
  if (picked && allowed(picked)) {
    const different = namesPlainlyDifferent(printedName, picked.name) && (!picked.company_name || namesPlainlyDifferent(printedName, picked.company_name));
    if (!different) return result(picked, "reader");
  }

  // 4. the printed name is exactly the name of one active supplier
  if (printedVariants.length) {
    const same = active.filter((s) => supplierNames(s).some((n) => printedVariants.includes(n)));
    if (same.length === 1 && allowed(same[0])) return result(same[0], "name");
  }

  return result(null, "none");
}
