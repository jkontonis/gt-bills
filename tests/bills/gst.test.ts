import { describe, expect, it } from "vitest";
import { allocateGst, findTaxCode, GST_RATE_PERCENT, gstAtRate, rateFor, splitInclusive, spreadGst, taxableAmountForGst } from "@/lib/bills/gst";
import { rng, taxCode } from "./helpers";

const total = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

describe("gstAtRate", () => {
  it("is 10% rounded half away from zero", () => {
    expect(GST_RATE_PERCENT).toBe(10);
    expect(gstAtRate(10000, 10)).toBe(1000);
    expect(gstAtRate(104, 10)).toBe(10);
    expect(gstAtRate(105, 10)).toBe(11); // 10.5 cents rounds up
    expect(gstAtRate(115, 10)).toBe(12); // 11.5 rounds up (a banker's round would give 12 too, 12.5 would not)
    expect(gstAtRate(125, 10)).toBe(13); // 12.5 rounds up, not to the even 12
    expect(gstAtRate(5, 10)).toBe(1);
    expect(gstAtRate(4, 10)).toBe(0);
    expect(gstAtRate(0, 10)).toBe(0);
  });

  it("is symmetric for negative amounts (a discount line)", () => {
    expect(gstAtRate(-105, 10)).toBe(-11);
    expect(gstAtRate(-104, 10)).toBe(-10);
    expect(gstAtRate(-10000, 10)).toBe(-1000);
    expect(Object.is(gstAtRate(-4, 10), 0)).toBe(true);
  });

  it("is zero at a zero rate and handles other rates exactly", () => {
    expect(gstAtRate(12345, 0)).toBe(0);
    expect(gstAtRate(10000, 12.5)).toBe(1250);
    expect(gstAtRate(100, 12.5)).toBe(13); // 12.5 cents rounds up
    expect(gstAtRate(10000, 15)).toBe(1500);
  });

  it("matches exact arithmetic on every amount up to $500", () => {
    for (let ex = 0; ex <= 50000; ex++) {
      // exact tenth, half away from zero, without floating point
      const expected = Math.floor(ex / 10) + (ex % 10 >= 5 ? 1 : 0);
      expect(gstAtRate(ex, 10)).toBe(expected);
      expect(gstAtRate(-ex, 10)).toBe(expected === 0 ? 0 : -expected);
    }
  });

  it("refuses anything that is not whole cents or a sensible rate", () => {
    expect(() => gstAtRate(10.5, 10)).toThrow(RangeError);
    expect(() => gstAtRate(NaN, 10)).toThrow(RangeError);
    expect(() => gstAtRate(100, -1)).toThrow(RangeError);
    expect(() => gstAtRate(100, NaN)).toThrow(RangeError);
    expect(() => gstAtRate(1e15, 10)).toThrow(RangeError);
  });
});

describe("splitInclusive", () => {
  it("takes one eleventh as GST at 10%", () => {
    expect(splitInclusive(11000, 10)).toEqual({ ex: 10000, gst: 1000 });
    expect(splitInclusive(100, 10)).toEqual({ ex: 91, gst: 9 });
    expect(splitInclusive(999, 10)).toEqual({ ex: 908, gst: 91 }); // 90.8 rounds to 91
    expect(splitInclusive(-11000, 10)).toEqual({ ex: -10000, gst: -1000 });
    expect(splitInclusive(5000, 0)).toEqual({ ex: 5000, gst: 0 });
  });

  it("always adds back to exactly what was given", () => {
    for (let inc = -30000; inc <= 30000; inc += 7) {
      const { ex, gst } = splitInclusive(inc, 10);
      expect(ex + gst).toBe(inc);
      // and the GST is within half a cent of a true eleventh
      expect(Math.abs(gst * 11 - inc)).toBeLessThanOrEqual(5.5 + 1e-9);
    }
  });
});

describe("taxableAmountForGst", () => {
  it("is ten times the GST at 10%", () => {
    expect(taxableAmountForGst(1000, 10)).toBe(10000);
    expect(taxableAmountForGst(-250, 10)).toBe(-2500);
    expect(taxableAmountForGst(125, 12.5)).toBe(1000);
    expect(() => taxableAmountForGst(100, 0)).toThrow(RangeError);
  });
});

describe("allocateGst", () => {
  it("works GST out per line when there is nothing to match", () => {
    expect(allocateGst([{ ex: 1000, ratePercent: 10 }, { ex: 2000, ratePercent: 0 }, { ex: 105, ratePercent: 10 }], null)).toEqual({ gst: [100, 0, 11], residual: 0 });
  });

  it("leaves lines alone when they already add up", () => {
    expect(allocateGst([{ ex: 1000, ratePercent: 10 }, { ex: 2000, ratePercent: 10 }], 300)).toEqual({ gst: [100, 200], residual: 0 });
  });

  it("the classic trap: three lines of $0.35 where the supplier rounded on the total", () => {
    // per line 3.5 cents rounds to 4 each (12 cents); on the $1.05 total it is 10.5, printed as 11
    const lines = [35, 35, 35].map((ex) => ({ ex, ratePercent: 10 }));
    expect(allocateGst(lines, null).gst).toEqual([4, 4, 4]);
    const r = allocateGst(lines, 11);
    expect(r.residual).toBe(0);
    expect(total(r.gst)).toBe(11);
    expect(r.gst).toEqual([3, 4, 4]); // one cent off the first of the equal lines
  });

  it("the other way: many small lines where the supplier's total GST is higher than the per-line sum", () => {
    // 20 lines of $0.14: 1.4 cents each rounds to 1 (20 cents), but 10% of $2.80 is 28 cents
    const lines = Array.from({ length: 20 }, () => ({ ex: 14, ratePercent: 10 }));
    const r = allocateGst(lines, 28);
    expect(r.residual).toBe(0);
    expect(total(r.gst)).toBe(28);
    expect(Math.max(...r.gst)).toBe(2);
    expect(Math.min(...r.gst)).toBe(1);
  });

  it("starts with the largest lines and only touches taxable ones", () => {
    const lines = [
      { ex: 1004, ratePercent: 10 }, // 100
      { ex: 99999, ratePercent: 0 }, // GST-free: never touched, however large
      { ex: 5004, ratePercent: 10 }, // 500
      { ex: 3004, ratePercent: 10 }, // 300
      { ex: 0, ratePercent: 10 }, // nothing to carry a cent
    ];
    const r = allocateGst(lines, 902);
    expect(r).toEqual({ gst: [100, 0, 501, 301, 0], residual: 0 });
    const down = allocateGst(lines, 899);
    expect(down).toEqual({ gst: [100, 0, 499, 300, 0], residual: 0 });
  });

  it("uses the size of a discount line, not its sign", () => {
    const lines = [
      { ex: 1000, ratePercent: 10 },
      { ex: -5000, ratePercent: 10 },
    ];
    expect(allocateGst(lines, -399)).toEqual({ gst: [100, -499], residual: 0 });
  });

  it("leaves a difference that is more than a cent a line alone and reports it", () => {
    const lines = [
      { ex: 1000, ratePercent: 10 },
      { ex: 2000, ratePercent: 10 },
    ];
    expect(allocateGst(lines, 303)).toEqual({ gst: [100, 200], residual: 3 });
    expect(allocateGst(lines, 250)).toEqual({ gst: [100, 200], residual: -50 });
    // exactly one cent a line is still spread
    expect(allocateGst(lines, 302)).toEqual({ gst: [101, 201], residual: 0 });
  });

  it("reports the whole GST as residual when no line can carry it", () => {
    expect(allocateGst([{ ex: 1000, ratePercent: 0 }], 100)).toEqual({ gst: [0], residual: 100 });
    expect(allocateGst([], 100)).toEqual({ gst: [], residual: 100 });
    expect(allocateGst([], 0)).toEqual({ gst: [], residual: 0 });
    expect(allocateGst([], null)).toEqual({ gst: [], residual: 0 });
  });

  it("randomised: sums to the target whenever residual is 0 and never moves a line by more than a cent", () => {
    const r = rng(20261214);
    let spread = 0;
    let left = 0;
    for (let n = 0; n < 600; n++) {
      const count = r.int(1, 30);
      const lines = Array.from({ length: count }, () => ({
        ex: r.chance(0.1) ? -r.int(1, 20000) : r.chance(0.05) ? 0 : r.int(1, r.chance(0.5) ? 300 : 500000),
        ratePercent: r.chance(0.7) ? 10 : 0,
      }));
      const computed = lines.map((l) => gstAtRate(l.ex, l.ratePercent));
      const taxable = lines.filter((l) => l.ratePercent > 0 && l.ex !== 0).length;
      // a target near the computed sum: usually within reach, sometimes well outside it
      const offset = r.chance(0.2) ? r.int(-3 * count - 5, 3 * count + 5) : r.int(-taxable, taxable);
      const target = total(computed) + offset;

      const out = allocateGst(lines, target);
      expect(out.gst).toHaveLength(count);
      out.gst.forEach((g, i) => {
        expect(Number.isInteger(g)).toBe(true);
        expect(Math.abs(g - computed[i])).toBeLessThanOrEqual(1);
        // a line that is not taxable is never touched
        if (lines[i].ratePercent === 0 || lines[i].ex === 0) expect(g).toBe(computed[i]);
      });
      if (out.residual === 0) {
        expect(total(out.gst)).toBe(target);
        spread++;
      } else {
        // left alone: nothing moved, and the residual is the whole difference
        expect(out.gst).toEqual(computed);
        expect(out.residual).toBe(offset);
        expect(Math.abs(offset)).toBeGreaterThan(taxable);
        left++;
      }
      // whenever the difference is within a cent a line, it is always spread
      if (Math.abs(offset) <= taxable) expect(out.residual).toBe(0);
      // the cents go to the largest taxable lines first
      const moved = out.gst.map((g, i) => (g !== computed[i] ? Math.abs(lines[i].ex) : null)).filter((v): v is number => v !== null);
      const untouched = out.gst.map((g, i) => (g === computed[i] && lines[i].ratePercent > 0 && lines[i].ex !== 0 ? Math.abs(lines[i].ex) : null)).filter((v): v is number => v !== null);
      if (moved.length && untouched.length) expect(Math.min(...moved)).toBeGreaterThanOrEqual(Math.max(...untouched));
    }
    // both outcomes were really exercised
    expect(spread).toBeGreaterThan(200);
    expect(left).toBeGreaterThan(30);
  });
});

describe("spreadGst", () => {
  it("spreads over the eligible lines by weight and checks its inputs", () => {
    expect(spreadGst([10, 20, 30], [1, 3, 2], [true, true, true], 62)).toEqual({ gst: [10, 21, 31], residual: 0 });
    expect(spreadGst([10, 20, 30], [1, 3, 2], [true, false, true], 62)).toEqual({ gst: [11, 20, 31], residual: 0 });
    expect(spreadGst([10, 20, 30], [1, 3, 2], [false, false, false], 61)).toEqual({ gst: [10, 20, 30], residual: 1 });
    expect(() => spreadGst([10], [1, 2], [true], 10)).toThrow(RangeError);
    expect(() => spreadGst([10.5], [1], [true], 10)).toThrow(RangeError);
  });

  it("does not change the list it was given", () => {
    const base = [10, 20];
    spreadGst(base, [1, 2], [true, true], 32);
    expect(base).toEqual([10, 20]);
  });
});

describe("rateFor", () => {
  const codes = [taxCode("NCG", 10), taxCode("NCF", 0), taxCode("ODD", null), taxCode("EXEMPT", null, { is_taxable: false })];

  it("gives the purchase rate of a known code", () => {
    expect(rateFor("NCG", codes)).toBe(10);
    expect(rateFor("NCF", codes)).toBe(0);
    expect(rateFor("ncg", codes)).toBe(10);
    expect(rateFor(" NCG ", codes)).toBe(10);
  });

  it("gives null for an unknown code, no code, or a taxable code with no rate", () => {
    expect(rateFor("XYZ", codes)).toBeNull();
    expect(rateFor(null, codes)).toBeNull();
    expect(rateFor("", codes)).toBeNull();
    expect(rateFor("ODD", codes)).toBeNull();
  });

  it("counts a code Reckon marks as not taxable as 0%", () => {
    expect(rateFor("EXEMPT", codes)).toBe(0);
  });

  it("gives null for a rate nothing can be worked out with", () => {
    for (const bad of [150, -10, Infinity, NaN]) expect(rateFor("BAD", [taxCode("BAD", bad, { is_taxable: true })]), String(bad)).toBeNull();
    expect(rateFor("TOP", [taxCode("TOP", 100)])).toBe(100);
  });

  it("prefers an exact match on the name over a case-insensitive one", () => {
    const both = [taxCode("gst", 0), taxCode("GST", 10)];
    expect(findTaxCode("GST", both)?.purchase_rate_percent).toBe(10);
    expect(findTaxCode("gst", both)?.purchase_rate_percent).toBe(0);
  });
});
