/**
 * The second repair round (LINES-GSTFREE), the reader's part: a document whose legend marks only the lines that carry
 * GST ("* includes GST", "T = taxable"). The legend itself says the unmarked lines carry none, so the reader returns
 * those lines as gst_free, and the bill built from its answer has those lines GST-free on the document's own word:
 * nothing for a person to tick. Without that, the reader left them "unknown", they were coded GST-free only because
 * the sums needed it, and every such invoice asked for a tick.
 *
 * The real SDK talks to the stand-in API on this machine (tests/extract/helpers); nothing reaches the real API.
 */
import Anthropic from "@anthropic-ai/sdk";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { deriveBill } from "@/lib/bills/derive";
import { canApprove, validateBill } from "@/lib/bills/validate";
import { EXTRACTION_JSON_SCHEMA, readDocument } from "@/lib/extract";
import { ABN_A, refData, saved, settings, SUP, supplierSettings, TODAY } from "../bills/helpers";
import { answerText, clientFor, CTX, fileInput, pdfBytes, startFakeApi, wireInvoice, wireLine, type FakeApi } from "./helpers";

let api: FakeApi;
let client: Anthropic;
beforeAll(async () => {
  api = await startFakeApi();
  client = clientFor(api);
});
afterAll(async () => {
  await api.close();
});
beforeEach(() => {
  api.requests.length = 0;
});

const pdf = fileInput(pdfBytes(), "INV-7781.pdf", "application/pdf");

// Whole birds $4,000.00 (no asterisk), cartons $200.00 (asterisk), "* includes GST" in the legend, GST $20.00.
const legendInvoice = (birds: "gst_free" | "unknown") =>
  wireInvoice({
    supplier_name: "Hazeldene's Chicken Farm Pty Ltd",
    supplier_abn: ABN_A,
    supplier_list_id: "",
    invoice_number: "INV-7781",
    invoice_date_printed: "03/12/26",
    invoice_date: "2026-12-03",
    subtotal_ex_gst: 4200,
    gst_total: 20,
    total_inc_gst: 4220,
    lines: [
      wireLine({ description: "Whole birds size 16", product_code: "", quantity: 1600, unit: "kg", unit_price: 2.5, amount: 4000, gst_treatment: birds }),
      wireLine({ description: "Cartons 20kg *", product_code: "", quantity: 200, unit: "ea", unit_price: 1, amount: 200, gst_treatment: "taxable" }),
    ],
  });

/** Reads the file through the stand-in API, answering with `invoice`, and builds and checks the bill a line-by-line supplier gets from it. */
async function readAndCheck(invoice: Record<string, unknown>) {
  api.reply = { kind: "message", blocks: [{ type: "text", text: answerText(invoice) }] };
  const { invoices } = await readDocument(pdf, CTX, { client });
  const lines = supplierSettings({ line_mode: "lines" });
  const bill = saved(deriveBill(invoices[0], { documentId: "doc-1", createdBy: null, supplierListId: SUP, refData: refData(), settings: settings(), supplierSettings: lines, rules: [], today: TODAY }));
  const issues = validateBill(bill, { refData: refData(), settings: settings(), supplierSettings: lines, duplicates: [], today: TODAY, rules: [] });
  return { reading: invoices[0], bill, issues };
}

describe("LINES-GSTFREE: a legend that marks only the taxable lines", () => {
  it("the reader is told that the unmarked lines are then GST-free, in its instructions and in the form it fills in", async () => {
    api.reply = { kind: "message", blocks: [{ type: "text", text: answerText(legendInvoice("gst_free")) }] };
    await readDocument(pdf, CTX, { client });
    const sent = api.requests[0].body;
    const instructions: string = sent.system[0].text;
    expect(instructions).toContain('When the legend gives a mark only to the lines that carry GST (for example "* includes GST", "* taxable supply" or "T = taxable")');
    expect(instructions).toContain("the lines without it carry no GST: those lines are gst_free");
    expect(instructions).toContain("a mark with no legend decides nothing");
    const treatment = JSON.stringify(sent.output_config?.format?.schema ?? sent).includes("leaves it unmarked where the legend marks only the lines that carry GST");
    expect(treatment).toBe(true);
    expect(JSON.stringify(EXTRACTION_JSON_SCHEMA)).toContain("leaves it unmarked where the legend marks only the lines that carry GST");
  });

  it("read that way, the birds are GST-free on the document's own word and the bill has nothing to tick", async () => {
    const { reading, bill, issues } = await readAndCheck(legendInvoice("gst_free"));
    expect(reading.lines.map((l) => l.gst_treatment)).toEqual(["gst_free", "taxable"]);
    expect(bill.lines.map((l) => [l.amount_ex_cents, l.gst_cents, l.tax_code])).toEqual([
      [400000, 0, "NCF"],
      [20000, 2000, "NCG"],
    ]);
    expect(issues).toEqual([]);
    expect(canApprove(issues, [])).toBe(true);
  });

  it("left unknown, as before, the birds are GST-free only because the sums need it, and a person is asked", async () => {
    const { bill, issues } = await readAndCheck(legendInvoice("unknown"));
    expect(bill.lines.map((l) => l.tax_code)).toEqual(["NCF", "NCG"]);
    expect(issues.map((i) => `${i.level}:${i.code}`)).toEqual(["warning:gst_free_part_unexplained"]);
  });

  it("a legend misread the other way does not slip through: GST-free lines that the GST does not bear out are stopped", async () => {
    // the reader calls the cartons GST-free too, but the document's GST ($20.00) says something carries GST
    const wrong = legendInvoice("gst_free");
    (wrong.lines as Array<Record<string, unknown>>)[1].gst_treatment = "gst_free";
    const { issues } = await readAndCheck(wrong);
    expect(issues.some((i) => i.level === "error")).toBe(true);
    expect(canApprove(issues, issues.map((i) => i.key ?? i.code))).toBe(false);
  });
});
