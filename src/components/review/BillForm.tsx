"use client";

/**
 * The top of the bill: what kind of document it is, who it is from, its numbers and dates, and the totals exactly as
 * they are printed. Every box writes straight into the editor's draft (editor.setField); nothing here saves.
 *
 * The three totals are the document's own. A box whose figure the reader did not find says so underneath, whether it
 * is empty, was typed in, or (the total only) was added up by the app: a figure that is not on the document is never
 * shown as if it had been read from it.
 *
 * A box is outlined in red when the server's last check found something wrong with it and it has not been changed
 * since. The moment it is edited the outline goes: it comes back, if it still applies, with the next save.
 */
import { useMemo } from "react";
import DateField from "@/components/ui/DateField";
import MoneyInput from "@/components/ui/MoneyInput";
import { figuresRead } from "@/lib/bills/derive";
import { MAX_REF_LENGTH, cleanText, type DraftField } from "./editorModel";
import { FIELD_ID } from "./focus";
import SupplierPicker from "./SupplierPicker";
import type { BillEditor } from "./useBillEditor";

export default function BillForm({ editor, disabled, onAddSupplier }: {
  editor: BillEditor;
  disabled: boolean;
  onAddSupplier: (name: string) => void;
}) {
  const { draft, detail } = editor;
  const bill = detail.bill;

  /** The server's last check found this box wrong, and it has not been touched since. */
  const bad = (field: DraftField | "supplier_list_id") =>
    editor.fieldUnchanged(field) && editor.errors.some((i) => typeof i.line !== "number" && i.field === field);

  const refLength = draft.ref_number.trim().length;
  const refTooLong = refLength > MAX_REF_LENGTH;
  const printedNumber = bill.invoice_number?.trim() || null;
  const printedDiffers = !!printedNumber && printedNumber !== cleanText(draft.ref_number);
  const credit = draft.doc_type === "credit";

  // What the reader itself found on the document (null: this bill was not made from a reading). The server works it
  // out and sends it beside the bill (detail.figures_read), because the page leaves the reading itself on the server:
  // a bill opened from the page has no extraction here. The reading is the fallback for a copy that carries it.
  const sent = detail.figures_read;
  const read = useMemo(() => {
    if (sent) return sent;
    try {
      return figuresRead(bill.extraction);
    } catch {
      return null;
    }
  }, [sent, bill.extraction]);
  /** The note under a total's box when the reader did not find that figure on the document. */
  const notRead = (found: number | null | undefined, inBox: number | null): string | null => {
    if (!read || found !== null) return null;
    return inBox === null ? "None read from the document" : "Not read from the document";
  };
  const subtotalNote = notRead(read?.subtotalCents, draft.subtotal_cents);
  // GST printed against the lines is GST on the document, even with no GST total
  const gstNote = read?.gstOnLines ? null : notRead(read?.gstCents, draft.gst_cents);
  const addedUp = !!read && read.totalCents === null && read.subtotalCents !== null && read.gstCents !== null && draft.total_cents === read.subtotalCents + read.gstCents;
  const totalNote = addedUp ? "Not read from the document: the subtotal plus the GST" : notRead(read?.totalCents, draft.total_cents);

  return (
    <section className="card p-4" aria-label="Bill details">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 mb-4">
        <div className="seg w-full sm:w-64 shrink-0" role="group" aria-label="What kind of document this is">
          <button type="button" className={!credit ? "active" : ""} aria-pressed={!credit} disabled={disabled} onClick={() => editor.setField("doc_type", "bill")}>
            <span className="text-[.86rem] font-semibold">Bill</span>
          </button>
          <button type="button" className={credit ? "active" : ""} aria-pressed={credit} disabled={disabled} onClick={() => editor.setField("doc_type", "credit")}>
            <span className="text-[.86rem] font-semibold">Credit note</span>
          </button>
        </div>
        <p className="text-xs text-muted flex-1 min-w-[14rem] leading-relaxed">
          {credit
            ? "A credit from the supplier. Enter the amounts as they are printed, without a minus sign: Reckon records it as a Bill Credit."
            : "An invoice from the supplier. It goes into Reckon as a Bill."}
        </p>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-6 gap-x-3 gap-y-3.5">
        <div className="sm:col-span-6">
          <SupplierPicker editor={editor} invalid={bad("supplier_list_id")} disabled={disabled} onAddSupplier={onAddSupplier} />
        </div>

        <div className="sm:col-span-2">
          <div className="flex items-baseline justify-between gap-2">
            <label className="label" htmlFor={FIELD_ID.ref}>Ref No.</label>
            <span className={`text-xs num ${refTooLong ? "text-danger font-semibold" : "text-muted"}`} aria-hidden="true">{refLength}/{MAX_REF_LENGTH}</span>
          </div>
          <input
            id={FIELD_ID.ref}
            className={`field num ${bad("ref_number") || refTooLong ? "field-invalid" : ""}`}
            value={draft.ref_number}
            onChange={(e) => editor.setField("ref_number", e.target.value)}
            disabled={disabled}
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            aria-invalid={bad("ref_number") || refTooLong || undefined}
            aria-describedby={`${FIELD_ID.ref}-help`}
          />
          <p id={`${FIELD_ID.ref}-help`} className={`text-xs mt-1 min-h-[1.2rem] truncate ${refTooLong ? "text-danger" : "text-muted"}`} aria-live="polite" title={printedDiffers && !refTooLong ? `Printed as ${printedNumber}` : undefined}>
            {refTooLong
              ? `Reckon takes ${MAX_REF_LENGTH} characters at most. Take out ${refLength - MAX_REF_LENGTH}.`
              : printedDiffers ? `Printed as ${printedNumber}` : ""}
          </p>
        </div>

        <div className="sm:col-span-2">
          <label className="label" htmlFor={FIELD_ID.invoiceDate}>Invoice date</label>
          <DateField id={FIELD_ID.invoiceDate} value={draft.invoice_date} onChange={(d) => editor.setField("invoice_date", d)} invalid={bad("invoice_date")} disabled={disabled} />
        </div>

        <div className="sm:col-span-2">
          <label className="label" htmlFor={FIELD_ID.dueDate}>Due date</label>
          <DateField id={FIELD_ID.dueDate} value={draft.due_date} onChange={(d) => editor.setField("due_date", d)} invalid={bad("due_date")} disabled={disabled} />
        </div>

        <div className="sm:col-span-2">
          <label className="label" htmlFor={FIELD_ID.po}>PO number</label>
          <input
            id={FIELD_ID.po}
            className={`field num ${bad("po_number") ? "field-invalid" : ""}`}
            value={draft.po_number}
            onChange={(e) => editor.setField("po_number", e.target.value)}
            disabled={disabled}
            autoComplete="off"
            spellCheck={false}
          />
        </div>

        <div className="sm:col-span-4">
          <label className="label" htmlFor={FIELD_ID.memo}>Memo</label>
          <input
            id={FIELD_ID.memo}
            className={`field ${bad("memo") ? "field-invalid" : ""}`}
            value={draft.memo}
            onChange={(e) => editor.setField("memo", e.target.value)}
            disabled={disabled}
            autoComplete="off"
            placeholder="Optional. Shown on the bill in Reckon."
          />
        </div>
      </div>

      <div className="mt-4 pt-3.5 border-t border-line">
        <div className="text-[.78rem] font-semibold uppercase tracking-[.1em] text-muted mb-2.5">Totals printed on the document</div>
        <div className="grid grid-cols-3 gap-3">
          <div>
            <label className="label" htmlFor={FIELD_ID.subtotal}>Subtotal <span className="hidden sm:inline">before GST</span></label>
            <MoneyInput id={FIELD_ID.subtotal} value={draft.subtotal_cents} onChange={(c) => editor.setField("subtotal_cents", c)} allowNegative={false} invalid={bad("subtotal_cents")} disabled={disabled} />
            <NotRead note={subtotalNote} filled={draft.subtotal_cents !== null} />
          </div>
          <div>
            <label className="label" htmlFor={FIELD_ID.gst}>GST</label>
            <MoneyInput id={FIELD_ID.gst} value={draft.gst_cents} onChange={(c) => editor.setField("gst_cents", c)} allowNegative={false} invalid={bad("gst_cents")} disabled={disabled} />
            <NotRead note={gstNote} filled={draft.gst_cents !== null} />
          </div>
          <div>
            <label className="label" htmlFor={FIELD_ID.total}>Total <span className="hidden sm:inline">including GST</span></label>
            <MoneyInput id={FIELD_ID.total} value={draft.total_cents} onChange={(c) => editor.setField("total_cents", c)} allowNegative={false} invalid={bad("total_cents")} disabled={disabled} />
            <NotRead note={totalNote} filled={draft.total_cents !== null} />
          </div>
        </div>
      </div>
    </section>
  );
}

/** Under a total's box: the reader did not find this figure. Stands out when the box holds a figure all the same. */
function NotRead({ note, filled }: { note: string | null; filled: boolean }) {
  if (!note) return null;
  return <p className={`text-xs mt-1 leading-snug ${filled ? "text-warn font-semibold" : "text-muted"}`}>{note}</p>;
}
