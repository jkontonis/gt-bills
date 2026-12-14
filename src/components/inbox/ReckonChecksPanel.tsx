"use client";

import Link from "next/link";
import Banner from "@/components/ui/Banner";
import BillsTable from "./BillsTable";
import { billHref, count as countWords, supplierLabel } from "./format";
import type { InboxBill } from "./tabs";

/**
 * The top of the "Sending and problems" tab: bills that are in Reckon but still need a person to check them there.
 *
 * Reckon sometimes creates a bill that is not the bill that was sent: it works the GST out itself and the total lands
 * a few cents (or more) away from the supplier's invoice, or the same bill turns out to be there twice. The bill is
 * "In Reckon" all the same, so it would otherwise sit unnoticed among hundreds of others. It is listed here, in red,
 * from the moment the app finds out (straight after a send, or later when the app confirms a send with Reckon) until
 * someone marks it as checked on the bill's own screen, where both totals and what to do in Reckon are set out.
 *
 * There is no "mark as checked" button in this list on purpose: it belongs beside the figures, after a look in Reckon.
 */
export default function ReckonChecksPanel({ bills, count }: {
  /** The most recently sent of them (the page sends up to 200). */
  bills: InboxBill[];
  /** How many there are in all. */
  count: number;
}) {
  if (count <= 0 || bills.length === 0) return null;
  const one = count === 1;
  return (
    <div className="space-y-3">
      <Banner kind="danger" title={`${countWords(count, "bill")} in Reckon ${one ? "needs" : "need"} checking there`}>
        Reckon created {one ? "this bill" : "these bills"}, but something about {one ? "it" : "each of them"} is not as it should be. Most often Reckon has worked the
        GST out for itself, so its total is not the total on the supplier&apos;s invoice. Open {one ? "it" : "each one"} to see both totals and what to do in Reckon.{" "}
        {one ? "It stays" : "They stay"} here until someone marks {one ? "it" : "them"} as checked.
      </Banner>
      <BillsTable
        bills={bills}
        tabId="problems"
        caption="Bills in Reckon that need checking there"
        rowActions={(bill) => (
          <Link href={billHref(bill.id)} prefetch={false} className="btn btn-sm text-[15px] font-normal whitespace-nowrap" aria-label={`Open ${supplierLabel(bill)} to check it`}>
            Open to check
          </Link>
        )}
      />
      {count > bills.length && <p className="text-sm text-muted px-1">Showing the {bills.length} sent most recently. The rest show as these are dealt with.</p>}
    </div>
  );
}
