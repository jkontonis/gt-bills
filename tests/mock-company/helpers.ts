/**
 * Shared by the fake company file tests: send requests the way the app does (builders, then the serialiser), and read
 * the answer the way the app does (the response parser), so each test exercises the whole qbXML round trip.
 */
import { FakeCompanyFile, type FakeCompanyOptions, type FakeCompanySeedInput } from "@/lib/reckon/mock/company";
import { parseQbxml, serializeQbxml, validateQbxmlDocument } from "@/lib/reckon/qbxml";
import type { BillAddInput, OnError, QbxmlResponse, VendorCreditAddInput, XmlNode } from "@/lib/reckon/qbxml";

/** A clock that starts at a fixed moment and moves on one second every time it is read. */
export function tickingClock(startIso = "2026-07-02T03:04:05Z"): () => Date {
  let next = Date.parse(startIso);
  return () => {
    const now = new Date(next);
    next += 1000;
    return now;
  };
}

export function newCompany(seed: FakeCompanySeedInput = {}, options: Partial<FakeCompanyOptions> = {}): FakeCompanyFile {
  return new FakeCompanyFile(seed, { now: tickingClock(), ...options });
}

/** Sends request elements as one document and returns the parsed responses. The document must be valid qbXML. */
export function send(company: FakeCompanyFile, requests: XmlNode[], onError: OnError = "continueOnError"): QbxmlResponse[] {
  const xml = serializeQbxml(requests, { onError });
  const problems = validateQbxmlDocument(xml);
  if (problems.length > 0) throw new Error(`The test built an invalid document: ${problems.join(" ")}`);
  return parseQbxml(company.process(xml));
}

/** Wraps raw request XML (for requests the builders refuse to make) in the standard envelope. */
export function envelope(inner: string, onError: OnError = "continueOnError"): string {
  return `<?xml version="1.0"?><?qbxml version="6.1"?><QBXML><QBXMLMsgsRq onError="${onError}">${inner}</QBXMLMsgsRq></QBXML>`;
}

/** Sends raw request XML and returns the parsed responses. */
export function sendRaw(company: FakeCompanyFile, inner: string, onError: OnError = "continueOnError"): QbxmlResponse[] {
  return parseQbxml(company.process(envelope(inner, onError)));
}

/** A plain bill on the default company: one GST line of $100.00, unless changed. */
export function bill(change: Partial<BillAddInput> = {}): BillAddInput {
  return {
    requestId: "bill-1",
    vendor: { fullName: "Mallee Transport & Logistics" },
    txnDate: "2026-07-01",
    refNumber: "INV-1001",
    isTaxIncluded: false,
    expenseLines: [{ account: { fullName: "Freight:Inbound" }, amount: 10000, taxCode: "NCG" }],
    itemLines: [],
    ...change,
  };
}

/** A plain supplier credit on the default company. */
export function credit(change: Partial<VendorCreditAddInput> = {}): VendorCreditAddInput {
  return {
    requestId: "credit-1",
    vendor: { fullName: "Ironbark Packaging Supplies" },
    txnDate: "2026-07-03",
    refNumber: "CN-501",
    isTaxIncluded: false,
    expenseLines: [{ account: { fullName: "Cost of Goods Sold:Packaging" }, amount: 5000, taxCode: "NCG" }],
    itemLines: [],
    ...change,
  };
}

/** The ListID of a seeded supplier, by name. */
export function vendorId(company: FakeCompanyFile, name: string): string {
  const found = company.vendors.find((v) => v.name === name);
  if (!found) throw new Error(`No supplier called ${name} in the fake company file.`);
  return found.listId;
}
