/**
 * A bill that is in Reckon but still needs checking there (M-2), as the screens are told about it: the pure helpers
 * the inbox, the bill's own screen and the result of a send are drawn from. The rule they hold between them is that
 * such a bill is never reported as "all done": not by the send, not by the tab's count, not by the row.
 */
import { describe, expect, it } from "vitest";
import { billNote } from "@/components/inbox/format";
import { finishedText, outcomeDetail, outcomeWords, summarise, toCheckInReckon } from "@/components/inbox/sendSummary";
import type { SentBill } from "@/components/inbox/sendStore";
import { INBOX_TABS, inboxTab, inboxTabCount, inboxTabNeedsAttention, toInboxBill, type InboxBill } from "@/components/inbox/tabs";
import type { PostResult } from "@/lib/api/types";
import {
  apartWords,
  CHECK_IN_RECKON_HINT,
  checkItems,
  earlierSendNote,
  heldTwiceMessage,
  needsCheckInReckon,
  reckonCheckNote,
  reckonCheckView,
  reckonFixSteps,
  totalsApart,
  totalsApartConsequence,
  totalsApartSentence,
} from "@/lib/bills/inReckon";
import { totalMismatchMessage } from "@/lib/bills/posting";
import type { BillListItem } from "@/lib/types";
import { bill as makeBill } from "../bills/helpers";

const DIFFERS = totalMismatchMessage({ doc_type: "bill", total_cents: 11001 }, 11000)!;
const HARMLESS = "This was already in Reckon from an earlier send, so it was not sent again.";

const sent = (n: number): SentBill => ({ id: `bill-${n}`, supplier: `Supplier ${n}`, ref: `INV-${n}`, total_cents: 11000, doc_type: "bill" });
const result = (n: number, over: Partial<PostResult> = {}): PostResult => ({ bill_id: `bill-${n}`, status: "posted", message: null, check_in_reckon: null, ...over });
const job = (results: PostResult[]) => ({ bills: results.map((_, i) => sent(i + 1)), results });

const listed = (over: Partial<BillListItem> = {}): BillListItem => ({
  ...makeBill({ status: "posted", posted_at: "2026-12-10T01:00:00Z", reckon_txn_id: "T-1", total_cents: 11001, reckon_total_cents: 11000, post_error: DIFFERS }),
  supplier_name: "Bass Coast Energy",
  document_file_name: "bass-coast.pdf",
  ...over,
});
const inbox = (over: Partial<BillListItem> = {}): InboxBill => toInboxBill(listed(over));

// ---------------------------------------------------------------------------------------------------------------------
describe("what is recorded against a bill in Reckon", () => {
  it("counts only for a bill that is in Reckon, and only when something is written there", () => {
    expect(reckonCheckNote({ status: "posted", post_error: DIFFERS })).toBe(DIFFERS);
    expect(needsCheckInReckon({ status: "posted", post_error: DIFFERS })).toBe(true);
    expect(reckonCheckNote({ status: "posted", post_error: null })).toBeNull();
    expect(reckonCheckNote({ status: "posted", post_error: "" })).toBeNull();
    // the reason a bill was not sent is a different thing: it is not in Reckon at all
    for (const status of ["post_failed", "post_unknown", "posting", "approved", "needs_review", "discarded"] as const) {
      expect(needsCheckInReckon({ status, post_error: "Reckon would not create this bill." })).toBe(false);
    }
  });

  it("gives the two totals from the figures themselves, so they still show after the note is cleared", () => {
    expect(totalsApart({ status: "posted", total_cents: 11001, reckon_total_cents: 11000 })).toEqual({ ours: 11001, reckons: 11000, over: -1 });
    expect(totalsApart({ status: "posted", total_cents: 11000, reckon_total_cents: 11250 })).toEqual({ ours: 11000, reckons: 11250, over: 250 });
    expect(totalsApart({ status: "posted", total_cents: 11000, reckon_total_cents: 11000 })).toBeNull();
    expect(totalsApart({ status: "posted", total_cents: 11000, reckon_total_cents: null })).toBeNull();
    expect(totalsApart({ status: "posted", total_cents: null, reckon_total_cents: 11000 })).toBeNull();
    expect(totalsApart({ status: "post_failed", total_cents: 11001, reckon_total_cents: 11000 })).toBeNull();
  });

  it("says how far apart in the words people use, and never 'a cent or so'", () => {
    expect(apartWords({ ours: 11001, reckons: 11000, over: -1 })).toBe("1 cent less than");
    expect(apartWords({ ours: 11000, reckons: 11007, over: 7 })).toBe("7 cents more than");
    expect(apartWords({ ours: 11000, reckons: 11250, over: 250 })).toBe("$2.50 more than");
    expect(totalsApartSentence({ doc_type: "bill" }, { ours: 11001, reckons: 11000, over: -1 })).toBe("Reckon has this bill for $110.00, 1 cent less than the bill here ($110.01).");
    expect(totalsApartSentence({ doc_type: "credit" }, { ours: 5000, reckons: 5250, over: 250 })).toBe("Reckon has this credit note for $52.50, $2.50 more than the credit note here ($50.00).");
    expect(totalsApartConsequence({ doc_type: "bill" }, { ours: 11000, reckons: 11250, over: 250 })).toMatch(/Reckon shows \$2\.50 more owing to the supplier than their document asks for/);
    expect(totalsApartConsequence({ doc_type: "bill" }, { ours: 11001, reckons: 11000, over: -1 })).toMatch(/Reckon shows 1 cent less owing/);
    expect(totalsApartConsequence({ doc_type: "credit" }, { ours: 5000, reckons: 5250, over: 250 })).toMatch(/the credit in Reckon and the GST on it are out by \$2\.50/);
  });

  it("gives plain steps for Reckon: which bill, what to compare, the total to end on, and to come back and say so", () => {
    const steps = reckonFixSteps({ doc_type: "bill", ref_number: " INV-7781 " }, { ours: 11001, reckons: 11000, over: -1 }, "Bass Coast Energy");
    expect(steps).toHaveLength(4);
    expect(steps[0]).toBe("Open this bill in Reckon (supplier Bass Coast Energy, Ref No. INV-7781).");
    expect(steps[1]).toMatch(/Compare the GST on each line/);
    expect(steps[2]).toMatch(/so that the total there is \$110\.01, the same as the supplier's document/);
    expect(steps[2]).toMatch(/Do not change the bill here/);
    expect(steps[3]).toMatch(/press Checked in Reckon/);
    for (const step of steps) expect(step).toMatch(/^[A-Z].*\.$/);
    // without a supplier or a Ref No. it still reads as a sentence
    expect(reckonFixSteps({ doc_type: "credit", ref_number: null }, { ours: 5000, reckons: 5250, over: 250 }, null)[0]).toBe("Open this credit note in Reckon.");
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("how a finished send is reported", () => {
  it("is all clear only when every bill is in Reckon and none needs checking there", () => {
    const fine = summarise(job([result(1), result(2)]));
    expect(fine).toMatchObject({ n: 2, inReckon: 2, needCheck: 0, notSent: 0, stillGoing: 0, kind: "ok", title: "All 2 bills are in Reckon" });
    expect(fine.others).toEqual([]);
    expect(summarise(job([result(1)]))).toMatchObject({ kind: "ok", title: "The bill is in Reckon", others: [] });
  });

  it("turns red and names the bill when one that is in Reckon needs checking there", () => {
    const one = summarise(job([result(1, { message: DIFFERS, check_in_reckon: DIFFERS })]));
    expect(one).toMatchObject({ n: 1, inReckon: 1, needCheck: 1, kind: "danger", title: "The bill is in Reckon, but it needs checking there" });
    expect(one.others.map((o) => o.bill.id)).toEqual(["bill-1"]);

    const some = summarise(job([result(1), result(2, { message: DIFFERS, check_in_reckon: DIFFERS }), result(3)]));
    expect(some).toMatchObject({ n: 3, inReckon: 3, needCheck: 1, kind: "danger", title: "All 3 bills are in Reckon, but 1 needs checking there" });
    expect(some.others.map((o) => o.bill.id)).toEqual(["bill-2"]);
    expect(summarise(job([result(1, { check_in_reckon: DIFFERS }), result(2, { check_in_reckon: DIFFERS })])).title).toBe("All 2 bills are in Reckon, but 2 need checking there");
  });

  it("counts a bill to check apart from the ones that went in cleanly and the ones that were not sent", () => {
    const mixed = summarise(job([
      result(1),
      result(2, { message: DIFFERS, check_in_reckon: DIFFERS }),
      result(3, { status: "post_failed", message: "Reckon would not create this bill." }),
      result(4, { status: "posting", message: "Reckon is still working on it." }),
    ]));
    expect(mixed).toMatchObject({ n: 4, inReckon: 2, needCheck: 1, notSent: 1, stillGoing: 1, kind: "danger" });
    expect(mixed.title).toBe("1 in Reckon, 1 in Reckon but to check there, 1 not sent, 1 still with Reckon");
    expect(mixed.others.map((o) => o.bill.id)).toEqual(["bill-2", "bill-3", "bill-4"]);
  });

  it("does not take a harmless remark on a posted bill for something to check: only the server's own field decides", () => {
    const harmless = result(1, { message: HARMLESS });
    expect(toCheckInReckon(harmless)).toBe(false);
    expect(outcomeWords(harmless)).toBe("In Reckon");
    expect(summarise(job([harmless]))).toMatchObject({ needCheck: 0, kind: "ok", title: "The bill is in Reckon", others: [] });
    // and the other way about: the field counts even if the message were missing
    const flagged = result(1, { message: null, check_in_reckon: DIFFERS });
    expect(toCheckInReckon(flagged)).toBe(true);
    expect(summarise(job([flagged])).kind).toBe("danger");
    // a field on a bill that is not in Reckon means nothing
    expect(toCheckInReckon(result(1, { status: "post_failed", check_in_reckon: DIFFERS }))).toBe(false);
    expect(toCheckInReckon(result(1, { check_in_reckon: "" }))).toBe(false);
    expect(toCheckInReckon(null)).toBe(false);
  });

  it("still says a harmless remark on a bill in Reckon, so a person who sent it again is told why it was not sent again", () => {
    const harmless = result(1, { message: HARMLESS });
    const one = summarise(job([harmless]));
    expect(one.remarks.map((o) => o.bill.id)).toEqual(["bill-1"]);
    expect(finishedText(one)).toBe(`The bill is in Reckon. ${HARMLESS}`);
    // among others: counted with neither the problems nor the all-clear, and named
    const some = summarise(job([result(1), result(2, { message: HARMLESS }), result(3, { message: "  " })]));
    expect(some).toMatchObject({ kind: "ok", others: [], title: "All 3 bills are in Reckon" });
    expect(some.remarks.map((o) => o.bill.id)).toEqual(["bill-2"]);
    expect(finishedText(some)).toBe("All 3 bills are in Reckon. There is a note about one of them at the top of the inbox.");
    // a bill to check is a problem, not a remark, and the remark rule does not hide it
    const flagged = summarise(job([result(1, { message: HARMLESS, check_in_reckon: DIFFERS })]));
    expect(flagged.remarks).toEqual([]);
    expect(finishedText(flagged)).toBe("The bill is in Reckon, but it needs checking there. The details are at the top of the inbox.");
    expect(finishedText(summarise(job([result(1)])))).toBe("The bill is in Reckon.");
  });

  it("words each bill's outcome, with what to check before any other remark", () => {
    const flagged = result(1, { message: `${HARMLESS} ${DIFFERS}`, check_in_reckon: DIFFERS });
    expect(outcomeWords(flagged)).toBe("In Reckon, but it needs checking there");
    expect(outcomeDetail(flagged)).toBe(DIFFERS);
    expect(outcomeDetail(result(1, { message: HARMLESS }))).toBe(HARMLESS);
    expect(outcomeDetail(result(1))).toBeNull();
    expect(outcomeDetail(null)).toBeNull();
    expect(outcomeWords(result(1, { status: "post_failed", message: "No." }))).toBe("Not sent");
    expect(outcomeWords(null)).toMatch(/No answer came back/);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("the inbox", () => {
  const problems = inboxTab("problems");
  const done = inboxTab("done");

  it("counts bills to check in Reckon on Sending and problems, on top of the counts by status", () => {
    const counts = { post_failed: 2, post_unknown: 1, posting: 1, posted: 40 };
    expect(inboxTabCount(counts, problems)).toBe(4);
    expect(inboxTabCount(counts, problems, 3)).toBe(7);
    expect(inboxTabCount({ posted: 40 }, problems, 1)).toBe(1); // nothing failed, yet the tab is not empty
    expect(inboxTabCount(null, problems, 2)).toBe(2);
    // every other tab keeps its own count
    for (const tab of INBOX_TABS.filter((t) => t.id !== "problems")) expect(inboxTabCount(counts, tab, 3)).toBe(tab.id === "done" ? 40 : 0);
    // nonsense is not added
    expect(inboxTabCount(counts, problems, -5)).toBe(4);
    expect(inboxTabCount(counts, problems, Number.NaN)).toBe(4);
  });

  it("marks Sending and problems as needing attention while a bill is waiting to be checked in Reckon", () => {
    expect(inboxTabNeedsAttention({ posted: 40 }, problems, 0)).toBe(false);
    expect(inboxTabNeedsAttention({ posted: 40 }, problems, 1)).toBe(true);
    expect(inboxTabNeedsAttention({ post_failed: 1 }, problems, 0)).toBe(true);
    expect(inboxTabNeedsAttention({ posting: 1, post_unknown: 1 }, problems)).toBe(false);
    expect(inboxTabNeedsAttention({ posted: 40 }, done, 5)).toBe(false);
  });

  it("sends Reckon's total and the note to the browser with each bill, and not the AI's reading", () => {
    const row = inbox();
    expect(row).toMatchObject({ status: "posted", total_cents: 11001, reckon_total_cents: 11000, post_error: DIFFERS, supplier_name: "Bass Coast Energy" });
    expect(needsCheckInReckon(row)).toBe(true);
    expect(totalsApart(row)).toEqual({ ours: 11001, reckons: 11000, over: -1 });
    expect(Object.keys(row)).not.toContain("extraction");
  });

  it("says what to check under the bill's status, wherever the bill is listed", () => {
    const row = inbox();
    expect(billNote("problems", row)).toEqual({ text: DIFFERS, tone: "danger" });
    const underDone = billNote("done", row);
    expect(underDone?.tone).toBe("danger");
    expect(underDone?.text).toMatch(/^Sent \d.*\. This bill is in Reckon, but the totals differ/);
    // a bill that went in cleanly, or has been marked as checked, reads as before
    const clean = inbox({ post_error: null });
    expect(billNote("done", clean)).toMatchObject({ tone: "quiet", text: expect.stringMatching(/^Sent \d/) });
    expect(billNote("problems", clean)).toBeNull();
    // a bill that was not sent still gives its own reason
    expect(billNote("problems", inbox({ status: "post_failed", post_error: "Reckon would not create this bill." }))).toEqual({ text: "Reckon would not create this bill.", tone: "danger" });
  });

  it("has hover words for such a bill that do not say there is nothing more to do", () => {
    expect(CHECK_IN_RECKON_HINT).toMatch(/needs checking there/);
    expect(CHECK_IN_RECKON_HINT).not.toMatch(/nothing more to do/i);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Repair of R2: the notice on a bill's own screen gives the steps for correcting the GST only when that is the one
// thing recorded. A note about an earlier send, or about a second copy in Reckon, is shown in full, each on its own,
// with the two totals as plain facts and no GST steps, whether or not the totals differ too.
describe("the notice on the bill's screen when more than Reckon's GST is recorded", () => {
  const posted = (over: Partial<Parameters<typeof makeBill>[0]> = {}) =>
    makeBill({ status: "posted", posted_at: "2026-12-10T01:00:00Z", reckon_txn_id: "T-1", doc_type: "bill", ref_number: "INV-1001-B", ...over });
  const EARLIER = earlierSendNote(
    { doc_type: "bill", supplier_list_id: "V-1", ref_number: "INV-1001-B", total_cents: 13200 },
    { supplierName: "Mallee Transport & Logistics", supplierListId: "V-1", refNumber: "INV-1001", docType: "bill", totalCents: 11000, changedSince: true },
    "Mallee Transport & Logistics",
  )!;
  const TWICE = heldTwiceMessage({ doc_type: "bill", ref_number: "INV-1001-B" });

  it("Reckon's own GST sum, and nothing else: the two totals, what it means, and the steps", () => {
    const view = reckonCheckView(posted({ total_cents: 11001, reckon_total_cents: 11000, post_error: DIFFERS }), "Bass Coast Energy")!;
    expect(view.title).toBe("In Reckon, but for a different total");
    expect(view.items).toEqual([{ kind: "totals", text: DIFFERS }]);
    expect(view.gst?.steps).toHaveLength(4);
    expect(view.gst?.consequence).toMatch(/1 cent less owing/);
  });

  it("an earlier send and a different total: the note in full, the totals as they are, and no steps about the GST", () => {
    expect(EARLIER).toContain("Reckon has it for $110.00, and this bill is now for $132.00.");
    const view = reckonCheckView(posted({ total_cents: 13200, reckon_total_cents: 11000, post_error: EARLIER }), "Mallee Transport & Logistics")!;
    expect(view.title).toBe("In Reckon, but it needs checking there");
    expect(view.items).toEqual([{ kind: "earlier_send", text: EARLIER }]);
    expect(view.apart).toEqual({ ours: 13200, reckons: 11000, over: -2200 });
    expect(view.gst).toBeNull();
  });

  it("a different total and a second copy in Reckon: both, each on its own, and no steps about the GST", () => {
    const view = reckonCheckView(posted({ total_cents: 11001, reckon_total_cents: 11000, post_error: `${DIFFERS} ${TWICE}` }), null)!;
    expect(view.items).toEqual([
      { kind: "totals", text: DIFFERS },
      { kind: "held_twice", text: TWICE },
    ]);
    expect(view.gst).toBeNull();
    expect(view.apart).not.toBeNull();
  });

  it("an earlier send and a second copy in Reckon: both, each on its own", () => {
    const view = reckonCheckView(posted({ total_cents: 13200, reckon_total_cents: 11000, post_error: `${EARLIER} ${TWICE}` }), null)!;
    expect(view.items.map((i) => i.kind)).toEqual(["earlier_send", "held_twice"]);
    expect(view.gst).toBeNull();
  });

  it("a second copy alone, with the totals the same: just that", () => {
    const view = reckonCheckView(posted({ total_cents: 11000, reckon_total_cents: 11000, post_error: TWICE }), null)!;
    expect(view.items).toEqual([{ kind: "held_twice", text: TWICE }]);
    expect(view.apart).toBeNull();
    expect(view.gst).toBeNull();
  });

  it("a note in other words (from an older version, say) with the totals apart: shown as it is, with no steps about the GST", () => {
    const view = reckonCheckView(posted({ total_cents: 13200, reckon_total_cents: 11000, post_error: HARMLESS }), null)!;
    expect(view.items).toEqual([{ kind: "other", text: HARMLESS }]);
    expect(view.gst).toBeNull();
  });

  it("nothing recorded: no notice", () => {
    expect(reckonCheckView(posted({ total_cents: 11001, reckon_total_cents: 11000, post_error: null }), null)).toBeNull();
    expect(checkItems(posted({ post_error: DIFFERS, status: "post_failed" }))).toEqual([]);
  });
});
