/**
 * Dates as they are printed on Australian invoices. The document reader hands back each date twice: exactly as printed
 * and as its own yyyy-mm-dd reading. A printed date is read here, day first, and wins over the reader's conversion,
 * which now and then swaps the day and the month ("03/04/26" is 3 April, never 4 March).
 *
 * Nothing here looks at the clock: "today" is always passed in (see melbourneToday for where it comes from).
 */

const DAY_MS = 86_400_000;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const pad = (n: number) => String(n).padStart(2, "0");

/** yyyy-mm-dd for a real calendar date, or null (31 February, month 13, a year no document carries). */
function iso(y: number, m: number, d: number): string | null {
  if (!(y >= 1900 && y <= 2199 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return null;
  const t = new Date(Date.UTC(y, m - 1, d));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== m - 1 || t.getUTCDate() !== d) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}

/** True for a real date written yyyy-mm-dd. */
export function isIsoDate(s: string | null | undefined): s is string {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  return iso(Number(s.slice(0, 4)), Number(s.slice(5, 7)), Number(s.slice(8, 10))) !== null;
}

function utc(isoDate: string): number {
  if (!isIsoDate(isoDate)) throw new RangeError(`Not a yyyy-mm-dd date: ${String(isoDate)}`);
  return Date.UTC(Number(isoDate.slice(0, 4)), Number(isoDate.slice(5, 7)) - 1, Number(isoDate.slice(8, 10)));
}

/** The date `days` after (or, when negative, before) a yyyy-mm-dd date. */
export function addDays(isoDate: string, days: number): string {
  if (!Number.isInteger(days)) throw new RangeError(`Not a whole number of days: ${String(days)}`);
  return new Date(utc(isoDate) + days * DAY_MS).toISOString().slice(0, 10);
}

/** Whole days from `from` to `to`: positive when `to` is later, negative when it is earlier. */
export function daysBetween(from: string, to: string): number {
  return Math.round((utc(to) - utc(from)) / DAY_MS);
}

/** A yyyy-mm-dd date the way people write it, "3 Dec 2026". Anything that is not a real date comes back unchanged. */
export function formatAuDate(isoDate: string | null | undefined): string {
  if (!isIsoDate(isoDate)) return isoDate ?? "";
  const month = MONTHS[Number(isoDate.slice(5, 7)) - 1];
  return `${Number(isoDate.slice(8, 10))} ${month[0].toUpperCase()}${month.slice(1)} ${isoDate.slice(0, 4)}`;
}

/** The calendar date in Melbourne at the moment `now` (the business's "today", whatever the server's own time zone). */
export function melbourneToday(now: Date): string {
  const parts = new Intl.DateTimeFormat("en-AU", { timeZone: "Australia/Melbourne", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

// ---------------------------------------------------------------------------------------------------------------------
// Reading printed dates
// ---------------------------------------------------------------------------------------------------------------------
// whole month words only, so "12 Mayfield Rd" and "3 Market St" are not dates
const MONTH_WORD = "(january|february|march|april|may|june|july|august|september|october|november|december|sept|jan|feb|mar|apr|jun|jul|aug|sep|oct|nov|dec)(?![a-z])\\.?";
const monthNumber = (word: string) => MONTHS.indexOf(word.slice(0, 3)) + 1;

/** A two-digit year lands in the century that puts it nearest today's year ("26" is 2026 for a long while yet). */
function fullYear(y: number, digits: number, today: string): number {
  if (digits !== 2) return y;
  const now = Number(today.slice(0, 4));
  return [1900 + y, 2000 + y, 2100 + y].sort((a, b) => Math.abs(a - now) - Math.abs(b - now) || a - b)[0];
}

/** With no year printed: the year that puts the date nearest today (an invoice from late December read in January is last year's). */
function nearestYear(m: number, d: number, today: string): string | null {
  const y = Number(today.slice(0, 4));
  const options = [y - 1, y, y + 1].map((yy) => iso(yy, m, d)).filter((v): v is string => v !== null);
  if (!options.length) return null;
  return options.sort((a, b) => Math.abs(daysBetween(today, a)) - Math.abs(daysBetween(today, b)) || (a < b ? -1 : 1))[0];
}

interface PrintedDate {
  iso: string;
  yearGuessed: boolean; // no year was printed, so the year is the one nearest today
}

/**
 * Reads the one date in a piece of printed text. Null when there is no date, when the date is impossible read day
 * first, or when the text holds two different dates (a period such as "01/11/26 to 30/11/26" is not one date).
 */
function readPrinted(text: string | null | undefined, today: string): PrintedDate | null {
  if (!isIsoDate(today)) throw new RangeError(`Not a yyyy-mm-dd date: ${String(today)}`);
  if (typeof text !== "string") return null;
  let s = text.toLowerCase().trim();
  if (!s) return null;

  const found = new Set<string>();
  let impossible = false;
  // each reader blanks out what it consumed, so "2026-12-01" is not read a second time as "26-12-01"
  const take = (re: RegExp, read: (m: string[]) => string | null) => {
    s = s.replace(re, (...args) => {
      const groups = args.slice(0, -2) as string[];
      const v = read(groups);
      if (v) found.add(v);
      else impossible = true;
      return `${groups[1] ?? ""} `;
    });
  };

  // 2026-12-01 (also with slashes or dots): year first is the one numeric form that is not day first
  take(/(^|[^\d])(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)/g, (m) => iso(Number(m[2]), Number(m[3]), Number(m[4])));
  // 01/12/2026, 1.12.26, 1-12-2026: day first, always. A "month" above 12 is refused, never turned around.
  take(/(^|[^\d])(\d{1,2})\s*[/.-]\s*(\d{1,2})\s*[/.-]\s*(\d{4}|\d{2})(?!\d)/g, (m) => iso(fullYear(Number(m[4]), m[4].length, today), Number(m[3]), Number(m[2])));
  // 1 Dec 2026, 1st of December 26, 01-Dec-26
  take(new RegExp(`(^|[^\\d])(\\d{1,2})(?:st|nd|rd|th)?(?:\\s+of)?[\\s./,-]*${MONTH_WORD}[\\s./,'-]*(\\d{4}|\\d{2})(?![\\d:])`, "g"), (m) =>
    iso(fullYear(Number(m[4]), m[4].length, today), monthNumber(m[3]), Number(m[2])),
  );
  // December 1, 2026 (the year must be there in full: "Dec 26" could be the 26th or the year)
  take(new RegExp(`(^|[^a-z])${MONTH_WORD}\\s*(\\d{1,2})(?:st|nd|rd|th)?[\\s,]+(\\d{4})(?!\\d)`, "g"), (m) => iso(Number(m[4]), monthNumber(m[2]), Number(m[3])));

  if (impossible || found.size > 1) return null;
  if (found.size === 1) return { iso: Array.from(found)[0], yearGuessed: false };

  // no year printed: "1 Dec", "Tue 1st December", or a bare "1/12" with nothing else around it
  let m = new RegExp(`(?:^|[^\\d])(\\d{1,2})(?:st|nd|rd|th)?(?:\\s+of)?[\\s./,-]*${MONTH_WORD}`).exec(s);
  if (m) {
    const v = nearestYear(monthNumber(m[2]), Number(m[1]), today);
    return v ? { iso: v, yearGuessed: true } : null;
  }
  m = /^(\d{1,2})\s*[/.]\s*(\d{1,2})$/.exec(s);
  if (m) {
    const v = nearestYear(Number(m[2]), Number(m[1]), today);
    return v ? { iso: v, yearGuessed: true } : null;
  }
  return null;
}

/**
 * Reads a date as printed on an Australian document and returns it as yyyy-mm-dd, or null when it cannot be read with
 * confidence. Numeric dates are day first ("03/04/26" is 3 April 2026); month names, two-digit years and a missing
 * year (taken as the year nearest `today`) are understood. Impossible dates ("31/02/2026", "12/25/2026") are refused.
 */
export function parseAuDate(printed: string | null | undefined, today: string): string | null {
  return readPrinted(printed, today)?.iso ?? null;
}

/**
 * Settles one date from the document reader. The printed text wins whenever it can be read day first; the reader's own
 * yyyy-mm-dd is used when the printed text is missing or cannot be read; null when neither is usable.
 * When no year is printed, the reader's year is kept if its day and month agree with the printed ones.
 */
export function resolveReaderDate(printed: string | null | undefined, readerIso: string | null | undefined, today: string): string | null {
  const given = isIsoDate(readerIso) ? readerIso : null;
  const p = readPrinted(printed, today);
  if (!p) return given;
  if (p.yearGuessed && given && given.slice(5) === p.iso.slice(5)) return given;
  return p.iso;
}
