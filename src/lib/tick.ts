/**
 * Housekeeping. The browser calls this every few seconds while anything is in flight, and a scheduled job calls it
 * regardless. Everything a server may have left half-done when it was stopped is picked up here, from the database:
 *
 *   1. the answer to a request Reckon was still working on that was not a send (a list refresh is applied; the
 *      others are simply cleared, so sending can go on);
 *   2. the answers to sends Reckon was still working on, by RequestId;
 *   3. sends that never got a usable answer, checked against Reckon by supplier, Ref No. and marker;
 *   4. bills left locked for sending with nothing sent, and documents left "being read" for more than ten minutes.
 *
 * Safe to call from several browsers at once: each step is guarded by a lock or by an atomic change of status. When
 * Reckon is not connected, only the local housekeeping runs.
 */
import type { Ctx } from "@/lib/app/ctx";
import type { TickResponse } from "@/lib/api/types";
import { addBillEvent, applyPostResponses, UNCONFIRMED_MESSAGE } from "@/lib/bills/posting";
import { reconcileOutstanding } from "@/lib/bills/reconcile";
import { FUNCTION_BUDGET_MS, isRequestGone, pollQbxml, ReckonNotReadyError, SENDING_STALE_MS } from "@/lib/reckon/session";
import { applySyncResponses } from "@/lib/reckon/sync";
import { readingNote, readingSince } from "@/lib/status";
import type { PostAttempt, ReckonConnection } from "@/lib/types";

/** A document that has been "reading" for longer than this was abandoned by a server that stopped. */
export const READING_STUCK_MS = 10 * 60_000;
/** Reckon gives up on a request after 60 minutes. Past this, a "still working" will never turn into an answer. */
const PENDING_HOPELESS_MS = 2 * 60 * 60_000;
/** Only one caller collects answers at a time; the rest skip that step. */
const COLLECT_LOCK_SECONDS = 120;

const STUCK_READ_MESSAGE = "Reading this file was interrupted before it finished. Try reading it again; if it keeps happening, let an admin know.";
/*
 * A document row has no "reading since" time, so the tick keeps one in `error` while a document is being read: the
 * note built by readingNote() in lib/status. No screen shows it (they all go through documentProblem() there), and
 * every way a read can end replaces it in the same step that changes the document's status.
 */

const olderThan = (iso: string | null, ms: number, nowMs: number) => iso !== null && nowMs - Date.parse(iso) > ms;

// ---------------------------------------------------------------------------------------------------------------------
// 1 and 2: answers Reckon was still working on
// ---------------------------------------------------------------------------------------------------------------------
/** Collects the pending request recorded on the connection row. A finished list refresh is applied; others are dropped. */
async function collectConnectionRequest(ctx: Ctx, conn: ReckonConnection, deadline: Date): Promise<void> {
  const { repo } = ctx;
  const requestId = conn.pending_request_id;
  if (!requestId) return;
  const isSync = conn.pending_request_purpose === "sync";
  const clear = (syncError: string | null) =>
    repo.saveConnection({
      pending_request_id: null,
      pending_request_purpose: null,
      pending_request_started_at: null,
      ...(isSync && syncError ? { last_sync_error: syncError } : {}),
    });

  const { outcome, responses } = await pollQbxml(ctx, "poll", requestId, undefined, { deadline });
  const hopeless = olderThan(conn.pending_request_started_at, PENDING_HOPELESS_MS, ctx.now().getTime());

  if (outcome.kind === "complete" && responses) {
    // Cleared first: whatever happens to the answer, it must not keep everything else from being sent.
    await clear(null);
    if (isSync) {
      try {
        await applySyncResponses(ctx, responses);
      } catch (e) {
        console.error("tick: the lists Reckon sent could not be saved", e);
        await repo.saveConnection({ last_sync_error: "The lists arrived from Reckon but could not be saved. Refresh them again in Settings." });
      }
    }
    return;
  }
  if (outcome.kind === "rejected") {
    await clear(outcome.message);
    return;
  }
  if (outcome.kind === "pending") {
    if (hopeless) await clear("Reckon never finished the last refresh of the lists. Refresh them again in Settings.");
    return;
  }
  // No usable answer. If Reckon has forgotten the request, or its answer cannot be read, asking again will not help.
  if (isRequestGone(outcome) || outcome.httpStatus === 200 || hopeless) {
    await clear("Reckon lost track of the last refresh of the lists before it finished. Refresh them again in Settings.");
  }
}

/** Collects the answer to one request document of bills. Returns how many bills changed status. */
async function collectSend(ctx: Ctx, requestId: string | null, attempts: PostAttempt[], deadline: Date): Promise<number> {
  const { repo } = ctx;
  const batchId = attempts[0].batch_id;
  let changed = 0;

  const toUnknown = async (why: string, httpStatus: number | null): Promise<void> => {
    for (const attempt of attempts) {
      await repo.updateAttempt(attempt.id, { outcome: "unknown", status_message: why, ...(httpStatus !== null ? { http_status: httpStatus } : {}) });
      if (await repo.transitionBill(attempt.bill_id, ["posting"], "post_unknown", { post_error: UNCONFIRMED_MESSAGE })) {
        changed++;
        await addBillEvent(ctx, attempt.bill_id, null, "sent", "Reckon no longer has the answer to this send. It is being checked against Reckon.");
      }
    }
  };

  if (!requestId) {
    await toUnknown("Reckon gave no reference number to collect the answer with.", null);
    return changed;
  }
  const { outcome, responses } = await pollQbxml(ctx, "poll", requestId, batchId, { deadline });
  const hopeless = attempts.every((a) => olderThan(a.started_at, PENDING_HOPELESS_MS, ctx.now().getTime()));

  if (outcome.kind === "complete" && responses) return applyPostResponses(ctx, batchId, responses, outcome.httpStatus);
  if (outcome.kind === "rejected") {
    // Reckon never processed the document.
    const now = ctx.now().toISOString();
    for (const attempt of attempts) {
      await repo.updateAttempt(attempt.id, { outcome: "failed", http_status: outcome.httpStatus, status_message: outcome.message, resolved_at: now });
      if (await repo.transitionBill(attempt.bill_id, ["posting"], "post_failed", { post_error: outcome.message })) {
        changed++;
        await addBillEvent(ctx, attempt.bill_id, null, "post_failed", outcome.message);
      }
    }
    return changed;
  }
  if (outcome.kind === "pending") {
    if (hopeless) await toUnknown("Reckon never finished this request.", outcome.httpStatus);
    return changed;
  }
  if (outcome.kind === "unknown" && (isRequestGone(outcome) || outcome.httpStatus === 200 || hopeless)) {
    await toUnknown(outcome.message, outcome.httpStatus);
  }
  return changed;
}

async function collect(ctx: Ctx, deadline: Date): Promise<number> {
  const { repo } = ctx;
  const before = await repo.getConnection();
  if (!before.pending_request_id && (await repo.listAttemptsByOutcome(["pending"])).length === 0) return 0;

  const owner = ctx.newId();
  if (!(await repo.acquireLock("collect", owner, COLLECT_LOCK_SECONDS))) return 0; // someone else is collecting right now
  try {
    let changed = 0;
    const conn = await repo.getConnection();
    if (conn.pending_request_id) await collectConnectionRequest(ctx, conn, deadline);

    const groups = new Map<string, PostAttempt[]>();
    for (const attempt of await repo.listAttemptsByOutcome(["pending"])) {
      const groupKey = `${attempt.batch_id}\u0000${attempt.request_id ?? ""}`;
      groups.set(groupKey, [...(groups.get(groupKey) ?? []), attempt]);
    }
    for (const attempts of groups.values()) changed += await collectSend(ctx, attempts[0].request_id, attempts, deadline);
    return changed;
  } finally {
    await repo.releaseLock("collect", owner).catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// 4: what a stopped server left behind
// ---------------------------------------------------------------------------------------------------------------------
/**
 * A bill is locked ("posting") before anything is sent for it. If the server stopped between the lock and the send,
 * the bill has no open attempt and nothing of it is in Reckon: after six minutes it goes back to "approved".
 */
async function releaseAbandonedBills(ctx: Ctx): Promise<number> {
  const { repo } = ctx;
  const nowMs = ctx.now().getTime();
  let changed = 0;
  for (const bill of await repo.listBills({ status: ["posting"], limit: 500 })) {
    if (!olderThan(bill.updated_at, SENDING_STALE_MS, nowMs)) continue;
    const attempts = await repo.listAttempts(bill.id);
    if (attempts.some((a) => a.outcome === "sending" || a.outcome === "pending" || a.outcome === "unknown")) continue;
    if (await repo.transitionBill(bill.id, ["posting"], "approved", { post_error: null })) {
      changed++;
      await addBillEvent(ctx, bill.id, null, "not_sent", "Sending was interrupted before anything went to Reckon. It is still approved and can be sent again.");
    }
  }
  return changed;
}

/** Documents left "reading" for more than ten minutes are marked failed, with a message to try again. */
async function releaseStuckDocuments(ctx: Ctx): Promise<number> {
  const { repo } = ctx;
  const now = ctx.now();
  const nowMs = now.getTime();
  let changed = 0;
  for (const doc of await repo.listDocuments({ status: ["reading"], limit: 500 })) {
    const since = readingSince(doc.error);
    const sinceMs = since ? Date.parse(since) : Number.NaN;
    if (Number.isNaN(sinceMs) || sinceMs > nowMs) {
      // First sighting of this read: note when. Looked at again first, in case the read has just ended.
      const fresh = await repo.getDocument(doc.id);
      if (fresh && fresh.status === "reading" && readingSince(fresh.error) === null) {
        const note = readingNote(now);
        await repo.updateDocument(doc.id, { error: note });
        // If the read ended in that instant, the note must not be left on a finished document.
        const after = await repo.getDocument(doc.id);
        if (after && after.status !== "reading" && after.error === note) await repo.updateDocument(doc.id, { error: null });
      }
      continue;
    }
    if (nowMs - sinceMs <= READING_STUCK_MS) continue;
    // The reader ends a read with this same atomic step, so only one of us gets to say how it ended.
    // The reason goes on in that same step: the document is never "failed" with the reading note as its reason.
    if (await repo.transitionDocument(doc.id, ["reading"], "failed", { error: STUCK_READ_MESSAGE })) {
      changed++;
      await repo
        .addEvent({ bill_id: null, document_id: doc.id, actor_id: null, type: "read_failed", detail: STUCK_READ_MESSAGE })
        .catch((e) => console.error("tick: the history entry for a stuck document could not be written", e instanceof Error ? e.message : e));
    }
  }
  return changed;
}

// ---------------------------------------------------------------------------------------------------------------------
// The tick
// ---------------------------------------------------------------------------------------------------------------------
/**
 * `opts.deadline` is when the server function running this must be finished. Every call to Reckon made from here is
 * planned against it (never given longer than the time left less ten seconds, never started with too little left).
 * It defaults to FUNCTION_BUDGET_MS from now, which is right for a route that does nothing else and is allowed 300
 * seconds (`maxDuration`); a route that goes on to do more work with Reckon afterwards (the scheduled refresh of
 * the lists) passes the one deadline it shares with that work.
 */
export async function tick(ctx: Ctx, opts: { deadline?: Date } = {}): Promise<TickResponse> {
  const deadline = opts.deadline ?? new Date(ctx.now().getTime() + FUNCTION_BUDGET_MS);
  let changed = 0;
  /** One step failing (Reckon not connected, Reckon down) must not stop the others. */
  const step = async (what: string, work: () => Promise<number>): Promise<void> => {
    try {
      changed += await work();
    } catch (e) {
      if (!(e instanceof ReckonNotReadyError)) console.error(`tick: ${what} did not finish`, e);
    }
  };

  await step("collecting answers from Reckon", () => collect(ctx, deadline));
  await step("checking unconfirmed sends against Reckon", () => reconcileOutstanding(ctx, { deadline }));
  await step("releasing bills left locked for sending", () => releaseAbandonedBills(ctx));
  await step("releasing documents left being read", () => releaseStuckDocuments(ctx));

  const counts = await ctx.repo.countBillsByStatus();
  const reading = await ctx.repo.listDocuments({ status: ["reading"], limit: 1000 });
  return { changed, in_flight: (counts.posting ?? 0) + (counts.post_unknown ?? 0) + reading.length };
}
