"use client";

/**
 * "Discard this bill?", with the reason. The reason is kept with the bill and shown in the Discarded tab and in the
 * bill's history, so it is always asked for: one of three usual ones, or a few words of the person's own.
 *
 *   <DiscardDialog open={discarding} onClose={() => setDiscarding(false)} likelyDuplicate={detail.duplicates.length > 0}
 *                  unsaved={editor.dirty} onDiscard={(reason) => editor.discard(reason)} />
 *
 * `onDiscard` answers true when the bill was discarded (the dialog then closes) and false when it was not (it stays
 * open; the caller has already shown why).
 */
import { useEffect, useId, useState } from "react";
import ConfirmDialog from "@/components/ui/ConfirmDialog";

const REASONS = ["Not a bill", "Duplicate", "Sent to us by mistake"] as const;
const OTHER = "Other";
const MAX_REASON_LENGTH = 200;

export default function DiscardDialog({ open, onClose, onDiscard, likelyDuplicate, unsaved }: {
  open: boolean;
  onClose: () => void;
  onDiscard: (reason: string) => Promise<boolean>;
  /** Another document from this supplier has the same Ref No.: "Duplicate" is chosen to start with. */
  likelyDuplicate: boolean;
  /** There are changes on the form that have not been saved. */
  unsaved: boolean;
}) {
  const name = useId();
  const [choice, setChoice] = useState<string | null>(null);
  const [other, setOther] = useState("");

  useEffect(() => {
    if (!open) return;
    setChoice(likelyDuplicate ? "Duplicate" : null);
    setOther("");
  }, [open, likelyDuplicate]);

  const reason = choice === OTHER ? other.replace(/\s+/g, " ").trim() : choice ?? "";

  return (
    <ConfirmDialog
      open={open}
      onClose={onClose}
      title="Discard this bill?"
      body={
        <>
          It will not be sent to Reckon. It stays in the Discarded tab and can be restored from there.
          {unsaved ? " Changes you have not saved will be lost." : ""}
        </>
      }
      confirmLabel="Discard"
      danger
      confirmDisabled={!reason}
      onConfirm={async () => {
        if (!reason) return;
        if (await onDiscard(reason)) onClose();
      }}
    >
      <fieldset>
        <legend className="label">Why is it being discarded?</legend>
        <div className="space-y-1">
          {[...REASONS, OTHER].map((r) => (
            <label key={r} className="flex items-center gap-2.5 py-1 cursor-pointer text-sm">
              <input type="radio" name={name} className="w-[1.05rem] h-[1.05rem] accent-[var(--accent)]" checked={choice === r} onChange={() => setChoice(r)} />
              {r === OTHER ? "Something else" : r}
            </label>
          ))}
        </div>
        {choice === OTHER && (
          <input
            className="field mt-2"
            value={other}
            onChange={(e) => setOther(e.target.value.slice(0, MAX_REASON_LENGTH))}
            placeholder="A few words on why"
            aria-label="The reason, in a few words"
            autoComplete="off"
            autoFocus
          />
        )}
      </fieldset>
    </ConfirmDialog>
  );
}
