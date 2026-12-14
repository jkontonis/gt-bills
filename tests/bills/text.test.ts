import { describe, expect, it } from "vitest";
import { isDocumentHeading, nameVariants, normaliseDescription, normaliseName, sameBusinessName, similarity } from "@/lib/text";

describe("normaliseName", () => {
  it("lower-cases, turns & into and, and drops punctuation", () => {
    expect(normaliseName("  Smith & Jones  Transport ")).toBe("smith and jones transport");
    expect(normaliseName("SMITH AND JONES TRANSPORT")).toBe("smith and jones transport");
    expect(normaliseName("Ingham's Enterprises")).toBe("inghams enterprises");
    expect(normaliseName("Inghams Enterprises")).toBe("inghams enterprises");
    expect(normaliseName("Café Élan")).toBe("cafe elan");
  });

  it("drops company suffixes", () => {
    const same = ["Hazeldene's Chicken Farm Pty Ltd", "HAZELDENES CHICKEN FARM PTY. LTD.", "Hazeldene's Chicken Farm P/L", "Hazeldenes Chicken Farm Pty Limited", "Hazeldene's Chicken Farm"];
    for (const n of same) expect(normaliseName(n), n).toBe("hazeldenes chicken farm");
    expect(normaliseName("Acme Inc.")).toBe("acme");
    expect(normaliseName("Acme Incorporated")).toBe("acme");
    expect(normaliseName("Smith & Co")).toBe("smith");
    expect(normaliseName("Smith & Co. Pty Ltd")).toBe("smith");
    expect(normaliseName("Smith Trading Company")).toBe("smith trading");
    expect(normaliseName("Smith Pty Ltd (Melbourne)")).toBe("smith melbourne");
    expect(normaliseName("Baiada Poultry (Aust) Pty Ltd")).toBe("baiada poultry australia");
  });

  it("only drops a suffix word where it is a suffix", () => {
    expect(normaliseName("Co-op Supplies")).toBe("co op supplies");
    expect(normaliseName("Limited Edition Foods")).toBe("limited edition foods");
    expect(normaliseName("Pty Ltd")).toBe("pty");
  });

  it("drops a leading The", () => {
    expect(normaliseName("The Chicken Shop")).toBe("chicken shop");
    expect(normaliseName("The")).toBe("the");
  });

  it("runs initials together however they are punctuated", () => {
    for (const n of ["G&T Chickens", "G & T Chickens", "G and T Chickens", "GT Chickens", "G.T. Chickens", "G T Chickens Pty Ltd"]) expect(normaliseName(n), n).toBe("gt chickens");
    expect(normaliseName("A.B.C. Foods")).toBe("abc foods");
    expect(normaliseName("J R Smith")).toBe("jr smith");
  });

  it("uses the trading name when the text gives both, and offers both as variants", () => {
    expect(normaliseName("Smith Holdings Pty Ltd T/A Fresh Poultry Supplies")).toBe("fresh poultry supplies");
    expect(normaliseName("Smith Holdings Pty Ltd trading as Fresh Poultry Supplies")).toBe("fresh poultry supplies");
    expect(normaliseName("Smith Holdings P/L t/as Fresh Poultry Supplies")).toBe("fresh poultry supplies");
    expect(normaliseName("T/A Fresh Poultry Supplies")).toBe("fresh poultry supplies");
    expect(normaliseName("Trading as: Fresh Poultry Supplies")).toBe("fresh poultry supplies");
    expect(nameVariants("Smith Holdings Pty Ltd T/A Fresh Poultry Supplies")).toEqual(["fresh poultry supplies", "smith holdings"]);
    expect(nameVariants("Fresh Poultry Supplies")).toEqual(["fresh poultry supplies"]);
    // "t/a" inside a word is not a trading-as marker
    expect(normaliseName("Cat/Australia Pet Foods")).toBe("cat australia pet foods");
  });

  it("gives an empty string for nothing", () => {
    expect(normaliseName(null)).toBe("");
    expect(normaliseName(undefined)).toBe("");
    expect(normaliseName("   ")).toBe("");
    expect(normaliseName("---")).toBe("");
    expect(nameVariants(null)).toEqual([]);
  });
});

describe("normaliseDescription", () => {
  it("gives the same text for the same kind of line with different numbers", () => {
    const groups: string[][] = [
      ["Chicken Breast Fillets 15kg x 12", "CHICKEN BREAST FILLETS 12.5 KG x 8", "Chicken breast fillets - 1,250.5kg", "Chicken Breast Fillets"],
      ["Freight - Con Note 123456 14/11/2026", "Freight - con note 998877 02/12/26", "FREIGHT CON NOTE CN0012345"],
      ["Electricity usage 01/11/26 to 30/11/26", "Electricity usage 01/12/26 to 31/12/26"],
      ["Rent - November 2026", "Rent - December 2026", "Rent Dec 26", "RENT JAN"],
      ["2 x Pallet Hire @ $4.50 ea", "14 x Pallet hire @ $4.75 ea", "Pallet Hire"],
      ["Diesel 1,234.5 L @ 1.899", "Diesel 980 litres @ 2.01"],
      ["Delivery Mon 14/12", "Delivery Tue 12 Jan", "Delivery Friday 3rd"],
      ["Cartons 12x500ml", "Cartons 24 x 500 ml", "cartons 6x2L"],
      ["Service call 10:30am 3 hrs", "Service call 2:15 pm 1 hr"],
      ["Cleaning - week ending 6/12/2026", "Cleaning - week ending 13/12/2026"],
    ];
    for (const group of groups) {
      const first = normaliseDescription(group[0]);
      expect(first.length, group[0]).toBeGreaterThanOrEqual(3);
      for (const d of group) expect(normaliseDescription(d), d).toBe(first);
    }
    expect(normaliseDescription("Chicken Breast Fillets 15kg x 12")).toBe("chicken breast fillets");
    expect(normaliseDescription("Freight - Con Note 123456 14/11/2026")).toBe("freight con note");
    expect(normaliseDescription("Rent - November 2026")).toBe("rent");
  });

  it("keeps product words and short product codes", () => {
    expect(normaliseDescription("A4 Copy Paper 80gsm - 5 reams")).toBe("a4 copy paper 80gsm reams");
    expect(normaliseDescription("Sun dried tomatoes 2kg")).toBe("sun dried tomatoes");
    expect(normaliseDescription("May contain nuts label")).toBe("may contain nuts label");
    expect(normaliseDescription("Chicken thigh fillets, skin on")).toBe("chicken thigh fillets skin on");
    expect(normaliseDescription("Gloves - box of 100")).toBe("gloves box of");
    expect(normaliseDescription("Grade A eggs")).toBe("grade a eggs");
  });

  it("keeps different kinds of line apart", () => {
    expect(normaliseDescription("Chicken breast fillets 15kg")).not.toBe(normaliseDescription("Chicken thigh fillets 15kg"));
    expect(normaliseDescription("Freight")).not.toBe(normaliseDescription("Fuel levy"));
  });

  it("gives an empty string when nothing but numbers is left", () => {
    expect(normaliseDescription("12 x 15kg")).toBe("");
    expect(normaliseDescription("14/12/2026")).toBe("");
    expect(normaliseDescription("")).toBe("");
    expect(normaliseDescription(null)).toBe("");
  });
});

describe("similarity", () => {
  it("is 1 for the same words in any order and 0 for nothing in common", () => {
    expect(similarity("fresh poultry supplies", "fresh poultry supplies")).toBe(1);
    expect(similarity("poultry supplies fresh", "Fresh Poultry Supplies")).toBe(1);
    expect(similarity("fresh poultry", "visy board")).toBe(0);
    expect(similarity("", "visy board")).toBe(0);
    expect(similarity(null, null)).toBe(0);
  });

  it("stays between 0 and 1 and is symmetric", () => {
    const names = ["inghams enterprises", "inghams", "ingham", "visy board", "visy packaging solutions", "melbourne water", "melbourne cleaning supplies", "gt chickens", "a", ""];
    for (const a of names) {
      for (const b of names) {
        const s = similarity(a, b);
        expect(s).toBeGreaterThanOrEqual(0);
        expect(s).toBeLessThanOrEqual(1);
        expect(s).toBeCloseTo(similarity(b, a), 12);
      }
    }
  });

  it("ranks closer names higher", () => {
    expect(similarity("inghams enterprises", "inghams")).toBeGreaterThan(similarity("inghams enterprises", "visy board"));
    expect(similarity("hazeldenes chicken farm", "hazeldene chicken farm")).toBeGreaterThan(0.9);
    expect(similarity("hazeldenes chicken farm", "hazeldenes chicken farm")).toBeGreaterThan(similarity("hazeldenes chicken farm", "hazeldene chicken farm"));
    // a typo still scores, a different word does not
    expect(similarity("poultry", "poulty")).toBeGreaterThan(0.6);
    expect(similarity("poultry", "packaging")).toBe(0);
  });
});

describe("sameBusinessName", () => {
  it("is true for names that are the same business written differently", () => {
    expect(sameBusinessName("G&T Chickens Pty Ltd", "G & T Chickens")).toBe(true);
    expect(sameBusinessName("GT Chickens", "G&T Chickens Pty Ltd")).toBe(true);
    expect(sameBusinessName("G and T Chickens P/L", "G&T Chickens Pty Ltd")).toBe(true);
    expect(sameBusinessName("Inghams Enterprises Pty Limited", "Ingham's")).toBe(true);
    expect(sameBusinessName("Smith Holdings Pty Ltd T/A Fresh Poultry", "Fresh Poultry")).toBe(true);
    expect(sameBusinessName("Smith Holdings Pty Ltd T/A Fresh Poultry", "Smith Holdings")).toBe(true);
    // one name is the other with more on the end: a branch, a description of the trade
    expect(sameBusinessName("G&T Chickens (Flemington)", "G&T Chickens")).toBe(true);
    expect(sameBusinessName("Hazeldene's", "Hazeldene's Chicken Farm Pty Ltd")).toBe(true);
    expect(sameBusinessName("Reece Plumbing", "Reece Plumbing Flemington")).toBe(true);
    // the same but for spelling
    expect(sameBusinessName("Hazeldene Chicken Farms", "Hazeldene's Chicken Farm")).toBe(true);
  });

  it("is false for names with nothing real in common", () => {
    expect(sameBusinessName("Baiada Poultry", "Visy Board")).toBe(false);
    expect(sameBusinessName("Joe's Kebabs", "G&T Chickens Pty Ltd")).toBe(false);
    expect(sameBusinessName("Melbourne Water", "Melbourne Cleaning Supplies")).toBe(false);
  });

  it("is false for two businesses that share a word, however alike they look", () => {
    // each of these passed the old, lenient test ("not plainly different") and so was waved through
    expect(sameBusinessName("Melbourne Water", "Melbourne Packaging")).toBe(false);
    expect(sameBusinessName("Smith Transport Pty Ltd", "Smith Meats")).toBe(false);
    expect(sameBusinessName("Reece Plumbing Preston", "Reece Plumbing Flemington")).toBe(false);
    expect(sameBusinessName("G&T Holdings Pty Ltd", "G&T Chickens Pty Ltd")).toBe(false);
    expect(sameBusinessName("GT Meats Pty Ltd", "G&T Chickens Pty Ltd")).toBe(false);
    expect(sameBusinessName("Flemington Chickens", "G&T Chickens Pty Ltd")).toBe(false);
    expect(sameBusinessName("T&G Chickens", "G&T Chickens Pty Ltd")).toBe(false);
    expect(sameBusinessName("G and T Poultry", "G&T Chickens Pty Ltd")).toBe(false);
    expect(sameBusinessName("G&T Chicken Shop Preston", "G&T Chickens Pty Ltd")).toBe(false);
    // the words of one inside the other, but not as its start
    expect(sameBusinessName("Flemington Chickens", "G&T Chickens (Flemington)")).toBe(false);
  });

  it("does not take initials, a place or a trade on their own for a business", () => {
    expect(sameBusinessName("G T", "G&T Chickens Pty Ltd")).toBe(false);
    expect(sameBusinessName("Melbourne", "Melbourne Packaging")).toBe(false);
    expect(sameBusinessName("Poultry Supplies", "Baiada Poultry Supplies")).toBe(false);
    expect(sameBusinessName("Poultry Supplies", "Poultry Supplies Australia")).toBe(false);
  });

  it("is false when a name is missing: no name is no evidence", () => {
    expect(sameBusinessName(null, "Visy Board")).toBe(false);
    expect(sameBusinessName("Visy Board", undefined)).toBe(false);
    expect(sameBusinessName("", "")).toBe(false);
    expect(sameBusinessName(" - ", "Visy Board")).toBe(false);
  });

  it("does not depend on the order of its arguments", () => {
    const names = ["G&T Chickens Pty Ltd", "G&T Chickens (Flemington)", "G&T Holdings", "Hazeldene's", "Hazeldene's Chicken Farm", "Hazeldene Chicken Farms", "Visy Board", "Smith Meats", "Smith"];
    for (const a of names) for (const b of names) expect(sameBusinessName(a, b), `${a} / ${b}`).toBe(sameBusinessName(b, a));
    for (const a of names) expect(sameBusinessName(a, a), a).toBe(true);
  });
});

describe("isDocumentHeading", () => {
  it("is true for the heading of a document handed back as a name", () => {
    for (const s of ["Tax Invoice", "TAX INVOICE", "Invoice", "Statement", "Credit Note", "Adjustment Note", "Remittance Advice", "Delivery Docket", "Purchase Order", "Tax Invoice 12345", "Invoice No. 1001", "Statement of Account", "Customer Copy", "Recipient Created Tax Invoice"]) {
      expect(isDocumentHeading(s), s).toBe(true);
    }
  });

  it("is false for a name, even one with a heading word in it, and for nothing", () => {
    for (const s of ["Hazeldene's Chicken Farm", "Visy Board", "Invoice Factoring Australia", "Statement Printing Co", "Tax Invoice Pty Ltd", "G&T Chickens", "12345", "", "  "]) {
      expect(isDocumentHeading(s), s).toBe(false);
    }
    expect(isDocumentHeading(null)).toBe(false);
    expect(isDocumentHeading(undefined)).toBe(false);
  });
});
