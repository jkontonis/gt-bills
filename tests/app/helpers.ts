/**
 * What the sending tests share: the real code on the in-memory Repo, talking over real HTTP to the mock of Reckon on
 * this machine, with the fake company file behind it. The clock is the test's own, so "six minutes later" and "the
 * waiting period has passed" are one line. Nothing here leaves this machine. Not a test file itself.
 */
import { randomUUID } from "node:crypto";
import type { Ctx } from "@/lib/app/ctx";
import { encryptSecret } from "@/lib/crypto";
import { approveBill, NotApprovable } from "@/lib/bills/service";
import { sendOnce } from "@/lib/reckon/client";
import { FakeCompanyFile, type FakeCompanyOptions, type FakeCompanySeedInput, type FakeTxn } from "@/lib/reckon/mock/company";
import { startMockReckon, type MockBehaviour, type MockCall, type MockReckon } from "@/lib/reckon/mock/server";
import { billAddRq, parseQbxml, serializeQbxml, vendorCreditAddRq } from "@/lib/reckon/qbxml";
import type { BillAddInput, QbxmlResponse } from "@/lib/reckon/qbxml";
import { createMemoryRepo, memoryStaff, type MemoryRepo } from "@/lib/repo/memory";
import type { BillWithLines, NewBill, NewBillLine, PostAttempt, Staff } from "@/lib/types";

/** The base64 of 32 bytes: a key for the tests only. */
export const TEST_SECRETS_KEY = Buffer.alloc(32, 7).toString("base64");

/** 1 pm on Monday 14 December 2026 in Melbourne. */
export const NOW = new Date("2026-12-14T02:00:00Z");
export const MINUTE = 60_000;

export const MALLEE = "Mallee Transport & Logistics";
export const IRONBARK = "Ironbark Packaging Supplies";
export const WATTLE = "Wattle Creek Growers";
export const FREIGHT_IN = "Freight:Inbound";
export const PACKAGING = "Cost of Goods Sold:Packaging";
export const LIVE_BIRDS = "Cost of Goods Sold:Live Birds";
/** An expense account with a default tax code (NCG): on its lines Reckon ignores the GST it is given. */
export const ELECTRICITY = "Utilities:Electricity";

/** One request on its way to the mock, as the hook sees it before it leaves. */
export interface Outgoing {
  url: string;
  method: string;
  /** For a POST to the API: the qbXML document inside it. */
  qbxml: string | null;
}

export interface World {
  ctx: Ctx;
  repo: MemoryRepo;
  mock: MockReckon;
  company: FakeCompanyFile;
  staff: Staff;
  admin: Staff;
  /** Moves the test's clock on. */
  advance(ms: number): void;
  /** Every qbXML document the company file was actually given, oldest first. */
  processed: string[];
  /** Called just before each HTTP request leaves for the mock; a test sets it to change the mock at an exact moment. */
  beforeSend: ((out: Outgoing) => void | Promise<void>) | null;
  /** Called while the company file is working on a document (after the request arrived, before the answer leaves). */
  whileProcessing: ((qbxml: string) => void | Promise<void>) | null;
  /** Called when an answer has come back from the mock, before the app sees it. A test can hold the answer here. */
  afterReceive: ((out: Outgoing) => void | Promise<void>) | null;
  /** Changes the company file's answer to a document before it is sent back (to make Reckon say something the fake never does). */
  rewriteAnswer: ((requestXml: string, answerXml: string) => string) | null;
  close(): Promise<void>;
}

export interface WorldOptions {
  seed?: FakeCompanySeedInput;
  company?: Partial<FakeCompanyOptions>;
  behaviour?: Partial<MockBehaviour>;
  /** Leave the app unconnected (no tokens, no company file details). */
  connected?: boolean;
  /** Leave the app's copy of Reckon's lists empty. */
  lists?: boolean;
  env?: Record<string, string | undefined>;
}

const open: World[] = [];

/** A fresh app, connected to a fresh mock of Reckon with the default company file behind it. */
export async function world(opts: WorldOptions = {}): Promise<World> {
  process.env.SECRETS_KEY = TEST_SECRETS_KEY;
  let now = NOW.getTime();
  const clock = () => new Date(now);
  const company = new FakeCompanyFile(opts.seed ?? {}, { now: clock, ...opts.company });
  const processed: string[] = [];

  const w = {
    company,
    processed,
    beforeSend: null,
    whileProcessing: null,
    afterReceive: null,
    rewriteAnswer: null,
    advance: (ms: number) => void (now += ms),
  } as unknown as World;

  // The mock refuses a company file after three errors in ten minutes, as Reckon does. Tests that want to see the
  // app's own behaviour through a run of refusals switch that off.
  const mock = await startMockReckon({
    process: async (qbxml) => {
      processed.push(qbxml);
      if (w.whileProcessing) await w.whileProcessing(qbxml);
      const answer = company.process(qbxml);
      return w.rewriteAnswer ? w.rewriteAnswer(qbxml, answer) : answer;
    },
    ...opts.behaviour,
  });

  const repo = createMemoryRepo({ now: clock });
  const staff = memoryStaff("Mary Office");
  const admin = memoryStaff("John Owner", { role: "admin" });
  repo._state.staff.push(staff, admin);

  const fetchImpl: typeof fetch = async (input, init) => {
    let qbxml: string | null = null;
    if (typeof init?.body === "string") {
      try {
        const body = JSON.parse(init.body) as { Operation?: unknown };
        if (typeof body.Operation === "string") qbxml = body.Operation;
      } catch {
        qbxml = null;
      }
    }
    const out: Outgoing = { url: String(input), method: (init?.method ?? "GET").toUpperCase(), qbxml };
    if (w.beforeSend) await w.beforeSend(out);
    const answer = await sendOnce(input, init);
    if (w.afterReceive) await w.afterReceive(out);
    return answer;
  };

  const ctx: Ctx = {
    repo,
    now: clock,
    env: {
      RECKON_API_BASE: mock.apiBase,
      RECKON_IDENTITY_BASE: mock.identityBase,
      RECKON_CLIENT_ID: mock.config.clientId,
      RECKON_CLIENT_SECRET: mock.config.clientSecret,
      RECKON_REDIRECT_URI: mock.config.redirectUri,
      RECKON_SUBSCRIPTION_KEY: mock.config.subscriptionKey,
      BUSINESS_NAME: "Demo Poultry Processors Pty Ltd",
      ...opts.env,
    },
    fetchImpl,
    newId: () => randomUUID(),
  };

  Object.assign(w, { ctx, repo, mock, staff, admin, close: () => mock.close() });
  if (opts.connected !== false) await connect(w);
  if (opts.lists !== false) await copyLists(w);
  open.push(w);
  return w;
}

/** Closes every world a test opened. Call from afterEach. */
export async function closeWorlds(): Promise<void> {
  while (open.length > 0) await open.pop()!.close();
}

/** Stores a sign-in and the company file details, as if an admin had connected and filled in Settings. */
export async function connect(w: World, over: Parameters<MemoryRepo["saveConnection"]>[0] = {}): Promise<{ accessToken: string; refreshToken: string }> {
  const tokens = w.mock.issueTokens();
  const now = w.ctx.now();
  await w.repo.saveConnection({
    access_token_enc: encryptSecret(tokens.accessToken),
    // by the test's clock: three hours from now, as Reckon's tokens last
    access_token_expires_at: new Date(now.getTime() + 180 * MINUTE).toISOString(),
    refresh_token_enc: encryptSecret(tokens.refreshToken!),
    refresh_token_obtained_at: now.toISOString(),
    file_path: w.mock.file.filePath,
    file_username: w.mock.file.username,
    file_password_enc: encryptSecret(w.mock.file.password),
    connected_by: w.admin.id,
    connected_at: now.toISOString(),
    ...over,
  });
  return { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken! };
}

const digits = (abn: string | null) => (abn ? abn.replace(/\D/g, "") : null);

/** Copies the company file's lists into the app, with Reckon's own ListIDs, without going through the sync. */
export async function copyLists(w: World): Promise<void> {
  const { company, repo } = w;
  const rate = (taxItem: string | null) => (taxItem ? (company.taxItems.find((t) => t.name === taxItem)?.ratePercent ?? null) : null);
  await repo.syncSuppliers(
    company.vendors.map((v) => ({ list_id: v.listId, name: v.name, company_name: v.companyName, abn: digits(v.abn), terms_name: v.termsName, is_active: v.isActive, time_modified: v.timeModified })),
    true,
  );
  await repo.syncAccounts(
    company.accounts.map((a) => ({ list_id: a.listId, full_name: a.fullName, account_type: a.accountType, account_number: a.accountNumber, tax_code: a.taxCode, description: a.desc, is_active: a.isActive })),
    true,
  );
  await repo.syncTaxCodes(
    company.taxCodes.map((c) => ({ list_id: c.listId, name: c.name, description: c.desc, is_taxable: c.isTaxable, purchase_rate_percent: rate(c.purchaseTaxItem), is_active: c.isActive })),
    true,
  );
  await repo.syncItems(
    company.items.map((i) => ({ list_id: i.listId, full_name: i.fullName, item_type: i.itemType, description: i.purchaseDesc, purchase_tax_code: i.purchaseTaxCode, is_active: i.isActive })),
    true,
  );
  await repo.syncClasses(company.classes.map((c) => ({ list_id: c.listId, full_name: c.fullName, is_active: c.isActive })), true);
}

export function vendorId(w: World, name: string): string {
  const found = w.company.vendors.find((v) => v.name === name);
  if (!found) throw new Error(`No supplier called ${name} in the fake company file.`);
  return found.listId;
}

export function accountId(w: World, fullName: string): string {
  const found = w.company.accounts.find((a) => a.fullName === fullName);
  if (!found) throw new Error(`No account called ${fullName} in the fake company file.`);
  return found.listId;
}

export function itemId(w: World, fullName: string): string {
  const found = w.company.items.find((i) => i.fullName === fullName);
  if (!found) throw new Error(`No item called ${fullName} in the fake company file.`);
  return found.listId;
}

let refCounter = 1000;
/** A Ref No. no other bill in this run has. */
export const nextRef = () => `INV-${++refCounter}`;

export function line(w: World, over: Partial<NewBillLine> = {}): NewBillLine {
  return {
    position: 0,
    description: "Inbound freight",
    quantity: null,
    unit_price: null,
    amount_ex_cents: 10000,
    gst_cents: 1000,
    tax_code: "NCG",
    target: "account",
    account_list_id: accountId(w, FREIGHT_IN),
    item_list_id: null,
    class_list_id: null,
    ...over,
  };
}

export type BillOver = Partial<NewBill> & { lines?: NewBillLine[]; supplier?: string };

/**
 * An approved bill, ready to send: from Mallee Transport, one line of $100.00 plus $10.00 GST, unless changed.
 * The totals are worked out from the lines unless given.
 */
export async function approvedBill(w: World, over: BillOver = {}): Promise<BillWithLines> {
  const { lines: givenLines, supplier, ...header } = over;
  const lines = givenLines ?? [line(w)];
  const subtotal = lines.reduce((a, l) => a + l.amount_ex_cents, 0);
  const gst = lines.reduce((a, l) => a + l.gst_cents, 0);
  const ref = header.ref_number ?? nextRef();
  const bill: NewBill = {
    document_id: null,
    doc_type: "bill",
    status: "approved",
    supplier_list_id: vendorId(w, supplier ?? MALLEE),
    supplier_name_printed: supplier ?? MALLEE,
    supplier_abn_printed: null,
    invoice_number: ref,
    ref_number: ref,
    invoice_date: "2026-12-03",
    due_date: header.doc_type === "credit" ? null : "2027-01-02",
    po_number: null,
    memo: null,
    subtotal_cents: subtotal,
    gst_cents: gst,
    total_cents: subtotal + gst,
    line_mode: "lines",
    page_from: 1,
    page_to: 1,
    extraction: null,
    reader_note: null,
    confidence: "high",
    bank_bsb_printed: null,
    bank_account_printed: null,
    acknowledged_warnings: [],
    approved_by: w.staff.id,
    approved_at: w.ctx.now().toISOString(),
    approved_version: 1, // approved as it stands: a new bill is at version 1
    posted_by: null,
    posted_at: null,
    reckon_txn_id: null,
    reckon_total_cents: null,
    post_error: null,
    discard_reason: null,
    created_by: w.staff.id,
    ...header,
  };
  return w.repo.createBill(bill, lines);
}

/** The bill as it stands now. */
/**
 * "Approve it again", as the review screen does it for a bill that came back: the bill is opened, every warning it
 * carries is ticked (each by its own key, as shown) except the kinds named, and Approve is pressed. Edits can be
 * sent with it. Answers with the bill, and with the kinds of warning or error that stopped it when it was not approved.
 */
export async function approveAgain(
  w: World,
  billId: string,
  opts: { leaveUnticked?: string[]; patch?: Partial<NewBill>; lines?: NewBillLine[]; by?: string } = {},
): Promise<{ bill: BillWithLines; stoppedBy: string[] }> {
  const by = opts.by ?? w.staff.id;
  const first = await approveBill(w.ctx, billId, { version: (await fresh(w, billId)).version, patch: opts.patch ?? {}, lines: opts.lines, acknowledged: [] }, by).catch((e: unknown) => e);
  if (!(first instanceof NotApprovable)) {
    if (first instanceof Error) throw first;
    return { bill: (first as { bill: BillWithLines }).bill, stoppedBy: [] };
  }
  const ticks = first.issues.filter((i) => i.level === "warning" && !(opts.leaveUnticked ?? []).includes(i.code)).map((i) => i.key ?? i.code);
  const second = await approveBill(w.ctx, billId, { version: (await fresh(w, billId)).version, patch: {}, acknowledged: ticks }, by).catch((e: unknown) => e);
  if (second instanceof NotApprovable) return { bill: await fresh(w, billId), stoppedBy: second.issues.filter((i) => !ticks.includes(i.key ?? i.code)).map((i) => i.code) };
  if (second instanceof Error) throw second;
  return { bill: (second as { bill: BillWithLines }).bill, stoppedBy: [] };
}

export async function fresh(w: World, billId: string): Promise<BillWithLines> {
  const bill = await w.repo.getBill(billId);
  if (!bill) throw new Error(`Bill ${billId} is gone.`);
  return bill;
}

/** The bill's attempts, oldest first. */
export async function attemptsOf(w: World, billId: string): Promise<PostAttempt[]> {
  return (await w.repo.listAttempts(billId)).slice().reverse();
}

/** The documents that actually reached the mock's API as a POST (whether or not they were processed). */
export function posts(w: World): MockCall[] {
  return w.mock.calls.filter((c) => c.method === "POST" && c.path.toLowerCase() === "/rah/v4");
}

/** How many of the documents the company file was given hold a request of this kind, e.g. "BillAddRq". */
export function processedWith(w: World, requestName: string): number {
  return w.processed.filter((xml) => xml.includes(`<${requestName}`)).length;
}

/** How many calls the mock's sign-in service has had to swap a refresh token. */
export function tokenCalls(w: World): number {
  return w.mock.calls.filter((c) => c.method === "POST" && c.path.toLowerCase() === "/connect/token").length;
}

/** Puts a bill straight into the company file, as if someone had typed it into Reckon. Returns the parsed answer. */
export function enterInReckon(w: World, input: Partial<BillAddInput> & { vendorName?: string; credit?: boolean } = {}): QbxmlResponse {
  const { vendorName, credit, ...rest } = input;
  const full: BillAddInput = {
    requestId: "typed-in",
    vendor: { fullName: vendorName ?? MALLEE },
    txnDate: "2026-11-20",
    refNumber: "INV-1",
    isTaxIncluded: false,
    expenseLines: [{ account: { fullName: FREIGHT_IN }, amount: 25000, taxCode: "NCG" }],
    itemLines: [],
    ...rest,
  };
  const xml = serializeQbxml([credit ? vendorCreditAddRq(full) : billAddRq(full)], { onError: "continueOnError" });
  const [rs] = parseQbxml(w.company.process(xml));
  if (!rs || rs.statusSeverity === "Error") throw new Error(`The fake company file refused the test's own bill: ${rs?.statusMessage}`);
  return rs;
}

/** The bill (or credit) in the company file with this Ref No. Throws unless there is exactly one. */
export function inReckon(w: World, refNumber: string, type: "Bill" | "VendorCredit" = "Bill"): FakeTxn {
  const list = type === "Bill" ? w.company.bills : w.company.vendorCredits;
  const found = list.filter((t) => t.refNumber === refNumber);
  if (found.length !== 1) throw new Error(`Expected one ${type} with Ref No. ${refNumber} in the fake company file, found ${found.length}.`);
  return found[0];
}

/** Everything the Reckon log holds, as one piece of text, for searching. */
export async function logText(w: World): Promise<string> {
  return JSON.stringify(await w.repo.listReckonLog(10_000));
}

/** A complete sentence for staff: it ends like one and carries no status code or stack trace. */
export function isStaffSentence(text: string | null | undefined): boolean {
  return typeof text === "string" && /^\S[\s\S]*[.!?"]$/.test(text.trim()) && !/\b(HTTP|status) ?\d{3}\b|\bat .+:\d+:\d+/.test(text);
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
