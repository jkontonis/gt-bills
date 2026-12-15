/**
 * A finished send in words and numbers, for the strip at the top of the inbox (SendStatus) and the message in the
 * corner. Kept apart from the component so that the rule it holds can be tested on its own:
 *
 *   a send is "all done, nothing more to do" only when every bill is in Reckon AND none of them needs checking there.
 *
 * A bill can be created in Reckon and still not be right (Reckon worked the GST out itself and the total differs,
 * say). The server says so in PostResult.check_in_reckon; such a bill is counted apart, named in the list with what
 * to check, and turns the strip red. PostResult.message alone is not the sign: for a bill in Reckon it may be a
 * harmless remark ("this was already in Reckon from an earlier send"). Such a remark is still said (SendSummary.remarks):
 * a person who pressed Send and sees no new bill in Reckon must be told why it was not sent again.
 */
import type { PostResult } from "@/lib/api/types";
import { BILL_STATUS } from "@/lib/status";
import type { SendJob, SentBill } from "./sendStore";

export interface Outcome { bill: SentBill; result: PostResult | null }

/** True for a bill that is in Reckon but has something a person must check there. */
export function toCheckInReckon(result: PostResult | null | undefined): boolean {
  return result?.status === "posted" && typeof result.check_in_reckon === "string" && result.check_in_reckon !== "";
}

/** One bill's outcome in words, from where the server says it ended up. */
export function outcomeWords(result: PostResult | null): string {
  if (!result) return "No answer came back for this one. Check where it is before sending it again";
  switch (result.status) {
    case "posted": return toCheckInReckon(result) ? "In Reckon, but it needs checking there" : BILL_STATUS.posted.label;
    case "posting": return "Reckon is still working on it";
    case "post_unknown": return "Being checked with Reckon";
    case "post_failed": return "Not sent";
    case "approved": return "Not sent yet";
    case "needs_review": return "Not sent: it is back in To check";
    case "discarded": return "Not sent: it has been discarded";
  }
}

/** What the server said about one bill, to follow its outcome: what to check in Reckon comes before any other remark. */
export function outcomeDetail(result: PostResult | null): string | null {
  if (!result) return null;
  return (toCheckInReckon(result) ? result.check_in_reckon : result.message) || null;
}

export interface SendSummary {
  n: number;
  /** In Reckon, the ones that need checking there included. */
  inReckon: number;
  /** In Reckon, but with something a person must check there. */
  needCheck: number;
  stillGoing: number;
  notSent: number;
  /** Every bill a person still has to look at or wait for, in the order it was sent. Empty only when all is well. */
  others: Outcome[];
  /**
   * Bills that are in Reckon with nothing to check there, but with something the server said about them all the same
   * ("this was already in Reckon from an earlier send, so it was not sent again"): said, but not counted as a problem.
   */
  remarks: Outcome[];
  title: string;
  /** The colour of the strip: red when anything was not sent or needs checking in Reckon. */
  kind: "danger" | "info" | "ok";
}

/** A finished send in numbers: how many bills are in Reckon, need checking there, were not sent, or are still with Reckon. */
export function summarise(job: Pick<SendJob, "bills" | "results">): SendSummary {
  const byId = new Map(job.results.map((r) => [r.bill_id, r]));
  const outcomes: Outcome[] = job.bills.map((bill) => ({ bill, result: byId.get(bill.id) ?? null }));
  const n = outcomes.length;
  const inReckon = outcomes.filter((o) => o.result?.status === "posted").length;
  const needCheck = outcomes.filter((o) => toCheckInReckon(o.result)).length;
  const fine = inReckon - needCheck;
  const stillGoing = outcomes.filter((o) => o.result?.status === "posting" || o.result?.status === "post_unknown").length;
  const notSent = n - inReckon - stillGoing;
  const others = outcomes.filter((o) => o.result?.status !== "posted" || toCheckInReckon(o.result));
  const remarks = outcomes.filter((o) => o.result?.status === "posted" && !toCheckInReckon(o.result) && !!o.result.message?.trim());
  let title: string;
  if (n === 1) {
    title = needCheck ? "The bill is in Reckon, but it needs checking there" : inReckon ? "The bill is in Reckon" : notSent ? "The bill was not sent" : "Reckon is still working on the bill";
  } else if (inReckon === n) {
    title = needCheck ? `All ${n} bills are in Reckon, but ${needCheck} ${needCheck === 1 ? "needs" : "need"} checking there` : `All ${n} bills are in Reckon`;
  } else {
    title = [
      fine ? `${fine} in Reckon` : null,
      needCheck ? `${needCheck} in Reckon but to check there` : null,
      notSent ? `${notSent} not sent` : null,
      stillGoing ? `${stillGoing} still with Reckon` : null,
    ].filter(Boolean).join(", ");
  }
  const kind = notSent > 0 || needCheck > 0 ? "danger" : stillGoing > 0 ? "info" : "ok";
  return { n, inReckon, needCheck, stillGoing, notSent, others, remarks, title, kind };
}

/** The message in the corner when a send finishes: the strip's title, and for a single bill what the server said about it. */
export function finishedText(sum: SendSummary): string {
  if (sum.others.length > 0) return `${sum.title}. The details are at the top of the inbox.`;
  if (sum.remarks.length === 0) return `${sum.title}.`;
  if (sum.n === 1) return `${sum.title}. ${sum.remarks[0].result?.message?.trim() ?? ""}`;
  return `${sum.title}. There is a note about ${sum.remarks.length === 1 ? "one of them" : `${sum.remarks.length} of them`} at the top of the inbox.`;
}
