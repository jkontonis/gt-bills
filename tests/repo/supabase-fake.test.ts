/**
 * The parts of createSupabaseRepo that can be checked without a database: what it does with the answers PostgREST
 * gives (errors, long lists, numbers it cannot hold) and what it never sends at all. The client here is a recorder
 * that replies with whatever the test scripts; how a real database behaves is the job of tests/repo/supabase.test.ts.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { BillNotEditableError, NotFoundError, RepoDatabaseError, RepoInputError } from "@/lib/repo/errors";
import { createSupabaseRepo } from "@/lib/repo/supabase";
import { StaleVersionError } from "@/lib/repo/types";

interface Recorded {
  table: string | null;
  fn: string | null;
  args: unknown;
  /** every builder method called, in order: ["update", [{...}]], ["eq", ["id", "..."]] ... */
  steps: Array<[method: string, args: unknown[]]>;
}
interface Reply {
  data?: unknown;
  error?: { message: string; code?: string; details?: string | null } | null;
  count?: number | null;
}

/** A stand-in for supabase-js: records each request when it is awaited and answers with what `reply` returns. */
function fakeClient(reply: (request: Recorded) => Reply) {
  const requests: Recorded[] = [];
  const builder = (request: Recorded): unknown => {
    const b: unknown = new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === "then") {
            return (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
              requests.push(request);
              return Promise.resolve()
                .then(() => ({ data: null, error: null, count: null, ...reply(request) }))
                .then(resolve, reject);
            };
          }
          return (...args: unknown[]) => {
            request.steps.push([String(prop), args]);
            return b;
          };
        },
      },
    );
    return b;
  };
  const client = {
    from: (table: string) => builder({ table, fn: null, args: null, steps: [] }),
    rpc: (fn: string, args: unknown) => builder({ table: null, fn, args, steps: [] }),
  } as unknown as SupabaseClient;
  return { client, requests };
}

const step = (r: Recorded, method: string) => r.steps.find(([m]) => m === method)?.[1];
const did = (r: Recorded, method: string) => r.steps.some(([m]) => m === method);

const ID = "11111111-1111-4111-8111-111111111111";

function billJson(overrides: Record<string, unknown> = {}) {
  return {
    id: ID,
    status: "needs_review",
    version: 1,
    subtotal_cents: 10000,
    gst_cents: 1000,
    total_cents: 11000,
    reckon_total_cents: null,
    page_from: null,
    page_to: null,
    acknowledged_warnings: [],
    lines: [],
    ...overrides,
  };
}

describe("Supabase Repo: errors from the database", () => {
  it("turns save_bill's three refusals into the three errors callers can tell apart", async () => {
    const answers: Reply[] = [
      { error: { code: "GT001", message: "stale" } },
      { error: { code: "GT002", message: "not editable", details: "posted" } },
      { error: { code: "GT002", message: "not editable", details: "something new" } },
      { error: { code: "GT003", message: "no such bill" } },
    ];
    const { client, requests } = fakeClient(() => answers.shift() ?? {});
    const repo = createSupabaseRepo(client);

    await expect(repo.saveBill(ID, 1, { memo: "a" })).rejects.toBeInstanceOf(StaleVersionError);
    const posted = await repo.saveBill(ID, 1, { memo: "a" }).catch((e: unknown) => e);
    expect(posted).toBeInstanceOf(BillNotEditableError);
    expect((posted as BillNotEditableError).status).toBe("posted");
    const unknown = await repo.saveBill(ID, 1, { memo: "a" }).catch((e: unknown) => e);
    expect(unknown).toBeInstanceOf(BillNotEditableError);
    expect((unknown as BillNotEditableError).status).toBeNull();
    await expect(repo.saveBill(ID, 1, { memo: "a" })).rejects.toBeInstanceOf(NotFoundError);

    expect(requests.map((r) => r.fn)).toEqual(["save_bill", "save_bill", "save_bill", "save_bill"]);
    // lines are only sent when the caller gave lines: leaving them out must leave the stored lines alone
    expect(requests[0].args).toEqual({ p_id: ID, p_expected_version: 1, p_patch: { memo: "a" } });
  });

  it("passes any other failure on with the database's message and code, and without the row it quotes", async () => {
    const { client } = fakeClient(() => ({
      error: { code: "23505", message: "duplicate key value violates unique constraint", details: "Key (storage_path)=(secret/place.pdf) already exists." },
    }));
    const repo = createSupabaseRepo(client);
    const failure = await repo
      .createDocument({
        storage_path: "secret/place.pdf",
        file_name: "a.pdf",
        content_type: "application/pdf",
        size_bytes: 1,
        sha256: "abc",
        source: "upload",
        source_ref: null,
        source_from: null,
        uploaded_by: null,
      })
      .catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(RepoDatabaseError);
    expect((failure as RepoDatabaseError).code).toBe("23505");
    expect((failure as RepoDatabaseError).message).toContain("duplicate key value");
    expect((failure as RepoDatabaseError).message).not.toContain("secret/place.pdf");
  });

  it("treats a failed read as a failure, never as 'nothing there'", async () => {
    const { client } = fakeClient(() => ({ error: { code: "57014", message: "canceling statement due to statement timeout" } }));
    const repo = createSupabaseRepo(client);
    await expect(repo.getBill(ID)).rejects.toBeInstanceOf(RepoDatabaseError);
    await expect(repo.getDocument(ID)).rejects.toBeInstanceOf(RepoDatabaseError);
    await expect(repo.listBills()).rejects.toBeInstanceOf(RepoDatabaseError);
    await expect(repo.listDocuments()).rejects.toBeInstanceOf(RepoDatabaseError);
    await expect(repo.findBillsBySupplierRef("80000001-1", "INV-1")).rejects.toBeInstanceOf(RepoDatabaseError);
    await expect(repo.getSettings()).rejects.toBeInstanceOf(RepoDatabaseError);
    await expect(repo.getConnection()).rejects.toBeInstanceOf(RepoDatabaseError);
    await expect(repo.transitionBill(ID, ["approved"], "posting")).rejects.toBeInstanceOf(RepoDatabaseError);
    await expect(repo.acquireLock("reckon", "a", 60)).rejects.toBeInstanceOf(RepoDatabaseError);
  });

  it("gives the database's refusal of a posted bill with no transaction id as the same error the in-memory Repo gives", async () => {
    // what PostgREST hands back when the bills_posted_has_txn check constraint refuses the update
    const refusal = { code: "23514", message: 'new row for relation "bills" violates check constraint "bills_posted_has_txn"', details: "Failing row contains (secret memo)." };
    const { client, requests } = fakeClient(() => ({ error: refusal }));
    const repo = createSupabaseRepo(client);
    const failure = await repo.transitionBill(ID, ["posting"], "posted").catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(RepoInputError);
    expect(failure).not.toBeInstanceOf(RepoDatabaseError);
    expect((failure as RepoInputError).message).toBe("A bill cannot be marked posted without the transaction id Reckon gave it.");
    // it is the database that decided (the id may already be on the row), in the one conditional update
    expect(requests).toHaveLength(1);
    expect(requests[0].steps[0]).toEqual(["update", [{ status: "posted" }]]);

    // the constraint is recognised by its name, however the message around it is worded
    const worded = fakeClient(() => ({ error: { code: "23514", message: "la nouvelle ligne viole la contrainte de vérification « bills_posted_has_txn »" } }));
    await expect(createSupabaseRepo(worded.client).transitionBill(ID, ["posting"], "posted", { reckon_txn_id: "" })).rejects.toBeInstanceOf(RepoInputError);
  });

  it("gives the database's refusal to send a bill that is not approved as it stands as the same error the in-memory Repo gives", async () => {
    // what PostgREST hands back when the bills_sending_as_approved check constraint refuses the update
    const refusal = { code: "23514", message: 'new row for relation "bills" violates check constraint "bills_sending_as_approved"', details: "Failing row contains (secret memo)." };
    const { client } = fakeClient(() => ({ error: refusal }));
    const failure = await createSupabaseRepo(client).transitionBill(ID, ["approved", "post_failed"], "posting").catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(RepoInputError);
    expect(failure).not.toBeInstanceOf(RepoDatabaseError);
    expect((failure as RepoInputError).message).toBe("A bill cannot be sent to Reckon unless it is approved exactly as it now stands.");
    expect((failure as RepoInputError).message).not.toContain("secret memo");
  });

  it("claims a bill for sending in one database call that decides for itself, and reads 'no row' as 'not claimed'", async () => {
    const claimed = billJson({ status: "posting", approved_version: 1, approved_at: "2026-12-14T02:00:00Z" });
    const answers: Reply[] = [{ data: [claimed] }, { data: [] }, { data: null }, { error: { code: "57014", message: "canceling statement due to statement timeout" } }];
    const { client, requests } = fakeClient(() => answers.shift() ?? {});
    const repo = createSupabaseRepo(client);

    expect(await repo.claimBill(ID)).toMatchObject({ id: ID, status: "posting", approved_version: 1, version: 1 });
    expect(await repo.claimBill(ID)).toBeNull();
    expect(await repo.claimBill(ID)).toBeNull();
    // a failed claim is a failure, never "not claimed": the caller must not go on as if the bill were someone else's
    await expect(repo.claimBill(ID)).rejects.toBeInstanceOf(RepoDatabaseError);

    // the claim is the database's claim_bill and nothing else: no read first, no status sent from here
    expect(requests.map((r) => [r.table, r.fn])).toEqual([[null, "claim_bill"], [null, "claim_bill"], [null, "claim_bill"], [null, "claim_bill"]]);
    expect(requests[0].args).toEqual({ p_id: ID });
    // an id that cannot be one never reaches the database
    expect(await repo.claimBill("not-an-id")).toBeNull();
    expect(requests).toHaveLength(4);
  });

  it("never sends a status or an approval with a save: save_bill decides both", async () => {
    const { client, requests } = fakeClient(() => ({ data: billJson({ version: 2 }) }));
    const sneaky = { memo: "a", status: "approved", approved_version: 2, approved_at: "2026-12-14T02:00:00Z", approved_by: ID };
    await createSupabaseRepo(client).saveBill(ID, 1, sneaky as never);
    expect(requests[0].fn).toBe("save_bill");
    expect((requests[0].args as { p_patch: unknown }).p_patch).toEqual({ memo: "a" });
  });

  it("does not mistake any other refused update for that one", async () => {
    const others: Reply[] = [
      { error: { code: "23514", message: 'new row for relation "bills" violates check constraint "bills_status_check"' } },
      { error: { code: "23514", message: "new row violates a check constraint" } },
      { error: { code: "23503", message: 'insert or update on table "bills" violates foreign key constraint "bills_posted_by_fkey" (not bills_posted_has_txn)' } },
      { error: { code: "23514" } as never },
    ];
    for (const answer of others) {
      const { client } = fakeClient(() => answer);
      const failure = await createSupabaseRepo(client).transitionBill(ID, ["posting"], "posted").catch((e: unknown) => e);
      expect(failure).toBeInstanceOf(RepoDatabaseError);
      expect((failure as RepoDatabaseError).code).toBe(answer.error?.code);
    }
  });

  it("takes only a clear yes or no as the answer about a lock", async () => {
    for (const answer of [null, undefined, "true", 1, {}, [true]]) {
      const { client } = fakeClient(() => ({ data: answer }));
      await expect(createSupabaseRepo(client).acquireLock("reckon", "a", 60)).rejects.toBeInstanceOf(RepoDatabaseError);
    }
    expect(await createSupabaseRepo(fakeClient(() => ({ data: true })).client).acquireLock("reckon", "a", 60)).toBe(true);
    expect(await createSupabaseRepo(fakeClient(() => ({ data: false })).client).acquireLock("reckon", "a", 60)).toBe(false);
  });
});

describe("Supabase Repo: numbers on the way out", () => {
  it("refuses an amount it cannot hold exactly instead of rounding it", async () => {
    for (const total of [2 ** 53, "9007199254740993", 10.5, "12.50", "abc", true]) {
      const { client } = fakeClient(() => ({ data: billJson({ total_cents: total }) }));
      await expect(createSupabaseRepo(client).getBill(ID)).rejects.toBeInstanceOf(RepoDatabaseError);
    }
  });

  it("accepts whole cents whether they arrive as a number or as digits", async () => {
    const { client } = fakeClient(() => ({ data: billJson({ total_cents: "11000", gst_cents: -1000, subtotal_cents: null }) }));
    const bill = await createSupabaseRepo(client).getBill(ID);
    expect(bill).toMatchObject({ total_cents: 11000, gst_cents: -1000, subtotal_cents: null, version: 1, lines: [] });
  });

  it("refuses a line whose amount is not whole cents", async () => {
    const line = { id: ID, bill_id: ID, position: 0, quantity: "2.5", unit_price: null, amount_ex_cents: 100.25, gst_cents: 10 };
    const { client } = fakeClient(() => ({ data: billJson({ lines: [line] }) }));
    await expect(createSupabaseRepo(client).getBill(ID)).rejects.toBeInstanceOf(RepoDatabaseError);
  });
});

describe("Supabase Repo: lists longer than one answer", () => {
  /** Answers range(from, to) over `total` rows the way PostgREST does when it hands back at most `cap` rows at a time. */
  function pagedClient(total: number, cap: number) {
    return fakeClient((request) => {
      const [from, to] = step(request, "range") as [number, number];
      if (from >= total && from > 0) return { error: { code: "PGRST103", message: "Requested range not satisfiable" } };
      const last = Math.min(to, from + cap - 1, total - 1);
      const data = [];
      for (let i = from; i <= last; i++) data.push({ id: `row-${i}`, purpose: "sync", http_status: null, duration_ms: null });
      return { data, count: total };
    });
  }

  it("keeps asking until it has every row, however few come back at a time", async () => {
    const { client, requests } = pagedClient(2500, 1000);
    const rows = await createSupabaseRepo(client).listReckonLog(5000);
    expect(rows.map((r) => r.id)).toEqual(Array.from({ length: 2500 }, (_, i) => `row-${i}`));
    expect(requests.map((r) => step(r, "range"))).toEqual([
      [0, 999],
      [1000, 1999],
      [2000, 2999],
    ]);

    const small = pagedClient(25, 10);
    const few = await createSupabaseRepo(small.client).listReckonLog(5000);
    expect(few).toHaveLength(25);
    expect(small.requests).toHaveLength(3);
  });

  it("stops at the limit it was given", async () => {
    const { client, requests } = pagedClient(2500, 1000);
    const rows = await createSupabaseRepo(client).listReckonLog(1200);
    expect(rows).toHaveLength(1200);
    expect(requests.map((r) => step(r, "range"))).toEqual([
      [0, 999],
      [1000, 1199],
    ]);
    expect(await createSupabaseRepo(pagedClient(2500, 1000).client).listReckonLog(0)).toEqual([]);
  });

  it("copes with a list that gets shorter while it is being read", async () => {
    let asked = 0;
    const { client } = fakeClient(() => {
      asked += 1;
      if (asked === 1) return { data: [{ id: "row-0", http_status: null, duration_ms: null }], count: 3 };
      if (asked === 2) return { error: { code: "PGRST103", message: "Requested range not satisfiable" } };
      return { data: [] };
    });
    expect(await createSupabaseRepo(client).listReckonLog(100)).toHaveLength(1);

    let askedAgain = 0;
    const empty = fakeClient(() => {
      askedAgain += 1;
      return askedAgain === 1 ? { data: [{ id: "row-0", http_status: null, duration_ms: null }], count: 3 } : { data: [], count: 1 };
    });
    expect(await createSupabaseRepo(empty.client).listReckonLog(100)).toHaveLength(1);
    expect(empty.requests).toHaveLength(2);
  });
});

describe("Supabase Repo: what is never sent", () => {
  it("asks the database nothing for an id that cannot be one", async () => {
    const { client, requests } = fakeClient(() => ({}));
    const repo = createSupabaseRepo(client);
    expect(await repo.getBill("not-an-id")).toBeNull();
    expect(await repo.getDocument("not-an-id")).toBeNull();
    expect(await repo.listAttempts("not-an-id")).toEqual([]);
    expect(await repo.listEvents("not-an-id")).toEqual([]);
    expect(await repo.transitionBill("not-an-id", ["approved"], "posting")).toBeNull();
    await expect(repo.saveBill("not-an-id", 1, { memo: "a" })).rejects.toBeInstanceOf(NotFoundError);
    await expect(repo.updateDocument("not-an-id", { error: "x" })).rejects.toBeInstanceOf(NotFoundError);
    await repo.deleteLineRule("not-an-id");
    expect(requests).toEqual([]);
  });

  it("sends nothing when there is no status a row could be moved from", async () => {
    const { client, requests } = fakeClient(() => ({}));
    const repo = createSupabaseRepo(client);
    expect(await repo.transitionBill(ID, [], "posting")).toBeNull();
    expect(await repo.transitionDocument(ID, [], "read")).toBeNull();
    expect(await repo.listDocuments({ status: [] })).toEqual([]);
    expect(await repo.listAttemptsByOutcome([])).toEqual([]);
    expect(requests).toEqual([]);
  });

  it("asks the database nothing about text it could never have stored", async () => {
    const { client, requests } = fakeClient(() => ({}));
    const repo = createSupabaseRepo(client);
    for (const text of ["a\u0000b", "a\ud83db", "a\udc14b"]) {
      expect(await repo.findDocumentBySha(text)).toBeNull();
      expect(await repo.getSupplier(text)).toBeNull();
      expect(await repo.getSupplierSettings(text)).toBeNull();
      expect(await repo.listLineRules(text)).toEqual([]);
      expect(await repo.findBillsBySupplierRef(text, "INV-1")).toEqual([]);
      expect(await repo.findBillsBySupplierRef("S-1", text)).toEqual([]);
      expect(await repo.listBills({ search: text })).toEqual([]);
      expect(await repo.listBills({ supplierListId: text })).toEqual([]);
      // and writes are refused by the name of the field, before they leave
      await expect(repo.logReckonCall({ purpose: "post", batch_id: null, request_xml: null, http_status: 200, request_id: null, response_xml: text, error: null, duration_ms: 1 })).rejects.toThrow(/^log entry\.response_xml contains /);
      await expect(repo.transitionBill(ID, ["posting"], "post_failed", { post_error: text })).rejects.toThrow(/^bill\.post_error contains /);
      await expect(repo.saveBill(ID, 1, { memo: text })).rejects.toBeInstanceOf(RepoInputError);
      await expect(repo.acquireLock(text, "a", 60)).rejects.toBeInstanceOf(RepoInputError);
    }
    // nor about a supplier that is not text, or a Ref No. that is blank once the white space around it is gone
    expect(await repo.findBillsBySupplierRef(null as never, "INV-1")).toEqual([]);
    expect(await repo.findBillsBySupplierRef("S-1", "\u00a0\u3000\ufeff")).toEqual([]);
    expect(await repo.listBills({ status: [] })).toEqual([]);
    expect(requests).toEqual([]);
  });

  it("sends list_bills a filter spelt out the same way whatever was left out, and refuses one that is not a filter", async () => {
    const { client, requests } = fakeClient(() => ({ data: [] }));
    const repo = createSupabaseRepo(client);
    const nothingAsked = { p_status: null, p_supplier: null, p_search: null, p_limit: 200, p_offset: 0 };
    await repo.listBills();
    await repo.listBills({});
    await repo.listBills(null as never);
    await repo.listBills({ status: null as never, supplierListId: null as never, search: null as never });
    await repo.listBills({ supplierListId: undefined, search: " \u00a0 " });
    expect(requests.map((r) => [r.fn, r.args])).toEqual(Array.from({ length: 5 }, () => ["list_bills", nothingAsked]));

    await repo.listBills({ status: ["approved"], supplierListId: "S-1", search: "\u00a0acme ", limit: 10, offset: 5 });
    expect(requests[5].args).toEqual({ p_status: ["approved"], p_supplier: "S-1", p_search: "acme", p_limit: 10, p_offset: 5 });

    for (const filter of [{ supplierListId: 42 }, { supplierListId: ["S-1"] }, { search: 42 }, { status: "approved" }, "approved", ["approved"]]) {
      await expect(repo.listBills(filter as never)).rejects.toBeInstanceOf(RepoInputError);
    }
    expect(requests).toHaveLength(6);
  });

  it("checks what it is given before anything is sent", async () => {
    const { client, requests } = fakeClient(() => ({}));
    const repo = createSupabaseRepo(client);
    await expect(repo.saveBill(ID, 1, { total_cents: 10.5 })).rejects.toBeInstanceOf(RepoInputError);
    await expect(repo.transitionBill(ID, ["approved"], "sent" as never)).rejects.toBeInstanceOf(RepoInputError);
    await expect(repo.saveConnection({ access_token_enc: "a-plain-token" })).rejects.toBeInstanceOf(RepoInputError);
    await expect(repo.acquireLock("reckon", "a", 0)).rejects.toBeInstanceOf(RepoInputError);
    await expect(repo.acquireLock("reckon", "a", undefined as never)).rejects.toBeInstanceOf(RepoInputError);
    expect(requests).toEqual([]);
  });

  it("reads, and does not update, when a patch changes nothing", async () => {
    // (supabase-js hands back the row itself, not a list, for a request that ends in maybeSingle)
    const { client, requests } = fakeClient((request) => {
      if (request.table === "documents") return { data: { id: ID, size_bytes: 5 } };
      if (request.table === "post_attempts") return { data: [{ id: ID, http_status: null, status_code: null }] };
      return { data: { id: 1, gst_tax_code: "NCG", gst_free_tax_code: "NCF", amounts_mode: "net", ap_account_list_id: null, unknown_grace_minutes: 65, consecutive_errors: 0 } };
    });
    const repo = createSupabaseRepo(client);
    expect(await repo.updateDocument(ID, {})).toMatchObject({ id: ID, size_bytes: 5 });
    expect(await repo.updateAttempt(ID, {})).toMatchObject({ id: ID });
    expect(await repo.saveSettings({})).toMatchObject({ unknown_grace_minutes: 65 });
    expect(await repo.saveConnection({})).toMatchObject({ id: 1, consecutive_errors: 0 });
    expect(requests).toHaveLength(4);
    for (const r of requests) {
      expect(did(r, "select")).toBe(true);
      expect(did(r, "update") || did(r, "upsert") || did(r, "insert") || did(r, "delete")).toBe(false);
    }
  });

  it("changes a status with one conditional update, so only one of two callers can win", async () => {
    const { client, requests } = fakeClient(() => ({ data: [] }));
    const repo = createSupabaseRepo(client);
    expect(await repo.transitionBill(ID, ["approved", "post_failed"], "posting", { post_error: null })).toBeNull();
    expect(requests).toHaveLength(1);
    expect(requests[0].table).toBe("bills");
    expect(requests[0].steps).toEqual([
      ["update", [{ post_error: null, status: "posting" }]],
      ["eq", ["id", ID]],
      ["in", ["status", ["approved", "post_failed"]]],
      ["select", []],
    ]);
  });

  it("lists a supplier's recent bills without asking for the AI's reading, and asks nothing with no supplier", async () => {
    const { client, requests } = fakeClient(() => ({ data: [billJson({ supplier_list_id: "S-1", invoice_date: "2026-12-01" })], count: 1 }));
    const repo = createSupabaseRepo(client);
    const found = await repo.listSupplierBillsSince("S-1", "2025-11-10", { excludeBillId: ID.toUpperCase(), limit: 50 });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ id: ID, extraction: null, total_cents: 11000 });
    expect(requests).toHaveLength(1);
    expect(requests[0].table).toBe("bills");
    const [columns] = step(requests[0], "select") as [string];
    expect(columns.split(",")).not.toContain("extraction");
    expect(columns.split(",")).toEqual(expect.arrayContaining(["id", "status", "supplier_list_id", "ref_number", "invoice_number", "invoice_date", "total_cents", "posted_at", "doc_type"]));
    expect(columns).not.toContain("*");
    expect(step(requests[0], "eq")).toEqual(["supplier_list_id", "S-1"]);
    expect(requests[0].steps).toContainEqual(["neq", ["status", "discarded"]]);
    expect(requests[0].steps).toContainEqual(["neq", ["id", ID.toUpperCase()]]);
    expect(step(requests[0], "or")).toEqual(["invoice_date.gte.2025-11-10,invoice_date.is.null"]);
    expect(step(requests[0], "range")).toEqual([0, 49]);

    expect(await repo.listSupplierBillsSince("", "2025-11-10")).toEqual([]);
    expect(await repo.listSupplierBillsSince("S\u0000", "2025-11-10")).toEqual([]);
    expect(await repo.listSupplierBillsSince("S-1", "2025-11-10", { limit: 0 })).toEqual([]);
    await expect(repo.listSupplierBillsSince("S-1", "10/11/2025")).rejects.toBeInstanceOf(RepoInputError);
    expect(requests).toHaveLength(1); // none of those reached the database
  });

  it("never sends the actor's name with an event: the database takes it from the staff list", async () => {
    const { client, requests } = fakeClient(() => ({}));
    const repo = createSupabaseRepo(client);
    await repo.addEvent({ bill_id: ID, document_id: null, actor_id: null, actor_name: "Someone Else", type: "edited", detail: null } as never);
    expect(requests).toHaveLength(1);
    const sent = (step(requests[0], "insert") as [Record<string, unknown>])[0];
    expect(sent).not.toHaveProperty("actor_name");
    expect(sent).toMatchObject({ bill_id: ID, type: "edited" });
  });
});
