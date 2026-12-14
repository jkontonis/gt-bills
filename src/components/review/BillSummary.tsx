"use client";

/**
 * The bill, read-only: what is shown once it is approved, with Reckon, in Reckon, or discarded. The same facts as
 * the form, laid out to be read rather than typed into, and the lines as a table that scrolls sideways on a small
 * screen rather than squeezing.
 */
import { useRefData } from "@/components/shell/RefDataProvider";
import { formatAuDate } from "@/lib/dates";
import { formatMoney } from "@/lib/money";
import type { BillDetail } from "@/lib/api/types";
import { abnLabel } from "./format";

export default function BillSummary({ detail, supplierName }: { detail: BillDetail; supplierName: string | null }) {
  const { labelFor, accountById, classOptions } = useRefData();
  const bill = detail.bill;
  const lines = bill.lines.slice().sort((a, b) => a.position - b.position);
  const showClass = classOptions.length > 0 || lines.some((l) => l.class_list_id);
  const linesEx = lines.reduce((sum, l) => sum + l.amount_ex_cents, 0);
  const linesGst = lines.reduce((sum, l) => sum + l.gst_cents, 0);
  const printedAbn = abnLabel(bill.supplier_abn_printed);

  const codedTo = (line: BillDetail["bill"]["lines"][number]) => {
    if (line.target === "item") return labelFor("item", line.item_list_id) ?? "No item chosen";
    const account = line.account_list_id ? accountById.get(line.account_list_id) : undefined;
    const name = labelFor("account", line.account_list_id);
    if (!name) return "No account chosen";
    const number = account?.account_number?.trim();
    return number && !name.startsWith(number) ? `${number} · ${name}` : name;
  };

  return (
    <>
      <section className="card p-4" aria-label="Bill details">
        <dl className="grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-3.5">
          <Fact label="Supplier" wide>
            <span className="font-semibold">{supplierName ?? "No supplier chosen"}</span>
            {(bill.supplier_name_printed || printedAbn) && (
              <span className="block text-xs text-muted mt-0.5">
                On the document: {bill.supplier_name_printed?.trim() || "no name read"}{printedAbn ? ` · ${printedAbn}` : ""}
              </span>
            )}
          </Fact>
          <Fact label="Kind">{bill.doc_type === "credit" ? "Credit note" : "Bill"}</Fact>
          <Fact label="Ref No."><span className="num">{bill.ref_number?.trim() || "None"}</span></Fact>
          <Fact label="Invoice date"><span className="num">{bill.invoice_date ? formatAuDate(bill.invoice_date) : "None"}</span></Fact>
          <Fact label="Due date"><span className="num">{bill.due_date ? formatAuDate(bill.due_date) : "None"}</span></Fact>
          <Fact label="PO number"><span className="num">{bill.po_number?.trim() || "None"}</span></Fact>
          <Fact label="Memo" wide>{bill.memo?.trim() || "None"}</Fact>
          <Fact label="Subtotal before GST"><span className="num">{amount(bill.subtotal_cents)}</span></Fact>
          <Fact label="GST"><span className="num">{amount(bill.gst_cents)}</span></Fact>
          <Fact label="Total including GST"><span className="num font-semibold text-base">{amount(bill.total_cents)}</span></Fact>
        </dl>
      </section>

      <section className="card" aria-label="Lines">
        <div className="px-4 pt-3.5 pb-1 flex items-baseline gap-3">
          <h2 className="text-[.78rem] font-semibold uppercase tracking-[.1em] text-muted">Lines</h2>
          <span className="text-xs text-muted">{bill.line_mode === "lines" ? "Every line of the invoice" : "Coded as one line"}</span>
        </div>
        {lines.length === 0 ? (
          <p className="text-sm text-muted px-4 py-4">This bill has no lines.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="table min-w-[38rem]">
              <thead>
                <tr>
                  <th>Description</th>
                  <th>Coded to</th>
                  {showClass && <th>Class</th>}
                  <th>Tax code</th>
                  <th className="text-right">Ex GST</th>
                  <th className="text-right">GST</th>
                  <th className="text-right">Total</th>
                </tr>
              </thead>
              <tbody>
                {lines.map((line) => (
                  <tr key={line.id}>
                    <td className="max-w-[18rem]">
                      <span className="block break-words">{line.description || <span className="text-muted">No description</span>}</span>
                      {line.target === "item" && line.quantity !== null && <span className="block text-xs text-muted num">Quantity {line.quantity}</span>}
                    </td>
                    <td>{codedTo(line)}</td>
                    {showClass && <td>{labelFor("class", line.class_list_id) ?? ""}</td>}
                    <td className="num">{labelFor("taxCode", line.tax_code) ?? line.tax_code ?? ""}</td>
                    <td className="num text-right whitespace-nowrap">{formatMoney(line.amount_ex_cents)}</td>
                    <td className="num text-right whitespace-nowrap">{formatMoney(line.gst_cents)}</td>
                    <td className="num text-right whitespace-nowrap font-semibold">{formatMoney(line.amount_ex_cents + line.gst_cents)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="[&>td]:border-t [&>td]:border-line [&>td]:border-b-0">
                  <td colSpan={showClass ? 4 : 3} className="text-right text-muted">The lines add up to</td>
                  <td className="num text-right whitespace-nowrap font-semibold">{formatMoney(linesEx)}</td>
                  <td className="num text-right whitespace-nowrap font-semibold">{formatMoney(linesGst)}</td>
                  <td className="num text-right whitespace-nowrap font-semibold">{formatMoney(linesEx + linesGst)}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}
      </section>
    </>
  );
}

const amount = (cents: number | null) => (cents === null ? "None" : formatMoney(cents));

function Fact({ label, wide, children }: { label: string; wide?: boolean; children: React.ReactNode }) {
  return (
    <div className={wide ? "col-span-2 sm:col-span-3" : ""}>
      <dt className="text-xs text-muted mb-0.5">{label}</dt>
      <dd className="text-sm break-words">{children}</dd>
    </div>
  );
}
