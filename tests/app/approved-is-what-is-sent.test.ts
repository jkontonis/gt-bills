/**
 * Approval and sending: what goes to Reckon is exactly what a person approved, as it stands at the moment it leaves,
 * and a bill is never left where nobody can settle it.
 *
 *   X-1   a bill that came back from Reckon and was then changed is not sent until someone approves it again;
 *   M2    a tick against "Reckon already has this Ref No." is for the bills in Reckon the reviewer was shown;
 *   M-3   a tick against "already in the app" is for the other bills the reviewer was shown;
 *   M1    a bill cannot be left "Checking with Reckon" by the app stopping between the two writes that settle it;
 *   X-3   nor by Reckon answering the lookup with an error for good: an admin has a way out that still looks in Reckon;
 *   W15   a bill that went into Reckon under one supplier and Ref No. is found there after it was changed here.
 *
 * The real code, the in-memory Repo, and the mock of Reckon with the fake company file behind it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { needsAdmin, notSentQuestion, reckonCheckNote } from "@/lib/bills/inReckon";
import { postBills, sentFingerprint, UNCONFIRMED_MESSAGE } from "@/lib/bills/posting";
import { LOOKUP_ERROR_NEEDS_ADMIN_MS, needsAdminMessage, reconcileBill } from "@/lib/bills/reconcile";
import { approveBill, billAnswer, discardBill, NotApprovable, saveBillEdits } from "@/lib/bills/service";
import { fingerprint, tickedCodes } from "@/lib/bills/ticks";
import * as client from "@/lib/reckon/client";
import { BillNotEditableError } from "@/lib/repo";
import { ReckonCallError } from "@/lib/reckon/session";
import { tick } from "@/lib/tick";
import type { BillWithLines } from "@/lib/types";
import {
  accountId,
  approveAgain,
  approvedBill,
  attemptsOf,
  closeWorlds,
  enterInReckon,
  FREIGHT_IN,
  fresh,
  inReckon,
  IRONBARK,
  isStaffSentence,
  line,
  MALLEE,
  MINUTE,
  PACKAGING,
  posts,
  processedWith,
  vendorId,
  world,
  type World,
} from "./helpers";

afterEach(async () => {
  vi.restoreAllMocks();
  await closeWorlds();
});

const abnOf = (w: World, supplier: string) => w.company.vendors.find((v) => v.name === supplier)!.abn;
/** The bill's history, oldest first. */
const eventsOf = (w: World, billId: string) => w.repo.listEvents(billId);
const NOT_APPROVED_YET = "This bill has not been approved yet, so it was not sent.";

/** An account the app still lists but Reckon no longer has: Reckon refuses a bill coded to it. */
const GONE_ACCOUNT = "80000999-1700000999";
async function refusedByReckon(w: World): Promise<BillWithLines> {
  await w.repo.syncAccounts([{ list_id: GONE_ACCOUNT, full_name: "Sundry Expenses", account_type: "Expense", account_number: null, tax_code: null, description: null, is_active: true }], false);
  const bill = await approvedBill(w, { lines: [line(w, { account_list_id: GONE_ACCOUNT })], supplier_abn_printed: abnOf(w, MALLEE) });
  const [first] = await postBills(w.ctx, [bill.id], { id: w.staff.id });
  expect(first.status).toBe("post_failed");
  return fresh(w, bill.id);
}

/** The changes probe A made to the failed bill: another supplier, ninety times the money, another account. */
function bigChange(w: World) {
  return {
    patch: { supplier_list_id: vendorId(w, IRONBARK), supplier_name_printed: IRONBARK, subtotal_cents: 900000, gst_cents: 90000, total_cents: 990000 },
    lines: [line(w, { account_list_id: accountId(w, FREIGHT_IN), amount_ex_cents: 900000, gst_cents: 90000 })],
  };
}

/** A bill sent with the answer lost on the way back: Reckon has it, the app does not know. */
async function sentWithoutAnswer(w: World, over: Parameters<typeof approvedBill>[1] = {}): Promise<BillWithLines> {
  const bill = await approvedBill(w, over);
  w.beforeSend = (out) => {
    if (out.qbxml?.includes("AddRq")) w.mock.setBehaviour({ dropResponse: true });
  };
  const [result] = await postBills(w.ctx, [bill.id], { id: w.staff.id });
  w.beforeSend = null;
  expect(result.status).toBe("post_unknown");
  return bill;
}

/** A bill whose request never reached Reckon, though the app cannot tell: a gateway in between gave up. */
async function sentIntoTheVoid(w: World): Promise<BillWithLines> {
  const bill = await approvedBill(w);
  w.beforeSend = (out) => {
    if (out.qbxml?.includes("AddRq")) w.mock.setBehaviour({ forceStatus: 504 });
  };
  const [result] = await postBills(w.ctx, [bill.id], { id: w.staff.id });
  w.beforeSend = null;
  expect(result.status).toBe("post_unknown");
  return bill;
}

const NO_MATCH = 'statusCode="1" statusSeverity="Info" statusMessage="A query request did not find a matching object in QuickBooks"';
/** Reckon holds the bill but is still writing it: for now a query for it finds nothing. */
const notShownYet = (w: World) => {
  // every answer to a bill query, whether it found something or not, becomes "nothing found" for the same question
  w.rewriteAnswer = (_rq, answer) =>
    answer.replace(/<BillQueryRs\b([^>]*?)(?:\/>|>[\s\S]*?<\/BillQueryRs>)/g, (_all, attrs: string) => `<BillQueryRs requestID="${/requestID="([^"]*)"/.exec(attrs)?.[1] ?? ""}" ${NO_MATCH}/>`);
};
const shown = (w: World) => {
  w.rewriteAnswer = null;
};

/** The supplier's record goes from Reckon (merged into another, or deleted): every lookup by it now answers with an error. */
function removeSupplierFromReckon(w: World, listId: string): void {
  const list = (w.company as unknown as { vendorList: Array<{ listId: string }> }).vendorList;
  const at = list.findIndex((v) => v.listId === listId);
  expect(at).toBeGreaterThanOrEqual(0);
  list.splice(at, 1);
}

// ---------------------------------------------------------------------------------------------------------------------
describe("X-1: a bill that came back from Reckon is not sent again in any form nobody has approved", () => {
  it("changed and saved after Reckon refused it: 'Send again' sends nothing, and it goes once it is approved as it now stands", async () => {
    const w = await world();
    const failed = await refusedByReckon(w);
    const addsSoFar = processedWith(w, "BillAddRq");

    // Someone else opens it, changes the supplier, the amount and the account, and presses Save (not Approve again).
    const saved = await saveBillEdits(w.ctx, failed.id, { version: failed.version, ...bigChange(w) }, w.admin.id);
    expect(saved.bill).toMatchObject({ status: "needs_review", approved_by: null, approved_at: null, approved_version: null, total_cents: 990000 });

    // "Send again" from Sending and problems (the screen still lists it from a minute ago)
    const [again] = await postBills(w.ctx, [failed.id], { id: w.admin.id });
    expect(again).toMatchObject({ bill_id: failed.id, status: "needs_review", message: NOT_APPROVED_YET });
    expect(isStaffSentence(again.message)).toBe(true);
    expect(w.company.bills).toHaveLength(0);
    expect(processedWith(w, "BillAddRq")).toBe(addsSoFar);
    expect(processedWith(w, "BillQueryRq")).toBe(1); // Reckon was not even asked about it
    expect(await attemptsOf(w, failed.id)).toHaveLength(1);
    expect((await fresh(w, failed.id)).status).toBe("needs_review");

    // A person looks at it as it now stands, ticks what it warns about, and approves it. Then it goes.
    const approved = await approveAgain(w, failed.id, { by: w.admin.id });
    expect(approved.stoppedBy).toEqual([]);
    expect(approved.bill).toMatchObject({ status: "approved", approved_by: w.admin.id });
    expect(approved.bill.approved_version).toBe(approved.bill.version);
    const [sent] = await postBills(w.ctx, [failed.id], { id: w.admin.id });
    expect(sent.status).toBe("posted");

    // what Reckon holds is what was approved
    expect(w.company.bills).toHaveLength(1);
    const there = inReckon(w, failed.ref_number!);
    expect(there.vendor.listId).toBe(vendorId(w, IRONBARK));
    expect(there.total).toBe(990000);
    // and the history shows who approved it after the change
    const types = (await eventsOf(w, failed.id)).map((e) => e.type);
    expect(types.lastIndexOf("approved")).toBeGreaterThan(types.lastIndexOf("edited"));
    expect(types).toContain("unapproved");
  });

  it("the same while Reckon is busy: the changed bill does not land back in 'approved' under the first approver's name", async () => {
    const w = await world();
    const failed = await refusedByReckon(w);
    await saveBillEdits(w.ctx, failed.id, { version: failed.version, ...bigChange(w) }, w.admin.id);
    // Reckon is busy with something else (a refresh of the lists, another send) when "Send again" is pressed.
    await w.repo.acquireLock("reckon", "someone-else", 330);

    const [again] = await postBills(w.ctx, [failed.id], { id: w.admin.id });

    expect(again.status).toBe("needs_review");
    expect(await fresh(w, failed.id)).toMatchObject({ status: "needs_review", approved_by: null, approved_at: null, approved_version: null });
  });

  it("an 'Approve again' that was turned down leaves nothing for a colleague's 'Send all again' to pick up", async () => {
    const w = await world();
    const a = await refusedByReckon(w);
    const b = await refusedByReckon(w);

    // John starts on bill A: new supplier, new amount, new account, and presses Approve again. It is refused
    // (the ABN printed on the document is not the new supplier's, and nobody ticked that).
    const refused = await approveBill(w.ctx, a.id, { version: a.version, ...bigChange(w), acknowledged: [] }, w.admin.id).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(NotApprovable);
    const after = await fresh(w, a.id);
    expect(after).toMatchObject({ status: "needs_review", total_cents: 990000, supplier_list_id: vendorId(w, IRONBARK), approved_by: null, approved_version: null });
    expect((await eventsOf(w, a.id)).at(-1)).toMatchObject({ type: "unapproved", detail: expect.stringMatching(/not approved again as it now stands/) });

    // Meanwhile Mary presses "Send all 2 again".
    const again = await postBills(w.ctx, [a.id, b.id], { id: w.staff.id });

    expect(again[0]).toMatchObject({ bill_id: a.id, status: "needs_review", message: NOT_APPROVED_YET });
    expect(again[1].status).toBe("post_failed"); // B is as it was approved, and Reckon refuses it for the same reason as before
    expect(w.company.bills).toHaveLength(0);
    expect(await attemptsOf(w, a.id)).toHaveLength(1);
    expect((await fresh(w, a.id)).status).toBe("needs_review");
  });

  it("a failed bill that nobody has changed is still sent by 'Send again', with no second approval", async () => {
    const w = await world();
    const bill = await approvedBill(w);
    // the supplier was made inactive in Reckon after the bill was approved, so the send is turned down here
    const supplier = (await w.repo.getSupplier(bill.supplier_list_id!))!;
    await w.repo.syncSuppliers([{ ...supplier, is_active: false }], false);
    expect((await postBills(w.ctx, [bill.id], { id: w.staff.id }))[0].status).toBe("post_failed");
    expect(await fresh(w, bill.id)).toMatchObject({ status: "post_failed", approved_version: 1, version: 1, approved_by: w.staff.id });

    // Reckon is put right (the supplier is active again); the bill is exactly what was approved
    await w.repo.syncSuppliers([{ ...supplier, is_active: true }], false);
    const [again] = await postBills(w.ctx, [bill.id], { id: w.admin.id });

    expect(again.status).toBe("posted");
    expect(inReckon(w, bill.ref_number!).total).toBe(bill.total_cents);
  });

  it("a bill marked approved or failed with no record of which version was approved is sent back to be checked, not sent", async () => {
    const w = await world();
    // (rows like these can only come from before this rule, or from something writing to the table round the app)
    const approved = await approvedBill(w, { approved_version: null });
    const failed = await approvedBill(w, { status: "post_failed", post_error: "Reckon said no.", approved_version: null });
    // approved, and then changed behind the approval (the version moved on, the approval did not)
    const stale = await approvedBill(w, { status: "needs_review", approved_version: null, approved_at: null, approved_by: null });
    await w.repo.saveBill(stale.id, 1, { total_cents: stale.total_cents });
    await w.repo.transitionBill(stale.id, ["needs_review"], "approved", { approved_by: w.staff.id, approved_at: w.ctx.now().toISOString(), approved_version: 1 });
    const ok = await approvedBill(w);

    const results = await postBills(w.ctx, [approved.id, failed.id, stale.id, ok.id], { id: w.staff.id });

    expect(results.map((r) => r.status)).toEqual(["needs_review", "needs_review", "needs_review", "posted"]);
    for (const r of results.slice(0, 3)) {
      expect(r.message).toBe("This bill has not been approved as it now stands, so it was not sent. It is back in the list to be checked: open it, check it and approve it again.");
      expect(isStaffSentence(r.message)).toBe(true);
      expect(await fresh(w, r.bill_id)).toMatchObject({ status: "needs_review", approved_by: null, approved_at: null, approved_version: null });
      expect((await eventsOf(w, r.bill_id)).at(-1)).toMatchObject({ type: "unapproved", actor_id: w.staff.id });
      expect(await attemptsOf(w, r.bill_id)).toHaveLength(0);
    }
    expect(w.company.bills.map((b) => b.refNumber)).toEqual([ok.ref_number]);
    expect(processedWith(w, "BillAddRq")).toBe(1);
  });

  it("nothing can change a bill between the moment it is picked up and the moment it leaves", async () => {
    const w = await world();
    const bill = await approvedBill(w);
    const tried: unknown[] = [];
    w.beforeSend = async (out) => {
      if (!out.qbxml?.includes("BillQueryRq") && !out.qbxml?.includes("BillAddRq")) return;
      tried.push(await saveBillEdits(w.ctx, bill.id, { version: bill.version, patch: { total_cents: 1 } }, w.admin.id).catch((e: unknown) => e));
      tried.push(await w.repo.saveBill(bill.id, bill.version, { total_cents: 1 }).catch((e: unknown) => e));
      tried.push(await approveBill(w.ctx, bill.id, { version: bill.version, patch: { total_cents: 1 }, acknowledged: [] }, w.admin.id).catch((e: unknown) => e));
    };

    const [result] = await postBills(w.ctx, [bill.id], { id: w.staff.id });

    expect(tried).toHaveLength(6);
    for (const [i, t] of tried.entries()) {
      if (i % 3 === 2) expect(t).toMatchObject({ code: "wrong_state" });
      else expect(t).toBeInstanceOf(BillNotEditableError);
    }
    expect(result.status).toBe("posted");
    expect(inReckon(w, bill.ref_number!).total).toBe(bill.total_cents);
    expect(await fresh(w, bill.id)).toMatchObject({ version: 1, approved_version: 1, total_cents: bill.total_cents });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("M2: a tick for 'Reckon already has this Ref No.' is for the bills in Reckon the reviewer was shown", () => {
  it("the Ref No. is corrected after the hold: the old warning goes, and Reckon is checked afresh for the corrected one", async () => {
    const w = await world();
    // Typed into Reckon by hand some time ago: two different invoices from Mallee.
    enterInReckon(w, { refNumber: "4471", txnDate: "2026-11-02" });
    enterInReckon(w, { refNumber: "INV-88219", txnDate: "2026-12-01" });
    // The same INV-88219 arrives in the app. The reader took the customer account number (4471) for the invoice number.
    const bill = await approvedBill(w, { ref_number: "4471", invoice_number: "4471", supplier_abn_printed: abnOf(w, MALLEE) });
    const [first] = await postBills(w.ctx, [bill.id], { id: w.staff.id });
    expect(first.status).toBe("post_failed");
    expect(first.message).toMatch(/Ref No\. 4471/);
    const held = await fresh(w, bill.id);
    expect(held.reckon_duplicate).toMatchObject({ supplier_list_id: vendorId(w, MALLEE), ref_number: "4471", doc_type: "bill", txn_ids: [inReckon(w, "4471").txnId] });
    // the warning she is shown is about 4471, and so is the key that ticks it
    const about4471 = (await approveBill(w.ctx, bill.id, { version: held.version, patch: {}, acknowledged: [] }, w.staff.id).catch((e: unknown) => e)) as NotApprovable;
    expect(about4471).toBeInstanceOf(NotApprovable);
    const oldKey = about4471.issues.find((i) => i.code === "duplicate_in_reckon")!.key!;
    expect(oldKey).toMatch(/^duplicate_in_reckon#/);

    // Mary sees the Ref No. is wrong, corrects it, and (as the screen asked of her before) sends the tick for the
    // warning she was shown: the one about 4471, by its kind alone and by its key.
    const corrected = await approveBill(
      w.ctx,
      bill.id,
      { version: about4471.bill.version, patch: { ref_number: "INV-88219", invoice_number: "INV-88219" }, acknowledged: ["duplicate_in_reckon", oldKey] },
      w.staff.id,
    );
    // The hold was about 4471. The bill is no longer that, so its warning and its sentence are gone, and no tick is kept.
    expect(corrected.issues.map((i) => i.code)).not.toContain("duplicate_in_reckon");
    expect(corrected.bill).toMatchObject({ status: "approved", ref_number: "INV-88219", acknowledged_warnings: [], reckon_duplicate: null, post_error: null });

    // The send asks Reckon about the corrected Ref No., finds the bill typed in by hand, and holds this one back.
    const [second] = await postBills(w.ctx, [bill.id], { id: w.staff.id });
    expect(second.status).toBe("post_failed");
    expect(second.message).toMatch(/Reckon already has a bill from this supplier with Ref No\. INV-88219/);
    expect(second.message).not.toMatch(/4471/);
    expect(w.company.bills.filter((b) => b.refNumber === "INV-88219")).toHaveLength(1);
    expect(processedWith(w, "BillAddRq")).toBe(0);
    const heldAgain = await fresh(w, bill.id);
    expect(heldAgain.reckon_duplicate).toMatchObject({ ref_number: "inv-88219", txn_ids: [inReckon(w, "INV-88219").txnId] });

    // Only a tick for THIS warning, about that bill in Reckon, sends it past the check.
    const byKind = await approveBill(w.ctx, bill.id, { version: heldAgain.version, patch: {}, acknowledged: ["duplicate_in_reckon"] }, w.staff.id).catch((e: unknown) => e);
    expect(byKind).toBeInstanceOf(NotApprovable);
    expect((byKind as NotApprovable).issues.filter((i) => i.level === "warning").map((i) => i.message).join(" ")).toMatch(/Ref No\. INV-88219/);
    expect((await postBills(w.ctx, [bill.id], { id: w.staff.id }))[0].status).toBe("needs_review");
    const ticked = await approveAgain(w, bill.id);
    expect(tickedCodes(ticked.bill.acknowledged_warnings)).toEqual(["duplicate_in_reckon"]);
    expect((await postBills(w.ctx, [bill.id], { id: w.staff.id }))[0].status).toBe("posted");
    expect(w.company.bills.filter((b) => b.refNumber === "INV-88219")).toHaveLength(2);
  });

  it("the supplier is corrected after the hold: the tick for the first supplier's bill does not let it past the second supplier's", async () => {
    const w = await world();
    enterInReckon(w, { vendorName: MALLEE, refNumber: "1052" });
    enterInReckon(w, { vendorName: IRONBARK, refNumber: "1052", expenseLines: [{ account: { fullName: PACKAGING }, amount: 10000, taxCode: "NCG" }] });
    // Ironbark's invoice 1052, matched to Mallee by mistake.
    const bill = await approvedBill(w, { ref_number: "1052", invoice_number: "1052" });
    expect((await postBills(w.ctx, [bill.id], { id: w.staff.id }))[0].status).toBe("post_failed");
    const shownIssues = (await fresh(w, bill.id)).reckon_duplicate;
    expect(shownIssues?.supplier_list_id).toBe(vendorId(w, MALLEE));

    // the reviewer ticks the warning about Mallee's 1052, then changes the supplier to Ironbark and approves
    const approved = await approveAgain(w, bill.id, { patch: { supplier_list_id: vendorId(w, IRONBARK), supplier_name_printed: IRONBARK } });
    expect(approved.bill.status).toBe("approved");
    expect(tickedCodes(approved.bill.acknowledged_warnings)).not.toContain("duplicate_in_reckon");
    expect(approved.bill.reckon_duplicate).toBeNull();

    const [second] = await postBills(w.ctx, [bill.id], { id: w.staff.id });

    expect(second.status).toBe("post_failed");
    expect(second.message).toMatch(/Reckon already has a bill from this supplier with Ref No\. 1052/);
    expect(w.company.bills.filter((b) => b.refNumber === "1052" && b.vendor.listId === vendorId(w, IRONBARK))).toHaveLength(1);
    expect(processedWith(w, "BillAddRq")).toBe(0);
    expect((await fresh(w, bill.id)).reckon_duplicate).toMatchObject({ supplier_list_id: vendorId(w, IRONBARK), ref_number: "1052" });
  });

  it("another bill with that Ref No. turning up in Reckon after the tick holds the bill again: the tick was for the one that was shown", async () => {
    const w = await world();
    enterInReckon(w, { refNumber: "INV-500", txnDate: "2026-11-20" });
    const bill = await approvedBill(w, { ref_number: "INV-500", supplier_abn_printed: abnOf(w, MALLEE) });
    expect((await postBills(w.ctx, [bill.id], { id: w.staff.id }))[0].status).toBe("post_failed");
    const ticked = await approveAgain(w, bill.id);
    expect(ticked.bill.status).toBe("approved");
    const firstKey = ticked.bill.acknowledged_warnings.find((k) => k.startsWith("duplicate_in_reckon#"));
    expect(firstKey).toBeTruthy();

    // before it is sent, somebody types this very invoice into Reckon by hand
    enterInReckon(w, { refNumber: "INV-500", txnDate: "2026-12-03" });
    const [second] = await postBills(w.ctx, [bill.id], { id: w.staff.id });

    expect(second.status).toBe("post_failed");
    expect(second.message).toMatch(/and 1 more with the same Ref No\./);
    expect(w.company.bills.filter((b) => b.refNumber === "INV-500")).toHaveLength(2);
    expect(processedWith(w, "BillAddRq")).toBe(0);
    const heldAgain = await fresh(w, bill.id);
    expect(heldAgain.reckon_duplicate?.txn_ids).toHaveLength(2);
    // the warning now offered is a different one from the one that was ticked
    const now = (await approveBill(w.ctx, bill.id, { version: heldAgain.version, patch: {}, acknowledged: [firstKey!] }, w.staff.id).catch((e: unknown) => e)) as NotApprovable;
    expect(now).toBeInstanceOf(NotApprovable);
    expect(now.issues.find((i) => i.code === "duplicate_in_reckon")?.key).not.toBe(firstKey);
  });

  it("what Reckon holds is kept with the hold, so the person asked to tick can see what they are ticking", async () => {
    const w = await world();
    enterInReckon(w, { refNumber: "INV-700", txnDate: "2026-11-20" });
    enterInReckon(w, { refNumber: "inv-700", txnDate: "2026-12-03", expenseLines: [{ account: { fullName: PACKAGING }, amount: 10000, taxCode: "NCG" }] });
    const bill = await approvedBill(w, { ref_number: "INV-700", supplier_abn_printed: abnOf(w, MALLEE) });
    expect((await postBills(w.ctx, [bill.id], { id: w.staff.id }))[0].status).toBe("post_failed");

    const hold = (await fresh(w, bill.id)).reckon_duplicate!;
    const theirs = w.company.bills.filter((b) => (b.refNumber ?? "").toLowerCase() === "inv-700").sort((a, b) => (a.txnId < b.txnId ? -1 : 1));
    expect(theirs).toHaveLength(2);
    // each one as Reckon has it: its own Ref No., date and total including GST, in the order of the ids the tick is tied to
    expect(hold.found).toEqual(theirs.map((t) => ({ txn_id: t.txnId, doc_type: "bill", ref_number: t.refNumber, txn_date: t.txnDate, total_cents: t.total })));
    expect(hold.found!.map((f) => f.txn_id)).toEqual(hold.txn_ids);
    expect(hold.found!.map((f) => f.total_cents).sort()).toEqual([11000, 27500]);
    // and it is still there for the review screen after the bill has been opened and saved
    const saved = await saveBillEdits(w.ctx, bill.id, { version: (await fresh(w, bill.id)).version, patch: { memo: "checking with the supplier" } }, w.staff.id);
    expect(saved.bill.reckon_duplicate?.found).toEqual(hold.found);
  });

  it("a hold that still stands is honoured once ticked, and the same tick is not asked for twice", async () => {
    const w = await world();
    enterInReckon(w, { refNumber: "INV-600" });
    const bill = await approvedBill(w, { ref_number: "INV-600", supplier_abn_printed: abnOf(w, MALLEE) });
    expect((await postBills(w.ctx, [bill.id], { id: w.staff.id }))[0].status).toBe("post_failed");
    // a note for Reckon is added on the way: the hold is about the supplier and Ref No., which have not changed
    const ticked = await approveAgain(w, bill.id, { patch: { memo: "Second delivery, same docket number" } });
    expect(ticked.bill.status).toBe("approved");
    const [sent] = await postBills(w.ctx, [bill.id], { id: w.staff.id });
    expect(sent.status).toBe("posted");
    expect(w.company.bills.filter((b) => b.refNumber === "INV-600")).toHaveLength(2);
    expect((await fresh(w, bill.id)).reckon_duplicate).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("M-3: a tick for 'already in the app' is for the other bills the reviewer was shown", () => {
  /** A bill waiting to be checked (not approved), as one read from a document would be. */
  const toCheck = (w: World, over: Parameters<typeof approvedBill>[1] = {}) =>
    approvedBill(w, { status: "needs_review", approved_by: null, approved_at: null, approved_version: null, supplier_abn_printed: abnOf(w, MALLEE), ...over });

  it("a second copy arriving after the approval stops the send, although the first duplicate was ticked", async () => {
    const w = await world();
    await toCheck(w, { ref_number: "INV-TWICE" });
    const bill = await toCheck(w, { ref_number: "INV-TWICE" });
    const approved = await approveAgain(w, bill.id);
    expect(approved.bill.status).toBe("approved");
    expect(tickedCodes(approved.bill.acknowledged_warnings)).toEqual(["duplicate_in_app"]);

    // a third copy of the same invoice comes in by email before the bill is sent
    const third = await toCheck(w, { ref_number: "inv-twice" });
    const [held] = await postBills(w.ctx, [bill.id], { id: w.staff.id });

    expect(held.status).toBe("post_failed");
    expect(held.message).toMatch(/already in the app/);
    expect(held.message).toMatch(/was not sent/);
    expect(isStaffSentence(held.message)).toBe(true);
    expect(posts(w)).toHaveLength(0);
    expect(w.company.bills).toHaveLength(0);

    // once a person has seen the warning as it now reads and ticked it, the bill goes
    const again = await approveAgain(w, bill.id);
    expect(again.bill.status).toBe("approved");
    expect(again.bill.acknowledged_warnings).not.toEqual(approved.bill.acknowledged_warnings);
    expect((await postBills(w.ctx, [bill.id], { id: w.staff.id }))[0].status).toBe("posted");
    expect(third.id).not.toBe(bill.id);
  });

  it("a second copy arriving while the reviewer has the bill open: the tick for the first does not approve it", async () => {
    const w = await world();
    await toCheck(w, { ref_number: "INV-OPEN" });
    const bill = await toCheck(w, { ref_number: "INV-OPEN" });
    // what the screen showed her: one warning, about the one other bill
    const shownIssues = (await approveBill(w.ctx, bill.id, { version: bill.version, patch: {}, acknowledged: [] }, w.staff.id).catch((e: unknown) => e)) as NotApprovable;
    const shownWarning = shownIssues.issues.filter((i) => i.code === "duplicate_in_app");
    expect(shownWarning).toHaveLength(1);

    // a third copy comes in by email; she ticks what she was shown and presses Approve, changing nothing
    await toCheck(w, { ref_number: "INV-OPEN" });
    const refused = (await approveBill(w.ctx, bill.id, { version: shownIssues.bill.version, patch: {}, acknowledged: [shownWarning[0].key!] }, w.staff.id).catch((e: unknown) => e)) as NotApprovable;

    expect(refused).toBeInstanceOf(NotApprovable);
    expect(refused.acknowledged).toEqual([]);
    const now = refused.issues.find((i) => i.code === "duplicate_in_app")!;
    expect(now.key).not.toBe(shownWarning[0].key);
    expect((await fresh(w, bill.id)).status).toBe("needs_review");
    expect((await postBills(w.ctx, [bill.id], { id: w.staff.id }))[0].status).toBe("needs_review");
    expect(posts(w)).toHaveLength(0);
    // the warning as it now reads, ticked, approves it
    expect((await approveBill(w.ctx, bill.id, { version: refused.bill.version, patch: {}, acknowledged: [now.key!] }, w.staff.id)).bill.status).toBe("approved");
  });

  it("a tick recorded by the kind of warning alone does not get a bill past the check at sending", async () => {
    const w = await world();
    await approvedBill(w, { ref_number: "INV-OLD" });
    // (how ticks were stored before: the bare code, saying nothing of which other bill it was about)
    const bill = await approvedBill(w, { ref_number: "INV-OLD", acknowledged_warnings: ["duplicate_in_app"] });
    const [result] = await postBills(w.ctx, [bill.id], { id: w.staff.id });
    expect(result.status).toBe("post_failed");
    expect(result.message).toMatch(/already in the app/);
    expect(posts(w)).toHaveLength(0);
  });

  it("a tick is not carried across an edit that changes what the warning is about", async () => {
    const w = await world();
    await toCheck(w, { ref_number: "DUP-A" });
    await toCheck(w, { ref_number: "DUP-B" });
    const bill = await toCheck(w, { ref_number: "DUP-A" });
    const shownIssues = (await approveBill(w.ctx, bill.id, { version: bill.version, patch: {}, acknowledged: [] }, w.staff.id).catch((e: unknown) => e)) as NotApprovable;
    const tickForA = shownIssues.issues.filter((i) => i.code === "duplicate_in_app").map((i) => i.key!);
    expect(tickForA).toHaveLength(1);

    // the tick for "same as DUP-A" is sent together with a change of the Ref No. to DUP-B
    const refused = (await approveBill(w.ctx, bill.id, { version: shownIssues.bill.version, patch: { ref_number: "DUP-B" }, acknowledged: tickForA }, w.staff.id).catch((e: unknown) => e)) as NotApprovable;

    expect(refused).toBeInstanceOf(NotApprovable);
    expect(refused.acknowledged).toEqual([]);
    const warning = refused.issues.find((i) => i.code === "duplicate_in_app")!;
    expect(warning.message).toMatch(/DUP-B/);
    expect(warning.key).not.toBe(tickForA[0]);
    expect((await fresh(w, bill.id)).status).toBe("needs_review");
    expect((await postBills(w.ctx, [bill.id], { id: w.staff.id }))[0].status).toBe("needs_review");
  });

  // Repair of R8: a tick says "separate from each of those"; it holds while the warning points at some of them and no others
  it("ticked about two other bills, one of which is then thrown out as a second scan: the approved one still goes", async () => {
    const w = await world();
    const first = await toCheck(w, { ref_number: "INV-SCAN", invoice_date: "2026-11-01" });
    const scan = await toCheck(w, { ref_number: "INV-SCAN" });
    const bill = await toCheck(w, { ref_number: "INV-SCAN" });
    const approved = await approveAgain(w, bill.id);
    expect(approved.bill.status).toBe("approved");
    const [tick] = approved.bill.acknowledged_warnings;

    await discardBill(w.ctx, scan.id, "second scan of the same invoice", w.staff.id);
    // the warning is still there, about the one bill left, and the tick recorded for both stands against it
    const { issues } = await billAnswer(w.ctx, bill.id);
    const now = issues.find((i) => i.code === "duplicate_in_app")!;
    expect(now.message).toMatch(/^Another bill from this supplier with Ref No\. INV-SCAN /);
    expect(now.key).toBe(tick);
    const [sent] = await postBills(w.ctx, [bill.id], { id: w.staff.id });

    expect(sent.status).toBe("posted");
    expect(processedWith(w, "BillAddRq")).toBe(1);
    void first;
  });

  it("the same tick does not let through a bill that has come in since, even with one of the first two gone", async () => {
    const w = await world();
    await toCheck(w, { ref_number: "INV-SCAN2", invoice_date: "2026-11-01" });
    const scan = await toCheck(w, { ref_number: "INV-SCAN2" });
    const bill = await toCheck(w, { ref_number: "INV-SCAN2" });
    expect((await approveAgain(w, bill.id)).bill.status).toBe("approved");

    await discardBill(w.ctx, scan.id, "second scan", w.staff.id);
    await toCheck(w, { ref_number: "INV-SCAN2" }); // a new copy, by email
    const [held] = await postBills(w.ctx, [bill.id], { id: w.staff.id });

    expect(held.status).toBe("post_failed");
    expect(held.message).toMatch(/2 other documents from this supplier with Ref No\. INV-SCAN2 are already in the app/);
    expect(posts(w)).toHaveLength(0);
  });

  it("approving again keeps the tick for the bills that are left, without asking again", async () => {
    const w = await world();
    const first = await toCheck(w, { ref_number: "INV-SCAN3", invoice_date: "2026-11-01" });
    const scan = await toCheck(w, { ref_number: "INV-SCAN3" });
    const bill = await toCheck(w, { ref_number: "INV-SCAN3" });
    const shownIssues = (await approveBill(w.ctx, bill.id, { version: bill.version, patch: {}, acknowledged: [] }, w.staff.id).catch((e: unknown) => e)) as NotApprovable;
    const tick = shownIssues.issues.find((i) => i.code === "duplicate_in_app")!.key!;
    // she ticks it; before she presses Approve, a colleague throws the second scan out
    await discardBill(w.ctx, scan.id, "second scan", w.staff.id);
    const approved = await approveBill(w.ctx, bill.id, { version: shownIssues.bill.version, patch: {}, acknowledged: [tick] }, w.staff.id);

    expect(approved.bill.status).toBe("approved");
    // Changed in the second repair round (R8-CRAFTED): the tick is recorded for the bill that is still a copy, not
    // with the one thrown out as well, so a bill named in a tick is never passed later without being a copy now
    expect(tick).toBe(`duplicate_in_app#${[first.id, scan.id].map(fingerprint).sort().join(".")}`);
    expect(approved.bill.acknowledged_warnings).toEqual([`duplicate_in_app#${fingerprint(first.id)}`]);
    expect((await postBills(w.ctx, [bill.id], { id: w.staff.id }))[0].status).toBe("posted");
  });

  it("a tick for one other bill does not stand for a different one", async () => {
    const w = await world();
    const a = await toCheck(w, { ref_number: "INV-SWAP", invoice_date: "2026-11-01" });
    const bill = await toCheck(w, { ref_number: "INV-SWAP" });
    expect((await approveAgain(w, bill.id)).bill.status).toBe("approved");
    // the first one is thrown out, and another with the same Ref No. comes in
    await discardBill(w.ctx, a.id, "wrong supplier", w.staff.id);
    await toCheck(w, { ref_number: "INV-SWAP" });

    const [held] = await postBills(w.ctx, [bill.id], { id: w.staff.id });

    expect(held.status).toBe("post_failed");
    expect(posts(w)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("M1: a bill is not left 'Checking with Reckon' by the app stopping between the two writes that settle it", () => {
  /** Makes the next change of a bill's status to `to` fail once, as a dropped connection to the database would. */
  function failNextMoveTo(w: World, to: string): { failed: () => boolean; restore: () => void } {
    const real = w.repo.transitionBill.bind(w.repo);
    let failed = false;
    (w.repo as { transitionBill: typeof real }).transitionBill = async (id, from, target, patch) => {
      if (!failed && target === to) {
        failed = true;
        throw new Error("Could not change the bill's status: fetch failed");
      }
      return real(id, from, target, patch);
    };
    return { failed: () => failed, restore: () => void ((w.repo as { transitionBill: typeof real }).transitionBill = real) };
  }

  it("the status change fails once while the waiting period is being closed off: the next check finishes the job", async () => {
    const w = await world();
    const bill = await sentIntoTheVoid(w);
    const grace = (await w.repo.getSettings()).unknown_grace_minutes;
    w.advance((grace + 1) * MINUTE);
    vi.spyOn(console, "error").mockImplementation(() => {});

    const broken = failNextMoveTo(w, "post_failed");
    const first = await tick(w.ctx);
    broken.restore();
    expect(broken.failed()).toBe(true);
    expect(first).toEqual({ changed: 0, in_flight: 1 });
    // the bill was to be moved first, so its send is still open: there is still something to check it by
    expect((await fresh(w, bill.id)).status).toBe("post_unknown");
    expect((await attemptsOf(w, bill.id)).map((a) => a.outcome)).toEqual(["unknown"]);

    w.advance(MINUTE + 1000);
    expect(await tick(w.ctx)).toEqual({ changed: 1, in_flight: 0 });
    expect((await fresh(w, bill.id)).status).toBe("post_failed");
    expect((await attemptsOf(w, bill.id)).map((a) => a.outcome)).toEqual(["failed"]);
    // and it can be sent again as it was approved
    expect((await postBills(w.ctx, [bill.id], { id: w.staff.id }))[0].status).toBe("posted");
    expect(w.company.bills).toHaveLength(1);
  });

  it("an unconfirmed bill with no send left open is still looked at, by the scheduled check and by 'Check with Reckon again'", async () => {
    // (the state the old order of writes could leave behind, and that rows from before this fix may be in)
    const orphan = async (w: World, bill: BillWithLines) => {
      for (const a of await attemptsOf(w, bill.id)) await w.repo.updateAttempt(a.id, { outcome: "failed", status_message: "Not found in Reckon after the waiting period.", resolved_at: w.ctx.now().toISOString() });
      expect((await fresh(w, bill.id)).status).toBe("post_unknown");
    };

    // not in Reckon: after the waiting period (counted from its last send) the scheduled check writes it off
    const w = await world();
    const grace = (await w.repo.getSettings()).unknown_grace_minutes;
    const lost = await sentIntoTheVoid(w);
    await orphan(w, lost);
    w.advance(2 * MINUTE);
    expect(await tick(w.ctx)).toEqual({ changed: 0, in_flight: 1 }); // still inside its waiting period
    expect(processedWith(w, "BillQueryRq")).toBeGreaterThanOrEqual(2); // ... but Reckon was asked about it
    w.advance(grace * MINUTE);
    expect(await tick(w.ctx)).toEqual({ changed: 1, in_flight: 0 });
    expect(await fresh(w, lost.id)).toMatchObject({ status: "post_failed", post_error: expect.stringMatching(/safe to send it again/) });

    // in Reckon: found by its marker at the next check, and marked as sent
    const w2 = await world();
    const there = await sentWithoutAnswer(w2);
    await orphan(w2, there);
    w2.advance(2 * MINUTE);
    expect(await tick(w2.ctx)).toEqual({ changed: 1, in_flight: 0 });
    expect(await fresh(w2, there.id)).toMatchObject({ status: "posted", reckon_txn_id: inReckon(w2, there.ref_number!).txnId });
    expect(w2.company.bills).toHaveLength(1);

    // by hand: "Check with Reckon again" asks Reckon (it used to answer at once without looking), and an admin's
    // "Mark as not sent" ends the wait
    const w3 = await world();
    const stuck = await sentIntoTheVoid(w3);
    await orphan(w3, stuck);
    const asked = processedWith(w3, "BillQueryRq");
    expect((await reconcileBill(w3.ctx, stuck.id)).status).toBe("post_unknown");
    expect(processedWith(w3, "BillQueryRq")).toBe(asked + 1);
    expect((await reconcileBill(w3.ctx, stuck.id, { giveUp: true })).status).toBe("post_failed");
    expect((await postBills(w3.ctx, [stuck.id], { id: w3.admin.id }))[0].status).toBe("posted");
  });

  it("the same when an admin's 'Mark as not sent' is cut short: pressing it again finishes", async () => {
    const w = await world();
    const bill = await sentIntoTheVoid(w);
    vi.spyOn(console, "error").mockImplementation(() => {});

    const broken = failNextMoveTo(w, "post_failed");
    await expect(reconcileBill(w.ctx, bill.id, { giveUp: true })).rejects.toThrow(/fetch failed/);
    broken.restore();
    expect((await fresh(w, bill.id)).status).toBe("post_unknown");
    expect((await attemptsOf(w, bill.id)).map((a) => a.outcome)).toEqual(["unknown"]);

    expect((await reconcileBill(w.ctx, bill.id, { giveUp: true })).status).toBe("post_failed");
    expect((await attemptsOf(w, bill.id)).map((a) => a.outcome)).toEqual(["failed"]);
  });

  it("when it is the closing of the sends that fails, the bill is already where it belongs and the next check tidies up", async () => {
    const w = await world();
    const bill = await sentIntoTheVoid(w);
    const grace = (await w.repo.getSettings()).unknown_grace_minutes;
    w.advance((grace + 1) * MINUTE);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const real = w.repo.updateAttempt.bind(w.repo);
    let failed = false;
    (w.repo as { updateAttempt: typeof real }).updateAttempt = async (id, patch) => {
      if (!failed && patch.outcome === "failed") {
        failed = true;
        throw new Error("Could not update the attempt: fetch failed");
      }
      return real(id, patch);
    };
    await tick(w.ctx);
    (w.repo as { updateAttempt: typeof real }).updateAttempt = real;
    expect(failed).toBe(true);
    expect((await fresh(w, bill.id)).status).toBe("post_failed");
    expect((await attemptsOf(w, bill.id)).map((a) => a.outcome)).toEqual(["unknown"]);

    w.advance(MINUTE + 1000);
    await tick(w.ctx);
    expect((await fresh(w, bill.id)).status).toBe("post_failed");
    expect((await attemptsOf(w, bill.id)).map((a) => a.outcome)).toEqual(["failed"]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("X-3: Reckon keeps answering the lookup with an error", () => {
  it("nothing is guessed, however long it goes on; after three hours the bill says an admin needs to look at it", async () => {
    const w = await world();
    const bill = await sentIntoTheVoid(w);
    removeSupplierFromReckon(w, bill.supplier_list_id!);
    vi.spyOn(console, "error").mockImplementation(() => {});

    let changed = 0;
    for (let i = 0; i < 170; i++) {
      w.advance(MINUTE + 1000);
      changed += (await tick(w.ctx)).changed;
    }
    // (nearly three hours: well past the waiting period, and still nothing is written off on an error)
    expect(changed).toBe(0);
    expect(await fresh(w, bill.id)).toMatchObject({ status: "post_unknown", post_error: UNCONFIRMED_MESSAGE });
    expect(LOOKUP_ERROR_NEEDS_ADMIN_MS).toBe(3 * 60 * MINUTE);

    for (let i = 0; i < 12; i++) {
      w.advance(MINUTE + 1000);
      changed += (await tick(w.ctx)).changed;
    }
    const after = await fresh(w, bill.id);
    expect(changed).toBe(0);
    expect(after.status).toBe("post_unknown");
    expect(after.post_error).toBe(needsAdminMessage(bill));
    // (repair of X-3) the admin's question for it is the one that looks by Ref No. alone and settles it
    expect(needsAdmin(after)).toBe(true);
    expect(notSentQuestion(after)).toMatchObject({ tick: "I have looked in Reckon", confirmLabel: "Look by Ref No. and settle it" });
    expect(after.post_error).toMatch(/An admin needs to look at it/);
    expect(after.post_error).toMatch(new RegExp(`Ref No\\. ${bill.ref_number}`));
    expect(after.post_error).toMatch(/will not be sent again/);
    expect(isStaffSentence(after.post_error)).toBe(true);
    expect((await attemptsOf(w, bill.id)).map((a) => a.outcome)).toEqual(["unknown"]);
    // said once in the history, not once a minute
    expect((await eventsOf(w, bill.id)).filter((e) => /An admin needs to look at it/.test(e.detail ?? ""))).toHaveLength(1);
    // and it is not sent again on the strength of that
    expect((await postBills(w.ctx, [bill.id], { id: w.staff.id }))[0].status).toBe("post_unknown");
    expect(processedWith(w, "BillAddRq")).toBe(0);
  });

  it("'Check with Reckon again' changes nothing and says what an admin can do", async () => {
    const w = await world();
    const bill = await sentIntoTheVoid(w);
    removeSupplierFromReckon(w, bill.supplier_list_id!);
    const before = await fresh(w, bill.id);

    const refused = await reconcileBill(w.ctx, bill.id).catch((e: unknown) => e);

    expect(refused).toBeInstanceOf(ReckonCallError);
    expect((refused as ReckonCallError).userMessage).toMatch(/nothing was changed/);
    expect((refused as ReckonCallError).userMessage).toMatch(/an admin can use Mark as not sent/);
    expect(isStaffSentence((refused as ReckonCallError).userMessage)).toBe(true);
    expect(await fresh(w, bill.id)).toEqual(before);
    expect((await attemptsOf(w, bill.id)).map((a) => a.outcome)).toEqual(["unknown"]);
  });

  it("an admin's 'Mark as not sent' asks Reckon by Ref No. alone, and writes the bill off when nothing of ours is there", async () => {
    const w = await world();
    const bill = await sentIntoTheVoid(w);
    removeSupplierFromReckon(w, bill.supplier_list_id!);
    // somebody else's bill with the same Ref No., under another supplier, typed in by hand: not ours (no marker)
    enterInReckon(w, { vendorName: IRONBARK, refNumber: bill.ref_number!, expenseLines: [{ account: { fullName: PACKAGING }, amount: 5000, taxCode: "NCG" }] });
    const askedBefore = w.processed.length;

    const after = await reconcileBill(w.ctx, bill.id, { giveUp: true });

    expect(after.status).toBe("post_failed");
    expect(after.reckon_txn_id).toBeNull();
    expect(after.post_error).toMatch(/asked by Ref No\. alone/);
    expect(after.post_error).toMatch(/choose the supplier again, then approve it and send it again/);
    expect(isStaffSentence(after.post_error)).toBe(true);
    expect((await attemptsOf(w, bill.id)).map((a) => a.outcome)).toEqual(["failed"]);
    expect((await eventsOf(w, bill.id)).at(-1)).toMatchObject({ type: "reconciled" });
    // two questions: the usual one by supplier and Ref No. (an error), then one by the Ref No. with no supplier named
    const asked = w.processed.slice(askedBefore);
    expect(asked).toHaveLength(2);
    expect(asked[0]).toContain("<EntityFilter>");
    expect(asked[1]).not.toContain("<EntityFilter>");
    expect(asked[1]).toContain(`<RefNumber>${bill.ref_number}</RefNumber>`);
    expect(processedWith(w, "BillAddRq")).toBe(0);
    // the bill is out of "checking": the tick has nothing left in flight
    expect(await tick(w.ctx)).toEqual({ changed: 0, in_flight: 0 });
  });

  it("... and marks it as sent when Reckon does hold it under that Ref No., whichever supplier it is filed under now", async () => {
    const w = await world();
    const bill = await sentWithoutAnswer(w);
    expect(w.company.bills).toHaveLength(1);
    // the supplier's record was merged into another in Reckon: the bill is still there, the old ListID is not
    removeSupplierFromReckon(w, bill.supplier_list_id!);

    const after = await reconcileBill(w.ctx, bill.id, { giveUp: true });

    expect(after.status).toBe("posted");
    expect(after.reckon_txn_id).toBe(inReckon(w, bill.ref_number!).txnId);
    expect((await attemptsOf(w, bill.id)).map((a) => [a.outcome, a.txn_id])).toEqual([["succeeded", after.reckon_txn_id]]);
    expect(w.company.bills).toHaveLength(1);
    expect(processedWith(w, "BillAddRq")).toBe(1);
  });

  it("... and changes nothing when Reckon cannot answer by Ref No. either", async () => {
    const w = await world();
    const bill = await sentIntoTheVoid(w);
    removeSupplierFromReckon(w, bill.supplier_list_id!);
    const before = await fresh(w, bill.id);
    // the second question gets an error back as well
    w.rewriteAnswer = (rq, answer) => (rq.includes("<EntityFilter>") ? answer : answer.replace(/statusCode="[^"]*" statusSeverity="[^"]*"/, 'statusCode="3120" statusSeverity="Error"'));

    const refused = await reconcileBill(w.ctx, bill.id, { giveUp: true }).catch((e: unknown) => e);

    expect(refused).toBeInstanceOf(ReckonCallError);
    expect((refused as ReckonCallError).userMessage).toMatch(/by its Ref No\. either, so nothing was changed/);
    expect(await fresh(w, bill.id)).toEqual(before);
    expect((await attemptsOf(w, bill.id)).map((a) => a.outcome)).toEqual(["unknown"]);
  });

  it("the plain lookup still decides when it works: 'Mark as not sent' only goes by Ref No. alone after an error", async () => {
    const w = await world();
    const bill = await sentIntoTheVoid(w);
    const askedBefore = w.processed.length;
    expect((await reconcileBill(w.ctx, bill.id, { giveUp: true })).status).toBe("post_failed");
    expect(w.processed.slice(askedBefore)).toHaveLength(1);
    expect((await fresh(w, bill.id)).post_error).toMatch(/safe to send it again/);
  });

  it("both of that press's questions to Reckon are planned against one deadline", async () => {
    const w = await world();
    const bill = await sentIntoTheVoid(w);
    removeSupplierFromReckon(w, bill.supplier_list_id!);
    const given: Array<number | undefined> = [];
    const real = client.submitQbxml;
    vi.spyOn(client, "submitQbxml").mockImplementation((cfg, token, file, qbxml, opts) => {
      given.push(opts?.timeoutMs);
      return real(cfg, token, file, qbxml, opts);
    });
    // the first question takes 100 seconds
    w.whileProcessing = (xml) => {
      if (xml.includes("<EntityFilter>")) w.advance(100_000);
    };
    await reconcileBill(w.ctx, bill.id, { giveUp: true });
    // 270 seconds for the function less ten; then what is left of the same 270, less ten
    expect(given).toEqual([260_000, 160_000]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("W15: a bill that went into Reckon under one supplier and Ref No. is found there after it was changed here", () => {
  /** Sent; the answer was lost; an admin marked it not sent while Reckon was still writing it. Reckon has it. */
  async function writtenOffWhileReckonWasWriting(w: World): Promise<BillWithLines> {
    const bill = await sentWithoutAnswer(w, { supplier_abn_printed: abnOf(w, MALLEE) });
    expect(w.company.bills).toHaveLength(1);
    notShownYet(w);
    expect((await reconcileBill(w.ctx, bill.id, { giveUp: true })).status).toBe("post_failed");
    shown(w);
    return fresh(w, bill.id);
  }

  it("keeps what each send went out as", async () => {
    const w = await world();
    const bill = await sentWithoutAnswer(w);
    expect(await attemptsOf(w, bill.id)).toMatchObject([{ sent_supplier_list_id: bill.supplier_list_id, sent_ref_number: bill.ref_number, sent_doc_type: "bill" }]);
  });

  it("the Ref No. is changed and the bill sent again: it is found under the old Ref No. and nothing is created a second time", async () => {
    const w = await world();
    const failed = await writtenOffWhileReckonWasWriting(w);
    const oldRef = failed.ref_number!;
    const newRef = `${oldRef}-B`;

    // the reviewer changes the Ref No. and approves the bill again; then it is sent
    const approved = await approveAgain(w, failed.id, { patch: { ref_number: newRef } });
    expect(approved.bill).toMatchObject({ status: "approved", ref_number: newRef });
    const [resent] = await postBills(w.ctx, [failed.id], { id: w.staff.id });

    // Reckon holds one bill, the one from the first send; no second one was created
    expect(w.company.bills.map((b) => b.refNumber)).toEqual([oldRef]);
    expect(processedWith(w, "BillAddRq")).toBe(1);
    expect(resent.status).toBe("posted");
    // (changed deliberately in the repair of W15/R9: the note now says who Reckon has it from, under which Ref No. and
    // as what kind of document, and what is different here)
    expect(resent.message).toMatch(/went into Reckon on an earlier send, before it was changed here, so it was not sent again/);
    expect(resent.message).toContain(`Reckon has it as a bill from ${MALLEE}, Ref No. ${oldRef}, as it was first sent.`);
    expect(resent.message).toContain(`Open it in Reckon and make the same changes there (the Ref No. here is now ${newRef}), so that it matches this bill.`);
    expect(isStaffSentence(resent.message)).toBe(true);
    // the app says it has to be checked in Reckon, not that all is done
    expect(resent.check_in_reckon).toBe(resent.message);
    const after = await fresh(w, failed.id);
    expect(after).toMatchObject({ status: "posted", reckon_txn_id: inReckon(w, oldRef).txnId, post_error: resent.message });
    // the send that was written off is the one that went through
    expect((await attemptsOf(w, failed.id)).map((a) => [a.outcome, a.txn_id])).toEqual([["succeeded", after.reckon_txn_id]]);
    // the question put to Reckon before sending named the old Ref No. as well as the new one: the new one under the
    // bill's supplier, the old one by itself (whichever supplier Reckon files it under now)
    const check = w.processed.filter((xml) => xml.includes("BillQueryRq")).at(-1)!;
    expect(check).toContain(`<FromRefNumber>${newRef}</FromRefNumber>`);
    expect(check).toContain(`<RefNumber>${oldRef}</RefNumber>`);
    // and a further press changes nothing
    expect((await postBills(w.ctx, [failed.id], { id: w.staff.id }))[0].status).toBe("posted");
    expect(w.company.bills).toHaveLength(1);
  });

  it("the same when it is the supplier that was changed", async () => {
    const w = await world();
    const failed = await writtenOffWhileReckonWasWriting(w);

    const approved = await approveAgain(w, failed.id, { patch: { supplier_list_id: vendorId(w, IRONBARK), supplier_name_printed: IRONBARK } });
    expect(approved.bill).toMatchObject({ status: "approved", supplier_list_id: vendorId(w, IRONBARK) });
    const [resent] = await postBills(w.ctx, [failed.id], { id: w.staff.id });

    expect(resent.status).toBe("posted");
    expect(w.company.bills).toHaveLength(1);
    expect(w.company.bills[0].vendor.listId).toBe(vendorId(w, MALLEE));
    expect(processedWith(w, "BillAddRq")).toBe(1);
    expect(resent.message).toMatch(/went into Reckon on an earlier send/);
    // asked under the supplier it has now, and by the Ref No. alone for the earlier send: the first supplier is not
    // named, because a supplier since merged or removed in Reckon would turn that question into an error
    const check = w.processed.filter((xml) => xml.includes("BillQueryRq")).at(-1)!;
    expect(check).toContain(`<ListID>${vendorId(w, IRONBARK)}</ListID>`);
    expect(check).toContain(`<RefNumber>${failed.ref_number}</RefNumber>`);
    expect(check).not.toContain(vendorId(w, MALLEE));
  });

  it("the same when the first supplier has since been merged into another in Reckon and the Ref No. was changed here too", async () => {
    const w = await world();
    const failed = await writtenOffWhileReckonWasWriting(w);
    const oldRef = failed.ref_number!;
    const newRef = `${oldRef}-B`;
    // in Reckon the two supplier records are merged: the bill from the first send now sits under the one that is kept,
    // and the other is gone (a question that names it is answered with an error)
    w.company.bills[0].vendor = { listId: vendorId(w, IRONBARK), fullName: IRONBARK };
    removeSupplierFromReckon(w, vendorId(w, MALLEE));

    // here the reviewer picks the supplier that is left, corrects the Ref No., approves and sends
    const approved = await approveAgain(w, failed.id, { patch: { supplier_list_id: vendorId(w, IRONBARK), supplier_name_printed: IRONBARK, ref_number: newRef } });
    expect(approved.bill).toMatchObject({ status: "approved", supplier_list_id: vendorId(w, IRONBARK), ref_number: newRef });
    const [resent] = await postBills(w.ctx, [failed.id], { id: w.staff.id });

    // found under the old Ref No. by its marker; no second bill
    expect(resent.status).toBe("posted");
    // (changed deliberately in the repair of W15/R9: the note names the Ref No. Reckon has it under, and the supplier
    // and Ref No. it has here now. The merge above is made on a copy of the mock's bills, so Reckon still files it under
    // the first supplier.)
    expect(resent.message).toContain(`Reckon has it as a bill from ${MALLEE}, Ref No. ${oldRef}, as it was first sent.`);
    expect(resent.message).toContain(`(the supplier here is now ${IRONBARK}, and the Ref No. here is now ${newRef})`);
    expect(w.company.bills.map((b) => b.refNumber)).toEqual([oldRef]);
    expect(processedWith(w, "BillAddRq")).toBe(1);
    expect((await fresh(w, failed.id)).reckon_txn_id).toBe(inReckon(w, oldRef).txnId);
  });

  it("the same after two changes: every name it was ever sent under is asked about", async () => {
    const w = await world();
    const failed = await writtenOffWhileReckonWasWriting(w);
    const oldRef = failed.ref_number!;
    // changed once, sent, and that send is refused by Reckon (so there is a second send on record, under the second name)
    await w.repo.syncAccounts([{ list_id: GONE_ACCOUNT, full_name: "Sundry Expenses", account_type: "Expense", account_number: null, tax_code: null, description: null, is_active: true }], false);
    notShownYet(w); // (Reckon is still not showing the first one)
    const second = await approveAgain(w, failed.id, { patch: { ref_number: `${oldRef}-B` }, lines: [line(w, { account_list_id: GONE_ACCOUNT })] });
    expect(second.bill.status).toBe("approved");
    expect((await postBills(w.ctx, [failed.id], { id: w.staff.id }))[0].status).toBe("post_failed");
    shown(w);
    expect(w.company.bills).toHaveLength(1);

    // changed again, approved again, sent again
    const third = await approveAgain(w, failed.id, { patch: { ref_number: `${oldRef}-C` }, lines: [line(w)] });
    expect(third.bill.status).toBe("approved");
    const [resent] = await postBills(w.ctx, [failed.id], { id: w.staff.id });

    expect(resent.status).toBe("posted");
    expect(w.company.bills.map((b) => b.refNumber)).toEqual([oldRef]);
    expect((await fresh(w, failed.id)).reckon_txn_id).toBe(inReckon(w, oldRef).txnId);
  });

  it("a bill that really did not go in is sent under its new Ref No. as usual, once", async () => {
    const w = await world();
    const bill = await sentIntoTheVoid(w);
    expect((await reconcileBill(w.ctx, bill.id, { giveUp: true })).status).toBe("post_failed");
    const newRef = `${bill.ref_number}-B`;
    expect((await approveAgain(w, bill.id, { patch: { ref_number: newRef } })).bill.status).toBe("approved");

    const [resent] = await postBills(w.ctx, [bill.id], { id: w.staff.id });

    expect(resent).toMatchObject({ status: "posted", message: null });
    expect(w.company.bills.map((b) => b.refNumber)).toEqual([newRef]);
    expect(processedWith(w, "BillAddRq")).toBe(1);
  });

  it("a bill typed into Reckon by hand under the old Ref No. is not taken for ours", async () => {
    const w = await world();
    const bill = await sentIntoTheVoid(w);
    expect((await reconcileBill(w.ctx, bill.id, { giveUp: true })).status).toBe("post_failed");
    enterInReckon(w, { refNumber: bill.ref_number! }); // somebody else's: no marker of ours
    const newRef = `${bill.ref_number}-B`;
    expect((await approveAgain(w, bill.id, { patch: { ref_number: newRef } })).bill.status).toBe("approved");

    const [resent] = await postBills(w.ctx, [bill.id], { id: w.staff.id });

    expect(resent).toMatchObject({ status: "posted", message: null });
    expect(w.company.bills.map((b) => b.refNumber).sort()).toEqual([bill.ref_number, newRef].sort());
  });

  it("sends nothing when Reckon does not answer the question about the earlier send", async () => {
    const w = await world();
    const failed = await writtenOffWhileReckonWasWriting(w);
    const newRef = `${failed.ref_number}-B`;
    expect((await approveAgain(w, failed.id, { patch: { ref_number: newRef } })).bill.status).toBe("approved");
    // Reckon's answer leaves out the second question (the one about the old Ref No.)
    w.rewriteAnswer = (_rq, answer) => {
      const all = [...answer.matchAll(/<BillQueryRs\b[^>]*?(?:\/>|>[\s\S]*?<\/BillQueryRs>)/g)];
      return all.length === 2 ? answer.replace(all[1][0], "") : answer;
    };

    const [resent] = await postBills(w.ctx, [failed.id], { id: w.staff.id });

    expect(resent.status).toBe("approved");
    expect(resent.message).toMatch(/did not say whether it already has this one from an earlier send/);
    expect(processedWith(w, "BillAddRq")).toBe(1);
    expect(w.company.bills).toHaveLength(1);
  });

  it("sends nothing when Reckon answers the question about the earlier send with an error", async () => {
    const w = await world();
    const failed = await writtenOffWhileReckonWasWriting(w);
    const newRef = `${failed.ref_number}-B`;
    expect((await approveAgain(w, failed.id, { patch: { ref_number: newRef } })).bill.status).toBe("approved");
    // Reckon answers the second question (the one about the old Ref No.) with an error
    w.rewriteAnswer = (_rq, answer) => {
      const all = [...answer.matchAll(/<BillQueryRs\b[^>]*?(?:\/>|>[\s\S]*?<\/BillQueryRs>)/g)];
      if (all.length !== 2) return answer;
      const requestId = /requestID="([^"]*)"/.exec(all[1][0])?.[1] ?? "";
      return answer.replace(all[1][0], `<BillQueryRs requestID="${requestId}" statusCode="3180" statusSeverity="Error" statusMessage="There was an error when processing the request."/>`);
    };

    const [resent] = await postBills(w.ctx, [failed.id], { id: w.staff.id });

    // the earlier send may be sitting in Reckon, so nothing goes on a guess; the bill stays approved for another try
    expect(resent.status).toBe("approved");
    expect(resent.message).toMatch(/could not say whether it already has this one from an earlier send, so it was not sent/);
    expect(isStaffSentence(resent.message)).toBe(true);
    expect(processedWith(w, "BillAddRq")).toBe(1);
    expect(w.company.bills).toHaveLength(1);
    // once Reckon answers, the next press finds it
    w.rewriteAnswer = null;
    expect((await postBills(w.ctx, [failed.id], { id: w.staff.id }))[0].status).toBe("posted");
    expect(w.company.bills).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Repair of W15 (left open) and R9: a bill found in Reckon from a send made before it was changed here, whatever was
// changed. Reckon keeps the first send as it was; the bill is listed under "Check in Reckon" with what to do there.
describe("a bill found in Reckon from a send made before it was changed here", () => {
  /** Sent; the answer was lost; an admin marked it not sent while Reckon was still writing it. Reckon has it. */
  async function writtenOff(w: World): Promise<BillWithLines> {
    const bill = await sentWithoutAnswer(w, { supplier_abn_printed: abnOf(w, MALLEE) });
    notShownYet(w);
    expect((await reconcileBill(w.ctx, bill.id, { giveUp: true })).status).toBe("post_failed");
    shown(w);
    return fresh(w, bill.id);
  }
  const onTheCheckList = async (w: World, billId: string) => (await w.repo.listPostedToCheck()).bills.some((b) => b.id === billId);

  it("coding and date changed, the total the same: it is listed to check in Reckon, with the changes to make there", async () => {
    const w = await world();
    const failed = await writtenOff(w);
    const approved = await approveAgain(w, failed.id, { patch: { invoice_date: "2026-12-10" }, lines: [line(w, { account_list_id: accountId(w, PACKAGING), description: "Cartons" })] });
    expect(approved.bill.status).toBe("approved");

    const [resent] = await postBills(w.ctx, [failed.id], { id: w.staff.id });

    expect(resent.status).toBe("posted");
    expect(w.company.bills).toHaveLength(1);
    expect(processedWith(w, "BillAddRq")).toBe(1);
    expect(resent.message).toBe(
      `This bill went into Reckon on an earlier send, before it was changed here, so it was not sent again. Reckon has it as a bill from ${MALLEE}, Ref No. ${failed.ref_number}, as it was first sent. Open it in Reckon and make the same changes there, so that it matches this bill.`,
    );
    expect(isStaffSentence(resent.message)).toBe(true);
    // not "all done": it waits under Check in Reckon until somebody marks it checked
    expect(resent.check_in_reckon).toBe(resent.message);
    const after = await fresh(w, failed.id);
    expect(reckonCheckNote(after)).toBe(resent.message);
    expect(await onTheCheckList(w, failed.id)).toBe(true);
    // the totals agree, so nothing is said about GST
    expect(resent.message).not.toMatch(/GST/);
  });

  it("the amount changed: both totals are given, and nothing is said about checking the GST", async () => {
    const w = await world();
    const failed = await writtenOff(w);
    const approved = await approveAgain(w, failed.id, { patch: { subtotal_cents: 20000, gst_cents: 2000, total_cents: 22000 }, lines: [line(w, { amount_ex_cents: 20000, gst_cents: 2000 })] });
    expect(approved.bill.status).toBe("approved");

    const [resent] = await postBills(w.ctx, [failed.id], { id: w.staff.id });

    expect(resent.status).toBe("posted");
    expect(w.company.bills).toHaveLength(1);
    expect(resent.message).toContain("Reckon has it for $110.00, and this bill is now for $220.00.");
    expect(resent.message).toContain("Open it in Reckon and make the same changes there, so that it matches this bill.");
    expect(resent.message).not.toMatch(/check the GST/i);
    expect(resent.check_in_reckon).toBe(resent.message);
    expect(await fresh(w, failed.id)).toMatchObject({ reckon_total_cents: 11000, total_cents: 22000 });
  });

  it("the supplier changed: the note names the supplier Reckon has it from and the one it has here", async () => {
    const w = await world();
    const failed = await writtenOff(w);
    expect((await approveAgain(w, failed.id, { patch: { supplier_list_id: vendorId(w, IRONBARK), supplier_name_printed: IRONBARK } })).bill.status).toBe("approved");

    const [resent] = await postBills(w.ctx, [failed.id], { id: w.staff.id });

    expect(resent.status).toBe("posted");
    expect(resent.message).toContain(`Reckon has it as a bill from ${MALLEE}, Ref No. ${failed.ref_number}, as it was first sent.`);
    expect(resent.message).toContain(`Open it in Reckon and make the same changes there (the supplier here is now ${IRONBARK}), so that it matches this bill.`);
    expect(resent.check_in_reckon).toBe(resent.message);
  });

  it("a bill changed to a credit note: Reckon cannot change the kind, so the note says to delete it there and enter it by hand", async () => {
    const w = await world();
    const failed = await writtenOff(w);
    const approved = await approveAgain(w, failed.id, { patch: { doc_type: "credit", due_date: null } });
    expect(approved.bill).toMatchObject({ status: "approved", doc_type: "credit" });

    const [resent] = await postBills(w.ctx, [failed.id], { id: w.staff.id });

    // nothing more goes into Reckon: the bill from the first send is still there, and no credit was added
    expect(w.company.bills).toHaveLength(1);
    expect(w.company.vendorCredits).toHaveLength(0);
    expect(resent.status).toBe("posted");
    expect(resent.message).toContain(`This credit note went into Reckon on an earlier send, before it was changed here, so it was not sent again. Reckon has it as a bill from ${MALLEE}, Ref No. ${failed.ref_number}, as it was first sent.`);
    expect(resent.message).toContain("Reckon cannot turn a bill into a bill credit: delete it in Reckon, then enter this credit note in Reckon by hand as a bill credit, as it stands here.");
    expect(resent.message).not.toMatch(/make the same changes there/);
    expect(isStaffSentence(resent.message)).toBe(true);
    expect(resent.check_in_reckon).toBe(resent.message);
  });

  it("approved again with nothing changed: no note, as before", async () => {
    const w = await world();
    const failed = await writtenOff(w);
    expect((await approveAgain(w, failed.id)).bill.status).toBe("approved");

    const [resent] = await postBills(w.ctx, [failed.id], { id: w.staff.id });

    expect(resent.status).toBe("posted");
    expect(resent.check_in_reckon).toBeNull();
    expect(reckonCheckNote(await fresh(w, failed.id))).toBeNull();
    expect(await onTheCheckList(w, failed.id)).toBe(false);
  });

  it("the same note when it is the check on an unconfirmed send that finds the earlier one", async () => {
    const w = await world();
    const failed = await writtenOff(w);
    expect((await approveAgain(w, failed.id, { lines: [line(w, { account_list_id: accountId(w, PACKAGING) })] })).bill.status).toBe("approved");
    // Reckon is not showing the first send yet, and the second never reaches it: the app cannot tell
    notShownYet(w);
    w.beforeSend = (out) => {
      if (out.qbxml?.includes("AddRq")) w.mock.setBehaviour({ forceStatus: 504 });
    };
    expect((await postBills(w.ctx, [failed.id], { id: w.staff.id }))[0].status).toBe("post_unknown");
    w.beforeSend = null;
    w.mock.setBehaviour({ forceStatus: null as unknown as undefined });
    shown(w);
    expect(w.company.bills).toHaveLength(1);

    const found = await reconcileBill(w.ctx, failed.id);

    expect(found.status).toBe("posted");
    expect(found.reckon_txn_id).toBe(inReckon(w, failed.ref_number!).txnId);
    expect(reckonCheckNote(found)).toBe(
      `This bill went into Reckon on an earlier send, before it was changed here, so it was not sent again. Reckon has it as a bill from ${MALLEE}, Ref No. ${failed.ref_number}, as it was first sent. Open it in Reckon and make the same changes there, so that it matches this bill.`,
    );
    expect(await onTheCheckList(w, failed.id)).toBe(true);
  });

  it("each send keeps a digest of what it put to Reckon; approving again without a change keeps the same digest", async () => {
    const w = await world();
    const bill = await sentWithoutAnswer(w);
    const [first] = await attemptsOf(w, bill.id);
    expect(first.sent_fingerprint).toBe(sentFingerprint(bill));
    expect(first.sent_fingerprint).toMatch(/^[0-9a-f]{64}$/);
    const same = { ...bill, version: bill.version + 3, acknowledged_warnings: ["x#y"], approved_at: "2027-01-01T00:00:00Z" };
    expect(sentFingerprint(same)).toBe(first.sent_fingerprint);
    expect(sentFingerprint({ ...bill, lines: bill.lines.map((l) => ({ ...l, account_list_id: "other" })) })).not.toBe(first.sent_fingerprint);
    expect(sentFingerprint({ ...bill, invoice_date: "2026-12-04" })).not.toBe(first.sent_fingerprint);
  });
});
