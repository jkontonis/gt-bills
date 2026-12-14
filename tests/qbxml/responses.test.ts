import { describe, expect, it } from "vitest";
import {
  QbxmlParseError,
  parseQbxml,
  toAccounts,
  toClasses,
  toCompany,
  toItemSalesTaxes,
  toItems,
  toPayableTxns,
  toSalesTaxCodes,
  toTaxPreferences,
  toVendors,
} from "@/lib/reckon/qbxml";

/** A response document laid out the way Reckon's samples are: a declaration, then one element per line. */
function document(...responses: string[]): string {
  return ['<?xml version="1.0" ?>', "<QBXML>", "<QBXMLMsgsRs>", ...responses, "</QBXMLMsgsRs>", "</QBXML>", ""].join("\n");
}

const OK = 'statusCode="0" statusSeverity="Info" statusMessage="Status OK"';

const BILL_RET = `<BillRet>
<TxnID>1A2B-1700000000</TxnID>
<TimeCreated>2026-07-02T03:04:05+00:00</TimeCreated>
<TimeModified>2026-07-02T03:04:06+00:00</TimeModified>
<EditSequence>1700000000</EditSequence>
<TxnNumber>1042</TxnNumber>
<VendorRef>
<ListID>80000012-1700000000</ListID>
<FullName>Smith &amp; Sons</FullName>
</VendorRef>
<APAccountRef>
<ListID>80000005-1700000000</ListID>
<FullName>Accounts Payable</FullName>
</APAccountRef>
<TxnDate>2026-07-01</TxnDate>
<DueDate>2026-07-31</DueDate>
<AmountDue>1234.56</AmountDue>
<RefNumber>000123</RefNumber>
<Memo>Caf&#233; run &#x2013; &lt;weekly&gt; &amp;amp; O&apos;Brien</Memo>
<IsTaxIncluded>false</IsTaxIncluded>
<IsPaid>false</IsPaid>
<ExpenseLineRet>
<TxnLineID>1A2C-1700000000</TxnLineID>
<AccountRef>
<ListID>80000020-1700000000</ListID>
<FullName>Freight:Inbound</FullName>
</AccountRef>
<Amount>1000.00</Amount>
<TaxAmount>100.00</TaxAmount>
<Memo>Freight</Memo>
<ClassRef>
<ListID>80000030-1700000000</ListID>
<FullName>Distribution</FullName>
</ClassRef>
<SalesTaxCodeRef>
<ListID>80000040-1700000000</ListID>
<FullName>NCG</FullName>
</SalesTaxCodeRef>
</ExpenseLineRet>
<ItemLineRet>
<TxnLineID>1A2D-1700000000</TxnLineID>
<ItemRef>
<ListID>80000050-1700000000</ListID>
<FullName>Cartons:Carton 15kg</FullName>
</ItemRef>
<Desc>Carton 15kg, waxed</Desc>
<Quantity>2.5</Quantity>
<Cost>53.824</Cost>
<Amount>134.56</Amount>
<SalesTaxCodeRef>
<ListID>80000041-1700000000</ListID>
<FullName>NCF</FullName>
</SalesTaxCodeRef>
</ItemLineRet>
<OpenAmount>1234.56</OpenAmount>
</BillRet>`;

describe("parseQbxml", () => {
  it("reads one successful response with its Ret", () => {
    const [rs, ...rest] = parseQbxml(document(`<BillAddRs requestID="bill-1" ${OK}>`, BILL_RET, "</BillAddRs>"));
    expect(rest).toEqual([]);
    expect(rs).toMatchObject({ name: "BillAddRs", requestId: "bill-1", statusCode: 0, statusSeverity: "Info", statusMessage: "Status OK" });
    expect(rs.rets).toHaveLength(1);
    expect(rs.rets[0].name).toBe("BillRet");
    expect(rs.rets[0].value.TxnID).toBe("1A2B-1700000000");
    expect(rs.rets[0].value.VendorRef).toEqual({ ListID: "80000012-1700000000", FullName: "Smith & Sons" });
  });

  it("keeps every value a string: nothing that looks like a number is turned into one", () => {
    const xml = document(
      `<BillQueryRs requestID="1" ${OK}>`,
      "<BillRet><TxnID>1E5-1700000000</TxnID><TxnNumber>0042</TxnNumber><AmountDue>110.00</AmountDue><RefNumber>000123</RefNumber><Memo>1E5</Memo></BillRet>",
      "<BillRet><TxnID>2-3</TxnID><AmountDue>-0.50</AmountDue><RefNumber>0x1F</RefNumber><Memo>true</Memo></BillRet>",
      "<BillRet><TxnID>3-3</TxnID><AmountDue>1.0</AmountDue><RefNumber>1e5</RefNumber><Memo>12345678901234567890</Memo></BillRet>",
      "</BillQueryRs>",
    );
    const values = parseQbxml(xml)[0].rets.map((r) => r.value);
    expect(values[0]).toEqual({ TxnID: "1E5-1700000000", TxnNumber: "0042", AmountDue: "110.00", RefNumber: "000123", Memo: "1E5" });
    expect(values[1]).toEqual({ TxnID: "2-3", AmountDue: "-0.50", RefNumber: "0x1F", Memo: "true" });
    expect(values[2]).toEqual({ TxnID: "3-3", AmountDue: "1.0", RefNumber: "1e5", Memo: "12345678901234567890" });
  });

  it("decodes entities and character references once, in text and in attributes", () => {
    const [rs] = parseQbxml(
      document(`<BillAddRs requestID="a&amp;b" statusCode="3140" statusSeverity="Error" statusMessage="There is an invalid reference to QuickBooks Vendor &quot;Caf&#233; &lt;D&#xE9;lice&gt;&quot; in the Bill." />`),
    );
    expect(rs.requestId).toBe("a&b");
    expect(rs.statusMessage).toBe('There is an invalid reference to QuickBooks Vendor "Café <Délice>" in the Bill.');
    const [bill] = parseQbxml(document(`<BillAddRs ${OK}>`, BILL_RET, "</BillAddRs>"));
    // &amp;amp; is the text "&amp;", not "&": decoding must not run twice
    expect(bill.rets[0].value.Memo).toBe("Café run – <weekly> &amp; O'Brien");
  });

  it("reads characters outside ASCII whether they arrive raw or as references", () => {
    const xml = document(`<VendorQueryRs ${OK}>`, "<VendorRet><ListID>1-1</ListID><Name>Café Délice – \u{1F414}</Name></VendorRet>", "<VendorRet><ListID>2-1</ListID><Name>Caf&#233; D&#233;lice &#8211; &#128020;</Name></VendorRet>", "</VendorQueryRs>");
    const names = parseQbxml(xml)[0].rets.map((r) => r.value.Name);
    expect(names).toEqual(["Café Délice – \u{1F414}", "Café Délice – \u{1F414}"]);
  });

  it("returns error and warning statuses as data, with no Rets", () => {
    const responses = parseQbxml(
      document(
        `<BillAddRs requestID="1" statusCode="3140" statusSeverity="Error" statusMessage="There is an invalid reference to QuickBooks Vendor &quot;Nobody&quot; in the Bill.  QuickBooks error message: Invalid argument.  The specified record does not exist in the list." />`,
        `<BillQueryRs requestID="2" statusCode="1" statusSeverity="Info" statusMessage="A query request did not find a matching object in QuickBooks" />`,
        `<VendorQueryRs requestID="3" statusCode="500" statusSeverity="Warn" statusMessage="The query request has not been fully completed."></VendorQueryRs>`,
        `<BillAddRs requestID="4" statusCode="3231" statusSeverity="Error" statusMessage="The request has not been processed." />`,
      ),
    );
    expect(responses.map((r) => [r.name, r.requestId, r.statusCode, r.statusSeverity, r.rets.length])).toEqual([
      ["BillAddRs", "1", 3140, "Error", 0],
      ["BillQueryRs", "2", 1, "Info", 0],
      ["VendorQueryRs", "3", 500, "Warn", 0],
      ["BillAddRs", "4", 3231, "Error", 0],
    ]);
    expect(responses[0].statusMessage).toContain('Vendor "Nobody" in the Bill.  QuickBooks error message');
  });

  it("keeps several responses of mixed kinds in document order", () => {
    const xml = document(
      `<CompanyQueryRs requestID="c" ${OK}><CompanyRet><IsSampleCompany>false</IsSampleCompany><CompanyName>Demo</CompanyName></CompanyRet></CompanyQueryRs>`,
      `<BillAddRs requestID="b1" ${OK}>`,
      BILL_RET,
      "</BillAddRs>",
      `<VendorQueryRs requestID="v" ${OK}><VendorRet><ListID>1-1</ListID><Name>A</Name></VendorRet></VendorQueryRs>`,
      `<BillAddRs requestID="b2" statusCode="3180" statusSeverity="Error" statusMessage="There was an error when saving a Bill." />`,
      `<CompanyQueryRs requestID="c2" ${OK}><CompanyRet><IsSampleCompany>false</IsSampleCompany></CompanyRet></CompanyQueryRs>`,
    );
    expect(parseQbxml(xml).map((r) => `${r.name}:${r.requestId}:${r.statusCode}`)).toEqual(["CompanyQueryRs:c:0", "BillAddRs:b1:0", "VendorQueryRs:v:0", "BillAddRs:b2:3180", "CompanyQueryRs:c2:0"]);
  });

  it("gives one Ret and many Rets the same shape", () => {
    const one = parseQbxml(document(`<VendorQueryRs ${OK}><VendorRet><ListID>1-1</ListID><Name>A</Name></VendorRet></VendorQueryRs>`))[0];
    const three = parseQbxml(
      document(`<VendorQueryRs ${OK}>`, "<VendorRet><ListID>1-1</ListID><Name>A</Name></VendorRet>", "<VendorRet><ListID>2-1</ListID><Name>B</Name></VendorRet>", "<VendorRet><ListID>3-1</ListID><Name>C</Name></VendorRet>", "</VendorQueryRs>"),
    )[0];
    expect(one.rets).toEqual([{ name: "VendorRet", value: { ListID: "1-1", Name: "A" } }]);
    expect(three.rets.map((r) => r.value.Name)).toEqual(["A", "B", "C"]);
  });

  it("always gives repeatable elements as arrays, even when there is one", () => {
    const [rs] = parseQbxml(document(`<BillQueryRs ${OK}>`, BILL_RET, "</BillQueryRs>"));
    const bill = rs.rets[0].value;
    expect(Array.isArray(bill.ExpenseLineRet)).toBe(true);
    expect(Array.isArray(bill.ItemLineRet)).toBe(true);
    expect((bill.ExpenseLineRet as unknown[]).length).toBe(1);
    // a ref is never an array
    expect(Array.isArray(bill.VendorRef)).toBe(false);
    const many = parseQbxml(
      document(`<BillQueryRs ${OK}><BillRet><TxnID>1-1</TxnID><ExpenseLineRet><TxnLineID>2-1</TxnLineID></ExpenseLineRet><ExpenseLineRet><TxnLineID>3-1</TxnLineID></ExpenseLineRet><DataExtRet><DataExtName>X</DataExtName></DataExtRet></BillRet></BillQueryRs>`),
    )[0].rets[0].value;
    expect(many.ExpenseLineRet).toEqual([{ TxnLineID: "2-1" }, { TxnLineID: "3-1" }]);
    expect(many.DataExtRet).toEqual([{ DataExtName: "X" }]);
  });

  it("keeps the different item kinds of an ItemQueryRs in order", () => {
    const xml = document(
      `<ItemQueryRs ${OK}>`,
      "<ItemServiceRet><ListID>1-1</ListID><Name>A</Name></ItemServiceRet>",
      "<ItemInventoryRet><ListID>2-1</ListID><Name>B</Name></ItemInventoryRet>",
      "<ItemServiceRet><ListID>3-1</ListID><Name>C</Name></ItemServiceRet>",
      "</ItemQueryRs>",
    );
    expect(parseQbxml(xml)[0].rets.map((r) => `${r.name}:${String(r.value.Name)}`)).toEqual(["ItemServiceRet:A", "ItemInventoryRet:B", "ItemServiceRet:C"]);
  });

  it("gives the plain values of a TxnDelRs as one entry named after the response", () => {
    const [rs] = parseQbxml(document(`<TxnDelRs requestID="d" ${OK}>`, "<TxnDelType>Bill</TxnDelType>", "<TxnID>1A2B-1700000000</TxnID>", "<TimeDeleted>2026-07-02T03:04:05+00:00</TimeDeleted>", "</TxnDelRs>"));
    expect(rs.rets).toEqual([{ name: "TxnDelRs", value: { TxnDelType: "Bill", TxnID: "1A2B-1700000000", TimeDeleted: "2026-07-02T03:04:05+00:00" } }]);
  });

  it("copes with a byte order mark, Windows line endings, indentation and one-line documents", () => {
    const tidy = document(`<VendorQueryRs requestID="1" ${OK}>`, "<VendorRet>", "  <ListID>1-1</ListID>", "  <Name>  Padded Name  </Name>", "</VendorRet>", "</VendorQueryRs>");
    const expected = [{ name: "VendorRet", value: { ListID: "1-1", Name: "Padded Name" } }];
    expect(parseQbxml(`﻿${tidy.replace(/\n/g, "\r\n")}`)[0].rets).toEqual(expected);
    expect(parseQbxml(tidy.replace(/\n\s*/g, ""))[0].rets).toEqual(expected);
  });

  // A blank line or a byte order mark ahead of the declaration, or padding after the document, is packaging and not
  // content. Throwing here used to turn a bill Reckon HAD saved into "Reckon's answer could not be read".
  const packaging: Array<[string, (xml: string) => string]> = [
    ["a leading space", (xml) => ` ${xml}`],
    ["a leading blank line", (xml) => `\n${xml}`],
    ["leading Windows line endings and a tab", (xml) => `\r\n\t${xml}`],
    ["a byte order mark", (xml) => `\uFEFF${xml}`],
    ["a byte order mark and then a blank line", (xml) => `\uFEFF\n${xml}`],
    ["a blank line and then a byte order mark", (xml) => `\r\n\uFEFF${xml}`],
    ["a trailing NUL", (xml) => `${xml}\u0000`],
    ["trailing NULs and blank lines", (xml) => `${xml}\u0000\u0000\r\n\u0000 \n`],
    ["all of it at once", (xml) => `\uFEFF \r\n${xml}\r\n\u0000`],
  ];
  it.each(packaging)("reads a document wrapped in %s", (_what, wrap) => {
    const plain = document(`<BillAddRs requestID="bill-1" ${OK}>`, BILL_RET, "</BillAddRs>").trimEnd();
    const wrapped = parseQbxml(wrap(plain));
    expect(wrapped).toEqual(parseQbxml(plain));
    expect(wrapped).toHaveLength(1);
    expect(toPayableTxns(wrapped[0])[0]).toMatchObject({ txnId: "1A2B-1700000000", total: 123456, refNumber: "000123" });
  });

  it("is lenient about the packaging only", () => {
    const plain = document(`<VendorQueryRs requestID="1" ${OK}><VendorRet><ListID>1-1</ListID><Name>A</Name></VendorRet></VendorQueryRs>`).trimEnd();
    // text ahead of or after the document is not packaging
    expect(() => parseQbxml(`OK\n${plain}`)).toThrow(QbxmlParseError);
    expect(() => parseQbxml(`${plain}\nOK`)).toThrow(QbxmlParseError);
    expect(() => parseQbxml(`\u0000${plain}`)).toThrow(QbxmlParseError);
    // a document cut short is still cut short, whatever follows it
    expect(() => parseQbxml(`\n${plain.slice(0, -4)}\u0000\u0000`)).toThrow(QbxmlParseError);
    // only packaging, nothing inside it
    expect(() => parseQbxml("\uFEFF\r\n\u0000")).toThrow(/empty/);
    expect(() => parseQbxml("\u0000")).toThrow(/empty/);
  });

  it("reads an empty element as an empty string and a missing requestID as null", () => {
    const [rs] = parseQbxml(document(`<VendorQueryRs ${OK}><VendorRet><ListID>1-1</ListID><CompanyName></CompanyName><Phone/></VendorRet></VendorQueryRs>`));
    expect(rs.requestId).toBeNull();
    expect(rs.rets[0].value).toEqual({ ListID: "1-1", CompanyName: "", Phone: "" });
  });

  it("returns an empty list for a response set with nothing in it", () => {
    expect(parseQbxml("<QBXML><QBXMLMsgsRs></QBXMLMsgsRs></QBXML>")).toEqual([]);
    expect(parseQbxml("<QBXML><QBXMLMsgsRs/></QBXML>")).toEqual([]);
  });

  const notResponses: Array<[string, string]> = [
    ["nothing", ""],
    ["white space", "  \n "],
    ["plain text", "QBXML processing complete."],
    ["JSON", '{"Message":"Authorization has been denied for this request."}'],
    ["an HTML error page", "<html><head><title>502 Bad Gateway</title></head><body><h1>Bad Gateway</h1></body></html>"],
    ["a document cut off part way", document(`<BillAddRs requestID="1" ${OK}>`, BILL_RET, "</BillAddRs>").slice(0, 900)],
    ["a document cut off inside the last tag", document(`<BillAddRs requestID="1" ${OK} />`).replace("</QBXML>\n", "</QBX")],
    ["mismatched tags", "<QBXML><QBXMLMsgsRs><BillAddRs statusCode=\"0\" statusSeverity=\"Info\"></BillQueryRs></QBXMLMsgsRs></QBXML>"],
    ["a request document", '<?xml version="1.0"?><?qbxml version="6.1"?><QBXML><QBXMLMsgsRq onError="continueOnError"><CompanyQueryRq/></QBXMLMsgsRq></QBXML>'],
    ["an empty QBXML element", "<QBXML></QBXML>"],
    ["a response with no status code", "<QBXML><QBXMLMsgsRs><BillAddRs requestID=\"1\"><BillRet><TxnID>1-1</TxnID></BillRet></BillAddRs></QBXMLMsgsRs></QBXML>"],
    ["a status code that is not a number", '<QBXML><QBXMLMsgsRs><BillAddRs statusCode="OK" statusSeverity="Info" /></QBXMLMsgsRs></QBXML>'],
    ["a severity that is not one of the three", '<QBXML><QBXMLMsgsRs><BillAddRs statusCode="0" statusSeverity="Fine" /></QBXMLMsgsRs></QBXML>'],
    ["something that is not a response inside the set", '<QBXML><QBXMLMsgsRs><BillRet><TxnID>1-1</TxnID></BillRet></QBXMLMsgsRs></QBXML>'],
    ["two response sets", `<QBXML><QBXMLMsgsRs></QBXMLMsgsRs><QBXMLMsgsRs></QBXMLMsgsRs></QBXML>`],
  ];
  it.each(notResponses)("throws QbxmlParseError for %s", (_what, xml) => {
    expect(() => parseQbxml(xml)).toThrow(QbxmlParseError);
  });

  it("does not expand entities declared in a DOCTYPE", () => {
    const xml = `<?xml version="1.0"?><!DOCTYPE QBXML [<!ENTITY big "AAAAAAAAAA">]><QBXML><QBXMLMsgsRs><VendorQueryRs ${OK}><VendorRet><ListID>1-1</ListID><Name>x&big;y</Name></VendorRet></VendorQueryRs></QBXMLMsgsRs></QBXML>`;
    let name: unknown = "threw";
    try {
      name = parseQbxml(xml)[0].rets[0].value.Name;
    } catch (error) {
      expect(error).toBeInstanceOf(QbxmlParseError);
    }
    expect(String(name)).not.toContain("AAAAAAAAAA");
  });

  it("is not fooled by element names that are also object internals", () => {
    // qbXML has no such elements, so a document that carries one did not come from Reckon: it is refused outright
    for (const name of ["__proto__", "constructor", "prototype"]) {
      const xml = document(`<VendorQueryRs ${OK}><VendorRet><ListID>1-1</ListID><${name}><polluted>yes</polluted></${name}></VendorRet></VendorQueryRs>`);
      expect(() => parseQbxml(xml)).toThrow(QbxmlParseError);
    }
    expect(() => parseQbxml(document(`<VendorQueryRs ${OK} constructor="x"><VendorRet><ListID>1-1</ListID></VendorRet></VendorQueryRs>`))).toThrow(QbxmlParseError);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    // names of ordinary object methods are harmless, and must not replace the methods of the record they sit in
    const [rs] = parseQbxml(document(`<VendorQueryRs ${OK}><VendorRet><ListID>1-1</ListID><toString>y</toString><hasOwnProperty>z</hasOwnProperty></VendorRet></VendorQueryRs>`));
    const value = rs.rets[0].value;
    expect(value.ListID).toBe("1-1");
    expect(typeof value.toString).toBe("function");
    expect(Object.prototype.hasOwnProperty.call(value, "toString")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(value, "hasOwnProperty")).toBe(false);
  });
});

describe("toPayableTxns", () => {
  it("reads a bill with its lines, amounts in whole cents", () => {
    const [rs] = parseQbxml(document(`<BillAddRs requestID="bill-1" ${OK}>`, BILL_RET, "</BillAddRs>"));
    expect(toPayableTxns(rs)).toEqual([
      {
        type: "Bill",
        txnId: "1A2B-1700000000",
        editSequence: "1700000000",
        timeCreated: "2026-07-02T03:04:05+00:00",
        timeModified: "2026-07-02T03:04:06+00:00",
        txnNumber: 1042,
        vendor: { listId: "80000012-1700000000", fullName: "Smith & Sons" },
        apAccount: { listId: "80000005-1700000000", fullName: "Accounts Payable" },
        txnDate: "2026-07-01",
        dueDate: "2026-07-31",
        total: 123456,
        refNumber: "000123",
        memo: "Café run – <weekly> &amp; O'Brien",
        isTaxIncluded: false,
        isPaid: false,
        lines: [
          {
            kind: "expense",
            txnLineId: "1A2C-1700000000",
            account: { listId: "80000020-1700000000", fullName: "Freight:Inbound" },
            item: null,
            desc: "Freight",
            quantity: null,
            amount: 100000,
            taxAmount: 10000,
            taxCode: "NCG",
            class: { listId: "80000030-1700000000", fullName: "Distribution" },
          },
          {
            kind: "item",
            txnLineId: "1A2D-1700000000",
            account: null,
            item: { listId: "80000050-1700000000", fullName: "Cartons:Carton 15kg" },
            desc: "Carton 15kg, waxed",
            quantity: 2.5,
            amount: 13456,
            taxAmount: null,
            taxCode: "NCF",
            class: null,
          },
        ],
      },
    ]);
  });

  it("reads a supplier credit, whose total is CreditAmount", () => {
    const xml = document(
      `<VendorCreditQueryRs requestID="1" ${OK}>`,
      "<VendorCreditRet><TxnID>2B-1700000001</TxnID><TimeCreated>2026-07-02T03:04:05+00:00</TimeCreated><TimeModified>2026-07-02T03:04:05+00:00</TimeModified><EditSequence>1700000001</EditSequence>",
      "<VendorRef><ListID>80000012-1700000000</ListID><FullName>Smith &amp; Sons</FullName></VendorRef><TxnDate>2026-07-15</TxnDate><CreditAmount>33.00</CreditAmount>",
      "<RefNumber>CN-77</RefNumber><IsTaxIncluded>1</IsTaxIncluded><OpenAmount>33.00</OpenAmount></VendorCreditRet>",
      "</VendorCreditQueryRs>",
    );
    const [creditNote] = toPayableTxns(parseQbxml(xml)[0]);
    expect(creditNote).toMatchObject({ type: "VendorCredit", txnId: "2B-1700000001", total: 3300, refNumber: "CN-77", isTaxIncluded: true, isPaid: null, dueDate: null, txnNumber: null, apAccount: null, memo: null, lines: [] });
  });

  it("converts amounts exactly, by string arithmetic", () => {
    const total = (text: string): number => {
      const xml = document(`<BillQueryRs ${OK}><BillRet><TxnID>1-1</TxnID><TimeCreated>t</TimeCreated><TimeModified>t</TimeModified><EditSequence>1</EditSequence><VendorRef><ListID>2-1</ListID></VendorRef><TxnDate>2026-07-01</TxnDate><AmountDue>${text}</AmountDue></BillRet></BillQueryRs>`);
      return toPayableTxns(parseQbxml(xml)[0])[0].total;
    };
    expect(total("0.00")).toBe(0);
    expect(total("0.07")).toBe(7);
    expect(total("1.1")).toBe(110);
    expect(total("19.99")).toBe(1999);
    expect(total("1005")).toBe(100500);
    expect(total("-4.35")).toBe(-435);
    expect(total("8.20")).toBe(820); // 8.2 * 100 is 819.9999999999999 in floating point
    expect(total("1.15")).toBe(115);
    expect(total("9007199254740.99")).toBe(900719925474099);
    expect(() => total("1,234.50")).toThrow(QbxmlParseError);
    expect(() => total("12.345")).toThrow(QbxmlParseError);
    expect(() => total("1E5")).toThrow(/not an amount/);
  });

  it("returns nothing for a query that matched nothing, and for an error", () => {
    const responses = parseQbxml(
      document(`<BillQueryRs requestID="1" statusCode="1" statusSeverity="Info" statusMessage="A query request did not find a matching object in QuickBooks" />`, `<BillAddRs requestID="2" statusCode="3180" statusSeverity="Error" statusMessage="No." />`),
    );
    expect(toPayableTxns(responses[0])).toEqual([]);
    expect(toPayableTxns(responses[1])).toEqual([]);
  });

  it("refuses a record that is missing what the app relies on", () => {
    const withBill = (inner: string): string => document(`<BillAddRs ${OK}><BillRet>${inner}</BillRet></BillAddRs>`);
    const base = "<TimeCreated>t</TimeCreated><TimeModified>t</TimeModified><EditSequence>1</EditSequence><VendorRef><ListID>2-1</ListID></VendorRef><TxnDate>2026-07-01</TxnDate>";
    expect(() => toPayableTxns(parseQbxml(withBill(`${base}<AmountDue>1.00</AmountDue>`))[0])).toThrow(/no TxnID/);
    expect(() => toPayableTxns(parseQbxml(withBill(`<TxnID>1-1</TxnID>${base}`))[0])).toThrow(/no AmountDue/);
    expect(() => toPayableTxns(parseQbxml(withBill(`<TxnID>1-1</TxnID><TimeCreated>t</TimeCreated><TimeModified>t</TimeModified><EditSequence>1</EditSequence><TxnDate>2026-07-01</TxnDate><AmountDue>1.00</AmountDue>`))[0])).toThrow(/no VendorRef/);
    expect(() => toPayableTxns(parseQbxml(withBill(`<TxnID>1-1</TxnID>${base}<AmountDue>1.00</AmountDue><IsPaid>maybe</IsPaid>`))[0])).toThrow(/neither true nor false/);
    expect(() => toPayableTxns(parseQbxml(withBill(`<TxnID>1-1</TxnID>${base}<AmountDue>1.00</AmountDue><ExpenseLineRet><Amount>1.00</Amount></ExpenseLineRet>`))[0])).toThrow(/no TxnLineID/);
  });

  it("refuses a response of the wrong kind", () => {
    const [vendors] = parseQbxml(document(`<VendorQueryRs ${OK}><VendorRet><ListID>1-1</ListID><Name>A</Name></VendorRet></VendorQueryRs>`));
    expect(() => toPayableTxns(vendors)).toThrow(/toPayableTxns was given a VendorQueryRs/);
  });

  // A field Reckon sends once, sent twice, used to be read as "not there": two RefNumbers gave refNumber null, and two
  // AmountDues the misleading "has no AmountDue". Either way the app would have gone on with half a record.
  describe("a field that appears twice where Reckon sends it once", () => {
    const head = "<TxnID>1-1</TxnID><TimeCreated>t</TimeCreated><TimeModified>t</TimeModified><EditSequence>1</EditSequence>";
    const vendorRef = "<VendorRef><ListID>2-1</ListID><FullName>Smith</FullName></VendorRef>";
    const bill = (inner: string) => () => toPayableTxns(parseQbxml(document(`<BillQueryRs ${OK}><BillRet>${inner}</BillRet></BillQueryRs>`))[0]);
    const good = `${head}${vendorRef}<TxnDate>2026-07-01</TxnDate><AmountDue>1.00</AmountDue><RefNumber>INV-1</RefNumber>`;
    const line = "<ExpenseLineRet><TxnLineID>3-1</TxnLineID><AccountRef><ListID>4-1</ListID><FullName>Freight</FullName></AccountRef><Amount>1.00</Amount></ExpenseLineRet>";

    it("reads the record when nothing is doubled", () => {
      expect(bill(`${good}${line}`)()).toMatchObject([{ txnId: "1-1", refNumber: "INV-1", total: 100, vendor: { listId: "2-1", fullName: "Smith" }, lines: [{ txnLineId: "3-1", amount: 100 }] }]);
    });

    const doubled: Array<[string, string, string]> = [
      ["RefNumber", `${good}<RefNumber>INV-2</RefNumber>`, "BillRet 1-1: RefNumber appears 2 times where Reckon sends it once, so this answer cannot be relied on."],
      ["RefNumber, the same value both times", `${good}<RefNumber>INV-1</RefNumber>`, "BillRet 1-1: RefNumber appears 2 times"],
      ["AmountDue", `${good}<AmountDue>2.00</AmountDue>`, "BillRet 1-1: AmountDue appears 2 times"],
      ["VendorRef", `${good}${vendorRef}`, "BillRet 1-1: VendorRef appears 2 times"],
      ["TxnID", `${good}<TxnID>1-2</TxnID>`, "BillRet: TxnID appears 2 times"],
      ["TxnDate", `${good}<TxnDate>2026-07-02</TxnDate>`, "BillRet 1-1: TxnDate appears 2 times"],
      ["Memo, three times", `${good}<Memo>a</Memo><Memo>b</Memo><Memo>c</Memo>`, "BillRet 1-1: Memo appears 3 times"],
      ["IsPaid", `${good}<IsPaid>true</IsPaid><IsPaid>false</IsPaid>`, "BillRet 1-1: IsPaid appears 2 times"],
      ["the ListID inside a Ref", `${head}<VendorRef><ListID>2-1</ListID><ListID>2-2</ListID></VendorRef><TxnDate>2026-07-01</TxnDate><AmountDue>1.00</AmountDue>`, "ListID appears 2 times"],
      ["the Amount of a line", `${good}${line.replace("<Amount>1.00</Amount>", "<Amount>1.00</Amount><Amount>2.00</Amount>")}`, "Amount appears 2 times"],
      ["the AccountRef of a line", `${good}${line.replace("</ExpenseLineRet>", "<AccountRef><ListID>4-2</ListID></AccountRef></ExpenseLineRet>")}`, "AccountRef appears 2 times"],
    ];
    it.each(doubled)("refuses a bill with two of %s", (_what, inner, message) => {
      expect(bill(inner)).toThrow(QbxmlParseError);
      expect(bill(inner)).toThrow(message);
    });

    it("refuses the same in the lists, the preferences and the company record", () => {
      const stamp = "<TimeCreated>t</TimeCreated><TimeModified>t</TimeModified><EditSequence>1</EditSequence>";
      const vendors = parseQbxml(document(`<VendorQueryRs ${OK}><VendorRet><ListID>1-1</ListID>${stamp}<Name>A</Name><Name>B</Name><IsActive>true</IsActive></VendorRet></VendorQueryRs>`))[0];
      expect(() => toVendors(vendors)).toThrow("VendorRet 1-1: Name appears 2 times");
      const accounts = parseQbxml(document(`<AccountQueryRs ${OK}><AccountRet><ListID>1-1</ListID><ListID>1-2</ListID>${stamp}<Name>A</Name><FullName>A</FullName><IsActive>true</IsActive><AccountType>Expense</AccountType></AccountRet></AccountQueryRs>`))[0];
      expect(() => toAccounts(accounts)).toThrow("AccountRet: ListID appears 2 times");
      const prefs = parseQbxml(document(`<PreferencesQueryRs ${OK}><PreferencesRet><SalesTaxPreferences><IsUsingAmountsIncludeTax>true</IsUsingAmountsIncludeTax><IsUsingAmountsIncludeTax>false</IsUsingAmountsIncludeTax></SalesTaxPreferences></PreferencesRet></PreferencesQueryRs>`))[0];
      expect(() => toTaxPreferences(prefs)).toThrow("SalesTaxPreferences: IsUsingAmountsIncludeTax appears 2 times");
      const company = parseQbxml(document(`<CompanyQueryRs ${OK}><CompanyRet><CompanyName>A Pty Ltd</CompanyName><CompanyName>B Pty Ltd</CompanyName></CompanyRet></CompanyQueryRs>`))[0];
      expect(() => toCompany(company)).toThrow("CompanyRet: CompanyName appears 2 times");
    });

    it("still reads the elements that do repeat", () => {
      const [txn] = bill(`${good}${line}${line.replace("3-1", "3-2")}`)();
      expect(txn.lines.map((l) => l.txnLineId)).toEqual(["3-1", "3-2"]);
    });

    it("notices a line that came back empty instead of skipping it", () => {
      expect(bill(`${good}<ExpenseLineRet/>`)).toThrow(/no TxnLineID/);
      expect(bill(`${good}${line}<ExpenseLineRet></ExpenseLineRet>`)).toThrow(/no TxnLineID/);
    });
  });

  it("reads true and false however they are capitalised, and still refuses anything else", () => {
    const paid = (text: string): boolean | null => {
      const xml = document(`<BillQueryRs ${OK}><BillRet><TxnID>1-1</TxnID><TimeCreated>t</TimeCreated><TimeModified>t</TimeModified><EditSequence>1</EditSequence><VendorRef><ListID>2-1</ListID></VendorRef><TxnDate>2026-07-01</TxnDate><AmountDue>1.00</AmountDue><IsPaid>${text}</IsPaid></BillRet></BillQueryRs>`);
      return toPayableTxns(parseQbxml(xml)[0])[0].isPaid;
    };
    for (const yes of ["true", "True", "TRUE", "1", " true "]) expect(paid(yes), yes).toBe(true);
    for (const no of ["false", "False", "FALSE", "0"]) expect(paid(no), no).toBe(false);
    for (const neither of ["yes", "no", "Y", "2", "truee", "-1"]) expect(() => paid(neither), neither).toThrow(/neither true nor false/);
  });
});

describe("list converters", () => {
  const stamp = "<TimeCreated>2024-07-01T00:00:00+00:00</TimeCreated><TimeModified>2024-07-02T00:00:00+00:00</TimeModified><EditSequence>1719792000</EditSequence>";

  it("toVendors reads suppliers and tidies the ABN", () => {
    const xml = document(
      `<VendorQueryRs requestID="v" ${OK}>`,
      `<VendorRet><ListID>80000001-1719792000</ListID>${stamp}<Name>Smith &amp; Sons</Name><IsActive>true</IsActive><CompanyName>Smith &amp; Sons Pty Ltd</CompanyName><Phone>03 5550 0101</Phone><Email>ap@smith.example</Email><TermsRef><ListID>80000002-1719792000</ListID><FullName>Net 30</FullName></TermsRef><VendorTaxIdent>11 123 456 780</VendorTaxIdent><Balance>0.00</Balance></VendorRet>`,
      `<VendorRet><ListID>80000003-1719792000</ListID>${stamp}<Name>Old Supplier</Name><IsActive>false</IsActive><VendorTaxIdent>ABN 42600100200</VendorTaxIdent></VendorRet>`,
      `<VendorRet><ListID>80000004-1719792000</ListID>${stamp}<Name>No Flag</Name><VendorTaxIdent>12 345</VendorTaxIdent></VendorRet>`,
      "</VendorQueryRs>",
    );
    expect(toVendors(parseQbxml(xml)[0])).toEqual([
      {
        listId: "80000001-1719792000",
        editSequence: "1719792000",
        timeModified: "2024-07-02T00:00:00+00:00",
        name: "Smith & Sons",
        isActive: true,
        companyName: "Smith & Sons Pty Ltd",
        abn: "11123456780",
        termsName: "Net 30",
        email: "ap@smith.example",
        phone: "03 5550 0101",
      },
      { listId: "80000003-1719792000", editSequence: "1719792000", timeModified: "2024-07-02T00:00:00+00:00", name: "Old Supplier", isActive: false, companyName: null, abn: "42600100200", termsName: null, email: null, phone: null },
      // IsActive left out means active; an ABN field that is not 11 digits is no ABN
      { listId: "80000004-1719792000", editSequence: "1719792000", timeModified: "2024-07-02T00:00:00+00:00", name: "No Flag", isActive: true, companyName: null, abn: null, termsName: null, email: null, phone: null },
    ]);
  });

  it("toVendors also reads the answer to a VendorAdd", () => {
    const xml = document(`<VendorAddRs requestID="va" ${OK}><VendorRet><ListID>80000009-1719792000</ListID>${stamp}<Name>New</Name><IsActive>true</IsActive></VendorRet></VendorAddRs>`);
    expect(toVendors(parseQbxml(xml)[0]).map((v) => v.listId)).toEqual(["80000009-1719792000"]);
  });

  it("toAccounts reads the chart of accounts, keeping account numbers as text", () => {
    const xml = document(
      `<AccountQueryRs ${OK}>`,
      `<AccountRet><ListID>80000010-1719792000</ListID>${stamp}<Name>Inbound</Name><FullName>Freight:Inbound</FullName><IsActive>true</IsActive><ParentRef><ListID>80000011-1719792000</ListID><FullName>Freight</FullName></ParentRef><Sublevel>1</Sublevel><AccountType>Expense</AccountType><AccountNumber>0610</AccountNumber><Desc>Freight in</Desc><SalesTaxCodeRef><ListID>80000040-1719792000</ListID><FullName>NCG</FullName></SalesTaxCodeRef></AccountRet>`,
      `<AccountRet><ListID>80000012-1719792000</ListID>${stamp}<Name>Accounts Payable</Name><FullName>Accounts Payable</FullName><IsActive>false</IsActive><Sublevel>0</Sublevel><AccountType>AccountsPayable</AccountType></AccountRet>`,
      "</AccountQueryRs>",
    );
    expect(toAccounts(parseQbxml(xml)[0])).toEqual([
      { listId: "80000010-1719792000", fullName: "Freight:Inbound", isActive: true, accountType: "Expense", accountNumber: "0610", desc: "Freight in", taxCode: "NCG" },
      { listId: "80000012-1719792000", fullName: "Accounts Payable", isActive: false, accountType: "AccountsPayable", accountNumber: null, desc: null, taxCode: null },
    ]);
  });

  it("toSalesTaxCodes and toItemSalesTaxes read codes and the rates behind them", () => {
    const xml = document(
      `<SalesTaxCodeQueryRs requestID="1" ${OK}>`,
      `<SalesTaxCodeRet><ListID>80000040-1719792000</ListID>${stamp}<Name>NCG</Name><IsActive>true</IsActive><IsTaxable>true</IsTaxable><Desc>Non-capital acq. - GST</Desc><ItemPurchaseTaxRef><ListID>80000060-1719792000</ListID><FullName>NCG</FullName></ItemPurchaseTaxRef></SalesTaxCodeRet>`,
      `<SalesTaxCodeRet><ListID>80000041-1719792000</ListID>${stamp}<Name>GST</Name><IsActive>true</IsActive><IsTaxable>true</IsTaxable><ItemSalesTaxRef><ListID>80000061-1719792000</ListID><FullName>GST</FullName></ItemSalesTaxRef></SalesTaxCodeRet>`,
      "</SalesTaxCodeQueryRs>",
      `<ItemSalesTaxQueryRs requestID="2" ${OK}>`,
      `<ItemSalesTaxRet><ListID>80000060-1719792000</ListID>${stamp}<Name>NCG</Name><IsActive>true</IsActive><TaxRate>10.00</TaxRate></ItemSalesTaxRet>`,
      `<ItemSalesTaxRet><ListID>80000062-1719792000</ListID>${stamp}<Name>WET</Name><TaxRate>12.5%</TaxRate></ItemSalesTaxRet>`,
      `<ItemSalesTaxRet><ListID>80000063-1719792000</ListID>${stamp}<Name>NCF</Name><IsActive>false</IsActive><TaxRate>0</TaxRate></ItemSalesTaxRet>`,
      `<ItemSalesTaxRet><ListID>80000064-1719792000</ListID>${stamp}<Name>NoRate</Name></ItemSalesTaxRet>`,
      "</ItemSalesTaxQueryRs>",
    );
    const [codes, taxes] = parseQbxml(xml);
    expect(toSalesTaxCodes(codes)).toEqual([
      { listId: "80000040-1719792000", name: "NCG", isActive: true, isTaxable: true, desc: "Non-capital acq. - GST", purchaseTaxItem: { listId: "80000060-1719792000", fullName: "NCG" }, salesTaxItem: null },
      { listId: "80000041-1719792000", name: "GST", isActive: true, isTaxable: true, desc: null, purchaseTaxItem: null, salesTaxItem: { listId: "80000061-1719792000", fullName: "GST" } },
    ]);
    expect(toItemSalesTaxes(taxes)).toEqual([
      { listId: "80000060-1719792000", name: "NCG", isActive: true, taxRatePercent: 10 },
      { listId: "80000062-1719792000", name: "WET", isActive: true, taxRatePercent: 12.5 },
      { listId: "80000063-1719792000", name: "NCF", isActive: false, taxRatePercent: 0 },
      { listId: "80000064-1719792000", name: "NoRate", isActive: true, taxRatePercent: null },
    ]);
    expect(() => toSalesTaxCodes(taxes)).toThrow(QbxmlParseError);
    expect(() => toItemSalesTaxes(codes)).toThrow(QbxmlParseError);
  });

  it("toItems reads every kind of item, taking the type from the element name", () => {
    const head = (id: string, name: string, fullName = name): string => `<ListID>${id}</ListID>${stamp}<Name>${name}</Name><FullName>${fullName}</FullName><IsActive>true</IsActive><Sublevel>0</Sublevel>`;
    const code = (element: string, name: string): string => `<${element}><ListID>80000040-1719792000</ListID><FullName>${name}</FullName></${element}>`;
    const xml = document(
      `<ItemQueryRs requestID="i" ${OK}>`,
      // bought only: one tax code, called SalesTaxCodeRef
      `<ItemServiceRet>${head("80000101-1719792000", "Freight Inbound")}${code("SalesTaxCodeRef", "NCG")}<SalesOrPurchase><Desc>Inbound freight</Desc><AccountRef><FullName>Freight:Inbound</FullName></AccountRef></SalesOrPurchase></ItemServiceRet>`,
      // bought and sold: the purchase side has its own description and tax code
      `<ItemNonInventoryRet>${head("80000102-1719792000", "Carton 15kg", "Cartons:Carton 15kg")}${code("SalesTaxCodeRef", "GST")}<SalesAndPurchase><SalesDesc>Carton</SalesDesc><PurchaseDesc>Carton 15kg, waxed</PurchaseDesc>${code("PurchaseTaxCodeRef", "NCG")}</SalesAndPurchase></ItemNonInventoryRet>`,
      `<ItemOtherChargeRet>${head("80000103-1719792000", "Fuel Levy")}<SalesOrPurchase><Desc>Fuel levy</Desc></SalesOrPurchase></ItemOtherChargeRet>`,
      `<ItemInventoryRet>${head("80000104-1719792000", "Live Birds")}${code("SalesTaxCodeRef", "FRE")}<SalesDesc>Whole birds</SalesDesc><PurchaseDesc>Live broiler chickens</PurchaseDesc>${code("PurchaseTaxCodeRef", "NCF")}<QuantityOnHand>0</QuantityOnHand></ItemInventoryRet>`,
      // bought and sold with no purchase tax code: the sales code must not be borrowed
      `<ItemInventoryAssemblyRet>${head("80000105-1719792000", "Gift Pack")}${code("SalesTaxCodeRef", "GST")}<SalesDesc>Gift pack</SalesDesc><PurchaseCost>1.00</PurchaseCost></ItemInventoryAssemblyRet>`,
      `<ItemFixedAssetRet><ListID>80000106-1719792000</ListID>${stamp}<Name>Forklift</Name><IsActive>false</IsActive><AssetDesc>Forklift, 2.5t</AssetDesc></ItemFixedAssetRet>`,
      `<ItemSubtotalRet><ListID>80000107-1719792000</ListID>${stamp}<Name>Subtotal</Name><ItemDesc>Subtotal</ItemDesc></ItemSubtotalRet>`,
      `<ItemDiscountRet>${head("80000108-1719792000", "Discount")}<ItemDesc>Trade discount</ItemDesc>${code("SalesTaxCodeRef", "GST")}</ItemDiscountRet>`,
      `<ItemPaymentRet><ListID>80000109-1719792000</ListID>${stamp}<Name>Deposit</Name></ItemPaymentRet>`,
      `<ItemSalesTaxRet><ListID>80000110-1719792000</ListID>${stamp}<Name>NCG</Name><ItemDesc>Non-capital acquisitions</ItemDesc><TaxRate>10.00</TaxRate></ItemSalesTaxRet>`,
      `<ItemSalesTaxGroupRet><ListID>80000111-1719792000</ListID>${stamp}<Name>Group</Name><ItemSalesTaxRef><FullName>NCG</FullName></ItemSalesTaxRef></ItemSalesTaxGroupRet>`,
      `<ItemGroupRet><ListID>80000112-1719792000</ListID>${stamp}<Name>Starter Kit</Name><ItemDesc>Starter kit</ItemDesc><ItemGroupLine><ItemRef><FullName>Fuel Levy</FullName></ItemRef></ItemGroupLine></ItemGroupRet>`,
      "</ItemQueryRs>",
    );
    const [rs] = parseQbxml(xml);
    expect(toItems(rs)).toEqual([
      { listId: "80000101-1719792000", fullName: "Freight Inbound", itemType: "Service", isActive: true, desc: "Inbound freight", purchaseTaxCode: "NCG" },
      { listId: "80000102-1719792000", fullName: "Cartons:Carton 15kg", itemType: "NonInventory", isActive: true, desc: "Carton 15kg, waxed", purchaseTaxCode: "NCG" },
      { listId: "80000103-1719792000", fullName: "Fuel Levy", itemType: "OtherCharge", isActive: true, desc: "Fuel levy", purchaseTaxCode: null },
      { listId: "80000104-1719792000", fullName: "Live Birds", itemType: "Inventory", isActive: true, desc: "Live broiler chickens", purchaseTaxCode: "NCF" },
      { listId: "80000105-1719792000", fullName: "Gift Pack", itemType: "InventoryAssembly", isActive: true, desc: "Gift pack", purchaseTaxCode: null },
      { listId: "80000106-1719792000", fullName: "Forklift", itemType: "FixedAsset", isActive: false, desc: "Forklift, 2.5t", purchaseTaxCode: null },
      { listId: "80000107-1719792000", fullName: "Subtotal", itemType: "Subtotal", isActive: true, desc: "Subtotal", purchaseTaxCode: null },
      { listId: "80000108-1719792000", fullName: "Discount", itemType: "Discount", isActive: true, desc: "Trade discount", purchaseTaxCode: "GST" },
      { listId: "80000109-1719792000", fullName: "Deposit", itemType: "Payment", isActive: true, desc: null, purchaseTaxCode: null },
      { listId: "80000110-1719792000", fullName: "NCG", itemType: "SalesTax", isActive: true, desc: "Non-capital acquisitions", purchaseTaxCode: null },
      { listId: "80000111-1719792000", fullName: "Group", itemType: "SalesTaxGroup", isActive: true, desc: null, purchaseTaxCode: null },
      { listId: "80000112-1719792000", fullName: "Starter Kit", itemType: "Group", isActive: true, desc: "Starter kit", purchaseTaxCode: null },
    ]);
    // the tax items inside an ItemQueryRs can be read as tax items too
    expect(toItemSalesTaxes(rs)).toEqual([{ listId: "80000110-1719792000", name: "NCG", isActive: true, taxRatePercent: 10 }]);
  });

  it("toClasses reads classes", () => {
    const xml = document(`<ClassQueryRs ${OK}><ClassRet><ListID>80000070-1719792000</ListID>${stamp}<Name>Processing</Name><FullName>Processing</FullName><IsActive>true</IsActive><Sublevel>0</Sublevel></ClassRet><ClassRet><ListID>80000071-1719792000</ListID>${stamp}<Name>Night</Name><FullName>Processing:Night</FullName><IsActive>false</IsActive><Sublevel>1</Sublevel></ClassRet></ClassQueryRs>`);
    expect(toClasses(parseQbxml(xml)[0])).toEqual([
      { listId: "80000070-1719792000", fullName: "Processing", isActive: true },
      { listId: "80000071-1719792000", fullName: "Processing:Night", isActive: false },
    ]);
  });

  it("list converters refuse a record with no ListID", () => {
    expect(() => toClasses(parseQbxml(document(`<ClassQueryRs ${OK}><ClassRet><FullName>X</FullName></ClassRet></ClassQueryRs>`))[0])).toThrow(/no ListID/);
    expect(() => toAccounts(parseQbxml(document(`<AccountQueryRs ${OK}><AccountRet><ListID>1-1</ListID><FullName>X</FullName></AccountRet></AccountQueryRs>`))[0])).toThrow(/no AccountType/);
    expect(() => toVendors(parseQbxml(document(`<VendorQueryRs ${OK}><VendorRet><ListID>1-1</ListID>${stamp}</VendorRet></VendorQueryRs>`))[0])).toThrow(/no Name/);
  });

  it("list converters return nothing for a query that matched nothing", () => {
    const none = (name: string): string => `<${name} requestID="1" statusCode="1" statusSeverity="Info" statusMessage="A query request did not find a matching object in QuickBooks" />`;
    const responses = parseQbxml(document(none("VendorQueryRs"), none("AccountQueryRs"), none("ItemQueryRs"), none("ClassQueryRs"), none("SalesTaxCodeQueryRs"), none("ItemSalesTaxQueryRs")));
    expect(toVendors(responses[0])).toEqual([]);
    expect(toAccounts(responses[1])).toEqual([]);
    expect(toItems(responses[2])).toEqual([]);
    expect(toClasses(responses[3])).toEqual([]);
    expect(toSalesTaxCodes(responses[4])).toEqual([]);
    expect(toItemSalesTaxes(responses[5])).toEqual([]);
  });
});

describe("toTaxPreferences and toCompany", () => {
  const preferences = (tax: string): string => document(`<PreferencesQueryRs requestID="p" ${OK}><PreferencesRet><AccountingPreferences><IsUsingClassTracking>true</IsUsingClassTracking></AccountingPreferences>${tax}</PreferencesRet></PreferencesQueryRs>`);

  it("reads the tax preferences", () => {
    const tax =
      "<SalesTaxPreferences><DefaultItemSalesTaxRef><FullName>GST</FullName></DefaultItemSalesTaxRef><PaySalesTax>Quarterly</PaySalesTax>" +
      "<DefaultTaxableSalesTaxCodeRef><ListID>80000041-1719792000</ListID><FullName>GST</FullName></DefaultTaxableSalesTaxCodeRef>" +
      "<DefaultNonTaxableSalesTaxCodeRef><ListID>80000042-1719792000</ListID><FullName>FRE</FullName></DefaultNonTaxableSalesTaxCodeRef>" +
      "<IsUsingVendorTaxCode>false</IsUsingVendorTaxCode><IsUsingCustomerTaxCode>false</IsUsingCustomerTaxCode><IsUsingAmountsIncludeTax>true</IsUsingAmountsIncludeTax></SalesTaxPreferences>";
    expect(toTaxPreferences(parseQbxml(preferences(tax))[0])).toEqual({ usesTaxInclusiveAmounts: true, usesVendorTaxCode: false, defaultTaxableCode: "GST", defaultNonTaxableCode: "FRE" });
    // "Use supplier tax code": with it on, Reckon works a bill line's GST out itself (see gst_override_may_be_ignored)
    expect(toTaxPreferences(parseQbxml(preferences(tax.replace("<IsUsingVendorTaxCode>false", "<IsUsingVendorTaxCode>true")))[0]).usesVendorTaxCode).toBe(true);
    expect(toTaxPreferences(parseQbxml(preferences(tax.replace("<IsUsingAmountsIncludeTax>true", "<IsUsingAmountsIncludeTax>false")))[0]).usesTaxInclusiveAmounts).toBe(false);
  });

  it("says null, not false, when the company file does not report a setting", () => {
    const tax = "<SalesTaxPreferences><DefaultTaxableSalesTaxCodeRef><FullName>GST</FullName></DefaultTaxableSalesTaxCodeRef></SalesTaxPreferences>";
    expect(toTaxPreferences(parseQbxml(preferences(tax))[0])).toEqual({ usesTaxInclusiveAmounts: null, usesVendorTaxCode: null, defaultTaxableCode: "GST", defaultNonTaxableCode: null });
    expect(toTaxPreferences(parseQbxml(preferences(""))[0])).toEqual({ usesTaxInclusiveAmounts: null, usesVendorTaxCode: null, defaultTaxableCode: null, defaultNonTaxableCode: null });
  });

  it("reads the company name and ABN", () => {
    const company = (inner: string): string => document(`<CompanyQueryRs requestID="c" ${OK}><CompanyRet><IsSampleCompany>false</IsSampleCompany>${inner}</CompanyRet></CompanyQueryRs>`);
    expect(toCompany(parseQbxml(company("<CompanyName>Demo Poultry</CompanyName><LegalCompanyName>Demo Poultry Pty Ltd</LegalCompanyName><EIN>11 123 456 780</EIN>"))[0])).toEqual({
      companyName: "Demo Poultry",
      legalCompanyName: "Demo Poultry Pty Ltd",
      abn: "11123456780",
    });
    expect(toCompany(parseQbxml(company("<CompanyName>Demo</CompanyName><EIN>12-3456789</EIN>"))[0])).toEqual({ companyName: "Demo", legalCompanyName: null, abn: null });
    expect(toCompany(parseQbxml(company(""))[0])).toEqual({ companyName: null, legalCompanyName: null, abn: null });
  });

  it("throws when the response holds no record or is the wrong kind", () => {
    const failed = parseQbxml(document(`<PreferencesQueryRs requestID="p" statusCode="3260" statusSeverity="Error" statusMessage="Insufficient permission level to perform this action." />`, `<CompanyQueryRs requestID="c" statusCode="3260" statusSeverity="Error" statusMessage="No." />`));
    expect(() => toTaxPreferences(failed[0])).toThrow(/holds no preferences \(status 3260/);
    expect(() => toCompany(failed[1])).toThrow(QbxmlParseError);
    expect(() => toCompany(failed[0])).toThrow(/toCompany was given a PreferencesQueryRs/);
    expect(() => toTaxPreferences(failed[1])).toThrow(/toTaxPreferences was given a CompanyQueryRs/);
  });
});
