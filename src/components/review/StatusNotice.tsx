"use client";

/**
 * The message across the top of the bill that says where it is up to and what can be done about it, for every state
 * other than plain "to check":
 *
 *   Not sent                the reason Reckon gave, in red; the bill can be fixed and approved again
 *   Ready to send           who approved it; "Change it" takes the approval back
 *   Sending / Checking      the app is confirming with Reckon and will not send it twice; the page updates by itself
 *   In Reckon               when, who approved, who sent, Reckon's total; in red when Reckon's total is not the bill's
 *   Discarded               the reason; "Restore" brings it back to be checked
 *
 * The words for each state come from lib/status.ts, so they match the inbox.
 */
import Link from "next/link";
import Banner from "@/components/ui/Banner";
import Spinner from "@/components/ui/Spinner";
import { useStaff } from "@/components/shell/StaffProvider";
import { formatMoney } from "@/lib/money";
import { BILL_STATUS } from "@/lib/status";
import { whoDid } from "./ActivityTimeline";
import { formatWhen } from "./format";
import type { BillEditor } from "./useBillEditor";

export default function StatusNotice({ editor }: { editor: BillEditor }) {
  const staff = useStaff();
  const { detail, busy } = editor;
  const bill = detail.bill;
  const working = busy !== null;
  const approver = whoDid(detail, staff, "approved");
  const sender = whoDid(detail, staff, "sent");
  const reason = bill.post_error?.trim() || null;
  // the reason is finished with a full stop below, so one it already ends with is taken off
  const discardReason = bill.discard_reason?.trim().replace(/[.\s]+$/, "") || null;

  switch (bill.status) {
    case "needs_review":
      return null;

    case "post_failed":
      return (
        <Banner kind="danger" title="Reckon did not create this bill">
          {reason ?? "No reason was recorded."} Fix what it says below, then approve the bill again. It is sent the next time bills are sent from the inbox.
        </Banner>
      );

    case "approved":
      return (
        <Banner
          kind="ok"
          title={BILL_STATUS.approved.label}
          action={
            <>
              <button type="button" className="btn btn-sm" disabled={working} onClick={() => void editor.unapprove()} title="Take the approval back so the bill can be changed">
                {busy === "unapprove" ? <Spinner size={14} /> : null}
                Change it
              </button>
              <Link href="/?tab=send" className="btn btn-sm btn-ghost text-[15px] font-normal">See what is ready to send</Link>
            </>
          }
        >
          Approved{approver ? ` by ${approver}` : ""}{bill.approved_at ? ` on ${formatWhen(bill.approved_at)}` : ""}. It goes to Reckon the next time bills are sent from the inbox.
          To change anything, press Change it: the bill then goes back to be checked.
        </Banner>
      );

    case "posting":
      return (
        <Banner kind="info" title="On its way to Reckon">
          This can take a few minutes. The app is confirming it with Reckon and will not send it twice. This page updates by itself: there is nothing to do until Reckon answers.
        </Banner>
      );

    case "post_unknown":
      return (
        <Banner kind="warn" title="Sent, and waiting for Reckon to confirm it">
          {reason ? `${reason} ` : ""}The app is checking Reckon for this bill and will not send it twice. This page updates by itself. Please do not enter it in Reckon by hand in the meantime.
        </Banner>
      );

    case "posted": {
      const reckonTotal = bill.reckon_total_cents;
      const differs = reckonTotal !== null && bill.total_cents !== null && reckonTotal !== bill.total_cents;
      return (
        <div className="space-y-3">
          <Banner kind="ok" title={BILL_STATUS.posted.label}>
            Created in Reckon{bill.posted_at ? ` on ${formatWhen(bill.posted_at)}` : ""}.
            {approver ? ` Approved by ${approver}.` : ""}
            {sender ? ` Sent by ${sender}.` : ""}
            {reckonTotal !== null ? ` Reckon's total for it is ${formatMoney(reckonTotal)}.` : ""}
            {" "}Nothing more to do here. To change it now, change the bill in Reckon.
          </Banner>
          {(differs || reason) && (
            <Banner kind="danger" title={differs ? "Reckon's total is not the same as this bill's" : "Reckon reported a problem with this bill"}>
              {differs ? `This bill's total is ${formatMoney(bill.total_cents)}, but Reckon recorded ${formatMoney(reckonTotal)}. ` : ""}
              {reason ? `${reason} ` : ""}
              Open the bill in Reckon and check it against the original document.
            </Banner>
          )}
        </div>
      );
    }

    case "discarded":
      return (
        <Banner
          kind="info"
          title={BILL_STATUS.discarded.label}
          action={
            <button type="button" className="btn btn-sm" disabled={working} onClick={() => void editor.restore()} title="Bring this bill back to be checked">
              {busy === "restore" ? <Spinner size={14} /> : null}
              Restore
            </button>
          }
        >
          {discardReason ? `Reason: ${discardReason}. ` : ""}It will not go to Reckon unless it is restored.
        </Banner>
      );
  }
}
