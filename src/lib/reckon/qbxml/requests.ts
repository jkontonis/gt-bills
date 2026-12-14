/**
 * Builds the qbXML requests this app sends to Reckon Accounts Hosted.
 *
 * Each builder takes a plain input (see types.ts) and returns the `...Rq` element, ready for `serializeQbxml`.
 * The rules they all follow:
 *   - elements go out in exactly the order the AU qbXML 6.1 spec lists them (Reckon rejects anything else);
 *   - a Ref is sent as its ListID when there is one, otherwise as its FullName, never both;
 *   - money is whole cents in, "1234.50" out, by integer arithmetic;
 *   - nothing is ever shortened, rounded or guessed to make it fit. Input that Reckon would refuse (a reference
 *     number over 20 characters, a Ref with nothing in it, a date that does not exist, a bill with no lines) throws
 *     QbxmlBuildError with a message that says what to fix. So does a reference number, name or tax code holding a
 *     character XML cannot carry (half an emoji, say): dropping it would send a different value from the one given;
 *   - the one thing that is tidied rather than refused is free text (memos and line descriptions): characters XML
 *     cannot carry are taken out of it here, before the length is checked, so the element holds exactly what is sent;
 *   - a GST amount is only sent on a line that names its tax code. Without one Reckon would fall back on the
 *     supplier's or the account's default tax code, and Reckon's known issues say that is exactly when a GST amount
 *     sent on a bill line is ignored;
 *   - as a last step every request is run through the validator, so a builder cannot hand back invalid qbXML.
 */

import type { Cents } from "@/lib/types";
import type {
  BillAddInput,
  ExpenseLineInput,
  ItemLineInput,
  ListQueryInput,
  Ref,
  TxnQueryInput,
  VendorAddInput,
  VendorCreditAddInput,
  XmlNode,
} from "./types";
import { centsToAmount, formatQuantity, isIsoDate, toQbDateTime } from "./amounts";
import { QbxmlBuildError } from "./errors";
import { validateRequest } from "./validate";
import { codePointName, findNonXmlChar, isXmlChar, stripNonXmlChars } from "./xml";

export { QbxmlBuildError };

// ---------------------------------------------------------------------------------------------------------------------
// Small pieces
// ---------------------------------------------------------------------------------------------------------------------
const LIST_OR_TXN_ID = /^[0-9A-Fa-f]{1,24}-[0-9]{1,16}$/;

function leaf(name: string, text: string): XmlNode {
  return { name, text };
}

/**
 * A value quoted in an error message. Control characters and characters XML cannot carry are shown as U+FFFD, the
 * usual mark for a damaged character: the message may be stored and displayed, and must not carry them further.
 */
function shown(value: string): string {
  let safe = "";
  for (const ch of value) {
    const cp = ch.codePointAt(0) as number;
    safe += !isXmlChar(cp) || cp < 0x20 || cp === 0x7f ? "\uFFFD" : ch;
  }
  return safe.length > 60 ? `"${safe.slice(0, 57)}..."` : `"${safe}"`;
}

function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * The value of a required one-line field: present, no line breaks or tabs, nothing XML cannot carry, no spaces at
 * either end, within the limit. These fields identify things (a reference number, a supplier, a tax code), so a
 * character that could not be sent is a reason to refuse, never something to leave out quietly.
 */
function oneLine(value: unknown, what: string, max: number | null): string {
  if (typeof value !== "string" || value.trim() === "") throw new QbxmlBuildError(`${what} is missing.`);
  if (hasControlCharacter(value)) throw new QbxmlBuildError(`${what} ${shown(value)} contains a line break, tab or other control character.`);
  const stray = findNonXmlChar(value);
  if (stray !== null) {
    throw new QbxmlBuildError(`${what} ${shown(value)} contains a character that cannot be sent to Reckon (${codePointName(stray)}, most likely a damaged symbol or emoji). Type it again without that character.`);
  }
  if (value !== value.trim()) throw new QbxmlBuildError(`${what} ${shown(value)} starts or ends with a space.`);
  if (max !== null && value.length > max) {
    throw new QbxmlBuildError(`${what} ${shown(value)} is ${value.length} characters long; Reckon allows ${max} at most.`);
  }
  return value;
}

/**
 * An optional free-text field (memo, description). Empty means "leave it out"; line breaks are allowed.
 * Characters XML cannot carry (a stray control character out of a PDF, half an emoji) are taken out first: free text
 * identifies nothing, and a memo is not worth refusing a bill over. What is left is what is checked and sent.
 */
function freeText(value: string | undefined | null, what: string, max: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new QbxmlBuildError(`${what} is not text.`);
  const text = stripNonXmlChars(value);
  if (text.trim() === "") return null;
  if (text.length > max) throw new QbxmlBuildError(`${what} is ${text.length} characters long; Reckon allows ${max} at most.`);
  return text;
}

/** An optional one-line field (company name, phone). Empty means "leave it out". */
function optionalLine(value: string | undefined | null, what: string, max: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new QbxmlBuildError(`${what} is not text.`);
  if (value.trim() === "") return null;
  return oneLine(value, what, max);
}

function requestId(value: unknown): string {
  // printable ASCII without spaces, so the value comes back from Reckon character for character and can be matched
  if (typeof value !== "string" || !/^[\x21-\x7e]+$/.test(value)) {
    throw new QbxmlBuildError(`The request id ${typeof value === "string" ? shown(value) : "is missing; it"} must be made of letters, digits and punctuation with no spaces.`);
  }
  return value;
}

function date(value: unknown, what: string): string {
  if (typeof value !== "string" || !isIsoDate(value)) {
    throw new QbxmlBuildError(`${what} ${typeof value === "string" ? shown(value) : "is missing; it"} must be a real date written yyyy-mm-dd.`);
  }
  return value;
}

function amount(cents: Cents, what: string): string {
  if (typeof cents !== "number" || !Number.isSafeInteger(cents)) {
    throw new QbxmlBuildError(`${what} must be a whole number of cents; got ${String(cents)}.`);
  }
  return centsToAmount(cents);
}

/** Only a real true or false will do: by truthiness the text "false" would go out as true. */
function bool(value: unknown, what: string): string {
  if (typeof value !== "boolean") {
    const got = typeof value === "string" ? `the text ${shown(value)}` : String(value);
    throw new QbxmlBuildError(`${what} must be true or false; got ${got}.`);
  }
  return value ? "true" : "false";
}

function positiveInt(value: number, what: string): string {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 999999999) {
    throw new QbxmlBuildError(`${what} must be a whole number of 1 or more; got ${String(value)}.`);
  }
  return String(value);
}

function id(value: string, what: string): string {
  if (typeof value !== "string" || !LIST_OR_TXN_ID.test(value)) {
    throw new QbxmlBuildError(`${what} ${shown(String(value))} is not a Reckon ID (they look like 80000009-1643949500).`);
  }
  return value;
}

/** `<Name><ListID>..</ListID></Name>` when the ref has a ListID, otherwise `<Name><FullName>..</FullName></Name>`. */
function ref(name: string, value: Ref | undefined | null, what: string, maxFullName: number | null): XmlNode {
  const listId = value?.listId;
  const fullName = value?.fullName;
  if (listId !== undefined && listId !== null && listId !== "") {
    return { name, children: [leaf("ListID", id(listId, `The Reckon ID of ${what}`))] };
  }
  if (fullName !== undefined && fullName !== null && fullName !== "") {
    return { name, children: [leaf("FullName", oneLine(fullName, `The name of ${what}`, maxFullName))] };
  }
  throw new QbxmlBuildError(`${what[0].toUpperCase()}${what.slice(1)} has neither a Reckon ID nor a name.`);
}

function optionalRef(name: string, value: Ref | undefined | null, what: string, maxFullName: number | null): XmlNode[] {
  if (value === undefined || value === null) return [];
  return [ref(name, value, what, maxFullName)];
}

/** Tax codes are sent by name (NCG, NCF ...): six characters at most. */
function taxCodeRef(code: string | undefined | null, what: string): XmlNode[] {
  if (code === undefined || code === null || code === "") return [];
  return [{ name: "SalesTaxCodeRef", children: [leaf("FullName", oneLine(code, `The tax code of ${what}`, 6))] }];
}

/** Hands the finished request back only if it is valid qbXML; a failure here is a bug in the builder, not in the input. */
function checked(node: XmlNode): XmlNode {
  const problems = validateRequest(node);
  if (problems.length > 0) {
    throw new QbxmlBuildError(`The ${node.name} request is not valid qbXML and was not sent. ${problems.join(" ")}`);
  }
  return node;
}

// ---------------------------------------------------------------------------------------------------------------------
// Bills and supplier credits
// ---------------------------------------------------------------------------------------------------------------------
/**
 * The TaxAmount of a line, when it has one. A GST amount with no tax code on the same line is refused, 0.00 included:
 * the request would not say which code the GST belongs to, and Reckon would either have nowhere to post it or take the
 * supplier's or account's default code and work the GST out itself.
 */
function taxAmount(line: { taxAmount?: Cents; taxCode?: string }, what: string): XmlNode[] {
  if (line.taxAmount === undefined || line.taxAmount === null) return [];
  const text = amount(line.taxAmount, `The GST amount on ${what}`);
  if (line.taxCode === undefined || line.taxCode === null || line.taxCode === "") {
    throw new QbxmlBuildError(`The GST amount on ${what} (${text}) has no tax code to go with it. Give the line a tax code, or leave the GST amount out.`);
  }
  return [leaf("TaxAmount", text)];
}

function expenseLine(line: ExpenseLineInput, n: number): XmlNode {
  const what = `expense line ${n}`;
  // spec order: AccountRef, Amount, TaxAmount, Memo, CustomerRef, ClassRef, SalesTaxCodeRef, BillableStatus
  const children: XmlNode[] = [ref("AccountRef", line.account, `the account on ${what}`, 159), leaf("Amount", amount(line.amount, `The amount on ${what}`))];
  children.push(...taxAmount(line, what));
  const memo = freeText(line.memo, `The description on ${what}`, 4095);
  if (memo !== null) children.push(leaf("Memo", memo));
  children.push(...optionalRef("ClassRef", line.class, `the class on ${what}`, 159));
  children.push(...taxCodeRef(line.taxCode, what));
  return { name: "ExpenseLineAdd", children };
}

function itemLine(line: ItemLineInput, n: number): XmlNode {
  const what = `item line ${n}`;
  // spec order: ItemRef, Desc, Quantity, Cost, Amount, TaxAmount, CustomerRef, ClassRef, SalesTaxCodeRef, ...
  const children: XmlNode[] = [ref("ItemRef", line.item, `the item on ${what}`, null)];
  const desc = freeText(line.desc, `The description on ${what}`, 4095);
  if (desc !== null) children.push(leaf("Desc", desc));
  if (line.quantity !== undefined && line.quantity !== null) {
    const quantity = formatQuantity(line.quantity);
    if (quantity === null) {
      throw new QbxmlBuildError(`The quantity on ${what} (${String(line.quantity)}) cannot be sent to Reckon; it must be a plain number with at most five decimal places.`);
    }
    children.push(leaf("Quantity", quantity));
  }
  children.push(leaf("Amount", amount(line.amount, `The amount on ${what}`)));
  children.push(...taxAmount(line, what));
  children.push(...optionalRef("ClassRef", line.class, `the class on ${what}`, 159));
  children.push(...taxCodeRef(line.taxCode, what));
  return { name: "ItemLineAdd", children };
}

function lines(input: { expenseLines: ExpenseLineInput[]; itemLines: ItemLineInput[] }, what: string): XmlNode[] {
  const expenses = input.expenseLines ?? [];
  const items = input.itemLines ?? [];
  if (expenses.length + items.length === 0) throw new QbxmlBuildError(`The ${what} has no lines; Reckon will not save an empty transaction.`);
  // expense lines first, then item lines: that is the order the spec fixes
  return [...expenses.map((line, i) => expenseLine(line, i + 1)), ...items.map((line, i) => itemLine(line, i + 1))];
}

const TAX_INCLUDED = "Whether the amounts include GST (isTaxIncluded)";

/** A supplier invoice. Spec order: VendorRef, APAccountRef, TxnDate, DueDate, RefNumber, Memo, IsTaxIncluded, lines. */
export function billAddRq(input: BillAddInput): XmlNode {
  const children: XmlNode[] = [ref("VendorRef", input.vendor, "the supplier", 41)];
  children.push(...optionalRef("APAccountRef", input.apAccount, "the accounts payable account", 159));
  children.push(leaf("TxnDate", date(input.txnDate, "The bill date")));
  if (input.dueDate !== undefined && input.dueDate !== null) children.push(leaf("DueDate", date(input.dueDate, "The due date")));
  children.push(leaf("RefNumber", oneLine(input.refNumber, "The reference number", 20)));
  const memo = freeText(input.memo, "The memo", 4095);
  if (memo !== null) children.push(leaf("Memo", memo));
  if (input.isTaxIncluded !== undefined && input.isTaxIncluded !== null) children.push(leaf("IsTaxIncluded", bool(input.isTaxIncluded, TAX_INCLUDED)));
  children.push(...lines(input, "bill"));
  return checked({ name: "BillAddRq", attrs: { requestID: requestId(input.requestId) }, children: [{ name: "BillAdd", children }] });
}

/**
 * A supplier credit note ("Bill Credit"). Spec order: VendorRef, APAccountRef, TxnDate, RefNumber, Memo,
 * IsTaxIncluded, lines. Amounts are positive, as on a bill; Reckon knows a credit reduces what is owed.
 */
export function vendorCreditAddRq(input: VendorCreditAddInput): XmlNode {
  const children: XmlNode[] = [ref("VendorRef", input.vendor, "the supplier", 41)];
  children.push(...optionalRef("APAccountRef", input.apAccount, "the accounts payable account", 159));
  children.push(leaf("TxnDate", date(input.txnDate, "The credit date")));
  children.push(leaf("RefNumber", oneLine(input.refNumber, "The reference number", 20)));
  const memo = freeText(input.memo, "The memo", 4095);
  if (memo !== null) children.push(leaf("Memo", memo));
  if (input.isTaxIncluded !== undefined && input.isTaxIncluded !== null) children.push(leaf("IsTaxIncluded", bool(input.isTaxIncluded, TAX_INCLUDED)));
  children.push(...lines(input, "credit"));
  return checked({ name: "VendorCreditAddRq", attrs: { requestID: requestId(input.requestId) }, children: [{ name: "VendorCreditAdd", children }] });
}

// ---------------------------------------------------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------------------------------------------------
function txnQuery(name: "BillQueryRq" | "VendorCreditQueryRq", input: TxnQueryInput): XmlNode {
  const children: XmlNode[] = [];
  const hasTxnId = input.txnId !== undefined && input.txnId !== null && input.txnId !== "";
  const hasRef = input.refNumber !== undefined && input.refNumber !== null && input.refNumber !== "";
  const hasVendor = input.vendor !== undefined && input.vendor !== null;
  const hasDates = (input.txnDateFrom ?? null) !== null || (input.txnDateTo ?? null) !== null;
  const hasMax = input.maxReturned !== undefined && input.maxReturned !== null;

  // qbXML allows ONE of: TxnID | RefNumber | the filter group (MaxReturned, dates, EntityFilter, ref-number filter)
  if (hasTxnId) {
    if (hasRef || hasVendor || hasDates || hasMax) {
      throw new QbxmlBuildError("A lookup by Reckon transaction ID cannot be combined with any other filter; qbXML takes one or the other.");
    }
    children.push(leaf("TxnID", id(input.txnId as string, "The transaction ID")));
  } else if (hasRef && !hasVendor && !hasDates && !hasMax) {
    children.push(leaf("RefNumber", oneLine(input.refNumber, "The reference number", 20)));
  } else {
    if (hasMax) children.push(leaf("MaxReturned", positiveInt(input.maxReturned as number, "The maximum number of results")));
    if (hasDates) {
      const range: XmlNode[] = [];
      if ((input.txnDateFrom ?? null) !== null) range.push(leaf("FromTxnDate", date(input.txnDateFrom, "The start date")));
      if ((input.txnDateTo ?? null) !== null) range.push(leaf("ToTxnDate", date(input.txnDateTo, "The end date")));
      if (input.txnDateFrom && input.txnDateTo && input.txnDateFrom > input.txnDateTo) {
        throw new QbxmlBuildError(`The start date ${input.txnDateFrom} is after the end date ${input.txnDateTo}.`);
      }
      children.push({ name: "TxnDateRangeFilter", children: range });
    }
    if (hasVendor) {
      const vendor = ref("EntityFilter", input.vendor, "the supplier", 41);
      children.push(vendor);
    }
    if (hasRef) {
      // Next to other filters qbXML has no "equals" for the reference number, only a range. A range from X to X is
      // the exact match. Callers should still compare the reference number on what comes back.
      const exact = oneLine(input.refNumber, "The reference number", 20);
      children.push({ name: "RefNumberRangeFilter", children: [leaf("FromRefNumber", exact), leaf("ToRefNumber", exact)] });
    }
  }
  // left out when false: that is what Reckon does by default
  if (input.includeLineItems !== undefined && input.includeLineItems !== null && bool(input.includeLineItems, "Whether to include the lines (includeLineItems)") === "true") {
    children.push(leaf("IncludeLineItems", "true"));
  }
  return checked({ name, attrs: { requestID: requestId(input.requestId) }, children });
}

/** Bills by transaction ID, by exact reference number, or by supplier / date range (and reference number). */
export function billQueryRq(input: TxnQueryInput): XmlNode {
  return txnQuery("BillQueryRq", input);
}

/** Supplier credits, with the same filters as `billQueryRq`. */
export function vendorCreditQueryRq(input: TxnQueryInput): XmlNode {
  return txnQuery("VendorCreditQueryRq", input);
}

type ListQueryName = "VendorQueryRq" | "AccountQueryRq" | "ItemQueryRq" | "SalesTaxCodeQueryRq" | "ItemSalesTaxQueryRq" | "ClassQueryRq";

function listQuery(name: ListQueryName, input: ListQueryInput): XmlNode {
  // spec order: MaxReturned, ActiveStatus, FromModifiedDate
  const children: XmlNode[] = [];
  if (input.maxReturned !== undefined && input.maxReturned !== null) {
    children.push(leaf("MaxReturned", positiveInt(input.maxReturned, "The maximum number of results")));
  }
  if (input.activeStatus !== undefined && input.activeStatus !== null) {
    if (!["ActiveOnly", "InactiveOnly", "All"].includes(input.activeStatus)) {
      throw new QbxmlBuildError(`The active status ${shown(String(input.activeStatus))} must be ActiveOnly, InactiveOnly or All.`);
    }
    children.push(leaf("ActiveStatus", input.activeStatus));
  }
  if (input.fromModifiedDate !== undefined && input.fromModifiedDate !== null) {
    const from = typeof input.fromModifiedDate === "string" ? toQbDateTime(input.fromModifiedDate) : null;
    if (from === null) {
      throw new QbxmlBuildError(`The "changed since" time ${shown(String(input.fromModifiedDate))} must be an ISO date and time such as 2026-07-01T09:30:00Z.`);
    }
    children.push(leaf("FromModifiedDate", from));
  }
  return checked({ name, attrs: { requestID: requestId(input.requestId) }, children });
}

/** Suppliers. Without `activeStatus` Reckon returns active ones only. */
export function vendorQueryRq(input: ListQueryInput): XmlNode {
  return listQuery("VendorQueryRq", input);
}

/** The chart of accounts. */
export function accountQueryRq(input: ListQueryInput): XmlNode {
  return listQuery("AccountQueryRq", input);
}

/** Items of every type (service, inventory, non-inventory, other charge ...). */
export function itemQueryRq(input: ListQueryInput): XmlNode {
  return listQuery("ItemQueryRq", input);
}

/** Tax codes (NCG, NCF, GST ...). The rate lives on the tax item a code points to: see `itemSalesTaxQueryRq`. */
export function salesTaxCodeQueryRq(input: ListQueryInput): XmlNode {
  return listQuery("SalesTaxCodeQueryRq", input);
}

/** Tax items, which carry the percentage. */
export function itemSalesTaxQueryRq(input: ListQueryInput): XmlNode {
  return listQuery("ItemSalesTaxQueryRq", input);
}

/** Classes. */
export function classQueryRq(input: ListQueryInput): XmlNode {
  return listQuery("ClassQueryRq", input);
}

/** Company preferences, including the tax ones. */
export function preferencesQueryRq(id: string): XmlNode {
  return checked({ name: "PreferencesQueryRq", attrs: { requestID: requestId(id) } });
}

/** Company name and ABN. Also the cheapest way to check that the connection works. */
export function companyQueryRq(id: string): XmlNode {
  return checked({ name: "CompanyQueryRq", attrs: { requestID: requestId(id) } });
}

// ---------------------------------------------------------------------------------------------------------------------
// Suppliers and clean-up
// ---------------------------------------------------------------------------------------------------------------------
/** A new supplier. Spec order: Name, CompanyName, Phone, Email, VendorTaxIdent (the ABN). */
export function vendorAddRq(input: VendorAddInput): XmlNode {
  const children: XmlNode[] = [leaf("Name", oneLine(input.name, "The supplier name", 41))];
  if (input.name.includes(":")) {
    throw new QbxmlBuildError(`The supplier name ${shown(input.name)} contains a colon, which Reckon does not allow in a name.`);
  }
  const companyName = optionalLine(input.companyName, "The supplier's company name", 41);
  if (companyName !== null) children.push(leaf("CompanyName", companyName));
  const phone = optionalLine(input.phone, "The supplier's phone number", 21);
  if (phone !== null) children.push(leaf("Phone", phone));
  const email = optionalLine(input.email, "The supplier's email address", 1023);
  if (email !== null) children.push(leaf("Email", email));
  if (input.abn !== undefined && input.abn !== null && input.abn.trim() !== "") {
    // spaces are how ABNs are normally written; anything else in there means it is not an ABN
    const digits = input.abn.replace(/\s+/g, "");
    if (!/^\d{11}$/.test(digits)) throw new QbxmlBuildError(`The ABN ${shown(input.abn)} must have exactly 11 digits.`);
    // written the way ABNs are printed (11 222 333 444) so it reads properly on the supplier record in Reckon
    children.push(leaf("VendorTaxIdent", `${digits.slice(0, 2)} ${digits.slice(2, 5)} ${digits.slice(5, 8)} ${digits.slice(8)}`));
  }
  return checked({ name: "VendorAddRq", attrs: { requestID: requestId(input.requestId) }, children: [{ name: "VendorAdd", children }] });
}

/** Deletes a bill or supplier credit. Used to undo a posting that should not have happened. */
export function txnDelRq(input: { requestId: string; txnType: "Bill" | "VendorCredit"; txnId: string }): XmlNode {
  if (input.txnType !== "Bill" && input.txnType !== "VendorCredit") {
    throw new QbxmlBuildError(`Only bills and supplier credits can be deleted; got ${shown(String(input.txnType))}.`);
  }
  return checked({
    name: "TxnDelRq",
    attrs: { requestID: requestId(input.requestId) },
    children: [leaf("TxnDelType", input.txnType), leaf("TxnID", id(input.txnId, "The transaction ID"))],
  });
}
