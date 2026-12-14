/**
 * GST arithmetic, in whole cents.
 *
 * Suppliers round GST in different places: some per line, some once on the invoice total. Reckon is sent an explicit
 * GST amount for every line, so the bill it creates has to add up to the printed total to the cent whichever way the
 * supplier rounded. `allocateGst` works the GST out per line and then nudges lines by a cent until they add up to
 * the GST printed on the document. It never moves a line by more than one cent, and never hides a real difference.
 */
import type { Cents, ReckonTaxCode } from "@/lib/types";

/** The GST rate set by law. Used when the tax-code list copied from Reckon cannot supply the rate. */
export const GST_RATE_PERCENT = 10;

/** Amounts beyond a billion dollars are not bills; the limit also keeps every product below exactly representable. */
export const MAX_CENTS = 100_000_000_000;

/**
 * True for a whole number of cents that GST can be worked out on exactly (up to a billion dollars either way).
 * Callers that take figures from a document or a person test with this first, so that an absurd figure (a barcode read
 * as an amount) becomes something to point out, not an exception.
 */
export function isWorkableCents(v: unknown): v is Cents {
  return typeof v === "number" && Number.isSafeInteger(v) && Math.abs(v) <= MAX_CENTS;
}

function checkCents(v: Cents, what: string): void {
  if (!isWorkableCents(v)) throw new RangeError(`${what} is not a usable whole number of cents: ${String(v)}`);
}

/** The rate in thousandths of a percent, as a whole number, so a rate like 12.5 stays exact. */
function milliRate(ratePercent: number): number {
  if (!Number.isFinite(ratePercent) || ratePercent < 0 || ratePercent > 100) throw new RangeError(`Not a usable tax rate: ${String(ratePercent)}`);
  return Math.round(ratePercent * 1000);
}

/** numerator / denominator for whole numbers, rounded half away from zero. */
function divideRounded(numerator: number, denominator: number): number {
  if (!Number.isSafeInteger(numerator)) throw new RangeError("The amount is too large to work GST out exactly.");
  const n = Math.abs(numerator);
  let q = Math.floor(n / denominator);
  if ((n - q * denominator) * 2 >= denominator) q += 1;
  return numerator < 0 && q !== 0 ? -q : q;
}

/** GST on an amount that excludes it, rounded half away from zero (1.05 at 10% is 11 cents; -1.05 is -11). */
export function gstAtRate(exCents: Cents, ratePercent: number): Cents {
  checkCents(exCents, "The amount");
  return divideRounded(exCents * milliRate(ratePercent), 100_000);
}

/**
 * Splits an amount that includes GST. The GST is rounded (one eleventh at 10%) and the rest is the amount excluding
 * GST, so the two always add back to exactly what was given.
 */
export function splitInclusive(incCents: Cents, ratePercent: number): { ex: Cents; gst: Cents } {
  checkCents(incCents, "The amount");
  const rate = milliRate(ratePercent);
  const gst = divideRounded(incCents * rate, 100_000 + rate);
  return { ex: incCents - gst, gst };
}

/**
 * The amount excluding GST that a given GST amount belongs to, at a rate above zero: 10 times the GST at 10%.
 * Used to work out how much of a mixed invoice was taxable when only the GST total is known.
 */
export function taxableAmountForGst(gstCents: Cents, ratePercent: number): Cents {
  checkCents(gstCents, "The GST");
  const rate = milliRate(ratePercent);
  if (rate === 0) throw new RangeError("A rate of zero has no GST to work back from.");
  return divideRounded(gstCents * 100_000, rate);
}

/**
 * Brings per-line GST into agreement with a target total. When the difference is no more than one cent per eligible
 * line, it is spread a cent at a time starting with the heaviest line (ties: the earlier line). A larger difference is
 * not rounding, so nothing is touched and the whole difference comes back as `residual` (target minus what the lines
 * add up to). With no target nothing moves and the residual is 0.
 */
export function spreadGst(base: readonly Cents[], weights: readonly Cents[], eligible: readonly boolean[], targetGstCents: Cents | null): { gst: Cents[]; residual: Cents } {
  if (weights.length !== base.length || eligible.length !== base.length) throw new RangeError("The GST, weight and eligibility lists must be the same length.");
  base.forEach((v) => checkCents(v, "The GST"));
  const gst = base.slice();
  if (targetGstCents === null) return { gst, residual: 0 };
  checkCents(targetGstCents, "The GST total");

  const diff = targetGstCents - gst.reduce((a, b) => a + b, 0);
  if (diff === 0) return { gst, residual: 0 };
  const order = base
    .map((_, i) => i)
    .filter((i) => eligible[i])
    .sort((a, b) => Math.abs(weights[b]) - Math.abs(weights[a]) || a - b);
  if (Math.abs(diff) > order.length) return { gst, residual: diff };
  const step = diff > 0 ? 1 : -1;
  for (let k = 0; k < Math.abs(diff); k++) gst[order[k]] += step;
  return { gst, residual: 0 };
}

/**
 * GST for each line at its own rate, then nudged to add up to the GST printed on the document.
 * A line is taxable when its rate is above zero and its amount is not zero; only taxable lines are ever adjusted, each
 * by one cent at most, the largest amounts first. See spreadGst for what happens when the difference is too big.
 */
export function allocateGst(lines: ReadonlyArray<{ ex: Cents; ratePercent: number }>, targetGstCents: Cents | null): { gst: Cents[]; residual: Cents } {
  const base = lines.map((l) => gstAtRate(l.ex, l.ratePercent));
  return spreadGst(
    base,
    lines.map((l) => l.ex),
    lines.map((l) => l.ratePercent > 0 && l.ex !== 0),
    targetGstCents,
  );
}

/** Finds a tax code by its Reckon name. Names are matched exactly first, then without regard to case. */
export function findTaxCode(taxCode: string | null | undefined, taxCodes: readonly ReckonTaxCode[]): ReckonTaxCode | null {
  if (typeof taxCode !== "string" || !taxCode.trim()) return null;
  const name = taxCode.trim();
  return taxCodes.find((t) => t.name === name) ?? taxCodes.find((t) => t.name.toLowerCase() === name.toLowerCase()) ?? null;
}

/**
 * The purchase GST rate of a tax code, in percent: 10 for NCG, 0 for NCF. Null when the code is not in the list, or
 * when Reckon gave no rate for a code it marks as taxable (the rate is then genuinely unknown and must not be guessed).
 * A code Reckon marks as not taxable has no tax to work out, so it counts as 0. A rate outside 0 to 100 is not a rate
 * anything here can work with, and counts as unknown.
 */
export function rateFor(taxCode: string | null | undefined, taxCodes: readonly ReckonTaxCode[]): number | null {
  const code = findTaxCode(taxCode, taxCodes);
  if (!code) return null;
  const rate = code.purchase_rate_percent;
  if (typeof rate === "number" && Number.isFinite(rate)) return rate >= 0 && rate <= 100 ? rate : null;
  return code.is_taxable ? null : 0;
}
