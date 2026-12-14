"use client";

import { useId, useState } from "react";
import { useRouter } from "next/navigation";
import { Landmark } from "lucide-react";
import ConfirmDialog from "@/components/ui/ConfirmDialog";
import { useToast } from "@/components/ui/Toast";
import { api, apiErrorMessage } from "@/lib/api/client";
import type { SaveSupplierSettingsBody } from "@/lib/api/types";
import type { SupplierSettings } from "@/lib/types";
import { formatBsb, supplierApiPath } from "./search";

/**
 * The bank details a person last confirmed for a supplier, on the supplier's page. They are recorded when a bill
 * showing them is approved, and every later invoice is held against them, so they are shown here but not typed here.
 * "Forget" clears them (PUT /api/suppliers/[listId] with both set to nothing) after asking; the saved row goes to
 * `onSaved`, which owns it.
 */
export default function BankDetailsCard({ listId, supplierName, bsb, account, onSaved }: {
  listId: string;
  supplierName: string;
  bsb: string | null;
  account: string | null;
  onSaved: (saved: SupplierSettings) => void;
}) {
  const uid = useId();
  const router = useRouter();
  const { toast } = useToast();
  const [asking, setAsking] = useState(false);

  const bsbShown = bsb?.trim() ? formatBsb(bsb) : null;
  const accountShown = account?.trim() || null;
  const any = !!bsbShown || !!accountShown;

  async function forget() {
    try {
      const body: SaveSupplierSettingsBody = { bank_bsb: null, bank_account: null };
      const saved = await api<SupplierSettings>(supplierApiPath(listId), { method: "PUT", body });
      onSaved(saved);
      setAsking(false);
      toast({ kind: "ok", text: `The bank details for ${supplierName} have been forgotten.` });
      router.refresh();
    } catch (e) {
      toast({ kind: "error", text: apiErrorMessage(e, "The bank details were not changed. Try again.") });
    }
  }

  return (
    <section className="card p-4 sm:p-5 space-y-3" aria-labelledby={`${uid}-title`}>
      <div className="flex items-start gap-2.5">
        <Landmark size={18} className="text-muted mt-0.5 shrink-0" aria-hidden="true" />
        <div className="min-w-0">
          <h2 id={`${uid}-title`} className="font-semibold text-base">Bank details last confirmed</h2>
          <p className="text-sm text-muted mt-0.5">
            Recorded when a bill showing them is approved. An invoice that shows different details gets a warning before it can be approved.
          </p>
        </div>
      </div>

      {any ? (
        <>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-sm">
            <dt className="text-muted">BSB</dt>
            <dd className="num text-ink break-all">{bsbShown ?? <span className="text-muted">Not recorded</span>}</dd>
            <dt className="text-muted">Account</dt>
            <dd className="num text-ink break-all">{accountShown ?? <span className="text-muted">Not recorded</span>}</dd>
          </dl>
          <div>
            <button type="button" className="btn btn-sm" onClick={() => setAsking(true)}>Forget these details</button>
          </div>
        </>
      ) : (
        <p className="text-sm text-ink-2">None recorded yet. They will be taken from the next approved bill that shows them.</p>
      )}

      <ConfirmDialog
        open={asking}
        onClose={() => setAsking(false)}
        onConfirm={forget}
        title="Forget these bank details?"
        body={
          <>
            <span className="block">
              The app will stop comparing new invoices from {supplierName} with{" "}
              {bsbShown && <span className="whitespace-nowrap text-ink">BSB {bsbShown}</span>}
              {bsbShown && accountShown && ", "}
              {accountShown && <span className="whitespace-nowrap text-ink">account {accountShown}</span>}
              . The next approved bill that shows bank details will record those instead, without a warning.
            </span>
            <span className="block mt-2">Do this only when the saved details are wrong. Nothing changes in Reckon.</span>
          </>
        }
        confirmLabel="Forget"
        danger
      />
    </section>
  );
}
