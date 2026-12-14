/**
 * The review screen's side of the tick rules (components/review/editorModel), held against what the server really
 * answers. The screen has no say in what is approved or sent, but it must not mislead the person in front of it:
 *
 *   * a tick is for one warning exactly as it is shown, so two warnings of a kind each need their own;
 *   * a tick whose warning has changed is not sent, is shown un-ticked, and the person is told why they are asked again;
 *   * the warning "Reckon already has a bill with this Ref No." comes with what Reckon has, and only when the list
 *     kept on the bill is the one the warning is about;
 *   * a change that puts a bill Reckon did not take back in the list to be checked is said in plain words.
 *
 * The real code, the in-memory Repo, and the mock of Reckon with the fake company file behind it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { afterSaveWords, heldInReckon, lapsedTickCodes, ticksThatStand, ticksToSend, warningsAskedAgain, warningsToConfirm, wentBackToBeChecked } from "@/components/review/editorModel";
import { postBills } from "@/lib/bills/posting";
import { approveBill, billAnswer, NotApprovable, saveBillEdits } from "@/lib/bills/service";
import { tickKey, warningKey } from "@/lib/bills/ticks";
import type { BillStatus, Issue } from "@/lib/types";
import { approveAgain, approvedBill, closeWorlds, enterInReckon, fresh, inReckon, IRONBARK, MALLEE, vendorId, world, type World } from "./helpers";

afterEach(async () => {
  vi.restoreAllMocks();
  await closeWorlds();
});

const abnOf = (w: World, supplier: string) => w.company.vendors.find((v) => v.name === supplier)!.abn;
const toCheck = (w: World, over: Parameters<typeof approvedBill>[1] = {}) =>
  approvedBill(w, { status: "needs_review", approved_by: null, approved_at: null, approved_version: null, supplier_abn_printed: abnOf(w, MALLEE), ...over });
const warningsOf = (issues: Issue[]) => issues.filter((i) => i.level === "warning");

/** A warning as the server would hand it over, with its key worked out the way the server does. */
function warning(code: string, message: string, facts?: string): Issue {
  const issue: Issue = { code, level: "warning", message };
  return { ...issue, key: warningKey(issue, facts) };
}

describe("ticks on the review screen are for one warning exactly as it is shown", () => {
  const a = warning("duplicate_in_app", "Another bill from this supplier has Ref No. 1001.", "bill-a");
  const b = warning("duplicate_in_app", "Another bill from this supplier has Ref No. 1001.", "bill-a,bill-b");
  const old = warning("invoice_date_old", "The invoice date is more than a year ago.", "2024-01-05");

  it("two warnings of one kind each need their own tick, and a tick by the kind alone ticks neither", () => {
    expect(tickKey(a)).not.toBe(tickKey(b));
    expect(warningsToConfirm([a, b], new Set())).toEqual([a, b]);
    expect(warningsToConfirm([a, b], new Set([tickKey(a)]))).toEqual([b]);
    expect(warningsToConfirm([a, b], new Set(["duplicate_in_app"]))).toEqual([a, b]);
    expect(warningsToConfirm([a, b], new Set([tickKey(a), tickKey(b)]))).toEqual([]);
  });

  it("only ticks for warnings the bill carries now are sent with an approval: each once, none for a warning that has gone or changed", () => {
    const ticked = [tickKey(old), tickKey(a), tickKey(a), "duplicate_in_app", "reader_note#gone"];
    expect(ticksToSend(ticked, [a, old])).toEqual([tickKey(a), tickKey(old)].sort());
    // the duplicate warning is now about two other bills: the tick for the first one is not sent for it
    expect(ticksToSend(ticked, [b, old])).toEqual([tickKey(old)]);
    // a tick is never sent for something that is not a warning
    expect(ticksToSend([tickKey(a)], [{ ...a, level: "error" }])).toEqual([]);
  });

  it("when the checks are worked out again, a tick stays only while its warning is still there exactly as it was", () => {
    expect(ticksThatStand([tickKey(a), tickKey(old)], [a, old])).toEqual([tickKey(a), tickKey(old)]);
    expect(ticksThatStand([tickKey(a), tickKey(old)], [b, old])).toEqual([tickKey(old)]);
    expect(ticksThatStand([tickKey(a), tickKey(a)], [a])).toEqual([tickKey(a)]);
  });

  it("says which warnings are being asked about again: un-ticked as they stand, of a kind whose tick no longer counts", () => {
    // the tick for the first duplicate has lapsed, the one for the old date still stands
    const lapsed = lapsedTickCodes([tickKey(a), tickKey(old)], [b, old]);
    expect(lapsed).toEqual(["duplicate_in_app"]);
    expect(warningsAskedAgain([b, old], new Set([tickKey(old)]), lapsed)).toEqual([b]);
    // once the person has read it as it is now and ticked it, it is not "asked again" any more
    expect(warningsAskedAgain([b, old], new Set([tickKey(old), tickKey(b)]), lapsed)).toEqual([]);
    // a warning of a kind nobody ticked before is simply new, not asked again
    expect(warningsAskedAgain([b, old], new Set(), [])).toEqual([]);
    expect(lapsedTickCodes([tickKey(a)], [a])).toEqual([]);
    // a tick recorded the old way, by the kind alone, never matched a warning: that warning is asked again too
    expect(lapsedTickCodes(["duplicate_in_app"], [a])).toEqual(["duplicate_in_app"]);
    // when the same kind was ticked for two warnings and one changed, only the changed one is asked again
    const two = lapsedTickCodes([tickKey(a), tickKey(old)], [a, warning("invoice_date_old", "The invoice date is more than a year ago.", "2023-01-05")]);
    expect(two).toEqual(["invoice_date_old"]);
  });

  it("a bill Reckon did not take that goes back to be checked is the one case the screen calls out", () => {
    const all: BillStatus[] = ["needs_review", "approved", "posting", "posted", "post_failed", "post_unknown", "discarded"];
    const yes = all.flatMap((before) => all.filter((after) => wentBackToBeChecked(before, after)).map((after) => `${before}>${after}`));
    expect(yes).toEqual(["post_failed>needs_review"]);
  });

  it("a save that sent the bill back to be checked is never reported as just 'Saved'", () => {
    expect(afterSaveWords("Saved.", null)).toEqual({ kind: "ok", text: "Saved." });
    expect(afterSaveWords("Saved.", undefined)).toEqual({ kind: "ok", text: "Saved." });
    const failed = afterSaveWords("Saved.", "post_failed");
    expect(failed.kind).toBe("info");
    expect(failed.text).toMatch(/^Saved\. This bill is back in the list to be checked: approve it again before it can be sent to Reckon\.$/);
    const approved = afterSaveWords("Supplier set to Mallee Transport.", "approved");
    expect(approved.kind).toBe("info");
    expect(approved.text).toMatch(/^Supplier set to Mallee Transport\. This bill had been approved, and your change put it back in the list to be checked/);
    expect(approved.text).toMatch(/has to be approved again before it is sent to Reckon\.$/);
  });
});

describe("what the screen is given by the server, and what it makes of it", () => {
  it("a second copy arrives after the approval: the reviewer who opens the held bill sees the warning un-ticked and is told it changed", async () => {
    const w = await world();
    await toCheck(w, { ref_number: "INV-AGAIN" });
    const bill = await toCheck(w, { ref_number: "INV-AGAIN" });
    const approved = await approveAgain(w, bill.id);
    expect(approved.bill.status).toBe("approved");
    await toCheck(w, { ref_number: "INV-AGAIN" });
    expect((await postBills(w.ctx, [bill.id], { id: w.staff.id }))[0].status).toBe("post_failed");

    // what the review screen opens with: the bill, its recorded ticks, and the checks as they now stand
    const opened = await billAnswer(w.ctx, bill.id);
    const recorded = opened.bill.acknowledged_warnings;
    const warnings = warningsOf(opened.issues);
    expect(recorded).toHaveLength(1);
    expect(warnings.map((i) => i.code)).toContain("duplicate_in_app");

    // the recorded tick is not for the warning as it now reads: shown un-ticked, asked again, and not sent with an approval
    const ticked = new Set(recorded);
    const again = warningsAskedAgain(warnings, ticked, lapsedTickCodes(recorded, opened.issues));
    expect(again.map((i) => i.code)).toEqual(["duplicate_in_app"]);
    expect(warningsToConfirm(warnings, ticked).map((i) => i.code)).toContain("duplicate_in_app");
    expect(ticksToSend(recorded, opened.issues)).toEqual([]);
    // pressing Approve with only that old tick is turned down by the server as well
    const refused = await approveBill(w.ctx, bill.id, { version: opened.bill.version, patch: {}, acknowledged: recorded }, w.staff.id).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(NotApprovable);
    // ... and the screen can tell the person that the bill Reckon did not take is back in the list to be checked
    expect(wentBackToBeChecked(opened.bill.status, (refused as NotApprovable).bill.status)).toBe(true);

    // ticked as it now reads, it is approved; nothing is "asked again" after that
    const now = warningsOf((refused as NotApprovable).issues);
    const done = await approveBill(w.ctx, bill.id, { version: (refused as NotApprovable).bill.version, patch: {}, acknowledged: ticksToSend(now.map(tickKey), now) }, w.staff.id);
    expect(done.bill.status).toBe("approved");
    expect(lapsedTickCodes(done.bill.acknowledged_warnings, done.issues)).toEqual([]);
  });

  it("the warning about a bill Reckon already has comes with what Reckon has, for as long as that is what the warning is about", async () => {
    const w = await world();
    enterInReckon(w, { refNumber: "INV-900", txnDate: "2026-11-20" });
    const bill = await approvedBill(w, { ref_number: "INV-900", supplier_abn_printed: abnOf(w, MALLEE) });
    expect((await postBills(w.ctx, [bill.id], { id: w.staff.id }))[0].status).toBe("post_failed");

    const opened = await billAnswer(w.ctx, bill.id);
    const issue = opened.issues.find((i) => i.code === "duplicate_in_reckon")!;
    const theirs = inReckon(w, "INV-900");
    expect(heldInReckon(opened.bill, issue)).toEqual({
      shown: [{ txn_id: theirs.txnId, doc_type: "bill", ref_number: "INV-900", txn_date: "2026-11-20", total_cents: theirs.total }],
      more: 0,
      count: 1,
    });
    // no other warning gets the list
    for (const other of opened.issues.filter((i) => i.code !== "duplicate_in_reckon")) expect(heldInReckon(opened.bill, other)).toBeNull();
    expect(heldInReckon(opened.bill, { code: "duplicate_in_app", key: issue.key })).toBeNull();
    // nor does a warning that is not the one the kept list is about
    expect(heldInReckon(opened.bill, { ...issue, key: "duplicate_in_reckon#somethingelse" })).toBeNull();
    // a hold kept before the details were (only the ids): no list to show, but the count a tick covers is still known
    const older = { ...opened.bill, reckon_duplicate: { ...opened.bill.reckon_duplicate!, found: undefined } };
    expect(heldInReckon(older, issue)).toEqual({ shown: [], more: 1, count: 1 });

    // the supplier is corrected: the hold is no longer about this bill, so neither the warning nor its list is offered
    const moved = await saveBillEdits(w.ctx, bill.id, { version: opened.bill.version, patch: { supplier_list_id: vendorId(w, IRONBARK) } }, w.staff.id);
    expect(moved.issues.map((i) => i.code)).not.toContain("duplicate_in_reckon");
    expect(moved.bill.reckon_duplicate).toBeNull();
    expect(heldInReckon(moved.bill, issue)).toBeNull();
    expect(wentBackToBeChecked(opened.bill.status, moved.bill.status)).toBe(true);
    expect(moved.back_to_check_from).toBe("post_failed");
  });

  it("Reckon has more under the Ref No. than when it was ticked: held again, the new warning is asked again, and its list is the new one", async () => {
    const w = await world();
    enterInReckon(w, { refNumber: "INV-901", txnDate: "2026-11-20" });
    const bill = await approvedBill(w, { ref_number: "INV-901", supplier_abn_printed: abnOf(w, MALLEE) });
    expect((await postBills(w.ctx, [bill.id], { id: w.staff.id }))[0].status).toBe("post_failed");
    expect((await approveAgain(w, bill.id)).bill.status).toBe("approved");
    enterInReckon(w, { refNumber: "INV-901", txnDate: "2026-12-03" });
    expect((await postBills(w.ctx, [bill.id], { id: w.staff.id }))[0].status).toBe("post_failed");

    const opened = await billAnswer(w.ctx, bill.id);
    const issue = opened.issues.find((i) => i.code === "duplicate_in_reckon")!;
    const recorded = (await fresh(w, bill.id)).acknowledged_warnings;
    expect(recorded.some((k) => k.startsWith("duplicate_in_reckon#"))).toBe(true);
    expect(warningsAskedAgain(warningsOf(opened.issues), new Set(recorded), lapsedTickCodes(recorded, opened.issues)).map((i) => i.code)).toEqual(["duplicate_in_reckon"]);
    const held = heldInReckon(opened.bill, issue)!;
    expect(held.count).toBe(2);
    expect(held.shown.map((t) => t.txn_date).sort()).toEqual(["2026-11-20", "2026-12-03"]);
    expect(held.more).toBe(0);
  });
});
