/**
 * Money, quantities, dates and times as qbXML writes them.
 *
 * Money is whole cents in a `number` everywhere in the app and a plain decimal string ("1234.50", "-12.05") in qbXML.
 * The two are converted with integer and string arithmetic only: a dollar amount never passes through a float.
 */

import type { Cents } from "@/lib/types";

/** Whole cents to a qbXML amount: two decimals, no thousands separators, a leading minus for negatives. */
export function centsToAmount(cents: Cents): string {
  if (typeof cents !== "number" || !Number.isSafeInteger(cents)) {
    throw new RangeError(`${String(cents)} is not a whole number of cents`);
  }
  const abs = Math.abs(cents);
  const dollars = Math.floor(abs / 100);
  const rest = abs % 100;
  return `${cents < 0 ? "-" : ""}${dollars}.${rest < 10 ? "0" : ""}${rest}`;
}

/**
 * A qbXML amount to whole cents, or null when the text is not an amount we can read exactly.
 * Accepts an optional sign, digits and up to two decimals ("12", "12.5", "-12.05"). Extra decimals are only accepted
 * when they are zeros ("12.500"); anything else (separators, currency signs, exponents, a third real decimal) is
 * refused rather than rounded.
 */
export function amountToCents(text: string): Cents | null {
  const m = /^([+-]?)(\d{1,15})(?:\.(\d+))?$/.exec(text.trim());
  if (!m) return null;
  const decimals = m[3] ?? "";
  if (decimals.length > 2 && /[^0]/.test(decimals.slice(2))) return null;
  const cents = Number(m[2]) * 100 + Number((decimals + "00").slice(0, 2));
  if (!Number.isSafeInteger(cents)) return null;
  return m[1] === "-" && cents !== 0 ? -cents : cents;
}

/** What qbXML takes for a quantity: up to 13 digits, then up to five decimal places. */
const PLAIN_QUANTITY = /^-?\d{1,13}(\.\d{1,5})?$/;

/**
 * A number carries fifteen significant decimal digits faithfully and no more. Past that, two different figures can be
 * one and the same number (76,180,508,647.76 and 76,180,508,647.75999 are), so there is no telling which was meant.
 */
function withinFifteenDigits(text: string): boolean {
  return text.replace(/^-?0*\.?0*/, "").replace(".", "").length <= 15;
}

/**
 * A quantity as a plain decimal with at most five decimal places and no exponent ("12", "0.25", "-3.5"), or null when
 * the number cannot be written that way. Float noise is forgiven (0.1 + 0.2 is written "0.3"); a real sixth decimal
 * (one third, say) is not, because writing it would mean rounding somebody's figure without telling them.
 *
 * Two steps, neither of which measures "close enough" in proportion to the size of the quantity:
 *   1. The number as JavaScript itself prints it is the shortest decimal that means this number and no other. If that
 *      has five decimal places or fewer, it is the answer, digit for digit what was typed.
 *   2. Otherwise the number is rounded to five places and the result read back. It is accepted only if it differs
 *      from the quantity by no more than float arithmetic leaves behind: two parts in 2^52 of the quantity (a unit
 *      or two in its last binary place; 1e-11 for small quantities, where a subtraction can leave more), and always
 *      less than 1e-9, a ten-thousandth of the last decimal place written.
 * Either way the answer must fit in fifteen significant digits (see above); a whole number is exempt, being exact.
 *
 * What that guarantees: a figure with up to ten decimal places and up to fifteen significant digits is either written
 * exactly as it was given or refused, whatever its size, and anything written is within a billionth of the number that
 * came in. (An earlier version allowed a difference in proportion to the quantity, which grew to half a unit of the
 * fifth decimal at 500,000 and so rounded 1,234,567.123456 without a word.)
 */
export function formatQuantity(quantity: number): string | null {
  if (typeof quantity !== "number" || !Number.isFinite(quantity)) return null;
  if (quantity === 0) return "0"; // also minus zero
  if (Number.isInteger(quantity)) {
    const text = String(quantity);
    return Number.isSafeInteger(quantity) && PLAIN_QUANTITY.test(text) ? text : null;
  }
  const exact = String(quantity);
  if (PLAIN_QUANTITY.test(exact)) return withinFifteenDigits(exact) ? exact : null;

  const whole = Math.round(quantity * 100000);
  if (!Number.isSafeInteger(whole)) return null;
  const abs = Math.abs(whole);
  const units = Math.floor(abs / 100000);
  const fraction = String(abs % 100000).padStart(5, "0").replace(/0+$/, "");
  const text = `${whole < 0 ? "-" : ""}${units}${fraction ? `.${fraction}` : ""}`;
  if (!PLAIN_QUANTITY.test(text) || !withinFifteenDigits(text)) return null;

  const off = Math.abs(Number(text) - quantity);
  const noise = Math.max(1e-11, Math.abs(quantity) * Number.EPSILON * 2);
  if (off > noise || off >= 1e-9) return null;
  return text;
}

/** True for a real calendar date written yyyy-mm-dd (so not 2026-02-30). */
export function isIsoDate(text: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (y < 1 || mo < 1 || mo > 12 || d < 1) return false;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return d <= days[mo - 1];
}

/**
 * True for a qbXML date-time: `yyyy-mm-ddThh:mm:ss`, optionally followed by a `+hh:mm` / `-hh:mm` offset.
 * A bare date is accepted too (Reckon's own FAQ filters on `<FromModifiedDate>2017-01-01</FromModifiedDate>`).
 * `Z` and fractional seconds are not qbXML and are refused here; `toQbDateTime` converts them.
 */
export function isQbDateTime(text: string): boolean {
  if (isIsoDate(text)) return true;
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:([+-])(\d{2}):(\d{2}))?$/.exec(text);
  if (!m || !isIsoDate(m[1])) return false;
  if (Number(m[2]) > 23 || Number(m[3]) > 59 || Number(m[4]) > 59) return false;
  if (m[5] && (Number(m[6]) > 14 || Number(m[7]) > 59)) return false;
  return true;
}

/**
 * An ISO date-time as the app holds it ("2026-12-01T03:04:05.123Z", "2026-12-01T13:04:05+10:00") to the form qbXML
 * takes, or null when the text is not a date-time. `Z` becomes `+00:00` and fractions of a second are dropped (rounding
 * down is the safe direction for a "changed since" filter: it can only ask for slightly more). A bare date and a
 * date-time without an offset pass through untouched; Reckon reads those in its own local time.
 */
export function toQbDateTime(text: string): string | null {
  if (isIsoDate(text)) return text;
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})?$/.exec(text);
  if (!m) return null;
  const out = m[1] + (m[2] === "Z" ? "+00:00" : (m[2] ?? ""));
  return isQbDateTime(out) ? out : null;
}
