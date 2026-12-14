/**
 * What the AI reader returns for one document. This is the contract between the reader (lib/extract) and the bill
 * builder (lib/bills/derive). Amounts here are dollars exactly as printed (the builder converts to cents);
 * everything is nullable because documents are messy and "not shown" must never be guessed.
 */

export type DocKind = "invoice" | "credit_note" | "statement" | "other";

export type GstTreatment =
  | "taxable" // the line carries GST
  | "gst_free" // the document marks the line GST-free / 0% / "FRE" / no asterisk where asterisks mean GST
  | "unknown"; // the document does not say for this line

export interface ExtractedLine {
  description: string;
  product_code: string | null;
  quantity: number | null;
  unit: string | null; // kg, ea, ctn ...
  unit_price: number | null; // dollars as printed (may have more than two decimals)
  amount: number | null; // dollars: the line's own amount column
  amount_includes_gst: boolean | null; // whether that printed line amount includes GST
  gst_amount: number | null; // dollars of GST for this line, only when the document prints it per line
  gst_treatment: GstTreatment;
}

export interface ExtractedInvoice {
  kind: DocKind;
  kind_note: string | null; // for statement / other: what it is, in a few words
  page_from: number | null; // 1-based pages this invoice occupies in the file
  page_to: number | null;

  supplier_name: string | null; // the business that issued the document, as printed
  supplier_abn: string | null; // as printed (the builder strips spaces and checks it)
  supplier_list_id: string | null; // the reader's pick from the known-supplier list, or null when none clearly fits
  bill_to_name: string | null; // who the document is addressed to

  invoice_number: string | null;
  invoice_date_printed: string | null; // exactly as printed, e.g. "03/04/26"
  invoice_date: string | null; // the reader's yyyy-mm-dd reading (day-first, Australian)
  due_date_printed: string | null;
  due_date: string | null;
  po_number: string | null;
  currency: string | null; // ISO code when the document states one, else null (AUD assumed)

  subtotal_ex_gst: number | null; // dollars
  gst_total: number | null;
  total_inc_gst: number | null;
  amount_due: number | null; // when different from the total (part paid, credits applied)

  bank_bsb: string | null; // payment details printed on the document
  bank_account: string | null;

  lines: ExtractedLine[];
  note: string | null; // anything a careful bookkeeper should know: handwriting, stamps, unreadable parts, oddities
  confidence: "high" | "medium" | "low";
}

export interface Extraction {
  invoices: ExtractedInvoice[];
  model: string; // the model that produced it
}

/** What the reader is told about the business's suppliers so it can match and follow house rules. */
export interface ReaderContext {
  businessName: string; // who the bills are addressed to; the reader must not pick this as the supplier
  businessAbn: string | null;
  suppliers: Array<{ list_id: string; name: string; abn: string | null; notes: string | null }>;
  today: string; // yyyy-mm-dd, Melbourne
}

export interface ReaderInput {
  bytes: Uint8Array;
  contentType: string;
  fileName: string;
}

export class ReaderError extends Error {
  /** `userMessage` is safe to show to staff as-is. */
  constructor(
    public readonly userMessage: string,
    public readonly cause_?: unknown,
  ) {
    super(userMessage);
    this.name = "ReaderError";
  }
}
