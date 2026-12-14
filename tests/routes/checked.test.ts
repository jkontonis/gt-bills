/**
 * POST /api/bills/[id]/checked, and what POST /api/reckon/post says about a bill Reckon created with a different
 * total (M-2). The routes are called the way Next calls them, with the real modules underneath: the in-memory Repo and
 * the mock of Reckon on this machine with the fake company file behind it. Who is signed in is whoever the test says.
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

import { POST as checkedRoute } from "@/app/api/bills/[id]/checked/route";
import { POST as postRoute } from "@/app/api/reckon/post/route";
import type { PostBillsResponse, SaveBillResponse } from "@/lib/api/types";
import { CHECKED_IN_RECKON_EVENT } from "@/lib/bills/inReckon";
import type { BillWithLines } from "@/lib/types";
import { accountId, approvedBill, closeWorlds, ELECTRICITY, fresh, line, world, type World } from "../app/helpers";
import { params, read, refused, request, signedInAs, signedOut, stranger } from "./helpers";

const NO_SUCH_ID = "7b0c5a3e-52d1-4d0e-9a36-0c7f1e2d3a4b";
let w: World;

beforeEach(async () => {
  // A Reckon that does what Reckon documents: on an account with a default tax code it ignores the GST it is given.
  w = await world({ company: { ignoreTaxAmountWhenDefaultTaxCode: true } });
  h.ctx = w.ctx;
  h.who = signedInAs(w.staff);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await closeWorlds();
});

const send = (ids: string[]) => postRoute(request("POST", "/api/reckon/post", { body: { bill_ids: ids } }));
const checked = (id: string, body?: unknown, opts: { origin?: string } = {}) =>
  checkedRoute(request("POST", `/api/bills/${id}/checked`, { ...(body === undefined ? {} : { body }), ...opts }), params({ id }));

/** An approved electricity bill whose GST is a cent more than Reckon's own sum: $100.00 + $10.01. */
const electricityBill = () =>
  approvedBill(w, {
    supplier: "Bass Coast Energy",
    lines: [line(w, { description: "Electricity", amount_ex_cents: 10000, gst_cents: 1001, account_list_id: accountId(w, ELECTRICITY) })],
  });

/** The electricity bill, sent through the route: in Reckon for $110.00, not $110.01. */
async function landedForADifferentTotal(): Promise<{ bill: BillWithLines; note: string }> {
  const bill = await electricityBill();
  const { results } = await read<PostBillsResponse>(await send([bill.id]));
  expect(results[0].status).toBe("posted");
  expect(typeof results[0].check_in_reckon).toBe("string");
  return { bill: await fresh(w, bill.id), note: results[0].check_in_reckon! };
}

const checkedEvents = async (billId: string) => (await w.repo.listEvents(billId)).filter((e) => e.type === CHECKED_IN_RECKON_EVENT);

// ---------------------------------------------------------------------------------------------------------------------
describe("POST /api/reckon/post, for a bill Reckon created with a different total", () => {
  it("answers 200 with the bill posted and, apart from its message, what has to be checked in Reckon", async () => {
    const clean = await approvedBill(w);
    const off = await electricityBill();

    const response = await send([clean.id, off.id]);

    expect(response.status).toBe(200);
    const { results } = await read<PostBillsResponse>(response);
    expect(results[0]).toEqual({ bill_id: clean.id, status: "posted", message: null, check_in_reckon: null });
    expect(results[1]).toMatchObject({ bill_id: off.id, status: "posted" });
    expect(results[1].check_in_reckon).toMatch(/totals differ: Reckon has \$110\.00 and this bill is for \$110\.01/);
    expect((await w.repo.listPostedToCheck()).bills.map((b) => b.id)).toEqual([off.id]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("POST /api/bills/[id]/checked", () => {
  it("answers 401 when nobody is signed in, and 403 to anyone who is not active staff", async () => {
    const { bill, note } = await landedForADifferentTotal();

    h.who = signedOut;
    expect((await refused(await checked(bill.id, { seen: note }), 401)).code).toBe("signed_out");
    h.who = stranger;
    expect((await refused(await checked(bill.id, { seen: note }), 403)).code).toBe("not_staff");
    h.who = signedInAs({ ...w.admin, active: false });
    expect((await refused(await checked(bill.id, { seen: note }), 403)).code).toBe("not_staff");
    h.who = signedInAs(w.staff);
    expect((await refused(await checked(bill.id, { seen: note }, { origin: "https://evil.example" }), 403)).code).toBe("bad_origin");

    expect((await fresh(w, bill.id)).post_error).toBe(note);
    expect(await checkedEvents(bill.id)).toHaveLength(0);
    expect((await w.repo.listPostedToCheck()).count).toBe(1);
  });

  it("marks the bill as checked: 200 with the bill as it now stands, off the list, and who did it in its history", async () => {
    const { bill, note } = await landedForADifferentTotal();

    const response = await checked(bill.id, { seen: note });

    expect(response.status).toBe(200);
    const body = await read<SaveBillResponse>(response);
    expect(body.bill).toMatchObject({ id: bill.id, status: "posted", post_error: null, total_cents: 11001, reckon_total_cents: 11000 });
    expect(Array.isArray(body.issues)).toBe(true);
    expect(await w.repo.listPostedToCheck()).toEqual({ count: 0, bills: [] });
    const events = await checkedEvents(bill.id);
    expect(events).toHaveLength(1);
    expect(events[0].actor_id).toBe(w.staff.id);
    expect(events[0].detail).toContain(note);

    // pressed again (a second tab, say): still 200, and nothing more is written
    const again = await checked(bill.id, { seen: note });
    expect(again.status).toBe(200);
    expect(await checkedEvents(bill.id)).toHaveLength(1);
  });

  it("answers 409 and clears nothing when the bill no longer says what the person was shown", async () => {
    const { bill, note } = await landedForADifferentTotal();
    const more = `${note} Reckon holds this bill twice (Ref No. ${bill.ref_number}). Open the supplier in Reckon and delete one of the two.`;
    await w.repo.transitionBill(bill.id, ["posted"], "posted", { post_error: more });

    const body = await refused(await checked(bill.id, { seen: note }), 409);

    expect(body.code).toBe("stale");
    expect(body.error).toMatch(/has changed since you opened it/);
    expect((await fresh(w, bill.id)).post_error).toBe(more);
    expect((await w.repo.listPostedToCheck()).count).toBe(1);
    expect(await checkedEvents(bill.id)).toHaveLength(0);
  });

  it("answers 409 for a bill that is not in Reckon, and leaves the reason it was not sent alone", async () => {
    const WHY = "Reckon would not create this bill. Refresh the lists from Reckon in Settings, check the bill, then send it again.";
    const failed = await approvedBill(w, { status: "post_failed", post_error: WHY });

    const body = await refused(await checked(failed.id, { seen: WHY }), 409);

    expect(body.code).toBe("wrong_state");
    expect(await fresh(w, failed.id)).toMatchObject({ status: "post_failed", post_error: WHY });
  });

  it("answers 404 for a bill that does not exist, or an id that could not be one", async () => {
    await refused(await checked(NO_SUCH_ID, { seen: "x" }), 404);
    await refused(await checked("not-an-id", { seen: "x" }), 404);
  });

  it("answers 400 unless it is told what the person saw", async () => {
    const { bill, note } = await landedForADifferentTotal();

    for (const body of [undefined, {}, { seen: "" }, { seen: null }, { seen: 7 }, { seen: [note] }, { note }]) {
      expect((await refused(await checked(bill.id, body), 400)).code).toBe("invalid");
    }
    const notJson = await checkedRoute(request("POST", `/api/bills/${bill.id}/checked`, { raw: "seen=yes" }), params({ id: bill.id }));
    expect((await refused(notJson, 400)).code).toBe("invalid");

    expect((await fresh(w, bill.id)).post_error).toBe(note);
    expect((await w.repo.listPostedToCheck()).count).toBe(1);
  });
});
