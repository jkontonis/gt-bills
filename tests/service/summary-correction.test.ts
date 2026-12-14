/**
 * Correcting a summary bill, the way staff do it: put the figure right, the lines follow, approve.
 *
 * A bill is stored in "summary" mode with one or two lines built from its total and GST. Before this was wired up, a
 * reviewer who corrected a misread total was left with lines that no longer added up and had to redo the sum by hand
 * on every line. These tests go through the same calls the routes make, on the in-memory Repo.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { approveBill, getBillDetail, rederiveBill, saveBillEdits } from "@/lib/bills/service";
import type { ExtractedInvoice } from "@/lib/extract/types";
import { readDocumentIntoBills, registerDocument } from "@/lib/intake";
import type { BillWithLines, NewBillLine } from "@/lib/types";
import { ACC_FREIGHT, ACC_POULTRY, SUP, bytes, codeHazeldene, exLine, fakeReader, hazeldene, world, type TestWorld } from "./helpers";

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
  const content = bytes(`%PDF-1.4 summary correction ${++fileNumber}`);
  const name = `summary-${fileNumber}.pdf`;
  const path = w.store.put(content, name);
  const outcome = await registerDocument(w.ctx, w.store, { storage_path: path, file_name: name, content_type: "application/pdf", size_bytes: content.length }, w.staff.id);
  if (!("document" in outcome)) throw new Error("expected the file to be registered");
  const answer = await readDocumentIntoBills(w.ctx, w.store, outcome.document.id, w.staff.id, { read: fakeReader([inv]).read });
  w.tick();
  return (await w.repo.getBill(answer.bill_ids[0]))!;
}

const asNew = (bill: BillWithLines): NewBillLine[] => bill.lines.map(({ id: _id, bill_id: _bill, ...rest }) => rest);
const figures = (bill: BillWithLines) => bill.lines.map((l) => [l.amount_ex_cents, l.gst_cents, l.tax_code, l.account_list_id]);
const errors = (issues: { level: string; code: string }[]) => issues.filter((i) => i.level === "error").map((i) => i.code);
const fresh = async (id: string) => (await w.repo.getBill(id))!;

/**
 * Hazeldene's invoice for $110.00 ($100.00 + $10.00 GST) on which the reader put the decimal point of the total in
 * the wrong place: $1,100.00. The subtotal, the GST and the one line were read correctly.
 */
const misreadTotal = (over: Partial<ExtractedInvoice> = {}) => hazeldene({ invoice_number: `INV-${2000 + ++fileNumber}`, total_inc_gst: 1100, ...over });

describe("a summary bill whose total was misread", () => {
  beforeEach(async () => {
    await codeHazeldene(w.repo);
  });

  it("arrives built from the wrong total, and says so", async () => {
    const bill = await readIn(misreadTotal());
    expect(bill.line_mode).toBe("summary");
    expect(bill.total_cents).toBe(110000);
    // $10.00 of GST covers $100.00, so the other $990.00 of the misread total sits on a GST-free line
    expect(figures(bill)).toEqual([
      [10000, 1000, "NCG", ACC_POULTRY],
      [99000, 0, "NCF", ACC_POULTRY],
    ]);
    const detail = (await getBillDetail(w.ctx, w.store, bill.id))!;
    expect(errors(detail.issues)).toEqual(["totals_inconsistent"]);
    expect(detail.issues.map((i) => i.code)).toContain("reading_lines_mismatch");
  });

  it("is put right by correcting the total: the lines follow and nothing is left to fix", async () => {
    const bill = await readIn(misreadTotal());
    // what the screen sends when only the total box was changed and the lines were not touched: no lines at all
    const saved = await saveBillEdits(w.ctx, bill.id, { version: bill.version, patch: { total_cents: 11000 } }, w.staff.id);

    expect(saved.bill.total_cents).toBe(11000);
    expect(figures(saved.bill)).toEqual([[10000, 1000, "NCG", ACC_POULTRY]]);
    expect(saved.issues).toEqual([]);
    expect((await w.repo.listEvents(bill.id)).at(-1)).toMatchObject({ type: "edited", detail: "Changed: total, lines." });
  });

  it("can then be approved", async () => {
    const bill = await readIn(misreadTotal());
    const saved = await saveBillEdits(w.ctx, bill.id, { version: bill.version, patch: { total_cents: 11000 } }, w.staff.id);
    const done = await approveBill(w.ctx, bill.id, { version: saved.bill.version, patch: {}, acknowledged: [] }, w.staff.id);
    expect(done.bill.status).toBe("approved");
    expect(figures(done.bill)).toEqual([[10000, 1000, "NCG", ACC_POULTRY]]);
  });

  it("can be corrected and approved in one go", async () => {
    const bill = await readIn(misreadTotal());
    const done = await approveBill(w.ctx, bill.id, { version: bill.version, patch: { total_cents: 11000 }, acknowledged: [] }, w.staff.id);
    expect(done.bill.status).toBe("approved");
    expect(done.bill.total_cents).toBe(11000);
    expect(figures(done.bill)).toEqual([[10000, 1000, "NCG", ACC_POULTRY]]);
    expect(done.issues).toEqual([]);
  });

  it("follows when the screen sends the lines back unchanged along with the new total", async () => {
    const bill = await readIn(misreadTotal());
    const saved = await saveBillEdits(w.ctx, bill.id, { version: bill.version, patch: { total_cents: 11000 }, lines: asNew(bill) }, w.staff.id);
    expect(figures(saved.bill)).toEqual([[10000, 1000, "NCG", ACC_POULTRY]]);
    expect(saved.issues).toEqual([]);
  });

  it("stores the lines the screen worked out when it sends new ones with the new total", async () => {
    const bill = await readIn(misreadTotal());
    // the screen follows the figure as it is typed and sends what it showed: one line, which the reviewer also recoded
    const shown: NewBillLine[] = [{ ...asNew(bill)[0], description: "December birds", account_list_id: ACC_FREIGHT }];
    const saved = await saveBillEdits(w.ctx, bill.id, { version: bill.version, patch: { total_cents: 11000 }, lines: shown }, w.staff.id);
    expect(saved.bill.lines.map((l) => [l.description, l.amount_ex_cents, l.gst_cents, l.account_list_id])).toEqual([["December birds", 10000, 1000, ACC_FREIGHT]]);
    expect(saved.issues).toEqual([]);
  });

  it("keeps a bill that had been approved out of the send list until it is approved again as corrected", async () => {
    const good = await readIn(hazeldene({ invoice_number: "INV-3001" }));
    const approved = await approveBill(w.ctx, good.id, { version: good.version, patch: {}, acknowledged: [] }, w.staff.id);
    const saved = await saveBillEdits(w.ctx, good.id, { version: approved.bill.version, patch: { total_cents: 13200, gst_cents: 1200, subtotal_cents: 12000 } }, w.staff.id);
    expect(saved.bill.status).toBe("needs_review");
    expect(figures(saved.bill)).toEqual([[12000, 1200, "NCG", ACC_POULTRY]]);
    expect(saved.issues.filter((i) => i.level === "error")).toEqual([]);
  });
});

describe("what the reviewer chose on a summary line", () => {
  it("is kept when the figures are corrected afterwards", async () => {
    // a supplier the app knows nothing about yet: the summary line arrives with no account
    const bill = await readIn(misreadTotal());
    expect(figures(bill).map((f) => f[3])).toEqual([null, null]);
    const coded = await saveBillEdits(w.ctx, bill.id, { version: bill.version, patch: {}, lines: asNew(bill).map((l) => ({ ...l, account_list_id: ACC_FREIGHT, tax_code: l.tax_code === "NCG" ? "CAG" : l.tax_code })) }, w.staff.id);
    expect(errors(coded.issues)).toEqual(["totals_inconsistent"]);

    const saved = await saveBillEdits(w.ctx, bill.id, { version: coded.bill.version, patch: { total_cents: 11000 } }, w.staff.id);
    expect(figures(saved.bill)).toEqual([[10000, 1000, "CAG", ACC_FREIGHT]]);
    expect(saved.issues).toEqual([]);
  });

  it("is kept when the GST is corrected, on both lines", async () => {
    await codeHazeldene(w.repo);
    // $160.00 in all: $100.00 of birds with $10.00 GST and a $50.00 GST-free deposit. The reader took the GST as $1.00.
    const bill = await readIn(
      hazeldene({
        invoice_number: "INV-4001",
        subtotal_ex_gst: 150,
        gst_total: 1,
        total_inc_gst: 160,
        lines: [exLine({ description: "Whole birds", amount: 100, amount_includes_gst: false, gst_treatment: "taxable" }), exLine({ description: "Pallet deposit", amount: 50, amount_includes_gst: false, gst_treatment: "gst_free" })],
      }),
    );
    expect(figures(bill)).toEqual([
      [1000, 100, "NCG", ACC_POULTRY],
      [14900, 0, "NCF", ACC_POULTRY],
    ]);
    const coded = await saveBillEdits(w.ctx, bill.id, { version: bill.version, patch: {}, lines: asNew(bill).map((l) => (l.position === 1 ? { ...l, account_list_id: ACC_FREIGHT, description: "Deposits" } : l)) }, w.staff.id);

    const saved = await saveBillEdits(w.ctx, bill.id, { version: coded.bill.version, patch: { gst_cents: 1000 } }, w.staff.id);
    expect(saved.bill.lines.map((l) => [l.description, l.amount_ex_cents, l.gst_cents, l.tax_code, l.account_list_id])).toEqual([
      ["Invoice INV-4001: goods and services with GST", 10000, 1000, "NCG", ACC_POULTRY],
      ["Deposits", 5000, 0, "NCF", ACC_FREIGHT],
    ]);
    expect(errors(saved.issues)).toEqual([]);
  });
});

describe("lines that are a person's own work are not rebuilt", () => {
  beforeEach(async () => {
    await codeHazeldene(w.repo);
  });

  it("a bill entered line by line keeps its lines when its total changes", async () => {
    const bill = await readIn(hazeldene({ invoice_number: "INV-5001" }));
    const byLine = await rederiveBill(w.ctx, bill.id, { version: bill.version, line_mode: "lines" }, w.staff.id);
    const saved = await saveBillEdits(w.ctx, bill.id, { version: byLine.bill.version, patch: { total_cents: 13200, gst_cents: 1200 } }, w.staff.id);
    expect(figures(saved.bill)).toEqual(figures(byLine.bill));
    expect(errors(saved.issues)).toEqual(["total_mismatch", "gst_mismatch"]);
  });

  it("a summary the reviewer has split between three accounts keeps its lines", async () => {
    const bill = await readIn(hazeldene({ invoice_number: "INV-5002" }));
    const [one] = asNew(bill);
    const split: NewBillLine[] = [
      { ...one, position: 0, amount_ex_cents: 5000, gst_cents: 500 },
      { ...one, position: 1, amount_ex_cents: 3000, gst_cents: 300, account_list_id: ACC_FREIGHT },
      { ...one, position: 2, amount_ex_cents: 2000, gst_cents: 200 },
    ];
    const reshaped = await saveBillEdits(w.ctx, bill.id, { version: bill.version, patch: {}, lines: split }, w.staff.id);
    const saved = await saveBillEdits(w.ctx, bill.id, { version: reshaped.bill.version, patch: { total_cents: 13200 } }, w.staff.id);
    expect(figures(saved.bill)).toEqual(figures(reshaped.bill));
    expect(errors(saved.issues)).toContain("total_mismatch");
  });

  it("a save that changes neither figure leaves the lines alone", async () => {
    const bill = await readIn(hazeldene({ invoice_number: "INV-5003" }));
    const getRefData = vi.spyOn(w.repo, "getRefData");
    const saved = await saveBillEdits(w.ctx, bill.id, { version: bill.version, patch: { memo: "Checked", total_cents: bill.total_cents, gst_cents: bill.gst_cents } }, w.staff.id);
    expect(figures(saved.bill)).toEqual(figures(bill));
    expect((await w.repo.listEvents(bill.id)).at(-1)).toMatchObject({ detail: "Changed: memo." });
    // (and nothing was fetched to work lines out with: only the checks afterwards asked for the lists)
    expect(getRefData).toHaveBeenCalledTimes(1);
  });
});

describe("rebuilding the lines of a bill whose figures were corrected", () => {
  beforeEach(async () => {
    await codeHazeldene(w.repo);
  });

  it("uses the corrected total, not the one first read", async () => {
    const bill = await readIn(misreadTotal());
    const corrected = await saveBillEdits(w.ctx, bill.id, { version: bill.version, patch: { total_cents: 11000 } }, w.staff.id);

    // choosing the supplier again, or pressing the summary button, rebuilds from the stored reading
    const rebuilt = await rederiveBill(w.ctx, bill.id, { version: corrected.bill.version, line_mode: "summary" }, w.staff.id);
    expect(figures(rebuilt.bill)).toEqual([[10000, 1000, "NCG", ACC_POULTRY]]);
    expect(rebuilt.issues).toEqual([]);

    // and the same going to every line and back
    const byLine = await rederiveBill(w.ctx, bill.id, { version: rebuilt.bill.version, line_mode: "lines" }, w.staff.id);
    expect(figures(byLine.bill)).toEqual([[10000, 1000, "NCG", ACC_POULTRY]]);
    expect(byLine.issues).toEqual([]);
    const back = await rederiveBill(w.ctx, bill.id, { version: byLine.bill.version, line_mode: "summary" }, w.staff.id);
    expect(figures(back.bill)).toEqual([[10000, 1000, "NCG", ACC_POULTRY]]);
  });

  it("applies when the supplier is chosen after the figure was corrected", async () => {
    // read with no supplier matched, total misread; the reviewer fixes the total first and picks the supplier second
    const bill = await readIn(misreadTotal({ supplier_name: "H. C. F.", supplier_abn: null }));
    expect(bill.supplier_list_id).toBeNull();
    const corrected = await saveBillEdits(w.ctx, bill.id, { version: bill.version, patch: { total_cents: 11000 } }, w.staff.id);
    expect(figures(corrected.bill)).toEqual([[10000, 1000, "NCG", null]]);

    const chosen = await saveBillEdits(w.ctx, bill.id, { version: corrected.bill.version, patch: { supplier_list_id: SUP } }, w.staff.id);
    const rebuilt = await rederiveBill(w.ctx, bill.id, { version: chosen.bill.version, line_mode: "summary" }, w.staff.id);
    expect(figures(rebuilt.bill)).toEqual([[10000, 1000, "NCG", ACC_POULTRY]]);
    expect(errors(rebuilt.issues)).toEqual([]);
    expect((await fresh(bill.id)).total_cents).toBe(11000);
  });
});
