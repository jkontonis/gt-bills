import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_SEED, type FakeCompanyFile } from "@/lib/reckon/mock/company";
import {
  accountQueryRq,
  billAddRq,
  billQueryRq,
  classQueryRq,
  companyQueryRq,
  itemQueryRq,
  itemSalesTaxQueryRq,
  preferencesQueryRq,
  salesTaxCodeQueryRq,
  toAccounts,
  toClasses,
  toCompany,
  toItemSalesTaxes,
  toItems,
  toPayableTxns,
  toSalesTaxCodes,
  toTaxPreferences,
  toVendors,
  vendorAddRq,
  vendorCreditAddRq,
  vendorCreditQueryRq,
  vendorQueryRq,
} from "@/lib/reckon/qbxml";
import type { QbxmlResponse } from "@/lib/reckon/qbxml";
import { bill, credit, newCompany, send, sendRaw, vendorId } from "./helpers";

const NO_MATCH = { statusCode: 1, statusSeverity: "Info", statusMessage: "A query request did not find a matching object in QuickBooks", rets: [] };
/** A lookup by ID or name for something that is not there: the desktop SDK's warning (assumed), and no Ret. */
const NOT_FOUND = { statusCode: 500, statusSeverity: "Warn", rets: [] };

describe("BillQuery and VendorCreditQuery", () => {
  let company: FakeCompanyFile;
  let ids: Record<string, string>;

  // five bills and two credits across three suppliers and three months
  beforeEach(() => {
    company = newCompany();
    const responses = send(company, [
      billAddRq(bill({ requestId: "m1", vendor: { fullName: "Mallee Transport & Logistics" }, txnDate: "2026-05-15", refNumber: "MT-100" })),
      billAddRq(bill({ requestId: "m2", vendor: { fullName: "Mallee Transport & Logistics" }, txnDate: "2026-06-01", refNumber: "MT-101" })),
      billAddRq(bill({ requestId: "m3", vendor: { fullName: "Mallee Transport & Logistics" }, txnDate: "2026-06-30", refNumber: "MT-102" })),
      billAddRq(bill({ requestId: "w1", vendor: { fullName: "Wattle Creek Growers" }, txnDate: "2026-06-15", refNumber: "7001" })),
      billAddRq(bill({ requestId: "q1", vendor: { fullName: "Quoll Stationery" }, txnDate: "2026-07-01", refNumber: "MT-101" })), // same number, other supplier
      vendorCreditAddRq(credit({ requestId: "c1", vendor: { fullName: "Mallee Transport & Logistics" }, txnDate: "2026-06-10", refNumber: "CN-1" })),
      vendorCreditAddRq(credit({ requestId: "c2", vendor: { fullName: "Wattle Creek Growers" }, txnDate: "2026-07-02", refNumber: "CN-2" })),
    ]);
    ids = {};
    for (const rs of responses) ids[rs.requestId as string] = toPayableTxns(rs)[0].txnId;
  });

  const refs = (rs: QbxmlResponse): Array<string | null> => toPayableTxns(rs).map((t) => t.refNumber);

  it("returns everything, oldest first, for a query with no filter", () => {
    const [bills, credits] = send(company, [billQueryRq({ requestId: "b" }), vendorCreditQueryRq({ requestId: "c" })]);
    expect(bills).toMatchObject({ name: "BillQueryRs", requestId: "b", statusCode: 0, statusSeverity: "Info", statusMessage: "Status OK" });
    expect(refs(bills)).toEqual(["MT-100", "MT-101", "MT-102", "7001", "MT-101"]);
    expect(credits.name).toBe("VendorCreditQueryRs");
    expect(refs(credits)).toEqual(["CN-1", "CN-2"]);
  });

  it("finds one transaction by TxnID", () => {
    const [found, missing, wrongKind] = send(company, [
      billQueryRq({ requestId: "1", txnId: ids.w1 }),
      billQueryRq({ requestId: "2", txnId: "FFFF-1700000000" }),
      billQueryRq({ requestId: "3", txnId: ids.c1 }), // a credit's ID is not a bill
    ]);
    expect(found).toMatchObject({ statusCode: 0, statusSeverity: "Info" });
    expect(toPayableTxns(found).map((t) => [t.txnId, t.refNumber])).toEqual([[ids.w1, "7001"]]);
    expect(missing).toMatchObject({ requestId: "2", ...NOT_FOUND });
    expect(wrongKind).toMatchObject({ requestId: "3", ...NOT_FOUND });
    expect(refs(send(company, [vendorCreditQueryRq({ requestId: "4", txnId: ids.c1 })])[0])).toEqual(["CN-1"]);
  });

  // This used to need asking for; a test that did not ask saw status 1 and never met the warning the SDK is known for.
  it("answers a TxnID that is not there the way the desktop SDK is believed to, by default: a warning, status 500", () => {
    expect(company.options.warnOnMissingId).toBe(true);
    const [rs] = send(company, [billQueryRq({ requestId: "1", txnId: "FFFF-1700000000" })]);
    expect(rs).toMatchObject({ statusCode: 500, statusSeverity: "Warn", rets: [] });
    expect(rs.statusMessage).toContain('"FFFF-1700000000"');
    // what a caller can rely on either way is that nothing came back
    expect(toPayableTxns(rs)).toEqual([]);
  });

  it("returns the ones that are there along with the warning when several TxnIDs are asked for", () => {
    const [rs] = sendRaw(company, `<BillQueryRq requestID="1"><TxnID>${ids.m1}</TxnID><TxnID>FFFF-1700000000</TxnID><TxnID>${ids.w1}</TxnID></BillQueryRq>`);
    expect(rs).toMatchObject({ statusCode: 500, statusSeverity: "Warn" });
    expect(refs(rs)).toEqual(["MT-100", "7001"]);
  });

  it("can answer status 1 instead, when the warning is switched off", () => {
    company.options.warnOnMissingId = false;
    const [missing, wrongKind, some] = sendRaw(
      company,
      '<BillQueryRq requestID="1"><TxnID>FFFF-1700000000</TxnID></BillQueryRq>' +
        `<BillQueryRq requestID="2"><TxnID>${ids.c1}</TxnID></BillQueryRq>` +
        `<BillQueryRq requestID="3"><TxnID>${ids.m1}</TxnID><TxnID>FFFF-1700000000</TxnID></BillQueryRq>`,
    );
    expect(missing).toMatchObject({ requestId: "1", ...NO_MATCH });
    expect(wrongKind).toMatchObject({ requestId: "2", ...NO_MATCH });
    expect(some).toMatchObject({ statusCode: 0, statusSeverity: "Info" });
    expect(refs(some)).toEqual(["MT-100"]);
  });

  it("finds by exact reference number, across suppliers", () => {
    const [two, none, part] = send(company, [billQueryRq({ requestId: "1", refNumber: "MT-101" }), billQueryRq({ requestId: "2", refNumber: "NOPE" }), billQueryRq({ requestId: "3", refNumber: "MT-10" })]);
    expect(toPayableTxns(two).map((t) => t.vendor.fullName)).toEqual(["Mallee Transport & Logistics", "Quoll Stationery"]);
    expect(none).toMatchObject(NO_MATCH);
    expect(part).toMatchObject(NO_MATCH); // exact, not "starts with"
  });

  it("filters by supplier (EntityFilter), by ListID or by name", () => {
    const [byName, byId, nobodyBilled] = send(company, [
      billQueryRq({ requestId: "1", vendor: { fullName: "Mallee Transport & Logistics" } }),
      billQueryRq({ requestId: "2", vendor: { listId: vendorId(company, "Wattle Creek Growers") } }),
      billQueryRq({ requestId: "3", vendor: { fullName: "Bass Coast Energy" } }),
    ]);
    expect(refs(byName)).toEqual(["MT-100", "MT-101", "MT-102"]);
    expect(refs(byId)).toEqual(["7001"]);
    expect(nobodyBilled).toMatchObject(NO_MATCH);
  });

  it("answers an error, not 'no match', when the supplier in the filter does not exist", () => {
    const [rs] = send(company, [billQueryRq({ requestId: "1", vendor: { fullName: "Nobody Pty Ltd" } })]);
    expect(rs).toMatchObject({ statusCode: 3140, statusSeverity: "Error", rets: [] });
    expect(rs.statusMessage).toContain('"Nobody Pty Ltd"');
  });

  it("filters by transaction date range, inclusive at both ends and open at either", () => {
    const [june, fromJune30, toMay, none] = send(company, [
      billQueryRq({ requestId: "1", txnDateFrom: "2026-06-01", txnDateTo: "2026-06-30" }),
      billQueryRq({ requestId: "2", txnDateFrom: "2026-06-30" }),
      billQueryRq({ requestId: "3", txnDateTo: "2026-05-31" }),
      billQueryRq({ requestId: "4", txnDateFrom: "2027-01-01", txnDateTo: "2027-12-31" }),
    ]);
    expect(refs(june)).toEqual(["MT-101", "MT-102", "7001"]);
    expect(refs(fromJune30)).toEqual(["MT-102", "MT-101"]);
    expect(refs(toMay)).toEqual(["MT-100"]);
    expect(none).toMatchObject(NO_MATCH);
  });

  it("combines supplier, dates and reference number", () => {
    const [rs, other] = send(company, [
      billQueryRq({ requestId: "1", vendor: { fullName: "Mallee Transport & Logistics" }, txnDateFrom: "2026-06-01", txnDateTo: "2026-06-30", refNumber: "MT-101" }),
      billQueryRq({ requestId: "2", vendor: { fullName: "Quoll Stationery" }, refNumber: "MT-101" }),
    ]);
    expect(toPayableTxns(rs).map((t) => [t.vendor.fullName, t.refNumber, t.txnDate])).toEqual([["Mallee Transport & Logistics", "MT-101", "2026-06-01"]]);
    expect(toPayableTxns(other).map((t) => t.vendor.fullName)).toEqual(["Quoll Stationery"]);
  });

  it("stops at MaxReturned", () => {
    const [two, one, all] = send(company, [billQueryRq({ requestId: "1", maxReturned: 2 }), billQueryRq({ requestId: "2", maxReturned: 1, vendor: { fullName: "Mallee Transport & Logistics" } }), billQueryRq({ requestId: "3", maxReturned: 50 })]);
    expect(refs(two)).toEqual(["MT-100", "MT-101"]);
    expect(refs(one)).toEqual(["MT-100"]);
    expect(refs(all)).toHaveLength(5);
  });

  // MaxReturned 0 (or less) used to be answered "nothing matched" with five bills on file: to a duplicate check that
  // reads as "this bill is not in Reckon yet". It is an error now, here and in the validator the builders run.
  it.each(["0", "-5", "00", "-0"])("answers MaxReturned %s with an error, never with 'nothing matched'", (max) => {
    const responses = sendRaw(
      company,
      `<BillQueryRq requestID="b"><MaxReturned>${max}</MaxReturned></BillQueryRq>` +
        `<VendorCreditQueryRq requestID="c"><MaxReturned>${max}</MaxReturned></VendorCreditQueryRq>` +
        `<BillQueryRq requestID="f"><MaxReturned>${max}</MaxReturned><RefNumberRangeFilter><FromRefNumber>MT-101</FromRefNumber><ToRefNumber>MT-101</ToRefNumber></RefNumberRangeFilter></BillQueryRq>` +
        `<VendorQueryRq requestID="v"><MaxReturned>${max}</MaxReturned></VendorQueryRq>` +
        `<AccountQueryRq requestID="a"><MaxReturned>${max}</MaxReturned></AccountQueryRq>`,
    );
    expect(responses).toHaveLength(5);
    for (const rs of responses) {
      expect(rs).toMatchObject({ statusCode: 3040, statusSeverity: "Error", rets: [] });
      expect(rs.statusCode).not.toBe(1);
      expect(rs.statusMessage).toContain(`"${max}" is too low; <MaxReturned> needs a whole number of 1 or more.`);
    }
    // the builders do not make such a request in the first place
    expect(() => billQueryRq({ requestId: "b", maxReturned: Number(max) })).toThrow(/whole number of 1 or more/);
    expect(() => vendorQueryRq({ requestId: "v", maxReturned: Number(max) })).toThrow(/whole number of 1 or more/);
  });

  it("leaves the lines out unless IncludeLineItems is set", () => {
    const [without, withLines, explicitFalse] = send(company, [
      billQueryRq({ requestId: "1", txnId: ids.m1 }),
      billQueryRq({ requestId: "2", txnId: ids.m1, includeLineItems: true }),
      billQueryRq({ requestId: "3", txnId: ids.m1, includeLineItems: false }),
    ]);
    expect(toPayableTxns(without)[0]).toMatchObject({ total: 11000, lines: [] });
    expect(without.rets[0].value.ExpenseLineRet).toBeUndefined();
    expect(toPayableTxns(withLines)[0].lines).toMatchObject([{ kind: "expense", amount: 10000, taxAmount: 1000, taxCode: "NCG" }]);
    expect(toPayableTxns(explicitFalse)[0].lines).toEqual([]);
  });

  it("gives back exactly what the add answered", () => {
    const fresh = newCompany();
    const [added] = send(fresh, [billAddRq(bill({ memo: "O'Brien & Sons <urgent>", itemLines: [{ item: { fullName: "Fuel Levy" }, quantity: 3, amount: 450, taxCode: "NCG" }] }))]);
    const [queried] = send(fresh, [billQueryRq({ requestId: "again", txnId: toPayableTxns(added)[0].txnId, includeLineItems: true })]);
    expect(toPayableTxns(queried)).toEqual(toPayableTxns(added));
  });

  it("supports the other qbXML filters a caller might write by hand", () => {
    const [starts, range, modified, paid] = sendRaw(
      company,
      '<BillQueryRq requestID="1"><RefNumberFilter><MatchCriterion>StartsWith</MatchCriterion><RefNumber>mt-10</RefNumber></RefNumberFilter></BillQueryRq>' +
        '<BillQueryRq requestID="2"><RefNumberRangeFilter><FromRefNumber>MT-101</FromRefNumber><ToRefNumber>MT-102</ToRefNumber></RefNumberRangeFilter></BillQueryRq>' +
        '<BillQueryRq requestID="3"><ModifiedDateRangeFilter><FromModifiedDate>2026-07-02T03:04:08+00:00</FromModifiedDate></ModifiedDateRangeFilter></BillQueryRq>' +
        '<BillQueryRq requestID="4"><PaidStatus>PaidOnly</PaidStatus></BillQueryRq>',
    );
    expect(refs(starts)).toEqual(["MT-100", "MT-101", "MT-102", "MT-101"]);
    expect(refs(range)).toEqual(["MT-101", "MT-102", "MT-101"]);
    expect(refs(modified)).toEqual(["7001", "MT-101"]); // the clock in these tests moves on a second per bill
    expect(paid).toMatchObject(NO_MATCH);
  });
});

describe("list queries", () => {
  it("returns active entries only unless asked otherwise", () => {
    const company = newCompany();
    const [byDefault, activeOnly, inactiveOnly, all] = send(company, [
      vendorQueryRq({ requestId: "1" }),
      vendorQueryRq({ requestId: "2", activeStatus: "ActiveOnly" }),
      vendorQueryRq({ requestId: "3", activeStatus: "InactiveOnly" }),
      vendorQueryRq({ requestId: "4", activeStatus: "All" }),
    ]);
    const seeded = DEFAULT_SEED.vendors;
    const active = seeded.filter((v) => v.isActive !== false).map((v) => v.name);
    expect(toVendors(byDefault).map((v) => v.name)).toEqual(active);
    expect(toVendors(activeOnly).map((v) => v.name)).toEqual(active);
    expect(toVendors(inactiveOnly).map((v) => [v.name, v.isActive])).toEqual([["Brolga Freight (old account)", false]]);
    expect(toVendors(all).map((v) => v.name)).toEqual(seeded.map((v) => v.name));
    expect(seeded.length).toBeGreaterThanOrEqual(12);
  });

  it("returns the supplier details the app syncs, with ABNs tidied by the parser", () => {
    const company = newCompany();
    const vendors = toVendors(send(company, [vendorQueryRq({ requestId: "1", activeStatus: "All" })])[0]);
    expect(vendors.find((v) => v.name === "Wattle Creek Growers")).toEqual({
      listId: vendorId(company, "Wattle Creek Growers"),
      editSequence: expect.stringMatching(/^\d+$/),
      timeModified: "2024-07-01T00:00:00+00:00",
      name: "Wattle Creek Growers",
      isActive: true,
      companyName: "Wattle Creek Growers Pty Ltd",
      abn: "42600100200",
      termsName: "Net 14",
      email: "accounts@wattlecreekgrowers.example",
      phone: "03 5550 0101",
    });
    expect(vendors.find((v) => v.name === "Quoll Stationery")).toMatchObject({ abn: null, companyName: null, termsName: null });
    expect(vendors.find((v) => v.name === "Café Délice Catering")).toMatchObject({ companyName: "Café Délice Catering" });
    expect(vendors.find((v) => v.name === "O'Brien's Refrigeration")).toMatchObject({ abn: "62555000111" });
    expect(vendors.filter((v) => v.abn !== null).length).toBeGreaterThanOrEqual(5);
    expect(vendors.filter((v) => v.abn === null).length).toBeGreaterThanOrEqual(2);
    // ListIDs are the same every time the fake is started, so the app's copy of the lists survives a restart
    expect(toVendors(send(newCompany(), [vendorQueryRq({ requestId: "1", activeStatus: "All" })])[0]).map((v) => v.listId)).toEqual(vendors.map((v) => v.listId));
  });

  it("stops at MaxReturned", () => {
    const company = newCompany();
    const [three, accounts] = send(company, [vendorQueryRq({ requestId: "1", maxReturned: 3 }), accountQueryRq({ requestId: "2", maxReturned: 1, activeStatus: "All" })]);
    expect(toVendors(three).map((v) => v.name)).toEqual(DEFAULT_SEED.vendors.slice(0, 3).map((v) => v.name));
    expect(toAccounts(accounts)).toHaveLength(1);
  });

  it("returns only what changed since FromModifiedDate", () => {
    const company = newCompany();
    // seeded entries carry 2024-07-01T00:00:00Z; the supplier added here carries the test clock's 2026-07-02T03:04:05Z
    send(company, [vendorAddRq({ requestId: "add", name: "Kookaburra Couriers", abn: "53 004 085 616" })]);
    const [since2025, sinceExactly, sinceLater, sinceSeed, sinceDate, sinceOffset] = send(company, [
      vendorQueryRq({ requestId: "1", fromModifiedDate: "2025-01-01T00:00:00Z" }),
      vendorQueryRq({ requestId: "2", fromModifiedDate: "2026-07-02T03:04:05Z" }),
      vendorQueryRq({ requestId: "3", fromModifiedDate: "2026-07-02T03:04:06Z" }),
      vendorQueryRq({ requestId: "4", fromModifiedDate: "2024-07-01T00:00:00Z", activeStatus: "All" }),
      vendorQueryRq({ requestId: "5", fromModifiedDate: "2026-07-02" }),
      vendorQueryRq({ requestId: "6", fromModifiedDate: "2026-07-02T13:04:05+10:00" }), // the same moment, written in Melbourne time
    ]);
    expect(toVendors(since2025).map((v) => v.name)).toEqual(["Kookaburra Couriers"]);
    expect(toVendors(sinceExactly).map((v) => v.name)).toEqual(["Kookaburra Couriers"]);
    expect(sinceLater).toMatchObject(NO_MATCH);
    expect(toVendors(sinceSeed)).toHaveLength(DEFAULT_SEED.vendors.length + 1);
    expect(toVendors(sinceDate).map((v) => v.name)).toEqual(["Kookaburra Couriers"]);
    expect(toVendors(sinceOffset).map((v) => v.name)).toEqual(["Kookaburra Couriers"]);
  });

  it("answers status 1 with no Ret when nothing matches", () => {
    const company = newCompany({ classes: [] });
    const [classes, vendors] = send(company, [classQueryRq({ requestId: "c" }), vendorQueryRq({ requestId: "v", fromModifiedDate: "2030-01-01T00:00:00Z" })]);
    expect(classes).toMatchObject({ name: "ClassQueryRs", requestId: "c", ...NO_MATCH });
    expect(vendors).toMatchObject({ name: "VendorQueryRs", requestId: "v", ...NO_MATCH });
    expect(toClasses(classes)).toEqual([]);
  });

  it("returns the chart of accounts with full names, types, numbers and default tax codes", () => {
    const company = newCompany();
    const [activeRs, allRs] = send(company, [accountQueryRq({ requestId: "1" }), accountQueryRq({ requestId: "2", activeStatus: "All" })]);
    const accounts = toAccounts(activeRs);
    expect(accounts.find((a) => a.fullName === "Freight:Inbound")).toEqual({ listId: expect.any(String), fullName: "Freight:Inbound", isActive: true, accountType: "Expense", accountNumber: "6110", desc: null, taxCode: null });
    expect(accounts.find((a) => a.fullName === "Utilities:Electricity")).toMatchObject({ taxCode: "NCG" });
    expect(accounts.find((a) => a.fullName === "Plant & Equipment")).toMatchObject({ accountType: "FixedAsset", taxCode: "CAG", desc: "Processing plant, chillers and vehicles" });
    expect(accounts.filter((a) => a.accountType === "AccountsPayable").map((a) => a.fullName)).toEqual(["Accounts Payable"]);
    expect(new Set(accounts.map((a) => a.accountType))).toEqual(new Set(["Bank", "AccountsReceivable", "OtherCurrentAsset", "FixedAsset", "AccountsPayable", "OtherCurrentLiability", "Income", "CostOfGoodsSold", "Expense"]));
    expect(accounts.some((a) => a.fullName === "Old Freight Account")).toBe(false);
    expect(toAccounts(allRs).find((a) => a.fullName === "Old Freight Account")).toMatchObject({ isActive: false });
    // a sub-account names its parent
    const inbound = activeRs.rets.find((r) => r.value.FullName === "Freight:Inbound");
    expect(inbound?.value).toMatchObject({ Name: "Inbound", Sublevel: "1", ParentRef: { FullName: "Freight" } });
  });

  it("returns tax codes and the tax items that carry their rates", () => {
    const company = newCompany();
    const [codesRs, itemsRs] = send(company, [salesTaxCodeQueryRq({ requestId: "1" }), itemSalesTaxQueryRq({ requestId: "2" })]);
    const codes = toSalesTaxCodes(codesRs);
    const rates = new Map(toItemSalesTaxes(itemsRs).map((t) => [t.listId, t.taxRatePercent]));
    const purchaseRate = (name: string): number | null | undefined => {
      const code = codes.find((c) => c.name === name);
      return code?.purchaseTaxItem ? rates.get(code.purchaseTaxItem.listId as string) : null;
    };
    expect(codes.map((c) => c.name)).toEqual(["GST", "FRE", "EXP", "NCG", "NCF", "CAG", "INP"]);
    expect(purchaseRate("NCG")).toBe(10);
    expect(purchaseRate("NCF")).toBe(0);
    expect(purchaseRate("CAG")).toBe(10);
    expect(purchaseRate("INP")).toBe(0);
    expect(purchaseRate("GST")).toBe(10);
    expect(purchaseRate("FRE")).toBe(0);
    expect(purchaseRate("EXP")).toBeNull(); // sales only: no purchase tax item
    expect(codes.find((c) => c.name === "NCG")).toMatchObject({ isTaxable: true, isActive: true, desc: "Non-capital acq. - GST", salesTaxItem: null });
    expect(codes.find((c) => c.name === "NCF")).toMatchObject({ isTaxable: false });
  });

  it("returns items of every kind in one ItemQuery, tax items included", () => {
    const company = newCompany();
    const [activeRs, allRs] = send(company, [itemQueryRq({ requestId: "1" }), itemQueryRq({ requestId: "2", activeStatus: "All" })]);
    const items = toItems(activeRs);
    expect(items.filter((i) => i.itemType !== "SalesTax")).toEqual([
      { listId: expect.any(String), fullName: "Freight Inbound", itemType: "Service", isActive: true, desc: "Inbound freight", purchaseTaxCode: "NCG" },
      { listId: expect.any(String), fullName: "Cartons", itemType: "NonInventory", isActive: true, desc: "Cartons", purchaseTaxCode: "NCG" },
      { listId: expect.any(String), fullName: "Cartons:Carton 15kg", itemType: "NonInventory", isActive: true, desc: "Carton 15kg, waxed", purchaseTaxCode: "NCG" },
      { listId: expect.any(String), fullName: "Live Birds", itemType: "Inventory", isActive: true, desc: "Live broiler chickens", purchaseTaxCode: "NCF" },
      { listId: expect.any(String), fullName: "Fuel Levy", itemType: "OtherCharge", isActive: true, desc: "Fuel levy", purchaseTaxCode: "NCG" },
    ]);
    expect(items.filter((i) => i.itemType === "SalesTax").map((i) => i.fullName)).toEqual(DEFAULT_SEED.taxItems.map((t) => t.name));
    expect(toItemSalesTaxes(activeRs).find((t) => t.name === "NCG")).toMatchObject({ taxRatePercent: 10 });
    expect(toItems(allRs).find((i) => i.fullName === "Pallet Hire")).toMatchObject({ isActive: false, itemType: "Service" });
    expect(new Set(activeRs.rets.map((r) => r.name))).toEqual(new Set(["ItemServiceRet", "ItemNonInventoryRet", "ItemInventoryRet", "ItemOtherChargeRet", "ItemSalesTaxRet"]));
  });

  it("returns the classes", () => {
    expect(toClasses(send(newCompany(), [classQueryRq({ requestId: "1" })])[0])).toEqual([
      { listId: expect.any(String), fullName: "Processing", isActive: true },
      { listId: expect.any(String), fullName: "Distribution", isActive: true },
    ]);
  });

  it("looks entries up by ListID or FullName whether they are active or not", () => {
    const company = newCompany();
    const [byName, byId, missing] = sendRaw(
      company,
      '<VendorQueryRq requestID="1"><FullName>brolga freight (old account)</FullName><FullName>Quoll Stationery</FullName></VendorQueryRq>' +
        `<VendorQueryRq requestID="2"><ListID>${vendorId(company, "Bass Coast Energy")}</ListID></VendorQueryRq>` +
        '<VendorQueryRq requestID="3"><FullName>Nobody</FullName></VendorQueryRq>',
    );
    expect(toVendors(byName).map((v) => v.name)).toEqual(["Quoll Stationery", "Brolga Freight (old account)"]);
    expect(toVendors(byId).map((v) => v.name)).toEqual(["Bass Coast Energy"]);
    expect(missing).toMatchObject({ requestId: "3", ...NOT_FOUND });
    expect(missing.statusMessage).toContain('"Nobody"');
    expect(toVendors(missing)).toEqual([]);
  });

  it("warns about a ListID or FullName that is not there and still returns the ones that are", () => {
    const company = newCompany();
    const [some, noId] = sendRaw(
      company,
      '<VendorQueryRq requestID="1"><FullName>Quoll Stationery</FullName><FullName>Nobody</FullName></VendorQueryRq>' + '<AccountQueryRq requestID="2"><ListID>8000FFFF-1700000000</ListID></AccountQueryRq>',
    );
    expect(some).toMatchObject({ statusCode: 500, statusSeverity: "Warn" });
    expect(toVendors(some).map((v) => v.name)).toEqual(["Quoll Stationery"]);
    expect(noId).toMatchObject(NOT_FOUND);
    // switched off, the same lookups answer as a filter that matches nothing does
    company.options.warnOnMissingId = false;
    const [quiet, quietId] = sendRaw(
      company,
      '<VendorQueryRq requestID="1"><FullName>Quoll Stationery</FullName><FullName>Nobody</FullName></VendorQueryRq>' + '<AccountQueryRq requestID="2"><ListID>8000FFFF-1700000000</ListID></AccountQueryRq>',
    );
    expect(quiet).toMatchObject({ statusCode: 0, statusSeverity: "Info" });
    expect(toVendors(quiet).map((v) => v.name)).toEqual(["Quoll Stationery"]);
    expect(quietId).toMatchObject(NO_MATCH);
  });

  it("filters by name where a caller writes that by hand", () => {
    const [rs] = sendRaw(newCompany(), '<AccountQueryRq requestID="1"><NameFilter><MatchCriterion>StartsWith</MatchCriterion><Name>freight</Name></NameFilter></AccountQueryRq>');
    expect(toAccounts(rs).map((a) => a.fullName)).toEqual(["Freight", "Freight:Inbound", "Freight:Outbound"]);
  });
});

describe("PreferencesQuery and CompanyQuery", () => {
  it("reports the company's name and ABN", () => {
    const [rs] = send(newCompany(), [companyQueryRq("c")]);
    expect(rs).toMatchObject({ name: "CompanyQueryRs", requestId: "c", statusCode: 0 });
    expect(toCompany(rs)).toEqual({ companyName: "Demo Poultry Processors", legalCompanyName: "Demo Poultry Processors Pty Ltd", abn: "11123456780" });
    const noAbn = newCompany({ company: { companyName: "Other Co", abn: null } });
    expect(toCompany(send(noAbn, [companyQueryRq("c")])[0])).toEqual({ companyName: "Other Co", legalCompanyName: "Demo Poultry Processors Pty Ltd", abn: null });
  });

  it("reports whether tax-inclusive amounts are allowed, and the default tax codes", () => {
    expect(toTaxPreferences(send(newCompany(), [preferencesQueryRq("p")])[0])).toEqual({ usesTaxInclusiveAmounts: true, usesVendorTaxCode: false, defaultTaxableCode: "GST", defaultNonTaxableCode: "FRE" });
    const net = newCompany({ preferences: { allowTaxInclusiveAmounts: false, defaultTaxableCode: "NCG", defaultNonTaxableCode: "NCF" } });
    expect(toTaxPreferences(send(net, [preferencesQueryRq("p")])[0])).toEqual({ usesTaxInclusiveAmounts: false, usesVendorTaxCode: false, defaultTaxableCode: "NCG", defaultNonTaxableCode: "NCF" });
    // a supplier with a default tax code: the company file is taking tax codes from its suppliers
    const bySupplier = newCompany({ vendors: [...DEFAULT_SEED.vendors, { name: "Defaulted Supplier", defaultTaxCode: "NCG" }] });
    expect(toTaxPreferences(send(bySupplier, [preferencesQueryRq("p")])[0]).usesVendorTaxCode).toBe(true);
  });
});

describe("setActive: a list entry made inactive in Reckon's own screens", () => {
  it("makes a supplier or account inactive, so a bill that uses it is refused, and active again", () => {
    const company = newCompany();
    const before = company.vendors.find((v) => v.name === "Mallee Transport & Logistics");
    const changed = company.setActive("vendors", "mallee transport & logistics", false);
    expect(changed).toMatchObject({ name: "Mallee Transport & Logistics", isActive: false });
    expect(changed.timeModified).not.toBe(before?.timeModified);
    const [refused] = send(company, [billAddRq(bill())]);
    expect(refused.statusSeverity).toBe("Error");
    expect(refused.statusMessage).toContain('The list element "Mallee Transport & Logistics" is inactive.');
    const [listed] = send(company, [vendorQueryRq({ requestId: "v", activeStatus: "InactiveOnly" })]);
    expect(toVendors(listed).map((v) => v.name)).toContain("Mallee Transport & Logistics");

    company.setActive("vendors", "Mallee Transport & Logistics", true);
    company.setActive("accounts", "Freight:Inbound", false);
    const [noAccount] = send(company, [billAddRq(bill())]);
    expect(noAccount.statusMessage).toContain('The list element "Freight:Inbound" is inactive.');
    company.setActive("accounts", "Freight:Inbound", true);
    expect(send(company, [billAddRq(bill())])[0].statusSeverity).toBe("Info");
    expect(company.bills).toHaveLength(1);
  });

  it("refuses a list or name it does not have", () => {
    const company = newCompany();
    expect(() => company.setActive("vendors", "Nobody Pty Ltd", false)).toThrow(/no entry called "Nobody Pty Ltd"/);
    expect(() => company.setActive("planets" as "vendors", "Mars", false)).toThrow(/no list called planets/);
  });
});
