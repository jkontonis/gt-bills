/**
 * The review screen's working copy of a bill, and the plain sums done on it. Nothing in here touches React, the
 * browser or the network, so every rule on the screen that involves a figure can be read (and tested) in one place.
 *
 *   draftFromBill(bill)            the bill as the form holds it (text boxes hold text, lines carry a stable key)
 *   headerPatch(draft, base)       only the fields that differ from what is saved, ready for PUT /api/bills/[id]
 *   linesChanged / toNewLines      whether the lines differ from what is saved, and the lines as the server takes them
 *   withLineChange / ...           every way a line can change, including when its GST is worked out again
 *   summaryLinesFollowing(...)     a summary bill's lines after its total or GST was corrected on the form
 *   balanceOf(draft)               "the lines add up to X, the document says Y"
 *   ticksToSend / ticksThatStand   which ticks count, for the warnings as they now stand
 *   lapsedTickCodes / warningsAskedAgain   which warnings the person is being asked about again, so the screen can say why
 *   heldInReckon(bill, issue)      what Reckon already has under the bill's Ref No., to show with the warning about it
 *   wentBackToBeChecked(a, b)      a change put a bill Reckon did not take back in the list to be checked
 *   afterSaveWords(done, from)     what to say after a save, including that the bill went back to be checked
 */
import { figuresRead, summaryLinesAfterCorrection, type DeriveLinesContext, type FiguresRead } from "@/lib/bills/derive";
import { gstAtRate, isWorkableCents, rateFor } from "@/lib/bills/gst";
import { DUPLICATE_IN_RECKON, reckonDuplicateKey, reckonDuplicateStands, tickCode, tickKey } from "@/lib/bills/ticks";
import type { BillPatch } from "@/lib/repo/types";
import type { Bill, BillDocType, BillLine, BillStatus, BillWithLines, Cents, Issue, LineMode, LineTarget, NewBillLine, ReckonHeldTxn, ReckonTaxCode } from "@/lib/types";

/** Reckon's limit for a bill's Ref No. */
export const MAX_REF_LENGTH = 20;

export interface LineDraft {
  /** Stays the same for as long as the line is on screen: the saved line's id, or "new-3" for one just added. */
  key: string;
  description: string;
  quantity: number | null;
  unit_price: number | null;
  /** Null while the box is empty or does not hold an amount. A line cannot be saved like that. */
  amount_ex_cents: Cents | null;
  gst_cents: Cents | null;
  /** The person typed this line's GST, so it is left alone when the amount or the tax code changes. */
  gst_typed: boolean;
  tax_code: string | null;
  target: LineTarget;
  /** Both are kept while editing, so switching between Account and Item and back loses nothing. */
  account_list_id: string | null;
  item_list_id: string | null;
  class_list_id: string | null;
}

export interface BillDraft {
  doc_type: BillDocType;
  supplier_list_id: string | null;
  ref_number: string;
  invoice_date: string | null;
  due_date: string | null;
  po_number: string;
  memo: string;
  subtotal_cents: Cents | null;
  gst_cents: Cents | null;
  total_cents: Cents | null;
  line_mode: LineMode;
  lines: LineDraft[];
}

/** The header fields a person edits directly on the form. */
export type DraftField = Exclude<keyof BillDraft, "lines" | "line_mode" | "supplier_list_id">;

// ---------------------------------------------------------------------------------------------------------------------
// From the saved bill to the form, and back
// ---------------------------------------------------------------------------------------------------------------------
let newLines = 0;

/** A key for a line that has not been saved yet. */
export function newLineKey(): string {
  newLines += 1;
  return `new-${newLines}`;
}

function lineFromBill(line: BillLine, carry: LineDraft | undefined): LineDraft {
  return {
    key: carry ? carry.key : line.id,
    description: line.description ?? "",
    quantity: line.quantity,
    unit_price: line.unit_price,
    amount_ex_cents: line.amount_ex_cents,
    gst_cents: line.gst_cents,
    // what was typed stays "typed" for the rest of the visit, as long as the saved figure is still that one
    gst_typed: !!carry && carry.gst_typed && carry.gst_cents === line.gst_cents,
    tax_code: line.tax_code,
    target: line.target,
    account_list_id: line.account_list_id,
    item_list_id: line.item_list_id,
    class_list_id: line.class_list_id,
  };
}

/**
 * The bill as the form holds it. `carry` is the lines that were on screen when the bill was saved: when the saved
 * bill has the same number of lines, each keeps its key (so the box being typed in is not rebuilt under the cursor).
 */
export function draftFromBill(bill: BillWithLines, carry?: readonly LineDraft[]): BillDraft {
  const lines = bill.lines.slice().sort((a, b) => a.position - b.position);
  const kept = carry && carry.length === lines.length ? carry : null;
  return {
    doc_type: bill.doc_type,
    supplier_list_id: bill.supplier_list_id,
    ref_number: bill.ref_number ?? "",
    invoice_date: bill.invoice_date,
    due_date: bill.due_date,
    po_number: bill.po_number ?? "",
    memo: bill.memo ?? "",
    subtotal_cents: bill.subtotal_cents,
    gst_cents: bill.gst_cents,
    total_cents: bill.total_cents,
    line_mode: bill.line_mode,
    lines: lines.map((l, i) => lineFromBill(l, kept ? kept[i] : undefined)),
  };
}

/** Text from a box as it is stored: trimmed, and nothing at all when the box is empty. */
export function cleanText(s: string): string | null {
  const t = s.trim();
  return t === "" ? null : t;
}

/** The header fields that differ from what is saved. Empty when nothing has changed. */
export function headerPatch(draft: BillDraft, base: BillDraft): BillPatch {
  const patch: BillPatch = {};
  if (draft.doc_type !== base.doc_type) patch.doc_type = draft.doc_type;
  if (draft.supplier_list_id !== base.supplier_list_id) patch.supplier_list_id = draft.supplier_list_id;
  if (cleanText(draft.ref_number) !== cleanText(base.ref_number)) patch.ref_number = cleanText(draft.ref_number);
  if (draft.invoice_date !== base.invoice_date) patch.invoice_date = draft.invoice_date;
  if (draft.due_date !== base.due_date) patch.due_date = draft.due_date;
  if (cleanText(draft.po_number) !== cleanText(base.po_number)) patch.po_number = cleanText(draft.po_number);
  if (cleanText(draft.memo) !== cleanText(base.memo)) patch.memo = cleanText(draft.memo);
  if (draft.subtotal_cents !== base.subtotal_cents) patch.subtotal_cents = draft.subtotal_cents;
  if (draft.gst_cents !== base.gst_cents) patch.gst_cents = draft.gst_cents;
  if (draft.total_cents !== base.total_cents) patch.total_cents = draft.total_cents;
  if (draft.line_mode !== base.line_mode) patch.line_mode = draft.line_mode;
  return patch;
}

/** One line as it would be stored, with an empty amount left as null so "no amount" is not mistaken for zero. */
function storedShape(l: LineDraft): unknown[] {
  return [
    l.description.trim(),
    l.quantity,
    l.unit_price,
    l.amount_ex_cents,
    l.gst_cents,
    l.tax_code,
    l.target,
    l.target === "account" ? l.account_list_id : null,
    l.target === "item" ? l.item_list_id : null,
    l.class_list_id,
  ];
}

export function sameLine(a: LineDraft | undefined, b: LineDraft | undefined): boolean {
  if (!a || !b) return false;
  return a === b || JSON.stringify(storedShape(a)) === JSON.stringify(storedShape(b));
}

export function sameLines(a: readonly LineDraft[], b: readonly LineDraft[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return a.every((l, i) => sameLine(l, b[i]));
}

export function linesChanged(draft: BillDraft, base: BillDraft): boolean {
  return !sameLines(draft.lines, base.lines);
}

/** True when the two hold the same bill, whatever keys their lines carry. */
export function sameContent(a: BillDraft, b: BillDraft): boolean {
  return a === b || (Object.keys(headerPatch(a, b)).length === 0 && sameLines(a.lines, b.lines));
}

/**
 * True when `saved` (the bill as the server now holds it) is what `sent` would have become once stored. Unlike
 * sameContent this allows for what storing does to a draft: an empty GST box is stored as zero.
 */
export function sameAsSent(saved: BillDraft, sent: BillDraft): boolean {
  return Object.keys(headerPatch(saved, sent)).length === 0 && JSON.stringify(toNewLines(saved.lines)) === JSON.stringify(toNewLines(sent.lines));
}

/** The first line with no amount in its box (counting from 0), or null when every line has one. */
export function firstLineWithoutAmount(lines: readonly LineDraft[]): number | null {
  const at = lines.findIndex((l) => l.amount_ex_cents === null);
  return at < 0 ? null : at;
}

/** The lines as the server takes them. Call firstLineWithoutAmount first: an empty amount would go as zero. */
export function toNewLines(lines: readonly LineDraft[]): NewBillLine[] {
  return lines.map((l, i) => ({
    position: i,
    description: l.description.trim(),
    quantity: l.quantity,
    unit_price: l.unit_price,
    amount_ex_cents: l.amount_ex_cents ?? 0,
    gst_cents: l.gst_cents ?? 0,
    tax_code: l.tax_code,
    target: l.target,
    account_list_id: l.target === "account" ? l.account_list_id : null,
    item_list_id: l.target === "item" ? l.item_list_id : null,
    class_list_id: l.class_list_id,
  }));
}

// ---------------------------------------------------------------------------------------------------------------------
// Editing lines
// ---------------------------------------------------------------------------------------------------------------------
/**
 * The GST for an amount under a tax code, rounded half up to the cent (half away from zero for a negative line, the
 * same rule the server checks with). `undefined` means it cannot be worked out here (no tax code chosen, or Reckon
 * gave no rate for it), so whatever the line already has is left alone.
 */
export function workedOutGst(amountEx: Cents | null, taxCode: string | null, taxCodes: readonly ReckonTaxCode[]): Cents | null | undefined {
  const rate = rateFor(taxCode, taxCodes);
  if (rate === null) return undefined;
  if (amountEx === null) return null;
  if (!isWorkableCents(amountEx)) return undefined;
  return gstAtRate(amountEx, rate);
}

export type LineChange = Partial<Omit<LineDraft, "key" | "gst_cents" | "gst_typed">>;

/**
 * A line after the person changed something other than its GST. When the amount or the tax code changed, the GST is
 * worked out again from the tax code's rate, unless they have typed a GST figure for this line.
 */
export function withLineChange(line: LineDraft, change: LineChange, taxCodes: readonly ReckonTaxCode[]): LineDraft {
  const next: LineDraft = { ...line, ...change };
  const affectsGst = next.amount_ex_cents !== line.amount_ex_cents || next.tax_code !== line.tax_code;
  if (affectsGst && !next.gst_typed) {
    const gst = workedOutGst(next.amount_ex_cents, next.tax_code, taxCodes);
    if (gst !== undefined) next.gst_cents = gst;
  }
  return next;
}

/** A line after the person typed in its GST box. Emptying the box hands the GST back to the tax code (see below). */
export function withTypedGst(line: LineDraft, cents: Cents | null): LineDraft {
  return { ...line, gst_cents: cents, gst_typed: cents !== null };
}

/**
 * Called when the person leaves the GST box. An empty box means "work it out for me", and that is done now rather
 * than while they are still typing, so the box is not refilled under the cursor.
 */
export function withGstSettled(line: LineDraft, taxCodes: readonly ReckonTaxCode[]): LineDraft {
  if (line.gst_typed || line.gst_cents !== null) return line;
  const gst = workedOutGst(line.amount_ex_cents, line.tax_code, taxCodes);
  return gst === undefined || gst === null ? line : { ...line, gst_cents: gst };
}

/**
 * The draft with every GST box that was emptied and not yet left worked out, as withGstSettled does for one line.
 * Used just before the bill is sent, so a box emptied and then saved from the keyboard (without leaving it) is worked
 * out too, and is not stored as zero. The very same object comes back when there is nothing to work out.
 */
export function withEveryGstSettled(draft: BillDraft, taxCodes: readonly ReckonTaxCode[]): BillDraft {
  let changed = false;
  const lines = draft.lines.map((l) => {
    const next = withGstSettled(l, taxCodes);
    if (next !== l) changed = true;
    return next;
  });
  return changed ? { ...draft, lines } : draft;
}

/** A blank line, coded the way this supplier's lines usually are when the app knows that. */
export function blankLine(defaults: { account_list_id: string | null; class_list_id: string | null; tax_code: string | null }): LineDraft {
  return {
    key: newLineKey(),
    description: "",
    quantity: null,
    unit_price: null,
    amount_ex_cents: null,
    gst_cents: null,
    gst_typed: false,
    tax_code: defaults.tax_code,
    target: "account",
    account_list_id: defaults.account_list_id,
    item_list_id: null,
    class_list_id: defaults.class_list_id,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// A summary bill's lines follow its total and GST
// ---------------------------------------------------------------------------------------------------------------------
/**
 * The lines of a summary bill as they were when the person began changing its total or GST, with the figures those
 * lines were built for. Every keystroke in the total or GST box is worked out from here, not from the keystroke
 * before, so the half-typed amounts in between ("1", "12", "123") cost nothing.
 */
export interface SummaryAnchor {
  total_cents: Cents | null;
  gst_cents: Cents | null;
  lines: readonly LineDraft[];
}

/**
 * A summary bill's lines for the total and GST now in the draft, rebuilt from the anchor: the same sum the server
 * does when a save corrects a figure (lib/bills/derive's summaryLinesAfterCorrection), so what is on screen is what
 * will be stored. The account, class, tax code and wording chosen on the old lines are kept, and each line keeps its
 * place on screen. Null when the lines should stay as the anchor has them: the figures are back where they started,
 * there is no total to build from, or the lines are no longer a summary's because the person has reshaped them.
 */
export function summaryLinesFollowing(
  anchor: SummaryAnchor,
  draft: Pick<BillDraft, "doc_type" | "ref_number" | "total_cents" | "gst_cents">,
  ctx: DeriveLinesContext,
): LineDraft[] | null {
  if (firstLineWithoutAmount(anchor.lines) !== null) return null;
  const rebuilt = summaryLinesAfterCorrection(
    {
      docType: draft.doc_type,
      refNumber: cleanText(draft.ref_number),
      from: { totalCents: anchor.total_cents, gstCents: anchor.gst_cents },
      to: { totalCents: draft.total_cents, gstCents: draft.gst_cents },
      lines: toNewLines(anchor.lines),
    },
    ctx,
  );
  if (!rebuilt) return null;
  return rebuilt.map((l, i) => {
    const was = anchor.lines[i];
    return {
      key: was ? was.key : newLineKey(),
      description: l.description,
      quantity: l.quantity,
      unit_price: l.unit_price,
      amount_ex_cents: l.amount_ex_cents,
      gst_cents: l.gst_cents,
      gst_typed: false,
      tax_code: l.tax_code,
      target: l.target,
      account_list_id: l.account_list_id,
      item_list_id: l.item_list_id,
      class_list_id: l.class_list_id,
    };
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Adding up
// ---------------------------------------------------------------------------------------------------------------------
export interface BalanceCheck {
  /** "unknown": the document's figure has not been entered, so there is nothing to compare with. */
  state: "ok" | "off" | "unknown";
  lines: Cents;
  document: Cents | null;
  /** What the lines add up to, less the document's figure. */
  difference: Cents;
}

export interface Balance {
  linesEx: Cents;
  linesGst: Cents;
  linesTotal: Cents;
  total: BalanceCheck;
  gst: BalanceCheck;
}

function check(lines: Cents, document: Cents | null): BalanceCheck {
  if (document === null) return { state: "unknown", lines, document, difference: 0 };
  const difference = lines - document;
  return { state: difference === 0 ? "ok" : "off", lines, document, difference };
}

/** What the lines add up to, against the totals printed on the document. An empty amount counts as nothing. */
export function balanceOf(draft: BillDraft): Balance {
  let linesEx = 0;
  let linesGst = 0;
  for (const l of draft.lines) {
    linesEx += l.amount_ex_cents ?? 0;
    linesGst += l.gst_cents ?? 0;
  }
  const linesTotal = linesEx + linesGst;
  return { linesEx, linesGst, linesTotal, total: check(linesTotal, draft.total_cents), gst: check(linesGst, draft.gst_cents) };
}

// ---------------------------------------------------------------------------------------------------------------------
// Checks and ticks
// ---------------------------------------------------------------------------------------------------------------------
/**
 * A tick is for one warning exactly as it was shown, and is kept as that warning's key (Issue.key, lib/bills/ticks):
 * the kind of warning plus what it is about. Two warnings of the same kind each need their own tick, and a warning
 * that has changed (another duplicate has turned up, say) has another key, so it comes back unticked.
 *
 * The ticks to send when approving: the keys of the warnings the bill carries now that the person ticked, each once,
 * in a steady order. A tick for a warning that has gone away is not sent, and so is not kept for the day it comes back.
 */
export function ticksToSend(acknowledged: readonly string[], issues: readonly Issue[]): string[] {
  const live = new Set(issues.filter((i) => i.level === "warning").map(tickKey));
  return Array.from(new Set(acknowledged.filter((key) => live.has(key)))).sort();
}

/**
 * The ticks that are still good after the checks were worked out again: those whose warning is still there exactly
 * as it was when it was ticked. The rest go, so the warning that replaced them gets looked at.
 */
export function ticksThatStand(acknowledged: readonly string[], after: readonly Issue[]): string[] {
  const live = new Set(after.filter((i) => i.level === "warning").map(tickKey));
  return acknowledged.filter((key, at) => acknowledged.indexOf(key) === at && live.has(key));
}

/** The warnings that have not been ticked as they now stand: what "N to confirm" counts. */
export function warningsToConfirm(warnings: readonly Issue[], ticked: ReadonlySet<string>): Issue[] {
  return warnings.filter((w) => !ticked.has(tickKey(w)));
}

/**
 * The kinds of warning (their codes) that had a tick which no longer counts: the tick was given for a warning that is
 * not there any more exactly as it was (another duplicate has turned up, Reckon now has something else under the
 * Ref No., the date it was about was changed). The screen uses this to say why a warning is being asked about again,
 * instead of leaving the person to wonder where their tick went.
 */
export function lapsedTickCodes(acknowledged: readonly string[], after: readonly Issue[]): string[] {
  const live = new Set(after.filter((i) => i.level === "warning").map(tickKey));
  return Array.from(new Set(acknowledged.filter((key) => !live.has(key)).map(tickCode))).sort();
}

/**
 * The warnings the person is being asked about again: not ticked as they now stand, and of a kind that had a tick
 * which no longer counts (`lapsed`, from lapsedTickCodes). A warning of a kind nobody has ticked before is simply new.
 */
export function warningsAskedAgain(warnings: readonly Issue[], ticked: ReadonlySet<string>, lapsed: readonly string[]): Issue[] {
  const kinds = new Set(lapsed);
  return warnings.filter((w) => kinds.has(w.code) && !ticked.has(tickKey(w)));
}

/** What Reckon already has under a bill's supplier and Ref No., as far as the app kept it when it held the bill back. */
export interface HeldInReckon {
  /** Each transaction as Reckon described it (at most the first few). */
  shown: ReckonHeldTxn[];
  /** How many more Reckon has that are not listed in `shown`. */
  more: number;
  /** How many Reckon has in all: what a tick against the warning covers. */
  count: number;
}

/**
 * For the warning "Reckon already has a bill with this Ref No.": what Reckon holds, so the person asked to tick can
 * see what the tick is for. Null for any other warning, and when the details kept on the bill are not the ones this
 * warning is about (the bill has moved on since), because showing the wrong list beside a tick would be worse than none.
 */
export function heldInReckon(bill: Pick<Bill, "supplier_list_id" | "ref_number" | "doc_type" | "reckon_duplicate">, issue: Pick<Issue, "code" | "key">): HeldInReckon | null {
  if (issue.code !== DUPLICATE_IN_RECKON) return null;
  const hold = bill.reckon_duplicate;
  if (!hold || !reckonDuplicateStands(bill) || reckonDuplicateKey(hold) !== tickKey(issue)) return null;
  const count = new Set(hold.txn_ids).size;
  const shown = (hold.found ?? []).filter((f) => hold.txn_ids.includes(f.txn_id));
  return { shown, more: Math.max(0, count - shown.length), count };
}

/**
 * True when a change has just put a bill Reckon did not take back in the list to be checked: it was "not sent" and is
 * now "to check". (Saving any change does that, because only what someone approved may go to Reckon.) The screen says
 * so in plain words whenever this is true, whichever button caused the save.
 */
export function wentBackToBeChecked(before: BillStatus, after: BillStatus): boolean {
  return before === "post_failed" && after === "needs_review";
}

/**
 * What to tell the person after a save, in plain words. `from` is what the server said the save took the bill out of
 * (SaveBillResponse.back_to_check_from), or what the screen can see for itself; `done` is the usual sentence for
 * the save ("Saved.", "Supplier set to ..."). A save that sent the bill back to be checked is never just "Saved".
 */
export function afterSaveWords(done: string, from: "approved" | "post_failed" | null | undefined): { kind: "ok" | "info"; text: string } {
  if (from === "post_failed") return { kind: "info", text: `${done} This bill is back in the list to be checked: approve it again before it can be sent to Reckon.` };
  if (from === "approved") {
    return { kind: "info", text: `${done} This bill had been approved, and your change put it back in the list to be checked: it has to be approved again before it is sent to Reckon.` };
  }
  return { kind: "ok", text: done };
}

// ---------------------------------------------------------------------------------------------------------------------
// The notes under the three totals
// ---------------------------------------------------------------------------------------------------------------------
/**
 * What the reader found on the document, as the screen has it: worked out by the server and sent beside the bill
 * (BillDetail.figures_read), because the page leaves the reading itself on the server. A copy of the bill that does
 * carry its reading (an API answer) is asked as well, for a detail that came without the figures. Null: no reading.
 */
export function figuresShown(detail: { figures_read?: FiguresRead | null; bill: Pick<Bill, "extraction"> }): FiguresRead | null {
  if (detail.figures_read) return detail.figures_read;
  try {
    return figuresRead(detail.bill.extraction);
  } catch {
    return null;
  }
}

/** The note under each total's box when the reader did not find that figure on the document; null where it did. */
export interface TotalsNotes {
  subtotal: string | null;
  gst: string | null;
  total: string | null;
}

/**
 * The notes under the subtotal, GST and total boxes. A figure the reader did not find is never shown as if it had
 * been read: an empty box says "None read from the document", a filled one "Not read from the document", and a total
 * the app added up (the subtotal plus the GST, see derive) says so. GST printed against the lines is GST on the
 * document, even with no GST total. Nothing is said for a bill not made from a reading.
 */
export function totalsNotes(read: FiguresRead | null, figures: Pick<BillDraft, "subtotal_cents" | "gst_cents" | "total_cents">): TotalsNotes {
  const notRead = (found: number | null | undefined, inBox: number | null): string | null => {
    if (!read || found !== null) return null;
    return inBox === null ? "None read from the document" : "Not read from the document";
  };
  const addedUp = !!read && read.totalCents === null && read.subtotalCents !== null && read.gstCents !== null && figures.total_cents === read.subtotalCents + read.gstCents;
  return {
    subtotal: notRead(read?.subtotalCents, figures.subtotal_cents),
    gst: read?.gstOnLines ? null : notRead(read?.gstCents, figures.gst_cents),
    total: addedUp ? "Not read from the document: the subtotal plus the GST" : notRead(read?.totalCents, figures.total_cents),
  };
}
