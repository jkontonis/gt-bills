/**
 * A pretend Reckon company file.
 *
 * `FakeCompanyFile.process(qbxml)` takes the qbXML request document the app would post to Reckon Accounts Hosted and
 * returns the qbXML response document, keeping suppliers, accounts, tax codes, items, classes and whatever bills and
 * supplier credits have been added in memory. Tests and `npm run mock:reckon` use it in place of the real thing, for
 * which there are no credentials to test against.
 *
 * How far to trust it. The shape of the documents (element names and order, the status attributes, statusCode 0 and
 * its "Status OK") follows the AU qbXML 6.1 specs and the samples in Reckon's own documentation. So do three
 * behaviours Reckon documents: a TaxAmount on a bill line is ignored when the supplier or the expense account has a
 * default tax code (its SDK known issues page), gross amounts with IsTaxIncluded need the company preference that
 * allows them (statusCode 1000 otherwise), and a document the SDK's parser cannot accept is refused whole with an
 * HTTP 500 (Reckon's Postman collection, "500 - Invalid QBXML Operation"). The rest is the desktop SDK's behaviour as
 * best known. It is marked "assumed" where it happens in the code and gathered in the list below, which is the list
 * of things to check against the real Reckon on the first live test. Where the fake cannot honestly emulate
 * something (item groups, billable lines, payment terms on a bill, a GST amount on a GST-free code ...) it answers
 * with an error that says so, rather than pretending.
 *
 * What follows from that for the app: the fake agreeing with a figure is not proof that Reckon will. After every
 * BillAdd or VendorCreditAdd the caller must compare the AmountDue / CreditAmount that came back with the total it
 * meant to post, and must go by statusSeverity and whether a Ret came back, never by an exact status code.
 *
 * Assumed (not confirmed by any Reckon document):
 *   1. Status codes and wording other than 0 "Status OK" and 1000: 1 for a query that matches nothing, 500 (Warn) for
 *      a TxnID / ListID / FullName that is not there, 3140 invalid reference, 3100 name in use, 3120 not found,
 *      3180 cannot save, 3231 not processed after stopOnError, 3000-3070 and 3150/3210 for bad values.
 *   2. Names (suppliers, accounts, items, classes, tax codes) and reference numbers match without regard to capitals;
 *      a ListID wins over a FullName when a Ref gives both.
 *   3. An inactive supplier, account, item, class or tax code is refused as an invalid reference.
 *   4. A line with no tax code takes the supplier's default code, failing that the account's default code or the
 *      item's purchase tax code; with no code anywhere it carries no GST.
 *   5. GST is worked out line by line and rounded to the cent, halves away from zero.
 *   6. Where a TaxAmount may be overridden it is taken exactly as sent, however far it is from the rate, including a
 *      GST amount bigger than the gross amount it is supposed to be part of.
 *   7. The known issue pins the amount, not the code: the line's own tax code is still used, at its rate. It applies
 *      to supplier credits as it does to bills, and not to an item's purchase tax code.
 *   8. Sending gross amounts while the company preference is off answers statusCode 1000 for bills and credits too
 *      (Reckon documents that answer for journals).
 *   9. A bill or credit whose total comes to less than zero is refused; a total of zero is saved.
 *  10. A bill sent without a due date falls due "DaysBillsAreDue" days after its date.
 *  11. A second bill with a reference number already used is accepted.
 *  12. In a BillQuery, an EntityFilter naming a supplier who is not in the file is an error, not "nothing matched".
 *  13. IsUsingAmountsIncludeTax reports the preference "Allow tax inclusive (gross) prices and costs to be entered",
 *      and the company's ABN travels in CompanyRet/EIN.
 *  14. TxnDel of a transaction that is not there answers an error (3120); VendorAdd refuses a colon in a name.
 *  15. Which mistakes the SDK's parser refuses the whole document for. Reckon's sample shows it for a request type
 *      that does not exist; here the same is done for anything that breaks the qbXML schema (an unknown element, the
 *      wrong order, a missing element, a value outside a fixed list), while a value that is too long or badly
 *      formatted gets an error status on its own request.
 *
 * Not emulated, answered with an error (3250) because what Reckon does is not documented either way:
 *   - a TaxAmount other than 0.00 on a line whose tax code carries no GST on purchases (a 0% code such as NCF, or a
 *     sales-only code), or on a line that ends up with no tax code at all. Reckon's Desktop FAQ says of a GST-free
 *     line only that "you would not set a tax amount";
 *   - a ClassRef while the company file has class tracking switched off.
 *
 * Money is whole cents throughout; GST is worked out with integer arithmetic.
 */

import type { Cents } from "@/lib/types";
import type { XmlNode } from "@/lib/reckon/qbxml/types";
import { amountToCents, centsToAmount } from "@/lib/reckon/qbxml/amounts";
import { XmlSyntaxError } from "@/lib/reckon/qbxml/errors";
import { readRequestDocument, type RequestDocument, type RequestProblem } from "@/lib/reckon/qbxml/validate";
import { escapeXml } from "@/lib/reckon/qbxml/xml";

/**
 * The document itself could not be accepted: not well-formed XML, no `<?qbxml version="6.1"?>`, no QBXMLMsgsRq, a
 * request type the company file does not have or, unless `malformedRequests` is "status", a request that breaks the
 * qbXML schema. Nothing in the document has been run. The real Hosted API answers these with an HTTP 500, not qbXML.
 */
export class FakeCompanyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FakeCompanyError";
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// What the company file is made of
// ---------------------------------------------------------------------------------------------------------------------
/** A tax item: the thing that carries a percentage (ItemSalesTaxRet). */
export interface FakeTaxItemSeed {
  name: string;
  ratePercent: number;
  desc?: string;
  taxVendor?: string; // the supplier the tax is paid to (must be in `vendors`)
  isActive?: boolean;
}

/** A tax code (SalesTaxCodeRet). Bills use the rate of its purchase tax item; a code without one adds no GST to a bill. */
export interface FakeTaxCodeSeed {
  name: string;
  desc?: string;
  isTaxable: boolean;
  purchaseTaxItem?: string;
  salesTaxItem?: string;
  isActive?: boolean;
}

export interface FakeAccountSeed {
  fullName: string; // "Freight:Inbound" is the sub-account Inbound of Freight; the parent must be listed first
  accountType: string;
  accountNumber?: string;
  desc?: string;
  taxCode?: string; // the account's default tax code
  isActive?: boolean;
}

export interface FakeVendorSeed {
  name: string;
  companyName?: string;
  abn?: string; // stored and returned as typed (VendorTaxIdent)
  email?: string;
  phone?: string;
  termsName?: string;
  /** A default tax code on the supplier. qbXML 6.1 does not report it, but it changes how bill lines are taxed. */
  defaultTaxCode?: string;
  isActive?: boolean;
}

export interface FakeItemSeed {
  fullName: string; // "Cartons:Carton 15kg" is a sub-item; the parent must be listed first
  itemType: "Service" | "NonInventory" | "OtherCharge" | "Inventory";
  purchaseDesc?: string;
  purchaseTaxCode?: string;
  expenseAccount?: string; // expense or cost of goods sold account
  /** Any of the three sales fields makes the item "bought and sold" (SalesAndPurchase), as inventory always is. */
  salesDesc?: string;
  salesTaxCode?: string;
  incomeAccount?: string;
  assetAccount?: string; // inventory items only
  isActive?: boolean;
}

export interface FakeClassSeed {
  fullName: string;
  isActive?: boolean;
}

export interface FakeCompanyDetails {
  companyName: string;
  legalCompanyName: string;
  abn: string | null; // returned in CompanyRet/EIN as typed
}

export interface FakePreferences {
  /**
   * "Allow tax inclusive (gross) prices and costs to be entered" (Edit > Preferences > Tax > Company Preferences).
   * Reckon documents that gross amounts are refused while it is off. Reported as IsUsingAmountsIncludeTax, which is
   * assumed: no Reckon document says which preference that flag stands for.
   */
  allowTaxInclusiveAmounts: boolean;
  defaultTaxableCode: string;
  defaultNonTaxableCode: string;
  /** Off: a ClassRef on a line is answered with a "not emulated" error (what Reckon does then is not documented). */
  usingClassTracking: boolean;
  /** A bill sent without a due date falls due this many days after its date (assumed). */
  daysBillsAreDue: number;
}

export interface FakeCompanySeed {
  company: FakeCompanyDetails;
  preferences: FakePreferences;
  taxItems: FakeTaxItemSeed[];
  taxCodes: FakeTaxCodeSeed[];
  accounts: FakeAccountSeed[];
  vendors: FakeVendorSeed[];
  items: FakeItemSeed[];
  classes: FakeClassSeed[];
}

/** What the constructor takes: any part of a seed; `company` and `preferences` may themselves be partial. */
export type FakeCompanySeedInput = Partial<Omit<FakeCompanySeed, "company" | "preferences">> & {
  company?: Partial<FakeCompanyDetails>;
  preferences?: Partial<FakePreferences>;
};

/**
 * Each option defaults to what Reckon documents or, failing that, to what the desktop SDK is known for, so a test
 * that says nothing gets the behaviour most likely to be met in production. The other setting is there for tests that
 * need it and must be asked for.
 */
export interface FakeCompanyOptions {
  /**
   * Reckon's known issue "If you have a default tax code assigned supplier, customer or expense account, you cannot
   * override the tax amount in the bill line": on such a line an explicit TaxAmount is ignored and the GST is worked
   * out from the tax code's rate instead, with no error and no warning.
   *
   * On by default, because that is what Reckon's own known-issues page says happens, and expense accounts with a
   * default tax code are the ordinary case (the default company has several). Switch it off only to see what the
   * transaction would look like if the override were honoured. Whichever way it is set, the fake's total is only
   * what this fake worked out: the caller's own check of AmountDue against the total it meant to post is what
   * protects the ledger.
   */
  ignoreTaxAmountWhenDefaultTaxCode: boolean;
  /**
   * What a request that breaks the qbXML rules gets.
   *   "reject" (default): a structural mistake (unknown element, wrong order, missing element, a value outside a
   *             fixed list ...) makes `process` throw FakeCompanyError for the whole document and nothing in it is
   *             run, which is what the real SDK's parser does (the Hosted API answers HTTP 500; Reckon's Postman
   *             collection shows it for an unknown request type). Values that are merely too long or badly formatted
   *             still get an error status of their own, as the SDK gives them.
   *   "status": every broken request gets its own error status saying exactly what was wrong, and the other
   *             requests in the document run. Handy for diagnosis in a test; the real thing never does this.
   */
  malformedRequests: "status" | "reject";
  /**
   * What a lookup by TxnID, ListID or FullName gets when a record asked for is not there.
   *   true (default): statusCode 500, severity Warn, "...could not be found in QuickBooks", along with whichever of
   *         the requested records do exist. Assumed: it is the desktop SDK's convention, not something Reckon's
   *         documents state.
   *   false: statusCode 1, the same answer as a filter that matches nothing.
   * A caller that reads "no Ret came back" copes with both, and that is the test to write.
   */
  warnOnMissingId: boolean;
  /** The clock, for TimeCreated, TimeModified and the IDs made from them. Defaults to the real one. */
  now: () => Date;
}

// ---------------------------------------------------------------------------------------------------------------------
// Records as kept (and as the read-only accessors hand them out)
// ---------------------------------------------------------------------------------------------------------------------
export interface FakeRef {
  listId: string;
  fullName: string;
}

interface ListRecord {
  listId: string;
  editSequence: string;
  timeCreated: string;
  timeModified: string;
  isActive: boolean;
}

export interface FakeVendor extends ListRecord {
  name: string;
  companyName: string | null;
  abn: string | null;
  email: string | null;
  phone: string | null;
  termsName: string | null;
  defaultTaxCode: string | null;
  /** Other plain fields given to VendorAdd (address, contact ...), echoed back in VendorRet. */
  extras: Record<string, XmlNode>;
}

export interface FakeAccount extends ListRecord {
  fullName: string;
  accountType: string;
  accountNumber: string | null;
  desc: string | null;
  taxCode: string | null;
}

export interface FakeTaxItem extends ListRecord {
  name: string;
  ratePercent: number;
  desc: string | null;
  taxVendor: string | null;
}

export interface FakeTaxCode extends ListRecord {
  name: string;
  desc: string | null;
  isTaxable: boolean;
  purchaseTaxItem: string | null;
  salesTaxItem: string | null;
}

export interface FakeItem extends ListRecord {
  fullName: string;
  itemType: FakeItemSeed["itemType"];
  purchaseDesc: string | null;
  purchaseTaxCode: string | null;
  expenseAccount: string | null;
  salesDesc: string | null;
  salesTaxCode: string | null;
  incomeAccount: string | null;
  assetAccount: string | null;
  boughtAndSold: boolean;
}

export interface FakeClass extends ListRecord {
  fullName: string;
}

export interface FakeTxnLine {
  kind: "expense" | "item";
  txnLineId: string;
  account: FakeRef | null;
  item: FakeRef | null;
  desc: string | null;
  quantity: string | null;
  cost: string | null;
  /** The line amount as it was sent: excluding GST, or including it when the transaction is tax inclusive. */
  amount: Cents;
  /** The TaxAmount that was sent, if any (it may have been ignored: see `tax`). */
  taxAmountSent: Cents | null;
  net: Cents; // excluding GST
  tax: Cents; // the GST Reckon recorded for the line
  taxCode: string | null; // the code used, whether sent or defaulted from the supplier, account or item
  class: FakeRef | null;
}

export interface FakeTxn {
  type: "Bill" | "VendorCredit";
  txnId: string;
  editSequence: string;
  timeCreated: string;
  timeModified: string;
  txnNumber: number;
  vendor: FakeRef;
  apAccount: FakeRef;
  txnDate: string;
  dueDate: string | null;
  refNumber: string | null;
  memo: string | null;
  isTaxIncluded: boolean;
  lines: FakeTxnLine[];
  subtotal: Cents; // excluding GST
  taxTotal: Cents;
  total: Cents; // including GST: AmountDue on a bill, CreditAmount on a credit
}

// ---------------------------------------------------------------------------------------------------------------------
// The default company: a made-up poultry processor. Every name and ABN here is invented (the ABNs only pass the
// checksum), so nothing in it should be mistaken for a real business's details.
// ---------------------------------------------------------------------------------------------------------------------
const ATO = "Australian Taxation Office";

export const DEFAULT_SEED: FakeCompanySeed = {
  company: { companyName: "Demo Poultry Processors", legalCompanyName: "Demo Poultry Processors Pty Ltd", abn: "11 123 456 780" },
  preferences: { allowTaxInclusiveAmounts: true, defaultTaxableCode: "GST", defaultNonTaxableCode: "FRE", usingClassTracking: true, daysBillsAreDue: 10 },
  taxItems: [
    { name: "GST", ratePercent: 10, desc: "Goods and services tax", taxVendor: ATO },
    { name: "FRE", ratePercent: 0, desc: "GST free", taxVendor: ATO },
    { name: "EXP", ratePercent: 0, desc: "GST free exports", taxVendor: ATO },
    { name: "NCG", ratePercent: 10, desc: "Non-capital acquisitions, GST", taxVendor: ATO },
    { name: "NCF", ratePercent: 0, desc: "Non-capital acquisitions, GST free", taxVendor: ATO },
    { name: "CAG", ratePercent: 10, desc: "Capital acquisitions, GST", taxVendor: ATO },
    { name: "INP", ratePercent: 0, desc: "Input taxed purchases", taxVendor: ATO },
  ],
  taxCodes: [
    { name: "GST", desc: "Goods and services tax", isTaxable: true, purchaseTaxItem: "GST", salesTaxItem: "GST" },
    { name: "FRE", desc: "GST free", isTaxable: false, purchaseTaxItem: "FRE", salesTaxItem: "FRE" },
    // a sales-only code: on a bill it adds no GST, which is exactly why the app must not offer it for bills
    { name: "EXP", desc: "GST free exports", isTaxable: false, salesTaxItem: "EXP" },
    { name: "NCG", desc: "Non-capital acq. - GST", isTaxable: true, purchaseTaxItem: "NCG" },
    { name: "NCF", desc: "Non-capital acq. - GST free", isTaxable: false, purchaseTaxItem: "NCF" },
    { name: "CAG", desc: "Capital acquisitions - GST", isTaxable: true, purchaseTaxItem: "CAG" },
    { name: "INP", desc: "Input taxed purchases", isTaxable: false, purchaseTaxItem: "INP" },
  ],
  accounts: [
    { fullName: "Cheque Account", accountType: "Bank", accountNumber: "1000" },
    { fullName: "Accounts Receivable", accountType: "AccountsReceivable", accountNumber: "1200" },
    { fullName: "Inventory Asset", accountType: "OtherCurrentAsset", accountNumber: "1300" },
    { fullName: "Plant & Equipment", accountType: "FixedAsset", accountNumber: "1500", desc: "Processing plant, chillers and vehicles", taxCode: "CAG" },
    { fullName: "Accounts Payable", accountType: "AccountsPayable", accountNumber: "2000" },
    { fullName: "Tax Payable", accountType: "OtherCurrentLiability", accountNumber: "2200" },
    { fullName: "Sales", accountType: "Income", accountNumber: "4000", taxCode: "FRE" },
    { fullName: "Cost of Goods Sold", accountType: "CostOfGoodsSold", accountNumber: "5000" },
    { fullName: "Cost of Goods Sold:Live Birds", accountType: "CostOfGoodsSold", accountNumber: "5010", desc: "Live birds from growers", taxCode: "NCF" },
    { fullName: "Cost of Goods Sold:Packaging", accountType: "CostOfGoodsSold", accountNumber: "5020", desc: "Cartons, trays, film and labels" },
    { fullName: "Freight", accountType: "Expense", accountNumber: "6100" },
    { fullName: "Freight:Inbound", accountType: "Expense", accountNumber: "6110" },
    { fullName: "Freight:Outbound", accountType: "Expense", accountNumber: "6120" },
    { fullName: "Utilities", accountType: "Expense", accountNumber: "6300" },
    { fullName: "Utilities:Electricity", accountType: "Expense", accountNumber: "6310", taxCode: "NCG" },
    { fullName: "Utilities:Water", accountType: "Expense", accountNumber: "6320", taxCode: "NCF" },
    { fullName: "Repairs & Maintenance", accountType: "Expense", accountNumber: "6400" },
    { fullName: "Cleaning & Hygiene", accountType: "Expense", accountNumber: "6450" },
    { fullName: "Insurance", accountType: "Expense", accountNumber: "6500" },
    { fullName: "Bank Charges", accountType: "Expense", accountNumber: "6600", taxCode: "INP" },
    { fullName: "Office Supplies", accountType: "Expense", accountNumber: "6700" },
    { fullName: "Labour Hire", accountType: "Expense", accountNumber: "6800" },
    { fullName: "Old Freight Account", accountType: "Expense", accountNumber: "6199", desc: "Replaced by Freight:Inbound", isActive: false },
  ],
  vendors: [
    { name: ATO, companyName: ATO },
    { name: "Wattle Creek Growers", companyName: "Wattle Creek Growers Pty Ltd", abn: "42 600 100 200", email: "accounts@wattlecreekgrowers.example", phone: "03 5550 0101", termsName: "Net 14" },
    { name: "Ironbark Packaging Supplies", companyName: "Ironbark Packaging Supplies Pty Ltd", abn: "18 087 654 321", email: "ar@ironbarkpackaging.example", phone: "03 5550 0102", termsName: "Net 30" },
    { name: "Mallee Transport & Logistics", companyName: "Mallee Transport & Logistics Pty Ltd", abn: "43 111 222 333", phone: "03 5550 0103", termsName: "Net 30" },
    { name: "O'Brien's Refrigeration", companyName: "O'Brien's Refrigeration Services", abn: "62 555 000 111", phone: "0400 555 104" },
    { name: "Café Délice Catering", companyName: "Café Délice Catering", email: "hello@cafedelice.example" },
    { name: "Bass Coast Energy", companyName: "Bass Coast Energy Ltd", abn: "18 640 209 876", termsName: "Net 14" },
    { name: "Coolabah Water Services", companyName: "Coolabah Water Services", abn: "22 700 311 452" },
    { name: "Platypus Pest Control", abn: "11 098 765 432", phone: "03 5550 0108" },
    { name: "Banksia Cleaning & Hygiene", companyName: "Banksia Cleaning & Hygiene Pty Ltd", abn: "94 314 159 265", termsName: "Net 30" },
    { name: "Jacaranda Insurance Brokers", companyName: "Jacaranda Insurance Brokers Pty Ltd", abn: "20 271 828 182" },
    { name: "Bunyip Labour Hire", companyName: "Bunyip Labour Hire Pty Ltd", abn: "43 161 803 398", email: "payroll@bunyiplabour.example", termsName: "Net 7" },
    { name: "Quoll Stationery", phone: "03 5550 0112" },
    { name: "Brolga Freight (old account)", companyName: "Brolga Freight Pty Ltd", abn: "21 141 421 356", isActive: false },
  ],
  items: [
    { fullName: "Freight Inbound", itemType: "Service", purchaseDesc: "Inbound freight", purchaseTaxCode: "NCG", expenseAccount: "Freight:Inbound" },
    { fullName: "Cartons", itemType: "NonInventory", purchaseDesc: "Cartons", purchaseTaxCode: "NCG", expenseAccount: "Cost of Goods Sold:Packaging" },
    {
      fullName: "Cartons:Carton 15kg",
      itemType: "NonInventory",
      purchaseDesc: "Carton 15kg, waxed",
      purchaseTaxCode: "NCG",
      expenseAccount: "Cost of Goods Sold:Packaging",
      salesDesc: "Carton 15kg",
      salesTaxCode: "GST",
      incomeAccount: "Sales",
    },
    {
      fullName: "Live Birds",
      itemType: "Inventory",
      purchaseDesc: "Live broiler chickens",
      purchaseTaxCode: "NCF",
      expenseAccount: "Cost of Goods Sold:Live Birds",
      salesDesc: "Whole birds",
      salesTaxCode: "FRE",
      incomeAccount: "Sales",
      assetAccount: "Inventory Asset",
    },
    { fullName: "Fuel Levy", itemType: "OtherCharge", purchaseDesc: "Fuel levy", purchaseTaxCode: "NCG", expenseAccount: "Freight:Inbound" },
    { fullName: "Pallet Hire", itemType: "Service", purchaseDesc: "Pallet hire (no longer used)", purchaseTaxCode: "NCG", expenseAccount: "Freight:Inbound", isActive: false },
  ],
  classes: [{ fullName: "Processing" }, { fullName: "Distribution" }],
};

// ---------------------------------------------------------------------------------------------------------------------
// Statuses
// ---------------------------------------------------------------------------------------------------------------------
type Severity = "Info" | "Warn" | "Error";

interface Outcome {
  code: number;
  severity: Severity;
  message: string;
  body: XmlNode[];
}

/** Thrown inside a handler to answer the request with an error status. Nothing is saved when one is thrown. */
class Refusal extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

// Only 0 "Status OK" and 1000 are confirmed by Reckon's own pages. The other codes and wordings are assumed: they are
// the desktop SDK's, from memory of its documentation. The app should lean on the severity and on whether a Ret came
// back, and show the message; it should never switch on the code.
const STATUS = {
  noMatch: 1, // a query found nothing
  missingId: 500, // Warn: one of the requested IDs was not found
  badId: 3000,
  badBoolean: 3010,
  badDate: 3020,
  badAmount: 3030,
  badNumber: 3040,
  tooLong: 3070,
  nameInUse: 3100,
  notFound: 3120,
  invalidReference: 3140,
  missingElement: 3150,
  cannotSave: 3180,
  invalidValue: 3210,
  notProcessed: 3231, // skipped because an earlier request failed under stopOnError
  notAvailable: 3250,
  internalError: 1000, // Reckon's documented answer to tax-inclusive amounts when the company preference is off
} as const;

const NOT_IN_LIST = "QuickBooks error message: Invalid argument.  The specified record does not exist in the list.";

function ok(body: XmlNode[]): Outcome {
  return { code: 0, severity: "Info", message: "Status OK", body };
}

function noMatch(): Outcome {
  return { code: STATUS.noMatch, severity: "Info", message: "A query request did not find a matching object in QuickBooks", body: [] };
}

function notEmulated(what: string): Refusal {
  return new Refusal(STATUS.notAvailable, `This feature is not enabled or not available in this version of QuickBooks.  (FakeCompanyFile does not emulate ${what}.)`);
}

/** Problems the real SDK's XML parser would reject the whole document for, as opposed to a bad value in a valid document. */
function isStructural(problem: RequestProblem): boolean {
  return problem.kind !== "format" && problem.kind !== "max-length";
}

function invalidRequestOutcome(problems: RequestProblem[]): Outcome {
  const first = problems[0];
  let code: number = STATUS.invalidValue;
  let lead = "The request is not valid qbXML 6.1.";
  if (first.kind === "missing") {
    code = STATUS.missingElement;
    lead = `There is a missing element: "${first.element}".`;
  } else if (first.kind === "max-length") {
    code = STATUS.tooLong;
    lead = `The string "${first.value ?? ""}" in the field "${first.element}" is too long.`;
  } else if (first.kind === "enum") {
    lead = `The "${first.element}" field has an invalid value "${first.value ?? ""}".`;
  } else if (first.kind === "format") {
    const value = first.value ?? "";
    switch (first.valueType) {
      case "IDTYPE":
        code = STATUS.badId;
        lead = `The given object ID "${value}" in the field "${first.element}" is invalid.`;
        break;
      case "BOOLTYPE":
        code = STATUS.badBoolean;
        lead = `There was an error when converting the boolean value "${value}" in the field "${first.element}".`;
        break;
      case "DATETYPE":
      case "DATETIMETYPE":
        code = STATUS.badDate;
        lead = `There was an error when converting the date value "${value}" in the field "${first.element}".`;
        break;
      case "AMTTYPE":
        code = STATUS.badAmount;
        lead = `There was an error when converting the amount "${value}" in the field "${first.element}".`;
        break;
      default:
        code = STATUS.badNumber;
        lead = `There was an error when converting the value "${value}" in the field "${first.element}".`;
    }
  }
  const shown = problems.slice(0, 5).map((p) => p.message);
  const more = problems.length > shown.length ? ` (and ${problems.length - shown.length} more)` : "";
  return { code, severity: "Error", message: `${lead}  ${shown.join(" ")}${more}`, body: [] };
}

// ---------------------------------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------------------------------
function child(node: XmlNode, name: string): XmlNode | undefined {
  return node.children?.find((c) => c.name === name);
}

function childrenNamed(node: XmlNode, name: string): XmlNode[] {
  return (node.children ?? []).filter((c) => c.name === name);
}

/** The text of a child element, or null when the element is absent or empty. */
function value(node: XmlNode, name: string): string | null {
  const text = child(node, name)?.text;
  return text === undefined || text === "" ? null : text;
}

function leaf(name: string, text: string): XmlNode {
  return { name, text };
}

function optional(name: string, text: string | null): XmlNode[] {
  return text === null || text === "" ? [] : [leaf(name, text)];
}

function refNode(name: string, ref: FakeRef | null): XmlNode[] {
  return ref === null ? [] : [{ name, children: [leaf("ListID", ref.listId), leaf("FullName", ref.fullName)] }];
}

function sameName(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase(); // assumed: list names are not case-sensitive in Reckon
}

function isTrue(text: string | null): boolean {
  return text === "true" || text === "1";
}

function lastSegment(fullName: string): string {
  return fullName.slice(fullName.lastIndexOf(":") + 1);
}

function parentName(fullName: string): string | null {
  const at = fullName.lastIndexOf(":");
  return at < 0 ? null : fullName.slice(0, at);
}

function pad(n: number, width = 2): string {
  return String(n).padStart(width, "0");
}

/** A moment as Reckon's samples write it: 2022-02-07T22:29:52+00:00. */
function stamp(when: Date): string {
  return (
    `${pad(when.getUTCFullYear(), 4)}-${pad(when.getUTCMonth() + 1)}-${pad(when.getUTCDate())}` +
    `T${pad(when.getUTCHours())}:${pad(when.getUTCMinutes())}:${pad(when.getUTCSeconds())}+00:00`
  );
}

/**
 * A qbXML date or date-time as milliseconds. A bare date means the start of that day, or the end of it when
 * `endOfDay` is set (so "changed up to 2026-07-01" includes the whole of the 1st); no offset means UTC here.
 */
function instant(text: string, endOfDay = false): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:([+-])(\d{2}):(\d{2}))?)?$/.exec(text);
  if (!m) return Number.NaN;
  const day = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (m[4] === undefined) return endOfDay ? day + 86_399_999 : day;
  const offset = m[7] ? (m[7] === "-" ? -1 : 1) * (Number(m[8]) * 60 + Number(m[9])) * 60_000 : 0;
  return day + (Number(m[4]) * 3600 + Number(m[5]) * 60 + Number(m[6])) * 1000 - offset;
}

function addDays(date: string, days: number): string {
  const when = new Date(instant(date) + days * 86_400_000);
  return `${pad(when.getUTCFullYear(), 4)}-${pad(when.getUTCMonth() + 1)}-${pad(when.getUTCDate())}`;
}

// BigInt(...) rather than 1n literals: the project compiles to a target older than ES2020, which has no literals.
const ZERO = BigInt(0);
const TWO = BigInt(2);
const HUNDRED = BigInt(100);
const RATE_SCALE = BigInt(100_000); // tax rates are held as hundred-thousandths of a percent, so 12.5% is exact

/**
 * n / d rounded to the nearest whole number, halves away from zero (so 0.5 cents becomes 1 cent and -0.5 becomes -1).
 * Assumed: Reckon does not document how it rounds GST, or whether it rounds each line or the whole bill.
 */
function roundDivide(n: bigint, d: bigint): bigint {
  const negative = n < ZERO;
  const magnitude = negative ? -n : n;
  const quotient = (TWO * magnitude + d) / (TWO * d);
  return negative ? -quotient : quotient;
}

function scaledRate(ratePercent: number): bigint {
  return BigInt(Math.round(ratePercent * 100_000));
}

/** GST on an amount that excludes it. */
function taxOnNet(net: Cents, rate: bigint): Cents {
  return Number(roundDivide(BigInt(net) * rate, HUNDRED * RATE_SCALE));
}

/** The GST inside an amount that includes it. */
function taxInGross(gross: Cents, rate: bigint): Cents {
  return Number(roundDivide(BigInt(gross) * rate, HUNDRED * RATE_SCALE + rate));
}

function percentText(ratePercent: number): string {
  const scaled = scaledRate(ratePercent);
  const whole = scaled / RATE_SCALE;
  const fraction = (scaled % RATE_SCALE).toString().padStart(5, "0").replace(/0{1,3}$/, "");
  return `${whole}.${fraction}`;
}

function renderLines(node: XmlNode, out: string[]): void {
  let open = `<${node.name}`;
  for (const [key, text] of Object.entries(node.attrs ?? {})) open += ` ${key}="${escapeXml(text)}"`;
  if (node.children && node.children.length > 0) {
    out.push(`${open}>`);
    for (const kid of node.children) renderLines(kid, out);
    out.push(`</${node.name}>`);
  } else if (node.text !== undefined) {
    out.push(`${open}>${escapeXml(node.text)}</${node.name}>`);
  } else {
    out.push(`${open} />`);
  }
}

// Seed records all carry this moment, so their ListIDs are the same every time the fake starts: the app can keep
// them in its own database across restarts of `npm run mock:reckon`.
const SEED_TIME = new Date(Date.UTC(2024, 6, 1, 0, 0, 0));

const VENDOR_EXTRAS_BEFORE_PHONE = ["Salutation", "FirstName", "MiddleName", "LastName", "VendorAddress"];
const VENDOR_EXTRAS_AROUND_EMAIL = ["AltPhone", "Fax"];
const VENDOR_EXTRAS_AFTER_EMAIL = ["Contact", "AltContact", "NameOnCheck", "AccountNumber", "Notes"];
const VENDOR_EXTRAS_AFTER_TERMS = ["CreditLimit"];
const VENDOR_EXTRAS_AFTER_ABN = ["IsVendorEligibleFor1099"];
const VENDOR_EXTRAS = [...VENDOR_EXTRAS_BEFORE_PHONE, ...VENDOR_EXTRAS_AROUND_EMAIL, ...VENDOR_EXTRAS_AFTER_EMAIL, ...VENDOR_EXTRAS_AFTER_TERMS, ...VENDOR_EXTRAS_AFTER_ABN];

// ---------------------------------------------------------------------------------------------------------------------
// The company file
// ---------------------------------------------------------------------------------------------------------------------
export class FakeCompanyFile {
  /** Behaviour switches. They can be changed between calls to `process`. */
  readonly options: FakeCompanyOptions;

  private readonly seed: FakeCompanySeed;
  private company!: FakeCompanyDetails;
  private preferences!: FakePreferences;
  private taxItemList: FakeTaxItem[] = [];
  private taxCodeList: FakeTaxCode[] = [];
  private accountList: FakeAccount[] = [];
  private vendorList: FakeVendor[] = [];
  private itemList: FakeItem[] = [];
  private classList: FakeClass[] = [];
  private terms = new Map<string, string>(); // terms name -> ListID
  private billList: FakeTxn[] = [];
  private creditList: FakeTxn[] = [];
  private nextListNumber = 1;
  private nextTxnNumber = 1;
  private nextObjectNumber = 1;

  constructor(seed: FakeCompanySeedInput = {}, options: Partial<FakeCompanyOptions> = {}) {
    // a key given as undefined means "use the default", the same as a key left out (a plain spread would wipe the default)
    const given = <T extends object>(part: T | undefined): Partial<T> => Object.fromEntries(Object.entries(part ?? {}).filter(([, v]) => v !== undefined)) as Partial<T>;
    this.seed = structuredClone({
      ...DEFAULT_SEED,
      ...given(seed),
      company: { ...DEFAULT_SEED.company, ...given(seed.company) },
      preferences: { ...DEFAULT_SEED.preferences, ...given(seed.preferences) },
    });
    this.options = {
      ignoreTaxAmountWhenDefaultTaxCode: options.ignoreTaxAmountWhenDefaultTaxCode ?? true,
      malformedRequests: options.malformedRequests ?? "reject",
      warnOnMissingId: options.warnOnMissingId ?? true,
      now: options.now ?? (() => new Date()),
    };
    this.reset();
  }

  /** The bills added so far, oldest first. A copy: changing it does not change the company file. */
  get bills(): readonly FakeTxn[] {
    return structuredClone(this.billList);
  }

  /** The supplier credits added so far, oldest first. */
  get vendorCredits(): readonly FakeTxn[] {
    return structuredClone(this.creditList);
  }

  /** The suppliers: the seeded ones, then any added with VendorAdd. */
  get vendors(): readonly FakeVendor[] {
    return structuredClone(this.vendorList);
  }

  get accounts(): readonly FakeAccount[] {
    return structuredClone(this.accountList);
  }

  get items(): readonly FakeItem[] {
    return structuredClone(this.itemList);
  }

  get classes(): readonly FakeClass[] {
    return structuredClone(this.classList);
  }

  get taxCodes(): readonly FakeTaxCode[] {
    return structuredClone(this.taxCodeList);
  }

  get taxItems(): readonly FakeTaxItem[] {
    return structuredClone(this.taxItemList);
  }

  /**
   * Makes a supplier, account, item, class or tax code active or inactive, as someone would in Reckon's own lists (the
   * mock has no qbXML Mod requests). Found by its name (an account or item by its full name), in any case. Returns the
   * entry as it now is; throws FakeCompanyError when there is no such entry.
   */
  setActive(list: "vendors" | "accounts" | "items" | "classes" | "taxCodes", name: string, active: boolean): ListRecord & { name?: string; fullName?: string } {
    const lists: Record<typeof list, Array<ListRecord & { name?: string; fullName?: string }>> = {
      vendors: this.vendorList,
      accounts: this.accountList,
      items: this.itemList,
      classes: this.classList,
      taxCodes: this.taxCodeList,
    };
    const entries = lists[list];
    if (!entries) throw new FakeCompanyError(`There is no list called ${String(list)}.`);
    const found = entries.find((e) => sameName(e.fullName ?? e.name ?? "", name));
    if (!found) throw new FakeCompanyError(`There is no entry called "${name}" in ${list}.`);
    if (found.isActive !== active) {
      const when = this.options.now();
      found.isActive = active;
      found.timeModified = stamp(when);
      found.editSequence = String(Math.floor(when.getTime() / 1000));
    }
    return structuredClone(found);
  }

  /** Back to the company file as it was built: seeded lists, no bills, no credits, no added suppliers. */
  reset(): void {
    const seed = this.seed;
    this.company = { ...seed.company };
    this.preferences = { ...seed.preferences };
    this.billList = [];
    this.creditList = [];
    this.nextListNumber = 1;
    this.nextTxnNumber = 1;
    this.nextObjectNumber = 1;
    this.terms = new Map();

    const bad = (text: string): never => {
      throw new Error(`FakeCompanyFile seed: ${text}`);
    };
    const record = (isActive: boolean | undefined): ListRecord => ({
      listId: this.newListId(SEED_TIME),
      editSequence: String(Math.floor(SEED_TIME.getTime() / 1000)),
      timeCreated: stamp(SEED_TIME),
      timeModified: stamp(SEED_TIME),
      isActive: isActive ?? true,
    });
    const unique = (names: string[], what: string): void => {
      const seen = new Set<string>();
      for (const name of names) {
        if (typeof name !== "string" || name.trim() === "") bad(`a ${what} has no name`);
        if (seen.has(name.toLowerCase())) bad(`the ${what} "${name}" is listed twice`);
        seen.add(name.toLowerCase());
      }
    };
    const parentsFirst = (names: string[], what: string): void => {
      names.forEach((name, index) => {
        const parent = parentName(name);
        if (parent !== null && !names.slice(0, index).some((n) => sameName(n, parent))) bad(`the ${what} "${name}" comes before its parent "${parent}", or the parent is missing`);
      });
    };

    unique(seed.vendors.map((v) => v.name), "supplier");
    unique(seed.taxItems.map((t) => t.name), "tax item");
    unique(seed.taxCodes.map((t) => t.name), "tax code");
    unique(seed.accounts.map((a) => a.fullName), "account");
    unique(seed.items.map((i) => i.fullName), "item");
    unique(seed.classes.map((c) => c.fullName), "class");
    parentsFirst(seed.accounts.map((a) => a.fullName), "account");
    parentsFirst(seed.items.map((i) => i.fullName), "item");
    parentsFirst(seed.classes.map((c) => c.fullName), "class");

    const hasCode = (name: string | undefined, where: string): string | null => {
      if (name === undefined) return null;
      if (!seed.taxCodes.some((c) => sameName(c.name, name))) bad(`${where} uses the tax code "${name}", which is not in taxCodes`);
      return name;
    };
    const hasAccount = (name: string | undefined, where: string): string | null => {
      if (name === undefined) return null;
      if (!seed.accounts.some((a) => sameName(a.fullName, name))) bad(`${where} uses the account "${name}", which is not in accounts`);
      return name;
    };

    this.vendorList = seed.vendors.map((v) => {
      if (v.name.includes(":")) bad(`the supplier name "${v.name}" contains a colon`);
      if (v.termsName && !this.terms.has(v.termsName)) this.terms.set(v.termsName, this.newListId(SEED_TIME));
      return {
        ...record(v.isActive),
        name: v.name,
        companyName: v.companyName ?? null,
        abn: v.abn ?? null,
        email: v.email ?? null,
        phone: v.phone ?? null,
        termsName: v.termsName ?? null,
        defaultTaxCode: hasCode(v.defaultTaxCode, `the supplier "${v.name}"`),
        extras: {},
      };
    });
    this.taxItemList = seed.taxItems.map((t) => {
      if (!Number.isFinite(t.ratePercent) || t.ratePercent < 0 || t.ratePercent > 100) bad(`the tax item "${t.name}" has the rate ${String(t.ratePercent)}`);
      if (Math.abs(t.ratePercent * 100_000 - Math.round(t.ratePercent * 100_000)) > 1e-6) bad(`the rate of the tax item "${t.name}" has more than five decimals`);
      if (t.taxVendor !== undefined && !seed.vendors.some((v) => sameName(v.name, t.taxVendor as string))) bad(`the tax item "${t.name}" is paid to "${t.taxVendor}", who is not in vendors`);
      return { ...record(t.isActive), name: t.name, ratePercent: t.ratePercent, desc: t.desc ?? null, taxVendor: t.taxVendor ?? null };
    });
    this.taxCodeList = seed.taxCodes.map((c) => {
      for (const item of [c.purchaseTaxItem, c.salesTaxItem]) {
        if (item !== undefined && !seed.taxItems.some((t) => sameName(t.name, item))) bad(`the tax code "${c.name}" uses the tax item "${item}", which is not in taxItems`);
      }
      return { ...record(c.isActive), name: c.name, desc: c.desc ?? null, isTaxable: c.isTaxable, purchaseTaxItem: c.purchaseTaxItem ?? null, salesTaxItem: c.salesTaxItem ?? null };
    });
    this.accountList = seed.accounts.map((a) => ({
      ...record(a.isActive),
      fullName: a.fullName,
      accountType: a.accountType,
      accountNumber: a.accountNumber ?? null,
      desc: a.desc ?? null,
      taxCode: hasCode(a.taxCode, `the account "${a.fullName}"`),
    }));
    if (!this.accountList.some((a) => a.accountType === "AccountsPayable" && a.isActive)) bad("there is no active Accounts Payable account");
    this.itemList = seed.items.map((i) => {
      const where = `the item "${i.fullName}"`;
      return {
        ...record(i.isActive),
        fullName: i.fullName,
        itemType: i.itemType,
        purchaseDesc: i.purchaseDesc ?? null,
        purchaseTaxCode: hasCode(i.purchaseTaxCode, where),
        expenseAccount: hasAccount(i.expenseAccount, where),
        salesDesc: i.salesDesc ?? null,
        salesTaxCode: hasCode(i.salesTaxCode, where),
        incomeAccount: hasAccount(i.incomeAccount, where),
        assetAccount: hasAccount(i.assetAccount, where),
        boughtAndSold: i.itemType === "Inventory" || i.salesDesc !== undefined || i.salesTaxCode !== undefined || i.incomeAccount !== undefined,
      };
    });
    this.classList = seed.classes.map((c) => ({ ...record(c.isActive), fullName: c.fullName }));
    hasCode(seed.preferences.defaultTaxableCode, "the preference defaultTaxableCode");
    hasCode(seed.preferences.defaultNonTaxableCode, "the preference defaultNonTaxableCode");
    if (!Number.isInteger(seed.preferences.daysBillsAreDue) || seed.preferences.daysBillsAreDue < 0) bad("daysBillsAreDue must be a whole number of days");
  }

  /**
   * Answers a qbXML request document with the qbXML response document: one `...Rs` per request, in the same order,
   * each echoing its request's requestID.
   *
   * Throws FakeCompanyError (and changes nothing) when the document as a whole cannot be accepted.
   */
  process(qbxml: string): string {
    let doc: RequestDocument;
    try {
      doc = readRequestDocument(qbxml);
    } catch (error) {
      if (error instanceof XmlSyntaxError) throw new FakeCompanyError(`QuickBooks found an error when parsing the provided XML text stream. ${error.message}`);
      throw error;
    }
    if (doc.envelopeProblems.length > 0) {
      throw new FakeCompanyError(`QuickBooks found an error when parsing the provided XML text stream. ${doc.envelopeProblems.join(" ")}`);
    }
    for (const request of doc.requests) {
      const unknown = request.problems.find((p) => p.kind === "unknown-request");
      if (unknown) throw new FakeCompanyError(`QuickBooks found an error when parsing the provided XML text stream. ${unknown.message}`);
    }
    if (this.options.malformedRequests === "reject") {
      const structural = doc.requests.flatMap((request, index) => request.problems.filter(isStructural).map((p) => `Request ${index + 1}: ${p.message}`));
      if (structural.length > 0) {
        throw new FakeCompanyError(`QuickBooks found an error when parsing the provided XML text stream. ${structural.slice(0, 5).join(" ")}`);
      }
    }

    const lines: string[] = ['<?xml version="1.0" ?>', "<QBXML>", "<QBXMLMsgsRs>"];
    let stopped = false;
    for (const request of doc.requests) {
      let outcome: Outcome;
      if (stopped) {
        // assumed: the SDK still answers each request it skipped, with this status
        outcome = { code: STATUS.notProcessed, severity: "Error", message: "The request has not been processed.", body: [] };
      } else if (request.problems.length > 0) {
        outcome = invalidRequestOutcome(request.problems);
      } else {
        try {
          outcome = this.handle(request.node);
        } catch (error) {
          if (!(error instanceof Refusal)) throw error;
          outcome = { code: error.code, severity: "Error", message: error.message, body: [] };
        }
      }
      if (outcome.severity === "Error" && doc.onError === "stopOnError") stopped = true;

      const attrs: Record<string, string> = {};
      const requestId = request.node.attrs?.requestID;
      if (requestId !== undefined) attrs.requestID = requestId;
      attrs.statusCode = String(outcome.code);
      attrs.statusSeverity = outcome.severity;
      attrs.statusMessage = outcome.message;
      renderLines({ name: request.node.name.replace(/Rq$/, "Rs"), attrs, children: outcome.body }, lines);
    }
    lines.push("</QBXMLMsgsRs>", "</QBXML>");
    return `${lines.join("\n")}\n`;
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Dispatch
  // -------------------------------------------------------------------------------------------------------------------
  private handle(rq: XmlNode): Outcome {
    switch (rq.name) {
      case "BillAddRq":
        return this.addTxn(rq, "Bill");
      case "VendorCreditAddRq":
        return this.addTxn(rq, "VendorCredit");
      case "BillQueryRq":
        return this.queryTxns(rq, "Bill");
      case "VendorCreditQueryRq":
        return this.queryTxns(rq, "VendorCredit");
      case "TxnDelRq":
        return this.deleteTxn(rq);
      case "VendorAddRq":
        return this.addVendor(rq);
      case "VendorQueryRq":
        return this.queryList(rq, this.vendorList, (v) => v.name, (v) => this.vendorRet(v));
      case "AccountQueryRq":
        return this.queryList(rq, this.accountList, (a) => a.fullName, (a) => this.accountRet(a));
      case "SalesTaxCodeQueryRq":
        return this.queryList(rq, this.taxCodeList, (c) => c.name, (c) => this.taxCodeRet(c));
      case "ItemSalesTaxQueryRq":
        return this.queryList(rq, this.taxItemList, (t) => t.name, (t) => this.taxItemRet(t));
      case "ClassQueryRq":
        return this.queryList(rq, this.classList, (c) => c.fullName, (c) => this.classRet(c));
      case "ItemQueryRq": {
        // one query over every kind of item; tax items are items too (ItemSalesTaxRet)
        type AnyItem = { record: ListRecord; name: string; ret: () => XmlNode };
        const all: AnyItem[] = [
          ...this.itemList.map((i) => ({ record: i, name: i.fullName, ret: () => this.itemRet(i) })),
          ...this.taxItemList.map((t) => ({ record: t, name: t.name, ret: () => this.taxItemRet(t) })),
        ];
        const flat = all.map((entry) => ({ ...entry.record, entry }));
        return this.queryList(rq, flat, (r) => r.entry.name, (r) => r.entry.ret());
      }
      case "PreferencesQueryRq":
        this.refuseChildren(rq, ["IncludeRetElement"], "PreferencesQuery");
        return ok([this.preferencesRet()]);
      case "CompanyQueryRq":
        this.refuseChildren(rq, ["IncludeRetElement", "OwnerID"], "CompanyQuery");
        return ok([this.companyRet()]);
      default:
        // every request type with a spec is handled above; this is a fault in the fake, not in the caller
        throw new FakeCompanyError(`FakeCompanyFile has no handler for <${rq.name}>.`);
    }
  }

  private refuseChildren(node: XmlNode, names: string[], inWhat: string): void {
    for (const name of names) {
      if (child(node, name)) throw notEmulated(`<${name}> in a ${inWhat}`);
    }
  }

  // -------------------------------------------------------------------------------------------------------------------
  // IDs and time
  // -------------------------------------------------------------------------------------------------------------------
  private newListId(when: Date): string {
    const n = this.nextListNumber++;
    return `${(0x80000000 + n).toString(16).toUpperCase()}-${Math.floor(when.getTime() / 1000)}`;
  }

  private newObjectId(when: Date): string {
    const n = this.nextObjectNumber++;
    return `${n.toString(16).toUpperCase()}-${Math.floor(when.getTime() / 1000)}`;
  }

  // -------------------------------------------------------------------------------------------------------------------
  // References
  // -------------------------------------------------------------------------------------------------------------------
  /**
   * The list entry a `...Ref` points at. A ListID wins over a FullName when both are given (assumed).
   * An unknown entry is refused with the SDK's "invalid reference" error (assumed, code and wording); so is an
   * inactive one (assumed: the brief calls for inactive suppliers to be rejected, and the same rule is applied to
   * every list).
   */
  private resolve<T extends ListRecord>(ref: XmlNode, list: T[], nameOf: (r: T) => string, listName: string, inWhat: string): T {
    const listId = value(ref, "ListID");
    const fullName = value(ref, "FullName");
    if (listId === null && fullName === null) {
      throw new Refusal(STATUS.missingElement, `There is a missing element: "FullName".  <${ref.name}> in the ${inWhat} names neither a ListID nor a FullName.`);
    }
    const key = listId ?? (fullName as string);
    const found = listId !== null ? list.find((r) => r.listId === listId) : list.find((r) => sameName(nameOf(r), fullName as string));
    if (!found) throw new Refusal(STATUS.invalidReference, `There is an invalid reference to QuickBooks ${listName} "${key}" in the ${inWhat}.  ${NOT_IN_LIST}`);
    if (!found.isActive) {
      throw new Refusal(STATUS.invalidReference, `There is an invalid reference to QuickBooks ${listName} "${key}" in the ${inWhat}.  QuickBooks error message: The list element "${nameOf(found)}" is inactive.`);
    }
    return found;
  }

  private taxCode(name: string | null): FakeTaxCode | null {
    return name === null ? null : (this.taxCodeList.find((c) => sameName(c.name, name)) ?? null);
  }

  /** The purchase rate of a tax code, in hundred-thousandths of a percent; null when the code has no purchase tax item. */
  private purchaseRate(code: FakeTaxCode): bigint | null {
    if (code.purchaseTaxItem === null) return null;
    const item = this.taxItemList.find((t) => sameName(t.name, code.purchaseTaxItem as string));
    return item ? scaledRate(item.ratePercent) : null;
  }

  // -------------------------------------------------------------------------------------------------------------------
  // BillAdd and VendorCreditAdd
  // -------------------------------------------------------------------------------------------------------------------
  private addTxn(rq: XmlNode, type: "Bill" | "VendorCredit"): Outcome {
    const add = child(rq, `${type}Add`) as XmlNode; // the validator has made sure it is there
    this.refuseChildren(rq, ["IncludeRetElement"], `${type}Add`);
    this.refuseChildren(add, ["TermsRef", "SalesTaxCodeRef", "LinkToTxnID", "ItemGroupLineAdd"], `${type}Add`);

    const vendor = this.resolve(child(add, "VendorRef") as XmlNode, this.vendorList, (v) => v.name, "Vendor", type);
    const apRef = child(add, "APAccountRef");
    const apAccount = apRef
      ? this.resolve(apRef, this.accountList, (a) => a.fullName, "Account", type)
      : (this.accountList.find((a) => a.accountType === "AccountsPayable" && a.isActive) as FakeAccount);
    if (apAccount.accountType !== "AccountsPayable") {
      throw this.cannotSave(type, `The account "${apAccount.fullName}" is not an Accounts Payable account, so it cannot be the APAccountRef.`);
    }

    const isTaxIncluded = isTrue(value(add, "IsTaxIncluded"));
    if (isTaxIncluded && !this.preferences.allowTaxInclusiveAmounts) {
      // Reckon documents this answer for journals sent tax inclusive while the company preference is off, and says
      // the preference is needed for gross amounts on bills and credits; that they answer the same way is assumed
      throw new Refusal(STATUS.internalError, "There has been an internal error when processing the request.");
    }

    const expenseNodes = childrenNamed(add, "ExpenseLineAdd");
    const itemNodes = childrenNamed(add, "ItemLineAdd");
    if (expenseNodes.length + itemNodes.length === 0) throw this.cannotSave(type, "The transaction is empty.");

    const when = this.options.now();
    const lines: FakeTxnLine[] = [];
    for (const node of expenseNodes) lines.push(this.expenseLine(node, type, vendor, isTaxIncluded, when));
    for (const node of itemNodes) lines.push(this.itemLine(node, type, vendor, isTaxIncluded, when));

    let subtotal = 0;
    let taxTotal = 0;
    for (const line of lines) {
      subtotal += line.net;
      taxTotal += line.tax;
    }
    const total = subtotal + taxTotal;
    if (!Number.isSafeInteger(total)) throw new Refusal(STATUS.badAmount, `There was an error when converting the amount in the field "Amount": the total is too large.`);
    // assumed: Reckon will not save a bill or a credit whose total is below zero (a negative line is fine)
    if (total < 0) throw this.cannotSave(type, "Transaction amount must be positive.");

    const txnDate = value(add, "TxnDate") ?? stamp(when).slice(0, 10);
    const txn: FakeTxn = {
      type,
      txnId: this.newObjectId(when),
      editSequence: String(Math.floor(when.getTime() / 1000)),
      timeCreated: stamp(when),
      timeModified: stamp(when),
      txnNumber: this.nextTxnNumber++,
      vendor: { listId: vendor.listId, fullName: vendor.name },
      apAccount: { listId: apAccount.listId, fullName: apAccount.fullName },
      txnDate,
      // assumed: without terms on the bill, Reckon works the due date out from "bills are due N days after receipt"
      dueDate: type === "Bill" ? (value(add, "DueDate") ?? addDays(txnDate, this.preferences.daysBillsAreDue)) : null,
      refNumber: value(add, "RefNumber"), // assumed: duplicates are accepted, as the SDK is known to do
      memo: value(add, "Memo"),
      isTaxIncluded,
      lines,
      subtotal,
      taxTotal,
      total,
    };
    (type === "Bill" ? this.billList : this.creditList).push(txn);
    return ok([this.txnRet(txn, true)]);
  }

  private cannotSave(type: string, why: string): Refusal {
    return new Refusal(STATUS.cannotSave, `There was an error when saving a ${type}.  QuickBooks error message: ${why}`);
  }

  private money(node: XmlNode, name: string): Cents | null {
    const text = value(node, name);
    if (text === null) return null;
    const cents = amountToCents(text);
    if (cents === null) throw new Refusal(STATUS.badAmount, `There was an error when converting the amount "${text}" in the field "${name}".`);
    return cents;
  }

  /** The class on a line, if it names one. */
  private classOf(node: XmlNode, type: "Bill" | "VendorCredit"): FakeClass | null {
    const classRef = child(node, "ClassRef");
    if (!classRef) return null;
    if (!this.preferences.usingClassTracking) {
      throw notEmulated("a ClassRef while the company file has class tracking switched off; what Reckon does with it is not documented");
    }
    return this.resolve(classRef, this.classList, (c) => c.fullName, "Class", type);
  }

  private expenseLine(node: XmlNode, type: "Bill" | "VendorCredit", vendor: FakeVendor, isTaxIncluded: boolean, when: Date): FakeTxnLine {
    this.refuseChildren(node, ["CustomerRef", "BillableStatus"], "expense line");
    const accountRef = child(node, "AccountRef");
    if (!accountRef) throw this.cannotSave(type, "An expense line has no account.");
    const account = this.resolve(accountRef, this.accountList, (a) => a.fullName, "Account", type);
    if (["AccountsPayable", "AccountsReceivable", "NonPosting"].includes(account.accountType)) {
      throw this.cannotSave(type, `The account "${account.fullName}" (${account.accountType}) cannot be used on an expense line.`);
    }
    const cls = this.classOf(node, type);
    const amount = this.money(node, "Amount") ?? 0;
    const taxed = this.taxLine(node, type, vendor, account.taxCode, account.taxCode !== null, amount, isTaxIncluded);
    return {
      kind: "expense",
      txnLineId: this.newObjectId(when),
      account: { listId: account.listId, fullName: account.fullName },
      item: null,
      desc: value(node, "Memo"),
      quantity: null,
      cost: null,
      amount,
      class: cls ? { listId: cls.listId, fullName: cls.fullName } : null,
      ...taxed,
    };
  }

  private itemLine(node: XmlNode, type: "Bill" | "VendorCredit", vendor: FakeVendor, isTaxIncluded: boolean, when: Date): FakeTxnLine {
    this.refuseChildren(node, ["CustomerRef", "BillableStatus", "OverrideItemAccountRef", "LinkToTxn"], "item line");
    const itemRef = child(node, "ItemRef");
    if (!itemRef) throw this.cannotSave(type, "An item line has no item.");
    const item = this.resolve(itemRef, this.itemList, (i) => i.fullName, "Item", type);
    const cls = this.classOf(node, type);
    const quantity = value(node, "Quantity");
    const cost = value(node, "Cost");
    let amount = this.money(node, "Amount");
    if (amount === null) {
      if (cost !== null) throw notEmulated("an item line with a Cost but no Amount");
      amount = 0;
    }
    const taxed = this.taxLine(node, type, vendor, item.purchaseTaxCode, false, amount, isTaxIncluded);
    return {
      kind: "item",
      txnLineId: this.newObjectId(when),
      account: null,
      item: { listId: item.listId, fullName: item.fullName },
      desc: value(node, "Desc") ?? item.purchaseDesc, // Reckon fills in the item's purchase description
      quantity,
      cost,
      amount,
      class: cls ? { listId: cls.listId, fullName: cls.fullName } : null,
      ...taxed,
    };
  }

  /**
   * The GST on one line.
   *
   * Which tax code (assumed): the one on the line; failing that the supplier's default, then the account's default
   * (or the item's purchase tax code). No code at all means no GST.
   *
   * How much, in this order:
   *   1. Reckon's known issue (documented; see `ignoreTaxAmountWhenDefaultTaxCode`). When the supplier or the expense
   *      account has a default tax code, a TaxAmount on the line is ignored without a word and the GST is worked out
   *      from the rate of the line's tax code. Assumed about it: the line's own code is still the one used, an item's
   *      purchase tax code does not count as such a default, and credits behave as bills do.
   *   2. A TaxAmount other than 0.00 where no GST can be posted (no tax code at all, a 0% code, a sales-only code) is
   *      answered with a "not emulated" error. The fake used to drop the amount for the first and third and keep it
   *      for the second; either way a test passed on a total nobody can vouch for.
   *   3. Otherwise a TaxAmount is taken exactly as sent (assumed, however far it is from the rate).
   *   4. With no TaxAmount, the code's purchase rate is applied and rounded to the cent, halves away from zero
   *      (assumed). A code with no purchase tax item (a sales-only code) adds nothing.
   *
   * Tax inclusive (documented by Reckon's release notes): the Amount holds the GST, so the GST is
   * Amount x rate / (100 + rate) and the net is what is left.
   */
  private taxLine(
    node: XmlNode,
    type: "Bill" | "VendorCredit",
    vendor: FakeVendor,
    listDefaultCode: string | null,
    accountHasDefault: boolean,
    amount: Cents,
    isTaxIncluded: boolean,
  ): Pick<FakeTxnLine, "taxAmountSent" | "net" | "tax" | "taxCode"> {
    const sent = this.money(node, "TaxAmount");
    const codeRef = child(node, "SalesTaxCodeRef");
    const code = codeRef
      ? this.resolve(codeRef, this.taxCodeList, (c) => c.name, "SalesTaxCode", type)
      : (this.taxCode(vendor.defaultTaxCode) ?? this.taxCode(listDefaultCode));
    const sentText = sent === null ? "" : centsToAmount(sent);
    if (code === null) {
      if (sent !== null && sent !== 0) {
        throw notEmulated(`a TaxAmount (${sentText}) on a line that has no tax code, from the line, the supplier, the account or the item; what Reckon does with it is not documented`);
      }
      return { taxAmountSent: sent, net: amount, tax: 0, taxCode: null };
    }

    const rate = this.purchaseRate(code);
    const pinned = this.options.ignoreTaxAmountWhenDefaultTaxCode && (vendor.defaultTaxCode !== null || accountHasDefault);
    const worked = rate === null ? 0 : isTaxIncluded ? taxInGross(amount, rate) : taxOnNet(amount, rate);
    let tax: Cents;
    if (sent === null || pinned) {
      tax = worked;
    } else if (sent !== 0 && (rate === null || rate === ZERO)) {
      const why = rate === null ? "has no purchase tax item (it is for sales only)" : "carries no GST (0%)";
      throw notEmulated(`a TaxAmount (${sentText}) on the tax code ${code.name}, which ${why}; what Reckon does with it is not documented, and its FAQ says not to send one`);
    } else {
      tax = sent;
    }
    return { taxAmountSent: sent, net: isTaxIncluded ? amount - tax : amount, tax, taxCode: code.name };
  }

  private txnRet(txn: FakeTxn, withLines: boolean): XmlNode {
    const taxCodeRef = (name: string | null): XmlNode[] => {
      const code = this.taxCode(name);
      return code ? refNode("SalesTaxCodeRef", { listId: code.listId, fullName: code.name }) : [];
    };
    const children: XmlNode[] = [
      leaf("TxnID", txn.txnId),
      leaf("TimeCreated", txn.timeCreated),
      leaf("TimeModified", txn.timeModified),
      leaf("EditSequence", txn.editSequence),
      leaf("TxnNumber", String(txn.txnNumber)),
      ...refNode("VendorRef", txn.vendor),
      ...refNode("APAccountRef", txn.apAccount),
      leaf("TxnDate", txn.txnDate),
    ];
    if (txn.type === "Bill") {
      children.push(...optional("DueDate", txn.dueDate), leaf("AmountDue", centsToAmount(txn.total)));
    } else {
      children.push(leaf("CreditAmount", centsToAmount(txn.total)));
    }
    children.push(...optional("RefNumber", txn.refNumber), ...optional("Memo", txn.memo));
    // BillRet has IsTaxIncluded in the 6.1 spec; for a supplier credit Reckon added it after Memo (22 March 2022)
    children.push(leaf("IsTaxIncluded", txn.isTaxIncluded ? "true" : "false"));
    if (txn.type === "Bill") children.push(leaf("IsPaid", "false"));
    if (withLines) {
      for (const line of txn.lines) {
        if (line.kind !== "expense") continue;
        children.push({
          name: "ExpenseLineRet",
          children: [
            leaf("TxnLineID", line.txnLineId),
            ...refNode("AccountRef", line.account),
            leaf("Amount", centsToAmount(line.amount)),
            ...(line.taxCode !== null ? [leaf("TaxAmount", centsToAmount(line.tax))] : []),
            ...optional("Memo", line.desc),
            ...refNode("ClassRef", line.class),
            ...taxCodeRef(line.taxCode),
          ],
        });
      }
      for (const line of txn.lines) {
        if (line.kind !== "item") continue;
        children.push({
          name: "ItemLineRet",
          children: [
            leaf("TxnLineID", line.txnLineId),
            ...refNode("ItemRef", line.item),
            ...optional("Desc", line.desc),
            ...optional("Quantity", line.quantity),
            ...optional("Cost", line.cost),
            leaf("Amount", centsToAmount(line.amount)),
            ...(line.taxCode !== null ? [leaf("TaxAmount", centsToAmount(line.tax))] : []),
            ...refNode("ClassRef", line.class),
            ...taxCodeRef(line.taxCode),
          ],
        });
      }
    }
    children.push(leaf("OpenAmount", centsToAmount(txn.total)));
    return { name: `${txn.type}Ret`, children };
  }

  // -------------------------------------------------------------------------------------------------------------------
  // BillQuery and VendorCreditQuery
  // -------------------------------------------------------------------------------------------------------------------
  private queryTxns(rq: XmlNode, type: "Bill" | "VendorCredit"): Outcome {
    const inWhat = `${type}Query`;
    this.refuseChildren(rq, ["IncludeRetElement", "OwnerID"], inWhat);
    const store = type === "Bill" ? this.billList : this.creditList;
    const withLines = isTrue(value(rq, "IncludeLineItems"));
    const rets = (found: FakeTxn[]): XmlNode[] => found.map((t) => this.txnRet(t, withLines));

    const ids = childrenNamed(rq, "TxnID").map((n) => n.text ?? "");
    if (ids.length > 0) {
      const found = store.filter((t) => ids.includes(t.txnId));
      const missing = ids.filter((id) => !store.some((t) => t.txnId === id));
      return this.lookupOutcome(rets(found), missing);
    }
    // assumed: RefNumber matches whatever the capitals (qbXML has a separate RefNumberCaseSensitive for the other kind)
    const refNumbers = childrenNamed(rq, "RefNumber").map((n) => (n.text ?? "").toLowerCase());
    if (refNumbers.length > 0) {
      const found = store.filter((t) => t.refNumber !== null && refNumbers.includes(t.refNumber.toLowerCase()));
      return found.length > 0 ? ok(rets(found)) : noMatch();
    }
    const exactRefs = childrenNamed(rq, "RefNumberCaseSensitive").map((n) => n.text ?? "");
    if (exactRefs.length > 0) {
      const found = store.filter((t) => t.refNumber !== null && exactRefs.includes(t.refNumber));
      return found.length > 0 ? ok(rets(found)) : noMatch();
    }

    let found = [...store];
    const modified = child(rq, "ModifiedDateRangeFilter");
    if (modified) {
      const from = value(modified, "FromModifiedDate");
      const to = value(modified, "ToModifiedDate");
      if (from !== null) found = found.filter((t) => instant(t.timeModified) >= instant(from));
      if (to !== null) found = found.filter((t) => instant(t.timeModified) <= instant(to, true));
    }
    const dates = child(rq, "TxnDateRangeFilter");
    if (dates) {
      const macro = value(dates, "DateMacro");
      if (macro !== null && macro !== "All") throw notEmulated(`<DateMacro>${macro}</DateMacro>`);
      const from = value(dates, "FromTxnDate");
      const to = value(dates, "ToTxnDate");
      if (from !== null) found = found.filter((t) => t.txnDate >= from);
      if (to !== null) found = found.filter((t) => t.txnDate <= to);
    }
    const entity = child(rq, "EntityFilter");
    if (entity) {
      // assumed: an entity filter naming a supplier that is not in the file is an error rather than "no match"
      const wanted = this.filterTargets(entity, this.vendorList, (v) => v.name, "Entity", inWhat, false);
      found = found.filter((t) => wanted.has(t.vendor.listId));
    }
    const account = child(rq, "AccountFilter");
    if (account) {
      const wanted = this.filterTargets(account, this.accountList, (a) => a.fullName, "Account", inWhat, true);
      found = found.filter((t) => wanted.has(t.apAccount.listId));
    }
    const refFilter = child(rq, "RefNumberFilter");
    if (refFilter) {
      const how = value(refFilter, "MatchCriterion");
      const text = (value(refFilter, "RefNumber") ?? "").toLowerCase();
      found = found.filter((t) => {
        const ref = (t.refNumber ?? "").toLowerCase();
        return how === "StartsWith" ? ref.startsWith(text) : how === "EndsWith" ? ref.endsWith(text) : ref.includes(text);
      });
    }
    const refRange = child(rq, "RefNumberRangeFilter");
    if (refRange) {
      // compared as text, ignoring case: From = To is then an exact match
      const from = value(refRange, "FromRefNumber")?.toLowerCase() ?? null;
      const to = value(refRange, "ToRefNumber")?.toLowerCase() ?? null;
      found = found.filter((t) => {
        if (t.refNumber === null) return false;
        const ref = t.refNumber.toLowerCase();
        return (from === null || ref >= from) && (to === null || ref <= to);
      });
    }
    if (value(rq, "PaidStatus") === "PaidOnly") found = []; // nothing in the fake is ever paid
    // the validator has refused a MaxReturned below 1 before this point, so "nothing matched" below always means that
    const max = value(rq, "MaxReturned");
    if (max !== null) found = found.slice(0, Number(max));
    return found.length > 0 ? ok(rets(found)) : noMatch();
  }

  /** The ListIDs an EntityFilter / AccountFilter asks for. `withChildren` adds sub-entries for the ...WithChildren forms. */
  private filterTargets<T extends ListRecord>(filter: XmlNode, list: T[], nameOf: (r: T) => string, listName: string, inWhat: string, hasChildren: boolean): Set<string> {
    const wanted = new Set<string>();
    const unknown = (key: string): Refusal => new Refusal(STATUS.invalidReference, `There is an invalid reference to QuickBooks ${listName} "${key}" in the ${inWhat}.  ${NOT_IN_LIST}`);
    const addWithChildren = (record: T): void => {
      wanted.add(record.listId);
      if (!hasChildren) return;
      const prefix = `${nameOf(record).toLowerCase()}:`;
      for (const other of list) if (nameOf(other).toLowerCase().startsWith(prefix)) wanted.add(other.listId);
    };
    for (const node of filter.children ?? []) {
      const key = node.text ?? "";
      const byId = node.name === "ListID" || node.name === "ListIDWithChildren";
      const record = byId ? list.find((r) => r.listId === key) : list.find((r) => sameName(nameOf(r), key));
      if (!record) throw unknown(key);
      if (node.name.endsWith("WithChildren")) addWithChildren(record);
      else wanted.add(record.listId);
    }
    return wanted;
  }

  /** The answer to a lookup by ID or name. Both forms are assumed: see `warnOnMissingId`. */
  private lookupOutcome(found: XmlNode[], missing: string[]): Outcome {
    if (missing.length > 0 && this.options.warnOnMissingId) {
      return {
        code: STATUS.missingId,
        severity: "Warn",
        message: `The query request has not been fully completed. There was a required element ("${missing[0]}") that could not be found in QuickBooks.`,
        body: found,
      };
    }
    return found.length > 0 ? ok(found) : noMatch();
  }

  // -------------------------------------------------------------------------------------------------------------------
  // TxnDel
  // -------------------------------------------------------------------------------------------------------------------
  private deleteTxn(rq: XmlNode): Outcome {
    const type = value(rq, "TxnDelType") as string;
    const txnId = value(rq, "TxnID") as string;
    const store = type === "Bill" ? this.billList : type === "VendorCredit" ? this.creditList : [];
    const at = store.findIndex((t) => t.txnId === txnId);
    if (at < 0) {
      // assumed: code and wording
      throw new Refusal(STATUS.notFound, `Object "${txnId}" specified in the request cannot be found.  QuickBooks error message: Invalid argument.  The specified record does not exist in the list.`);
    }
    const [gone] = store.splice(at, 1);
    return ok([leaf("TxnDelType", type), leaf("TxnID", txnId), leaf("TimeDeleted", stamp(this.options.now())), ...optional("RefNumber", gone.refNumber)]);
  }

  // -------------------------------------------------------------------------------------------------------------------
  // VendorAdd
  // -------------------------------------------------------------------------------------------------------------------
  private addVendor(rq: XmlNode): Outcome {
    const add = child(rq, "VendorAdd") as XmlNode;
    this.refuseChildren(rq, ["IncludeRetElement"], "VendorAdd");
    this.refuseChildren(add, ["VendorTypeRef", "BillingRateRef", "OpenBalance", "OpenBalanceDate"], "VendorAdd");
    const name = value(add, "Name");
    if (name === null) throw new Refusal(STATUS.missingElement, `There is a missing element: "Name".`);
    // assumed, both: a colon is how qbXML writes "sub-entry of", and the SDK's answer to a name already in use
    if (name.includes(":")) {
      throw new Refusal(STATUS.invalidValue, `The "Name" field has an invalid value "${name}".  QuickBooks error message: A name cannot contain a colon (:).`);
    }
    if (this.vendorList.some((v) => sameName(v.name, name))) throw new Refusal(STATUS.nameInUse, `The name "${name}" of the list element is already in use.`);

    let termsName: string | null = null;
    const termsRef = child(add, "TermsRef");
    if (termsRef) {
      const listId = value(termsRef, "ListID");
      const fullName = value(termsRef, "FullName");
      const match = [...this.terms.entries()].find(([n, id]) => (listId !== null ? id === listId : fullName !== null && sameName(n, fullName)));
      if (!match) throw new Refusal(STATUS.invalidReference, `There is an invalid reference to QuickBooks Terms "${listId ?? fullName ?? ""}" in the Vendor.  ${NOT_IN_LIST}`);
      termsName = match[0];
    }
    const extras: Record<string, XmlNode> = {};
    for (const extra of VENDOR_EXTRAS) {
      const node = child(add, extra);
      if (node) extras[extra] = structuredClone(node);
    }
    const when = this.options.now();
    const isActive = value(add, "IsActive");
    const vendor: FakeVendor = {
      listId: this.newListId(when),
      editSequence: String(Math.floor(when.getTime() / 1000)),
      timeCreated: stamp(when),
      timeModified: stamp(when),
      isActive: isActive === null ? true : isTrue(isActive),
      name,
      companyName: value(add, "CompanyName"),
      abn: value(add, "VendorTaxIdent"),
      email: value(add, "Email"),
      phone: value(add, "Phone"),
      termsName,
      defaultTaxCode: null,
      extras,
    };
    this.vendorList.push(vendor);
    return ok([this.vendorRet(vendor)]);
  }

  // -------------------------------------------------------------------------------------------------------------------
  // List queries
  // -------------------------------------------------------------------------------------------------------------------
  private queryList<T extends ListRecord>(rq: XmlNode, list: T[], nameOf: (r: T) => string, ret: (r: T) => XmlNode): Outcome {
    const inWhat = rq.name.replace(/Rq$/, "");
    this.refuseChildren(rq, ["IncludeRetElement", "OwnerID", "TotalBalanceFilter"], inWhat);

    // by ID or by name: the entry comes back whether it is active or not
    const ids = childrenNamed(rq, "ListID").map((n) => n.text ?? "");
    const names = childrenNamed(rq, "FullName").map((n) => n.text ?? "");
    if (ids.length > 0 || names.length > 0) {
      const found = list.filter((r) => ids.includes(r.listId) || names.some((n) => sameName(n, nameOf(r))));
      const missing = [...ids.filter((id) => !list.some((r) => r.listId === id)), ...names.filter((n) => !list.some((r) => sameName(n, nameOf(r))))];
      return this.lookupOutcome(found.map(ret), missing);
    }

    const status = value(rq, "ActiveStatus") ?? "ActiveOnly";
    let found = list.filter((r) => status === "All" || (status === "ActiveOnly" ? r.isActive : !r.isActive));
    const from = value(rq, "FromModifiedDate");
    const to = value(rq, "ToModifiedDate");
    if (from !== null) found = found.filter((r) => instant(r.timeModified) >= instant(from));
    if (to !== null) found = found.filter((r) => instant(r.timeModified) <= instant(to, true));
    const nameFilter = child(rq, "NameFilter");
    if (nameFilter) {
      const how = value(nameFilter, "MatchCriterion");
      const text = (value(nameFilter, "Name") ?? "").toLowerCase();
      found = found.filter((r) => {
        const name = nameOf(r).toLowerCase();
        return how === "StartsWith" ? name.startsWith(text) : how === "EndsWith" ? name.endsWith(text) : name.includes(text);
      });
    }
    const nameRange = child(rq, "NameRangeFilter");
    if (nameRange) {
      const lower = value(nameRange, "FromName")?.toLowerCase() ?? null;
      const upper = value(nameRange, "ToName")?.toLowerCase() ?? null;
      found = found.filter((r) => {
        const name = nameOf(r).toLowerCase();
        return (lower === null || name >= lower) && (upper === null || name <= upper);
      });
    }
    const max = value(rq, "MaxReturned"); // never below 1: the validator has seen to that
    if (max !== null) found = found.slice(0, Number(max));
    return found.length > 0 ? ok(found.map(ret)) : noMatch();
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Ret elements (element order as in the AU 6.1 response specs)
  // -------------------------------------------------------------------------------------------------------------------
  private head(record: ListRecord): XmlNode[] {
    return [leaf("ListID", record.listId), leaf("TimeCreated", record.timeCreated), leaf("TimeModified", record.timeModified), leaf("EditSequence", record.editSequence)];
  }

  private hierarchy<T extends ListRecord>(fullName: string, list: T[], nameOf: (r: T) => string): XmlNode[] {
    const parent = parentName(fullName);
    const parentRecord = parent === null ? undefined : list.find((r) => sameName(nameOf(r), parent));
    return [
      ...(parentRecord ? refNode("ParentRef", { listId: parentRecord.listId, fullName: nameOf(parentRecord) }) : []),
      leaf("Sublevel", String(fullName.split(":").length - 1)),
    ];
  }

  private accountRefByName(element: string, fullName: string | null): XmlNode[] {
    const account = fullName === null ? undefined : this.accountList.find((a) => sameName(a.fullName, fullName));
    return account ? refNode(element, { listId: account.listId, fullName: account.fullName }) : [];
  }

  private taxCodeRefByName(element: string, name: string | null): XmlNode[] {
    const code = this.taxCode(name);
    return code ? refNode(element, { listId: code.listId, fullName: code.name }) : [];
  }

  private taxItemRefByName(element: string, name: string | null): XmlNode[] {
    const item = name === null ? undefined : this.taxItemList.find((t) => sameName(t.name, name));
    return item ? refNode(element, { listId: item.listId, fullName: item.name }) : [];
  }

  private vendorRet(v: FakeVendor): XmlNode {
    const extras = (names: string[]): XmlNode[] => names.flatMap((n) => (v.extras[n] ? [v.extras[n]] : []));
    const termsId = v.termsName === null ? undefined : this.terms.get(v.termsName);
    let balance = 0;
    for (const bill of this.billList) if (bill.vendor.listId === v.listId) balance += bill.total;
    for (const credit of this.creditList) if (credit.vendor.listId === v.listId) balance -= credit.total;
    return {
      name: "VendorRet",
      children: [
        ...this.head(v),
        leaf("Name", v.name),
        leaf("IsActive", v.isActive ? "true" : "false"),
        ...optional("CompanyName", v.companyName),
        ...extras(VENDOR_EXTRAS_BEFORE_PHONE),
        ...optional("Phone", v.phone),
        ...extras(VENDOR_EXTRAS_AROUND_EMAIL),
        ...optional("Email", v.email),
        ...extras(VENDOR_EXTRAS_AFTER_EMAIL),
        ...(termsId !== undefined ? refNode("TermsRef", { listId: termsId, fullName: v.termsName as string }) : []),
        ...extras(VENDOR_EXTRAS_AFTER_TERMS),
        ...optional("VendorTaxIdent", v.abn),
        ...extras(VENDOR_EXTRAS_AFTER_ABN),
        leaf("Balance", centsToAmount(balance)),
      ],
    };
  }

  private accountRet(a: FakeAccount): XmlNode {
    return {
      name: "AccountRet",
      children: [
        ...this.head(a),
        leaf("Name", lastSegment(a.fullName)),
        leaf("FullName", a.fullName),
        leaf("IsActive", a.isActive ? "true" : "false"),
        ...this.hierarchy(a.fullName, this.accountList, (r) => r.fullName),
        leaf("AccountType", a.accountType),
        ...optional("AccountNumber", a.accountNumber),
        ...optional("Desc", a.desc),
        // Reckon's release note of 23 June 2020: AccountQuery returns the account's tax code
        ...this.taxCodeRefByName("SalesTaxCodeRef", a.taxCode),
      ],
    };
  }

  private taxCodeRet(c: FakeTaxCode): XmlNode {
    return {
      name: "SalesTaxCodeRet",
      children: [
        ...this.head(c),
        leaf("Name", c.name),
        leaf("IsActive", c.isActive ? "true" : "false"),
        leaf("IsTaxable", c.isTaxable ? "true" : "false"),
        ...optional("Desc", c.desc),
        ...this.taxItemRefByName("ItemPurchaseTaxRef", c.purchaseTaxItem),
        ...this.taxItemRefByName("ItemSalesTaxRef", c.salesTaxItem),
      ],
    };
  }

  private taxItemRet(t: FakeTaxItem): XmlNode {
    const vendor = t.taxVendor === null ? undefined : this.vendorList.find((v) => sameName(v.name, t.taxVendor as string));
    return {
      name: "ItemSalesTaxRet",
      children: [
        ...this.head(t),
        leaf("Name", t.name),
        leaf("IsActive", t.isActive ? "true" : "false"),
        ...optional("ItemDesc", t.desc),
        leaf("TaxRate", percentText(t.ratePercent)),
        ...(vendor ? refNode("TaxVendorRef", { listId: vendor.listId, fullName: vendor.name }) : []),
      ],
    };
  }

  private classRet(c: FakeClass): XmlNode {
    return {
      name: "ClassRet",
      children: [
        ...this.head(c),
        leaf("Name", lastSegment(c.fullName)),
        leaf("FullName", c.fullName),
        leaf("IsActive", c.isActive ? "true" : "false"),
        ...this.hierarchy(c.fullName, this.classList, (r) => r.fullName),
      ],
    };
  }

  private itemRet(i: FakeItem): XmlNode {
    const start: XmlNode[] = [
      ...this.head(i),
      leaf("Name", lastSegment(i.fullName)),
      leaf("FullName", i.fullName),
      leaf("IsActive", i.isActive ? "true" : "false"),
      ...this.hierarchy(i.fullName, this.itemList, (r) => r.fullName),
    ];
    if (i.itemType === "Inventory") {
      return {
        name: "ItemInventoryRet",
        children: [
          ...start,
          ...this.taxCodeRefByName("SalesTaxCodeRef", i.salesTaxCode),
          ...optional("SalesDesc", i.salesDesc),
          ...this.accountRefByName("IncomeAccountRef", i.incomeAccount),
          ...optional("PurchaseDesc", i.purchaseDesc),
          ...this.taxCodeRefByName("PurchaseTaxCodeRef", i.purchaseTaxCode),
          ...this.accountRefByName("COGSAccountRef", i.expenseAccount),
          ...this.accountRefByName("AssetAccountRef", i.assetAccount),
          leaf("QuantityOnHand", "0"),
        ],
      };
    }
    if (i.boughtAndSold) {
      return {
        name: `Item${i.itemType}Ret`,
        children: [
          ...start,
          ...this.taxCodeRefByName("SalesTaxCodeRef", i.salesTaxCode),
          {
            name: "SalesAndPurchase",
            children: [
              ...optional("SalesDesc", i.salesDesc),
              ...this.accountRefByName("IncomeAccountRef", i.incomeAccount),
              ...optional("PurchaseDesc", i.purchaseDesc),
              ...this.taxCodeRefByName("PurchaseTaxCodeRef", i.purchaseTaxCode),
              ...this.accountRefByName("ExpenseAccountRef", i.expenseAccount),
            ],
          },
        ],
      };
    }
    // an item that is only bought has one tax code, which qbXML calls SalesTaxCodeRef all the same
    const oneSide: XmlNode[] = [...optional("Desc", i.purchaseDesc), ...this.accountRefByName("AccountRef", i.expenseAccount)];
    return {
      name: `Item${i.itemType}Ret`,
      children: [...start, ...this.taxCodeRefByName("SalesTaxCodeRef", i.purchaseTaxCode), oneSide.length > 0 ? { name: "SalesOrPurchase", children: oneSide } : { name: "SalesOrPurchase" }],
    };
  }

  private preferencesRet(): XmlNode {
    const p = this.preferences;
    const flag = (name: string, on: boolean): XmlNode => leaf(name, on ? "true" : "false");
    const gstItem = this.taxItemList.find((t) => t.isActive);
    return {
      name: "PreferencesRet",
      children: [
        {
          name: "AccountingPreferences",
          children: [
            flag("IsUsingAccountNumbers", true),
            flag("IsRequiringAccounts", true),
            flag("IsUsingClassTracking", p.usingClassTracking),
            flag("IsUsingAuditTrail", true),
            flag("IsAssigningJournalEntryNumbers", true),
          ],
        },
        {
          name: "FinanceChargePreferences",
          children: [leaf("GracePeriod", "0"), flag("IsAssessingForOverdueCharges", false), leaf("CalculateChargesFrom", "DueDate"), flag("IsMarkedToBePrinted", false)],
        },
        {
          name: "JobsAndEstimatesPreferences",
          children: [flag("IsUsingEstimates", false), flag("IsUsingProgressInvoicing", false), flag("IsPrintingItemsWithZeroAmounts", false)],
        },
        {
          name: "PurchasesAndVendorsPreferences",
          children: [flag("IsUsingInventory", this.itemList.some((i) => i.itemType === "Inventory")), leaf("DaysBillsAreDue", String(p.daysBillsAreDue)), flag("IsAutomaticallyUsingDiscounts", false)],
        },
        { name: "ReportsPreferences", children: [leaf("AgingReportBasis", "AgeFromDueDate"), leaf("SummaryReportBasis", "Accrual")] },
        { name: "SalesAndCustomersPreferences", children: [flag("IsTrackingReimbursedExpensesAsIncome", false), flag("IsAutoApplyingPayments", true)] },
        {
          name: "SalesTaxPreferences",
          children: [
            ...(gstItem ? refNode("DefaultItemSalesTaxRef", { listId: gstItem.listId, fullName: gstItem.name }) : []),
            leaf("PaySalesTax", "Quarterly"),
            ...this.taxCodeRefByName("DefaultTaxableSalesTaxCodeRef", p.defaultTaxableCode),
            ...this.taxCodeRefByName("DefaultNonTaxableSalesTaxCodeRef", p.defaultNonTaxableCode),
            flag("IsUsingVendorTaxCode", this.vendorList.some((v) => v.defaultTaxCode !== null)),
            flag("IsUsingCustomerTaxCode", false),
            flag("IsUsingAmountsIncludeTax", p.allowTaxInclusiveAmounts), // assumed: see FakePreferences
          ],
        },
        { name: "TimeTrackingPreferences", children: [leaf("FirstDayOfWeek", "Monday")] },
        { name: "CurrentAppAccessRights", children: [flag("IsAutomaticLoginAllowed", true), flag("IsPersonalDataAccessAllowed", false)] },
      ],
    };
  }

  private companyRet(): XmlNode {
    const c = this.company;
    return {
      name: "CompanyRet",
      children: [
        leaf("IsSampleCompany", "false"),
        ...optional("CompanyName", c.companyName),
        ...optional("LegalCompanyName", c.legalCompanyName),
        { name: "Address", children: [leaf("Addr1", "1 Example Road"), leaf("City", "Sampleton"), leaf("State", "VIC"), leaf("PostalCode", "3999"), leaf("Country", "Australia")] },
        leaf("FirstMonthFiscalYear", "July"),
        leaf("FirstMonthIncomeTaxYear", "July"),
        // qbXML 6.1 has no ABN element; assumed: the company's tax registration number travels in EIN
        ...optional("EIN", c.abn),
      ],
    };
  }
}
