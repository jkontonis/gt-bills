/**
 * Text clean-up used for matching: supplier names (so "Smith & Co. Pty Ltd" and "SMITH AND CO" are the same supplier)
 * and invoice line descriptions (so the same kind of line on next month's invoice is recognised and coded the same way).
 *
 * These are only ever used to compare things. What a person sees, and what goes to Reckon, is the original text.
 */

/** Lower case, with accents removed ("Café" matches "Cafe"). */
function fold(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase();
}

const APOSTROPHES = /['’‘`´]/g;

// ---------------------------------------------------------------------------------------------------------------------
// Supplier names
// ---------------------------------------------------------------------------------------------------------------------
/** Words that only say what kind of company it is. Dropped wherever they sit, except as the very first word. */
const COMPANY_WORDS = new Set(["pty", "ltd", "limited", "proprietary", "inc", "incorporated", "llc", "plc"]);
/** Dropped only from the end of a name: "Smith & Co" is "smith", but "Co-op Supplies" keeps its "co". */
const TRAILING_WORDS = new Set(["co", "company", "corp", "corporation"]);

const TRADING_AS = /(?:^|[\s,;(-])(?:trading\s+as|t\s*\/\s*as?)(?![a-z0-9])[\s:.-]*/;

/** "Smith Holdings Pty Ltd T/A Fresh Poultry" is two names for one business: the legal one and the one it trades under. */
function splitTradingAs(folded: string): { legal: string; trading: string | null } {
  const m = TRADING_AS.exec(folded);
  if (!m) return { legal: folded, trading: null };
  return { legal: folded.slice(0, m.index), trading: folded.slice(m.index + m[0].length) };
}

/** Initials run together: "A.B.C. Foods", "A B C Foods" and "ABC Foods" all become "abc foods"; "G & T" becomes "gt". */
function joinInitials(tokens: string[]): string[] {
  const out: string[] = [];
  let run = ""; // initials collected so far
  let i = 0;
  const flush = () => {
    if (run) out.push(run);
    run = "";
  };
  while (i < tokens.length) {
    const t = tokens[i];
    const single = /^[a-z]$/.test(t);
    if (single) {
      run += t;
      // "g and t": the "and" between two initials belongs to the initials
      if (tokens[i + 1] === "and" && /^[a-z]$/.test(tokens[i + 2] ?? "")) i += 2;
      else i += 1;
      continue;
    }
    flush();
    out.push(t);
    i += 1;
  }
  flush();
  return out;
}

function normaliseNamePart(part: string): string {
  const cleaned = part
    .replace(/&|\+/g, " and ")
    .replace(/\bp\s*\/\s*l\b/g, " pty ") // "P/L" is Pty Ltd
    .replace(APOSTROPHES, "") // "Ingham's" is "inghams", not "ingham s"
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  if (!cleaned) return "";
  const all = joinInitials(cleaned.split(" "));
  let tokens = all.filter((t, i) => i === 0 || !COMPANY_WORDS.has(t)).map((t) => (t === "aust" ? "australia" : t));
  // the tail: "... & Co", "... Company", and the "and" left dangling once they go
  while (tokens.length > 1 && (TRAILING_WORDS.has(tokens[tokens.length - 1]) || tokens[tokens.length - 1] === "and")) tokens = tokens.slice(0, -1);
  if (tokens.length > 1 && tokens[0] === "the") tokens = tokens.slice(1);
  return tokens.join(" ");
}

/**
 * Every normalised name a printed name could be matched under: the trading name first, then the legal name when the
 * text gives both ("X Pty Ltd trading as Y"). Usually one entry; empty when there is no usable text.
 */
export function nameVariants(s: string | null | undefined): string[] {
  if (typeof s !== "string") return [];
  const { legal, trading } = splitTradingAs(fold(s));
  const out: string[] = [];
  for (const part of [trading, legal]) {
    const n = part ? normaliseNamePart(part) : "";
    if (n && !out.includes(n)) out.push(n);
  }
  return out;
}

/**
 * A supplier name reduced to what identifies the business, for matching: lower case, "&" as "and", punctuation gone,
 * company suffixes (Pty, Ltd, Limited, P/L, Inc, a trailing Co) dropped, spaces collapsed. When the text reads
 * "X trading as Y" (or "t/a"), the result is the trading name Y; nameVariants gives both.
 */
export function normaliseName(s: string | null | undefined): string {
  return nameVariants(s)[0] ?? "";
}

// ---------------------------------------------------------------------------------------------------------------------
// Similarity
// ---------------------------------------------------------------------------------------------------------------------
function words(s: string | null | undefined): string[] {
  if (typeof s !== "string") return [];
  const cleaned = fold(s).replace(APOSTROPHES, "").replace(/[^a-z0-9]+/g, " ").trim();
  return cleaned ? Array.from(new Set(cleaned.split(" "))) : [];
}

function bigrams(t: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < t.length - 1; i++) out.push(t.slice(i, i + 2));
  return out;
}

/** How alike two words are: 1 when equal, part credit for near misses ("ingham" / "inghams", a one-letter typo), else 0. */
function wordScore(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length < 3 || b.length < 3) return 0;
  const ba = bigrams(a);
  const rest = bigrams(b);
  let shared = 0;
  for (const g of ba) {
    const at = rest.indexOf(g);
    if (at >= 0) {
      shared += 1;
      rest.splice(at, 1);
    }
  }
  const dice = (2 * shared) / (ba.length + bigrams(b).length);
  return dice >= 0.6 ? dice : 0;
}

/**
 * How alike two pieces of text are, from 0 (no words in common) to 1 (the same words, in any order). Word based:
 * each word is paired with its best match on the other side, with part credit for near-identical words.
 * Used to rank suggestions for a person; nothing is ever decided automatically on this score alone.
 */
export function similarity(a: string | null | undefined, b: string | null | undefined): number {
  const wa = words(a);
  const wb = words(b);
  if (!wa.length || !wb.length) return 0;
  const best = (xs: string[], ys: string[]) => xs.reduce((sum, x) => sum + ys.reduce((top, y) => Math.max(top, wordScore(x, y)), 0), 0);
  return Math.min(1, (best(wa, wb) + best(wb, wa)) / (wa.length + wb.length));
}

/** The words of a normalised name that carry meaning ("and" is not one: "G and T" and "GT" are the same initials). */
const nameWords = (name: string) => name.split(" ").filter((t) => t && t !== "and");

/**
 * Words that say what trade a business is in, or where it is, without saying which business it is. A name made only
 * of these ("Melbourne", "Poultry Supplies") identifies nobody, so it is never enough to call two names the same.
 * The list is short on purpose: it covers the trades and places this business deals with, not every possible word.
 */
const GENERIC_NAME_WORDS = new Set([
  "the", "of", "for", "and",
  "chicken", "chickens", "poultry", "meat", "meats", "food", "foods", "farm", "farms", "fresh", "produce", "products", "quality",
  "supplies", "supply", "suppliers", "services", "service", "group", "holdings", "trading", "enterprises", "industries", "wholesale", "wholesalers",
  "distributors", "distribution", "transport", "freight", "logistics", "packaging", "cleaning", "plumbing", "electrical", "hire", "shop", "store",
  "trust", "family", "trustee", "accounts", "payable", "receivable", "department", "office", "branch",
  "australia", "australian", "australasia", "international", "national", "victoria", "victorian", "vic", "nsw", "qld", "melbourne", "sydney", "brisbane",
]);

/** True when the words are enough to say which business is meant: not just initials, and not only trade or place words. */
function identifies(tokens: string[]): boolean {
  return tokens.join("").length >= 4 && tokens.some((t) => !GENERIC_NAME_WORDS.has(t));
}

/** A near-identical spelling: a plural, a missing apostrophe-s, one mistyped letter. Two exact words of three is not that. */
const SAME_SPELLING = 0.85;

function sameNormalisedName(x: string, y: string): boolean {
  const tx = nameWords(x);
  const ty = nameWords(y);
  if (!tx.length || !ty.length) return false;
  if (tx.join("") === ty.join("")) return true; // "GT Chickens" and "G & T Chickens"
  // one name is the other with more on the end: "Hazeldene's" for "Hazeldene's Chicken Farm", a branch in brackets
  const [short, long] = tx.length <= ty.length ? [tx, ty] : [ty, tx];
  if (short.length < long.length && short.every((t, i) => long[i] === t) && identifies(short)) return true;
  return similarity(x, y) >= SAME_SPELLING;
}

/**
 * True when two printed names can be taken as the same business: the same once normalised, one the start of the
 * other ("G&T Chickens" and "G&T Chickens (Flemington)"), or the same but for spelling ("Hazeldene Chicken Farms").
 * Either half of a "trading as" name counts. Sharing a word is not enough: "G&T Chickens" and "G&T Holdings" are two
 * businesses, and so are "Melbourne Water" and "Melbourne Packaging". False when either name is missing, because no
 * name is no evidence.
 */
export function sameBusinessName(a: string | null | undefined, b: string | null | undefined): boolean {
  const va = nameVariants(a);
  const vb = nameVariants(b);
  return va.some((x) => vb.some((y) => sameNormalisedName(x, y)));
}

/**
 * Words found in the heading of a document rather than in anybody's name. A reader that cannot find the supplier's
 * name sometimes hands back the heading instead ("TAX INVOICE"), and that must never be matched to, or remembered as,
 * a supplier.
 */
const HEADING_WORDS = new Set([
  "tax", "invoice", "invoices", "statement", "credit", "debit", "note", "adjustment", "remittance", "advice", "delivery", "docket", "purchase", "order",
  "receipt", "quote", "quotation", "packing", "slip", "pro", "forma", "proforma", "copy", "original", "duplicate", "account", "sales", "customer",
  "supplier", "vendor", "bill", "to", "from", "of", "the", "and", "abn", "page", "no", "number", "recipient", "created", "rcti",
]);

/** True for text that is only the heading of a document ("Tax Invoice", "STATEMENT", "Credit Note 1234"), not a name. */
export function isDocumentHeading(s: string | null | undefined): boolean {
  if (typeof s !== "string") return false;
  const tokens = fold(s).replace(APOSTROPHES, "").replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean);
  return tokens.some((t) => HEADING_WORDS.has(t)) && tokens.every((t) => HEADING_WORDS.has(t) || /^\d+$/.test(t));
}

// ---------------------------------------------------------------------------------------------------------------------
// Line descriptions
// ---------------------------------------------------------------------------------------------------------------------
/** Words that, straight after a number, make it a weight or a quantity ("15 kg", "12 ctns", "3 hrs"). */
const UNITS = new Set([
  "kg", "kgs", "kilo", "kilos", "g", "gm", "gms", "gram", "grams", "mg", "t", "tonne", "tonnes",
  "l", "lt", "ltr", "ltrs", "litre", "litres", "liter", "liters", "ml", "kl",
  "ea", "each", "ctn", "ctns", "carton", "cartons", "box", "boxes", "bx", "pk", "pkt", "pkts", "pack", "packs",
  "pc", "pcs", "pce", "pces", "piece", "pieces", "doz", "dozen", "unit", "units", "bag", "bags", "roll", "rolls",
  "pallet", "pallets", "plt", "plts", "drum", "drums", "tray", "trays", "tub", "tubs", "btl", "btls", "bottle", "bottles",
  "can", "cans", "case", "cases", "hr", "hrs", "hour", "hours", "day", "days", "wk", "wks", "week", "weeks",
  "mth", "mths", "month", "months", "km", "kms", "m", "mm", "cm", "mtr", "mtrs", "metre", "metres", "meter", "meters",
  "kw", "kwh", "mj", "pct", "percent",
]);
/** Month and weekday words: always part of a date ("Rent Dec" and "Rent Jan" are the same kind of line). */
const DATE_WORDS = new Set([
  "january", "february", "march", "april", "june", "july", "august", "september", "october", "november", "december",
  "jan", "feb", "apr", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec",
  "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
  "mon", "tue", "tues", "wed", "thu", "thur", "thurs", "fri",
]);
/** These are ordinary words too ("sun dried", "may contain"), so they only count as a date when they sit beside a number. */
const DATE_WORDS_BESIDE_A_NUMBER = new Set(["mar", "may", "sat", "sun"]);
const DATE_MARK = "\u0001";

/** True for a token that is a number, a quantity or a reference rather than a product word. */
function isVariable(token: string): boolean {
  if (token === DATE_MARK) return true;
  if (/^\d+$/.test(token)) return true; // 12, 2026
  if (/^\d+(?:st|nd|rd|th)$/.test(token)) return true; // 1st, 14th
  if (/^x\d+$/.test(token) || /^\d+x$/.test(token)) return true; // x12, 12x
  const packed = /^\d+(?:x\d+)*([a-z]*)$/.exec(token); // 15kg, 2x5kg, 12x500ml
  if (packed && (packed[1] === "" || UNITS.has(packed[1]))) return true;
  return (token.match(/\d/g) || []).length >= 4; // docket and reference numbers: DN123456, INV00123
}

/**
 * An invoice line description reduced to the kind of thing it is, for remembering how such a line is coded:
 * lower case, punctuation gone, and everything that changes from one invoice to the next removed (stand-alone numbers,
 * dates, times, weights, quantities, docket numbers). Product words and short product codes ("A4") stay.
 * "Chicken Breast Fillets 15kg x 12" and "CHICKEN BREAST FILLETS 12.5 KG x 8" both give "chicken breast fillets".
 */
export function normaliseDescription(s: string | null | undefined): string {
  if (typeof s !== "string") return "";
  const text = fold(s)
    .replace(APOSTROPHES, "")
    // dates and times go first, while the slashes and colons that mark them are still there
    .replace(/\b\d{1,4}\s*[/.-]\s*\d{1,2}\s*[/.-]\s*\d{1,4}\b/g, ` ${DATE_MARK} `)
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\s*(?:am|pm)?(?![a-z0-9])/g, ` ${DATE_MARK} `)
    // "1,234.50" is one number, not three
    .replace(/(\d)[.,](?=\d)/g, "$1");
  const tokens = text.split(/[^a-z0-9\u0001]+/).filter(Boolean);
  const gone = tokens.map(isVariable);
  const numeric = tokens.map((t, i) => gone[i] && t !== DATE_MARK);

  // words that belong to a number or a date go with it; repeat until nothing more goes ("Fri 4 Dec": 4, then Dec, then Fri)
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < tokens.length; i++) {
      if (gone[i]) continue;
      const t = tokens[i];
      const before = i > 0 && gone[i - 1];
      const after = i < tokens.length - 1 && gone[i + 1];
      const drop =
        DATE_WORDS.has(t) ||
        (DATE_WORDS_BESIDE_A_NUMBER.has(t) && (before || after)) ||
        (UNITS.has(t) && i > 0 && numeric[i - 1]) || // the unit after a number: "15 kg"
        (t === "x" && (before || after)) || // "12 x 500g"
        (t === "to" && before && after); // "01/11/26 to 30/11/26"
      if (drop) {
        gone[i] = true;
        changed = true;
      }
    }
  }
  return tokens.filter((_, i) => !gone[i]).join(" ");
}
