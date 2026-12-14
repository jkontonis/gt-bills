"use client";

/**
 * "Mark this bill as not sent?", for an admin, about a bill whose send Reckon never confirmed.
 *
 * This is the one step on the screen that can put a bill into Reckon twice: a bill marked as not sent can be sent
 * again. So the question says what to look for in Reckon first, and the button only comes on once the person has
 * ticked that they looked and it is not there. The app also asks Reckon once more before it marks anything, and when
 * Reckon has the bill after all it is marked In Reckon instead.
 *
 *   <NotSentDialog open={marking} onClose={() => setMarking(false)} supplier="Hazeldene's Chicken Farm" refNumber="INV-1"
 *                  total={13200} credit={false} onMark={() => editor.recheck(true)} />
 *
 * `onMark` answers true when Reckon was asked and the bill is shown as it now stands (the dialog then closes) and false
 * when that failed (it stays open; the caller has already said why).
 */
import { useEffect, useState } from "react";
import ConfirmDialog from "@/components/ui/ConfirmDialog";
import { formatMoney } from "@/lib/money";

export default function NotSentDialog({ open, onClose, onMark, supplier, refNumber, total, credit }: {
  open: boolean;
  onClose: () => void;
  onMark: () => Promise<boolean>;
  /** The supplier's name as Reckon has it; null when the bill has none. */
  supplier: string | null;
  refNumber: string | null;
  /** The bill's total in cents, to recognise it by. */
  total: number | null;
  /** The bill is a credit note, which Reckon lists under Bill Credits. */
  credit: boolean;
}) {
  const [looked, setLooked] = useState(false);
  const [asking, setAsking] = useState(false);

  useEffect(() => {
    if (open) setLooked(false);
  }, [open]);

  const what = credit ? "Bill Credit" : "Bill";
  const ref = refNumber?.trim() || null;

  return (
    <ConfirmDialog
      open={open}
      onClose={onClose}
      title="Mark this bill as not sent?"
      body={
        <>
          <p>
            <span className="font-semibold text-ink">Look in Reckon first.</span>{" "}
            {supplier ? <>Open <span className="font-semibold text-ink">{supplier}</span> in Reckon</> : "Open the supplier in Reckon"} and look for a {what}
            {ref ? <> with Ref No. <span className="font-semibold text-ink num whitespace-nowrap">{ref}</span></> : " from this document"}
            {total !== null ? <> for <span className="font-semibold text-ink num">{formatMoney(total)}</span></> : null}.
          </p>
          <ul className="mt-2 list-disc space-y-1 pl-5">
            <li>If it is there, press Cancel and do not mark it. The app finds the bills it sent and marks them In Reckon by itself.</li>
            <li>If it is not there, tick the box and mark it as not sent.</li>
          </ul>
          <p className="mt-2">
            Marking it as not sent lets it be sent again. If it is in Reckon after all, sending it again enters it twice.
          </p>
        </>
      }
      confirmLabel="Mark as not sent"
      danger
      confirmDisabled={!looked}
      onConfirm={async () => {
        if (!looked) return;
        setAsking(true);
        try {
          if (await onMark()) onClose();
        } finally {
          setAsking(false);
        }
      }}
    >
      <label className="flex items-start gap-2.5 cursor-pointer text-sm">
        <input
          type="checkbox"
          className="mt-0.5 w-[1.05rem] h-[1.05rem] shrink-0 accent-[var(--accent)]"
          checked={looked}
          disabled={asking}
          onChange={(e) => setLooked(e.target.checked)}
        />
        <span>I have looked in Reckon and this {credit ? "credit note" : "bill"} is not there</span>
      </label>
      <p className="text-xs text-muted min-h-[1.25rem]" aria-live="polite">
        {asking ? "Asking Reckon one more time before marking it. This can take a few minutes." : "The app asks Reckon once more before it marks anything."}
      </p>
    </ConfirmDialog>
  );
}
