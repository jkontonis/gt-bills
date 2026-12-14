/**
 * What staff are told after "Check with Reckon again" (the inbox) and "Mark as not sent" (the bill's own page). Both
 * screens take the words from afterRecheck() in lib/status, from where the bill stands once Reckon has answered.
 * The answer must never suggest sending again while the app still cannot rule out that Reckon has the bill.
 */
import { describe, expect, it } from "vitest";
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

  it("says a bill Reckon does not have is not sent, and how to send it", () => {
    expect(afterRecheck("post_failed")).toEqual({ kind: "info", text: "Reckon does not have this bill, so it is marked as not sent. Check it over, then approve it again to send it." });
    expect(afterRecheck("post_failed", true)).toEqual({ kind: "ok", text: "Marked as not sent. Check it over, then approve it again to send it." });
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
