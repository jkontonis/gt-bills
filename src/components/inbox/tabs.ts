/**
 * The inbox's tabs: which bills each one lists, and the few numbers the page and the screen share. Safe to import in
 * the server page and in the browser.
 *
 * The words for each status still come from lib/status.ts. The inbox splits that file's "To send" group in two, so
 * that what is ready to go and what needs attention each have their own tab and their own count:
 *
 *   check       To check                needs_review
 *   send        Ready to send           approved
 *   problems    Sending and problems    post_failed, post_unknown, posting, and bills that are in Reckon (posted) but
 *                                       still need checking there: see inboxTabCount and Repo.listPostedToCheck
 *   done        In Reckon               posted
 *   discarded   Discarded               discarded
 *
 * "check", "send", "done" and "discarded" are the same values lib/status.ts uses for ?tab=, so a link built with
 * tabForStatus() still opens a real tab here.
 */
import { BILL_STATUS } from "@/lib/status";
import type { BillListItem, BillStatus, DocumentStatus } from "@/lib/types";

export type InboxTabId = "check" | "send" | "problems" | "done" | "discarded";

export interface InboxTab {
  id: InboxTabId;
  label: string;
  /** The statuses listed under the tab, what needs a person first. */
  statuses: BillStatus[];
  /** Whether the tab has a search box (the two tabs that only ever grow). */
  searchable: boolean;
}

export const INBOX_TABS: readonly InboxTab[] = [
  { id: "check", label: BILL_STATUS.needs_review.label, statuses: ["needs_review"], searchable: false },
  { id: "send", label: BILL_STATUS.approved.label, statuses: ["approved"], searchable: false },
  { id: "problems", label: "Sending and problems", statuses: ["post_failed", "post_unknown", "posting"], searchable: false },
  { id: "done", label: BILL_STATUS.posted.label, statuses: ["posted"], searchable: true },
  { id: "discarded", label: BILL_STATUS.discarded.label, statuses: ["discarded"], searchable: true },
];

export const DEFAULT_INBOX_TAB: InboxTabId = "check";

/** The tab for a `?tab=` value from the address bar; anything unknown is the default tab. */
export function inboxTab(id: string | null | undefined): InboxTab {
  return INBOX_TABS.find((t) => t.id === id) ?? INBOX_TABS[0];
}

/** Adds up the per-status counts for one tab. */
export function countForInboxTab(counts: Partial<Record<BillStatus, number>> | null | undefined, tab: InboxTab): number {
  if (!counts) return 0;
  return tab.statuses.reduce((sum, s) => sum + (counts[s] ?? 0), 0);
}

/**
 * The number on a tab. "Sending and problems" also counts the bills that are in Reckon but still need checking there
 * (lib/bills/inReckon): they are "posted", so the counts by status alone would never show them.
 */
export function inboxTabCount(counts: Partial<Record<BillStatus, number>> | null | undefined, tab: InboxTab, toCheckInReckon = 0): number {
  const extra = tab.id === "problems" && Number.isFinite(toCheckInReckon) ? Math.max(0, Math.trunc(toCheckInReckon)) : 0;
  return countForInboxTab(counts, tab) + extra;
}

/** True when a tab holds something a person has to act on: a bill that was not sent, or one in Reckon that needs checking there. */
export function inboxTabNeedsAttention(counts: Partial<Record<BillStatus, number>> | null | undefined, tab: InboxTab, toCheckInReckon = 0): boolean {
  return tab.id === "problems" && ((counts?.post_failed ?? 0) > 0 || toCheckInReckon > 0);
}

/** The address of a tab, with a search when there is one. The default tab has the clean address. */
export function inboxTabHref(id: InboxTabId, search = ""): string {
  const q = new URLSearchParams();
  if (id !== DEFAULT_INBOX_TAB) q.set("tab", id);
  if (search) q.set("q", search);
  const s = q.toString();
  return s ? `/?${s}` : "/";
}

/**
 * What the inbox needs to list a bill. The page sends only these fields to the browser: a full bill row also carries
 * the AI's whole reading of the document and the printed bank details, which a list has no use for.
 */
export type InboxBill = Pick<
  BillListItem,
  | "id" | "doc_type" | "status"
  | "supplier_list_id" | "supplier_name" | "supplier_name_printed"
  | "invoice_number" | "ref_number" | "invoice_date" | "total_cents" | "reckon_total_cents"
  | "posted_at" | "post_error" | "discard_reason" | "created_at" | "updated_at"
>;

export function toInboxBill(b: BillListItem): InboxBill {
  return {
    id: b.id, doc_type: b.doc_type, status: b.status,
    supplier_list_id: b.supplier_list_id, supplier_name: b.supplier_name, supplier_name_printed: b.supplier_name_printed,
    invoice_number: b.invoice_number, ref_number: b.ref_number, invoice_date: b.invoice_date, total_cents: b.total_cents,
    reckon_total_cents: b.reckon_total_cents,
    posted_at: b.posted_at, post_error: b.post_error, discard_reason: b.discard_reason, created_at: b.created_at, updated_at: b.updated_at,
  };
}

/** The most bills listed under one tab. The newest are shown; the search box finds older ones. */
export const BILL_LIST_LIMIT = 200;

/** The longest search the page will pass on. */
export const SEARCH_MAX_LENGTH = 80;

/** Documents that have not become bills, in the order the "Files that need attention" list shows them. */
export const ATTENTION_DOCUMENT_STATUSES: DocumentStatus[] = ["failed", "uploaded", "reading", "no_bill"];

/** The most files listed under "Files that need attention". */
export const ATTENTION_LIST_LIMIT = 100;

const time = (iso: string | null | undefined): number => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isNaN(t) ? 0 : t;
};

/**
 * Puts one tab's bills in the order the tab shows them. The data layer hands them over newest first (by when they
 * were added), which is what "To check" and "Ready to send" want.
 *   problems:   what a person has to deal with first (Not sent), then what Reckon is still working on
 *   done:       most recently sent first
 *   discarded:  most recently discarded first
 */
export function orderBills(tabId: InboxTabId, bills: InboxBill[]): InboxBill[] {
  if (tabId === "problems") {
    const rank: Partial<Record<BillStatus, number>> = { post_failed: 0, post_unknown: 1, posting: 2 };
    return [...bills].sort((a, b) => (rank[a.status] ?? 9) - (rank[b.status] ?? 9) || time(b.updated_at) - time(a.updated_at));
  }
  if (tabId === "done") return [...bills].sort((a, b) => time(b.posted_at ?? b.created_at) - time(a.posted_at ?? a.created_at));
  if (tabId === "discarded") return [...bills].sort((a, b) => time(b.updated_at) - time(a.updated_at));
  return bills;
}
