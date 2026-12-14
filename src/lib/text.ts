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

/** The name with spaces and "and" squeezed out, so "GT Chickens" and "G & T Chickens" compare equal. */
const compact = (name: string) => name.split(" ").filter((t) => t !== "and").join("");

/**
 * True when two business names plainly belong to different businesses: neither shares enough words with the other,
 * nor is one contained in the other. False when either name is missing (nothing to compare is not a difference).
 * Deliberately forgiving: it is a guard against a wild mismatch, not a test that two names are the same.
 */
export function namesPlainlyDifferent(a: string | null | undefined, b: string | null | undefined): boolean {
  const va = nameVariants(a);
  const vb = nameVariants(b);
  if (!va.length || !vb.length) return false;
  for (const x of va) {
    for (const y of vb) {
      if (similarity(x, y) >= 0.5) return false;
      const cx = compact(x);
      const cy = compact(y);
      if (cx === cy) return false;
      const [short, long] = cx.length <= cy.length ? [cx, cy] : [cy, cx];
      if (short.length >= 4 && long.includes(short)) return false;
    }
  }
  return true;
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
