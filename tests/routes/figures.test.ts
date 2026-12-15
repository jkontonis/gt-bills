/**
 * Review findings M-1 and M-4, through the routes: a document is uploaded, read, opened and approved the way the
 * screens do it. What the reader did not find on the document is never passed off as read, and nothing built on it
 * can be approved until a person has been told and has said so.
 *
 * (What each check says, case by case, is in tests/bills/figures.test.ts.)
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  who: { staff: null, email: null } as { staff: unknown; email: string | null },
  world: null as unknown as import("../service/helpers").TestWorld,
  reader: null as unknown as import("../service/helpers").FakeReader,
}));

vi.mock("@/lib/supabase/server", () => ({
  currentStaff: async () => h.who,
  supabaseAdmin: () => {
    throw new Error("there is no database in this test");
  },
  supabaseServer: async () => {
    throw new Error("there is no database in this test");
  },
}));
vi.mock("@/lib/app/ctx", () => ({ serverCtx: () => h.world.ctx }));
vi.mock("@/lib/intake", async (original) => {
  const real = await original<typeof import("@/lib/intake")>();
  return {
    ...real,
    supabaseDocStore: () => h.world.store,
    readDocumentIntoBills: (ctx: Parameters<typeof real.readDocumentIntoBills>[0], store: Parameters<typeof real.readDocumentIntoBills>[1], id: string, staffId: string) =>
      real.readDocumentIntoBills(ctx, store, id, staffId, { read: h.reader.read }),
  };
});

import { POST as approveRoute } from "@/app/api/bills/[id]/approve/route";
import { GET as getBillRoute, PUT as putBillRoute } from "@/app/api/bills/[id]/route";
import { POST as readRoute } from "@/app/api/documents/[id]/read/route";
import { POST as registerRoute } from "@/app/api/documents/route";
import type { BillDetail, ReadDocumentResponse, RegisterDocumentResponse, SaveBillResponse } from "@/lib/api/types";
import type { ExtractedInvoice } from "@/lib/extract/types";
import type { Issue } from "@/lib/types";
import { draftFromBill, figuresShown, totalsNotes } from "@/components/review/editorModel";
import { forTheBrowser, getBillDetail } from "@/lib/bills/service";
import { bytes, codeHazeldene, exLine, fakeReader, hazeldene, world } from "../service/helpers";
import { params, read, refused, request, signedInAs } from "./helpers";

let fileNumber = 0;

beforeEach(async () => {
  h.world = await world();
  h.who = signedInAs(h.world.staff);
  vi.stubEnv("ANTHROPIC_BASE_URL", "http://127.0.0.1:9");
  vi.stubEnv("ANTHROPIC_API_KEY", "test");
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** Uploads a file, registers it and has it read, all through the routes; answers the bill as the review screen gets it. */
async function open(invoice: ExtractedInvoice): Promise<BillDetail> {
  const name = `invoice-${++fileNumber}.pdf`;
  const content = bytes(`%PDF-1.4 figures ${fileNumber}`);
  const path = h.world.store.put(content, name);
  const registered = await registerRoute(request("POST", "/api/documents", { body: { storage_path: path, file_name: name, content_type: "application/pdf", size_bytes: content.length } }));
  const { document } = await read<RegisterDocumentResponse>(registered);
  h.reader = fakeReader([invoice]);
  const answer = await read<ReadDocumentResponse>(await readRoute(request("POST", `/api/documents/${document.id}/read`), params({ id: document.id })));
  h.world.tick();
  return detail(answer.bill_ids[0]);
}
const detail = async (id: string) => read<BillDetail>(await getBillRoute(request("GET", `/api/bills/${id}`), params({ id })));
const approve = (id: string, version: number, acknowledged: string[]) =>
  approveRoute(request("POST", `/api/bills/${id}/approve`, { body: { version, patch: {}, acknowledged } }), params({ id }));
const codes = (issues: Issue[] | undefined) => (issues ?? []).map((i) => `${i.level}:${i.code}`);
/** What the screen sends for the warnings a person has ticked. */
const ticks = (issues: Issue[] | undefined, ...only: string[]) => (issues ?? []).filter((i) => i.level === "warning" && (only.length === 0 || only.includes(i.code))).map((i) => i.key ?? i.code);
const money = (d: BillDetail) => d.bill.lines.map((l) => [l.amount_ex_cents, l.gst_cents, l.tax_code]);

/** Approving with nothing ticked is refused with the checks; with these warnings ticked it goes through. */
async function approvedOnlyOnceTicked(d: BillDetail, expected: string[]) {
  expect(codes(d.issues)).toEqual(expected);
  const no = await refused(await approve(d.bill.id, d.bill.version, []), 422);
  expect(no.code).toBe("not_approvable");
  expect(codes(no.issues as Issue[])).toEqual(expected);
  expect((await h.world.repo.getBill(d.bill.id))!.status).toBe("needs_review");

  const now = await detail(d.bill.id);
  const yes = await approve(now.bill.id, now.bill.version, ticks(now.issues));
  expect(yes.status).toBe(200);
  expect((await read<SaveBillResponse>(yes)).bill.status).toBe("approved");
}

// the reviewers' document for M-1: subtotal $1,000.00, total $1,050.00 and no GST printed
const noGst = (over: Partial<ExtractedInvoice> = {}) => hazeldene({ invoice_number: `M1-${fileNumber + 1}`, subtotal_ex_gst: 1000, gst_total: null, total_inc_gst: 1050, lines: [], ...over });

describe("M-1 through the routes: a GST the reader did not find", () => {
  it("is not made up: the bill is stored with no GST, and cannot be approved however much is ticked", async () => {
    await codeHazeldene(h.world.repo);
    const d = await open(noGst({ lines: [exLine({ description: "Goods", amount: 1000 })] }));
    expect([d.bill.subtotal_cents, d.bill.gst_cents, d.bill.total_cents]).toEqual([100000, null, 105000]);
    expect(money(d)).toEqual([[105000, 0, null]]);
    expect(codes(d.issues)).toEqual(["error:line_no_tax_code", "warning:reading_lines_mismatch"]);

    const no = await refused(await approve(d.bill.id, d.bill.version, ticks(d.issues)), 422);
    expect(no.code).toBe("not_approvable");
    expect((await h.world.repo.getBill(d.bill.id))!.status).toBe("needs_review");
  });

  it("claimed through the supplier's usual tax code, it has to be confirmed by a person before the bill can go", async () => {
    await codeHazeldene(h.world.repo, { default_tax_code: "NCG" });
    const d = await open(noGst());
    expect(d.bill.gst_cents).toBeNull();
    expect(money(d)).toEqual([[95455, 9545, "NCG"]]);
    expect(d.issues?.[0].message).toContain("The reader did not find a GST amount on this document, but this bill claims $95.45 of GST.");
    await approvedOnlyOnceTicked(d, ["warning:gst_not_on_document"]);
  });

  it("typed in by the reviewer, the summary line follows it and the GST is theirs to confirm", async () => {
    await codeHazeldene(h.world.repo);
    const d = await open(noGst({ total_inc_gst: 1100 }));
    expect(codes(d.issues)).toEqual(["error:line_no_tax_code"]);
    // the way out the message gives: the GST the document shows goes into the GST box
    const saved = await read<SaveBillResponse>(await putBillRoute(request("PUT", `/api/bills/${d.bill.id}`, { body: { version: d.bill.version, patch: { gst_cents: 10000 } } }), params({ id: d.bill.id })));
    expect(saved.bill.lines.map((l) => [l.amount_ex_cents, l.gst_cents, l.tax_code])).toEqual([[100000, 10000, "NCG"]]);
    await approvedOnlyOnceTicked(await detail(d.bill.id), ["warning:gst_not_on_document"]);
  });

  it("a total the reader did not find is added up, marked as such, and has to be confirmed", async () => {
    await codeHazeldene(h.world.repo);
    const d = await open(hazeldene({ invoice_number: "M1-T", subtotal_ex_gst: 1000, gst_total: 100, total_inc_gst: null, lines: [] }));
    expect([d.bill.subtotal_cents, d.bill.gst_cents, d.bill.total_cents]).toEqual([100000, 10000, 110000]);
    await approvedOnlyOnceTicked(d, ["warning:total_not_read"]);
  });
});

describe("M-4 through the routes: what a summary bill codes GST-free", () => {
  it("a balance brought forward read into the total: the $500.00 coded GST-free has to be looked at", async () => {
    await codeHazeldene(h.world.repo);
    const lines = [exLine({ description: "Balance brought forward", amount: 500 }), exLine({ description: "Usage", amount: 300, gst_treatment: "taxable", amount_includes_gst: false })];
    const d = await open(hazeldene({ invoice_number: "M4-A", subtotal_ex_gst: null, gst_total: 30, total_inc_gst: 830, lines }));
    expect(money(d)).toEqual([
      [30000, 3000, "NCG"],
      [50000, 0, "NCF"],
    ]);
    expect(d.issues?.[0].message).toContain("$500.00 of this bill is treated as GST-free, because the GST ($30.00) only covers $300.00.");
    await approvedOnlyOnceTicked(d, ["warning:gst_free_part_unexplained"]);
  });

  it("corrected on screen, the warning goes with the figure", async () => {
    await codeHazeldene(h.world.repo);
    const d = await open(hazeldene({ invoice_number: "M4-B", subtotal_ex_gst: null, gst_total: 30, total_inc_gst: 830, lines: [] }));
    expect(codes(d.issues)).toEqual(["warning:gst_free_part_unexplained"]);
    const saved = await read<SaveBillResponse>(await putBillRoute(request("PUT", `/api/bills/${d.bill.id}`, { body: { version: d.bill.version, patch: { total_cents: 33000 } } }), params({ id: d.bill.id })));
    expect(saved.bill.lines.map((l) => [l.amount_ex_cents, l.gst_cents, l.tax_code])).toEqual([[30000, 3000, "NCG"]]);
    expect(saved.issues).toEqual([]);
  });

  // The repair of M-4: the same reading on a supplier whose bills are entered line by line. The balance row lands as
  // a line of its own, coded GST-free only because the GST does not cover it. It used to be approved with nothing asked.
  for (const [what, usage] of [
    ["the usage line marked taxable", { gst_treatment: "taxable" as const, amount_includes_gst: false }],
    ["the usage line carrying its own GST", { gst_amount: 30 }],
  ] as const) {
    it(`line by line, a balance brought forward coded GST-free has to be looked at (${what})`, async () => {
      await codeHazeldene(h.world.repo, { line_mode: "lines" });
      const lines = [exLine({ description: "Balance brought forward", amount: 500 }), exLine({ description: "Usage and supply", amount: 300, ...usage })];
      const d = await open(hazeldene({ invoice_number: `M4-L-${fileNumber}`, subtotal_ex_gst: null, gst_total: 30, total_inc_gst: 830, lines }));
      expect(d.bill.line_mode).toBe("lines");
      expect(money(d)).toEqual([
        [50000, 0, "NCF"],
        [30000, 3000, "NCG"],
      ]);
      expect(d.issues?.[0].message).toContain("Line 1 (Balance brought forward), $500.00, is treated as GST-free because the GST ($30.00) only covers $300.00.");
      expect(d.issues?.[0].line).toBe(0);
      await approvedOnlyOnceTicked(d, ["warning:gst_free_part_unexplained"]);
    });
  }

  it("line by line, the tick is for the amount: a changed GST-free line asks again", async () => {
    await codeHazeldene(h.world.repo, { line_mode: "lines" });
    const lines = [exLine({ description: "Balance brought forward", amount: 500 }), exLine({ description: "Usage and supply", amount: 300, gst_treatment: "taxable", amount_includes_gst: false })];
    const d = await open(hazeldene({ invoice_number: "M4-L-T", subtotal_ex_gst: null, gst_total: 30, total_inc_gst: 830, lines }));
    const tick = ticks(d.issues);
    // the reviewer changes the balance line to $400.00 and the total to $730.00 with the old tick: refused
    const patch = { total_cents: 73000 };
    const changed = d.bill.lines.map((l) => ({ ...l, amount_ex_cents: l.position === 0 ? 40000 : l.amount_ex_cents }));
    const no = await refused(
      await approveRoute(request("POST", `/api/bills/${d.bill.id}/approve`, { body: { version: d.bill.version, patch, lines: changed, acknowledged: tick } }), params({ id: d.bill.id })),
      422,
    );
    expect(codes(no.issues as Issue[])).toEqual(["warning:gst_free_part_unexplained"]);
    expect((no.issues as Issue[])[0].message).toContain("$400.00");
    // and a GST-free line the document does mark GST-free asks nothing
    const eggs = { ...lines[0], description: "Eggs 700g", gst_treatment: "gst_free" as const };
    const marked = await open(hazeldene({ invoice_number: "M4-L-M", subtotal_ex_gst: null, gst_total: 30, total_inc_gst: 830, lines: [eggs, lines[1]] }));
    expect(marked.issues).toEqual([]);
    // Changed in the second repair round (LINES-GSTFREE, after the second attack): this used to be the balance row itself,
    // marked GST-free. A row that reads as carried over from an earlier invoice is asked about however it is marked.
    const balanceMarked = await open(hazeldene({ invoice_number: "M4-L-B", subtotal_ex_gst: null, gst_total: 30, total_inc_gst: 830, lines: [{ ...lines[0], gst_treatment: "gst_free" }, lines[1]] }));
    expect(codes(balanceMarked.issues)).toEqual(["warning:gst_free_part_unexplained"]);
    expect(balanceMarked.issues?.[0].message).toContain("Line 1 (Balance brought forward), $500.00, is treated as GST-free");
  });

  it("an amount due that is not the total is pointed out before the bill can go", async () => {
    await codeHazeldene(h.world.repo);
    const d = await open(hazeldene({ invoice_number: "M4-C", amount_due: 610 }));
    expect(d.issues?.[0].message).toContain("The amount due on the document was read as $610.00, which is more than the total here ($110.00).");
    await approvedOnlyOnceTicked(d, ["warning:amount_due_differs"]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The second repair round (LINES-GSTFREE): a line-by-line supplier of whole birds (GST-free) and cartons (taxable)
// whose invoices mark only the cartons. The birds are asked about once; from then on they are remembered as GST-free
// and the weekly invoice, whatever its amounts, has nothing to tick. A balance brought forward is asked about each time.
// ---------------------------------------------------------------------------------------------------------------------
describe("LINES-GSTFREE through the routes: the weekly poultry invoice", () => {
  const weekly = (invoiceNumber: string, birds: number, cartons: number, first = "Whole birds size 16") =>
    hazeldene({
      invoice_number: invoiceNumber,
      subtotal_ex_gst: birds + cartons,
      gst_total: cartons / 10,
      total_inc_gst: birds + cartons + cartons / 10,
      lines: [exLine({ description: first, amount: birds, amount_includes_gst: false }), exLine({ description: "Cartons 20kg", amount: cartons, amount_includes_gst: false, gst_treatment: "taxable" })],
    });

  it("asks about the birds on the first invoice only; the next weeks' go through with nothing to tick", async () => {
    await codeHazeldene(h.world.repo, { line_mode: "lines" });
    const first = await open(weekly("W-1", 4000, 200));
    expect(money(first)).toEqual([
      [400000, 0, "NCF"],
      [20000, 2000, "NCG"],
    ]);
    expect(first.issues?.[0].message).toContain("Line 1 (Whole birds size 16), $4,000.00, is treated as GST-free because the GST ($20.00) only covers $200.00.");
    await approvedOnlyOnceTicked(first, ["warning:gst_free_part_unexplained"]);

    for (const [number, birds, cartons, description] of [
      ["W-2", 3650.4, 310, "Whole birds size 16"],
      ["W-3", 5120, 90, "WHOLE BIRDS SIZE 14"],
    ] as const) {
      const next = await open(weekly(number, birds, cartons, description));
      expect(next.bill.lines.map((l) => l.tax_code), number).toEqual(["NCF", "NCG"]);
      expect(next.issues, number).toEqual([]);
      const yes = await approve(next.bill.id, next.bill.version, []);
      expect(yes.status, number).toBe(200);
    }
  });

  it("with the supplier's usual tax code set to GST-free, even the first invoice has nothing to tick", async () => {
    await codeHazeldene(h.world.repo, { line_mode: "lines", default_tax_code: "NCF" });
    const first = await open(weekly("W-D", 4000, 200));
    expect(money(first)).toEqual([
      [400000, 0, "NCF"],
      [20000, 2000, "NCG"],
    ]);
    expect(first.issues).toEqual([]);
  });

  it("a balance brought forward ticked once is asked about again the next month", async () => {
    await codeHazeldene(h.world.repo, { line_mode: "lines" });
    const usage = exLine({ description: "Usage and supply", amount: 300, gst_treatment: "taxable", amount_includes_gst: false });
    const month = (invoiceNumber: string, owing: number) =>
      hazeldene({ invoice_number: invoiceNumber, subtotal_ex_gst: null, gst_total: 30, total_inc_gst: owing + 330, lines: [exLine({ description: "Balance brought forward", amount: owing }), usage] });
    const october = await open(month("B-10", 500));
    await approvedOnlyOnceTicked(october, ["warning:gst_free_part_unexplained"]);
    // what that approval taught: the line is remembered, GST-free
    expect((await h.world.repo.listLineRules(october.bill.supplier_list_id!)).some((r) => r.match_text === "balance brought forward" && r.tax_code === "NCF")).toBe(true);

    const november = await open(month("B-11", 730));
    expect(money(november)).toEqual([
      [73000, 0, "NCF"],
      [30000, 3000, "NCG"],
    ]);
    expect(november.issues?.[0].message).toContain("Line 1 (Balance brought forward), $730.00, is treated as GST-free because the GST ($30.00) only covers $300.00.");
    await approvedOnlyOnceTicked(november, ["warning:gst_free_part_unexplained"]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The repair round: the "Not read from the document" marks under the totals, on a bill as the page first shows it.
// The page sends the bill without its reading (forTheBrowser); the marks used to be worked out from that reading and so
// never showed until a save brought an API answer, and went again on the next refresh.
// ---------------------------------------------------------------------------------------------------------------------
describe("the marks under the totals, on a bill opened from the page", () => {
  const marksAsOpened = async (id: string) => {
    const loaded = await getBillDetail(h.world.ctx, h.world.store, id);
    const sent = forTheBrowser(loaded!);
    expect(sent.bill.extraction).toBeNull(); // the reading stays on the server
    return totalsNotes(figuresShown(sent), draftFromBill(sent.bill));
  };

  it("a GST and a subtotal not read are marked, and so is a total that was added up", async () => {
    await codeHazeldene(h.world.repo, { default_tax_code: "NCG" });
    const noGstRead = await open(noGst());
    expect(await marksAsOpened(noGstRead.bill.id)).toEqual({ subtotal: null, gst: "None read from the document", total: null });

    const addedUp = await open(hazeldene({ invoice_number: "M1-T2", subtotal_ex_gst: 1000, gst_total: 100, total_inc_gst: null, lines: [] }));
    expect(await marksAsOpened(addedUp.bill.id)).toEqual({ subtotal: null, gst: null, total: "Not read from the document: the subtotal plus the GST" });

    const noSubtotal = await open(hazeldene({ invoice_number: "M1-S", subtotal_ex_gst: null, gst_total: 10, total_inc_gst: 110, lines: [] }));
    expect(await marksAsOpened(noSubtotal.bill.id)).toEqual({ subtotal: "None read from the document", gst: null, total: null });
  });

  it("the same marks as the API answer gives, and none for a document whose figures were all read", async () => {
    await codeHazeldene(h.world.repo);
    const d = await open(hazeldene({ invoice_number: "M1-ALL" }));
    expect(d.figures_read).toEqual({ subtotalCents: 10000, gstCents: 1000, totalCents: 11000, amountDueCents: null, gstOnLines: false });
    expect(await marksAsOpened(d.bill.id)).toEqual({ subtotal: null, gst: null, total: null });
    const typed = await open(noGst({ invoice_number: "M1-API" }));
    expect(totalsNotes(figuresShown(typed), draftFromBill(typed.bill))).toEqual(await marksAsOpened(typed.bill.id));
  });
});
