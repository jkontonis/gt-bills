/**
 * Money helpers. Inside the app an amount is always a whole number of cents; dollars only exist at the edges (what the
 * document reader hands over, what a person types, what is shown on screen). Converting never goes through floating
 * point arithmetic: the digits are read as text, so 1.005 is one dollar and half a cent, not 1.00499999.
 */
import type { Cents } from "@/lib/types";

/** True for a whole, safely representable number of cents. */
export function isCents(v: unknown): v is Cents {
  return typeof v === "number" && Number.isSafeInteger(v);
}

/** The digits of a number as plain decimal text, or null when it is too large to be a real amount. */
function plainDigits(n: number): string | null {
  const s = String(n);
  if (!/e/i.test(s)) return s;
  // JavaScript only switches to exponent form below 0.000001 (nothing, in cents) or at 1e21 and above (not money)
  return /e-/i.test(s) ? "0" : null;
}

//                 (      sign             currency              sign          whole part            decimals     trailing -   )
const AMOUNT = /^(\()?\s*([-+−–])?\s*(?:AUD|AU\$|A\$|\$)?\s*([-+−–])?\s*(\d{1,3}(?:,\d{3})+|\d+)?(?:\.(\d*))?\s*(-)?\s*(\))?$/i;

/**
 * Dollars to whole cents, exactly. Accepts a number or text such as "1,234.50", "$12", "(12.00)" or "-12.00" (the last
 * two are negative). More than two decimals are rounded half away from zero ("12.345" is 1235 cents).
 * Returns null for nothing, for anything that is not clearly an amount, and for amounts too large to hold exactly.
 * Commas are only accepted as thousands separators, so "12,50" is refused rather than read as 1250 dollars.
 */
export function dollarsToCents(v: number | string | null | undefined): Cents | null {
  if (v === null || v === undefined) return null;
  let text: string;
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return null;
    const digits = plainDigits(v);
    if (digits === null) return null;
    text = digits;
  } else if (typeof v === "string") {
    text = v.trim();
  } else {
    return null;
  }
  if (!text) return null;

  const m = AMOUNT.exec(text);
  if (!m) return null;
  const [, open, sign1, sign2, whole, frac, trailingMinus, close] = m;
  if (!!open !== !!close) return null; // one bracket without the other
  if (sign1 && sign2) return null; // "+-12" is not an amount
  if (!whole && !frac) return null; // no digits at all ("$", "-", ".")

  const wholeDigits = (whole || "0").replace(/,/g, "");
  if (wholeDigits.length > 13) return null; // beyond what cents in a number can hold exactly
  const decimals = (frac || "").padEnd(3, "0");
  let cents = Number(wholeDigits) * 100 + Number(decimals.slice(0, 2));
  if (decimals.charCodeAt(2) >= 53) cents += 1; // third decimal is 5 or more: round away from zero
  if (!Number.isSafeInteger(cents)) return null;

  const isMinus = (s: string | undefined) => s === "-" || s === "−" || s === "–";
  const negative = !!open || isMinus(sign1) || isMinus(sign2) || !!trailingMinus;
  return negative && cents !== 0 ? -cents : cents;
}

/** Cents as a plain decimal with two places and no symbols: 123456 is "1234.56", -500 is "-5.00". */
export function centsToDollarString(cents: Cents): string {
  if (!isCents(cents)) throw new RangeError(`Not a whole number of cents: ${String(cents)}`);
  const abs = Math.abs(cents);
  const dollars = Math.floor(abs / 100);
  return `${cents < 0 ? "-" : ""}${dollars}.${String(abs % 100).padStart(2, "0")}`;
}

/** Cents for people: 123456 is "$1,234.56", -500 is "-$5.00". Nothing (or not a whole number of cents) gives "". */
export function formatMoney(cents: Cents | null | undefined): string {
  if (!isCents(cents)) return "";
  const abs = Math.abs(cents);
  const dollars = String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${cents < 0 ? "-" : ""}$${dollars}.${String(abs % 100).padStart(2, "0")}`;
}

/**
 * Adds up cents. Throws on anything that is not a whole number of cents: a fraction here means dollars slipped in
 * somewhere, and a total built on that must not reach the ledger.
 */
export function sumCents(values: readonly Cents[]): Cents {
  let total = 0;
  for (const v of values) {
    if (!isCents(v)) throw new RangeError(`Not a whole number of cents: ${String(v)}`);
    total += v;
  }
  if (!Number.isSafeInteger(total)) throw new RangeError("The total is too large to hold exactly.");
  return total;
}
