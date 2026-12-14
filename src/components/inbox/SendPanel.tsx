"use client";

import { useCallback, useMemo, useState } from "react";
import Link from "next/link";
import { CheckCircle2, Send } from "lucide-react";
import Banner from "@/components/ui/Banner";
import EmptyState from "@/components/ui/EmptyState";
import Spinner from "@/components/ui/Spinner";
import BillsTable, { type BillSelection } from "./BillsTable";
import { count, describeBatch } from "./format";
import { ReckonCopyMissed, ReckonNotReady, useReckonReadiness } from "./ReckonReadiness";
import SendConfirm from "./SendConfirm";
import { useSendJob } from "./sendStore";
import { inboxTabHref, type InboxBill } from "./tabs";

/**
 * The "Ready to send" tab: the approved bills, each with a tick box (all ticked to start with), and one button that
 * sends the ticked ones to Reckon after a confirmation.
 *
 * - What is remembered is which bills have been UNticked, so a bill approved a moment ago arrives ticked.
 * - While Reckon is not ready (not set up, not connected, no company file, lists never copied, paused) a strip says
 *   what is missing in place of the button.
 * - While a send is running the button and the tick boxes are locked; SendStatus, above the tabs, shows progress.
 *
 * `notSent` and `toCheck` are the counts for the neighbouring tabs, used for the pointers at the top and in the
 * empty state.
 */
export default function SendPanel({ bills, notSent, toCheck }: { bills: InboxBill[]; notSent: number; toCheck: number }) {
  const [unticked, setUnticked] = useState<ReadonlySet<string>>(() => new Set());
  const [confirming, setConfirming] = useState<InboxBill[] | null>(null);
  const job = useSendJob();
  const sending = job?.state === "sending";
  const { readiness, recheck, rechecking } = useReckonReadiness(bills.length > 0, job ? `${job.seq}:${job.state}` : "");

  const chosen = useMemo(() => bills.filter((b) => !unticked.has(b.id)), [bills, unticked]);
  const selected = useMemo(() => new Set(chosen.map((b) => b.id)), [chosen]);

  const toggle = useCallback((id: string) => {
    setUnticked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  const toggleAll = useCallback(() => {
    setUnticked((prev) => (bills.some((b) => prev.has(b.id)) ? new Set() : new Set(bills.map((b) => b.id))));
  }, [bills]);

  const selection: BillSelection = { selected, toggle, toggleAll, disabled: sending };
  const blocked = readiness.phase === "blocked";

  const pointer = notSent > 0 && (
    <Banner kind="danger" title={`${count(notSent, "bill")} ${notSent === 1 ? "was" : "were"} not sent`} action={<Link href={inboxTabHref("problems")} className="btn btn-sm text-[15px] font-normal">See why</Link>}>
      Reckon turned {notSent === 1 ? "it" : "them"} away. The reason for each is under Sending and problems.
    </Banner>
  );

  if (bills.length === 0) {
    return (
      <div className="space-y-3">
        {pointer}
        <div className="card">
          <EmptyState
            icon={CheckCircle2}
            title="Nothing is waiting to be sent"
            body={toCheck > 0
              ? `Bills show here once they have been checked and approved. ${count(toCheck, "bill")} ${toCheck === 1 ? "is" : "are"} waiting to be checked.`
              : "Bills show here once they have been checked and approved."}
            action={toCheck > 0 ? <Link href={inboxTabHref("check")} className="btn btn-primary text-[15px] font-normal">Show the bills to check</Link> : undefined}
          />
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {pointer}
      {blocked && <ReckonNotReady readiness={readiness} recheck={recheck} rechecking={rechecking} />}
      {readiness.phase === "ready" && readiness.missedCopy && <ReckonCopyMissed due={readiness.missedCopy} />}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 min-h-[2.4rem]">
        <p className="text-sm text-ink-2" role="status" aria-live="polite">
          {chosen.length === 0
            ? <>None of the {count(bills.length, "bill")} {bills.length === 1 ? "is" : "are"} ticked.</>
            : <>
                <span className="font-semibold text-ink num">{chosen.length} of {bills.length}</span> ticked: <span className="num">{describeBatch(chosen)}</span>
              </>}
        </p>
        {!blocked && (
          <button
            type="button"
            className="btn btn-primary ml-auto max-sm:w-full"
            disabled={sending || chosen.length === 0 || readiness.phase === "checking"}
            title={readiness.phase === "checking" ? "Checking the connection to Reckon" : undefined}
            onClick={() => setConfirming(chosen)}
          >
            {sending ? <Spinner /> : <Send size={16} aria-hidden="true" />}
            {sending ? "Sending" : `Send ${chosen.length} to Reckon`}
          </button>
        )}
      </div>
      <BillsTable bills={bills} tabId="send" caption="Bills ready to send to Reckon" selection={selection} />
      <SendConfirm bills={confirming} onClose={() => setConfirming(null)} />
    </div>
  );
}
