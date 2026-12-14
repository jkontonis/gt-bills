import { describe, expect, it } from "vitest";
import { MARKER_PREFIX } from "@/lib/bills/inReckon";
import { buildMemo, findMarker, hasControlCharacter, isSendableQuantity, makeMarker, mappedTotal, MappingError, MARKER_PATTERN, toBillAddInput, toVendorCreditAddInput, type MappingOptions } from "@/lib/bills/mapping";
import type { BillWithLines } from "@/lib/types";
import { ACC_AP, ACC_FREIGHT, ACC_OLD, ACC_POULTRY, CLASS_OLD, CLASS_PLANT, ITEM_CARTON, ITEM_OLD, SUP, bill, billLine, refData, rng, settings } from "./helpers";

const MARKER = "GTB-7K2M9QXA";
function opts(over: Partial<MappingOptions> = {}): MappingOptions {
  return { settings: settings(), refData: refData(), marker: MARKER, requestId: "req-1", ...over };
}

/** A bill with a taxable account line, a GST-free account line and a taxable item line: 100 + 10, 50, 40 + 4 = 204. */
function mixed(over: Partial<BillWithLines> = {}): BillWithLines {
  return bill({
    subtotal_cents: 19000,
    gst_cents: 1400,
    total_cents: 20400,
    po_number: "PO 4501234",
    memo: "Paid by card",
    lines: [
      billLine({ position: 0, description: "Cartons", amount_ex_cents: 10000, gst_cents: 1000, tax_code: "NCG", account_list_id: ACC_FREIGHT, class_list_id: CLASS_PLANT }),
      billLine({ position: 1, description: "Whole birds", amount_ex_cents: 5000, gst_cents: 0, tax_code: "NCF", account_list_id: ACC_POULTRY }),
      billLine({ position: 2, description: "Carton liners", quantity: 4, unit_price: 10, amount_ex_cents: 4000, gst_cents: 400, tax_code: "NCG", target: "item", account_list_id: null, item_list_id: ITEM_CARTON }),
    ],
    ...over,
  });
}

describe("makeMarker", () => {
  it("looks like GTB- and eight Crockford base-32 characters", () => {
    for (let i = 0; i < 200; i++) {
      const m = makeMarker();
      expect(m).toMatch(/^GTB-[0-9A-HJKMNP-TV-Z]{8}$/);
      expect(m).not.toMatch(/[ILOU]/);
    }
  });

  it("is a pure function of the random bytes it is given", () => {
    expect(makeMarker(() => new Uint8Array([0, 0, 0, 0, 0]))).toBe("GTB-00000000");
    expect(makeMarker(() => new Uint8Array([255, 255, 255, 255, 255]))).toBe("GTB-ZZZZZZZZ");
    // 00000 00001 00010 00011 00100 00101 00110 00111 -> 0 1 2 3 4 5 6 7
    expect(makeMarker(() => new Uint8Array([0b00000000, 0b01000100, 0b00110010, 0b00010100, 0b11000111]))).toBe("GTB-01234567");
    // 01010 10001 10010 10011 10100 10101 10110 11111 -> A H J K M N P Z
    expect(makeMarker(() => new Uint8Array([0b01010100, 0b01100101, 0b00111010, 0b01010110, 0b11011111]))).toBe("GTB-AHJKMNPZ");
    let asked = 0;
    makeMarker((n) => {
      asked = n;
      return new Uint8Array(n);
    });
    expect(asked).toBe(5);
  });

  it("uses all 40 bits: different bytes give different markers", () => {
    const r = rng(7);
    const seen = new Set<string>();
    for (let i = 0; i < 2000; i++) seen.add(makeMarker(() => Uint8Array.from({ length: 5 }, () => r.int(0, 255))));
    expect(seen.size).toBe(2000);
  });

  it("refuses a random source that returns too little", () => {
    expect(() => makeMarker(() => new Uint8Array(3))).toThrow();
  });

  it("can be found again in a memo", () => {
    expect(findMarker("GTB-7K2M9QXA | PO 12")).toBe("GTB-7K2M9QXA");
    expect(findMarker("Entered by Jo. GTB-01234567")).toBe("GTB-01234567");
    expect(findMarker("GTB-7K2M9QX")).toBeNull(); // too short
    expect(findMarker("GTB-7K2M9QXI")).toBeNull(); // I is not in the alphabet
    expect(findMarker(null)).toBeNull();
    expect(MARKER_PATTERN.test(makeMarker())).toBe(true);
    // the screens tell staff what the reference starts with (lib/bills/inReckon): it has to be what is really written
    expect(makeMarker().startsWith(MARKER_PREFIX)).toBe(true);
    expect(MARKER_PATTERN.source.startsWith(MARKER_PREFIX)).toBe(true);
  });
});

describe("buildMemo", () => {
  it("puts the marker first, then the PO number and the memo when there are any", () => {
    expect(buildMemo({ po_number: null, memo: null }, MARKER)).toBe("GTB-7K2M9QXA");
    expect(buildMemo({ po_number: "4501234", memo: null }, MARKER)).toBe("GTB-7K2M9QXA | PO 4501234");
    expect(buildMemo({ po_number: null, memo: "Paid by card" }, MARKER)).toBe("GTB-7K2M9QXA | Paid by card");
    expect(buildMemo({ po_number: " 4501234 ", memo: " Paid by\ncard " }, MARKER)).toBe("GTB-7K2M9QXA | PO 4501234 | Paid by card");
    expect(buildMemo({ po_number: "  ", memo: "" }, MARKER)).toBe("GTB-7K2M9QXA");
    // a PO number printed with its own "PO" is not given a second one
    expect(buildMemo({ po_number: "PO 4501234", memo: null }, MARKER)).toBe("GTB-7K2M9QXA | PO 4501234");
    expect(buildMemo({ po_number: "P.O. 4501234", memo: null }, MARKER)).toBe("GTB-7K2M9QXA | P.O. 4501234");
    expect(buildMemo({ po_number: "po4501234", memo: null }, MARKER)).toBe("GTB-7K2M9QXA | po4501234");
    expect(buildMemo({ po_number: "POULTRY-77", memo: null }, MARKER)).toBe("GTB-7K2M9QXA | PO POULTRY-77");
  });

  it("is never longer than 4095 characters and always keeps the marker", () => {
    const memo = buildMemo({ po_number: "77", memo: "x".repeat(6000) }, MARKER);
    expect(memo).toHaveLength(4095);
    expect(memo.startsWith("GTB-7K2M9QXA | PO 77 | xxx")).toBe(true);
  });
});

describe("toBillAddInput", () => {
  it("maps a bill in net mode: amounts exclude GST and the GST of each taxable line is stated", () => {
    const input = toBillAddInput(mixed(), opts());
    expect(input).toEqual({
      requestId: "req-1",
      vendor: { listId: SUP },
      txnDate: "2026-12-03",
      dueDate: "2027-01-02",
      refNumber: "INV-1001",
      memo: "GTB-7K2M9QXA | PO 4501234 | Paid by card",
      isTaxIncluded: false,
      expenseLines: [
        { account: { listId: ACC_FREIGHT }, amount: 10000, taxAmount: 1000, memo: "Cartons", class: { listId: CLASS_PLANT }, taxCode: "NCG" },
        { account: { listId: ACC_POULTRY }, amount: 5000, memo: "Whole birds", taxCode: "NCF" },
      ],
      itemLines: [{ item: { listId: ITEM_CARTON }, desc: "Carton liners", quantity: 4, amount: 4000, taxAmount: 400, taxCode: "NCG" }],
    });
    // no tax amount at all on the 0% line (not even a zero), and no AP account unless one is chosen
    expect("taxAmount" in input.expenseLines[1]).toBe(false);
    expect("apAccount" in input).toBe(false);
    expect(mappedTotal(input)).toBe(20400);
  });

  it("maps a bill in gross mode: amounts include GST and the bill is flagged tax-inclusive", () => {
    const input = toBillAddInput(mixed(), opts({ settings: settings({ amounts_mode: "gross" }), taxInclusiveAllowed: true }));
    expect(input.isTaxIncluded).toBe(true);
    expect(input.expenseLines.map((l) => [l.amount, l.taxAmount])).toEqual([
      [11000, 1000],
      [5000, undefined],
    ]);
    expect(input.itemLines.map((l) => [l.amount, l.taxAmount])).toEqual([[4400, 400]]);
    expect(mappedTotal(input)).toBe(20400);
  });

  it("sends the Accounts Payable account when one is chosen in settings", () => {
    expect(toBillAddInput(mixed(), opts({ settings: settings({ ap_account_list_id: ACC_AP }) })).apAccount).toEqual({ listId: ACC_AP });
  });

  it("orders lines by position, and sends a quantity only when it is positive and the line is an item", () => {
    const b = mixed();
    b.lines = [b.lines[2], b.lines[1], { ...b.lines[0], quantity: 3 }];
    const input = toBillAddInput(b, opts());
    expect(input.expenseLines.map((l) => l.memo)).toEqual(["Cartons", "Whole birds"]);
    expect("quantity" in input.expenseLines[0]).toBe(false);
    for (const q of [0, -2, null, NaN]) {
      const c = mixed();
      c.lines[2] = { ...c.lines[2], quantity: q };
      expect("quantity" in toBillAddInput(c, opts()).itemLines[0], String(q)).toBe(false);
    }
  });

  it("leaves out the due date, an empty description and the class when there are none", () => {
    const b = bill({ due_date: null, lines: [billLine({ description: "   " })] });
    const input = toBillAddInput(b, opts());
    expect("dueDate" in input).toBe(false);
    expect("memo" in input.expenseLines[0]).toBe(false);
    expect("class" in input.expenseLines[0]).toBe(false);
  });

  it("trims the Ref No., tidies descriptions and uses the tax code name as Reckon has it", () => {
    const b = bill({ ref_number: "  INV-1001 ", lines: [billLine({ description: " Whole \n birds ", tax_code: "ncg" })] });
    const input = toBillAddInput(b, opts());
    expect(input.refNumber).toBe("INV-1001");
    expect(input.expenseLines[0].memo).toBe("Whole birds");
    expect(input.expenseLines[0].taxCode).toBe("NCG");
    const long = toBillAddInput(bill({ lines: [billLine({ description: "y".repeat(5000) })] }), opts());
    expect(long.expenseLines[0].memo).toHaveLength(4095);
  });

  it("states a GST of zero on a taxable line whose GST rounds to nothing", () => {
    const b = bill({ subtotal_cents: 4, gst_cents: 0, total_cents: 4, lines: [billLine({ amount_ex_cents: 4, gst_cents: 0 })] });
    expect(toBillAddInput(b, opts()).expenseLines[0].taxAmount).toBe(0);
  });

  it("handles a discount line", () => {
    const b = bill({
      subtotal_cents: 18000,
      gst_cents: 1800,
      total_cents: 19800,
      lines: [billLine({ amount_ex_cents: 20000, gst_cents: 2000 }), billLine({ position: 1, description: "Discount", amount_ex_cents: -2000, gst_cents: -200 })],
    });
    const net = toBillAddInput(b, opts());
    expect(net.expenseLines.map((l) => [l.amount, l.taxAmount])).toEqual([
      [20000, 2000],
      [-2000, -200],
    ]);
    const gross = toBillAddInput(b, opts({ settings: settings({ amounts_mode: "gross" }), taxInclusiveAllowed: true }));
    expect(gross.expenseLines.map((l) => l.amount)).toEqual([22000, -2200]);
    expect(mappedTotal(net)).toBe(19800);
    expect(mappedTotal(gross)).toBe(19800);
  });
});

describe("toVendorCreditAddInput", () => {
  it("maps a credit note the same way, with no due date", () => {
    const input = toVendorCreditAddInput(mixed({ doc_type: "credit" }), opts());
    expect("dueDate" in input).toBe(false);
    expect(input).toMatchObject({ requestId: "req-1", vendor: { listId: SUP }, txnDate: "2026-12-03", refNumber: "INV-1001", isTaxIncluded: false });
    expect(input.expenseLines).toHaveLength(2);
    expect(input.itemLines).toHaveLength(1);
    expect(mappedTotal(input)).toBe(20400);
    // a credit note's due date is ignored even when it makes no sense
    expect(() => toVendorCreditAddInput(mixed({ doc_type: "credit", due_date: "2020-01-01" }), opts())).not.toThrow();
  });

  it("each function refuses the other kind of document", () => {
    expect(() => toBillAddInput(mixed({ doc_type: "credit" }), opts())).toThrow(MappingError);
    expect(() => toVendorCreditAddInput(mixed(), opts())).toThrow(MappingError);
  });
});

describe("MappingError: a bill that is not fit to send is refused", () => {
  const refuses = (b: BillWithLines, o: MappingOptions = opts()) => {
    let caught: unknown;
    try {
      toBillAddInput(b, o);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(MappingError);
    const message = (caught as MappingError).message;
    expect(message).toMatch(/^[A-Z]/);
    expect(message).not.toMatch(/undefined|null|NaN/);
    return message;
  };

  it("supplier missing, unknown or inactive", () => {
    refuses(bill({ supplier_list_id: null }));
    refuses(bill({ supplier_list_id: "nope" }));
    expect(refuses(bill({ supplier_list_id: "S-OLD" }))).toContain("Old Feed Co");
  });

  it("Ref No. missing or longer than 20 characters", () => {
    refuses(bill({ ref_number: null }));
    refuses(bill({ ref_number: "  " }));
    expect(refuses(bill({ ref_number: "123456789012345678901" }))).toContain("20");
    expect(() => toBillAddInput(bill({ ref_number: "12345678901234567890" }), opts())).not.toThrow();
  });

  it("a Ref No. with a line break or tab inside it", () => {
    expect(refuses(bill({ ref_number: "INV\t1001" }))).toContain("Ref No.");
    refuses(bill({ ref_number: "INV\n1001" }));
    expect(hasControlCharacter("INV 1001")).toBe(false);
    expect(hasControlCharacter("INV\u00001001")).toBe(true);
  });

  it("dates missing, impossible, or a due date before the invoice date", () => {
    refuses(bill({ invoice_date: null }));
    refuses(bill({ invoice_date: "2026-02-30" }));
    refuses(bill({ invoice_date: "03/12/2026" }));
    refuses(bill({ due_date: "soon" }));
    refuses(bill({ due_date: "2026-12-02" }));
  });

  it("no lines, or no total above zero", () => {
    refuses(bill({ lines: [] }));
    refuses(bill({ total_cents: null }));
    refuses(bill({ total_cents: 0, gst_cents: 0, lines: [billLine({ amount_ex_cents: 0, gst_cents: 0 })] }));
  });

  it("a line that is not coded, or coded to something Reckon no longer has", () => {
    refuses(bill({ lines: [billLine({ account_list_id: null })] }));
    refuses(bill({ lines: [billLine({ account_list_id: "nope" })] }));
    refuses(bill({ lines: [billLine({ account_list_id: ACC_OLD })] }));
    refuses(bill({ lines: [billLine({ target: "item", account_list_id: ACC_POULTRY, item_list_id: null })] }));
    refuses(bill({ lines: [billLine({ target: "item", account_list_id: null, item_list_id: ITEM_OLD })] }));
    refuses(bill({ lines: [billLine({ tax_code: null })] }));
    refuses(bill({ lines: [billLine({ tax_code: "XYZ" })] }));
    refuses(bill({ lines: [billLine({ tax_code: "ODD" })] })); // rate not known
    refuses(bill({ lines: [billLine({ tax_code: "NCF" })] })); // GST on a 0% code
  });

  it("a class, or the Accounts Payable account, that Reckon no longer has", () => {
    refuses(bill({ lines: [billLine({ class_list_id: "nope" })] }));
    refuses(bill({ lines: [billLine({ class_list_id: CLASS_OLD })] }));
    expect(refuses(bill(), opts({ settings: settings({ ap_account_list_id: "nope" }) }))).toContain("Accounts Payable");
    refuses(bill(), opts({ settings: settings({ ap_account_list_id: ACC_OLD }) }));
  });

  it("an item quantity Reckon cannot take: more than five decimal places", () => {
    const item = (quantity: number) => bill({ lines: [billLine({ target: "item", account_list_id: null, item_list_id: ITEM_CARTON, quantity })] });
    const message = refuses(item(2.3333333));
    expect(message).toContain("2.3333333");
    expect(message).toContain("five decimal places");
    // five decimals, and float noise that is not a real sixth decimal, go through untouched
    expect(toBillAddInput(item(0.12345), opts()).itemLines[0].quantity).toBe(0.12345);
    expect(toBillAddInput(item(0.1 + 0.2), opts()).itemLines[0].quantity).toBe(0.1 + 0.2);
    // on an account line the quantity is not sent, so it cannot be in the way
    expect(() => toBillAddInput(bill({ lines: [billLine({ quantity: 2.3333333 })] }), opts())).not.toThrow();
    for (const q of [1, 25.5, 1234.567, 0.00001, 99999999.99999]) expect(isSendableQuantity(q), String(q)).toBe(true);
    for (const q of [1 / 3, 0.000001, 2.3333333, NaN, Infinity]) expect(isSendableQuantity(q), String(q)).toBe(false);
  });

  it("amounts that are not whole cents", () => {
    refuses(bill({ lines: [billLine({ amount_ex_cents: 10000.5 })] }));
    refuses(bill({ lines: [billLine({ gst_cents: NaN })] }));
  });

  it("lines that do not add up to the total, or GST that does not add up to the document's GST", () => {
    expect(refuses(bill({ total_cents: 11001 }))).toContain("do not add up");
    expect(refuses(bill({ gst_cents: 999 }))).toContain("GST");
    // with no GST stated on the document only the total is checked
    expect(() => toBillAddInput(bill({ gst_cents: null }), opts())).not.toThrow();
  });

  it("a marker or request ID that is not usable", () => {
    refuses(bill(), opts({ marker: "" }));
    refuses(bill(), opts({ marker: "GTB-123" }));
    refuses(bill(), opts({ marker: "xGTB-7K2M9QXAx" }));
    refuses(bill(), opts({ requestId: " " }));
  });
});
