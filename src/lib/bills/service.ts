/**
 * What a person can do to a bill while checking it: open it, save edits, rebuild its lines from the reading, approve
 * it, take the approval back, discard it and restore it. The route handlers under /api/bills call these and nothing
 * else; every function takes the request's Ctx first, so the same code runs on the in-memory Repo in tests.
 *
 * Three rules hold throughout:
 *   * A bill is only ever changed in a state that allows it. Anything else is refused with a sentence staff can read
 *     (a Refusal), never done part-way.
 *   * A tick against a warning belongs to that warning exactly as the reviewer was shown it. Every save clears
 *     the ticks; they are only recorded by approveBill, each as the key of a warning that is really there at that
 *     moment (lib/bills/ticks), so a tick given for one warning is never taken for another with the same code.
 *   * An approval belongs to the bill exactly as it was approved. Changing a bill that had been approved, whether it
 *     is waiting to be sent or Reckon did not take it, puts it back in the list to be checked, so nothing reaches
 *     Reckon that a person has not approved as it stands. The Repo enforces this itself (saveBill takes the approval
 *     back in the same step, and only a bill approved at its current version can be claimed for sending).
 */
import type { Ctx } from "@/lib/app/ctx";
import type { ApproveBody, BillDetail, RederiveBody, SaveBillBody, SaveBillResponse } from "@/lib/api/types";
import type { ExtractedInvoice } from "@/lib/extract/types";
import type { DocStore } from "@/lib/intake";
import { melbourneToday } from "@/lib/dates";
import { isCents } from "@/lib/money";
import { BillNotEditableError, SAVEABLE_STATUSES, StaleVersionError, type BillPatch } from "@/lib/repo";
import type { Bill, BillStatus, BillWithLines, Issue, NewBillLine } from "@/lib/types";
import { deriveLines, figuresRead, summaryLinesAfterCorrection, type FiguresRead } from "./derive";
import { billsToCheckAgainst, reckonLandings } from "./duplicates";
import { rateFor } from "./gst";
import { aliasFromBill, defaultsFromBill, rulesFromBill, rulesStillTaught, type SupplierDefaults } from "./learn";
import { duplicateInReckonIssue } from "./posting";
import { matchSupplier, ownBusinessFrom } from "./supplierMatch";
import { DUPLICATE_IN_APP, inAppDuplicateKey, reckonDuplicateStands, tickCode, tickKey, tickedCodes, unticked as untickedWarnings } from "./ticks";
import { canApprove, likelyDuplicates, validateBill } from "./validate";

// ---------------------------------------------------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------------------------------------------------
/** What kind of "no" it is. lib/api/server turns it into the HTTP status: 400, 413, 404 or 409. */
export type RefusalKind = "invalid" | "too_large" | "not_found" | "conflict";

/**
 * Something the app will not do, said in a complete sentence that can be shown to staff as it is. Thrown by the
 * functions here and by lib/intake; `code` is the machine code the screen may react to ("busy", "wrong_state" ...).
 */
export class Refusal extends Error {
  readonly kind: RefusalKind;
  readonly code: string | undefined;
  constructor(message: string, kind: RefusalKind = "conflict", code?: string) {
    super(message);
    this.name = "Refusal";
    this.kind = kind;
    this.code = code;
  }
}

/**
 * The bill did not pass its checks, so it was not approved. `issues` is everything validation found; `bill` is the
 * bill as it now stands (the edits sent with the approval were saved, so its version has moved on).
 */
export class NotApprovable extends Error {
  readonly issues: Issue[];
  readonly bill: BillWithLines;
  /** The ticks that were taken: the keys sent that match a warning the bill carries as it now stands. */
  readonly acknowledged: string[];
  constructor(issues: Issue[], bill: BillWithLines, acknowledged: string[]) {
    super(notApprovableSentence(issues, acknowledged));
    this.name = "NotApprovable";
    this.issues = issues;
    this.bill = bill;
    this.acknowledged = acknowledged;
  }
}

function notApprovableSentence(issues: Issue[], acknowledged: string[]): string {
  const errors = issues.filter((i) => i.level === "error").length;
  // every warning needs its own tick, given for the warning as it now stands (lib/bills/ticks)
  const unticked = untickedWarnings(issues, acknowledged).length;
  const things = (n: number, one: string, many: string) => (n === 1 ? `1 ${one}` : `${n} ${many}`);
  if (errors > 0 && unticked > 0) {
    return `This bill cannot be approved yet. ${things(errors, "thing needs", "things need")} fixing, and ${things(unticked, "warning still needs", "warnings still need")} to be ticked.`;
  }
  if (errors > 0) return `This bill cannot be approved yet. ${things(errors, "thing needs", "things need")} fixing first.`;
  return `This bill cannot be approved yet. Tick ${unticked === 1 ? "the warning" : `each of the ${unticked} warnings`} to show it has been checked, then approve again.`;
}

const NOT_FOUND = "That bill could not be found. It may have been removed. Refresh the page.";
const CHANGED_MEANWHILE = "This bill changed while you were working on it. Reload it and try again.";

/** Where a bill is up to, to finish the sentence "This bill ...". */
const STATE: Record<BillStatus, string> = {
  needs_review: "is waiting to be checked",
  approved: "has been approved and is waiting to be sent",
  posting: "is being sent to Reckon right now",
  post_unknown: "has been sent to Reckon and is waiting to be confirmed",
  posted: "is already in Reckon",
  post_failed: "was not taken by Reckon and is waiting to be fixed",
  discarded: "has been discarded",
};

type Action = "approve" | "unapprove" | "discard" | "restore";

/** Why `action` cannot be done to a bill in `status`, as a sentence for staff. */
function whyNot(action: Action, status: BillStatus): string {
  const waiting = status === "posting" || status === "post_unknown" ? " Wait until Reckon has answered." : "";
  switch (action) {
    case "approve":
      if (status === "approved") return "This bill has already been approved.";
      if (status === "discarded") return "This bill has been discarded. Restore it before approving it.";
      return `This bill ${STATE[status]}, so it cannot be approved.${waiting}`;
    case "unapprove":
      if (status === "needs_review") return "This bill is already waiting to be checked.";
      if (status === "discarded") return "This bill has been discarded. Restore it to check it again.";
      return `This bill ${STATE[status]}, so it cannot be taken back to checking.${waiting}`;
    case "discard":
      if (status === "discarded") return "This bill has already been discarded.";
      if (status === "posted") return "This bill is already in Reckon, so it cannot be discarded here. If it should not be there, delete it in Reckon.";
      return `This bill ${STATE[status]}, so it cannot be discarded.${waiting}`;
    case "restore":
      return "This bill has not been discarded, so there is nothing to restore.";
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Reading and checking
// ---------------------------------------------------------------------------------------------------------------------
async function mustGetBill(ctx: Ctx, id: string): Promise<BillWithLines> {
  const bill = await ctx.repo.getBill(id);
  if (!bill) throw new Refusal(NOT_FOUND, "not_found");
  return bill;
}

/** Runs every check on the bill as it is stored right now. Nothing is remembered between calls. */
async function check(ctx: Ctx, bill: BillWithLines) {
  const { repo } = ctx;
  const [refData, settings, supplierSettings, others, rules] = await Promise.all([
    repo.getRefData({ includeInactive: true }), // inactive entries included, so "inactive" can be told from "unknown"
    repo.getSettings(),
    bill.supplier_list_id ? repo.getSupplierSettings(bill.supplier_list_id) : Promise.resolve(null),
    // the supplier's same-numbered and recent bills, so the same invoice under a reworked Ref No. is noticed too
    billsToCheckAgainst(ctx, bill),
    // how a person coded this supplier's lines before, so a line coded GST-free that way is not put to them again
    bill.supplier_list_id ? repo.listLineRules(bill.supplier_list_id) : Promise.resolve([]),
  ]);
  const issues = validateBill(bill, {
    refData,
    settings,
    supplierSettings,
    duplicates: others,
    today: melbourneToday(ctx.now()),
    businessName: ownBusinessFrom(ctx.env).businessName ?? undefined,
    // only those an approval still stands behind: one taken back, or a bill since discarded, vouches for nothing
    rules: await rulesStillTaught(bill, rules, others, (id) => repo.getBill(id), (code) => !!code?.trim() && rateFor(code, refData.taxCodes) === 0),
    // what is known of the supplier's bills in Reckon for another total, for the warning that Reckon may work the GST out
    landings: await reckonLandings(ctx, bill, others),
  });
  // What the screen lists as "other documents like this one" is exactly what the warning is about, no more.
  const { exact, alike } = likelyDuplicates(bill, others);
  const duplicates: Bill[] = [...exact, ...alike];
  // A bill held back because Reckon already has one with the same supplier and Ref No. carries one more warning.
  // Ticking it is what lets lib/bills/posting send the bill regardless (see duplicateInReckonIssue there).
  const heldBack = duplicateInReckonIssue(bill);
  if (heldBack) issues.push(heldBack);
  return { issues, refData, settings, supplierSettings, duplicates };
}

async function answer(ctx: Ctx, bill: BillWithLines): Promise<SaveBillResponse> {
  return { bill, issues: (await check(ctx, bill)).issues };
}

/**
 * The answer to a save, which also says when the save took an approved bill, or one Reckon did not take, back to the
 * list to be checked (write() always does): the screen tells the person in plain words, and does not have to rely on
 * what it believed the bill's status was.
 */
async function savedAnswer(ctx: Ctx, before: Pick<Bill, "status">, saved: BillWithLines): Promise<SaveBillResponse> {
  const said = await answer(ctx, saved);
  const from = before.status === "approved" || before.status === "post_failed" ? before.status : null;
  return from && saved.status === "needs_review" ? { ...said, back_to_check_from: from } : said;
}

/**
 * The bill with its checks as they stand right now: what every action on a bill answers with. For the routes whose
 * work is done by another module (a re-check against Reckon) and which then report where the bill ended up.
 */
export async function billAnswer(ctx: Ctx, id: string): Promise<SaveBillResponse> {
  return answer(ctx, await mustGetBill(ctx, id));
}

/** The stored reading, when there is one that can be used. */
function readingOf(bill: Bill): ExtractedInvoice | null {
  return bill.extraction && typeof bill.extraction === "object" && !Array.isArray(bill.extraction) ? (bill.extraction as ExtractedInvoice) : null;
}

/** Everything the checking screen shows for one bill, or null when there is no such bill. */
export async function getBillDetail(ctx: Ctx, store: DocStore, id: string): Promise<BillDetail | null> {
  const { repo } = ctx;
  const bill = await repo.getBill(id);
  if (!bill) return null;

  const [checked, document, attempts, events, counts] = await Promise.all([
    check(ctx, bill),
    bill.document_id ? repo.getDocument(bill.document_id) : Promise.resolve(null),
    repo.listAttempts(bill.id),
    repo.listEvents(bill.id),
    repo.countBillsByStatus(),
  ]);

  // Likely suppliers, only while none is chosen. Worked out from the reading; a bill with no reading stored still
  // has the name and ABN printed on the document to go by.
  let candidates: BillDetail["candidates"] = [];
  if (!bill.supplier_list_id) {
    const reading = readingOf(bill) ?? ({ supplier_name: bill.supplier_name_printed, supplier_abn: bill.supplier_abn_printed, supplier_list_id: null } as ExtractedInvoice);
    const match = matchSupplier(reading, checked.refData.suppliers, await repo.listAliases(), ownBusinessFrom(ctx.env));
    candidates = match.candidates.map((c) => ({ list_id: c.listId, name: c.name, score: c.score }));
  }

  let documentUrl: string | null = null;
  if (document) {
    try {
      documentUrl = await store.signedUrl(document.storage_path, 3600);
    } catch (e) {
      // the bill can still be checked from its fields; the screen says the original could not be opened
      console.error("getBillDetail: could not make a link to the stored document", e);
    }
  }

  // "Approve and next": the bill that has been waiting longest, other than this one. Lists come newest first, so
  // the oldest are the last rows; two are fetched in case this bill is one of them.
  const waiting = counts.needs_review ?? 0;
  let nextId: string | null = null;
  if (waiting > 0) {
    const oldest = await repo.listBills({ status: ["needs_review"], limit: 2, offset: Math.max(0, waiting - 2) });
    nextId = oldest.reverse().find((b) => b.id !== bill.id)?.id ?? null;
  }

  return {
    bill,
    issues: checked.issues,
    document,
    document_url: documentUrl,
    supplier: bill.supplier_list_id ? (checked.refData.suppliers.find((s) => s.list_id === bill.supplier_list_id) ?? null) : null,
    supplier_settings: checked.supplierSettings,
    candidates,
    duplicates: checked.duplicates,
    attempts,
    events,
    next_id: nextId,
    figures_read: figuresReadOf(bill),
  };
}

/**
 * The bill as the review page sends it to the browser. A stored bill carries the AI's whole reading of the document,
 * which the screen has no use for and which can be large; it stays on the server. What the screen does need from it,
 * the figures the reader found, travels as BillDetail.figures_read.
 */
export function forTheBrowser(detail: BillDetail): BillDetail {
  return {
    ...detail,
    bill: { ...detail.bill, extraction: null },
    duplicates: detail.duplicates.map((other) => ({ ...other, extraction: null })),
  };
}

/** What the reader found on the document, for the screen (BillDetail.figures_read). Never throws. */
function figuresReadOf(bill: Bill): FiguresRead | null {
  try {
    return figuresRead(bill.extraction);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Tidying what the screen sends
// ---------------------------------------------------------------------------------------------------------------------
/** Text as typed, without the spaces around it; nothing typed is "not given" (null). Anything else is left for the Repo to refuse. */
function tidyText<T>(v: T): T | string | null {
  return typeof v === "string" ? v.trim() || null : v;
}

/**
 * A reviewer's edits, tidied. Only the fields a reviewer may change are taken. `acknowledged_warnings` is never
 * taken from the screen: ticks are recorded by approveBill alone.
 */
function cleanPatch(patch: BillPatch | null | undefined): BillPatch {
  const p: BillPatch = patch && typeof patch === "object" ? patch : {};
  const out: BillPatch = {};
  if (p.doc_type !== undefined) out.doc_type = p.doc_type;
  if (p.line_mode !== undefined) out.line_mode = p.line_mode;
  if (p.supplier_list_id !== undefined) out.supplier_list_id = tidyText(p.supplier_list_id);
  if (p.invoice_number !== undefined) out.invoice_number = tidyText(p.invoice_number);
  if (p.ref_number !== undefined) out.ref_number = tidyText(p.ref_number);
  if (p.invoice_date !== undefined) out.invoice_date = tidyText(p.invoice_date);
  if (p.due_date !== undefined) out.due_date = tidyText(p.due_date);
  if (p.po_number !== undefined) out.po_number = tidyText(p.po_number);
  if (p.memo !== undefined) out.memo = tidyText(p.memo);
  if (p.subtotal_cents !== undefined) out.subtotal_cents = p.subtotal_cents;
  if (p.gst_cents !== undefined) out.gst_cents = p.gst_cents;
  if (p.total_cents !== undefined) out.total_cents = p.total_cents;
  return out;
}

/**
 * The lines as they will be stored: in the order given, numbered 0 to n-1, text trimmed, amounts whole cents, and
 * each line pointing at an account or an item, never both. An amount that is not whole cents is refused, not rounded.
 */
function cleanLines(lines: NewBillLine[]): NewBillLine[] {
  if (!Array.isArray(lines)) throw new Refusal("The lines of this bill did not arrive in a form the app can read. Refresh the page and try again.", "invalid");
  const order = (l: NewBillLine) => (l && typeof l.position === "number" && Number.isFinite(l.position) ? l.position : Number.MAX_SAFE_INTEGER);
  return lines
    .map((line, index) => ({ line, index }))
    .sort((a, b) => order(a.line) - order(b.line) || a.index - b.index)
    .map(({ line }, position) => {
      const label = `Line ${position + 1}`;
      if (!line || typeof line !== "object") throw new Refusal(`${label} did not arrive in a form the app can read. Refresh the page and try again.`, "invalid");
      if (!isCents(line.amount_ex_cents) || !isCents(line.gst_cents)) {
        throw new Refusal(`${label} has an amount that is not a whole number of cents. Enter the amount again.`, "invalid");
      }
      if (line.target !== "account" && line.target !== "item") {
        throw new Refusal(`${label} does not say whether it belongs to an account or an item. Choose one and save again.`, "invalid");
      }
      const number = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
      const id = (v: unknown) => (typeof v === "string" ? v.trim() || null : null);
      return {
        position,
        description: typeof line.description === "string" ? line.description.trim() : "",
        quantity: number(line.quantity),
        unit_price: number(line.unit_price),
        amount_ex_cents: line.amount_ex_cents === 0 ? 0 : line.amount_ex_cents, // never -0
        gst_cents: line.gst_cents === 0 ? 0 : line.gst_cents,
        tax_code: id(line.tax_code),
        target: line.target,
        account_list_id: line.target === "account" ? id(line.account_list_id) : null,
        item_list_id: line.target === "item" ? id(line.item_list_id) : null,
        class_list_id: id(line.class_list_id),
      };
    });
}

const FIELD_WORDS: Array<[keyof BillPatch & keyof Bill, string]> = [
  ["supplier_list_id", "supplier"],
  ["doc_type", "bill or credit note"],
  ["invoice_number", "invoice number"],
  ["ref_number", "Ref No."],
  ["invoice_date", "invoice date"],
  ["due_date", "due date"],
  ["po_number", "PO number"],
  ["memo", "memo"],
  ["subtotal_cents", "subtotal"],
  ["gst_cents", "GST"],
  ["total_cents", "total"],
  ["line_mode", "summary or every line"],
];

/** What differs between two versions of a bill, in words for the history ("supplier", "total", "lines"). */
function whatChanged(before: BillWithLines, after: BillWithLines): string[] {
  const changed = FIELD_WORDS.filter(([key]) => before[key] !== after[key]).map(([, word]) => word);
  const shape = (b: BillWithLines) => JSON.stringify(b.lines.map(({ id: _id, bill_id: _bill, ...rest }) => rest));
  if (shape(before) !== shape(after)) changed.push("lines");
  return changed;
}

// ---------------------------------------------------------------------------------------------------------------------
// Saving
// ---------------------------------------------------------------------------------------------------------------------
const BACK_AFTER_APPROVAL = "Changed after it was approved, so it is back in the list to be checked.";
const BACK_AFTER_NOT_SENT = "Changed after Reckon did not take it, so it is back in the list to be checked. It has to be approved again before it can be sent.";
const BACK_NOT_APPROVED_AGAIN = "Reckon had not taken this bill, and it was not approved again as it now stands, so it is back in the list to be checked.";

/**
 * Writes a change to a bill that is still open to changes. The ticks against warnings are always cleared, and so is
 * any approval: the save itself puts a bill that was approved, or that Reckon did not take, back to "to check" in
 * the same step (Repo.saveBill), so the change can never slip in behind an approval. If the bill has just been
 * picked up for sending, the save is refused instead.
 *
 * `approving` is for a save made on the way to approving the bill again: the history line about a bill Reckon did
 * not take going back to be checked is then left to approveBill, which only writes it when the approval is refused.
 */
async function write(
  ctx: Ctx,
  before: BillWithLines,
  version: number,
  patch: BillPatch,
  lines: NewBillLine[] | undefined,
  staffId: string,
  opts: { approving?: boolean } = {},
): Promise<BillWithLines> {
  const { repo } = ctx;
  if (!SAVEABLE_STATUSES.includes(before.status)) throw new BillNotEditableError(before.status);
  if (before.version !== version) throw new StaleVersionError();

  let saved = await repo.saveBill(before.id, version, { ...patch, acknowledged_warnings: [] }, lines);

  // A hold for "Reckon already has this Ref No." is about one supplier, one Ref No. and one kind of document. Once
  // the bill is no longer that, neither the hold nor its sentence describes it, and its warning must not be offered.
  const hold = saved.reckon_duplicate;
  if (hold && !reckonDuplicateStands(saved)) {
    const cleared = await repo.transitionBill(saved.id, ["needs_review"], "needs_review", {
      reckon_duplicate: null,
      ...(saved.post_error === hold.message ? { post_error: null } : {}),
    });
    if (cleared) saved = { ...cleared, lines: saved.lines };
  }

  if (before.status === "approved" || (before.status === "post_failed" && !opts.approving)) {
    await repo.addEvent({
      bill_id: before.id,
      document_id: null,
      actor_id: staffId,
      type: "unapproved",
      detail: before.status === "approved" ? BACK_AFTER_APPROVAL : BACK_AFTER_NOT_SENT,
    });
  }
  return saved;
}

/** The lines as they are compared: everything that is stored about a line except which row it is. */
const lineShape = (lines: ReadonlyArray<NewBillLine>) => JSON.stringify(lines.slice().sort((a, b) => a.position - b.position).map((l) => [l.description, l.quantity, l.unit_price, l.amount_ex_cents, l.gst_cents, l.tax_code, l.target, l.account_list_id, l.item_list_id, l.class_list_id]));

/**
 * The lines to store with a save, once a summary bill's lines have been made to follow its total and GST.
 *
 * A summary bill's lines are built from those two figures alone. When a save corrects one of them and brings no
 * change to the lines, the lines are rebuilt for the corrected figures (lib/bills/derive's
 * summaryLinesAfterCorrection: same coding, same wording, new amounts), so that the bill still adds up and can be
 * approved without the reviewer redoing the sum by hand. Lines the reviewer changed in the same save are theirs and
 * are stored as sent; so are lines a person has reshaped into something that is no longer a summary.
 */
async function linesFollowingFigures(ctx: Ctx, before: BillWithLines, patch: BillPatch, lines: NewBillLine[] | undefined): Promise<NewBillLine[] | undefined> {
  if (before.line_mode !== "summary" || (patch.line_mode !== undefined && patch.line_mode !== "summary")) return lines;
  const to = {
    totalCents: patch.total_cents !== undefined ? patch.total_cents : before.total_cents,
    gstCents: patch.gst_cents !== undefined ? patch.gst_cents : before.gst_cents,
  };
  if (to.totalCents === before.total_cents && to.gstCents === before.gst_cents) return lines;
  const stored: NewBillLine[] = before.lines.map(({ id: _id, bill_id: _bill, ...rest }) => rest);
  if (lines !== undefined && lineShape(lines) !== lineShape(stored)) return lines;

  const { repo } = ctx;
  const supplierListId = patch.supplier_list_id !== undefined ? patch.supplier_list_id : before.supplier_list_id;
  const [refData, settings, supplierSettings] = await Promise.all([
    repo.getRefData({ includeInactive: true }),
    repo.getSettings(),
    supplierListId ? repo.getSupplierSettings(supplierListId) : Promise.resolve(null),
  ]);
  const followed = summaryLinesAfterCorrection(
    {
      docType: patch.doc_type ?? before.doc_type,
      refNumber: patch.ref_number !== undefined ? patch.ref_number : before.ref_number,
      from: { totalCents: before.total_cents, gstCents: before.gst_cents },
      to,
      lines: stored,
    },
    { supplierListId, refData, settings, supplierSettings, rules: [] },
  );
  return followed ?? lines;
}

/** A reviewer's edits as they will be written: the fields tidied, the lines checked, and a summary bill's lines following its figures. */
async function edits(ctx: Ctx, before: BillWithLines, body: Pick<SaveBillBody, "patch" | "lines">): Promise<{ patch: BillPatch; lines: NewBillLine[] | undefined }> {
  const patch = cleanPatch(body.patch);
  const lines = body.lines === undefined ? undefined : cleanLines(body.lines);
  // (a bill that cannot be changed is refused by write(); there is nothing to work out for it)
  if (!SAVEABLE_STATUSES.includes(before.status)) return { patch, lines };
  return { patch, lines: await linesFollowingFigures(ctx, before, patch, lines) };
}

/** PUT /api/bills/[id]: saves a reviewer's edits and answers with the bill and its checks as they now stand. */
export async function saveBillEdits(ctx: Ctx, id: string, body: SaveBillBody, staffId: string): Promise<SaveBillResponse> {
  const before = await mustGetBill(ctx, id);
  const change = await edits(ctx, before, body);
  const saved = await write(ctx, before, body.version, change.patch, change.lines, staffId);
  const changed = whatChanged(before, saved);
  await ctx.repo.addEvent({
    bill_id: saved.id,
    document_id: null,
    actor_id: staffId,
    type: "edited",
    detail: changed.length ? `Changed: ${changed.join(", ")}.` : "Saved with nothing changed.",
  });
  return savedAnswer(ctx, before, saved);
}

/**
 * POST /api/bills/[id]/rederive: rebuilds the lines from the AI's reading, in the mode asked for, with the coding of
 * the supplier the bill has now. Whatever lines were there are replaced.
 */
export async function rederiveBill(ctx: Ctx, id: string, body: RederiveBody, staffId: string): Promise<SaveBillResponse> {
  const { repo } = ctx;
  const before = await mustGetBill(ctx, id);
  if (!SAVEABLE_STATUSES.includes(before.status)) throw new BillNotEditableError(before.status);
  if (before.version !== body.version) throw new StaleVersionError();

  const reading = readingOf(before);
  if (!reading) {
    throw new Refusal("There is no reading of the original document stored with this bill, so its lines cannot be rebuilt. Enter the lines by hand.", "conflict", "no_reading");
  }
  const supplierListId = before.supplier_list_id;
  const [refData, settings, supplierSettings, rules] = await Promise.all([
    repo.getRefData({ includeInactive: true }),
    repo.getSettings(),
    supplierListId ? repo.getSupplierSettings(supplierListId) : Promise.resolve(null),
    supplierListId ? repo.listLineRules(supplierListId) : Promise.resolve([]),
  ]);
  // Held against the bill's own total and GST, which a reviewer may have corrected since the document was read: a
  // rebuild from the figures as first read would bring a misread total straight back into the lines.
  const figures = { totalCents: before.total_cents, gstCents: before.gst_cents, docType: before.doc_type, refNumber: before.ref_number };
  const lines = deriveLines(reading, body.line_mode, { supplierListId, refData, settings, supplierSettings, rules }, figures);
  if (lines.length === 0) {
    throw new Refusal(
      body.line_mode === "lines"
        ? "No separate lines could be read from the original document, so this bill cannot be shown line by line. Keep it as a summary, or add the lines by hand."
        : "No total could be read from the original document, so a summary cannot be built for this bill. Enter the lines by hand.",
      "conflict",
      "nothing_to_derive",
    );
  }

  const saved = await write(ctx, before, body.version, { line_mode: body.line_mode }, lines, staffId);
  await repo.addEvent({
    bill_id: saved.id,
    document_id: null,
    actor_id: staffId,
    type: "edited",
    detail: body.line_mode === "lines" ? "Lines rebuilt from the document, one for every invoice line." : "Lines rebuilt from the document as a summary.",
  });
  return savedAnswer(ctx, before, saved);
}

// ---------------------------------------------------------------------------------------------------------------------
// Approving
// ---------------------------------------------------------------------------------------------------------------------
const digits = (s: string | null | undefined) => (s ?? "").replace(/\D/g, "");
const bsbWords = (d: string) => (d.length === 6 ? `${d.slice(0, 3)}-${d.slice(3)}` : d);

/**
 * The warnings of lib/bills/validate in a few words each, for the history line written when a bill is approved.
 * Every warning code has an entry (tests/service/issue-words.test.ts holds this table to the checks themselves).
 */
export const WARNING_WORDS: Record<string, string> = {
  duplicate_in_app: "possible duplicate",
  duplicate_in_reckon: "same Ref No. already in Reckon",
  bank_details_changed: "changed bank details",
  abn_mismatch: "ABN differs from Reckon's",
  abn_invalid: "ABN not valid",
  gst_without_abn: "GST claimed with no ABN",
  invoice_date_future: "invoice date in the future",
  invoice_date_old: "old invoice date",
  totals_inconsistent: "totals that do not agree",
  reading_lines_mismatch: "lines read from the document that do not add up to the total",
  gst_not_on_document: "GST claimed that was not read from the document",
  total_not_read: "total worked out by the app",
  gst_free_part_unexplained: "GST-free part the document does not mark",
  amount_due_differs: "amount due differs from the total",
  currency_unclear: "currency not clearly Australian dollars",
  gst_override_may_be_ignored: "GST that Reckon may work out differently, changing the total",
  line_zero_amount: "line of zero",
  low_confidence: "reader not confident",
  reader_note: "reader's note",
  addressed_to_other: "addressed to someone else",
};
const warningWords = (code: string) => WARNING_WORDS[code] ?? code.replace(/_/g, " ");

/** What was just remembered about how a supplier's bills are coded, as a sentence for the bill's history. */
async function rememberedWords(ctx: Ctx, taught: SupplierDefaults): Promise<string> {
  if (taught.line_mode === "lines") {
    return "This supplier's next bills will arrive with every invoice line shown, each coded the way the same kind of line was coded here. This can be changed on the supplier's page under Suppliers.";
  }
  const refData = await ctx.repo.getRefData({ includeInactive: true });
  const parts: string[] = [];
  if (taught.default_account_list_id) {
    const account = refData.accounts.find((a) => a.list_id === taught.default_account_list_id);
    parts.push(account ? `the account ${account.full_name}` : "the account chosen here");
  }
  if (taught.default_class_list_id) {
    const cls = refData.classes.find((c) => c.list_id === taught.default_class_list_id);
    parts.push(cls ? `the class ${cls.full_name}` : "the class chosen here");
  }
  if (taught.default_tax_code) parts.push(`the tax code ${taught.default_tax_code}`);
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : parts[0];
  return `This supplier's next bills will arrive coded to ${list}. This can be changed on the supplier's page under Suppliers.`;
}

/**
 * What an approved bill teaches, kept for next time: how its lines were coded, how the supplier's bills are coded
 * as a whole (the first time only), which supplier its printed name belongs to, and the supplier's bank details when
 * they are new or the reviewer has just confirmed a change.
 * A failure here never undoes the approval; it is logged and the bill stays approved.
 */
async function learn(ctx: Ctx, bill: BillWithLines, bankChangeConfirmed: boolean, staffId: string): Promise<void> {
  const { repo } = ctx;
  const supplierListId = bill.supplier_list_id;
  if (!supplierListId) return;
  try {
    for (const rule of rulesFromBill(bill)) await repo.upsertLineRule(rule);

    // The first bill approved for a supplier settles how the next ones arrive: line by line, or as a summary coded to
    // the account chosen here. Without this the reviewer would choose the same account on every bill for ever.
    const taught = defaultsFromBill(bill, await repo.getSupplierSettings(supplierListId), await repo.getSettings());
    if (taught) {
      await repo.saveSupplierSettings(supplierListId, taught);
      await repo.addEvent({ bill_id: bill.id, document_id: null, actor_id: staffId, type: "coding_remembered", detail: await rememberedWords(ctx, taught) });
    }

    // (never the business's own name or ABN: remembering either would send the next misread document to this supplier)
    const alias = aliasFromBill(bill, ownBusinessFrom(ctx.env));
    if (alias) await repo.upsertAlias(alias);

    const bsb = digits(bill.bank_bsb_printed);
    const account = digits(bill.bank_account_printed);
    if (bsb || account) {
      const known = await repo.getSupplierSettings(supplierListId);
      const noneSaved = !digits(known?.bank_bsb) && !digits(known?.bank_account);
      if (noneSaved || bankChangeConfirmed) {
        // only what is printed is written: a document that shows no BSB does not wipe the one on file
        await repo.saveSupplierSettings(supplierListId, { ...(bsb ? { bank_bsb: bsb } : {}), ...(account ? { bank_account: account } : {}) });
        const shown = [bsb ? `BSB ${bsbWords(bsb)}` : null, account ? `account ${account}` : null].filter(Boolean).join(", ");
        await repo.addEvent({
          bill_id: bill.id,
          document_id: null,
          actor_id: staffId,
          type: "bank_details_saved",
          detail: bankChangeConfirmed && !noneSaved ? `The supplier's bank details were changed to the ones on this document (${shown}).` : `The supplier's bank details were recorded from this document (${shown}).`,
        });
      }
    }
  } catch (e) {
    console.error("approveBill: the bill was approved, but what it teaches could not all be saved", e);
  }
}

/**
 * POST /api/bills/[id]/approve: saves the last edits, runs every check, and marks the bill ready to send.
 * Throws NotApprovable (with the checks) when an error remains or a warning has not been ticked; the edits stay saved.
 */
export async function approveBill(ctx: Ctx, id: string, body: ApproveBody, staffId: string): Promise<SaveBillResponse> {
  const { repo } = ctx;
  const before = await mustGetBill(ctx, id);
  if (before.status !== "needs_review" && before.status !== "post_failed") {
    throw new Refusal(whyNot("approve", before.status), "conflict", "wrong_state");
  }

  const change = await edits(ctx, before, body);
  // Saving the last edits takes a bill Reckon did not take back to "to check" (Repo.saveBill): from here on it is
  // only approved again if it passes every check as it now stands.
  const saved = await write(ctx, before, body.version, change.patch, change.lines, staffId, { approving: true });
  try {
    return await approveSaved(ctx, before, saved, body, staffId);
  } catch (e) {
    if (before.status === "post_failed") {
      await repo.addEvent({ bill_id: before.id, document_id: null, actor_id: staffId, type: "unapproved", detail: BACK_NOT_APPROVED_AGAIN });
    }
    throw e;
  }
}

/** The second half of approveBill: the bill has been saved (and is "to check"); run the checks and approve it. */
async function approveSaved(ctx: Ctx, before: BillWithLines, saved: BillWithLines, body: ApproveBody, staffId: string): Promise<SaveBillResponse> {
  const { repo } = ctx;
  let bill = saved;
  const changed = whatChanged(before, bill);
  if (changed.length) {
    await repo.addEvent({ bill_id: bill.id, document_id: null, actor_id: staffId, type: "edited", detail: `Changed: ${changed.join(", ")}.` });
  }

  // A tick counts only for a warning this bill carries right now, exactly as the reviewer was shown it: the screen
  // sends the keys of the warnings that were ticked (Issue.key), and a key that matches no warning of the bill as it
  // now stands is dropped. So a tick for a warning that the edits sent with this approval have changed, or that has
  // become a warning about something else since the screen was loaded, does not count, and the bill is not approved
  // until the warning as it now reads has been looked at.
  //
  // The checks are worked out as if the ticks sent were already recorded on the bill: a tick that was given for some
  // possible duplicates still counts while the warning points at some of those and no others (lib/bills/ticks
  // inAppDuplicateKey), as it does when the bill is sent. (The save on the way here has cleared the ticks recorded.)
  const asked = (Array.isArray(body.acknowledged) ? body.acknowledged : []).filter((key): key is string => typeof key === "string");
  const checked = await check(ctx, { ...bill, acknowledged_warnings: asked });
  const present = new Set(checked.issues.filter((i) => i.level === "warning").map(tickKey));
  const given = Array.from(new Set(asked.filter((key) => present.has(key))));
  if (!canApprove(checked.issues, given)) throw new NotApprovable(checked.issues, bill, given);

  // A tick for "another document like this one" is recorded for the documents the warning points at now, and no
  // others. The key sent may name more (the screen was loaded while a copy since thrown out was still there, or the
  // request was made by hand); were that key kept, a document it names that is not a copy today would be passed
  // without a word on the day its Ref No. is changed to this one. (Second repair round, R8-CRAFTED.)
  const nowKey = inAppDuplicateKey(checked.duplicates.map((d) => d.id), []);
  const recorded = (key: string) => (tickCode(key) === DUPLICATE_IN_APP ? nowKey : key);
  const ticked = Array.from(new Set(given.map(recorded)));
  const issues = checked.issues.map((i) => (i.code === DUPLICATE_IN_APP && i.key !== undefined && given.includes(i.key) ? { ...i, key: nowKey } : i));

  if (ticked.length) bill = await repo.saveBill(bill.id, bill.version, { acknowledged_warnings: ticked });
  const moved = await repo.transitionBill(bill.id, ["needs_review"], "approved", {
    approved_by: staffId,
    approved_at: ctx.now().toISOString(),
    // The version that was checked just now is the version approved. Only a bill still at this version can be
    // claimed for sending (Repo.claimBill), so a save that lands after this cannot ride on the approval.
    approved_version: bill.version,
    post_error: null, // the reason an earlier send failed no longer describes this bill
  });
  if (!moved) throw new Refusal(CHANGED_MEANWHILE, "conflict", "stale");

  // What was approved must be what was checked. If someone else's save landed in between, the approval is taken back.
  const approved = await repo.getBill(bill.id);
  if (!approved || approved.status !== "approved" || approved.version !== bill.version) {
    await repo.transitionBill(bill.id, ["approved"], "needs_review", { approved_by: null, approved_at: null, approved_version: null });
    throw new StaleVersionError();
  }

  await repo.addEvent({
    bill_id: approved.id,
    document_id: null,
    actor_id: staffId,
    type: "approved",
    detail: ticked.length ? `Ticked as checked: ${tickedCodes(ticked).map(warningWords).join(", ")}.` : null,
  });
  await learn(ctx, approved, tickedCodes(ticked).includes("bank_details_changed"), staffId);
  return { bill: approved, issues };
}

// ---------------------------------------------------------------------------------------------------------------------
// Moving a bill between states
// ---------------------------------------------------------------------------------------------------------------------
async function move(
  ctx: Ctx,
  id: string,
  action: Action,
  from: BillStatus[],
  to: BillStatus,
  patch: Parameters<Ctx["repo"]["transitionBill"]>[3],
  event: { type: string; detail: string | null },
  staffId: string,
): Promise<SaveBillResponse> {
  const { repo } = ctx;
  const before = await mustGetBill(ctx, id);
  if (!from.includes(before.status)) throw new Refusal(whyNot(action, before.status), "conflict", "wrong_state");
  const moved = await repo.transitionBill(id, from, to, patch);
  if (!moved) {
    // it left the state between the look and the move: say where it is now
    const now = await repo.getBill(id);
    throw now ? new Refusal(whyNot(action, now.status), "conflict", "wrong_state") : new Refusal(NOT_FOUND, "not_found");
  }
  await repo.addEvent({ bill_id: before.id, document_id: null, actor_id: staffId, type: event.type, detail: event.detail });
  return answer(ctx, await mustGetBill(ctx, id));
}

/** POST /api/bills/[id]/unapprove: an approved bill, or one Reckon did not take, goes back to be checked. */
export function unapproveBill(ctx: Ctx, id: string, staffId: string): Promise<SaveBillResponse> {
  return move(ctx, id, "unapprove", ["approved", "post_failed"], "needs_review", { approved_by: null, approved_at: null, approved_version: null }, { type: "unapproved", detail: null }, staffId);
}

/** POST /api/bills/[id]/discard: throws the bill out. Only a bill that is not in Reckon and not on its way there. */
export function discardBill(ctx: Ctx, id: string, reason: string | null | undefined, staffId: string): Promise<SaveBillResponse> {
  const why = typeof reason === "string" ? reason.trim() || null : null;
  return move(
    ctx,
    id,
    "discard",
    ["needs_review", "approved", "post_failed"],
    "discarded",
    { discard_reason: why, approved_by: null, approved_at: null, approved_version: null },
    { type: "discarded", detail: why },
    staffId,
  );
}

/** POST /api/bills/[id]/restore: a discarded bill comes back to be checked. */
export function restoreBill(ctx: Ctx, id: string, staffId: string): Promise<SaveBillResponse> {
  return move(ctx, id, "restore", ["discarded"], "needs_review", { discard_reason: null }, { type: "restored", detail: null }, staffId);
}
