import { AlertTriangle, CheckCircle2, Info, OctagonX, X, type LucideIcon } from "lucide-react";

export type BannerKind = "info" | "warn" | "danger" | "ok";

const ICON: Record<BannerKind, LucideIcon> = { info: Info, warn: AlertTriangle, danger: OctagonX, ok: CheckCircle2 };

/**
 * A strip across the top of a page or a panel for a message that should stay in view (a toast is for something that
 * just happened; a banner is for something that is still true). Works in server and client components, except that
 * `onDismiss` needs a client component.
 *
 *   <Banner kind="warn" title="Reckon is not connected" action={<Link className="btn btn-sm" href="/settings">Open Settings</Link>}>
 *     Bills can be checked, but they cannot be sent until an admin connects Reckon.
 *   </Banner>
 *
 * - `kind`: "info" (blue, for your information), "warn" (amber, check this first), "danger" (red, something is
 *   wrong or blocked), "ok" (green, done).
 * - `title` is the bold first line; the children are the sentence under it. Either can be left out.
 * - `action` sits on the right (under the words on a phone): a small button or link.
 * - `onDismiss` adds a close button.
 *
 * The colours come from the "Bills" section of app/globals.css (.banner).
 */
export default function Banner({ kind = "info", title, children, action, onDismiss, icon, className = "" }: {
  kind?: BannerKind;
  title?: React.ReactNode;
  children?: React.ReactNode;
  action?: React.ReactNode;
  onDismiss?: () => void;
  icon?: LucideIcon;
  className?: string;
}) {
  const Icon = icon ?? ICON[kind];
  return (
    <div className={`banner banner-${kind} ${className}`} role={kind === "danger" || kind === "warn" ? "alert" : "status"}>
      <Icon size={18} aria-hidden="true" />
      <div className="min-w-0 flex-1 flex flex-col sm:flex-row sm:items-center gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1">
          {title && <div className="banner-title">{title}</div>}
          {children && <div className="banner-body">{children}</div>}
        </div>
        {action && <div className="flex flex-wrap items-center gap-2 shrink-0">{action}</div>}
      </div>
      {onDismiss && (
        <button type="button" className="banner-close" onClick={onDismiss} aria-label="Dismiss this message"><X size={15} /></button>
      )}
    </div>
  );
}
