/**
 * Second repair round, R8-CRAFTED, through the routes: the tick for "another document like this one is already in the
 * app" is recorded for the documents the warning points at when the bill is approved, and no others.
 *
 * The approve route takes the key of each ticked warning. A key naming more documents than the warning points at is
 * accepted (a screen loaded while a copy since thrown out was still there sends one), but the tick is recorded for
 * the documents that are copies now. So a document named in the key that is not a copy today, and whose Ref No. is
 * later changed to this bill's, is a new possible duplicate at the send, and the bill is held for a person to look at.
 *
 * The routes are called the way Next calls them, with the in-memory Repo and the mock of Reckon underneath.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  who: { staff: null, email: null } as { staff: unknown; email: string | null },
  ctx: null as unknown as import("@/lib/app/ctx").Ctx,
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
vi.mock("@/lib/app/ctx", () => ({ serverCtx: () => h.ctx }));
// these bills come from no uploaded file, so the review screen asks the file store for nothing
vi.mock("@/lib/intake", async (original) => ({
  ...(await original<typeof import("@/lib/intake")>()),
  supabaseDocStore: () => ({
    signedUrl: async () => {
      throw new Error("there is no file store in this test");
    },
  }),
}));

import { POST as approveRoute } from "@/app/api/bills/[id]/approve/route";
import { POST as discardRoute } from "@/app/api/bills/[id]/discard/route";
import { GET as getBillRoute, PUT as putBillRoute } from "@/app/api/bills/[id]/route";
import { POST as postRoute } from "@/app/api/reckon/post/route";
import type { BillDetail, PostBillsResponse, SaveBillResponse } from "@/lib/api/types";
import { DUPLICATE_IN_APP, fingerprint } from "@/lib/bills/ticks";
import type { BillWithLines } from "@/lib/types";
import { approvedBill, closeWorlds, fresh, MALLEE, processedWith, world, type BillOver, type World } from "../app/helpers";
import { params, read, refused, request, signedInAs } from "./helpers";

let w: World;

beforeEach(async () => {
  w = await world();
  h.ctx = w.ctx;
  h.who = signedInAs(w.staff);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await closeWorlds();
});

const abnOf = (supplier: string) => w.company.vendors.find((v) => v.name === supplier)!.abn;
/** A bill from Mallee Transport still to be checked. */
const toCheck = (over: BillOver): Promise<BillWithLines> =>
  approvedBill(w, { status: "needs_review", approved_by: null, approved_at: null, approved_version: null, supplier_abn_printed: abnOf(MALLEE), ...over });
const detail = async (id: string) => read<BillDetail>(await getBillRoute(request("GET", `/api/bills/${id}`), params({ id })));
const approve = (id: string, version: number, acknowledged: string[]) =>
  approveRoute(request("POST", `/api/bills/${id}/approve`, { body: { version, patch: {}, acknowledged } }), params({ id }));
const edit = async (id: string, patch: Record<string, unknown>) =>
  putBillRoute(request("PUT", `/api/bills/${id}`, { body: { version: (await fresh(w, id)).version, patch } }), params({ id }));
const discard = (id: string) => discardRoute(request("POST", `/api/bills/${id}/discard`, { body: { reason: "Scanned twice" } }), params({ id }));
const send = async (id: string) => (await read<PostBillsResponse>(await postRoute(request("POST", "/api/reckon/post", { body: { bill_ids: [id] } })))).results[0];
/** The key of the "already in the app" warning for exactly these other documents. */
const keyFor = (...ids: string[]) => `${DUPLICATE_IN_APP}#${ids.map(fingerprint).sort().join(".")}`;
const duplicateKeys = (d: { issues?: Array<{ code: string; key?: string }> }) => (d.issues ?? []).filter((i) => i.code === DUPLICATE_IN_APP).map((i) => i.key);

describe("R8-CRAFTED: a duplicate tick is recorded for the documents that are copies when the bill is approved", () => {
  it("a key naming a document that is not a copy is narrowed; when that document becomes a copy, the bill is held at the send", async () => {
    const a = await toCheck({ ref_number: "INV-9", invoice_number: "INV-9", invoice_date: "2026-11-01" });
    const z = await toCheck({ ref_number: "INV-77", invoice_number: "INV-77" }); // not a copy of X, for now
    const x = await toCheck({ ref_number: "INV-9", invoice_number: "INV-9" });

    // what the screen shows: one warning, about A only
    const shown = await detail(x.id);
    expect(duplicateKeys(shown)).toEqual([keyFor(a.id)]);

    // a hand-made request: the key shown, with Z added
    const crafted = keyFor(a.id, z.id);
    const response = await approve(x.id, shown.bill.version, [crafted]);
    expect(response.status).toBe(200);
    const approved = await read<SaveBillResponse>(response);
    expect(approved.bill.status).toBe("approved");
    // recorded for A alone, and the answer says the same
    expect(approved.bill.acknowledged_warnings).toEqual([keyFor(a.id)]);
    expect((await fresh(w, x.id)).acknowledged_warnings).toEqual([keyFor(a.id)]);
    expect(duplicateKeys(approved)).toEqual([keyFor(a.id)]);

    // Z's Ref No. was misread: it is corrected to INV-9, and Z is now a copy of X that nobody has looked at on X
    expect((await edit(z.id, { ref_number: "INV-9", invoice_number: "INV-9" })).status).toBe(200);
    const result = await send(x.id);
    expect(result.status).toBe("post_failed");
    expect(processedWith(w, "BillAddRq")).toBe(0);
    expect(w.company.bills).toHaveLength(0);
    // held back for the reviewer: the warning now names A and Z, and it is not ticked
    const back = await detail(x.id);
    expect(back.bill).toMatchObject({ status: "post_failed", acknowledged_warnings: [keyFor(a.id)] });
    expect(duplicateKeys(back)).toEqual([keyFor(a.id, z.id)]);
  });

  it("a tick from a screen that still showed a copy since thrown out keeps working, and is recorded for the copies left", async () => {
    const a = await toCheck({ ref_number: "INV-12", invoice_number: "INV-12", invoice_date: "2026-11-01" });
    const b = await toCheck({ ref_number: "INV-12", invoice_number: "INV-12", invoice_date: "2026-11-02" });
    const x = await toCheck({ ref_number: "INV-12", invoice_number: "INV-12" });

    // the reviewer opens X: the warning names A and B; they tick it
    const shown = await detail(x.id);
    expect(duplicateKeys(shown)).toEqual([keyFor(a.id, b.id)]);
    const tick = duplicateKeys(shown)[0]!;

    // meanwhile someone else throws B out as a second scan
    expect((await discard(b.id)).status).toBe(200);

    // the tick from the screen as it was loaded still approves X, for A, the copy left
    const response = await approve(x.id, shown.bill.version, [tick]);
    expect(response.status).toBe(200);
    const approved = await read<SaveBillResponse>(response);
    expect(approved.bill).toMatchObject({ status: "approved", acknowledged_warnings: [keyFor(a.id)] });

    // and X is sent
    const result = await send(x.id);
    expect(result.status).toBe("posted");
    expect(w.company.bills.map((bill) => bill.refNumber)).toEqual(["INV-12"]);
  });

  it("a key that leaves out a document the warning names still does not approve the bill", async () => {
    const a = await toCheck({ ref_number: "INV-14", invoice_number: "INV-14", invoice_date: "2026-11-01" });
    const b = await toCheck({ ref_number: "INV-14", invoice_number: "INV-14", invoice_date: "2026-11-02" });
    const x = await toCheck({ ref_number: "INV-14", invoice_number: "INV-14" });
    const shown = await detail(x.id);
    expect(duplicateKeys(shown)).toEqual([keyFor(a.id, b.id)]);

    const body = await refused(await approve(x.id, shown.bill.version, [keyFor(a.id)]), 422);
    expect(body.code).toBeDefined();
    expect((await fresh(w, x.id))).toMatchObject({ status: "needs_review", acknowledged_warnings: [] });
  });
});
