/**
 * Getting documents in: registering an upload, having it read into bills, and removing one that never became a bill.
 * Everything runs on the in-memory Repo, a bucket kept in memory and a reader with canned answers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Refusal } from "@/lib/bills/service";
import { ReaderError, type ExtractedInvoice } from "@/lib/extract/types";
import { billIdsForDocument, isUploadPath, readDocumentIntoBills, registerDocument, removeDocument } from "@/lib/intake";
import {
  ACC_POULTRY,
  BUSINESS,
  BUSINESS_ABN,
  SUP,
  bytes,
  codeHazeldene,
  fakeReader,
  hazeldene,
  invoice,
  memoryRows,
  sha256,
  world,
  type TestWorld,
} from "./helpers";

let w: TestWorld;
let errorLog: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  w = await world();
  // a read that reaches for the real reader by mistake must not get anywhere
  vi.stubEnv("ANTHROPIC_BASE_URL", "http://127.0.0.1:9");
  vi.stubEnv("ANTHROPIC_API_KEY", "test");
  errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const PDF = bytes("%PDF-1.4 an invoice from Hazeldene's");

function body(path: string, over: Record<string, unknown> = {}) {
  return { storage_path: path, file_name: "Invoice 1001.pdf", content_type: "application/pdf", size_bytes: PDF.length, ...over };
}

/** The Refusal a call fails with. Fails the test when the call succeeds or throws anything else. */
async function refusal(work: Promise<unknown>): Promise<Refusal> {
  try {
    await work;
  } catch (e) {
    expect(e).toBeInstanceOf(Refusal);
    return e as Refusal;
  }
  throw new Error("expected the call to be refused, and it went through");
}

async function registered(content: Uint8Array = PDF, name = "invoice.pdf") {
  const path = w.store.put(content, name);
  const outcome = await registerDocument(w.ctx, w.store, body(path, { file_name: name }), w.staff.id);
  if (!("document" in outcome)) throw new Error("expected the file to be registered");
  return outcome.document;
}

// ---------------------------------------------------------------------------------------------------------------------
describe("isUploadPath", () => {
  it("accepts the paths the browser's uploader makes", () => {
    expect(isUploadPath("2026/12/3f2b8c1e-9a4d-4c7b-8e21-5d6f7a8b9c0d-Invoice-123.pdf")).toBe(true);
    expect(isUploadPath("2027/01/3F2B8C1E-9A4D-4C7B-8E21-5D6F7A8B9C0D-scan_001.jpg")).toBe(true);
  });

  it("refuses anything else", () => {
    const id = "3f2b8c1e-9a4d-4c7b-8e21-5d6f7a8b9c0d";
    for (const path of [
      "",
      null,
      42,
      `2026/12/${id}-..`,
      `2026/12/../12/${id}-a.pdf`,
      `2026/12/${id}-a..pdf`,
      `/2026/12/${id}-a.pdf`,
      `bill-documents/2026/12/${id}-a.pdf`,
      `2026/12/${id}-a b.pdf`,
      `2026/12/${id}-a/b.pdf`,
      `2026/12/${id}-a\\b.pdf`,
      `2026/13/${id}-a.pdf`,
      `2026/00/${id}-a.pdf`,
      `1999/12/${id}-a.pdf`,
      `2026/12/${id}`,
      `2026/12/${id}-`,
      `2026/12/not-a-uuid-a.pdf`,
      `2026/12/${id}-a.pdf?download=1`,
      `2026/12/${id}-${"a".repeat(200)}.pdf`,
    ]) {
      expect(isUploadPath(path), String(path)).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("registerDocument", () => {
  it("records what is really in storage, whatever the browser claimed", async () => {
    const path = w.store.put(PDF, "Invoice-1001.pdf");
    const outcome = await registerDocument(w.ctx, w.store, body(path, { size_bytes: 5, content_type: "Application/PDF; charset=binary" }), w.staff.id);
    expect(outcome).toHaveProperty("document");
    if (!("document" in outcome)) return;
    expect(outcome.document).toMatchObject({
      storage_path: path,
      file_name: "Invoice 1001.pdf",
      content_type: "application/pdf",
      size_bytes: PDF.length,
      sha256: sha256(PDF),
      source: "upload",
      status: "uploaded",
      uploaded_by: w.staff.id,
    });
    expect(w.repo._state.events).toEqual([
      expect.objectContaining({ type: "uploaded", document_id: outcome.document.id, bill_id: null, actor_id: w.staff.id, actor_name: "Mary Office", detail: "Invoice 1001.pdf" }),
    ]);
  });

  it("keeps only the last part of a file name that comes with folders, on one line", async () => {
    const path = w.store.put(PDF);
    const outcome = await registerDocument(w.ctx, w.store, body(path, { file_name: "C:\\Users\\mary\\Scans\\Hazeldene\ninvoice.pdf" }), w.staff.id);
    expect("document" in outcome && outcome.document.file_name).toBe("Hazeldene invoice.pdf");
  });

  it("refuses a path that is not an upload path, without touching storage", async () => {
    for (const path of ["../secrets.txt", "2026/12/../../other-bucket/file.pdf", "/etc/passwd", "2026/12/not-an-upload.pdf"]) {
      const e = await refusal(registerDocument(w.ctx, w.store, body(path), w.staff.id));
      expect(e.kind).toBe("invalid");
      expect(e.code).toBe("bad_path");
    }
    expect(w.store.downloads).toEqual([]);
    expect(w.repo._state.documents.size).toBe(0);
  });

  it("refuses a file that is not in storage", async () => {
    const e = await refusal(registerDocument(w.ctx, w.store, body("2026/12/3f2b8c1e-9a4d-4c7b-8e21-5d6f7a8b9c0d-missing.pdf"), w.staff.id));
    expect(e.kind).toBe("invalid");
    expect(e.message).toBe("Invoice 1001.pdf could not be found in storage, so it has not been added. Add the file again.");
    expect(w.repo._state.documents.size).toBe(0);
  });

  it("refuses a file over 25 MB by its real size, and takes it out of storage", async () => {
    const path = w.store.put(new Uint8Array(25 * 1024 * 1024 + 1), "big.pdf");
    const e = await refusal(registerDocument(w.ctx, w.store, body(path, { file_name: "big.pdf", size_bytes: 1000 }), w.staff.id));
    expect(e.kind).toBe("too_large");
    expect(e.message).toBe("big.pdf is just over 25 MB, and the largest file that can be added is 25 MB. Scan it again at a lower quality, or split it into smaller files.");
    expect(w.store.removed).toEqual([path]);
    expect(w.repo._state.documents.size).toBe(0);

    const bigger = w.store.put(new Uint8Array(31 * 1024 * 1024), "bigger.pdf");
    const said = await refusal(registerDocument(w.ctx, w.store, body(bigger, { file_name: "bigger.pdf" }), w.staff.id));
    expect(said.message).toBe("bigger.pdf is 31.0 MB, and the largest file that can be added is 25 MB. Scan it again at a lower quality, or split it into smaller files.");
  });

  it("accepts a file of exactly 25 MB", async () => {
    const path = w.store.put(new Uint8Array(25 * 1024 * 1024), "just-fits.pdf");
    const outcome = await registerDocument(w.ctx, w.store, body(path), w.staff.id);
    expect("document" in outcome && outcome.document.size_bytes).toBe(25 * 1024 * 1024);
  });

  it("refuses an empty file", async () => {
    const path = w.store.put(new Uint8Array(0), "empty.pdf");
    const e = await refusal(registerDocument(w.ctx, w.store, body(path, { file_name: "empty.pdf" }), w.staff.id));
    expect(e.code).toBe("empty_file");
    expect(w.store.removed).toEqual([path]);
  });

  it("notices the same file added a second time, and says which bills came from the first", async () => {
    await codeHazeldene(w.repo);
    const first = await registered();
    const read = await readDocumentIntoBills(w.ctx, w.store, first.id, w.staff.id, { read: fakeReader([hazeldene(), hazeldene({ invoice_number: "INV-1002" })]).read });
    expect(read.bill_ids).toHaveLength(2);

    const again = w.store.put(PDF, "same-file-new-name.pdf");
    const outcome = await registerDocument(w.ctx, w.store, body(again), w.staff.id);
    expect(outcome).toEqual({ duplicateOf: expect.objectContaining({ id: first.id, status: "read" }), billIds: read.bill_ids });
    expect(w.repo._state.documents.size).toBe(1);
    // the second copy stays in storage: the person may still choose to add it again anyway
    expect(w.store.files.has(again)).toBe(true);
  });

  it("adds the same file again when the person has said to", async () => {
    const first = await registered();
    const again = w.store.put(PDF, "same-file.pdf");
    const outcome = await registerDocument(w.ctx, w.store, body(again, { allow_duplicate: true }), w.staff.id);
    expect("document" in outcome && outcome.document.id).not.toBe(first.id);
    expect("document" in outcome && outcome.document.sha256).toBe(first.sha256);
    expect(w.repo._state.documents.size).toBe(2);
  });

  it("answers a repeated registration of the same upload with the document it already made", async () => {
    const path = w.store.put(PDF);
    const first = await registerDocument(w.ctx, w.store, body(path), w.staff.id);
    const second = await registerDocument(w.ctx, w.store, body(path), w.staff.id);
    expect(second).toEqual(first);
    expect(w.repo._state.documents.size).toBe(1);
    expect(w.repo._state.events.filter((e) => e.type === "uploaded")).toHaveLength(1);
  });

  it("refuses a second document for a stored file that already has one", async () => {
    const path = w.store.put(PDF);
    await registerDocument(w.ctx, w.store, body(path), w.staff.id);
    const e = await refusal(registerDocument(w.ctx, w.store, body(path, { allow_duplicate: true }), w.staff.id));
    expect(e.kind).toBe("conflict");
    expect(e.code).toBe("already_registered");
    expect(w.repo._state.documents.size).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("readDocumentIntoBills", () => {
  it("turns one invoice into one draft bill", async () => {
    await codeHazeldene(w.repo, { notes: "Prices are per kilogram." });
    const doc = await registered(PDF, "Hazeldene-1001.pdf");
    const reader = fakeReader([hazeldene({ bank_bsb: "063-000", bank_account: "1234 5678" })]);
    w.tick(60_000);

    const answer = await readDocumentIntoBills(w.ctx, w.store, doc.id, w.staff.id, { read: reader.read });

    expect(answer.document).toMatchObject({ id: doc.id, status: "read", error: null, kind_note: null, read_at: w.ctx.now().toISOString() });
    expect(answer.bill_ids).toHaveLength(1);
    const bill = await w.repo.getBill(answer.bill_ids[0]);
    expect(bill).toMatchObject({
      document_id: doc.id,
      status: "needs_review",
      doc_type: "bill",
      supplier_list_id: SUP,
      supplier_abn_printed: "51824753556",
      invoice_number: "INV-1001",
      ref_number: "INV-1001",
      invoice_date: "2026-12-03",
      total_cents: 11000,
      gst_cents: 1000,
      line_mode: "summary",
      bank_bsb_printed: "063000",
      bank_account_printed: "12345678",
      created_by: w.staff.id,
    });
    expect(bill!.lines).toEqual([expect.objectContaining({ position: 0, amount_ex_cents: 10000, gst_cents: 1000, tax_code: "NCG", target: "account", account_list_id: ACC_POULTRY })]);
    expect(bill!.extraction).toMatchObject({ invoice_number: "INV-1001", total_inc_gst: 110 });

    // what the reader was given: the stored bytes, and who we and our suppliers are
    expect(reader.calls).toHaveLength(1);
    expect(reader.calls[0].input).toEqual({ bytes: PDF, contentType: "application/pdf", fileName: "Hazeldene-1001.pdf" });
    expect(reader.calls[0].ctx.businessName).toBe(BUSINESS);
    expect(reader.calls[0].ctx.businessAbn).toBe(BUSINESS_ABN);
    expect(reader.calls[0].ctx.today).toBe("2026-12-14");
    const offered = reader.calls[0].ctx.suppliers;
    expect(offered.map((s) => s.name)).toEqual(["Flemington Cleaning Supplies", "Hazeldene's Chicken Farm", "Visy Board"]); // not the inactive one
    expect(offered.find((s) => s.list_id === SUP)).toEqual({ list_id: SUP, name: "Hazeldene's Chicken Farm", abn: "51824753556", notes: "Prices are per kilogram." });

    const history = await w.repo.listEvents(bill!.id);
    expect(history).toEqual([
      expect.objectContaining({ type: "read", document_id: doc.id, actor_id: w.staff.id, detail: "Read from Hazeldene-1001.pdf, page 1. Supplier matched by the ABN on the document." }),
    ]);
  });

  it("uses Melbourne's date, not the server's", async () => {
    const doc = await registered();
    // 14 December, 11 pm in Melbourne is still the 14th there, though it is midday UTC; an hour later it is the 15th
    w.tick(Date.parse("2026-12-14T13:30:00Z") - w.ctx.now().getTime());
    const reader = fakeReader([hazeldene()]);
    await readDocumentIntoBills(w.ctx, w.store, doc.id, w.staff.id, { read: reader.read });
    expect(reader.calls[0].ctx.today).toBe("2026-12-15");
  });

  it("makes a bill for each invoice in a file that holds three, in the order they sit in the file", async () => {
    await codeHazeldene(w.repo);
    const doc = await registered();
    const three = [
      hazeldene({ invoice_number: "INV-1", page_from: 1, page_to: 1 }),
      hazeldene({ invoice_number: "INV-2", page_from: 2, page_to: 3, total_inc_gst: 220, subtotal_ex_gst: 200, gst_total: 20, lines: [] }),
      hazeldene({ kind: "credit_note", invoice_number: "CN-3", page_from: 4, page_to: 4, supplier_name: "A business nobody has heard of", supplier_abn: null }),
    ];
    const answer = await readDocumentIntoBills(w.ctx, w.store, doc.id, w.staff.id, { read: fakeReader(three).read });

    expect(answer.document.status).toBe("read");
    expect(answer.bill_ids).toHaveLength(3);
    const bills = await Promise.all(answer.bill_ids.map((id) => w.repo.getBill(id)));
    expect(bills.map((b) => [b!.invoice_number, b!.doc_type, b!.page_from, b!.page_to, b!.supplier_list_id])).toEqual([
      ["INV-1", "bill", 1, 1, SUP],
      ["INV-2", "bill", 2, 3, SUP],
      ["CN-3", "credit", 4, 4, null],
    ]);
    expect(new Set(bills.map((b) => b!.document_id))).toEqual(new Set([doc.id]));
    expect((await w.repo.listEvents(answer.bill_ids[1]))[0].detail).toBe("Read from invoice.pdf, pages 2 to 3. Supplier matched by the ABN on the document.");
    expect((await w.repo.listEvents(answer.bill_ids[2]))[0].detail).toBe("Read from invoice.pdf, page 4. No supplier could be matched, so one has to be chosen.");
    expect(await billIdsForDocument(w.repo, doc.id)).toEqual(answer.bill_ids);
  });

  it("makes nothing from a statement: the document becomes no_bill with a note of what it is", async () => {
    const doc = await registered();
    const statement = invoice({ kind: "statement", kind_note: "Supplier statement for November", invoice_number: null });
    const answer = await readDocumentIntoBills(w.ctx, w.store, doc.id, w.staff.id, { read: fakeReader([statement]).read });

    expect(answer.bill_ids).toEqual([]);
    expect(answer.document).toMatchObject({ status: "no_bill", kind_note: "Supplier statement for November", error: null, read_at: w.ctx.now().toISOString() });
    expect(w.repo._state.bills.size).toBe(0);
  });

  it("has words for a document the reader could not put a name to", async () => {
    const doc = await registered();
    const answer = await readDocumentIntoBills(w.ctx, w.store, doc.id, w.staff.id, {
      read: fakeReader([invoice({ kind: "other", kind_note: null }), invoice({ kind: "statement", kind_note: "  " })]).read,
    });
    expect(answer.document).toMatchObject({ status: "no_bill", kind_note: "Not an invoice or credit note; Supplier statement" });

    const empty = await registered(bytes("another file"), "blank.pdf");
    const nothing = await readDocumentIntoBills(w.ctx, w.store, empty.id, w.staff.id, { read: fakeReader([]).read });
    expect(nothing.document).toMatchObject({ status: "no_bill", kind_note: "Nothing that looks like an invoice was found in this file" });
  });

  it("makes bills from the invoices in a file that also holds a statement", async () => {
    const doc = await registered();
    const answer = await readDocumentIntoBills(w.ctx, w.store, doc.id, w.staff.id, {
      read: fakeReader([invoice({ kind: "statement", kind_note: "Statement" }), hazeldene()]).read,
    });
    expect(answer.document.status).toBe("read");
    expect(answer.bill_ids).toHaveLength(1);
  });

  it("records a reader failure on the document in the reader's own words, and the read can be tried again", async () => {
    const doc = await registered();
    const sentence = "The AI reader is busy at the moment. Wait a minute and try again.";
    const failed = await readDocumentIntoBills(w.ctx, w.store, doc.id, w.staff.id, { read: fakeReader(new ReaderError(sentence, new Error("529 overloaded"))).read });
    expect(failed).toEqual({ document: expect.objectContaining({ id: doc.id, status: "failed", error: sentence, read_at: null }), bill_ids: [] });
    expect(w.repo._state.bills.size).toBe(0);

    const retried = await readDocumentIntoBills(w.ctx, w.store, doc.id, w.staff.id, { read: fakeReader([hazeldene()]).read });
    expect(retried.document).toMatchObject({ status: "read", error: null });
    expect(retried.bill_ids).toHaveLength(1);
  });

  it("says something plain when the failure is not the reader's, and keeps the detail for the server log", async () => {
    const doc = await registered();
    const answer = await readDocumentIntoBills(w.ctx, w.store, doc.id, w.staff.id, {
      read: fakeReader(new Error("connect ECONNREFUSED 10.0.0.7:5432 password=hunter2")).read,
    });
    expect(answer.document.status).toBe("failed");
    expect(answer.document.error).toBe("Something went wrong while this file was being read. Try again; if it keeps happening, let an admin know.");
    expect(JSON.stringify(answer)).not.toContain("hunter2");
    expect(errorLog).toHaveBeenCalledWith("readDocumentIntoBills: the read failed", expect.objectContaining({ message: expect.stringContaining("ECONNREFUSED") }));
  });

  it("fails the document, not the request, when the stored file cannot be fetched", async () => {
    const doc = await registered();
    w.store.failNextDownload = new Error("storage is down");
    const reader = fakeReader([hazeldene()]);
    const answer = await readDocumentIntoBills(w.ctx, w.store, doc.id, w.staff.id, { read: reader.read });
    expect(answer.document).toMatchObject({ status: "failed", error: "The stored copy of this file could not be opened. Try again; if it keeps happening, remove the file and add it again." });
    expect(reader.calls).toHaveLength(0);
  });

  it("reads a document once when two requests ask at the same moment", async () => {
    const doc = await registered();
    let release: (invoices: ExtractedInvoice[]) => void = () => {};
    const reader = fakeReader(() => new Promise<ExtractedInvoice[]>((resolve) => (release = resolve)));

    const first = readDocumentIntoBills(w.ctx, w.store, doc.id, w.staff.id, { read: reader.read });
    const second = readDocumentIntoBills(w.ctx, w.store, doc.id, w.admin.id, { read: reader.read });
    const e = await refusal(second);
    expect(e.kind).toBe("conflict");
    expect(e.code).toBe("busy");
    expect(e.message).toBe("This file is already being read. Give it a minute: its bills will appear in the inbox when the read has finished.");
    expect((await w.repo.getDocument(doc.id))!.status).toBe("reading");

    await vi.waitFor(() => expect(reader.calls).toHaveLength(1));
    release([hazeldene()]);
    const answer = await first;
    expect(answer.bill_ids).toHaveLength(1);
    expect(reader.calls).toHaveLength(1);
    expect(w.repo._state.bills.size).toBe(1);
  });

  it("answers a read of a document that has already been read with the bills it made, without reading again", async () => {
    const doc = await registered();
    const first = await readDocumentIntoBills(w.ctx, w.store, doc.id, w.staff.id, { read: fakeReader([hazeldene()]).read });
    const reader = fakeReader([hazeldene()]);
    const again = await readDocumentIntoBills(w.ctx, w.store, doc.id, w.staff.id, { read: reader.read });
    expect(again).toEqual(first);
    expect(reader.calls).toHaveLength(0);
    expect(w.repo._state.bills.size).toBe(1);

    const statement = await registered(bytes("a statement"), "statement.pdf");
    await readDocumentIntoBills(w.ctx, w.store, statement.id, w.staff.id, { read: fakeReader([invoice({ kind: "statement", kind_note: "Statement" })]).read });
    const second = await readDocumentIntoBills(w.ctx, w.store, statement.id, w.staff.id, { read: reader.read });
    expect(second).toEqual({ document: expect.objectContaining({ status: "no_bill" }), bill_ids: [] });
    expect(reader.calls).toHaveLength(0);
  });

  it("refuses a document that does not exist", async () => {
    const e = await refusal(readDocumentIntoBills(w.ctx, w.store, "3f2b8c1e-9a4d-4c7b-8e21-5d6f7a8b9c0d", w.staff.id, { read: fakeReader([]).read }));
    expect(e.kind).toBe("not_found");
    const junk = await refusal(readDocumentIntoBills(w.ctx, w.store, "not-an-id", w.staff.id, { read: fakeReader([]).read }));
    expect(junk.kind).toBe("not_found");
  });

  it("gives up on a read that takes longer than the time allowed, and leaves the document able to be read again", async () => {
    const doc = await registered();
    const never = fakeReader(() => new Promise<ExtractedInvoice[]>(() => {}));
    const answer = await readDocumentIntoBills(w.ctx, w.store, doc.id, w.staff.id, { read: never.read, budgetMs: 40 });
    expect(answer.document).toMatchObject({
      status: "failed",
      error: "The AI reader took too long to answer. Try again in a minute. If it keeps happening with this file, split it into smaller files.",
    });
    const retried = await readDocumentIntoBills(w.ctx, w.store, doc.id, w.staff.id, { read: fakeReader([hazeldene()]).read });
    expect(retried.document.status).toBe("read");
  });

  it("never leaves the document in 'reading', whatever is thrown and wherever", async () => {
    const doc = await registered();
    const causes: Array<() => void> = [
      () => vi.spyOn(w.repo, "getRefData").mockRejectedValueOnce(new Error("database timeout")),
      () => vi.spyOn(w.repo, "listAliases").mockRejectedValueOnce(new Error("database timeout")),
      () => vi.spyOn(w.repo, "listLineRules").mockRejectedValueOnce(new Error("database timeout")),
      () => vi.spyOn(w.repo, "createBill").mockRejectedValueOnce(new Error("database timeout")),
      () => vi.spyOn(w.repo, "addEvent").mockRejectedValueOnce(new Error("database timeout")),
    ];
    for (const cause of causes) {
      cause();
      const answer = await readDocumentIntoBills(w.ctx, w.store, doc.id, w.staff.id, { read: fakeReader([hazeldene()]).read });
      expect(answer.document.status).toBe("failed");
      expect(answer.bill_ids).toEqual([]);
      expect((await w.repo.getDocument(doc.id))!.status).toBe("failed");
      vi.restoreAllMocks();
      errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    }
    // and after all of that it still reads cleanly, with nothing left over from the failed tries waiting to be checked
    const answer = await readDocumentIntoBills(w.ctx, w.store, doc.id, w.staff.id, { read: fakeReader([hazeldene()]).read });
    expect(answer.document.status).toBe("read");
    const waiting = await w.repo.listBills({ status: ["needs_review"] });
    expect(waiting.map((b) => b.id)).toEqual(answer.bill_ids);
  });

  it("sets aside the bills already made when a later one cannot be saved, so a second read does not double them", async () => {
    const doc = await registered();
    const two = [hazeldene({ invoice_number: "INV-1" }), hazeldene({ invoice_number: "INV-2" })];
    const realCreate = w.repo.createBill.bind(w.repo);
    let calls = 0;
    vi.spyOn(w.repo, "createBill").mockImplementation(async (bill, lines) => {
      calls += 1;
      if (calls === 2) throw new Error("database timeout");
      return realCreate(bill, lines);
    });

    const failed = await readDocumentIntoBills(w.ctx, w.store, doc.id, w.staff.id, { read: fakeReader(two).read });
    expect(failed.document.status).toBe("failed");
    expect(failed.bill_ids).toEqual([]);
    const leftOver = [...w.repo._state.bills.values()];
    expect(leftOver).toHaveLength(1);
    expect(leftOver[0]).toMatchObject({ status: "discarded", invoice_number: "INV-1", discard_reason: expect.stringContaining("interrupted") });

    const retried = await readDocumentIntoBills(w.ctx, w.store, doc.id, w.staff.id, { read: fakeReader(two).read });
    expect(retried.bill_ids).toHaveLength(2);
    const waiting = await w.repo.listBills({ status: ["needs_review"] });
    expect(waiting.map((b) => b.invoice_number).sort()).toEqual(["INV-1", "INV-2"]);
  });

  it("makes the bills once when a slow read is given up on, started again, and then both finish", async () => {
    const doc = await registered();
    let releaseSlow: (invoices: ExtractedInvoice[]) => void = () => {};
    const slowReader = fakeReader(() => new Promise<ExtractedInvoice[]>((resolve) => (releaseSlow = resolve)));
    const slow = readDocumentIntoBills(w.ctx, w.store, doc.id, w.staff.id, { read: slowReader.read });
    await vi.waitFor(() => expect(slowReader.calls).toHaveLength(1));

    // the housekeeping gives up on the slow read; a person presses "try again" and that read finishes first
    await w.repo.transitionDocument(doc.id, ["reading"], "failed");
    const quick = await readDocumentIntoBills(w.ctx, w.store, doc.id, w.staff.id, { read: fakeReader([hazeldene()]).read });
    expect(quick.bill_ids).toHaveLength(1);

    releaseSlow([hazeldene()]);
    const late = await slow;
    expect(late).toEqual(quick);
    expect(w.repo._state.bills.size).toBe(1);
    expect((await w.repo.getDocument(doc.id))!.status).toBe("read");
  });

  it("does not mark a newer read as failed when an abandoned one fails late", async () => {
    const doc = await registered();
    let failSlow: (e: Error) => void = () => {};
    const slowReader = fakeReader(() => new Promise<ExtractedInvoice[]>((_, reject) => (failSlow = reject)));
    const slow = readDocumentIntoBills(w.ctx, w.store, doc.id, w.staff.id, { read: slowReader.read });
    await vi.waitFor(() => expect(slowReader.calls).toHaveLength(1));
    await w.repo.transitionDocument(doc.id, ["reading"], "failed");
    const quick = await readDocumentIntoBills(w.ctx, w.store, doc.id, w.staff.id, { read: fakeReader([hazeldene()]).read });

    failSlow(new ReaderError("The AI reader had a problem at its end. Try again in a minute."));
    const late = await slow;
    expect(late.document).toMatchObject({ status: "read", error: null });
    expect((await w.repo.getDocument(doc.id))!.status).toBe("read");
    expect(quick.bill_ids).toHaveLength(1);
  });

  it("lets the reader say so when the business name has not been set, rather than guessing who we are", async () => {
    const bare = await world({ BUSINESS_NAME: undefined, BUSINESS_ABN: undefined });
    const path = bare.store.put(PDF);
    const outcome = await registerDocument(bare.ctx, bare.store, body(path), bare.staff.id);
    if (!("document" in outcome)) throw new Error("expected the file to be registered");
    const reader = fakeReader([hazeldene()]);
    await readDocumentIntoBills(bare.ctx, bare.store, outcome.document.id, bare.staff.id, { read: reader.read });
    expect(reader.calls[0].ctx.businessName).toBe("");
    expect(reader.calls[0].ctx.businessAbn).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("removeDocument", () => {
  it("removes the stored file, the row and its history when no bill was made from it", async () => {
    const doc = await registered();
    await readDocumentIntoBills(w.ctx, w.store, doc.id, w.staff.id, { read: fakeReader(new ReaderError("Could not be read.")).read });
    const rows = memoryRows(w.repo);

    await removeDocument(w.ctx, w.store, rows, doc.id, w.admin.id);

    expect(w.store.removed).toEqual([doc.storage_path]);
    expect(await w.repo.getDocument(doc.id)).toBeNull();
    expect(w.repo._state.events).toEqual([
      expect.objectContaining({ type: "document_removed", document_id: null, bill_id: null, actor_id: w.admin.id, detail: "invoice.pdf was removed. No bill had been made from it." }),
    ]);
    // gone means the same file can be added afresh
    const again = w.store.put(PDF);
    expect(await registerDocument(w.ctx, w.store, body(again), w.staff.id)).toHaveProperty("document");
  });

  it("refuses when a bill was made from the document, even a discarded one", async () => {
    const doc = await registered();
    const read = await readDocumentIntoBills(w.ctx, w.store, doc.id, w.staff.id, { read: fakeReader([hazeldene()]).read });
    await w.repo.transitionBill(read.bill_ids[0], ["needs_review"], "discarded", { discard_reason: "Not ours" });
    const e = await refusal(removeDocument(w.ctx, w.store, memoryRows(w.repo), doc.id, w.staff.id));
    expect(e.kind).toBe("conflict");
    expect(e.code).toBe("has_bills");
    expect(w.store.removed).toEqual([]);
    expect(await w.repo.getDocument(doc.id)).not.toBeNull();
  });

  it("refuses while the document is being read", async () => {
    const doc = await registered();
    await w.repo.transitionDocument(doc.id, ["uploaded"], "reading");
    const e = await refusal(removeDocument(w.ctx, w.store, memoryRows(w.repo), doc.id, w.staff.id));
    expect(e.code).toBe("busy");
    expect(w.store.removed).toEqual([]);
  });

  it("says so when the document is not there", async () => {
    const e = await refusal(removeDocument(w.ctx, w.store, memoryRows(w.repo), "3f2b8c1e-9a4d-4c7b-8e21-5d6f7a8b9c0d", w.staff.id));
    expect(e.kind).toBe("not_found");
  });

  it("keeps the row when the stored file cannot be removed", async () => {
    const doc = await registered();
    vi.spyOn(w.store, "remove").mockRejectedValueOnce(new Error("storage is down"));
    await expect(removeDocument(w.ctx, w.store, memoryRows(w.repo), doc.id, w.staff.id)).rejects.toThrow("storage is down");
    expect(await w.repo.getDocument(doc.id)).not.toBeNull();
  });
});
