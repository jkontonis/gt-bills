/**
 * Words that mark a row as money carried over from another invoice rather than something supplied on this one: a
 * balance brought forward, an amount overdue from last month, a payment received. Such a row does not belong on the
 * bill at all (the reader is told not to copy it, lib/extract/prompt section 7), and when it is copied all the same it
 * is coded GST-free, because the GST does not cover it. Entered here it would be booked a second time in Reckon: it is
 * already there, with the earlier invoice's bill.
 *
 * Validation puts every GST-free line that reads like this to a person (lib/bills/validate, gst_free_part_unexplained),
 * however the line came to be GST-free: by the sums, by a remembered line, by the supplier's usual tax code, or because
 * the document marks it. And a row of the reading that reads like this never counts as the document marking a part of
 * the bill GST-free (lib/bills/derive gstFreeLinesOnDocument).
 *
 * Only lines coded GST-free are ever asked about, so a taxable service whose name happens to contain one of these words
 * costs nothing. Among GST-free goods, poultry's own shorthand is left alone: "BF" (breast fillet, no slash), "B/S"
 * (boneless skinless), "O/S" (oversize) on its own, and "B/F" with a weight beside it ("B/F 2kg").
 *
 * Second repair round, LINES-GSTFREE (widened after the second attack): the wordings below are the ones Australian
 * statements and invoices use, with or without "balance" in front.
 */

/** Rows that read as carried over whatever else they say. */
const CARRIED = [
  // brought forward, in full and cut short: "Brought forward", "Brought fwd", "Amount brought forward", "Bal b/f", "B/Fwd"
  /\bbrought\s*(?:forward|fwd|fw|frwd|fwrd|forwd|foward)\b/,
  /\bb\s*[.']?\s*fwd\b/,
  // carried forward or over: "Carried forward", "C/F", "C/Fwd", "Carried over"
  /\bcarr(?:ied|y)\s*(?:forward|fwd|fw|over)\b/,
  /\bc\s*\/\s*f(?:wd|w|wrd|orward)?\b/,
  /\bc\s*[.']?\s*fwd\b/,
  // owed from before: "Arrears", "Past due", "Amount overdue", "Unpaid invoice INV-1001", "Balance owing", "Amount owed"
  /\barrears?\b/,
  /\bpast\s*due\b/,
  /\boverdue\b/,
  /\bunpaid\b/,
  /\bowing\b/,
  /\bowed\b/,
  // payments set against what is owed: "Payment received", "Less payment", "Amount paid", "Payment - thank you"
  /\bpayments?\s+(?:received|recd|rec'?d|made|applied)\b/,
  /\b(?:less|minus)\s+(?:payments?|paid|amount\s+paid)\b/,
  /\bamount\s+paid\b/,
  /\b(?:payments?|paid)\b.*\bthank\s*(?:you|s)\b/,
];

/** "B/F", "B/Fwd", "B/Forward": counted unless the row carries a weight (poultry's "B/F 2kg" is a cut of breast). */
const BF = /\bb\s*\/\s*f(?:wd|w|wrd|orward)?\b/;
const WEIGHT = /\d\s*(?:kg|kgs|kilos?|g|gm|gms|grams?)\b/;

/** What a carried-over amount is called: "balance", "amount", "account", "invoice", "statement", "last month's". */
const NOUN = String.raw`(?:bal|balances?|amount|amt|account|acct|invoices?|inv|statements?|stmt|months?'?s?)\b`;

/** Rows that read as carried over because of two words together. */
const PAIRED = [
  // "Previous balance", "Prev. balance", "Prior account balance", "Opening bal", "Last month's account", "Previous invoice",
  // "Earlier invoice", "Outstanding amount", "O/S balance"
  new RegExp(String.raw`\b(?:prev|previous|prior|opening|last|earlier|old|outstanding|o\s*\/\s*s)\b.*\b${NOUN}`),
  // "Balance due", "Balance from last statement", "Balance as at 30/9", "Balance remaining", "Balance fwd", "Bal o/s"
  /\bbal(?:ance)?\b\.?\s*(?:now\s+|still\s+)?(?:due|from|remaining|payable|forward|fwd|fw|as\s+(?:at|per|of)|at|outstanding|o\s*\/\s*s)\b/,
  // "Amount due", "Total due", "Account outstanding", "Invoice outstanding", "Statement balance"
  /\b(?:amount|amt|total|account|acct|invoices?|inv)\b\.?\s*(?:now\s+|still\s+)?(?:due|payable|outstanding|o\s*\/\s*s)\b/,
  /\bstatements?\s+(?:balance|bal|total|amount)\b/,
];

/** A row that says nothing but one of these, give or take a date or a number: "Outstanding", "Balance 30/09", "Due". */
const ON_ITS_OWN = new Set(["bal", "balance", "outstanding", "due", "account", "previous", "prev", "forward", "fwd", "statement"]);
/** Words that only say when or which: "as at", "for October", "INV 1001". */
const FILLER = new Set([
  "as",
  "at",
  "of",
  "for",
  "from",
  "since",
  "the",
  "to",
  "on",
  "per",
  "no",
  "ref",
  "inv",
  "invoice",
  "period",
  "month",
  "jan",
  "january",
  "feb",
  "february",
  "mar",
  "march",
  "apr",
  "april",
  "may",
  "jun",
  "june",
  "jul",
  "july",
  "aug",
  "august",
  "sep",
  "sept",
  "september",
  "oct",
  "october",
  "nov",
  "november",
  "dec",
  "december",
]);

/**
 * True when a line's wording reads as money carried over from another invoice (owed from before, or paid since)
 * rather than something supplied on this one. Never throws; anything that is not text reads as nothing.
 */
export function readsAsEarlierBalance(description: unknown): boolean {
  if (typeof description !== "string") return false;
  const d = description
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[‘’ʼ`]/g, "'");
  if (!/[a-z]/.test(d)) return false;
  if (CARRIED.some((re) => re.test(d))) return true;
  if (BF.test(d) && !WEIGHT.test(d)) return true;
  if (PAIRED.some((re) => re.test(d))) return true;
  // the row says nothing else: its words, less any that only say when or which (and anything with a digit in it)
  const words = d
    .split(/[^a-z0-9']+/)
    .map((w) => w.replace(/'s?$/, ""))
    .filter((w) => w !== "" && !/\d/.test(w) && !FILLER.has(w));
  return words.length === 1 && ON_ITS_OWN.has(words[0]);
}
