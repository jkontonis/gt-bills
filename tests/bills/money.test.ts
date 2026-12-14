import { describe, expect, it } from "vitest";
import { centsToDollarString, dollarsToCents, formatMoney, isCents, sumCents } from "@/lib/money";

describe("dollarsToCents", () => {
  it("reads ordinary amounts exactly", () => {
    expect(dollarsToCents("12")).toBe(1200);
    expect(dollarsToCents("12.5")).toBe(1250);
    expect(dollarsToCents("12.50")).toBe(1250);
    expect(dollarsToCents("0.07")).toBe(7);
    expect(dollarsToCents(".5")).toBe(50);
    expect(dollarsToCents("12.")).toBe(1200);
    expect(dollarsToCents(12.5)).toBe(1250);
    expect(dollarsToCents(0)).toBe(0);
  });

  it("accepts thousands separators, a dollar sign and surrounding spaces", () => {
    expect(dollarsToCents("1,234.50")).toBe(123450);
    expect(dollarsToCents("$12")).toBe(1200);
    expect(dollarsToCents(" $ 1,234,567.89 ")).toBe(123456789);
    expect(dollarsToCents("AUD 99.95")).toBe(9995);
    expect(dollarsToCents("A$5")).toBe(500);
  });

  it("reads brackets, a leading minus and a trailing minus as negative", () => {
    expect(dollarsToCents("(12.00)")).toBe(-1200);
    expect(dollarsToCents("-12.00")).toBe(-1200);
    expect(dollarsToCents("-$12.00")).toBe(-1200);
    expect(dollarsToCents("$-12.00")).toBe(-1200);
    expect(dollarsToCents("12.00-")).toBe(-1200);
    expect(dollarsToCents("−12.00")).toBe(-1200); // a typeset minus sign
    expect(dollarsToCents(-12)).toBe(-1200);
  });

  it("rounds a third decimal half away from zero, on the digits and not on the float", () => {
    expect(dollarsToCents("12.345")).toBe(1235);
    expect(dollarsToCents("12.344")).toBe(1234);
    expect(dollarsToCents("-12.345")).toBe(-1235);
    expect(dollarsToCents("0.005")).toBe(1);
    expect(dollarsToCents("0.0049999")).toBe(0);
    // 1.005 is stored as 1.00499999999999989... and a float round would give 100
    expect(dollarsToCents(1.005)).toBe(101);
    expect(dollarsToCents(-1.005)).toBe(-101);
    // the float that 0.1 + 0.2 really is
    expect(dollarsToCents(0.1 + 0.2)).toBe(30);
    expect(dollarsToCents(1234.565)).toBe(123457);
  });

  it("never returns negative zero", () => {
    expect(Object.is(dollarsToCents("-0.00"), 0)).toBe(true);
    expect(Object.is(dollarsToCents("(0.001)"), 0)).toBe(true);
    expect(Object.is(dollarsToCents(-0), 0)).toBe(true);
  });

  it("gives null for nothing and for anything that is not clearly an amount", () => {
    for (const v of [null, undefined, "", "   ", "abc", "$", "-", ".", "12,50", "1,2", "1,23,456", "1.2.3", "12 34", "+-5", "(12", "12)", "12.00 CR", "1e3", "twelve", "12%"]) {
      expect(dollarsToCents(v), String(v)).toBeNull();
    }
    expect(dollarsToCents(NaN)).toBeNull();
    expect(dollarsToCents(Infinity)).toBeNull();
    expect(dollarsToCents(-Infinity)).toBeNull();
    expect(dollarsToCents(1e21)).toBeNull();
    expect(dollarsToCents("99999999999999.00")).toBeNull(); // too large to hold exactly
    // not a number or a string at all (a reader that put an object where an amount belongs)
    expect(dollarsToCents({} as unknown as string)).toBeNull();
    expect(dollarsToCents(true as unknown as number)).toBeNull();
  });

  it("treats numbers too small to print as zero", () => {
    expect(dollarsToCents(1e-7)).toBe(0);
  });

  it("agrees with exact integer arithmetic for every cent up to $200", () => {
    for (let c = -20000; c <= 20000; c++) {
      const asNumber = c / 100;
      expect(dollarsToCents(asNumber)).toBe(c);
      expect(dollarsToCents(asNumber.toFixed(2))).toBe(c);
    }
  });
});

describe("formatMoney and friends", () => {
  it("formats with a dollar sign, thousands commas and two decimals", () => {
    expect(formatMoney(123456)).toBe("$1,234.56");
    expect(formatMoney(-500)).toBe("-$5.00");
    expect(formatMoney(0)).toBe("$0.00");
    expect(formatMoney(5)).toBe("$0.05");
    expect(formatMoney(-5)).toBe("-$0.05");
    expect(formatMoney(100000000)).toBe("$1,000,000.00");
    expect(formatMoney(99999)).toBe("$999.99");
  });

  it("gives an empty string for nothing or for a fraction of a cent", () => {
    expect(formatMoney(null)).toBe("");
    expect(formatMoney(undefined)).toBe("");
    expect(formatMoney(12.5)).toBe("");
    expect(formatMoney(NaN)).toBe("");
  });

  it("writes plain decimals for the edges", () => {
    expect(centsToDollarString(123456)).toBe("1234.56");
    expect(centsToDollarString(-500)).toBe("-5.00");
    expect(centsToDollarString(7)).toBe("0.07");
    expect(() => centsToDollarString(1.5)).toThrow(RangeError);
  });

  it("round-trips through text", () => {
    for (const c of [0, 1, -1, 99, 100, 101, 123456, -987654321]) {
      expect(dollarsToCents(centsToDollarString(c))).toBe(c);
      expect(dollarsToCents(formatMoney(c))).toBe(c);
    }
  });

  it("adds cents and refuses anything that is not whole cents", () => {
    expect(sumCents([])).toBe(0);
    expect(sumCents([100, 250, -50])).toBe(300);
    expect(() => sumCents([100, 0.5])).toThrow(RangeError);
    expect(() => sumCents([100, NaN])).toThrow(RangeError);
    expect(isCents(100)).toBe(true);
    expect(isCents(100.5)).toBe(false);
    expect(isCents("100")).toBe(false);
  });
});
