"use client";

/**
 * "Not in Reckon yet? Add supplier": creates a supplier in Reckon (and in the app's copy of the list) without leaving
 * the bill, then hands it back so the bill can use it.
 *
 *   <AddSupplierDialog open={adding !== null} name={adding ?? ""} abn={bill.supplier_abn_printed}
 *                      onClose={() => setAdding(null)} onAdded={(supplier) => editor.chooseSupplier(supplier.list_id, supplier)} />
 *
 * The name and the ABN are filled in from the document (the ABN only when it is a valid one). This writes to Reckon
 * straight away, which the dialog says plainly. A name Reckon already has is caught before anything is sent, and the
 * existing supplier is offered instead.
 */
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { UserPlus } from "lucide-react";
import Banner from "@/components/ui/Banner";
import Dialog from "@/components/ui/Dialog";
import Spinner from "@/components/ui/Spinner";
import { useToast } from "@/components/ui/Toast";
import { useRefData } from "@/components/shell/RefDataProvider";
import { formatAbn, isValidAbn, normaliseAbn } from "@/lib/abn";
import { api, apiErrorMessage } from "@/lib/api/client";
import type { CreateSupplierBody, CreateSupplierResponse } from "@/lib/api/types";
import type { ReckonSupplier } from "@/lib/types";

/** Reckon's limit for a supplier's name. */
const MAX_NAME_LENGTH = 41;

const tidyName = (s: string) => s.replace(/\s+/g, " ").trim();

export default function AddSupplierDialog({ open, name, abn, onClose, onAdded }: {
  open: boolean;
  /** What to start the name box with: what was typed in the supplier box, or the name printed on the document. */
  name: string;
  /** The ABN printed on the document, if any. */
  abn: string | null;
  onClose: () => void;
  onAdded: (supplier: ReckonSupplier) => void;
}) {
  const formId = useId();
  const router = useRouter();
  const { toast } = useToast();
  const { refData } = useRefData();
  const [nameText, setNameText] = useState("");
  const [abnText, setAbnText] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [tried, setTried] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);
  const sending = useRef(false);

  // start afresh each time it opens
  useEffect(() => {
    if (!open) return;
    setNameText(tidyName(name).slice(0, MAX_NAME_LENGTH));
    setAbnText(abn && isValidAbn(abn) ? formatAbn(abn) : "");
    setProblem(null);
    setTried(false);
    setBusy(false);
    sending.current = false;
    const timer = window.setTimeout(() => { nameRef.current?.focus(); nameRef.current?.select(); }, 0);
    return () => window.clearTimeout(timer);
  }, [open, name, abn]);

  const cleanName = tidyName(nameText);
  const abnGiven = abnText.trim() !== "";
  const abnOk = !abnGiven || isValidAbn(abnText);
  const nameOk = cleanName.length > 0 && cleanName.length <= MAX_NAME_LENGTH;

  /** Reckon will not take two suppliers with the same name, whatever the capitals. */
  const existing = useMemo(
    () => (cleanName ? refData.suppliers.find((s) => tidyName(s.name).toLowerCase() === cleanName.toLowerCase()) ?? null : null),
    [refData.suppliers, cleanName],
  );

  function close() {
    if (!busy) onClose();
  }

  async function add(e: React.FormEvent) {
    e.preventDefault();
    e.stopPropagation();
    setTried(true);
    if (sending.current || !nameOk || !abnOk || existing) return;
    sending.current = true;
    setBusy(true);
    setProblem(null);
    try {
      const body: CreateSupplierBody = { name: cleanName };
      const digits = abnGiven ? normaliseAbn(abnText) : null;
      if (digits) body.abn = digits;
      const res = await api<CreateSupplierResponse>("/api/reckon/suppliers", { method: "POST", body });
      toast({ kind: "ok", text: `${res.supplier.name} was added to Reckon.` });
      onAdded(res.supplier);
      onClose();
      router.refresh(); // the supplier list is loaded once for every screen: fetch it again so the new one is in it
    } catch (err) {
      setProblem(apiErrorMessage(err));
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onClose={close}
      title="Add a supplier to Reckon"
      footer={
        <>
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={close}>Cancel</button>
          <button type="submit" form={formId} className="btn btn-primary min-w-36" disabled={busy || !!existing} aria-busy={busy || undefined}>
            {busy ? <Spinner size={15} /> : <UserPlus size={15} aria-hidden="true" />}
            Add to Reckon
          </button>
        </>
      }
    >
      <form id={formId} onSubmit={(e) => void add(e)} className="space-y-4" noValidate>
        <Banner kind="warn" title="This creates the supplier in Reckon straight away">
          Check the supplier list first: a supplier added twice under slightly different names is hard to tidy up later.
          It can take up to a minute while Reckon answers.
        </Banner>

        <div>
          <div className="flex items-baseline justify-between gap-2">
            <label className="label" htmlFor={`${formId}-name`}>Supplier name</label>
            <span className={`text-xs num ${cleanName.length > MAX_NAME_LENGTH ? "text-danger font-semibold" : "text-muted"}`}>{cleanName.length}/{MAX_NAME_LENGTH}</span>
          </div>
          <input
            ref={nameRef}
            id={`${formId}-name`}
            className={`field ${(tried && !nameOk) || existing ? "field-invalid" : ""}`}
            value={nameText}
            onChange={(e) => setNameText(e.target.value)}
            disabled={busy}
            autoComplete="off"
            spellCheck={false}
            aria-invalid={(tried && !nameOk) || !!existing || undefined}
          />
          {tried && !cleanName && <p className="text-xs text-danger mt-1">Enter the supplier&apos;s name as it should appear in Reckon.</p>}
          {cleanName.length > MAX_NAME_LENGTH && <p className="text-xs text-danger mt-1">Reckon takes {MAX_NAME_LENGTH} characters at most for a supplier name. Shorten it by {cleanName.length - MAX_NAME_LENGTH}.</p>}
          {existing && (
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-sm">
              <span className="text-danger">
                Reckon already has a supplier called {existing.name}{existing.is_active ? "." : ", but it is marked inactive there. Make it active in Reckon, then refresh the lists."}
              </span>
              {existing.is_active && (
                <button type="button" className="btn btn-sm" onClick={() => { onAdded(existing); onClose(); }}>Use that one</button>
              )}
            </div>
          )}
        </div>

        <div>
          <label className="label" htmlFor={`${formId}-abn`}>ABN <span className="text-muted">(optional)</span></label>
          <input
            id={`${formId}-abn`}
            className={`field num max-w-56 ${!abnOk ? "field-invalid" : ""}`}
            value={abnText}
            onChange={(e) => setAbnText(e.target.value)}
            onBlur={() => { if (abnGiven && isValidAbn(abnText)) setAbnText(formatAbn(abnText)); }}
            disabled={busy}
            inputMode="numeric"
            autoComplete="off"
            placeholder="11 digits"
            aria-invalid={!abnOk || undefined}
          />
          {!abnOk && <p className="text-xs text-danger mt-1">That is not a valid ABN. Check the 11 digits against the document, or leave it empty.</p>}
        </div>

        {problem && <Banner kind="danger" title="The supplier was not added">{problem}</Banner>}
      </form>
    </Dialog>
  );
}
