/**
 * A bill that is in Reckon, but not as it should be.
 *
 * Reckon sometimes creates a bill that differs from the one that was sent: it works the GST out itself and the total
 * lands a few cents (or more) away from the supplier's invoice; or the same bill turns out to be there twice; or it
 * went in on an earlier send, before it was changed here. The bill is "posted" all the same, and what is wrong is
 * kept on it as `post_error` (lib/bills/posting recordPosted, lib/bills/reconcile).
 *
 * That note is something a person has to act on in Reckon, so it is never treated as a harmless remark: such a bill
 * is counted and listed under "Sending and problems" in the inbox, marked on the bill's own screen and on the result
 * of the send, and stays that way until someone says it has been dealt with (lib/bills/checked markCheckedInReckon,
 * which clears the note and writes who did it into the bill's history).
 *
 * Nothing here needs the server, so the screens use the same code.
 */
import { formatMoney } from "@/lib/money";
import type { Bill } from "@/lib/types";

/**
 * How the reference the app writes at the front of a bill's Memo in Reckon begins ("GTB-7K2M9QXA"): what a person can
 * look for in Reckon to tell a bill this app sent from one typed in by hand. (The marker itself: lib/bills/mapping.)
 */
export const MARKER_PREFIX = "GTB-";

/** The history entry written when a person marks a bill as checked in Reckon (lib/bills/checked). */
export const CHECKED_IN_RECKON_EVENT = "checked_in_reckon";

/** One sentence for the hover text of a bill's status and its "Check in Reckon" tag, in place of "nothing more to do". */
export const CHECK_IN_RECKON_HINT = "This bill is in Reckon, but something about it needs checking there. Open it to see what, and mark it as checked when it has been dealt with.";

/** What is recorded against a bill that is in Reckon and still has to be checked there; null when there is nothing. */
export function reckonCheckNote(bill: Pick<Bill, "status" | "post_error">): string | null {
  if (bill.status !== "posted") return null;
  return typeof bill.post_error === "string" && bill.post_error !== "" ? bill.post_error : null;
}

/** True for a bill that is in Reckon with something against it that nobody has marked as dealt with yet. */
export function needsCheckInReckon(bill: Pick<Bill, "status" | "post_error">): boolean {
  return reckonCheckNote(bill) !== null;
}

export interface TotalsApart {
  /** The bill's own total: what the supplier's document says. */
  ours: number;
  /** The total Reckon recorded for it. */
  reckons: number;
  /** Reckon's total less the bill's: more than zero when Reckon has it for more. */
  over: number;
}

/**
 * The two totals of a bill that is in Reckon for a different amount, or null when they agree (or one is not known).
 * This comes from the figures themselves, not from the note, so it still says so after the note has been cleared.
 */
export function totalsApart(bill: Pick<Bill, "status" | "total_cents" | "reckon_total_cents">): TotalsApart | null {
  if (bill.status !== "posted") return null;
  const ours = bill.total_cents;
  const reckons = bill.reckon_total_cents;
  if (typeof ours !== "number" || typeof reckons !== "number" || ours === reckons) return null;
  return { ours, reckons, over: reckons - ours };
}

/** How far apart, as people say it: "1 cent more than", "$2.50 less than". */
export function apartWords(apart: TotalsApart): string {
  const by = Math.abs(apart.over);
  const amount = by < 100 ? `${by} ${by === 1 ? "cent" : "cents"}` : formatMoney(by);
  return `${amount} ${apart.over > 0 ? "more than" : "less than"}`;
}

const docWord = (bill: Pick<Bill, "doc_type">) => (bill.doc_type === "credit" ? "credit note" : "bill");

/** One sentence with both totals: "Reckon has this bill for $110.01, 1 cent more than the bill here ($110.00)." */
export function totalsApartSentence(bill: Pick<Bill, "doc_type">, apart: TotalsApart): string {
  return `Reckon has this ${docWord(bill)} for ${formatMoney(apart.reckons)}, ${apartWords(apart)} the ${docWord(bill)} here (${formatMoney(apart.ours)}).`;
}

/**
 * What to do in Reckon about a bill that is there for a different total, one step to a sentence. `supplier` is the
 * supplier's name in Reckon when it is known.
 */
export function reckonFixSteps(bill: Pick<Bill, "doc_type" | "ref_number">, apart: TotalsApart, supplier: string | null): string[] {
  const doc = docWord(bill);
  const where = [supplier ? `supplier ${supplier}` : null, bill.ref_number?.trim() ? `Ref No. ${bill.ref_number.trim()}` : null].filter(Boolean).join(", ");
  return [
    `Open this ${doc} in Reckon${where ? ` (${where})` : ""}.`,
    `Compare the GST on each line there with the lines shown here. Reckon has worked the GST out for itself on at least one of them.`,
    `Correct the GST in Reckon so that the total there is ${formatMoney(apart.ours)}, the same as the supplier's document. Do not change the ${doc} here: this one matches the document.`,
    `When Reckon shows ${formatMoney(apart.ours)}, come back and press Checked in Reckon.`,
  ];
}

/** What it means if nobody fixes it, in one sentence. */
export function totalsApartConsequence(bill: Pick<Bill, "doc_type">, apart: TotalsApart): string {
  const by = Math.abs(apart.over);
  const amount = by < 100 ? `${by} ${by === 1 ? "cent" : "cents"}` : formatMoney(by);
  return bill.doc_type === "credit"
    ? `Until it is corrected, the credit in Reckon and the GST on it are out by ${amount}.`
    : `Until it is corrected, Reckon shows ${amount} ${apart.over > 0 ? "more" : "less"} owing to the supplier than their document asks for, and the GST claimed is out by the same amount.`;
}
