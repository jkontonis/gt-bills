import { describe, expect, it } from "vitest";
import { DEFAULT_SEED, FakeCompanyError, FakeCompanyFile } from "@/lib/reckon/mock/company";
import {
  billAddRq,
  billQueryRq,
  companyQueryRq,
  parseQbxml,
  preferencesQueryRq,
  serializeQbxml,
  toPayableTxns,
  toVendors,
  txnDelRq,
  vendorAddRq,
  vendorCreditAddRq,
  vendorCreditQueryRq,
  vendorQueryRq,
} from "@/lib/reckon/qbxml";
import { bill, credit, envelope, newCompany, send, sendRaw } from "./helpers";

const NOT_PROCESSED = { statusCode: 3231, statusSeverity: "Error", statusMessage: "The request has not been processed.", rets: [] };

describe("the response document", () => {
  it("answers in the shape Reckon sends: no qbxml instruction, one Rs per Rq, status attributes in a fixed order", () => {
    const company = newCompany();
    const out = company.process(serializeQbxml([companyQueryRq("c-1"), billQueryRq({ requestId: "b-1" })]));
    expect(out.startsWith('<?xml version="1.0" ?>\n<QBXML>\n<QBXMLMsgsRs>\n')).toBe(true);
    expect(out.endsWith("</QBXMLMsgsRs>\n</QBXML>\n")).toBe(true);
    expect(out).not.toContain("<?qbxml");
    expect(out).toContain('<CompanyQueryRs requestID="c-1" statusCode="0" statusSeverity="Info" statusMessage="Status OK">');
    // an Rs with nothing in it is still an element
    expect(out).toMatch(/<BillQueryRs requestID="b-1" statusCode="1" statusSeverity="Info" statusMessage="[^"]+"\s*(\/>|><\/BillQueryRs>)/);
  });

  it("answers every request, in the order they were sent, each with its own requestID", () => {
    const company = newCompany();
    const responses = send(company, [
      preferencesQueryRq("z-9"),
      billAddRq(bill({ requestId: "a-1" })),
      vendorQueryRq({ requestId: "m-5", maxReturned: 1 }),
      vendorCreditAddRq(credit({ requestId: "a-0" })),
      billQueryRq({ requestId: "q-3" }),
      companyQueryRq("c-2"),
    ]);
    expect(responses.map((r) => [r.name, r.requestId, r.statusCode])).toEqual([
      ["PreferencesQueryRs", "z-9", 0],
      ["BillAddRs", "a-1", 0],
      ["VendorQueryRs", "m-5", 0],
      ["VendorCreditAddRs", "a-0", 0],
      ["BillQueryRs", "q-3", 0],
      ["CompanyQueryRs", "c-2", 0],
    ]);
  });

  it("does not invent a requestID when the request has none, and repeats a duplicated one as given", () => {
    const company = newCompany();
    const [none, first, second] = sendRaw(company, '<CompanyQueryRq/><CompanyQueryRq requestID="same"/><PreferencesQueryRq requestID="same"/>');
    expect(none).toMatchObject({ name: "CompanyQueryRs", requestId: null, statusCode: 0 });
    expect(first).toMatchObject({ name: "CompanyQueryRs", requestId: "same" });
    expect(second).toMatchObject({ name: "PreferencesQueryRs", requestId: "same" });
  });

  it("escapes awkward text on the way out so the answer is still XML", () => {
    const company = newCompany();
    const memo = `Tom & Jerry's <"best"> chooks > 5kg — café, 10 % off`;
    const [added] = send(company, [billAddRq(bill({ memo, refNumber: "A&B<1>" }))]);
    expect(added.statusCode).toBe(0);
    expect(toPayableTxns(added)[0]).toMatchObject({ memo, refNumber: "A&B<1>" });
    expect(company.bills[0]).toMatchObject({ memo, refNumber: "A&B<1>" });
    // and an error message that quotes the caller's text comes back whole as well
    const [refused] = send(company, [billAddRq(bill({ vendor: { fullName: `Smith & "Sons" <Pty>` } }))]);
    expect(refused.statusCode).toBe(3140);
    expect(refused.statusMessage).toContain(`Smith & "Sons" <Pty>`);
  });
});

describe("onError", () => {
  const good = (id: string, refNumber: string) => billAddRq(bill({ requestId: id, refNumber }));
  const bad = (id: string) => billAddRq(bill({ requestId: id, vendor: { fullName: "Nobody Pty Ltd" }, refNumber: "BAD" }));

  it("continueOnError: a failed request does not stop the ones after it", () => {
    const company = newCompany();
    const responses = send(company, [good("1", "A"), bad("2"), good("3", "C"), bad("4"), good("5", "E")], "continueOnError");
    expect(responses.map((r) => [r.requestId, r.statusCode, r.statusSeverity])).toEqual([
      ["1", 0, "Info"],
      ["2", 3140, "Error"],
      ["3", 0, "Info"],
      ["4", 3140, "Error"],
      ["5", 0, "Info"],
    ]);
    expect(company.bills.map((b) => b.refNumber)).toEqual(["A", "C", "E"]);
  });

  it("stopOnError: everything after the first failure is answered 'not processed' and nothing more is saved", () => {
    const company = newCompany();
    const responses = send(company, [good("1", "A"), bad("2"), good("3", "C"), billQueryRq({ requestId: "4" }), companyQueryRq("5")], "stopOnError");
    expect(responses).toHaveLength(5);
    expect(responses[0]).toMatchObject({ requestId: "1", statusCode: 0 });
    expect(responses[1]).toMatchObject({ requestId: "2", statusCode: 3140, statusSeverity: "Error" });
    expect(responses[2]).toMatchObject({ name: "BillAddRs", requestId: "3", ...NOT_PROCESSED });
    expect(responses[3]).toMatchObject({ name: "BillQueryRs", requestId: "4", ...NOT_PROCESSED });
    expect(responses[4]).toMatchObject({ name: "CompanyQueryRs", requestId: "5", ...NOT_PROCESSED });
    // what was saved before the failure stays saved: there is no rollback in qbXML
    expect(company.bills.map((b) => b.refNumber)).toEqual(["A"]);
  });

  it("stopOnError: a document with no failures runs to the end", () => {
    const company = newCompany();
    const responses = send(company, [good("1", "A"), good("2", "B"), good("3", "C")], "stopOnError");
    expect(responses.map((r) => r.statusCode)).toEqual([0, 0, 0]);
    expect(company.bills).toHaveLength(3);
  });

  it("stopOnError: a query that finds nothing is not a failure", () => {
    const company = newCompany();
    const responses = send(company, [billQueryRq({ requestId: "1", refNumber: "NOPE" }), good("2", "B")], "stopOnError");
    expect(responses.map((r) => [r.statusCode, r.statusSeverity])).toEqual([
      [1, "Info"],
      [0, "Info"],
    ]);
    expect(company.bills).toHaveLength(1);
  });

  it("stopOnError: a warning is not a failure either", () => {
    const company = newCompany();
    const responses = send(company, [billQueryRq({ requestId: "1", txnId: "FFFF-1700000000" }), good("2", "B")], "stopOnError");
    expect(responses.map((r) => [r.statusCode, r.statusSeverity])).toEqual([
      [500, "Warn"],
      [0, "Info"],
    ]);
  });

  it("stopOnError: an invalid request stops the document just as a refused one does", () => {
    const company = newCompany();
    const responses = sendRaw(company, '<BillQueryRq requestID="1"><MaxReturned>lots</MaxReturned></BillQueryRq><CompanyQueryRq requestID="2"/>', "stopOnError");
    expect(responses[0]).toMatchObject({ requestId: "1", statusSeverity: "Error" });
    expect(responses[1]).toMatchObject({ requestId: "2", ...NOT_PROCESSED });
  });
});

describe("requests that are not valid qbXML 6.1", () => {
  // what the builders would refuse to make, written by hand
  const QUOLL_BILL = "<VendorRef><FullName>Quoll Stationery</FullName></VendorRef><TxnDate>2026-07-01</TxnDate>";

  // A value that is too long or badly formatted sits in a document the SDK's parser can read, so the request gets an
  // error status of its own and the rest of the document runs.
  const badValues: Array<[string, string, number, string]> = [
    ["a text value that is too long", `<VendorAddRq requestID="x"><VendorAdd><Name>${"N".repeat(42)}</Name></VendorAdd></VendorAddRq>`, 3070, "Name"],
    ["a date that is not a date", '<BillQueryRq requestID="x"><TxnDateRangeFilter><FromTxnDate>01/07/2026</FromTxnDate></TxnDateRangeFilter></BillQueryRq>', 3020, "01/07/2026"],
    ["a date that does not exist", '<BillQueryRq requestID="x"><TxnDateRangeFilter><FromTxnDate>2026-02-30</FromTxnDate></TxnDateRangeFilter></BillQueryRq>', 3020, "2026-02-30"],
    [
      "an amount with a dollar sign",
      `<BillAddRq requestID="x"><BillAdd>${QUOLL_BILL}<ExpenseLineAdd><AccountRef><FullName>Office Supplies</FullName></AccountRef><Amount>$10.00</Amount></ExpenseLineAdd></BillAdd></BillAddRq>`,
      3030,
      "$10.00",
    ],
    ["a boolean that is not true or false", `<BillAddRq requestID="x"><BillAdd>${QUOLL_BILL}<IsTaxIncluded>yes</IsTaxIncluded></BillAdd></BillAddRq>`, 3010, "yes"],
    ["a count that is not a number", '<VendorQueryRq requestID="x"><MaxReturned>ten</MaxReturned></VendorQueryRq>', 3040, "ten"],
    // these three used to come back as "nothing matched", which a duplicate check reads as "not in Reckon yet"
    ["a limit of none on a list", '<VendorQueryRq requestID="x"><MaxReturned>0</MaxReturned></VendorQueryRq>', 3040, "too low"],
    ["a limit below none on a bill query", '<BillQueryRq requestID="x"><MaxReturned>-5</MaxReturned></BillQueryRq>', 3040, "too low"],
    ["a limit of none written 00", '<VendorCreditQueryRq requestID="x"><MaxReturned>00</MaxReturned></VendorCreditQueryRq>', 3040, "too low"],
  ];

  // A mistake in the structure is one the parser itself refuses. Reckon's Postman collection shows the whole document
  // answered with an HTTP 500 for a request type that does not exist; the fake does the same for any breach of the
  // schema (assumed). The codes here are what `malformedRequests: "status"` answers instead.
  const badStructure: Array<[string, string, number, string]> = [
    ["a value that is not one of the allowed ones", '<VendorQueryRq requestID="x"><ActiveStatus>Sometimes</ActiveStatus></VendorQueryRq>', 3210, "Sometimes"],
    ["a required element left out", '<TxnDelRq requestID="x"><TxnDelType>Bill</TxnDelType></TxnDelRq>', 3150, "TxnID"],
    ["elements in the wrong order", `<BillAddRq requestID="x"><BillAdd><TxnDate>2026-07-01</TxnDate><VendorRef><FullName>Quoll Stationery</FullName></VendorRef></BillAdd></BillAddRq>`, 3210, "out of order"],
    ["an element that does not belong", `<BillAddRq requestID="x"><BillAdd>${QUOLL_BILL}<Colour>red</Colour></BillAdd></BillAddRq>`, 3210, "Colour"],
    ["an element sent twice", `<BillAddRq requestID="x"><BillAdd>${QUOLL_BILL}<RefNumber>A</RefNumber><RefNumber>B</RefNumber></BillAdd></BillAddRq>`, 3210, "RefNumber"],
    ["two ways of looking up at once", '<BillQueryRq requestID="x"><TxnID>1A-1700000000</TxnID><RefNumber>INV-1</RefNumber></BillQueryRq>', 3210, "cannot be used together"],
    ["an attribute that does not belong", `<BillAddRq requestID="x"><BillAdd colour="red">${QUOLL_BILL}</BillAdd></BillAddRq>`, 3210, "colour"],
  ];

  it.each(badValues)("answers %s with an Error status and changes nothing", (_what, inner, code, mentions) => {
    const company = newCompany();
    const before = { vendors: company.vendors, bills: company.bills };
    const [rs, after] = sendRaw(company, `${inner}<CompanyQueryRq requestID="after"/>`);
    expect(rs).toMatchObject({ requestId: "x", statusCode: code, statusSeverity: "Error", rets: [] });
    expect(rs.statusMessage).toContain(mentions);
    expect(after).toMatchObject({ requestId: "after", statusCode: 0 }); // continueOnError: the next request still runs
    expect({ vendors: company.vendors, bills: company.bills }).toEqual(before);
  });

  // The fake used to answer these with a status too, and ran the rest: a valid BillAdd next to a broken one was saved,
  // where the real thing saves nothing and answers HTTP 500.
  describe.each(badStructure)("%s", (_what, inner, code, mentions) => {
    const good = serializeQbxml([billAddRq(bill({ requestId: "good", refNumber: "GOOD-1" }))]).replace(/^.*<QBXMLMsgsRq[^>]*>|<\/QBXMLMsgsRq>.*$/g, "");

    it.each(["continueOnError", "stopOnError"] as const)("refuses the whole document and runs none of it (%s)", (onError) => {
      const company = newCompany();
      for (const document of [`${good}${inner}`, `${inner}${good}`, inner]) {
        expect(() => company.process(envelope(document, onError))).toThrow(FakeCompanyError);
        expect(() => company.process(envelope(document, onError))).toThrow(/QuickBooks found an error when parsing the provided XML text stream\. Request \d: /);
      }
      expect(() => company.process(envelope(`${good}${inner}`, onError))).toThrow(/Request 2: /);
      expect(() => company.process(envelope(`${good}${inner}`, onError))).toThrow(mentions);
      expect(company.bills).toEqual([]);
      expect(company.vendors).toHaveLength(DEFAULT_SEED.vendors.length);
      // the company file is none the worse for it: the good request on its own is saved
      expect(sendRaw(company, good)[0]).toMatchObject({ requestId: "good", statusCode: 0 });
      expect(company.bills.map((b) => b.refNumber)).toEqual(["GOOD-1"]);
    });

    it('gets an Error status of its own, and the rest runs, only when asked for with malformedRequests: "status"', () => {
      const company = newCompany({}, { malformedRequests: "status" });
      const [before, rs, after] = sendRaw(company, `${good}${inner}<CompanyQueryRq requestID="after"/>`);
      expect(before).toMatchObject({ requestId: "good", statusCode: 0 });
      expect(rs).toMatchObject({ requestId: "x", statusCode: code, statusSeverity: "Error", rets: [] });
      expect(rs.statusMessage).toContain(mentions);
      expect(after).toMatchObject({ requestId: "after", statusCode: 0 });
      expect(company.bills.map((b) => b.refNumber)).toEqual(["GOOD-1"]);
    });
  });

  it("every one of those codes is in the 3000 range", () => {
    for (const [, , code] of [...badValues, ...badStructure]) {
      expect(code).toBeGreaterThanOrEqual(3000);
      expect(code).toBeLessThan(4000);
    }
  });

  it("refuses the whole document by default, and says so in its options", () => {
    expect(new FakeCompanyFile().options).toMatchObject({ malformedRequests: "reject", warnOnMissingId: true, ignoreTaxAmountWhenDefaultTaxCode: true });
    const company = newCompany();
    const wrongOrder = '<BillAddRq requestID="1"><BillAdd><TxnDate>2026-07-01</TxnDate><VendorRef><FullName>Quoll Stationery</FullName></VendorRef></BillAdd></BillAddRq>';
    expect(() => company.process(envelope(`<CompanyQueryRq requestID="0"/>${wrongOrder}`))).toThrow(FakeCompanyError);
    expect(() => company.process(envelope(`<CompanyQueryRq requestID="0"/>${wrongOrder}`))).toThrow(/Request 2: /);
    // a bad value in a well-formed request is still answered with a status, as the real thing does
    const [rs] = sendRaw(company, `<VendorAddRq requestID="x"><VendorAdd><Name>${"N".repeat(42)}</Name></VendorAdd></VendorAddRq>`);
    expect(rs).toMatchObject({ statusCode: 3070, statusSeverity: "Error" });
    // and a valid document is answered as usual
    expect(send(company, [companyQueryRq("ok")])[0].statusCode).toBe(0);
  });

  it("can be switched between the two between documents", () => {
    const company = newCompany();
    const broken = '<TxnDelRq requestID="1"><TxnDelType>Bill</TxnDelType></TxnDelRq>';
    expect(() => company.process(envelope(broken))).toThrow(FakeCompanyError);
    company.options.malformedRequests = "status";
    expect(sendRaw(company, broken)[0]).toMatchObject({ statusCode: 3150, statusSeverity: "Error" });
    company.options.malformedRequests = "reject";
    expect(() => company.process(envelope(broken))).toThrow(FakeCompanyError);
  });
});

describe("documents the fake refuses outright", () => {
  const inner = '<CompanyQueryRq requestID="1"/>';
  const refused: Array<[string, string, RegExp]> = [
    ["XML that is not well formed", '<?xml version="1.0"?><?qbxml version="6.1"?><QBXML><QBXMLMsgsRq onError="stopOnError"><CompanyQueryRq></QBXMLMsgsRq></QBXML>', /parsing the provided XML/],
    ["an unescaped ampersand", envelope("<VendorAddRq><VendorAdd><Name>Fish & Chips</Name></VendorAdd></VendorAddRq>"), /parsing the provided XML/],
    ["nothing at all", "", /parsing the provided XML/],
    ["no qbxml version instruction", `<?xml version="1.0"?><QBXML><QBXMLMsgsRq onError="stopOnError">${inner}</QBXMLMsgsRq></QBXML>`, /<\?qbxml version="6\.1"\?> instruction is missing/],
    ["a qbxml version Reckon does not speak", `<?xml version="1.0"?><?qbxml version="6.2"?><QBXML><QBXMLMsgsRq onError="stopOnError">${inner}</QBXMLMsgsRq></QBXML>`, /version "6\.2"/],
    ["a later US qbxml version", `<?xml version="1.0"?><?qbxml version="13.0"?><QBXML><QBXMLMsgsRq onError="stopOnError">${inner}</QBXMLMsgsRq></QBXML>`, /version "13\.0"/],
    ["no XML declaration", `<?qbxml version="6.1"?><QBXML><QBXMLMsgsRq onError="stopOnError">${inner}</QBXMLMsgsRq></QBXML>`, /must start with <\?xml/],
    ["no onError attribute", `<?xml version="1.0"?><?qbxml version="6.1"?><QBXML><QBXMLMsgsRq>${inner}</QBXMLMsgsRq></QBXML>`, /onError/],
    ["an onError value that does not exist", `<?xml version="1.0"?><?qbxml version="6.1"?><QBXML><QBXMLMsgsRq onError="rollbackOnError">${inner}</QBXMLMsgsRq></QBXML>`, /rollbackOnError/],
    ["no QBXMLMsgsRq", `<?xml version="1.0"?><?qbxml version="6.1"?><QBXML>${inner}</QBXML>`, /QBXMLMsgsRq/],
    ["the wrong root element", `<?xml version="1.0"?><?qbxml version="6.1"?><qbxml><QBXMLMsgsRq onError="stopOnError">${inner}</QBXMLMsgsRq></qbxml>`, /root element must be <QBXML>/],
    ["no requests", `<?xml version="1.0"?><?qbxml version="6.1"?><QBXML><QBXMLMsgsRq onError="stopOnError"></QBXMLMsgsRq></QBXML>`, /no requests/],
    ["a request type that does not exist (Reckon's own sample: SupplierQueryRq)", envelope('<SupplierQueryRq requestID="1"/>'), /SupplierQueryRq/],
    ["a real qbXML request this app has no business sending", envelope('<InvoiceQueryRq requestID="1"/>'), /InvoiceQueryRq/],
    ["a DOCTYPE", `<?xml version="1.0"?><?qbxml version="6.1"?><!DOCTYPE QBXML [<!ENTITY x "y">]><QBXML><QBXMLMsgsRq onError="stopOnError">${inner}</QBXMLMsgsRq></QBXML>`, /parsing the provided XML/],
  ];

  it.each(refused)("throws for %s", (_what, xml, message) => {
    const company = newCompany();
    expect(() => company.process(xml)).toThrow(FakeCompanyError);
    expect(() => company.process(xml)).toThrow(message);
  });

  it("changes nothing when it refuses: a good request ahead of an unknown one is not run", () => {
    const company = newCompany();
    const add = serializeQbxml([billAddRq(bill())]).replace("</QBXMLMsgsRq>", '<SupplierQueryRq requestID="2"/></QBXMLMsgsRq>');
    expect(() => company.process(add)).toThrow(FakeCompanyError);
    expect(company.bills).toEqual([]);
  });

  it("FakeCompanyError is an Error with its own name, so a caller can tell it from a bug", () => {
    const company = newCompany();
    let caught: unknown;
    try {
      company.process("not xml");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught).toBeInstanceOf(FakeCompanyError);
    expect((caught as Error).name).toBe("FakeCompanyError");
  });
});

describe("VendorAdd", () => {
  it("adds a supplier that can then be found and billed", () => {
    const company = newCompany();
    const [added] = send(company, [vendorAddRq({ requestId: "v-1", name: "Kookaburra Couriers", companyName: "Kookaburra Couriers Pty Ltd", abn: "53 004 085 616", email: "accounts@kookaburra.example", phone: "03 5550 0199" })]);
    expect(added).toMatchObject({ name: "VendorAddRs", requestId: "v-1", statusCode: 0, statusSeverity: "Info", statusMessage: "Status OK" });
    const [vendor] = toVendors(added);
    expect(vendor).toEqual({
      listId: expect.stringMatching(/^[0-9A-F]{8}-\d{10}$/),
      editSequence: expect.stringMatching(/^\d+$/),
      timeModified: "2026-07-02T03:04:05+00:00",
      name: "Kookaburra Couriers",
      isActive: true,
      companyName: "Kookaburra Couriers Pty Ltd",
      abn: "53004085616",
      termsName: null,
      email: "accounts@kookaburra.example",
      phone: "03 5550 0199",
    });
    expect(company.vendors.map((v) => v.listId)).toContain(vendor.listId);
    expect(new Set(company.vendors.map((v) => v.listId)).size).toBe(DEFAULT_SEED.vendors.length + 1);

    const [byId, billed] = send(company, [vendorQueryRq({ requestId: "q" }), billAddRq(bill({ vendor: { listId: vendor.listId } }))]);
    expect(toVendors(byId).map((v) => v.name)).toContain("Kookaburra Couriers");
    expect(toPayableTxns(billed)[0].vendor).toEqual({ listId: vendor.listId, fullName: "Kookaburra Couriers" });
  });

  it("adds a supplier with only a name", () => {
    const company = newCompany();
    const [added] = send(company, [vendorAddRq({ requestId: "v-1", name: "Emu Plains Hatchery" })]);
    expect(toVendors(added)[0]).toMatchObject({ name: "Emu Plains Hatchery", isActive: true, companyName: null, abn: null, email: null, phone: null });
  });

  it("refuses a name that is already in use, whatever the capitals, including an inactive supplier's", () => {
    const company = newCompany();
    const [same, otherCase, inactive] = send(company, [
      vendorAddRq({ requestId: "1", name: "Quoll Stationery" }),
      vendorAddRq({ requestId: "2", name: "QUOLL STATIONERY" }),
      vendorAddRq({ requestId: "3", name: "Brolga Freight (old account)" }),
    ]);
    expect(same).toMatchObject({ statusCode: 3100, statusSeverity: "Error", statusMessage: 'The name "Quoll Stationery" of the list element is already in use.', rets: [] });
    expect(otherCase).toMatchObject({ statusCode: 3100, statusMessage: 'The name "QUOLL STATIONERY" of the list element is already in use.' });
    expect(inactive).toMatchObject({ statusCode: 3100 });
    expect(company.vendors).toHaveLength(DEFAULT_SEED.vendors.length);
  });

  it("refuses the same new name twice in one document", () => {
    const company = newCompany();
    const responses = send(company, [vendorAddRq({ requestId: "1", name: "Emu Plains Hatchery" }), vendorAddRq({ requestId: "2", name: "Emu Plains Hatchery" })]);
    expect(responses.map((r) => r.statusCode)).toEqual([0, 3100]);
    expect(company.vendors.filter((v) => v.name === "Emu Plains Hatchery")).toHaveLength(1);
  });

  it("refuses a colon in the name (the builder will not write one, so by hand)", () => {
    const [rs] = sendRaw(newCompany(), '<VendorAddRq requestID="1"><VendorAdd><Name>Freight: Inbound Co</Name></VendorAdd></VendorAddRq>');
    expect(rs).toMatchObject({ statusCode: 3210, statusSeverity: "Error", rets: [] });
    expect(rs.statusMessage).toContain("colon");
  });
});

describe("TxnDel", () => {
  it("deletes a bill, which then cannot be found or deleted again", () => {
    const company = newCompany();
    const [a, b] = send(company, [billAddRq(bill({ requestId: "a", refNumber: "KEEP" })), billAddRq(bill({ requestId: "b", refNumber: "GONE" }))]).map((rs) => toPayableTxns(rs)[0].txnId);
    const [deleted] = send(company, [txnDelRq({ requestId: "d-1", txnType: "Bill", txnId: b })]);
    expect(deleted).toMatchObject({ name: "TxnDelRs", requestId: "d-1", statusCode: 0, statusSeverity: "Info" });
    expect(deleted.rets).toHaveLength(1);
    expect(deleted.rets[0].value).toMatchObject({ TxnDelType: "Bill", TxnID: b, RefNumber: "GONE", TimeDeleted: expect.stringMatching(/^2026-07-02T03:04:\d\d\+00:00$/) });
    expect(company.bills.map((x) => x.txnId)).toEqual([a]);

    const [query, byNumber, again] = send(company, [billQueryRq({ requestId: "q", txnId: b }), billQueryRq({ requestId: "r", refNumber: "GONE" }), txnDelRq({ requestId: "d-2", txnType: "Bill", txnId: b })]);
    // by ID: the SDK's "could not be found" warning (assumed); by number: nothing matched. No Ret either way.
    expect(query).toMatchObject({ statusCode: 500, statusSeverity: "Warn", rets: [] });
    expect(byNumber).toMatchObject({ statusCode: 1, statusSeverity: "Info", rets: [] });
    expect(again).toMatchObject({ statusCode: 3120, statusSeverity: "Error", rets: [] });
    expect(again.statusMessage).toContain(`"${b}"`);
    // with the warning switched off, the lookup by ID answers as the filter does
    company.options.warnOnMissingId = false;
    expect(send(company, [billQueryRq({ requestId: "q", txnId: b })])[0]).toMatchObject({ statusCode: 1, statusSeverity: "Info", rets: [] });
  });

  it("deletes a supplier credit, and only as a supplier credit", () => {
    const company = newCompany();
    const [creditId] = send(company, [vendorCreditAddRq(credit())]).map((rs) => toPayableTxns(rs)[0].txnId);
    const [asBill] = send(company, [txnDelRq({ requestId: "1", txnType: "Bill", txnId: creditId })]);
    expect(asBill).toMatchObject({ statusCode: 3120, statusSeverity: "Error" });
    expect(company.vendorCredits).toHaveLength(1);
    const [asCredit] = send(company, [txnDelRq({ requestId: "2", txnType: "VendorCredit", txnId: creditId })]);
    expect(asCredit.statusCode).toBe(0);
    expect(asCredit.rets[0].value).toMatchObject({ TxnDelType: "VendorCredit", TxnID: creditId });
    expect(company.vendorCredits).toEqual([]);
    expect(send(company, [vendorCreditQueryRq({ requestId: "q" })])[0]).toMatchObject({ statusCode: 1, rets: [] });
  });

  it("answers 'not found' for a TxnID that never existed, and for kinds of transaction the fake does not keep", () => {
    const company = newCompany();
    send(company, [billAddRq(bill())]);
    const [missing, cheque] = sendRaw(
      company,
      '<TxnDelRq requestID="1"><TxnDelType>Bill</TxnDelType><TxnID>FFFF-1700000000</TxnID></TxnDelRq>' + '<TxnDelRq requestID="2"><TxnDelType>Check</TxnDelType><TxnID>FFFF-1700000000</TxnID></TxnDelRq>',
    );
    expect(missing).toMatchObject({ statusCode: 3120, statusSeverity: "Error" });
    expect(cheque).toMatchObject({ statusCode: 3120, statusSeverity: "Error" });
    expect(company.bills).toHaveLength(1);
  });
});

describe("the company file itself", () => {
  it("reset() puts back the seeded lists and forgets everything added", () => {
    const company = newCompany();
    const seededVendors = company.vendors;
    const [firstBill] = send(company, [billAddRq(bill()), vendorCreditAddRq(credit()), vendorAddRq({ requestId: "v", name: "Emu Plains Hatchery" })]);
    expect(company.bills).toHaveLength(1);
    expect(company.vendorCredits).toHaveLength(1);
    expect(company.vendors).toHaveLength(seededVendors.length + 1);

    company.reset();
    expect(company.bills).toEqual([]);
    expect(company.vendorCredits).toEqual([]);
    expect(company.vendors).toEqual(seededVendors); // same suppliers with the same ListIDs
    expect(send(company, [billQueryRq({ requestId: "q" })])[0]).toMatchObject({ statusCode: 1, rets: [] });
    // numbering starts again, so a test that resets between cases sees the same IDs each time
    const [again] = send(company, [billAddRq(bill())]);
    expect(toPayableTxns(again)[0].txnNumber).toBe(toPayableTxns(firstBill)[0].txnNumber);
  });

  it("reset() keeps the options it was made with", () => {
    // each one the opposite of its default
    const company = newCompany({}, { malformedRequests: "status", warnOnMissingId: false, ignoreTaxAmountWhenDefaultTaxCode: false });
    company.reset();
    expect(company.options.malformedRequests).toBe("status");
    expect(company.options.warnOnMissingId).toBe(false);
    expect(company.options.ignoreTaxAmountWhenDefaultTaxCode).toBe(false);
  });

  it("hands out copies: changing what an accessor returned does not change the company file", () => {
    const company = newCompany();
    send(company, [billAddRq(bill())]);
    // the lists are typed read-only, but the records in them are plain objects a careless caller could write to
    const bills = company.bills;
    bills[0].refNumber = "TAMPERED";
    bills[0].lines.length = 0;
    company.vendors[0].name = "TAMPERED";
    (company.accounts as unknown as unknown[]).length = 0;
    expect(company.bills[0].refNumber).toBe("INV-1001");
    expect(company.bills[0].lines).toHaveLength(1);
    expect(company.vendors[0].name).toBe(DEFAULT_SEED.vendors[0].name);
    expect(company.accounts).toHaveLength(DEFAULT_SEED.accounts.length);
  });

  it("two company files do not share anything", () => {
    const one = newCompany();
    const two = newCompany();
    send(one, [billAddRq(bill()), vendorAddRq({ requestId: "v", name: "Emu Plains Hatchery" })]);
    expect(two.bills).toEqual([]);
    expect(two.vendors).toHaveLength(DEFAULT_SEED.vendors.length);
    expect(DEFAULT_SEED.vendors.some((v) => v.name === "Emu Plains Hatchery")).toBe(false);
  });

  it("works with no arguments at all, using the real clock", () => {
    const company = new FakeCompanyFile();
    const before = Date.now();
    const [rs] = parseQbxml(company.process(serializeQbxml([billAddRq(bill())])));
    const created = Date.parse(String(rs.rets[0].value.TimeCreated));
    expect(created).toBeGreaterThanOrEqual(before - 1000);
    expect(created).toBeLessThanOrEqual(Date.now() + 1000);
  });

  it("treats a seed key given as undefined like one left out", () => {
    const company = new FakeCompanyFile({ vendors: undefined, classes: undefined, company: { abn: undefined, companyName: "Other Co" }, preferences: { daysBillsAreDue: undefined } });
    expect(company.vendors).toHaveLength(DEFAULT_SEED.vendors.length);
    expect(company.classes).toHaveLength(DEFAULT_SEED.classes.length);
    const [companyRs, billRs] = parseQbxml(company.process(serializeQbxml([companyQueryRq("c"), billAddRq(bill())])));
    expect(companyRs.rets[0].value).toMatchObject({ CompanyName: "Other Co", EIN: DEFAULT_SEED.company.abn });
    expect(toPayableTxns(billRs)[0].dueDate).toBe("2026-07-11"); // the default ten days still applies
  });

  it("refuses a seed that does not hang together, saying what is wrong", () => {
    expect(() => new FakeCompanyFile({ vendors: [{ name: "A" }, { name: "a" }] })).toThrow(/listed twice/);
    expect(() => new FakeCompanyFile({ accounts: [{ fullName: "Freight:Inbound", accountType: "Expense" }] })).toThrow(/parent/);
    expect(() => new FakeCompanyFile({ accounts: [{ fullName: "Office", accountType: "Expense" }] })).toThrow(/Accounts Payable/);
  });
});
