/**
 * The shape of the reader's answer, written down once and used twice: as the JSON schema the Claude API is held to
 * (structured outputs), and as the zod schema that checks and tidies what actually comes back.
 *
 * The API's structured outputs accept only part of JSON Schema, and two of its limits decide the shape used here:
 *   - every object needs `additionalProperties: false`, and a property left out of `required` counts as "optional",
 *     of which a request may have 24 at most. So every property is required;
 *   - a request may have at most 16 properties with a union type such as ["number", "null"]. The contract has 28
 *     nullable fields, so only numbers and yes/no values are nullable on the wire (11 of them). Text fields are plain
 *     strings and an empty string means "not shown"; it becomes null here.
 * Length and range rules (`maxItems`, `minimum`, `maxLength` ...) are not supported by the API at all, so the cap on
 * lines per invoice and the number checks live in the zod schema only.
 */
import { z } from "zod";
import type { ExtractedInvoice, ExtractedLine } from "./types";

/** More lines than any real invoice we expect; beyond this the answer is treated as a misread, not as data. */
export const MAX_LINES_PER_INVOICE = 300;

// ---------------------------------------------------------------------------------------------------------------------
// Field kinds
// ---------------------------------------------------------------------------------------------------------------------
type TextTidy = "abn" | "date" | "code";
interface TextField { kind: "text"; tidy: TextTidy | null; description: string } // string on the wire, "" -> null
interface LabelField { kind: "label"; description: string } // string that is never null (a line's description)
interface NumberField { kind: "number"; description: string } // number or null
interface PageField { kind: "page"; description: string } // whole number from 1, or null
interface FlagField { kind: "flag"; description: string } // true / false / null
interface ChoiceField<V extends string = string> { kind: "choice"; values: readonly [V, ...V[]]; description: string }
type Field = TextField | LabelField | NumberField | PageField | FlagField | ChoiceField;

const text = (description: string, tidy: TextTidy | null = null): TextField => ({ kind: "text", tidy, description });
const label = (description: string): LabelField => ({ kind: "label", description });
const number = (description: string): NumberField => ({ kind: "number", description });
const page = (description: string): PageField => ({ kind: "page", description });
const flag = (description: string): FlagField => ({ kind: "flag", description });
const choice = <const V extends string>(values: readonly [V, ...V[]], description: string): ChoiceField<V> => ({ kind: "choice", values, description });

// ---------------------------------------------------------------------------------------------------------------------
// The one definition. Property order is the order the model writes them in, and matches lib/extract/types.ts.
// The descriptions travel to the model with the schema; the full rules are in the system prompt (prompt.ts).
// ---------------------------------------------------------------------------------------------------------------------
const LINE_FIELDS = {
  description: label("The line's description as printed."),
  product_code: text("The supplier's item or product code for the line, as printed. Empty string when there is none."),
  quantity: number("Quantity as printed. Null when not shown."),
  unit: text("Unit of the quantity as printed (kg, ea, ctn ...). Empty string when not shown."),
  unit_price: number("Price per unit in dollars as printed; it can have more than two decimals. Null when not shown."),
  amount: number("The line's own amount in dollars, from its amount column. Null when not shown."),
  amount_includes_gst: flag("Whether that printed line amount includes GST. Null when the document does not make it clear."),
  gst_amount: number("GST in dollars for this line, only when the document prints it for the line. Otherwise null."),
  gst_treatment: choice(["taxable", "gst_free", "unknown"], "taxable: the document shows GST applies to the line. gst_free: the document marks it GST-free, or leaves it unmarked where the legend marks only the lines that carry GST. unknown: the document does not say for this line."),
};

const INVOICE_FIELDS = {
  kind: choice(["invoice", "credit_note", "statement", "other"], "invoice: a tax invoice or other bill to pay. credit_note: a credit note or adjustment note. statement: a statement of account. other: anything else (remittance advice, delivery docket, quote, order confirmation ...)."),
  kind_note: text("For statement and other: what the document is, in a few words. Empty string for invoices and credit notes."),
  page_from: page("First page this document occupies in the file, counting from 1. Null when the file has no pages (an email body, plain text)."),
  page_to: page("Last page this document occupies in the file. Null when page_from is null."),
  supplier_name: text("The business that issued the document, exactly as printed (on a recipient-created tax invoice: the business being paid). Empty string when not shown."),
  supplier_abn: text("That business's ABN as printed. Empty string when not shown.", "abn"),
  supplier_list_id: text("The id of the matching entry in KNOWN SUPPLIERS, copied exactly. Empty string when no entry clearly fits."),
  bill_to_name: text("Who the document is addressed to, as printed. Empty string when not shown."),
  invoice_number: text("The document's own number as printed (invoice number, credit note number). Empty string when not shown."),
  invoice_date_printed: text("The document's date copied character for character as printed, for example 03/04/26. Empty string when not shown."),
  invoice_date: text("The same date as YYYY-MM-DD, read day first. Empty string when not shown or not certain.", "date"),
  due_date_printed: text("The payment due date copied character for character as printed. Empty string when no due date is printed as a date."),
  due_date: text("The same due date as YYYY-MM-DD, read day first. Empty string when not shown or not certain.", "date"),
  po_number: text("Our purchase order number or order reference as printed. Empty string when not shown."),
  currency: text("ISO currency code (AUD, NZD, USD ...) only when the document states its currency. Otherwise an empty string.", "code"),
  subtotal_ex_gst: number("Total before GST in dollars, as printed. Null when not shown."),
  gst_total: number("Total GST in dollars, as printed. Null when not shown."),
  total_inc_gst: number("Total including GST in dollars, as printed. Null when not shown."),
  amount_due: number("Amount still to pay in dollars, only when printed and different from the total (part paid, credits applied). Otherwise null."),
  bank_bsb: text("BSB of the supplier's bank account for payment, as printed. Empty string when not shown."),
  bank_account: text("Account number of that bank account, as printed. Empty string when not shown."),
  note: text("Anything the person checking this should know, in a sentence or two of plain English. Empty string when there is nothing to say."),
  confidence: choice(["high", "medium", "low"], "How sure you are that this entry is a complete and correct copy of the document."),
};

// The reading each kind of field ends up as, so the table above can be checked against the contract at compile time.
type Reading<F> = F extends TextField ? string | null
  : F extends LabelField ? string
  : F extends NumberField | PageField ? number | null
  : F extends FlagField ? boolean | null
  : F extends ChoiceField<infer V> ? V
  : never;
type Readings<T> = { [K in keyof T]: Reading<T[K]> };
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Holds<T extends true> = T;
/** Fails to compile when a field is added to (or dropped from) the contract without changing the table above. */
export type SchemaMatchesContract = [
  Holds<Same<Readings<typeof LINE_FIELDS>, ExtractedLine>>,
  Holds<Same<Readings<typeof INVOICE_FIELDS> & { lines: ExtractedLine[] }, ExtractedInvoice>>,
];

// ---------------------------------------------------------------------------------------------------------------------
// JSON schema (what the API is sent)
// ---------------------------------------------------------------------------------------------------------------------
type JsonSchema = { [key: string]: unknown };

function fieldJsonSchema(f: Field): JsonSchema {
  switch (f.kind) {
    case "text":
    case "label":
      return { type: "string", description: f.description };
    case "number":
      return { type: ["number", "null"], description: f.description };
    case "page":
      return { type: ["integer", "null"], description: f.description };
    case "flag":
      return { type: ["boolean", "null"], description: f.description };
    case "choice":
      return { type: "string", enum: [...f.values], description: f.description };
  }
}

function objectJsonSchema(properties: Record<string, JsonSchema>): JsonSchema {
  return { type: "object", properties, required: Object.keys(properties), additionalProperties: false };
}

const fieldsJsonSchema = (fields: Record<string, Field>): Record<string, JsonSchema> =>
  Object.fromEntries(Object.entries(fields).map(([name, f]) => [name, fieldJsonSchema(f)]));

/** `lines` sits between the payment details and the note, where the contract has it. */
function withLines<T>(fields: Record<string, T>, lines: T): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [name, value] of Object.entries(fields)) {
    if (name === "note") out.lines = lines;
    out[name] = value;
  }
  return out;
}

/** The schema for `output_config.format`: `{ invoices: [...] }`, one entry per document found in the file. */
export const EXTRACTION_JSON_SCHEMA: JsonSchema = objectJsonSchema({
  invoices: {
    type: "array",
    minItems: 1, // 0 and 1 are the only values the API supports; there is always at least one entry
    description: "One entry for each document found in the file, in the order they appear. Never empty: a file with no invoice in it still gets one entry of kind statement or other.",
    items: objectJsonSchema(withLines(fieldsJsonSchema(INVOICE_FIELDS), {
      type: "array",
      description: "The lines of an invoice or credit note, in printed order. Empty for statement and other.",
      items: objectJsonSchema(fieldsJsonSchema(LINE_FIELDS)),
    })),
  },
});

// ---------------------------------------------------------------------------------------------------------------------
// zod schema (what comes back is checked against)
// ---------------------------------------------------------------------------------------------------------------------
/** A real calendar date written yyyy-mm-dd (so not 2026-02-31). */
export function isIsoDate(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

function tidyText(raw: string | null, tidy: TextTidy | null): string | null {
  const s = (raw ?? "").trim();
  if (!s) return null;
  switch (tidy) {
    case "abn": // digits only; the bill builder checks the length and the check digits
      return s.replace(/\D/g, "") || null;
    case "date": // the printed copy is kept beside it, so a reading that is not a real date is dropped rather than passed on
      return isIsoDate(s) ? s : null;
    case "code":
      return s.toUpperCase();
    default:
      return s;
  }
}

function fieldZod(f: Field): z.ZodType {
  switch (f.kind) {
    case "text":
      return z.union([z.string(), z.null()]).transform((s) => tidyText(s, f.tidy));
    case "label":
      return z.string().transform((s) => s.trim());
    case "number": // JSON has no Infinity, but 1e999 parses to it
      return z.number().refine((n) => Number.isFinite(n), "must be a finite number").nullable();
    case "page": // only used to show the right pages; anything that is not a page number is "not known"
      return z.number().nullable().transform((n) => (n !== null && Number.isInteger(n) && n >= 1 ? n : null));
    case "flag":
      return z.boolean().nullable();
    case "choice": // the API does not promise the capitalisation of enum values
      return z.preprocess((v) => (typeof v === "string" ? v.trim().toLowerCase() : v), z.enum(f.values));
  }
}

const fieldsZod = (fields: Record<string, Field>): Record<string, z.ZodType> =>
  Object.fromEntries(Object.entries(fields).map(([name, f]) => [name, fieldZod(f)]));

// Built from the table at run time, so zod cannot infer the result; SchemaMatchesContract above is what ties the
// table to these types.
const lineSchema = z.object(fieldsZod(LINE_FIELDS)) as unknown as z.ZodType<ExtractedLine>;
const invoiceSchema = z.object(
  withLines(fieldsZod(INVOICE_FIELDS), z.array(lineSchema).max(MAX_LINES_PER_INVOICE)),
) as unknown as z.ZodType<ExtractedInvoice>;

/** Checks and tidies the reader's whole answer. Unknown keys are dropped; a missing or mistyped field fails. */
export const extractionSchema = z.object({ invoices: z.array(invoiceSchema).min(1) });
