/**
 * What every implementation of the Repo (src/lib/repo/types.ts) must do. One suite, run against each of them:
 *
 *   tests/repo/memory.test.ts      the in-memory Repo
 *   tests/repo/supabase.test.ts    the Supabase Repo, against a real database (skipped unless one is configured)
 *
 * `makeRepo` is called before every test and must hand back a Repo over an EMPTY store: no documents, bills,
 * attempts, log entries, reference data, supplier knowledge, locks or events, and the settings and the connection
 * as they are on a new database. (The Supabase run wipes its test database to get there.)
 *
 * Nothing here looks inside an implementation. Timestamps are compared as moments, not as text, because the two
 * implementations write them differently (2026-12-14T02:00:00.000Z and 2026-12-14T02:00:00+00:00).
 */
import { beforeEach, describe, expect, it } from "vitest";
import { BillNotEditableError, NotFoundError, RepoInputError } from "@/lib/repo/errors";
import { StaleVersionError, type NewDocument, type Repo } from "@/lib/repo/types";
import type { AttemptOutcome, BillStatus, NewBill, NewBillLine, PostAttempt, ReckonSupplier } from "@/lib/types";

export interface ContractOptions {
  /**
   * Adds a person to the staff list the Repo takes names from and returns their staff id. The Repo interface has no
   * way to add staff (admins do that in the app), so each test file supplies its own. Without it, the few tests that
   * need a real staff member are skipped.
   */
  addStaff?: (fullName: string) => Promise<string> | string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** An id in the right shape that no row has. */
const MISSING = "99999999-9999-4999-8999-999999999999";
/** What lib/crypto's encryptSecret writes: v1.<iv>.<tag>.<ciphertext>. */
const ENCRYPTED = "v1.q83vEjRWeJA.ASNFZ4mrze8BI0VniavN7w.3q2-7w";
const ENCRYPTED_2 = "v1.AAECAwQFBgcICQoL.ASNFZ4mrze8BI0VniavN7w.c2VjcmV0";

const DOCUMENT_KEYS = [
  "content_type", "created_at", "error", "file_name", "id", "kind_note", "read_at", "sha256", "size_bytes", "source",
  "source_from", "source_ref", "status", "storage_path", "uploaded_by",
];
const BILL_KEYS = [
  "acknowledged_warnings", "approved_at", "approved_by", "approved_version", "bank_account_printed", "bank_bsb_printed", "confidence",
  "created_at", "created_by", "discard_reason", "doc_type", "document_id", "due_date", "extraction", "gst_cents", "id", "invoice_date",
  "invoice_number", "line_mode", "memo", "page_from", "page_to", "po_number", "post_error", "posted_at", "posted_by",
  "reader_note", "reckon_duplicate", "reckon_total_cents", "reckon_txn_id", "ref_number", "status", "subtotal_cents",
  "supplier_abn_printed", "supplier_list_id", "supplier_name_printed", "total_cents", "updated_at", "version",
];
const LINE_KEYS = [
  "account_list_id", "amount_ex_cents", "bill_id", "class_list_id", "description", "gst_cents", "id", "item_list_id", "position",
  "quantity", "target", "tax_code", "unit_price",
];
const ATTEMPT_KEYS = [
  "batch_id", "bill_id", "http_status", "id", "marker", "outcome", "request_id", "resolved_at", "sent_doc_type", "sent_fingerprint",
  "sent_ref_number", "sent_supplier_list_id", "started_at", "started_by", "status_code", "status_message", "txn_id",
];
const LOG_KEYS = ["batch_id", "created_at", "duration_ms", "error", "http_status", "id", "purpose", "request_id", "request_xml", "response_xml"];
const CONNECTION_KEYS = [
  "access_token_enc", "access_token_expires_at", "company_name", "connected_at", "connected_by", "consecutive_errors", "file_password_enc",
  "file_path", "file_username", "id", "last_error", "last_sync_at", "last_sync_error", "last_sync_job_at", "paused_until", "pending_request_id",
  "pending_request_purpose", "pending_request_started_at", "refresh_token_enc", "refresh_token_obtained_at", "updated_at",
];
const ALL_STATUSES: BillStatus[] = ["needs_review", "approved", "posting", "posted", "post_failed", "post_unknown", "discarded"];

let counter = 0;
function unique(prefix: string): string {
  counter += 1;
  return `${prefix}-${Date.now().toString(36)}-${counter}`;
}

function newDoc(overrides: Partial<NewDocument> = {}): NewDocument {
  const tag = unique("doc");
  return {
    storage_path: `2026/12/${tag}.pdf`,
    file_name: "invoice.pdf",
    content_type: "application/pdf",
    size_bytes: 1000,
    sha256: tag,
    source: "upload",
    source_ref: null,
    source_from: null,
    uploaded_by: null,
    ...overrides,
  };
}

function newBill(overrides: Partial<NewBill> = {}): NewBill {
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

function newLine(position: number, overrides: Partial<NewBillLine> = {}): NewBillLine {
  return {
    position,
    description: `Line ${position}`,
    quantity: null,
    unit_price: null,
    amount_ex_cents: 1000,
    gst_cents: 100,
    tax_code: "NCG",
    target: "account",
    account_list_id: "A-1",
    item_list_id: null,
    class_list_id: null,
    ...overrides,
  };
}

function newAttempt(billId: string, overrides: Partial<Omit<PostAttempt, "id" | "started_at" | "resolved_at">> = {}) {
  return {
    bill_id: billId,
    batch_id: "batch-1",
    marker: unique("GTB"),
    outcome: "sending" as AttemptOutcome,
    request_id: null,
    http_status: null,
    status_code: null,
    status_message: null,
    txn_id: null,
    started_by: null,
    ...overrides,
  };
}

function supplier(listId: string, name: string, overrides: Partial<Omit<ReckonSupplier, "synced_at">> = {}): Omit<ReckonSupplier, "synced_at"> {
  return { list_id: listId, name, company_name: null, abn: null, terms_name: null, is_active: true, time_modified: null, ...overrides };
}

/** A timestamp as a moment in time. */
function moment(iso: string | null): number {
  expect(typeof iso).toBe("string");
  const ms = Date.parse(iso as string);
  expect(Number.isNaN(ms)).toBe(false);
  return ms;
}

/** The store's clock and this machine's are the same clock, give or take. */
function expectRecent(iso: string | null): void {
  expect(Math.abs(moment(iso) - Date.now())).toBeLessThan(120_000);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const ids = (rows: { id: string }[]) => rows.map((r) => r.id);
const sortedKeys = (row: object) => Object.keys(row).sort();

export function runRepoContract(name: string, makeRepo: () => Promise<Repo> | Repo, options: ContractOptions = {}): void {
  const withStaff = options.addStaff ? it : it.skip;
  const addStaff = async (fullName: string) => {
    if (!options.addStaff) throw new Error("this test needs options.addStaff");
    return options.addStaff(fullName);
  };

  describe(`Repo contract: ${name}`, () => {
    let repo: Repo;
    beforeEach(async () => {
      repo = await makeRepo();
    });

    // ---------------------------------------------------------------------------------------------------------------
    describe("documents", () => {
      it("records a document and hands it back complete", async () => {
        const doc = await repo.createDocument(
          newDoc({
            file_name: "Tax Invoice 1001.pdf",
            size_bytes: 3_000_000_000,
            source: "email",
            source_ref: "<msg-1@example.test>",
            source_from: "Accounts <accounts@acme.test>",
          }),
        );
        expect(sortedKeys(doc)).toEqual(DOCUMENT_KEYS);
        expect(doc.id).toMatch(UUID);
        expect(doc).toMatchObject({
          file_name: "Tax Invoice 1001.pdf",
          content_type: "application/pdf",
          size_bytes: 3_000_000_000,
          source: "email",
          source_ref: "<msg-1@example.test>",
          source_from: "Accounts <accounts@acme.test>",
          status: "uploaded",
          error: null,
          kind_note: null,
          uploaded_by: null,
          read_at: null,
        });
        expectRecent(doc.created_at);
        expect(await repo.getDocument(doc.id)).toEqual(doc);
      });

      it("returns null for a document that is not there", async () => {
        expect(await repo.getDocument(MISSING)).toBeNull();
        expect(await repo.getDocument("not-an-id")).toBeNull();
        expect(await repo.getDocument("")).toBeNull();
        expect(await repo.findDocumentBySha("no-such-sha")).toBeNull();
      });

      it("finds a document by its SHA-256, and the first one when the same file was recorded twice", async () => {
        const first = await repo.createDocument(newDoc({ sha256: "same-bytes" }));
        await repo.createDocument(newDoc({ sha256: "other-bytes" }));
        const again = await repo.createDocument(newDoc({ sha256: "same-bytes" }));
        expect(again.id).not.toBe(first.id);
        expect((await repo.findDocumentBySha("same-bytes"))?.id).toBe(first.id);
        expect((await repo.findDocumentBySha("other-bytes"))?.sha256).toBe("other-bytes");
      });

      it("refuses a second document at the same storage path", async () => {
        const doc = await repo.createDocument(newDoc());
        await expect(repo.createDocument(newDoc({ storage_path: doc.storage_path }))).rejects.toMatchObject({ code: "23505" });
        expect(await repo.listDocuments()).toHaveLength(1);
      });

      it("refuses a document that cannot be stored as it is", async () => {
        const bad: Partial<Record<keyof NewDocument, unknown>>[] = [
          { source: "fax" },
          { size_bytes: -1 },
          { size_bytes: 1.5 },
          { size_bytes: Number.NaN },
          { storage_path: "" },
          { file_name: null },
          { uploaded_by: "not-an-id" },
        ];
        for (const overrides of bad) {
          await expect(repo.createDocument(newDoc(overrides as Partial<NewDocument>))).rejects.toBeInstanceOf(RepoInputError);
        }
        expect(await repo.listDocuments()).toEqual([]);
      });

      it("updates only what the patch names", async () => {
        const doc = await repo.createDocument(newDoc());
        const failed = await repo.updateDocument(doc.id, { status: "failed", error: "The file is password protected." });
        expect(failed).toMatchObject({ id: doc.id, status: "failed", error: "The file is password protected.", kind_note: null, read_at: null });

        const noBill = await repo.updateDocument(doc.id, { status: "no_bill", error: null, kind_note: "supplier statement", read_at: "2026-12-14T02:03:04.000Z" });
        expect(noBill).toMatchObject({ status: "no_bill", error: null, kind_note: "supplier statement", file_name: doc.file_name, sha256: doc.sha256 });
        expect(moment(noBill.read_at)).toBe(Date.parse("2026-12-14T02:03:04.000Z"));
        expect(moment(noBill.created_at)).toBe(moment(doc.created_at));
        expect(await repo.getDocument(doc.id)).toEqual(noBill);

        // undefined means "leave it alone", exactly like a key that is not there
        const same = await repo.updateDocument(doc.id, { status: undefined, kind_note: undefined });
        expect(same).toEqual(noBill);
        expect(await repo.updateDocument(doc.id, {})).toEqual(noBill);
      });

      it("ignores anything in a patch that is not a patchable column", async () => {
        const doc = await repo.createDocument(newDoc());
        const patch = { status: "read", file_name: "renamed.pdf", sha256: "forged", id: MISSING } as unknown as { status: "read" };
        const updated = await repo.updateDocument(doc.id, patch);
        expect(updated).toMatchObject({ id: doc.id, status: "read", file_name: doc.file_name, sha256: doc.sha256 });
      });

      it("refuses a bad patch and an update to a document that is not there", async () => {
        const doc = await repo.createDocument(newDoc());
        await expect(repo.updateDocument(doc.id, { status: "done" as never })).rejects.toBeInstanceOf(RepoInputError);
        await expect(repo.updateDocument(doc.id, { read_at: "14/12/2026" })).rejects.toBeInstanceOf(RepoInputError);
        await expect(repo.updateDocument(doc.id, { read_at: "2026-12-14T02:03:04" })).rejects.toBeInstanceOf(RepoInputError);
        await expect(repo.updateDocument(MISSING, { status: "read" })).rejects.toBeInstanceOf(NotFoundError);
        await expect(repo.updateDocument("not-an-id", { status: "read" })).rejects.toBeInstanceOf(NotFoundError);
        await expect(repo.updateDocument(MISSING, {})).rejects.toBeInstanceOf(NotFoundError);
        expect((await repo.getDocument(doc.id))?.status).toBe("uploaded");
      });

      it("moves a document from one status to another only when it is where the caller thinks it is", async () => {
        const doc = await repo.createDocument(newDoc());
        const reading = await repo.transitionDocument(doc.id, ["uploaded", "failed"], "reading");
        expect(reading).toMatchObject({ id: doc.id, status: "reading" });
        expect(await repo.transitionDocument(doc.id, ["uploaded", "failed"], "reading")).toBeNull();
        expect((await repo.getDocument(doc.id))?.status).toBe("reading");
        expect(await repo.transitionDocument(MISSING, ["uploaded"], "reading")).toBeNull();
        expect(await repo.transitionDocument("not-an-id", ["uploaded"], "reading")).toBeNull();
        expect(await repo.transitionDocument(doc.id, [], "read")).toBeNull();
        await expect(repo.transitionDocument(doc.id, ["reading"], "finished" as never)).rejects.toBeInstanceOf(RepoInputError);
        expect((await repo.getDocument(doc.id))?.status).toBe("reading");
      });

      it("changes other fields in the same step as the status, and none of them when the move does not happen", async () => {
        const doc = await repo.createDocument(newDoc());
        await repo.transitionDocument(doc.id, ["uploaded"], "reading");
        await repo.updateDocument(doc.id, { error: "Reading in progress since 2026-12-14T02:00:00.000Z." });

        // not where the caller thinks it is: nothing is written
        expect(await repo.transitionDocument(doc.id, ["uploaded"], "failed", { error: "It could not be read." })).toBeNull();
        expect(await repo.getDocument(doc.id)).toMatchObject({ status: "reading", error: "Reading in progress since 2026-12-14T02:00:00.000Z." });

        const failed = await repo.transitionDocument(doc.id, ["reading"], "failed", { error: "It could not be read." });
        expect(failed).toMatchObject({ id: doc.id, status: "failed", error: "It could not be read.", kind_note: null, read_at: null });
        expect(await repo.getDocument(doc.id)).toEqual(failed);

        await repo.transitionDocument(doc.id, ["failed"], "reading");
        const done = await repo.transitionDocument(doc.id, ["reading"], "no_bill", { error: null, kind_note: "a statement", read_at: "2026-12-14T02:03:04Z" });
        expect(done).toMatchObject({ status: "no_bill", error: null, kind_note: "a statement" });
        expect(Date.parse(done!.read_at!)).toBe(Date.parse("2026-12-14T02:03:04Z"));
        expect(await repo.getDocument(doc.id)).toEqual(done);

        // an empty patch is a plain move; what is in the patch is checked like any other change to a document
        expect(await repo.transitionDocument(doc.id, ["no_bill"], "failed", {})).toMatchObject({ status: "failed", kind_note: "a statement" });
        await expect(repo.transitionDocument(doc.id, ["failed"], "reading", { read_at: "14/12/2026" })).rejects.toBeInstanceOf(RepoInputError);
        await expect(repo.transitionDocument(doc.id, ["failed"], "reading", { error: "bad \u0000 text" })).rejects.toBeInstanceOf(RepoInputError);
        expect((await repo.getDocument(doc.id))?.status).toBe("failed");
      });

      it("lets exactly one of several readers take a document", async () => {
        const doc = await repo.createDocument(newDoc());
        const results = await Promise.all(Array.from({ length: 6 }, () => repo.transitionDocument(doc.id, ["uploaded"], "reading")));
        expect(results.filter((r) => r !== null)).toHaveLength(1);
        expect(results.find((r) => r !== null)).toMatchObject({ id: doc.id, status: "reading" });
      });

      it("lists documents newest first, by status and up to a limit", async () => {
        const a = await repo.createDocument(newDoc());
        const b = await repo.createDocument(newDoc());
        const c = await repo.createDocument(newDoc());
        await repo.updateDocument(b.id, { status: "failed", error: "unreadable" });
        expect(ids(await repo.listDocuments())).toEqual([c.id, b.id, a.id]);
        expect(ids(await repo.listDocuments({}))).toEqual([c.id, b.id, a.id]);
        expect(ids(await repo.listDocuments({ status: ["uploaded"] }))).toEqual([c.id, a.id]);
        expect(ids(await repo.listDocuments({ status: ["failed", "reading"] }))).toEqual([b.id]);
        expect(await repo.listDocuments({ status: [] })).toEqual([]);
        expect(ids(await repo.listDocuments({ limit: 2 }))).toEqual([c.id, b.id]);
        expect(ids(await repo.listDocuments({ status: ["uploaded"], limit: 1 }))).toEqual([c.id]);
        expect(await repo.listDocuments({ limit: 0 })).toEqual([]);
        expect((await repo.listDocuments())[1]).toEqual(await repo.getDocument(b.id));
      });
    });

    // ---------------------------------------------------------------------------------------------------------------
    describe("bills: creating and reading", () => {
      it("creates a bill with its lines and hands it back complete", async () => {
        const doc = await repo.createDocument(newDoc());
        const extraction = { supplier: { name: "Bob's Bins & Co", abn: null }, lines: [{ description: "Bin hire", amount: 12.5, tags: ["a", "b"] }], pages: 2, ok: true };
        const bill = await repo.createBill(
          newBill({
            document_id: doc.id,
            doc_type: "credit",
            supplier_list_id: "S-1",
            supplier_name_printed: "Bob's Bins & Co",
            supplier_abn_printed: "12345678901",
            invoice_number: "CN-77",
            ref_number: "CN-77",
            invoice_date: "2026-11-30",
            due_date: "2026-12-31",
            po_number: "PO 4411",
            memo: "Returned bins",
            subtotal_cents: 123_456_789_012,
            gst_cents: 0,
            total_cents: 123_456_789_012,
            line_mode: "lines",
            page_from: 2,
            page_to: 3,
            extraction,
            reader_note: "Handwritten total",
            confidence: "low",
            bank_bsb_printed: "063000",
            bank_account_printed: "12345678",
            acknowledged_warnings: ["total_mismatch", "new_bank_details"],
          }),
          [
            newLine(1, { description: "Second", quantity: 2.5, unit_price: 1.23456, amount_ex_cents: -309, gst_cents: 0, tax_code: "NCF", target: "item", account_list_id: null, item_list_id: "I-1" }),
            newLine(0, { description: "First", amount_ex_cents: 123_456_789_321, gst_cents: 0, tax_code: null, class_list_id: "C-1" }),
          ],
        );

        expect(sortedKeys(bill)).toEqual([...BILL_KEYS, "lines"].sort());
        expect(bill.id).toMatch(UUID);
        expect(bill).toMatchObject({
          document_id: doc.id,
          doc_type: "credit",
          status: "needs_review",
          version: 1,
          supplier_list_id: "S-1",
          supplier_name_printed: "Bob's Bins & Co",
          supplier_abn_printed: "12345678901",
          invoice_number: "CN-77",
          ref_number: "CN-77",
          invoice_date: "2026-11-30",
          due_date: "2026-12-31",
          po_number: "PO 4411",
          memo: "Returned bins",
          subtotal_cents: 123_456_789_012,
          gst_cents: 0,
          total_cents: 123_456_789_012,
          line_mode: "lines",
          page_from: 2,
          page_to: 3,
          reader_note: "Handwritten total",
          confidence: "low",
          bank_bsb_printed: "063000",
          bank_account_printed: "12345678",
          acknowledged_warnings: ["total_mismatch", "new_bank_details"],
          approved_by: null,
          approved_at: null,
          approved_version: null,
          reckon_duplicate: null,
          posted_by: null,
          posted_at: null,
          reckon_txn_id: null,
          reckon_total_cents: null,
          post_error: null,
          discard_reason: null,
          created_by: null,
        });
        expect(bill.extraction).toEqual(extraction);
        expectRecent(bill.created_at);
        expect(moment(bill.updated_at)).toBe(moment(bill.created_at));

        expect(bill.lines).toHaveLength(2);
        expect(sortedKeys(bill.lines[0])).toEqual(LINE_KEYS);
        expect(bill.lines.map((l) => l.position)).toEqual([0, 1]);
        expect(bill.lines[0]).toMatchObject({ bill_id: bill.id, description: "First", quantity: null, unit_price: null, amount_ex_cents: 123_456_789_321, gst_cents: 0, tax_code: null, target: "account", account_list_id: "A-1", item_list_id: null, class_list_id: "C-1" });
        expect(bill.lines[1]).toMatchObject({ bill_id: bill.id, description: "Second", quantity: 2.5, unit_price: 1.23456, amount_ex_cents: -309, gst_cents: 0, tax_code: "NCF", target: "item", account_list_id: null, item_list_id: "I-1", class_list_id: null });
        expect(bill.lines[0].id).toMatch(UUID);
        expect(bill.lines[0].id).not.toBe(bill.lines[1].id);

        expect(await repo.getBill(bill.id)).toEqual(bill);
      });

      it("creates a bill with nothing filled in and no lines", async () => {
        const bill = await repo.createBill(newBill(), []);
        expect(bill).toMatchObject({ version: 1, status: "needs_review", doc_type: "bill", line_mode: "summary", total_cents: null, invoice_date: null, extraction: null, acknowledged_warnings: [], lines: [] });
        expect(await repo.getBill(bill.id)).toEqual(bill);
      });

      it("gives its own id, version and timestamps whatever was sent", async () => {
        const sneaky = { ...newBill({ memo: "sneaky" }), id: MISSING, version: 42, created_at: "2001-01-01T00:00:00Z", updated_at: "2001-01-01T00:00:00Z" };
        const bill = await repo.createBill(sneaky, [{ ...newLine(0), id: MISSING, bill_id: MISSING } as NewBillLine]);
        expect(bill.id).not.toBe(MISSING);
        expect(bill.version).toBe(1);
        expectRecent(bill.created_at);
        expectRecent(bill.updated_at);
        expect(bill.lines[0].id).not.toBe(MISSING);
        expect(bill.lines[0].bill_id).toBe(bill.id);
        expect(await repo.getBill(MISSING)).toBeNull();
      });

      it("keeps the timestamps and Reckon details a bill is created with", async () => {
        const bill = await repo.createBill(
          newBill({ status: "posted", approved_at: "2026-12-01T09:30:00+11:00", posted_at: "2026-12-01T22:45:10.250Z", reckon_txn_id: "1A2B-1700000000", reckon_total_cents: 11000 }),
          [],
        );
        expect(bill.status).toBe("posted");
        expect(moment(bill.approved_at)).toBe(Date.parse("2026-11-30T22:30:00Z"));
        expect(moment(bill.posted_at)).toBe(Date.parse("2026-12-01T22:45:10.250Z"));
        expect(bill).toMatchObject({ reckon_txn_id: "1A2B-1700000000", reckon_total_cents: 11000 });
      });

      it("returns null for a bill that is not there", async () => {
        expect(await repo.getBill(MISSING)).toBeNull();
        expect(await repo.getBill("not-an-id")).toBeNull();
        expect(await repo.getBill("")).toBeNull();
      });

      it("finds a bill by its id whatever the case of the letters", async () => {
        const bill = await repo.createBill(newBill(), []);
        expect((await repo.getBill(bill.id.toUpperCase()))?.id).toBe(bill.id);
      });

      it("refuses a bill that cannot be stored as it is, and creates nothing", async () => {
        const badBills: Record<string, unknown>[] = [
          { doc_type: "invoice" },
          { status: "sent" },
          { line_mode: "each" },
          { confidence: "sure" },
          { total_cents: 12.5 },
          { total_cents: Number.NaN },
          { gst_cents: "1000" },
          { subtotal_cents: Number.MAX_SAFE_INTEGER + 2 },
          { invoice_date: "31/12/2026" },
          { invoice_date: "12/31/2026" },
          { due_date: "2026-02-30" },
          { approved_at: "yesterday" },
          { acknowledged_warnings: null },
          { acknowledged_warnings: "total_mismatch" },
          { page_from: 1.5 },
          { document_id: "not-an-id" },
          { status: "posted" }, // posted means it is in Reckon: it must carry Reckon's transaction id
          { status: "posted", reckon_txn_id: "" },
        ];
        for (const overrides of badBills) {
          await expect(repo.createBill(newBill(overrides as Partial<NewBill>), [newLine(0)])).rejects.toBeInstanceOf(RepoInputError);
        }
        const badLines: Record<string, unknown>[][] = [
          [newLine(0), newLine(0)] as never,
          [{ position: -1 }],
          [{ position: 0.5 }],
          [{ target: "stock" }],
          [{ amount_ex_cents: 10.5 }],
          [{ amount_ex_cents: Number.NaN }],
          [{ amount_ex_cents: null }],
          [{ gst_cents: null }],
          [{ description: null }],
          [{ quantity: Number.POSITIVE_INFINITY }],
        ];
        for (const lines of badLines) {
          const built = lines.map((l, i) => ({ ...newLine(i), ...l })) as NewBillLine[];
          await expect(repo.createBill(newBill({ memo: "half" }), built)).rejects.toBeInstanceOf(RepoInputError);
        }
        await expect(repo.createBill(newBill(), "not a list" as never)).rejects.toBeInstanceOf(RepoInputError);
        expect(await repo.listBills()).toEqual([]);
      });

      it("refuses a bill for a document that does not exist", async () => {
        await expect(repo.createBill(newBill({ document_id: MISSING }), [newLine(0)])).rejects.toMatchObject({ code: "23503" });
        expect(await repo.listBills()).toEqual([]);
      });

      it("hands back copies: changing what was returned changes nothing stored", async () => {
        const bill = await repo.createBill(newBill({ memo: "original", acknowledged_warnings: ["a"], extraction: { n: 1 } }), [newLine(0)]);
        bill.memo = "changed";
        bill.acknowledged_warnings.push("b");
        (bill.extraction as { n: number }).n = 2;
        bill.lines[0].amount_ex_cents = 999_999;
        bill.lines.pop();
        const again = await repo.getBill(bill.id);
        expect(again).toMatchObject({ memo: "original", acknowledged_warnings: ["a"], extraction: { n: 1 } });
        expect(again?.lines).toHaveLength(1);
        expect(again?.lines[0].amount_ex_cents).toBe(1000);
      });
    });

    // ---------------------------------------------------------------------------------------------------------------
    describe("bills: lists and counts", () => {
      async function fourBills() {
        await repo.syncSuppliers([supplier("S-1", "Acme Packaging Pty Ltd")], true);
        const doc = await repo.createDocument(newDoc({ file_name: "acme-1001.pdf" }));
        const seed = await repo.createBill(newBill({ document_id: doc.id, supplier_list_id: "S-1", supplier_name_printed: "ACME PACKAGING", invoice_number: "INV-1001", ref_number: "INV-1001", total_cents: 11000 }), [newLine(0), newLine(1)]);
        const b2 = await repo.createBill(newBill({ status: "approved", supplier_list_id: "S-1", supplier_name_printed: "Acme", invoice_number: "A_50%", ref_number: "  inv-1001 " }), []);
        const b3 = await repo.createBill(newBill({ status: "discarded", supplier_list_id: "S-1", supplier_name_printed: "Acme", invoice_number: "INV-1001", ref_number: "INV-1001" }), []);
        const b4 = await repo.createBill(newBill({ supplier_list_id: "S-UNKNOWN", supplier_name_printed: "Zed Transport", invoice_number: "Z-9", ref_number: "INV-1001" }), []);
        return { doc, seed, b2, b3, b4 };
      }

      it("lists bills newest first with the supplier's name and the document's file name", async () => {
        const { seed, b2, b3, b4 } = await fourBills();
        const list = await repo.listBills();
        expect(ids(list)).toEqual([b4.id, b3.id, b2.id, seed.id]);
        expect(sortedKeys(list[3])).toEqual([...BILL_KEYS, "document_file_name", "supplier_name"].sort());
        // the name in Reckon when the supplier is matched, the printed name otherwise
        expect(list[3]).toMatchObject({ supplier_name: "Acme Packaging Pty Ltd", document_file_name: "acme-1001.pdf", total_cents: 11000, version: 1 });
        expect(list[0]).toMatchObject({ supplier_name: "Zed Transport", document_file_name: null });
        expect(ids(await repo.listBills({}))).toEqual([b4.id, b3.id, b2.id, seed.id]);
        const { lines, ...withoutLines } = seed;
        expect(lines).toHaveLength(2);
        expect(list[3]).toEqual({ ...withoutLines, supplier_name: "Acme Packaging Pty Ltd", document_file_name: "acme-1001.pdf" });
      });

      it("shows no supplier name when there is neither a match nor a printed name", async () => {
        const bill = await repo.createBill(newBill(), []);
        expect((await repo.listBills())[0]).toMatchObject({ id: bill.id, supplier_name: null, document_file_name: null });
      });

      it("filters by status and supplier", async () => {
        const { seed, b2, b3, b4 } = await fourBills();
        expect(ids(await repo.listBills({ status: ["needs_review"] }))).toEqual([b4.id, seed.id]);
        expect(ids(await repo.listBills({ status: ["approved", "discarded"] }))).toEqual([b3.id, b2.id]);
        expect(await repo.listBills({ status: [] })).toEqual([]);
        expect(await repo.listBills({ status: ["posted"] })).toEqual([]);
        expect(ids(await repo.listBills({ supplierListId: "S-1" }))).toEqual([b3.id, b2.id, seed.id]);
        expect(ids(await repo.listBills({ status: ["needs_review"], supplierListId: "S-1" }))).toEqual([seed.id]);
        expect(await repo.listBills({ supplierListId: "S-2" })).toEqual([]);
        await expect(repo.listBills({ status: ["sent" as never] })).rejects.toBeInstanceOf(RepoInputError);
      });

      it("reads a part of the filter that is null or missing as 'not filtered', the supplier included", async () => {
        const { seed, b2, b3, b4 } = await fourBills();
        const noSupplier = await repo.createBill(newBill({ supplier_name_printed: "Nobody yet" }), []);
        const all = [noSupplier.id, b4.id, b3.id, b2.id, seed.id];
        // "no supplier asked for" is any supplier. It is never "the bills that have no supplier".
        expect(ids(await repo.listBills({ supplierListId: null as never }))).toEqual(all);
        expect(ids(await repo.listBills({ supplierListId: undefined }))).toEqual(all);
        expect(ids(await repo.listBills({ status: null as never, supplierListId: null as never, search: null as never, limit: null as never, offset: null as never }))).toEqual(all);
        expect(ids(await repo.listBills(null as never))).toEqual(all);
        expect(ids(await repo.listBills(undefined))).toEqual(all);
        expect(ids(await repo.listBills({ supplierListId: null as never, status: ["needs_review"] }))).toEqual([noSupplier.id, b4.id, seed.id]);
        expect(ids(await repo.listBills({ supplierListId: null as never, search: "acme" }))).toEqual([b3.id, b2.id, seed.id]);
        // an empty supplier id is an id like any other, and no bill has it
        expect(await repo.listBills({ supplierListId: "" })).toEqual([]);
      });

      it("refuses a filter that is not what it says it is, instead of guessing", async () => {
        await fourBills();
        for (const supplierListId of [42, true, {}, ["S-1"]]) {
          await expect(repo.listBills({ supplierListId: supplierListId as never }), JSON.stringify(supplierListId)).rejects.toBeInstanceOf(RepoInputError);
        }
        await expect(repo.listBills({ supplierListId: 42 as never })).rejects.toThrow("filter.supplierListId must be text.");
        await expect(repo.listBills({ search: 42 as never })).rejects.toThrow("filter.search must be text.");
        await expect(repo.listBills({ status: "approved" as never })).rejects.toThrow("filter.status must be a list of statuses.");
        await expect(repo.listBills("approved" as never)).rejects.toBeInstanceOf(RepoInputError);
        await expect(repo.listBills(["approved"] as never)).rejects.toBeInstanceOf(RepoInputError);
        await expect(repo.listBills({ limit: "ten" as never })).rejects.toBeInstanceOf(RepoInputError);
      });

      it("searches the supplier's name, the printed name, the invoice number and the Ref No. as plain text", async () => {
        const { seed, b2, b3, b4 } = await fourBills();
        expect(ids(await repo.listBills({ search: "packaging pty" }))).toEqual([b3.id, b2.id, seed.id]);
        expect(ids(await repo.listBills({ search: "ZED" }))).toEqual([b4.id]);
        // b2 and b4 have the Ref No. INV-1001 though their invoice numbers are A_50% and Z-9: the lists show the Ref No.,
        // so a search for what the list shows finds them (it once matched the invoice number only)
        expect(ids(await repo.listBills({ search: "inv-10" }))).toEqual([b4.id, b3.id, b2.id, seed.id]);
        expect(ids(await repo.listBills({ search: "z-9" }))).toEqual([b4.id]);
        expect(ids(await repo.listBills({ search: "  zed transport " }))).toEqual([b4.id]);
        // % and _ are ordinary characters, not wildcards
        expect(ids(await repo.listBills({ search: "_50%" }))).toEqual([b2.id]);
        expect(ids(await repo.listBills({ search: "%" }))).toEqual([b2.id]);
        expect(await repo.listBills({ search: "no such thing" })).toEqual([]);
        expect(await repo.listBills({ search: "" })).toHaveLength(4);
        expect(await repo.listBills({ search: "   " })).toHaveLength(4);
        expect(ids(await repo.listBills({ search: "acme", status: ["approved"] }))).toEqual([b2.id]);
      });

      it("pages with limit and offset", async () => {
        const { seed, b2, b3, b4 } = await fourBills();
        expect(ids(await repo.listBills({ limit: 2 }))).toEqual([b4.id, b3.id]);
        expect(ids(await repo.listBills({ limit: 2, offset: 1 }))).toEqual([b3.id, b2.id]);
        expect(ids(await repo.listBills({ offset: 3 }))).toEqual([seed.id]);
        expect(await repo.listBills({ offset: 10 })).toEqual([]);
        expect(await repo.listBills({ limit: 0 })).toEqual([]);
      });

      it("counts bills by status, with a zero for every status that has none", async () => {
        expect(await repo.countBillsByStatus()).toEqual({ needs_review: 0, approved: 0, posting: 0, posted: 0, post_failed: 0, post_unknown: 0, discarded: 0 });
        await fourBills();
        expect(await repo.countBillsByStatus()).toEqual({ needs_review: 2, approved: 1, posting: 0, posted: 0, post_failed: 0, post_unknown: 0, discarded: 1 });
      });
    });

    // ---------------------------------------------------------------------------------------------------------------
    describe("bills: saving a reviewer's edits", () => {
      async function seedBill(overrides: Partial<NewBill> = {}) {
        return repo.createBill(
          newBill({ supplier_list_id: "S-1", supplier_name_printed: "ACME PACKAGING", invoice_number: "INV-1001", ref_number: "INV-1001", invoice_date: "2026-12-01", due_date: "2026-12-31", subtotal_cents: 10000, gst_cents: 1000, total_cents: 11000, line_mode: "lines", ...overrides }),
          [newLine(0, { description: "Cartons", amount_ex_cents: 8500, gst_cents: 850 }), newLine(1, { description: "Freight", amount_ex_cents: 1500, gst_cents: 150 })],
        );
      }

      it("applies the keys that are present, leaves the rest alone and moves the version on", async () => {
        const bill = await seedBill();
        const saved = await repo.saveBill(bill.id, 1, {
          invoice_number: "INV-1001A",
          ref_number: "INV-1001A",
          due_date: null,
          memo: "Checked",
          total_cents: 11550,
          doc_type: "credit",
          line_mode: "summary",
          acknowledged_warnings: ["total_mismatch"],
          po_number: undefined,
        });
        expect(sortedKeys(saved)).toEqual([...BILL_KEYS, "lines"].sort());
        expect(saved).toMatchObject({
          id: bill.id,
          version: 2,
          invoice_number: "INV-1001A",
          ref_number: "INV-1001A",
          due_date: null,
          memo: "Checked",
          total_cents: 11550,
          doc_type: "credit",
          line_mode: "summary",
          acknowledged_warnings: ["total_mismatch"],
          invoice_date: "2026-12-01",
          subtotal_cents: 10000,
          gst_cents: 1000,
          supplier_list_id: "S-1",
          po_number: null,
          status: "needs_review",
        });
        expect(moment(saved.created_at)).toBe(moment(bill.created_at));
        expect(moment(saved.updated_at)).toBeGreaterThanOrEqual(moment(bill.updated_at));
        expectRecent(saved.updated_at);
        // no lines were given, so the lines are exactly the ones that were there
        expect(saved.lines).toEqual(bill.lines);
        expect(await repo.getBill(bill.id)).toEqual(saved);
      });

      it("takes nothing but the reviewer's columns from the patch", async () => {
        const bill = await seedBill();
        const patch = {
          memo: "legit",
          status: "posted",
          version: 99,
          id: MISSING,
          reckon_txn_id: "FAKE-1",
          reckon_total_cents: 1,
          approved_by: MISSING,
          posted_at: "2026-12-01T00:00:00Z",
          created_at: "1999-01-01T00:00:00Z",
          supplier_name_printed: "Somebody Else",
          extraction: { forged: true },
          document_id: MISSING,
        };
        const saved = await repo.saveBill(bill.id, 1, patch as never);
        expect(saved).toMatchObject({ id: bill.id, memo: "legit", version: 2, status: "needs_review", reckon_txn_id: null, reckon_total_cents: null, approved_by: null, posted_at: null, supplier_name_printed: "ACME PACKAGING", extraction: null, document_id: null });
        expect(moment(saved.created_at)).toBe(moment(bill.created_at));
        expect(await repo.getBill(MISSING)).toBeNull();
      });

      it("replaces the lines when lines are given, and removes them all for an empty list", async () => {
        const bill = await seedBill();
        const saved = await repo.saveBill(bill.id, 1, {}, [newLine(0, { description: "Only line", quantity: 1, unit_price: 105, amount_ex_cents: 10500, gst_cents: 1050, target: "item", account_list_id: null, item_list_id: "I-1" })]);
        expect(saved.version).toBe(2);
        expect(saved.memo).toBeNull();
        expect(saved.lines).toHaveLength(1);
        expect(saved.lines[0]).toMatchObject({ bill_id: bill.id, position: 0, description: "Only line", quantity: 1, unit_price: 105, amount_ex_cents: 10500, gst_cents: 1050, target: "item", item_list_id: "I-1" });
        expect(ids(bill.lines)).not.toContain(saved.lines[0].id);

        const reordered = await repo.saveBill(bill.id, 2, { memo: "two lines" }, [newLine(5, { description: "later" }), newLine(2, { description: "earlier" })]);
        expect(reordered.lines.map((l) => l.description)).toEqual(["earlier", "later"]);
        expect(reordered.lines.map((l) => l.position)).toEqual([2, 5]);

        const emptied = await repo.saveBill(bill.id, 3, {}, []);
        expect(emptied.version).toBe(4);
        expect(emptied.lines).toEqual([]);
        expect((await repo.getBill(bill.id))?.lines).toEqual([]);
      });

      it("refuses a stale version with StaleVersionError and changes nothing", async () => {
        const bill = await seedBill();
        await repo.saveBill(bill.id, 1, { memo: "first save" });
        for (const version of [1, 3, 0, -1, 1.5, Number.NaN, undefined, null, "2"]) {
          await expect(repo.saveBill(bill.id, version as number, { memo: "late" }, [])).rejects.toBeInstanceOf(StaleVersionError);
        }
        await expect(repo.saveBill(bill.id, 1, { memo: "late" })).rejects.toThrow("This bill was changed by someone else. Reload it and try again.");
        const stored = await repo.getBill(bill.id);
        expect(stored).toMatchObject({ memo: "first save", version: 2 });
        expect(stored?.lines).toHaveLength(2);
      });

      it("lets exactly one of two people saving the same version win", async () => {
        const bill = await seedBill();
        const results = await Promise.allSettled([repo.saveBill(bill.id, 1, { memo: "from A" }), repo.saveBill(bill.id, 1, { memo: "from B" })]);
        const won = results.filter((r) => r.status === "fulfilled");
        const lost = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
        expect(won).toHaveLength(1);
        expect(lost).toHaveLength(1);
        expect(lost[0].reason).toBeInstanceOf(StaleVersionError);
        const stored = await repo.getBill(bill.id);
        expect(stored?.version).toBe(2);
        expect(["from A", "from B"]).toContain(stored?.memo);
      });

      it("can be saved while needs_review, approved or post_failed, and a save always leaves the bill to be checked with no approval on it", async () => {
        const bill = await seedBill();
        expect((await repo.saveBill(bill.id, 1, { memo: "while needs_review" })).version).toBe(2);

        // approved, then changed: what was approved is no longer what the bill says, so the approval goes with the save
        const approval = { approved_at: "2026-12-14T02:00:00Z", approved_version: 2 };
        expect(await repo.transitionBill(bill.id, ["needs_review"], "approved", approval)).toMatchObject({ status: "approved", approved_version: 2 });
        const changed = await repo.saveBill(bill.id, 2, { memo: "while approved" });
        expect(changed).toMatchObject({ version: 3, status: "needs_review", approved_by: null, approved_at: null, approved_version: null, memo: "while approved" });
        expect(await repo.getBill(bill.id)).toEqual(changed);
        // ... and it cannot be sent as it is: there is nothing to claim, and no other way into "posting"
        expect(await repo.claimBill(bill.id)).toBeNull();
        expect(await repo.transitionBill(bill.id, ["approved", "post_failed"], "posting")).toBeNull();

        // approved again, sent, not taken by Reckon, then changed: the same, whatever Reckon's reason was
        await repo.transitionBill(bill.id, ["needs_review"], "approved", { ...approval, approved_version: 3 });
        expect(await repo.claimBill(bill.id)).toMatchObject({ status: "posting", version: 3, approved_version: 3 });
        await repo.transitionBill(bill.id, ["posting"], "post_failed", { post_error: "Reckon said no." });
        const saved = await repo.saveBill(bill.id, 3, { memo: "while post_failed" });
        expect(saved).toMatchObject({ version: 4, status: "needs_review", approved_by: null, approved_at: null, approved_version: null, post_error: "Reckon said no.", memo: "while post_failed" });
        expect(await repo.claimBill(bill.id)).toBeNull();
        expect(await repo.transitionBill(bill.id, ["approved", "post_failed"], "posting")).toBeNull();
        expect((await repo.getBill(bill.id))?.status).toBe("needs_review");

        // a save with nothing in it is still a save: the version moves, so the approval cannot stand
        await repo.transitionBill(bill.id, ["needs_review"], "approved", { ...approval, approved_version: 4 });
        expect(await repo.saveBill(bill.id, 4, {})).toMatchObject({ version: 5, status: "needs_review", approved_version: null });
      });

      it("never lets a save choose the status or the approval for itself", async () => {
        const bill = await seedBill();
        const sneaky = { memo: "edited", status: "approved", approved_version: 2, approved_at: "2026-12-14T02:00:00Z", reckon_duplicate: null };
        const saved = await repo.saveBill(bill.id, 1, sneaky as never);
        expect(saved).toMatchObject({ memo: "edited", status: "needs_review", approved_version: null, approved_at: null, version: 2 });
        expect(await repo.claimBill(bill.id)).toBeNull();
      });

      it("refuses a save in any other status with BillNotEditableError and changes nothing", async () => {
        const cases: { status: BillStatus; extra?: Partial<NewBill> }[] = [
          { status: "posting", extra: { approved_version: 1 } },
          { status: "post_unknown" },
          { status: "posted", extra: { reckon_txn_id: "TXN-1" } },
          { status: "discarded" },
        ];
        for (const c of cases) {
          const bill = await seedBill({ status: c.status, ...c.extra });
          const attempt = repo.saveBill(bill.id, 1, { memo: "too late" }, []);
          await expect(attempt).rejects.toBeInstanceOf(BillNotEditableError);
          await expect(attempt).rejects.toMatchObject({ status: c.status });
          const stored = await repo.getBill(bill.id);
          expect(stored).toMatchObject({ memo: null, version: 1, status: c.status });
          expect(stored?.lines).toHaveLength(2);
          // someone else's save is reported before "it can no longer be changed"
          await expect(repo.saveBill(bill.id, 7, { memo: "too late" })).rejects.toBeInstanceOf(StaleVersionError);
        }
      });

      it("says so in plain words when a bill can no longer be changed", async () => {
        const bill = await seedBill({ status: "posted", reckon_txn_id: "TXN-1" });
        await expect(repo.saveBill(bill.id, 1, {})).rejects.toThrow("This bill is already in Reckon, so it can no longer be changed here.");
      });

      it("refuses a save of a bill that is not there", async () => {
        await expect(repo.saveBill(MISSING, 1, { memo: "x" })).rejects.toBeInstanceOf(NotFoundError);
        await expect(repo.saveBill("not-an-id", 1, { memo: "x" })).rejects.toBeInstanceOf(NotFoundError);
        await expect(repo.saveBill(MISSING, Number.NaN, {})).rejects.toBeInstanceOf(NotFoundError);
      });

      it("refuses edits that cannot be stored, as a whole: neither the bill nor its lines change", async () => {
        const bill = await seedBill();
        const badPatches: Record<string, unknown>[] = [
          { doc_type: null },
          { doc_type: "invoice" },
          { line_mode: "each" },
          { line_mode: null },
          { gst_cents: "ten" },
          { total_cents: 0.5 },
          { total_cents: Number.NaN },
          { invoice_date: "31/12/2026" },
          { due_date: "2026-13-01" },
          { acknowledged_warnings: null },
          { memo: 42 },
        ];
        for (const patch of badPatches) {
          await expect(repo.saveBill(bill.id, 1, { memo: "should not stick", ...patch } as never, [])).rejects.toBeInstanceOf(RepoInputError);
        }
        await expect(repo.saveBill(bill.id, 1, [1, 2] as never)).rejects.toBeInstanceOf(RepoInputError);
        await expect(repo.saveBill(bill.id, 1, { memo: "should not stick" }, [newLine(0), newLine(0)])).rejects.toBeInstanceOf(RepoInputError);
        await expect(repo.saveBill(bill.id, 1, { memo: "should not stick" }, [newLine(0, { target: "stock" as never })])).rejects.toBeInstanceOf(RepoInputError);
        await expect(repo.saveBill(bill.id, 1, { memo: "should not stick" }, { position: 0 } as never)).rejects.toBeInstanceOf(RepoInputError);
        expect(await repo.getBill(bill.id)).toEqual(bill);
      });

      it("clears a column with null and keeps amounts exact", async () => {
        const bill = await seedBill({ memo: "to be cleared", po_number: "PO-1" });
        const saved = await repo.saveBill(bill.id, 1, { memo: null, po_number: null, supplier_list_id: null, invoice_date: null, subtotal_cents: null, gst_cents: 0, total_cents: 9_007_199_254_740_991 });
        expect(saved).toMatchObject({ memo: null, po_number: null, supplier_list_id: null, invoice_date: null, subtotal_cents: null, gst_cents: 0, total_cents: 9_007_199_254_740_991 });
      });
    });

    // ---------------------------------------------------------------------------------------------------------------
    describe("bills: status changes", () => {
      it("moves a bill and applies the system's fields, without touching the version or anything else", async () => {
        const bill = await repo.createBill(newBill({ memo: "as checked", total_cents: 11000 }), [newLine(0)]);
        const approved = await repo.transitionBill(bill.id, ["needs_review"], "approved", { approved_at: "2026-12-14T02:03:04.000Z", approved_version: 1 });
        expect(approved).not.toBeNull();
        expect(sortedKeys(approved as object)).toEqual(BILL_KEYS);
        expect(approved).toMatchObject({ id: bill.id, status: "approved", version: 1, approved_version: 1, memo: "as checked", total_cents: 11000, approved_by: null });
        expect(moment(approved?.approved_at ?? null)).toBe(Date.parse("2026-12-14T02:03:04.000Z"));
        expect(moment(approved?.updated_at ?? null)).toBeGreaterThanOrEqual(moment(bill.updated_at));

        const posting = await repo.claimBill(bill.id);
        expect(posting).toMatchObject({ status: "posting", version: 1, approved_version: 1 });
        expect(moment(posting?.approved_at ?? null)).toBe(Date.parse("2026-12-14T02:03:04.000Z"));

        const posted = await repo.transitionBill(bill.id, ["posting", "post_unknown"], "posted", { posted_at: "2026-12-14T02:10:00Z", reckon_txn_id: "1A2B-1700000000", reckon_total_cents: 11000, post_error: null });
        expect(posted).toMatchObject({ status: "posted", reckon_txn_id: "1A2B-1700000000", reckon_total_cents: 11000, post_error: null, version: 1 });

        const stored = await repo.getBill(bill.id);
        expect(stored).toMatchObject({ status: "posted", reckon_txn_id: "1A2B-1700000000", memo: "as checked" });
        expect(stored?.lines).toHaveLength(1);
      });

      it("returns null and changes nothing when the bill is not in one of the 'from' statuses", async () => {
        const bill = await repo.createBill(newBill(), []);
        expect(await repo.transitionBill(bill.id, ["approved"], "posting")).toBeNull();
        expect(await repo.transitionBill(bill.id, ["approved", "post_failed"], "discarded", { discard_reason: "should not stick" })).toBeNull();
        expect(await repo.transitionBill(bill.id, [], "approved")).toBeNull();
        expect(await repo.transitionBill(MISSING, ["needs_review"], "approved")).toBeNull();
        expect(await repo.transitionBill("not-an-id", ["needs_review"], "approved")).toBeNull();
        expect(await repo.getBill(bill.id)).toEqual(bill);
      });

      it("takes nothing but the system's fields from the patch", async () => {
        const bill = await repo.createBill(newBill({ memo: "kept", total_cents: 11000 }), [newLine(0)]);
        const patch = { discard_reason: "Duplicate", memo: "overwritten", total_cents: 1, version: 50, status: "posted", id: MISSING, ref_number: "X" };
        const discarded = await repo.transitionBill(bill.id, ["needs_review"], "discarded", patch as never);
        expect(discarded).toMatchObject({ id: bill.id, status: "discarded", discard_reason: "Duplicate", memo: "kept", total_cents: 11000, version: 1, ref_number: null });
      });

      it("refuses a status it does not know and a patch that cannot be stored", async () => {
        const bill = await repo.createBill(newBill(), []);
        await expect(repo.transitionBill(bill.id, ["needs_review"], "finished" as never)).rejects.toBeInstanceOf(RepoInputError);
        await expect(repo.transitionBill(bill.id, ["draft" as never], "approved")).rejects.toBeInstanceOf(RepoInputError);
        await expect(repo.transitionBill(bill.id, ["needs_review"], "approved", { reckon_total_cents: 10.5 })).rejects.toBeInstanceOf(RepoInputError);
        await expect(repo.transitionBill(bill.id, ["needs_review"], "approved", { approved_at: "today" })).rejects.toBeInstanceOf(RepoInputError);
        await expect(repo.transitionBill(bill.id, ["needs_review"], "approved", { approved_by: "not-an-id" })).rejects.toBeInstanceOf(RepoInputError);
        expect(await repo.getBill(bill.id)).toEqual(bill);
      });

      it("refuses to mark a bill posted without Reckon's transaction id", async () => {
        const bill = await repo.createBill(newBill({ status: "posting", approved_version: 1 }), []);
        await expect(repo.transitionBill(bill.id, ["posting"], "posted")).rejects.toThrow();
        await expect(repo.transitionBill(bill.id, ["posting"], "posted", { reckon_txn_id: "" })).rejects.toThrow();
        expect((await repo.getBill(bill.id))?.status).toBe("posting");
        expect(await repo.transitionBill(bill.id, ["posting"], "posted", { reckon_txn_id: "T-9" })).toMatchObject({ status: "posted", reckon_txn_id: "T-9" });
      });

      it("gives that refusal as a RepoInputError in the same words from every Repo, and only when the bill would really end up without the id", async () => {
        const WORDS = "A bill cannot be marked posted without the transaction id Reckon gave it.";
        const refused = async (attempt: Promise<unknown>) => {
          const failure = await attempt.then(
            () => null,
            (e: unknown) => e,
          );
          expect(failure).toBeInstanceOf(RepoInputError);
          expect((failure as RepoInputError).message).toBe(WORDS);
        };
        const bill = await repo.createBill(newBill({ status: "posting", approved_version: 1 }), []);

        // nothing said about the id, an empty one, none, and other fields without it
        await refused(repo.transitionBill(bill.id, ["posting"], "posted"));
        await refused(repo.transitionBill(bill.id, ["posting"], "posted", {}));
        await refused(repo.transitionBill(bill.id, ["posting"], "posted", { reckon_txn_id: "" }));
        await refused(repo.transitionBill(bill.id, ["posting"], "posted", { reckon_txn_id: null }));
        await refused(repo.transitionBill(bill.id, ["posting", "post_unknown"], "posted", { posted_at: "2026-12-14T02:10:00Z", reckon_total_cents: 11000 }));
        expect(await repo.getBill(bill.id)).toEqual(bill);

        // a bill that is not where the caller thinks it is was never going to move: that is "null", not this refusal
        expect(await repo.transitionBill(bill.id, ["approved"], "posted")).toBeNull();
        expect(await repo.transitionBill(bill.id, ["approved"], "posted", { reckon_txn_id: "" })).toBeNull();
        expect(await repo.transitionBill(MISSING, ["posting"], "posted")).toBeNull();
        expect(await repo.getBill(bill.id)).toEqual(bill);

        // once posted, the id cannot be taken off again
        expect(await repo.transitionBill(bill.id, ["posting"], "posted", { reckon_txn_id: "T-9" })).toMatchObject({ status: "posted", reckon_txn_id: "T-9" });
        await refused(repo.transitionBill(bill.id, ["posted"], "posted", { reckon_txn_id: null }));
        await refused(repo.transitionBill(bill.id, ["posted"], "posted", { reckon_txn_id: "" }));
        // ... and a change that leaves it alone is fine, because the bill still has it
        expect(await repo.transitionBill(bill.id, ["posted"], "posted", { post_error: null })).toMatchObject({ status: "posted", reckon_txn_id: "T-9" });
        expect(await repo.getBill(bill.id)).toMatchObject({ status: "posted", reckon_txn_id: "T-9" });

        // the id may already be on the bill before it is marked posted (found in Reckon while the answer was unknown)
        const found = await repo.createBill(newBill({ status: "post_unknown", reckon_txn_id: "T-10" }), []);
        expect(await repo.transitionBill(found.id, ["post_unknown"], "posted")).toMatchObject({ status: "posted", reckon_txn_id: "T-10" });

        // creating one already posted is held to the same rule
        await refused(repo.createBill(newBill({ status: "posted" }), []));
        await refused(repo.createBill(newBill({ status: "posted", reckon_txn_id: "" }), []));
      });

      it("refuses a timestamp for a day or a time zone that does not exist, rather than storing another moment", async () => {
        const bill = await repo.createBill(newBill(), []);
        const doc = await repo.createDocument(newDoc());
        const attempt = await repo.createAttempt(newAttempt(bill.id));
        const impossible = [
          "2026-02-30T10:00:00Z", // JavaScript reads this as 2 March; the database refuses it
          "2026-02-29T10:00:00Z", // 2026 is not a leap year
          "2026-04-31T00:00:00+10:00",
          "2026-06-31T23:59:59.999Z",
          "0000-01-01T00:00:00Z", // there is no year 0000
          "2026-13-01T00:00:00Z",
          "2026-00-10T00:00:00Z",
          "2026-12-00T00:00:00Z",
          "2026-12-14T02:00:00+16:00", // the database takes offsets up to 15:59 either side of UTC
          "2026-12-14T02:00:00-16:00",
          "2026-12-14T02:00:00+23:00",
          "2026-12-14T02:00:00+1600",
        ];
        for (const when of impossible) {
          await expect(repo.createBill(newBill({ approved_at: when }), []), when).rejects.toBeInstanceOf(RepoInputError);
          await expect(repo.transitionBill(bill.id, ["needs_review"], "approved", { approved_at: when }), when).rejects.toBeInstanceOf(RepoInputError);
          await expect(repo.updateDocument(doc.id, { read_at: when }), when).rejects.toBeInstanceOf(RepoInputError);
          await expect(repo.updateAttempt(attempt.id, { resolved_at: when }), when).rejects.toBeInstanceOf(RepoInputError);
          await expect(repo.saveConnection({ paused_until: when }), when).rejects.toBeInstanceOf(RepoInputError);
        }
        await expect(repo.transitionBill(bill.id, ["needs_review"], "approved", { approved_at: "2026-02-30T10:00:00Z" })).rejects.toThrow("bill.approved_at is not a day that exists.");
        await expect(repo.transitionBill(bill.id, ["needs_review"], "approved", { approved_at: "2026-12-14T02:00:00+16:00" })).rejects.toThrow(/bill\.approved_at has a time zone offset further from UTC/);
        expect(await repo.listBills()).toHaveLength(1);
        expect(await repo.getBill(bill.id)).toEqual(bill);
        expect(await repo.getDocument(doc.id)).toEqual(doc);
        expect(await repo.listAttempts(bill.id)).toEqual([attempt]);
        expect((await repo.getConnection()).paused_until).toBeNull();

        // the edges that do exist are kept as the moment they name
        const real = [
          "2028-02-29T23:59:59Z", // a leap day
          "2026-12-31T23:59:59.999Z",
          "0001-01-01T12:00:00Z",
          "2026-12-14T02:00:00+15:59",
          "2026-12-14T02:00:00-15:59",
          "2026-12-14T13:00:00+1100",
          "2026-12-14T13:00:00+11:00",
        ];
        for (const when of real) {
          const made = await repo.createBill(newBill({ approved_at: when }), []);
          expect(moment(made.approved_at), when).toBe(Date.parse(when));
        }
      });

      it("lets exactly one of two concurrent senders take a bill", async () => {
        const bill = await repo.createBill(newBill({ status: "approved", approved_at: "2026-12-14T02:00:00Z", approved_version: 1 }), [newLine(0)]);
        const results = await Promise.all([repo.claimBill(bill.id), repo.claimBill(bill.id), repo.claimBill(bill.id)]);
        expect(results.filter((r) => r !== null)).toHaveLength(1);
        expect(results.find((r) => r !== null)).toMatchObject({ id: bill.id, status: "posting" });
        expect((await repo.getBill(bill.id))?.status).toBe("posting");

        // (the plain status change is held to the same rule when it is used for this)
        const other = await repo.createBill(newBill({ status: "approved", approved_at: "2026-12-14T02:00:00Z", approved_version: 1 }), []);
        const moved = await Promise.all([repo.transitionBill(other.id, ["approved"], "posting"), repo.transitionBill(other.id, ["approved"], "posting")]);
        expect(moved.filter((r) => r !== null)).toHaveLength(1);
      });

      it("claims a bill for sending only when it is approved exactly as it now stands", async () => {
        const approval = { approved_at: "2026-12-14T02:00:00Z", approved_version: 1 };

        // approved as it stands: claimed, with the last failure's message cleared and nothing else touched
        const ready = await repo.createBill(newBill({ status: "approved", memo: "as checked", post_error: "An older note", ...approval }), [newLine(0)]);
        const claimed = await repo.claimBill(ready.id);
        expect(claimed).not.toBeNull();
        expect(sortedKeys(claimed as object)).toEqual(BILL_KEYS);
        expect(claimed).toMatchObject({ id: ready.id, status: "posting", version: 1, approved_version: 1, post_error: null, memo: "as checked" });
        expect(moment(claimed?.approved_at ?? null)).toBe(Date.parse("2026-12-14T02:00:00Z"));
        // ... once
        expect(await repo.claimBill(ready.id)).toBeNull();

        // not sent, untouched since: it can be sent again as approved
        await repo.transitionBill(ready.id, ["posting"], "post_failed", { post_error: "Reckon was not answering." });
        expect(await repo.claimBill(ready.id)).toMatchObject({ status: "posting", post_error: null });

        // never approved, an approval for an older version, an approval with no time on it: none can be claimed
        const never = await repo.createBill(newBill({ status: "approved" }), []);
        const failedNever = await repo.createBill(newBill({ status: "post_failed", post_error: "No." }), []);
        const noTime = await repo.createBill(newBill({ status: "approved", approved_version: 1 }), []);
        const older = await repo.createBill(newBill({ status: "needs_review" }), []);
        await repo.saveBill(older.id, 1, { memo: "v2" });
        await repo.transitionBill(older.id, ["needs_review"], "approved", { approved_at: "2026-12-14T02:00:00Z", approved_version: 1 });
        for (const b of [never, failedNever, noTime, older]) {
          const before = await repo.getBill(b.id);
          expect(await repo.claimBill(b.id)).toBeNull();
          expect(await repo.getBill(b.id)).toEqual(before);
        }

        // every status but approved and post_failed is left alone, as is a bill that is not there
        for (const status of ALL_STATUSES.filter((s) => s !== "approved" && s !== "post_failed")) {
          const b = await repo.createBill(newBill({ status, ...approval, reckon_txn_id: status === "posted" ? "T-1" : null }), []);
          expect(await repo.claimBill(b.id), status).toBeNull();
          expect((await repo.getBill(b.id))?.status).toBe(status);
        }
        expect(await repo.claimBill(MISSING)).toBeNull();
        expect(await repo.claimBill("not-an-id")).toBeNull();
      });

      it("refuses any other way of putting a bill into 'posting' that is not approved as it stands, in the same words from every Repo", async () => {
        const WORDS = "A bill cannot be sent to Reckon unless it is approved exactly as it now stands.";
        const refused = async (attempt: Promise<unknown>) => {
          const failure = await attempt.then(
            () => null,
            (e: unknown) => e,
          );
          expect(failure).toBeInstanceOf(RepoInputError);
          expect((failure as RepoInputError).message).toBe(WORDS);
        };
        // by a status change: no approval at all, and an approval for another version
        const never = await repo.createBill(newBill({ status: "approved" }), []);
        await refused(repo.transitionBill(never.id, ["approved"], "posting"));
        await refused(repo.transitionBill(never.id, ["approved"], "posting", { approved_version: 2 }));
        expect(await repo.getBill(never.id)).toEqual(never);
        const failed = await repo.createBill(newBill({ status: "post_failed", post_error: "No." }), []);
        await refused(repo.transitionBill(failed.id, ["approved", "post_failed"], "posting", { post_error: null }));
        expect(await repo.getBill(failed.id)).toEqual(failed);
        // by taking the approval off a bill that is on its way
        const sending = await repo.createBill(newBill({ status: "posting", approved_version: 1 }), []);
        await refused(repo.transitionBill(sending.id, ["posting"], "posting", { approved_version: null }));
        expect(await repo.getBill(sending.id)).toEqual(sending);
        // by creating one there
        await refused(repo.createBill(newBill({ status: "posting" }), []));
        await refused(repo.createBill(newBill({ status: "posting", approved_version: 2 }), []));
        // the approval's version is a whole number from 1
        for (const bad of [0, -1, 1.5, "1"]) {
          await expect(repo.transitionBill(never.id, ["approved"], "approved", { approved_version: bad as never }), String(bad)).rejects.toBeInstanceOf(RepoInputError);
        }
      });

      it("keeps what Reckon already has under the bill's Ref No. exactly as it was recorded, and clears it when told to", async () => {
        const bill = await repo.createBill(newBill({ status: "approved", approved_at: "2026-12-14T02:00:00Z", approved_version: 1 }), []);
        const hold = { supplier_list_id: "S-1", ref_number: "INV-1001", doc_type: "bill" as const, txn_ids: ["1A2B-1700000000", "1A2C-1700000001"], message: "Reckon already has a bill from this supplier with this Ref No." };
        await repo.claimBill(bill.id);
        const held = await repo.transitionBill(bill.id, ["posting"], "post_failed", { post_error: hold.message, reckon_duplicate: hold });
        expect(held).toMatchObject({ status: "post_failed", post_error: hold.message });
        expect(held?.reckon_duplicate).toEqual(hold);
        expect((await repo.getBill(bill.id))?.reckon_duplicate).toEqual(hold);
        expect((await repo.listBills()).find((b) => b.id === bill.id)?.reckon_duplicate).toEqual(hold);
        // a save leaves it for the caller to judge (the service clears it when the supplier, Ref No. or type changed)
        expect((await repo.saveBill(bill.id, 1, { memo: "looked at" })).reckon_duplicate).toEqual(hold);
        expect((await repo.transitionBill(bill.id, ["needs_review"], "needs_review", { reckon_duplicate: null }))?.reckon_duplicate).toBeNull();

        for (const bad of ["held", 7, [], { ref_number: "X" }, { ...hold, txn_ids: "T-1" }, { ...hold, txn_ids: [1] }, { ...hold, doc_type: "invoice" }, { ...hold, supplier_list_id: null }]) {
          await expect(repo.transitionBill(bill.id, ["needs_review"], "needs_review", { reckon_duplicate: bad as never }), JSON.stringify(bad)).rejects.toBeInstanceOf(RepoInputError);
        }
        expect((await repo.getBill(bill.id))?.reckon_duplicate).toBeNull();
      });

      it("keeps, with that hold, what Reckon said each of the bills it has is, for the person who is asked to tick it", async () => {
        const bill = await repo.createBill(newBill({ status: "approved", approved_at: "2026-12-14T02:00:00Z", approved_version: 1 }), []);
        const found = [
          { txn_id: "1A2B-1700000000", doc_type: "bill" as const, ref_number: "INV-1001", txn_date: "2026-11-20", total_cents: 110000 },
          // Reckon gave nothing the app could read for these three: kept as blanks, not guessed
          { txn_id: "1A2C-1700000001", doc_type: "credit" as const, ref_number: null, txn_date: null, total_cents: null },
        ];
        const hold = { supplier_list_id: "S-1", ref_number: "INV-1001", doc_type: "bill" as const, txn_ids: found.map((f) => f.txn_id), message: "Reckon already has a bill from this supplier with this Ref No.", found };
        await repo.claimBill(bill.id);
        const held = await repo.transitionBill(bill.id, ["posting"], "post_failed", { post_error: hold.message, reckon_duplicate: hold });
        expect(held?.reckon_duplicate).toEqual(hold);
        expect((await repo.getBill(bill.id))?.reckon_duplicate).toEqual(hold);
        expect((await repo.listBills()).find((b) => b.id === bill.id)?.reckon_duplicate).toEqual(hold);
        expect((await repo.saveBill(bill.id, 1, { memo: "looked at" })).reckon_duplicate).toEqual(hold);

        // every part of it is held to the same rules as the bill's own figures and dates
        const one = found[0];
        const wrong = [
          "one bill",
          [7],
          [{ ...one, txn_id: "" }],
          [{ ...one, doc_type: "invoice" }],
          [{ ...one, txn_date: "20/11/2026" }],
          [{ ...one, txn_date: "2026-02-30" }],
          [{ ...one, total_cents: 1100.5 }],
          [{ ...one, total_cents: "110000" }],
        ];
        for (const bad of wrong) {
          await expect(repo.transitionBill(bill.id, ["needs_review"], "needs_review", { reckon_duplicate: { ...hold, found: bad as never } }), JSON.stringify(bad)).rejects.toBeInstanceOf(RepoInputError);
        }
        expect((await repo.getBill(bill.id))?.reckon_duplicate).toEqual(hold);
      });

      it("lets exactly one of many concurrent status changes win, whatever they are racing to do", async () => {
        const bill = await repo.createBill(newBill({ status: "approved", approved_at: "2026-12-14T02:00:00Z", approved_version: 1 }), []);
        const racers = Array.from({ length: 12 }, (_, i) =>
          i % 3 === 0
            ? repo.transitionBill(bill.id, ["approved"], "needs_review")
            : i % 3 === 1
              ? repo.transitionBill(bill.id, ["approved"], "posting")
              : repo.transitionBill(bill.id, ["approved"], "discarded", { discard_reason: `racer ${i}` }),
        );
        const results = await Promise.all(racers);
        const winners = results.filter((r) => r !== null);
        expect(winners).toHaveLength(1);
        const stored = await repo.getBill(bill.id);
        expect(stored?.status).toBe(winners[0]?.status);
        expect(stored?.discard_reason ?? null).toBe(winners[0]?.discard_reason ?? null);
      });

      it("can walk a bill through every status", async () => {
        const bill = await repo.createBill(newBill(), []);
        const steps: [BillStatus[], BillStatus, Record<string, unknown>?][] = [
          [["needs_review"], "approved", { approved_at: "2026-12-14T02:00:00Z", approved_version: 1 }],
          [["approved"], "posting"],
          [["posting"], "post_unknown", { post_error: "No answer from Reckon yet." }],
          [["post_unknown"], "post_failed", { post_error: "Not found in Reckon." }],
          [["post_failed"], "needs_review", { post_error: null }],
          [["needs_review"], "discarded", { discard_reason: "Not ours" }],
          [["discarded"], "needs_review", { discard_reason: null }],
        ];
        for (const [from, to, patch] of steps) {
          expect(await repo.transitionBill(bill.id, from, to, patch as never)).toMatchObject({ status: to });
        }
        expect(await repo.getBill(bill.id)).toMatchObject({ status: "needs_review", post_error: null, discard_reason: null, version: 1 });
        expect(ALL_STATUSES).toHaveLength(7);
      });
    });

    // ---------------------------------------------------------------------------------------------------------------
    describe("bills: the duplicate check", () => {
      it("finds other bills for the same supplier and Ref No., ignoring case and the white space around it", async () => {
        const seed = await repo.createBill(newBill({ supplier_list_id: "S-1", ref_number: "INV-1001", total_cents: 11000 }), [newLine(0)]);
        const spaced = await repo.createBill(newBill({ status: "approved", supplier_list_id: "S-1", ref_number: "  inv-1001 \t" }), []);
        const discarded = await repo.createBill(newBill({ status: "discarded", supplier_list_id: "S-1", ref_number: "INV-1001" }), []);
        const otherSupplier = await repo.createBill(newBill({ supplier_list_id: "S-2", ref_number: "INV-1001" }), []);
        const posted = await repo.createBill(newBill({ status: "posted", reckon_txn_id: "T-1", supplier_list_id: "S-1", ref_number: "Inv-1001" }), []);
        await repo.createBill(newBill({ supplier_list_id: "S-1", ref_number: "INV-1001-B" }), []);
        await repo.createBill(newBill({ supplier_list_id: "S-1", ref_number: "INV 1001" }), []);
        await repo.createBill(newBill({ supplier_list_id: "S-1", ref_number: null }), []);
        await repo.createBill(newBill({ supplier_list_id: null, ref_number: "INV-1001" }), []);

        const found = await repo.findBillsBySupplierRef("S-1", "INV-1001");
        expect(ids(found)).toEqual([posted.id, spaced.id, seed.id]); // newest first, any status but discarded
        expect(sortedKeys(found[2])).toEqual(BILL_KEYS);
        expect(found[2]).toMatchObject({ id: seed.id, total_cents: 11000, ref_number: "INV-1001" });
        expect(ids(found)).not.toContain(discarded.id);
        expect(ids(found)).not.toContain(otherSupplier.id);

        expect(ids(await repo.findBillsBySupplierRef("S-1", "\tInv-1001\r\n"))).toEqual([posted.id, spaced.id, seed.id]);
        expect(ids(await repo.findBillsBySupplierRef("S-1", "INV-1001", seed.id))).toEqual([posted.id, spaced.id]);
        expect(ids(await repo.findBillsBySupplierRef("S-1", "INV-1001", MISSING))).toEqual([posted.id, spaced.id, seed.id]);
        expect(ids(await repo.findBillsBySupplierRef("S-2", "inv-1001"))).toEqual([otherSupplier.id]);
      });

      it("matches the whole Ref No. only, and nothing for a blank one", async () => {
        await repo.createBill(newBill({ supplier_list_id: "S-1", ref_number: "INV-1001" }), []);
        await repo.createBill(newBill({ supplier_list_id: "S-1", ref_number: "" }), []);
        await repo.createBill(newBill({ supplier_list_id: "S-1", ref_number: "   " }), []);
        await repo.createBill(newBill({ supplier_list_id: "S-1", ref_number: null }), []);
        expect(await repo.findBillsBySupplierRef("S-1", "INV-100")).toEqual([]);
        expect(await repo.findBillsBySupplierRef("S-1", "INV-10011")).toEqual([]);
        expect(await repo.findBillsBySupplierRef("S-1", "INV%")).toEqual([]);
        expect(await repo.findBillsBySupplierRef("S-1", "")).toEqual([]);
        expect(await repo.findBillsBySupplierRef("S-1", "   ")).toEqual([]);
        expect(await repo.findBillsBySupplierRef("S-1", null as never)).toEqual([]);
        expect(await repo.findBillsBySupplierRef("S-3", "INV-1001")).toEqual([]);
      });

      it("ignores every kind of white space that trim() removes around a Ref No., as the rest of the app does", async () => {
        // text copied out of a PDF often ends in a non-breaking space; the app trims it off before sending to Reckon
        const nbsp = await repo.createBill(newBill({ supplier_list_id: "S-1", ref_number: "INV-1\u00a0" }), []);
        const wide = await repo.createBill(newBill({ supplier_list_id: "S-1", ref_number: "\u3000\ufeffinv-1\u2003\u2028\u000b\u000c" }), []);
        const plain = await repo.createBill(newBill({ supplier_list_id: "S-1", ref_number: "INV-1" }), []);
        // white space INSIDE a Ref No. is part of it
        const inside = await repo.createBill(newBill({ supplier_list_id: "S-1", ref_number: "INV\u00a0-1" }), []);
        // a zero-width space is not white space to trim(), so it is part of the Ref No. too
        const zeroWidth = await repo.createBill(newBill({ supplier_list_id: "S-1", ref_number: "INV-1\u200b" }), []);

        const same = [plain.id, wide.id, nbsp.id];
        expect(ids(await repo.findBillsBySupplierRef("S-1", "INV-1"))).toEqual(same);
        expect(ids(await repo.findBillsBySupplierRef("S-1", "\u00a0inv-1\u202f"))).toEqual(same);
        expect(ids(await repo.findBillsBySupplierRef("S-1", "\ufeffINV-1\u2029\u1680"))).toEqual(same);
        expect(ids(await repo.findBillsBySupplierRef("S-1", "INV-1", nbsp.id))).toEqual([plain.id, wide.id]);
        expect(ids(await repo.findBillsBySupplierRef("S-1", "inv\u00a0-1"))).toEqual([inside.id]);
        expect(ids(await repo.findBillsBySupplierRef("S-1", " INV-1\u200b "))).toEqual([zeroWidth.id]);

        // a Ref No. that is nothing but white space is a blank one
        await repo.createBill(newBill({ supplier_list_id: "S-1", ref_number: "\u00a0\u3000" }), []);
        for (const blank of ["\u00a0", "\u3000\ufeff", "\u2028\u2029", "\u00a0\u3000"]) {
          expect(await repo.findBillsBySupplierRef("S-1", blank), JSON.stringify(blank)).toEqual([]);
        }
        // what was stored is exactly what was given: nothing is trimmed on the way in
        expect((await repo.getBill(nbsp.id))?.ref_number).toBe("INV-1\u00a0");
        expect((await repo.getBill(wide.id))?.ref_number).toBe("\u3000\ufeffinv-1\u2003\u2028\u000b\u000c");
      });

      it("knows each of the white-space characters, one by one", async () => {
        // every code point String.prototype.trim removes (tests/repo/checks.test.ts holds this list to trim itself)
        const whiteSpace = [
          0x0009, 0x000a, 0x000b, 0x000c, 0x000d, 0x0020, 0x00a0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007,
          0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff,
        ];
        const made: string[] = [];
        for (const code of whiteSpace) {
          const ws = String.fromCharCode(code);
          expect(`${ws}x${ws}`.trim()).toBe("x");
          made.push((await repo.createBill(newBill({ supplier_list_id: "S-WS", ref_number: `${ws}R-${code}${ws}` }), [])).id);
        }
        for (const [i, code] of whiteSpace.entries()) {
          expect(ids(await repo.findBillsBySupplierRef("S-WS", `r-${code}`)), `U+${code.toString(16)}`).toEqual([made[i]]);
        }
        // asked for with the white space, each is still the one bill
        const last = whiteSpace.length - 1;
        expect(ids(await repo.findBillsBySupplierRef("S-WS", `${String.fromCharCode(...whiteSpace)}R-${whiteSpace[last]}`))).toEqual([made[last]]);
      });

      it("matches accented letters whatever their case (the database must be in a UTF-8 locale, as a Supabase project is)", async () => {
        await repo.syncSuppliers([supplier("S-AE", "ÄRGER Müller GmbH")], true);
        const upper = await repo.createBill(newBill({ supplier_list_id: "S-AE", ref_number: "ÄB-9", invoice_number: "ÄB-9" }), []);
        const lower = await repo.createBill(newBill({ supplier_list_id: "S-AE", ref_number: "äb-9", supplier_name_printed: "CAFÉ Señor" }), []);

        expect(ids(await repo.findBillsBySupplierRef("S-AE", "äb-9"))).toEqual([lower.id, upper.id]);
        expect(ids(await repo.findBillsBySupplierRef("S-AE", "ÄB-9"))).toEqual([lower.id, upper.id]);
        expect(ids(await repo.findBillsBySupplierRef("S-AE", "Äb-9", lower.id))).toEqual([upper.id]);
        expect(ids(await repo.listBills({ search: "ärger müller" }))).toEqual([lower.id, upper.id]);
        expect(ids(await repo.listBills({ search: "ÄRGER MÜLLER" }))).toEqual([lower.id, upper.id]);
        expect(ids(await repo.listBills({ search: "café SEÑOR" }))).toEqual([lower.id]);
        // the first by its Ref No. alone (it has no invoice number), the second by its invoice number and Ref No.
        expect(ids(await repo.listBills({ search: "äb-9" }))).toEqual([lower.id, upper.id]);
        // an accented letter is still not the plain one
        expect(await repo.findBillsBySupplierRef("S-AE", "ab-9")).toEqual([]);
        expect(await repo.listBills({ search: "arger" })).toEqual([]);
      });

      it("finds nothing when asked with no supplier: never the bills that have none", async () => {
        await repo.createBill(newBill({ supplier_list_id: null, ref_number: "INV-1001" }), []);
        await repo.createBill(newBill({ supplier_list_id: "S-1", ref_number: "INV-1001" }), []);
        expect(await repo.findBillsBySupplierRef(null as never, "INV-1001")).toEqual([]);
        expect(await repo.findBillsBySupplierRef(undefined as never, "INV-1001")).toEqual([]);
        expect(await repo.findBillsBySupplierRef(42 as never, "INV-1001")).toEqual([]);
        expect(await repo.findBillsBySupplierRef("", "INV-1001")).toEqual([]);
      });

      it("stops counting a bill once it is discarded, and counts it again when it is restored", async () => {
        const a = await repo.createBill(newBill({ supplier_list_id: "S-1", ref_number: "INV-7" }), []);
        expect(ids(await repo.findBillsBySupplierRef("S-1", "inv-7"))).toEqual([a.id]);
        await repo.transitionBill(a.id, ["needs_review"], "discarded");
        expect(await repo.findBillsBySupplierRef("S-1", "inv-7")).toEqual([]);
        await repo.transitionBill(a.id, ["discarded"], "needs_review");
        expect(ids(await repo.findBillsBySupplierRef("S-1", "inv-7"))).toEqual([a.id]);
        // changing the Ref No. in a save is seen straight away
        await repo.saveBill(a.id, 1, { ref_number: "INV-8" });
        expect(await repo.findBillsBySupplierRef("S-1", "inv-7")).toEqual([]);
        expect(ids(await repo.findBillsBySupplierRef("S-1", "inv-8"))).toEqual([a.id]);
      });
    });

    // ---------------------------------------------------------------------------------------------------------------
    describe("bills: in Reckon, with something still to check there", () => {
      const DIFFERS = "This bill is in Reckon, but the totals differ: Reckon has $110.01 and this bill is for $110.00. Open it in Reckon and check the GST on each line.";
      const TWICE = "Reckon holds this bill twice (Ref No. A-2). Open the supplier in Reckon and delete one of the two.";
      const posted = (overrides: Partial<NewBill>) => newBill({ status: "posted", reckon_txn_id: unique("T"), posted_at: "2026-12-10T01:00:00Z", ...overrides });

      it("counts and lists posted bills that have something recorded against them, most recently sent first", async () => {
        await repo.syncSuppliers([supplier("S-1", "Acme Packaging Pty Ltd")], true);
        const doc = await repo.createDocument(newDoc({ file_name: "acme-1.pdf" }));
        expect(await repo.listPostedToCheck()).toEqual({ count: 0, bills: [] });

        const reading = { supplier_name: "Acme Packaging", lines: [] };
        const older = await repo.createBill(
          posted({ document_id: doc.id, supplier_list_id: "S-1", supplier_name_printed: "ACME", ref_number: "A-1", total_cents: 11000, reckon_total_cents: 11001, post_error: DIFFERS, posted_at: "2026-12-10T01:00:00Z", extraction: reading }),
          [newLine(0)],
        );
        const newer = await repo.createBill(posted({ supplier_list_id: "S-9", supplier_name_printed: "Zed Transport", ref_number: "A-2", post_error: TWICE, posted_at: "2026-12-12T01:00:00Z" }), []);
        // none of these is waiting for anyone: in Reckon with nothing against it, or not in Reckon at all
        await repo.createBill(posted({ ref_number: "A-3", post_error: null, posted_at: "2026-12-13T01:00:00Z" }), []);
        await repo.createBill(posted({ ref_number: "A-7", post_error: "", posted_at: "2026-12-13T02:00:00Z" }), []); // (an empty note says nothing)
        await repo.createBill(newBill({ status: "post_failed", ref_number: "A-4", post_error: "Reckon would not create this bill." }), []);
        await repo.createBill(newBill({ status: "post_unknown", ref_number: "A-5", post_error: "No answer from Reckon yet." }), []);
        await repo.createBill(newBill({ status: "needs_review", ref_number: "A-6" }), []);

        const found = await repo.listPostedToCheck();
        expect(found.count).toBe(2);
        expect(ids(found.bills)).toEqual([newer.id, older.id]);
        expect(sortedKeys(found.bills[1])).toEqual([...BILL_KEYS, "document_file_name", "supplier_name"].sort());
        // the name in Reckon when the supplier is matched, the printed name otherwise; and never the AI's reading
        expect(found.bills[1]).toMatchObject({ supplier_name: "Acme Packaging Pty Ltd", document_file_name: "acme-1.pdf", total_cents: 11000, reckon_total_cents: 11001, post_error: DIFFERS, status: "posted", extraction: null });
        expect(found.bills[0]).toMatchObject({ supplier_name: "Zed Transport", document_file_name: null, post_error: TWICE, extraction: null });
        expect((await repo.getBill(older.id))?.extraction).toEqual(reading);
        const { lines, ...stored } = older;
        expect(lines).toHaveLength(1);
        expect(found.bills[1]).toEqual({ ...stored, extraction: null, supplier_name: "Acme Packaging Pty Ltd", document_file_name: "acme-1.pdf" });
      });

      it("counts them all, however few are listed", async () => {
        const made: string[] = [];
        for (let day = 1; day <= 5; day++) {
          made.push((await repo.createBill(posted({ ref_number: `B-${day}`, post_error: DIFFERS, posted_at: `2026-12-0${day}T01:00:00Z` }), [])).id);
        }
        const newestFirst = [...made].reverse();
        expect(await repo.listPostedToCheck({ limit: 0 })).toEqual({ count: 5, bills: [] });
        const two = await repo.listPostedToCheck({ limit: 2 });
        expect(two.count).toBe(5);
        expect(ids(two.bills)).toEqual(newestFirst.slice(0, 2));
        expect(ids((await repo.listPostedToCheck({})).bills)).toEqual(newestFirst);
        expect(ids((await repo.listPostedToCheck({ limit: 50 })).bills)).toEqual(newestFirst);
        await expect(repo.listPostedToCheck({ limit: "2" } as never)).rejects.toBeInstanceOf(RepoInputError);
      });

      it("follows a bill: listed from the moment something is recorded against it until it is marked as checked", async () => {
        const bill = await repo.createBill(newBill({ status: "posting", approved_at: "2026-12-14T02:00:00Z", approved_version: 1, ref_number: "C-1", total_cents: 11000 }), []);
        expect((await repo.listPostedToCheck()).count).toBe(0);
        await repo.transitionBill(bill.id, ["posting"], "posted", { reckon_txn_id: "T-77", reckon_total_cents: 11001, posted_at: "2026-12-14T03:00:00Z", post_error: DIFFERS });
        expect(ids((await repo.listPostedToCheck()).bills)).toEqual([bill.id]);

        const cleared = await repo.clearPostedNote(bill.id, DIFFERS);
        expect(cleared).toMatchObject({ id: bill.id, status: "posted", post_error: null, reckon_txn_id: "T-77", reckon_total_cents: 11001, total_cents: 11000, version: 1 });
        expect(await repo.getBill(bill.id)).toMatchObject({ status: "posted", post_error: null, reckon_total_cents: 11001 });
        expect(await repo.listPostedToCheck()).toEqual({ count: 0, bills: [] });
        // and back again when something new is recorded
        await repo.transitionBill(bill.id, ["posted"], "posted", { post_error: TWICE });
        expect((await repo.listPostedToCheck()).count).toBe(1);
      });

      it("clears only the words the person was shown: a note that has changed since, or was never there, is left alone", async () => {
        const bill = await repo.createBill(posted({ ref_number: "D-1", post_error: DIFFERS }), []);
        const plain = await repo.createBill(posted({ ref_number: "D-2", post_error: null }), []);
        const failed = await repo.createBill(newBill({ status: "post_failed", ref_number: "D-3", post_error: DIFFERS }), []);

        // something else was recorded after the person opened the bill
        await repo.transitionBill(bill.id, ["posted"], "posted", { post_error: `${DIFFERS} ${TWICE}` });
        expect(await repo.clearPostedNote(bill.id, DIFFERS)).toBeNull();
        expect((await repo.getBill(bill.id))?.post_error).toBe(`${DIFFERS} ${TWICE}`);
        expect(await repo.clearPostedNote(bill.id, "")).toBeNull();
        expect(await repo.clearPostedNote(bill.id, DIFFERS.toUpperCase())).toBeNull();
        // a bill that is not in Reckon keeps its reason: this is not a way to wipe why a send failed
        expect(await repo.clearPostedNote(failed.id, DIFFERS)).toBeNull();
        expect(await repo.getBill(failed.id)).toMatchObject({ status: "post_failed", post_error: DIFFERS });
        expect(await repo.clearPostedNote(plain.id, DIFFERS)).toBeNull();
        expect(await repo.clearPostedNote(MISSING, DIFFERS)).toBeNull();
        expect(await repo.clearPostedNote("not-an-id", DIFFERS)).toBeNull();
        expect((await repo.listPostedToCheck()).count).toBe(1);

        // the words as they now stand, punctuation and all
        expect(await repo.clearPostedNote(bill.id.toUpperCase(), `${DIFFERS} ${TWICE}`)).toMatchObject({ id: bill.id, post_error: null });
        expect((await repo.listPostedToCheck()).count).toBe(0);
      });

      it("lets exactly one of two people marking the same bill as checked do it", async () => {
        const bill = await repo.createBill(posted({ ref_number: "E-1", post_error: DIFFERS }), []);
        const results = await Promise.all([repo.clearPostedNote(bill.id, DIFFERS), repo.clearPostedNote(bill.id, DIFFERS), repo.clearPostedNote(bill.id, DIFFERS)]);
        expect(results.filter((r) => r !== null)).toHaveLength(1);
      });
    });

    // ---------------------------------------------------------------------------------------------------------------
    describe("bills: one supplier's recent bills, for the looser duplicate check", () => {
      it("lists the supplier's bills dated on or after the day asked for, and those with no date, newest first", async () => {
        const old = await repo.createBill(newBill({ supplier_list_id: "S-1", invoice_date: "2025-11-01", ref_number: "OLD-1" }), []);
        const onTheDay = await repo.createBill(newBill({ supplier_list_id: "S-1", invoice_date: "2025-11-10", ref_number: "A-1", total_cents: 11000 }), [newLine(0)]);
        const undated = await repo.createBill(newBill({ supplier_list_id: "S-1", invoice_date: null, ref_number: "A-2" }), []);
        const discarded = await repo.createBill(newBill({ status: "discarded", supplier_list_id: "S-1", invoice_date: "2026-12-01", ref_number: "A-3" }), []);
        const otherSupplier = await repo.createBill(newBill({ supplier_list_id: "S-2", invoice_date: "2026-12-01", ref_number: "A-4" }), []);
        const noSupplier = await repo.createBill(newBill({ supplier_list_id: null, invoice_date: "2026-12-01", ref_number: "A-5" }), []);
        const posted = await repo.createBill(newBill({ status: "posted", reckon_txn_id: "T-1", supplier_list_id: "S-1", invoice_date: "2026-12-01", ref_number: "A-6" }), []);
        const unconfirmed = await repo.createBill(newBill({ status: "post_unknown", supplier_list_id: "S-1", invoice_date: "2026-06-30", ref_number: "A-7" }), []);

        const found = await repo.listSupplierBillsSince("S-1", "2025-11-10");
        expect(ids(found)).toEqual([unconfirmed.id, posted.id, undated.id, onTheDay.id]); // any status but discarded
        expect(ids(found)).not.toContain(old.id);
        expect(ids(found)).not.toContain(discarded.id);
        expect(ids(found)).not.toContain(otherSupplier.id);
        expect(ids(found)).not.toContain(noSupplier.id);
        expect(sortedKeys(found[3])).toEqual(BILL_KEYS);
        expect(found[3]).toMatchObject({ id: onTheDay.id, total_cents: 11000, ref_number: "A-1", invoice_date: "2025-11-10", status: "needs_review", version: 1 });

        expect(ids(await repo.listSupplierBillsSince("S-1", "2025-11-11"))).toEqual([unconfirmed.id, posted.id, undated.id]);
        expect(ids(await repo.listSupplierBillsSince("S-1", "2025-01-01"))).toEqual([unconfirmed.id, posted.id, undated.id, onTheDay.id, old.id]);
        expect(ids(await repo.listSupplierBillsSince("S-1", "2027-01-01"))).toEqual([undated.id]);
        expect(ids(await repo.listSupplierBillsSince("S-2", "2025-01-01"))).toEqual([otherSupplier.id]);
        expect(await repo.listSupplierBillsSince("S-3", "2025-01-01")).toEqual([]);
      });

      it("leaves out the bill asked about, and stops at the limit", async () => {
        const a = await repo.createBill(newBill({ supplier_list_id: "S-1", invoice_date: "2026-12-01" }), []);
        const b = await repo.createBill(newBill({ supplier_list_id: "S-1", invoice_date: "2026-12-02" }), []);
        const c = await repo.createBill(newBill({ supplier_list_id: "S-1", invoice_date: "2026-12-03" }), []);
        expect(ids(await repo.listSupplierBillsSince("S-1", "2026-01-01", { excludeBillId: b.id }))).toEqual([c.id, a.id]);
        expect(ids(await repo.listSupplierBillsSince("S-1", "2026-01-01", { excludeBillId: b.id.toUpperCase() }))).toEqual([c.id, a.id]);
        expect(ids(await repo.listSupplierBillsSince("S-1", "2026-01-01", { excludeBillId: MISSING }))).toEqual([c.id, b.id, a.id]);
        expect(ids(await repo.listSupplierBillsSince("S-1", "2026-01-01", { excludeBillId: "not-an-id" }))).toEqual([c.id, b.id, a.id]);
        expect(ids(await repo.listSupplierBillsSince("S-1", "2026-01-01", { limit: 2 }))).toEqual([c.id, b.id]);
        expect(ids(await repo.listSupplierBillsSince("S-1", "2026-01-01", { limit: 1, excludeBillId: c.id }))).toEqual([b.id]);
        expect(await repo.listSupplierBillsSince("S-1", "2026-01-01", { limit: 0 })).toEqual([]);
        expect(ids(await repo.listSupplierBillsSince("S-1", "2026-01-01", {}))).toEqual([c.id, b.id, a.id]);
      });

      it("hands the bills back without the AI's reading, which stays stored", async () => {
        const reading = { supplier_name: "Acme Packaging", lines: [{ description: "Cartons", amount: 100 }] };
        const bill = await repo.createBill(newBill({ supplier_list_id: "S-1", invoice_date: "2026-12-01", extraction: reading, reader_note: "smudged" }), []);
        const [listed] = await repo.listSupplierBillsSince("S-1", "2026-01-01");
        expect(listed).toMatchObject({ id: bill.id, extraction: null, reader_note: "smudged" });
        expect((await repo.getBill(bill.id))?.extraction).toEqual(reading);
        const { lines, ...stored } = bill;
        expect(lines).toEqual([]);
        expect(listed).toEqual({ ...stored, extraction: null });
      });

      it("follows a bill as it is discarded, restored, re-dated or moved to another supplier", async () => {
        const bill = await repo.createBill(newBill({ supplier_list_id: "S-1", invoice_date: "2026-12-01" }), []);
        expect(ids(await repo.listSupplierBillsSince("S-1", "2026-06-01"))).toEqual([bill.id]);
        await repo.transitionBill(bill.id, ["needs_review"], "discarded");
        expect(await repo.listSupplierBillsSince("S-1", "2026-06-01")).toEqual([]);
        await repo.transitionBill(bill.id, ["discarded"], "needs_review");
        expect(ids(await repo.listSupplierBillsSince("S-1", "2026-06-01"))).toEqual([bill.id]);
        await repo.saveBill(bill.id, 1, { invoice_date: "2026-01-15" });
        expect(await repo.listSupplierBillsSince("S-1", "2026-06-01")).toEqual([]);
        await repo.saveBill(bill.id, 2, { invoice_date: null, supplier_list_id: "S-2" });
        expect(await repo.listSupplierBillsSince("S-1", "2026-06-01")).toEqual([]);
        expect(ids(await repo.listSupplierBillsSince("S-2", "2026-06-01"))).toEqual([bill.id]);
      });

      it("finds nothing when asked with no supplier, and refuses a date that is not one", async () => {
        await repo.createBill(newBill({ supplier_list_id: null, invoice_date: "2026-12-01" }), []);
        await repo.createBill(newBill({ supplier_list_id: "S-1", invoice_date: "2026-12-01" }), []);
        expect(await repo.listSupplierBillsSince(null as never, "2026-01-01")).toEqual([]);
        expect(await repo.listSupplierBillsSince(undefined as never, "2026-01-01")).toEqual([]);
        expect(await repo.listSupplierBillsSince(42 as never, "2026-01-01")).toEqual([]);
        expect(await repo.listSupplierBillsSince("", "2026-01-01")).toEqual([]);
        // a supplier id is only ever compared: punctuation in it is not a pattern and not part of the question
        await repo.createBill(newBill({ supplier_list_id: "S,1.(x)", invoice_date: "2026-12-01" }), []);
        expect(await repo.listSupplierBillsSince("S%", "2026-01-01")).toEqual([]);
        expect(await repo.listSupplierBillsSince("S,1.(x)", "2026-01-01")).toHaveLength(1);
        for (const bad of ["01/12/2026", "2026-02-30", "2026-12-01T00:00:00Z", "", null, undefined, 20261201]) {
          await expect(repo.listSupplierBillsSince("S-1", bad as never), JSON.stringify(bad)).rejects.toBeInstanceOf(RepoInputError);
        }
        await expect(repo.listSupplierBillsSince("S-1", "2026-01-01", { limit: "2" as never })).rejects.toBeInstanceOf(RepoInputError);
      });
    });

    // ---------------------------------------------------------------------------------------------------------------
    describe("send attempts and the Reckon log", () => {
      it("records an attempt before the request leaves and updates it as the answer comes in", async () => {
        const bill = await repo.createBill(newBill(), []);
        const attempt = await repo.createAttempt(newAttempt(bill.id, { batch_id: "batch-7", marker: "GTB-7K2M9QXA" }));
        expect(sortedKeys(attempt)).toEqual(ATTEMPT_KEYS);
        expect(attempt.id).toMatch(UUID);
        expect(attempt).toMatchObject({ bill_id: bill.id, batch_id: "batch-7", marker: "GTB-7K2M9QXA", outcome: "sending", request_id: null, http_status: null, status_code: null, status_message: null, txn_id: null, started_by: null, resolved_at: null, sent_supplier_list_id: null, sent_ref_number: null, sent_doc_type: null, sent_fingerprint: null });
        expectRecent(attempt.started_at);

        const pending = await repo.updateAttempt(attempt.id, { outcome: "pending", request_id: "req-123", http_status: 202 });
        expect(pending).toMatchObject({ id: attempt.id, outcome: "pending", request_id: "req-123", http_status: 202, status_code: null, resolved_at: null, marker: "GTB-7K2M9QXA" });

        const done = await repo.updateAttempt(attempt.id, { outcome: "succeeded", http_status: 200, status_code: 0, status_message: "Status OK", txn_id: "1A2B-1700000000", resolved_at: "2026-12-14T02:10:00.000Z" });
        expect(done).toMatchObject({ outcome: "succeeded", request_id: "req-123", http_status: 200, status_code: 0, status_message: "Status OK", txn_id: "1A2B-1700000000" });
        expect(moment(done.resolved_at)).toBe(Date.parse("2026-12-14T02:10:00.000Z"));
        expect(moment(done.started_at)).toBe(moment(attempt.started_at));

        expect(await repo.updateAttempt(attempt.id, {})).toEqual(done);
        expect(await repo.listAttempts(bill.id)).toEqual([done]);
      });

      it("keeps the supplier, Ref No. and type a bill was sent under, so it can be looked for in Reckon after the bill is changed", async () => {
        const bill = await repo.createBill(newBill(), []);
        const sent = await repo.createAttempt({ ...newAttempt(bill.id), sent_supplier_list_id: "80000001-1700000000", sent_ref_number: "INV-1001", sent_doc_type: "credit", sent_fingerprint: "a3f1c2d4e5b60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90" });
        expect(sent).toMatchObject({ sent_supplier_list_id: "80000001-1700000000", sent_ref_number: "INV-1001", sent_doc_type: "credit", sent_fingerprint: "a3f1c2d4e5b60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90" });
        // an update of the outcome leaves them as they were
        const later = await repo.updateAttempt(sent.id, { outcome: "unknown" });
        expect(later).toMatchObject({ outcome: "unknown", sent_supplier_list_id: "80000001-1700000000", sent_ref_number: "INV-1001", sent_doc_type: "credit", sent_fingerprint: "a3f1c2d4e5b60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90" });
        expect(await repo.listAttempts(bill.id)).toEqual([later]);
        expect((await repo.listAttemptsByOutcome(["unknown"])).find((a) => a.id === sent.id)).toEqual(later);
        await expect(repo.createAttempt({ ...newAttempt(bill.id), sent_doc_type: "invoice" as never })).rejects.toBeInstanceOf(RepoInputError);
        await expect(repo.createAttempt({ ...newAttempt(bill.id), sent_ref_number: 7 as never })).rejects.toBeInstanceOf(RepoInputError);
        // the digest of what was sent is a SHA-256 in lower-case hex
        for (const bad of ["", "abc", "A3F1C2D4E5B60718293A4B5C6D7E8F90A1B2C3D4E5F60718293A4B5C6D7E8F90", 7]) {
          await expect(repo.createAttempt({ ...newAttempt(bill.id), sent_fingerprint: bad as never })).rejects.toBeInstanceOf(RepoInputError);
        }
      });

      it("refuses an attempt that cannot be stored, or for a bill that does not exist", async () => {
        const bill = await repo.createBill(newBill(), []);
        await expect(repo.createAttempt(newAttempt(bill.id, { outcome: "maybe" as never }))).rejects.toBeInstanceOf(RepoInputError);
        await expect(repo.createAttempt(newAttempt(bill.id, { marker: "" }))).rejects.toBeInstanceOf(RepoInputError);
        await expect(repo.createAttempt(newAttempt(bill.id, { http_status: 200.5 }))).rejects.toBeInstanceOf(RepoInputError);
        await expect(repo.createAttempt(newAttempt("not-an-id"))).rejects.toBeInstanceOf(RepoInputError);
        await expect(repo.createAttempt(newAttempt(MISSING))).rejects.toMatchObject({ code: "23503" });
        expect(await repo.listAttempts(bill.id)).toEqual([]);

        const attempt = await repo.createAttempt(newAttempt(bill.id));
        await expect(repo.updateAttempt(attempt.id, { outcome: "done" as never })).rejects.toBeInstanceOf(RepoInputError);
        await expect(repo.updateAttempt(MISSING, { outcome: "failed" })).rejects.toBeInstanceOf(NotFoundError);
        await expect(repo.updateAttempt("not-an-id", { outcome: "failed" })).rejects.toBeInstanceOf(NotFoundError);
        await expect(repo.updateAttempt(MISSING, {})).rejects.toBeInstanceOf(NotFoundError);
        expect((await repo.listAttempts(bill.id))[0].outcome).toBe("sending");
      });

      it("lists a bill's attempts newest first, and attempts by outcome oldest first", async () => {
        const billA = await repo.createBill(newBill(), []);
        const billB = await repo.createBill(newBill(), []);
        const a1 = await repo.createAttempt(newAttempt(billA.id, { outcome: "failed" }));
        const b1 = await repo.createAttempt(newAttempt(billB.id, { outcome: "sending" }));
        const a2 = await repo.createAttempt(newAttempt(billA.id, { outcome: "pending", request_id: "req-9" }));
        const a3 = await repo.createAttempt(newAttempt(billA.id, { outcome: "sending" }));

        expect(ids(await repo.listAttempts(billA.id))).toEqual([a3.id, a2.id, a1.id]);
        expect(ids(await repo.listAttempts(billB.id))).toEqual([b1.id]);
        expect(await repo.listAttempts(MISSING)).toEqual([]);
        expect(await repo.listAttempts("not-an-id")).toEqual([]);

        expect(ids(await repo.listAttemptsByOutcome(["sending"]))).toEqual([b1.id, a3.id]);
        expect(ids(await repo.listAttemptsByOutcome(["sending", "pending", "unknown"]))).toEqual([b1.id, a2.id, a3.id]);
        expect(await repo.listAttemptsByOutcome(["succeeded"])).toEqual([]);
        expect(await repo.listAttemptsByOutcome([])).toEqual([]);
        await expect(repo.listAttemptsByOutcome(["lost" as never])).rejects.toBeInstanceOf(RepoInputError);

        await repo.updateAttempt(a3.id, { outcome: "unknown" });
        expect(ids(await repo.listAttemptsByOutcome(["sending"]))).toEqual([b1.id]);
        expect(ids(await repo.listAttemptsByOutcome(["unknown"]))).toEqual([a3.id]);
      });

      it("keeps the raw Reckon log, newest first", async () => {
        expect(await repo.listReckonLog()).toEqual([]);
        await repo.logReckonCall({ purpose: "post", batch_id: "batch-1", request_xml: '<?xml version="1.0"?><QBXML>é & 🐔</QBXML>', http_status: 200, request_id: null, response_xml: "<QBXML/>", error: null, duration_ms: 123456 });
        await repo.logReckonCall({ purpose: "poll", batch_id: null, request_xml: null, http_status: null, request_id: "req-1", response_xml: null, error: "Timed out", duration_ms: null });
        await repo.logReckonCall({ purpose: "sync", batch_id: null, request_xml: "<QBXML/>", http_status: 202, request_id: "req-2", response_xml: null, error: null, duration_ms: 15 });

        const log = await repo.listReckonLog();
        expect(log.map((e) => e.purpose)).toEqual(["sync", "poll", "post"]);
        expect(sortedKeys(log[0])).toEqual(LOG_KEYS);
        expect(log[2]).toMatchObject({ purpose: "post", batch_id: "batch-1", request_xml: '<?xml version="1.0"?><QBXML>é & 🐔</QBXML>', http_status: 200, request_id: null, response_xml: "<QBXML/>", error: null, duration_ms: 123456 });
        expect(log[1]).toMatchObject({ purpose: "poll", request_xml: null, http_status: null, request_id: "req-1", error: "Timed out", duration_ms: null });
        expect(log[0].id).toMatch(UUID);
        expectRecent(log[0].created_at);

        expect((await repo.listReckonLog(2)).map((e) => e.purpose)).toEqual(["sync", "poll"]);
        expect(await repo.listReckonLog(0)).toEqual([]);
        await expect(repo.logReckonCall({ purpose: "gossip" as never, batch_id: null, request_xml: null, http_status: null, request_id: null, response_xml: null, error: null, duration_ms: null })).rejects.toBeInstanceOf(RepoInputError);
        expect(await repo.listReckonLog()).toHaveLength(3);
      });

      it("hands back one log entry in full by its id", async () => {
        const xml = `<QBXML>${"<ItemRet/>".repeat(2000)}🐔</QBXML>`;
        await repo.logReckonCall({ purpose: "sync", batch_id: null, request_xml: "<QBXML/>", http_status: 202, request_id: "req-9", response_xml: xml, error: null, duration_ms: 40 });
        const [listed] = await repo.listReckonLog();
        const one = await repo.getReckonLogEntry(listed.id);
        expect(one).toEqual(listed);
        expect(one?.response_xml).toBe(xml);
        expect(await repo.getReckonLogEntry(listed.id.toUpperCase())).toEqual(listed);
        expect(await repo.getReckonLogEntry(MISSING)).toBeNull();
        expect(await repo.getReckonLogEntry("not-an-id")).toBeNull();
        expect(await repo.getReckonLogEntry("")).toBeNull();
      });

      it("clears log entries older than a cut-off, and only those", async () => {
        expect(await repo.deleteReckonLogBefore("2099-01-01T00:00:00Z")).toBe(0);
        await repo.logReckonCall({ purpose: "poll", batch_id: null, request_xml: null, http_status: 200, request_id: "req-1", response_xml: null, error: null, duration_ms: 5 });
        await repo.logReckonCall({ purpose: "sync", batch_id: null, request_xml: null, http_status: 200, request_id: "req-2", response_xml: null, error: null, duration_ms: 5 });
        const [newest, oldest] = await repo.listReckonLog();

        // a cut-off before every entry clears nothing; an entry made exactly at the cut-off is kept
        expect(await repo.deleteReckonLogBefore("2000-01-01T00:00:00Z")).toBe(0);
        expect(await repo.deleteReckonLogBefore(oldest.created_at)).toBe(0);
        expect(await repo.listReckonLog()).toHaveLength(2);

        expect(await repo.deleteReckonLogBefore(new Date(moment(newest.created_at) + 60_000).toISOString())).toBe(2);
        expect(await repo.listReckonLog()).toEqual([]);

        for (const bad of ["six months ago", "", "2026-12-14 13:00"]) {
          await expect(repo.deleteReckonLogBefore(bad)).rejects.toBeInstanceOf(RepoInputError);
        }
      });
    });

    // ---------------------------------------------------------------------------------------------------------------
    describe("reference data copied from Reckon", () => {
      it("starts empty", async () => {
        expect(await repo.getRefData()).toEqual({ suppliers: [], accounts: [], taxCodes: [], items: [], classes: [] });
        expect(await repo.getRefData({ includeInactive: true })).toEqual({ suppliers: [], accounts: [], taxCodes: [], items: [], classes: [] });
        expect(await repo.getSupplier("S-1")).toBeNull();
      });

      it("adds and refreshes suppliers, and a partial sync leaves the others alone", async () => {
        await repo.syncSuppliers([supplier("S-1", "acme packaging", { company_name: "Acme Packaging Pty Ltd", abn: "12345678901", terms_name: "30 Days", time_modified: "2026-12-01T10:00:00+11:00" })], true);
        const first = await repo.getSupplier("S-1");
        expect(first && sortedKeys(first)).toEqual(["abn", "company_name", "is_active", "list_id", "name", "synced_at", "terms_name", "time_modified"]);
        expect(first).toMatchObject({ list_id: "S-1", name: "acme packaging", company_name: "Acme Packaging Pty Ltd", abn: "12345678901", terms_name: "30 Days", is_active: true, time_modified: "2026-12-01T10:00:00+11:00" });
        expectRecent(first?.synced_at ?? null);

        await repo.syncSuppliers([supplier("S-2", "bobs bins"), supplier("S-3", "cool stores", { abn: "98765432109" })], false);
        const { suppliers } = await repo.getRefData();
        expect(suppliers.map((s) => s.list_id)).toEqual(["S-1", "S-2", "S-3"]);
        expect(suppliers[0]).toEqual(first); // not mentioned by the partial sync: exactly as it was
        expect(await repo.getSupplier("S-3")).toMatchObject({ name: "cool stores", abn: "98765432109", company_name: null, time_modified: null });
        expect(await repo.getSupplier("s-3")).toBeNull();
      });

      it("marks what is missing from a complete sync inactive, and never deletes", async () => {
        await repo.syncSuppliers([supplier("S-1", "acme packaging"), supplier("S-2", "bobs bins"), supplier("S-3", "cool stores")], true);
        await repo.syncSuppliers(
          [supplier("S-1", "acme packaging aust", { terms_name: "14 Days" }), supplier("S-3", "cool stores"), supplier("S-4", "old supplier", { is_active: false })],
          true,
        );
        expect((await repo.getRefData()).suppliers.map((s) => s.list_id)).toEqual(["S-1", "S-3"]);
        const all = (await repo.getRefData({ includeInactive: true })).suppliers;
        expect(all.map((s) => `${s.list_id}:${s.is_active}`)).toEqual(["S-1:true", "S-2:false", "S-3:true", "S-4:false"]);
        expect(await repo.getSupplier("S-1")).toMatchObject({ name: "acme packaging aust", terms_name: "14 Days", is_active: true });
        // gone from Reckon, but still here with its details, so an old bill can still show its name
        expect(await repo.getSupplier("S-2")).toMatchObject({ name: "bobs bins", is_active: false });

        // it comes back when Reckon lists it again
        await repo.syncSuppliers([supplier("S-2", "bobs bins")], false);
        expect(await repo.getSupplier("S-2")).toMatchObject({ is_active: true });
        expect(await repo.getSupplier("S-3")).toMatchObject({ is_active: true });

        // an empty partial sync changes nothing; an empty complete sync means Reckon has none
        await repo.syncSuppliers([], false);
        expect((await repo.getRefData()).suppliers).toHaveLength(3);
        await repo.syncSuppliers([], true);
        expect((await repo.getRefData()).suppliers).toEqual([]);
        expect((await repo.getRefData({ includeInactive: true })).suppliers).toHaveLength(4);
      });

      it("syncs accounts, tax codes, items and classes the same way", async () => {
        await repo.syncAccounts([{ list_id: "A-1", full_name: "packaging", account_type: "CostOfGoodsSold", account_number: "5100", tax_code: "NCG", description: null, is_active: true }], true);
        await repo.syncAccounts([{ list_id: "A-2", full_name: "freight:inwards", account_type: "Expense", account_number: null, tax_code: null, description: "Freight in", is_active: true }], true);
        await repo.syncTaxCodes(
          [
            { list_id: "T-1", name: "ncg", description: "Non-capital with GST", is_taxable: true, purchase_rate_percent: 10, is_active: true },
            { list_id: "T-2", name: "ncf", description: null, is_taxable: false, purchase_rate_percent: 0, is_active: true },
            { list_id: "T-3", name: "inp", description: "Input taxed", is_taxable: false, purchase_rate_percent: null, is_active: true },
            { list_id: "T-4", name: "odd", description: null, is_taxable: true, purchase_rate_percent: 12.5, is_active: false },
          ],
          true,
        );
        await repo.syncItems([{ list_id: "I-1", full_name: "cartons", item_type: "NonInventory", description: "Cartons", purchase_tax_code: "NCG", is_active: true }], true);
        await repo.syncClasses([{ list_id: "C-1", full_name: "flemington", is_active: true }], true);
        await repo.syncClasses([{ list_id: "C-1", full_name: "flemington plant", is_active: true }, { list_id: "C-2", full_name: "office", is_active: true }], false);

        const active = await repo.getRefData();
        expect(active.accounts).toHaveLength(1);
        expect(sortedKeys(active.accounts[0])).toEqual(["account_number", "account_type", "description", "full_name", "is_active", "list_id", "synced_at", "tax_code"]);
        expect(active.accounts[0]).toMatchObject({ list_id: "A-2", full_name: "freight:inwards", account_type: "Expense", account_number: null, tax_code: null, description: "Freight in", is_active: true });
        // a rate of zero is a rate; no rate at all is null
        expect(active.taxCodes.map((t) => [t.list_id, t.purchase_rate_percent])).toEqual([["T-3", null], ["T-2", 0], ["T-1", 10]]);
        expect(sortedKeys(active.taxCodes[0])).toEqual(["description", "is_active", "is_taxable", "list_id", "name", "purchase_rate_percent", "synced_at"]);
        expect(active.taxCodes[2]).toMatchObject({ name: "ncg", description: "Non-capital with GST", is_taxable: true, is_active: true });
        expect(active.items).toHaveLength(1);
        expect(sortedKeys(active.items[0])).toEqual(["description", "full_name", "is_active", "item_type", "list_id", "purchase_tax_code", "synced_at"]);
        expect(active.items[0]).toMatchObject({ list_id: "I-1", full_name: "cartons", item_type: "NonInventory", description: "Cartons", purchase_tax_code: "NCG" });
        expect(active.classes.map((c) => c.full_name)).toEqual(["flemington plant", "office"]);
        expect(sortedKeys(active.classes[0])).toEqual(["full_name", "is_active", "list_id", "synced_at"]);

        const all = await repo.getRefData({ includeInactive: true });
        expect(all.accounts.map((a) => `${a.list_id}:${a.is_active}`)).toEqual(["A-2:true", "A-1:false"]);
        expect(all.taxCodes.find((t) => t.list_id === "T-4")).toMatchObject({ purchase_rate_percent: 12.5, is_active: false });
        for (const row of [...all.accounts, ...all.taxCodes, ...all.items, ...all.classes]) expectRecent(row.synced_at);
      });

      it("refuses rows that cannot be stored, and a refused sync changes nothing", async () => {
        await repo.syncSuppliers([supplier("S-1", "acme packaging"), supplier("S-2", "bobs bins")], true);
        const before = await repo.getRefData({ includeInactive: true });
        const bad: unknown[][] = [
          [supplier("S-9", "twice"), supplier("S-9", "twice")],
          [{ ...supplier("S-9", "no flag"), is_active: undefined }],
          [{ ...supplier("S-9", "no id"), list_id: undefined }],
          [{ ...supplier("S-9", "empty id"), list_id: "" }],
          [{ ...supplier("S-9", "x"), name: null }],
          [supplier("S-8", "fine"), "not a row"],
        ];
        for (const rows of bad) {
          await expect(repo.syncSuppliers(rows as never, true)).rejects.toBeInstanceOf(RepoInputError);
        }
        await expect(repo.syncSuppliers("nope" as never, true)).rejects.toBeInstanceOf(RepoInputError);
        await expect(repo.syncSuppliers([supplier("S-9", "x")], undefined as never)).rejects.toBeInstanceOf(RepoInputError);
        await expect(repo.syncTaxCodes([{ list_id: "T-1", name: "ncg", description: null, is_taxable: true, purchase_rate_percent: Number.NaN, is_active: true }], true)).rejects.toBeInstanceOf(RepoInputError);
        expect(await repo.getRefData({ includeInactive: true })).toEqual(before);
        expect((await repo.getRefData({ includeInactive: true })).taxCodes).toEqual([]);
      });

      it("handles a long list in one go", async () => {
        const many = Array.from({ length: 1200 }, (_, i) => supplier(`S-${String(i).padStart(5, "0")}`, `supplier ${String(i).padStart(5, "0")}`));
        await repo.syncSuppliers(many, true);
        const { suppliers } = await repo.getRefData();
        expect(suppliers).toHaveLength(1200);
        expect(suppliers[0].list_id).toBe("S-00000");
        expect(suppliers[1199].list_id).toBe("S-01199");
        await repo.syncSuppliers(many.slice(0, 5), true);
        expect((await repo.getRefData()).suppliers).toHaveLength(5);
        expect((await repo.getRefData({ includeInactive: true })).suppliers).toHaveLength(1200);
      });
    });

    // ---------------------------------------------------------------------------------------------------------------
    describe("what the app has learnt about suppliers", () => {
      it("keeps settings per supplier, creating them with defaults on the first save", async () => {
        expect(await repo.getSupplierSettings("S-1")).toBeNull();
        expect(await repo.listSupplierSettings()).toEqual([]);

        const created = await repo.saveSupplierSettings("S-1", { default_account_list_id: "A-1", notes: "Prices include freight." });
        expect(sortedKeys(created)).toEqual(["bank_account", "bank_bsb", "default_account_list_id", "default_class_list_id", "default_tax_code", "line_mode", "notes", "supplier_list_id", "updated_at"]);
        expect(created).toMatchObject({ supplier_list_id: "S-1", line_mode: "summary", default_account_list_id: "A-1", default_class_list_id: null, default_tax_code: null, notes: "Prices include freight.", bank_bsb: null, bank_account: null });
        expectRecent(created.updated_at);

        const changed = await repo.saveSupplierSettings("S-1", { line_mode: "lines", notes: null, bank_bsb: "063000", bank_account: "12345678", default_tax_code: undefined });
        expect(changed).toMatchObject({ supplier_list_id: "S-1", line_mode: "lines", default_account_list_id: "A-1", notes: null, bank_bsb: "063000", bank_account: "12345678", default_tax_code: null });
        expect(moment(changed.updated_at)).toBeGreaterThanOrEqual(moment(created.updated_at));
        expect(await repo.getSupplierSettings("S-1")).toEqual(changed);

        const untouched = await repo.saveSupplierSettings("S-1", {});
        expect({ ...untouched, updated_at: null }).toEqual({ ...changed, updated_at: null });

        const other = await repo.saveSupplierSettings("S-0", {});
        expect(other).toMatchObject({ supplier_list_id: "S-0", line_mode: "summary", default_account_list_id: null, notes: null });
        expect((await repo.listSupplierSettings()).map((s) => s.supplier_list_id)).toEqual(["S-0", "S-1"]);
        expect(await repo.getSupplierSettings("S-2")).toBeNull();
      });

      it("refuses supplier settings that cannot be stored", async () => {
        await expect(repo.saveSupplierSettings("S-1", { line_mode: "each" as never })).rejects.toBeInstanceOf(RepoInputError);
        await expect(repo.saveSupplierSettings("S-1", { line_mode: null as never })).rejects.toBeInstanceOf(RepoInputError);
        await expect(repo.saveSupplierSettings("", { notes: "x" })).rejects.toBeInstanceOf(RepoInputError);
        await expect(repo.saveSupplierSettings("S-1", { notes: 42 as never })).rejects.toBeInstanceOf(RepoInputError);
        expect(await repo.listSupplierSettings()).toEqual([]);
      });

      it("learns coding rules: a new one starts at one use, the same one again updates the coding and counts another", async () => {
        expect(await repo.listLineRules("S-1")).toEqual([]);
        await repo.upsertLineRule({ supplier_list_id: "S-1", match_text: "cartons", target: "account", account_list_id: "A-1", item_list_id: null, class_list_id: null, tax_code: "NCG" });
        const [first] = await repo.listLineRules("S-1");
        expect(sortedKeys(first)).toEqual(["account_list_id", "class_list_id", "id", "item_list_id", "match_text", "supplier_list_id", "target", "tax_code", "updated_at", "uses"]);
        expect(first.id).toMatch(UUID);
        expect(first).toMatchObject({ supplier_list_id: "S-1", match_text: "cartons", target: "account", account_list_id: "A-1", item_list_id: null, class_list_id: null, tax_code: "NCG", uses: 1 });
        expectRecent(first.updated_at);

        await repo.upsertLineRule({ supplier_list_id: "S-1", match_text: "cartons", target: "item", account_list_id: null, item_list_id: "I-1", class_list_id: "C-1", tax_code: "NCF" });
        await repo.upsertLineRule({ supplier_list_id: "S-1", match_text: "cartons", target: "item", account_list_id: null, item_list_id: "I-1", class_list_id: "C-1", tax_code: "NCF" });
        const again = await repo.listLineRules("S-1");
        expect(again).toHaveLength(1);
        expect(again[0]).toMatchObject({ id: first.id, target: "item", account_list_id: null, item_list_id: "I-1", class_list_id: "C-1", tax_code: "NCF", uses: 3 });
        expect(moment(again[0].updated_at)).toBeGreaterThanOrEqual(moment(first.updated_at));

        // another text, or another supplier, is another rule
        await repo.upsertLineRule({ supplier_list_id: "S-1", match_text: "freight", target: "account", account_list_id: "A-2", item_list_id: null, class_list_id: null, tax_code: null });
        await repo.upsertLineRule({ supplier_list_id: "S-2", match_text: "cartons", target: "account", account_list_id: "A-9", item_list_id: null, class_list_id: null, tax_code: null });
        await repo.upsertLineRule({ supplier_list_id: "S-1", match_text: "Cartons", target: "account", account_list_id: "A-3", item_list_id: null, class_list_id: null, tax_code: null });
        const rules = await repo.listLineRules("S-1");
        expect(rules.map((r) => r.match_text).sort()).toEqual(["Cartons", "cartons", "freight"]);
        expect(rules.find((r) => r.match_text === "cartons")?.uses).toBe(3);
        expect((await repo.listLineRules("S-2")).map((r) => [r.match_text, r.account_list_id, r.uses])).toEqual([["cartons", "A-9", 1]]);
        expect(await repo.listLineRules("S-3")).toEqual([]);
      });

      it("lists a supplier's rules in order of their text", async () => {
        for (const text of ["pallets", "cartons", "freight"]) {
          await repo.upsertLineRule({ supplier_list_id: "S-1", match_text: text, target: "account", account_list_id: "A-1", item_list_id: null, class_list_id: null, tax_code: null });
        }
        expect((await repo.listLineRules("S-1")).map((r) => r.match_text)).toEqual(["cartons", "freight", "pallets"]);
      });

      it("deletes a rule by id, and deleting one that is not there is not an error", async () => {
        await repo.upsertLineRule({ supplier_list_id: "S-1", match_text: "cartons", target: "account", account_list_id: "A-1", item_list_id: null, class_list_id: null, tax_code: null });
        await repo.upsertLineRule({ supplier_list_id: "S-1", match_text: "freight", target: "account", account_list_id: "A-2", item_list_id: null, class_list_id: null, tax_code: null });
        const rules = await repo.listLineRules("S-1");
        await repo.deleteLineRule(rules[0].id);
        expect(ids(await repo.listLineRules("S-1"))).toEqual([rules[1].id]);
        await repo.deleteLineRule(rules[0].id);
        await repo.deleteLineRule(MISSING);
        await repo.deleteLineRule("not-an-id");
        expect(await repo.listLineRules("S-1")).toHaveLength(1);
      });

      it("refuses a rule that cannot be stored", async () => {
        const good = { supplier_list_id: "S-1", match_text: "cartons", target: "account" as const, account_list_id: "A-1", item_list_id: null, class_list_id: null, tax_code: null };
        await expect(repo.upsertLineRule({ ...good, target: "stock" as never })).rejects.toBeInstanceOf(RepoInputError);
        await expect(repo.upsertLineRule({ ...good, match_text: "" })).rejects.toBeInstanceOf(RepoInputError);
        await expect(repo.upsertLineRule({ ...good, match_text: null as never })).rejects.toBeInstanceOf(RepoInputError);
        await expect(repo.upsertLineRule({ ...good, supplier_list_id: "" })).rejects.toBeInstanceOf(RepoInputError);
        expect(await repo.listLineRules("S-1")).toEqual([]);
      });

      it("learns aliases: one per printed name and ABN, where no ABN is a value of its own", async () => {
        expect(await repo.listAliases()).toEqual([]);
        await repo.upsertAlias({ alias: "acme packaging", abn: "12345678901", supplier_list_id: "S-1" });
        const [first] = await repo.listAliases();
        expect(sortedKeys(first)).toEqual(["abn", "alias", "created_at", "id", "supplier_list_id"]);
        expect(first.id).toMatch(UUID);
        expect(first).toMatchObject({ alias: "acme packaging", abn: "12345678901", supplier_list_id: "S-1" });
        expectRecent(first.created_at);

        // the same name and ABN again: repointed, still one row with the same id
        await repo.upsertAlias({ alias: "acme packaging", abn: "12345678901", supplier_list_id: "S-9" });
        expect(await repo.listAliases()).toEqual([{ ...first, supplier_list_id: "S-9" }]);

        // the same name with no ABN is a second alias, and only one however often it is learnt
        await repo.upsertAlias({ alias: "acme packaging", abn: null, supplier_list_id: "S-1" });
        await repo.upsertAlias({ alias: "acme packaging", abn: null, supplier_list_id: "S-2" });
        await repo.upsertAlias({ alias: "acme packaging", abn: "", supplier_list_id: "S-3" }); // an empty ABN counts as no ABN
        await repo.upsertAlias({ alias: "bobs bins", abn: null, supplier_list_id: "S-4" });
        await repo.upsertAlias({ alias: "acme packaging", abn: "99999999999", supplier_list_id: "S-5" });

        const aliases = await repo.listAliases();
        expect(aliases.map((a) => [a.alias, a.abn, a.supplier_list_id])).toEqual([
          ["acme packaging", null, "S-3"],
          ["acme packaging", "12345678901", "S-9"],
          ["acme packaging", "99999999999", "S-5"],
          ["bobs bins", null, "S-4"],
        ]);
      });

      it("refuses an alias that cannot be stored", async () => {
        await expect(repo.upsertAlias({ alias: "", abn: null, supplier_list_id: "S-1" })).rejects.toBeInstanceOf(RepoInputError);
        await expect(repo.upsertAlias({ alias: null as never, abn: null, supplier_list_id: "S-1" })).rejects.toBeInstanceOf(RepoInputError);
        await expect(repo.upsertAlias({ alias: "x", abn: null, supplier_list_id: null as never })).rejects.toBeInstanceOf(RepoInputError);
        await expect(repo.upsertAlias({ alias: "x", abn: 12345678901 as never, supplier_list_id: "S-1" })).rejects.toBeInstanceOf(RepoInputError);
        expect(await repo.listAliases()).toEqual([]);
      });
    });

    // ---------------------------------------------------------------------------------------------------------------
    describe("settings and the Reckon connection", () => {
      it("starts with the default settings", async () => {
        expect(await repo.getSettings()).toEqual({ gst_tax_code: "NCG", gst_free_tax_code: "NCF", amounts_mode: "net", ap_account_list_id: null, unknown_grace_minutes: 65, reckon_uses_supplier_tax_code: null });
      });

      it("saves only the settings that are given", async () => {
        const saved = await repo.saveSettings({ amounts_mode: "gross", unknown_grace_minutes: 90, ap_account_list_id: "A-20" });
        expect(saved).toEqual({ gst_tax_code: "NCG", gst_free_tax_code: "NCF", amounts_mode: "gross", ap_account_list_id: "A-20", unknown_grace_minutes: 90, reckon_uses_supplier_tax_code: null });
        expect(await repo.getSettings()).toEqual(saved);
        const again = await repo.saveSettings({ gst_tax_code: "GST", ap_account_list_id: null, amounts_mode: undefined });
        expect(again).toEqual({ gst_tax_code: "GST", gst_free_tax_code: "NCF", amounts_mode: "gross", ap_account_list_id: null, unknown_grace_minutes: 90, reckon_uses_supplier_tax_code: null });
        expect(await repo.saveSettings({})).toEqual(again);
        expect(await repo.saveSettings({ unknown_grace_minutes: 0 })).toMatchObject({ unknown_grace_minutes: 0 });
        // a stray key is not a setting
        expect(await repo.saveSettings({ id: 2, secret: "x" } as never)).toEqual({ ...again, unknown_grace_minutes: 0 });
      });

      it("keeps what Reckon said about taking tax codes from its suppliers: yes, no, or not known", async () => {
        // copied from Reckon with the lists (lib/reckon/sync); the check that warns before a send reads it from here
        expect((await repo.getSettings()).reckon_uses_supplier_tax_code).toBeNull();
        expect((await repo.saveSettings({ reckon_uses_supplier_tax_code: true })).reckon_uses_supplier_tax_code).toBe(true);
        expect((await repo.getSettings()).reckon_uses_supplier_tax_code).toBe(true);
        // another setting being saved leaves it alone
        expect((await repo.saveSettings({ unknown_grace_minutes: 70 })).reckon_uses_supplier_tax_code).toBe(true);
        expect((await repo.saveSettings({ reckon_uses_supplier_tax_code: false })).reckon_uses_supplier_tax_code).toBe(false);
        expect((await repo.saveSettings({ reckon_uses_supplier_tax_code: null })).reckon_uses_supplier_tax_code).toBeNull();
        for (const wrong of ["yes", 1, "true"]) {
          await expect(repo.saveSettings({ reckon_uses_supplier_tax_code: wrong } as never)).rejects.toBeInstanceOf(RepoInputError);
        }
        expect((await repo.getSettings()).reckon_uses_supplier_tax_code).toBeNull();
      });

      it("refuses settings that cannot be stored", async () => {
        const bad: Record<string, unknown>[] = [
          { amounts_mode: "both" },
          { unknown_grace_minutes: -1 },
          { unknown_grace_minutes: 1.5 },
          { unknown_grace_minutes: null },
          { gst_tax_code: "" },
          { gst_free_tax_code: null },
          { ap_account_list_id: 7 },
        ];
        for (const patch of bad) {
          await expect(repo.saveSettings({ gst_tax_code: "XXX", ...patch } as never)).rejects.toBeInstanceOf(RepoInputError);
        }
        expect(await repo.getSettings()).toEqual({ gst_tax_code: "NCG", gst_free_tax_code: "NCF", amounts_mode: "net", ap_account_list_id: null, unknown_grace_minutes: 65, reckon_uses_supplier_tax_code: null });
      });

      it("starts with an empty connection", async () => {
        const connection = await repo.getConnection();
        expect(sortedKeys(connection)).toEqual(CONNECTION_KEYS);
        const { updated_at, ...rest } = connection;
        expect(rest).toEqual({
          id: 1,
          access_token_enc: null,
          access_token_expires_at: null,
          refresh_token_enc: null,
          refresh_token_obtained_at: null,
          file_path: null,
          file_username: null,
          file_password_enc: null,
          connected_by: null,
          connected_at: null,
          company_name: null,
          last_sync_at: null,
          last_sync_error: null,
          last_sync_job_at: null,
          pending_request_id: null,
          pending_request_purpose: null,
          pending_request_started_at: null,
          consecutive_errors: 0,
          paused_until: null,
          last_error: null,
        });
        moment(updated_at);
      });

      it("saves only the connection fields that are given", async () => {
        const before = await repo.getConnection();
        const connected = await repo.saveConnection({
          access_token_enc: ENCRYPTED,
          access_token_expires_at: "2026-12-14T03:00:00.000Z",
          refresh_token_enc: ENCRYPTED_2,
          refresh_token_obtained_at: "2026-12-14T02:00:00Z",
          file_path: "Q:\\G&T Chickens.QBW",
          file_username: "api",
          file_password_enc: ENCRYPTED,
          connected_at: "2026-12-14T13:00:00+11:00",
          company_name: "G&T Chickens Pty Ltd",
        });
        expect(sortedKeys(connected)).toEqual(CONNECTION_KEYS);
        expect(connected).toMatchObject({ id: 1, access_token_enc: ENCRYPTED, refresh_token_enc: ENCRYPTED_2, file_path: "Q:\\G&T Chickens.QBW", file_username: "api", file_password_enc: ENCRYPTED, company_name: "G&T Chickens Pty Ltd", consecutive_errors: 0, pending_request_id: null, last_error: null });
        expect(moment(connected.access_token_expires_at)).toBe(Date.parse("2026-12-14T03:00:00Z"));
        expect(moment(connected.refresh_token_obtained_at)).toBe(Date.parse("2026-12-14T02:00:00Z"));
        expect(moment(connected.connected_at)).toBe(Date.parse("2026-12-14T02:00:00Z"));
        expect(moment(connected.updated_at)).toBeGreaterThanOrEqual(moment(before.updated_at));
        expect(await repo.getConnection()).toEqual(connected);

        const pending = await repo.saveConnection({ pending_request_id: "req-1", pending_request_purpose: "sync", pending_request_started_at: "2026-12-14T02:05:00Z", consecutive_errors: 3, paused_until: "2026-12-14T02:20:00Z", last_error: "Reckon is busy." });
        expect(pending).toMatchObject({ pending_request_id: "req-1", pending_request_purpose: "sync", consecutive_errors: 3, last_error: "Reckon is busy.", access_token_enc: ENCRYPTED, file_path: "Q:\\G&T Chickens.QBW" });
        expect(moment(pending.paused_until)).toBe(Date.parse("2026-12-14T02:20:00Z"));

        const cleared = await repo.saveConnection({ pending_request_id: null, pending_request_purpose: null, pending_request_started_at: null, consecutive_errors: 0, paused_until: null, last_error: null, access_token_enc: null, access_token_expires_at: null, last_sync_at: "2026-12-14T02:30:00Z", last_sync_error: null });
        expect(cleared).toMatchObject({ pending_request_id: null, pending_request_purpose: null, pending_request_started_at: null, consecutive_errors: 0, paused_until: null, last_error: null, access_token_enc: null, access_token_expires_at: null, refresh_token_enc: ENCRYPTED_2, file_password_enc: ENCRYPTED });
        expect(moment(cleared.last_sync_at)).toBe(Date.parse("2026-12-14T02:30:00Z"));

        // Nothing given, nothing saved: every field as it was, and the row's own timestamp too, compared as a moment.
        // The pause first lets the clock move on, so a save that should not have happened shows every time, and not
        // only when the clock happens to tick in between. (This used to compare the whole row as text, and failed
        // whenever another save's timestamp fell a millisecond after the one it was held against.)
        await sleep(5);
        const { updated_at: clearedAt, ...clearedFields } = cleared;
        for (const nothing of [{}, { file_username: undefined }]) {
          const { updated_at: savedAt, ...savedFields } = await repo.saveConnection(nothing);
          expect(savedFields).toEqual(clearedFields);
          expect(moment(savedAt)).toBe(moment(clearedAt));
        }
        expect(cleared.last_sync_job_at).toBeNull();

        // when the daily scheduled job last arrived, kept apart from when the lists were last copied
        const arrived = await repo.saveConnection({ last_sync_job_at: "2026-12-14T06:05:01+11:00" });
        expect(moment(arrived.last_sync_job_at)).toBe(Date.parse("2026-12-13T19:05:01Z"));
        expect(moment(arrived.last_sync_at)).toBe(Date.parse("2026-12-14T02:30:00Z"));
        expect((await repo.saveConnection({ last_sync_job_at: null })).last_sync_job_at).toBeNull();
        // the row's id and the timestamp the database keeps are not the caller's to set
        const stray = await repo.saveConnection({ id: 2, updated_at: "2001-01-01T00:00:00Z", company_name: "Renamed Pty Ltd" } as never);
        expect(stray).toMatchObject({ id: 1, company_name: "Renamed Pty Ltd" });
        expectRecent(stray.updated_at);
      });

      it("refuses a secret that is not encrypted, without repeating it", async () => {
        const secrets: [string, string][] = [
          ["file_password_enc", "Hunter2!-in-the-clear"],
          ["access_token_enc", "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl"],
          ["refresh_token_enc", "v1.only-two.parts"],
          ["refresh_token_enc", ""],
        ];
        for (const [column, value] of secrets) {
          const attempt = repo.saveConnection({ company_name: "should not stick", [column]: value });
          await expect(attempt).rejects.toBeInstanceOf(RepoInputError);
          if (value !== "") await expect(attempt).rejects.not.toThrow(value);
        }
        expect(await repo.getConnection()).toMatchObject({ company_name: null, file_password_enc: null, access_token_enc: null, refresh_token_enc: null });
      });

      it("refuses other connection fields that cannot be stored", async () => {
        const bad: Record<string, unknown>[] = [
          { consecutive_errors: -1 },
          { consecutive_errors: 1.5 },
          { consecutive_errors: null },
          { pending_request_purpose: "post" }, // a bill send is never the pending request
          { pending_request_purpose: "gossip" },
          { paused_until: "in ten minutes" },
          { connected_at: "2026-12-14 13:00" },
          { last_sync_job_at: "this morning" },
          { connected_by: "not-an-id" },
          { file_path: 7 },
        ];
        for (const patch of bad) {
          await expect(repo.saveConnection({ company_name: "should not stick", ...patch } as never)).rejects.toBeInstanceOf(RepoInputError);
        }
        expect((await repo.getConnection()).company_name).toBeNull();
      });

      withStaff("records who connected Reckon", async () => {
        const staffId = await addStaff("Ada Admin");
        expect(await repo.saveConnection({ connected_by: staffId })).toMatchObject({ connected_by: staffId });
      });
    });

    // ---------------------------------------------------------------------------------------------------------------
    describe("locks", () => {
      it("gives a free lock to the first owner and refuses everyone else until it is released", async () => {
        expect(await repo.acquireLock("reckon", "server-a", 60)).toBe(true);
        expect(await repo.acquireLock("reckon", "server-b", 60)).toBe(false);
        expect(await repo.acquireLock("reckon", "server-c", 1)).toBe(false);
        // a lock with another name is separate
        expect(await repo.acquireLock("token", "server-b", 60)).toBe(true);

        // only the holder can let go
        await repo.releaseLock("reckon", "server-b");
        expect(await repo.acquireLock("reckon", "server-b", 60)).toBe(false);
        await repo.releaseLock("reckon", "server-a");
        expect(await repo.acquireLock("reckon", "server-b", 60)).toBe(true);
        expect(await repo.acquireLock("reckon", "server-a", 60)).toBe(false);

        // releasing twice, or releasing a lock nobody took, is not an error
        await repo.releaseLock("reckon", "server-b");
        await repo.releaseLock("reckon", "server-b");
        await repo.releaseLock("never-taken", "server-a");
        expect(await repo.acquireLock("reckon", "server-a", 60)).toBe(true);
      });

      it("lets the holder take its own lock again", async () => {
        expect(await repo.acquireLock("reckon", "server-a", 60)).toBe(true);
        expect(await repo.acquireLock("reckon", "server-a", 60)).toBe(true);
        expect(await repo.acquireLock("reckon", "server-b", 60)).toBe(false);
        await repo.releaseLock("reckon", "server-a");
        expect(await repo.acquireLock("reckon", "server-b", 60)).toBe(true);
      });

      it("frees a lock when its time is up, and taking it again moves the time out", async () => {
        expect(await repo.acquireLock("short", "server-a", 1)).toBe(true);
        expect(await repo.acquireLock("renewed", "server-a", 1)).toBe(true);
        expect(await repo.acquireLock("renewed", "server-a", 60)).toBe(true);
        expect(await repo.acquireLock("short", "server-b", 60)).toBe(false);
        await sleep(1200);
        // a holder that died does not block for ever
        expect(await repo.acquireLock("short", "server-b", 60)).toBe(true);
        expect(await repo.acquireLock("renewed", "server-b", 60)).toBe(false);
        // the previous holder cannot walk back in, and its late release does not free the new holder's lock
        expect(await repo.acquireLock("short", "server-a", 60)).toBe(false);
        await repo.releaseLock("short", "server-a");
        expect(await repo.acquireLock("short", "server-c", 60)).toBe(false);
      });

      it("gives the lock to exactly one of two callers asking at the same moment", async () => {
        const results = await Promise.all([repo.acquireLock("reckon", "server-a", 60), repo.acquireLock("reckon", "server-b", 60)]);
        expect(results.filter(Boolean)).toHaveLength(1);
        const winner = results[0] ? "server-a" : "server-b";
        const loser = results[0] ? "server-b" : "server-a";
        expect(await repo.acquireLock("reckon", loser, 60)).toBe(false);
        expect(await repo.acquireLock("reckon", winner, 60)).toBe(true);
      });

      it("gives the lock to exactly one of many callers asking at the same moment", async () => {
        const results = await Promise.all(Array.from({ length: 12 }, (_, i) => repo.acquireLock("token", `server-${i}`, 60)));
        expect(results.filter(Boolean)).toHaveLength(1);
      });

      it("refuses a lock with no name, no owner or no sensible time to live", async () => {
        await expect(repo.acquireLock("", "server-a", 60)).rejects.toBeInstanceOf(RepoInputError);
        await expect(repo.acquireLock("reckon", "", 60)).rejects.toBeInstanceOf(RepoInputError);
        await expect(repo.acquireLock("reckon", null as never, 60)).rejects.toBeInstanceOf(RepoInputError);
        for (const ttl of [0, -5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, undefined, null, "60"]) {
          await expect(repo.acquireLock("reckon", "server-a", ttl as number)).rejects.toBeInstanceOf(RepoInputError);
        }
        await expect(repo.releaseLock("", "server-a")).rejects.toBeInstanceOf(RepoInputError);
        await expect(repo.releaseLock("reckon", "")).rejects.toBeInstanceOf(RepoInputError);
        // none of that took the lock
        expect(await repo.acquireLock("reckon", "server-b", 60)).toBe(true);
      });
    });

    // ---------------------------------------------------------------------------------------------------------------
    describe("the audit trail", () => {
      it("keeps a bill's events, oldest first", async () => {
        const doc = await repo.createDocument(newDoc());
        const bill = await repo.createBill(newBill({ document_id: doc.id }), []);
        const other = await repo.createBill(newBill(), []);
        expect(await repo.listEvents(bill.id)).toEqual([]);

        await repo.addEvent({ bill_id: bill.id, document_id: doc.id, actor_id: null, type: "read", detail: "Read from invoice.pdf" });
        await repo.addEvent({ bill_id: other.id, document_id: null, actor_id: null, type: "read", detail: "another bill" });
        await repo.addEvent({ bill_id: bill.id, document_id: null, actor_id: null, type: "edited", detail: null });
        await repo.addEvent({ bill_id: null, document_id: doc.id, actor_id: null, type: "uploaded", detail: "about the document only" });
        await repo.addEvent({ bill_id: bill.id, document_id: null, actor_id: null, type: "reconciled", detail: "Found in Reckon: é & 🐔" });

        const events = await repo.listEvents(bill.id);
        expect(events.map((e) => e.type)).toEqual(["read", "edited", "reconciled"]);
        expect(sortedKeys(events[0])).toEqual(["actor_id", "actor_name", "bill_id", "created_at", "detail", "document_id", "id", "type"]);
        expect(events[0].id).toMatch(UUID);
        expect(events[0]).toMatchObject({ bill_id: bill.id, document_id: doc.id, actor_id: null, actor_name: null, type: "read", detail: "Read from invoice.pdf" });
        expect(events[1]).toMatchObject({ document_id: null, detail: null });
        expect(events[2].detail).toBe("Found in Reckon: é & 🐔");
        expectRecent(events[2].created_at);
        expect(moment(events[0].created_at)).toBeLessThanOrEqual(moment(events[2].created_at));

        expect((await repo.listEvents(other.id)).map((e) => e.detail)).toEqual(["another bill"]);
        expect(await repo.listEvents(MISSING)).toEqual([]);
        expect(await repo.listEvents("not-an-id")).toEqual([]);
        expect(await repo.listEvents("")).toEqual([]);
      });

      it("refuses an event that cannot be stored, or about something that does not exist", async () => {
        const bill = await repo.createBill(newBill(), []);
        await expect(repo.addEvent({ bill_id: bill.id, document_id: null, actor_id: null, type: "", detail: null })).rejects.toBeInstanceOf(RepoInputError);
        await expect(repo.addEvent({ bill_id: bill.id, document_id: null, actor_id: null, type: null as never, detail: null })).rejects.toBeInstanceOf(RepoInputError);
        await expect(repo.addEvent({ bill_id: "not-an-id", document_id: null, actor_id: null, type: "edited", detail: null })).rejects.toBeInstanceOf(RepoInputError);
        await expect(repo.addEvent({ bill_id: bill.id, document_id: null, actor_id: "not-an-id", type: "edited", detail: null })).rejects.toBeInstanceOf(RepoInputError);
        await expect(repo.addEvent({ bill_id: MISSING, document_id: null, actor_id: null, type: "edited", detail: null })).rejects.toMatchObject({ code: "23503" });
        await expect(repo.addEvent({ bill_id: bill.id, document_id: MISSING, actor_id: null, type: "edited", detail: null })).rejects.toMatchObject({ code: "23503" });
        expect(await repo.listEvents(bill.id)).toEqual([]);
      });

      withStaff("takes the actor's name from the staff list, never from the caller", async () => {
        const staffId = await addStaff("Una User");
        const bill = await repo.createBill(newBill({ created_by: staffId }), []);
        expect(bill.created_by).toBe(staffId);
        const event = { bill_id: bill.id, document_id: null, actor_id: staffId, type: "approved", detail: null, actor_name: "Somebody Else", id: MISSING };
        await repo.addEvent(event);
        await repo.addEvent({ bill_id: bill.id, document_id: null, actor_id: null, type: "posted", detail: null });
        const events = await repo.listEvents(bill.id);
        expect(events.map((e) => [e.type, e.actor_id, e.actor_name])).toEqual([
          ["approved", staffId, "Una User"],
          ["posted", null, null],
        ]);
        expect(events[0].id).not.toBe(MISSING);
      });

      withStaff("records the staff member on documents, bills and attempts", async () => {
        const staffId = await addStaff("Pat Packer");
        const doc = await repo.createDocument(newDoc({ uploaded_by: staffId }));
        expect(doc.uploaded_by).toBe(staffId);
        const bill = await repo.createBill(newBill({ document_id: doc.id, created_by: staffId }), []);
        const approved = await repo.transitionBill(bill.id, ["needs_review"], "approved", { approved_by: staffId, approved_at: "2026-12-14T02:00:00Z" });
        expect(approved).toMatchObject({ approved_by: staffId, created_by: staffId, posted_by: null });
        const attempt = await repo.createAttempt(newAttempt(bill.id, { started_by: staffId.toUpperCase() }));
        expect(attempt.started_by).toBe(staffId);
        // a change after approval takes the approver's name off with the approval
        expect(await repo.saveBill(bill.id, 1, { memo: "changed after approval" })).toMatchObject({ status: "needs_review", approved_by: null, approved_at: null, created_by: staffId });
      });
    });

    // ---------------------------------------------------------------------------------------------------------------
    // Postgres cannot hold the character U+0000 in text or JSON, and JSON cannot carry half of a surrogate pair.
    // Both Repos refuse such text by the name of the field before anything is written. Nothing is taken out quietly.
    describe("text the database cannot store", () => {
      const NUL = "a\u0000b";
      const HALVES = ["a\ud83db", "a\udc14b", "tail \ud83d", "\udc14\ud83d"]; // a high half alone, a low half alone, cut off at the end, the wrong way round
      const UNSTORABLE = [NUL, "\u0000", ...HALVES];
      const logEntry = { purpose: "post" as const, batch_id: null, request_xml: null, http_status: 200, request_id: null, response_xml: null, error: null, duration_ms: 5 };
      const rule = { supplier_list_id: "S-1", match_text: "cartons", target: "account" as const, account_list_id: "A-1", item_list_id: null, class_list_id: null, tax_code: null };

      /** The refusal: a RepoInputError that names the field and never repeats the text. */
      async function refused(attempt: Promise<unknown>, field: string, text: string): Promise<void> {
        const failure = await attempt.then(
          () => null,
          (e: unknown) => e,
        );
        expect(failure, `${field} ${JSON.stringify(text)}`).toBeInstanceOf(RepoInputError);
        const message = (failure as RepoInputError).message;
        expect(message.startsWith(`${field} contains `), message).toBe(true);
        expect(message).toContain("which the database cannot store");
        expect(message).not.toContain(text);
      }

      it("says which it is: a NUL character, or half of a two-part character", async () => {
        await expect(repo.createBill(newBill({ memo: NUL }), [])).rejects.toThrow(
          "bill.memo contains a NUL character (U+0000), which the database cannot store. Take it out before saving.",
        );
        for (const half of HALVES) {
          await expect(repo.createBill(newBill({ memo: half }), []), JSON.stringify(half)).rejects.toThrow(
            "bill.memo contains half of a two-part character (an unpaired surrogate), which the database cannot store. Take it out before saving.",
          );
        }
        expect(await repo.listBills()).toEqual([]);
      });

      it("refuses it anywhere in a bill, its extraction and its lines, and stores nothing", async () => {
        const bill = await repo.createBill(newBill({ memo: "as read", extraction: { supplier: "Acme" } }), [newLine(0)]);
        for (const text of UNSTORABLE) {
          // creating
          await refused(repo.createBill(newBill({ memo: text }), []), "bill.memo", text);
          await refused(repo.createBill(newBill({ ref_number: text }), []), "bill.ref_number", text);
          await refused(repo.createBill(newBill({ supplier_list_id: text }), []), "bill.supplier_list_id", text);
          await refused(repo.createBill(newBill({ supplier_name_printed: text }), []), "bill.supplier_name_printed", text);
          await refused(repo.createBill(newBill({ reader_note: text }), []), "bill.reader_note", text);
          await refused(repo.createBill(newBill({ acknowledged_warnings: ["fine", text] }), []), "bill.acknowledged_warnings", text);
          await refused(repo.createBill(newBill(), [newLine(0), newLine(1, { description: text })]), "line 1.description", text);
          await refused(repo.createBill(newBill(), [newLine(0, { account_list_id: text })]), "line 0.account_list_id", text);
          // what the reader took off the page: a value, a key, and something deep inside
          await refused(repo.createBill(newBill({ extraction: { text } }), []), "bill.extraction", text);
          await refused(repo.createBill(newBill({ extraction: { [text]: 1 } }), []), "bill.extraction", text);
          await refused(repo.createBill(newBill({ extraction: { pages: [{ lines: [["ok", { cells: ["ok", text] }]] }] } }), []), "bill.extraction", text);
          await refused(repo.createBill(newBill({ extraction: text }), []), "bill.extraction", text);
          // a reviewer's edits, as a whole
          await refused(repo.saveBill(bill.id, 1, { memo: text }), "bill.memo", text);
          await refused(repo.saveBill(bill.id, 1, { memo: "fine", acknowledged_warnings: [text] }), "bill.acknowledged_warnings", text);
          await refused(repo.saveBill(bill.id, 1, { memo: "fine" }, [newLine(0, { description: text })]), "line 0.description", text);
          // the system's fields
          await refused(repo.transitionBill(bill.id, ["needs_review"], "post_failed", { post_error: text }), "bill.post_error", text);
          await refused(repo.transitionBill(bill.id, ["needs_review"], "discarded", { discard_reason: text }), "bill.discard_reason", text);
        }
        expect(await repo.listBills()).toHaveLength(1);
        expect(await repo.getBill(bill.id)).toEqual(bill);
      });

      it("refuses it in everything else that is written", async () => {
        const bill = await repo.createBill(newBill(), []);
        const doc = await repo.createDocument(newDoc());
        const attempt = await repo.createAttempt(newAttempt(bill.id));
        const settings = await repo.getSettings();
        const connection = await repo.getConnection();
        for (const text of UNSTORABLE) {
          await refused(repo.createDocument(newDoc({ file_name: text })), "document.file_name", text);
          await refused(repo.createDocument(newDoc({ storage_path: text })), "document.storage_path", text);
          await refused(repo.createDocument(newDoc({ sha256: text })), "document.sha256", text);
          await refused(repo.createDocument(newDoc({ source_from: text })), "document.source_from", text);
          await refused(repo.updateDocument(doc.id, { error: text }), "document.error", text);
          await refused(repo.updateDocument(doc.id, { kind_note: text }), "document.kind_note", text);

          await refused(repo.createAttempt(newAttempt(bill.id, { marker: text })), "attempt.marker", text);
          await refused(repo.createAttempt(newAttempt(bill.id, { batch_id: text })), "attempt.batch_id", text);
          await refused(repo.updateAttempt(attempt.id, { status_message: text }), "attempt.status_message", text);
          await refused(repo.updateAttempt(attempt.id, { txn_id: text }), "attempt.txn_id", text);

          // the raw log: an answer from Reckon padded with NULs must be cleaned by whoever logs it, knowingly
          await refused(repo.logReckonCall({ ...logEntry, request_xml: text }), "log entry.request_xml", text);
          await refused(repo.logReckonCall({ ...logEntry, response_xml: `<QBXML/>${text}` }), "log entry.response_xml", text);
          await refused(repo.logReckonCall({ ...logEntry, error: text }), "log entry.error", text);

          await refused(repo.syncSuppliers([supplier("S-1", "fine"), supplier("S-2", text)], true), "suppliers 1.name", text);
          await refused(repo.syncSuppliers([supplier(text, "fine")], false), "suppliers 0.list_id", text);
          await refused(repo.syncAccounts([{ list_id: "A-1", full_name: text, account_type: "Expense", account_number: null, tax_code: null, description: null, is_active: true }], true), "accounts 0.full_name", text);
          await refused(repo.syncClasses([{ list_id: "C-1", full_name: text, is_active: true }], true), "classes 0.full_name", text);

          await refused(repo.saveSupplierSettings("S-1", { notes: text }), "supplier settings.notes", text);
          await refused(repo.saveSupplierSettings(text, { notes: "fine" }), "supplier_list_id", text);
          await refused(repo.upsertLineRule({ ...rule, match_text: text }), "rule.match_text", text);
          await refused(repo.upsertLineRule({ ...rule, supplier_list_id: text }), "rule.supplier_list_id", text);
          await refused(repo.upsertAlias({ alias: text, abn: null, supplier_list_id: "S-1" }), "alias.alias", text);
          await refused(repo.upsertAlias({ alias: "acme", abn: text, supplier_list_id: "S-1" }), "alias.abn", text);

          await refused(repo.saveSettings({ gst_tax_code: text }), "settings.gst_tax_code", text);
          await refused(repo.saveConnection({ file_path: text }), "connection.file_path", text);
          await refused(repo.saveConnection({ last_error: text }), "connection.last_error", text);

          await refused(repo.acquireLock(text, "server-a", 60), "The lock's name", text);
          await refused(repo.acquireLock("reckon", text, 60), "The lock's owner", text);
          await refused(repo.releaseLock(text, "server-a"), "The lock's name", text);

          await refused(repo.addEvent({ bill_id: bill.id, document_id: null, actor_id: null, type: text, detail: null }), "event.type", text);
          await refused(repo.addEvent({ bill_id: bill.id, document_id: null, actor_id: null, type: "edited", detail: text }), "event.detail", text);
        }
        // none of it was written
        expect(await repo.listDocuments()).toEqual([doc]);
        expect(await repo.listAttempts(bill.id)).toEqual([attempt]);
        expect(await repo.listReckonLog()).toEqual([]);
        expect(await repo.getRefData({ includeInactive: true })).toEqual({ suppliers: [], accounts: [], taxCodes: [], items: [], classes: [] });
        expect(await repo.listSupplierSettings()).toEqual([]);
        expect(await repo.listLineRules("S-1")).toEqual([]);
        expect(await repo.listAliases()).toEqual([]);
        expect(await repo.getSettings()).toEqual(settings);
        expect(await repo.getConnection()).toEqual(connection);
        expect(await repo.listEvents(bill.id)).toEqual([]);
        expect(await repo.acquireLock("reckon", "server-b", 60)).toBe(true);
      });

      it("keeps a whole two-part character, and every other character, exactly as given", async () => {
        const text = "🐔 é \u00a0\u200b\uffff\u0001\t\n 𝒳 x\u0301";
        const bill = await repo.createBill(
          newBill({ memo: text, acknowledged_warnings: [text], extraction: { [text]: [text, { deep: text }] } }),
          [newLine(0, { description: text })],
        );
        expect(bill).toMatchObject({ memo: text, acknowledged_warnings: [text], extraction: { [text]: [text, { deep: text }] } });
        expect(bill.lines[0].description).toBe(text);
        expect(await repo.getBill(bill.id)).toEqual(bill);
        await repo.addEvent({ bill_id: bill.id, document_id: null, actor_id: null, type: "edited", detail: text });
        expect((await repo.listEvents(bill.id))[0].detail).toBe(text);
        await repo.logReckonCall({ ...logEntry, response_xml: text });
        expect((await repo.listReckonLog())[0].response_xml).toBe(text);
      });

      it("finds nothing, and does not fail, when asked to look for such text", async () => {
        await repo.syncSuppliers([supplier("S-1", "Acme")], true);
        await repo.saveSupplierSettings("S-1", { notes: "fine" });
        await repo.upsertLineRule(rule);
        await repo.createDocument(newDoc({ sha256: "ab" }));
        await repo.createBill(newBill({ supplier_list_id: "S-1", supplier_name_printed: "ab", invoice_number: "ab", ref_number: "ab" }), []);
        for (const text of UNSTORABLE) {
          const label = JSON.stringify(text);
          expect(await repo.findDocumentBySha(text), label).toBeNull();
          expect(await repo.getSupplier(text), label).toBeNull();
          expect(await repo.getSupplierSettings(text), label).toBeNull();
          expect(await repo.listLineRules(text), label).toEqual([]);
          expect(await repo.findBillsBySupplierRef(text, "ab"), label).toEqual([]);
          expect(await repo.findBillsBySupplierRef("S-1", text), label).toEqual([]);
          expect(await repo.listBills({ search: text }), label).toEqual([]);
          expect(await repo.listBills({ supplierListId: text }), label).toEqual([]);
          expect(await repo.getBill(text), label).toBeNull();
        }
        // the same questions without it are answered as usual
        expect(await repo.listBills({ search: "ab" })).toHaveLength(1);
        expect(await repo.findBillsBySupplierRef("S-1", "AB")).toHaveLength(1);
      });
    });
  });
}
