"use client";

/**
 * "Mark this bill as not sent?", for an admin, about a bill whose send Reckon never confirmed.
 *
 * This is the one step on the screen that can put a bill into Reckon twice: a bill marked as not sent can be sent
 * again. So the question says what to look for in Reckon first, and the button only comes on once the person has
 * ticked that they looked. The app also asks Reckon once more before it marks anything, and when Reckon has the bill
 * after all it is marked In Reckon instead. The dialog says what that last look is and the three ways it can end, so
 * the person letting go knows what was checked for them and what was not.
 *
 * Two forms (lib/bills/inReckon notSentQuestion):
 *   * usually: look in Reckon, tick "I have looked in Reckon and this bill is not there", Mark as not sent. The app asks
 *     Reckon for the supplier's bills with that Ref No. (by the Ref No. alone if it cannot look the supplier up).
 *   * for a bill Reckon keeps refusing to look up ("An admin needs to look at it"): the app could not look for it by
 *     its supplier at all, and the button asks Reckon by the Ref No. alone and settles it either way, In Reckon or Not
 *     sent. The person ticks "I have looked in Reckon", and the button says "Look by Ref No. and settle it".
 *
 *   <NotSentDialog open={marking} onClose={() => setMarking(false)} supplier="Hazeldene's Chicken Farm" bill={bill}
 *                  onMark={() => editor.recheck(true)} />
 *
 * `onMark` answers true when Reckon was asked and the bill is shown as it now stands (the dialog then closes) and false
 * when that failed (it stays open; the caller has already said why).
 */
import { useEffect, useState } from "react";
import ConfirmDialog from "@/components/ui/ConfirmDialog";
import { MARKER_PREFIX, notSentQuestion } from "@/lib/bills/inReckon";
import { formatMoney } from "@/lib/money";
import type { Bill } from "@/lib/types";

export default function NotSentDialog({ open, onClose, onMark, supplier, bill }: {
  open: boolean;
  onClose: () => void;
  onMark: () => Promise<boolean>;
  /** The supplier's name as Reckon has it; null when the bill has none. */
  supplier: string | null;
  /** The bill: its Ref No. and total to recognise it by, its kind, and the reason it is waiting. */
  bill: Pick<Bill, "status" | "post_error" | "doc_type" | "ref_number" | "total_cents">;
}) {
  const [looked, setLooked] = useState(false);
  const [asking, setAsking] = useState(false);

  useEffect(() => {
    if (open) setLooked(false);
  }, [open]);

  const credit = bill.doc_type === "credit";
  const what = credit ? "Bill Credit" : "Bill";
  const doc = credit ? "credit note" : "bill";
  const ref = bill.ref_number?.trim() || null;
  const total = bill.total_cents;
  const question = notSentQuestion(bill);

  const lookFor = (
    <>
      a {what}
      {ref ? <> with Ref No. <span className="font-semibold text-ink num whitespace-nowrap">{ref}</span></> : " from this document"}
      {total !== null ? <> for <span className="font-semibold text-ink num">{formatMoney(total)}</span></> : null}
    </>
  );

  const body = question.cannotLookUp ? (
    <>
      <p>
        <span className="font-semibold text-ink">The app could not look this {doc} up.</span> Reckon keeps answering with an error when the app asks about{" "}
        {supplier ? <span className="font-semibold text-ink">{supplier}</span> : "this supplier"}&apos;s {credit ? "bill credits" : "bills"} (the supplier may have been
        merged or removed in Reckon), so the app cannot tell whether this {doc} went in.
      </p>
      <p className="mt-2">
        <span className="font-semibold text-ink">Look in Reckon first</span> for {lookFor}, under any supplier.
      </p>
      <p className="mt-2">
        <span className="font-semibold text-ink">What {question.confirmLabel} does.</span> The app asks Reckon for {credit ? "bill credits" : "bills"} with
        {ref ? <> Ref No. <span className="num whitespace-nowrap">{ref}</span></> : " this Ref No."}, whatever supplier they are under, and looks for the reference it wrote at
        the front of the Memo when it sent this one (it starts with {MARKER_PREFIX}).
      </p>
      <ul className="mt-1 list-disc space-y-1 pl-5">
        {question.outcomes.map((line) => <li key={line}>{line}</li>)}
      </ul>
      <p className="mt-2">
        If you find it in Reckon but it was typed in by hand (its Memo does not start with {MARKER_PREFIX}), press Cancel and tell whoever looks after the books. The app
        cannot recognise that one as this {doc}, so it would mark this one Not sent, and sending it again would enter it twice.
      </p>
    </>
  ) : (
    <>
      <p>
        <span className="font-semibold text-ink">Look in Reckon first.</span>{" "}
        {supplier ? <>Open <span className="font-semibold text-ink">{supplier}</span> in Reckon</> : "Open the supplier in Reckon"} and look for {lookFor}.
      </p>
      <ul className="mt-2 list-disc space-y-1 pl-5">
        <li>If it is there, press Cancel and do not mark it. The app finds the {credit ? "credit notes" : "bills"} it sent and marks them In Reckon by itself.</li>
        <li>If it is not there, tick the box and mark it as not sent.</li>
      </ul>
      <p className="mt-2">
        Marking it as not sent lets it be sent again. If it is in Reckon after all, sending it again enters it twice.
      </p>
      <p className="mt-2">
        <span className="font-semibold text-ink">What the app checks before it lets go.</span> It asks Reckon once more for this supplier&apos;s {credit ? "bill credits" : "bills"}
        {ref ? <> with Ref No. <span className="num whitespace-nowrap">{ref}</span></> : " with this Ref No."} and looks for the reference it wrote at the front of the Memo when it sent this one (it starts with {MARKER_PREFIX}). If Reckon
        cannot look the supplier up (it was merged or removed, say), it asks by the Ref No. alone.
      </p>
      <ul className="mt-1 list-disc space-y-1 pl-5">
        {question.outcomes.map((line) => <li key={line}>{line}</li>)}
      </ul>
      <p className="mt-2">
        The app can only recognise a {doc} it sent itself. One typed into Reckon by hand has no such reference, which is why you need to look first.
      </p>
    </>
  );

  return (
    <ConfirmDialog
      open={open}
      onClose={onClose}
      title={question.title}
      body={body}
      confirmLabel={question.confirmLabel}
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
        <span>{question.tick}</span>
      </label>
      <p className="text-xs text-muted min-h-[1.25rem]" aria-live="polite">
        {asking ? "Asking Reckon one more time. This can take a few minutes." : "The app asks Reckon once more before it marks anything."}
      </p>
    </ConfirmDialog>
  );
}
