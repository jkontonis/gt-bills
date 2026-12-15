"use client";

import { useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";

/** The dialogs that are open, in the order they were opened. Escape belongs to the last one only. */
const openDialogs: symbol[] = [];

/**
 * A modal window: a sheet from the bottom on a phone, a centred card on a larger screen. Escape and a click outside
 * call `onClose`. `wide` is for side-by-side content, `narrow` for a short question (see ConfirmDialog); `footer` is
 * the row of buttons along the bottom.
 *
 *   <Dialog open={open} onClose={() => setOpen(false)} title="New supplier"
 *           footer={<><button type="button" className="btn btn-ghost" onClick={...}>Cancel</button><button ...>Add</button></>}>
 *     ...the form...
 *   </Dialog>
 *
 * The title names the dialog (aria-labelledby), so a screen reader says "Add a supplier to Reckon, dialog" rather than
 * just "dialog".
 *
 * When one dialog is opened on top of another (a ConfirmDialog over a form), Escape closes only the top one, and the
 * page behind stays locked until the last one has closed.
 *
 * It is safe to put anywhere in a component: the dialog is drawn straight into <body>, not among the component's own
 * elements. Left among them it would take on their layout: a parent with `space-y-*` gave it a bottom margin, which
 * left the overlay 16px short of the screen edge (and gave the element before it a margin for as long as the dialog
 * was open); a parent that is animated or transformed would shrink "the whole screen" to itself.
 */
export default function Dialog({ open, onClose, title, children, wide, narrow, footer }: {
  open: boolean; onClose: () => void; title: React.ReactNode; children: React.ReactNode; wide?: boolean; narrow?: boolean; footer?: React.ReactNode;
}) {
  // the newest onClose, without re-registering (and so re-ordering) the dialog every time its parent draws again
  const onCloseRef = useRef(onClose);
  useEffect(() => { onCloseRef.current = onClose; });
  const titleId = useId();

  useEffect(() => {
    if (!open) return;
    const me = Symbol("dialog");
    openDialogs.push(me);
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && openDialogs[openDialogs.length - 1] === me) onCloseRef.current(); };
    window.addEventListener("keydown", onKey);
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      const at = openDialogs.indexOf(me);
      if (at >= 0) openDialogs.splice(at, 1);
      if (openDialogs.length === 0) document.body.style.overflow = "";
    };
  }, [open]);
  if (!open || typeof document === "undefined") return null;
  return createPortal(
    <div className="fixed inset-0 m-0 z-[70] flex items-end sm:items-center justify-center p-0 sm:p-4" role="dialog" aria-modal="true" aria-labelledby={titleId}>
      <div className="absolute inset-0 bg-black/70 backdrop-blur-[2px]" onClick={onClose} />
      <div className={`relative card w-full ${wide ? "max-w-5xl" : narrow ? "max-w-md" : "max-w-2xl"} max-h-[96dvh] sm:max-h-[92dvh] flex flex-col fade-in rounded-b-none sm:rounded-b-xl`}>
        <div className="flex items-center gap-3 px-5 py-3.5 border-b border-line">
          <h2 id={titleId} className="font-semibold text-base flex-1 truncate">{title}</h2>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose} aria-label="Close"><X size={16} /></button>
        </div>
        <div className="overflow-y-auto px-5 py-4 flex-1">{children}</div>
        {footer && <div className="px-5 py-3 border-t border-line flex items-center justify-end gap-2 bg-panel rounded-b-xl">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}
