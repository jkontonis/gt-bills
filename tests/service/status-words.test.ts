/**
 * What staff are told after "Check with Reckon again" (the inbox) and "Mark as not sent" (the bill's own page). Both
 * screens take the words from afterRecheck() in lib/status, from where the bill stands once Reckon has answered.
 * The answer must never suggest sending again while the app still cannot rule out that Reckon has the bill.
 */
import { describe, expect, it } from "vitest";
import { withReckonNote } from "@/components/inbox/format";
import { needsAdmin, needsAdminMessage, notSentQuestion } from "@/lib/bills/inReckon";
import { needsAdminMessage as needsAdminMessageFromReconcile } from "@/lib/bills/reconcile";
import { afterRecheck, BILL_STATUS, BILL_STATUS_ORDER, IN_FLIGHT_STATUSES } from "@/lib/status";
import type { BillStatus } from "@/lib/types";

const sentence = (text: string) => /^[A-Z][\s\S]*\.$/.test(text) && !/\b(undefined|null|NaN|post_|status)\b/.test(text);

describe("afterRecheck", () => {
  it("says the bill is in Reckon and that nothing was sent again", () => {
    for (const giveUp of [false, true]) {
      const said = afterRecheck("posted", giveUp);
      expect(said.kind).toBe("ok");
      expect(said.text).toMatch(/In Reckon/);
      expect(said.text).toMatch(/Nothing was sent again/);
    }
  });

  it("says a bill Reckon does not have is not sent, and how to send it: Send again, as it is still approved", () => {
    expect(afterRecheck("post_failed")).toEqual({ kind: "info", text: "Reckon does not have this bill, so it is marked as not sent. It is safe to send it again from Sending and problems." });
    expect(afterRecheck("post_failed", true)).toEqual({ kind: "ok", text: "Marked as not sent. It is safe to send it again from Sending and problems." });
    // not "approve it again": the bill is still approved, and Send again sends it as it stands
    for (const giveUp of [false, true]) expect(afterRecheck("post_failed", giveUp).text).not.toMatch(/approve/i);
  });

  it("never suggests sending again while the bill is still with Reckon", () => {
    for (const status of IN_FLIGHT_STATUSES) {
      for (const giveUp of [false, true]) {
        const said = afterRecheck(status, giveUp);
        expect(said.kind).toBe("info");
        expect(said.text).not.toMatch(/approve it again|send it again|safe to send/i);
      }
      expect(afterRecheck(status).text).toMatch(/will not send it twice/);
      // an admin who asked for "not sent" and did not get it is told so, and told what to do
      expect(afterRecheck(status, true).text).toMatch(/was not marked as not sent\. Try again in a few minutes\./);
    }
  });

  it("has a plain sentence for every status a bill can be in by the time the answer arrives", () => {
    for (const status of BILL_STATUS_ORDER) {
      for (const giveUp of [false, true]) {
        const said = afterRecheck(status, giveUp);
        expect(["ok", "info"]).toContain(said.kind);
        expect(sentence(said.text), `${status}: ${said.text}`).toBe(true);
      }
    }
    // a bill somebody else has moved on in the meantime: no claim about Reckon is made
    for (const status of ["needs_review", "approved", "discarded"] as BillStatus[]) expect(afterRecheck(status).text).toMatch(/has moved on since this page was opened/);
  });

  it("is the only place the unconfirmed status is explained as never sending twice", () => {
    expect(BILL_STATUS.post_unknown.label).toBe("Checking with Reckon");
    expect(BILL_STATUS.post_unknown.explanation).toMatch(/will not send it twice/);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Repair of X-3: a bill Reckon keeps refusing to look up. The admin's question says what pressing does (it looks by
// Ref No. alone and settles it either way), and the inbox does not say there is nothing to do.
describe("a bill Reckon keeps refusing to look up", () => {
  const waiting = { status: "post_unknown" as const, doc_type: "bill" as const, ref_number: "INV-77" };
  const stuck = { ...waiting, post_error: needsAdminMessage(waiting) };
  const ordinary = { ...waiting, post_error: "Reckon has not confirmed this bill yet. The app keeps checking and will not send it twice." };

  it("is told apart by its reason, and only while it is waiting on Reckon", () => {
    expect(needsAdmin(stuck)).toBe(true);
    expect(needsAdmin(ordinary)).toBe(false);
    expect(needsAdmin({ ...stuck, status: "post_failed" })).toBe(false);
    expect(needsAdmin({ ...stuck, post_error: null })).toBe(false);
    // the reconcile module gives the same sentence it always did
    expect(needsAdminMessageFromReconcile(waiting)).toBe(stuck.post_error);
  });

  it("asks the admin only to say they have looked, and the button says what it does", () => {
    const q = notSentQuestion(stuck);
    expect(q.cannotLookUp).toBe(true);
    expect(q.title).toBe("Settle this bill by its Ref No.?");
    expect(q.tick).toBe("I have looked in Reckon");
    expect(q.confirmLabel).toBe("Look by Ref No. and settle it");
    expect(q.outcomes[0]).toMatch(/marked In Reckon, and nothing is sent again/);
    expect(q.outcomes[1]).toMatch(/^Not found: the bill is marked Not sent\. .*choose the supplier again/);
    for (const line of [q.title, q.tick, ...q.outcomes]) expect(line).not.toMatch(/\b(post_|status|undefined|null)\b/);
    expect(notSentQuestion({ ...stuck, doc_type: "credit" }).title).toBe("Settle this credit note by its Ref No.?");
  });

  it("keeps the usual question for any other unconfirmed bill", () => {
    const q = notSentQuestion(ordinary);
    expect(q.cannotLookUp).toBe(false);
    expect(q.title).toBe("Mark this bill as not sent?");
    expect(q.tick).toBe("I have looked in Reckon and this bill is not there");
    expect(q.confirmLabel).toBe("Mark as not sent");
  });

  it("the inbox note says an admin is needed, not that there is nothing to do", () => {
    const one = withReckonNote([stuck, ordinary]);
    expect(one.adminNeeded).toBe(1);
    expect(one.text).not.toMatch(/nothing you need to do/);
    expect(one.text).toMatch(/1 bill needs an admin/);
    expect(one.text).toMatch(/An admin should open it and use Mark as not sent\.$/);
    const two = withReckonNote([stuck, stuck, { status: "posting", post_error: null }]);
    expect(two.text).toMatch(/2 bills need an admin: .* cannot settle them by itself\. An admin should open each one/);
    const none = withReckonNote([ordinary, { status: "posting", post_error: null }]);
    expect(none.adminNeeded).toBe(0);
    expect(none.text).toMatch(/there is nothing you need to do/);
  });
});
