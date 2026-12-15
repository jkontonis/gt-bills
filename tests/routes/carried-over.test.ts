/**
 * The second repair round (LINES-GSTFREE), after the second attack, through the routes: a document is uploaded, read,
 * opened, approved, taken back and discarded the way the screens do it.
 *
 *   1. A line that reads as money carried over from an earlier invoice is asked about every month, in each of the
 *      wordings Australian statements use, after it was ticked and approved once (which teaches the app the line), and
 *      on Hazeldene's, whose usual tax code is GST-free.
 *   2. A remembered line counts as a person's coding only while an approval stands behind it. A bill approved with a
 *      "Sundry adjustment" coded GST-free, then discarded, or taken back to be checked, or approved again without that
 *      line, no longer vouches for it: next month's "Sundry adjustment" is asked about again.
 *
 * (What each check says, case by case: tests/bills/carried-over.test.ts and tests/bills/learn-standing.test.ts.)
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
import { POST as discardRoute } from "@/app/api/bills/[id]/discard/route";
import { POST as restoreRoute } from "@/app/api/bills/[id]/restore/route";
import { GET as getBillRoute, PUT as putBillRoute } from "@/app/api/bills/[id]/route";
import { POST as unapproveRoute } from "@/app/api/bills/[id]/unapprove/route";
import { POST as readRoute } from "@/app/api/documents/[id]/read/route";
import { POST as registerRoute } from "@/app/api/documents/route";
import type { BillDetail, ReadDocumentResponse, RegisterDocumentResponse, SaveBillResponse } from "@/lib/api/types";
import type { ExtractedInvoice } from "@/lib/extract/types";
import type { Issue } from "@/lib/types";
import { bytes, codeHazeldene, exLine, fakeReader, hazeldene, world } from "../service/helpers";
import { params, read, request, signedInAs } from "./helpers";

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

async function open(invoice: ExtractedInvoice): Promise<BillDetail> {
  const name = `carried-${++fileNumber}.pdf`;
  const content = bytes(`%PDF-1.4 carried over ${fileNumber}`);
  const path = h.world.store.put(content, name);
  const registered = await registerRoute(request("POST", "/api/documents", { body: { storage_path: path, file_name: name, content_type: "application/pdf", size_bytes: content.length } }));
  const { document } = await read<RegisterDocumentResponse>(registered);
  h.reader = fakeReader([invoice]);
  const answer = await read<ReadDocumentResponse>(await readRoute(request("POST", `/api/documents/${document.id}/read`), params({ id: document.id })));
  h.world.tick();
  return detail(answer.bill_ids[0]);
}
const detail = async (id: string) => read<BillDetail>(await getBillRoute(request("GET", `/api/bills/${id}`), params({ id })));
const codes = (issues: Issue[] | undefined) => (issues ?? []).map((i) => `${i.level}:${i.code}`);
const ticks = (issues: Issue[] | undefined) => (issues ?? []).filter((i) => i.level === "warning").map((i) => i.key ?? i.code);
const UNMARKED = "warning:gst_free_part_unexplained";

/** Approves the bill as the screen shows it, with every warning ticked; answers the approved bill. */
async function approveTicked(d: Pick<BillDetail, "bill" | "issues">): Promise<SaveBillResponse> {
  const res = await approveRoute(request("POST", `/api/bills/${d.bill.id}/approve`, { body: { version: d.bill.version, patch: {}, acknowledged: ticks(d.issues) } }), params({ id: d.bill.id }));
  expect(res.status).toBe(200);
  h.world.tick();
  return read<SaveBillResponse>(res);
}
const unapprove = async (id: string) => {
  const res = await unapproveRoute(request("POST", `/api/bills/${id}/unapprove`), params({ id }));
  expect(res.status).toBe(200);
  h.world.tick();
  return read<SaveBillResponse>(res);
};
const discard = async (id: string, reason: string) => {
  const res = await discardRoute(request("POST", `/api/bills/${id}/discard`, { body: { reason } }), params({ id }));
  expect(res.status).toBe(200);
  h.world.tick();
};

/** The month's invoice: `words` for $`owing`, beside $300.00 of cartons with GST $30.00. */
const cartons = exLine({ description: "Cartons 20kg", amount: 300, gst_treatment: "taxable", amount_includes_gst: false });
const month = (invoiceNumber: string, words: string, owing: number) =>
  hazeldene({ invoice_number: invoiceNumber, subtotal_ex_gst: null, gst_total: 30, total_inc_gst: owing + 330, lines: [exLine({ description: words, amount: owing, amount_includes_gst: false }), cartons] });

describe("a line that reads as carried over is asked about every month, through the routes", () => {
  const wordings = [
    "Balance brought forward",
    "Brought forward",
    "Brought fwd",
    "B/F",
    "B/Fwd balance",
    "Amount brought forward",
    "Carried forward",
    "Balance due",
    "Balance from last statement",
    "Previous invoice",
    "Prev. balance",
    "Opening bal",
    "Amount overdue",
    "Past due",
    "Unpaid invoice INV-1001",
    "Outstanding",
    "Last month's account",
  ];

  it.each(wordings)('"%s": ticked and approved in October, asked about again in November', async (words) => {
    await codeHazeldene(h.world.repo, { line_mode: "lines" });
    const october = await open(month("OCT", words, 500));
    expect(codes(october.issues)).toEqual([UNMARKED]);
    await approveTicked(october);
    // what that approval taught: the line is remembered, GST-free, and the approval still stands
    const rules = await h.world.repo.listLineRules(october.bill.supplier_list_id!);
    expect(rules.filter((r) => r.tax_code === "NCF").length).toBe(1);

    const november = await open(month("NOV", words, 730));
    expect(november.bill.lines.map((l) => [l.amount_ex_cents, l.tax_code])).toEqual([
      [73000, "NCF"],
      [30000, "NCG"],
    ]);
    expect(codes(november.issues)).toEqual([UNMARKED]);
    expect(november.issues?.[0].message).toContain(`Line 1 (${words}), $730.00, is treated as GST-free because the GST ($30.00) only covers $300.00.`);
    const bare = await approveRoute(request("POST", `/api/bills/${november.bill.id}/approve`, { body: { version: november.bill.version, patch: {}, acknowledged: [] } }), params({ id: november.bill.id }));
    expect(bare.status).toBe(422);
  });

  it.each(wordings)('"%s": on Hazeldene\'s, whose usual tax code is GST-free, asked about the first time', async (words) => {
    await codeHazeldene(h.world.repo, { line_mode: "lines", default_tax_code: "NCF" });
    const d = await open(month("NCF", words, 500));
    expect(codes(d.issues)).toEqual([UNMARKED]);
    // the everyday invoice of the same supplier still has nothing to tick
    const everyday = await open(
      hazeldene({ invoice_number: "NCF-W", subtotal_ex_gst: 4300, gst_total: 30, total_inc_gst: 4330, lines: [exLine({ description: "Whole birds size 16", amount: 4000, amount_includes_gst: false }), cartons] }),
    );
    expect(everyday.issues).toEqual([]);
  });
});

describe("a remembered line counts only while an approval stands behind it", () => {
  const adjustment = (invoiceNumber: string, owing: number) => month(invoiceNumber, "Sundry adjustment", owing);
  /** October's bill, ticked and approved: the app now remembers "sundry adjustment" as GST-free. */
  async function octoberApproved() {
    await codeHazeldene(h.world.repo, { line_mode: "lines" });
    const october = await open(adjustment("SA-10", 500));
    expect(codes(october.issues)).toEqual([UNMARKED]);
    const approved = await approveTicked(october);
    expect((await h.world.repo.listLineRules(approved.bill.supplier_list_id!)).map((r) => `${r.match_text}=${r.tax_code}`)).toContain("sundry adjustment=NCF");
    return approved.bill;
  }
  let novembers = 0;
  /** November's invoice (a new one each time it is asked for, so no two are copies of each other). */
  const november = () => open(adjustment(`SA-11-${++novembers}`, 640));

  it("while October's approval stands, November's adjustment has nothing to tick (the everyday case still holds)", async () => {
    await octoberApproved();
    expect((await november()).issues).toEqual([]);
  });

  it("October in Reckon: the approval stands", async () => {
    const october = await octoberApproved();
    expect(await h.world.repo.claimBill(october.id)).not.toBeNull();
    expect(await h.world.repo.transitionBill(october.id, ["posting"], "posted", { reckon_txn_id: "TXN-SA-10", reckon_total_cents: october.total_cents, posted_at: h.world.ctx.now().toISOString() })).not.toBeNull();
    expect((await november()).issues).toEqual([]);
  });

  it("October approved, then discarded: November's adjustment is asked about again", async () => {
    const october = await octoberApproved();
    await discard(october.id, "entered against the wrong invoice");
    // the remembered line is still there; no approval stands behind it
    expect((await h.world.repo.listLineRules(october.supplier_list_id!)).map((r) => `${r.match_text}=${r.tax_code}`)).toContain("sundry adjustment=NCF");
    const d = await november();
    expect(codes(d.issues)).toEqual([UNMARKED]);
    expect(d.issues?.[0].message).toContain("Line 1 (Sundry adjustment), $640.00, is treated as GST-free");
  });

  it("October approved, taken back to be checked, then discarded: asked about again", async () => {
    const october = await octoberApproved();
    await unapprove(october.id);
    await discard(october.id, "the adjustment was last month's balance");
    expect(codes((await november()).issues)).toEqual([UNMARKED]);
  });

  it("October taken back to be checked and left there: asked about again until it is approved again", async () => {
    const october = await octoberApproved();
    const back = await unapprove(october.id);
    expect(codes((await november()).issues)).toEqual([UNMARKED]);
    // approved again as it stands: it vouches for the line once more
    await approveTicked(await detail(back.bill.id));
    expect((await november()).issues).toEqual([]);
  });

  it("October taken back and approved again without the adjustment line: asked about again", async () => {
    const october = await octoberApproved();
    const back = await unapprove(october.id);
    // the person sees the adjustment was last month's balance, removes the line and takes it off the total
    const cartonsOnly = back.bill.lines.filter((l) => l.description !== "Sundry adjustment").map((l, i) => ({ ...l, position: i }));
    const put = await putBillRoute(request("PUT", `/api/bills/${back.bill.id}`, { body: { version: back.bill.version, patch: { total_cents: 33000 }, lines: cartonsOnly } }), params({ id: back.bill.id }));
    expect(put.status).toBe(200);
    const saved = await read<SaveBillResponse>(put);
    expect(saved.bill.lines.map((l) => l.description)).toEqual(["Cartons 20kg"]);
    await approveTicked(saved);
    expect((await h.world.repo.getBill(october.id))!.status).toBe("approved");
    const d = await november();
    expect(codes(d.issues)).toEqual([UNMARKED]);
  });

  it("October discarded, then restored and approved again: it vouches for the line once more", async () => {
    const october = await octoberApproved();
    await discard(october.id, "by mistake");
    expect(codes((await november()).issues)).toEqual([UNMARKED]);
    const restored = await restoreRoute(request("POST", `/api/bills/${october.id}/restore`), params({ id: october.id }));
    expect(restored.status).toBe(200);
    await approveTicked(await detail(october.id));
    expect((await november()).issues).toEqual([]);
  });

  it("an earlier approval that still stands vouches for the line when the latest one is discarded", async () => {
    await octoberApproved();
    // September's bill with the same adjustment, approved after October's (so it is the latest), then discarded
    const september = await open(adjustment("SA-09", 450));
    expect(september.issues).toEqual([]); // October stands behind it
    const approved = await approveTicked(september);
    await discard(approved.bill.id, "a copy");
    expect((await november()).issues).toEqual([]);
  });
});
