import { describe, expect, it } from "vitest";
import { EXTRACTION_JSON_SCHEMA, extractionSchema, isIsoDate, MAX_LINES_PER_INVOICE, type ExtractedInvoice } from "@/lib/extract";
import { wireInvoice, wireLine, without } from "./helpers";

type Node = { [key: string]: unknown };

/** Every schema node, top to bottom. */
function nodes(schema: Node): Node[] {
  const out: Node[] = [schema];
  const properties = schema.properties as Record<string, Node> | undefined;
  if (properties) for (const child of Object.values(properties)) out.push(...nodes(child));
  if (schema.items) out.push(...nodes(schema.items as Node));
  return out;
}

const parse = (...invoices: unknown[]) => extractionSchema.safeParse({ invoices });
const one = (over: Record<string, unknown> = {}): ExtractedInvoice => {
  const result = parse(wireInvoice(over));
  if (!result.success) throw new Error(JSON.stringify(result.error.issues));
  return result.data.invoices[0];
};

describe("the JSON schema sent to the API", () => {
  const all = nodes(EXTRACTION_JSON_SCHEMA);
  const objects = all.filter((n) => n.type === "object");

  it("is { invoices: [...] } with lines inside each invoice", () => {
    expect(objects).toHaveLength(3);
    expect(Object.keys(EXTRACTION_JSON_SCHEMA.properties as Node)).toEqual(["invoices"]);
  });

  it("closes every object and requires every property (the API allows only 24 optional ones)", () => {
    for (const object of objects) {
      expect(object.additionalProperties).toBe(false);
      expect(object.required).toEqual(Object.keys(object.properties as Node));
    }
  });

  it("stays inside the API's limit of 16 properties with a union type", () => {
    const unions = all.filter((n) => Array.isArray(n.type) || "anyOf" in n);
    expect(unions).toHaveLength(11);
    for (const union of unions) expect((union.type as string[])[1]).toBe("null");
  });

  it("uses nothing structured outputs do not support", () => {
    const unsupported = ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "minLength", "maxLength", "maxItems", "uniqueItems", "oneOf", "not", "if", "$ref", "pattern", "format"];
    for (const node of all) {
      for (const keyword of unsupported) expect(node, keyword).not.toHaveProperty(keyword);
      if ("minItems" in node) expect([0, 1]).toContain(node.minItems);
    }
  });

  it("has exactly the fields of the contract, in the contract's order", () => {
    const invoice = (EXTRACTION_JSON_SCHEMA.properties as Record<string, Node>).invoices.items as Node;
    const line = (invoice.properties as Record<string, Node>).lines.items as Node;
    expect(Object.keys(invoice.properties as Node)).toEqual(Object.keys(wireInvoice()));
    expect(Object.keys(line.properties as Node)).toEqual(Object.keys(wireLine()));
  });

  it("describes every field for the model", () => {
    for (const node of all.slice(1)) expect(typeof node.description === "string" || node.type === "object").toBe(true);
  });
});

describe("checking and tidying an answer", () => {
  it("accepts a good answer and gives it back in the contract's shape", () => {
    expect(one()).toEqual({
      kind: "invoice",
      kind_note: null,
      page_from: 1,
      page_to: 1,
      supplier_name: "Hillside Packaging Pty Ltd",
      supplier_abn: "12345678901",
      supplier_list_id: "80000012-1700000001",
      bill_to_name: "Southside Poultry Pty Ltd",
      invoice_number: "INV-00123",
      invoice_date_printed: "03/04/26",
      invoice_date: "2026-04-03",
      due_date_printed: null,
      due_date: null,
      po_number: null,
      currency: null,
      subtotal_ex_gst: 100,
      gst_total: 10,
      total_inc_gst: 110,
      amount_due: null,
      bank_bsb: "063-123",
      bank_account: "1234 5678",
      lines: [{
        description: "Carton 400x300x200",
        product_code: "CTN-400",
        quantity: 500,
        unit: "ea",
        unit_price: 0.2,
        amount: 100,
        amount_includes_gst: false,
        gst_amount: null,
        gst_treatment: "taxable",
      }],
      note: null,
      confidence: "high",
    });
  });

  it("trims text and turns empty or blank text into null", () => {
    const invoice = one({ invoice_number: "  A-1  ", po_number: "   ", note: null, lines: [wireLine({ unit: "", product_code: " " })] });
    expect(invoice.invoice_number).toBe("A-1");
    expect(invoice.po_number).toBeNull();
    expect(invoice.note).toBeNull();
    expect(invoice.lines[0].unit).toBeNull();
    expect(invoice.lines[0].product_code).toBeNull();
  });

  it("keeps only the digits of an ABN, or null when there are none", () => {
    expect(one({ supplier_abn: "ABN: 12 345 678 901" }).supplier_abn).toBe("12345678901");
    expect(one({ supplier_abn: "n/a" }).supplier_abn).toBeNull();
  });

  it("drops a date reading that is not a real YYYY-MM-DD date, and keeps the printed copy", () => {
    const invoice = one({ invoice_date_printed: "31/02/26", invoice_date: "2026-02-31", due_date: "03/04/2026" });
    expect(invoice.invoice_date_printed).toBe("31/02/26");
    expect(invoice.invoice_date).toBeNull();
    expect(invoice.due_date).toBeNull();
    expect(isIsoDate("2028-02-29")).toBe(true);
    expect(isIsoDate("2026-02-29")).toBe(false);
  });

  it("puts a currency code in capitals", () => {
    expect(one({ currency: " nzd " }).currency).toBe("NZD");
  });

  it("reads enum values whatever their capitals (the API does not promise them)", () => {
    const invoice = one({ kind: "Credit_Note", confidence: " HIGH ", lines: [wireLine({ gst_treatment: "GST_FREE" })] });
    expect(invoice.kind).toBe("credit_note");
    expect(invoice.confidence).toBe("high");
    expect(invoice.lines[0].gst_treatment).toBe("gst_free");
  });

  it("treats a page number that cannot be one as not known", () => {
    const invoice = one({ page_from: 0, page_to: 2.5 });
    expect(invoice.page_from).toBeNull();
    expect(invoice.page_to).toBeNull();
  });

  it("keeps amounts exactly as given, negative and long ones included", () => {
    const invoice = one({ total_inc_gst: -55.5, lines: [wireLine({ unit_price: 5.2375, amount: -12.34 })] });
    expect(invoice.total_inc_gst).toBe(-55.5);
    expect(invoice.lines[0].unit_price).toBe(5.2375);
    expect(invoice.lines[0].amount).toBe(-12.34);
  });

  it("drops keys the contract does not have", () => {
    expect(one({ approved: true, pay_now: "yes" })).not.toHaveProperty("approved");
  });

  it("accepts a statement with no lines", () => {
    const invoice = one({ kind: "statement", kind_note: "statement for March 2026", lines: [], subtotal_ex_gst: null, gst_total: null, total_inc_gst: null });
    expect(invoice.kind).toBe("statement");
    expect(invoice.kind_note).toBe("statement for March 2026");
    expect(invoice.lines).toEqual([]);
  });
});

describe("refusing a bad answer", () => {
  it("refuses an amount that is not a number", () => {
    expect(parse(wireInvoice({ total_inc_gst: "110.00" })).success).toBe(false);
    expect(parse(wireInvoice({ lines: [wireLine({ amount: "100" })] })).success).toBe(false);
  });

  it("refuses an amount that is not finite", () => {
    // JSON has no Infinity, but a number too large for a double parses to it
    const huge = JSON.parse('{"n": 1e999}').n as number;
    expect(huge).toBe(Infinity);
    expect(parse(wireInvoice({ total_inc_gst: huge })).success).toBe(false);
    expect(parse(wireInvoice({ lines: [wireLine({ quantity: Number.NaN })] })).success).toBe(false);
  });

  it("refuses a missing field rather than filling it in", () => {
    expect(parse(without(wireInvoice(), "confidence")).success).toBe(false);
    expect(parse(without(wireInvoice(), "lines")).success).toBe(false);
    expect(parse(wireInvoice({ lines: [without(wireLine(), "gst_treatment")] })).success).toBe(false);
  });

  it("refuses a value outside an enum", () => {
    expect(parse(wireInvoice({ kind: "receipt" })).success).toBe(false);
    expect(parse(wireInvoice({ lines: [wireLine({ gst_treatment: "exempt" })] })).success).toBe(false);
  });

  it("refuses a yes/no field that is not true, false or null", () => {
    expect(parse(wireInvoice({ lines: [wireLine({ amount_includes_gst: "yes" })] })).success).toBe(false);
  });

  it("refuses more than 300 lines on one invoice, and takes exactly 300", () => {
    const lines = (n: number) => Array.from({ length: n }, () => wireLine());
    expect(parse(wireInvoice({ lines: lines(MAX_LINES_PER_INVOICE) })).success).toBe(true);
    expect(parse(wireInvoice({ lines: lines(MAX_LINES_PER_INVOICE + 1) })).success).toBe(false);
  });

  it("refuses an answer with no entries, and one good entry beside a bad one", () => {
    expect(parse().success).toBe(false);
    expect(parse(wireInvoice(), wireInvoice({ gst_total: "ten" })).success).toBe(false);
  });
});
