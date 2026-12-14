"use client";

/**
 * The strip that stays at the bottom of the bill while it is being checked: Discard on the left, then where things
 * stand in a sentence, then Save, Approve, and "Approve and next" (the one the keyboard shortcut presses).
 *
 * While the bill cannot be approved the two Approve buttons are switched off and the sentence says why; clicking the
 * sentence goes to the box or the check it is about. Every button is locked while anything is on its way to the
 * server, and the one that was pressed shows the spinner.
 */
import { useEffect, useState } from "react";
import { AlertTriangle, ArrowRight, Check, Save, Trash2 } from "lucide-react";
import Spinner from "@/components/ui/Spinner";
import { focusById } from "./focus";
import type { BillEditor } from "./useBillEditor";

/** "Ctrl" on Windows, "Cmd" on a Mac. Starts as Ctrl so the server and the browser draw the same thing first. */
export function useModifierKeyName(): "Ctrl" | "Cmd" {
  const [name, setName] = useState<"Ctrl" | "Cmd">("Ctrl");
  useEffect(() => {
    if (/Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent)) setName("Cmd");
  }, []);
  return name;
}

export default function ActionsBar({ editor, onDiscard }: { editor: BillEditor; onDiscard: () => void }) {
  const mod = useModifierKeyName();
  const { busy, dirty, approveBlocker, stale } = editor;
  const working = busy !== null;
  const again = editor.detail.bill.status === "post_failed";
  const hasNext = !!editor.detail.next_id;
  const cannotApprove = !!approveBlocker || working;

  return (
    <div className="st-bar" role="group" aria-label="Actions for this bill">
      <button type="button" className="btn btn-danger btn-sm" disabled={working} onClick={onDiscard} title="Throw this bill out: it will not go to Reckon">
        {busy === "discard" ? <Spinner size={14} /> : <Trash2 size={14} aria-hidden="true" />}
        Discard
      </button>

      <div className="flex-1 min-w-[min(100%,14rem)] text-sm leading-snug" aria-live="polite">
        {approveBlocker ? (
          <button type="button" className="text-left inline-flex items-start gap-2 rounded hover:underline underline-offset-2" onClick={() => focusById(approveBlocker.target)} title="Go to it">
            <AlertTriangle size={15} className="text-warn shrink-0 mt-[.15rem]" aria-hidden="true" />
            <span className="text-sm text-ink-2">{approveBlocker.text}</span>
          </button>
        ) : (
          <span className="text-muted">
            {dirty ? "You have changes that are not saved. Approving saves them too." : "Ready to approve."}
            <span className="hidden lg:inline"> {mod}+Enter approves and opens the next one.</span>
          </span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2 ml-auto">
        <button type="button" className="btn" disabled={!dirty || working || stale} onClick={() => void editor.save()} title={`Save your changes (${mod}+S)`}>
          {busy === "save" ? <Spinner size={15} /> : <Save size={15} aria-hidden="true" />}
          Save
        </button>
        <button type="button" className="btn" disabled={cannotApprove} onClick={() => void editor.approve(false)} title={approveBlocker?.text ?? "Approve this bill and stay on it"}>
          {busy === "approve" ? <Spinner size={15} /> : <Check size={15} aria-hidden="true" />}
          {again ? "Approve again" : "Approve"}
        </button>
        <button type="button" className="btn btn-primary" disabled={cannotApprove} onClick={() => void editor.approve(true)} title={approveBlocker?.text ?? `Approve this bill, then ${hasNext ? "open the next one to check" : "go back to the inbox"} (${mod}+Enter)`}>
          {busy === "approve-next" ? <Spinner size={15} /> : <ArrowRight size={15} aria-hidden="true" />}
          {hasNext ? "Approve and next" : "Approve and close"}
        </button>
      </div>
    </div>
  );
}
