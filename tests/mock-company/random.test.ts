/**
 * Randomised round trips: random valid bills and supplier credits go through the builders, the serialiser, the fake
 * company file and the response parser, and what comes back is checked to the cent against figures worked out here
 * with nothing but whole-number arithmetic. The generator is seeded, so a failure can be run again exactly.
 */
import { describe, expect, it } from "vitest";
import { DEFAULT_SEED, type FakeCompanyFile, type FakeCompanySeedInput } from "@/lib/reckon/mock/company";
import { billAddRq, billQueryRq, toPayableTxns, vendorCreditAddRq, vendorCreditQueryRq } from "@/lib/reckon/qbxml";
import type { BillAddInput, ExpenseLineInput, ItemLineInput, OnError, PayableTxnRet, Ref, VendorCreditAddInput, XmlNode } from "@/lib/reckon/qbxml";
import { newCompany, send } from "./helpers";

// ---------------------------------------------------------------------------------------------------------------------
// A small seeded generator (mulberry32): the same seed always gives the same cases
// ---------------------------------------------------------------------------------------------------------------------
class Rng {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  /** A number from 0 up to, but not including, 1. */
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** A whole number from min to max, both included. */
  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }

  pick<T>(list: readonly T[]): T {
    return list[this.int(0, list.length - 1)];
  }

  chance(probability: number): boolean {
    return this.next() < probability;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// What the books should say, worked out independently of the fake
// ---------------------------------------------------------------------------------------------------------------------
/** The GST rate each tax code of the default company puts on a purchase; null for a code that is for sales only. */
const PURCHASE_RATE: Record<string, number | null> = { GST: 10, FRE: 0, EXP: null, NCG: 10, NCF: 0, CAG: 10, INP: 0 };

/** a / b to the nearest whole number, halves away from zero, without leaving whole numbers. */
function roundDivide(a: number, b: number): number {
  const twice = 2 * Math.abs(a) + b;
  const quotient = (twice - (twice % (2 * b))) / (2 * b);
  return a < 0 && quotient !== 0 ? 0 - quotient : quotient;
}

/** GST on an amount: added on top of a net amount, or found inside a gross one. */
function gst(amount: number, ratePercent: number, gross: boolean): number {
  return gross ? roundDivide(amount * ratePercent, 100 + ratePercent) : roundDivide(amount * ratePercent, 100);
}

function addDays(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

interface ExpectedLine {
  kind: "expense" | "item";
  name: string; // the account or item
  amount: number;
  tax: number;
  taxCode: string | null;
  className: string | null;
  desc: string | null;
  quantity: number | null;
}

interface Expected {
  type: "Bill" | "VendorCredit";
  vendor: string;
  txnDate: string;
  dueDate: string | null;
  refNumber: string;
  memo: string | null;
  gross: boolean;
  lines: ExpectedLine[];
  taxTotal: number;
  total: number;
}

interface Case {
  request: XmlNode;
  requestId: string;
  expected: Expected;
}

// ---------------------------------------------------------------------------------------------------------------------
// The company the cases are drawn from: the default one, plus two suppliers that carry a default tax code
// ---------------------------------------------------------------------------------------------------------------------
const SEED: FakeCompanySeedInput = {
  vendors: [...DEFAULT_SEED.vendors, { name: "Default NCF Supplier", defaultTaxCode: "NCF" }, { name: "Default NCG Supplier", defaultTaxCode: "NCG" }],
};

const VENDORS = (SEED.vendors ?? []).filter((v) => v.isActive !== false).map((v) => ({ name: v.name, defaultTaxCode: v.defaultTaxCode ?? null }));
const ACCOUNTS = DEFAULT_SEED.accounts
  .filter((a) => a.isActive !== false && a.accountType !== "AccountsPayable" && a.accountType !== "AccountsReceivable")
  .map((a) => ({ name: a.fullName, defaultTaxCode: a.taxCode ?? null }));
const ITEMS = DEFAULT_SEED.items.filter((i) => i.isActive !== false).map((i) => ({ name: i.fullName, defaultTaxCode: i.purchaseTaxCode ?? null, purchaseDesc: i.purchaseDesc ?? null }));
const CLASSES = DEFAULT_SEED.classes.filter((c) => c.isActive !== false).map((c) => c.fullName);

// weighted towards what a poultry processor's bills really carry: mostly GST, a fair share GST-free
const LINE_CODES = ["NCG", "NCG", "NCG", "NCG", "NCF", "NCF", "CAG", "INP", "GST", "FRE"] as const;
const AWKWARD = [
  "Tom & Jerry's",
  'the "good" trays',
  "<urgent>",
  "5 > 3 & 2 < 4",
  "café crème brûlée",
  "20 kg — chilled",
  "½ pallet",
  "it's 100% & then some",
  "]]> not CDATA",
  "&amp; already escaped",
  "鶏肉 20kg",
  "𠮷野家", // a character outside the basic plane: two UTF-16 units, one XML character
  "line one\nline two",
  "tab\tseparated",
  "naïve façade £5 €6",
] as const;
const QUANTITIES = [1, 2, 12, 2.5, 0.125, 1000, 37.75] as const;

function randomAmount(rng: Rng): number {
  const roll = rng.next();
  let amount: number;
  if (roll < 0.05) amount = 0;
  else if (roll < 0.25) amount = rng.int(1, 999);
  else if (roll < 0.35) amount = rng.int(1, 50000) * 10 + 5; // ends in 5: exactly half a cent of GST on a net amount
  else if (roll < 0.8) amount = rng.int(1000, 500000);
  else if (roll < 0.95) amount = rng.int(500000, 50_000_000);
  else amount = rng.int(50_000_000, 9_999_999_999); // up to $99,999,999.99
  return rng.chance(0.12) ? 0 - amount : amount;
}

function listIds(company: FakeCompanyFile): { vendor: Map<string, string>; account: Map<string, string>; item: Map<string, string>; cls: Map<string, string> } {
  return {
    vendor: new Map(company.vendors.map((v) => [v.name, v.listId])),
    account: new Map(company.accounts.map((a) => [a.fullName, a.listId])),
    item: new Map(company.items.map((i) => [i.fullName, i.listId])),
    cls: new Map(company.classes.map((c) => [c.fullName, c.listId])),
  };
}

/**
 * One random valid bill or supplier credit, with what Reckon should record for it.
 * `knownIssue` says whether the company file ignores a sent TaxAmount where the supplier or the expense account has a
 * default tax code.
 */
function randomCase(rng: Rng, index: number, ids: ReturnType<typeof listIds>, knownIssue: boolean): Case {
  const type: "Bill" | "VendorCredit" = rng.chance(0.75) ? "Bill" : "VendorCredit";
  const vendor = rng.pick(VENDORS);
  const isTaxIncluded = rng.pick([false, false, true, true, undefined]);
  const gross = isTaxIncluded === true;
  // by Reckon's ID or by name, as the app may do either
  const refTo = (name: string, map: Map<string, string>): Ref => (rng.chance(0.3) ? { listId: map.get(name) as string } : { fullName: name });

  const expenseCount = rng.int(0, 5);
  const itemCount = expenseCount === 0 ? rng.int(1, 3) : rng.int(0, 3);
  const drafts: Array<{ kind: "expense" | "item"; name: string; listDefault: string | null; purchaseDesc: string | null; amount: number; taxAmount?: number; taxCode?: string; className?: string; text?: string; quantity?: number }> = [];
  for (let n = 0; n < expenseCount + itemCount; n++) {
    const kind = n < expenseCount ? "expense" : "item";
    const target = kind === "expense" ? { ...rng.pick(ACCOUNTS), purchaseDesc: null } : rng.pick(ITEMS);
    const draft: (typeof drafts)[number] = { kind, name: target.name, listDefault: target.defaultTaxCode, purchaseDesc: target.purchaseDesc, amount: randomAmount(rng) };
    const codeRoll = rng.next();
    if (codeRoll < 0.55) draft.taxCode = rng.pick(LINE_CODES);
    else if (codeRoll < 0.6) draft.taxCode = "EXP";
    if (rng.chance(0.35)) {
      const code = draft.taxCode ?? vendor.defaultTaxCode ?? draft.listDefault;
      const rate = code === null ? null : PURCHASE_RATE[code];
      if (rate === null) {
        // nowhere for GST to go: mostly none is sent, now and then some is, and it must be ignored
        draft.taxAmount = rng.chance(0.3) ? rng.int(1, 500) : 0;
      } else if (rate === 0) {
        draft.taxAmount = 0;
      } else {
        // the supplier's own figure: usually what the rate gives, sometimes a cent or two off, sometimes none at all
        const worked = gst(draft.amount, rate, gross);
        draft.taxAmount = rng.pick([worked, worked, worked, worked + 1, worked - 1, worked + 2, worked - 2, 0]);
      }
    }
    if (rng.chance(0.3)) draft.className = rng.pick(CLASSES);
    if (rng.chance(0.6)) draft.text = `${rng.pick(AWKWARD)} (${index}.${n})`;
    if (kind === "item" && rng.chance(0.7)) draft.quantity = rng.pick(QUANTITIES);
    drafts.push(draft);
  }

  const work = (): { lines: ExpectedLine[]; taxTotal: number; total: number } => {
    const lines: ExpectedLine[] = drafts.map((d) => {
      const code = d.taxCode ?? vendor.defaultTaxCode ?? d.listDefault;
      const rate = code === null ? null : PURCHASE_RATE[code];
      const pinned = knownIssue && (vendor.defaultTaxCode !== null || (d.kind === "expense" && d.listDefault !== null));
      let tax = 0;
      if (rate !== null) tax = d.taxAmount !== undefined && !pinned ? d.taxAmount : gst(d.amount, rate, gross);
      return { kind: d.kind, name: d.name, amount: d.amount, tax, taxCode: code, className: d.className ?? null, desc: d.text ?? d.purchaseDesc, quantity: d.quantity ?? null };
    });
    const taxTotal = lines.reduce((sum, l) => sum + l.tax, 0);
    const amounts = lines.reduce((sum, l) => sum + l.amount, 0);
    return { lines, taxTotal, total: gross ? amounts : amounts + taxTotal };
  };
  let worked = work();
  if (worked.total < 0) {
    // Reckon will not save a transaction below zero; turn it over (rounding is symmetrical, so the total just changes sign)
    for (const d of drafts) {
      d.amount = 0 - d.amount;
      if (d.taxAmount !== undefined) d.taxAmount = 0 - d.taxAmount;
    }
    worked = work();
  }

  const txnDate = addDays("2025-07-01", rng.int(0, 364));
  const sentDueDate = type === "Bill" && rng.chance(0.5) ? addDays(txnDate, rng.pick([0, 7, 14, 30])) : undefined;
  const refNumber = `${rng.pick(["INV-", "T/", "A&B ", "№", "CN<", "#", ""])}${10000 + index}`;
  const memo = rng.chance(0.6) ? `${rng.pick(AWKWARD)} / ${index}` : undefined;
  const requestId = `${type === "Bill" ? "b" : "c"}-${index}`;

  const expenseLines: ExpenseLineInput[] = [];
  const itemLines: ItemLineInput[] = [];
  for (const d of drafts) {
    const shared = {
      amount: d.amount,
      ...(d.taxAmount !== undefined ? { taxAmount: d.taxAmount } : {}),
      ...(d.taxCode !== undefined ? { taxCode: d.taxCode } : {}),
      ...(d.className !== undefined ? { class: refTo(d.className, ids.cls) } : {}),
    };
    if (d.kind === "expense") expenseLines.push({ account: refTo(d.name, ids.account), ...shared, ...(d.text !== undefined ? { memo: d.text } : {}) });
    else itemLines.push({ item: refTo(d.name, ids.item), ...shared, ...(d.text !== undefined ? { desc: d.text } : {}), ...(d.quantity !== undefined ? { quantity: d.quantity } : {}) });
  }
  const common = { requestId, vendor: refTo(vendor.name, ids.vendor), txnDate, refNumber, ...(memo !== undefined ? { memo } : {}), ...(isTaxIncluded !== undefined ? { isTaxIncluded } : {}), expenseLines, itemLines };
  const request =
    type === "Bill" ? billAddRq({ ...common, ...(sentDueDate !== undefined ? { dueDate: sentDueDate } : {}) } satisfies BillAddInput) : vendorCreditAddRq(common satisfies VendorCreditAddInput);

  return {
    request,
    requestId,
    expected: {
      type,
      vendor: vendor.name,
      txnDate,
      // with no due date on the bill, the company's "bills are due 10 days after receipt" applies; a credit has none
      dueDate: type === "Bill" ? (sentDueDate ?? addDays(txnDate, 10)) : null,
      refNumber,
      memo: memo ?? null,
      gross,
      ...worked,
    },
  };
}

/** Sends the cases in batches of mixed size, as the app might, and pairs each with what came back. */
function sendAll(company: FakeCompanyFile, cases: Case[], rng: Rng): Array<{ case: Case; ret: PayableTxnRet }> {
  const out: Array<{ case: Case; ret: PayableTxnRet }> = [];
  let at = 0;
  while (at < cases.length) {
    const batch = cases.slice(at, at + rng.int(1, 9));
    const onError: OnError = rng.chance(0.5) ? "stopOnError" : "continueOnError";
    const responses = send(company, batch.map((c) => c.request), onError);
    expect(responses).toHaveLength(batch.length);
    batch.forEach((c, i) => {
      const rs = responses[i];
      const where = `case ${c.requestId}: ${rs.statusMessage ?? ""}`;
      expect(rs.requestId, where).toBe(c.requestId);
      expect(rs.name, where).toBe(`${c.expected.type}AddRs`);
      expect(rs.statusCode, where).toBe(0);
      expect(rs.statusSeverity, where).toBe("Info");
      const rets = toPayableTxns(rs);
      expect(rets, where).toHaveLength(1);
      out.push({ case: c, ret: rets[0] });
    });
    at += batch.length;
  }
  return out;
}

function checkAgainstExpected(ret: PayableTxnRet, expected: Expected, ids: ReturnType<typeof listIds>, where: string): void {
  expect(ret.type, where).toBe(expected.type);
  expect(ret.vendor, where).toEqual({ listId: ids.vendor.get(expected.vendor), fullName: expected.vendor });
  expect(ret.apAccount?.fullName, where).toBe("Accounts Payable");
  expect(ret.txnDate, where).toBe(expected.txnDate);
  expect(ret.dueDate, where).toBe(expected.dueDate);
  expect(ret.refNumber, where).toBe(expected.refNumber);
  expect(ret.memo, where).toBe(expected.memo);
  expect(ret.isTaxIncluded, where).toBe(expected.gross);
  expect(ret.isPaid, where).toBe(expected.type === "Bill" ? false : null);
  expect(ret.total, where).toBe(expected.total);

  expect(ret.lines, where).toHaveLength(expected.lines.length);
  expected.lines.forEach((line, i) => {
    const got = ret.lines[i];
    const at = `${where}, line ${i + 1}`;
    expect(got.kind, at).toBe(line.kind);
    if (line.kind === "expense") {
      expect(got.account, at).toEqual({ listId: ids.account.get(line.name), fullName: line.name });
      expect(got.item, at).toBeNull();
    } else {
      expect(got.item, at).toEqual({ listId: ids.item.get(line.name), fullName: line.name });
      expect(got.account, at).toBeNull();
    }
    expect(got.amount, at).toBe(line.amount);
    expect(got.taxCode, at).toBe(line.taxCode);
    // a line with no tax code has no TaxAmount at all; a line with one always says how much, even 0.00
    expect(got.taxAmount, at).toBe(line.taxCode === null ? null : line.tax);
    expect(got.class, at).toEqual(line.className === null ? null : { listId: ids.cls.get(line.className), fullName: line.className });
    expect(got.desc, at).toBe(line.desc);
    expect(got.quantity, at).toBe(line.quantity);
  });

  // and the answer adds up on its own terms, to the cent
  const amounts = ret.lines.reduce((sum, l) => sum + (l.amount ?? 0), 0);
  const tax = ret.lines.reduce((sum, l) => sum + (l.taxAmount ?? 0), 0);
  expect(ret.total, where).toBe(expected.gross ? amounts : amounts + tax);
}

function generate(seedNumber: number, count: number, knownIssue: boolean): { company: FakeCompanyFile; ids: ReturnType<typeof listIds>; results: Array<{ case: Case; ret: PayableTxnRet }>; rng: Rng } {
  const rng = new Rng(seedNumber);
  const company = newCompany(SEED, { ignoreTaxAmountWhenDefaultTaxCode: knownIssue });
  const ids = listIds(company);
  const cases = Array.from({ length: count }, (_, i) => randomCase(rng, i, ids, knownIssue));
  return { company, ids, results: sendAll(company, cases, rng), rng };
}

describe("random valid bills and credits through the fake company file", () => {
  it("the tax code table here covers every code of the default company", () => {
    expect(Object.keys(PURCHASE_RATE).sort()).toEqual(DEFAULT_SEED.taxCodes.map((c) => c.name).sort());
  });

  it("the whole-number rounding used for the expected figures rounds halves away from zero", () => {
    expect([gst(5, 10, false), gst(15, 10, false), gst(4, 10, false), gst(14, 10, false), gst(-5, 10, false), gst(-15, 10, false), gst(-4, 10, false)]).toEqual([1, 2, 0, 1, -1, -2, 0]);
    expect([gst(1100, 10, true), gst(11, 10, true), gst(5, 10, true), gst(6, 10, true), gst(-6, 10, true), gst(-5, 10, true), gst(110000, 0, true)]).toEqual([100, 1, 0, 1, -1, 0, 0]);
    expect(gst(9_999_999_999, 10, false)).toBe(1_000_000_000);
    expect(gst(9_999_999_999, 10, true)).toBe(909_090_909);
  });

  it("400 random transactions come back with every line and every total right to the cent", () => {
    const { company, ids, results } = generate(20260701, 400, false);
    expect(results).toHaveLength(400);
    for (const { case: c, ret } of results) checkAgainstExpected(ret, c.expected, ids, `case ${c.requestId}`);

    // the run really did cover the ground it is meant to
    const all = results.map((r) => r.case.expected);
    const lines = all.flatMap((e) => e.lines);
    expect(all.filter((e) => e.type === "Bill").length).toBeGreaterThan(200);
    expect(all.filter((e) => e.type === "VendorCredit").length).toBeGreaterThan(50);
    expect(all.filter((e) => e.gross).length).toBeGreaterThan(100);
    expect(all.filter((e) => !e.gross).length).toBeGreaterThan(100);
    expect(lines.length).toBeGreaterThan(1000);
    expect(lines.filter((l) => l.kind === "item").length).toBeGreaterThan(200);
    expect(lines.filter((l) => l.amount < 0).length).toBeGreaterThan(50);
    expect(lines.filter((l) => l.tax !== 0).length).toBeGreaterThan(300);
    expect(lines.filter((l) => l.taxCode === null).length).toBeGreaterThan(50);
    expect(lines.filter((l) => l.taxCode === "EXP").length).toBeGreaterThan(10);
    expect(lines.filter((l) => l.taxCode !== null && PURCHASE_RATE[l.taxCode] === 0).length).toBeGreaterThan(100);
    expect(lines.filter((l) => l.className !== null).length).toBeGreaterThan(100);
    expect(lines.filter((l) => l.amount % 10 === 5).length).toBeGreaterThan(50);
    expect(all.filter((e) => e.total === 0).length + all.filter((e) => e.total > 0).length).toBe(400);

    // what the fake keeps agrees with what it answered
    const kept = [...company.bills, ...company.vendorCredits];
    expect(kept).toHaveLength(400);
    const byId = new Map(kept.map((t) => [t.txnId, t]));
    expect(byId.size).toBe(400); // every TxnID is different
    for (const { case: c, ret } of results) {
      const record = byId.get(ret.txnId);
      expect(record, c.requestId).toBeDefined();
      if (!record) continue;
      expect(record.type).toBe(c.expected.type);
      expect(record.total, c.requestId).toBe(c.expected.total);
      expect(record.taxTotal, c.requestId).toBe(c.expected.taxTotal);
      expect(record.subtotal + record.taxTotal, c.requestId).toBe(record.total);
      expect(record.lines.map((l) => l.tax), c.requestId).toEqual(c.expected.lines.map((l) => l.tax));
      expect(record.lines.map((l) => l.net), c.requestId).toEqual(c.expected.lines.map((l) => (c.expected.gross ? l.amount - l.tax : l.amount)));
    }
    // every line ID in the company file is different from every other, and from every TxnID
    const lineIds = kept.flatMap((t) => t.lines.map((l) => l.txnLineId));
    expect(new Set([...lineIds, ...byId.keys()]).size).toBe(lineIds.length + 400);
  });

  it("a different seed, and the same answers twice from the same seed", () => {
    const first = generate(7, 150, false);
    for (const { case: c, ret } of first.results) checkAgainstExpected(ret, c.expected, first.ids, `case ${c.requestId}`);
    const second = generate(7, 150, false);
    expect(second.results.map((r) => r.ret)).toEqual(first.results.map((r) => r.ret));
    expect(second.results.map((r) => r.case.expected)).toEqual(first.results.map((r) => r.case.expected));
  });

  it("with Reckon's known issue switched on, a sent TaxAmount is ignored exactly where a default tax code applies", () => {
    const { ids, results } = generate(424242, 250, true);
    for (const { case: c, ret } of results) checkAgainstExpected(ret, c.expected, ids, `case ${c.requestId}`);
    // the same cases against a company file without the issue give different GST somewhere, so the option matters here
    const plain = generate(424242, 250, false);
    const differing = results.filter((r, i) => r.case.expected.taxTotal !== plain.results[i].case.expected.taxTotal);
    expect(differing.length).toBeGreaterThan(5);
    for (const { case: c, ret } of plain.results) checkAgainstExpected(ret, c.expected, plain.ids, `case ${c.requestId}`);
  });

  it("everything added can be found again, by ID, by supplier, by date, by number and in order", () => {
    const { company, ids, results, rng } = generate(99, 220, false);
    const bills = results.filter((r) => r.case.expected.type === "Bill");
    const credits = results.filter((r) => r.case.expected.type === "VendorCredit");

    // by TxnID, with lines: exactly what the add answered
    for (let at = 0; at < results.length; at += 40) {
      const slice = results.slice(at, at + 40);
      const responses = send(
        company,
        slice.map((r, i) => (r.case.expected.type === "Bill" ? billQueryRq : vendorCreditQueryRq)({ requestId: `q-${at + i}`, txnId: r.ret.txnId, includeLineItems: true })),
      );
      slice.forEach((r, i) => {
        expect(responses[i].statusCode, r.case.requestId).toBe(0);
        expect(toPayableTxns(responses[i]), r.case.requestId).toEqual([r.ret]);
      });
    }

    // everything, without lines: same transactions in the order they were added, same totals
    const [allBills, allCredits] = send(company, [billQueryRq({ requestId: "all-b" }), vendorCreditQueryRq({ requestId: "all-c" })]);
    expect(toPayableTxns(allBills).map((t) => [t.txnId, t.total, t.lines.length])).toEqual(bills.map((r) => [r.ret.txnId, r.case.expected.total, 0]));
    expect(toPayableTxns(allCredits).map((t) => [t.txnId, t.total, t.lines.length])).toEqual(credits.map((r) => [r.ret.txnId, r.case.expected.total, 0]));
    const sum = (list: number[]): number => list.reduce((a, b) => a + b, 0);
    expect(sum(toPayableTxns(allBills).map((t) => t.total))).toBe(sum(bills.map((r) => r.case.expected.total)));

    // by supplier
    const supplierResponses = send(
      company,
      VENDORS.map((v, i) => billQueryRq({ requestId: `v-${i}`, vendor: i % 2 === 0 ? { fullName: v.name } : { listId: ids.vendor.get(v.name) as string } })),
    );
    VENDORS.forEach((v, i) => {
      const want = bills.filter((r) => r.case.expected.vendor === v.name).map((r) => r.ret.txnId);
      expect(toPayableTxns(supplierResponses[i]).map((t) => t.txnId), v.name).toEqual(want);
      expect(supplierResponses[i].statusCode, v.name).toBe(want.length === 0 ? 1 : 0);
    });

    // by date range, alone and together with a supplier and a cap on how many
    for (let n = 0; n < 25; n++) {
      const from = addDays("2025-07-01", rng.int(-10, 370));
      const to = addDays(from, rng.int(0, 120));
      const vendor = rng.chance(0.4) ? rng.pick(VENDORS).name : undefined;
      const maxReturned = rng.chance(0.4) ? rng.int(1, 12) : undefined;
      const [rs] = send(company, [billQueryRq({ requestId: `d-${n}`, txnDateFrom: from, txnDateTo: to, ...(vendor ? { vendor: { fullName: vendor } } : {}), ...(maxReturned ? { maxReturned } : {}) })]);
      const matching = bills.filter((r) => r.case.expected.txnDate >= from && r.case.expected.txnDate <= to && (vendor === undefined || r.case.expected.vendor === vendor)).map((r) => r.ret.txnId);
      const want = maxReturned === undefined ? matching : matching.slice(0, maxReturned);
      expect(toPayableTxns(rs).map((t) => t.txnId), `${from}..${to} ${vendor ?? ""} max ${maxReturned ?? "-"}`).toEqual(want);
    }

    // by reference number, awkward characters and all
    for (let n = 0; n < 25; n++) {
      const chosen = rng.pick(results);
      const query = chosen.case.expected.type === "Bill" ? billQueryRq : vendorCreditQueryRq;
      const [rs] = send(company, [query({ requestId: `r-${n}`, refNumber: chosen.case.expected.refNumber })]);
      expect(toPayableTxns(rs).map((t) => t.txnId), chosen.case.expected.refNumber).toEqual([chosen.ret.txnId]);
    }
  });
});

describe("random documents with failures in them", () => {
  it("stopOnError saves what came before the first failure and nothing after; continueOnError saves every good one", () => {
    const rng = new Rng(31337);
    for (let round = 0; round < 80; round++) {
      const company = newCompany(SEED);
      const ids = listIds(company);
      const size = rng.int(1, 10);
      const good: boolean[] = [];
      const requests: XmlNode[] = [];
      for (let i = 0; i < size; i++) {
        const isGood = rng.chance(0.7);
        good.push(isGood);
        const c = randomCase(rng, round * 100 + i, ids, false);
        if (isGood) {
          requests.push(c.request);
        } else {
          // a bill Reckon must refuse: one of three ordinary mistakes
          const mistake = rng.int(0, 2);
          const broken: BillAddInput = {
            requestId: c.requestId,
            vendor: mistake === 0 ? { fullName: "No Such Supplier Pty Ltd" } : { fullName: "Quoll Stationery" },
            txnDate: "2026-01-15",
            refNumber: `BAD-${i}`,
            isTaxIncluded: false,
            expenseLines: [{ account: { fullName: mistake === 1 ? "No Such Account" : "Office Supplies" }, amount: 1000, taxCode: mistake === 2 ? "ZZZ" : "NCG" }],
            itemLines: [],
          };
          requests.push(billAddRq(broken));
        }
      }
      const onError: OnError = round % 2 === 0 ? "stopOnError" : "continueOnError";
      const responses = send(company, requests, onError);
      expect(responses).toHaveLength(size);
      const firstBad = good.indexOf(false);
      const where = `round ${round} (${onError}; ${good.map((g) => (g ? "ok" : "bad")).join(",")})`;
      responses.forEach((rs, i) => {
        if (onError === "stopOnError" && firstBad >= 0 && i > firstBad) {
          expect([rs.statusCode, rs.statusSeverity, rs.rets.length], `${where} request ${i + 1}`).toEqual([3231, "Error", 0]);
        } else if (good[i]) {
          expect([rs.statusCode, rs.statusSeverity, rs.rets.length], `${where} request ${i + 1}: ${rs.statusMessage ?? ""}`).toEqual([0, "Info", 1]);
        } else {
          expect([rs.statusCode, rs.statusSeverity, rs.rets.length], `${where} request ${i + 1}`).toEqual([3140, "Error", 0]);
        }
      });
      const savedWanted = onError === "stopOnError" && firstBad >= 0 ? good.slice(0, firstBad).length : good.filter(Boolean).length;
      expect(company.bills.length + company.vendorCredits.length, where).toBe(savedWanted);
    }
  });
});
