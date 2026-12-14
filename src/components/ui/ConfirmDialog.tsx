"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import Dialog from "./Dialog";

/**
 * "Are you sure?" in the house style, built on Dialog. Use it instead of window.confirm.
 *
 *   const [asking, setAsking] = useState(false);
 *   <ConfirmDialog
 *     open={asking}
 *     title="Discard this bill?"
 *     body="It will not be sent to Reckon. You can restore it later from the Discarded tab."
 *     confirmLabel="Discard"
 *     danger
 *     onClose={() => setAsking(false)}
 *     onConfirm={async () => {
 *       try { await api(`/api/bills/${id}/discard`, { body: { reason } }); setAsking(false); router.refresh(); }
 *       catch (e) { toast({ kind: "error", text: apiErrorMessage(e) }); }
 *     }}
 *   />
 *
 * - It does not close itself. Close it (set `open` to false) when the action has worked; leave it open after a failure.
 * - While `onConfirm` is running (when it returns a promise), or while `busy` is true, both buttons are locked, the
 *   confirm button shows a spinner, and Escape or a click outside does nothing. A double click cannot run it twice.
 * - `danger` makes the confirm button red and puts the keyboard on Cancel, so Enter never destroys anything by accident.
 *   Without it the keyboard starts on the confirm button and Enter confirms.
 * - Children go under the body: a reason box, a tick box. Enter in a one-line box inside confirms. Give your own box
 *   `autoFocus` and pass `initialFocus="none"`. `confirmDisabled` locks the confirm button until the form is filled in.
 * - It is safe to render inside a <form>: it has no form of its own, and nothing in it submits the form around it.
 */
export default function ConfirmDialog({
  open, onClose, onConfirm, title, body, children, confirmLabel = "Confirm", cancelLabel = "Cancel", danger, busy, confirmDisabled, initialFocus,
}: {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void | Promise<void>;
  title: React.ReactNode;
  body?: React.ReactNode;
  children?: React.ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  busy?: boolean;
  confirmDisabled?: boolean;
  initialFocus?: "confirm" | "cancel" | "none";
}) {
  const [pending, setPending] = useState(false);
  const running = useRef(false);
  const mounted = useRef(true);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const working = !!busy || pending;
  const focusOn = initialFocus ?? (danger ? "cancel" : "confirm");

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // put the keyboard on the safe button each time the dialog opens
  useEffect(() => {
    if (!open) return;
    if (focusOn === "confirm") confirmRef.current?.focus();
    else if (focusOn === "cancel") cancelRef.current?.focus();
  }, [open, focusOn]);

  const close = useCallback(() => { if (!working) onClose(); }, [working, onClose]);

  async function confirm() {
    if (running.current || working || confirmDisabled) return;
    running.current = true;
    try {
      const result = onConfirm();
      if (result && typeof (result as Promise<void>).then === "function") {
        setPending(true);
        await result;
      }
    } catch (err) {
      // the caller shows its own error; this only keeps a rejected promise from going unnoticed
      console.error(err);
    } finally {
      running.current = false;
      if (mounted.current) setPending(false);
    }
  }

  /** Enter in a one-line box confirms. It must never submit a form the dialog happens to sit in. */
  function onKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (e.key !== "Enter" || e.defaultPrevented || e.nativeEvent.isComposing) return;
    const target = e.target as HTMLElement;
    if (target.tagName !== "INPUT") return; // a multi-line box keeps Enter for new lines; buttons act for themselves
    const type = (target as HTMLInputElement).type;
    if (type === "checkbox" || type === "radio" || type === "button" || type === "submit" || type === "file") return;
    e.preventDefault();
    e.stopPropagation();
    void confirm();
  }

  return (
    <Dialog
      open={open}
      onClose={close}
      narrow
      title={title}
      footer={
        <>
          <button ref={cancelRef} type="button" className="btn btn-ghost" disabled={working} onClick={close}>{cancelLabel}</button>
          <button ref={confirmRef} type="button" className={`btn ${danger ? "btn-danger" : "btn-primary"} min-w-24`} disabled={working || confirmDisabled} aria-busy={working || undefined} onClick={() => void confirm()}>
            {working ? <Loader2 size={16} className="animate-spin" aria-hidden="true" /> : null}
            {confirmLabel}
          </button>
        </>
      }
    >
      <div className="space-y-3" onKeyDown={onKeyDown}>
        {body && <div className="text-sm text-ink-2 leading-relaxed">{body}</div>}
        {children}
      </div>
    </Dialog>
  );
}
