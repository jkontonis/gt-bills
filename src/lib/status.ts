/**
 * The words, colours and grouping for where a bill (and its original document) is up to. Every screen takes its
 * status wording from here, so a status never reads two different ways. Safe to import on the server and in the browser.
 *
 * How to use it:
 *
 *   import { BILL_STATUS, BILL_TABS, tabForStatus, countForTab, isEditable } from "@/lib/status";
 *
 *   BILL_STATUS[bill.status].label         // "To check"
 *   BILL_STATUS[bill.status].explanation   // one sentence for a tooltip or a help line
 *   BILL_STATUS[bill.status].pill          // class for <span className={`pill ${...}`}>; or use <StatusPill status> (components/ui/StatusPill)
 *   BILL_TABS                              // the inbox tabs, in order, each with the statuses it shows
 *   countForTab(counts, "send")            // adds up BillsResponse.counts for one tab
 *
 * The pill colours live in the "Bills" section at the end of app/globals.css.
 */

import type { BillStatus, DocumentStatus } from "@/lib/types";

export type BillTabId = "check" | "send" | "done" | "discarded";

export interface StatusInfo<Tab> {
  /** The word shown to staff. */
  label: string;
  /** One plain sentence saying what it means and what happens next. */
  explanation: string;
  /** Class to put beside `pill`: <span className={`pill ${pill}`}>. */
  pill: string;
  /** Which inbox tab lists it. */
  tab: Tab;
}

export const BILL_STATUS: Record<BillStatus, StatusInfo<BillTabId>> = {
  needs_review: {
    label: "To check",
    explanation: "Read from the document and waiting for a person to check it against the original.",
    pill: "pill-to-check",
    tab: "check",
  },
  approved: {
    label: "Ready to send",
    explanation: "Checked and approved. It goes into Reckon the next time bills are sent.",
    pill: "pill-ready",
    tab: "send",
  },
  posting: {
    label: "Sending",
    explanation: "On its way to Reckon now. This can take a few minutes; the page updates by itself.",
    pill: "pill-sending",
    tab: "send",
  },
  posted: {
    label: "In Reckon",
    explanation: "Created in Reckon as a Bill. Nothing more to do here.",
    pill: "pill-in-reckon",
    tab: "done",
  },
  post_failed: {
    label: "Not sent",
    explanation: "Reckon did not create this bill. Read the reason, fix it, then send it again.",
    pill: "pill-not-sent",
    tab: "send",
  },
  post_unknown: {
    label: "Checking with Reckon",
    explanation: "It was sent but Reckon has not confirmed it yet. The app is checking Reckon and will not send it twice.",
    pill: "pill-checking",
    tab: "send",
  },
  discarded: {
    label: "Discarded",
    explanation: "Thrown out by a person. It will not go to Reckon unless it is restored.",
    pill: "pill-discarded",
    tab: "discarded",
  },
};

/** Every bill status in the order a bill normally moves through them. */
export const BILL_STATUS_ORDER: BillStatus[] = ["needs_review", "approved", "posting", "post_unknown", "post_failed", "posted", "discarded"];

export interface BillTab {
  id: BillTabId;
  label: string;
  /** One line under the tab strip, or for an empty list. */
  explanation: string;
  /** The statuses listed under this tab, in the order to show them (what needs attention first). */
  statuses: BillStatus[];
}

/** The inbox tabs, in order. "check" is the default tab. */
export const BILL_TABS: BillTab[] = [
  { id: "check", label: "To check", explanation: "Bills read from documents, waiting for a person to check them.", statuses: ["needs_review"] },
  { id: "send", label: "To send", explanation: "Bills that have been checked and are ready for, or on their way to, Reckon.", statuses: ["post_failed", "post_unknown", "posting", "approved"] },
  { id: "done", label: "In Reckon", explanation: "Bills that have been created in Reckon.", statuses: ["posted"] },
  { id: "discarded", label: "Discarded", explanation: "Bills that were thrown out. They can be restored.", statuses: ["discarded"] },
];

export const DEFAULT_BILL_TAB: BillTabId = "check";

export function isBillTabId(v: string | null | undefined): v is BillTabId {
  return v === "check" || v === "send" || v === "done" || v === "discarded";
}

/** The tab for a `?tab=` value from the address bar; anything unknown falls back to the default tab. */
export function billTab(id: string | null | undefined): BillTab {
  const wanted = isBillTabId(id) ? id : DEFAULT_BILL_TAB;
  return BILL_TABS.find((t) => t.id === wanted) ?? BILL_TABS[0];
}

export function tabForStatus(status: BillStatus): BillTabId {
  return BILL_STATUS[status].tab;
}

/** Adds up the per-status counts (BillsResponse.counts, Repo.countBillsByStatus) for one tab. */
export function countForTab(counts: Partial<Record<BillStatus, number>> | null | undefined, tab: BillTabId): number {
  if (!counts) return 0;
  const t = BILL_TABS.find((x) => x.id === tab);
  return t ? t.statuses.reduce((sum, s) => sum + (counts[s] ?? 0), 0) : 0;
}

/** With Reckon right now: the app keeps asking Reckon about these until they settle (see InFlightWatcher). */
export const IN_FLIGHT_STATUSES: BillStatus[] = ["posting", "post_unknown"];

/** The statuses in which a person may still change a bill's details and lines (the server refuses a save in any other). */
export const EDITABLE_STATUSES: BillStatus[] = ["needs_review", "approved", "post_failed"];

export function isInFlight(status: BillStatus): boolean {
  return IN_FLIGHT_STATUSES.includes(status);
}

export function isEditable(status: BillStatus): boolean {
  return EDITABLE_STATUSES.includes(status);
}

/**
 * What to tell the person once Reckon has been asked about an unconfirmed send (POST /api/bills/[id]/recheck), from
 * where the bill now stands. `giveUp` is the admin's "Mark as not sent". The review screen and the inbox both say
 * it in these words.
 */
export function afterRecheck(status: BillStatus, giveUp = false): { kind: "ok" | "info"; text: string } {
  switch (status) {
    case "posted":
      return { kind: "ok", text: "Reckon has this bill, so it is now marked In Reckon. Nothing was sent again." };
    case "post_failed":
      // still approved as it stands, so it goes straight back with Send again: no need to approve it again
      return giveUp
        ? { kind: "ok", text: "Marked as not sent. It is safe to send it again from Sending and problems." }
        : { kind: "info", text: "Reckon does not have this bill, so it is marked as not sent. It is safe to send it again from Sending and problems." };
    case "post_unknown":
    case "posting":
      return giveUp
        ? { kind: "info", text: "This bill is still with Reckon, so it was not marked as not sent. Try again in a few minutes." }
        : { kind: "info", text: "Reckon does not show this bill yet. It may still be working on it, so the app keeps checking and will not send it twice." };
    default:
      return { kind: "info", text: "This bill has moved on since this page was opened. It is shown as it stands now." };
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Documents (the original files)
// ---------------------------------------------------------------------------------------------------------------------

export const DOCUMENT_STATUS: Record<DocumentStatus, Omit<StatusInfo<never>, "tab">> = {
  uploaded: {
    label: "Waiting to be read",
    explanation: "The file is stored and has not been read yet.",
    pill: "pill-doc-uploaded",
  },
  reading: {
    label: "Reading",
    explanation: "The file is being read now. This usually takes under a minute.",
    pill: "pill-doc-reading",
  },
  read: {
    label: "Read",
    explanation: "The file has been read and its bills are in the inbox.",
    pill: "pill-doc-read",
  },
  no_bill: {
    label: "Not an invoice",
    explanation: "The file was read, but it is not an invoice or a credit note, so no bill was made from it.",
    pill: "pill-doc-no-bill",
  },
  failed: {
    label: "Could not be read",
    explanation: "The file could not be read. Try reading it again, or remove it and add a clearer copy.",
    pill: "pill-doc-failed",
  },
};

/**
 * While a file is being read, the app keeps a note of when it first saw the read in the document's `error` field: the
 * row has nowhere else for it, and the tick needs it to tell a read that is stuck from one that has just begun. The
 * note is for the app. It is never a reason to show staff, whatever status the document is in when a screen sees it.
 *
 *   readingNote(now)            the note to store
 *   readingSince(doc.error)     the time in a stored note, or null when the text is anything else
 *   documentProblem(doc)        what to tell staff about a file that could not be read; null when it has not failed
 */
const READING_NOTE = /^Reading in progress since (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z)\.$/;

export function readingNote(since: Date): string {
  return `Reading in progress since ${since.toISOString()}.`;
}

export function readingSince(error: string | null | undefined): string | null {
  return READING_NOTE.exec((error ?? "").trim())?.[1] ?? null;
}

/**
 * Why a file could not be read, in words for staff: the reason recorded when the read failed, or the standing
 * explanation when none was recorded (or only the app's own reading note is there). Null unless the file has failed.
 * Every screen that says why a file failed takes it from here, so the reading note can never be shown as a reason.
 */
export function documentProblem(doc: { status: DocumentStatus; error?: string | null } | null | undefined): string | null {
  if (!doc || doc.status !== "failed") return null;
  const reason = doc.error?.trim();
  return reason && readingSince(reason) === null ? reason : DOCUMENT_STATUS.failed.explanation;
}

/** Documents the app is working on right now. */
export const DOCUMENT_IN_FLIGHT_STATUSES: DocumentStatus[] = ["reading"];
