/**
 * Works out which Reckon supplier a document is from.
 *
 * A supplier is only chosen automatically on hard evidence, tried in this order: the printed ABN, a name a person has
 * matched before, the reader's own pick (when the printed name bears it out), then an exact name match. A name that
 * merely looks similar is never chosen: it is offered to the reviewer as a suggestion instead. Getting this wrong
 * would put a bill, and later a payment, against the wrong supplier.
 *
 * Two things are never evidence, however they were read: the business's own name or ABN (the reader now and then takes
 * the "bill to" block for the supplier's), and the heading of the document ("TAX INVOICE") handed back as a name.
 */
import { isValidAbn, normaliseAbn } from "@/lib/abn";
import type { ExtractedInvoice } from "@/lib/extract/types";
import { isDocumentHeading, nameVariants, normaliseName, sameBusinessName, similarity } from "@/lib/text";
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

/**
 * The business the bills are addressed to. It is never its own supplier, so its name and ABN on a document say
 * nothing about who the supplier is. Pass what is known; the name the document itself is addressed to
 * (bill_to_name on the reading) is used as well, with or without this.
 */
export interface OwnBusiness {
  businessName?: string | null;
  businessAbn?: string | null;
}

/**
 * The business the bills are addressed to, from the hosting settings BUSINESS_NAME and BUSINESS_ABN (see
 * .env.example; pass `ctx.env`). Every caller of matchSupplier and aliasFromBill hands this in, so that the business
 * itself is never picked, suggested or remembered as the supplier of its own bills. A setting left empty is null.
 */
export function ownBusinessFrom(env: Record<string, string | undefined>): { businessName: string | null; businessAbn: string | null } {
  return {
    businessName: env.BUSINESS_NAME?.trim() || null,
    businessAbn: env.BUSINESS_ABN?.trim() || null,
  };
}

const MAX_CANDIDATES = 5;
/** Below this a name has too little in common to be worth suggesting. */
const MIN_CANDIDATE_SCORE = 0.2;

/** Every normalised name a Reckon supplier answers to (its list name and its company name). */
function supplierNames(s: ReckonSupplier): string[] {
  return Array.from(new Set([...nameVariants(s.name), ...nameVariants(s.company_name)]));
}

export function matchSupplier(inv: ExtractedInvoice, suppliers: ReckonSupplier[], aliases: SupplierAlias[], own: OwnBusiness = {}): SupplierMatch {
  const active = suppliers.filter((s) => s.is_active);
  const byId = new Map(active.map((s) => [s.list_id, s]));
  const abnOf = (s: ReckonSupplier) => normaliseAbn(s.abn);

  // --- the business itself --------------------------------------------------------------------------------------------
  const buyerNames = [own?.businessName, inv.bill_to_name].filter((n): n is string => typeof n === "string" && n.trim() !== "");
  const buyerKeys = new Set(buyerNames.flatMap((n) => nameVariants(n)));
  const ownAbn = isValidAbn(own?.businessAbn) ? normaliseAbn(own?.businessAbn) : null;
  /** A supplier record that is the business itself (some company files hold one). It is never picked for a bill. */
  const isOwnRecord = (s: ReckonSupplier) => (ownAbn !== null && abnOf(s) === ownAbn) || supplierNames(s).some((n) => buyerKeys.has(n));

  // --- what the document says about the supplier ------------------------------------------------------------------------
  const printedName = typeof inv.supplier_name === "string" ? inv.supplier_name : null;
  const printedVariants = nameVariants(printedName);
  // A name is evidence only when it is somebody's: not the document's heading, and not the name of the business the
  // document is addressed to, which the reader has then taken from the wrong block.
  const nameUsable = printedVariants.length > 0 && !isDocumentHeading(printedName) && !buyerNames.some((b) => sameBusinessName(printedName, b));
  const printedKey = nameUsable ? normaliseName(printedName) : "";

  // An ABN that fails its checksum is a misread, not evidence: it is treated as not printed at all. So is the
  // business's own ABN, whether it is known from settings or from the supplier record that is the business itself.
  let printedAbn = isValidAbn(inv.supplier_abn) ? normaliseAbn(inv.supplier_abn) : null;
  if (printedAbn !== null) {
    const holders = active.filter((s) => abnOf(s) === printedAbn);
    if (printedAbn === ownAbn || (holders.length > 0 && holders.every(isOwnRecord))) printedAbn = null;
  }

  const abnHits = printedAbn ? active.filter((s) => abnOf(s) === printedAbn && !isOwnRecord(s)) : [];
  /** A supplier whose ABN in Reckon is a different one from the ABN printed on the document is never picked automatically. */
  const abnConflict = (s: ReckonSupplier) => printedAbn !== null && abnOf(s) !== null && abnOf(s) !== printedAbn;
  /** When several suppliers share the printed ABN (branches, say), the other evidence may only choose between those. */
  const allowed = (s: ReckonSupplier) => !isOwnRecord(s) && !abnConflict(s) && (abnHits.length < 2 || abnHits.includes(s));

  const aliasTargets = new Set(printedKey ? aliases.filter((a) => a.alias === printedKey).map((a) => a.supplier_list_id) : []);

  /** How well the printed name fits a supplier's names, and nothing else. */
  const nameScore = (s: ReckonSupplier): number => {
    let best = 0;
    for (const a of printedVariants) for (const b of supplierNames(s)) best = Math.max(best, similarity(a, b));
    return best;
  };
  const score = (s: ReckonSupplier): number => {
    if (printedAbn && abnOf(s) === printedAbn) return 1;
    let best = nameScore(s);
    if (aliasTargets.has(s.list_id)) best = Math.max(best, 0.95);
    return Math.round(best * 1000) / 1000;
  };

  // The reader's own pick from the supplier list. Even when it is not good enough to be taken, it is worth showing.
  const readerChoice = typeof inv.supplier_list_id === "string" ? byId.get(inv.supplier_list_id) : undefined;
  const offered = readerChoice && !isOwnRecord(readerChoice) ? readerChoice : null;

  const result = (picked: ReckonSupplier | null, how: SupplierMatch["how"]): SupplierMatch => {
    // (the business's own record is left out of the suggestions as well: offering it invites the very mistake it is kept from)
    const ranked = active
      .filter((s) => !isOwnRecord(s))
      .map((s) => ({ listId: s.list_id, name: s.name, score: score(s) }))
      .filter((c) => (c.score >= MIN_CANDIDATE_SCORE || c.listId === offered?.list_id) && c.listId !== picked?.list_id)
      .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
    const first = picked ? [{ listId: picked.list_id, name: picked.name, score: score(picked) }] : [];
    const all = [...first, ...ranked];
    const candidates = all.slice(0, MAX_CANDIDATES);
    // the reader's pick keeps a place among the suggestions even when five others score higher
    const theirs = offered ? all.find((c) => c.listId === offered.list_id) : undefined;
    if (theirs && !candidates.includes(theirs)) candidates[MAX_CANDIDATES - 1] = theirs;
    return { listId: picked ? picked.list_id : null, how, candidates };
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

  // 3. the reader's own pick from the supplier list. The reader only ever sees the document, so its pick is taken
  //    when the printed name says the same thing and says it of no other supplier: there has to be a printed name, it
  //    has to be this supplier's name (not merely share a word with it), and it must not fit another supplier as well.
  const pick = offered && allowed(offered) ? offered : null;
  if (pick && nameUsable) {
    const agrees = sameBusinessName(printedName, pick.name) || sameBusinessName(printedName, pick.company_name);
    const fit = nameScore(pick);
    const rival = active.some((s) => s !== pick && allowed(s) && nameScore(s) >= fit);
    if (agrees && !rival) return result(pick, "reader");
  }

  // 4. the printed name is exactly the name of one active supplier. When the reader picked a different supplier, the
  //    two disagree and neither is taken: both are among the suggestions for the reviewer to choose from.
  if (nameUsable) {
    const same = active.filter((s) => supplierNames(s).some((n) => printedVariants.includes(n)));
    if (same.length === 1 && allowed(same[0]) && (!pick || pick === same[0])) return result(same[0], "name");
  }

  return result(null, "none");
}
