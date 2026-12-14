/**
 * The checks a bill has to pass before a person may approve it for Reckon.
 *
 * Errors block approval outright: something is missing, wrong, or does not add up. Warnings are things a careful
 * bookkeeper would stop and look at (a possible duplicate, changed bank details, an ABN that does not match); each one
 * has to be ticked off by the reviewer before the bill can go. Every message is written for the person at the desk.
 *
 * The rule that matters most: the lines, with their GST, must add up to the document's total to the cent.
 */
import { formatAbn, isValidAbn, normaliseAbn } from "@/lib/abn";
import { daysBetween, formatAuDate, isIsoDate } from "@/lib/dates";
import { formatMoney, isCents } from "@/lib/money";
import { namesPlainlyDifferent } from "@/lib/text";
import type { AppSettings, Bill, BillLine, BillWithLines, Issue, RefData, SupplierSettings } from "@/lib/types";
import { findTaxCode, gstAtRate, isWorkableCents, MAX_CENTS, rateFor, splitInclusive } from "./gst";
import { hasControlCharacter, isSendableQuantity } from "./mapping";

export interface ValidateContext {
  refData: RefData; // must include inactive entries, so "inactive" can be told apart from "unknown"
  settings: AppSettings;
  supplierSettings: SupplierSettings | null; // for the bill's supplier
  duplicates: Bill[]; // other bills in the app with the same supplier and Ref No.
  today: string; // yyyy-mm-dd, Melbourne
  businessName?: string; // who documents should be addressed to
}

/** Reckon's limit for a bill's Ref No. (qbXML RefNumber). */
export const MAX_REF_LENGTH = 20;
/** An invoice older than this gets a second look. */
export const OLD_INVOICE_DAYS = 180;

const AUD = new Set(["AUD", "A$", "AU$", "$", "AUSTRALIAN DOLLAR", "AUSTRALIAN DOLLARS"]);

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

export function validateBill(bill: BillWithLines, ctx: ValidateContext): Issue[] {
  const errors: Issue[] = [];
  const warnings: Issue[] = [];
  const { refData, settings } = ctx;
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
  const statedGst = isCents(bill.gst_cents) ? bill.gst_cents : null;
  if (totalOk && statedGst !== null && isCents(bill.subtotal_cents) && bill.subtotal_cents + statedGst !== total) {
    warnings.push(
      warning(
        "totals_inconsistent",
        `The subtotal (${formatMoney(bill.subtotal_cents)}) plus the GST (${formatMoney(statedGst)}) comes to ${formatMoney(bill.subtotal_cents + statedGst)}, but the total is ${formatMoney(total)}. Check the three figures against the document.`,
        { field: "total_cents" },
      ),
    );
  }

  // --- currency ---------------------------------------------------------------------------------------------------
  const currency = text(read.currency);
  if (currency && !AUD.has(currency.toUpperCase())) {
    errors.push(
      error("currency_not_aud", `This document is in ${currency.toUpperCase()}, not Australian dollars. Reckon Accounts Hosted cannot take a foreign-currency bill from this app, so enter it in Reckon by hand.`),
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
        errors.push(error("line_quantity_invalid", `${label} has a quantity of ${String(line.quantity)}, and Reckon takes five decimal places at most. Round the quantity, or clear it.`, at));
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
      errors.push(error("line_no_tax_code", `${label} has no tax code. Choose whether it has GST or is GST-free.`, at));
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
        const hint = bill.line_mode === "summary" ? " If the document has many small lines with GST rounded on each one, switch this bill from summary to every line." : "";
        errors.push(
          error(
            "line_gst_mismatch",
            `${label} has GST of ${formatMoney(line.gst_cents)}, but ${rate}% of ${formatMoney(line.amount_ex_cents)} is ${formatMoney(expected)}. Check the amount, the GST and the tax code.${hint}`,
            at,
          ),
        );
      } else if (line.target !== "item") {
        // Reckon's own known issue: with a default tax code on the account it works the GST out itself and ignores the
        // amount sent. Its own figure comes from whatever amount it is given: a tenth of a net amount, an eleventh of a gross one.
        const gross = line.amount_ex_cents + line.gst_cents;
        const reckonsOwn = settings.amounts_mode === "gross" && isWorkableCents(gross) ? splitInclusive(gross, rate).gst : expected;
        const account = refData.accounts.find((a) => a.list_id === line.account_list_id);
        if (line.gst_cents !== reckonsOwn && account && text(account.tax_code)) {
          warnings.push(
            warning(
              "gst_override_may_be_ignored",
              `${label}: the GST here (${formatMoney(line.gst_cents)}) is rounded differently from Reckon's own sum (${formatMoney(reckonsOwn)}), and Reckon ignores the GST it is given when the account has a default tax code, as ${account.full_name} does. The ${docWord} may land in Reckon a cent or so out. To stop this, remove the default tax code from that account in Reckon.`,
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
  if (ref && bill.supplier_list_id) {
    const same = ctx.duplicates.filter(
      (d) => d.id !== bill.id && d.status !== "discarded" && d.supplier_list_id === bill.supplier_list_id && (d.ref_number ?? "").trim().toLowerCase() === ref.toLowerCase(),
    );
    if (same.length === 1) {
      const other = same[0];
      warnings.push(
        warning(
          "duplicate_in_app",
          `Another ${other.doc_type === "credit" ? "credit note" : "bill"} from this supplier with Ref No. ${ref} is already in the app (${describeOther(other)}). Make sure this is not the same document entered twice.`,
          { field: "ref_number" },
        ),
      );
    } else if (same.length > 1) {
      warnings.push(
        warning("duplicate_in_app", `${same.length} other documents from this supplier with Ref No. ${ref} are already in the app. Make sure this is not the same document entered again.`, {
          field: "ref_number",
        }),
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
  if (billTo && business && namesPlainlyDifferent(billTo, business)) {
    warnings.push(warning("addressed_to_other", `This document is addressed to ${billTo}, not to ${business}. Check that it is meant for this business before entering it.`));
  }

  return [...errors, ...warnings];
}

/** A bill may be approved when nothing blocks it and the reviewer has ticked off every kind of warning it carries. */
export function canApprove(issues: Issue[], acknowledged: string[]): boolean {
  const ticked = new Set(acknowledged);
  return issues.every((i) => (i.level === "error" ? false : ticked.has(i.code)));
}
