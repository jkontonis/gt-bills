import { describe, expect, it } from "vitest";
import { addDays, daysBetween, formatAuDate, isIsoDate, melbourneToday, parseAuDate, resolveReaderDate } from "@/lib/dates";

const TODAY = "2026-12-14";

describe("isIsoDate", () => {
  it("accepts real dates only", () => {
    expect(isIsoDate("2026-12-14")).toBe(true);
    expect(isIsoDate("2028-02-29")).toBe(true);
    for (const v of [null, undefined, "", "2026-02-30", "2027-02-29", "2026-13-01", "2026-00-10", "2026-1-5", "14/12/2026", "2026-12-14T00:00:00Z", "0026-12-14"]) {
      expect(isIsoDate(v), String(v)).toBe(false);
    }
  });
});

describe("parseAuDate", () => {
  it("reads numeric dates day first", () => {
    expect(parseAuDate("03/04/2026", TODAY)).toBe("2026-04-03");
    expect(parseAuDate("3/4/2026", TODAY)).toBe("2026-04-03");
    expect(parseAuDate("01/12/2026", TODAY)).toBe("2026-12-01");
    expect(parseAuDate("1.12.2026", TODAY)).toBe("2026-12-01");
    expect(parseAuDate("1-12-2026", TODAY)).toBe("2026-12-01");
    expect(parseAuDate("Invoice date: 08/12/2026", TODAY)).toBe("2026-12-08");
    expect(parseAuDate("08/12/2026 10:30 AM", TODAY)).toBe("2026-12-08");
  });

  it("puts two-digit years in the century nearest today", () => {
    expect(parseAuDate("03/04/26", TODAY)).toBe("2026-04-03");
    expect(parseAuDate("31/12/25", TODAY)).toBe("2025-12-31");
    expect(parseAuDate("01/01/27", TODAY)).toBe("2027-01-01");
    expect(parseAuDate("01/07/99", TODAY)).toBe("1999-07-01");
    expect(parseAuDate("1 Jul 99", TODAY)).toBe("1999-07-01");
  });

  it("reads month names in the forms invoices use", () => {
    expect(parseAuDate("3 April 2026", TODAY)).toBe("2026-04-03");
    expect(parseAuDate("3rd Apr 2026", TODAY)).toBe("2026-04-03");
    expect(parseAuDate("03-Apr-26", TODAY)).toBe("2026-04-03");
    expect(parseAuDate("03 APR 2026", TODAY)).toBe("2026-04-03");
    expect(parseAuDate("Thursday, 3 December 2026", TODAY)).toBe("2026-12-03");
    expect(parseAuDate("1st of September, 2026", TODAY)).toBe("2026-09-01");
    expect(parseAuDate("14 Sept 2026", TODAY)).toBe("2026-09-14");
    expect(parseAuDate("December 3, 2026", TODAY)).toBe("2026-12-03");
    expect(parseAuDate("Dec. 3 2026", TODAY)).toBe("2026-12-03");
    expect(parseAuDate("3Dec2026", TODAY)).toBe("2026-12-03");
  });

  it("reads a year-first date as written", () => {
    expect(parseAuDate("2026-12-01", TODAY)).toBe("2026-12-01");
    expect(parseAuDate("2026/12/01", TODAY)).toBe("2026-12-01");
  });

  it("takes the year nearest today when none is printed", () => {
    expect(parseAuDate("3 Dec", TODAY)).toBe("2026-12-03");
    expect(parseAuDate("Tue 1st December", TODAY)).toBe("2026-12-01");
    expect(parseAuDate("8/12", TODAY)).toBe("2026-12-08");
    // an invoice from late December read in the first days of January is last year's
    expect(parseAuDate("28 Dec", "2027-01-03")).toBe("2026-12-28");
    // and a due date in early January read in December is next year's
    expect(parseAuDate("15 Jan", TODAY)).toBe("2027-01-15");
  });

  it("refuses impossible dates rather than turning them around", () => {
    expect(parseAuDate("31/02/2026", TODAY)).toBeNull();
    expect(parseAuDate("29/02/2027", TODAY)).toBeNull();
    expect(parseAuDate("12/25/2026", TODAY)).toBeNull(); // month first: not an Australian date
    expect(parseAuDate("00/12/2026", TODAY)).toBeNull();
    expect(parseAuDate("32/01/2026", TODAY)).toBeNull();
    expect(parseAuDate("31 June 2026", TODAY)).toBeNull();
    expect(parseAuDate("2026-13-01", TODAY)).toBeNull();
  });

  it("refuses text with no date, a partial date, or two different dates", () => {
    for (const v of [null, undefined, "", "   ", "soon", "December 2026", "Dec 26", "12 Mayfield Road", "3 Market St", "30 days", "01/12/202", "01/11/2026 to 30/11/2026"]) {
      expect(parseAuDate(v, TODAY), String(v)).toBeNull();
    }
  });

  it("accepts the same date written twice", () => {
    expect(parseAuDate("03/12/2026 (3 December 2026)", TODAY)).toBe("2026-12-03");
  });

  it("needs a real today", () => {
    expect(() => parseAuDate("3 Dec", "today")).toThrow(RangeError);
  });
});

describe("resolveReaderDate", () => {
  it("lets the printed date win when the reader swapped day and month", () => {
    expect(resolveReaderDate("03/04/26", "2026-03-04", TODAY)).toBe("2026-04-03");
    expect(resolveReaderDate("01/12/2026", "2026-01-12", TODAY)).toBe("2026-12-01");
  });

  it("agrees with the reader when both say the same", () => {
    expect(resolveReaderDate("3 Dec 2026", "2026-12-03", TODAY)).toBe("2026-12-03");
  });

  it("falls back to the reader's date when the printed text is missing or unreadable", () => {
    expect(resolveReaderDate(null, "2026-12-03", TODAY)).toBe("2026-12-03");
    expect(resolveReaderDate("", "2026-12-03", TODAY)).toBe("2026-12-03");
    expect(resolveReaderDate("see above", "2026-12-03", TODAY)).toBe("2026-12-03");
    // a month-first date cannot be read day first, so the reader's own reading stands
    expect(resolveReaderDate("12/25/2026", "2026-12-25", TODAY)).toBe("2026-12-25");
    expect(resolveReaderDate("01/11/2026 to 30/11/2026", "2026-11-30", TODAY)).toBe("2026-11-30");
  });

  it("keeps the reader's year when none is printed and the day and month agree", () => {
    expect(resolveReaderDate("14 Dec", "2025-12-14", TODAY)).toBe("2025-12-14");
    // the day and month do not agree: the printed text wins, with the nearest year
    expect(resolveReaderDate("14 Dec", "2025-12-04", TODAY)).toBe("2026-12-14");
  });

  it("gives null when neither is usable", () => {
    expect(resolveReaderDate(null, null, TODAY)).toBeNull();
    expect(resolveReaderDate("n/a", "2026-02-30", TODAY)).toBeNull();
    expect(resolveReaderDate(undefined, "03/12/2026", TODAY)).toBeNull();
  });
});

describe("date arithmetic", () => {
  it("adds days across month, year and leap-day boundaries", () => {
    expect(addDays("2026-12-14", 30)).toBe("2027-01-13");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2028-02-28", 1)).toBe("2028-02-29");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
    expect(addDays("2026-12-14", 0)).toBe("2026-12-14");
    expect(() => addDays("14/12/2026", 1)).toThrow(RangeError);
    expect(() => addDays("2026-12-14", 1.5)).toThrow(RangeError);
  });

  it("counts whole days between dates, signed", () => {
    expect(daysBetween("2026-12-14", "2026-12-14")).toBe(0);
    expect(daysBetween("2026-12-01", "2026-12-14")).toBe(13);
    expect(daysBetween("2026-12-14", "2026-12-01")).toBe(-13);
    expect(daysBetween("2026-06-17", "2026-12-14")).toBe(180);
    // daylight saving starts and ends inside these spans; the count is still whole days
    expect(daysBetween("2026-10-01", "2026-10-08")).toBe(7);
    expect(daysBetween("2026-04-01", "2026-04-08")).toBe(7);
    expect(() => daysBetween("2026-12-14", "nope")).toThrow(RangeError);
  });

  it("works out today's date in Melbourne from a moment in time", () => {
    // 13:30 UTC on 13 Dec is 00:30 on 14 Dec in Melbourne (daylight time, UTC+11)
    expect(melbourneToday(new Date("2026-12-13T13:30:00Z"))).toBe("2026-12-14");
    expect(melbourneToday(new Date("2026-12-13T12:59:00Z"))).toBe("2026-12-13");
    // in winter Melbourne is UTC+10
    expect(melbourneToday(new Date("2026-06-30T14:30:00Z"))).toBe("2026-07-01");
    expect(melbourneToday(new Date("2026-06-30T13:59:00Z"))).toBe("2026-06-30");
  });

  it("writes a date the way people do", () => {
    expect(formatAuDate("2026-12-03")).toBe("3 Dec 2026");
    expect(formatAuDate("2026-05-31")).toBe("31 May 2026");
    expect(formatAuDate("not a date")).toBe("not a date");
    expect(formatAuDate(null)).toBe("");
  });
});
