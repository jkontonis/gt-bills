/**
 * Finding out what became of a send that never got a usable answer.
 *
 * A bill in that state ("post_unknown") is never sent again on a guess. Reckon is asked for the bills (or bill
 * credits) with the same supplier and Ref No.:
 *   * one of them carries this bill's marker in its memo -> it went through; the bill is marked as sent;
 *   * none does, and the send is older than the waiting period in Settings (or a person has confirmed it is not in
 *     Reckon) -> it did not go through; the bill becomes "post_failed" with a note that it is safe to send again;
 *   * none does yet, inside the waiting period -> left alone, because Reckon may still be working on it;
 *   * Reckon cannot answer right now, for whatever reason -> everything is left exactly as it is.
 */
import type { Ctx } from "@/lib/app/ctx";
import { billQueryRq, QbxmlBuildError, toPayableTxns, vendorCreditQueryRq } from "@/lib/reckon/qbxml";
import type { PayableTxnRet, QbxmlResponse, XmlNode } from "@/lib/reckon/qbxml/types";
import { FUNCTION_BUDGET_MS, ReckonCallError, ReckonNotReadyError, runQbxml, SENDING_STALE_MS } from "@/lib/reckon/session";
import type { Bill, BillWithLines, PostAttempt } from "@/lib/types";
import { addBillEvent, findByMarker, recordPosted, sameSupplierAndRef, UNCONFIRMED_MESSAGE } from "./posting";

/** reconcileOutstanding asks Reckon at most once in this many seconds, whoever calls it. */
export const RECONCILE_INTERVAL_SECONDS = 60;
/** How many bills one reconcile query document covers; any more wait for the next round. */
const MAX_BILLS_PER_QUERY = 50;

const SAFE_TO_SEND_AGAIN = "Reckon was checked and does not have this one: no bill there with this supplier and Ref No. came from this app. It is safe to send it again.";

interface Target {
  bill: BillWithLines;
  /** The attempts still waiting for an answer ("unknown"). */
  open: PostAttempt[];
  /** Every attempt the bill has ever had; any of their markers proves the bill is in Reckon. */
  all: PostAttempt[];
}

function queryFor(bill: BillWithLines): XmlNode | null {
  if (!bill.supplier_list_id || !bill.ref_number?.trim()) return null;
  const query = { requestId: bill.id, vendor: { listId: bill.supplier_list_id }, refNumber: bill.ref_number.trim() };
  try {
    return bill.doc_type === "credit" ? vendorCreditQueryRq(query) : billQueryRq(query);
  } catch (e) {
    if (!(e instanceof QbxmlBuildError)) throw e;
    console.error("reconcile: the query for a bill could not be built", e.message);
    return null;
  }
}

/**
 * "sending" attempts older than six minutes were left by a server that stopped mid-send. They become "unknown" and
 * their bills "post_unknown", so they are checked against Reckon like any other unconfirmed send. Needs no Reckon.
 * Returns the ids of the bills that changed status.
 */
async function markStaleSendsUnknown(ctx: Ctx, onlyBillId?: string): Promise<Set<string>> {
  const { repo } = ctx;
  const nowMs = ctx.now().getTime();
  const changed = new Set<string>();
  for (const attempt of await repo.listAttemptsByOutcome(["sending"])) {
    if (onlyBillId !== undefined && attempt.bill_id !== onlyBillId.toLowerCase()) continue;
    if (nowMs - Date.parse(attempt.started_at) <= SENDING_STALE_MS) continue;
    await repo.updateAttempt(attempt.id, { outcome: "unknown", status_message: "The send was interrupted before Reckon's answer was recorded." });
    if (await repo.transitionBill(attempt.bill_id, ["posting"], "post_unknown", { post_error: UNCONFIRMED_MESSAGE })) {
      changed.add(attempt.bill_id);
      await addBillEvent(ctx, attempt.bill_id, null, "sent", "The send was interrupted before Reckon's answer was recorded. It is being checked against Reckon.");
    }
  }
  return changed;
}

/**
 * Settles one bill from Reckon's answer to its query. Returns true when the bill changed status.
 * An answer that is missing, an error, or unreadable settles nothing.
 */
async function settle(ctx: Ctx, target: Target, rs: QbxmlResponse | undefined, graceMinutes: number, giveUp: boolean): Promise<boolean> {
  const { repo } = ctx;
  const { bill } = target;
  if (!rs || rs.statusSeverity === "Error") return false;
  let txns: PayableTxnRet[];
  try {
    txns = sameSupplierAndRef(bill, toPayableTxns(rs));
  } catch (e) {
    console.error("reconcile: Reckon's answer for a bill could not be read", e instanceof Error ? e.message : e);
    return false;
  }
  const now = ctx.now().toISOString();

  const found = findByMarker(txns, target.all);
  if (found) {
    const moved = await recordPosted(ctx, {
      billId: bill.id,
      from: ["post_unknown", "posting"],
      attempt: found.attempt,
      txn: found.txn,
      actorId: null,
      event: "reconciled",
      detail: "Found in Reckon, so it is marked as sent. Nothing was sent again.",
    });
    for (const other of target.open) {
      if (other.id === found.attempt.id) continue;
      await repo.updateAttempt(other.id, { outcome: "failed", status_message: "Closed: the bill was found in Reckon under another send.", resolved_at: now });
    }
    if (!moved && bill.status === "posted" && bill.reckon_txn_id && bill.reckon_txn_id !== found.txn.txnId) {
      // Two sends both went through. Money is at stake, so say it where staff will see it.
      const warning = `Reckon holds this ${bill.doc_type === "credit" ? "credit note" : "bill"} twice (Ref No. ${bill.ref_number ?? ""}). Open the supplier in Reckon and delete one of the two.`;
      if (await repo.transitionBill(bill.id, ["posted"], "posted", { post_error: warning })) await addBillEvent(ctx, bill.id, null, "reconciled", warning);
    }
    return moved !== null;
  }

  // Not in Reckon (yet). Give up on a send only when it has had its time, or a person says it is not there.
  const graceMs = Math.max(0, graceMinutes) * 60_000;
  const nowMs = ctx.now().getTime();
  let waiting = 0;
  for (const attempt of target.open) {
    if (giveUp || nowMs - Date.parse(attempt.started_at) > graceMs) {
      await repo.updateAttempt(attempt.id, {
        outcome: "failed",
        status_message: giveUp ? "Not found in Reckon; a person confirmed it is not there." : "Not found in Reckon after the waiting period.",
        resolved_at: now,
      });
    } else {
      waiting++;
    }
  }
  if (waiting > 0) return false;
  // A bill that is being sent afresh right now is not ours to fail.
  const openIds = new Set(target.open.map((a) => a.id));
  const liveElsewhere = target.all.some((a) => !openIds.has(a.id) && (a.outcome === "sending" || a.outcome === "pending"));
  const moved = await repo.transitionBill(bill.id, liveElsewhere ? ["post_unknown"] : ["post_unknown", "posting"], "post_failed", { post_error: SAFE_TO_SEND_AGAIN });
  if (moved) await addBillEvent(ctx, bill.id, null, "reconciled", "Checked against Reckon: it is not there. It can be sent again.");
  return moved !== null;
}

/**
 * Checks one unconfirmed bill against Reckon now and returns the bill as it then stands.
 *
 * `giveUp`: a person has confirmed the bill is not in Reckon. Once Reckon has answered and none of the bills it holds
 * for that supplier and Ref No. carries one of this bill's markers, the bill becomes "post_failed" straight away
 * instead of waiting out the usual period.
 *
 * A bill with nothing unconfirmed is returned unchanged. Throws ReckonNotReadyError when Reckon cannot be asked at
 * all, and ReckonCallError when it was asked and gave no usable answer; in both cases nothing has been changed.
 */
export async function reconcileBill(ctx: Ctx, billId: string, opts: { giveUp?: boolean } = {}): Promise<Bill> {
  const { repo } = ctx;
  const first = await repo.getBill(billId);
  if (!first) throw new ReckonCallError("not_found", "That bill could not be found. It may have been removed; refresh the page.");

  await markStaleSendsUnknown(ctx, first.id);
  const bill = (await repo.getBill(first.id)) ?? first;
  const all = await repo.listAttempts(bill.id);
  const open = all.filter((a) => a.outcome === "unknown");
  if (open.length === 0) return bill;

  const query = queryFor(bill);
  if (!query) {
    throw new ReckonCallError("failed", "This bill has no supplier or Ref No. to look it up in Reckon by, so it could not be checked. Look for it in Reckon by hand and let an admin know.");
  }
  const { outcome, responses } = await runQbxml(ctx, "reconcile", [query]);
  if (outcome.kind === "rejected") throw new ReckonCallError("failed", outcome.message);
  if (outcome.kind !== "complete" || !responses) {
    throw new ReckonCallError("failed", "Reckon could not be checked just now, so nothing was changed. Try again in a few minutes.");
  }
  const rs = responses.find((r) => r.requestId === bill.id);
  if (!rs || rs.statusSeverity === "Error") {
    throw new ReckonCallError("failed", "Reckon could not look this one up, so nothing was changed. Refresh the lists from Reckon in Settings, then try again.");
  }
  const settings = await repo.getSettings();
  await settle(ctx, { bill, open, all }, rs, settings.unknown_grace_minutes, opts.giveUp === true);
  return (await repo.getBill(bill.id)) ?? bill;
}

/**
 * Checks every unconfirmed send against Reckon in one query document, and returns how many bills changed status.
 * Asks Reckon at most once a minute however often it is called (an expiring lock that is never released).
 * Never throws because of Reckon: when Reckon cannot be asked or does not answer, everything stays as it is.
 */
export async function reconcileOutstanding(ctx: Ctx, opts: { deadline?: Date } = {}): Promise<number> {
  const { repo } = ctx;
  const deadline = opts.deadline ?? new Date(ctx.now().getTime() + FUNCTION_BUDGET_MS);
  // A bill that goes from "being sent" to "unconfirmed" to "sent" in one call still counts once.
  const changed = await markStaleSendsUnknown(ctx);

  const unknown = await repo.listAttemptsByOutcome(["unknown"]);
  if (unknown.length === 0) return changed.size;
  // One query document a minute, across every browser and server instance.
  if (!(await repo.acquireLock("reconcile", ctx.newId(), RECONCILE_INTERVAL_SECONDS))) return changed.size;

  const billIds = Array.from(new Set(unknown.map((a) => a.bill_id))).slice(0, MAX_BILLS_PER_QUERY);
  const targets: Target[] = [];
  const queries: XmlNode[] = [];
  for (const billId of billIds) {
    const bill = await repo.getBill(billId);
    if (!bill) continue;
    const query = queryFor(bill);
    if (!query) continue;
    targets.push({ bill, open: unknown.filter((a) => a.bill_id === bill.id), all: await repo.listAttempts(bill.id) });
    queries.push(query);
  }
  if (queries.length === 0) return changed.size;

  let run;
  try {
    run = await runQbxml(ctx, "reconcile", queries, { deadline });
  } catch (e) {
    if (e instanceof ReckonNotReadyError) return changed.size;
    throw e;
  }
  if (run.outcome.kind !== "complete" || !run.responses) return changed.size;

  const settings = await repo.getSettings();
  for (const target of targets) {
    const rs = run.responses.find((r) => r.requestId === target.bill.id);
    if (await settle(ctx, target, rs, settings.unknown_grace_minutes, false)) changed.add(target.bill.id);
  }
  return changed.size;
}
