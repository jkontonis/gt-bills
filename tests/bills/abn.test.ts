import { describe, expect, it } from "vitest";
import { formatAbn, isValidAbn, normaliseAbn } from "@/lib/abn";

describe("normaliseAbn", () => {
  it("pulls the 11 digits out of the usual ways an ABN is printed", () => {
    expect(normaliseAbn("51 824 753 556")).toBe("51824753556");
    expect(normaliseAbn("51824753556")).toBe("51824753556");
    expect(normaliseAbn("ABN: 51 824 753 556")).toBe("51824753556");
    expect(normaliseAbn("A.B.N. 51-824-753-556")).toBe("51824753556");
    expect(normaliseAbn("ABN 51.824.753.556 (GST registered)")).toBe("51824753556");
    expect(normaliseAbn("51 824 753 556")).toBe("51824753556");
  });

  it("keeps an ABN apart from an ACN or phone number printed beside it", () => {
    expect(normaliseAbn("ABN 51 824 753 556 ACN 004 085 616")).toBe("51824753556");
    expect(normaliseAbn("Ph (03) 9376 1234 ABN 51 824 753 556")).toBe("51824753556");
  });

  it("gives null when there is not exactly one 11-digit number", () => {
    for (const v of [null, undefined, "", "ABN", "51 824 753 55", "51 824 753 5566", "abc", "ACN 004 085 616"]) expect(normaliseAbn(v), String(v)).toBeNull();
    // two different 11-digit numbers, neither or both of them valid
    expect(normaliseAbn("12345678901 / 10987654321")).toBeNull();
    expect(normaliseAbn("51824753556 / 53004085616")).toBeNull();
    // two, but only one is a real ABN
    expect(normaliseAbn("12345678901 / 51824753556")).toBe("51824753556");
  });
});

describe("isValidAbn", () => {
  it("accepts real ABNs", () => {
    // 51 824 753 556 is the ATO's own worked example
    for (const abn of ["51 824 753 556", "51824753556", "53 004 085 616", "33 051 775 556", "ABN 88 000 014 675"]) expect(isValidAbn(abn), abn).toBe(true);
  });

  it("works the ATO example through by hand", () => {
    // take 1 from the first digit: 4 1 8 2 4 7 5 3 5 5 6, times 10 1 3 5 7 9 11 13 15 17 19
    const sum = 4 * 10 + 1 * 1 + 8 * 3 + 2 * 5 + 4 * 7 + 7 * 9 + 5 * 11 + 3 * 13 + 5 * 15 + 5 * 17 + 6 * 19;
    expect(sum).toBe(534);
    expect(sum % 89).toBe(0);
  });

  it("rejects numbers that fail the checksum", () => {
    for (const abn of ["51 824 753 557", "15 824 753 556", "51 824 735 556", "12 345 678 901", "11 111 111 111", "00 000 000 000"]) expect(isValidAbn(abn), abn).toBe(false);
  });

  it("catches every single-digit misread of a valid ABN", () => {
    const good = "51824753556";
    for (let i = 0; i < 11; i++) {
      for (let d = 0; d <= 9; d++) {
        if (String(d) === good[i]) continue;
        const bad = good.slice(0, i) + d + good.slice(i + 1);
        expect(isValidAbn(bad), bad).toBe(false);
      }
    }
  });

  it("rejects a number that starts with zero even when the sum happens to work", () => {
    // 0 followed by ten digits whose weighted sum is 10 more than a multiple of 89
    const candidates: string[] = [];
    for (let n = 0; n < 2000 && candidates.length === 0; n++) {
      const rest = String(n).padStart(10, "0");
      const weights = [1, 3, 5, 7, 9, 11, 13, 15, 17, 19];
      const s = rest.split("").reduce((a, ch, i) => a + Number(ch) * weights[i], -10);
      if (s % 89 === 0) candidates.push("0" + rest);
    }
    expect(candidates.length).toBe(1);
    expect(isValidAbn(candidates[0])).toBe(false);
  });

  it("rejects anything that is not 11 digits", () => {
    for (const v of [null, undefined, "", "51 824 753", "not an abn"]) expect(isValidAbn(v)).toBe(false);
  });
});

describe("formatAbn", () => {
  it("groups the digits 2-3-3-3", () => {
    expect(formatAbn("51824753556")).toBe("51 824 753 556");
    expect(formatAbn("ABN 51-824-753-556")).toBe("51 824 753 556");
  });
  it("hands back anything else trimmed and unchanged", () => {
    expect(formatAbn(" 1234 ")).toBe("1234");
    expect(formatAbn(null)).toBe("");
  });
});
