/**
 * The seams between the modules, held shut at the level a route calls: the checks a reviewer sees are given the
 * supplier's recent bills (so the same invoice under a reworked Ref No. is noticed), and the business itself is
 * never picked, suggested or remembered as the supplier of its own bills. Every bill starts the way a real one does,
 * by being read from a stored file, and everything runs on the in-memory Repo.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DUPLICATE_SEARCH_LIMIT, DUPLICATE_WINDOW_DAYS, billsToCheckAgainst, duplicateWindowStart } from "@/lib/bills/duplicates";
import { NotApprovable, approveBill, discardBill, getBillDetail, rederiveBill, saveBillEdits } from "@/lib/bills/service";
import type { ExtractedInvoice } from "@/lib/extract/types";
import { readDocumentIntoBills, registerDocument } from "@/lib/intake";
import { normaliseName } from "@/lib/text";
import type { BillWithLines } from "@/lib/types";
import { supplier } from "../bills/helpers";
import { BUSINESS, BUSINESS_ABN, SUP, bytes, codeHazeldene, fakeReader, hazeldene, world, type TestWorld } from "./helpers";

let w: TestWorld;
let fileNumber = 0;

beforeEach(async () => {
  w = await world();
  await codeHazeldene(w.repo);
  vi.stubEnv("ANTHROPIC_BASE_URL", "http://127.0.0.1:9");
  vi.stubEnv("ANTHROPIC_API_KEY", "test");
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** Reads invoices into the app the way an upload does, in the given world, and returns the bills made from them. */
async function readInto(world: TestWorld, invoices: ExtractedInvoice[]): Promise<BillWithLines[]> {
  const content = bytes(`%PDF-1.4 wire-up file number ${++fileNumber}`);
  const name = `wire-up-${fileNumber}.pdf`;
  const path = world.store.put(content, name);
  const outcome = await registerDocument(world.ctx, world.store, { storage_path: path, file_name: name, content_type: "application/pdf", size_bytes: content.length }, world.staff.id);
  if (!("document" in outcome)) throw new Error("expected the file to be registered");
  const answer = await readDocumentIntoBills(world.ctx, world.store, outcome.document.id, world.staff.id, { read: fakeReader(invoices).read });
  world.tick();
  const bills: BillWithLines[] = [];
  for (const id of answer.bill_ids) bills.push((await world.repo.getBill(id))!);
  return bills;
}
const readIn = (invoices: ExtractedInvoice[]) => readInto(w, invoices);

const codes = async (id: string) => (await getBillDetail(w.ctx, w.store, id))!.issues.map((i) => i.code);

// ---------------------------------------------------------------------------------------------------------------------
describe("the same invoice entered before under a Ref No. written differently", () => {
  it("is put to the reviewer when only the spacing and punctuation differ, and names the other bill", async () => {
    const [first] = await readIn([hazeldene({ invoice_number: "INV-00123" })]);
    const [second] = await readIn([hazeldene({ invoice_number: "inv 00123" })]);

    const detail = (await getBillDetail(w.ctx, w.store, second.id))!;
    expect(detail.issues.map((i) => `${i.level}:${i.code}`)).toEqual(["warning:duplicate_in_app"]);
    expect(detail.issues[0].message).toContain("INV-00123");
    expect(detail.duplicates.map((d) => d.id)).toEqual([first.id]);
    // and it works both ways round: the first bill is told about the second
    expect(await codes(first.id)).toEqual(["duplicate_in_app"]);
  });

  it("stops the approval until the warning has been ticked", async () => {
    await readIn([hazeldene({ invoice_number: "INV-00123" })]);
    const [second] = await readIn([hazeldene({ invoice_number: "INV/00123" })]);

    const refused = await approveBill(w.ctx, second.id, { version: second.version, patch: {}, acknowledged: [] }, w.staff.id).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(NotApprovable);
    expect((refused as NotApprovable).issues.map((i) => i.code)).toEqual(["duplicate_in_app"]);

    const now = (await w.repo.getBill(second.id))!;
    // the name of the kind of warning is not a tick: the tick is for this warning, about that other bill
    const byKind = await approveBill(w.ctx, second.id, { version: now.version, patch: {}, acknowledged: ["duplicate_in_app"] }, w.staff.id).catch((e: unknown) => e);
    expect(byKind).toBeInstanceOf(NotApprovable);
    const tick = (byKind as NotApprovable).issues.filter((i) => i.code === "duplicate_in_app").map((i) => i.key!);
    expect(tick).toHaveLength(1);
    const done = await approveBill(w.ctx, second.id, { version: (byKind as NotApprovable).bill.version, patch: {}, acknowledged: tick }, w.staff.id);
    expect(done.bill.status).toBe("approved");
    expect(done.bill.acknowledged_warnings).toEqual(tick);
  });

  it("is noticed when the first one's Ref No. was shortened by hand", async () => {
    const [first] = await readIn([hazeldene({ invoice_number: "HAZ/2026/12/0004567" })]);
    await saveBillEdits(w.ctx, first.id, { version: first.version, patch: { ref_number: "0004567" } }, w.staff.id);
    // the emailed copy of the same invoice arrives a day later, and is read with the full number again
    const [second] = await readIn([hazeldene({ invoice_number: "HAZ/2026/12/0004567" })]);

    const detail = (await getBillDetail(w.ctx, w.store, second.id))!;
    expect(detail.issues.map((i) => i.code)).toEqual(["duplicate_in_app"]);
    expect(detail.issues[0].message).toContain("Ref No. 0004567");
    expect(detail.duplicates.map((d) => d.id)).toEqual([first.id]);
  });

  it("is noticed when this bill's own Ref No. is shortened on screen to the tail of the other's", async () => {
    const [first] = await readIn([hazeldene({ invoice_number: "HZ-000987654" })]);
    const [second] = await readIn([hazeldene({ invoice_number: "PO-55 / HZ-000987654" })]);
    expect(await codes(second.id)).toEqual([]); // two different numbers as they were read

    const saved = await saveBillEdits(w.ctx, second.id, { version: second.version, patch: { ref_number: "987654" } }, w.staff.id);
    expect(saved.issues.map((i) => i.code)).toEqual(["duplicate_in_app"]);
    expect((await getBillDetail(w.ctx, w.store, second.id))!.duplicates.map((d) => d.id)).toEqual([first.id]);
  });

  it("leaves a different invoice from the same supplier alone", async () => {
    await readIn([hazeldene({ invoice_number: "INV-00123" })]);
    const [second] = await readIn([hazeldene({ invoice_number: "INV-00124" })]);
    const detail = (await getBillDetail(w.ctx, w.store, second.id))!;
    expect(detail.issues).toEqual([]);
    expect(detail.duplicates).toEqual([]);
  });

  it("does not count a discarded bill, or another supplier's bill with the same number", async () => {
    const [thrownOut] = await readIn([hazeldene({ invoice_number: "INV-00123" })]);
    await discardBill(w.ctx, thrownOut.id, "Scanned twice", w.staff.id);
    await readIn([hazeldene({ invoice_number: "INV.00123", supplier_name: "Visy Board", supplier_abn: "53 004 085 616" })]);
    const [second] = await readIn([hazeldene({ invoice_number: "INV 00123" })]);
    expect(second.supplier_list_id).toBe(SUP);
    expect(await codes(second.id)).toEqual([]);
  });

  it("looks back 400 days by invoice date for a reworked number, and any distance for the very same Ref No.", async () => {
    // an invoice from eighteen months ago, and this month's with the number written differently: too far apart to be one document
    const [old] = await readIn([hazeldene({ invoice_number: "INV-00123", invoice_date: "2025-06-01", invoice_date_printed: "01/06/2025" })]);
    const [recent] = await readIn([hazeldene({ invoice_number: "INV 00123" })]);
    expect((await codes(recent.id)).filter((c) => c === "duplicate_in_app")).toEqual([]);

    // the very same Ref No. is a duplicate however old the other bill is
    const [same] = await readIn([hazeldene({ invoice_number: "INV-00123" })]);
    const detail = (await getBillDetail(w.ctx, w.store, same.id))!;
    expect(detail.issues.map((i) => i.code)).toContain("duplicate_in_app");
    expect(detail.duplicates.map((d) => d.id)).toContain(old.id);
  });

  it("counts the 400 days back from the bill's own invoice date when that is earlier than today", () => {
    expect(DUPLICATE_WINDOW_DAYS).toBe(400);
    expect(duplicateWindowStart({ invoice_date: "2026-12-03" }, "2026-12-14")).toBe("2025-10-29");
    expect(duplicateWindowStart({ invoice_date: null }, "2026-12-14")).toBe("2025-11-09");
    // a date in the future (a misread year) does not pull the window forward past today
    expect(duplicateWindowStart({ invoice_date: "2027-12-03" }, "2026-12-14")).toBe("2025-11-09");
    expect(duplicateWindowStart({ invoice_date: "not a date" }, "2026-12-14")).toBe("2025-11-09");
  });

  it("asks the database for the supplier's bills once each way, never for a bill with no supplier, and caps the list", async () => {
    const [bill] = await readIn([hazeldene({ invoice_number: "INV-00123" })]);
    const bySupplierRef = vi.spyOn(w.repo, "findBillsBySupplierRef");
    const recent = vi.spyOn(w.repo, "listSupplierBillsSince");

    await billsToCheckAgainst(w.ctx, bill);
    expect(bySupplierRef).toHaveBeenCalledTimes(1);
    expect(recent).toHaveBeenCalledWith(SUP, "2025-10-29", { excludeBillId: bill.id, limit: DUPLICATE_SEARCH_LIMIT });

    expect(await billsToCheckAgainst(w.ctx, { ...bill, supplier_list_id: null })).toEqual([]);
    expect(recent).toHaveBeenCalledTimes(1);
  });

  it("hands each other bill over once, same-numbered ones first, and never the bill itself", async () => {
    const [a] = await readIn([hazeldene({ invoice_number: "INV-00123" })]);
    const [b] = await readIn([hazeldene({ invoice_number: "INV-00200" })]);
    const [c] = await readIn([hazeldene({ invoice_number: "INV-00123" })]);
    const others = await billsToCheckAgainst(w.ctx, c);
    expect(others.map((o) => o.id)).toEqual([a.id, b.id]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("the business itself is never the supplier of its own bills", () => {
  /** A company file that holds the business as a supplier record too (it buys from a sister company, say). */
  async function withOwnRecord(world: TestWorld): Promise<void> {
    await world.repo.syncSuppliers([supplier({ list_id: "S-OWN", name: "G&T Chickens", company_name: BUSINESS, abn: BUSINESS_ABN.replace(/\s/g, "") })], false);
  }
  /** The reader took the "bill to" block for the supplier's: the business's own name and ABN, and no bill-to name. */
  const misread = (over: Partial<ExtractedInvoice> = {}) => hazeldene({ supplier_name: BUSINESS, supplier_abn: BUSINESS_ABN, bill_to_name: null, ...over });

  /** What the reviewer does next: chooses Hazeldene's (the screen then rebuilds the lines with its coding) and approves. */
  async function chooseAndApprove(bill: BillWithLines): Promise<BillWithLines> {
    const chosen = await saveBillEdits(w.ctx, bill.id, { version: bill.version, patch: { supplier_list_id: SUP } }, w.staff.id);
    const rebuilt = await rederiveBill(w.ctx, bill.id, { version: chosen.bill.version, line_mode: "summary" }, w.staff.id);
    const warnings = rebuilt.issues.filter((i) => i.level === "warning");
    expect(warnings.map((i) => i.code)).toEqual(["abn_mismatch"]); // the business's ABN is not the one Reckon has for Hazeldene's
    // (a tick is the key of the warning as the reviewer was shown it)
    return (await approveBill(w.ctx, bill.id, { version: rebuilt.bill.version, patch: {}, acknowledged: warnings.map((i) => i.key ?? i.code) }, w.staff.id)).bill;
  }

  it("is not picked when a document is read with the business's own name and ABN as the supplier's", async () => {
    await withOwnRecord(w);
    const [bill] = await readIn([misread()]);
    expect(bill.supplier_list_id).toBeNull();
    expect(await codes(bill.id)).toContain("supplier_missing");
  });

  it("would be picked by its ABN if the app did not know who the business is", async () => {
    // the same reading in an app with BUSINESS_NAME and BUSINESS_ABN left empty: this is what the setting prevents
    const blind = await world({ BUSINESS_NAME: "", BUSINESS_ABN: "" });
    await withOwnRecord(blind);
    const [bill] = await readInto(blind, [misread()]);
    expect(bill.supplier_list_id).toBe("S-OWN");
  });

  it("is not picked by name alone either, when only the name is set", async () => {
    const nameOnly = await world({ BUSINESS_ABN: "" });
    await withOwnRecord(nameOnly);
    const [bill] = await readInto(nameOnly, [misread({ supplier_abn: null })]);
    expect(bill.supplier_list_id).toBeNull();
  });

  it("is not offered to the reviewer as a likely supplier", async () => {
    await withOwnRecord(w);
    const [bill] = await readIn([misread()]);
    const detail = (await getBillDetail(w.ctx, w.store, bill.id))!;
    expect(detail.candidates.map((c) => c.list_id)).not.toContain("S-OWN");
  });

  it("is not remembered as another name for the supplier the reviewer then chooses", async () => {
    const [bill] = await readIn([misread()]);
    expect(bill.supplier_list_id).toBeNull();
    const done = await chooseAndApprove(bill);
    expect(done.status).toBe("approved");
    expect(await w.repo.listAliases()).toEqual([]);

    // so the next document misread the same way is not sent to Hazeldene's by itself
    const [next] = await readIn([misread({ invoice_number: "INV-2002" })]);
    expect(next.supplier_list_id).toBeNull();
  });

  it("keeps a real trading name the reviewer matched, without the business's own ABN beside it", async () => {
    // the supplier's name was read properly, but the ABN was taken from the "bill to" block
    const [bill] = await readIn([hazeldene({ supplier_name: "Hazeldene Farm Fresh", supplier_abn: BUSINESS_ABN, bill_to_name: null })]);
    expect(bill.supplier_list_id).toBeNull();
    expect((await chooseAndApprove(bill)).status).toBe("approved");
    expect(await w.repo.listAliases()).toMatchObject([{ alias: normaliseName("Hazeldene Farm Fresh"), abn: null, supplier_list_id: SUP }]);
  });

  it("tells the reviewer when a document is addressed to somebody else, by the name in the hosting settings", async () => {
    const [bill] = await readIn([hazeldene({ bill_to_name: "Flemington Poultry Traders" })]);
    const detail = (await getBillDetail(w.ctx, w.store, bill.id))!;
    expect(detail.issues.map((i) => i.code)).toEqual(["addressed_to_other"]);
    expect(detail.issues[0].message).toContain(BUSINESS);
  });
});
