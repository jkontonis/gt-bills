import { Loader2 } from "lucide-react";

/**
 * The turning circle that says "working on it". Works in server and client components.
 *
 *   <Spinner />                              inside a button, beside its label (takes the button's colour)
 *   <Spinner label="Loading bills…" />       a line of its own: the circle and the words, in the muted colour
 *   <Spinner block label="Loading…" />       centred in a tall empty area (a page or a panel that is still loading)
 *
 * `size` is the circle's size in pixels (default 16).
 */
export default function Spinner({ size = 16, label, block, className = "" }: {
  size?: number; label?: string; block?: boolean; className?: string;
}) {
  if (!label && !block) {
    return <Loader2 size={size} className={`animate-spin shrink-0 ${className}`} role="status" aria-label="Working" />;
  }
  return (
    <div role="status" aria-live="polite" className={`flex items-center gap-2 text-sm text-muted ${block ? "justify-center min-h-[40dvh] p-6" : ""} ${className}`}>
      <Loader2 size={size} className="animate-spin shrink-0 text-accent" aria-hidden="true" />
      <span>{label ?? "Loading…"}</span>
    </div>
  );
}
