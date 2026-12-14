/**
 * Contract for the qbXML layer (Reckon Accounts Hosted speaks qbXML 6.1, AU edition).
 *
 * `requests.ts` turns these plain inputs into request elements, `xml.ts` serialises them, `validate.ts` checks any
 * request against the AU 6.1 element specs in `spec/`, and `responses.ts` parses what Reckon sends back into the
 * `*Ret` shapes below. Nothing outside lib/reckon/qbxml builds or reads XML.
 *
 * Money is whole cents. Dates are `yyyy-mm-dd`. A `Ref` uses the ListID when there is one (names can change).
 */

import type { Cents } from "@/lib/types";

/** An ordered XML element. Either `text` or `children`, never both. */
export interface XmlNode {
  name: string;
  attrs?: Record<string, string>;
  text?: string;
  children?: XmlNode[];
}

export interface Ref {
  listId?: string;
  fullName?: string;
}

// ---------------------------------------------------------------------------------------------------------------------
// Request inputs
// ---------------------------------------------------------------------------------------------------------------------
export interface ExpenseLineInput {
  account: Ref;
  amount: Cents; // excluding GST unless the bill says isTaxIncluded
  taxAmount?: Cents; // explicit GST for the line (qbXML 6.1 TaxAmount); omit to let Reckon work it out
  memo?: string;
  class?: Ref;
  taxCode?: string; // SalesTaxCodeRef FullName, e.g. NCG
}

export interface ItemLineInput {
  item: Ref;
  desc?: string;
  quantity?: number;
  amount: Cents;
  taxAmount?: Cents;
  class?: Ref;
  taxCode?: string;
}

export interface BillAddInput {
  requestId: string; // echoed back by Reckon as the response's requestID attribute; used to pair responses with bills
  vendor: Ref;
  apAccount?: Ref;
  txnDate: string;
  dueDate?: string;
  refNumber: string; // 20 characters at most
  memo?: string;
  /**
   * Sent as <IsTaxIncluded> whenever it is defined, true or false. The app always sets it: Reckon's release note of
   * 22 June 2021 (14 July update) says amounts can be mishandled when the tag is left out, and to send it explicitly.
   */
  isTaxIncluded?: boolean;
  expenseLines: ExpenseLineInput[];
  itemLines: ItemLineInput[];
}

/** A supplier credit note ("Bill Credit" in Reckon). Same lines as a bill; no due date. */
export interface VendorCreditAddInput {
  requestId: string;
  vendor: Ref;
  apAccount?: Ref;
  txnDate: string;
  refNumber: string;
  memo?: string;
  isTaxIncluded?: boolean; // as for a bill: sent whenever defined
  expenseLines: ExpenseLineInput[];
  itemLines: ItemLineInput[];
}

export interface TxnQueryInput {
  requestId: string;
  txnId?: string; // look one up directly
  refNumber?: string; // exact Ref No.
  vendor?: Ref; // EntityFilter
  txnDateFrom?: string;
  txnDateTo?: string;
  includeLineItems?: boolean;
  maxReturned?: number;
}

export interface ListQueryInput {
  requestId: string;
  activeStatus?: "ActiveOnly" | "InactiveOnly" | "All";
  fromModifiedDate?: string; // ISO datetime; only entries changed since
  maxReturned?: number;
}

export interface VendorAddInput {
  requestId: string;
  name: string; // 41 characters at most
  companyName?: string;
  abn?: string; // VendorTaxIdent
  email?: string;
  phone?: string;
}

// ---------------------------------------------------------------------------------------------------------------------
// Parsed responses
// ---------------------------------------------------------------------------------------------------------------------
export type StatusSeverity = "Info" | "Warn" | "Error";

/** One `...Rs` element from a response document, in document order. */
export interface QbxmlResponse {
  name: string; // e.g. BillAddRs, VendorQueryRs
  requestId: string | null;
  statusCode: number; // 0 = OK, 1 = query matched nothing, 500+ = warnings, 3000+ = errors
  statusSeverity: StatusSeverity;
  statusMessage: string | null;
  /** The raw `...Ret` children as parsed objects (all leaf values are strings; repeated elements are arrays). */
  rets: Array<{ name: string; value: Record<string, unknown> }>;
}

export interface RefRet {
  listId: string | null;
  fullName: string | null;
}

export interface TxnLineRet {
  kind: "expense" | "item";
  txnLineId: string;
  account: RefRet | null;
  item: RefRet | null;
  desc: string | null; // expense Memo or item Desc
  quantity: number | null;
  amount: Cents | null;
  taxAmount: Cents | null;
  taxCode: string | null;
  class: RefRet | null;
}

/** BillRet and VendorCreditRet share this shape. */
export interface PayableTxnRet {
  type: "Bill" | "VendorCredit";
  txnId: string;
  editSequence: string;
  timeCreated: string;
  timeModified: string;
  txnNumber: number | null;
  vendor: RefRet;
  apAccount: RefRet | null;
  txnDate: string;
  dueDate: string | null;
  /** BillRet.AmountDue / VendorCreditRet.CreditAmount: the transaction total including tax. */
  total: Cents;
  refNumber: string | null;
  memo: string | null;
  isTaxIncluded: boolean | null;
  isPaid: boolean | null;
  lines: TxnLineRet[];
}

export interface VendorRet {
  listId: string;
  editSequence: string;
  timeModified: string;
  name: string;
  isActive: boolean;
  companyName: string | null;
  abn: string | null; // VendorTaxIdent with everything but digits removed; null unless 11 digits
  termsName: string | null;
  email: string | null;
  phone: string | null;
}

export interface AccountRet {
  listId: string;
  fullName: string;
  isActive: boolean;
  accountType: string;
  accountNumber: string | null;
  desc: string | null;
  taxCode: string | null;
}

export interface SalesTaxCodeRet {
  listId: string;
  name: string;
  isActive: boolean;
  isTaxable: boolean;
  desc: string | null;
  purchaseTaxItem: RefRet | null; // ItemPurchaseTaxRef
  salesTaxItem: RefRet | null;
}

export interface ItemSalesTaxRet {
  listId: string;
  name: string;
  isActive: boolean;
  taxRatePercent: number | null;
}

export interface ItemRet {
  listId: string;
  fullName: string;
  itemType: string; // Service, Inventory, NonInventory, OtherCharge, ... (from the Ret element name)
  isActive: boolean;
  desc: string | null; // purchase description when present, else the sales description
  purchaseTaxCode: string | null;
}

export interface ClassRet {
  listId: string;
  fullName: string;
  isActive: boolean;
}

export interface TaxPreferencesRet {
  /** null when the company file does not report the preference. */
  usesTaxInclusiveAmounts: boolean | null;
  /**
   * SalesTaxPreferences/IsUsingVendorTaxCode: the company file takes the tax code of a bill's lines from the supplier
   * ("Use supplier tax code" in Reckon's tax preferences). With it on, Reckon works the GST of a bill line out itself
   * from the supplier's tax code and ignores the GST amount sent. null when the company file does not report it.
   */
  usesVendorTaxCode: boolean | null;
  defaultTaxableCode: string | null;
  defaultNonTaxableCode: string | null;
}

export interface CompanyRet {
  companyName: string | null;
  legalCompanyName: string | null;
  abn: string | null;
}
