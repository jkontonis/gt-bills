"use client";

import { useState } from "react";
import Link from "next/link";
import { CheckCircle2, Send } from "lucide-react";
import Banner from "@/components/ui/Banner";
import EmptyState from "@/components/ui/EmptyState";
import BillsTable from "./BillsTable";
import { billHref, count, supplierLabel } from "./format";
import { ReckonNotReady, useReckonReadiness } from "./ReckonReadiness";
import SendConfirm from "./SendConfirm";
import { useSendJob } from "./sendStore";
import type { InboxBill } from "./tabs";

/**
 * The "Sending and problems" tab: bills Reckon turned away, and bills Reckon is still working on.
 *
 * - Not sent: the reason is under the status. "Send again" goes through the same confirmation and the same send as
 *   Ready to send; "Open" is for fixing the bill first. With several, "Send all again" does them in one go.
 * - Sending / Checking with Reckon: nothing to press. The header's watcher keeps asking Reckon and refreshes the page
 *   when they settle.
 */
export default function ProblemsPanel({ bills }: { bills: InboxBill[] }) {
  const [confirming, setConfirming] = useState<InboxBill[] | null>(null);
  const job = useSendJob();
  const sending = job?.state === "sending";
  const failed = bills.filter((b) => b.status === "post_failed");
  const inFlight = bills.length - failed.length;
  const { readiness, recheck, rechecking } = useReckonReadiness(failed.length > 0, job ? `${job.seq}:${job.state}` : "");
  const blocked = readiness.phase === "blocked";
  const cannotSend = sending || blocked || readiness.phase === "checking";

  if (bills.length === 0) {
    return (
      <div className="card">
        <EmptyState icon={CheckCircle2} title="Nothing is sending and nothing has gone wrong" body="Bills that Reckon is still working on, and bills Reckon has turned away, show here." />
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {inFlight > 0 && (
        <Banner kind="info" title={`${count(inFlight, "bill")} ${inFlight === 1 ? "is" : "are"} with Reckon now`}>
          The app is checking with Reckon and will not send anything twice. This page updates by itself; there is nothing you need to do.
        </Banner>
      )}
      {blocked && <ReckonNotReady readiness={readiness} recheck={recheck} rechecking={rechecking} />}
      {failed.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 min-h-[2.4rem]">
          <p className="text-sm text-ink-2">
            <span className="font-semibold text-ink num">{count(failed.length, "bill")}</span> {failed.length === 1 ? "was" : "were"} not sent. Read the reason,
            deal with it (open the bill if its details need changing), then send it again.
          </p>
          {failed.length > 1 && !blocked && (
            <button type="button" className="btn ml-auto max-sm:w-full" disabled={cannotSend} onClick={() => setConfirming(failed)}>
              <Send size={15} aria-hidden="true" /> Send all {failed.length} again
            </button>
          )}
        </div>
      )}
      <BillsTable
        bills={bills}
        tabId="problems"
        caption="Bills being sent, and bills that were not sent"
        rowActions={(bill) => (
          <>
            {bill.status === "post_failed" && !blocked && (
              <button type="button" className="btn btn-sm" disabled={cannotSend} onClick={() => setConfirming([bill])} aria-label={`Send ${supplierLabel(bill)} again`}>
                <Send size={14} aria-hidden="true" /> Send again
              </button>
            )}
            {/* a link styled as a button gets smaller, bolder type than the real button beside it: match the button */}
            <Link href={billHref(bill.id)} prefetch={false} className="btn btn-sm btn-ghost text-[15px] font-normal">Open</Link>
          </>
        )}
      />
      <SendConfirm bills={confirming} again onClose={() => setConfirming(null)} />
    </div>
  );
}
