/**
 * What the service tests share: a Ctx on the in-memory Repo with a small copy of a Reckon company in it, a bucket kept
 * in memory, and a reader that answers with whatever the test hands it. Nothing here leaves this machine.
 */
import { createHash, randomUUID } from "node:crypto";
import type { Ctx } from "@/lib/app/ctx";
import type { ExtractedInvoice, Extraction, ReaderContext, ReaderInput } from "@/lib/extract/types";
import type { DocStore, DocumentRows } from "@/lib/intake";
import { createMemoryRepo, memoryStaff, type MemoryRepo } from "@/lib/repo/memory";
import type { Staff } from "@/lib/types";
import { ABN_A, ACC_FREIGHT, ACC_POULTRY, SUP, exLine, invoice, refData } from "../bills/helpers";

export { ABN_A, ABN_B, ACC_FREIGHT, ACC_POULTRY, ACC_TAXED, SUP, exLine, invoice } from "../bills/helpers";

/** 1 pm on Monday 14 December 2026 in Melbourne. */
export const NOW = new Date("2026-12-14T02:00:00Z");
export const BUSINESS = "G&T Chickens Pty Ltd";
/** A valid ABN that belongs to none of the suppliers in the fixtures. */
export const BUSINESS_ABN = "83 914 571 673";

export interface TestWorld {
  ctx: Ctx;
  repo: MemoryRepo;
  store: MemoryStore;
  staff: Staff;
  admin: Staff;
  /** Moves the clock on, so rows made one after another have different times. */
  tick(ms?: number): void;
}

export interface MemoryStore extends DocStore {
  files: Map<string, Uint8Array>;
  downloads: string[];
  removed: string[];
  /** Puts a file in the bucket, the way the browser's upload does, and returns its path. */
  put(bytes: Uint8Array, name?: string): string;
  /** When set, the next download fails with this error. */
  failNextDownload: Error | null;
  failSignedUrl: boolean;
}

export function memoryStore(): MemoryStore {
  const files = new Map<string, Uint8Array>();
  const store: MemoryStore = {
    files,
    downloads: [],
    removed: [],
    failNextDownload: null,
    failSignedUrl: false,
    put(bytes, name = "invoice.pdf") {
      const path = `2026/12/${randomUUID()}-${name}`;
      files.set(path, bytes);
      return path;
    },
    async download(path) {
      store.downloads.push(path);
      if (store.failNextDownload) {
        const e = store.failNextDownload;
        store.failNextDownload = null;
        throw e;
      }
      const bytes = files.get(path);
      if (!bytes) throw new Error("Could not read the stored file: Object not found");
      return bytes;
    },
    async signedUrl(path, seconds) {
      if (store.failSignedUrl) throw new Error("Could not make a link to the stored file: storage is down");
      return `https://storage.test/${path}?expires_in=${seconds}`;
    },
    async remove(path) {
      store.removed.push(path);
      files.delete(path);
    },
  };
  return store;
}

/** A fresh app: the memory Repo with reference data copied in, two people on the staff list, an empty bucket. */
export async function world(env: Record<string, string | undefined> = {}): Promise<TestWorld> {
  let now = NOW.getTime();
  const clock = () => new Date(now);
  const repo = createMemoryRepo({ now: clock });
  const data = refData();
  await repo.syncSuppliers(data.suppliers, true);
  await repo.syncAccounts(data.accounts, true);
  await repo.syncTaxCodes(data.taxCodes, true);
  await repo.syncItems(data.items, true);
  await repo.syncClasses(data.classes, true);
  const staff = memoryStaff("Mary Office");
  const admin = memoryStaff("John Owner", { role: "admin" });
  repo._state.staff.push(staff, admin);
  const ctx: Ctx = {
    repo,
    now: clock,
    env: { BUSINESS_NAME: BUSINESS, BUSINESS_ABN: BUSINESS_ABN, ...env },
    newId: () => randomUUID(),
  };
  return { ctx, repo, store: memoryStore(), staff, admin, tick: (ms = 1000) => void (now += ms) };
}

export const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export const bytes = (text: string) => new TextEncoder().encode(text);

/** A reader with canned answers. `calls` holds what it was asked each time. */
export interface FakeReader {
  read(input: ReaderInput, ctx: ReaderContext): Promise<Extraction>;
  calls: Array<{ input: ReaderInput; ctx: ReaderContext }>;
}

export function fakeReader(answer: ExtractedInvoice[] | Error | ((call: number) => Promise<ExtractedInvoice[]> | ExtractedInvoice[])): FakeReader {
  const reader: FakeReader = {
    calls: [],
    async read(input, ctx) {
      reader.calls.push({ input, ctx });
      if (answer instanceof Error) throw answer;
      const invoices = typeof answer === "function" ? await answer(reader.calls.length) : answer;
      return { invoices, model: "claude-test" };
    },
  };
  return reader;
}

/** Hazeldene's invoice for $110.00: one taxable line of $100.00 plus $10.00 GST. Passes every check once read. */
export function hazeldene(over: Partial<ExtractedInvoice> = {}): ExtractedInvoice {
  return invoice({
    subtotal_ex_gst: 100,
    gst_total: 10,
    total_inc_gst: 110,
    lines: [exLine({ description: "Whole birds", quantity: 40, unit_price: 2.5, amount: 100, amount_includes_gst: false, gst_treatment: "taxable" })],
    ...over,
  });
}

/** Removing a document, done on the memory Repo's own state (the route does it on the database). */
export function memoryRows(repo: MemoryRepo): DocumentRows & { deleted: string[] } {
  const rows = {
    deleted: [] as string[],
    async countBills(documentId: string) {
      return [...repo._state.bills.values()].filter((b) => b.document_id === documentId).length;
    },
    async deleteRow(documentId: string) {
      repo._state.events = repo._state.events.filter((e) => !(e.document_id === documentId && e.bill_id === null));
      repo._state.documents.delete(documentId);
      rows.deleted.push(documentId);
    },
  };
  return rows;
}

/** Gives Hazeldene's a usual account, so a bill read from their invoice is fully coded. */
export async function codeHazeldene(repo: MemoryRepo, over: Parameters<MemoryRepo["saveSupplierSettings"]>[1] = {}): Promise<void> {
  await repo.saveSupplierSettings(SUP, { default_account_list_id: ACC_POULTRY, ...over });
}

export const FREIGHT = ACC_FREIGHT;
export const HAZELDENE_ABN = ABN_A;
