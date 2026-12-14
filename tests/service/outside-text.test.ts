/**
 * Text from outside the app (a scanned document's reading, a browser's request) with characters in it that the
 * database cannot hold: U+0000, and half of a two-part character. The Repo refuses such text outright, so it has to
 * be cleaned where it comes in, or one stray byte in a scan makes a document unreadable.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { readBody } from "@/lib/api/server";
import { getBillDetail, saveBillEdits } from "@/lib/bills/service";
import { ReaderError, type ExtractedInvoice } from "@/lib/extract/types";
import { readDocumentIntoBills, registerDocument } from "@/lib/intake";
import { storableDeep, storableText, storableTextOrNull } from "@/lib/outsideText";
import { RepoInputError } from "@/lib/repo";
import { bytes, codeHazeldene, exLine, fakeReader, hazeldene, world, type TestWorld } from "./helpers";

const NUL = "\u0000";
const HIGH = "\ud83d"; // the first half of an emoji, on its own
const LOW = "\udc14"; // the second half, on its own
const CHICKEN = "🐔";

/** True when any text anywhere in `value` (keys included) holds something the database cannot. */
function unstorable(value: unknown): boolean {
  if (typeof value === "string") return storableText(value) !== value;
  if (Array.isArray(value)) return value.some(unstorable);
  if (value && typeof value === "object") return Object.entries(value).some(([k, v]) => unstorable(k) || unstorable(v));
  return false;
}

describe("storableText", () => {
  it("takes out U+0000 wherever it is", () => {
    expect(storableText(`${NUL}Whole${NUL}${NUL} birds${NUL}`)).toBe("Whole birds");
    expect(storableText(NUL)).toBe("");
  });

  it("takes out half of a two-part character, and keeps a whole one", () => {
    expect(storableText(`Free range ${HIGH}`)).toBe("Free range ");
    expect(storableText(`${LOW}Free range`)).toBe("Free range");
    expect(storableText(`A${HIGH}${HIGH}B${LOW}${LOW}C`)).toBe("ABC");
    expect(storableText(`Chicken ${CHICKEN}!`)).toBe(`Chicken ${CHICKEN}!`);
    // the halves the wrong way round are two strays, not a pair
    expect(storableText(`x${LOW}${HIGH}y`)).toBe("xy");
    // a stray first half straight before a whole pair: only the stray goes
    expect(storableText(`${HIGH}${CHICKEN}`)).toBe(CHICKEN);
  });

  it("changes nothing else: line breaks, tabs, accents and symbols stay", () => {
    const text = "Café Zoë\n\tLine 2\r\n$1,234.50 — 10% “GST” ½ kg";
    expect(storableText(text)).toBe(text);
  });

  it("lets missing text through as it is", () => {
    expect(storableTextOrNull(null)).toBeNull();
    expect(storableTextOrNull(undefined)).toBeUndefined();
    expect(storableTextOrNull(`a${NUL}b`)).toBe("ab");
  });
});

describe("storableDeep", () => {
  it("cleans every piece of text at any depth, and the keys, and leaves everything else alone", () => {
    const cleaned = storableDeep({
      name: `Hazel${NUL}dene`,
      lines: [{ description: `Whole birds${HIGH}`, amount: 100, taxed: true, note: null }, `loose${NUL}`],
      [`ke${NUL}y`]: { deep: { deeper: [`x${LOW}`] } },
      count: 3,
    });
    expect(cleaned).toEqual({
      name: "Hazeldene",
      lines: [{ description: "Whole birds", amount: 100, taxed: true, note: null }, "loose"],
      key: { deep: { deeper: ["x"] } },
      count: 3,
    });
  });

  it("hands back the very same object when there is nothing to clean", () => {
    const value = { a: "plain", b: [1, 2, { c: `ok ${CHICKEN}` }], d: null };
    expect(storableDeep(value)).toBe(value);
    expect(storableDeep("plain")).toBe("plain");
    expect(storableDeep(42)).toBe(42);
    expect(storableDeep(null)).toBeNull();
  });

  it("does not touch things that are not plain data", () => {
    const when = new Date("2026-12-14T02:00:00Z");
    expect(storableDeep({ when }).when).toBe(when);
  });

  it("keeps a key called __proto__ as an ordinary key", () => {
    const cleaned = storableDeep(JSON.parse(`{"__proto__": {"admin": "yes${"\\u0000"}"}, "a": "b"}`)) as Record<string, unknown>;
    expect(Object.keys(cleaned).sort()).toEqual(["__proto__", "a"]);
    expect(({} as Record<string, unknown>).admin).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("a document whose reading holds characters the database cannot store", () => {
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

  async function stored(name = `scan-${++fileNumber}.pdf`) {
    const content = bytes(`%PDF-1.4 outside text ${++fileNumber}`);
    const path = w.store.put(content, "scan.pdf");
    const outcome = await registerDocument(w.ctx, w.store, { storage_path: path, file_name: name, content_type: "application/pdf", size_bytes: content.length }, w.staff.id);
    if (!("document" in outcome)) throw new Error("expected the file to be registered");
    return outcome.document;
  }

  const dirty = (): ExtractedInvoice =>
    hazeldene({
      invoice_number: `INV-77${NUL}01`,
      supplier_name: `Hazeldene's Chicken Farm Pty Ltd${NUL}${NUL}`,
      po_number: `PO${HIGH}-9`,
      note: `Stamp over the total${LOW}, hard to read.${NUL}`,
      bank_bsb: `063-${NUL}000`,
      lines: [exLine({ description: `Whole${NUL} birds ${CHICKEN}${HIGH}`, product_code: `WB${NUL}1`, unit: `kg${NUL}`, quantity: 40, unit_price: 2.5, amount: 100, amount_includes_gst: false, gst_treatment: "taxable" })],
    });

  it("the Repo itself still refuses such text, which is why it has to be cleaned on the way in", async () => {
    const document = await stored();
    await expect(w.repo.updateDocument(document.id, { error: `bad${NUL}` })).rejects.toBeInstanceOf(RepoInputError);
  });

  it("is read into a bill all the same, with those characters gone and nothing else changed", async () => {
    const document = await stored();
    const answer = await readDocumentIntoBills(w.ctx, w.store, document.id, w.staff.id, { read: fakeReader([dirty()]).read });

    expect(answer.document.status).toBe("read");
    expect(answer.document.error).toBeNull();
    expect(answer.bill_ids).toHaveLength(1);
    const bill = (await w.repo.getBill(answer.bill_ids[0]))!;
    expect(bill.invoice_number).toBe("INV-7701");
    expect(bill.ref_number).toBe("INV-7701");
    expect(bill.supplier_name_printed).toBe("Hazeldene's Chicken Farm Pty Ltd");
    expect(bill.po_number).toBe("PO-9");
    expect(bill.reader_note).toBe("Stamp over the total, hard to read.");
    expect(bill.bank_bsb_printed).toBe("063000");
    // the reading kept with the bill is clean too, so rebuilding the lines from it later cannot fail either
    expect(unstorable(bill.extraction)).toBe(false);
    expect((bill.extraction as ExtractedInvoice).lines[0].description).toBe(`Whole birds ${CHICKEN}`);
    // the supplier was still recognised, and the bill is one a person can open and check
    expect(bill.supplier_list_id).not.toBeNull();
    expect((await getBillDetail(w.ctx, w.store, bill.id))!.issues.filter((i) => i.level === "error")).toEqual([]);
  });

  it("records a reader failure whose message holds such characters, so the document can be tried again", async () => {
    const document = await stored();
    const failing = fakeReader(new ReaderError(`The scan could not be made out${NUL}.${HIGH}`));
    const answer = await readDocumentIntoBills(w.ctx, w.store, document.id, w.staff.id, { read: failing.read });
    expect(answer.document.status).toBe("failed");
    expect(answer.document.error).toBe("The scan could not be made out.");
  });

  it("keeps a file name on one line with those characters gone", async () => {
    const document = await stored(`Invoice${NUL} 77${HIGH}\n(final).pdf`);
    expect(document.file_name).toBe("Invoice 77 (final).pdf");
  });

  it("cleans what a browser sends before it is checked or stored", async () => {
    const request = new Request("http://localhost/api/bills/x", {
      method: "PUT",
      body: JSON.stringify({ memo: `Paid by card${NUL}${HIGH}`, lines: [{ description: `Freight${LOW}` }] }),
    });
    const body = await readBody(request, z.object({ memo: z.string(), lines: z.array(z.object({ description: z.string() })) }));
    expect(body).toEqual({ memo: "Paid by card", lines: [{ description: "Freight" }] });
  });

  it("so a memo pasted with a stray character saves instead of being refused", async () => {
    const document = await stored();
    const answer = await readDocumentIntoBills(w.ctx, w.store, document.id, w.staff.id, { read: fakeReader([hazeldene()]).read });
    const bill = (await w.repo.getBill(answer.bill_ids[0]))!;
    // what the route does with the body: readBody cleans it, then the service saves it
    const patch = storableDeep({ memo: `Second copy${NUL}` });
    const saved = await saveBillEdits(w.ctx, bill.id, { version: bill.version, patch }, w.staff.id);
    expect(saved.bill.memo).toBe("Second copy");
  });
});
