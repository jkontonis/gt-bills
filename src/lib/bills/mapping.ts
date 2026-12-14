/**
 * Turns an approved bill into the plain inputs the qbXML layer sends to Reckon (a Bill, or a Bill Credit for a credit
 * note), and makes the short marker that is written into the Reckon memo so the bill can be found again afterwards.
 *
 * Validation has already run by the time a bill gets here, but this is the last stop before the ledger, so nothing is
 * taken on trust: the essentials are checked once more with messages of their own, then every error validation knows
 * (billErrors) is asked for again, and anything not fit to send is refused with a MappingError rather than patched up.
 * A caller that maps a bill without validating it first therefore cannot send what validation would have stopped.
 *
 * What is not checked here: the warnings a reviewer has to tick, and the bill's status. Those belong to approval.
 */
import { isIsoDate } from "@/lib/dates";
import { isCents } from "@/lib/money";
import { valueFormatProblem } from "@/lib/reckon/qbxml";
import type { BillAddInput, ExpenseLineInput, ItemLineInput, Ref, VendorCreditAddInput } from "@/lib/reckon/qbxml/types";
import type { AppSettings, Bill, BillWithLines, Cents, RefData } from "@/lib/types";
import { findTaxCode, MAX_CENTS, rateFor } from "./gst";
import { MARKER_PREFIX } from "./inReckon";
import { billErrors, hasControlCharacter, isSendableQuantity, quantityProblem } from "./validate";

// These two rules live with validation, which reports them to the reviewer first; they are handed on from here because
// this is where callers have always found them.
export { hasControlCharacter, isSendableQuantity };

/** The bill is not in a fit state to send. The message is plain language, safe to show staff. */
export class MappingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MappingError";
  }
}

export interface MappingOptions {
  settings: AppSettings;
  refData: RefData;
  marker: string; // from makeMarker; written first in the Reckon memo
  requestId: string; // echoed back by Reckon; pairs the response with this bill; printable ASCII with no spaces
  /**
   * Whether the Reckon company file takes amounts including GST: TaxPreferencesRet.usesTaxInclusiveAmounts, read from
   * Reckon (its preference "Allow tax inclusive (gross) prices and costs to be entered"). Only looked at in gross
   * mode, where anything but true (off, not known, not passed) refuses the bill: amounts including GST sent to a file
   * that takes them as excluding GST would post every bill 10% too high.
   */
  taxInclusiveAllowed?: boolean | null;
}

/** Reckon's limits (qbXML 6.1 BillAdd): Ref No. 20 characters, memo and line descriptions 4095. */
const MAX_REF = 20;
const MAX_MEMO = 4095;

/** What the qbXML layer takes as a request ID: printable ASCII, no spaces. Tested here so a bad one is refused in plain words first. */
const REQUEST_ID = /^[\x21-\x7e]+$/;
/** Reckon's limit for the name of a tax code (qbXML SalesTaxCodeRef FullName). */
const MAX_TAX_CODE_NAME = 6;
/**
 * True for an ID in the form Reckon gives its list entries ("80000009-1643949500"), by the qbXML layer's own test.
 * Every ID copied from Reckon passes; one that does not was never Reckon's, and the request could not be built with it.
 */
const isReckonId = (id: string): boolean => valueFormatProblem("IDTYPE", id) === null;
const NOT_RECKON_ID = "an ID that is not in the form Reckon gives them, so nothing was sent. Refresh the lists from Reckon and choose it again.";

// ---------------------------------------------------------------------------------------------------------------------
// Marker and memo
// ---------------------------------------------------------------------------------------------------------------------
/** Crockford base 32: no I, L, O or U, so a marker read aloud or retyped cannot be confused. */
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** Finds a marker anywhere in a piece of text (a Reckon memo, say). */
export const MARKER_PATTERN = /GTB-[0-9A-HJKMNP-TV-Z]{8}/;

function systemRandomBytes(n: number): Uint8Array {
  const c = (globalThis as { crypto?: { getRandomValues?: (a: Uint8Array) => Uint8Array } }).crypto;
  if (!c || typeof c.getRandomValues !== "function") throw new Error("No secure random number source is available to make a marker.");
  return c.getRandomValues(new Uint8Array(n));
}

/**
 * A new marker such as "GTB-7K2M9QXA": the prefix and 8 characters carrying 40 random bits. It goes into the Reckon
 * memo of one send attempt, so that after a timeout the bill can be looked for in Reckon before anything is resent.
 * Pass `randomBytes` to make it predictable in tests; by default the platform's secure random source is used.
 */
export function makeMarker(randomBytes: (n: number) => Uint8Array = systemRandomBytes): string {
  const bytes = randomBytes(5);
  if (!bytes || bytes.length < 5) throw new Error("The random source returned too few bytes to make a marker.");
  // 5 bytes are exactly 8 groups of 5 bits
  let bits = 0;
  let held = 0;
  let out = "";
  for (let i = 0; i < 5; i++) {
    held = (held << 8) | (bytes[i] & 0xff);
    bits += 8;
    while (bits >= 5) {
      out += CROCKFORD[(held >>> (bits - 5)) & 31];
      bits -= 5;
    }
    held &= (1 << bits) - 1;
  }
  return MARKER_PREFIX + out;
}

/** The marker in a piece of text, or null. */
export function findMarker(text: string | null | undefined): string | null {
  return typeof text === "string" ? (MARKER_PATTERN.exec(text)?.[0] ?? null) : null;
}

const oneLine = (s: string | null | undefined) => (typeof s === "string" ? s : "").replace(/\s+/g, " ").trim();

/** A line's description as it goes to Reckon (an item line's Desc, an account line's Memo): one line, 4095 characters at most. */
export function sentDescription(description: string | null | undefined): string {
  return oneLine(description).slice(0, MAX_MEMO);
}

/**
 * The memo for the bill in Reckon: the marker first (so it survives any shortening), then the PO number and the
 * bill's own memo when there are any, for example "GTB-7K2M9QXA | PO 4501234 | Paid by card". 4095 characters at most.
 */
export function buildMemo(bill: Pick<Bill, "po_number" | "memo">, marker: string): string {
  const po = oneLine(bill.po_number);
  const memo = oneLine(bill.memo);
  // "PO 4501234" as printed does not need a second "PO" in front
  const poPart = po ? (/^p\.?\s?o\.?(?![a-z])/i.test(po) ? po : `PO ${po}`) : "";
  return [marker, poPart, memo].filter(Boolean).join(" | ").slice(0, MAX_MEMO);
}

// ---------------------------------------------------------------------------------------------------------------------
// Bill and Bill Credit inputs
// ---------------------------------------------------------------------------------------------------------------------
interface Payable {
  requestId: string;
  vendor: Ref;
  apAccount?: Ref;
  txnDate: string;
  refNumber: string;
  memo: string;
  isTaxIncluded: boolean;
  expenseLines: ExpenseLineInput[];
  itemLines: ItemLineInput[];
}

function build(bill: BillWithLines, opts: MappingOptions): Payable {
  const { settings, refData } = opts;
  const gross = settings.amounts_mode === "gross";
  const what = bill.doc_type === "credit" ? "credit note" : "bill";

  if (!MARKER_PATTERN.test(opts.marker) || opts.marker.length !== MARKER_PREFIX.length + 8) throw new MappingError("The marker for this send is not in the expected form, so nothing was sent.");
  if (typeof opts.requestId !== "string" || !opts.requestId.trim()) throw new MappingError("The request has no ID to pair Reckon's answer with, so nothing was sent.");
  if (!REQUEST_ID.test(opts.requestId)) throw new MappingError("The ID that pairs Reckon's answer with this request holds a space or a character Reckon cannot take, so nothing was sent.");
  if (gross && opts.taxInclusiveAllowed !== true) {
    throw new MappingError(
      `Settings say to send amounts including GST, but Reckon has not confirmed that this company file takes them, so nothing was sent. Sent to a file that does not, this ${what} would land 10% too high. In Reckon, check Edit > Preferences > Tax > Company Preferences for "Allow tax inclusive (gross) prices and costs to be entered" and refresh the lists, or ask an administrator to change Settings back to amounts excluding GST.`,
    );
  }

  // supplier
  if (!bill.supplier_list_id) throw new MappingError(`This ${what} has no supplier, so it cannot be sent to Reckon.`);
  const supplier = refData.suppliers.find((s) => s.list_id === bill.supplier_list_id);
  if (!supplier) throw new MappingError(`The supplier on this ${what} is not in the supplier list copied from Reckon, so it cannot be sent.`);
  if (!supplier.is_active) throw new MappingError(`${supplier.name} is marked inactive in Reckon, so this ${what} cannot be sent.`);
  if (!isReckonId(supplier.list_id)) throw new MappingError(`The supplier on this ${what} has ${NOT_RECKON_ID}`);

  // Ref No. and date
  const ref = (bill.ref_number ?? "").trim();
  if (!ref) throw new MappingError(`This ${what} has no Ref No., so it cannot be sent to Reckon.`);
  if (ref.length > MAX_REF) throw new MappingError(`The Ref No. "${ref}" is ${ref.length} characters long and Reckon allows ${MAX_REF} at most. Shorten it before sending.`);
  if (hasControlCharacter(ref)) throw new MappingError(`The Ref No. of this ${what} contains a line break or a tab, which Reckon cannot take. Type it again on one line.`);
  const txnDate = bill.invoice_date;
  if (!isIsoDate(txnDate)) throw new MappingError(`This ${what} has no usable invoice date, so it cannot be sent to Reckon.`);

  // lines
  const lines = bill.lines.slice().sort((a, b) => a.position - b.position);
  if (lines.length === 0) throw new MappingError(`This ${what} has no lines, so it cannot be sent to Reckon.`);
  const total = bill.total_cents;
  if (!isCents(total) || total <= 0) throw new MappingError(`This ${what} has no total above zero, so it cannot be sent to Reckon.`);
  if (total > MAX_CENTS) throw new MappingError(`The total of this ${what} is more than this app can send to Reckon, so nothing was sent. Check the figure against the document.`);
  // a GST that is there but is not a whole number of cents must not pass as "no GST stated"
  if (bill.gst_cents !== null && bill.gst_cents !== undefined && !isCents(bill.gst_cents)) throw new MappingError(`The GST of this ${what} is not a whole number of cents, so nothing was sent.`);

  // the Accounts Payable account, when one is chosen in Settings
  if (settings.ap_account_list_id) {
    const ap = refData.accounts.find((a) => a.list_id === settings.ap_account_list_id);
    if (!ap || !ap.is_active) throw new MappingError("The Accounts Payable account chosen in Settings is not active in the list copied from Reckon, so nothing was sent.");
    if (!isReckonId(ap.list_id)) throw new MappingError(`The Accounts Payable account chosen in Settings has ${NOT_RECKON_ID}`);
  }

  const expenseLines: ExpenseLineInput[] = [];
  const itemLines: ItemLineInput[] = [];
  let sumEx: Cents = 0;
  let sumGst: Cents = 0;
  for (const line of lines) {
    const n = `Line ${line.position + 1}`;
    if (!isCents(line.amount_ex_cents) || !isCents(line.gst_cents)) throw new MappingError(`${n} has an amount that is not a whole number of cents, so nothing was sent.`);

    const code = findTaxCode(line.tax_code, refData.taxCodes);
    const rate = rateFor(line.tax_code, refData.taxCodes);
    if (!line.tax_code || !code) throw new MappingError(`${n} has no tax code that Reckon knows, so nothing was sent.`);
    if (rate === null) throw new MappingError(`${n} uses the tax code ${code.name}, whose rate is not known here, so nothing was sent.`);
    if (rate === 0 && line.gst_cents !== 0) throw new MappingError(`${n} has GST on a tax code that has none (${code.name}), so nothing was sent.`);
    if (code.name.length > MAX_TAX_CODE_NAME) throw new MappingError(`${n} uses the tax code ${code.name}, and Reckon takes tax code names of ${MAX_TAX_CODE_NAME} characters at most, so nothing was sent.`);

    sumEx += line.amount_ex_cents;
    sumGst += line.gst_cents;
    const amount = gross ? line.amount_ex_cents + line.gst_cents : line.amount_ex_cents;
    // GST is stated for every line that can carry it, so Reckon's own rounding never decides the total
    const tax = rate > 0 ? { taxAmount: line.gst_cents } : {};
    if (line.class_list_id) {
      const known = refData.classes.find((c) => c.list_id === line.class_list_id);
      if (!known || !known.is_active) throw new MappingError(`${n} uses a class that is not active in the list copied from Reckon, so nothing was sent.`);
      if (!isReckonId(known.list_id)) throw new MappingError(`${n} uses a class with ${NOT_RECKON_ID}`);
    }
    const cls = line.class_list_id ? { class: { listId: line.class_list_id } } : {};
    const description = sentDescription(line.description);

    if (line.target === "item") {
      if (!line.item_list_id) throw new MappingError(`${n} has no item, so nothing was sent.`);
      const item = refData.items.find((i) => i.list_id === line.item_list_id);
      if (!item || !item.is_active) throw new MappingError(`${n} uses an item that is not active in the list copied from Reckon, so nothing was sent.`);
      if (!isReckonId(item.list_id)) throw new MappingError(`${n} uses an item with ${NOT_RECKON_ID}`);
      const hasQuantity = typeof line.quantity === "number" && Number.isFinite(line.quantity) && line.quantity > 0;
      if (hasQuantity && !isSendableQuantity(line.quantity!)) throw new MappingError(`${n} ${quantityProblem(line.quantity!)} Nothing was sent.`);
      const quantity = hasQuantity ? { quantity: line.quantity! } : {};
      itemLines.push({ item: { listId: line.item_list_id }, ...(description ? { desc: description } : {}), ...quantity, amount, ...tax, ...cls, taxCode: code.name });
    } else {
      if (!line.account_list_id) throw new MappingError(`${n} has no account, so nothing was sent.`);
      const account = refData.accounts.find((a) => a.list_id === line.account_list_id);
      if (!account || !account.is_active) throw new MappingError(`${n} uses an account that is not active in the list copied from Reckon, so nothing was sent.`);
      if (!isReckonId(account.list_id)) throw new MappingError(`${n} uses an account with ${NOT_RECKON_ID}`);
      expenseLines.push({ account: { listId: line.account_list_id }, amount, ...tax, ...(description ? { memo: description } : {}), ...cls, taxCode: code.name });
    }
  }

  // the rule everything rests on: lines plus GST are the document total, and the GST is the document's GST
  if (sumEx + sumGst !== total) throw new MappingError(`The lines of this ${what} do not add up to its total, so nothing was sent. Open it, correct it and approve it again.`);
  if (isCents(bill.gst_cents) && sumGst !== bill.gst_cents) throw new MappingError(`The GST on the lines of this ${what} does not add up to the GST on the document, so nothing was sent. Open it, correct it and approve it again.`);

  // Last, everything else validation calls an error: a date no bill can carry, GST that does not fit its tax code, a
  // tax code or an Accounts Payable account Reckon would refuse, a foreign currency, a summary whose figures disagree.
  // Asking validation itself, instead of repeating its rules here, is what keeps the two from drifting apart.
  const stopped = billErrors(bill, { refData, settings })[0];
  if (stopped) throw new MappingError(`This ${what} does not pass the checks, so nothing was sent. ${stopped.message}`);

  return {
    requestId: opts.requestId,
    vendor: { listId: bill.supplier_list_id },
    ...(settings.ap_account_list_id ? { apAccount: { listId: settings.ap_account_list_id } } : {}),
    txnDate,
    refNumber: ref,
    memo: buildMemo(bill, opts.marker),
    isTaxIncluded: gross,
    expenseLines,
    itemLines,
  };
}

/**
 * A bill as the qbXML layer wants it. Net mode sends each line excluding GST; gross mode sends each line including
 * GST with `isTaxIncluded` true. Either way the GST of every line whose tax code has a rate is stated explicitly.
 * Throws MappingError for a credit note (use toVendorCreditAddInput) or a bill that is not fit to send.
 */
export function toBillAddInput(bill: BillWithLines, opts: MappingOptions): BillAddInput {
  if (bill.doc_type !== "bill") throw new MappingError("This is a credit note, and it has to be sent to Reckon as a Bill Credit, not as a bill.");
  const p = build(bill, opts);
  let due: { dueDate?: string } = {};
  if (bill.due_date) {
    if (!isIsoDate(bill.due_date)) throw new MappingError("The due date on this bill is not a usable date, so nothing was sent.");
    if (bill.due_date < p.txnDate) throw new MappingError("The due date on this bill is before its invoice date, so nothing was sent.");
    due = { dueDate: bill.due_date };
  }
  const { requestId, vendor, apAccount, txnDate, refNumber, memo, isTaxIncluded, expenseLines, itemLines } = p;
  return { requestId, vendor, ...(apAccount ? { apAccount } : {}), txnDate, ...due, refNumber, memo, isTaxIncluded, expenseLines, itemLines };
}

/** A credit note as the qbXML layer wants it (a "Bill Credit" in Reckon). Same lines as a bill; there is no due date. */
export function toVendorCreditAddInput(bill: BillWithLines, opts: MappingOptions): VendorCreditAddInput {
  if (bill.doc_type !== "credit") throw new MappingError("This is a bill, and it has to be sent to Reckon as a bill, not as a Bill Credit.");
  const { requestId, vendor, apAccount, txnDate, refNumber, memo, isTaxIncluded, expenseLines, itemLines } = build(bill, opts);
  return { requestId, vendor, ...(apAccount ? { apAccount } : {}), txnDate, refNumber, memo, isTaxIncluded, expenseLines, itemLines };
}

/** The total a set of mapped lines comes to, the way Reckon will add them up. It should always equal the bill's total. */
export function mappedTotal(input: Pick<BillAddInput, "isTaxIncluded" | "expenseLines" | "itemLines">): Cents {
  const all: Array<{ amount: Cents; taxAmount?: Cents }> = [...input.expenseLines, ...input.itemLines];
  const amounts = all.reduce((a, l) => a + l.amount, 0);
  // gross amounts already contain their GST; net amounts have it added on top
  return input.isTaxIncluded ? amounts : amounts + all.reduce((a, l) => a + (l.taxAmount ?? 0), 0);
}
