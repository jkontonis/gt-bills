import { describe, expect, it } from "vitest";
import { createMemoryRepo, DEFAULT_SETTINGS, memoryStaff, type MemoryRepo } from "@/lib/repo/memory";
import type { NewBill } from "@/lib/types";
import { runRepoContract } from "./contract";

// The whole contract, against a fresh in-memory Repo for every test.
let current: MemoryRepo;
runRepoContract(
  "in memory",
  () => {
    current = createMemoryRepo();
    return current;
  },
  {
    addStaff(fullName) {
      const person = memoryStaff(fullName);
      current._state.staff.push(person);
      return person.id;
    },
  },
);

function bill(overrides: Partial<NewBill> = {}): NewBill {
  return {
    document_id: null,
    doc_type: "bill",
    status: "needs_review",
    supplier_list_id: null,
    supplier_name_printed: null,
    supplier_abn_printed: null,
    invoice_number: null,
    ref_number: null,
    invoice_date: null,
    due_date: null,
    po_number: null,
    memo: null,
    subtotal_cents: null,
    gst_cents: null,
    total_cents: null,
    line_mode: "summary",
    page_from: null,
    page_to: null,
    extraction: null,
    reader_note: null,
    confidence: null,
    bank_bsb_printed: null,
    bank_account_printed: null,
    acknowledged_warnings: [],
    approved_by: null,
    approved_at: null,
    posted_by: null,
    posted_at: null,
    reckon_txn_id: null,
    reckon_total_cents: null,
    post_error: null,
    discard_reason: null,
    created_by: null,
    ...overrides,
  };
}

/** A clock a test can move by hand. */
function clock(start: string) {
  let ms = Date.parse(start);
  return {
    now: () => new Date(ms),
    advance(seconds: number) {
      ms += seconds * 1000;
    },
  };
}

describe("the in-memory Repo: what only it offers", () => {
  it("takes its time from the clock it is given", async () => {
    const c = clock("2026-12-14T02:00:00.000Z");
    const repo = createMemoryRepo({ now: c.now });
    const created = await repo.createBill(bill(), []);
    expect(created.created_at).toBe("2026-12-14T02:00:00.000Z");
    expect(created.updated_at).toBe("2026-12-14T02:00:00.000Z");

    c.advance(90);
    const saved = await repo.saveBill(created.id, 1, { memo: "later" });
    expect(saved.created_at).toBe("2026-12-14T02:00:00.000Z");
    expect(saved.updated_at).toBe("2026-12-14T02:01:30.000Z");

    c.advance(30);
    const moved = await repo.transitionBill(created.id, ["needs_review"], "approved");
    expect(moved?.updated_at).toBe("2026-12-14T02:02:00.000Z");

    await repo.syncSuppliers([{ list_id: "S-1", name: "acme", company_name: null, abn: null, terms_name: null, is_active: true, time_modified: null }], true);
    expect((await repo.getSupplier("S-1"))?.synced_at).toBe("2026-12-14T02:02:00.000Z");
    expect((await repo.saveConnection({ company_name: "G&T Chickens Pty Ltd" })).updated_at).toBe("2026-12-14T02:02:00.000Z");
  });

  it("expires a lock by that clock, to the second", async () => {
    const c = clock("2026-12-14T02:00:00.000Z");
    const repo = createMemoryRepo({ now: c.now });
    expect(await repo.acquireLock("reckon", "server-a", 300)).toBe(true);
    expect(repo._state.locks.get("reckon")).toEqual({ owner: "server-a", expires_at: "2026-12-14T02:05:00.000Z" });

    c.advance(299);
    expect(await repo.acquireLock("reckon", "server-b", 300)).toBe(false);
    expect(repo._state.locks.get("reckon")?.owner).toBe("server-a");

    c.advance(1); // exactly at the expiry time the lock is free, as in the database (expires_at <= now)
    expect(await repo.acquireLock("reckon", "server-b", 60)).toBe(true);
    expect(repo._state.locks.get("reckon")).toEqual({ owner: "server-b", expires_at: "2026-12-14T02:06:00.000Z" });

    // the holder taking it again moves the expiry out from now
    c.advance(30);
    expect(await repo.acquireLock("reckon", "server-b", 60)).toBe(true);
    expect(repo._state.locks.get("reckon")?.expires_at).toBe("2026-12-14T02:06:30.000Z");

    await repo.releaseLock("reckon", "server-b");
    expect(repo._state.locks.has("reckon")).toBe(false);
  });

  it("orders rows made in the same instant by the order they were made in", async () => {
    const repo = createMemoryRepo({ now: () => new Date("2026-12-14T02:00:00Z") });
    const a = await repo.createBill(bill({ memo: "a" }), []);
    const b = await repo.createBill(bill({ memo: "b" }), []);
    const c = await repo.createBill(bill({ memo: "c" }), []);
    expect((await repo.listBills()).map((x) => x.id)).toEqual([c.id, b.id, a.id]);
    for (const type of ["one", "two", "three"]) await repo.addEvent({ bill_id: a.id, document_id: null, actor_id: null, type, detail: null });
    expect((await repo.listEvents(a.id)).map((e) => e.type)).toEqual(["one", "two", "three"]);
  });

  it("refuses to run on a clock that is not telling the time", () => {
    expect(() => createMemoryRepo({ now: () => new Date("not a date") })).toThrow(/clock/);
  });

  it("starts with the defaults of a new database and exposes what it holds through _state", async () => {
    const repo = createMemoryRepo();
    expect(repo._state.settings).toEqual(DEFAULT_SETTINGS);
    expect(repo._state.connection).toMatchObject({ id: 1, refresh_token_enc: null, consecutive_errors: 0 });
    expect(repo._state.staff).toEqual([]);

    const created = await repo.createBill(bill({ memo: "in the map" }), [
      { position: 0, description: "x", quantity: null, unit_price: null, amount_ex_cents: 100, gst_cents: 10, tax_code: null, target: "account", account_list_id: null, item_list_id: null, class_list_id: null },
    ]);
    expect(repo._state.bills.get(created.id)?.memo).toBe("in the map");
    expect(repo._state.lines.get(created.id)).toHaveLength(1);

    // a test may arrange the state directly, for example to stand a bill in a status it could not otherwise reach quickly
    const stored = repo._state.bills.get(created.id);
    if (stored) stored.status = "post_unknown";
    expect((await repo.getBill(created.id))?.status).toBe("post_unknown");
    expect((await repo.countBillsByStatus()).post_unknown).toBe(1);
  });

  it("keeps its own copy of what it is given", async () => {
    const repo = createMemoryRepo();
    const input = bill({ acknowledged_warnings: ["a"], extraction: { lines: [{ amount: 1 }] } });
    const lines = [
      { position: 0, description: "x", quantity: null, unit_price: null, amount_ex_cents: 100, gst_cents: 10, tax_code: null, target: "account" as const, account_list_id: null, item_list_id: null, class_list_id: null },
    ];
    const created = await repo.createBill(input, lines);
    input.acknowledged_warnings.push("b");
    (input.extraction as { lines: { amount: number }[] }).lines[0].amount = 2;
    lines[0].amount_ex_cents = 999;
    const stored = await repo.getBill(created.id);
    expect(stored?.acknowledged_warnings).toEqual(["a"]);
    expect(stored?.extraction).toEqual({ lines: [{ amount: 1 }] });
    expect(stored?.lines[0].amount_ex_cents).toBe(100);

    const rows = [{ list_id: "S-1", name: "acme", company_name: null, abn: null, terms_name: null, is_active: true, time_modified: null }];
    await repo.syncSuppliers(rows, true);
    rows[0].name = "changed after the sync";
    expect((await repo.getSupplier("S-1"))?.name).toBe("acme");
  });

  it("stores the extraction the way a JSON column would", async () => {
    const repo = createMemoryRepo();
    const created = await repo.createBill(bill({ extraction: { when: new Date("2026-12-14T02:00:00Z"), missing: undefined, list: [1, undefined, 3] } }), []);
    expect(created.extraction).toEqual({ when: "2026-12-14T02:00:00.000Z", list: [1, null, 3] });
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    await expect(repo.createBill(bill({ extraction: circular }), [])).rejects.toThrow(/JSON/);
    await expect(repo.createBill(bill({ extraction: { big: BigInt(1) } }), [])).rejects.toThrow(/JSON/);
  });

  it("fills an event's actor name from _state.staff, and leaves it empty for someone who is not there", async () => {
    const repo = createMemoryRepo();
    const una = memoryStaff("Una User");
    repo._state.staff.push(una);
    const created = await repo.createBill(bill(), []);
    await repo.addEvent({ bill_id: created.id, document_id: null, actor_id: una.id, type: "approved", detail: null });
    // renaming the person later does not rewrite history
    una.full_name = "Una Married-Name";
    await repo.addEvent({ bill_id: created.id, document_id: null, actor_id: una.id, type: "sent", detail: null });
    // looser than the database on purpose: a staff id nobody registered is accepted, with no name
    await repo.addEvent({ bill_id: created.id, document_id: null, actor_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", type: "edited", detail: null });
    expect((await repo.listEvents(created.id)).map((e) => [e.type, e.actor_name])).toEqual([
      ["approved", "Una User"],
      ["sent", "Una Married-Name"],
      ["edited", null],
    ]);
  });

  it("builds a staff member for tests", () => {
    const person = memoryStaff("Ada O'Admin", { role: "admin" });
    expect(person).toMatchObject({ full_name: "Ada O'Admin", email: "ada.o.admin@gt.test", role: "admin", active: true, user_id: null });
    expect(person.id).toMatch(/^[0-9a-f-]{36}$/);
  });
});
