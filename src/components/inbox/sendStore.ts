/**
 * The one send to Reckon this browser tab has started, and how it went.
 *
 * Reckon can take a few minutes to answer. Like the upload queue (uploadStore), this lives outside React so that the
 * person can change tab, open a bill or go to another screen while it runs, and still find "Sending" or the outcome
 * on the inbox when they come back. Only one send runs at a time; the server keeps its own lock as well, so a second
 * person sending at the same moment is told to wait rather than anything going twice.
 *
 *   startSend(bills, false)       // POST /api/reckon/post; false when one is already running
 *   const job = useSendJob();     // null, or the send in progress or its outcome (components/inbox/SendStatus draws it)
 *   onSendSettled(() => router.refresh());
 */
import { useSyncExternalStore } from "react";
import { nudgeInFlightWatcher } from "@/components/shell/InFlightWatcher";
import { ApiClientError, api, apiErrorMessage } from "@/lib/api/client";
import type { PostBillsBody, PostBillsResponse, PostResult } from "@/lib/api/types";
import type { BillDocType } from "@/lib/types";
import { billRef, supplierLabel } from "./format";
import type { InboxBill } from "./tabs";

/** What the outcome needs to name a bill, kept from the moment it was sent (the lists on the page move on). */
export interface SentBill {
  id: string;
  supplier: string;
  ref: string | null;
  total_cents: number | null;
  doc_type: BillDocType;
}

export interface SendJob {
  /** Goes up with every send, so the screen can tell one from the next. */
  seq: number;
  state: "sending" | "done" | "failed";
  /** True when these bills had been refused before and are being sent again. */
  again: boolean;
  bills: SentBill[];
  /** When it started, as an ISO timestamp. */
  startedAt: string;
  /** state "done": where each bill ended up. */
  results: PostResult[];
  /** state "failed": the server's sentence. */
  error: string | null;
  /** state "failed": no clear answer came back, so some bills may have gone through all the same. */
  uncertain: boolean;
}

const SEND_MESSAGE = "The bills could not be sent to Reckon. Try again in a moment.";

let job: SendJob | null = null;
let seq = 0;
let unseenChanges = false;
const listeners = new Set<() => void>();
const settledListeners = new Set<() => void>();

function publish(next: SendJob | null) {
  job = next;
  listeners.forEach((l) => l());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
const snapshot = () => job;
const serverSnapshot = () => null;

/** The send in progress or its outcome; null when there is nothing to show. */
export function useSendJob(): SendJob | null {
  return useSyncExternalStore(subscribe, snapshot, serverSnapshot);
}

/** Runs `listener` when a send finishes, whatever the outcome: the lists on the page are out of date. */
export function onSendSettled(listener: () => void): () => void {
  settledListeners.add(listener);
  return () => settledListeners.delete(listener);
}

/** True (once) when a send finished while the inbox was not on screen. */
export function takeUnseenSendChanges(): boolean {
  const had = unseenChanges;
  unseenChanges = false;
  return had;
}

export function toSentBill(bill: InboxBill): SentBill {
  return { id: bill.id, supplier: supplierLabel(bill), ref: billRef(bill), total_cents: bill.total_cents, doc_type: bill.doc_type };
}

/**
 * Sends these bills to Reckon in one request. Returns false, and does nothing, when a send is already running or
 * there is nothing to send. The answer arrives through useSendJob().
 */
export function startSend(bills: SentBill[], again: boolean): boolean {
  if (job?.state === "sending" || bills.length === 0) return false;
  const mine = ++seq;
  const started: SendJob = { seq: mine, state: "sending", again, bills, startedAt: new Date().toISOString(), results: [], error: null, uncertain: false };
  publish(started);
  nudgeInFlightWatcher(); // the header's watcher keeps the lists fresh while Reckon works

  void (async () => {
    let finished: SendJob;
    try {
      const body: PostBillsBody = { bill_ids: bills.map((b) => b.id) };
      const answer = await api<PostBillsResponse>("/api/reckon/post", { body });
      finished = { ...started, state: "done", results: Array.isArray(answer?.results) ? answer.results : [] };
    } catch (e) {
      const status = e instanceof ApiClientError ? e.status : 0;
      // no answer at all, or the server gave up waiting: Reckon may still have taken some of them
      const uncertain = status === 0 || status === 408 || status >= 500;
      finished = { ...started, state: "failed", error: apiErrorMessage(e, SEND_MESSAGE), uncertain };
    }
    if (job?.seq === mine) publish(finished);
    nudgeInFlightWatcher();
    if (settledListeners.size === 0) unseenChanges = true;
    else settledListeners.forEach((l) => l());
  })();
  return true;
}

/** Takes the outcome off the screen. A send still in progress stays. */
export function dismissSend(): void {
  if (job && job.state !== "sending") publish(null);
}
