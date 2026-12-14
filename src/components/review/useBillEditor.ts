"use client";

/**
 * Everything the review screen knows and can do, in one place.
 *
 * The state is a reducer (below): what the server last said about the bill (`detail`), what is saved (`base`), what
 * is on screen (`draft`), the server's checks (`issues`) and the ticks against its warnings. Edits change `draft`
 * only; nothing is sent until the person saves, approves, changes the supplier or switches how the bill is coded.
 * The functions returned by the hook do the sending and feed the answers back in.
 *
 * Three rules worth knowing before changing anything here:
 *   1. The draft is only ever replaced by something the person asked for (a save, a reload, a rebuild of the lines).
 *      Fresh data arriving in the background updates what surrounds the bill, never what is being typed; when the
 *      bill itself changed underneath unsaved work, the screen says so and waits for the person (`stale`).
 *   2. One thing at a time: while `busy` is set every other action is refused, so nothing can be double-clicked.
 *   3. The server's checks are the truth. The only checks mirrored here are the plain ones that can be seen on the
 *      form (the lines add up, the boxes that must be filled are filled), so the Approve button can say why not.
 *
 * Ticks against warnings live on this screen only. The server records them when the bill is approved and at no other
 * time (every save clears the stored ones), so they are never part of a save and never make the bill "unsaved". When
 * the checks are worked out again, a tick stays only while its warning is still exactly the one that was ticked: a
 * tick is kept as the warning's key (Issue.key), and the server honours it only for the warning with that key.
 */
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { nudgeInFlightWatcher } from "@/components/shell/InFlightWatcher";
import { useRefData } from "@/components/shell/RefDataProvider";
import { useToast } from "@/components/ui/Toast";
import { api, apiErrorMessage, hasApiCode, isAbortError } from "@/lib/api/client";
import type { ApproveBody, BillDetail, NotApprovableError, RecheckBody, RecheckResponse, RederiveBody, SaveBillBody, SaveBillResponse } from "@/lib/api/types";
import { tickKey } from "@/lib/bills/ticks";
import { formatMoney } from "@/lib/money";
import { afterRecheck, isInFlight } from "@/lib/status";
import type { BillStatus, BillWithLines, Issue, LineMode, ReckonSupplier, ReckonTaxCode, SupplierSettings } from "@/lib/types";
import {
  afterSaveWords, balanceOf, blankLine, cleanText, draftFromBill, firstLineWithoutAmount, headerPatch, linesChanged, MAX_REF_LENGTH, sameAsSent, sameContent,
  sameLine, sameLines, summaryLinesFollowing, lapsedTickCodes, ticksThatStand, ticksToSend, toNewLines, warningsAskedAgain, warningsToConfirm, wentBackToBeChecked, withEveryGstSettled, withGstSettled, withLineChange, withTypedGst,
  type Balance, type BillDraft, type DraftField, type LineChange, type LineDraft, type SummaryAnchor,
} from "./editorModel";
import { FIELD_ID, focusById, lineFieldId, targetIdFor } from "./focus";

export type Busy = "save" | "approve" | "approve-next" | "rebuild" | "supplier" | "discard" | "unapprove" | "restore" | "reload" | "recheck" | "give-up";

/** The lines that were on screen before they were rebuilt, kept so the person can have them back. */
interface EarlierLines {
  lines: LineDraft[];
  line_mode: LineMode;
}

interface State {
  /** The newest answer from the server: the saved bill and everything around it. */
  detail: BillDetail;
  /** The saved bill as the form would hold it. Anything in `draft` that differs from this is unsaved. */
  base: BillDraft;
  draft: BillDraft;
  /** The version of the bill the current `issues` were worked out for (the saved one, or a draft sent for approval). */
  checked: BillDraft;
  issues: Issue[];
  /**
   * The warnings the person has ticked, each by its key (Issue.key: the warning exactly as it was shown). A tick for a
   * warning that is not there any more, or has changed, is dropped when the checks are worked out again.
   */
  acknowledged: string[];
  /**
   * The kinds of warning (codes) that had a tick which no longer counts, because the warning has changed since it was
   * ticked. A warning of one of these kinds that is not ticked as it now stands is shown with the reason it is being
   * asked about again (editorModel's warningsAskedAgain).
   */
  askAgain: string[];
  busy: Busy | null;
  /** Someone else changed the bill underneath unsaved work. Nothing more is sent until the person reloads. */
  stale: boolean;
  /** The lines have been changed by hand during this visit, so rebuilding them asks first. */
  linesTouched: boolean;
  earlier: EarlierLines | null;
  /** The supplier being applied right now, shown in the box while the server works. */
  choosing: string | null;
  /**
   * Set while the total or GST of a summary bill is being changed: the lines as they were, and the figures they were
   * built for. The lines on screen are worked out from this on every keystroke. Cleared whenever the lines are
   * changed any other way (by hand, by a save, by a reload).
   */
  anchor: SummaryAnchor | null;
}

/** Works out a summary bill's lines for the figures now in the draft (see summaryLinesFollowing). Null: leave them. */
type FollowFigures = (anchor: SummaryAnchor, draft: BillDraft, supplierSettings: SupplierSettings | null) => LineDraft[] | null;

type Action =
  | { type: "field"; field: DraftField; value: BillDraft[DraftField]; follow?: FollowFigures }
  | { type: "line"; key: string; change: LineChange; taxCodes: readonly ReckonTaxCode[] }
  | { type: "lineGst"; key: string; cents: number | null }
  | { type: "lineGstLeft"; key: string; taxCodes: readonly ReckonTaxCode[] }
  | { type: "gstSettled"; from: BillDraft; draft: BillDraft }
  | { type: "addLine"; line: LineDraft }
  | { type: "removeLine"; key: string }
  | { type: "putLinesBack" }
  | { type: "forgetEarlierLines" }
  | { type: "tick"; key: string; on: boolean }
  | { type: "busy"; busy: Busy | null }
  | { type: "choosing"; id: string | null }
  | { type: "stale" }
  | { type: "loaded"; detail: BillDetail; earlier?: EarlierLines | null }
  | { type: "moved"; bill: BillWithLines; issues: Issue[] }
  | { type: "saved"; bill: BillWithLines; issues: Issue[]; sent: BillDraft; keepLines?: boolean }
  | { type: "refused"; issues: Issue[]; sent: BillDraft }
  | { type: "afterRefusal"; bill: BillWithLines; detail?: BillDetail; sent: BillDraft }
  | { type: "absorb"; detail: BillDetail };

/** The form is shown (and saves are sent) for these; every other status is shown read-only. */
export function isReviewable(status: BillStatus): boolean {
  return status === "needs_review" || status === "post_failed";
}

function start(detail: BillDetail): State {
  const base = draftFromBill(detail.bill);
  return {
    detail,
    base,
    draft: base,
    checked: base,
    issues: detail.issues ?? [],
    acknowledged: detail.bill.acknowledged_warnings ?? [],
    // ticks recorded with the bill that are for a warning it no longer carries as it was: that warning is asked again
    askAgain: lapsedTickCodes(detail.bill.acknowledged_warnings ?? [], detail.issues ?? []),
    busy: null,
    stale: false,
    linesTouched: false,
    earlier: null,
    choosing: null,
    anchor: null,
  };
}

function isDirty(s: State): boolean {
  if (!isReviewable(s.detail.bill.status)) return false;
  return Object.keys(headerPatch(s.draft, s.base)).length > 0 || linesChanged(s.draft, s.base);
}

function withLines(state: State, lines: LineDraft[]): State {
  return { ...state, draft: { ...state.draft, lines }, linesTouched: true, anchor: null };
}

function changeLine(state: State, key: string, change: (line: LineDraft) => LineDraft): State {
  let changed = false;
  const lines = state.draft.lines.map((l) => {
    if (l.key !== key) return l;
    const next = change(l);
    if (next !== l) changed = true;
    return next;
  });
  return changed ? withLines(state, lines) : state;
}

/** The kinds being asked about again once the checks have been worked out afresh: those already asked, and any whose tick has just stopped counting. */
function askAgainAfter(state: Pick<State, "askAgain" | "acknowledged">, after: readonly Issue[]): string[] {
  const lapsed = lapsedTickCodes(state.acknowledged, after);
  return lapsed.every((code) => state.askAgain.includes(code)) ? state.askAgain : Array.from(new Set([...state.askAgain, ...lapsed])).sort();
}

const time = (iso: string) => {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? 0 : t;
};

function reducer(state: State, action: Action): State {
  switch (action.type) {
    case "field": {
      if (state.draft[action.field] === action.value) return state;
      const draft: BillDraft = { ...state.draft, [action.field]: action.value };
      const figure = action.field === "total_cents" || action.field === "gst_cents";
      if (!figure || !action.follow || draft.line_mode !== "summary") return { ...state, draft };
      // A summary bill's lines are made from its total and GST, so they follow when either is corrected.
      const anchor = state.anchor ?? { total_cents: state.draft.total_cents, gst_cents: state.draft.gst_cents, lines: state.draft.lines };
      const usual = state.detail.supplier_settings && state.detail.supplier_settings.supplier_list_id === draft.supplier_list_id ? state.detail.supplier_settings : null;
      const lines = action.follow(anchor, draft, usual) ?? (anchor.lines as LineDraft[]);
      return { ...state, draft: { ...draft, lines: sameLines(lines, state.draft.lines) ? state.draft.lines : lines }, anchor };
    }

    case "line":
      return changeLine(state, action.key, (l) => {
        const next = withLineChange(l, action.change, action.taxCodes);
        return sameLine(next, l) && next.account_list_id === l.account_list_id && next.item_list_id === l.item_list_id && next.description === l.description ? l : next;
      });

    case "lineGst":
      return changeLine(state, action.key, (l) => (l.gst_cents === action.cents && l.gst_typed === (action.cents !== null) ? l : withTypedGst(l, action.cents)));

    case "lineGstLeft":
      return changeLine(state, action.key, (l) => withGstSettled(l, action.taxCodes));

    case "gstSettled":
      // worked out just before sending (see `settle` in the hook): only for the very draft it was worked out from
      return state.draft === action.from ? { ...state, draft: action.draft, linesTouched: true, anchor: null } : state;

    case "addLine":
      return withLines(state, [...state.draft.lines, action.line]);

    case "removeLine":
      return state.draft.lines.some((l) => l.key === action.key) ? withLines(state, state.draft.lines.filter((l) => l.key !== action.key)) : state;

    case "putLinesBack":
      if (!state.earlier) return state;
      return { ...state, draft: { ...state.draft, lines: state.earlier.lines, line_mode: state.earlier.line_mode }, linesTouched: true, earlier: null, anchor: null };

    case "forgetEarlierLines":
      return state.earlier ? { ...state, earlier: null } : state;

    case "tick": {
      const has = state.acknowledged.includes(action.key);
      if (has === action.on) return state;
      return { ...state, acknowledged: action.on ? [...state.acknowledged, action.key] : state.acknowledged.filter((k) => k !== action.key) };
    }

    case "busy":
      return state.busy === action.busy ? state : { ...state, busy: action.busy };

    case "choosing":
      return state.choosing === action.id ? state : { ...state, choosing: action.id };

    case "stale":
      return state.stale ? state : { ...state, stale: true };

    case "loaded": {
      // asked for by the person (a reload, a rebuild of the lines): whatever was on screen is replaced
      const fresh = start(action.detail);
      const same = action.detail.bill.id === state.detail.bill.id;
      const stillTicked = same ? ticksThatStand(state.acknowledged, fresh.issues) : [];
      const askAgain = same ? Array.from(new Set([...fresh.askAgain, ...askAgainAfter(state, fresh.issues)])).sort() : fresh.askAgain;
      return { ...fresh, acknowledged: Array.from(new Set([...fresh.acknowledged, ...stillTicked])), askAgain, busy: state.busy, earlier: action.earlier ?? null };
    }

    case "moved":
      // our own action put the bill in a new status (approved, back to checking, restored)
      return { ...start({ ...state.detail, bill: action.bill, issues: action.issues }), busy: state.busy };

    case "saved": {
      const fresh = draftFromBill(action.bill, action.sent.lines);
      // anything typed while the save was on its way stays on screen, still unsaved
      const untouched = state.draft === action.sent;
      const draft = !untouched ? state.draft : action.keepLines ? { ...fresh, lines: state.draft.lines } : fresh;
      return {
        ...state,
        detail: { ...state.detail, bill: action.bill, issues: action.issues },
        base: fresh,
        checked: fresh,
        draft,
        issues: action.issues,
        acknowledged: ticksThatStand(state.acknowledged, action.issues),
        askAgain: askAgainAfter(state, action.issues),
        stale: false,
        earlier: action.keepLines ? state.earlier : null,
        anchor: null,
      };
    }

    case "refused":
      // approval was refused: these checks are for what was sent with it
      return { ...state, issues: action.issues, checked: action.sent, acknowledged: ticksThatStand(state.acknowledged, action.issues), askAgain: askAgainAfter(state, action.issues) };

    case "afterRefusal": {
      const bill = action.bill;
      const current = state.detail.bill;
      if (bill.id !== current.id || bill.version < current.version) return state;
      const around = action.detail ?? state.detail;
      // the server did not keep the edits sent with the approval: they simply stay unsaved
      if (bill.version === current.version) return action.detail ? { ...state, detail: action.detail } : state;
      const fresh = draftFromBill(bill, action.sent.lines);
      // the bill moved on, and not to what was sent: someone else got in between
      if (!sameAsSent(fresh, action.sent)) return { ...state, stale: true };
      // the server kept the edits before refusing (it always saves them first): they are saved now
      return { ...state, detail: { ...around, bill, issues: state.issues }, base: fresh, checked: fresh, draft: state.draft === action.sent ? fresh : state.draft, anchor: null };
    }

    case "absorb": {
      // fresh data that nobody asked for (the page refreshed itself, the tab came back into view)
      const next = action.detail;
      const current = state.detail;
      if (next.bill.id !== current.bill.id || state.busy) return state;
      if (next.bill.version < current.bill.version) return state; // an answer from before our own last save
      const sameRecord = next.bill.version === current.bill.version && next.bill.status === current.bill.status;
      if (!sameRecord) {
        if (time(next.bill.updated_at) < time(current.bill.updated_at)) return state;
        if (isDirty(state)) return state.stale ? state : { ...state, stale: true };
        return start(next);
      }
      // the same saved bill: take what surrounds it (history, duplicates, a fresh link to the document)
      if (state.checked !== state.base) return { ...state, detail: next };
      const issues = next.issues ?? [];
      return { ...state, detail: next, issues, acknowledged: ticksThatStand(state.acknowledged, issues), askAgain: askAgainAfter(state, issues) };
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------

export interface EditorOptions {
  /** What the screen opens with. */
  first: BillDetail;
  /** Set when the server page loads the bill itself: a fresh copy arrives with every router.refresh(). */
  fromServer: BillDetail | null;
  /** Changes every time the server page is drawn again, which is how this screen hears about router.refresh(). */
  stamp: number;
}

/** Why the bill cannot be approved right now: a sentence for the person, and the box (element id) to send them to. */
export interface Blocker {
  text: string;
  target: string;
}

/** A rebuild of the lines that is waiting for the person to say yes, because hand edits would be replaced. */
export type RebuildQuestion = { kind: "mode"; mode: LineMode } | { kind: "supplier"; id: string; name: string };

export interface BillEditor {
  id: string;
  detail: BillDetail;
  draft: BillDraft;
  base: BillDraft;
  issues: Issue[];
  errors: Issue[];
  warnings: Issue[];
  /** The keys of the warnings that are ticked (Issue.key: a tick is for one warning as it was shown). */
  ticked: ReadonlySet<string>;
  /**
   * The keys of the warnings the person is being asked about again: each had a tick that no longer counts, because the
   * warning has changed since it was ticked. The checks panel says so beside each one.
   */
  askedAgain: ReadonlySet<string>;
  /** Keys of the lines the checks were worked out for, in order: Issue.line counts along these. */
  checkedLineKeys: readonly string[];
  /** The draft has changed since the checks were worked out. */
  checksOutOfDate: boolean;
  /** True for a header field or a line that is still exactly as it was when the checks were worked out. */
  fieldUnchanged: (field: DraftField | "supplier_list_id") => boolean;
  lineUnchanged: (key: string) => boolean;
  busy: Busy | null;
  stale: boolean;
  dirty: boolean;
  /** The form is shown and can be edited. */
  canEdit: boolean;
  /** Something that replaces the whole form is running: every box is switched off until it finishes. */
  locked: boolean;
  balance: Balance;
  /** Why the bill cannot be approved right now; null when it can. */
  approveBlocker: Blocker | null;
  hasEarlierLines: boolean;
  /** The supplier shown in the box: the one being applied, else the draft's. */
  supplierId: string | null;
  supplierName: (listId: string | null) => string | null;
  question: RebuildQuestion | null;

  setField: <K extends DraftField>(field: K, value: BillDraft[K]) => void;
  changeLine: (key: string, change: LineChange) => void;
  typeLineGst: (key: string, cents: number | null) => void;
  leaveLineGst: (key: string) => void;
  addLine: () => string;
  removeLine: (key: string) => void;
  /** Ticks or unticks one warning, named by its key (lib/bills/ticks tickKey). */
  tick: (key: string, on: boolean) => void;
  focusIssue: (issue: Issue) => void;

  save: () => Promise<void>;
  approve: (thenNext: boolean) => Promise<void>;
  chooseMode: (mode: LineMode) => void;
  chooseSupplier: (listId: string, known?: ReckonSupplier) => void;
  answerQuestion: (yes: boolean) => Promise<void>;
  putLinesBack: () => void;
  forgetEarlierLines: () => void;
  discard: (reason: string) => Promise<boolean>;
  unapprove: () => Promise<void>;
  restore: () => Promise<void>;
  /**
   * For a bill whose send Reckon never confirmed: looks in Reckon for it now. With `giveUp` (admins only) the app also
   * stops waiting, so unless Reckon turns out to have the bill it is marked as not sent and can be sent again.
   * Answers true when Reckon was asked and the bill is shown as it now stands; false when that failed (already said).
   */
  recheck: (giveUp: boolean) => Promise<boolean>;
  /** Asked for by the person: fetches the bill again and replaces whatever is on screen with it. */
  reload: () => Promise<void>;
  /** Fetches the bill again quietly and takes in what is safe to (the history, a fresh link to the document). Never fails loudly. */
  refresh: () => Promise<void>;
}

const HIDDEN_LONG_ENOUGH_MS = 60_000;

export function useBillEditor({ first, fromServer, stamp }: EditorOptions): BillEditor {
  const [state, dispatch] = useReducer(reducer, first, start);
  const [question, setQuestion] = useState<RebuildQuestion | null>(null);
  /** Suppliers added from this screen, until the lists from Reckon have been fetched again. */
  const [added, setAdded] = useState<Record<string, ReckonSupplier>>({});
  const { refData, settings, supplierById, accountById, classById, taxCodeByName } = useRefData();
  const { toast } = useToast();
  const router = useRouter();
  const id = first.bill.id;
  const taxCodes = refData.taxCodes;

  // the newest state, for the functions below that run long after they were made
  const latest = useRef(state);
  useEffect(() => { latest.current = state; });

  // ----- talking to the server -------------------------------------------------------------------------------------
  const lock = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  /**
   * Runs one action at a time. A job that answers true has sent the person to another screen: everything stays
   * locked until this screen is gone (with a way out, should the move never happen).
   */
  const run = useCallback(async (busy: Busy, job: () => Promise<boolean | void>): Promise<void> => {
    if (lock.current) return;
    lock.current = true;
    dispatch({ type: "busy", busy });
    let leaving = false;
    try {
      leaving = (await job()) === true;
    } finally {
      const release = () => {
        lock.current = false;
        if (mounted.current) dispatch({ type: "busy", busy: null });
      };
      if (leaving) window.setTimeout(release, 8000);
      else release();
    }
  }, []);

  const fail = useCallback((e: unknown, lead?: string) => {
    if (isAbortError(e)) return;
    if (hasApiCode(e, "stale")) {
      dispatch({ type: "stale" });
      toast({ kind: "error", text: "Someone else changed this bill while you were working on it. Reload it before going on." });
      // the message with the Reload button is at the top of the screen; it is drawn a moment after this runs
      window.setTimeout(() => focusById(FIELD_ID.stale), 60);
      return;
    }
    const text = apiErrorMessage(e);
    toast({ kind: "error", text: lead ? `${lead} ${text}` : text });
  }, [toast]);

  const fetchDetail = useCallback((signal?: AbortSignal) => api<BillDetail>(`/api/bills/${id}`, { signal }), [id]);

  /** Fetches the bill again without anyone asking, and takes in whatever is safe to take in. */
  const quiet = useRef<AbortController | null>(null);
  const quietReload = useCallback(async () => {
    quiet.current?.abort();
    const controller = new AbortController();
    quiet.current = controller;
    try {
      const detail = await fetchDetail(controller.signal);
      if (!controller.signal.aborted && mounted.current) dispatch({ type: "absorb", detail });
    } catch {
      // a background refresh: the next one catches up
    }
  }, [fetchDetail]);
  useEffect(() => () => quiet.current?.abort(), []);

  // the server page handed in a fresh copy (after a router.refresh())
  const seenFromServer = useRef(fromServer);
  useEffect(() => {
    if (!fromServer || fromServer === seenFromServer.current) return;
    seenFromServer.current = fromServer;
    dispatch({ type: "absorb", detail: fromServer });
  }, [fromServer]);

  // the server page was drawn again but does not load the bill itself: fetch it here
  const seenStamp = useRef(stamp);
  useEffect(() => {
    if (stamp === seenStamp.current) return;
    seenStamp.current = stamp;
    if (!fromServer) void quietReload();
  }, [stamp, fromServer, quietReload]);

  // back on this tab after a while away: someone else may have dealt with the bill, and the document link has aged
  useEffect(() => {
    let hiddenAt: number | null = null;
    const onVisibility = () => {
      if (document.hidden) hiddenAt = Date.now();
      else if (hiddenAt !== null && Date.now() - hiddenAt > HIDDEN_LONG_ENOUGH_MS) void quietReload();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [quietReload]);

  // a bill that is with Reckon right now: make sure the page frame is watching it
  const status = state.detail.bill.status;
  useEffect(() => {
    if (isInFlight(status)) nudgeInFlightWatcher();
  }, [status]);

  // ----- what follows from the state ---------------------------------------------------------------------------------
  const { detail, draft, base, checked, issues, acknowledged } = state;
  const canEdit = isReviewable(status);
  const dirty = useMemo(() => isDirty(state), [state]);
  const balance = useMemo(() => balanceOf(draft), [draft]);
  const errors = useMemo(() => issues.filter((i) => i.level === "error"), [issues]);
  const warnings = useMemo(() => issues.filter((i) => i.level !== "error"), [issues]);
  const ticked = useMemo<ReadonlySet<string>>(() => new Set(acknowledged), [acknowledged]);
  const askAgain = state.askAgain;
  const askedAgain = useMemo<ReadonlySet<string>>(() => new Set(warningsAskedAgain(warnings, ticked, askAgain).map(tickKey)), [warnings, ticked, askAgain]);
  const checkedLineKeys = useMemo(() => checked.lines.map((l) => l.key), [checked]);
  const checksOutOfDate = useMemo(() => !sameContent(draft, checked), [draft, checked]);
  const checkedLineByKey = useMemo(() => new Map(checked.lines.map((l) => [l.key, l])), [checked]);

  const fieldUnchanged = useCallback((field: DraftField | "supplier_list_id") => {
    const a = draft[field];
    const b = checked[field];
    return typeof a === "string" && typeof b === "string" ? cleanText(a) === cleanText(b) : a === b;
  }, [draft, checked]);
  const draftLineByKey = useMemo(() => new Map(draft.lines.map((l) => [l.key, l])), [draft.lines]);
  const lineUnchanged = useCallback((key: string) => sameLine(draftLineByKey.get(key), checkedLineByKey.get(key)), [draftLineByKey, checkedLineByKey]);

  const supplierName = useCallback((listId: string | null): string | null => {
    if (!listId) return null;
    const known = supplierById.get(listId) ?? added[listId] ?? (detail.supplier && detail.supplier.list_id === listId ? detail.supplier : undefined);
    if (!known) return null;
    return known.is_active ? known.name : `${known.name} (inactive in Reckon)`;
  }, [supplierById, added, detail.supplier]);

  const approveBlocker = useMemo<Blocker | null>(() => {
    const stop = (text: string, target: string): Blocker => ({ text, target });
    if (!canEdit) return stop("This bill is not waiting to be checked.", FIELD_ID.checks);
    if (state.stale) return stop("Reload this bill first: someone else has changed it.", FIELD_ID.stale);
    if (draft.lines.length === 0) return stop("Add at least one line first.", FIELD_ID.addLine);
    const empty = firstLineWithoutAmount(draft.lines);
    if (empty !== null) return stop(`Line ${empty + 1} has no amount. Enter it, or remove the line.`, lineFieldId(draft.lines[empty].key, "amount"));
    if (!draft.supplier_list_id) return stop("Choose the supplier first.", FIELD_ID.supplier);
    const ref = cleanText(draft.ref_number);
    if (!ref) return stop("Enter the Ref No. first.", FIELD_ID.ref);
    if (ref.length > MAX_REF_LENGTH) return stop(`Shorten the Ref No. to ${MAX_REF_LENGTH} characters or fewer first.`, FIELD_ID.ref);
    if (!draft.invoice_date) return stop("Enter the invoice date first.", FIELD_ID.invoiceDate);
    if (draft.total_cents === null) return stop("Enter the total of the document first.", FIELD_ID.total);
    if (balance.total.state === "off") {
      return stop(`The lines add up to ${formatMoney(balance.linesTotal)}, but the document total is ${formatMoney(draft.total_cents)}. Make them agree first.`, FIELD_ID.balance);
    }
    if (balance.gst.state === "off") {
      return stop(`The GST on the lines is ${formatMoney(balance.linesGst)}, but the document shows ${formatMoney(draft.gst_cents)}. Make them agree first.`, FIELD_ID.balance);
    }
    // once something has been changed the old "must fix" list may be out of date: let the server decide
    if (!checksOutOfDate && errors.length > 0) {
      return stop(errors.length === 1 ? "Fix the item under Must fix first." : `Fix the ${errors.length} items under Must fix first.`, FIELD_ID.checks);
    }
    // every warning needs its own tick, for the warning as it now reads
    const unticked = warningsToConfirm(warnings, ticked).length;
    if (unticked > 0) return stop(unticked === 1 ? "Tick the item under Please confirm first." : `Tick the ${unticked} items under Please confirm first.`, FIELD_ID.checks);
    return null;
  }, [canEdit, state.stale, draft, balance, checksOutOfDate, errors, warnings, ticked]);

  // ----- editing -----------------------------------------------------------------------------------------------------
  const follow = useCallback<FollowFigures>(
    (anchor, draft, supplierSettings) => summaryLinesFollowing(anchor, draft, { supplierListId: draft.supplier_list_id, refData, settings, supplierSettings, rules: [] }),
    [refData, settings],
  );
  const setField = useCallback(<K extends DraftField>(field: K, value: BillDraft[K]) => dispatch({ type: "field", field, value, follow }), [follow]);
  const changeLine = useCallback((key: string, change: LineChange) => dispatch({ type: "line", key, change, taxCodes }), [taxCodes]);
  const typeLineGst = useCallback((key: string, cents: number | null) => dispatch({ type: "lineGst", key, cents }), []);
  const leaveLineGst = useCallback((key: string) => dispatch({ type: "lineGstLeft", key, taxCodes }), [taxCodes]);
  const removeLine = useCallback((key: string) => dispatch({ type: "removeLine", key }), []);
  const tick = useCallback((key: string, on: boolean) => dispatch({ type: "tick", key, on }), []);
  const putLinesBack = useCallback(() => dispatch({ type: "putLinesBack" }), []);
  const forgetEarlierLines = useCallback(() => dispatch({ type: "forgetEarlierLines" }), []);

  const addLine = useCallback((): string => {
    const s = latest.current;
    const usual = s.detail.supplier_settings && s.detail.supplier_settings.supplier_list_id === s.draft.supplier_list_id ? s.detail.supplier_settings : null;
    const line = blankLine({
      account_list_id: usual?.default_account_list_id && accountById.get(usual.default_account_list_id)?.is_active ? usual.default_account_list_id : null,
      class_list_id: usual?.default_class_list_id && classById.get(usual.default_class_list_id)?.is_active ? usual.default_class_list_id : null,
      tax_code: usual?.default_tax_code && taxCodeByName.get(usual.default_tax_code)?.is_active ? usual.default_tax_code : null,
    });
    dispatch({ type: "addLine", line });
    return line.key;
  }, [accountById, classById, taxCodeByName]);

  const focusIssue = useCallback((issue: Issue) => {
    const s = latest.current;
    focusById(targetIdFor(issue, s.checked.lines.map((l) => l.key)));
  }, []);

  // ----- saving ------------------------------------------------------------------------------------------------------
  /** Says why the lines cannot be sent as they are, and puts the keyboard on the trouble. Null when they can. */
  const lineTrouble = useCallback((s: State): string | null => {
    const empty = firstLineWithoutAmount(s.draft.lines);
    if (empty === null) return null;
    const key = s.draft.lines[empty].key;
    window.setTimeout(() => focusById(lineFieldId(key, "amount")), 0);
    return `Line ${empty + 1} has no amount. Enter it, or remove the line.`;
  }, []);

  /**
   * Works out any GST box that was emptied and not yet left, exactly as leaving the box does, and answers the state
   * with that done (the same state when there was nothing to work out). Saving from the keyboard does not take the
   * cursor out of the box, and an empty box must never be stored as "no GST" by accident.
   */
  const settle = useCallback((): State => {
    const s = latest.current;
    const draft = withEveryGstSettled(s.draft, taxCodes);
    if (draft === s.draft) return s;
    dispatch({ type: "gstSettled", from: s.draft, draft });
    const next: State = { ...s, draft, linesTouched: true };
    latest.current = next; // what the reducer is about to hold, for anything else that reads it before the next draw
    return next;
  }, [taxCodes]);

  const save = useCallback(async () => {
    if (lock.current) return;
    const s = settle();
    if (!isReviewable(s.detail.bill.status) || s.stale || !isDirty(s)) return;
    const trouble = linesChanged(s.draft, s.base) ? lineTrouble(s) : null;
    if (trouble) {
      toast({ kind: "error", text: trouble });
      return;
    }
    let saved = false;
    await run("save", async () => {
      try {
        const body: SaveBillBody = { version: s.detail.bill.version, patch: headerPatch(s.draft, s.base) };
        if (linesChanged(s.draft, s.base)) body.lines = toNewLines(s.draft.lines);
        const res = await api<SaveBillResponse>(`/api/bills/${id}`, { method: "PUT", body });
        dispatch({ type: "saved", bill: res.bill, issues: res.issues ?? [], sent: s.draft });
        // a bill Reckon did not take (or one a colleague approved a moment ago) goes back to be checked when it is
        // changed: say so, because it will not be sent now until someone approves it. The server says which it was.
        toast(afterSaveWords("Saved.", res.back_to_check_from ?? (wentBackToBeChecked(s.detail.bill.status, res.bill.status) ? "post_failed" : null)));
        saved = true;
      } catch (e) {
        fail(e);
        if (!hasApiCode(e, "stale") && !isAbortError(e)) void quietReload();
      }
    });
    // the history, and which other bills share this Ref No., may have changed with the save
    if (saved) void quietReload();
  }, [id, run, fail, toast, lineTrouble, quietReload, settle]);

  const blocker = useRef(approveBlocker);
  useEffect(() => { blocker.current = approveBlocker; });

  const approve = useCallback(async (thenNext: boolean) => {
    const before = latest.current;
    if (!isReviewable(before.detail.bill.status) || lock.current) return;
    const s = settle();
    if (s !== before) {
      // The keyboard shortcut was pressed inside an emptied GST box. The figure has just been worked out, so whether
      // the bill can be approved has changed too: show the person the figure and let them press again.
      toast({ kind: "info", text: "The GST box that was left empty has been worked out from the line's tax code. Check it, then approve again." });
      return;
    }
    if (blocker.current) {
      // the buttons are switched off while this is set; the keyboard shortcut still lands here, so say why
      toast({ kind: "info", text: blocker.current.text });
      focusById(blocker.current.target);
      return;
    }
    await run(thenNext ? "approve-next" : "approve", async () => {
      const body: ApproveBody = { version: s.detail.bill.version, patch: headerPatch(s.draft, s.base), acknowledged: ticksToSend(s.acknowledged, s.issues) };
      if (linesChanged(s.draft, s.base)) body.lines = toNewLines(s.draft.lines);
      try {
        const res = await api<SaveBillResponse | undefined>(`/api/bills/${id}/approve`, { method: "POST", body });
        if (thenNext) {
          const next = s.detail.next_id;
          if (next) toast({ kind: "ok", text: "Approved. Here is the next one." });
          else toast({ kind: "ok", text: "Approved. Nothing else is waiting to be checked.", href: "/?tab=send", hrefLabel: "Show the bills ready to send" });
          router.push(next ? `/bills/${next}` : "/");
          router.refresh();
          return true;
        }
        if (res && res.bill) dispatch({ type: "moved", bill: res.bill, issues: res.issues ?? [] });
        else dispatch({ type: "loaded", detail: await fetchDetail() });
        toast({ kind: "ok", text: "Approved. It goes to Reckon the next time bills are sent from the inbox." });
        router.refresh();
      } catch (e) {
        if (!hasApiCode(e, "not_approvable")) {
          fail(e);
          // approved or discarded by someone else in the meantime, perhaps: show where the bill really is
          if (!hasApiCode(e, "stale") && !isAbortError(e)) void quietReload();
          return;
        }
        const answer = e.body as Partial<NotApprovableError> | null;
        const refused = Array.isArray(answer?.issues) ? answer.issues : [];
        dispatch({ type: "refused", issues: refused, sent: s.draft });
        // Two things the person would otherwise have to work out for themselves: a tick they gave no longer counts
        // (the warning is not the one they ticked), and a bill Reckon did not take is now back in the list to be checked.
        const tickLapsed = lapsedTickCodes(body.acknowledged, refused).length > 0;
        const backToCheck = !!answer?.bill && wentBackToBeChecked(s.detail.bill.status, answer.bill.status);
        toast({
          kind: "error",
          text: [
            e.message,
            tickLapsed ? "A warning you ticked has changed since you ticked it, so its tick no longer counts: it is shown again under Please confirm, with the reason." : null,
            backToCheck ? "Your changes were saved, and this bill is back in the list to be checked: it is not sent to Reckon until it has been approved." : null,
          ].filter((part): part is string => part !== null).join(" "),
        });
        // The server saves the edits before it checks, so the bill's version has moved on. The next save has to name
        // the new one: take it from the answer when it carries the bill, otherwise ask for the bill again.
        if (answer?.bill && typeof answer.bill.version === "number" && Array.isArray(answer.bill.lines)) {
          dispatch({ type: "afterRefusal", bill: answer.bill, sent: s.draft });
          void quietReload();
        } else {
          try {
            const fresh = await fetchDetail();
            dispatch({ type: "afterRefusal", bill: fresh.bill, detail: fresh, sent: s.draft });
          } catch {
            // not knowing is safe: a save against the old version is refused, and the screen then asks for a reload
          }
        }
        const firstIssue = refused.find((i) => i.level === "error") ?? refused[0];
        const lineKeys = s.draft.lines.map((l) => l.key);
        window.setTimeout(() => {
          if (!firstIssue || !focusById(targetIdFor(firstIssue, lineKeys))) focusById(FIELD_ID.checks);
        }, 60);
      }
    });
  }, [id, run, fail, toast, router, fetchDetail, quietReload, settle]);

  // ----- rebuilding the lines (a different supplier, or the other way of coding) ---------------------------------------
  /**
   * Saves the header first (the server rebuilds from the bill as it is saved, with the supplier it has then), has the
   * lines rebuilt from the reading, then loads the bill again, because a new supplier changes most of what surrounds it.
   */
  const rebuild = useCallback(async (how: { mode: LineMode; supplier?: { id: string; name: string } }) => {
    const s = latest.current;
    if (!isReviewable(s.detail.bill.status) || s.stale) return;
    const supplier = how.supplier ?? null;
    await run(supplier ? "supplier" : "rebuild", async () => {
      if (supplier) dispatch({ type: "choosing", id: supplier.id });
      const shown: EarlierLines = { lines: s.draft.lines, line_mode: s.draft.line_mode };
      let version = s.detail.bill.version;
      let headerSaved: SaveBillResponse | null = null;
      let rebuilt: SaveBillResponse | undefined;
      try {
        const patch = headerPatch(s.draft, s.base);
        delete patch.line_mode; // the rebuild sets it
        if (supplier) patch.supplier_list_id = supplier.id;
        if (Object.keys(patch).length > 0) {
          headerSaved = await api<SaveBillResponse>(`/api/bills/${id}`, { method: "PUT", body: { version, patch } satisfies SaveBillBody });
          version = headerSaved.bill.version;
        }
        rebuilt = await api<SaveBillResponse | undefined>(`/api/bills/${id}/rederive`, { method: "POST", body: { version, line_mode: how.mode } satisfies RederiveBody });
      } catch (e) {
        if (!headerSaved) {
          fail(e);
        } else {
          // the header went in but the lines were not rebuilt: show that, and keep the lines that were on screen
          dispatch({ type: "saved", bill: headerSaved.bill, issues: headerSaved.issues ?? [], sent: s.draft, keepLines: true });
          const nothingToRebuildFrom = hasApiCode(e, "no_reading") || hasApiCode(e, "nothing_to_derive");
          if (supplier && nothingToRebuildFrom) {
            // a bill with no reading behind it (entered by hand) has nothing to rebuild from: that is not a failure
            toast(afterSaveWords(`Supplier set to ${supplier.name}. The lines were left as they are.`, headerSaved.back_to_check_from));
          } else {
            // (those saved changes also sent a bill that was approved, or that Reckon did not take, back to be checked)
            const back = headerSaved.back_to_check_from ? " This bill is back in the list to be checked, and has to be approved again before it is sent to Reckon." : "";
            fail(e, `${supplier ? `The supplier was set to ${supplier.name}, but the lines could not be rebuilt for it.` : "Your other changes were saved, but the lines could not be rebuilt."}${back}`);
          }
          void quietReload();
        }
        if (supplier) dispatch({ type: "choosing", id: null });
        return;
      }
      const changed = supplier
        ? `Supplier set to ${supplier.name}. The lines now follow its usual coding.`
        : how.mode === "lines" ? "The bill now has every line from the document." : "The bill is now coded as one line.";
      // a rebuild is a saved change like any other: a bill that was approved, or that Reckon did not take, is back in the list to be checked
      const said = (now: BillStatus) =>
        afterSaveWords(changed, headerSaved?.back_to_check_from ?? rebuilt?.back_to_check_from ?? (wentBackToBeChecked(s.detail.bill.status, now) ? "post_failed" : null));
      try {
        const fresh = await fetchDetail();
        dispatch({ type: "loaded", detail: fresh, earlier: sameLines(draftFromBill(fresh.bill).lines, shown.lines) ? null : shown });
        toast(said(fresh.bill.status));
      } catch (e) {
        if (rebuilt && rebuilt.bill) {
          // the rebuilt bill came back with the answer; what surrounds it catches up with the next refresh
          dispatch({ type: "loaded", detail: { ...s.detail, bill: rebuilt.bill, issues: rebuilt.issues ?? [] }, earlier: shown });
          toast(said(rebuilt.bill.status));
          void quietReload();
        } else {
          // rebuilt on the server, but it cannot be shown: nothing more may be sent until the bill is reloaded
          dispatch({ type: "stale" });
          if (!isAbortError(e)) toast({ kind: "error", text: "The lines were rebuilt, but the screen could not be brought up to date. Reload this bill." });
        }
      }
      if (supplier) dispatch({ type: "choosing", id: null });
    });
  }, [id, run, fail, toast, fetchDetail, quietReload]);

  const handEdited = (s: State) => s.linesTouched || linesChanged(s.draft, s.base);

  const chooseMode = useCallback((mode: LineMode) => {
    const s = latest.current;
    if (lock.current || s.stale || mode === s.draft.line_mode) return;
    if (handEdited(s)) setQuestion({ kind: "mode", mode });
    else void rebuild({ mode });
  }, [rebuild]);

  const chooseSupplier = useCallback((listId: string, known?: ReckonSupplier) => {
    const s = latest.current;
    if (known) setAdded((all) => ({ ...all, [known.list_id]: known }));
    if (lock.current || s.stale || listId === s.draft.supplier_list_id) return;
    const name = known?.name ?? supplierById.get(listId)?.name ?? "the supplier you chose";
    if (handEdited(s)) setQuestion({ kind: "supplier", id: listId, name });
    else void rebuild({ mode: s.draft.line_mode, supplier: { id: listId, name } });
  }, [rebuild, supplierById]);

  const answerQuestion = useCallback(async (yes: boolean) => {
    const asked = question;
    setQuestion(null);
    if (!yes || !asked) return;
    if (asked.kind === "mode") await rebuild({ mode: asked.mode });
    else await rebuild({ mode: latest.current.draft.line_mode, supplier: { id: asked.id, name: asked.name } });
  }, [question, rebuild]);

  // ----- the other things that can happen to a bill --------------------------------------------------------------------
  const discard = useCallback(async (reason: string): Promise<boolean> => {
    const s = latest.current;
    let done = false;
    await run("discard", async () => {
      try {
        await api<SaveBillResponse | undefined>(`/api/bills/${id}/discard`, { method: "POST", body: { reason } });
        done = true;
        toast({ kind: "ok", text: "Discarded. It can be restored from the Discarded tab.", href: `/bills/${id}`, hrefLabel: "Open it again" });
        const next = s.detail.next_id;
        router.push(next ? `/bills/${next}` : "/");
        router.refresh();
        return true;
      } catch (e) {
        fail(e);
      }
    });
    return done;
  }, [id, run, fail, toast, router]);

  /** Unapprove and restore: one call, and the bill comes back in its new status. */
  const move = useCallback(async (busy: "unapprove" | "restore", path: string, done: string) => {
    await run(busy, async () => {
      try {
        const res = await api<SaveBillResponse | undefined>(`/api/bills/${id}/${path}`, { method: "POST" });
        if (res && res.bill) dispatch({ type: "moved", bill: res.bill, issues: res.issues ?? [] });
        else dispatch({ type: "loaded", detail: await fetchDetail() });
        toast({ kind: "ok", text: done });
        router.refresh();
      } catch (e) {
        fail(e);
        void quietReload();
      }
    });
  }, [id, run, fail, toast, router, fetchDetail, quietReload]);

  const unapprove = useCallback(() => move("unapprove", "unapprove", "Back to checking. Change what you need to, then approve it again."), [move]);
  const restore = useCallback(() => move("restore", "restore", "Restored. It is waiting to be checked again."), [move]);

  const recheck = useCallback(async (giveUp: boolean): Promise<boolean> => {
    let done = false;
    await run(giveUp ? "give-up" : "recheck", async () => {
      try {
        const body: RecheckBody = giveUp ? { give_up: true } : {};
        const res = await api<RecheckResponse | undefined>(`/api/bills/${id}/recheck`, { method: "POST", body });
        let now: BillStatus;
        if (res && res.bill) {
          dispatch({ type: "moved", bill: res.bill, issues: res.issues ?? [] });
          now = res.bill.status;
        } else {
          const fresh = await fetchDetail();
          dispatch({ type: "loaded", detail: fresh });
          now = fresh.bill.status;
        }
        done = true;
        toast(afterRecheck(now, giveUp));
        router.refresh(); // the history, and the counts in the page frame
      } catch (e) {
        fail(e);
        // settled by someone else, or by the app itself, in the meantime perhaps: show where the bill really is
        void quietReload();
      }
    });
    return done;
  }, [id, run, fail, toast, router, fetchDetail, quietReload]);

  const reload = useCallback(async () => {
    await run("reload", async () => {
      try {
        dispatch({ type: "loaded", detail: await fetchDetail() });
      } catch (e) {
        fail(e);
      }
    });
  }, [run, fail, fetchDetail]);

  const locked = state.busy !== null && state.busy !== "save";

  return {
    id, detail, draft, base, issues, errors, warnings, ticked, askedAgain, checkedLineKeys, checksOutOfDate, fieldUnchanged, lineUnchanged,
    busy: state.busy, stale: state.stale, dirty, canEdit, locked, balance, approveBlocker,
    hasEarlierLines: state.earlier !== null,
    supplierId: state.choosing ?? draft.supplier_list_id,
    supplierName, question,
    setField, changeLine, typeLineGst, leaveLineGst, addLine, removeLine, tick, focusIssue,
    save, approve, chooseMode, chooseSupplier, answerQuestion, putLinesBack, forgetEarlierLines, discard, unapprove, restore, recheck, reload,
    refresh: quietReload,
  };
}
