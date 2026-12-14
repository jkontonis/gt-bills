/**
 * The read with nothing injected: the reader's own client, as lib/intake builds it, talking to a stand-in for the
 * Claude API on this machine (the one the reader's own tests use). This is what shows the client is made with a
 * wait that fits inside a server function and one retry, and that a read that overruns is cut off.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { READER_MAX_RETRIES, READER_TIMEOUT_MS, READ_BUDGET_MS, readDocumentIntoBills, registerDocument } from "@/lib/intake";
import { answerText, pdfBytes, startFakeApi, wireInvoice, type FakeApi } from "../extract/helpers";
import { SUP, world, type TestWorld } from "./helpers";

let api: FakeApi;
let w: TestWorld;

beforeAll(async () => {
  api = await startFakeApi();
});
afterAll(async () => {
  await api.close();
});
beforeEach(async () => {
  api.requests.length = 0;
  w = await world();
  // the SDK takes its address and key from the environment, exactly as it does in production
  vi.stubEnv("ANTHROPIC_BASE_URL", api.baseURL);
  vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
  vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "");
  vi.stubEnv("CLAUDE_MODEL", "");
  vi.stubEnv("CLAUDE_EFFORT", "");
  vi.stubEnv("CLAUDE_FALLBACKS", "");
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function uploaded() {
  const path = w.store.put(pdfBytes(), "Hazeldene-1001.pdf");
  const outcome = await registerDocument(w.ctx, w.store, { storage_path: path, file_name: "Hazeldene-1001.pdf", content_type: "application/pdf", size_bytes: 1 }, w.staff.id);
  if (!("document" in outcome)) throw new Error("expected the file to be registered");
  return outcome.document;
}

describe("reading with the real client", () => {
  it("keeps the whole read inside the 300 seconds the route is allowed", () => {
    expect(READER_TIMEOUT_MS).toBe(240_000);
    expect(READER_MAX_RETRIES).toBe(1);
    expect(READ_BUDGET_MS).toBeLessThan(300_000);
    expect(READ_BUDGET_MS).toBeGreaterThan(READER_TIMEOUT_MS);
  });

  it("reads a document through a client that waits 240 seconds at most", async () => {
    const doc = await uploaded();
    api.reply = {
      kind: "message",
      blocks: [{ type: "text", text: answerText(wireInvoice({ supplier_name: "Hazeldene's Chicken Farm Pty Ltd", supplier_abn: "51 824 753 556", supplier_list_id: SUP, bill_to_name: "G&T Chickens Pty Ltd" })) }],
    };

    const answer = await readDocumentIntoBills(w.ctx, w.store, doc.id, w.staff.id);

    expect(answer.document.status).toBe("read");
    expect(answer.bill_ids).toHaveLength(1);
    expect(await w.repo.getBill(answer.bill_ids[0])).toMatchObject({ supplier_list_id: SUP, invoice_number: "INV-00123", total_cents: 11000 });
    expect(api.requests).toHaveLength(1);
    expect(api.requests[0].headers["x-stainless-timeout"]).toBe("240");
  });

  it("tries once more, and only once, when the API is overloaded", async () => {
    const doc = await uploaded();
    api.reply = { kind: "http_error", status: 529, type: "overloaded_error" };

    const answer = await readDocumentIntoBills(w.ctx, w.store, doc.id, w.staff.id);

    expect(api.requests).toHaveLength(2);
    expect(answer.document).toMatchObject({ status: "failed", error: "The AI reader is busy at the moment. Wait a minute and try again." });
  });

  it("cuts off a read that overruns its time, and the document can be read again", async () => {
    const doc = await uploaded();
    api.reply = { kind: "hang" };

    const started = Date.now();
    const answer = await readDocumentIntoBills(w.ctx, w.store, doc.id, w.staff.id, { budgetMs: 300 });

    expect(Date.now() - started).toBeLessThan(5000);
    expect(answer.document).toMatchObject({
      status: "failed",
      error: "The AI reader took too long to answer. Try again in a minute. If it keeps happening with this file, split it into smaller files.",
    });
    // the request was dropped, not left to run on: nothing is retried once the time is up
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(api.requests).toHaveLength(1);
  });
});
