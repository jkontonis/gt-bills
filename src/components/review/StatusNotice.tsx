"use client";

/**
 * The message across the top of the bill that says where it is up to and what can be done about it, for every state
 * other than plain "to check":
 *
 *   To check, after Reckon  a bill Reckon did not take that has since been changed (or was never approved as it now
 *   did not take it         stands) is back to be checked: the reason Reckon gave stays in view, with the one way
 *                           forward, which is to check it and approve it again. It is not sent until then.
 *   Not sent                the reason Reckon gave, in red, and the two ways to send it again: fix it here and approve
 *                           it again, or send it again as it is from the inbox. Saving a change without approving
 *                           puts the bill back to be checked
 *   Ready to send           who approved it; "Change it" takes the approval back
 *   Sending                 the app is confirming with Reckon and will not send it twice; the page updates by itself
 *   Checking with Reckon    the same, plus "Check with Reckon again" for anyone, and for an admin "Mark as not sent"
 *                           (NotSentDialog: look in Reckon first, because a bill marked as not sent can be sent again)
 *   In Reckon               when, who approved, who sent, Reckon's total. When Reckon has it differently (its total
 *                           is not the bill's, say): a red notice with both totals, what to do in Reckon, and
 *                           "Checked in Reckon" for when that is done (PostedNotice)
 *   Discarded               the reason; "Restore" brings it back to be checked
 *
 * The words for each state come from lib/status.ts, so they match the inbox.
 */
import { useEffect, useState } from "react";
import Link from "next/link";
import { RotateCw } from "lucide-react";
import { inboxTabHref } from "@/components/inbox/tabs";
import Banner from "@/components/ui/Banner";
import Spinner from "@/components/ui/Spinner";
import { useStaff } from "@/components/shell/StaffProvider";
import { BILL_STATUS } from "@/lib/status";
import { whoDid } from "./ActivityTimeline";
import { formatWhen } from "./format";
import NotSentDialog from "./NotSentDialog";
import PostedNotice from "./PostedNotice";
import type { BillEditor } from "./useBillEditor";

/**
 * The buttons that go with a notice, on a row of their own under the words. (Banner's own `action` puts them beside
 * the words, which suits a banner across a whole page; the bill's pane is half a screen wide, and two buttons there
 * squeeze the sentence into a ribbon.)
 */
function Actions({ children }: { children: React.ReactNode }) {
  return <div className="mt-2.5 flex flex-wrap items-center gap-x-2 gap-y-1.5">{children}</div>;
}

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

  /** The "mark as not sent" question is open. It belongs to a bill that is still waiting on Reckon and to no other. */
  const [marking, setMarking] = useState(false);
  useEffect(() => {
    if (bill.status !== "post_unknown") setMarking(false);
  }, [bill.status]);

  switch (bill.status) {
    case "needs_review":
      // plain "to check" needs no notice; a bill that is back here after Reckon did not take it says why, and what next
      if (!reason) return null;
      return (
        <Banner kind="warn" title="Not in Reckon yet: this bill needs approving again">
          {reason}
          <span className="block mt-1.5">
            <span className="font-semibold text-ink">What to do:</span> this bill is back in the list to be checked, because what goes to Reckon has to be exactly
            what someone approved. Check it below as it now stands, then press Approve. It is not sent to Reckon until it has been approved again.
          </span>
        </Banner>
      );

    case "post_failed":
      return (
        <Banner kind="danger" title="Reckon did not create this bill">
          {reason ?? "No reason was recorded."}
          <span className="block mt-1.5">
            <span className="font-semibold text-ink">To send it again:</span> change what the reason points to in the bill below, then press Approve again. It goes to
            Reckon with the next send from the inbox. If you save a change without approving, the bill goes back to the list to be checked and is not sent until
            someone approves it. If the bill is right as it is, it can be sent again without changing it from{" "}
            <Link href={inboxTabHref("problems")} className="underline underline-offset-2 hover:text-ink">Sending and problems</Link> in the inbox.
          </span>
        </Banner>
      );

    case "approved":
      return (
        <Banner kind="ok" title={BILL_STATUS.approved.label}>
          Approved{approver ? ` by ${approver}` : ""}{bill.approved_at ? ` on ${formatWhen(bill.approved_at)}` : ""}. It goes to Reckon the next time bills are sent from the inbox.
          To change anything, press Change it: the bill then goes back to be checked.
          <Actions>
            <button type="button" className="btn btn-sm" disabled={working} onClick={() => void editor.unapprove()} title="Take the approval back so the bill can be changed">
              {busy === "unapprove" ? <Spinner size={14} /> : null}
              Change it
            </button>
            <Link href={inboxTabHref("send")} className="btn btn-sm btn-ghost text-[15px] font-normal">See what is ready to send</Link>
          </Actions>
        </Banner>
      );

    case "posting":
      return (
        <Banner kind="info" title="On its way to Reckon">
          This can take a few minutes. The app is confirming it with Reckon and will not send it twice. This page updates by itself: there is nothing to do until Reckon answers.
        </Banner>
      );

    case "post_unknown": {
      const asking = busy === "recheck" || busy === "give-up";
      // the reason recorded with the send usually says this already; it is only said here when it does not
      const promised = reason !== null && /not (be sent|send it) (again|twice)/i.test(reason);
      return (
        // one element, so the spacing between the parts of the bill's pane never lands on the dialog
        <div>
          <Banner kind="warn" title="Sent, and waiting for Reckon to confirm it">
            {reason ? `${reason} ` : ""}
            {promised ? "" : "The app is checking Reckon for this bill and will not send it twice. "}
            This page updates by itself. Please do not enter it in Reckon by hand in the meantime.
            <Actions>
              <button type="button" className="btn btn-sm" disabled={working} onClick={() => void editor.recheck(false)} title="Look in Reckon for this bill now">
                {busy === "recheck" ? <Spinner size={14} /> : <RotateCw size={14} aria-hidden="true" />}
                Check with Reckon again
              </button>
              {staff.role === "admin" && (
                <button type="button" className="btn btn-sm btn-ghost" disabled={working} onClick={() => setMarking(true)} title="Stop waiting for Reckon, so the bill can be sent again">
                  Mark as not sent
                </button>
              )}
              <span className="text-[.82rem] min-w-0" aria-live="polite">{asking ? "Asking Reckon now. This can take a few minutes." : ""}</span>
            </Actions>
          </Banner>
          <NotSentDialog
            open={marking}
            onClose={() => setMarking(false)}
            onMark={() => editor.recheck(true)}
            supplier={editor.supplierName(bill.supplier_list_id)}
            refNumber={bill.ref_number}
            total={bill.total_cents}
            credit={bill.doc_type === "credit"}
          />
        </div>
      );
    }

    case "posted":
      // in Reckon: either nothing more to do, or (in red) both totals and what to do in Reckon about the difference
      return <PostedNotice editor={editor} approver={approver} sender={sender} />;

    case "discarded":
      return (
        <Banner kind="info" title={BILL_STATUS.discarded.label}>
          {discardReason ? `Reason: ${discardReason}. ` : ""}It will not go to Reckon unless it is restored.
          <Actions>
            <button type="button" className="btn btn-sm" disabled={working} onClick={() => void editor.restore()} title="Bring this bill back to be checked">
              {busy === "restore" ? <Spinner size={14} /> : null}
              Restore
            </button>
          </Actions>
        </Banner>
      );
  }
}
