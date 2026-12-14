"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import StatusPill from "@/components/ui/StatusPill";
import { CHECK_IN_RECKON_HINT, needsCheckInReckon } from "@/lib/bills/inReckon";
import { formatAuDate } from "@/lib/dates";
import { formatMoney } from "@/lib/money";
import { billHref, billNote, billRef, supplierLabel } from "./format";
import type { InboxBill, InboxTabId } from "./tabs";

export interface BillSelection {
  /** The ids that are ticked. */
  selected: ReadonlySet<string>;
  toggle: (id: string) => void;
  /** Ticks every bill, or clears them all when every one is already ticked. */
  toggleAll: () => void;
  /** Locks the tick boxes (while bills are being sent). */
  disabled?: boolean;
}

/**
 * The tick box's cell in the table: the label fills the whole cell (it cancels the cell's padding and puts it back
 * inside), so a press a little off the box still ticks it and does not open the bill.
 */
const TICK_CELL = "block -my-3 py-3 -mx-[.8rem] px-[.8rem] cursor-pointer has-[:disabled]:cursor-not-allowed";

/**
 * One tab's bills. From 640 px wide it is a table that scrolls sideways rather than squashing; on a phone each bill
 * is a card. The whole row (or card) opens the bill; the supplier's name is the real link, so the keyboard, a middle
 * click and "open in new tab" all work.
 *
 *   selection    adds a tick box to each row and one for all of them (Ready to send)
 *   rowActions   buttons at the end of each row (Sending and problems)
 */
export default function BillsTable({ bills, tabId, caption, selection, rowActions }: {
  bills: InboxBill[];
  tabId: InboxTabId;
  /** Names the table for screen readers, e.g. "Bills to check". */
  caption: string;
  selection?: BillSelection;
  rowActions?: (bill: InboxBill) => React.ReactNode;
}) {
  const router = useRouter();
  const allTicked = !!selection && bills.length > 0 && bills.every((b) => selection.selected.has(b.id));
  const someTicked = !!selection && bills.some((b) => selection.selected.has(b.id));

  function openRow(e: React.MouseEvent, href: string) {
    if (e.defaultPrevented || e.button !== 0) return;
    // the second click of a double click. When a dialog over the table closes on the first click (confirming a send,
    // say), the second lands on whichever row is underneath, and must not open that bill.
    if (e.detail > 1) return;
    // a tick box, a button or the link itself was pressed: that control does its own job
    if ((e.target as HTMLElement).closest("a, button, input, label, select, textarea")) return;
    // the person is selecting text to copy (a Ref No., an amount), not opening the bill
    if (window.getSelection()?.toString()) return;
    if (e.metaKey || e.ctrlKey || e.shiftKey) window.open(href, "_blank", "noopener");
    else router.push(href);
  }

  return (
    <>
      {/* 640 px and wider: a table */}
      <div className="card hidden sm:block overflow-x-auto">
        <table className={`table ${rowActions ? "min-w-[58rem]" : "min-w-[44rem]"}`}>
          <caption className="sr-only">{caption}</caption>
          <thead>
            <tr>
              {selection && (
                <th scope="col" className="w-11">
                  <label className={TICK_CELL}>
                    <input
                      type="checkbox"
                      className="block cursor-pointer disabled:cursor-not-allowed"
                      checked={allTicked}
                      ref={(el) => { if (el) el.indeterminate = someTicked && !allTicked; }}
                      disabled={selection.disabled || bills.length === 0}
                      onChange={selection.toggleAll}
                      aria-label={allTicked ? "Untick every bill" : "Tick every bill"}
                    />
                  </label>
                </th>
              )}
              <th scope="col">Supplier</th>
              <th scope="col">Ref No.</th>
              <th scope="col">Invoice date</th>
              <th scope="col" className="text-right">Total</th>
              <th scope="col">Status</th>
              {rowActions && <th scope="col"><span className="sr-only">Actions</span></th>}
            </tr>
          </thead>
          <tbody>
            {bills.map((bill) => {
              const href = billHref(bill.id);
              const supplier = supplierLabel(bill);
              const ref = billRef(bill);
              const note = billNote(tabId, bill);
              return (
                <tr key={bill.id} className="cursor-pointer" onClick={(e) => openRow(e, href)}>
                  {selection && (
                    <td className="w-11">
                      <label className={TICK_CELL}>
                        <input
                          type="checkbox"
                          className="block cursor-pointer disabled:cursor-not-allowed"
                          checked={selection.selected.has(bill.id)}
                          disabled={selection.disabled}
                          onChange={() => selection.toggle(bill.id)}
                          aria-label={`Send ${supplier}${ref ? `, Ref No. ${ref}` : ""}`}
                        />
                      </label>
                    </td>
                  )}
                  <td className="max-w-[22rem]">
                    <Link href={href} prefetch={false} className={`block truncate hover:text-accent ${bill.supplier_list_id ? "font-medium" : "text-muted"}`} title={supplier}>
                      {supplier}
                    </Link>
                    <Tags bill={bill} />
                  </td>
                  <td className="num text-ink-2 max-w-[12rem] truncate" title={ref ?? undefined}>{ref ?? <Dash />}</td>
                  <td className="num text-ink-2 whitespace-nowrap">{bill.invoice_date ? formatAuDate(bill.invoice_date) : <Dash />}</td>
                  <td className="num text-right font-medium whitespace-nowrap">{formatMoney(bill.total_cents) || <Dash />}</td>
                  <td className={note ? "min-w-[13rem] max-w-[26rem]" : "whitespace-nowrap"}>
                    <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
                      <StatusPill status={bill.status} explanation={needsCheckInReckon(bill) ? CHECK_IN_RECKON_HINT : undefined} />
                      {needsCheckInReckon(bill) && <CheckInReckonTag />}
                    </span>
                    {note && <div className={`text-xs leading-snug mt-0.5 ${note.tone === "danger" ? "text-ink-2" : "text-muted"}`}>{note.text}</div>}
                  </td>
                  {rowActions && <td><div className="flex items-center justify-end gap-1.5">{rowActions(bill)}</div></td>}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* phones: a card for each bill */}
      <ul className="sm:hidden space-y-2" aria-label={caption}>
        {selection && bills.length > 1 && (
          <li>
            <label className="flex items-center gap-2.5 px-1 py-2.5 text-sm text-ink-2">
              <input
                type="checkbox"
                checked={allTicked}
                ref={(el) => { if (el) el.indeterminate = someTicked && !allTicked; }}
                disabled={selection.disabled}
                onChange={selection.toggleAll}
              />
              {allTicked ? "Untick every bill" : "Tick every bill"}
            </label>
          </li>
        )}
        {bills.map((bill) => {
          const href = billHref(bill.id);
          const supplier = supplierLabel(bill);
          const ref = billRef(bill);
          const note = billNote(tabId, bill);
          return (
            <li key={bill.id} className="card p-3">
              <div className="flex items-start gap-3">
                {selection && (
                  // the label reaches the card's edges, so there is a thumb-sized area to press, not an 18 px box
                  <label className="-m-3 p-3 shrink-0">
                    <input
                      type="checkbox"
                      className="block mt-0.5"
                      checked={selection.selected.has(bill.id)}
                      disabled={selection.disabled}
                      onChange={() => selection.toggle(bill.id)}
                      aria-label={`Send ${supplier}${ref ? `, Ref No. ${ref}` : ""}`}
                    />
                  </label>
                )}
                <Link href={href} prefetch={false} className="block min-w-0 flex-1">
                  <span className="flex items-start justify-between gap-3">
                    <span className={`min-w-0 break-words leading-snug ${bill.supplier_list_id ? "font-medium" : "text-muted"}`}>{supplier}</span>
                    <span className="num font-semibold shrink-0">{formatMoney(bill.total_cents) || <Dash />}</span>
                  </span>
                  <span className="block num text-xs text-muted mt-0.5 break-words">
                    {ref ? `Ref No. ${ref}` : "No Ref No."}{bill.invoice_date ? ` · ${formatAuDate(bill.invoice_date)}` : ""}
                  </span>
                  <span className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1">
                    <StatusPill status={bill.status} explanation={needsCheckInReckon(bill) ? CHECK_IN_RECKON_HINT : undefined} />
                    {needsCheckInReckon(bill) && <CheckInReckonTag />}
                    <Tags bill={bill} inline />
                  </span>
                  {note && <span className={`block text-xs leading-snug mt-1 ${note.tone === "danger" ? "text-ink-2" : "text-muted"}`}>{note.text}</span>}
                </Link>
              </div>
              {rowActions && <div className="mt-2.5 flex flex-wrap items-center justify-end gap-1.5">{rowActions(bill)}</div>}
            </li>
          );
        })}
      </ul>
    </>
  );
}

function Dash() {
  return <span className="text-muted"><span aria-hidden="true">–</span><span className="sr-only">none</span></span>;
}

/**
 * The red label beside "In Reckon" for a bill that was created in Reckon but still needs a person to check it there
 * (Reckon's total is not the bill's, say). The grey sentence under the status says what; this is what catches the eye.
 */
function CheckInReckonTag() {
  return (
    <span
      className="inline-flex items-center rounded border border-danger/55 bg-danger/10 px-1.5 text-[.72rem] font-semibold uppercase tracking-wide leading-5 text-danger whitespace-nowrap"
      title={CHECK_IN_RECKON_HINT}
    >
      Check in Reckon
    </span>
  );
}

/** The small labels under a supplier: a credit note, and a supplier that has not been matched to Reckon yet. */
function Tags({ bill, inline }: { bill: InboxBill; inline?: boolean }) {
  const credit = bill.doc_type === "credit";
  const unmatched = !bill.supplier_list_id;
  if (!credit && !unmatched) return null;
  const Wrap = inline ? "span" : "div";
  return (
    <Wrap className={`flex flex-wrap items-center gap-x-2 gap-y-1 ${inline ? "" : "mt-1"}`}>
      {credit && (
        <span className="inline-flex items-center rounded border border-warn/45 bg-warn/10 px-1.5 text-[.72rem] font-semibold uppercase tracking-wide leading-5 text-warn" title="A credit note. It goes into Reckon as a Bill Credit and takes away from what is owed.">
          Credit note
        </span>
      )}
      {unmatched && <span className="text-xs text-warn" title="The supplier on this document has not been matched to a supplier in Reckon. Open the bill to choose one.">No supplier yet</span>}
    </Wrap>
  );
}
