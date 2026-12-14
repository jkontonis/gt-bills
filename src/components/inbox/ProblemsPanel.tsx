"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { CheckCircle2, RotateCw, Send } from "lucide-react";
import Banner from "@/components/ui/Banner";
import EmptyState from "@/components/ui/EmptyState";
import Spinner from "@/components/ui/Spinner";
import { useToast } from "@/components/ui/Toast";
import { api, apiErrorMessage } from "@/lib/api/client";
import type { RecheckBody, RecheckResponse } from "@/lib/api/types";
import { afterRecheck } from "@/lib/status";
import BillsTable from "./BillsTable";
import { billHref, count, supplierLabel, withReckonNote } from "./format";
import { ReckonNotReady, useReckonReadiness } from "./ReckonReadiness";
import SendConfirm from "./SendConfirm";
import { useSendJob } from "./sendStore";
import type { InboxBill } from "./tabs";

/**
 * The "Sending and problems" tab: bills Reckon turned away, and bills Reckon is still working on.
 *
 * - Not sent: the reason is under the status. "Send again" goes through the same confirmation and the same send as
 *   Ready to send; "Open" is for fixing the bill first. With several, "Send all again" does them in one go.
 *   "Send again" only ever sends a bill exactly as it was approved: one that was changed after Reckon turned it away
 *   is back in To check (the server refuses to send it, whatever this list still shows) until it is approved again.
 * - Sending: nothing to press. The header's watcher keeps asking Reckon and refreshes the page when it settles.
 * - Checking with Reckon: the watcher keeps asking as well, and "Check with Reckon again" asks straight away (the same
 *   POST /api/bills/[id]/recheck the bill's own page uses, in the same words). It only ever looks in Reckon; it never
 *   sends. "Mark as not sent" is on the bill's own page only, because it needs a careful look at the bill first. When
 *   a listed bill is one Reckon keeps refusing to look up, the note above says an admin is needed (withReckonNote),
 *   not that there is nothing to do.
 */
export default function ProblemsPanel({ bills }: { bills: InboxBill[] }) {
  const [confirming, setConfirming] = useState<InboxBill[] | null>(null);
  /** The bill Reckon is being asked about right now. One at a time: Reckon answers one question at a time anyway. */
  const [asking, setAsking] = useState<string | null>(null);
  const { toast } = useToast();
  const router = useRouter();
  const job = useSendJob();
  const sending = job?.state === "sending";
  const failed = bills.filter((b) => b.status === "post_failed");
  const inFlight = bills.length - failed.length;
  // usually nothing to do; but a bill Reckon keeps refusing to look up waits for an admin, and the note says so
  const withReckon = withReckonNote(bills);
  const { readiness, recheck, rechecking } = useReckonReadiness(failed.length > 0, job ? `${job.seq}:${job.state}` : "");
  const blocked = readiness.phase === "blocked";
  const cannotSend = sending || blocked || readiness.phase === "checking";

  async function checkWithReckon(bill: InboxBill) {
    if (asking) return;
    setAsking(bill.id);
    try {
      const body: RecheckBody = {};
      const answer = await api<RecheckResponse>(`/api/bills/${encodeURIComponent(bill.id)}/recheck`, { method: "POST", body });
      toast(afterRecheck(answer.bill.status));
    } catch (e) {
      toast({ kind: "error", text: apiErrorMessage(e, "Reckon could not be asked about this bill just now. Try again in a few minutes.") });
    } finally {
      setAsking(null);
      router.refresh(); // wherever the bill ended up, show the list as it stands now
    }
  }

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
        <Banner kind={withReckon.adminNeeded > 0 ? "warn" : "info"} title={`${count(inFlight, "bill")} ${inFlight === 1 ? "is" : "are"} with Reckon now`}>
          {withReckon.text}
          {asking && <span className="block mt-1" aria-live="polite">Asking Reckon now. This can take a few minutes.</span>}
        </Banner>
      )}
      {blocked && <ReckonNotReady readiness={readiness} recheck={recheck} rechecking={rechecking} />}
      {failed.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 min-h-[2.4rem]">
          <p className="text-sm text-ink-2">
            <span className="font-semibold text-ink num">{count(failed.length, "bill")}</span> {failed.length === 1 ? "was" : "were"} not sent. Read the reason,
            deal with it (open the bill if its details need changing), then send it again. A bill that is changed goes back to To check, and has to be approved
            again before it can be sent.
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
            {bill.status === "post_unknown" && (
              <button
                type="button"
                className="btn btn-sm whitespace-nowrap"
                disabled={asking !== null || sending}
                onClick={() => void checkWithReckon(bill)}
                title="Look in Reckon for this bill now"
                aria-label={`Check with Reckon again about ${supplierLabel(bill)}`}
              >
                {asking === bill.id ? <Spinner size={14} /> : <RotateCw size={14} aria-hidden="true" />} Check with Reckon again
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
