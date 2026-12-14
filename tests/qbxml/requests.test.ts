import { describe, expect, it } from "vitest";
import {
  QbxmlBuildError,
  accountQueryRq,
  billAddRq,
  billQueryRq,
  classQueryRq,
  companyQueryRq,
  itemQueryRq,
  itemSalesTaxQueryRq,
  parseXmlDocument,
  preferencesQueryRq,
  salesTaxCodeQueryRq,
  serializeNode,
  serializeQbxml,
  txnDelRq,
  validateQbxmlDocument,
  validateRequest,
  vendorAddRq,
  vendorCreditAddRq,
  vendorCreditQueryRq,
  vendorQueryRq,
} from "@/lib/reckon/qbxml";
import type { BillAddInput, VendorCreditAddInput, XmlNode } from "@/lib/reckon/qbxml";

const HEAD = '<?xml version="1.0"?><?qbxml version="6.1"?><QBXML><QBXMLMsgsRq onError="continueOnError">';
const TAIL = "</QBXMLMsgsRq></QBXML>";

const bill: BillAddInput = {
  requestId: "bill-1",
  vendor: { listId: "80000012-1700000000", fullName: "not sent, because there is a ListID" },
  apAccount: { fullName: "Accounts Payable" },
  txnDate: "2026-07-01",
  dueDate: "2026-07-31",
  refNumber: "INV-1001",
  memo: "Smith & Sons <weekly> order",
  isTaxIncluded: false,
  expenseLines: [
    { account: { fullName: "Freight:Inbound" }, amount: 12050, taxAmount: 1205, memo: "Freight – café run", class: { fullName: "Distribution" }, taxCode: "NCG" },
    { account: { listId: "80000020-1700000000" }, amount: 4000, taxCode: "NCF" },
    { account: { fullName: "Repairs & Maintenance" }, amount: -550, taxAmount: -55, memo: `Credit for O'Brien's "call-out"`, taxCode: "NCG" },
  ],
  itemLines: [
    { item: { fullName: "Cartons:Carton 15kg" }, desc: "Carton 15kg", quantity: 2.5, amount: 9999, taxAmount: 1000, class: { listId: "80000030-1700000000" }, taxCode: "NCG" },
    { item: { listId: "80000041-1700000000" }, amount: 5 },
  ],
};

const credit: VendorCreditAddInput = {
  requestId: "credit-1",
  vendor: { fullName: "Café Délice Catering" },
  txnDate: "2026-07-15",
  refNumber: "CN-77",
  memo: "Returned goods",
  isTaxIncluded: true,
  expenseLines: [
    { account: { fullName: "Cleaning & Hygiene" }, amount: 11000, taxAmount: 1000, taxCode: "NCG" },
    { account: { fullName: "Utilities:Water" }, amount: 2500, taxCode: "NCF", class: { fullName: "Processing" } },
    { account: { fullName: "Cleaning & Hygiene" }, amount: -100, memo: "Rounding", taxCode: "NCF" },
  ],
  itemLines: [{ item: { fullName: "Fuel Levy" }, quantity: 1, amount: 330, taxAmount: 30, taxCode: "NCG" }],
};

describe("billAddRq", () => {
  it("builds the exact document for a bill with GST and GST-free lines, a negative line, classes and items", () => {
    const expected =
      HEAD +
      '<BillAddRq requestID="bill-1"><BillAdd>' +
      "<VendorRef><ListID>80000012-1700000000</ListID></VendorRef>" +
      "<APAccountRef><FullName>Accounts Payable</FullName></APAccountRef>" +
      "<TxnDate>2026-07-01</TxnDate><DueDate>2026-07-31</DueDate><RefNumber>INV-1001</RefNumber>" +
      "<Memo>Smith &amp; Sons &lt;weekly&gt; order</Memo><IsTaxIncluded>false</IsTaxIncluded>" +
      "<ExpenseLineAdd><AccountRef><FullName>Freight:Inbound</FullName></AccountRef><Amount>120.50</Amount><TaxAmount>12.05</TaxAmount>" +
      "<Memo>Freight &#8211; caf&#233; run</Memo><ClassRef><FullName>Distribution</FullName></ClassRef>" +
      "<SalesTaxCodeRef><FullName>NCG</FullName></SalesTaxCodeRef></ExpenseLineAdd>" +
      "<ExpenseLineAdd><AccountRef><ListID>80000020-1700000000</ListID></AccountRef><Amount>40.00</Amount>" +
      "<SalesTaxCodeRef><FullName>NCF</FullName></SalesTaxCodeRef></ExpenseLineAdd>" +
      "<ExpenseLineAdd><AccountRef><FullName>Repairs &amp; Maintenance</FullName></AccountRef><Amount>-5.50</Amount><TaxAmount>-0.55</TaxAmount>" +
      "<Memo>Credit for O&apos;Brien&apos;s &quot;call-out&quot;</Memo>" +
      "<SalesTaxCodeRef><FullName>NCG</FullName></SalesTaxCodeRef></ExpenseLineAdd>" +
      "<ItemLineAdd><ItemRef><FullName>Cartons:Carton 15kg</FullName></ItemRef><Desc>Carton 15kg</Desc><Quantity>2.5</Quantity>" +
      "<Amount>99.99</Amount><TaxAmount>10.00</TaxAmount><ClassRef><ListID>80000030-1700000000</ListID></ClassRef>" +
      "<SalesTaxCodeRef><FullName>NCG</FullName></SalesTaxCodeRef></ItemLineAdd>" +
      "<ItemLineAdd><ItemRef><ListID>80000041-1700000000</ListID></ItemRef><Amount>0.05</Amount></ItemLineAdd>" +
      "</BillAdd></BillAddRq>" +
      TAIL;
    const xml = serializeQbxml([billAddRq(bill)]);
    expect(xml).toBe(expected);
    expect(validateQbxmlDocument(xml)).toEqual([]);
  });

  it("round-trips awkward text through the document unchanged", () => {
    const doc = parseXmlDocument(serializeQbxml([billAddRq(bill)]));
    const add = doc.root.children?.[0].children?.[0].children?.[0] as XmlNode;
    const texts = (name: string): string[] => (add.children ?? []).filter((c) => c.name === "ExpenseLineAdd").flatMap((c) => (c.children ?? []).filter((k) => k.name === name).map((k) => k.text ?? ""));
    expect(add.children?.find((c) => c.name === "Memo")?.text).toBe("Smith & Sons <weekly> order");
    expect(texts("Memo")).toEqual(["Freight – café run", `Credit for O'Brien's "call-out"`]);
  });

  it("sends IsTaxIncluded whenever it is set, true or false, and leaves it out only when it is not set", () => {
    expect(serializeNode(billAddRq({ ...bill, isTaxIncluded: true }))).toContain("<IsTaxIncluded>true</IsTaxIncluded>");
    expect(serializeNode(billAddRq({ ...bill, isTaxIncluded: false }))).toContain("<IsTaxIncluded>false</IsTaxIncluded>");
    expect(serializeNode(billAddRq({ ...bill, isTaxIncluded: undefined }))).not.toContain("IsTaxIncluded");
  });

  it("sends TaxAmount only for the lines that have one, including a zero", () => {
    const xml = serializeNode(billAddRq({ ...bill, itemLines: [], expenseLines: [{ account: { fullName: "Insurance" }, amount: 100, taxAmount: 0 }, { account: { fullName: "Insurance" }, amount: 200 }] }));
    expect(xml.match(/<TaxAmount>/g)).toHaveLength(1);
    expect(xml).toContain("<Amount>1.00</Amount><TaxAmount>0.00</TaxAmount>");
  });

  it("leaves out the optional parts that were not given", () => {
    const xml = serializeNode(billAddRq({ requestId: "b", vendor: { fullName: "Quoll Stationery" }, txnDate: "2026-01-31", refNumber: "1", expenseLines: [{ account: { fullName: "Office Supplies" }, amount: 1 }], itemLines: [] }));
    expect(xml).toBe(
      '<BillAddRq requestID="b"><BillAdd><VendorRef><FullName>Quoll Stationery</FullName></VendorRef><TxnDate>2026-01-31</TxnDate><RefNumber>1</RefNumber>' +
        "<ExpenseLineAdd><AccountRef><FullName>Office Supplies</FullName></AccountRef><Amount>0.01</Amount></ExpenseLineAdd></BillAdd></BillAddRq>",
    );
  });

  it("writes amounts with integer maths: no float artefacts at any size", () => {
    const amounts: Array<[number, string]> = [
      [0, "0.00"],
      [1, "0.01"],
      [-1, "-0.01"],
      [10, "0.10"],
      [99, "0.99"],
      [100, "1.00"],
      [1005, "10.05"],
      [-1005, "-10.05"],
      [28999, "289.99"],
      [123456789, "1234567.89"],
      [999999999999, "9999999999.99"],
    ];
    for (const [cents, text] of amounts) {
      const xml = serializeNode(billAddRq({ ...bill, itemLines: [], expenseLines: [{ account: { fullName: "Insurance" }, amount: cents }] }));
      expect(xml).toContain(`<Amount>${text}</Amount>`);
    }
  });

  it("writes quantities as plain decimals with at most five places and no exponent", () => {
    const quantity = (q: number): string => {
      const xml = serializeNode(billAddRq({ ...bill, expenseLines: [], itemLines: [{ item: { fullName: "Live Birds" }, quantity: q, amount: 100 }] }));
      return /<Quantity>([^<]*)<\/Quantity>/.exec(xml)?.[1] ?? "";
    };
    expect(quantity(1)).toBe("1");
    expect(quantity(0.25)).toBe("0.25");
    expect(quantity(0.1 + 0.2)).toBe("0.3");
    expect(quantity(1234567.12345)).toBe("1234567.12345");
    expect(quantity(0.00001)).toBe("0.00001");
    expect(quantity(-3.5)).toBe("-3.5");
    expect(quantity(1e7)).toBe("10000000");
  });

  const refusals: Array<[string, Partial<BillAddInput>, RegExp]> = [
    ["a reference number over 20 characters", { refNumber: "INV-00000000000000001" }, /21 characters long; Reckon allows 20/],
    ["a missing reference number", { refNumber: "" }, /reference number is missing/],
    ["a reference number with a line break", { refNumber: "INV\n1" }, /control character/],
    ["a reference number with a trailing space", { refNumber: "INV-1 " }, /starts or ends with a space/],
    ["a date that is not ISO", { txnDate: "01/07/2026" }, /yyyy-mm-dd/],
    ["a date that does not exist", { txnDate: "2026-02-30" }, /real date/],
    ["a bad due date", { dueDate: "2026-13-01" }, /due date/],
    ["no lines at all", { expenseLines: [], itemLines: [] }, /no lines/],
    ["a supplier with neither ID nor name", { vendor: {} }, /neither a Reckon ID nor a name/],
    ["a supplier ID that is not a Reckon ID", { vendor: { listId: "12345" } }, /not a Reckon ID/],
    ["a supplier name over 41 characters", { vendor: { fullName: "A".repeat(42) } }, /42 characters long; Reckon allows 41/],
    ["an amount in dollars instead of cents", { expenseLines: [{ account: { fullName: "Insurance" }, amount: 12.5 }] }, /whole number of cents/],
    ["an amount that is not a number", { expenseLines: [{ account: { fullName: "Insurance" }, amount: Number.NaN }] }, /whole number of cents/],
    ["a fractional GST amount", { expenseLines: [{ account: { fullName: "Insurance" }, amount: 100, taxAmount: 9.09 }] }, /GST amount/],
    ["a tax code over 6 characters", { expenseLines: [{ account: { fullName: "Insurance" }, amount: 100, taxCode: "TOOLONG" }] }, /tax code/],
    ["an account with no ID or name", { expenseLines: [{ account: {}, amount: 100 }] }, /account on expense line 1/],
    ["a memo over 4095 characters", { memo: "x".repeat(4096) }, /4096 characters long; Reckon allows 4095/],
    ["a quantity that needs rounding", { itemLines: [{ item: { fullName: "Live Birds" }, quantity: 1 / 3, amount: 100 }] }, /five decimal places/],
    ["an infinite quantity", { itemLines: [{ item: { fullName: "Live Birds" }, quantity: Number.POSITIVE_INFINITY, amount: 100 }] }, /quantity/],
    ["a request id with a space", { requestId: "bill 1" }, /request id/],
    ["a missing request id", { requestId: "" }, /request id/],
  ];
  it.each(refusals)("refuses %s rather than sending something else", (_what, change, message) => {
    expect(() => billAddRq({ ...bill, ...change })).toThrow(QbxmlBuildError);
    expect(() => billAddRq({ ...bill, ...change })).toThrow(message);
  });
});

describe("vendorCreditAddRq", () => {
  it("builds the exact document for a tax-inclusive supplier credit", () => {
    const expected =
      HEAD +
      '<VendorCreditAddRq requestID="credit-1"><VendorCreditAdd>' +
      "<VendorRef><FullName>Caf&#233; D&#233;lice Catering</FullName></VendorRef>" +
      "<TxnDate>2026-07-15</TxnDate><RefNumber>CN-77</RefNumber><Memo>Returned goods</Memo><IsTaxIncluded>true</IsTaxIncluded>" +
      "<ExpenseLineAdd><AccountRef><FullName>Cleaning &amp; Hygiene</FullName></AccountRef><Amount>110.00</Amount><TaxAmount>10.00</TaxAmount>" +
      "<SalesTaxCodeRef><FullName>NCG</FullName></SalesTaxCodeRef></ExpenseLineAdd>" +
      "<ExpenseLineAdd><AccountRef><FullName>Utilities:Water</FullName></AccountRef><Amount>25.00</Amount>" +
      "<ClassRef><FullName>Processing</FullName></ClassRef><SalesTaxCodeRef><FullName>NCF</FullName></SalesTaxCodeRef></ExpenseLineAdd>" +
      "<ExpenseLineAdd><AccountRef><FullName>Cleaning &amp; Hygiene</FullName></AccountRef><Amount>-1.00</Amount><Memo>Rounding</Memo>" +
      "<SalesTaxCodeRef><FullName>NCF</FullName></SalesTaxCodeRef></ExpenseLineAdd>" +
      "<ItemLineAdd><ItemRef><FullName>Fuel Levy</FullName></ItemRef><Quantity>1</Quantity><Amount>3.30</Amount><TaxAmount>0.30</TaxAmount>" +
      "<SalesTaxCodeRef><FullName>NCG</FullName></SalesTaxCodeRef></ItemLineAdd>" +
      "</VendorCreditAdd></VendorCreditAddRq>" +
      TAIL;
    const xml = serializeQbxml([vendorCreditAddRq(credit)]);
    expect(xml).toBe(expected);
    expect(validateQbxmlDocument(xml)).toEqual([]);
  });

  it("has no due date to send", () => {
    const xml = serializeNode(vendorCreditAddRq({ ...credit, ...({ dueDate: "2026-08-01" } as object) }));
    expect(xml).not.toContain("DueDate");
  });

  it("refuses the same mistakes as a bill", () => {
    expect(() => vendorCreditAddRq({ ...credit, refNumber: "X".repeat(21) })).toThrow(QbxmlBuildError);
    expect(() => vendorCreditAddRq({ ...credit, expenseLines: [], itemLines: [] })).toThrow(/no lines/);
    expect(() => vendorCreditAddRq({ ...credit, txnDate: "15/07/2026" })).toThrow(QbxmlBuildError);
  });
});

describe("bill and supplier credit queries", () => {
  it("looks a transaction up by its Reckon ID", () => {
    expect(serializeNode(billQueryRq({ requestId: "q1", txnId: "1A2B-1700000000", includeLineItems: true }))).toBe(
      '<BillQueryRq requestID="q1"><TxnID>1A2B-1700000000</TxnID><IncludeLineItems>true</IncludeLineItems></BillQueryRq>',
    );
  });

  it("looks up by exact reference number alone", () => {
    expect(serializeNode(vendorCreditQueryRq({ requestId: "q2", refNumber: "CN-77" }))).toBe('<VendorCreditQueryRq requestID="q2"><RefNumber>CN-77</RefNumber></VendorCreditQueryRq>');
  });

  it("puts supplier, dates, reference number and a limit in the order the spec fixes", () => {
    const xml = serializeNode(
      billQueryRq({ requestId: "q3", refNumber: "INV-1001", vendor: { listId: "80000012-1700000000" }, txnDateFrom: "2026-01-01", txnDateTo: "2026-12-31", maxReturned: 25, includeLineItems: false }),
    );
    expect(xml).toBe(
      '<BillQueryRq requestID="q3"><MaxReturned>25</MaxReturned>' +
        "<TxnDateRangeFilter><FromTxnDate>2026-01-01</FromTxnDate><ToTxnDate>2026-12-31</ToTxnDate></TxnDateRangeFilter>" +
        "<EntityFilter><ListID>80000012-1700000000</ListID></EntityFilter>" +
        "<RefNumberRangeFilter><FromRefNumber>INV-1001</FromRefNumber><ToRefNumber>INV-1001</ToRefNumber></RefNumberRangeFilter></BillQueryRq>",
    );
  });

  it("filters on a supplier by name when there is no ID, and on an open-ended date range", () => {
    expect(serializeNode(billQueryRq({ requestId: "q4", vendor: { fullName: "Mallee Transport & Logistics" }, txnDateFrom: "2026-07-01" }))).toBe(
      '<BillQueryRq requestID="q4"><TxnDateRangeFilter><FromTxnDate>2026-07-01</FromTxnDate></TxnDateRangeFilter>' +
        "<EntityFilter><FullName>Mallee Transport &amp; Logistics</FullName></EntityFilter></BillQueryRq>",
    );
  });

  it("refuses combinations qbXML cannot express, and bad values", () => {
    expect(() => billQueryRq({ requestId: "q", txnId: "1A2B-1700000000", refNumber: "INV-1" })).toThrow(/cannot be combined/);
    expect(() => billQueryRq({ requestId: "q", txnId: "not-an-id" })).toThrow(/not a Reckon ID/);
    expect(() => billQueryRq({ requestId: "q", txnDateFrom: "2026-12-31", txnDateTo: "2026-01-01" })).toThrow(/after the end date/);
    expect(() => billQueryRq({ requestId: "q", maxReturned: 0 })).toThrow(/whole number of 1 or more/);
    expect(() => billQueryRq({ requestId: "q", maxReturned: 2.5 })).toThrow(QbxmlBuildError);
    expect(() => billQueryRq({ requestId: "q", refNumber: "X".repeat(21) })).toThrow(/20 at most/);
  });
});

describe("list queries", () => {
  it("builds a bare query", () => {
    expect(serializeNode(vendorQueryRq({ requestId: "v1" }))).toBe('<VendorQueryRq requestID="v1"/>');
  });

  it("puts the limit, active status and changed-since time in spec order", () => {
    expect(serializeNode(accountQueryRq({ requestId: "a1", fromModifiedDate: "2026-07-01T03:04:05.678Z", activeStatus: "All", maxReturned: 500 }))).toBe(
      '<AccountQueryRq requestID="a1"><MaxReturned>500</MaxReturned><ActiveStatus>All</ActiveStatus><FromModifiedDate>2026-07-01T03:04:05+00:00</FromModifiedDate></AccountQueryRq>',
    );
  });

  it("accepts a time with an offset and a bare date", () => {
    expect(serializeNode(itemQueryRq({ requestId: "i", fromModifiedDate: "2026-07-01T13:04:05+10:00" }))).toContain("<FromModifiedDate>2026-07-01T13:04:05+10:00</FromModifiedDate>");
    expect(serializeNode(classQueryRq({ requestId: "c", fromModifiedDate: "2026-07-01" }))).toContain("<FromModifiedDate>2026-07-01</FromModifiedDate>");
  });

  it("refuses a changed-since time or status it cannot write", () => {
    expect(() => vendorQueryRq({ requestId: "v", fromModifiedDate: "yesterday" })).toThrow(QbxmlBuildError);
    expect(() => vendorQueryRq({ requestId: "v", fromModifiedDate: "2026-02-30T00:00:00Z" })).toThrow(QbxmlBuildError);
    expect(() => vendorQueryRq({ requestId: "v", activeStatus: "Everything" as never })).toThrow(QbxmlBuildError);
    expect(() => vendorQueryRq({ requestId: "v", maxReturned: -1 })).toThrow(QbxmlBuildError);
  });

  it("builds the two requests that take no filters", () => {
    expect(serializeNode(preferencesQueryRq("p1"))).toBe('<PreferencesQueryRq requestID="p1"/>');
    expect(serializeNode(companyQueryRq("c1"))).toBe('<CompanyQueryRq requestID="c1"/>');
    expect(() => companyQueryRq("")).toThrow(QbxmlBuildError);
  });
});

describe("vendorAddRq and txnDelRq", () => {
  it("builds a new supplier with the fields in spec order and the ABN written the usual way", () => {
    expect(serializeNode(vendorAddRq({ requestId: "va", name: "Smith & Sons", abn: "11123456780", email: "ap@smith.example", phone: "03 5550 0199", companyName: "Smith & Sons Pty Ltd" }))).toBe(
      '<VendorAddRq requestID="va"><VendorAdd><Name>Smith &amp; Sons</Name><CompanyName>Smith &amp; Sons Pty Ltd</CompanyName>' +
        "<Phone>03 5550 0199</Phone><Email>ap@smith.example</Email><VendorTaxIdent>11 123 456 780</VendorTaxIdent></VendorAdd></VendorAddRq>",
    );
  });

  it("accepts an ABN typed with spaces and leaves out what is blank", () => {
    expect(serializeNode(vendorAddRq({ requestId: "va", name: "Smith", abn: "11 123 456 780", email: "", phone: "  " }))).toBe(
      '<VendorAddRq requestID="va"><VendorAdd><Name>Smith</Name><VendorTaxIdent>11 123 456 780</VendorTaxIdent></VendorAdd></VendorAddRq>',
    );
  });

  it("refuses names and ABNs Reckon would not take", () => {
    expect(() => vendorAddRq({ requestId: "va", name: "A".repeat(42) })).toThrow(/41 at most/);
    expect(() => vendorAddRq({ requestId: "va", name: "" })).toThrow(/missing/);
    expect(() => vendorAddRq({ requestId: "va", name: "Parent:Child" })).toThrow(/colon/);
    expect(() => vendorAddRq({ requestId: "va", name: "Smith", abn: "1112345678" })).toThrow(/11 digits/);
    expect(() => vendorAddRq({ requestId: "va", name: "Smith", abn: "11-123-456-780" })).toThrow(/11 digits/);
    expect(() => vendorAddRq({ requestId: "va", name: "Smith", phone: "1".repeat(22) })).toThrow(/21 at most/);
  });

  it("builds a delete for a bill or a supplier credit only", () => {
    expect(serializeNode(txnDelRq({ requestId: "d1", txnType: "Bill", txnId: "1A2B-1700000000" }))).toBe('<TxnDelRq requestID="d1"><TxnDelType>Bill</TxnDelType><TxnID>1A2B-1700000000</TxnID></TxnDelRq>');
    expect(serializeNode(txnDelRq({ requestId: "d2", txnType: "VendorCredit", txnId: "1A2C-1700000000" }))).toContain("<TxnDelType>VendorCredit</TxnDelType>");
    expect(() => txnDelRq({ requestId: "d", txnType: "Invoice" as never, txnId: "1A2B-1700000000" })).toThrow(QbxmlBuildError);
    expect(() => txnDelRq({ requestId: "d", txnType: "Bill", txnId: "" })).toThrow(QbxmlBuildError);
  });
});

describe("every builder's output is valid qbXML 6.1", () => {
  const built: Array<[string, XmlNode]> = [
    ["billAddRq", billAddRq(bill)],
    ["billAddRq (minimal)", billAddRq({ requestId: "b", vendor: { fullName: "V" }, txnDate: "2026-01-01", refNumber: "1", expenseLines: [{ account: { fullName: "A" }, amount: 0 }], itemLines: [] })],
    ["billAddRq (items only)", billAddRq({ requestId: "b", vendor: { fullName: "V" }, txnDate: "2026-01-01", refNumber: "1", expenseLines: [], itemLines: [{ item: { fullName: "I" }, amount: 1 }] })],
    ["vendorCreditAddRq", vendorCreditAddRq(credit)],
    ["billQueryRq by id", billQueryRq({ requestId: "q", txnId: "1A2B-1700000000" })],
    ["billQueryRq by ref", billQueryRq({ requestId: "q", refNumber: "INV-1" })],
    ["billQueryRq with everything", billQueryRq({ requestId: "q", refNumber: "INV-1", vendor: { fullName: "V" }, txnDateFrom: "2026-01-01", txnDateTo: "2026-01-31", maxReturned: 5, includeLineItems: true })],
    ["billQueryRq with nothing", billQueryRq({ requestId: "q" })],
    ["vendorCreditQueryRq", vendorCreditQueryRq({ requestId: "q", vendor: { listId: "80000012-1700000000" }, txnDateTo: "2026-01-31" })],
    ["vendorQueryRq", vendorQueryRq({ requestId: "l", activeStatus: "All", maxReturned: 100, fromModifiedDate: "2026-07-01T00:00:00Z" })],
    ["accountQueryRq", accountQueryRq({ requestId: "l", activeStatus: "ActiveOnly" })],
    ["itemQueryRq", itemQueryRq({ requestId: "l", activeStatus: "InactiveOnly" })],
    ["salesTaxCodeQueryRq", salesTaxCodeQueryRq({ requestId: "l" })],
    ["itemSalesTaxQueryRq", itemSalesTaxQueryRq({ requestId: "l", maxReturned: 1 })],
    ["classQueryRq", classQueryRq({ requestId: "l", fromModifiedDate: "2026-07-01" })],
    ["preferencesQueryRq", preferencesQueryRq("p")],
    ["companyQueryRq", companyQueryRq("c")],
    ["vendorAddRq", vendorAddRq({ requestId: "v", name: "New Supplier", companyName: "New Supplier Pty Ltd", abn: "11123456780", email: "a@b.example", phone: "0400 000 000" })],
    ["txnDelRq", txnDelRq({ requestId: "d", txnType: "VendorCredit", txnId: "1A2B-1700000000" })],
  ];

  it.each(built)("%s", (_name, node) => {
    expect(validateRequest(node)).toEqual([]);
    expect(node.attrs?.requestID).toBeTruthy();
    expect(node.name.endsWith("Rq")).toBe(true);
  });

  it("all of them together make one valid document", () => {
    expect(validateQbxmlDocument(serializeQbxml(built.map(([, node]) => node), { onError: "stopOnError" }))).toEqual([]);
  });
});
