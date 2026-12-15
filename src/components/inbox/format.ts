/**
 * Small wording helpers for the inbox. Everything here gives the same answer on the server and in the browser (no
 * locale-dependent text), so a list drawn on the server matches the one the browser draws over it.
 */
import { needsAdmin, reckonCheckNote } from "@/lib/bills/inReckon";
import { formatAuDate, melbourneToday } from "@/lib/dates";
import { formatMoney } from "@/lib/money";
import { BILL_STATUS } from "@/lib/status";
import type { BillListItem } from "@/lib/types";
import type { InboxBill, InboxTabId } from "./tabs";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

interface MelbourneParts { year: number; month: number; day: number; hour: number; minute: number }

function melbourneParts(iso: string | null | undefined): MelbourneParts | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  try {
    const parts = new Intl.DateTimeFormat("en-AU", {
      timeZone: "Australia/Melbourne", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", hourCycle: "h23",
    }).formatToParts(d);
    const n = (type: string) => Number(parts.find((p) => p.type === type)?.value);
    const out = { year: n("year"), month: n("month"), day: n("day"), hour: n("hour") % 24, minute: n("minute") };
    return Object.values(out).some((v) => Number.isNaN(v)) ? null : out;
  } catch {
    return null;
  }
}

function clock(p: MelbourneParts): string {
  const h = p.hour % 12 === 0 ? 12 : p.hour % 12;
  return `${h}:${String(p.minute).padStart(2, "0")} ${p.hour < 12 ? "am" : "pm"}`;
}

/** A timestamp as people say it, in Melbourne time: "3 Dec 2026, 2:15 pm". Nothing usable gives "". */
export function formatWhen(iso: string | null | undefined): string {
  const p = melbourneParts(iso);
  return p ? `${p.day} ${MONTHS[p.month - 1]} ${p.year}, ${clock(p)}` : "";
}

/** Just the time of a timestamp, in Melbourne time: "2:15 pm". */
export function formatClock(iso: string | null | undefined): string {
  const p = melbourneParts(iso);
  return p ? clock(p) : "";
}

/** The Melbourne calendar date of a timestamp: "3 Dec 2026". */
export function formatDay(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  try {
    return formatAuDate(melbourneToday(d));
  } catch {
    return "";
  }
}

/** "1 bill", "3 bills". */
export function count(n: number, one: string, many: string = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * The note above the bills that are with Reckon (Sending and problems). Usually there is nothing to do: the app keeps
 * asking Reckon. But a bill Reckon keeps refusing to look up waits until an admin settles it, and the note says so
 * rather than "nothing you need to do".
 */
export function withReckonNote(bills: ReadonlyArray<Pick<BillListItem, "status" | "post_error">>): { text: string; adminNeeded: number } {
  const unconfirmed = bills.filter((b) => b.status === "post_unknown");
  const adminNeeded = unconfirmed.filter(needsAdmin).length;
  if (adminNeeded > 0) {
    const one = adminNeeded === 1;
    return {
      adminNeeded,
      text: `The app is checking with Reckon and will not send anything twice. This page updates by itself, but ${one ? "1 bill needs" : `${adminNeeded} bills need`} an admin: Reckon keeps answering with an error when asked about ${one ? "it" : "them"}, so the app cannot settle ${one ? "it" : "them"} by itself. An admin should open ${one ? "it" : "each one"} and use Mark as not sent.`,
    };
  }
  return {
    adminNeeded,
    text: `The app is checking with Reckon and will not send anything twice. This page updates by itself; there is nothing you need to do.${unconfirmed.length > 0 ? " If a bill has been Checking with Reckon for a while, Check with Reckon again asks straight away." : ""}`,
  };
}

/** Where a bill is opened to be checked or fixed. */
export function billHref(id: string): string {
  return `/bills/${encodeURIComponent(id)}`;
}

type Named = Pick<BillListItem, "supplier_name" | "supplier_name_printed">;

/** The supplier to show for a bill: the Reckon name once matched, else the name printed on the document. */
export function supplierLabel(bill: Named): string {
  return bill.supplier_name?.trim() || bill.supplier_name_printed?.trim() || "No supplier name";
}

/** The Ref No. that goes to Reckon, or the printed invoice number while there is none yet. */
export function billRef(bill: Pick<BillListItem, "ref_number" | "invoice_number">): string | null {
  return bill.ref_number?.trim() || bill.invoice_number?.trim() || null;
}

export interface BillNote { text: string; tone: "danger" | "quiet" }

/**
 * The line under a bill's status: why it was not sent, when it went to Reckon, why it was discarded. A bill that is
 * in Reckon but still needs checking there says what to check, wherever it is listed (the row also carries the
 * "Check in Reckon" tag: see BillsTable).
 */
export function billNote(tabId: InboxTabId, bill: InboxBill): BillNote | null {
  const toCheck = reckonCheckNote(bill);
  if (tabId === "problems") {
    const reason = bill.post_error?.trim();
    if (bill.status === "post_failed") return { text: reason || BILL_STATUS.post_failed.explanation, tone: "danger" };
    if (toCheck) return { text: toCheck, tone: "danger" };
    return reason ? { text: reason, tone: "quiet" } : null;
  }
  if (tabId === "done") {
    const day = formatDay(bill.posted_at);
    if (toCheck) return { text: `${day ? `Sent ${day}. ` : ""}${toCheck}`, tone: "danger" };
    return day ? { text: `Sent ${day}`, tone: "quiet" } : null;
  }
  if (tabId === "discarded") {
    const reason = bill.discard_reason?.trim();
    return reason ? { text: reason, tone: "quiet" } : null;
  }
  return null;
}

/** What the Ready to send tab says when nothing is ticked: "The bill is not ticked.", "None of the 3 bills are ticked." */
export function noneTickedWords(n: number): string {
  return n === 1 ? "The bill is not ticked." : `None of the ${count(n, "bill")} are ticked.`;
}

type Totalled = Pick<BillListItem, "doc_type" | "total_cents">;

/**
 * What a set of bills adds up to, in words: "5 bills totalling $12,345.67", "1 bill for $120.00", or
 * "4 bills totalling $1,200.00 and 1 credit note for $50.00". Credit notes are counted apart, because they take away
 * from what is owed.
 */
export function describeBatch(bills: readonly Totalled[]): string {
  const sum = (xs: readonly Totalled[]) => xs.reduce((t, b) => t + (b.total_cents ?? 0), 0);
  const part = (xs: readonly Totalled[], one: string, many: string) =>
    xs.length === 0 ? null : `${count(xs.length, one, many)} ${xs.length === 1 ? "for" : "totalling"} ${formatMoney(sum(xs))}`;
  const invoices = bills.filter((b) => b.doc_type !== "credit");
  const credits = bills.filter((b) => b.doc_type === "credit");
  return [part(invoices, "bill", "bills"), part(credits, "credit note", "credit notes")].filter(Boolean).join(" and ");
}
