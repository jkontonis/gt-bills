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
 *
 * Two things make sure a bill cannot be left "checking with Reckon" for good:
 *   * A bill is moved first and its sends are closed second, and an unconfirmed bill is looked at whether or not it
 *     still has a send open. So if the app stops between those two writes, the next check finishes the job.
 *   * When Reckon keeps answering the lookup itself with an error (the supplier has gone from Reckon, say), the
 *     scheduled check and a plain "check again" still change nothing, but after a few hours the bill says an admin
 *     needs to look at it, and an admin's "Mark as not sent" then asks Reckon by Ref No. alone, without the supplier:
 *     a bill there carrying this bill's marker means it went in; none means it did not.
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
/** After this long with Reckon still answering the lookup with an error, the bill stops saying it is being checked. */
export const LOOKUP_ERROR_NEEDS_ADMIN_MS = 3 * 60 * 60_000;

const docWord = (bill: Pick<Bill, "doc_type">) => (bill.doc_type === "credit" ? "credit note" : "bill");

/** The reason shown on a bill Reckon keeps refusing to look up. Still "will not be sent again": only an admin can end the wait. */
export function needsAdminMessage(bill: Pick<Bill, "doc_type" | "ref_number">): string {
  return `Reckon keeps answering with an error when it is asked about this supplier's ${bill.doc_type === "credit" ? "bill credits" : "bills"}, so the app cannot tell whether this ${docWord(bill)} went in. It will not be sent again until that is settled. An admin needs to look at it: look in Reckon for Ref No. ${(bill.ref_number ?? "").trim()}, then use Mark as not sent here. The app looks in Reckon by Ref No. once more before it accepts that.`;
}

/** The reason on a bill written off after Reckon could only be asked by Ref No. */
function notSentWithoutSupplier(bill: Pick<Bill, "doc_type" | "ref_number">): string {
  return `Reckon could not look up this supplier, so it was asked by Ref No. alone: nothing there with Ref No. ${(bill.ref_number ?? "").trim()} came from this app, so this ${docWord(bill)} was not sent. Refresh the lists from Reckon in Settings, choose the supplier again, then approve it and send it again.`;
}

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
  if (!rs) return false;
  if (rs.statusSeverity === "Error") {
    await sayNeedsAdmin(ctx, target);
    return false;
  }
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
      // Whatever is already recorded against the bill (Reckon's total differing from the bill's, say) still needs a
      // person as well, so it is kept beside this, not replaced by it. The bill is listed under Sending and problems
      // until someone marks it as checked (lib/bills/inReckon).
      const already = (await repo.getBill(bill.id))?.post_error?.trim() || null;
      const recorded = already === null ? warning : already.includes(warning) ? already : `${already} ${warning}`;
      if (recorded !== already && (await repo.transitionBill(bill.id, ["posted"], "posted", { post_error: recorded }))) await addBillEvent(ctx, bill.id, null, "reconciled", warning);
    }
    return moved !== null;
  }

  // Not in Reckon (yet). Give up on a send only when it has had its time, or a person says it is not there.
  const graceMs = Math.max(0, graceMinutes) * 60_000;
  const nowMs = ctx.now().getTime();
  const hadItsTime = (attempt: PostAttempt) => giveUp || nowMs - Date.parse(attempt.started_at) > graceMs;
  const over = target.open.filter(hadItsTime);
  const close = async (attempts: PostAttempt[]): Promise<void> => {
    for (const attempt of attempts) {
      await repo.updateAttempt(attempt.id, {
        outcome: "failed",
        status_message: giveUp ? "Not found in Reckon; a person confirmed it is not there." : "Not found in Reckon after the waiting period.",
        resolved_at: now,
      });
    }
  };
  if (over.length < target.open.length) {
    // some send is still inside its waiting period: the bill stays as it is, and only the sends that are over are closed
    await close(over);
    return false;
  }
  if (target.open.length === 0 && !giveUp) {
    // An unconfirmed bill with no send left open: the app stopped after closing the sends and before moving the
    // bill. Its waiting period is counted from its last send (or from when it was last touched, if it has none).
    const last = target.all.reduce((latest, a) => Math.max(latest, Date.parse(a.started_at)), Number.NEGATIVE_INFINITY);
    const since = Number.isFinite(last) ? last : Date.parse(bill.updated_at);
    if (Number.isFinite(since) && nowMs - since <= graceMs) return false;
  }
  // A bill that is being sent afresh right now is not ours to fail.
  const openIds = new Set(target.open.map((a) => a.id));
  const liveElsewhere = target.all.some((a) => !openIds.has(a.id) && (a.outcome === "sending" || a.outcome === "pending"));
  // The bill first, its sends second. If the app stops in between, the bill is already where it belongs and the
  // sends left open are closed by the next check; the other way round, the bill would be left unconfirmed with
  // nothing open to check it by.
  const moved = await repo.transitionBill(bill.id, liveElsewhere ? ["post_unknown"] : ["post_unknown", "posting"], "post_failed", { post_error: SAFE_TO_SEND_AGAIN });
  await close(over);
  if (moved) await addBillEvent(ctx, bill.id, null, "reconciled", "Checked against Reckon: it is not there. It can be sent again.");
  return moved !== null;
}

/**
 * Reckon answered the lookup for this bill with an error. Nothing is settled by that, however long it goes on. But
 * once the send is some hours old, the bill stops saying it is being checked and says an admin needs to look at it.
 */
async function sayNeedsAdmin(ctx: Ctx, target: Target): Promise<void> {
  const { bill } = target;
  if (bill.status !== "post_unknown") return;
  const nowMs = ctx.now().getTime();
  const last = target.all.reduce((latest, a) => Math.max(latest, Date.parse(a.started_at)), Number.NEGATIVE_INFINITY);
  const since = Number.isFinite(last) ? last : Date.parse(bill.updated_at);
  if (!Number.isFinite(since) || nowMs - since <= LOOKUP_ERROR_NEEDS_ADMIN_MS) return;
  const message = needsAdminMessage(bill);
  if (bill.post_error === message) return;
  if (await ctx.repo.transitionBill(bill.id, ["post_unknown"], "post_unknown", { post_error: message })) {
    await addBillEvent(ctx, bill.id, null, "reconciled", "Reckon keeps answering with an error when asked about this bill, so it could not be confirmed. An admin needs to look at it.");
  }
}

/**
 * An admin's way out for a bill Reckon will not look up by its supplier. Reckon is asked by Ref No. alone:
 *   * a transaction there carries one of this bill's markers -> it went in, and the bill is marked as sent;
 *   * none does -> it did not go in; the bill becomes "post_failed", saying the supplier has to be chosen again.
 * Throws ReckonCallError, with nothing changed, when Reckon cannot answer that question either.
 */
async function giveUpWithoutSupplier(ctx: Ctx, target: Target, deadline: Date): Promise<void> {
  const { repo } = ctx;
  const { bill } = target;
  const cannot = "Reckon could not look this one up by its Ref No. either, so nothing was changed. Try again in a few minutes; if it keeps happening, look for it in Reckon by hand and contact support.";
  let query: XmlNode;
  try {
    const byRef = { requestId: bill.id, refNumber: (bill.ref_number ?? "").trim() };
    query = bill.doc_type === "credit" ? vendorCreditQueryRq(byRef) : billQueryRq(byRef);
  } catch (e) {
    if (!(e instanceof QbxmlBuildError)) throw e;
    throw new ReckonCallError("failed", cannot);
  }
  const { outcome, responses } = await runQbxml(ctx, "reconcile", [query], { deadline });
  if (outcome.kind === "rejected") throw new ReckonCallError("failed", outcome.message);
  const rs = outcome.kind === "complete" && responses ? responses.find((r) => r.requestId === bill.id) : undefined;
  if (!rs || rs.statusSeverity === "Error") throw new ReckonCallError("failed", cannot);
  let txns: PayableTxnRet[];
  try {
    txns = toPayableTxns(rs);
  } catch (e) {
    console.error("reconcile: Reckon's answer by Ref No. could not be read", e instanceof Error ? e.message : e);
    throw new ReckonCallError("failed", cannot);
  }
  const now = ctx.now().toISOString();

  // Whichever supplier Reckon files it under, a transaction carrying one of this bill's markers is this bill.
  const found = findByMarker(txns, target.all);
  if (found) {
    await recordPosted(ctx, {
      billId: bill.id,
      from: ["post_unknown", "posting"],
      attempt: found.attempt,
      txn: found.txn,
      actorId: null,
      event: "reconciled",
      detail: "Found in Reckon by its Ref No., so it is marked as sent. Nothing was sent again.",
    });
    for (const other of target.open) {
      if (other.id === found.attempt.id) continue;
      await repo.updateAttempt(other.id, { outcome: "failed", status_message: "Closed: the bill was found in Reckon under another send.", resolved_at: now });
    }
    return;
  }
  const openIds = new Set(target.open.map((a) => a.id));
  const liveElsewhere = target.all.some((a) => !openIds.has(a.id) && (a.outcome === "sending" || a.outcome === "pending"));
  const message = notSentWithoutSupplier(bill);
  // (the bill first, its sends second, as in settle)
  const moved = await repo.transitionBill(bill.id, liveElsewhere ? ["post_unknown"] : ["post_unknown", "posting"], "post_failed", { post_error: message });
  for (const attempt of target.open) {
    await repo.updateAttempt(attempt.id, { outcome: "failed", status_message: "Not found in Reckon by Ref No.; a person confirmed it is not there.", resolved_at: now });
  }
  if (moved) await addBillEvent(ctx, bill.id, null, "reconciled", "Reckon could not look up the supplier, so it was asked by Ref No. alone: the bill is not there. It can be sent again once the supplier is chosen again.");
}

/**
 * Checks one unconfirmed bill against Reckon now and returns the bill as it then stands.
 *
 * `giveUp`: a person has confirmed the bill is not in Reckon. Once Reckon has answered and none of the bills it holds
 * for that supplier and Ref No. carries one of this bill's markers, the bill becomes "post_failed" straight away
 * instead of waiting out the usual period.
 *
 * When Reckon answers the lookup itself with an error, a plain check changes nothing (ReckonCallError). With `giveUp`,
 * Reckon is then asked by Ref No. alone, without the supplier (giveUpWithoutSupplier), so an admin always has a way
 * to end the wait that still looks in Reckon first.
 *
 * A bill with nothing unconfirmed is returned unchanged; an unconfirmed bill ("post_unknown") is always checked,
 * whether or not it still has a send open. Throws ReckonNotReadyError when Reckon cannot be asked at all, and
 * ReckonCallError when it was asked and gave no usable answer; in both cases nothing has been changed.
 */
export async function reconcileBill(ctx: Ctx, billId: string, opts: { giveUp?: boolean; deadline?: Date } = {}): Promise<Bill> {
  const { repo } = ctx;
  // One deadline for everything this press asks of Reckon (the lookup, and for an admin the lookup by Ref No. alone).
  const deadline = opts.deadline ?? new Date(ctx.now().getTime() + FUNCTION_BUDGET_MS);
  const first = await repo.getBill(billId);
  if (!first) throw new ReckonCallError("not_found", "That bill could not be found. It may have been removed; refresh the page.");

  await markStaleSendsUnknown(ctx, first.id);
  const bill = (await repo.getBill(first.id)) ?? first;
  const all = await repo.listAttempts(bill.id);
  const open = all.filter((a) => a.outcome === "unknown");
  // (an unconfirmed bill with no send left open is still unconfirmed: the app stopped between closing its sends and
  //  moving it. It is checked like any other, so the next press, or the next scheduled check, finishes the job.)
  if (open.length === 0 && bill.status !== "post_unknown") return bill;

  const query = queryFor(bill);
  if (!query) {
    throw new ReckonCallError("failed", "This bill has no supplier or Ref No. to look it up in Reckon by, so it could not be checked. Look for it in Reckon by hand and let an admin know.");
  }
  const { outcome, responses } = await runQbxml(ctx, "reconcile", [query], { deadline });
  if (outcome.kind === "rejected") throw new ReckonCallError("failed", outcome.message);
  if (outcome.kind !== "complete" || !responses) {
    throw new ReckonCallError("failed", "Reckon could not be checked just now, so nothing was changed. Try again in a few minutes.");
  }
  const rs = responses.find((r) => r.requestId === bill.id);
  if (rs && rs.statusSeverity === "Error" && opts.giveUp === true) {
    // Reckon will not look this supplier's bills up at all. A person has said it is not there: ask by Ref No. alone.
    await giveUpWithoutSupplier(ctx, { bill, open, all }, deadline);
    return (await repo.getBill(bill.id)) ?? bill;
  }
  if (!rs || rs.statusSeverity === "Error") {
    throw new ReckonCallError(
      "failed",
      "Reckon could not look this one up, so nothing was changed. Refresh the lists from Reckon in Settings, then try again. If it keeps happening, an admin can use Mark as not sent: the app then looks for it in Reckon by its Ref No. alone.",
    );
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
  // Unconfirmed bills are found by their status as well as by their open sends: a bill left "post_unknown" with no
  // send open (the app stopped between the two writes that settle it) would otherwise never be looked at again.
  const unconfirmed = await repo.listBills({ status: ["post_unknown"], limit: 500 });
  if (unknown.length === 0 && unconfirmed.length === 0) return changed.size;
  // One query document a minute, across every browser and server instance.
  if (!(await repo.acquireLock("reconcile", ctx.newId(), RECONCILE_INTERVAL_SECONDS))) return changed.size;

  // oldest sends first, then the unconfirmed bills that have no send open (oldest first: the list comes newest first)
  const billIds = Array.from(new Set([...unknown.map((a) => a.bill_id), ...unconfirmed.map((b) => b.id).reverse()])).slice(0, MAX_BILLS_PER_QUERY);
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
