/**
 * Checking a bill, from opening it to approving it: what the screen is shown, saving edits, rebuilding the lines,
 * approving, taking an approval back, discarding and restoring. Every bill here starts the way a real one does, by
 * being read from a stored file, and everything runs on the in-memory Repo.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NotApprovable, Refusal, approveBill, discardBill, getBillDetail, rederiveBill, restoreBill, saveBillEdits, unapproveBill } from "@/lib/bills/service";
import type { ExtractedInvoice } from "@/lib/extract/types";
import { readDocumentIntoBills, registerDocument } from "@/lib/intake";
import { BillNotEditableError, StaleVersionError } from "@/lib/repo";
import type { BillStatus, BillWithLines, NewBillLine } from "@/lib/types";
import { ticksFor } from "../bills/helpers";
import { ACC_FREIGHT, ACC_POULTRY, ACC_TAXED, SUP, bytes, codeHazeldene, exLine, fakeReader, hazeldene, world, type TestWorld } from "./helpers";

let w: TestWorld;
let errorLog: ReturnType<typeof vi.spyOn>;
let fileNumber = 0;

beforeEach(async () => {
  w = await world();
  await codeHazeldene(w.repo);
  vi.stubEnv("ANTHROPIC_BASE_URL", "http://127.0.0.1:9");
  vi.stubEnv("ANTHROPIC_API_KEY", "test");
  errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** Reads one invoice into the app the way an upload does, and returns the bills made from it. */
async function readIn(invoices: ExtractedInvoice[]): Promise<BillWithLines[]> {
  const content = bytes(`%PDF-1.4 file number ${++fileNumber}`);
  const path = w.store.put(content, `invoice-${fileNumber}.pdf`);
  const outcome = await registerDocument(w.ctx, w.store, { storage_path: path, file_name: `invoice-${fileNumber}.pdf`, content_type: "application/pdf", size_bytes: content.length }, w.staff.id);
  if (!("document" in outcome)) throw new Error("expected the file to be registered");
  const answer = await readDocumentIntoBills(w.ctx, w.store, outcome.document.id, w.staff.id, { read: fakeReader(invoices).read });
  w.tick();
  const bills: BillWithLines[] = [];
  for (const id of answer.bill_ids) bills.push((await w.repo.getBill(id))!);
  return bills;
}

/** One bill from Hazeldene's that passes every check as it stands. */
async function cleanBill(over: Partial<ExtractedInvoice> = {}): Promise<BillWithLines> {
  const [bill] = await readIn([hazeldene({ invoice_number: `INV-${1000 + ++fileNumber}`, ...over })]);
  return bill;
}

/** Hazeldene's invoice with two lines: birds ($100 + GST) and freight ($20 + GST). $132.00 in all. */
function twoLines(over: Partial<ExtractedInvoice> = {}): ExtractedInvoice {
  return hazeldene({
    subtotal_ex_gst: 120,
    gst_total: 12,
    total_inc_gst: 132,
    lines: [
      exLine({ description: "Whole birds", quantity: 40, unit_price: 2.5, amount: 100, amount_includes_gst: false, gst_treatment: "taxable" }),
      exLine({ description: "Freight to Flemington", amount: 20, amount_includes_gst: false, gst_treatment: "taxable" }),
    ],
    ...over,
  });
}

const asNew = (bill: BillWithLines): NewBillLine[] => bill.lines.map(({ id: _id, bill_id: _bill, ...rest }) => rest);
const events = async (billId: string) => (await w.repo.listEvents(billId)).map((e) => e.type);
const lastEvent = async (billId: string) => (await w.repo.listEvents(billId)).at(-1)!;

/** Moves a bill through the states the sending code would take it through. */
async function putIn(bill: BillWithLines, status: BillStatus): Promise<void> {
  const step = async (from: BillStatus, to: BillStatus, patch = {}) => expect(await w.repo.transitionBill(bill.id, [from], to, patch)).not.toBeNull();
  if (status === "needs_review") return;
  if (status === "discarded") return step("needs_review", "discarded");
  const version = (await w.repo.getBill(bill.id))!.version;
  await step("needs_review", "approved", { approved_by: w.staff.id, approved_at: w.ctx.now().toISOString(), approved_version: version });
  if (status === "approved") return;
  // (the only way a send starts: the Repo claims a bill that is approved exactly as it stands)
  expect(await w.repo.claimBill(bill.id)).not.toBeNull();
  if (status === "posting") return;
  if (status === "posted") return step("posting", "posted", { reckon_txn_id: "1A2B-1700000000" });
  if (status === "post_unknown") return step("posting", "post_unknown", { post_error: "Reckon has not confirmed this bill yet." });
  if (status === "post_failed") return step("posting", "post_failed", { post_error: "Reckon did not take this bill." });
}

async function refusal(work: Promise<unknown>): Promise<Refusal> {
  try {
    await work;
  } catch (e) {
    expect(e).toBeInstanceOf(Refusal);
    return e as Refusal;
  }
  throw new Error("expected the call to be refused, and it went through");
}

async function notApprovable(work: Promise<unknown>): Promise<NotApprovable> {
  try {
    await work;
  } catch (e) {
    expect(e).toBeInstanceOf(NotApprovable);
    return e as NotApprovable;
  }
  throw new Error("expected the approval to be turned down, and it went through");
}

const NO_SUCH_BILL = "7b0c5a3e-52d1-4d0e-9a36-0c7f1e2d3a4b";

// ---------------------------------------------------------------------------------------------------------------------
describe("getBillDetail", () => {
  it("gives the screen everything about a bill", async () => {
    const bill = await cleanBill();
    const detail = (await getBillDetail(w.ctx, w.store, bill.id))!;
    expect(detail.bill).toEqual(bill);
    expect(detail.issues).toEqual([]);
    expect(detail.document).toMatchObject({ id: bill.document_id, status: "read" });
    expect(detail.document_url).toBe(`https://storage.test/${detail.document!.storage_path}?expires_in=3600`);
    expect(detail.supplier).toMatchObject({ list_id: SUP, name: "Hazeldene's Chicken Farm" });
    expect(detail.supplier_settings).toMatchObject({ supplier_list_id: SUP, default_account_list_id: ACC_POULTRY });
    expect(detail.candidates).toEqual([]);
    expect(detail.duplicates).toEqual([]);
    expect(detail.attempts).toEqual([]);
    expect(detail.events.map((e) => e.type)).toEqual(["read"]);
    expect(detail.next_id).toBeNull();
  });

  it("answers null for a bill that does not exist", async () => {
    expect(await getBillDetail(w.ctx, w.store, NO_SUCH_BILL)).toBeNull();
    expect(await getBillDetail(w.ctx, w.store, "not-an-id")).toBeNull();
  });

  it("suggests likely suppliers only while none is chosen", async () => {
    const bill = await cleanBill({ supplier_name: "Hazeldene Chicken Farms", supplier_abn: null });
    expect(bill.supplier_list_id).toBeNull();
    const detail = (await getBillDetail(w.ctx, w.store, bill.id))!;
    expect(detail.supplier).toBeNull();
    expect(detail.supplier_settings).toBeNull();
    expect(detail.candidates[0]).toMatchObject({ list_id: SUP, name: "Hazeldene's Chicken Farm" });
    expect(detail.candidates[0].score).toBeGreaterThan(0.5);
    expect(detail.issues.map((i) => i.code)).toContain("supplier_missing");

    await saveBillEdits(w.ctx, bill.id, { version: bill.version, patch: { supplier_list_id: SUP } }, w.staff.id);
    expect((await getBillDetail(w.ctx, w.store, bill.id))!.candidates).toEqual([]);
  });

  it("shows the other bills with the same supplier and Ref No.", async () => {
    const first = await cleanBill({ invoice_number: "INV-77" });
    const second = await cleanBill({ invoice_number: "inv-77 " });
    const detail = (await getBillDetail(w.ctx, w.store, second.id))!;
    expect(detail.duplicates.map((d) => d.id)).toEqual([first.id]);
    expect(detail.issues.map((i) => i.code)).toEqual(["duplicate_in_app"]);
  });

  it("still opens the bill when a link to the original cannot be made", async () => {
    const bill = await cleanBill();
    w.store.failSignedUrl = true;
    const detail = (await getBillDetail(w.ctx, w.store, bill.id))!;
    expect(detail.document_url).toBeNull();
    expect(detail.document).not.toBeNull();
    expect(errorLog).toHaveBeenCalled();
  });

  it("points 'approve and next' at the bill that has waited longest, never at itself", async () => {
    const a = await cleanBill();
    const b = await cleanBill();
    const c = await cleanBill();
    const next = async (id: string) => (await getBillDetail(w.ctx, w.store, id))!.next_id;
    expect(await next(a.id)).toBe(b.id);
    expect(await next(b.id)).toBe(a.id);
    expect(await next(c.id)).toBe(a.id);

    await putIn(a, "approved");
    expect(await next(c.id)).toBe(b.id);
    expect(await next(a.id)).toBe(b.id);
    await putIn(b, "discarded");
    expect(await next(c.id)).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("saveBillEdits", () => {
  it("saves the fields and the lines, and says what changed in the history", async () => {
    const bill = await cleanBill();
    const lines = asNew(bill);
    lines[0].account_list_id = ACC_FREIGHT;
    const saved = await saveBillEdits(w.ctx, bill.id, { version: bill.version, patch: { memo: "Paid by card", due_date: "2026-12-31" }, lines }, w.staff.id);

    expect(saved.bill.version).toBe(bill.version + 1);
    expect(saved.bill).toMatchObject({ memo: "Paid by card", due_date: "2026-12-31", status: "needs_review" });
    expect(saved.bill.lines[0].account_list_id).toBe(ACC_FREIGHT);
    expect(saved.issues).toEqual([]);
    expect(await w.repo.getBill(bill.id)).toEqual(saved.bill);
    const event = await lastEvent(bill.id);
    expect(event).toMatchObject({ type: "edited", actor_id: w.staff.id, actor_name: "Mary Office", detail: "Changed: due date, memo, lines." });
  });

  it("answers with the checks as they stand after the save", async () => {
    const bill = await cleanBill();
    const saved = await saveBillEdits(w.ctx, bill.id, { version: bill.version, patch: { total_cents: 12000 } }, w.staff.id);
    // (a summary bill's lines follow its total, so it is the subtotal and GST that no longer agree with the total)
    expect(saved.issues.map((i) => i.code)).toContain("totals_inconsistent");
    expect(saved.issues.some((i) => i.level === "error")).toBe(true);
  });

  it("answers with the checks as they stand after the save, for a bill entered line by line", async () => {
    const [bill] = await readIn([twoLines()]);
    const lines = await rederiveBill(w.ctx, bill.id, { version: bill.version, line_mode: "lines" }, w.staff.id);
    const saved = await saveBillEdits(w.ctx, bill.id, { version: lines.bill.version, patch: { total_cents: 14000 } }, w.staff.id);
    expect(saved.issues.map((i) => i.code)).toContain("total_mismatch");
  });

  it("refuses a save made from an old copy of the bill, and changes nothing", async () => {
    const bill = await cleanBill();
    await saveBillEdits(w.ctx, bill.id, { version: bill.version, patch: { memo: "First" } }, w.staff.id);
    await expect(saveBillEdits(w.ctx, bill.id, { version: bill.version, patch: { memo: "Second" } }, w.admin.id)).rejects.toBeInstanceOf(StaleVersionError);
    expect((await w.repo.getBill(bill.id))!.memo).toBe("First");
    expect(await events(bill.id)).toEqual(["read", "edited"]);
  });

  it("tidies what was typed: spaces trimmed, nothing typed means not given", async () => {
    const bill = await cleanBill();
    const saved = await saveBillEdits(w.ctx, bill.id, { version: bill.version, patch: { memo: "  Paid by card  ", po_number: "   ", ref_number: " INV-9 " } }, w.staff.id);
    expect(saved.bill).toMatchObject({ memo: "Paid by card", po_number: null, ref_number: "INV-9" });
  });

  it("stores the lines in the order given, numbered from nought, each on an account or an item and never both", async () => {
    const bill = await cleanBill();
    const base = asNew(bill)[0];
    const lines: NewBillLine[] = [
      { ...base, position: 7, description: "  Second  ", amount_ex_cents: 4000, gst_cents: 400 },
      { ...base, position: 2, description: "First", amount_ex_cents: 6000, gst_cents: 600, item_list_id: "should-be-dropped", class_list_id: "  " },
      { ...base, position: 7, description: "Third", amount_ex_cents: -0, gst_cents: 0, target: "item", item_list_id: " ITEM-1 ", account_list_id: ACC_POULTRY },
    ];
    const saved = await saveBillEdits(w.ctx, bill.id, { version: bill.version, patch: {}, lines }, w.staff.id);
    expect(saved.bill.lines.map((l) => [l.position, l.description])).toEqual([
      [0, "First"],
      [1, "Second"],
      [2, "Third"],
    ]);
    expect(saved.bill.lines[0]).toMatchObject({ target: "account", account_list_id: ACC_POULTRY, item_list_id: null, class_list_id: null });
    expect(saved.bill.lines[2]).toMatchObject({ target: "item", item_list_id: "ITEM-1", account_list_id: null });
    expect(Object.is(saved.bill.lines[2].amount_ex_cents, 0)).toBe(true);
  });

  it("refuses an amount that is not whole cents instead of rounding it", async () => {
    const bill = await cleanBill();
    const lines = asNew(bill);
    lines[0].amount_ex_cents = 100.5;
    const no = await refusal(saveBillEdits(w.ctx, bill.id, { version: bill.version, patch: { memo: "x" }, lines }, w.staff.id));
    expect(no.kind).toBe("invalid");
    expect(no.message).toBe("Line 1 has an amount that is not a whole number of cents. Enter the amount again.");
    expect(await w.repo.getBill(bill.id)).toEqual(bill);
  });

  it("clears the ticks against warnings on every save, and takes none from the screen", async () => {
    const bill = await cleanBill({ note: "The total is handwritten." });
    const ticked = await w.repo.saveBill(bill.id, bill.version, { acknowledged_warnings: ["reader_note"] });
    expect(ticked.acknowledged_warnings).toEqual(["reader_note"]);

    const saved = await saveBillEdits(w.ctx, bill.id, { version: ticked.version, patch: { memo: "Checked", acknowledged_warnings: ["reader_note", "anything"] } }, w.staff.id);
    expect(saved.bill.acknowledged_warnings).toEqual([]);
    expect(saved.issues.map((i) => i.code)).toEqual(["reader_note"]);
  });

  it("puts an approved bill back in the list to be checked when it is changed", async () => {
    const bill = await cleanBill();
    const approved = (await approveBill(w.ctx, bill.id, { version: bill.version, patch: {}, acknowledged: [] }, w.admin.id)).bill;
    expect(approved.status).toBe("approved");

    const saved = await saveBillEdits(w.ctx, bill.id, { version: approved.version, patch: { total_cents: 99900 } }, w.staff.id);
    expect(saved.bill).toMatchObject({ status: "needs_review", approved_by: null, approved_at: null, total_cents: 99900 });
    expect(await events(bill.id)).toEqual(["read", "approved", "unapproved", "edited"]);
    expect((await w.repo.listEvents(bill.id))[2].detail).toBe("Changed after it was approved, so it is back in the list to be checked.");
    // the answer says so, for the screen to tell the person; a save of a bill that is simply waiting says nothing
    expect(saved.back_to_check_from).toBe("approved");
    expect(await saveBillEdits(w.ctx, bill.id, { version: saved.bill.version, patch: { memo: "again" } }, w.staff.id)).not.toHaveProperty("back_to_check_from");
  });

  it("leaves an approved bill approved when the save comes from an old copy", async () => {
    const bill = await cleanBill();
    const approved = (await approveBill(w.ctx, bill.id, { version: bill.version, patch: { memo: "ok" }, acknowledged: [] }, w.admin.id)).bill;
    await expect(saveBillEdits(w.ctx, bill.id, { version: bill.version, patch: { memo: "late" } }, w.staff.id)).rejects.toBeInstanceOf(StaleVersionError);
    expect(await w.repo.getBill(bill.id)).toEqual(approved);
  });

  it("puts a bill Reckon did not take back to be checked when it is corrected: nobody has approved it as it now stands", async () => {
    const bill = await cleanBill();
    await putIn(bill, "post_failed");
    const saved = await saveBillEdits(w.ctx, bill.id, { version: bill.version, patch: { ref_number: "INV-FIXED" } }, w.staff.id);
    // Reckon's reason stays on the bill so the reviewer can still read why it came back
    expect(saved.bill).toMatchObject({ status: "needs_review", ref_number: "INV-FIXED", approved_by: null, approved_at: null, approved_version: null, post_error: "Reckon did not take this bill." });
    expect(saved.back_to_check_from).toBe("post_failed");
    expect(await w.repo.getBill(bill.id)).toEqual(saved.bill);
    // ... and it cannot be picked up for sending until someone approves it again
    expect(await w.repo.claimBill(bill.id)).toBeNull();
    expect(await events(bill.id)).toEqual(["read", "unapproved", "edited"]);
    expect((await w.repo.listEvents(bill.id)).find((e) => e.type === "unapproved")).toMatchObject({
      actor_id: w.staff.id,
      detail: "Changed after Reckon did not take it, so it is back in the list to be checked. It has to be approved again before it can be sent.",
    });
  });

  it("does the same whatever was changed on the failed bill: the total, the supplier, a line, or nothing at all", async () => {
    const changes: Array<(b: BillWithLines) => { patch: object; lines?: NewBillLine[] }> = [
      () => ({ patch: { total_cents: 99900 } }),
      () => ({ patch: { supplier_list_id: null } }),
      (b) => ({ patch: {}, lines: asNew(b).map((l) => ({ ...l, account_list_id: ACC_FREIGHT })) }),
      () => ({ patch: { memo: "a note for Reckon" } }),
      () => ({ patch: {} }),
    ];
    for (const change of changes) {
      const bill = await cleanBill();
      await putIn(bill, "post_failed");
      const saved = await saveBillEdits(w.ctx, bill.id, { version: bill.version, ...change(bill) }, w.staff.id);
      expect(saved.bill).toMatchObject({ status: "needs_review", approved_version: null, approved_by: null });
      expect(await w.repo.claimBill(bill.id)).toBeNull();
    }
  });

  it("leaves a bill Reckon did not take ready to send again for as long as nobody changes it", async () => {
    const bill = await cleanBill();
    await putIn(bill, "post_failed");
    expect(await w.repo.getBill(bill.id)).toMatchObject({ status: "post_failed", approved_version: bill.version, version: bill.version });
    expect(await w.repo.claimBill(bill.id)).toMatchObject({ status: "posting" });
  });

  it.each([
    ["posting", "This bill is being sent to Reckon right now, so it cannot be changed."],
    ["post_unknown", "This bill has been sent to Reckon and is waiting to be confirmed, so it cannot be changed yet."],
    ["posted", "This bill is already in Reckon, so it can no longer be changed here."],
    ["discarded", "This bill has been discarded. Restore it before changing it."],
  ] as Array<[BillStatus, string]>)("refuses to change a bill that is %s", async (status, sentence) => {
    const bill = await cleanBill();
    await putIn(bill, status);
    const before = await w.repo.getBill(bill.id);
    const work = saveBillEdits(w.ctx, bill.id, { version: bill.version, patch: { memo: "x" } }, w.staff.id);
    await expect(work).rejects.toBeInstanceOf(BillNotEditableError);
    await expect(work).rejects.toThrow(sentence);
    expect(await w.repo.getBill(bill.id)).toEqual(before);
  });

  it("says so when the bill is not there", async () => {
    const no = await refusal(saveBillEdits(w.ctx, NO_SUCH_BILL, { version: 1, patch: {} }, w.staff.id));
    expect(no.kind).toBe("not_found");
    expect(no.message).toBe("That bill could not be found. It may have been removed. Refresh the page.");
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("rederiveBill", () => {
  it("rebuilds the lines one for every invoice line, and back to a summary", async () => {
    const [bill] = await readIn([twoLines()]);
    expect(bill.line_mode).toBe("summary");
    expect(bill.lines).toHaveLength(1);
    expect(bill.lines[0]).toMatchObject({ amount_ex_cents: 12000, gst_cents: 1200, account_list_id: ACC_POULTRY });

    const byLine = await rederiveBill(w.ctx, bill.id, { version: bill.version, line_mode: "lines" }, w.staff.id);
    expect(byLine.bill.line_mode).toBe("lines");
    expect(byLine.bill.version).toBe(bill.version + 1);
    expect(byLine.bill.lines.map((l) => [l.description, l.amount_ex_cents, l.gst_cents])).toEqual([
      ["Whole birds", 10000, 1000],
      ["Freight to Flemington", 2000, 200],
    ]);
    expect(byLine.issues).toEqual([]);
    expect(await lastEvent(bill.id)).toMatchObject({ type: "edited", detail: "Lines rebuilt from the document, one for every invoice line.", actor_id: w.staff.id });

    const summary = await rederiveBill(w.ctx, bill.id, { version: byLine.bill.version, line_mode: "summary" }, w.staff.id);
    expect(summary.bill.line_mode).toBe("summary");
    expect(summary.bill.lines).toHaveLength(1);
    expect((await lastEvent(bill.id)).detail).toBe("Lines rebuilt from the document as a summary.");
  });

  it("uses the coding of the supplier the bill has now", async () => {
    await w.repo.saveSupplierSettings("S-VISY", { default_account_list_id: ACC_TAXED });
    const [bill] = await readIn([twoLines()]);
    const moved = await saveBillEdits(w.ctx, bill.id, { version: bill.version, patch: { supplier_list_id: "S-VISY" } }, w.staff.id);
    expect(moved.bill.lines[0].account_list_id).toBe(ACC_POULTRY); // a save alone leaves the lines as they were

    const rebuilt = await rederiveBill(w.ctx, bill.id, { version: moved.bill.version, line_mode: "summary" }, w.staff.id);
    expect(rebuilt.bill.supplier_list_id).toBe("S-VISY");
    expect(rebuilt.bill.lines.map((l) => l.account_list_id)).toEqual([ACC_TAXED]);
  });

  it("applies what has been learnt about a supplier's lines", async () => {
    await w.repo.upsertLineRule({ supplier_list_id: SUP, match_text: "freight to flemington", target: "account", account_list_id: ACC_FREIGHT, item_list_id: null, class_list_id: null, tax_code: null });
    const [bill] = await readIn([twoLines()]);
    const rebuilt = await rederiveBill(w.ctx, bill.id, { version: bill.version, line_mode: "lines" }, w.staff.id);
    expect(rebuilt.bill.lines.map((l) => l.account_list_id)).toEqual([ACC_POULTRY, ACC_FREIGHT]);
  });

  it("clears the ticks, and sends an approved bill back to be checked", async () => {
    const [bill] = await readIn([twoLines()]);
    const approved = (await approveBill(w.ctx, bill.id, { version: bill.version, patch: {}, acknowledged: [] }, w.staff.id)).bill;
    const rebuilt = await rederiveBill(w.ctx, bill.id, { version: approved.version, line_mode: "lines" }, w.staff.id);
    expect(rebuilt.bill).toMatchObject({ status: "needs_review", approved_by: null, acknowledged_warnings: [] });
    expect(rebuilt.back_to_check_from).toBe("approved");
  });

  it("refuses an old copy of the bill", async () => {
    const [bill] = await readIn([twoLines()]);
    await saveBillEdits(w.ctx, bill.id, { version: bill.version, patch: { memo: "x" } }, w.staff.id);
    await expect(rederiveBill(w.ctx, bill.id, { version: bill.version, line_mode: "lines" }, w.staff.id)).rejects.toBeInstanceOf(StaleVersionError);
    expect((await w.repo.getBill(bill.id))!.line_mode).toBe("summary");
  });

  it("says so when there is no reading to rebuild from", async () => {
    const bill = await cleanBill();
    w.repo._state.bills.get(bill.id)!.extraction = null;
    const no = await refusal(rederiveBill(w.ctx, bill.id, { version: bill.version, line_mode: "lines" }, w.staff.id));
    expect(no).toMatchObject({ kind: "conflict", code: "no_reading" });
    expect(no.message).toBe("There is no reading of the original document stored with this bill, so its lines cannot be rebuilt. Enter the lines by hand.");
  });

  it("keeps the lines it has when the document shows no separate lines", async () => {
    const bill = await cleanBill({ lines: [] });
    expect(bill.lines).toHaveLength(1);
    const no = await refusal(rederiveBill(w.ctx, bill.id, { version: bill.version, line_mode: "lines" }, w.staff.id));
    expect(no.code).toBe("nothing_to_derive");
    expect(no.message).toContain("No separate lines could be read from the original document");
    expect(await w.repo.getBill(bill.id)).toEqual(bill);
  });

  it("refuses a bill that can no longer be changed", async () => {
    const bill = await cleanBill();
    await putIn(bill, "posted");
    await expect(rederiveBill(w.ctx, bill.id, { version: bill.version, line_mode: "lines" }, w.staff.id)).rejects.toBeInstanceOf(BillNotEditableError);
    expect((await refusal(rederiveBill(w.ctx, NO_SUCH_BILL, { version: 1, line_mode: "lines" }, w.staff.id))).kind).toBe("not_found");
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("approveBill", () => {
  it("approves a bill that passes every check", async () => {
    const bill = await cleanBill();
    const answer = await approveBill(w.ctx, bill.id, { version: bill.version, patch: {}, acknowledged: [] }, w.admin.id);
    expect(answer.issues).toEqual([]);
    expect(answer.bill).toMatchObject({ status: "approved", approved_by: w.admin.id, acknowledged_warnings: [] });
    expect(Date.parse(answer.bill.approved_at!)).toBe(w.ctx.now().getTime());
    expect(await w.repo.getBill(bill.id)).toEqual(answer.bill);
    expect(await lastEvent(bill.id)).toMatchObject({ type: "approved", actor_id: w.admin.id, actor_name: "John Owner", detail: null });
  });

  it("saves the last edits along with the approval", async () => {
    const bill = await cleanBill();
    const answer = await approveBill(w.ctx, bill.id, { version: bill.version, patch: { memo: "December birds" }, acknowledged: [] }, w.staff.id);
    expect(answer.bill).toMatchObject({ status: "approved", memo: "December birds" });
    expect(await events(bill.id)).toEqual(["read", "edited", "approved"]);
  });

  it("is turned down while something still needs fixing, and keeps the edits", async () => {
    const bill = await cleanBill();
    const lines = asNew(bill);
    lines[0].account_list_id = null;
    const no = await notApprovable(approveBill(w.ctx, bill.id, { version: bill.version, patch: { memo: "Half done" }, lines, acknowledged: [] }, w.staff.id));
    expect(no.issues.map((i) => i.code)).toEqual(["line_no_account"]);
    expect(no.message).toBe("This bill cannot be approved yet. 1 thing needs fixing first.");
    expect(no.bill).toMatchObject({ status: "needs_review", memo: "Half done", version: bill.version + 1 });

    const stored = (await w.repo.getBill(bill.id))!;
    expect(stored).toEqual(no.bill);
    expect(stored.approved_by).toBeNull();
    expect(await events(bill.id)).toEqual(["read", "edited"]);
    expect(await w.repo.listLineRules(SUP)).toEqual([]);
  });

  it("is turned down until every warning has been ticked", async () => {
    const bill = await cleanBill({ note: "The total is handwritten.", confidence: "low" });
    const none = await notApprovable(approveBill(w.ctx, bill.id, { version: bill.version, patch: {}, acknowledged: [] }, w.staff.id));
    expect(none.issues.map((i) => i.code).sort()).toEqual(["low_confidence", "reader_note"]);
    expect(none.message).toBe("This bill cannot be approved yet. Tick each of the 2 warnings to show it has been checked, then approve again.");

    // (a tick is sent as the key of the warning the reviewer was shown: see lib/bills/ticks)
    const one = await notApprovable(approveBill(w.ctx, bill.id, { version: none.bill.version, patch: {}, acknowledged: ticksFor(none.issues, "reader_note") }, w.staff.id));
    expect(one.message).toBe("This bill cannot be approved yet. Tick the warning to show it has been checked, then approve again.");
    expect((await w.repo.getBill(bill.id))!).toMatchObject({ status: "needs_review", acknowledged_warnings: [] });

    const both = [...ticksFor(one.issues, "reader_note"), ...ticksFor(one.issues, "low_confidence")];
    expect(both).toHaveLength(2);
    const yes = await approveBill(w.ctx, bill.id, { version: one.bill.version, patch: {}, acknowledged: both }, w.staff.id);
    expect(yes.bill.status).toBe("approved");
    expect(yes.bill.acknowledged_warnings.slice().sort()).toEqual(both.slice().sort());
    expect((await lastEvent(bill.id)).detail).toBe("Ticked as checked: reader's note, reader not confident.");
  });

  it("does not take the name of a kind of warning as a tick: a tick is for the warning as it was shown", async () => {
    const bill = await cleanBill({ note: "The total is handwritten." });
    const shown = (await getBillDetail(w.ctx, w.store, bill.id))!.issues;
    const [key] = ticksFor(shown, "reader_note");
    expect(key).toMatch(/^reader_note#/);
    const no = await notApprovable(approveBill(w.ctx, bill.id, { version: bill.version, patch: {}, acknowledged: ["reader_note"] }, w.staff.id));
    expect(no.issues.map((i) => i.code)).toEqual(["reader_note"]);
    expect(no.acknowledged).toEqual([]);
    expect((await w.repo.getBill(bill.id))!.status).toBe("needs_review");
  });

  it("does not let a tick outlive the warning it was given for: after the Ref No. is changed, the duplicate warning is a new one", async () => {
    // two other bills from the same supplier: one shares Ref No. A, the other Ref No. B
    const [otherA, otherB] = await readIn([hazeldene({ invoice_number: "DUP-A" }), hazeldene({ invoice_number: "DUP-B" })]);
    const bill = await cleanBill({ invoice_number: "DUP-A" });
    const shown = (await getBillDetail(w.ctx, w.store, bill.id))!.issues;
    const dupA = shown.find((i) => i.code === "duplicate_in_app")!;
    expect(dupA.message).toContain("DUP-A");
    const tick = ticksFor(shown, "duplicate_in_app");
    expect(tick).toHaveLength(1);

    // the reviewer ticked the warning about DUP-A, then the Ref No. is changed in the same approval to DUP-B:
    // the bill now carries a different duplicate warning, which nobody has looked at
    const no = await notApprovable(approveBill(w.ctx, bill.id, { version: bill.version, patch: { ref_number: "DUP-B" }, acknowledged: tick }, w.staff.id));
    const dupB = no.issues.find((i) => i.code === "duplicate_in_app")!;
    expect(dupB.message).toContain("DUP-B");
    expect(dupB.key).not.toBe(dupA.key);
    expect(no.acknowledged).toEqual([]);
    expect(await w.repo.getBill(bill.id)).toMatchObject({ status: "needs_review", ref_number: "DUP-B", acknowledged_warnings: [] });

    // ticking the warning as it now reads is what approves it
    const yes = await approveBill(w.ctx, bill.id, { version: no.bill.version, patch: {}, acknowledged: ticksFor(no.issues, "duplicate_in_app") }, w.staff.id);
    expect(yes.bill).toMatchObject({ status: "approved", acknowledged_warnings: [dupB.key] });
    expect([otherA.id, otherB.id]).toHaveLength(2);
  });

  it("does not let a tick for one duplicate cover a second one that has turned up since the screen was loaded", async () => {
    await readIn([hazeldene({ invoice_number: "DUP-C" })]);
    const bill = await cleanBill({ invoice_number: "DUP-C" });
    const shown = (await getBillDetail(w.ctx, w.store, bill.id))!.issues;
    const tick = ticksFor(shown, "duplicate_in_app");
    // another copy of the same invoice arrives before the reviewer presses Approve
    await readIn([hazeldene({ invoice_number: "DUP-C" })]);
    const no = await notApprovable(approveBill(w.ctx, bill.id, { version: bill.version, patch: {}, acknowledged: tick }, w.staff.id));
    expect(no.issues.map((i) => i.code)).toContain("duplicate_in_app");
    expect(no.acknowledged).toEqual([]);
  });

  it("records ticks only for warnings the bill really carries", async () => {
    const bill = await cleanBill({ note: "The total is handwritten." });
    const [readerNote] = ticksFor((await getBillDetail(w.ctx, w.store, bill.id))!.issues, "reader_note");
    const answer = await approveBill(
      w.ctx,
      bill.id,
      { version: bill.version, patch: {}, acknowledged: ["bank_details_changed", readerNote, readerNote, "duplicate_in_app", "made_up", "reader_note#made-up"] },
      w.staff.id,
    );
    expect(answer.bill.acknowledged_warnings).toEqual([readerNote]);
  });

  it("does not let a tick for one warning stand in for another", async () => {
    const bill = await cleanBill({ note: "The total is handwritten." });
    const no = await notApprovable(approveBill(w.ctx, bill.id, { version: bill.version, patch: {}, acknowledged: ["low_confidence", "duplicate_in_app"] }, w.staff.id));
    expect(no.issues.map((i) => i.code)).toEqual(["reader_note"]);
  });

  it("checks the bill as edited, not as it was", async () => {
    const bill = await cleanBill();
    const no = await notApprovable(approveBill(w.ctx, bill.id, { version: bill.version, patch: { total_cents: 5 }, acknowledged: [] }, w.staff.id));
    // (the lines of a summary bill follow its total: what is wrong now is that $5.00 cannot carry $10.00 of GST)
    expect(no.issues.map((i) => i.code)).toContain("totals_inconsistent");
    expect(no.issues.filter((i) => i.level === "error").length).toBeGreaterThan(0);
    expect(no.bill.total_cents).toBe(5);
  });

  it("checks a bill entered line by line as edited, not as it was", async () => {
    const [bill] = await readIn([twoLines()]);
    const lines = await rederiveBill(w.ctx, bill.id, { version: bill.version, line_mode: "lines" }, w.staff.id);
    const no = await notApprovable(approveBill(w.ctx, bill.id, { version: lines.bill.version, patch: { total_cents: 5 }, acknowledged: [] }, w.staff.id));
    expect(no.issues.map((i) => i.code)).toContain("total_mismatch");
  });

  it("refuses an approval made from an old copy of the bill", async () => {
    const bill = await cleanBill();
    await saveBillEdits(w.ctx, bill.id, { version: bill.version, patch: { total_cents: 99900 } }, w.admin.id);
    await expect(approveBill(w.ctx, bill.id, { version: bill.version, patch: {}, acknowledged: [] }, w.staff.id)).rejects.toBeInstanceOf(StaleVersionError);
    expect((await w.repo.getBill(bill.id))!.status).toBe("needs_review");
  });

  it("takes the approval back when someone else's save lands in the middle of it", async () => {
    const bill = await cleanBill();
    const transition = w.repo.transitionBill.bind(w.repo);
    let interfered = false;
    vi.spyOn(w.repo, "transitionBill").mockImplementation(async (id, from, to, patch) => {
      const moved = await transition(id, from, to, patch);
      if (to === "approved" && moved && !interfered) {
        interfered = true;
        await w.repo.saveBill(id, moved.version, { total_cents: 99900 }); // the other person's save
      }
      return moved;
    });
    await expect(approveBill(w.ctx, bill.id, { version: bill.version, patch: {}, acknowledged: [] }, w.staff.id)).rejects.toBeInstanceOf(StaleVersionError);
    expect(await w.repo.getBill(bill.id)).toMatchObject({ status: "needs_review", approved_by: null, approved_at: null, total_cents: 99900 });
    expect(await events(bill.id)).toEqual(["read"]);
  });

  it("approves a bill Reckon did not take once it has been fixed, and drops the old reason", async () => {
    const bill = await cleanBill();
    await putIn(bill, "post_failed");
    const answer = await approveBill(w.ctx, bill.id, { version: bill.version, patch: { ref_number: "INV-FIXED" }, acknowledged: [] }, w.staff.id);
    expect(answer.bill).toMatchObject({ status: "approved", post_error: null, ref_number: "INV-FIXED", approved_by: w.staff.id });
    // the approval is for the bill as it now stands, so it can be sent
    expect(answer.bill.approved_version).toBe(answer.bill.version);
    expect(await events(bill.id)).toEqual(["read", "edited", "approved"]);
    expect(await w.repo.claimBill(bill.id)).toMatchObject({ status: "posting", ref_number: "INV-FIXED" });
  });

  it("does not leave a failed bill ready to send when 'Approve again' is turned down: the edits are saved, so it goes back to be checked", async () => {
    const bill = await cleanBill();
    await putIn(bill, "post_failed");
    // the correction makes the bill wrong (a $5.00 total cannot carry $10.00 of GST), so the approval is refused
    const no = await notApprovable(approveBill(w.ctx, bill.id, { version: bill.version, patch: { total_cents: 5 }, acknowledged: [] }, w.staff.id));
    expect(no.issues.some((i) => i.level === "error")).toBe(true);
    const stored = (await w.repo.getBill(bill.id))!;
    expect(stored).toMatchObject({ status: "needs_review", total_cents: 5, approved_by: null, approved_at: null, approved_version: null });
    expect(no.bill).toEqual(stored);
    // "Send again" from the Problems list has nothing to pick up
    expect(await w.repo.claimBill(bill.id)).toBeNull();
    expect(await lastEvent(bill.id)).toMatchObject({
      type: "unapproved",
      detail: "Reckon had not taken this bill, and it was not approved again as it now stands, so it is back in the list to be checked.",
    });
  });

  it("records which version of the bill was approved, and an approval never survives a later save", async () => {
    const bill = await cleanBill();
    const approved = (await approveBill(w.ctx, bill.id, { version: bill.version, patch: { memo: "December birds" }, acknowledged: [] }, w.staff.id)).bill;
    expect(approved.approved_version).toBe(approved.version);
    const changed = (await saveBillEdits(w.ctx, bill.id, { version: approved.version, patch: { total_cents: 99900 } }, w.admin.id)).bill;
    expect(changed).toMatchObject({ status: "needs_review", approved_version: null, approved_by: null, approved_at: null });
    expect(await w.repo.claimBill(bill.id)).toBeNull();
  });

  /** Holds a bill the way the sending code does when Reckon already has its supplier and Ref No. */
  async function heldAsDuplicate(bill: BillWithLines, txnIds = ["1A2B-1700000000"]): Promise<string> {
    await putIn(bill, "posting");
    const message = `Reckon already has a bill from this supplier with Ref No. ${bill.ref_number}, dated 03/12/2026 for $110.00, so this bill was not sent. If it really is a separate bill, open it, tick the duplicate warning and send it again.`;
    const hold = { supplier_list_id: bill.supplier_list_id!, ref_number: bill.ref_number!, doc_type: bill.doc_type, txn_ids: txnIds, message };
    await w.repo.transitionBill(bill.id, ["posting"], "post_failed", { post_error: message, reckon_duplicate: hold });
    return message;
  }

  it("lets a bill Reckon already seems to have be sent only once the reviewer has ticked that warning", async () => {
    const bill = await cleanBill();
    const held = await heldAsDuplicate(bill);

    const detail = (await getBillDetail(w.ctx, w.store, bill.id))!;
    expect(detail.issues).toMatchObject([{ code: "duplicate_in_reckon", level: "warning", message: held }]);
    const tick = ticksFor(detail.issues, "duplicate_in_reckon");
    expect(tick).toHaveLength(1);
    expect(tick[0]).toMatch(/^duplicate_in_reckon#/);

    const no = await notApprovable(approveBill(w.ctx, bill.id, { version: bill.version, patch: {}, acknowledged: [] }, w.staff.id));
    expect(no.issues.map((i) => i.code)).toEqual(["duplicate_in_reckon"]);
    // (the refused approval saved the bill, so it is back to be checked: nobody has approved it as it stands)
    expect((await w.repo.getBill(bill.id))!.status).toBe("needs_review");
    // a tick by the kind of warning alone is not a tick
    const byKind = await notApprovable(approveBill(w.ctx, bill.id, { version: no.bill.version, patch: {}, acknowledged: ["duplicate_in_reckon"] }, w.staff.id));
    expect(byKind.acknowledged).toEqual([]);

    const yes = await approveBill(w.ctx, bill.id, { version: byKind.bill.version, patch: {}, acknowledged: tick }, w.staff.id);
    expect(yes.bill).toMatchObject({ status: "approved", acknowledged_warnings: tick, post_error: null });
    expect(yes.bill.approved_version).toBe(yes.bill.version);
    expect((await lastEvent(bill.id)).detail).toBe("Ticked as checked: same Ref No. already in Reckon.");
  });

  it("drops the 'already in Reckon' hold, its warning and its sentence once the Ref No. it was about has been corrected", async () => {
    const bill = await cleanBill();
    const held = await heldAsDuplicate(bill);
    const saved = await saveBillEdits(w.ctx, bill.id, { version: bill.version, patch: { ref_number: "INV-CORRECTED" } }, w.staff.id);
    // the hold was about the old Ref No.: neither it nor its sentence describes this bill any more
    expect(saved.bill).toMatchObject({ status: "needs_review", ref_number: "INV-CORRECTED", reckon_duplicate: null, post_error: null });
    expect(saved.issues.map((i) => i.code)).not.toContain("duplicate_in_reckon");
    expect(JSON.stringify(saved)).not.toContain(held);
    // so it can be approved without a tick that would have been about another bill
    const yes = await approveBill(w.ctx, bill.id, { version: saved.bill.version, patch: {}, acknowledged: [] }, w.staff.id);
    expect(yes.bill).toMatchObject({ status: "approved", acknowledged_warnings: [], reckon_duplicate: null });
  });

  it("keeps the hold when what was changed is not what Reckon matched on, and drops it when the supplier or the kind of document changes", async () => {
    const kept = await cleanBill();
    const held = await heldAsDuplicate(kept);
    const memo = await saveBillEdits(w.ctx, kept.id, { version: kept.version, patch: { memo: "checked with the supplier" } }, w.staff.id);
    expect(memo.bill.reckon_duplicate).toMatchObject({ ref_number: kept.ref_number, message: held });
    expect(memo.issues.map((i) => i.code)).toContain("duplicate_in_reckon");
    // (the Ref No. is compared the way Reckon compares it: case and the spaces around it do not make it another bill)
    const spaced = await saveBillEdits(w.ctx, kept.id, { version: memo.bill.version, patch: { ref_number: ` ${kept.ref_number!.toLowerCase()} ` } }, w.staff.id);
    expect(spaced.issues.map((i) => i.code)).toContain("duplicate_in_reckon");

    const credit = await cleanBill();
    await heldAsDuplicate(credit);
    const asCredit = await saveBillEdits(w.ctx, credit.id, { version: credit.version, patch: { doc_type: "credit" } }, w.staff.id);
    expect(asCredit.bill.reckon_duplicate).toBeNull();
    expect(asCredit.issues.map((i) => i.code)).not.toContain("duplicate_in_reckon");

    const moved = await cleanBill();
    await heldAsDuplicate(moved);
    const noSupplier = await saveBillEdits(w.ctx, moved.id, { version: moved.version, patch: { supplier_list_id: null } }, w.staff.id);
    expect(noSupplier.bill.reckon_duplicate).toBeNull();
  });

  it("does not take a tick for one 'already in Reckon' hold as a tick for another", async () => {
    const bill = await cleanBill();
    await heldAsDuplicate(bill, ["1A2B-1700000000"]);
    const first = ticksFor((await getBillDetail(w.ctx, w.store, bill.id))!.issues, "duplicate_in_reckon");
    // Reckon now holds a second bill under the same Ref No.: the hold is recorded again, and it is a different warning
    const again = (await w.repo.getBill(bill.id))!;
    await w.repo.transitionBill(bill.id, ["post_failed"], "post_failed", { reckon_duplicate: { ...again.reckon_duplicate!, txn_ids: ["1A2B-1700000000", "9Z9Z-1700000099"] } });
    const second = ticksFor((await getBillDetail(w.ctx, w.store, bill.id))!.issues, "duplicate_in_reckon");
    expect(second).toHaveLength(1);
    expect(second).not.toEqual(first);
    const no = await notApprovable(approveBill(w.ctx, bill.id, { version: bill.version, patch: {}, acknowledged: first }, w.staff.id));
    expect(no.issues.map((i) => i.code)).toEqual(["duplicate_in_reckon"]);
    expect(no.acknowledged).toEqual([]);
  });

  it("does not take a tick for 'already in Reckon' on a bill Reckon never held back", async () => {
    const bill = await cleanBill();
    const answer = await approveBill(w.ctx, bill.id, { version: bill.version, patch: {}, acknowledged: ["duplicate_in_reckon"] }, w.staff.id);
    expect(answer.bill.acknowledged_warnings).toEqual([]);
  });

  it.each([
    ["approved", "This bill has already been approved."],
    ["posting", "This bill is being sent to Reckon right now, so it cannot be approved. Wait until Reckon has answered."],
    ["post_unknown", "This bill has been sent to Reckon and is waiting to be confirmed, so it cannot be approved. Wait until Reckon has answered."],
    ["posted", "This bill is already in Reckon, so it cannot be approved."],
    ["discarded", "This bill has been discarded. Restore it before approving it."],
  ] as Array<[BillStatus, string]>)("refuses to approve a bill that is %s", async (status, sentence) => {
    const bill = await cleanBill();
    await putIn(bill, status);
    const before = await w.repo.getBill(bill.id);
    const no = await refusal(approveBill(w.ctx, bill.id, { version: bill.version, patch: { memo: "sneaked in" }, acknowledged: [] }, w.staff.id));
    expect(no).toMatchObject({ kind: "conflict", code: "wrong_state", message: sentence });
    expect(await w.repo.getBill(bill.id)).toEqual(before);
  });

  it("says so when the bill is not there", async () => {
    expect((await refusal(approveBill(w.ctx, NO_SUCH_BILL, { version: 1, patch: {}, acknowledged: [] }, w.staff.id))).kind).toBe("not_found");
  });

  describe("what an approved bill teaches", () => {
    it("remembers how each kind of line was coded", async () => {
      const [bill] = await readIn([twoLines()]);
      const byLine = (await rederiveBill(w.ctx, bill.id, { version: bill.version, line_mode: "lines" }, w.staff.id)).bill;
      const lines = asNew(byLine);
      lines[1].account_list_id = ACC_FREIGHT;
      await approveBill(w.ctx, bill.id, { version: byLine.version, patch: {}, lines, acknowledged: [] }, w.staff.id);

      const rules = await w.repo.listLineRules(SUP);
      expect(rules.map((r) => [r.match_text, r.account_list_id, r.uses]).sort()).toEqual([
        ["freight to flemington", ACC_FREIGHT, 1],
        ["whole birds", ACC_POULTRY, 1],
      ]);

      // the next invoice from the same supplier is coded the same way without anyone typing
      const [next] = await readIn([twoLines({ invoice_number: "INV-2002" })]);
      const nextByLine = await rederiveBill(w.ctx, next.id, { version: next.version, line_mode: "lines" }, w.staff.id);
      expect(nextByLine.bill.lines.map((l) => l.account_list_id)).toEqual([ACC_POULTRY, ACC_FREIGHT]);
    });

    it("learns nothing about lines from a summary bill", async () => {
      const bill = await cleanBill();
      expect(bill.line_mode).toBe("summary");
      await approveBill(w.ctx, bill.id, { version: bill.version, patch: {}, acknowledged: [] }, w.staff.id);
      expect(await w.repo.listLineRules(SUP)).toEqual([]);
    });

    it("remembers which supplier a printed name belongs to", async () => {
      const bill = await cleanBill({ supplier_name: "HCF Poultry Trading", supplier_abn: null });
      expect(bill.supplier_list_id).toBeNull();
      const lines = asNew(bill).map((l) => ({ ...l, account_list_id: ACC_POULTRY }));
      // (the warning only exists once the supplier is chosen, so the first approval shows it and the second ticks it)
      const shown = await notApprovable(approveBill(w.ctx, bill.id, { version: bill.version, patch: { supplier_list_id: SUP }, lines, acknowledged: [] }, w.staff.id));
      expect(shown.issues.map((i) => i.code)).toEqual(["gst_without_abn"]);
      await approveBill(w.ctx, bill.id, { version: shown.bill.version, patch: {}, acknowledged: ticksFor(shown.issues, "gst_without_abn") }, w.staff.id);
      expect(await w.repo.listAliases()).toMatchObject([{ alias: "hcf poultry trading", supplier_list_id: SUP, abn: null }]);

      // the next document printed with that name goes straight to the supplier
      const next = await cleanBill({ supplier_name: "HCF Poultry Trading", supplier_abn: null });
      expect(next.supplier_list_id).toBe(SUP);
    });

    it("records a supplier's bank details the first time they are seen", async () => {
      const bill = await cleanBill({ bank_bsb: "063-000", bank_account: "1234 5678" });
      const answer = await approveBill(w.ctx, bill.id, { version: bill.version, patch: {}, acknowledged: [] }, w.staff.id);
      expect(answer.bill.status).toBe("approved");
      expect(await w.repo.getSupplierSettings(SUP)).toMatchObject({ bank_bsb: "063000", bank_account: "12345678", default_account_list_id: ACC_POULTRY });
      expect(await lastEvent(bill.id)).toMatchObject({ type: "bank_details_saved", detail: "The supplier's bank details were recorded from this document (BSB 063-000, account 12345678)." });
    });

    it("changes the bank details on file only when the reviewer has ticked the warning about them", async () => {
      await w.repo.saveSupplierSettings(SUP, { bank_bsb: "063000", bank_account: "12345678" });
      const bill = await cleanBill({ bank_bsb: "033-111", bank_account: "99998888" });

      const no = await notApprovable(approveBill(w.ctx, bill.id, { version: bill.version, patch: {}, acknowledged: [] }, w.staff.id));
      expect(no.issues.map((i) => i.code)).toEqual(["bank_details_changed"]);
      expect(await w.repo.getSupplierSettings(SUP)).toMatchObject({ bank_bsb: "063000", bank_account: "12345678" });

      await approveBill(w.ctx, bill.id, { version: no.bill.version, patch: {}, acknowledged: ticksFor(no.issues, "bank_details_changed") }, w.staff.id);
      expect(await w.repo.getSupplierSettings(SUP)).toMatchObject({ bank_bsb: "033111", bank_account: "99998888" });
      expect((await lastEvent(bill.id)).detail).toBe("The supplier's bank details were changed to the ones on this document (BSB 033-111, account 99998888).");
    });

    it("leaves the bank details on file alone when the document shows the same ones, or none", async () => {
      await w.repo.saveSupplierSettings(SUP, { bank_bsb: "063000", bank_account: "12345678" });
      const before = await w.repo.getSupplierSettings(SUP);
      const same = await cleanBill({ bank_bsb: "063 000", bank_account: "12345678" });
      await approveBill(w.ctx, same.id, { version: same.version, patch: {}, acknowledged: [] }, w.staff.id);
      const none = await cleanBill();
      await approveBill(w.ctx, none.id, { version: none.version, patch: {}, acknowledged: [] }, w.staff.id);
      expect(await w.repo.getSupplierSettings(SUP)).toEqual(before);
      expect(await events(same.id)).toEqual(["read", "approved"]);
    });

    it("keeps the bill approved when what it teaches cannot be saved", async () => {
      const bill = await cleanBill();
      vi.spyOn(w.repo, "upsertAlias").mockRejectedValue(new Error("the database went away"));
      const answer = await approveBill(w.ctx, bill.id, { version: bill.version, patch: {}, acknowledged: [] }, w.staff.id);
      expect(answer.bill.status).toBe("approved");
      expect((await w.repo.getBill(bill.id))!.status).toBe("approved");
      expect(errorLog).toHaveBeenCalled();
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("unapproveBill", () => {
  it("takes an approved bill back to be checked", async () => {
    const bill = await cleanBill();
    await approveBill(w.ctx, bill.id, { version: bill.version, patch: {}, acknowledged: [] }, w.staff.id);
    const answer = await unapproveBill(w.ctx, bill.id, w.admin.id);
    expect(answer.bill).toMatchObject({ status: "needs_review", approved_by: null, approved_at: null });
    expect(answer.issues).toEqual([]);
    expect(await lastEvent(bill.id)).toMatchObject({ type: "unapproved", actor_id: w.admin.id });
  });

  it("takes a bill Reckon did not take back to be checked, keeping Reckon's reason", async () => {
    const bill = await cleanBill();
    await putIn(bill, "post_failed");
    const answer = await unapproveBill(w.ctx, bill.id, w.staff.id);
    expect(answer.bill).toMatchObject({ status: "needs_review", post_error: "Reckon did not take this bill." });
  });

  it.each([
    ["needs_review", "This bill is already waiting to be checked."],
    ["posting", "This bill is being sent to Reckon right now, so it cannot be taken back to checking. Wait until Reckon has answered."],
    ["post_unknown", "This bill has been sent to Reckon and is waiting to be confirmed, so it cannot be taken back to checking. Wait until Reckon has answered."],
    ["posted", "This bill is already in Reckon, so it cannot be taken back to checking."],
    ["discarded", "This bill has been discarded. Restore it to check it again."],
  ] as Array<[BillStatus, string]>)("refuses a bill that is %s", async (status, sentence) => {
    const bill = await cleanBill();
    await putIn(bill, status);
    const before = await w.repo.getBill(bill.id);
    const no = await refusal(unapproveBill(w.ctx, bill.id, w.staff.id));
    expect(no).toMatchObject({ kind: "conflict", code: "wrong_state", message: sentence });
    expect(await w.repo.getBill(bill.id)).toEqual(before);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("discardBill and restoreBill", () => {
  it("discards a bill with the reason given, and restores it", async () => {
    const bill = await cleanBill();
    const gone = await discardBill(w.ctx, bill.id, "  Sent to us by mistake  ", w.staff.id);
    expect(gone.bill).toMatchObject({ status: "discarded", discard_reason: "Sent to us by mistake" });
    expect(await lastEvent(bill.id)).toMatchObject({ type: "discarded", detail: "Sent to us by mistake", actor_id: w.staff.id });

    const back = await restoreBill(w.ctx, bill.id, w.admin.id);
    expect(back.bill).toMatchObject({ status: "needs_review", discard_reason: null });
    expect(await lastEvent(bill.id)).toMatchObject({ type: "restored", actor_id: w.admin.id });
    expect(back.bill.version).toBe(bill.version); // nothing about the bill itself changed
  });

  it("discards with no reason when none is given", async () => {
    const a = await cleanBill();
    const b = await cleanBill();
    expect((await discardBill(w.ctx, a.id, "   ", w.staff.id)).bill.discard_reason).toBeNull();
    expect((await discardBill(w.ctx, b.id, undefined, w.staff.id)).bill.discard_reason).toBeNull();
  });

  it("takes the approval off an approved bill that is discarded", async () => {
    const bill = await cleanBill();
    await approveBill(w.ctx, bill.id, { version: bill.version, patch: {}, acknowledged: [] }, w.staff.id);
    const gone = await discardBill(w.ctx, bill.id, "Duplicate", w.staff.id);
    expect(gone.bill).toMatchObject({ status: "discarded", approved_by: null, approved_at: null });
    expect((await restoreBill(w.ctx, bill.id, w.staff.id)).bill.status).toBe("needs_review");
  });

  it("discards a bill Reckon did not take", async () => {
    const bill = await cleanBill();
    await putIn(bill, "post_failed");
    expect((await discardBill(w.ctx, bill.id, "Not ours", w.staff.id)).bill.status).toBe("discarded");
  });

  it("stops counting a discarded bill as a duplicate of another", async () => {
    const first = await cleanBill({ invoice_number: "INV-55" });
    const second = await cleanBill({ invoice_number: "INV-55" });
    expect((await getBillDetail(w.ctx, w.store, second.id))!.issues.map((i) => i.code)).toEqual(["duplicate_in_app"]);
    await discardBill(w.ctx, first.id, "Entered twice", w.staff.id);
    expect((await getBillDetail(w.ctx, w.store, second.id))!.issues).toEqual([]);
  });

  it.each([
    ["posting", "This bill is being sent to Reckon right now, so it cannot be discarded. Wait until Reckon has answered."],
    ["post_unknown", "This bill has been sent to Reckon and is waiting to be confirmed, so it cannot be discarded. Wait until Reckon has answered."],
    ["posted", "This bill is already in Reckon, so it cannot be discarded here. If it should not be there, delete it in Reckon."],
    ["discarded", "This bill has already been discarded."],
  ] as Array<[BillStatus, string]>)("refuses to discard a bill that is %s", async (status, sentence) => {
    const bill = await cleanBill();
    await putIn(bill, status);
    const before = await w.repo.getBill(bill.id);
    const no = await refusal(discardBill(w.ctx, bill.id, "No longer wanted", w.staff.id));
    expect(no).toMatchObject({ kind: "conflict", code: "wrong_state", message: sentence });
    expect(await w.repo.getBill(bill.id)).toEqual(before);
  });

  it.each(["needs_review", "approved", "posting", "post_unknown", "posted", "post_failed"] as BillStatus[])("refuses to restore a bill that is %s", async (status) => {
    const bill = await cleanBill();
    await putIn(bill, status);
    const before = await w.repo.getBill(bill.id);
    const no = await refusal(restoreBill(w.ctx, bill.id, w.staff.id));
    expect(no).toMatchObject({ kind: "conflict", code: "wrong_state", message: "This bill has not been discarded, so there is nothing to restore." });
    expect(await w.repo.getBill(bill.id)).toEqual(before);
  });

  it("says so when the bill is not there", async () => {
    for (const work of [unapproveBill(w.ctx, NO_SUCH_BILL, w.staff.id), discardBill(w.ctx, NO_SUCH_BILL, "x", w.staff.id), restoreBill(w.ctx, NO_SUCH_BILL, w.staff.id)]) {
      expect((await refusal(work)).kind).toBe("not_found");
    }
  });
});
