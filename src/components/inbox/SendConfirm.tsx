"use client";

import { useRouter } from "next/navigation";
import ConfirmDialog from "@/components/ui/ConfirmDialog";
import { useToast } from "@/components/ui/Toast";
import { billRef, count, describeBatch, supplierLabel } from "./format";
import { startSend, toSentBill } from "./sendStore";
import type { InboxBill } from "./tabs";

/**
 * The question before anything goes to Reckon: how many bills, what they add up to, that Reckon can take a few
 * minutes, and that the company file has to be in multi-user mode. Open while `bills` is a list; closed while null.
 *
 * Confirming starts the send and closes the dialog straight away. The send carries on in the background (sendStore),
 * and SendStatus shows "Sending" and then the outcome at the top of the inbox.
 *
 * `again` is for bills Reckon refused earlier (Sending and problems): the wording asks whether the reason has been
 * dealt with.
 */
export default function SendConfirm({ bills, again, onClose }: {
  bills: InboxBill[] | null;
  again?: boolean;
  onClose: () => void;
}) {
  const router = useRouter();
  const { toast } = useToast();
  const list = bills ?? [];
  const n = list.length;
  const one = n === 1 ? list[0] : null;

  function confirm() {
    if (n === 0) return;
    const started = startSend(list.map(toSentBill), !!again);
    onClose();
    if (!started) {
      toast({ kind: "info", text: "Bills are already on their way to Reckon. Wait for that to finish, then send these." });
      return;
    }
    // the server marks the bills as Sending within a moment: fetch the lists again so the page shows it
    window.setTimeout(() => router.refresh(), 1500);
  }

  return (
    <ConfirmDialog
      open={n > 0}
      onClose={onClose}
      onConfirm={confirm}
      title={again ? (n === 1 ? "Send this bill to Reckon again?" : `Send ${n} bills to Reckon again?`) : `Send ${count(n, "bill")} to Reckon?`}
      confirmLabel={again ? (n === 1 ? "Send again" : `Send ${n} again`) : `Send ${n} to Reckon`}
      body={
        <div className="space-y-2.5">
          <p>
            {one
              ? <><span className="font-medium text-ink">{supplierLabel(one)}</span>{billRef(one) ? <>, Ref No. <span className="num">{billRef(one)}</span></> : null}: <span className="num">{describeBatch(list)}</span>. It will be created in Reckon.</>
              : <><span className="font-medium text-ink num">{describeBatch(list)}</span> will be created in Reckon.</>}
          </p>
          {again && <p>Only send again once the reason it was not sent has been dealt with.</p>}
          <p>Reckon can take a few minutes. You can keep working while it sends.</p>
          <p>The company file must be in multi-user mode, or Reckon will turn {n === 1 ? "the bill" : "the bills"} away.</p>
        </div>
      }
    />
  );
}
