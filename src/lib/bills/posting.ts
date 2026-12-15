/**
 * Sending approved bills to Reckon.
 *
 * The rule everything here serves: a bill reaches Reckon at most once.
 *   * A bill is claimed for sending by an atomic change of status (approved or post_failed -> posting). Whoever loses
 *     that race does nothing.
 *   * Before a request leaves, each bill in it gets an attempt row marked "sending" with a fresh marker, and the
 *     marker is the first thing in the bill's Reckon memo. Whatever happens next, the bill can be found again.
 *   * Before sending, Reckon is asked whether it already holds a bill with the same supplier and Ref No.
 *   * An answer that says "created" or "refused" settles the bill. Anything else ("still working", no answer) leaves
 *     it for the tick, which collects the answer or looks for the bill in Reckon. The same document is never sent twice.
 */
import { createHash } from "node:crypto";
import type { Ctx } from "@/lib/app/ctx";
import type { PostResult } from "@/lib/api/types";
import { formatAuDate, melbourneToday } from "@/lib/dates";
import { formatMoney } from "@/lib/money";
import { billAddRq, billQueryRq, formatQuantity, QbxmlBuildError, toPayableTxns, validateRequest, vendorCreditAddRq, vendorCreditQueryRq } from "@/lib/reckon/qbxml";
import type { PayableTxnRet, QbxmlResponse, XmlNode } from "@/lib/reckon/qbxml/types";
import { assertReckonReady, FUNCTION_BUDGET_MS, MIN_TIME_TO_SEND_MS, ReckonNotReadyError, runQbxml } from "@/lib/reckon/session";
import { checkedIsoDate, isUuid, refKey } from "@/lib/repo/checks";
import type { BillSystemPatch } from "@/lib/repo";
import type { AppSettings, Bill, BillStatus, BillWithLines, Issue, PostAttempt, ReckonDuplicate, ReckonHeldTxn, RefData } from "@/lib/types";
import { billsToCheckAgainst } from "./duplicates";
import { earlierSendNote, reckonCheckNote, totalMismatchMessage, totalsByAccountsMessage } from "./inReckon";
import { buildMemo, findMarker, makeMarker, MappingError, sentDescription, toBillAddInput, toVendorCreditAddInput } from "./mapping";
import { ownBusinessFrom } from "./supplierMatch";
import { DUPLICATE_IN_RECKON, reckonDuplicateKey, reckonDuplicateStands, tickKey } from "./ticks";
import { accountsExplainingTotal, validateBill } from "./validate";

/** Reckon is given at most this many bills in one request document. */
export const MAX_BILLS_PER_DOCUMENT = 25;
/** The warning a reviewer ticks to send a bill although Reckon already holds one with the same supplier and Ref No. */
export { DUPLICATE_IN_RECKON };

const DUPLICATE_HINT = "tick the duplicate warning";
const SUPPORT_MESSAGE =
  "The app could not put this bill into a form Reckon accepts, so it was not sent. This is a fault in the app rather than anything you did. Contact support (whoever looks after the app) and tell them which bill it was.";
const STILL_WORKING_MESSAGE = "Reckon is still working on this. It will finish in the background and show as sent when it is done. Do not send it again.";
export const UNCONFIRMED_MESSAGE =
  "No answer came back from Reckon, so we can't yet tell whether this went in. It is being checked against Reckon and will not be sent again until that is settled.";
const OUT_OF_TIME_MESSAGE = "There was not enough time to send this one safely, so it was not sent. It is still approved; send it again.";
const INTERRUPTED_MESSAGE = "Something went wrong before this could be sent, so nothing went to Reckon. It is still approved; send it again, and let an admin know if it keeps happening.";

/** For a bill that is among those to send but is not approved as it now stands. It goes back to be checked. */
const NOT_APPROVED_AS_IT_STANDS =
  "This bill has not been approved as it now stands, so it was not sent. It is back in the list to be checked: open it, check it and approve it again.";
const BACK_TO_BE_CHECKED_EVENT = "Not sent: it was changed after it was approved, or approved before changes were tracked. It is back in the list to be checked.";

const NOT_SENT_BECAUSE: Record<BillStatus, string> = {
  needs_review: "This bill has not been approved yet, so it was not sent.",
  approved: "This bill changed while it was being sent, so it was left alone. Send it again.",
  posting: "This bill is already being sent to Reckon, so it was not sent a second time.",
  posted: "This bill is already in Reckon, so it was not sent again.",
  post_failed: "This bill changed while it was being sent, so it was left alone. Send it again.",
  post_unknown: "This bill was sent earlier and is still being checked against Reckon. It will not be sent again until that is settled.",
  discarded: "This bill has been discarded, so it was not sent.",
};

const docWord = (bill: Pick<Bill, "doc_type">) => (bill.doc_type === "credit" ? "credit note" : "bill");

// ---------------------------------------------------------------------------------------------------------------------
// Pieces shared with the reconcile step and the tick
// ---------------------------------------------------------------------------------------------------------------------
/** Writes to the audit trail. The trail must never be the reason a send goes wrong, so a failure is only logged. */
export async function addBillEvent(ctx: Ctx, billId: string, actorId: string | null, type: string, detail: string | null): Promise<void> {
  try {
    await ctx.repo.addEvent({ bill_id: billId, document_id: null, actor_id: actorId, type, detail });
  } catch (e) {
    console.error(`The history entry "${type}" could not be written for a bill`, e instanceof Error ? e.message : e);
  }
}

/** Reckon's own words, tidied for staff, when they are short and plain enough to show. */
function quoted(statusMessage: string | null): string {
  const said = (statusMessage ?? "").replace(/\s+/g, " ").trim().replace(/QuickBooks/g, "Reckon");
  if (!said || said.length > 400 || /[<>{}]/.test(said)) return "";
  return ` Reckon said: "${said}"`;
}

/** Why Reckon would not create a bill, for the person who has to fix it. */
export function refusalMessage(bill: Pick<Bill, "doc_type">, statusMessage: string | null): string {
  return `Reckon would not create this ${docWord(bill)}.${quoted(statusMessage)} This usually means something it uses (the supplier, an account, an item, a class or a tax code) has changed in Reckon. Refresh the lists from Reckon in Settings, check the ${docWord(bill)}, then send it again.`;
}

/** The sentence for a bill that is in Reckon with a different total from ours, or null when the totals agree (lib/bills/inReckon). */
export { totalMismatchMessage };

/** The transactions Reckon returned that really are for this bill's supplier and Ref No. (trimmed, any case). */
export function sameSupplierAndRef(bill: Pick<Bill, "supplier_list_id" | "ref_number">, txns: PayableTxnRet[]): PayableTxnRet[] {
  const wanted = refKey(bill.ref_number);
  if (!wanted) return [];
  return txns.filter((t) => refKey(t.refNumber) === wanted && (!t.vendor.listId || !bill.supplier_list_id || t.vendor.listId === bill.supplier_list_id));
}

/** The first transaction whose memo carries the marker of one of these attempts, with that attempt. */
export function findByMarker(txns: PayableTxnRet[], attempts: PostAttempt[]): { txn: PayableTxnRet; attempt: PostAttempt } | null {
  const byMarker = new Map(attempts.map((a) => [a.marker, a]));
  for (const txn of txns) {
    const marker = findMarker(txn.memo);
    const attempt = marker ? byMarker.get(marker) : undefined;
    if (attempt) return { txn, attempt };
  }
  return null;
}

/**
 * Records that a bill is in Reckon: the bill becomes "posted" with Reckon's transaction id and total, and the
 * attempt that created it becomes "succeeded".
 *
 * What goes in is not always the bill as it stands, and then `post_error` says so, for a person to put right in
 * Reckon (the bill is listed under "Check in Reckon" until someone marks it as checked):
 *   * the send that went in was made before the bill was changed here (a later version, or another supplier, Ref No.
 *     or kind of document than the attempt was sent as): Reckon has it as it was first sent, and where (see
 *     earlierSendNote). Any difference in totals is that change, so it is given as two figures and nothing more;
 *   * otherwise, Reckon's total differs from the bill's: it worked the GST out for itself (totalMismatchMessage). When
 *     the default tax codes of the bill's accounts explain the difference to the cent, the note says so and names
 *     them (totalsNote): that is decided here, once, with the lists as they are for this send.
 * Returns the bill when this call made the change, or null when it was no longer in one of `from`.
 */
export async function recordPosted(
  ctx: Ctx,
  p: {
    billId: string;
    from: BillStatus[];
    attempt: PostAttempt | null;
    /** What Reckon holds: a created or found transaction (its kind, Ref No. and supplier, when Reckon gave them). */
    txn: { txnId: string; total: number; type?: PayableTxnRet["type"]; refNumber?: string | null; vendor?: { listId?: string | null; fullName?: string | null } | null };
    actorId: string | null;
    event: "posted" | "reconciled";
    detail: string;
    statusCode?: number | null;
    statusMessage?: string | null;
    httpStatus?: number | null;
  },
): Promise<Bill | null> {
  const { repo } = ctx;
  const now = ctx.now().toISOString();
  const before = await repo.getBill(p.billId);
  const earlier = before && p.attempt ? await notSentAsItStands(ctx, before, p.attempt, p.txn) : null;
  const warning = earlier ?? (before ? await totalsNote(ctx, before, p.txn.total) : null);
  const moved = await repo.transitionBill(p.billId, p.from, "posted", {
    reckon_txn_id: p.txn.txnId,
    reckon_total_cents: p.txn.total,
    posted_by: p.attempt?.started_by ?? p.actorId,
    posted_at: now,
    post_error: warning,
    reckon_duplicate: null, // it is in Reckon now: there is nothing left to hold it back for
  });
  if (p.attempt) {
    await repo.updateAttempt(p.attempt.id, {
      outcome: "succeeded",
      txn_id: p.txn.txnId,
      resolved_at: now,
      ...(p.statusCode !== undefined ? { status_code: p.statusCode } : {}),
      ...(p.statusMessage !== undefined ? { status_message: p.statusMessage } : {}),
      ...(p.httpStatus !== undefined && p.httpStatus !== null ? { http_status: p.httpStatus } : {}),
    });
  }
  if (moved) await addBillEvent(ctx, p.billId, p.actorId, p.event, warning ? `${p.detail} ${warning}` : p.detail);
  return moved;
}

/**
 * The note for a bill Reckon took for a total other than its own (inReckon totalMismatchMessage), or null when the
 * totals agree. When the default tax codes of the bill's accounts explain the difference to the cent
 * (validate accountsExplainingTotal), with the account list and settings as they are now, at the send, the note says
 * so and names the accounts (inReckon totalsByAccountsMessage). The note keeps that answer: the bill is then never
 * taken for evidence that Reckon works the supplier's GST out itself, whatever is later done to those accounts in
 * Reckon (second repair round, R3-EVIDENCE, after the second attack). When the lists cannot be read, the plain note
 * is written: the bill then counts as such evidence, which can only bring a warning, never hide one.
 */
async function totalsNote(ctx: Ctx, bill: BillWithLines, reckonTotal: number): Promise<string | null> {
  const plain = totalMismatchMessage(bill, reckonTotal);
  if (plain === null) return null;
  try {
    const [refData, settings] = await Promise.all([ctx.repo.getRefData({ includeInactive: true }), ctx.repo.getSettings()]);
    const accounts = accountsExplainingTotal(bill, reckonTotal, { refData, settings });
    return accounts ? totalsByAccountsMessage(bill, reckonTotal, accounts) : plain;
  } catch (e) {
    console.error("recordPosted: the lists could not be read to tell whether the accounts explain the difference; the plain note is written", e instanceof Error ? e.message : e);
    return plain;
  }
}

/** Stands in for a send's marker in the memo of sentFingerprint: as long as any marker, so the memo is cut short the same way. */
const MEMO_STAND_IN = "GTB-00000000";

/**
 * A digest of what a send puts to Reckon about the bill, taken the way lib/bills/mapping builds the request: the kind,
 * supplier, Ref No. (trimmed), invoice date, due date (a bill's, when it has one), the memo as written (with a stand-in
 * for the send's own marker), and the account lines and item lines, each in line order, with what each sends: the
 * account or item, class, tax code, amounts and GST, description as written, and an item line's quantity. Kept on each
 * attempt, so that a bill found in Reckon from that send can be told apart from the bill as it stands now: the same
 * digest means it went in as it is here; another means it was changed after that send.
 *
 * Only what is sent counts (second repair round, FINGERPRINT-HARMLESS). Approving again, ticking warnings, a quantity
 * on an account line (not sent), "4501234" retyped as "PO 4501234" (the memo reads "PO 4501234" either way) or the
 * GST box at the top cleared (the lines' GST is what is sent) do not change it. Each line's GST stands for the GST sent
 * with it: a line whose tax code has no rate sends none, and its GST is 0 or the bill is not sent. The amount sent is
 * the amount excluding GST, or that plus the GST when amounts go including GST: the two figures give it either way.
 */
export function sentFingerprint(bill: BillWithLines): string {
  const lines = bill.lines.slice().sort((a, b) => a.position - b.position);
  const common = (l: BillWithLines["lines"][number]) => [l.class_list_id || null, (l.tax_code ?? "").trim().toUpperCase(), l.amount_ex_cents, l.gst_cents, sentDescription(l.description)];
  const quantity = (q: number | null) => (typeof q === "number" && Number.isFinite(q) && q > 0 ? formatQuantity(q) : null);
  const accountLines = lines.filter((l) => l.target !== "item").map((l) => [l.account_list_id, ...common(l)]);
  const itemLines = lines.filter((l) => l.target === "item").map((l) => [l.item_list_id, ...common(l), quantity(l.quantity)]);
  const sent = [
    bill.doc_type,
    bill.supplier_list_id,
    (bill.ref_number ?? "").trim(),
    bill.invoice_date,
    bill.doc_type === "credit" ? null : bill.due_date || null,
    buildMemo(bill, MEMO_STAND_IN),
    accountLines,
    itemLines,
  ];
  return createHash("sha256").update(JSON.stringify(sent)).digest("hex");
}

/**
 * The note for a bill found in Reckon from a send that is not the bill as it stands (lib/bills/inReckon
 * earlierSendNote), or null when it is. The attempt says what the bill was sent as, and the version it was sent at;
 * Reckon's own answer, where it gives them, says where it is filed now.
 */
async function notSentAsItStands(ctx: Ctx, bill: BillWithLines, attempt: PostAttempt, txn: Parameters<typeof recordPosted>[1]["txn"]): Promise<string | null> {
  const changedSince = attempt.sent_fingerprint !== null && attempt.sent_fingerprint !== sentFingerprint(bill);
  const docType = txn.type ? (txn.type === "VendorCredit" ? "credit" : "bill") : (attempt.sent_doc_type ?? bill.doc_type);
  const supplierListId = txn.vendor?.listId || attempt.sent_supplier_list_id || bill.supplier_list_id;
  const refNumber = txn.refNumber?.trim() || attempt.sent_ref_number || bill.ref_number;
  const sent = { supplierName: txn.vendor?.fullName?.trim() || null, supplierListId, refNumber, docType, totalCents: txn.total, changedSince } as const;
  // nothing to say for a bill that went in as it stands: no need to look the suppliers up
  if (earlierSendNote(bill, sent, null) === null) return null;
  let suppliers: RefData["suppliers"] = [];
  try {
    suppliers = (await ctx.repo.getRefData({ includeInactive: true })).suppliers;
  } catch (e) {
    console.error("recordPosted: the supplier list could not be read for the note; it is written without the names", e instanceof Error ? e.message : e);
  }
  const nameOf = (id: string | null) => (id ? (suppliers.find((s) => s.list_id === id)?.name ?? null) : null);
  return earlierSendNote(bill, { ...sent, supplierName: sent.supplierName ?? nameOf(supplierListId) }, nameOf(bill.supplier_list_id));
}

/**
 * A warning for the checking screen when a bill was held back because Reckon already has one with the same supplier
 * and Ref No. The hold is kept on the bill (Bill.reckon_duplicate) with what it was about: the supplier, the Ref No.,
 * the kind of document and the transactions found in Reckon.
 *
 * The warning is offered for as long as the hold is still about the bill as it stands, wherever the bill is (it goes
 * back to "to check" when it is opened and approved again), and no longer once the supplier, the Ref No. or the kind
 * of document has changed. Its key names exactly those transactions, so ticking it lets the bill past them and no
 * others: the send looks at Reckon again and only honours a tick for what Reckon holds at that moment.
 */
export function duplicateInReckonIssue(bill: Pick<Bill, "status" | "supplier_list_id" | "ref_number" | "doc_type" | "reckon_duplicate">): Issue | null {
  const hold = bill.reckon_duplicate;
  if (!hold || bill.status === "posted" || bill.status === "discarded" || !reckonDuplicateStands(bill)) return null;
  return { code: DUPLICATE_IN_RECKON, level: "warning", message: hold.message, field: "ref_number", key: reckonDuplicateKey(hold) };
}

/**
 * Applies Reckon's answer to one request document of bills. Each response is matched to its attempt by requestID
 * (the attempt's id): created -> the bill is "posted" with Reckon's TxnID and total; an Error status -> "post_failed"
 * with the reason; anything unclear -> "post_unknown", to be checked against Reckon.
 *
 * Shared by postBills and by the tick (for a document Reckon was still working on). Safe to run twice for the same
 * answer: only attempts that are still open are touched, and a bill only changes through its atomic status change.
 * Returns how many bills changed status.
 */
export async function applyPostResponses(ctx: Ctx, batchId: string, responses: QbxmlResponse[], httpStatus?: number): Promise<number> {
  const { repo } = ctx;
  const open = (await repo.listAttemptsByOutcome(["sending", "pending", "unknown"])).filter((a) => a.batch_id === batchId);
  const http = httpStatus !== undefined ? { http_status: httpStatus } : {};
  let changed = 0;

  for (const attempt of open) {
    const rs = responses.find((r) => r.requestId === attempt.id);
    const now = ctx.now().toISOString();

    if (rs && rs.statusSeverity === "Error") {
      // Reckon says it did not create it.
      await repo.updateAttempt(attempt.id, { outcome: "failed", status_code: rs.statusCode, status_message: rs.statusMessage, resolved_at: now, ...http });
      const bill = await repo.getBill(attempt.bill_id);
      const message = refusalMessage(bill ?? { doc_type: "bill" }, rs.statusMessage);
      if (await repo.transitionBill(attempt.bill_id, ["posting", "post_unknown"], "post_failed", { post_error: message })) {
        changed++;
        await addBillEvent(ctx, attempt.bill_id, null, "post_failed", message);
      }
      continue;
    }

    let created: PayableTxnRet | undefined;
    if (rs) {
      try {
        created = toPayableTxns(rs)[0];
      } catch (e) {
        console.error("applyPostResponses: Reckon's answer for a bill could not be read", e instanceof Error ? e.message : e);
      }
    }
    if (rs && created) {
      const moved = await recordPosted(ctx, {
        billId: attempt.bill_id,
        from: ["posting", "post_unknown"],
        attempt,
        txn: created,
        actorId: null,
        event: "posted",
        detail: `Created in Reckon for ${formatMoney(created.total)}.`,
        statusCode: rs.statusCode,
        statusMessage: rs.statusMessage,
        httpStatus: httpStatus ?? null,
      });
      if (moved) changed++;
      continue;
    }

    // No answer for this bill, or an answer without the created transaction: the question stays open.
    if (attempt.outcome !== "unknown") {
      await repo.updateAttempt(attempt.id, {
        outcome: "unknown",
        status_code: rs ? rs.statusCode : null,
        status_message: rs ? rs.statusMessage : "Reckon's answer did not mention this bill.",
        ...http,
      });
    }
    if (await repo.transitionBill(attempt.bill_id, ["posting"], "post_unknown", { post_error: UNCONFIRMED_MESSAGE })) {
      changed++;
      await addBillEvent(ctx, attempt.bill_id, null, "sent", "Sent to Reckon, but its answer did not settle whether the bill was created. It is being checked against Reckon.");
    }
  }
  return changed;
}

// ---------------------------------------------------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------------------------------------------------
interface SendEnv {
  settings: AppSettings;
  refData: RefData;
  today: string;
}

/** Why a bill may not be sent as it stands, or null. Checked against the lists and the other bills as they are now. */
async function sendProblem(ctx: Ctx, bill: BillWithLines, env: SendEnv): Promise<string | null> {
  const { repo } = ctx;
  const supplierSettings = bill.supplier_list_id ? await repo.getSupplierSettings(bill.supplier_list_id) : null;
  // the same wide look the reviewer's checks take (lib/bills/duplicates): same Ref No., or the same number reworked
  const duplicates = await billsToCheckAgainst(ctx, bill);
  const issues = validateBill(bill, {
    refData: env.refData,
    settings: env.settings,
    supplierSettings,
    duplicates,
    today: env.today,
    businessName: ownBusinessFrom(ctx.env).businessName ?? undefined,
  });
  const what = docWord(bill);
  const error = issues.find((i) => i.level === "error");
  if (error) return `${error.message} The ${what} was not sent. Fix this, approve it again, then send it.`;
  // The same document entered twice is the one warning that can appear after approval and cost money. A tick only
  // counts for the warning the reviewer was shown: its key names the other bills it was about (lib/bills/ticks), so
  // a duplicate that turned up since, or a different one, stops the send until a person has looked at it.
  const acknowledged = new Set(bill.acknowledged_warnings ?? []);
  const twice = issues.find((i) => i.level === "warning" && i.code === "duplicate_in_app" && !acknowledged.has(tickKey(i)));
  if (twice) return `${twice.message} The ${what} was not sent. If it really is a separate document, open it, tick that warning and approve it again.`;
  if (!bill.supplier_list_id || !bill.ref_number?.trim()) return `This ${what} has no supplier or no Ref No., so it was not sent. Open it, fill them in and approve it again.`;
  return null;
}

/** True when the bill is approved exactly as it stands: the version a person approved is the version it has. */
function approvedAsItStands(bill: Pick<Bill, "version" | "approved_at" | "approved_version">): boolean {
  return bill.approved_at !== null && bill.approved_version !== null && bill.approved_version === bill.version;
}

function duplicateMessage(bill: BillWithLines, found: PayableTxnRet[]): string {
  const existing = found[0];
  const theirs = existing.type === "VendorCredit" ? "bill credit" : "bill";
  const ref = (existing.refNumber ?? bill.ref_number ?? "").trim();
  const more = found.length > 1 ? ` (and ${found.length - 1} more with the same Ref No.)` : "";
  return `Reckon already has a ${theirs} from this supplier with Ref No. ${ref}, dated ${formatAuDate(existing.txnDate)} for ${formatMoney(existing.total)}${more}, so this ${docWord(bill)} was not sent. If it really is a separate ${docWord(bill)}, open it, ${DUPLICATE_HINT}, approve it again and send it again.`;
}

/** At most this many of the transactions Reckon holds are kept with a hold to show the reviewer; the rest are counted. */
const MAX_HELD_SHOWN = 10;

/** One transaction Reckon holds, as the review screen lists it. Anything Reckon gave in a form the app does not expect is left blank. */
function heldTxn(t: PayableTxnRet): ReckonHeldTxn {
  let date: string | null = null;
  try {
    date = checkedIsoDate(t.txnDate, "The date Reckon gave"); // the same rule the Repo holds the stored value to
  } catch {
    date = null;
  }
  return {
    txn_id: t.txnId,
    doc_type: t.type === "VendorCredit" ? "credit" : "bill",
    ref_number: t.refNumber?.trim() || null,
    txn_date: date,
    total_cents: Number.isSafeInteger(t.total) ? t.total : null,
  };
}

/**
 * What a hold for "Reckon already has this" is about: the bill's supplier, Ref No. and kind, and the transactions
 * found. `txn_ids` is what a tick is tied to (lib/bills/ticks); `found` is the same transactions as Reckon describes
 * them, so that the person asked to tick can see what they are ticking.
 */
function duplicateHold(bill: BillWithLines, found: PayableTxnRet[]): ReckonDuplicate {
  const byId = new Map(found.map((t) => [t.txnId, t]));
  const ids = Array.from(byId.keys()).sort();
  return {
    supplier_list_id: bill.supplier_list_id ?? "",
    ref_number: refKey(bill.ref_number),
    doc_type: bill.doc_type,
    txn_ids: ids,
    message: duplicateMessage(bill, found),
    // (Reckon always gives a transaction its id; one without would have nothing to be listed under)
    found: ids.filter((id) => id !== "").slice(0, MAX_HELD_SHOWN).map((id) => heldTxn(byId.get(id) as PayableTxnRet)),
  };
}

/** A Ref No. and kind of document the bill was sent as before, when that is not what the bill is now. */
interface SentAs {
  refNumber: string;
  docType: Bill["doc_type"];
}

/**
 * The other names this bill has been sent under. An attempt keeps the supplier, Ref No. and kind of document the
 * bill had when it left. If a send was written off as not sent while Reckon was in fact still writing the bill, and
 * the bill was then changed, the bill in Reckon sits under the old details, where a check by the new ones cannot see
 * it. So every earlier name is asked about too.
 *
 * Each is asked about by its Ref No. alone, without the supplier: the supplier it was sent under may since have been
 * merged into another in Reckon, or removed, and Reckon answers a question that names such a supplier with an error.
 * Whichever supplier Reckon files it under now, a transaction carrying one of this bill's markers is this bill.
 */
function sentUnderOtherNames(bill: BillWithLines, attempts: PostAttempt[]): SentAs[] {
  const now = `${bill.supplier_list_id ?? ""}|${refKey(bill.ref_number)}|${bill.doc_type}`;
  const seen = new Set<string>();
  const others: SentAs[] = [];
  for (const a of attempts) {
    const ref = a.sent_ref_number?.trim();
    if (!ref || !a.sent_doc_type) continue; // not kept (an attempt from before it was)
    if (`${a.sent_supplier_list_id ?? ""}|${refKey(ref)}|${a.sent_doc_type}` === now) continue; // the main question covers it
    const as = `${ref}|${a.sent_doc_type}`;
    if (seen.has(as)) continue;
    seen.add(as);
    others.push({ refNumber: ref, docType: a.sent_doc_type });
  }
  return others;
}

/**
 * Sends bills to Reckon and returns where each one ended up, in the order asked for.
 *
 * Throws ReckonNotReadyError, before any bill is touched, when nothing can be sent right now (not connected, paused,
 * or Reckon is still working on the last request). After that it does not throw for anything Reckon does: every
 * requested bill gets a PostResult whose `message` explains anything other than a plain "posted".
 */
export async function postBills(ctx: Ctx, billIds: string[], actor: { id: string }): Promise<PostResult[]> {
  const { repo } = ctx;
  const deadline = new Date(ctx.now().getTime() + FUNCTION_BUDGET_MS);
  if (!actor || !isUuid(actor.id)) throw new Error("postBills needs the staff member who is sending the bills.");
  const key = (id: string) => id.toLowerCase();
  const ids = Array.from(new Map((Array.isArray(billIds) ? billIds : []).filter((id): id is string => typeof id === "string" && id !== "").map((id) => [key(id), id])).values());
  if (ids.length === 0) return [];

  await assertReckonReady(ctx);

  /** What to tell the caller about a bill when its own post_error does not already say it. */
  const notes = new Map<string, string>();
  /** Bills this call holds in "posting" for which nothing has been sent. They must not be left like that. */
  const held = new Set<string>();
  const timeLeft = () => deadline.getTime() - ctx.now().getTime();

  const release = async (bills: Array<Pick<Bill, "id">>, message: string, record: boolean): Promise<void> => {
    for (const bill of bills) {
      const moved = await repo.transitionBill(bill.id, ["posting"], "approved", { post_error: null });
      held.delete(bill.id);
      notes.set(key(bill.id), message);
      if (moved && record) await addBillEvent(ctx, bill.id, actor.id, "not_sent", message);
    }
  };
  const fail = async (bill: Pick<Bill, "id">, message: string, also: BillSystemPatch = {}): Promise<void> => {
    const moved = await repo.transitionBill(bill.id, ["posting"], "post_failed", { ...also, post_error: message });
    held.delete(bill.id);
    notes.delete(key(bill.id));
    if (moved) await addBillEvent(ctx, bill.id, actor.id, "post_failed", message);
  };
  const failAttempt = async (attempt: PostAttempt, message: string): Promise<void> => {
    await repo.updateAttempt(attempt.id, { outcome: "failed", status_message: message, resolved_at: ctx.now().toISOString() });
  };

  /**
   * One request document: checks Reckon for duplicates, writes the attempts, sends, and applies the answer.
   * Returns null to carry on with the next document, or the reason nothing more should be sent in this call.
   */
  const sendChunk = async (chunk: BillWithLines[], env: SendEnv): Promise<string | null> => {
    const batchId = ctx.newId();

    // --- has Reckon already got them? ------------------------------------------------------------------------------
    const queries: XmlNode[] = [];
    const asked: BillWithLines[] = [];
    /** Each bill's earlier attempts, and the request ids of the extra questions about what it was sent as before. */
    const history = new Map<string, { attempts: PostAttempt[]; earlier: string[] }>();
    for (const bill of chunk) {
      try {
        const attempts = await repo.listAttempts(bill.id);
        const own: XmlNode[] = [];
        const query = { requestId: bill.id, vendor: { listId: bill.supplier_list_id ?? "" }, refNumber: (bill.ref_number ?? "").trim() };
        own.push(bill.doc_type === "credit" ? vendorCreditQueryRq(query) : billQueryRq(query));
        const earlier: string[] = [];
        for (const [n, as] of sentUnderOtherNames(bill, attempts).entries()) {
          const requestId = `${bill.id}~${n + 1}`;
          const before = { requestId, refNumber: as.refNumber }; // (by Ref No. alone: see sentUnderOtherNames)
          own.push(as.docType === "credit" ? vendorCreditQueryRq(before) : billQueryRq(before));
          earlier.push(requestId);
        }
        queries.push(...own);
        history.set(bill.id, { attempts, earlier });
        asked.push(bill);
      } catch (e) {
        if (!(e instanceof QbxmlBuildError)) throw e;
        console.error("postBills: the duplicate check for a bill could not be built", e.message);
        await fail(bill, SUPPORT_MESSAGE);
      }
    }
    if (asked.length === 0) return null;

    let check;
    try {
      check = await runQbxml(ctx, "duplicate_check", queries, { batchId, deadline });
    } catch (e) {
      if (!(e instanceof ReckonNotReadyError)) throw e;
      await release(asked, e.userMessage, true);
      return e.userMessage;
    }
    if (check.outcome.kind !== "complete" || !check.responses) {
      const message =
        check.outcome.kind === "rejected"
          ? check.outcome.message
          : check.outcome.kind === "pending"
            ? "Reckon is taking a while to say whether it already has these bills, so nothing was sent. They are still approved; give it a few minutes, then send them again."
            : "Reckon could not be asked whether it already has these bills, so nothing was sent. They are still approved; try again in a few minutes.";
      await release(asked, message, true);
      return message;
    }

    const toSend: BillWithLines[] = [];
    for (const bill of asked) {
      const rs = check.responses.find((r) => r.requestId === bill.id);
      if (!rs) {
        await release([bill], "Reckon did not say whether it already has this one, so it was not sent. It is still approved; send it again.", true);
        continue;
      }
      if (rs.statusSeverity === "Error") {
        await fail(
          bill,
          `Reckon could not look up this supplier's existing ${bill.doc_type === "credit" ? "bill credits" : "bills"}, so the ${docWord(bill)} was not sent.${quoted(rs.statusMessage)} Refresh the lists from Reckon in Settings, check the supplier on the ${docWord(bill)}, then send it again.`,
        );
        continue;
      }
      let existing: PayableTxnRet[];
      try {
        existing = sameSupplierAndRef(bill, toPayableTxns(rs));
      } catch (e) {
        console.error("postBills: the duplicate check answer for a bill could not be read", e instanceof Error ? e.message : e);
        await release([bill], "Reckon's answer about existing bills could not be read, so this one was not sent. It is still approved; send it again.", true);
        continue;
      }
      const past = history.get(bill.id) ?? { attempts: [], earlier: [] };

      // Did an earlier send, made before the bill was changed, leave it in Reckon under what it was sent as then?
      // Reckon is asked about every earlier Ref No.; a transaction carrying one of this bill's own markers is this
      // bill, whatever it is called there and whichever supplier it is filed under. No answer, an answer that is an
      // error, or one that cannot be read, is a reason to send nothing.
      let before: { txn: PayableTxnRet; attempt: PostAttempt } | null = null;
      let unsure: string | null = null;
      for (const requestId of past.earlier) {
        const answer = check.responses.find((r) => r.requestId === requestId);
        if (!answer) {
          unsure = "Reckon did not say whether it already has this one from an earlier send, so it was not sent. It is still approved; send it again.";
          break;
        }
        if (answer.statusSeverity === "Error") {
          // Reckon would not say. The earlier send may be sitting there, so nothing is sent on a guess.
          unsure = `Reckon could not say whether it already has this one from an earlier send, so it was not sent.${quoted(answer.statusMessage)} It is still approved; send it again in a few minutes, and let an admin know if it keeps happening.`;
          break;
        }
        try {
          before = findByMarker(toPayableTxns(answer), past.attempts);
        } catch (e) {
          console.error("postBills: the answer about an earlier send of a bill could not be read", e instanceof Error ? e.message : e);
          unsure = "Reckon's answer about an earlier send of this one could not be read, so it was not sent. It is still approved; send it again.";
        }
        if (before || unsure) break;
      }
      if (unsure) {
        await release([bill], unsure, true);
        continue;
      }
      if (before) {
        // (recordPosted says where Reckon has it and what to do there: see notSentAsItStands)
        const was = before.txn.refNumber?.trim() || before.attempt.sent_ref_number || "the one it had then";
        await recordPosted(ctx, {
          billId: bill.id,
          from: ["posting"],
          attempt: before.attempt,
          txn: before.txn,
          actorId: actor.id,
          event: "reconciled",
          detail: `Found in Reckon from an earlier send, under Ref No. ${was}, so it was not sent again.`,
        });
        held.delete(bill.id);
        notes.delete(key(bill.id)); // the bill's own reason says it
        continue;
      }

      if (existing.length === 0) {
        toSend.push(bill);
        continue;
      }
      // One of ours from an earlier send that we never heard back about?
      const ours = findByMarker(existing, past.attempts);
      if (ours) {
        await recordPosted(ctx, {
          billId: bill.id,
          from: ["posting"],
          attempt: ours.attempt,
          txn: ours.txn,
          actorId: actor.id,
          event: "reconciled",
          detail: "Found in Reckon from an earlier send, so it was not sent again.",
        });
        held.delete(bill.id);
        notes.set(key(bill.id), "This was already in Reckon from an earlier send, so it was not sent again.");
        continue;
      }
      // Somebody else's, as far as the app can tell. Only a person who has been shown exactly these transactions and
      // ticked the warning about them can send the bill past them: the tick's key names the supplier, the Ref No.,
      // the kind of document and the transactions (lib/bills/ticks). A tick given for anything else does not count,
      // and the bill is held again with what Reckon has now.
      const hold = duplicateHold(bill, existing);
      if (!(bill.acknowledged_warnings ?? []).includes(reckonDuplicateKey(hold))) {
        await fail(bill, hold.message, { reckon_duplicate: hold });
        continue;
      }
      toSend.push(bill);
    }
    if (toSend.length === 0) return null;
    if (timeLeft() < MIN_TIME_TO_SEND_MS) {
      await release(toSend, OUT_OF_TIME_MESSAGE, false);
      return OUT_OF_TIME_MESSAGE;
    }

    // --- attempts first, then the request -------------------------------------------------------------------------
    const sending: Array<{ bill: BillWithLines; attempt: PostAttempt }> = [];
    const requests: XmlNode[] = [];
    /** Attempts written for a request that has not left yet. If we stop before sending, they must not stay "sending". */
    const unsent = new Map<string, PostAttempt>();
    try {
      for (const bill of toSend) {
        // Still ours? (Also notes the time, which the tick uses to spot a bill abandoned in "posting".)
        if (!(await repo.transitionBill(bill.id, ["posting"], "posting", { post_error: null }))) {
          held.delete(bill.id);
          continue;
        }
        const marker = makeMarker();
        const attempt = await repo.createAttempt({
          bill_id: bill.id,
          batch_id: batchId,
          marker,
          outcome: "sending",
          request_id: null,
          http_status: null,
          status_code: null,
          status_message: null,
          txn_id: null,
          started_by: actor.id,
          // what it is being sent as, so that it can be looked for under these even if the bill is changed later
          sent_supplier_list_id: bill.supplier_list_id,
          sent_ref_number: (bill.ref_number ?? "").trim() || null,
          sent_doc_type: bill.doc_type,
          sent_fingerprint: sentFingerprint(bill),
        });
        unsent.set(attempt.id, attempt);
        let request: XmlNode;
        try {
          const mapping = { settings: env.settings, refData: env.refData, marker, requestId: attempt.id };
          request = bill.doc_type === "credit" ? vendorCreditAddRq(toVendorCreditAddInput(bill, mapping)) : billAddRq(toBillAddInput(bill, mapping));
        } catch (e) {
          if (e instanceof MappingError) {
            await failAttempt(attempt, e.message);
            unsent.delete(attempt.id);
            await fail(bill, e.message);
            continue;
          }
          if (e instanceof QbxmlBuildError) {
            console.error("postBills: a bill could not be turned into a request", e.message);
            await failAttempt(attempt, `Not sent: ${e.message}`);
            unsent.delete(attempt.id);
            await fail(bill, SUPPORT_MESSAGE);
            continue;
          }
          throw e;
        }
        const problems = validateRequest(request);
        if (problems.length > 0) {
          console.error("postBills: a bill's request failed the qbXML checks and was not sent", problems.slice(0, 10));
          await failAttempt(attempt, `Not sent: ${problems.join(" ")}`.slice(0, 2000));
          unsent.delete(attempt.id);
          await fail(bill, SUPPORT_MESSAGE);
          continue;
        }
        sending.push({ bill, attempt });
        requests.push(request);
      }
      if (sending.length === 0) return null;

      // --- send ----------------------------------------------------------------------------------------------------
      unsent.clear();
      let run;
      try {
        run = await runQbxml(ctx, "post", requests, { batchId, onError: "continueOnError", deadline });
      } catch (e) {
        if (e instanceof ReckonNotReadyError) {
          // Nothing left the building: the attempts are over and the bills are as good as never sent.
          for (const s of sending) await failAttempt(s.attempt, `Not sent: ${e.userMessage}`);
          await release(sending.map((s) => s.bill), e.userMessage, true);
          return e.userMessage;
        }
        // Anything else and we cannot be sure. The attempts stay open and the bills are checked against Reckon.
        console.error("postBills: sending stopped unexpectedly; the bills will be checked against Reckon", e);
        for (const s of sending) {
          held.delete(s.bill.id);
          await repo.updateAttempt(s.attempt.id, { outcome: "unknown", status_message: "The send was interrupted before its outcome could be recorded." });
          if (await repo.transitionBill(s.bill.id, ["posting"], "post_unknown", { post_error: UNCONFIRMED_MESSAGE })) {
            await addBillEvent(ctx, s.bill.id, actor.id, "sent", "Sent to Reckon, but the send was interrupted. It is being checked against Reckon.");
          }
        }
        return "The app lost track of a send part way through, so nothing more was sent. The bills are still approved; send them again in a few minutes.";
      }
      // From here the tick can finish the job from the database, whatever happens to this server.
      for (const s of sending) held.delete(s.bill.id);

      const { outcome, responses } = run;
      if (outcome.kind === "complete" && responses) {
        await applyPostResponses(ctx, batchId, responses, outcome.httpStatus);
        return null;
      }
      if (outcome.kind === "pending") {
        for (const s of sending) {
          await repo.updateAttempt(s.attempt.id, { outcome: "pending", request_id: outcome.requestId, http_status: outcome.httpStatus });
          notes.set(key(s.bill.id), STILL_WORKING_MESSAGE);
          await addBillEvent(ctx, s.bill.id, actor.id, "sent", "Sent to Reckon. Reckon is still working on it.");
        }
        return "Reckon is still working on the bills sent just before this one, so this one has not been sent. It is still approved; send it again once they have finished.";
      }
      if (outcome.kind === "rejected") {
        const now = ctx.now().toISOString();
        for (const s of sending) {
          await repo.updateAttempt(s.attempt.id, { outcome: "failed", http_status: outcome.httpStatus, status_message: outcome.message, resolved_at: now });
          if (await repo.transitionBill(s.bill.id, ["posting"], "post_failed", { post_error: outcome.message })) {
            await addBillEvent(ctx, s.bill.id, actor.id, "post_failed", outcome.message);
          }
        }
        return outcome.message;
      }
      // No usable answer: Reckon may or may not have the bills.
      const said = outcome.kind === "unknown" ? outcome.message : UNCONFIRMED_MESSAGE;
      const status = outcome.kind === "unknown" ? outcome.httpStatus : null;
      for (const s of sending) {
        await repo.updateAttempt(s.attempt.id, { outcome: "unknown", http_status: status, status_message: said });
        if (await repo.transitionBill(s.bill.id, ["posting"], "post_unknown", { post_error: UNCONFIRMED_MESSAGE })) {
          await addBillEvent(ctx, s.bill.id, actor.id, "sent", "Sent to Reckon, but no answer came back. It is being checked against Reckon.");
        }
      }
      return "The app lost touch with Reckon while sending the bills before this one, so this one was not sent. It is still approved; send it again in a few minutes.";
    } finally {
      for (const attempt of unsent.values()) {
        await failAttempt(attempt, "Not sent: the send was stopped before the request left.").catch((e) =>
          console.error("postBills: an attempt that was never sent could not be closed", e instanceof Error ? e.message : e),
        );
      }
    }
  };

  // --- claim the bills: whoever loses this race does nothing ---------------------------------------------------------
  const claimed: Bill[] = [];
  try {
    for (const id of ids) {
      // Only a bill approved exactly as it stands is claimed (Repo.claimBill: the version approved is its version).
      const bill = isUuid(id) ? await repo.claimBill(id) : null;
      if (bill) {
        claimed.push(bill);
        held.add(bill.id);
        continue;
      }
      const now = isUuid(id) ? await repo.getBill(id) : null;
      if (now && (now.status === "approved" || now.status === "post_failed") && !approvedAsItStands(now)) {
        // Among the bills to send, but not what a person approved. It goes back to be checked, where it belongs.
        const back = await repo.transitionBill(now.id, [now.status], "needs_review", { approved_by: null, approved_at: null, approved_version: null });
        if (back) await addBillEvent(ctx, now.id, actor.id, "unapproved", BACK_TO_BE_CHECKED_EVENT);
        notes.set(key(id), NOT_APPROVED_AS_IT_STANDS);
        continue;
      }
      notes.set(key(id), now ? NOT_SENT_BECAUSE[now.status] : "That bill could not be found, so it was not sent. It may have been removed; refresh the page.");
    }

    if (claimed.length > 0) {
      const env: SendEnv = {
        settings: await repo.getSettings(),
        refData: await repo.getRefData({ includeInactive: true }),
        today: melbourneToday(ctx.now()),
      };
      // Checked again now, against the lists as they are today, however long ago the bill was approved.
      const ready: BillWithLines[] = [];
      for (const claim of claimed) {
        const bill = await repo.getBill(claim.id);
        if (!bill) {
          held.delete(claim.id);
          continue;
        }
        // (the claim only takes a bill approved as it stands, and nothing can change a bill once claimed; this is
        //  the same rule asked once more of the row that will be sent, and such a bill is failed, never released)
        const problem = approvedAsItStands(bill) ? await sendProblem(ctx, bill, env) : NOT_APPROVED_AS_IT_STANDS;
        if (problem) await fail(bill, problem);
        else ready.push(bill);
      }

      for (let i = 0; i < ready.length; i += MAX_BILLS_PER_DOCUMENT) {
        const rest = ready.slice(i);
        if (timeLeft() < MIN_TIME_TO_SEND_MS) {
          await release(rest, OUT_OF_TIME_MESSAGE, false);
          break;
        }
        const stopped = await sendChunk(ready.slice(i, i + MAX_BILLS_PER_DOCUMENT), env);
        if (stopped !== null) {
          await release(ready.slice(i + MAX_BILLS_PER_DOCUMENT), stopped, false);
          break;
        }
      }
    }
  } catch (e) {
    console.error("postBills: stopped by an unexpected error", e);
  } finally {
    // Whatever went wrong, no bill is left locked in "posting" with nothing sent for it.
    for (const id of Array.from(held)) {
      try {
        await repo.transitionBill(id, ["posting"], "approved", { post_error: null });
        notes.set(key(id), INTERRUPTED_MESSAGE);
      } catch (e) {
        console.error("postBills: a bill could not be put back to approved; the tick will release it", e instanceof Error ? e.message : e);
      }
      held.delete(id);
    }
  }

  // --- where everything ended up -------------------------------------------------------------------------------------
  const results: PostResult[] = [];
  for (const id of ids) {
    const bill = isUuid(id) ? await repo.getBill(id) : null;
    if (!bill) {
      results.push({ bill_id: id, status: "post_failed", message: notes.get(key(id)) ?? "That bill could not be found, so it was not sent.", check_in_reckon: null });
      continue;
    }
    const note = notes.get(key(id)) ?? null;
    // a settled bill speaks for itself; a note explains one that is not where the caller hoped
    const message = bill.status === "posted" || bill.status === "post_failed" || bill.status === "post_unknown" ? (bill.post_error ?? note) : note;
    // A bill that is in Reckon but not as it should be (Reckon's total differs, say) is said apart from `message`,
    // which for a posted bill may just as well be a harmless remark: the screen must never report it as all done.
    results.push({ bill_id: id, status: bill.status, message, check_in_reckon: reckonCheckNote(bill) });
  }
  return results;
}
