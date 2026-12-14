import { describe, expect, it } from "vitest";
import { DEFAULT_SEED, FakeCompanyFile, type FakeCompanySeedInput } from "@/lib/reckon/mock/company";
import { billAddRq, billQueryRq, toPayableTxns, vendorCreditAddRq } from "@/lib/reckon/qbxml";
import { bill, credit, newCompany, send, sendRaw, vendorId } from "./helpers";

describe("BillAdd", () => {
  it("stores the bill and answers with a BillRet that has its IDs, times and number", () => {
    const company = newCompany();
    const [rs] = send(company, [billAddRq(bill({ memo: "Smith & Sons – café run", dueDate: "2026-07-31" }))]);
    expect(rs).toMatchObject({ name: "BillAddRs", requestId: "bill-1", statusCode: 0, statusSeverity: "Info", statusMessage: "Status OK" });
    const [ret] = toPayableTxns(rs);
    expect(ret.txnId).toMatch(/^[0-9A-F]+-\d{10}$/);
    expect(ret.editSequence).toMatch(/^\d{10}$/);
    expect(ret.timeCreated).toBe("2026-07-02T03:04:05+00:00");
    expect(ret.timeModified).toBe(ret.timeCreated);
    expect(ret.txnNumber).toBe(1);
    expect(ret).toMatchObject({
      type: "Bill",
      vendor: { listId: vendorId(company, "Mallee Transport & Logistics"), fullName: "Mallee Transport & Logistics" },
      apAccount: { fullName: "Accounts Payable" },
      txnDate: "2026-07-01",
      dueDate: "2026-07-31",
      refNumber: "INV-1001",
      memo: "Smith & Sons – café run",
      isTaxIncluded: false,
      isPaid: false,
      total: 11000,
    });
    expect(ret.lines).toEqual([
      {
        kind: "expense",
        txnLineId: expect.stringMatching(/^[0-9A-F]+-\d{10}$/),
        account: { listId: expect.any(String), fullName: "Freight:Inbound" },
        item: null,
        desc: null,
        quantity: null,
        amount: 10000,
        taxAmount: 1000,
        taxCode: "NCG",
        class: null,
      },
    ]);

    expect(company.bills).toHaveLength(1);
    expect(company.bills[0]).toMatchObject({ txnId: ret.txnId, refNumber: "INV-1001", subtotal: 10000, taxTotal: 1000, total: 11000 });
    expect(company.vendorCredits).toHaveLength(0);
  });

  it("gives every bill and every line its own ID and counts transaction numbers up", () => {
    const company = newCompany();
    const responses = send(company, [
      billAddRq(bill({ requestId: "a", refNumber: "A" })),
      billAddRq(bill({ requestId: "b", refNumber: "B", expenseLines: [{ account: { fullName: "Insurance" }, amount: 100 }, { account: { fullName: "Insurance" }, amount: 200 }] })),
      vendorCreditAddRq(credit({ requestId: "c" })),
    ]);
    const all = responses.flatMap((rs) => toPayableTxns(rs));
    expect(all.map((t) => t.txnNumber)).toEqual([1, 2, 3]);
    const ids = [...all.map((t) => t.txnId), ...all.flatMap((t) => t.lines.map((l) => l.txnLineId))];
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("works the GST out from the tax code when no TaxAmount is sent, rounding half a cent up", () => {
    const company = newCompany();
    const lines = [
      { amount: 10000, taxCode: "NCG", tax: 1000 },
      { amount: 105, taxCode: "NCG", tax: 11 }, // 10.5 cents
      { amount: 104, taxCode: "NCG", tax: 10 }, // 10.4 cents
      { amount: 5, taxCode: "NCG", tax: 1 }, // half a cent
      { amount: 4, taxCode: "NCG", tax: 0 },
      { amount: 123456, taxCode: "CAG", tax: 12346 },
      { amount: 9999, taxCode: "NCF", tax: 0 },
      { amount: 9999, taxCode: "INP", tax: 0 },
      { amount: -105, taxCode: "NCG", tax: -11 }, // a negative line mirrors the positive one
      { amount: -104, taxCode: "NCG", tax: -10 },
    ];
    const [rs] = send(company, [billAddRq(bill({ expenseLines: lines.map((l) => ({ account: { fullName: "Repairs & Maintenance" }, amount: l.amount, taxCode: l.taxCode })) }))]);
    const [ret] = toPayableTxns(rs);
    expect(ret.lines.map((l) => l.taxAmount)).toEqual(lines.map((l) => l.tax));
    expect(ret.lines.map((l) => l.amount)).toEqual(lines.map((l) => l.amount));
    const net = lines.reduce((sum, l) => sum + l.amount, 0);
    const tax = lines.reduce((sum, l) => sum + l.tax, 0);
    expect(ret.total).toBe(net + tax);
    expect(company.bills[0]).toMatchObject({ subtotal: net, taxTotal: tax, total: net + tax });
  });

  it("takes an explicit TaxAmount as given, even when it differs from the rate", () => {
    const company = newCompany();
    const [rs] = send(company, [
      billAddRq(
        bill({
          expenseLines: [
            { account: { fullName: "Freight:Inbound" }, amount: 10000, taxAmount: 999, taxCode: "NCG" }, // supplier rounded down
            { account: { fullName: "Freight:Inbound" }, amount: 2000, taxAmount: 0, taxCode: "NCG" }, // zero is still explicit
            { account: { fullName: "Freight:Inbound" }, amount: -550, taxAmount: -55, taxCode: "NCG" },
          ],
          itemLines: [{ item: { fullName: "Fuel Levy" }, amount: 333, taxAmount: 34, taxCode: "NCG" }],
        }),
      ),
    ]);
    const [ret] = toPayableTxns(rs);
    expect(ret.lines.map((l) => l.taxAmount)).toEqual([999, 0, -55, 34]);
    expect(ret.total).toBe(10000 + 2000 - 550 + 333 + 999 + 0 - 55 + 34);
    expect(company.bills[0].lines.map((l) => l.taxAmountSent)).toEqual([999, 0, -55, 34]);
  });

  // Assumed, and listed as such at the top of company.ts (no. 6): no Reckon document says how far a TaxAmount may be
  // from the rate. The fake takes it as sent, so it is the caller's own checks that must stop a figure like these.
  it("takes an explicit TaxAmount as sent however far it is from the rate, even one bigger than the amount", () => {
    const company = newCompany();
    const [net, gross] = send(company, [
      billAddRq(bill({ requestId: "net", expenseLines: [{ account: { fullName: "Freight:Inbound" }, amount: 10000, taxAmount: 500000, taxCode: "NCG" }] })),
      billAddRq(bill({ requestId: "gross", isTaxIncluded: true, expenseLines: [{ account: { fullName: "Freight:Inbound" }, amount: 11000, taxAmount: 20000, taxCode: "NCG" }] })),
    ]);
    expect(toPayableTxns(net)[0]).toMatchObject({ total: 510000, lines: [{ amount: 10000, taxAmount: 500000 }] });
    expect(toPayableTxns(gross)[0]).toMatchObject({ total: 11000, lines: [{ amount: 11000, taxAmount: 20000 }] });
    expect(company.bills.map((b) => b.lines[0].net)).toEqual([10000, -9000]);
  });

  it("treats the amounts as including GST when IsTaxIncluded is true", () => {
    const company = newCompany();
    const [rs] = send(company, [
      billAddRq(
        bill({
          isTaxIncluded: true,
          expenseLines: [
            { account: { fullName: "Freight:Inbound" }, amount: 11000, taxCode: "NCG" }, // 1000 GST inside
            { account: { fullName: "Freight:Inbound" }, amount: 1000, taxCode: "NCG" }, // 90.909 -> 91
            { account: { fullName: "Freight:Inbound" }, amount: 5, taxCode: "NCG" }, // 0.4545 -> 0
            { account: { fullName: "Freight:Inbound" }, amount: 6, taxCode: "NCG" }, // 0.5454 -> 1
            { account: { fullName: "Utilities:Water" }, amount: 4000, taxCode: "NCF" },
            { account: { fullName: "Freight:Inbound" }, amount: 2200, taxAmount: 199, taxCode: "NCG" }, // explicit GST inside the gross
          ],
        }),
      ),
    ]);
    const [ret] = toPayableTxns(rs);
    expect(ret.isTaxIncluded).toBe(true);
    expect(ret.lines.map((l) => l.amount)).toEqual([11000, 1000, 5, 6, 4000, 2200]); // echoed as sent: gross
    expect(ret.lines.map((l) => l.taxAmount)).toEqual([1000, 91, 0, 1, 0, 199]);
    // the total is simply what was sent: nothing is added on top
    expect(ret.total).toBe(11000 + 1000 + 5 + 6 + 4000 + 2200);
    expect(company.bills[0].lines.map((l) => l.net)).toEqual([10000, 909, 5, 5, 4000, 2001]);
    expect(company.bills[0]).toMatchObject({ taxTotal: 1291, subtotal: 18211 - 1291, total: 18211 });
  });

  it("refuses tax-inclusive amounts when the company file does not allow them, as Reckon documents", () => {
    const company = newCompany({ preferences: { allowTaxInclusiveAmounts: false } });
    const [rs] = send(company, [billAddRq(bill({ isTaxIncluded: true }))]);
    expect(rs).toMatchObject({ statusCode: 1000, statusSeverity: "Error", statusMessage: "There has been an internal error when processing the request." });
    expect(company.bills).toHaveLength(0);
    // sending the flag as false is fine
    expect(send(company, [billAddRq(bill({ isTaxIncluded: false }))])[0].statusCode).toBe(0);
  });

  it("uses the account's or the item's own tax code when the line names none, and adds no GST when there is none at all", () => {
    const company = newCompany();
    const [rs] = send(company, [
      billAddRq(
        bill({
          expenseLines: [
            { account: { fullName: "Utilities:Electricity" }, amount: 10000 }, // account default NCG
            { account: { fullName: "Utilities:Water" }, amount: 10000 }, // account default NCF
            { account: { fullName: "Insurance" }, amount: 10000 }, // no default anywhere
          ],
          itemLines: [{ item: { fullName: "Fuel Levy" }, amount: 10000 }], // item purchase code NCG
        }),
      ),
    ]);
    const [ret] = toPayableTxns(rs);
    expect(ret.lines.map((l) => [l.taxCode, l.taxAmount])).toEqual([
      ["NCG", 1000],
      ["NCF", 0],
      [null, null],
      ["NCG", 1000],
    ]);
    expect(ret.total).toBe(42000);
  });

  it("adds no GST for a tax code that has no purchase tax item (a sales-only code)", () => {
    const company = newCompany();
    const [rs] = send(company, [billAddRq(bill({ expenseLines: [{ account: { fullName: "Insurance" }, amount: 10000, taxCode: "EXP" }] }))]);
    expect(toPayableTxns(rs)[0]).toMatchObject({ total: 10000, lines: [{ taxCode: "EXP", taxAmount: 0 }] });
  });

  it("fills in the item's purchase description, and keeps quantity and class", () => {
    const company = newCompany();
    const [rs] = send(company, [
      billAddRq(
        bill({
          expenseLines: [{ account: { fullName: "Freight:Inbound" }, amount: 100, memo: "Pallet 1 of 2", class: { fullName: "Distribution" }, taxCode: "NCF" }],
          itemLines: [
            { item: { fullName: "Cartons:Carton 15kg" }, quantity: 2.5, amount: 9999, taxCode: "NCG", class: { fullName: "Processing" } },
            { item: { fullName: "Live Birds" }, desc: "Broilers, load 14", quantity: 1200, amount: 480000 },
          ],
        }),
      ),
    ]);
    const [ret] = toPayableTxns(rs);
    expect(ret.lines.map((l) => l.kind)).toEqual(["expense", "item", "item"]);
    expect(ret.lines[0]).toMatchObject({ desc: "Pallet 1 of 2", class: { fullName: "Distribution" } });
    expect(ret.lines[1]).toMatchObject({ item: { fullName: "Cartons:Carton 15kg" }, desc: "Carton 15kg, waxed", quantity: 2.5, taxAmount: 1000, class: { fullName: "Processing" } });
    expect(ret.lines[2]).toMatchObject({ item: { fullName: "Live Birds" }, desc: "Broilers, load 14", quantity: 1200, taxCode: "NCF", taxAmount: 0 });
  });

  it("works a due date out from the company preference when none is sent", () => {
    const company = newCompany({ preferences: { daysBillsAreDue: 30 } });
    const [rs] = send(company, [billAddRq(bill({ txnDate: "2026-02-10" }))]);
    expect(toPayableTxns(rs)[0].dueDate).toBe("2026-03-12");
  });

  it("accepts a second bill with the same reference number, as the real SDK does", () => {
    const company = newCompany();
    const responses = send(company, [billAddRq(bill({ requestId: "first" })), billAddRq(bill({ requestId: "second" }))]);
    expect(responses.map((r) => r.statusCode)).toEqual([0, 0]);
    expect(company.bills.map((b) => b.refNumber)).toEqual(["INV-1001", "INV-1001"]);
    expect(new Set(company.bills.map((b) => b.txnId)).size).toBe(2);
  });

  it("looks references up by ListID or by name, ignoring case in names", () => {
    const company = newCompany();
    const responses = send(company, [
      billAddRq(bill({ requestId: "by-id", vendor: { listId: vendorId(company, "Quoll Stationery") } })),
      billAddRq(bill({ requestId: "by-name", vendor: { fullName: "QUOLL stationery" } })),
    ]);
    expect(responses.map((r) => r.statusCode)).toEqual([0, 0]);
    expect(company.bills.map((b) => b.vendor.fullName)).toEqual(["Quoll Stationery", "Quoll Stationery"]);
  });

  const INVALID_REFERENCE = /^There is an invalid reference to QuickBooks (\w+) "([^"]*)" in the Bill\.  QuickBooks error message: Invalid argument\.  The specified record does not exist in the list\.$/;
  const badReferences: Array<[string, Parameters<typeof bill>[0], string, string]> = [
    ["supplier name", { vendor: { fullName: "Nobody Pty Ltd" } }, "Vendor", "Nobody Pty Ltd"],
    ["supplier ListID", { vendor: { listId: "8000FFFF-1700000000" } }, "Vendor", "8000FFFF-1700000000"],
    ["accounts payable account", { apAccount: { fullName: "Trade Creditors" } }, "Account", "Trade Creditors"],
    ["expense account", { expenseLines: [{ account: { fullName: "Freight:Sideways" }, amount: 100 }] }, "Account", "Freight:Sideways"],
    ["class", { expenseLines: [{ account: { fullName: "Insurance" }, amount: 100, class: { fullName: "Night Shift" } }] }, "Class", "Night Shift"],
    ["tax code", { expenseLines: [{ account: { fullName: "Insurance" }, amount: 100, taxCode: "XYZ" }] }, "SalesTaxCode", "XYZ"],
    ["item", { expenseLines: [], itemLines: [{ item: { fullName: "Widgets" }, amount: 100 }] }, "Item", "Widgets"],
  ];
  it.each(badReferences)("answers the standard invalid-reference error for an unknown %s, and saves nothing", (_what, change, list, key) => {
    const company = newCompany();
    const [rs] = send(company, [billAddRq(bill(change))]);
    expect(rs).toMatchObject({ name: "BillAddRs", requestId: "bill-1", statusCode: 3140, statusSeverity: "Error" });
    expect(rs.rets).toEqual([]);
    const m = INVALID_REFERENCE.exec(rs.statusMessage ?? "");
    expect(m?.slice(1)).toEqual([list, key]);
    expect(company.bills).toHaveLength(0);
  });

  it("rejects an inactive supplier", () => {
    const company = newCompany();
    const [rs] = send(company, [billAddRq(bill({ vendor: { fullName: "Brolga Freight (old account)" } }))]);
    expect(rs).toMatchObject({ statusCode: 3140, statusSeverity: "Error" });
    expect(rs.statusMessage).toContain('invalid reference to QuickBooks Vendor "Brolga Freight (old account)"');
    expect(rs.statusMessage).toContain("is inactive");
    expect(company.bills).toHaveLength(0);
  });

  it("rejects an accounts payable account that is not one, and an expense line coded to accounts payable", () => {
    const company = newCompany();
    const responses = send(company, [
      billAddRq(bill({ requestId: "ap", apAccount: { fullName: "Cheque Account" } })),
      billAddRq(bill({ requestId: "line", expenseLines: [{ account: { fullName: "Accounts Payable" }, amount: 100 }] })),
    ]);
    expect(responses.map((r) => [r.requestId, r.statusCode, r.statusSeverity])).toEqual([
      ["ap", 3180, "Error"],
      ["line", 3180, "Error"],
    ]);
    expect(responses[0].statusMessage).toMatch(/^There was an error when saving a Bill\.  QuickBooks error message: /);
    expect(company.bills).toHaveLength(0);
  });

  it("rejects a bill whose total is below zero but allows a negative line", () => {
    const company = newCompany();
    const responses = send(company, [
      billAddRq(bill({ requestId: "neg", expenseLines: [{ account: { fullName: "Insurance" }, amount: 100, taxCode: "NCF" }, { account: { fullName: "Insurance" }, amount: -101, taxCode: "NCF" }] })),
      billAddRq(bill({ requestId: "zero", expenseLines: [{ account: { fullName: "Insurance" }, amount: 100, taxCode: "NCF" }, { account: { fullName: "Insurance" }, amount: -100, taxCode: "NCF" }] })),
    ]);
    expect(responses.map((r) => r.statusCode)).toEqual([3180, 0]);
    expect(company.bills.map((b) => b.total)).toEqual([0]);
  });

  it("saves nothing at all when any one line of a bill is refused", () => {
    const company = newCompany();
    const [rs] = send(company, [
      billAddRq(bill({ expenseLines: [{ account: { fullName: "Insurance" }, amount: 100 }, { account: { fullName: "Insurance" }, amount: 200, class: { fullName: "No Such Class" } }] })),
    ]);
    expect(rs.statusCode).toBe(3140);
    expect(company.bills).toEqual([]);
    // and the next bill still gets the first transaction number
    expect(toPayableTxns(send(company, [billAddRq(bill())])[0])[0].txnNumber).toBe(1);
  });
});

describe("the known issue: a default tax code makes Reckon ignore the TaxAmount on a bill line", () => {
  // a small company file of its own: one supplier with a default tax code, one account with one, and one of each without
  const fullSeed: FakeCompanySeedInput = {
    vendors: [{ name: "Defaulted Supplier", defaultTaxCode: "NCG" }, { name: "Plain Supplier" }],
    taxItems: [
      { name: "NCG", ratePercent: 10 },
      { name: "NCF", ratePercent: 0 },
    ],
    taxCodes: [
      { name: "NCG", isTaxable: true, purchaseTaxItem: "NCG" },
      { name: "NCF", isTaxable: false, purchaseTaxItem: "NCF" },
    ],
    accounts: [
      { fullName: "Accounts Payable", accountType: "AccountsPayable" },
      { fullName: "Freight", accountType: "Expense" },
      { fullName: "Electricity", accountType: "Expense", taxCode: "NCG" },
    ],
    items: [],
    classes: [],
    preferences: { defaultTaxableCode: "NCG", defaultNonTaxableCode: "NCF" },
  };
  const lines = (account: string) => [{ account: { fullName: account }, amount: 10000, taxAmount: 999, taxCode: "NCG" }];
  const three = () => [
    billAddRq(bill({ requestId: "supplier", vendor: { fullName: "Defaulted Supplier" }, expenseLines: lines("Freight") })),
    billAddRq(bill({ requestId: "account", vendor: { fullName: "Plain Supplier" }, expenseLines: lines("Electricity") })),
    billAddRq(bill({ requestId: "neither", vendor: { fullName: "Plain Supplier" }, expenseLines: lines("Freight") })),
  ];

  // Reckon documents this, so it is what a test gets without asking. It used to be off unless asked for, and every
  // test that sent a TaxAmount passed on a total the real Reckon would not have posted.
  it("is on by default: the GST is recalculated for a supplier or an account that has a default tax code", () => {
    const company = new FakeCompanyFile(fullSeed);
    expect(company.options.ignoreTaxAmountWhenDefaultTaxCode).toBe(true);
    const responses = send(company, three());
    // no error and no warning: the only sign is the total
    expect(responses.map((rs) => [rs.statusCode, rs.statusSeverity])).toEqual([
      [0, "Info"],
      [0, "Info"],
      [0, "Info"],
    ]);
    const totals = responses.map((rs) => toPayableTxns(rs)[0].total);
    // 999 was sent each time; the first two come back with the calculated 1000, which is what a post-check must catch
    expect(totals).toEqual([11000, 11000, 10999]);
    expect(responses.map((rs) => toPayableTxns(rs)[0].lines[0].taxAmount)).toEqual([1000, 1000, 999]);
    expect(company.bills.map((b) => [b.lines[0].taxAmountSent, b.lines[0].tax])).toEqual([
      [999, 1000],
      [999, 1000],
      [999, 999],
    ]);
  });

  it("is on by default in the default company too, where several expense accounts have a default tax code", () => {
    const company = newCompany();
    const [rs] = send(company, [
      billAddRq(
        bill({
          expenseLines: [
            { account: { fullName: "Utilities:Electricity" }, amount: 10000, taxAmount: 999, taxCode: "NCG" }, // account default NCG: ignored
            { account: { fullName: "Freight:Inbound" }, amount: 10000, taxAmount: 999, taxCode: "NCG" }, // no default: honoured
          ],
        }),
      ),
    ]);
    const [ret] = toPayableTxns(rs);
    expect(ret.lines.map((l) => l.taxAmount)).toEqual([1000, 999]);
    expect(ret.total).toBe(21999);
  });

  it("when switched off, honours the TaxAmount whatever the defaults", () => {
    const company = new FakeCompanyFile(fullSeed, { ignoreTaxAmountWhenDefaultTaxCode: false });
    const totals = send(company, three()).map((rs) => toPayableTxns(rs)[0].total);
    expect(totals).toEqual([10999, 10999, 10999]);
  });

  it("can be switched off and on between documents", () => {
    const company = new FakeCompanyFile(fullSeed);
    const defaulted = () => [billAddRq(bill({ vendor: { fullName: "Defaulted Supplier" }, expenseLines: lines("Freight") }))];
    expect(toPayableTxns(send(company, defaulted())[0])[0].total).toBe(11000);
    company.options.ignoreTaxAmountWhenDefaultTaxCode = false;
    expect(toPayableTxns(send(company, defaulted())[0])[0].total).toBe(10999);
    company.options.ignoreTaxAmountWhenDefaultTaxCode = true;
    expect(toPayableTxns(send(company, defaulted())[0])[0].total).toBe(11000);
  });

  it("recalculates inside a gross amount as well, and on a supplier credit", () => {
    const company = new FakeCompanyFile(fullSeed);
    const [gross] = send(company, [billAddRq(bill({ isTaxIncluded: true, vendor: { fullName: "Defaulted Supplier" }, expenseLines: [{ account: { fullName: "Freight" }, amount: 11000, taxAmount: 900, taxCode: "NCG" }] }))]);
    expect(toPayableTxns(gross)[0]).toMatchObject({ total: 11000, lines: [{ amount: 11000, taxAmount: 1000 }] });
    const [creditNote] = send(company, [vendorCreditAddRq(credit({ vendor: { fullName: "Plain Supplier" }, expenseLines: [{ account: { fullName: "Electricity" }, amount: 5000, taxAmount: 499, taxCode: "NCG" }] }))]);
    expect(toPayableTxns(creditNote)[0]).toMatchObject({ total: 5500, lines: [{ taxAmount: 500 }] });
  });

  it("ignores the TaxAmount there even on a GST-free code, where it works the GST out as nil", () => {
    const company = new FakeCompanyFile(fullSeed);
    const [rs] = send(company, [billAddRq(bill({ vendor: { fullName: "Plain Supplier" }, expenseLines: [{ account: { fullName: "Electricity" }, amount: 10000, taxAmount: 1000, taxCode: "NCF" }] }))]);
    expect(rs.statusCode).toBe(0);
    expect(toPayableTxns(rs)[0]).toMatchObject({ total: 10000, lines: [{ taxCode: "NCF", taxAmount: 0 }] });
  });

  it("uses the supplier's default tax code for a line that names none", () => {
    const company = new FakeCompanyFile(fullSeed);
    const [rs] = send(company, [billAddRq(bill({ vendor: { fullName: "Defaulted Supplier" }, expenseLines: [{ account: { fullName: "Freight" }, amount: 10000 }] }))]);
    expect(toPayableTxns(rs)[0]).toMatchObject({ total: 11000, lines: [{ taxCode: "NCG", taxAmount: 1000 }] });
  });
});

describe("a TaxAmount where no GST can be posted", () => {
  // The request builders refuse a GST amount with no tax code, so these go in as raw qbXML: the fake has to answer
  // them for whatever else might send one.
  const rawBill = (line: string, vendor = "Quoll Stationery"): string =>
    `<BillAddRq requestID="t"><BillAdd><VendorRef><FullName>${vendor}</FullName></VendorRef><TxnDate>2026-07-01</TxnDate><RefNumber>RAW-1</RefNumber>${line}</BillAdd></BillAddRq>`;
  const expense = (account: string, rest: string): string => `<ExpenseLineAdd><AccountRef><FullName>${account}</FullName></AccountRef><Amount>100.00</Amount>${rest}</ExpenseLineAdd>`;
  const code = (name: string): string => `<SalesTaxCodeRef><FullName>${name}</FullName></SalesTaxCodeRef>`;

  // It used to answer status 0 with a total of 100.00: the $10.00 of GST was dropped without a word.
  it("does not pretend to know what Reckon does with a GST amount on a line with no tax code anywhere", () => {
    const company = newCompany();
    const [rs] = sendRaw(company, rawBill(expense("Insurance", "<TaxAmount>10.00</TaxAmount>")));
    expect(rs).toMatchObject({ name: "BillAddRs", requestId: "t", statusCode: 3250, statusSeverity: "Error" });
    expect(rs.statusMessage).toContain("FakeCompanyFile does not emulate a TaxAmount (10.00) on a line that has no tax code");
    expect(rs.rets).toEqual([]);
    expect(company.bills).toHaveLength(0);
  });

  it("says the same for an item with no purchase tax code, for a negative amount and for a credit", () => {
    const company = newCompany({ items: [{ fullName: "Sundries", itemType: "Service" }] });
    const item = '<ItemLineAdd><ItemRef><FullName>Sundries</FullName></ItemRef><Amount>100.00</Amount><TaxAmount>10.00</TaxAmount></ItemLineAdd>';
    const responses = sendRaw(
      company,
      rawBill(item) +
        rawBill(expense("Insurance", "<TaxAmount>-0.01</TaxAmount>")) +
        `<VendorCreditAddRq requestID="c"><VendorCreditAdd><VendorRef><FullName>Quoll Stationery</FullName></VendorRef>${expense("Insurance", "<TaxAmount>10.00</TaxAmount>")}</VendorCreditAdd></VendorCreditAddRq>`,
    );
    expect(responses.map((r) => r.statusCode)).toEqual([3250, 3250, 3250]);
    expect(company.bills).toHaveLength(0);
    expect(company.vendorCredits).toHaveLength(0);
  });

  it("takes a TaxAmount of 0.00 on such a line, which says nothing the line did not", () => {
    const company = newCompany();
    const [rs] = sendRaw(company, rawBill(expense("Insurance", "<TaxAmount>0.00</TaxAmount>")));
    expect(rs.statusCode).toBe(0);
    expect(toPayableTxns(rs)[0]).toMatchObject({ total: 10000, lines: [{ taxCode: null, taxAmount: null }] });
  });

  // Reckon's Desktop FAQ: for a GST-free line "you would not set a tax amount". What happens if one is sent anyway is
  // not written down. The fake used to keep it for a 0% code and drop it for a sales-only one.
  it.each([
    ["a 0% code", "NCF", "carries no GST (0%)"],
    ["an input-taxed code", "INP", "carries no GST (0%)"],
    ["a sales-only code", "EXP", "has no purchase tax item (it is for sales only)"],
  ])("does not pretend to know what Reckon does with a GST amount on %s", (_what, taxCode, why) => {
    const company = newCompany();
    const [rs] = send(company, [billAddRq(bill({ expenseLines: [{ account: { fullName: "Insurance" }, amount: 10000, taxAmount: 1000, taxCode }] }))]);
    expect(rs).toMatchObject({ statusCode: 3250, statusSeverity: "Error" });
    expect(rs.statusMessage).toContain(`FakeCompanyFile does not emulate a TaxAmount (10.00) on the tax code ${taxCode}, which ${why}`);
    expect(company.bills).toHaveLength(0);
  });

  it("takes 0.00 on those codes, as Reckon's own March 2022 sample sends it", () => {
    const company = newCompany();
    const [rs] = send(company, [
      billAddRq(
        bill({
          expenseLines: [
            { account: { fullName: "Insurance" }, amount: 10000, taxAmount: 0, taxCode: "NCF" },
            { account: { fullName: "Insurance" }, amount: 10000, taxAmount: 0, taxCode: "EXP" },
          ],
          itemLines: [{ item: { fullName: "Live Birds" }, amount: 10000, taxAmount: 0, taxCode: "NCF" }],
        }),
      ),
    ]);
    expect(rs.statusCode).toBe(0);
    expect(toPayableTxns(rs)[0]).toMatchObject({ total: 30000, lines: [{ taxAmount: 0 }, { taxAmount: 0 }, { taxAmount: 0 }] });
  });

  it("follows the known issue, not this rule, when the line falls back on a supplier's default code", () => {
    const seed: FakeCompanySeedInput = { vendors: [...DEFAULT_SEED.vendors, { name: "Defaulted Supplier", defaultTaxCode: "NCG" }] };
    // known issue on (the default): the supplier's default code applies and the amount sent is ignored
    const on = newCompany(seed);
    const [recalculated] = sendRaw(on, rawBill(expense("Insurance", "<TaxAmount>9.99</TaxAmount>"), "Defaulted Supplier"));
    expect(toPayableTxns(recalculated)[0]).toMatchObject({ total: 11000, lines: [{ taxCode: "NCG", taxAmount: 1000 }] });
    // off: the supplier's default code still applies (assumed), and the amount sent is kept
    const off = newCompany(seed, { ignoreTaxAmountWhenDefaultTaxCode: false });
    const [kept] = sendRaw(off, rawBill(expense("Insurance", "<TaxAmount>9.99</TaxAmount>"), "Defaulted Supplier"));
    expect(toPayableTxns(kept)[0]).toMatchObject({ total: 10999, lines: [{ taxCode: "NCG", taxAmount: 999 }] });
  });
});

describe("classes while the company file has class tracking switched off", () => {
  // The fake used to look the class up and save it as if tracking were on. What Reckon does is not documented.
  it("answers a ClassRef with an error that says it is not emulated, on expense and item lines, bills and credits", () => {
    const company = newCompany({ preferences: { usingClassTracking: false } });
    const responses = send(company, [
      billAddRq(bill({ requestId: "expense", expenseLines: [{ account: { fullName: "Insurance" }, amount: 100, class: { fullName: "Processing" } }] })),
      billAddRq(bill({ requestId: "item", expenseLines: [], itemLines: [{ item: { fullName: "Fuel Levy" }, amount: 100, class: { fullName: "Distribution" } }] })),
      vendorCreditAddRq(credit({ requestId: "credit", expenseLines: [{ account: { fullName: "Insurance" }, amount: 100, class: { fullName: "Processing" } }] })),
      // a class that does not exist gets the same answer: the fake does not get as far as looking it up
      billAddRq(bill({ requestId: "unknown", expenseLines: [{ account: { fullName: "Insurance" }, amount: 100, class: { fullName: "Night Shift" } }] })),
    ]);
    expect(responses.map((r) => [r.requestId, r.statusCode, r.statusSeverity])).toEqual([
      ["expense", 3250, "Error"],
      ["item", 3250, "Error"],
      ["credit", 3250, "Error"],
      ["unknown", 3250, "Error"],
    ]);
    expect(responses[0].statusMessage).toContain("FakeCompanyFile does not emulate a ClassRef while the company file has class tracking switched off");
    expect(company.bills).toHaveLength(0);
    expect(company.vendorCredits).toHaveLength(0);
  });

  it("still saves a bill that names no class", () => {
    const company = newCompany({ preferences: { usingClassTracking: false } });
    expect(send(company, [billAddRq(bill())])[0].statusCode).toBe(0);
    expect(company.bills).toHaveLength(1);
  });

  it("keeps classes working while tracking is on, which is the default company's setting", () => {
    const company = newCompany();
    const [rs] = send(company, [billAddRq(bill({ expenseLines: [{ account: { fullName: "Insurance" }, amount: 100, class: { fullName: "Processing" } }] }))]);
    expect(toPayableTxns(rs)[0].lines[0].class).toMatchObject({ fullName: "Processing" });
  });
});

describe("VendorCreditAdd", () => {
  it("stores the credit and reports its total, GST included, as CreditAmount", () => {
    const company = newCompany();
    const [rs] = send(company, [
      vendorCreditAddRq(
        credit({
          memo: "Damaged cartons returned",
          expenseLines: [
            { account: { fullName: "Cost of Goods Sold:Packaging" }, amount: 5000, taxCode: "NCG" },
            { account: { fullName: "Cost of Goods Sold:Live Birds" }, amount: 2500, taxCode: "NCF" },
          ],
          itemLines: [{ item: { fullName: "Fuel Levy" }, quantity: 1, amount: 300, taxAmount: 30, taxCode: "NCG" }],
        }),
      ),
    ]);
    expect(rs).toMatchObject({ name: "VendorCreditAddRs", requestId: "credit-1", statusCode: 0, statusSeverity: "Info", statusMessage: "Status OK" });
    expect(rs.rets[0].name).toBe("VendorCreditRet");
    expect(rs.rets[0].value.CreditAmount).toBe("83.30");
    const [ret] = toPayableTxns(rs);
    expect(ret).toMatchObject({ type: "VendorCredit", total: 8330, refNumber: "CN-501", memo: "Damaged cartons returned", dueDate: null, isTaxIncluded: false, isPaid: null });
    expect(ret.lines.map((l) => l.taxAmount)).toEqual([500, 0, 30]);
    expect(company.vendorCredits).toHaveLength(1);
    expect(company.vendorCredits[0]).toMatchObject({ type: "VendorCredit", txnId: ret.txnId, total: 8330 });
    expect(company.bills).toHaveLength(0);
  });

  it("takes gross amounts with IsTaxIncluded, the addition Reckon made in March 2022", () => {
    const company = newCompany();
    const [rs] = send(company, [vendorCreditAddRq(credit({ isTaxIncluded: true, expenseLines: [{ account: { fullName: "Cost of Goods Sold:Packaging" }, amount: 5500, taxCode: "NCG" }] }))]);
    const [ret] = toPayableTxns(rs);
    expect(ret).toMatchObject({ isTaxIncluded: true, total: 5500, lines: [{ amount: 5500, taxAmount: 500 }] });
  });

  it("answers the same errors as a bill, worded for a credit", () => {
    const company = newCompany();
    const responses = send(company, [
      vendorCreditAddRq(credit({ requestId: "v", vendor: { fullName: "Nobody" } })),
      vendorCreditAddRq(credit({ requestId: "i", vendor: { fullName: "Brolga Freight (old account)" } })),
    ]);
    expect(responses.map((r) => r.statusCode)).toEqual([3140, 3140]);
    expect(responses[0].statusMessage).toContain('invalid reference to QuickBooks Vendor "Nobody" in the VendorCredit.');
    expect(company.vendorCredits).toHaveLength(0);
  });

  it("keeps bills and credits apart: a bill query does not find a credit", () => {
    const company = newCompany();
    send(company, [vendorCreditAddRq(credit({ refNumber: "SAME" })), billAddRq(bill({ refNumber: "SAME" }))]);
    const [bills] = send(company, [billQueryRq({ requestId: "q", refNumber: "SAME" })]);
    expect(toPayableTxns(bills).map((t) => t.type)).toEqual(["Bill"]);
  });
});

describe("what the fake does not emulate", () => {
  it("says so with an error instead of pretending", () => {
    const company = newCompany();
    const [rs] = sendRaw(
      company,
      '<BillAddRq requestID="t"><BillAdd><VendorRef><FullName>Quoll Stationery</FullName></VendorRef><TermsRef><FullName>Net 30</FullName></TermsRef>' +
        "<ExpenseLineAdd><AccountRef><FullName>Insurance</FullName></AccountRef><Amount>1.00</Amount></ExpenseLineAdd></BillAdd></BillAddRq>",
    );
    expect(rs).toMatchObject({ requestId: "t", statusCode: 3250, statusSeverity: "Error" });
    expect(rs.statusMessage).toContain("FakeCompanyFile does not emulate <TermsRef>");
    expect(company.bills).toHaveLength(0);
  });
});
