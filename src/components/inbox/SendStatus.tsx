"use client";

import { forwardRef, useEffect, useRef } from "react";
import Link from "next/link";
import { Loader2, type LucideIcon, type LucideProps } from "lucide-react";
import Banner, { type BannerKind } from "@/components/ui/Banner";
import { useToast } from "@/components/ui/Toast";
import { billHref, count, formatClock } from "./format";
import { finishedText, outcomeDetail, outcomeWords, summarise } from "./sendSummary";
import { dismissSend, useSendJob, type SendJob } from "./sendStore";
import { inboxTabHref } from "./tabs";

/** The banner's icon while a send is running: the usual circle, turning. */
const Turning: LucideIcon = forwardRef<SVGSVGElement, LucideProps>(function Turning({ className = "", ...rest }, ref) {
  return <Loader2 ref={ref} {...rest} className={`animate-spin ${className}`} />;
});

/** How many bills the outcome lists one by one before it points to the tab instead. */
const LISTED = 8;

/**
 * The strip at the top of the inbox for the send this browser tab started: "Sending" for as long as Reckon takes
 * (minutes, sometimes), then where each bill ended up. It stays until it is dismissed, on every tab, and is still
 * there after a visit to another screen. Draws nothing when no send has been started.
 */
export default function SendStatus() {
  const job = useSendJob();
  const { toast } = useToast();

  // The strip is at the top of the page and the person may be well down a list when Reckon answers: say so in the
  // corner as well. Only for a send that finished while this screen was showing it as "Sending"; one that finished
  // during a visit elsewhere is simply waiting in the strip.
  const stage = job ? `${job.seq}:${job.state}` : "";
  const lastStage = useRef(stage);
  useEffect(() => {
    const before = lastStage.current;
    lastStage.current = stage;
    if (!job || job.state === "sending" || before !== `${job.seq}:sending`) return;
    if (job.state === "failed") {
      toast({ kind: "error", text: job.uncertain ? "The app lost touch with Reckon part way through. See the top of the inbox." : job.error ?? "The bills were not sent." });
      return;
    }
    const sum = summarise(job);
    toast({
      // a bill that is in Reckon but needs checking there is not good news: it is said as loudly as one that was not sent
      kind: sum.kind === "danger" ? "error" : sum.kind,
      text: finishedText(sum),
    });
  }, [job, stage, toast]);

  if (!job) return null;
  if (job.state === "sending") return <Sending job={job} />;
  if (job.state === "failed") return <Failed job={job} />;
  return <Done job={job} />;
}

function Sending({ job }: { job: SendJob }) {
  const started = formatClock(job.startedAt);
  return (
    <Banner kind="info" icon={Turning} title={`Sending ${count(job.bills.length, "bill")} to Reckon`}>
      This can take a few minutes; you can keep working.{started ? ` Started at ${started}.` : ""}
    </Banner>
  );
}

function Failed({ job }: { job: SendJob }) {
  return (
    <Banner
      kind="danger"
      title={job.uncertain ? "The app lost touch with Reckon part way through" : `The ${job.bills.length === 1 ? "bill was" : "bills were"} not sent`}
      onDismiss={dismissSend}
      action={job.uncertain ? <Link href={inboxTabHref("problems")} className="btn btn-sm text-[15px] font-normal">See Sending and problems</Link> : undefined}
    >
      {job.error}
      {job.uncertain && (
        <span className="block mt-1">
          Some of the {count(job.bills.length, "bill")} may have reached Reckon all the same. The app is checking, and nothing will be sent twice. Look under
          Sending and problems and In Reckon before sending anything again.
        </span>
      )}
    </Banner>
  );
}

/**
 * How the send went (the counting is sendSummary's). "Nothing more to do" is said only when every bill is in Reckon
 * and none of them needs checking there; a bill Reckon created with a different total is listed, in red, with what
 * to check.
 */
function Done({ job }: { job: SendJob }) {
  const { n, needCheck, stillGoing, notSent, others, remarks, title, kind: summaryKind } = summarise(job);
  const kind: BannerKind = summaryKind;

  return (
    <Banner
      kind={kind}
      title={title}
      onDismiss={dismissSend}
      action={others.length > 0 ? <Link href={inboxTabHref("problems")} className="btn btn-sm text-[15px] font-normal">See Sending and problems</Link> : undefined}
    >
      {others.length === 0 && n === 1 && remarks.length === 1 && <span className="block">{outcomeDetail(remarks[0].result)}</span>}
      {others.length === 0 && (n === 1 ? "Nothing more to do for it here." : "Nothing more to do for them here.")}
      {(others.length > 0 || (n > 1 && remarks.length > 0)) && (
        <>
          {stillGoing > 0 && notSent === 0 && <span className="block">The app keeps checking with Reckon and will not send anything twice. This page updates by itself.</span>}
          {needCheck > 0 && (
            <span className="block">
              {needCheck === 1 ? "One bill is in Reckon, but something about it needs checking there" : `${needCheck} bills are in Reckon, but something about each needs checking there`}.
              {" "}Open {needCheck === 1 ? "it" : "each one"} below for what to do. {needCheck === 1 ? "It stays" : "They stay"} under Sending and problems until someone
              marks {needCheck === 1 ? "it" : "them"} as checked.
            </span>
          )}
          <ul className="mt-1 space-y-1">
            {[...others, ...remarks].slice(0, LISTED).map(({ bill, result }) => (
              <li key={bill.id}>
                <Link href={billHref(bill.id)} className="link">{bill.supplier}{bill.ref ? `, Ref No. ${bill.ref}` : ""}</Link>
                {": "}
                {outcomeWords(result)}
                {outcomeDetail(result) ? `. ${outcomeDetail(result)}` : "."}
              </li>
            ))}
          </ul>
          {others.length > LISTED && <span className="block mt-1">And {others.length - LISTED} more under Sending and problems.</span>}
          {others.length <= LISTED && others.length + remarks.length > LISTED && (
            <span className="block mt-1">And {others.length + remarks.length - LISTED} more, already in Reckon.</span>
          )}
        </>
      )}
    </Banner>
  );
}
