import type { LucideIcon } from "lucide-react";

/**
 * What a list, table or panel shows when there is nothing in it: an icon, a short title, a sentence saying why and
 * what to do next, and (when there is an obvious next step) a button or link. Works in server and client components.
 *
 *   <EmptyState icon={Inbox} title="Nothing to check" body="Drop invoices anywhere on this page, or press Add invoices."
 *               action={<button className="btn btn-primary" onClick={pick}>Add invoices</button>} />
 *
 * Put it inside a `card` (it has no border of its own). `compact` suits a small panel or a table cell.
 */
export default function EmptyState({ icon: Icon, title, body, action, compact, className = "" }: {
  icon?: LucideIcon;
  title: string;
  body?: React.ReactNode;
  action?: React.ReactNode;
  compact?: boolean;
  className?: string;
}) {
  return (
    <div className={`flex flex-col items-center justify-center text-center ${compact ? "gap-1.5 px-4 py-6" : "gap-2 px-6 py-12 min-h-56"} ${className}`}>
      {Icon && <Icon size={compact ? 22 : 30} className="text-muted opacity-60 mb-1" aria-hidden="true" />}
      <div className={`font-semibold text-ink ${compact ? "text-sm" : "text-base"}`}>{title}</div>
      {body && <div className="text-sm text-muted max-w-[46ch] leading-relaxed">{body}</div>}
      {action && <div className="mt-3 flex flex-wrap items-center justify-center gap-2">{action}</div>}
    </div>
  );
}
