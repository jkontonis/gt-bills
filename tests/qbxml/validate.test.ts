import { describe, expect, it } from "vitest";
import { REQUEST_NAMES, inspectRequest, requestSpec, serializeQbxml, validateQbxmlDocument, validateRequest, valueFormatProblem } from "@/lib/reckon/qbxml";
import type { ProblemKind, SpecElement, SpecParticle, XmlNode } from "@/lib/reckon/qbxml";

/** Shorthand for writing request trees by hand: el("A", "text") or el("A", [children]). */
function el(name: string, content?: string | XmlNode[], attrs?: Record<string, string>): XmlNode {
  const node: XmlNode = { name };
  if (attrs) node.attrs = attrs;
  if (typeof content === "string") node.text = content;
  else if (content) node.children = content;
  return node;
}

const ref = (name: string, fullName: string): XmlNode => el(name, [el("FullName", fullName)]);

function billAdd(children: XmlNode[]): XmlNode {
  return el("BillAddRq", [el("BillAdd", children)], { requestID: "1" });
}

const vendor = ref("VendorRef", "Quoll Stationery");
const expense = (extra: XmlNode[] = []): XmlNode => el("ExpenseLineAdd", [ref("AccountRef", "Office Supplies"), el("Amount", "10.00"), ...extra]);

function kinds(node: XmlNode): ProblemKind[] {
  return inspectRequest(node).map((p) => p.kind);
}

describe("validateRequest: a good request", () => {
  it("has no problems", () => {
    expect(validateRequest(billAdd([vendor, el("TxnDate", "2026-07-01"), el("RefNumber", "INV-1"), expense()]))).toEqual([]);
  });

  it("accepts optional elements in spec order, including ones the builders never send", () => {
    const node = billAdd([
      vendor,
      ref("APAccountRef", "Accounts Payable"),
      el("TxnDate", "2026-07-01"),
      el("DueDate", "2026-07-31"),
      el("RefNumber", "INV-1"),
      ref("TermsRef", "Net 30"),
      el("Memo", "memo"),
      el("IsTaxIncluded", "1"),
      ref("SalesTaxCodeRef", "NCG"),
      el("LinkToTxnID", "1A-1700000000"),
      el("LinkToTxnID", "1B-1700000000"),
      el("ExpenseLineAdd", [ref("AccountRef", "A"), el("Amount", "1.00"), el("TaxAmount", "0.10"), el("Memo", "m"), ref("CustomerRef", "C"), ref("ClassRef", "K"), ref("SalesTaxCodeRef", "NCG"), el("BillableStatus", "NotBillable")]),
      el("ItemLineAdd", [ref("ItemRef", "I"), el("Desc", "d"), el("Quantity", "1.5"), el("Cost", "2.12345"), el("Amount", "3.19"), el("TaxAmount", "0.32"), ref("ClassRef", "K"), ref("SalesTaxCodeRef", "NCG")]),
    ]);
    expect(validateRequest(node)).toEqual([]);
  });

  it("lets item lines and item group lines be mixed in any order (a repeating choice)", () => {
    const item = el("ItemLineAdd", [ref("ItemRef", "I"), el("Amount", "1.00")]);
    const group = el("ItemGroupLineAdd", [ref("ItemGroupRef", "G")]);
    expect(validateRequest(billAdd([vendor, item, group, item, group, group]))).toEqual([]);
  });

  it("accepts an empty date range filter and a bare request", () => {
    expect(validateRequest(el("BillQueryRq", [el("TxnDateRangeFilter", [])], { requestID: "1" }))).toEqual([]);
    expect(validateRequest(el("BillQueryRq"))).toEqual([]);
    expect(validateRequest(el("CompanyQueryRq", undefined, { requestID: "1" }))).toEqual([]);
  });

  it("accepts the two additions Reckon documents beyond Intuit's 6.1 spec", () => {
    const credit = el("VendorCreditAddRq", [el("VendorCreditAdd", [vendor, el("TxnDate", "2026-07-01"), el("RefNumber", "CN-1"), el("Memo", "m"), el("IsTaxIncluded", "true"), expense()])]);
    expect(validateRequest(credit)).toEqual([]);
    expect(validateRequest(el("TxnDelRq", [el("TxnDelType", "Transfer"), el("TxnID", "1A-1700000000")]))).toEqual([]);
  });
});

describe("validateRequest: what it catches", () => {
  it("an unknown request type", () => {
    const problems = inspectRequest(el("SupplierQueryRq"));
    expect(problems.map((p) => p.kind)).toEqual(["unknown-request"]);
    expect(problems[0].message).toMatch(/SupplierQueryRq.*not a request this app sends/);
  });

  it("an unknown element", () => {
    const problems = inspectRequest(billAdd([vendor, el("Discount", "1.00"), expense()]));
    expect(problems.map((p) => p.kind)).toEqual(["unknown-element"]);
    expect(problems[0].message).toBe("BillAddRq/BillAdd: <Discount> is not an element of <BillAdd> in qbXML 6.1 (AU).");
  });

  it("an element that only exists in later qbXML versions", () => {
    // ExchangeRate arrived with multi-currency in version 8
    expect(kinds(billAdd([vendor, el("ExchangeRate", "1.5"), expense()]))).toEqual(["unknown-element"]);
  });

  it("an element name in the wrong case, with a hint", () => {
    const problems = inspectRequest(billAdd([vendor, el("Refnumber", "INV-1"), expense()]));
    expect(problems[0].kind).toBe("unknown-element");
    expect(problems[0].message).toMatch(/case-sensitive: did you mean <RefNumber>\?/);
  });

  it("elements in the wrong order", () => {
    const problems = inspectRequest(billAdd([vendor, el("RefNumber", "INV-1"), el("TxnDate", "2026-07-01"), expense()]));
    expect(problems.map((p) => p.kind)).toEqual(["order"]);
    expect(problems[0].message).toBe("BillAddRq/BillAdd: <TxnDate> is out of order; inside <BillAdd> it must come before <RefNumber>.");
  });

  it("an expense line after an item line", () => {
    const item = el("ItemLineAdd", [ref("ItemRef", "I"), el("Amount", "1.00")]);
    expect(kinds(billAdd([vendor, item, expense()]))).toEqual(["order"]);
  });

  it("wrong order inside a line", () => {
    expect(kinds(billAdd([vendor, el("ExpenseLineAdd", [el("Amount", "1.00"), ref("AccountRef", "A")])]))).toEqual(["order"]);
    expect(kinds(billAdd([vendor, el("ExpenseLineAdd", [ref("AccountRef", "A"), el("Amount", "1.00"), ref("SalesTaxCodeRef", "NCG"), el("TaxAmount", "0.10")])]))).toEqual(["order"]);
  });

  it("a missing required element", () => {
    const problems = inspectRequest(billAdd([el("TxnDate", "2026-07-01"), expense()]));
    expect(problems.map((p) => p.kind)).toEqual(["missing"]);
    expect(problems[0].element).toBe("VendorRef");
    expect(problems[0].message).toBe("BillAddRq/BillAdd: required element <VendorRef> is missing from <BillAdd>.");
    expect(kinds(el("BillAddRq"))).toEqual(["missing"]);
    expect(kinds(el("TxnDelRq", [el("TxnDelType", "Bill")]))).toEqual(["missing"]);
    expect(kinds(el("VendorAddRq", [el("VendorAdd", [el("CompanyName", "X")])]))).toEqual(["missing"]);
  });

  it("a required choice left empty", () => {
    const problems = inspectRequest(el("BillQueryRq", [el("EntityFilter", [])]));
    expect(problems.map((p) => p.kind)).toEqual(["missing"]);
    expect(problems[0].message).toMatch(/<EntityFilter> needs one of: ListID \| FullName \| ListIDWithChildren \| FullNameWithChildren/);
  });

  it("too many occurrences", () => {
    const problems = inspectRequest(billAdd([vendor, el("RefNumber", "A"), el("RefNumber", "B"), expense()]));
    expect(problems.map((p) => p.kind)).toEqual(["too-many"]);
    expect(problems[0].message).toBe("BillAddRq/BillAdd: <RefNumber> appears 2 times in <BillAdd>; it is allowed only once.");
    expect(kinds(el("BillAddRq", [el("BillAdd", [vendor, expense()]), el("BillAdd", [vendor, expense()])]))).toEqual(["too-many"]);
  });

  it("text that is too long, counted against the element's own limit", () => {
    const problems = inspectRequest(billAdd([vendor, el("RefNumber", "INV-00000000000000001"), expense()]));
    expect(problems.map((p) => p.kind)).toEqual(["max-length"]);
    expect(problems[0].message).toBe('BillAddRq/BillAdd/RefNumber: "INV-00000000000000001" is 21 characters long; Reckon allows 20 at most in <RefNumber>.');
    expect(kinds(billAdd([ref("VendorRef", "V".repeat(41)), expense()]))).toEqual([]);
    expect(kinds(billAdd([ref("VendorRef", "V".repeat(42)), expense()]))).toEqual(["max-length"]);
    expect(kinds(billAdd([vendor, expense([ref("SalesTaxCodeRef", "TOOLONG")])]))).toEqual(["max-length"]);
    expect(kinds(el("VendorAddRq", [el("VendorAdd", [el("Name", "N".repeat(42))])]))).toEqual(["max-length"]);
  });

  it("a value outside an enumeration", () => {
    const problems = inspectRequest(el("VendorQueryRq", [el("ActiveStatus", "Everything")]));
    expect(problems.map((p) => p.kind)).toEqual(["enum"]);
    expect(problems[0].message).toMatch(/"Everything" is not one of the values <ActiveStatus> accepts \(ActiveOnly, InactiveOnly, All\)/);
    expect(kinds(el("TxnDelRq", [el("TxnDelType", "bill"), el("TxnID", "1A-1700000000")]))).toEqual(["enum"]);
    // values Intuit marks private are not offered
    expect(kinds(el("TxnDelRq", [el("TxnDelType", "PayrollPriorPayment"), el("TxnID", "1A-1700000000")]))).toEqual(["enum"]);
  });

  const badValues: Array<[string, XmlNode]> = [
    ["an amount with a thousands separator", billAdd([vendor, el("ExpenseLineAdd", [ref("AccountRef", "A"), el("Amount", "1,234.50")])])],
    ["an amount with three decimals", billAdd([vendor, el("ExpenseLineAdd", [ref("AccountRef", "A"), el("Amount", "1.234")])])],
    ["an amount with a currency sign", billAdd([vendor, el("ExpenseLineAdd", [ref("AccountRef", "A"), el("Amount", "$5.00")])])],
    ["an amount with an exponent", billAdd([vendor, el("ExpenseLineAdd", [ref("AccountRef", "A"), el("Amount", "1e3")])])],
    ["an empty amount", billAdd([vendor, el("ExpenseLineAdd", [ref("AccountRef", "A"), el("Amount", "")])])],
    ["a tax amount that is not a number", billAdd([vendor, expense([el("TaxAmount", "ten")])])],
    ["a date in Australian order", billAdd([vendor, el("TxnDate", "01/07/2026"), expense()])],
    ["a date that does not exist", billAdd([vendor, el("TxnDate", "2026-02-30"), expense()])],
    ["a date with a time on it", billAdd([vendor, el("DueDate", "2026-07-01T00:00:00"), expense()])],
    ["a date-time ending in Z", el("VendorQueryRq", [el("FromModifiedDate", "2026-07-01T00:00:00Z")])],
    ["a date-time with an impossible hour", el("VendorQueryRq", [el("FromModifiedDate", "2026-07-01T25:00:00")])],
    ["a boolean written yes", billAdd([vendor, el("IsTaxIncluded", "yes"), expense()])],
    ["a boolean in capitals", el("BillQueryRq", [el("IncludeLineItems", "TRUE")])],
    ["a whole number with decimals", el("VendorQueryRq", [el("MaxReturned", "10.5")])],
    ["a whole number that is not a number", el("BillQueryRq", [el("MaxReturned", "all")])],
    ["a quantity with six decimals", billAdd([vendor, el("ItemLineAdd", [ref("ItemRef", "I"), el("Quantity", "1.123456")])])],
    ["a quantity with an exponent", billAdd([vendor, el("ItemLineAdd", [ref("ItemRef", "I"), el("Quantity", "1e-7")])])],
    ["a price that is not a number", billAdd([vendor, el("ItemLineAdd", [ref("ItemRef", "I"), el("Cost", "cheap")])])],
    ["a ListID that is not an ID", billAdd([el("VendorRef", [el("ListID", "Quoll Stationery")]), expense()])],
    ["a TxnID with a space in it", el("TxnDelRq", [el("TxnDelType", "Bill"), el("TxnID", "1A 1700000000")])],
    ["a GUID that is not one", el("CompanyQueryRq", [el("OwnerID", "abc")])],
  ];
  it.each(badValues)("a badly formatted value: %s", (_what, node) => {
    const problems = inspectRequest(node);
    expect(problems.map((p) => p.kind)).toEqual(["format"]);
    expect(problems[0].valueType).toBeDefined();
  });

  // "At most none" is never what a caller means. The fake company file used to answer it with "nothing matched", which a
  // duplicate check reads as "this bill is not in Reckon yet".
  const tooLow: Array<[string, string]> = [
    ["VendorQueryRq", "0"],
    ["VendorQueryRq", "-5"],
    ["VendorQueryRq", "00"],
    ["BillQueryRq", "0"],
    ["BillQueryRq", "-1"],
    ["VendorCreditQueryRq", "0"],
    ["AccountQueryRq", "0"],
    ["ItemQueryRq", "-0"],
    ["SalesTaxCodeQueryRq", "0"],
    ["ItemSalesTaxQueryRq", "0"],
    ["ClassQueryRq", "000"],
  ];
  it.each(tooLow)("a limit of less than one: %s with MaxReturned %s", (request, value) => {
    const problems = inspectRequest(el(request, [el("MaxReturned", value)], { requestID: "1" }));
    expect(problems.map((p) => p.kind)).toEqual(["format"]);
    expect(problems[0]).toMatchObject({ element: "MaxReturned", valueType: "INTTYPE", value });
    expect(problems[0].message).toBe(`${request}/MaxReturned: "${value}" is too low; <MaxReturned> needs a whole number of 1 or more.`);
  });

  it("a limit of one or more is fine, and other whole numbers are not held to it", () => {
    for (const value of ["1", "01", "25", "999999999"]) expect(validateRequest(el("BillQueryRq", [el("MaxReturned", value)])), value).toEqual([]);
    expect(valueFormatProblem("INTTYPE", "0")).toBeNull();
    expect(valueFormatProblem("INTTYPE", "-3")).toBeNull();
  });

  // The serialiser leaves these out of the document, so the value Reckon received would not be the value checked here.
  const unsendable: Array<[string, string, string]> = [
    ["U+FFFE", "\uFFFE", "U+FFFE"],
    ["U+FFFF", "\uFFFF", "U+FFFF"],
    ["half a surrogate pair", "\uD83D", "U+D83D"],
    ["a control character", "\u0001", "U+0001"],
  ];
  it.each(unsendable)("a character XML cannot carry: %s", (_what, bad, name) => {
    const problems = inspectRequest(billAdd([vendor, el("RefNumber", `INV-1${bad}23`), expense()]));
    expect(problems.map((p) => p.kind)).toEqual(["character"]);
    expect(problems[0]).toMatchObject({ element: "RefNumber", path: "BillAddRq/BillAdd/RefNumber", value: `INV-1${bad}23` });
    expect(problems[0].message).toBe(
      `BillAddRq/BillAdd/RefNumber: "INV-1\uFFFD23" holds a character XML cannot carry (${name}); it would be dropped on the way to Reckon, so <RefNumber> would not arrive as written.`,
    );
    // in a name, a memo, a tax code and an attribute alike
    expect(kinds(billAdd([ref("VendorRef", `Quoll${bad}`), expense()]))).toEqual(["character"]);
    expect(kinds(billAdd([vendor, el("Memo", `memo${bad}`), expense()]))).toEqual(["character"]);
    expect(kinds(billAdd([vendor, expense([ref("SalesTaxCodeRef", `NC${bad}`)])]))).toEqual(["character"]);
    expect(kinds(el("BillAddRq", [el("BillAdd", [vendor, expense()])], { requestID: `1${bad}` }))).toEqual(["character"]);
    // one problem per value: a bad character in a date is not also reported as a bad date
    expect(kinds(billAdd([vendor, el("TxnDate", `2026-07-01${bad}`), expense()]))).toEqual(["character"]);
  });

  it("characters XML can carry are no problem, whole emoji included", () => {
    expect(validateRequest(billAdd([ref("VendorRef", "Chook \u{1F414} Farm"), el("RefNumber", "INV-\u{1F414}"), el("Memo", "tab\there\nnew line – café"), expense()]))).toEqual([]);
  });

  it("names the value, the element and what was expected", () => {
    const problems = inspectRequest(billAdd([vendor, el("TxnDate", "01/07/2026"), expense()]));
    expect(problems[0].message).toBe('BillAddRq/BillAdd/TxnDate: "01/07/2026" is not a valid date; <TxnDate> needs a real date written yyyy-mm-dd.');
    expect(problems[0]).toMatchObject({ element: "TxnDate", valueType: "DATETYPE", value: "01/07/2026" });
  });

  it("more than one branch of a choice", () => {
    const problems = inspectRequest(el("BillQueryRq", [el("TxnID", "1A-1700000000"), el("RefNumber", "INV-1")]));
    expect(problems.map((p) => p.kind)).toEqual(["choice"]);
    expect(problems[0].message).toMatch(/<TxnID> and <RefNumber> cannot be used together in <BillQueryRq>/);
    // a direct lookup together with a filter from the other branch
    expect(kinds(el("BillQueryRq", [el("TxnID", "1A-1700000000"), el("MaxReturned", "5")]))).toEqual(["choice"]);
    expect(kinds(el("BillQueryRq", [el("ModifiedDateRangeFilter", []), el("TxnDateRangeFilter", [])]))).toEqual(["choice"]);
    expect(kinds(el("BillQueryRq", [el("TxnDateRangeFilter", [el("FromTxnDate", "2026-01-01"), el("DateMacro", "ThisMonth")])]))).toEqual(["choice"]);
    expect(kinds(el("BillQueryRq", [el("EntityFilter", [el("ListID", "80000001-1700000000"), el("FullName", "V")])]))).toEqual(["choice"]);
    expect(kinds(el("VendorQueryRq", [el("ListID", "80000001-1700000000"), el("ActiveStatus", "All")]))).toEqual(["choice"]);
  });

  it("several values in the one branch of a choice are fine where the spec repeats them", () => {
    expect(validateRequest(el("BillQueryRq", [el("TxnID", "1A-1700000000"), el("TxnID", "1B-1700000000")]))).toEqual([]);
    expect(validateRequest(el("VendorQueryRq", [el("FullName", "A"), el("FullName", "B")]))).toEqual([]);
    expect(kinds(el("BillQueryRq", [el("EntityFilter", [el("ListIDWithChildren", "80000001-1700000000"), el("ListIDWithChildren", "80000002-1700000000")])]))).toEqual(["too-many"]);
  });

  it("text where child elements are required", () => {
    const problems = inspectRequest(billAdd([el("VendorRef", "Quoll Stationery"), expense()]));
    expect(problems.map((p) => p.kind)).toEqual(["content"]);
    expect(problems[0].message).toBe('BillAddRq/BillAdd/VendorRef: <VendorRef> must contain child elements, not text (found "Quoll Stationery").');
  });

  it("child elements where a value is required", () => {
    const problems = inspectRequest(billAdd([vendor, el("RefNumber", [el("FullName", "INV-1")]), expense()]));
    expect(problems.map((p) => p.kind)).toEqual(["content"]);
    expect(problems[0].message).toMatch(/<RefNumber> holds a value, so it must contain text, not child elements/);
  });

  it("an attribute the element does not take", () => {
    expect(kinds(billAdd([el("VendorRef", [el("FullName", "V")], { useMacro: "x" }), expense()]))).toEqual(["attribute"]);
    expect(kinds(el("BillAddRq", [el("BillAdd", [vendor, expense()], { requestID: "1" })]))).toEqual(["attribute"]);
    // the ones the spec does define are fine
    expect(kinds(el("BillAddRq", [el("BillAdd", [vendor, expense()], { defMacro: "TxnID:new" })], { requestID: "1" }))).toEqual([]);
  });

  it("every problem in a request, not just the first", () => {
    const node = billAdd([el("RefNumber", "X".repeat(21)), el("TxnDate", "tomorrow"), el("Bogus", "1"), expense([el("Amount", "2.00")])]);
    expect(kinds(node).sort()).toEqual(["format", "max-length", "missing", "order", "too-many", "unknown-element"]);
  });

  it("gives each repeated line its own path", () => {
    const problems = inspectRequest(billAdd([vendor, expense(), el("ExpenseLineAdd", [ref("AccountRef", "A"), el("Amount", "x")])]));
    expect(problems[0].path).toBe("BillAddRq/BillAdd/ExpenseLineAdd[2]/Amount");
  });
});

describe("valueFormatProblem", () => {
  const good: Array<[Parameters<typeof valueFormatProblem>[0], string[]]> = [
    ["AMTTYPE", ["0", "12", "12.5", "12.50", "-12.05", "1234567890123.99"]],
    ["DATETYPE", ["2026-07-01", "2024-02-29"]],
    ["DATETIMETYPE", ["2026-07-01", "2026-07-01T09:30:00", "2026-07-01T09:30:00+10:00", "2026-07-01T23:59:59-08:00"]],
    ["BOOLTYPE", ["true", "false", "1", "0"]],
    ["INTTYPE", ["0", "25", "-3"]],
    ["QUANTYPE", ["1", "0.25", "-3.5", "1234567.12345"]],
    ["PRICETYPE", ["4", "4.125", "0.00001"]],
    ["PERCENTTYPE", ["10", "12.5", "0", "10%", "-2.5"]],
    ["IDTYPE", ["80000009-1643949500", "3B5-1071506403", "CD-1644272992"]],
    ["GUIDTYPE", ["0", "{6B063959-81B0-4622-85D6-F548C8CCB517}"]],
    ["STRTYPE", ["", "anything at all"]],
  ];
  it.each(good)("accepts valid %s values", (type, values) => {
    for (const value of values) expect(valueFormatProblem(type, value)).toBeNull();
  });

  const bad: Array<[Parameters<typeof valueFormatProblem>[0], string[]]> = [
    ["AMTTYPE", ["", "1,000.00", "1.234", "$5", "1e3", "12.", ".5", "+5", " 5", "five"]],
    ["DATETYPE", ["", "01/07/2026", "2026-7-1", "2026-02-30", "2025-02-29", "2026-13-01", "2026-07-01T00:00:00"]],
    ["DATETIMETYPE", ["", "2026-07-01T09:30", "2026-07-01 09:30:00", "2026-07-01T09:30:00Z", "2026-07-01T24:00:00", "2026-07-01T09:30:00.123", "2026-07-01T09:30:00+25:00"]],
    ["BOOLTYPE", ["", "TRUE", "True", "yes", "no", "2"]],
    ["INTTYPE", ["", "1.0", "1e3", "ten", "12345678901"]],
    ["QUANTYPE", ["", "1.123456", "1e5", "1,5", "abc"]],
    ["PRICETYPE", ["", "4.1234567", "$4", "four"]],
    ["PERCENTTYPE", ["", "ten", "10 %", "1e1", "%"]],
    ["IDTYPE", ["", "12345", "Quoll Stationery", "8000-", "-1700000000", "80000009 1643949500", "G0000009-1643949500"]],
    ["GUIDTYPE", ["", "1", "6B063959-81B0-4622-85D6-F548C8CCB517", "{6B063959}"]],
  ];
  it.each(bad)("refuses invalid %s values", (type, values) => {
    for (const value of values) expect(valueFormatProblem(type, value), `${type} "${value}"`).not.toBeNull();
  });
});

describe("validateQbxmlDocument", () => {
  const good = serializeQbxml([el("CompanyQueryRq", undefined, { requestID: "1" }), billAdd([vendor, expense()])]);

  it("passes a good document", () => {
    expect(validateQbxmlDocument(good)).toEqual([]);
  });

  it("says which request a problem is in", () => {
    const xml = serializeQbxml([el("CompanyQueryRq"), billAdd([expense()]), el("SupplierQueryRq")]);
    const problems = validateQbxmlDocument(xml);
    expect(problems).toHaveLength(2);
    expect(problems[0]).toMatch(/^Request 2: BillAddRq\/BillAdd: required element <VendorRef> is missing/);
    expect(problems[1]).toMatch(/^Request 3: SupplierQueryRq: <SupplierQueryRq> is not a request this app sends/);
  });

  it("reports text that is not well-formed XML as a problem instead of throwing", () => {
    expect(validateQbxmlDocument("<QBXML><QBXMLMsgsRq")[0]).toMatch(/^The document is not well-formed XML:/);
    expect(validateQbxmlDocument("")[0]).toMatch(/^The document is not well-formed XML:/);
    expect(validateQbxmlDocument(good.replace("Quoll Stationery", "Quoll & Stationery"))[0]).toMatch(/not well-formed/);
  });

  const envelopes: Array<[string, string, RegExp]> = [
    ["no XML declaration", good.replace('<?xml version="1.0"?>', ""), /must start with <\?xml version="1.0"\?>/],
    ["no qbxml instruction", good.replace('<?qbxml version="6.1"?>', ""), /<\?qbxml version="6.1"\?> instruction is missing/],
    ["the wrong qbXML version", good.replace('<?qbxml version="6.1"?>', '<?qbxml version="13.0"?>'), /says qbXML version "13.0"; Reckon Accounts speaks 6.1/],
    ["the wrong root element", "<?xml version=\"1.0\"?><?qbxml version=\"6.1\"?><Envelope/>", /root element must be <QBXML>/],
    ["a response instead of a request", good.replace(/QBXMLMsgsRq/g, "QBXMLMsgsRs"), /exactly one <QBXMLMsgsRq>/],
    ["no onError attribute", good.replace(' onError="continueOnError"', ""), /needs onError=/],
    ["an onError value Reckon does not have here", good.replace("continueOnError", "rollbackOnError"), /onError="rollbackOnError" is not supported/],
    ["no requests", '<?xml version="1.0"?><?qbxml version="6.1"?><QBXML><QBXMLMsgsRq onError="stopOnError"></QBXMLMsgsRq></QBXML>', /contains no requests/],
  ];
  it.each(envelopes)("catches %s", (_what, xml, message) => {
    expect(validateQbxmlDocument(xml).join("\n")).toMatch(message);
  });
});

describe("the generated specs", () => {
  it("cover exactly the fourteen requests the app sends", () => {
    expect([...REQUEST_NAMES].sort()).toEqual(
      [
        "AccountQueryRq",
        "BillAddRq",
        "BillQueryRq",
        "ClassQueryRq",
        "CompanyQueryRq",
        "ItemQueryRq",
        "ItemSalesTaxQueryRq",
        "PreferencesQueryRq",
        "SalesTaxCodeQueryRq",
        "TxnDelRq",
        "VendorAddRq",
        "VendorCreditAddRq",
        "VendorCreditQueryRq",
        "VendorQueryRq",
      ].sort(),
    );
    expect(requestSpec("BillModRq")).toBeNull();
  });

  /** Element names in document order, looking through choice and sequence groups. */
  function order(particles: SpecParticle[] | undefined): string[] {
    return (particles ?? []).flatMap((p) => ("group" in p ? order(p.children) : [p.name]));
  }

  function find(spec: SpecElement, path: string[]): SpecElement {
    let at = spec;
    for (const name of path) {
      const next = (function search(particles: SpecParticle[] | undefined): SpecElement | undefined {
        for (const p of particles ?? []) {
          if ("group" in p) {
            const inner = search(p.children);
            if (inner) return inner;
          } else if (p.name === name) return p;
        }
        return undefined;
      })(at.children);
      if (!next) throw new Error(`no <${name}> in <${at.name}>`);
      at = next;
    }
    return at;
  }

  // The element order below is copied by hand from the AU 6.1 trees of Intuit's OSR, as a second pair of eyes on
  // the generator: if these lists and the JSON ever disagree, one of them has been changed without the other.
  it("BillAdd has the AU 6.1 elements in the AU 6.1 order", () => {
    const spec = requestSpec("BillAddRq") as SpecElement;
    expect(order(spec.children)).toEqual(["BillAdd", "IncludeRetElement"]);
    expect(order(find(spec, ["BillAdd"]).children)).toEqual([
      "VendorRef",
      "APAccountRef",
      "TxnDate",
      "DueDate",
      "RefNumber",
      "TermsRef",
      "Memo",
      "IsTaxIncluded",
      "SalesTaxCodeRef",
      "LinkToTxnID",
      "ExpenseLineAdd",
      "ItemLineAdd",
      "ItemGroupLineAdd",
    ]);
    expect(order(find(spec, ["BillAdd", "ExpenseLineAdd"]).children)).toEqual(["AccountRef", "Amount", "TaxAmount", "Memo", "CustomerRef", "ClassRef", "SalesTaxCodeRef", "BillableStatus"]);
    expect(order(find(spec, ["BillAdd", "ItemLineAdd"]).children)).toEqual([
      "ItemRef",
      "Desc",
      "Quantity",
      "Cost",
      "Amount",
      "TaxAmount",
      "CustomerRef",
      "ClassRef",
      "SalesTaxCodeRef",
      "BillableStatus",
      "OverrideItemAccountRef",
      "LinkToTxn",
    ]);
    expect(find(spec, ["BillAdd", "RefNumber"])).toMatchObject({ type: "STRTYPE", maxLength: 20, min: 0, max: 1 });
    expect(find(spec, ["BillAdd", "Memo"])).toMatchObject({ maxLength: 4095 });
    expect(find(spec, ["BillAdd", "VendorRef"])).toMatchObject({ required: true, min: 1, max: 1 });
    expect(find(spec, ["BillAdd", "VendorRef", "FullName"])).toMatchObject({ maxLength: 41 });
    expect(find(spec, ["BillAdd", "ExpenseLineAdd"])).toMatchObject({ min: 0, max: null });
    expect(find(spec, ["BillAdd", "ExpenseLineAdd", "TaxAmount"])).toMatchObject({ type: "AMTTYPE" });
    expect(find(spec, ["BillAdd", "ExpenseLineAdd", "SalesTaxCodeRef", "FullName"])).toMatchObject({ maxLength: 6 });
    expect(find(spec, ["BillAdd", "ItemLineAdd", "Quantity"])).toMatchObject({ type: "QUANTYPE" });
  });

  it("VendorCreditAdd is the 6.1 element plus Reckon's IsTaxIncluded, and has no due date or terms", () => {
    const spec = requestSpec("VendorCreditAddRq") as SpecElement;
    expect(order(find(spec, ["VendorCreditAdd"]).children)).toEqual(["VendorRef", "APAccountRef", "TxnDate", "RefNumber", "Memo", "IsTaxIncluded", "ExpenseLineAdd", "ItemLineAdd", "ItemGroupLineAdd"]);
    expect(find(spec, ["VendorCreditAdd", "IsTaxIncluded"])).toMatchObject({ type: "BOOLTYPE", min: 0, max: 1 });
    expect(order(find(spec, ["VendorCreditAdd", "ExpenseLineAdd"]).children)).toEqual(["AccountRef", "Amount", "TaxAmount", "Memo", "CustomerRef", "ClassRef", "SalesTaxCodeRef", "BillableStatus"]);
  });

  it("the transaction queries have the AU 6.1 filters in order", () => {
    for (const name of ["BillQueryRq", "VendorCreditQueryRq"]) {
      const spec = requestSpec(name) as SpecElement;
      const names = order(spec.children);
      expect(names.slice(0, 2)).toEqual(["TxnID", "RefNumber"]);
      const tail = ["MaxReturned", "ModifiedDateRangeFilter", "TxnDateRangeFilter", "EntityFilter", "AccountFilter", "RefNumberFilter", "RefNumberRangeFilter"];
      expect(names.filter((n) => tail.includes(n))).toEqual(tail);
      expect(names.slice(-4)).toEqual(["IncludeLineItems", "IncludeLinkedTxns", "IncludeRetElement", "OwnerID"]);
      expect(order(find(spec, ["TxnDateRangeFilter"]).children)).toEqual(["FromTxnDate", "ToTxnDate", "DateMacro"]);
      expect(order(find(spec, ["EntityFilter"]).children)).toEqual(["ListID", "FullName", "ListIDWithChildren", "FullNameWithChildren"]);
      expect(order(find(spec, ["RefNumberRangeFilter"]).children)).toEqual(["FromRefNumber", "ToRefNumber"]);
    }
    expect(order((requestSpec("BillQueryRq") as SpecElement).children)).toContain("PaidStatus");
  });

  it("the list queries start with the lookups and then the filters, in order", () => {
    expect(order((requestSpec("VendorQueryRq") as SpecElement).children)).toEqual([
      "ListID",
      "FullName",
      "MaxReturned",
      "ActiveStatus",
      "FromModifiedDate",
      "ToModifiedDate",
      "NameFilter",
      "NameRangeFilter",
      "TotalBalanceFilter",
      "IncludeRetElement",
      "OwnerID",
    ]);
    for (const name of ["AccountQueryRq", "ItemQueryRq", "SalesTaxCodeQueryRq", "ItemSalesTaxQueryRq", "ClassQueryRq"]) {
      const names = order((requestSpec(name) as SpecElement).children);
      expect(names.slice(0, 6), name).toEqual(["ListID", "FullName", "MaxReturned", "ActiveStatus", "FromModifiedDate", "ToModifiedDate"]);
    }
  });

  it("VendorAdd and TxnDel match the AU 6.1 trees where the builders touch them", () => {
    const names = order(find(requestSpec("VendorAddRq") as SpecElement, ["VendorAdd"]).children);
    const used = ["Name", "IsActive", "CompanyName", "VendorAddress", "Phone", "AltPhone", "Fax", "Email", "Contact", "TermsRef", "CreditLimit", "VendorTaxIdent"];
    expect(names.filter((n) => used.includes(n))).toEqual(used);
    expect(find(requestSpec("VendorAddRq") as SpecElement, ["VendorAdd", "Name"])).toMatchObject({ required: true, maxLength: 41 });
    expect(find(requestSpec("VendorAddRq") as SpecElement, ["VendorAdd", "VendorTaxIdent"])).toMatchObject({ maxLength: 15 });
    expect(find(requestSpec("VendorAddRq") as SpecElement, ["VendorAdd", "Phone"])).toMatchObject({ maxLength: 21 });
    expect(names).not.toContain("SalesTaxCodeRef"); // a supplier's tax code only arrived in qbXML 8
    const del = requestSpec("TxnDelRq") as SpecElement;
    expect(order(del.children)).toEqual(["TxnDelType", "TxnID"]);
    expect(find(del, ["TxnDelType"]).enum).toEqual(expect.arrayContaining(["Bill", "VendorCredit", "Transfer"]));
  });
});
