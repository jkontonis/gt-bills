/**
 * Learning, end to end: after a person chooses how a first-time supplier's bill is coded and approves it, the next
 * invoice from that supplier arrives already coded. Two readings from the same supplier go through the same calls
 * the routes make (register, read, save, rebuild, approve), on the in-memory Repo.
 *
 *   summary mode   the next bill is coded by the supplier's defaults, which the first approval set
 *   lines mode     the next bill arrives line by line, each line coded the way the same kind of line was before
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { codingDecided, defaultsFromBill } from "@/lib/bills/learn";
import { approveBill, getBillDetail, rederiveBill, saveBillEdits } from "@/lib/bills/service";
import type { ExtractedInvoice } from "@/lib/extract/types";
import { readDocumentIntoBills, registerDocument } from "@/lib/intake";
import type { SaveBillResponse } from "@/lib/api/types";
import type { BillWithLines, NewBillLine } from "@/lib/types";
import { bill as makeBill, billLine, settings, supplierSettings } from "../bills/helpers";
import { ACC_FREIGHT, ACC_POULTRY, ACC_TAXED, SUP, bytes, exLine, fakeReader, invoice, world, type TestWorld } from "./helpers";

const VISY = "S-VISY";
const CLASS_PLANT = "80000030-1700000030";

let w: TestWorld;
let fileNumber = 0;

beforeEach(async () => {
  w = await world();
  vi.stubEnv("ANTHROPIC_BASE_URL", "http://127.0.0.1:9");
  vi.stubEnv("ANTHROPIC_API_KEY", "test");
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function readIn(inv: ExtractedInvoice): Promise<BillWithLines> {
  const content = bytes(`%PDF-1.4 learning ${++fileNumber}`);
  const name = `learning-${fileNumber}.pdf`;
  const path = w.store.put(content, name);
  const outcome = await registerDocument(w.ctx, w.store, { storage_path: path, file_name: name, content_type: "application/pdf", size_bytes: content.length }, w.staff.id);
  if (!("document" in outcome)) throw new Error("expected the file to be registered");
  const answer = await readDocumentIntoBills(w.ctx, w.store, outcome.document.id, w.staff.id, { read: fakeReader([inv]).read });
  w.tick();
  expect(answer.bill_ids).toHaveLength(1);
  return (await w.repo.getBill(answer.bill_ids[0]))!;
}

/** An invoice from Visy Board, a supplier in Reckon that the app has never seen a bill from. */
function visy(over: Partial<ExtractedInvoice> = {}): ExtractedInvoice {
  return invoice({
    supplier_name: "Visy Board Pty Ltd",
    supplier_abn: "53 004 085 616",
    invoice_number: `V-${7000 + ++fileNumber}`,
    subtotal_ex_gst: 200,
    gst_total: 20,
    total_inc_gst: 220,
    lines: [
      exLine({ description: "Cartons 10kg printed", quantity: 500, unit_price: 0.36, amount: 180, amount_includes_gst: false, gst_treatment: "taxable" }),
      exLine({ description: "Delivery", amount: 20, amount_includes_gst: false, gst_treatment: "taxable" }),
    ],
    ...over,
  });
}

const asNew = (bill: BillWithLines): NewBillLine[] => bill.lines.map(({ id: _id, bill_id: _bill, ...rest }) => rest);
const issueCodes = async (id: string) => (await getBillDetail(w.ctx, w.store, id))!.issues.map((i) => `${i.level}:${i.code}`);
const coding = (bill: BillWithLines) => bill.lines.map((l) => [l.description, l.account_list_id, l.tax_code, l.class_list_id]);
const eventTypes = async (id: string) => (await w.repo.listEvents(id)).map((e) => e.type);

/** Approves the bill as it stands, ticking whatever warnings it carries. */
async function approve(bill: BillWithLines, lines?: NewBillLine[]): Promise<SaveBillResponse> {
  const now = (await w.repo.getBill(bill.id))!;
  // (a tick is the key of the warning as the reviewer was shown it: see lib/bills/ticks)
  const ticks = (await getBillDetail(w.ctx, w.store, bill.id))!.issues.filter((i) => i.level === "warning").map((i) => i.key ?? i.code);
  return approveBill(w.ctx, bill.id, { version: now.version, patch: {}, lines, acknowledged: ticks }, w.staff.id);
}

// ---------------------------------------------------------------------------------------------------------------------
describe("a first-time supplier coded as a summary", () => {
  it("first arrives with nothing chosen, and cannot be approved until an account is", async () => {
    const first = await readIn(visy());
    expect(first.supplier_list_id).toBe(VISY);
    expect(first.line_mode).toBe("summary");
    expect(coding(first)).toEqual([[`Invoice ${first.invoice_number}: goods and services with GST`, null, "NCG", null]]);
    expect(await issueCodes(first.id)).toEqual(["error:line_no_account"]);
  });

  it("arrives already coded the second time, once the first has been coded and approved", async () => {
    const first = await readIn(visy());
    const approved = await approve(first, asNew(first).map((l) => ({ ...l, account_list_id: ACC_TAXED })));
    expect(approved.bill.status).toBe("approved");

    // what the app now knows about Visy
    expect(await w.repo.getSupplierSettings(VISY)).toMatchObject({ line_mode: "summary", default_account_list_id: ACC_TAXED, default_class_list_id: null, default_tax_code: null });

    const second = await readIn(visy({ subtotal_ex_gst: 300, gst_total: 30, total_inc_gst: 330, lines: [exLine({ description: "Cartons 10kg printed", quantity: 750, unit_price: 0.4, amount: 300, amount_includes_gst: false, gst_treatment: "taxable" })] }));
    expect(second.line_mode).toBe("summary");
    expect(coding(second)).toEqual([[`Invoice ${second.invoice_number}: goods and services with GST`, ACC_TAXED, "NCG", null]]);
    expect(second.lines.map((l) => [l.amount_ex_cents, l.gst_cents])).toEqual([[30000, 3000]]);
    // nothing left to choose: it can be approved as it arrived
    expect(await issueCodes(second.id)).toEqual([]);
    expect((await approve(second)).bill.status).toBe("approved");
  });

  it("says in the bill's history what was remembered, in words staff can read", async () => {
    const first = await readIn(visy());
    await approve(first, asNew(first).map((l) => ({ ...l, account_list_id: ACC_TAXED, class_list_id: CLASS_PLANT })));
    expect(await eventTypes(first.id)).toEqual(["read", "edited", "approved", "coding_remembered"]);
    const event = (await w.repo.listEvents(first.id)).at(-1)!;
    expect(event.actor_name).toBe("Mary Office");
    expect(event.detail).toBe("This supplier's next bills will arrive coded to the account Packaging and the class Plant. This can be changed on the supplier's page under Suppliers.");
  });

  it("remembers the class with the account, and codes both lines of a part-taxable invoice with them", async () => {
    const first = await readIn(visy());
    await approve(first, asNew(first).map((l) => ({ ...l, account_list_id: ACC_TAXED, class_list_id: CLASS_PLANT })));

    // the second invoice has a GST-free pallet deposit on it as well
    const second = await readIn(
      visy({
        subtotal_ex_gst: 250,
        gst_total: 20,
        total_inc_gst: 270,
        lines: [exLine({ description: "Cartons 10kg printed", amount: 200, amount_includes_gst: false, gst_treatment: "taxable" }), exLine({ description: "Pallet deposit", amount: 50, amount_includes_gst: false, gst_treatment: "gst_free" })],
      }),
    );
    expect(second.lines.map((l) => [l.amount_ex_cents, l.gst_cents, l.tax_code, l.account_list_id, l.class_list_id])).toEqual([
      [20000, 2000, "NCG", ACC_TAXED, CLASS_PLANT],
      [5000, 0, "NCF", ACC_TAXED, CLASS_PLANT],
    ]);
    expect((await issueCodes(second.id)).filter((c) => c.startsWith("error:"))).toEqual([]);
  });

  it("remembers the tax code too when the document states no GST, since nothing else says how it is taxed", async () => {
    // a grower who is not registered for GST: the invoice shows a total and nothing about GST
    const plain = (over: Partial<ExtractedInvoice> = {}) => visy({ subtotal_ex_gst: null, gst_total: null, total_inc_gst: 500, lines: [exLine({ description: "Hay bales", amount: 500 })], ...over });
    const first = await readIn(plain());
    expect(coding(first)).toEqual([[`Invoice ${first.invoice_number}: goods and services`, null, null, null]]);
    expect(await issueCodes(first.id)).toEqual(["error:line_no_account", "error:line_no_tax_code"]);

    await approve(first, asNew(first).map((l) => ({ ...l, account_list_id: ACC_FREIGHT, tax_code: "NCF" })));
    expect(await w.repo.getSupplierSettings(VISY)).toMatchObject({ default_account_list_id: ACC_FREIGHT, default_tax_code: "NCF" });

    const second = await readIn(plain({ total_inc_gst: 750, lines: [exLine({ description: "Hay bales", amount: 750 })] }));
    expect(second.lines.map((l) => [l.amount_ex_cents, l.gst_cents, l.tax_code, l.account_list_id])).toEqual([[75000, 0, "NCF", ACC_FREIGHT]]);
    expect(await issueCodes(second.id)).toEqual([]);
  });

  it("leaves the tax code to each invoice when the first one stated its GST and the everyday code was used", async () => {
    const first = await readIn(visy());
    await approve(first, asNew(first).map((l) => ({ ...l, account_list_id: ACC_TAXED })));
    expect((await w.repo.getSupplierSettings(VISY))!.default_tax_code).toBeNull();
    // so a later GST-free invoice from the same supplier is still coded GST-free, to the account learnt
    const second = await readIn(visy({ subtotal_ex_gst: 80, gst_total: 0, total_inc_gst: 80, lines: [exLine({ description: "Pallet deposit", amount: 80, amount_includes_gst: false, gst_treatment: "gst_free" })] }));
    expect(second.lines.map((l) => [l.amount_ex_cents, l.gst_cents, l.tax_code, l.account_list_id])).toEqual([[8000, 0, "NCF", ACC_TAXED]]);
  });

  it("remembers a tax code the reviewer chose in place of the everyday one", async () => {
    // a supplier of equipment: the reviewer codes it to the capital purchases tax code
    const first = await readIn(visy());
    await approve(first, asNew(first).map((l) => ({ ...l, account_list_id: ACC_FREIGHT, tax_code: "CAG" })));
    expect(await w.repo.getSupplierSettings(VISY)).toMatchObject({ default_account_list_id: ACC_FREIGHT, default_tax_code: "CAG" });
    const second = await readIn(visy());
    expect(coding(second)).toEqual([[`Invoice ${second.invoice_number}: goods and services with GST`, ACC_FREIGHT, "CAG", null]]);
    expect(await issueCodes(second.id)).toEqual([]);
  });

  it("guesses nothing when the two lines of the first bill went to different accounts", async () => {
    const mixed = () =>
      visy({
        subtotal_ex_gst: 250,
        gst_total: 20,
        total_inc_gst: 270,
        lines: [exLine({ description: "Cartons", amount: 200, amount_includes_gst: false, gst_treatment: "taxable" }), exLine({ description: "Pallet deposit", amount: 50, amount_includes_gst: false, gst_treatment: "gst_free" })],
      });
    const first = await readIn(mixed());
    await approve(first, asNew(first).map((l) => ({ ...l, account_list_id: l.position === 0 ? ACC_TAXED : ACC_FREIGHT })));
    expect(await w.repo.getSupplierSettings(VISY)).toBeNull();
    expect(await eventTypes(first.id)).not.toContain("coding_remembered");
    const second = await readIn(mixed());
    expect(second.lines.map((l) => l.account_list_id)).toEqual([null, null]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("a first-time supplier coded line by line", () => {
  /** What the reviewer does with the first bill: shows every line, codes each one, approves. */
  async function codeLineByLine(first: BillWithLines): Promise<SaveBillResponse> {
    const byLine = await rederiveBill(w.ctx, first.id, { version: first.version, line_mode: "lines" }, w.staff.id);
    expect(coding(byLine.bill)).toEqual([
      ["Cartons 10kg printed", null, "NCG", null],
      ["Delivery", null, "NCG", null],
    ]);
    const coded = asNew(byLine.bill).map((l) => (l.description === "Delivery" ? { ...l, account_list_id: ACC_FREIGHT } : { ...l, account_list_id: ACC_TAXED, class_list_id: CLASS_PLANT }));
    return approve(byLine.bill, coded);
  }

  it("arrives line by line and already coded the second time", async () => {
    const first = await readIn(visy());
    expect((await codeLineByLine(first)).bill.status).toBe("approved");

    expect(await w.repo.getSupplierSettings(VISY)).toMatchObject({ line_mode: "lines", default_account_list_id: null });
    expect((await w.repo.listLineRules(VISY)).map((r) => [r.match_text, r.account_list_id, r.tax_code, r.class_list_id]).sort()).toEqual([
      ["cartons printed", ACC_TAXED, "NCG", CLASS_PLANT],
      ["delivery", ACC_FREIGHT, "NCG", null],
    ]);

    // next month's invoice: the same two kinds of line, in the other order, with different quantities and amounts
    const second = await readIn(
      visy({
        subtotal_ex_gst: 385,
        gst_total: 38.5,
        total_inc_gst: 423.5,
        lines: [
          exLine({ description: "DELIVERY", amount: 25, amount_includes_gst: false, gst_treatment: "taxable" }),
          exLine({ description: "Cartons 10kg printed", quantity: 1000, unit_price: 0.36, amount: 360, amount_includes_gst: false, gst_treatment: "taxable" }),
        ],
      }),
    );
    expect(second.line_mode).toBe("lines");
    expect(coding(second)).toEqual([
      ["DELIVERY", ACC_FREIGHT, "NCG", null],
      ["Cartons 10kg printed", ACC_TAXED, "NCG", CLASS_PLANT],
    ]);
    expect(await issueCodes(second.id)).toEqual([]);
    expect((await approve(second)).bill.status).toBe("approved");
  });

  it("says in the history that the supplier's bills will now arrive line by line", async () => {
    const first = await readIn(visy());
    await codeLineByLine(first);
    const event = (await w.repo.listEvents(first.id)).at(-1)!;
    expect(event.type).toBe("coding_remembered");
    expect(event.detail).toMatch(/^This supplier's next bills will arrive with every invoice line shown/);
  });

  it("leaves a kind of line it has not seen before for the reviewer, and learns that one too", async () => {
    const first = await readIn(visy());
    await codeLineByLine(first);
    const withNew = () =>
      visy({
        subtotal_ex_gst: 230,
        gst_total: 23,
        total_inc_gst: 253,
        lines: [
          exLine({ description: "Cartons 10kg printed", amount: 180, amount_includes_gst: false, gst_treatment: "taxable" }),
          exLine({ description: "Printing plate charge", amount: 50, amount_includes_gst: false, gst_treatment: "taxable" }),
        ],
      });
    const second = await readIn(withNew());
    expect(coding(second)).toEqual([
      ["Cartons 10kg printed", ACC_TAXED, "NCG", CLASS_PLANT],
      ["Printing plate charge", null, "NCG", null],
    ]);
    expect(await issueCodes(second.id)).toEqual(["error:line_no_account"]);
    await approve(second, asNew(second).map((l) => (l.account_list_id ? l : { ...l, account_list_id: ACC_POULTRY })));

    const third = await readIn(withNew());
    expect(coding(third)).toEqual([
      ["Cartons 10kg printed", ACC_TAXED, "NCG", CLASS_PLANT],
      ["Printing plate charge", ACC_POULTRY, "NCG", null],
    ]);
    expect(await issueCodes(third.id)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("a supplier the app could not put a name to the first time", () => {
  it("is recognised and coded the second time, after the reviewer chose it once", async () => {
    // the letterhead carries a trading name Reckon does not have, and no ABN
    const trading = (over: Partial<ExtractedInvoice> = {}) => visy({ supplier_name: "Northside Carton Co", supplier_abn: null, ...over });
    const first = await readIn(trading());
    expect(first.supplier_list_id).toBeNull();
    expect(await issueCodes(first.id)).toContain("error:supplier_missing");

    // the reviewer chooses Visy (the screen then rebuilds the lines for that supplier), picks the account and approves
    const chosen = await saveBillEdits(w.ctx, first.id, { version: first.version, patch: { supplier_list_id: VISY } }, w.staff.id);
    const rebuilt = await rederiveBill(w.ctx, first.id, { version: chosen.bill.version, line_mode: "summary" }, w.staff.id);
    const done = await approve(rebuilt.bill, asNew(rebuilt.bill).map((l) => ({ ...l, account_list_id: ACC_TAXED })));
    expect(done.bill.status).toBe("approved");

    const second = await readIn(trading());
    expect(second.supplier_list_id).toBe(VISY);
    expect(second.lines.map((l) => [l.account_list_id, l.tax_code])).toEqual([[ACC_TAXED, "NCG"]]);
    expect((await issueCodes(second.id)).filter((c) => c.startsWith("error:"))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("what is already settled for a supplier is not changed by a later bill", () => {
  it("keeps the usual account a person set on the supplier's page when one bill is coded differently", async () => {
    await w.repo.saveSupplierSettings(VISY, { default_account_list_id: ACC_TAXED });
    const first = await readIn(visy());
    expect(first.lines[0].account_list_id).toBe(ACC_TAXED);
    await approve(first, asNew(first).map((l) => ({ ...l, account_list_id: ACC_FREIGHT, class_list_id: CLASS_PLANT, tax_code: "CAG" })));
    expect(await w.repo.getSupplierSettings(VISY)).toMatchObject({ default_account_list_id: ACC_TAXED, default_class_list_id: null, default_tax_code: null, line_mode: "summary" });
    expect(await eventTypes(first.id)).not.toContain("coding_remembered");
  });

  it("keeps what the first bill taught when the second is coded differently", async () => {
    const first = await readIn(visy());
    await approve(first, asNew(first).map((l) => ({ ...l, account_list_id: ACC_TAXED })));
    const second = await readIn(visy());
    await approve(second, asNew(second).map((l) => ({ ...l, account_list_id: ACC_FREIGHT })));
    expect((await w.repo.getSupplierSettings(VISY))!.default_account_list_id).toBe(ACC_TAXED);
  });

  it("does not switch a supplier to line by line because one bill was entered that way", async () => {
    await w.repo.saveSupplierSettings(VISY, { default_account_list_id: ACC_TAXED });
    const first = await readIn(visy());
    const byLine = await rederiveBill(w.ctx, first.id, { version: first.version, line_mode: "lines" }, w.staff.id);
    await approve(byLine.bill);
    expect((await w.repo.getSupplierSettings(VISY))!.line_mode).toBe("summary");
    // the lines themselves are still remembered, for the day the supplier is switched over
    expect((await w.repo.listLineRules(VISY)).length).toBe(2);
  });

  it("still learns the coding for a supplier that only has bank details or reading notes on file", async () => {
    await w.repo.saveSupplierSettings(VISY, { notes: "Totals are at the bottom of page 2.", bank_bsb: "063000", bank_account: "12345678" });
    const first = await readIn(visy());
    await approve(first, asNew(first).map((l) => ({ ...l, account_list_id: ACC_TAXED })));
    expect(await w.repo.getSupplierSettings(VISY)).toMatchObject({ default_account_list_id: ACC_TAXED, notes: "Totals are at the bottom of page 2.", bank_bsb: "063000" });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("defaultsFromBill", () => {
  const house = settings();
  const summary = (over: Parameters<typeof makeBill>[0] = {}) => makeBill({ line_mode: "summary", ...over });

  it("teaches nothing without a supplier, without lines, or once the coding is settled", () => {
    expect(defaultsFromBill(summary({ supplier_list_id: null }), null, house)).toBeNull();
    expect(defaultsFromBill(summary({ lines: [] }), null, house)).toBeNull();
    for (const known of [supplierSettings(), supplierSettings({ default_account_list_id: null, line_mode: "lines" }), supplierSettings({ default_account_list_id: null, default_class_list_id: CLASS_PLANT }), supplierSettings({ default_account_list_id: null, default_tax_code: "NCF" })]) {
      expect(codingDecided(known)).toBe(true);
      expect(defaultsFromBill(summary(), known, house)).toBeNull();
    }
    expect(codingDecided(null)).toBe(false);
    expect(codingDecided(supplierSettings({ default_account_list_id: null, notes: "x", bank_bsb: "063000", default_tax_code: "  " }))).toBe(false);
  });

  it("teaches the account from a summary bill, and only what its lines agree on", () => {
    expect(defaultsFromBill(summary(), null, house)).toEqual({ default_account_list_id: ACC_POULTRY });
    const two = summary({ lines: [billLine({ class_list_id: CLASS_PLANT }), billLine({ position: 1, tax_code: "NCF", gst_cents: 0, account_list_id: ACC_FREIGHT, class_list_id: CLASS_PLANT })] });
    expect(defaultsFromBill(two, null, house)).toEqual({ default_class_list_id: CLASS_PLANT });
    expect(defaultsFromBill(summary({ lines: [billLine({ account_list_id: null })] }), null, house)).toBeNull();
    expect(defaultsFromBill(summary({ lines: [billLine({ target: "item", account_list_id: null, item_list_id: "80000020-1700000020" })] }), null, house)).toBeNull();
  });

  it("teaches a tax code only when the document states no GST or the code is not an everyday one", () => {
    expect(defaultsFromBill(summary({ gst_cents: null }), null, house)).toEqual({ default_account_list_id: ACC_POULTRY, default_tax_code: "NCG" });
    expect(defaultsFromBill(summary({ lines: [billLine({ tax_code: "CAG" })] }), null, house)).toEqual({ default_account_list_id: ACC_POULTRY, default_tax_code: "CAG" });
    expect(defaultsFromBill(summary({ lines: [billLine({ tax_code: "ncg" })] }), null, house)).toEqual({ default_account_list_id: ACC_POULTRY });
    expect(defaultsFromBill(summary({ gst_cents: null, lines: [billLine({ tax_code: null })] }), null, house)).toEqual({ default_account_list_id: ACC_POULTRY });
  });

  it("teaches only the mode from a bill entered line by line", () => {
    expect(defaultsFromBill(makeBill({ line_mode: "lines" }), null, house)).toEqual({ line_mode: "lines" });
    expect(defaultsFromBill(makeBill({ line_mode: "lines" }), supplierSettings({ default_account_list_id: null, notes: "Read page 2" }), house)).toEqual({ line_mode: "lines" });
  });
});

// (the supplier used throughout is not Hazeldene's, which other tests give a usual account)
void SUP;
