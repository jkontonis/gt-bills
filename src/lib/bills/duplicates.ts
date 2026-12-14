/**
 * Which other bills a bill is held against when the app looks for "this same document entered before".
 *
 * Two questions are put to the database and the answers joined:
 *
 *   1. every bill of the supplier with the very same Ref No., however old (an invoice entered two years ago and
 *      entered again today is still the same invoice);
 *   2. the supplier's recent bills whatever their number, so that lib/bills/validate can also notice the same
 *      invoice under a Ref No. that was shortened by hand or punctuated differently ("INV 00123" and "INV-00123",
 *      or the last 20 characters of a long number). The exact-match question cannot see those.
 *
 * "Recent" is the 400 days up to today, counted from the bill's own invoice date when that is earlier, so a late
 * invoice is still held against the bills around its own date. A year and a bit covers an annual invoice coming
 * round again. Discarded bills are never counted. The supplier's 500 newest are looked at, which is more than a
 * supplier who invoices every day builds up in the period.
 *
 * Both the checks a reviewer sees (lib/bills/service) and the last look before a bill is sent (lib/bills/posting)
 * ask through here, so they cannot disagree about what counts.
 */
import type { Ctx } from "@/lib/app/ctx";
import { addDays, isIsoDate, melbourneToday } from "@/lib/dates";
import type { Bill, BillLine } from "@/lib/types";
import { CHECKED_IN_RECKON_EVENT, totalMismatchMessage } from "./inReckon";
import { reckonLandingCandidates, type ReckonLandings } from "./validate";

/** How far back, by invoice date, another bill of the supplier is still looked at. */
export const DUPLICATE_WINDOW_DAYS = 400;
/** The most recent bills of one supplier that are looked through. */
export const DUPLICATE_SEARCH_LIMIT = 500;

type Asked = Pick<Bill, "id" | "supplier_list_id" | "ref_number" | "invoice_date">;

/** The day the window opens for this bill: 400 days before its invoice date, or before today when that is earlier. */
export function duplicateWindowStart(bill: Pick<Bill, "invoice_date">, today: string): string {
  const dated = isIsoDate(bill.invoice_date) && bill.invoice_date < today ? bill.invoice_date : today;
  return addDays(dated, -DUPLICATE_WINDOW_DAYS);
}

/**
 * The other bills to hand to validateBill as `duplicates`: same supplier, not discarded, never the bill itself.
 * Same-Ref-No. bills first, then the recent ones, each newest first. Empty for a bill with no supplier.
 */
export async function billsToCheckAgainst(ctx: Ctx, bill: Asked): Promise<Bill[]> {
  const supplierListId = bill.supplier_list_id;
  if (!supplierListId) return [];
  const since = duplicateWindowStart(bill, melbourneToday(ctx.now()));
  const [sameRef, recent] = await Promise.all([
    bill.ref_number?.trim() ? ctx.repo.findBillsBySupplierRef(supplierListId, bill.ref_number, bill.id) : Promise.resolve([] as Bill[]),
    ctx.repo.listSupplierBillsSince(supplierListId, since, { excludeBillId: bill.id, limit: DUPLICATE_SEARCH_LIMIT }),
  ]);
  const seen = new Set(sameRef.map((b) => b.id));
  return [...sameRef, ...recent.filter((b) => !seen.has(b.id))];
}

/** The most of the supplier's bills in Reckon for another total that are looked up, of each kind. */
const MOST_LANDINGS_LOOKED_UP = 20;

/**
 * What lib/bills/validate needs to know about the supplier's bills among `others` that went into Reckon for a total
 * other than their own, to tell a difference the supplier's own tax code could have made from one with another cause
 * (ValidateContext.landings): the lines of each, and when a person marked one "Checked in Reckon" on the note that
 * Reckon had worked the GST out itself. Nothing is looked up when no such bill still has that note open, which is the
 * usual case. Only for the checks a reviewer sees: the last look before a send needs none of it.
 */
export async function reckonLandings(ctx: Ctx, bill: Pick<Bill, "id" | "supplier_list_id">, others: readonly Bill[]): Promise<ReckonLandings> {
  const lines = new Map<string, readonly BillLine[]>();
  const checkedAt = new Map<string, string>();
  const { open, checked } = reckonLandingCandidates(bill, others);
  if (open.length === 0) return { lines, checkedAt };
  const toCheck = checked.slice(0, MOST_LANDINGS_LOOKED_UP);
  await Promise.all([
    ...[...open.slice(0, MOST_LANDINGS_LOOKED_UP), ...toCheck].map(async (b) => {
      const full = await ctx.repo.getBill(b.id);
      if (full) lines.set(b.id, full.lines);
    }),
    ...toCheck.map(async (b) => {
      const note = totalMismatchMessage(b, b.reckon_total_cents ?? 0);
      if (note === null) return;
      const marked = (await ctx.repo.listEvents(b.id)).filter((e) => e.type === CHECKED_IN_RECKON_EVENT && typeof e.detail === "string" && e.detail.includes(note));
      const at = marked.map((e) => e.created_at).sort().pop();
      if (at) checkedAt.set(b.id, at);
    }),
  ]);
  return { lines, checkedAt };
}
