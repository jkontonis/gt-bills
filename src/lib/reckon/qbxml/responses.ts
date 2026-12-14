/**
 * Reads what Reckon sends back.
 *
 * `parseQbxml` turns a response document into one `QbxmlResponse` per `...Rs` element, in document order (a document
 * answers several requests, each with its own status). The `to...` functions then pick the typed fields the app uses
 * out of the raw `...Ret` records.
 *
 * Two things are deliberate:
 *   - every value stays a string until a converter asks for something else. ListIDs, reference numbers such as
 *     "000123" or "1E5" and amounts such as "110.00" must never be "helpfully" turned into numbers by the XML parser;
 *   - a document that is cut short, is not XML, or is not a qbXML response throws QbxmlParseError. A half-read answer
 *     must never look like "Reckon said nothing happened". The same goes for a field Reckon sends once that turns up
 *     twice: it is refused, not read as missing and not settled by picking one.
 *
 * The only leniency is for packaging that cannot change what the answer says: a byte order mark or white space in
 * front of the document, and white space or NUL padding after it. Being thrown by those would matter, because the
 * answer being read may be to a bill Reckon has already saved, and a failed read invites sending it again.
 */

import { XMLParser, XMLValidator } from "fast-xml-parser";
import type { Cents } from "@/lib/types";
import type {
  AccountRet,
  ClassRet,
  CompanyRet,
  ItemRet,
  ItemSalesTaxRet,
  PayableTxnRet,
  QbxmlResponse,
  RefRet,
  SalesTaxCodeRet,
  StatusSeverity,
  TaxPreferencesRet,
  TxnLineRet,
  VendorRet,
} from "./types";
import { amountToCents } from "./amounts";
import { QbxmlParseError } from "./errors";

export { QbxmlParseError };

// ---------------------------------------------------------------------------------------------------------------------
// The XML parser
// ---------------------------------------------------------------------------------------------------------------------
const PREDEFINED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/**
 * Entities, decoded in one pass so "&amp;lt;" correctly becomes "&lt;" and not "<". Only the five XML entities and
 * numeric character references are understood; anything declared in a DOCTYPE is ignored (no entity expansion).
 */
function decodeEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(?:#(\d{1,7})|#[xX]([0-9A-Fa-f]{1,6})|(amp|lt|gt|quot|apos));/g, (whole, dec, hex, named) => {
    if (named) return PREDEFINED[named as string];
    const cp = dec ? Number(dec) : parseInt(hex as string, 16);
    return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : whole;
  });
}

const TEXT = "#text";
const ATTRS = ":@";

const parser = new XMLParser({
  preserveOrder: true, // responses of different kinds, and Ret elements of different kinds, keep their order
  ignoreAttributes: false,
  attributeNamePrefix: "",
  parseTagValue: false, // "000123" stays "000123", "1E5" stays "1E5", "110.00" stays "110.00"
  parseAttributeValue: false,
  trimValues: true, // the SDK puts each element on its own line; that layout is not content
  processEntities: true,
  entityDecoder: {
    decode: decodeEntities,
    reset: () => undefined,
    setXmlVersion: () => undefined,
    addInputEntities: () => undefined,
    setExternalEntities: () => undefined,
  },
  ignoreDeclaration: true,
  ignorePiTags: true,
});

type Ordered = Array<Record<string, unknown>>;

function tagOf(entry: Record<string, unknown>): string | null {
  for (const key of Object.keys(entry)) if (key !== ATTRS) return key;
  return null;
}

function textOf(kids: Ordered): string {
  let text = "";
  for (const kid of kids) if (TEXT in kid) text += String(kid[TEXT]);
  return text;
}

function hasElements(kids: Ordered): boolean {
  return kids.some((kid) => !(TEXT in kid));
}

/**
 * Elements that can occur more than once under their parent in the AU 6.1 responses we read. These are always given
 * as arrays, even when there is only one, so callers never have to check. (ItemSalesTaxRef repeats inside a tax
 * group but is a single ref on a tax code, hence the parent.)
 */
const REPEATING = new Set(["DataExtRet", "ExpenseLineRet", "ItemLineRet", "ItemGroupLineRet", "LinkedTxn", "ItemGroupLine", "ItemInventoryAssemblyLine"]);

function repeats(parent: string, name: string): boolean {
  return REPEATING.has(name) || (parent === "ItemSalesTaxGroupRet" && name === "ItemSalesTaxRef");
}

/** The children of an aggregate as a plain record: text elements become strings, aggregates become records. */
function toRecord(parent: string, kids: Ordered): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const kid of kids) {
    const name = tagOf(kid);
    if (name === null || name === TEXT) continue;
    if (name === "__proto__" || name === "constructor" || name === "prototype") continue;
    const inner = (kid[name] ?? []) as Ordered;
    const value: unknown = hasElements(inner) ? toRecord(name, inner) : textOf(inner);
    const existing = out[name];
    if (Array.isArray(existing)) existing.push(value);
    else if (existing !== undefined) out[name] = [existing, value];
    else out[name] = repeats(parent, name) ? [value] : value;
  }
  return out;
}

/**
 * Parses a qbXML response document. One entry per `...Rs` element, in document order.
 * Throws QbxmlParseError when the text is not a complete, well-formed qbXML response document.
 *
 * `rets` holds each `...Ret` child. A response whose own children are plain values rather than a Ret (TxnDelRs holds
 * TxnDelType, TxnID and TimeDeleted directly) gets one entry named after the response itself with those values.
 */
export function parseQbxml(text: string): QbxmlResponse[] {
  if (typeof text !== "string") throw new QbxmlParseError("Reckon's answer is empty.");
  // packaging only (see the top of this file); everything between is read strictly
  const xml = text.replace(/^[\uFEFF \t\r\n]+/, "").replace(/[ \t\r\n\u0000]+$/, "");
  if (xml === "") throw new QbxmlParseError("Reckon's answer is empty.");
  const wellFormed = XMLValidator.validate(xml);
  if (wellFormed !== true) {
    throw new QbxmlParseError(`Reckon's answer is not complete, well-formed XML: ${wellFormed.err.msg} (line ${wellFormed.err.line}).`);
  }
  let tree: Ordered;
  try {
    tree = parser.parse(xml) as Ordered;
  } catch (error) {
    throw new QbxmlParseError(`Reckon's answer could not be read as XML: ${error instanceof Error ? error.message : String(error)}`);
  }
  const roots = tree.filter((entry) => {
    const name = tagOf(entry);
    return name !== null && name !== TEXT;
  });
  if (roots.length !== 1 || tagOf(roots[0]) !== "QBXML") {
    const found = roots.length === 0 ? "no element" : `<${tagOf(roots[0])}>`;
    throw new QbxmlParseError(`Reckon's answer is not a qbXML document: expected <QBXML> at the top, found ${found}.`);
  }
  const sets = (roots[0].QBXML as Ordered).filter((entry) => !(TEXT in entry));
  if (sets.length !== 1 || tagOf(sets[0]) !== "QBXMLMsgsRs") {
    const found = sets.length === 0 ? "nothing" : sets.map((s) => `<${tagOf(s)}>`).join(", ");
    throw new QbxmlParseError(`Reckon's answer is not a qbXML response: expected one <QBXMLMsgsRs> inside <QBXML>, found ${found}.`);
  }

  const responses: QbxmlResponse[] = [];
  for (const entry of sets[0].QBXMLMsgsRs as Ordered) {
    const name = tagOf(entry);
    if (name === null || name === TEXT) continue;
    if (!name.endsWith("Rs")) throw new QbxmlParseError(`Unexpected <${name}> inside <QBXMLMsgsRs>; every response element ends in "Rs".`);
    const attrs = (entry[ATTRS] ?? {}) as Record<string, unknown>;
    const code = typeof attrs.statusCode === "string" ? attrs.statusCode.trim() : "";
    if (!/^\d{1,9}$/.test(code)) throw new QbxmlParseError(`<${name}> has no usable statusCode (found "${code}").`);
    const statusCode = Number(code);
    const severityText = typeof attrs.statusSeverity === "string" ? attrs.statusSeverity.trim() : "";
    let statusSeverity: StatusSeverity;
    if (severityText === "Info" || severityText === "Warn" || severityText === "Error") statusSeverity = severityText;
    else if (/^info$/i.test(severityText)) statusSeverity = "Info";
    else if (/^warn(ing)?$/i.test(severityText)) statusSeverity = "Warn";
    else if (/^error$/i.test(severityText)) statusSeverity = "Error";
    else throw new QbxmlParseError(`<${name}> has no usable statusSeverity (found "${severityText}").`);

    const kids = (entry[name] ?? []) as Ordered;
    const rets: QbxmlResponse["rets"] = [];
    const own: Ordered = [];
    for (const kid of kids) {
      const kidName = tagOf(kid);
      if (kidName === null || kidName === TEXT) continue;
      const inner = (kid[kidName] ?? []) as Ordered;
      if (hasElements(inner)) rets.push({ name: kidName, value: toRecord(kidName, inner) });
      else own.push(kid);
    }
    if (own.length > 0) rets.unshift({ name, value: toRecord(name, own) });
    responses.push({
      name,
      requestId: typeof attrs.requestID === "string" ? attrs.requestID : null,
      statusCode,
      statusSeverity,
      statusMessage: typeof attrs.statusMessage === "string" ? attrs.statusMessage : null,
      rets,
    });
  }
  return responses;
}

// ---------------------------------------------------------------------------------------------------------------------
// Reading fields out of a Ret record
// ---------------------------------------------------------------------------------------------------------------------
type Rec = Record<string, unknown>;

function isRec(value: unknown): value is Rec {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The one value of a field Reckon sends at most once. `toRecord` turns an element that occurs twice into an array, so
 * an array here means the answer says two things about one field (two RefNumbers, two AmountDues). Taking either
 * would be a guess and reading it as absent would be wrong, so the record is refused.
 */
function single(rec: Rec, key: string, where: string): unknown {
  const value = rec[key];
  if (!Array.isArray(value)) return value;
  if (value.length === 1) return value[0];
  throw new QbxmlParseError(`${where}: ${key} appears ${value.length} times where Reckon sends it once, so this answer cannot be relied on.`);
}

function str(rec: Rec, key: string, where: string): string | null {
  const value = single(rec, key, where);
  return typeof value === "string" && value !== "" ? value : null;
}

function need(rec: Rec, key: string, where: string): string {
  const value = str(rec, key, where);
  if (value === null) throw new QbxmlParseError(`${where} has no ${key}.`);
  return value;
}

function sub(rec: Rec, key: string, where: string): Rec | null {
  const value = single(rec, key, where);
  return isRec(value) ? value : null;
}

/** The entries of an element that may repeat. One that came back empty is kept (as an empty record) so it is noticed. */
function list(rec: Rec, key: string): Rec[] {
  const value = rec[key];
  if (value === undefined) return [];
  return (Array.isArray(value) ? value : [value]).map((entry) => (isRec(entry) ? entry : {}));
}

function refOf(rec: Rec, key: string, where: string): RefRet | null {
  const value = sub(rec, key, where);
  if (!value) return null;
  const out = { listId: str(value, "ListID", `${where}, ${key}`), fullName: str(value, "FullName", `${where}, ${key}`) };
  return out.listId === null && out.fullName === null ? null : out;
}

function refName(rec: Rec, key: string, where: string): string | null {
  return refOf(rec, key, where)?.fullName ?? null;
}

function bool(rec: Rec, key: string, where: string): boolean | null {
  const value = str(rec, key, where);
  if (value === null) return null;
  // Reckon writes true / false; its release notes say 1 / 0 are equally valid. Capitals cannot change the meaning.
  if (/^(true|1)$/i.test(value)) return true;
  if (/^(false|0)$/i.test(value)) return false;
  throw new QbxmlParseError(`${where}: ${key} is "${value}", which is neither true nor false.`);
}

function cents(rec: Rec, key: string, where: string): Cents | null {
  const value = str(rec, key, where);
  if (value === null) return null;
  const amount = amountToCents(value);
  if (amount === null) throw new QbxmlParseError(`${where}: ${key} is "${value}", which is not an amount in dollars and cents.`);
  return amount;
}

function num(rec: Rec, key: string, where: string): number | null {
  const value = str(rec, key, where);
  if (value === null) return null;
  const m = /^(-?\d+(?:\.\d+)?)%?$/.exec(value);
  if (!m) throw new QbxmlParseError(`${where}: ${key} is "${value}", which is not a number.`);
  return Number(m[1]);
}

/** Refuses a response the converter was not written for: an empty list must never be the result of a mix-up. */
function expectResponse(rs: QbxmlResponse, names: string[], converter: string): void {
  if (!names.includes(rs.name)) {
    throw new QbxmlParseError(`${converter} was given a ${rs.name}; it reads ${names.join(" or ")}.`);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Typed converters
// ---------------------------------------------------------------------------------------------------------------------
function expenseLineOf(rec: Rec, where: string): TxnLineRet {
  return {
    kind: "expense",
    txnLineId: need(rec, "TxnLineID", where),
    account: refOf(rec, "AccountRef", where),
    item: null,
    desc: str(rec, "Memo", where),
    quantity: null,
    amount: cents(rec, "Amount", where),
    taxAmount: cents(rec, "TaxAmount", where),
    taxCode: refName(rec, "SalesTaxCodeRef", where),
    class: refOf(rec, "ClassRef", where),
  };
}

function itemLineOf(rec: Rec, where: string): TxnLineRet {
  return {
    kind: "item",
    txnLineId: need(rec, "TxnLineID", where),
    account: null,
    item: refOf(rec, "ItemRef", where),
    desc: str(rec, "Desc", where),
    quantity: num(rec, "Quantity", where),
    amount: cents(rec, "Amount", where),
    taxAmount: cents(rec, "TaxAmount", where),
    taxCode: refName(rec, "SalesTaxCodeRef", where),
    class: refOf(rec, "ClassRef", where),
  };
}

/**
 * The bills or supplier credits in a BillAddRs / BillQueryRs / VendorCreditAddRs / VendorCreditQueryRs (and the Mod
 * responses, which have the same shape). `total` is AmountDue on a bill and CreditAmount on a credit: the transaction
 * total including GST. Lines are the expense lines, then the item lines, then the items inside any item groups; they
 * are only present when Reckon sent them (an Add always does, a query only with IncludeLineItems).
 */
export function toPayableTxns(rs: QbxmlResponse): PayableTxnRet[] {
  expectResponse(rs, ["BillAddRs", "BillQueryRs", "BillModRs", "VendorCreditAddRs", "VendorCreditQueryRs", "VendorCreditModRs"], "toPayableTxns");
  const out: PayableTxnRet[] = [];
  for (const ret of rs.rets) {
    if (ret.name !== "BillRet" && ret.name !== "VendorCreditRet") continue;
    const rec = ret.value;
    const type = ret.name === "BillRet" ? "Bill" : "VendorCredit";
    const where = `${ret.name} ${str(rec, "TxnID", ret.name) ?? "(no TxnID)"}`;
    const vendor = refOf(rec, "VendorRef", where);
    if (!vendor) throw new QbxmlParseError(`${where} has no VendorRef.`);
    const totalKey = type === "Bill" ? "AmountDue" : "CreditAmount";
    const total = cents(rec, totalKey, where);
    if (total === null) throw new QbxmlParseError(`${where} has no ${totalKey}.`);
    const txnNumber = str(rec, "TxnNumber", where);
    const lines: TxnLineRet[] = [
      ...list(rec, "ExpenseLineRet").map((line) => expenseLineOf(line, `${where}, expense line`)),
      ...list(rec, "ItemLineRet").map((line) => itemLineOf(line, `${where}, item line`)),
      ...list(rec, "ItemGroupLineRet").flatMap((group) => list(group, "ItemLineRet").map((line) => itemLineOf(line, `${where}, item group line`))),
    ];
    out.push({
      type,
      txnId: need(rec, "TxnID", where),
      editSequence: need(rec, "EditSequence", where),
      timeCreated: need(rec, "TimeCreated", where),
      timeModified: need(rec, "TimeModified", where),
      txnNumber: txnNumber !== null && /^\d{1,15}$/.test(txnNumber) ? Number(txnNumber) : null,
      vendor,
      apAccount: refOf(rec, "APAccountRef", where),
      txnDate: need(rec, "TxnDate", where),
      dueDate: str(rec, "DueDate", where),
      total,
      refNumber: str(rec, "RefNumber", where),
      memo: str(rec, "Memo", where),
      isTaxIncluded: bool(rec, "IsTaxIncluded", where),
      isPaid: bool(rec, "IsPaid", where),
      lines,
    });
  }
  return out;
}

/**
 * Suppliers from a VendorQueryRs / VendorAddRs / VendorModRs.
 * The ABN is read from VendorTaxIdent, the only tax identifier a supplier has in AU qbXML 6.1 (the field labelled
 * ABN on the supplier's Tax Settings in Reckon). People type it with spaces, so only the digits are kept, and
 * anything that is not 11 digits is treated as "no ABN on file" rather than passed on.
 */
export function toVendors(rs: QbxmlResponse): VendorRet[] {
  expectResponse(rs, ["VendorQueryRs", "VendorAddRs", "VendorModRs"], "toVendors");
  return rs.rets
    .filter((ret) => ret.name === "VendorRet")
    .map(({ value: rec }) => {
      const where = `VendorRet ${str(rec, "ListID", "VendorRet") ?? "(no ListID)"}`;
      const digits = (str(rec, "VendorTaxIdent", where) ?? "").replace(/\D/g, "");
      return {
        listId: need(rec, "ListID", where),
        editSequence: need(rec, "EditSequence", where),
        timeModified: need(rec, "TimeModified", where),
        name: need(rec, "Name", where),
        isActive: bool(rec, "IsActive", where) ?? true,
        companyName: str(rec, "CompanyName", where),
        abn: digits.length === 11 ? digits : null,
        termsName: refName(rec, "TermsRef", where),
        email: str(rec, "Email", where),
        phone: str(rec, "Phone", where),
      };
    });
}

/** Accounts from an AccountQueryRs. `taxCode` is the account's default tax code (SalesTaxCodeRef), when it has one. */
export function toAccounts(rs: QbxmlResponse): AccountRet[] {
  expectResponse(rs, ["AccountQueryRs"], "toAccounts");
  return rs.rets
    .filter((ret) => ret.name === "AccountRet")
    .map(({ value: rec }) => {
      const where = `AccountRet ${str(rec, "ListID", "AccountRet") ?? "(no ListID)"}`;
      return {
        listId: need(rec, "ListID", where),
        fullName: need(rec, "FullName", where),
        isActive: bool(rec, "IsActive", where) ?? true,
        accountType: need(rec, "AccountType", where),
        accountNumber: str(rec, "AccountNumber", where),
        desc: str(rec, "Desc", where),
        taxCode: refName(rec, "SalesTaxCodeRef", where),
      };
    });
}

/** Tax codes from a SalesTaxCodeQueryRs. The purchase rate is the TaxRate of the tax item `purchaseTaxItem` names. */
export function toSalesTaxCodes(rs: QbxmlResponse): SalesTaxCodeRet[] {
  expectResponse(rs, ["SalesTaxCodeQueryRs"], "toSalesTaxCodes");
  return rs.rets
    .filter((ret) => ret.name === "SalesTaxCodeRet")
    .map(({ value: rec }) => {
      const where = `SalesTaxCodeRet ${str(rec, "ListID", "SalesTaxCodeRet") ?? "(no ListID)"}`;
      const isTaxable = bool(rec, "IsTaxable", where);
      if (isTaxable === null) throw new QbxmlParseError(`${where} has no IsTaxable.`);
      return {
        listId: need(rec, "ListID", where),
        name: need(rec, "Name", where),
        isActive: bool(rec, "IsActive", where) ?? true,
        isTaxable,
        desc: str(rec, "Desc", where),
        purchaseTaxItem: refOf(rec, "ItemPurchaseTaxRef", where),
        salesTaxItem: refOf(rec, "ItemSalesTaxRef", where),
      };
    });
}

/** Tax items (the things that carry a percentage) from an ItemSalesTaxQueryRs, or the tax items inside an ItemQueryRs. */
export function toItemSalesTaxes(rs: QbxmlResponse): ItemSalesTaxRet[] {
  expectResponse(rs, ["ItemSalesTaxQueryRs", "ItemQueryRs"], "toItemSalesTaxes");
  return rs.rets
    .filter((ret) => ret.name === "ItemSalesTaxRet")
    .map(({ value: rec }) => {
      const where = `ItemSalesTaxRet ${str(rec, "ListID", "ItemSalesTaxRet") ?? "(no ListID)"}`;
      return {
        listId: need(rec, "ListID", where),
        name: need(rec, "Name", where),
        isActive: bool(rec, "IsActive", where) ?? true,
        taxRatePercent: num(rec, "TaxRate", where),
      };
    });
}

/**
 * Items of every type from an ItemQueryRs. Reckon answers with a different element per item type (ItemServiceRet,
 * ItemInventoryRet, ItemOtherChargeRet ...); `itemType` is that element's name without "Item" and "Ret".
 *
 * `desc` is the purchase description when the item has one, else its general or sales description.
 * `purchaseTaxCode` is the item's purchase tax code. An item that is only ever bought OR sold has a single tax code
 * (qbXML calls it SalesTaxCodeRef whichever it is); Reckon itself fills that in on a bill line, so it is used here too.
 */
export function toItems(rs: QbxmlResponse): ItemRet[] {
  expectResponse(rs, ["ItemQueryRs"], "toItems");
  const out: ItemRet[] = [];
  for (const ret of rs.rets) {
    const m = /^Item(.+)Ret$/.exec(ret.name);
    if (!m) continue;
    const rec = ret.value;
    const where = `${ret.name} ${str(rec, "ListID", ret.name) ?? "(no ListID)"}`;
    const both = sub(rec, "SalesAndPurchase", where);
    const either = sub(rec, "SalesOrPurchase", where);
    const desc =
      (both ? str(both, "PurchaseDesc", where) : null) ??
      str(rec, "PurchaseDesc", where) ??
      (either ? str(either, "Desc", where) : null) ??
      (both ? str(both, "SalesDesc", where) : null) ??
      str(rec, "SalesDesc", where) ??
      str(rec, "ItemDesc", where) ??
      str(rec, "AssetDesc", where);
    const twoSided = both !== null || rec.PurchaseTaxCodeRef !== undefined || rec.PurchaseDesc !== undefined || rec.PurchaseCost !== undefined;
    const purchaseTaxCode = (both ? refName(both, "PurchaseTaxCodeRef", where) : null) ?? refName(rec, "PurchaseTaxCodeRef", where) ?? (twoSided ? null : refName(rec, "SalesTaxCodeRef", where));
    out.push({
      listId: need(rec, "ListID", where),
      fullName: str(rec, "FullName", where) ?? need(rec, "Name", where),
      itemType: m[1],
      isActive: bool(rec, "IsActive", where) ?? true,
      desc,
      purchaseTaxCode,
    });
  }
  return out;
}

/** Classes from a ClassQueryRs. */
export function toClasses(rs: QbxmlResponse): ClassRet[] {
  expectResponse(rs, ["ClassQueryRs"], "toClasses");
  return rs.rets
    .filter((ret) => ret.name === "ClassRet")
    .map(({ value: rec }) => {
      const where = `ClassRet ${str(rec, "ListID", "ClassRet") ?? "(no ListID)"}`;
      return { listId: need(rec, "ListID", where), fullName: need(rec, "FullName", where), isActive: bool(rec, "IsActive", where) ?? true };
    });
}

/**
 * The tax preferences from a PreferencesQueryRs.
 * `usesTaxInclusiveAmounts` is SalesTaxPreferences/IsUsingAmountsIncludeTax, the only tax-inclusive switch qbXML 6.1
 * reports for the AU edition; it is null when the company file does not send it. Which of Reckon's two tax settings
 * the flag follows ("Allow tax inclusive (gross) prices and costs to be entered", or showing figures gross) is not
 * said anywhere in Reckon's documents: the first is assumed, and is one of the things to check on the first live test.
 * `usesVendorTaxCode` is SalesTaxPreferences/IsUsingVendorTaxCode: with it on, Reckon takes a bill line's tax code
 * from the supplier and works the GST out itself, whatever GST amount is sent (see lib/bills/validate).
 */
export function toTaxPreferences(rs: QbxmlResponse): TaxPreferencesRet {
  expectResponse(rs, ["PreferencesQueryRs"], "toTaxPreferences");
  const ret = rs.rets.find((r) => r.name === "PreferencesRet");
  if (!ret) throw new QbxmlParseError(`The PreferencesQueryRs holds no preferences (status ${rs.statusCode}: ${rs.statusMessage ?? "no message"}).`);
  const tax = sub(ret.value, "SalesTaxPreferences", "PreferencesRet");
  if (!tax) return { usesTaxInclusiveAmounts: null, usesVendorTaxCode: null, defaultTaxableCode: null, defaultNonTaxableCode: null };
  const where = "SalesTaxPreferences";
  return {
    usesTaxInclusiveAmounts: bool(tax, "IsUsingAmountsIncludeTax", where),
    usesVendorTaxCode: bool(tax, "IsUsingVendorTaxCode", where),
    defaultTaxableCode: refName(tax, "DefaultTaxableSalesTaxCodeRef", where),
    defaultNonTaxableCode: refName(tax, "DefaultNonTaxableSalesTaxCodeRef", where),
  };
}

/**
 * The company from a CompanyQueryRs.
 * The ABN is read from EIN: qbXML 6.1 has no ABN element, and EIN ("employer identification number" in the US
 * edition) is the company's tax registration field, which the AU edition labels ABN. As with suppliers, only an
 * 11-digit value is passed on.
 */
export function toCompany(rs: QbxmlResponse): CompanyRet {
  expectResponse(rs, ["CompanyQueryRs"], "toCompany");
  const ret = rs.rets.find((r) => r.name === "CompanyRet");
  if (!ret) throw new QbxmlParseError(`The CompanyQueryRs holds no company record (status ${rs.statusCode}: ${rs.statusMessage ?? "no message"}).`);
  const digits = (str(ret.value, "EIN", "CompanyRet") ?? "").replace(/\D/g, "");
  return {
    companyName: str(ret.value, "CompanyName", "CompanyRet"),
    legalCompanyName: str(ret.value, "LegalCompanyName", "CompanyRet"),
    abn: digits.length === 11 ? digits : null,
  };
}
