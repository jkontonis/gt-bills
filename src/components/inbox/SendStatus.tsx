"use client";

import { forwardRef, useEffect, useRef } from "react";
import Link from "next/link";
import { Loader2, type LucideIcon, type LucideProps } from "lucide-react";
import Banner, { type BannerKind } from "@/components/ui/Banner";
import { useToast } from "@/components/ui/Toast";
import type { PostResult } from "@/lib/api/types";
import { BILL_STATUS } from "@/lib/status";
import { billHref, count, formatClock } from "./format";
import { dismissSend, useSendJob, type SendJob, type SentBill } from "./sendStore";
import { inboxTabHref } from "./tabs";

/** The banner's icon while a send is running: the usual circle, turning. */
const Turning: LucideIcon = forwardRef<SVGSVGElement, LucideProps>(function Turning({ className = "", ...rest }, ref) {
  return <Loader2 ref={ref} {...rest} className={`animate-spin ${className}`} />;
});

/** How many bills the outcome lists one by one before it points to the tab instead. */
const LISTED = 8;

interface Outcome { bill: SentBill; result: PostResult | null }

/** One bill's outcome in words, from where the server says it ended up. */
function outcomeWords(result: PostResult | null): string {
  if (!result) return "No answer came back for this one. Check where it is before sending it again";
  switch (result.status) {
    case "posted": return BILL_STATUS.posted.label;
    case "posting": return "Reckon is still working on it";
    case "post_unknown": return "Being checked with Reckon";
    case "post_failed": return "Not sent";
    case "approved": return "Not sent yet";
    case "needs_review": return "Not sent: it is back in To check";
    case "discarded": return "Not sent: it has been discarded";
  }
}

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
      kind: sum.notSent > 0 ? "error" : sum.stillGoing > 0 ? "info" : "ok",
      text: sum.others.length > 0 ? `${sum.title}. The details are at the top of the inbox.` : `${sum.title}.`,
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

/** A finished send in numbers: how many bills are in Reckon, were not sent, or are still with Reckon. */
function summarise(job: SendJob) {
  const byId = new Map(job.results.map((r) => [r.bill_id, r]));
  const outcomes: Outcome[] = job.bills.map((bill) => ({ bill, result: byId.get(bill.id) ?? null }));
  const n = outcomes.length;
  const inReckon = outcomes.filter((o) => o.result?.status === "posted").length;
  const stillGoing = outcomes.filter((o) => o.result?.status === "posting" || o.result?.status === "post_unknown").length;
  const notSent = n - inReckon - stillGoing;
  /** Every bill that is not in Reckon, in the order it was sent. */
  const others = outcomes.filter((o) => o.result?.status !== "posted");
  const title =
    inReckon === n ? (n === 1 ? "The bill is in Reckon" : `All ${n} bills are in Reckon`)
    : n === 1 ? (notSent ? "The bill was not sent" : "Reckon is still working on the bill")
    : [inReckon ? `${inReckon} in Reckon` : null, notSent ? `${notSent} not sent` : null, stillGoing ? `${stillGoing} still with Reckon` : null].filter(Boolean).join(", ");
  return { n, inReckon, stillGoing, notSent, others, title };
}

function Done({ job }: { job: SendJob }) {
  const { n, stillGoing, notSent, others, title } = summarise(job);
  const kind: BannerKind = notSent > 0 ? "danger" : stillGoing > 0 ? "info" : "ok";

  return (
    <Banner
      kind={kind}
      title={title}
      onDismiss={dismissSend}
      action={others.length > 0 ? <Link href={inboxTabHref("problems")} className="btn btn-sm text-[15px] font-normal">See Sending and problems</Link> : undefined}
    >
      {others.length === 0 && (n === 1 ? "Nothing more to do for it here." : "Nothing more to do for them here.")}
      {others.length > 0 && (
        <>
          {stillGoing > 0 && notSent === 0 && <span className="block">The app keeps checking with Reckon and will not send anything twice. This page updates by itself.</span>}
          <ul className="mt-1 space-y-1">
            {others.slice(0, LISTED).map(({ bill, result }) => (
              <li key={bill.id}>
                <Link href={billHref(bill.id)} className="link">{bill.supplier}{bill.ref ? `, Ref No. ${bill.ref}` : ""}</Link>
                {": "}
                {outcomeWords(result)}
                {result?.message ? `. ${result.message}` : "."}
              </li>
            ))}
          </ul>
          {others.length > LISTED && <span className="block mt-1">And {others.length - LISTED} more under Sending and problems.</span>}
        </>
      )}
    </Banner>
  );
}
