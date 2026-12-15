/**
 * The checks a bill has to pass before a person may approve it for Reckon.
 *
 * Errors block approval outright: something is missing, wrong, or does not add up. Warnings are things a careful
 * bookkeeper would stop and look at (a possible duplicate, changed bank details, an ABN that does not match); each one
 * has to be ticked off by the reviewer before the bill can go. Every message is written for the person at the desk.
 *
 * The rule that matters most: the lines, with their GST, must add up to the document's total to the cent.
 *
 * The errors need nothing but the bill and the lists copied from Reckon, and are also available on their own
 * (billErrors), so that the mapping to Reckon can refuse exactly what is refused here.
 */
import { formatAbn, isValidAbn, normaliseAbn } from "@/lib/abn";
import { daysBetween, formatAuDate, isIsoDate } from "@/lib/dates";
import { formatMoney, isCents } from "@/lib/money";
import { formatQuantity } from "@/lib/reckon/qbxml";
import { sameBusinessName } from "@/lib/text";
import type { AppSettings, Bill, BillLine, BillWithLines, Issue, RefData, SupplierLineRule, SupplierSettings } from "@/lib/types";
import { readsAsEarlierBalance } from "./balances";
import { earlierBalancesRead, figuresRead, gstFreeLinesOnDocument, gstFreeOnDocument, readingBearsOut, readingMismatch, rememberedLine, type FiguresRead, type ReadingMismatch } from "./derive";
import { findTaxCode, gstAtRate, isWorkableCents, MAX_CENTS, rateFor, splitInclusive } from "./gst";
import { checkItems } from "./inReckon";
import { DUPLICATE_IN_APP, inAppDuplicateKey, tickKey, warningKey } from "./ticks";

/** What the errors are worked out from: the bill itself, the lists copied from Reckon and the settings. */
export interface BillCheckContext {
  refData: RefData; // must include inactive entries, so "inactive" can be told apart from "unknown"
  settings: AppSettings;
}

export interface ValidateContext extends BillCheckContext {
  supplierSettings: SupplierSettings | null; // for the bill's supplier
  /**
   * Other bills in the app from the same supplier that might be this document entered before. Bills with the same
   * Ref No. are the least to pass in. Passing every bill of the supplier that has not been discarded also lets the
   * looser matches be noticed: the same invoice number with its Ref No. shortened or punctuated differently.
   */
  duplicates: Bill[];
  today: string; // yyyy-mm-dd, Melbourne
  businessName?: string; // who documents should be addressed to
  /**
   * The supplier's remembered lines (lib/bills/learn): how each kind of line was coded on bills a person approved.
   * A GST-free line one of them codes GST-free is a person's coding, not only the sums' (see gstFreeLinesNotMarked).
   * Left out, no line counts as coded that way.
   */
  rules?: readonly SupplierLineRule[];
  /**
   * What is known of the supplier's bills among `duplicates` that went into Reckon for a total other than their own
   * (lib/bills/duplicates reckonLandings): when staff last looked at the supplier in Reckon (see landedDifferently).
   * Left out, every such bill whose note is still open counts.
   */
  landings?: ReckonLandings;
}

/** See ValidateContext.landings. */
export interface ReckonLandings {
  /**
   * When a person marked each of those bills "Checked in Reckon" on the note that Reckon had worked the GST out
   * itself, by bill id (an ISO time), for the notes that did not put the difference down to the bill's accounts
   * (inReckon totalsNoteIn "totals"). Such a bill, and any of the supplier's bills sent before it was checked, no
   * longer count: staff have looked at the supplier in Reckon since.
   */
  checkedAt: ReadonlyMap<string, string>;
}

/** Reckon's limit for a bill's Ref No. (qbXML RefNumber). */
export const MAX_REF_LENGTH = 20;
/** An invoice older than this gets a second look. */
export const OLD_INVOICE_DAYS = 180;

/** True for text holding a line break, a tab or another control character: Reckon's one-line fields cannot carry them. */
export function hasControlCharacter(text: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(text);
}

/**
 * True when a quantity can go to Reckon as it stands: a plain number with five decimal places at most. Float noise is
 * forgiven (0.1 + 0.2 is 0.3); a real sixth decimal is not, because sending it would mean rounding somebody's figure.
 * The test is the qbXML layer's own rule for writing a quantity, not a copy of it, so the two cannot drift apart.
 */
export function isSendableQuantity(quantity: number): boolean {
  return formatQuantity(quantity) !== null;
}

/** A quantity this large is not a quantity of anything; past it the trouble is the size of the figure, not its decimals. */
const HUGE_QUANTITY = 1_000_000_000;

// ---------------------------------------------------------------------------------------------------------------------
// Currency
// ---------------------------------------------------------------------------------------------------------------------
/** Every other currency code in ISO 4217, plus the common unofficial ones. Used only when the label is a bare code. */
const FOREIGN_CODES = new Set(
  (
    "AED AFN ALL AMD ANG AOA ARS AWG AZN BAM BBD BDT BGN BHD BIF BMD BND BOB BRL BSD BTN BWP BYN BZD CAD CDF CHF CLP CNH CNY COP CRC CUP CVE CZK " +
    "DJF DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP GEL GHS GIP GMD GNF GTQ GYD HKD HNL HTG HUF IDR ILS INR IQD IRR ISK JMD JOD JPY KES KGS KHR KMF " +
    "KPW KRW KWD KYD KZT LAK LBP LKR LRD LSL LYD MAD MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MYR MZN NAD NGN NIO NOK NPR NZD OMR PAB PEN PGK " +
    "PHP PKR PLN PYG QAR RMB RON RSD RUB RWF SAR SBD SCR SDG SEK SGD SHP SLE SLL SOS SRD SSP STN SVC SYP SZL THB TJS TMT TND TOP TRY TTD TWD TZS " +
    "UAH UGX USD UYU UZS VES VND VUV WST XAF XCD XCG XOF XPF YER ZAR ZMW ZWG ZWL"
  ).split(" "),
);
/** The currencies a supplier to an Australian business might plausibly bill in, as they turn up inside a longer label. */
const FOREIGN_MARK = /(^|[^A-Z])(USD|NZD|EUR|GBP|JPY|CNY|RMB|CAD|SGD|HKD|CHF|INR)([^A-Z]|$)|(^|[^A-Z])(US ?|NZ ?|CA ?|HK ?|C|S)\$|[€£¥]|US DOLLAR|NEW ZEALAND|CANADIAN|EURO|POUND|STERLING|YEN|YUAN/;
const AUD_MARK = /(^|[^A-Z])(AUD|AU ?\$|A\$)([^A-Z]|$)|AUSTRALIAN DOLLAR/;
/** Labels that can only mean Australian dollars on a document sent to an Australian business. */
const AUD_BARE = new Set(["$", "AU", "AUS", "AUST", "AUSTRALIA", "AUSTRALIAN"]);

/**
 * What the reader's currency label says. The reader is asked for an ISO code but does not always give one ("AUD$",
 * "Australian Dollars (AUD)"), and the label sits on the stored reading where nobody can correct it. So only a label
 * that plainly names another currency is refused outright; one that cannot be told either way is put to the reviewer.
 */
function currencyOf(label: string): "aud" | "foreign" | "unclear" {
  const upper = label.toUpperCase().replace(/\s+/g, " ").trim();
  const australian = AUD_BARE.has(upper) || AUD_MARK.test(upper);
  const letters = upper.replace(/[^A-Z]/g, "");
  const foreign = (letters.length === 3 && letters !== "AUD" && FOREIGN_CODES.has(letters) && !australian) || FOREIGN_MARK.test(upper);
  if (australian && !foreign) return "aud";
  if (foreign && !australian) return "foreign";
  return "unclear";
}

// ---------------------------------------------------------------------------------------------------------------------
// The same document entered before
// ---------------------------------------------------------------------------------------------------------------------
/** A reference with everything but its letters and digits taken out: "INV 1001", "inv-1001" and "INV/1001" are one number. */
const refKey = (s: string | null | undefined): string => (typeof s === "string" ? s.toLowerCase().replace(/[^a-z0-9]/g, "") : "");
/** A shortened number has to keep at least this much of the original to be recognised by its ending. */
const MIN_SUFFIX = 6;

interface Numbered {
  ref: string; // the Ref No. as a key
  invoice: string; // the printed invoice number as a key
}
const numbered = (b: Pick<Bill, "ref_number" | "invoice_number">): Numbered => ({ ref: refKey(b.ref_number), invoice: refKey(b.invoice_number) });
/** The Ref No. is not the printed invoice number: a person has shortened or retyped it. */
const reworked = (n: Numbered) => !!n.ref && !!n.invoice && n.ref !== n.invoice;
const endsWith = (long: string, short: string) => short.length >= MIN_SUFFIX && long.length > short.length && long.endsWith(short);

/**
 * True when two bills of one supplier look like the same document although their Ref Nos. are not written the same:
 * the numbers match once spaces and punctuation are ignored, the printed invoice numbers match, one's Ref No. is the
 * other's invoice number, or (when a Ref No. has been shortened by hand, as over-long ones must be) one number is the
 * tail of the other.
 */
function looksLikeSameDocument(a: Numbered, b: Numbered): boolean {
  if (a.ref && a.ref === b.ref) return true;
  if (a.invoice && a.invoice === b.invoice) return true;
  if ((a.ref && a.ref === b.invoice) || (b.ref && b.ref === a.invoice)) return true;
  if (reworked(a) || reworked(b)) {
    for (const x of [a.ref, a.invoice]) {
      for (const y of [b.ref, b.invoice]) {
        if (x && y && (endsWith(x, y) || endsWith(y, x))) return true;
      }
    }
  }
  return false;
}

/**
 * Which of `others` look like this bill entered before: bills of the same supplier, not discarded, with the same
 * Ref No. (`exact`), or with the same number written differently (`alike`: see looksLikeSameDocument). This is the
 * one rule behind the duplicate_in_app warning; the screens that list "other documents like this one" ask it too,
 * so the list and the warning never disagree. `others` can be every recent bill of the supplier.
 */
export function likelyDuplicates(bill: Pick<Bill, "id" | "supplier_list_id" | "ref_number" | "invoice_number">, others: readonly Bill[]): { exact: Bill[]; alike: Bill[] } {
  const mine = numbered(bill);
  if (!bill.supplier_list_id || !(mine.ref || mine.invoice)) return { exact: [], alike: [] };
  const ref = (bill.ref_number ?? "").trim().toLowerCase();
  const sameSupplier = others.filter((d) => d.id !== bill.id && d.status !== "discarded" && d.supplier_list_id === bill.supplier_list_id);
  const exact = ref ? sameSupplier.filter((d) => (d.ref_number ?? "").trim().toLowerCase() === ref) : [];
  const alike = sameSupplier.filter((d) => !exact.includes(d) && looksLikeSameDocument(mine, numbered(d)));
  return { exact, alike };
}

const error = (code: string, message: string, extra: Pick<Issue, "line" | "field"> = {}): Issue => ({ code, level: "error", message, ...extra });
const warning = (code: string, message: string, extra: Pick<Issue, "line" | "field"> = {}): Issue => ({ code, level: "warning", message, ...extra });

const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
/** The stored reading, as far as it can be trusted to be an object. */
const reading = (bill: Bill): Record<string, unknown> => (bill.extraction && typeof bill.extraction === "object" ? (bill.extraction as Record<string, unknown>) : {});
const bsb = (digits: string) => (digits.length === 6 ? `${digits.slice(0, 3)}-${digits.slice(3)}` : digits);
const sameAccountNumber = (a: string, b: string) => a.replace(/^0+/, "") === b.replace(/^0+/, "");

function lineLabel(line: BillLine): string {
  const d = (typeof line.description === "string" ? line.description : "").replace(/\s+/g, " ").trim();
  const short = d.length > 40 ? `${d.slice(0, 37)}...` : d;
  return short ? `Line ${line.position + 1} (${short})` : `Line ${line.position + 1}`;
}

/** Why a quantity cannot go to Reckon, as the rest of a sentence that starts with the line ("Line 2 ..."). */
export function quantityProblem(quantity: number): string {
  if (Math.abs(quantity) >= HUGE_QUANTITY) return `has a quantity of ${String(quantity)}, which is too large to be right and more than Reckon can take. Enter the quantity again, or clear it.`;
  return `has a quantity of ${String(quantity)}, and Reckon takes five decimal places at most. Round the quantity, or clear it.`;
}

function describeOther(b: Bill): string {
  const when = (iso: string | null) => (iso && isIsoDate(iso.slice(0, 10)) ? ` on ${formatAuDate(iso.slice(0, 10))}` : "");
  switch (b.status) {
    case "posted":
      return `already in Reckon, sent${when(b.posted_at)}`;
    case "approved":
      return "approved and waiting to be sent to Reckon";
    case "posting":
      return "being sent to Reckon now";
    case "post_unknown":
      return "sent to Reckon, with the result still being confirmed";
    case "post_failed":
      return "waiting to be fixed after Reckon refused it";
    default:
      return "waiting to be checked";
  }
}

function inspect(bill: BillWithLines, ctx: ValidateContext): { errors: Issue[]; warnings: Issue[] } {
  const errors: Issue[] = [];
  const warnings: Issue[] = [];
  const { refData, settings } = ctx;
  const summary = bill.line_mode === "summary";
  const read = reading(bill);
  const lines = bill.lines.slice().sort((a, b) => a.position - b.position);
  const isBill = bill.doc_type !== "credit";
  const docWord = isBill ? "bill" : "credit note";

  // --- supplier ---------------------------------------------------------------------------------------------------
  const supplier = bill.supplier_list_id ? (refData.suppliers.find((s) => s.list_id === bill.supplier_list_id) ?? null) : null;
  if (!bill.supplier_list_id) {
    errors.push(error("supplier_missing", "Choose the supplier this document is from.", { field: "supplier_list_id" }));
  } else if (!supplier) {
    errors.push(
      error("supplier_unknown", "The supplier chosen is not in the supplier list copied from Reckon. Choose the supplier again, or refresh the lists from Reckon.", {
        field: "supplier_list_id",
      }),
    );
  } else if (!supplier.is_active) {
    errors.push(
      error("supplier_inactive", `${supplier.name} is marked inactive in Reckon. Make the supplier active in Reckon and refresh the lists, or choose a different supplier.`, {
        field: "supplier_list_id",
      }),
    );
  }

  // --- Ref No. ----------------------------------------------------------------------------------------------------
  const ref = text(bill.ref_number);
  if (!ref) {
    errors.push(error("ref_missing", "Enter the Ref No. (the supplier's invoice number). It is how a bill entered twice gets noticed.", { field: "ref_number" }));
  } else if (ref.length > MAX_REF_LENGTH) {
    errors.push(
      error(
        "ref_too_long",
        `The Ref No. "${ref}" is ${ref.length} characters long and Reckon allows ${MAX_REF_LENGTH} at most. Shorten it, for example by dropping a prefix and keeping the last digits. The full invoice number stays on record here.`,
        { field: "ref_number" },
      ),
    );
  } else if (hasControlCharacter(ref)) {
    errors.push(error("ref_invalid", "The Ref No. contains a line break or a tab, which Reckon cannot take. Type it again on one line.", { field: "ref_number" }));
  }

  // --- dates ------------------------------------------------------------------------------------------------------
  const invoiceDate = text(bill.invoice_date);
  const dateOk = isIsoDate(invoiceDate) && invoiceDate >= "2000-01-01" && invoiceDate <= "2099-12-31";
  if (!invoiceDate) {
    errors.push(error("invoice_date_missing", "Enter the invoice date.", { field: "invoice_date" }));
  } else if (!dateOk) {
    errors.push(error("invoice_date_invalid", `The invoice date "${invoiceDate}" is not a date a bill can carry. Enter it again.`, { field: "invoice_date" }));
  } else if (isIsoDate(ctx.today)) {
    const age = daysBetween(invoiceDate, ctx.today);
    if (age < 0) {
      warnings.push(warning("invoice_date_future", `The invoice date (${formatAuDate(invoiceDate)}) is in the future. Check the date against the document.`, { field: "invoice_date" }));
    } else if (age > OLD_INVOICE_DAYS) {
      warnings.push(
        warning(
          "invoice_date_old",
          `The invoice date (${formatAuDate(invoiceDate)}) is ${age} days ago, more than ${OLD_INVOICE_DAYS} days. Check the year, and that this document has not been entered before.`,
          { field: "invoice_date" },
        ),
      );
    }
  }
  // a credit note has no due date in Reckon, so its due date is not sent and not checked
  const dueDate = text(bill.due_date);
  if (isBill && dueDate) {
    if (!isIsoDate(dueDate) || dueDate < "2000-01-01" || dueDate > "2099-12-31") {
      errors.push(error("due_date_invalid", `The due date "${dueDate}" is not a date a bill can carry. Enter it again, or clear it.`, { field: "due_date" }));
    } else if (dateOk && dueDate < invoiceDate!) {
      errors.push(
        error("due_before_invoice", `The due date (${formatAuDate(dueDate)}) is before the invoice date (${formatAuDate(invoiceDate!)}). Check both dates.`, {
          field: "due_date",
        }),
      );
    }
  }

  // --- totals -----------------------------------------------------------------------------------------------------
  const total = bill.total_cents;
  if (total === null || total === undefined) {
    errors.push(error("total_missing", "Enter the total of the document, including GST.", { field: "total_cents" }));
  } else if (!isCents(total) || total <= 0) {
    errors.push(
      error(
        "total_not_positive",
        `The total has to be more than zero, and this one is ${formatMoney(total) || "not an amount"}. A credit note is entered as a positive amount, with the type set to credit note.`,
        { field: "total_cents" },
      ),
    );
  }
  if (isCents(total) && total > MAX_CENTS) {
    errors.push(error("total_too_large", `The total, ${formatMoney(total)}, is more than this app can send to Reckon. Check the figure against the document.`, { field: "total_cents" }));
  }
  const totalOk = isCents(total) && total > 0;
  // What the reader itself found on the document. A figure it did not find is never taken for one it read.
  const onDocument = documentFigures(bill);
  if (totalOk && onDocument && onDocument.totalCents === null && onDocument.subtotalCents !== null && onDocument.gstCents !== null && onDocument.subtotalCents + onDocument.gstCents === total) {
    // The one figure the app works out for itself (see readHeader in derive): it has to be confirmed by a person.
    warnings.push(
      warning(
        "total_not_read",
        `The reader did not find a total on this document. The total here, ${formatMoney(total)}, is the subtotal (${formatMoney(onDocument.subtotalCents)}) plus the GST (${formatMoney(onDocument.gstCents)}), added up by this app. Check the document: if it shows a different total, enter that one. Tick this once the total here is the one on the document.`,
        { field: "total_cents" },
      ),
    );
  }
  // A GST or subtotal that is there but is not a whole number of cents is an error in its own right. Treating it as
  // "not stated" would quietly switch off the checks that depend on it.
  const given = (v: unknown) => v !== null && v !== undefined;
  if (given(bill.gst_cents) && !isCents(bill.gst_cents)) {
    errors.push(error("gst_invalid", "The GST of this document is not a whole number of cents. Enter the GST again, or clear it if the document does not state its GST.", { field: "gst_cents" }));
  }
  if (given(bill.subtotal_cents) && !isCents(bill.subtotal_cents)) {
    errors.push(error("subtotal_invalid", "The subtotal of this document is not a whole number of cents. Enter the subtotal again, or clear it.", { field: "subtotal_cents" }));
  }
  const statedGst = isCents(bill.gst_cents) ? bill.gst_cents : null;
  const statedSubtotal = isCents(bill.subtotal_cents) ? bill.subtotal_cents : null;
  if (totalOk && statedGst !== null && statedSubtotal !== null && statedSubtotal + statedGst !== total) {
    const sums = `The subtotal (${formatMoney(statedSubtotal)}) plus the GST (${formatMoney(statedGst)}) comes to ${formatMoney(statedSubtotal + statedGst)}, but the total is ${formatMoney(total)}.`;
    if (!summary) {
      // entered line by line: the lines are held against the total and the GST below, so the subtotal is only a cross-check
      warnings.push(warning("totals_inconsistent", `${sums} Check the three figures against the document.`, { field: "total_cents" }));
    } else if (linesBearOut(bill, total, statedGst, ctx)) {
      // A summary, but the invoice lines the reader saw add up to this total and this GST. They vouch for the two
      // figures the bill is built from, which leaves the subtotal as the odd one out: usually freight or a levy added
      // after it. That is for the reviewer to look at, not a reason to stop the bill.
      warnings.push(
        warning(
          "totals_inconsistent",
          `${sums} The lines read from the document do add up to the total and the GST, so it is most likely the subtotal that leaves something out (freight or a levy, say). Check the three figures against the document.`,
          { field: "total_cents" },
        ),
      );
    } else {
      // A summary bill's lines are built from the total and the GST, so they add up whatever those figures are. With
      // no invoice lines behind them, the subtotal is the one independent figure left to hold them against, and a
      // disagreement cannot be waved through.
      errors.push(
        error(
          "totals_inconsistent",
          `${sums} This ${docWord} is a summary built from the total and the GST alone, so the three figures have to agree before it can go. Correct whichever is wrong against the document. If the document's subtotal leaves something out (freight or a levy, say), change the subtotal to the total less the GST.`,
          { field: "total_cents" },
        ),
      );
    }
  }

  // --- the amount due, when the document prints one that is not its total ------------------------------------------
  // The reader gives it only then. Either the difference is real (an earlier balance, a part payment, a credit taken
  // off) or one of the two figures was misread, or read into the wrong box. Whichever it is, a person looks.
  if (totalOk && onDocument && onDocument.amountDueCents !== null && onDocument.amountDueCents !== total) {
    const due = onDocument.amountDueCents;
    const full = `This ${docWord} goes into Reckon for the full ${formatMoney(total)}.`;
    let said: string;
    if (!isBill) {
      // A credit note is money owed to the business, not by it: there is nothing on it to pay.
      said =
        due === 0
          ? `The document shows nothing to pay ($0.00), which is usual on a credit note: the supplier owes the credit, not the other way round. ${full}`
          : `The document shows ${formatMoney(due)} where a total to pay or to credit would be, which is ${due > total ? "more" : "less"} than the total of this credit note (${formatMoney(total)}). Part of the credit already used, or a balance from an earlier statement, would explain that. So would a total that was misread. ${full}`;
    } else if (due === 0) {
      said = `The document shows nothing left to pay ($0.00): it may already be paid, by card or direct debit, say. ${full} If it has been paid, enter the payment against it in Reckon as usual, and do not pay it again.`;
    } else {
      const why =
        due > total
          ? `An earlier balance added on would explain that, and it is not part of this ${docWord}. So would a total that was misread.`
          : `A deposit, a part payment or a credit already taken off would explain that. So would a total that was misread. ${full}`;
      said = `The amount due on the document was read as ${formatMoney(due)}, which is ${due > total ? "more" : "less"} than the total here (${formatMoney(total)}). ${why}`;
    }
    warnings.push(warning("amount_due_differs", `${said} Check the total against the document, then tick this.`, { field: "total_cents" }));
  }

  // --- currency ---------------------------------------------------------------------------------------------------
  const currency = text(read.currency);
  const currencyIs = currency ? currencyOf(currency) : "aud"; // nothing stated: Australian dollars, as the reader is told to assume
  if (currency && currencyIs === "foreign") {
    errors.push(
      error("currency_not_aud", `This document is in ${currency.toUpperCase()}, not Australian dollars. Reckon Accounts Hosted cannot take a foreign-currency bill from this app, so enter it in Reckon by hand.`),
    );
  } else if (currency && currencyIs === "unclear") {
    warnings.push(
      warning(
        "currency_unclear",
        `The reader gave this document's currency as "${currency}", which cannot be told for certain to be Australian dollars. Check the currency on the document. If it is in another currency, do not approve it: enter it in Reckon by hand.`,
      ),
    );
  }

  // --- Accounts Payable account (a setting, but a wrong one makes Reckon refuse every bill) -------------------------
  if (settings.ap_account_list_id) {
    const ap = refData.accounts.find((a) => a.list_id === settings.ap_account_list_id);
    if (!ap) {
      errors.push(
        error("ap_account_unknown", "The Accounts Payable account chosen in Settings is not in the account list copied from Reckon. Ask an administrator to choose it again in Settings."),
      );
    } else if (!ap.is_active) {
      errors.push(
        error("ap_account_inactive", `The Accounts Payable account chosen in Settings (${ap.full_name}) is marked inactive in Reckon. Ask an administrator to choose another in Settings.`),
      );
    } else if (ap.account_type.replace(/\s+/g, "").toLowerCase() !== "accountspayable") {
      errors.push(
        error(
          "ap_account_wrong_type",
          `The account chosen in Settings for Accounts Payable (${ap.full_name}) is not an Accounts Payable account in Reckon. Ask an administrator to choose the right one in Settings.`,
        ),
      );
    }
  }

  // --- lines ------------------------------------------------------------------------------------------------------
  let amountsOk = true;
  const recalculated = recalculatedBy(lines, ctx, landedDifferently(bill, ctx));
  if (lines.length === 0) {
    errors.push(error("no_lines", `This ${docWord} has no lines. Add at least one line.`));
  }
  for (const line of lines) {
    const label = lineLabel(line);
    const at = { line: line.position };

    if (!isCents(line.amount_ex_cents) || !isCents(line.gst_cents)) {
      amountsOk = false;
      errors.push(error("line_amount_invalid", `${label} has an amount that is not a whole number of cents. Enter the amount again.`, at));
      continue;
    }
    if (!isWorkableCents(line.amount_ex_cents) || !isWorkableCents(line.gst_cents)) {
      amountsOk = false;
      errors.push(error("line_amount_invalid", `${label} has an amount that is too large to be right. Enter the amount again.`, at));
      continue;
    }

    // what the line is coded to
    if (line.target === "item") {
      const item = line.item_list_id ? refData.items.find((i) => i.list_id === line.item_list_id) : undefined;
      if (!line.item_list_id) errors.push(error("line_no_item", `${label} has no item. Choose the item it belongs to.`, at));
      else if (!item) errors.push(error("line_item_unknown", `${label} points to an item that is not in the item list copied from Reckon. Choose the item again.`, at));
      else if (!item.is_active) errors.push(error("line_item_inactive", `${label} uses the item ${item.full_name}, which is marked inactive in Reckon. Choose a different item.`, at));
      // the quantity of an item line goes to Reckon, which takes five decimal places at most
      if (typeof line.quantity === "number" && Number.isFinite(line.quantity) && line.quantity > 0 && !isSendableQuantity(line.quantity)) {
        errors.push(error("line_quantity_invalid", `${label} ${quantityProblem(line.quantity)}`, at));
      }
    } else {
      const account = line.account_list_id ? refData.accounts.find((a) => a.list_id === line.account_list_id) : undefined;
      if (!line.account_list_id) errors.push(error("line_no_account", `${label} has no account. Choose the account it belongs to.`, at));
      else if (!account) errors.push(error("line_account_unknown", `${label} points to an account that is not in the account list copied from Reckon. Choose the account again.`, at));
      else if (!account.is_active) errors.push(error("line_account_inactive", `${label} uses the account ${account.full_name}, which is marked inactive in Reckon. Choose a different account.`, at));
    }
    if (line.class_list_id) {
      const cls = refData.classes.find((c) => c.list_id === line.class_list_id);
      if (!cls) errors.push(error("line_class_unknown", `${label} points to a class that is not in the class list copied from Reckon. Choose the class again, or clear it.`, at));
      else if (!cls.is_active) errors.push(error("line_class_inactive", `${label} uses the class ${cls.full_name}, which is marked inactive in Reckon. Choose a different class, or clear it.`, at));
    }

    // tax
    const code = findTaxCode(line.tax_code, refData.taxCodes);
    const rate = rateFor(line.tax_code, refData.taxCodes);
    if (!text(line.tax_code)) {
      // on a summary with no GST entered, the quickest way out is the GST box: the line is then worked out to match it
      const hint = summary && statedGst === null ? " If the document shows a GST amount, type it into the GST box above and the line is worked out to match." : "";
      errors.push(error("line_no_tax_code", `${label} has no tax code. Choose whether it has GST or is GST-free.${hint}`, at));
    } else if (!code) {
      errors.push(error("line_tax_code_unknown", `${label} uses the tax code ${line.tax_code}, which is not in the tax code list copied from Reckon. Choose a different tax code.`, at));
    } else if (!code.is_active) {
      errors.push(error("line_tax_code_inactive", `${label} uses the tax code ${code.name}, which is marked inactive in Reckon. Choose a different tax code.`, at));
    } else if (rate === null) {
      errors.push(
        error("line_tax_rate_unknown", `${label} uses the tax code ${code.name}, and Reckon has not given this app a rate for it, so the GST cannot be checked. Choose a different tax code.`, at),
      );
    } else if (rate === 0) {
      if (line.gst_cents !== 0) {
        errors.push(
          error("line_gst_on_zero_rate", `${label} has GST of ${formatMoney(line.gst_cents)} but its tax code, ${code.name}, has no GST. Change the tax code or set the GST to zero.`, at),
        );
      }
    } else {
      const expected = gstAtRate(line.amount_ex_cents, rate);
      const off = Math.abs(line.gst_cents - expected);
      // a couple of cents is rounding; on a large line so is up to 1% of the GST (many small lines rolled into one)
      if (off > 2 && off * 100 > Math.abs(expected)) {
        // a summary line rolls every invoice line into one, so GST the supplier rounded line by line can drift from the rate
        const hint = summary ? " If the document has many small lines with GST rounded on each one, switch this bill from summary to every line." : "";
        errors.push(
          error(
            "line_gst_mismatch",
            `${label} has GST of ${formatMoney(line.gst_cents)}, but ${rate}% of ${formatMoney(line.amount_ex_cents)} is ${formatMoney(expected)}. Check the amount, the GST and the tax code.${hint}`,
            at,
          ),
        );
      } else {
        // Reckon's own known issue: where the account or the supplier carries a tax code of its own, Reckon works the
        // GST out itself and ignores the amount sent, so the bill can land with a different total (see recalculatedBy).
        const own = recalculated.lines.get(line);
        if (own) {
          const billGst = lines.reduce((a, l) => a + l.gst_cents, 0);
          const billTotal = lines.reduce((a, l) => a + l.amount_ex_cents, 0) + billGst;
          const landsGst = billGst + recalculated.shift;
          const landsTotal = settings.amounts_mode === "gross" ? billTotal : billTotal + recalculated.shift;
          // (a line is only at risk through its account, or through this supplier's own record: see recalculatedBy)
          const earlier = own.landed;
          const why =
            own.account || !earlier
              ? `Reckon ignores the GST it is given when the account has a default tax code, as ${own.account?.full_name ?? "this one"} does.`
              : `Reckon is set to use supplier tax codes, and for a supplier that has a tax code of its own it ignores the GST it is given and works it out itself. That looks to be happening with this supplier: an earlier ${earlier.doc_type === "credit" ? "credit note" : "bill"} from them${text(earlier.ref_number) ? ` (Ref No. ${text(earlier.ref_number)})` : ""} went into Reckon with a total of ${formatMoney(earlier.reckon_total_cents ?? 0)}, not the ${formatMoney(earlier.total_cents ?? 0)} sent.`;
          const lands =
            landsTotal !== billTotal
              ? `If it does that here, this ${docWord} will land in Reckon with a total of ${formatMoney(landsTotal)} and GST of ${formatMoney(landsGst)}, not the ${formatMoney(billTotal)} and ${formatMoney(billGst)} shown here.`
              : landsGst !== billGst
                ? `If it does that here, this ${docWord} will land in Reckon with GST of ${formatMoney(landsGst)}, not the ${formatMoney(billGst)} shown here. The total stays ${formatMoney(billTotal)}.`
                : `If it does that here, this line will land in Reckon with GST of ${formatMoney(own.gst)}. The ${docWord}'s total (${formatMoney(billTotal)}) and GST (${formatMoney(billGst)}) stay the same.`;
          const stop = own.account
            ? "To stop this, remove the default tax code from that account in Reckon, then refresh the lists in Settings."
            : "If the supplier has a tax code of its own in Reckon, that is the likely cause: whoever looks after Reckon can check the supplier there.";
          warnings.push(
            warning(
              "gst_override_may_be_ignored",
              `${label}: the GST here is ${formatMoney(line.gst_cents)}, but Reckon's own sum for this line is ${formatMoney(own.gst)}. ${why} ${lands} ${stop} Or tick this to send it as it is: the app compares the total Reckon comes back with, and will ask you to check the ${docWord} in Reckon if it is different.`,
              at,
            ),
          );
        }
      }
    }

    if (line.amount_ex_cents === 0) {
      warnings.push(warning("line_zero_amount", `${label} has an amount of zero. Remove it if it is not needed.`, at));
    }
  }

  // --- the lines against the totals ---------------------------------------------------------------------------------
  if (lines.length > 0 && amountsOk) {
    const linesGst = lines.reduce((a, l) => a + l.gst_cents, 0);
    const linesTotal = lines.reduce((a, l) => a + l.amount_ex_cents, 0) + linesGst;
    if (totalOk && linesTotal !== total) {
      errors.push(
        error(
          "total_mismatch",
          `The lines add up to ${formatMoney(linesTotal)} including GST, but the total is ${formatMoney(total)}: a difference of ${formatMoney(Math.abs(linesTotal - total))}. Correct the lines or the total so that they agree.`,
          { field: "total_cents" },
        ),
      );
    }
    if (statedGst !== null && linesGst !== statedGst) {
      errors.push(
        error(
          "gst_mismatch",
          `The GST on the lines adds up to ${formatMoney(linesGst)}, but the GST on the document is ${formatMoney(statedGst)}: a difference of ${formatMoney(Math.abs(linesGst - statedGst))}. Correct the lines or the GST so that they agree.`,
          { field: "gst_cents" },
        ),
      );
    }

    // --- a summary bill against the lines the reader saw ---------------------------------------------------------------
    // The two checks above cannot fail on a summary bill by themselves: its lines are made from the total and the GST.
    // The invoice lines kept on the reading are the only independent evidence, so they are held against the figures here.
    // With the GST box empty, the GST the lines claim stands in for it only when the document's own subtotal and total
    // are that GST apart: the document then vouches for the total, lines read that come to the subtotal bear it out,
    // and the GST itself is put to the reviewer on its own (gst_not_on_document). A GST that only a tax code stands
    // behind never vouches for a total.
    if (summary && totalOk) {
      const vouched = statedGst === null && linesGst !== 0 && onDocument !== null && onDocument.subtotalCents !== null && onDocument.subtotalCents + linesGst === total;
      const claimed = vouched ? linesGst : statedGst;
      const off = readingAgainst(bill, total, claimed, ctx);
      if (off) warnings.push(readingWarning(off, total, claimed, docWord, linesGst));
    }

    // --- the GST-free part of a summary bill --------------------------------------------------------------------------
    // A summary is split by its GST: whatever the GST does not cover lands on a GST-free line. A balance brought forward
    // or a misread figure lands there just the same, so unless the document itself marks that much as GST-free the
    // reviewer is told the amount and has to look.
    const rateOf = (l: BillLine) => rateFor(l.tax_code, refData.taxCodes);
    const taxableEx = lines.reduce((a, l) => a + ((rateOf(l) ?? 0) > 0 ? l.amount_ex_cents : 0), 0);
    // A row of the reading that reads as money carried over from another invoice (lib/bills/balances), where the
    // reading's lines bear the total out, is inside this bill's total: that is put to the reviewer however the document
    // marks the row, and on a bill that claims no GST at all as well (second repair round, LINES-GSTFREE).
    const carriedRead = summary && totalOk ? balancesInTotal(bill, total, statedGst ?? linesGst, ctx) : [];
    if (summary && totalOk && (linesGst > 0 || carriedRead.length > 0)) {
      const freeEx = lines.reduce((a, l) => a + (rateOf(l) === 0 ? l.amount_ex_cents : 0), 0);
      if (freeEx > 0) {
        // (a row that reads as carried over never counts as marked: lib/bills/derive gstFreeLinesOnDocument)
        const marked = gstFreeMarked(bill, total, statedGst ?? linesGst, ctx);
        if (marked !== freeEx || carriedRead.length > 0) {
          const because = linesGst > 0 ? `, because the GST (${formatMoney(linesGst)}) only covers ${formatMoney(taxableEx)}` : `: this ${docWord} claims no GST`;
          let message: string;
          if (carriedRead.length === 0) {
            const said = marked > 0 ? `The lines read from the document mark ${formatMoney(marked)} as GST-free, not ${formatMoney(freeEx)}.` : "Nothing read from the document marks that amount as GST-free.";
            message = `${formatMoney(freeEx)} of this ${docWord} is treated as GST-free${because}. ${said} A balance brought forward from an earlier invoice, or a total or GST that was misread, looks exactly the same. Check the document: correct the total or the GST if one is wrong, or tick this once you have seen that ${formatMoney(freeEx)} of it really is GST-free.`;
          } else {
            const rows = listed(carriedRead.map((r) => `"${r.description}" (${formatMoney(Math.abs(r.amountCents))})`));
            const one = carriedRead.length === 1;
            const besides = marked > 0 ? ` Apart from ${one ? "that row" : "those rows"}, the lines read from the document mark ${formatMoney(marked)} as GST-free.` : "";
            message = `${formatMoney(freeEx)} of this ${docWord} is treated as GST-free${because}. Among the lines read from the document, ${rows} ${one ? "reads" : "read"} as ${CARRIED_OVER}, and the total here includes ${one ? "it" : "them"}. ${carriedNotThis(one, false)}${besides} Check the document: take ${one ? "that amount" : "those amounts"} off the total if ${one ? "it is" : "they are"} owed on an earlier invoice, or tick this once you have seen that ${formatMoney(freeEx)} of this ${docWord} really is GST-free and part of this invoice.`;
          }
          warnings.push(warning("gst_free_part_unexplained", message, { field: "total_cents" }));
        }
      }
    }

    // --- the GST-free lines of a bill entered line by line --------------------------------------------------------------
    // The same thing one line at a time. A row the document does not say is GST-free (a balance brought forward copied as
    // a line, say) is coded GST-free when that is what makes the sums work against the GST, and nothing else would show
    // it. So a person looks at each GST-free line that is GST-free only because the sums need it: one the document does
    // not mark GST-free, and that no person has coded GST-free before either (see codedGstFreeByAPerson). A supplier of
    // whole birds and cartons whose invoices mark only the cartons is the everyday case: once the birds are remembered
    // as GST-free, or the supplier's usual tax code is GST-free, their invoices go through with nothing to tick.
    //
    // A GST-free line that reads as money carried over from another invoice (lib/bills/balances: "Brought forward",
    // "B/F", "Balance due", "Amount overdue", "Payment received" ...) is always put to a person: whether the document
    // marks it, a remembered line or the supplier's usual tax code codes it GST-free, or the bill claims no GST at all
    // (second repair round, LINES-GSTFREE).
    if (!summary && totalOk) {
      const gstFreeLine = (l: BillLine) => rateOf(l) === 0 && l.amount_ex_cents !== 0 && l.gst_cents === 0;
      const carried = new Set(lines.filter((l) => gstFreeLine(l) && readsAsEarlierBalance(l.description)));
      const unmarked = new Set(linesGst > 0 ? gstFreeLinesNotMarked(bill, lines, total, statedGst ?? linesGst, rateOf, ctx).filter((l) => !codedGstFreeByAPerson(l, bill, ctx)) : []);
      const asked = lines.filter((l) => carried.has(l) || unmarked.has(l));
      if (asked.length > 0) {
        const one = asked.length === 1;
        const named = listed(asked.map((l) => `${lineLabel(l)}, ${formatMoney(l.amount_ex_cents)}`), "; ");
        const freeEx = asked.reduce((a, l) => a + l.amount_ex_cents, 0);
        const inAll = one ? "" : ` (${formatMoney(freeEx)} in all)`;
        const plain = asked.filter((l) => !carried.has(l));
        const over = asked.filter((l) => carried.has(l));
        const labels = (ls: BillLine[]) => listed(ls.map(lineLabel));
        const parts = [
          linesGst > 0
            ? `${named}${inAll}, ${one ? "is" : "are"} treated as GST-free because the GST (${formatMoney(linesGst)}) only covers ${formatMoney(taxableEx)}.`
            : `${named}${inAll}, ${one ? "is" : "are"} coded GST-free.`,
        ];
        if (plain.length > 0) parts.push(`Nothing read from the document marks ${over.length === 0 ? (one ? "that line" : "those lines") : labels(plain)} as GST-free.`);
        if (over.length > 0) {
          const who = plain.length === 0 ? (one ? "It reads" : "They read") : `${labels(over)} ${over.length === 1 ? "reads" : "read"}`;
          parts.push(`${who} as ${CARRIED_OVER}. ${carriedNotThis(over.length === 1, true)}`);
        }
        if (plain.length > 0) {
          parts.push("A balance brought forward from an earlier invoice, or a total or GST that was misread, looks exactly the same.");
          parts.push(`Check the document: remove the line or correct the figures if one is wrong, or tick this once you have seen that ${one ? "it really is" : "they really are"} GST-free.`);
        } else {
          parts.push(
            `Check the document: remove ${one ? "the line" : "those lines"} and take ${one ? "it" : "them"} off the total if ${one ? "it is" : "they are"} owed on an earlier invoice, or tick this once you have seen that ${one ? "it really is" : "they really are"} part of this invoice and GST-free.`,
          );
        }
        warnings.push(warning("gst_free_part_unexplained", parts.join(" "), { field: "total_cents", line: asked[0].position }));
      }
    }

    // --- GST claimed that the reader did not find on the document ----------------------------------------------------
    // The GST then comes from a tax code (the supplier's usual one, or one chosen here) or was typed in, and nothing
    // read from the document stands behind it. It may be right: the reader can miss a figure, and a document may say
    // only that its total includes GST. But it is a person who has to say so, looking at the document.
    if (linesGst !== 0 && onDocument && onDocument.gstCents === null && !onDocument.gstOnLines) {
      warnings.push(gstNotOnDocument(linesGst, onDocument, docWord));
    }

    // --- GST claimed with no ABN on the document --------------------------------------------------------------------
    if (linesGst > 0 && !normaliseAbn(bill.supplier_abn_printed) && !text(read.supplier_abn)) {
      warnings.push(
        warning(
          "gst_without_abn",
          "GST is being claimed, but no ABN could be read from the document. A tax invoice has to show the supplier's ABN, so check the document before claiming the GST.",
          { field: "supplier_abn_printed" },
        ),
      );
    }
  }

  // --- duplicates ---------------------------------------------------------------------------------------------------
  {
    const { exact, alike } = likelyDuplicates(bill, ctx.duplicates);
    const kind = (d: Bill) => (d.doc_type === "credit" ? "credit note" : "bill");
    const shown = (d: Bill) => text(d.ref_number) ?? text(d.invoice_number) ?? "none";
    const at = { field: "ref_number" };
    const all = [...exact, ...alike];
    if (all.length > 1 && alike.length === 0) {
      warnings.push(warning("duplicate_in_app", `${all.length} other documents from this supplier with Ref No. ${ref} are already in the app. Make sure this is not the same document entered again.`, at));
    } else if (all.length > 1) {
      const some = `${all.slice(0, 3).map(shown).join(", ")}${all.length > 3 ? " and more" : ""}`;
      warnings.push(
        warning(
          "duplicate_in_app",
          `${all.length} other documents from this supplier already in the app have the same invoice number, or one that differs only in how it is written (Ref No. ${some}). Make sure this is not the same document entered again.`,
          at,
        ),
      );
    } else if (exact.length === 1) {
      const other = exact[0];
      warnings.push(
        warning("duplicate_in_app", `Another ${kind(other)} from this supplier with Ref No. ${ref} is already in the app (${describeOther(other)}). Make sure this is not the same document entered twice.`, at),
      );
    } else if (alike.length === 1) {
      // not the same Ref No., but the same number once spaces, punctuation or a hand-shortened start are allowed for
      const other = alike[0];
      const invoiceNumber = text(other.invoice_number);
      const number = invoiceNumber && refKey(invoiceNumber) !== refKey(other.ref_number) ? `Ref No. ${shown(other)} (invoice number ${invoiceNumber})` : `Ref No. ${shown(other)}`;
      warnings.push(
        warning(
          "duplicate_in_app",
          `Another ${kind(other)} from this supplier already in the app looks like this same document with its number written differently: ${number}, ${describeOther(other)}. Make sure this is not the same document entered twice.`,
          at,
        ),
      );
    }
  }

  // --- ABN ----------------------------------------------------------------------------------------------------------
  const printedAbn = normaliseAbn(bill.supplier_abn_printed);
  const abnAsRead = text(read.supplier_abn);
  if (printedAbn ? !isValidAbn(printedAbn) : abnAsRead !== null && !isValidAbn(abnAsRead)) {
    warnings.push(
      warning(
        "abn_invalid",
        `The ABN on the document (${printedAbn ? formatAbn(printedAbn) : abnAsRead}) is not a valid ABN. It may have been misread, or the document may not be genuine. Check it against the original.`,
        { field: "supplier_abn_printed" },
      ),
    );
  } else if (printedAbn && supplier) {
    const onFile = normaliseAbn(supplier.abn);
    if (onFile && onFile !== printedAbn) {
      warnings.push(
        warning(
          "abn_mismatch",
          `The ABN on the document (${formatAbn(printedAbn)}) is not the ABN Reckon has for ${supplier.name} (${formatAbn(onFile)}). Check that the right supplier is chosen and that the document is genuine.`,
          { field: "supplier_abn_printed" },
        ),
      );
    }
  }

  // --- bank details ---------------------------------------------------------------------------------------------------
  const known = ctx.supplierSettings && ctx.supplierSettings.supplier_list_id === bill.supplier_list_id ? ctx.supplierSettings : null;
  if (known) {
    const printedBsb = (bill.bank_bsb_printed ?? "").replace(/\D/g, "");
    const printedAccount = (bill.bank_account_printed ?? "").replace(/\D/g, "");
    const knownBsb = (known.bank_bsb ?? "").replace(/\D/g, "");
    const knownAccount = (known.bank_account ?? "").replace(/\D/g, "");
    const bsbChanged = !!printedBsb && !!knownBsb && printedBsb !== knownBsb;
    const accountChanged = !!printedAccount && !!knownAccount && !sameAccountNumber(printedAccount, knownAccount);
    if (bsbChanged || accountChanged) {
      const show = (b: string, a: string) => [b ? `BSB ${bsb(b)}` : null, a ? `account ${a}` : null].filter(Boolean).join(", ");
      warnings.push(
        warning(
          "bank_details_changed",
          `The bank details on this document (${show(printedBsb, printedAccount)}) are not the ones last confirmed for this supplier (${show(knownBsb, knownAccount)}). Changed bank details are how payment-redirection scams work. Before anything is paid, phone the supplier on a number you already have, not one from this document or the email it came with, and confirm the change.`,
          { field: "bank_account_printed" },
        ),
      );
    }
  }

  // --- what the reader said ---------------------------------------------------------------------------------------------
  if (bill.confidence === "low") {
    warnings.push(warning("low_confidence", "The reader was not confident about this document. Check every figure against the original."));
  }
  const note = text(bill.reader_note);
  if (note) {
    warnings.push(warning("reader_note", `The reader left a note about this document: ${note}`));
  }
  const billTo = text(read.bill_to_name);
  const business = text(ctx.businessName);
  // sharing a word is not being the same business: "G&T Holdings" and "G&T Chickens" are two entities
  if (billTo && business && !sameBusinessName(billTo, business)) {
    warnings.push(warning("addressed_to_other", `This document is addressed to ${billTo}, not to ${business}. Check that it is meant for this business before entering it.`));
  }

  return { errors, warnings };
}

/** What the reader found on the document (see figuresRead). Never throws: a reading that cannot be asked says nothing. */
/**
 * The lines whose GST Reckon would work out for itself, and what that does to the whole bill.
 *
 * Reckon's known issue: "If you have a default tax code assigned supplier, customer or expense account, you cannot
 * override the tax amount in the bill line." The GST sent is ignored without a word, and Reckon's own sum takes its
 * place: a tenth of a net amount, an eleventh of a gross one. Two things put a line at risk:
 *   * its account has a default tax code (known from the account list copied from Reckon);
 *   * Reckon is set to use supplier tax codes (settings.reckon_uses_supplier_tax_code, copied with the lists) AND an
 *     earlier bill from this supplier went into Reckon with a different total from the one sent (`landed`). The
 *     supplier list Reckon sends does not say which suppliers have a tax code, so the setting alone says nothing about
 *     this supplier: on its own it would put about one clean invoice in eleven in front of a person for every
 *     supplier. Without that evidence the bill goes as it is, and the comparison of totals after the send (lib/bills/
 *     posting, recordPosted) asks staff to check it in Reckon if Reckon did work the GST out again.
 * Only a line that would otherwise pass is counted (a GST that is plainly wrong for its tax code is an error already).
 * `shift` is how much GST Reckon would add (or take away) over all of those lines together.
 */
function recalculatedBy(
  lines: readonly BillLine[],
  ctx: BillCheckContext,
  landed: Bill | null,
): { lines: Map<BillLine, { gst: number; account: RefData["accounts"][number] | null; landed: Bill | null }>; shift: number } {
  const { refData, settings } = ctx;
  const found = new Map<BillLine, { gst: number; account: RefData["accounts"][number] | null; landed: Bill | null }>();
  let shift = 0;
  for (const line of lines) {
    if (!isWorkableCents(line.amount_ex_cents) || !isWorkableCents(line.gst_cents)) continue;
    const code = findTaxCode(line.tax_code, refData.taxCodes);
    const rate = rateFor(line.tax_code, refData.taxCodes);
    if (!code || !code.is_active || rate === null || rate === 0) continue;
    const expected = gstAtRate(line.amount_ex_cents, rate);
    const off = Math.abs(line.gst_cents - expected);
    if (off > 2 && off * 100 > Math.abs(expected)) continue; // line_gst_mismatch: an error in its own right
    const gross = line.amount_ex_cents + line.gst_cents;
    const own = settings.amounts_mode === "gross" && isWorkableCents(gross) ? splitInclusive(gross, rate).gst : expected;
    if (line.gst_cents === own) continue;
    const account = line.target !== "item" ? refData.accounts.find((a) => a.list_id === line.account_list_id) : undefined;
    const byAccount = account && text(account.tax_code) ? account : null;
    if (!byAccount && !(settings.reckon_uses_supplier_tax_code === true && landed)) continue;
    found.set(line, { gst: own, account: byAccount, landed: byAccount ? null : landed });
    shift += own - line.gst_cents;
  }
  return { lines: found, shift };
}

/**
 * The supplier's bills among `others` that went into Reckon for a total other than their own and still say so in an
 * open note recorded because Reckon worked the GST out itself (`open`), and those whose note a person has marked
 * "Checked in Reckon" (`checked`). Newest sent first. lib/bills/duplicates reckonLandings asks this to know what to
 * look up; landedDifferently decides with what it found.
 *
 * Only a note that is exactly the one recorded for Reckon's own GST with nothing to explain it (inReckon checkItems
 * "totals") counts as open: not a bill that went in on an earlier send before it was changed here (a send written off
 * and made again: the difference is that change), not a bill Reckon holds twice, and not a bill whose difference the
 * default tax codes of its accounts explained to the cent when the note was written ("totals_account"; lib/bills/
 * posting recordPosted). That last is decided once, with the lists as they were for the send, and never again against
 * the accounts as they are today: staff who then remove the account's default tax code, as the note tells them to,
 * have not made the bill evidence against the supplier (second repair round, R3-EVIDENCE, after the second attack).
 */
export function reckonLandingCandidates(bill: Pick<Bill, "id" | "supplier_list_id">, others: readonly Bill[]): { open: Bill[]; checked: Bill[] } {
  const open: Bill[] = [];
  const checked: Bill[] = [];
  if (!bill.supplier_list_id) return { open, checked };
  for (const b of others) {
    if (b.id === bill.id || b.supplier_list_id !== bill.supplier_list_id || b.status !== "posted") continue;
    if (!isCents(b.reckon_total_cents) || !isCents(b.total_cents) || b.reckon_total_cents === b.total_cents) continue;
    if (typeof b.post_error !== "string" || b.post_error === "") checked.push(b);
    else if (checkItems(b).some((item) => item.kind === "totals")) open.push(b);
  }
  const newestFirst = (a: Bill, b: Bill) => ((b.posted_at ?? "") > (a.posted_at ?? "") ? 1 : (b.posted_at ?? "") < (a.posted_at ?? "") ? -1 : 0);
  return { open: open.sort(newestFirst), checked: checked.sort(newestFirst) };
}

/**
 * The latest of the supplier's other bills that went into Reckon with a total other than the one sent, where the
 * supplier's own tax code in Reckon is the likely cause: the evidence that Reckon works the GST out again for this
 * supplier (see recalculatedBy). `ctx.duplicates` holds the supplier's recent bills. Null when there is none. A bill
 * does not count:
 *   * when it is not among reckonLandingCandidates' `open`: its difference came from a change made here after an
 *     earlier send, the default tax codes of its accounts explained it when it was sent, or a person has marked it
 *     "Checked in Reckon";
 *   * when it was sent before a person last marked one of the supplier's such bills "Checked in Reckon"
 *     (`ctx.landings.checkedAt`, which holds only the checks of notes its accounts did not explain).
 * Nothing here is worked out again from the lines of those bills against the accounts as they are today.
 */
function landedDifferently(bill: Pick<Bill, "id" | "supplier_list_id">, ctx: ValidateContext): Bill | null {
  const { open, checked } = reckonLandingCandidates(bill, ctx.duplicates);
  let lastChecked = "";
  for (const b of checked) {
    const at = ctx.landings?.checkedAt.get(b.id);
    if (at && at > lastChecked) lastChecked = at;
  }
  for (const b of open) {
    if (lastChecked && (b.posted_at ?? "") <= lastChecked) continue;
    return b;
  }
  return null;
}

/**
 * The accounts whose default tax codes explain, to the cent, why Reckon took a bill for `reckonTotal` and not its own
 * total: Reckon worked the GST out itself on the lines coded to them (recalculatedBy, the account part), and nothing
 * else changed. Their names in Reckon, in line order. Null when they do not explain it: the totals agree, no line's
 * account has a default tax code, what those accounts would make of it is not Reckon's total, or amounts are sent
 * including GST (the total is kept, so an account explains no difference in totals).
 *
 * lib/bills/posting recordPosted asks this once, when the note about the difference is written, with the lists as
 * they are for the send, and the note keeps the answer (inReckon totalsByAccountsMessage). Never throws.
 */
export function accountsExplainingTotal(bill: Pick<BillWithLines, "total_cents" | "lines">, reckonTotal: number, ctx: BillCheckContext): string[] | null {
  try {
    if (ctx.settings.amounts_mode === "gross" || !isCents(bill.total_cents) || !isCents(reckonTotal) || bill.total_cents === reckonTotal) return null;
    const lines = bill.lines.slice().sort((a, b) => a.position - b.position);
    const { lines: moved, shift } = recalculatedBy(lines, ctx, null);
    if (shift === 0 || bill.total_cents + shift !== reckonTotal) return null;
    const names: string[] = [];
    for (const line of lines) {
      const name = moved.get(line)?.account?.full_name;
      if (name && !names.includes(name)) names.push(name);
    }
    return names.length > 0 ? names : null;
  } catch {
    return null;
  }
}

function documentFigures(bill: Bill): FiguresRead | null {
  try {
    return figuresRead(bill.extraction);
  } catch {
    return null;
  }
}

/** How much the document itself marks as GST-free (see gstFreeOnDocument). Never throws: a reading that cannot be asked marks nothing. */
function gstFreeMarked(bill: Bill, total: number, gst: number | null, ctx: BillCheckContext): number {
  try {
    return gstFreeOnDocument(bill.extraction, { totalCents: total, gstCents: gst }, ctx);
  } catch {
    return 0;
  }
}

/**
 * The GST-free lines (rate 0, amount not zero) of a bill entered line by line that the document does not itself mark
 * GST-free. Each line the document marks (see gstFreeLinesOnDocument) answers for one bill line of the same amount.
 * Never throws: a reading that cannot be asked marks nothing.
 */
function gstFreeLinesNotMarked(
  bill: Bill,
  lines: readonly BillLine[],
  total: number,
  gst: number | null,
  rateOf: (l: BillLine) => number | null,
  ctx: BillCheckContext,
): BillLine[] {
  let marked: number[];
  try {
    marked = gstFreeLinesOnDocument(bill.extraction, { totalCents: total, gstCents: gst }, ctx).slice();
  } catch {
    marked = [];
  }
  const out: BillLine[] = [];
  for (const line of lines) {
    // a GST-free code with GST on the line is an error of its own (line_gst_on_zero_rate)
    if (rateOf(line) !== 0 || line.amount_ex_cents === 0 || line.gst_cents !== 0) continue;
    // a line that reads as carried over from another invoice is never answered for by a mark (lib/bills/balances)
    if (readsAsEarlierBalance(line.description)) {
      out.push(line);
      continue;
    }
    const at = marked.findIndex((amount) => amount === line.amount_ex_cents);
    if (at >= 0) marked.splice(at, 1);
    else out.push(line);
  }
  return out;
}

/** How a row that reads as carried over from another invoice is described to the reviewer (lib/bills/balances). */
const CARRIED_OVER = "money carried over from an earlier invoice (a balance brought forward, an amount overdue, or a payment)";
/** Why such a row is put to the reviewer: `coded` when it is a line of the bill (it may have been coded before). */
function carriedNotThis(one: boolean, coded: boolean): string {
  const how = coded ? `${one ? "it is" : "they are"} marked or ${one ? "was" : "were"} coded before` : `the document marks ${one ? "it" : "them"}`;
  return `${one ? "That is" : "Those are"} not part of this invoice, however ${how}: the earlier invoice's bill already has ${one ? "it" : "them"}, and entered here ${one ? "it" : "they"} would be in Reckon twice.`;
}

/**
 * The rows of a summary bill's reading that read as money carried over from another invoice, when the reading's lines
 * bear the bill's total and GST out: the total then holds them. Empty otherwise (when the lines do not bear the total
 * out, reading_lines_mismatch says so). Never throws.
 */
function balancesInTotal(bill: Bill, total: number, gst: number | null, ctx: BillCheckContext): Array<{ description: string; amountCents: number }> {
  try {
    const rows = earlierBalancesRead(bill.extraction);
    return rows.length > 0 && readingBearsOut(bill.extraction, { totalCents: total, gstCents: gst }, ctx) ? rows : [];
  } catch {
    return [];
  }
}

/**
 * True when a person stands behind a GST-free line's tax code, so that it is not GST-free only because the sums need
 * it (see the lines-mode gst_free_part_unexplained above):
 *   * this supplier's remembered line for its description, learnt from a line a person approved, has a GST-free code; or
 *   * the supplier's usual tax code is GST-free (chosen on the supplier's page, or taught by an approved bill), which is
 *     what a line the document says nothing about takes.
 * Never for a line that reads as a balance carried over from an earlier invoice: that is what the warning is for.
 */
function codedGstFreeByAPerson(line: BillLine, bill: Bill, ctx: ValidateContext): boolean {
  const description = typeof line.description === "string" ? line.description : "";
  if (readsAsEarlierBalance(description)) return false;
  const gstFree = (code: string | null | undefined) => !!code?.trim() && rateFor(code, ctx.refData.taxCodes) === 0;
  const supplier = ctx.supplierSettings && ctx.supplierSettings.supplier_list_id === bill.supplier_list_id ? ctx.supplierSettings : null;
  if (gstFree(supplier?.default_tax_code)) return true;
  return gstFree(rememberedLine(ctx.rules ?? [], bill.supplier_list_id, description)?.tax_code);
}

/** "a", "a and b", "a; b and c" (with `between` as the separator before the last two). */
function listed(parts: string[], between = ", "): string {
  if (parts.length <= 1) return parts.join("");
  return `${parts.slice(0, -1).join(between)} and ${parts[parts.length - 1]}`;
}

function gstNotOnDocument(claimed: number, onDocument: FiguresRead, docWord: string): Issue {
  const { subtotalCents: subtotal, totalCents: total } = onDocument;
  let figures = "";
  if (subtotal !== null && total !== null) {
    const apart = Math.abs(total - subtotal);
    if (apart === 0) figures = ` The subtotal and the total on the document are both ${formatMoney(total)}, which points to no GST at all.`;
    else if (apart === Math.abs(claimed)) figures = ` The subtotal (${formatMoney(subtotal)}) and the total (${formatMoney(total)}) on the document are ${formatMoney(apart)} apart, which agrees with it.`;
    else figures = ` The subtotal (${formatMoney(subtotal)}) and the total (${formatMoney(total)}) on the document are ${formatMoney(apart)} apart, which is not this GST: that difference may be freight, a levy or a deposit.`;
  }
  return warning(
    "gst_not_on_document",
    `The reader did not find a GST amount on this document, but this ${docWord} claims ${formatMoney(Math.abs(claimed))} of GST. That GST comes from the tax codes on the lines or was typed in here: it was not read from the document.${figures} Look at the document. If it shows this GST, or says that its total includes GST, tick this. If it shows no GST, change the lines to GST-free so that none is claimed.`,
    { field: "gst_cents" },
  );
}

/** True when the stored reading's lines add up to the bill's total and GST. Never throws: a reading that cannot be compared vouches for nothing. */
function linesBearOut(bill: Bill, total: number, gst: number | null, ctx: BillCheckContext): boolean {
  try {
    return readingBearsOut(bill.extraction, { totalCents: total, gstCents: gst }, ctx);
  } catch {
    return false;
  }
}

/** The stored reading's lines held against a summary bill's total and GST. Never throws: a reading that cannot be compared is itself something to look at. */
function readingAgainst(bill: Bill, total: number, gst: number | null, ctx: BillCheckContext): ReadingMismatch | "unreadable" | null {
  try {
    return readingMismatch(bill.extraction, { totalCents: total, gstCents: gst }, ctx);
  } catch {
    return "unreadable";
  }
}

function readingWarning(off: ReadingMismatch | "unreadable", total: number, gst: number | null, docWord: string, linesGst: number): Issue {
  const why = `A summary ${docWord} is built from the total and the GST alone, so nothing else would show up a figure that was misread.`;
  const tick = "tick this once you have checked the document and the figures here are right";
  if (off === "unreadable") {
    return warning("reading_lines_mismatch", `The lines read from the document could not be compared with the total. ${why} Check the total and the GST against the document, then ${tick}.`, { field: "total_cents" });
  }
  const gap = (a: number, b: number) => formatMoney(Math.abs(a - b));
  if (off.kind === "gst") {
    return warning(
      "reading_lines_mismatch",
      `The lines read from the document carry ${formatMoney(off.linesCents)} of GST, but the GST here is ${formatMoney(gst ?? 0)}: a difference of ${gap(off.linesCents, gst ?? 0)}. ${why} Correct the GST if it is wrong, or ${tick}.`,
      { field: "gst_cents" },
    );
  }
  if (off.kind === "total") {
    return warning(
      "reading_lines_mismatch",
      `The lines read from the document add up to ${formatMoney(off.linesCents)} including GST, but the total here is ${formatMoney(total)}: a difference of ${gap(off.linesCents, total)}. ${why} Correct the total or the GST if one is wrong (a balance brought forward is not part of this invoice), or ${tick}.`,
      { field: "total_cents" },
    );
  }
  const against =
    gst !== null
      ? `which is neither the total here (${formatMoney(total)}) nor the total less GST (${formatMoney(total - gst)})`
      : linesGst !== 0
        ? `which is not the total here (${formatMoney(total)}). The GST box is empty: the ${formatMoney(Math.abs(linesGst))} of GST on the lines comes from their tax code, not from the document`
        : `which is not the total here (${formatMoney(total)}), and the GST box is empty`;
  return warning(
    "reading_lines_mismatch",
    `The line amounts read from the document add up to ${formatMoney(off.linesCents)}, ${against}. ${why} Correct the total or the GST if one is wrong, or ${tick}.`,
    { field: "total_cents" },
  );
}

/**
 * Everything wrong with a bill and everything a reviewer should look at: the errors first, then the warnings.
 * Never throws, whatever state the bill is in.
 */
export function validateBill(bill: BillWithLines, ctx: ValidateContext): Issue[] {
  const { errors, warnings } = inspect(bill, ctx);
  return [...errors, ...warnings.map((w) => ({ ...w, key: keyOf(w, bill, ctx) }))];
}

/**
 * The key of a warning (lib/bills/ticks). A possible duplicate is about the other documents it points at, whichever
 * state each of them is in today, and a tick recorded on the bill for those documents and perhaps more still counts
 * (inAppDuplicateKey). Every other warning: warningFacts.
 */
function keyOf(warning: Issue, bill: BillWithLines, ctx: ValidateContext): string {
  if (warning.code === DUPLICATE_IN_APP) {
    const { exact, alike } = likelyDuplicates(bill, ctx.duplicates);
    const ids = [...exact, ...alike].map((d) => d.id);
    return inAppDuplicateKey(ids, bill.acknowledged_warnings, warningKey(warning, [...ids].sort().join(",")));
  }
  return warningKey(warning, warningFacts(warning, bill));
}

/**
 * What a warning is about, for its key (lib/bills/ticks), where the sentence itself is not the right measure: facts
 * that stay the same while the warning is the same warning and change when it has become another one.
 *   * An old invoice date is about the date, not about how many days ago that was this morning.
 *   * (A possible duplicate: keyOf.)
 * Every other warning is told apart by how it reads (undefined here), so a warning whose figures changed is a new one.
 */
function warningFacts(warning: Issue, bill: BillWithLines): string | undefined {
  if (warning.code === "invoice_date_old") return String(bill.invoice_date ?? "");
  return undefined;
}

/**
 * Only the errors: what stops a bill outright. They depend on nothing but the bill, the lists copied from Reckon and
 * the settings, so this can be asked anywhere, and the mapping to Reckon asks it once more as the last thing before a
 * request is built. Whatever is an error in validateBill is an error here, and the other way round.
 */
export function billErrors(bill: BillWithLines, ctx: BillCheckContext): Issue[] {
  return inspect(bill, { refData: ctx.refData, settings: ctx.settings, supplierSettings: null, duplicates: [], today: "" }).errors;
}

/**
 * A bill may be approved when nothing blocks it and the reviewer has ticked off every warning it carries, each one as
 * it now stands: `acknowledged` holds warning keys (Issue.key), and a tick given for a different warning with the
 * same code does not count.
 */
export function canApprove(issues: Issue[], acknowledged: string[]): boolean {
  const ticked = new Set(acknowledged);
  return issues.every((i) => (i.level === "error" ? false : ticked.has(tickKey(i))));
}
