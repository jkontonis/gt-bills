"use client";

/**
 * The notice at the top of a bill that is in Reckon.
 *
 * Usually there is nothing left to do: it says when the bill was created in Reckon, who approved and sent it, and
 * Reckon's total.
 *
 * Sometimes Reckon has the bill, but not as it was sent (lib/bills/inReckon): it worked the GST out itself and its
 * total is not the bill's, or the bill is there twice, or it went in on an earlier send before it was changed here.
 * Then this is a red notice, first on the screen (lib/bills/inReckon reckonCheckView). When the one thing recorded is
 * Reckon's own GST sum, it sets out
 *   * the two totals side by side, and how far apart they are;
 *   * what that means if it is left;
 *   * what to do in Reckon, a step at a time.
 * Anything else recorded is shown in full, each thing on its own, with the two totals as they are when they differ,
 * and no steps about the GST: the difference then has another cause, and the note says what to do.
 * Either way there is "Checked in Reckon", for when that has been done. Until someone presses it the bill stays listed
 * under Sending and problems in the inbox. Pressing it writes who did it into the bill's history.
 * The green "nothing more to do" is not shown while any of that is open.
 */
import { useState } from "react";
import { useRouter } from "next/navigation";
import Banner from "@/components/ui/Banner";
import ConfirmDialog from "@/components/ui/ConfirmDialog";
import { useToast } from "@/components/ui/Toast";
import { api, apiErrorMessage } from "@/lib/api/client";
import type { CheckedInReckonBody, SaveBillResponse } from "@/lib/api/types";
import { CHECKED_IN_RECKON_EVENT, apartWords, reckonCheckNote, reckonCheckView, totalsApart } from "@/lib/bills/inReckon";
import { formatMoney } from "@/lib/money";
import { BILL_STATUS } from "@/lib/status";
import { formatWhen } from "./format";
import type { BillEditor } from "./useBillEditor";

export default function PostedNotice({ editor, approver, sender }: {
  editor: BillEditor;
  /** Who approved the bill and who sent it, when the history says. */
  approver: string | null;
  sender: string | null;
}) {
  const { detail, busy } = editor;
  const bill = detail.bill;
  const note = reckonCheckNote(bill);
  const apart = totalsApart(bill);
  const credit = bill.doc_type === "credit";
  const doc = credit ? "credit note" : "bill";
  const [asking, setAsking] = useState(false);
  const { toast } = useToast();
  const router = useRouter();

  async function markChecked() {
    if (!note) return;
    try {
      const body: CheckedInReckonBody = { seen: note };
      await api<SaveBillResponse>(`/api/bills/${encodeURIComponent(bill.id)}/checked`, { method: "POST", body });
      setAsking(false);
      toast({ kind: "ok", text: "Marked as checked in Reckon." });
    } catch (e) {
      // most often: something else has been recorded against the bill since this screen was opened
      setAsking(false);
      toast({ kind: "error", text: apiErrorMessage(e, `This ${doc} could not be marked as checked just now. Try again in a moment.`) });
    } finally {
      await editor.refresh(); // the bill as it stands now, whichever way that went
      router.refresh(); // the counts in the inbox
    }
  }

  const facts = (
    <>
      Created in Reckon{bill.posted_at ? ` on ${formatWhen(bill.posted_at)}` : ""}.
      {approver ? ` Approved by ${approver}.` : ""}
      {sender ? ` Sent by ${sender}.` : ""}
    </>
  );

  // ----- nothing open against it -------------------------------------------------------------------------------------
  if (!note) {
    const checked = [...(detail.events ?? [])].reverse().find((e) => e.type === CHECKED_IN_RECKON_EVENT) ?? null;
    return (
      <div className="space-y-3">
        <Banner kind="ok" title={BILL_STATUS.posted.label}>
          {facts}
          {bill.reckon_total_cents !== null ? ` Reckon's total for it is ${formatMoney(bill.reckon_total_cents)}.` : ""}
          {" "}Nothing more to do here. To change it now, change the {doc} in Reckon.
        </Banner>
        {apart && (
          // marked as checked, but the figures are kept: what Reckon recorded on the day is still not this bill's total
          <Banner kind="info" title="Reckon's total was different when this was sent">
            Reckon recorded {formatMoney(apart.reckons)} for this {doc}, {apartWords(apart)} its total here ({formatMoney(apart.ours)}).
            {checked
              ? ` ${checked.actor_name?.trim() || "Someone"} marked it as checked in Reckon${checked.created_at ? ` on ${formatWhen(checked.created_at)}` : ""}.`
              : " It has been marked as checked in Reckon."}
          </Banner>
        )}
      </div>
    );
  }

  // ----- in Reckon, but not as it should be --------------------------------------------------------------------------
  const view = reckonCheckView(bill, editor.supplierName(bill.supplier_list_id));
  const items = view?.items ?? [{ kind: "other" as const, text: note }];
  const many = items.length > 1;
  return (
    <div className="space-y-3">
      <Banner kind="danger" title={view?.title ?? "In Reckon, but it needs checking there"}>
        {view?.gst && apart ? (
          <>
            <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-4 gap-y-0.5 text-ink">
              <dt>This {doc} (the supplier&apos;s document)</dt>
              <dd className="num font-semibold">{formatMoney(apart.ours)}</dd>
              <dt>The same {doc} in Reckon</dt>
              <dd className="num font-semibold">
                {formatMoney(apart.reckons)} <span className="font-normal">({apartWords(apart)} it should be)</span>
              </dd>
            </dl>
            <p className="mt-2">{view.gst.consequence}</p>
            <p className="mt-2 font-semibold text-ink">What to do in Reckon</p>
            <ol className="mt-1 list-decimal space-y-1 pl-5">
              {view.gst.steps.map((step) => <li key={step}>{step}</li>)}
            </ol>
            <p className="mt-2 text-[.82rem]">Recorded when it was sent: {note}</p>
          </>
        ) : (
          <>
            {many ? (
              <>
                <p>There are {items.length} things to deal with in Reckon:</p>
                <ol className="mt-1 list-decimal space-y-1 pl-5">
                  {items.map((item) => <li key={item.text}>{item.text}</li>)}
                </ol>
              </>
            ) : (
              <p>{items[0].text}</p>
            )}
            {apart && (
              <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-0.5 text-ink">
                <dt>This {doc} here</dt>
                <dd className="num font-semibold">{formatMoney(apart.ours)}</dd>
                <dt>In Reckon now</dt>
                <dd className="num font-semibold">
                  {formatMoney(apart.reckons)} <span className="font-normal">({apartWords(apart)} the total here)</span>
                </dd>
              </dl>
            )}
            <p className="mt-2">When {many ? "all of that has" : "that has"} been dealt with in Reckon, press Checked in Reckon.</p>
          </>
        )}
        <div className="mt-2.5 flex flex-wrap items-center gap-x-2 gap-y-1.5">
          <button type="button" className="btn btn-sm" disabled={busy !== null} onClick={() => setAsking(true)} title="Say that this has been dealt with in Reckon">
            Checked in Reckon
          </button>
          <span className="text-[.82rem] min-w-0">Until then this {doc} stays listed under Sending and problems in the inbox.</span>
        </div>
      </Banner>
      <Banner kind="info" title={BILL_STATUS.posted.label}>
        {facts} To change it now, change the {doc} in Reckon.
      </Banner>
      <ConfirmDialog
        open={asking}
        onClose={() => setAsking(false)}
        title={`Has this ${doc} been checked in Reckon?`}
        body={
          view?.gst && apart ? (
            <>
              <p>
                Only mark it as checked when Reckon shows <span className="font-semibold text-ink num">{formatMoney(apart.ours)}</span> for this {doc}, or when whoever looks
                after the books has decided to leave it at <span className="font-semibold text-ink num">{formatMoney(apart.reckons)}</span>.
              </p>
              <p className="mt-2">Marking it takes it off the list under Sending and problems. Your name goes into the history of this {doc}.</p>
            </>
          ) : (
            <>
              <p>Only mark it as checked when {many ? "each of these has" : "this has"} been dealt with in Reckon:</p>
              <ul className="mt-1 list-disc space-y-1 pl-5">
                {items.map((item) => <li key={item.text}>{item.text}</li>)}
              </ul>
              <p className="mt-2">Marking it takes it off the list under Sending and problems. Your name goes into the history of this {doc}.</p>
            </>
          )
        }
        confirmLabel="Yes, it has been checked"
        onConfirm={markChecked}
        initialFocus="cancel"
      />
    </div>
  );
}
