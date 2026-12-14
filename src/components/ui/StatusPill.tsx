import { BILL_STATUS, DOCUMENT_STATUS } from "@/lib/status";
import type { BillStatus, DocumentStatus } from "@/lib/types";

/**
 * Where a bill is up to, as the glowing dot and a word ("To check", "Ready to send", "In Reckon" ...). Hovering shows
 * the one-sentence explanation. Works in server and client components.
 *
 *   <StatusPill status={bill.status} />
 *   <StatusPill status={bill.status} explanation="..." />   other hover text, for a bill its status alone does not describe
 *   <DocumentStatusPill status={document.status} />     the same for an original file ("Reading", "Not an invoice" ...)
 *
 * The words and colours come from lib/status.ts and the "Bills" section of app/globals.css.
 */
export default function StatusPill({ status, className = "", explanation }: { status: BillStatus; className?: string; explanation?: string }) {
  const info = BILL_STATUS[status];
  if (!info) return null;
  return <span className={`pill ${info.pill} ${className}`} title={explanation || info.explanation}>{info.label}</span>;
}

export function DocumentStatusPill({ status, className = "" }: { status: DocumentStatus; className?: string }) {
  const info = DOCUMENT_STATUS[status];
  if (!info) return null;
  return <span className={`pill ${info.pill} ${className}`} title={info.explanation}>{info.label}</span>;
}
