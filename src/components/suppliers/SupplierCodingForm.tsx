"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Save } from "lucide-react";
import ChoiceCard from "@/components/settings/ChoiceCard";
import { count } from "@/components/settings/when";
import { useEdits } from "@/components/settings/useEdits";
import { useRefData } from "@/components/shell/RefDataProvider";
import Banner from "@/components/ui/Banner";
import SearchSelect from "@/components/ui/SearchSelect";
import Spinner from "@/components/ui/Spinner";
import { useToast } from "@/components/ui/Toast";
import { api, apiErrorMessage } from "@/lib/api/client";
import type { SaveSupplierSettingsBody } from "@/lib/api/types";
import type { LineMode, ReckonTaxCode, SupplierSettings } from "@/lib/types";
import { supplierApiPath } from "./search";

/** The longest reading notes the server keeps. */
const NOTES_MAX_LENGTH = 2000;
/** From this many characters the box says how many are left. */
const NOTES_COUNT_FROM = 1600;

const NOTES_EXAMPLES = [
  "For example:",
  "The invoice number is the one labelled Tax Invoice No., not the Order No.",
  "Freight is always GST-free on these.",
  "The amount to pay is the Balance Due, after the pallet credit.",
].join("\n");

const collator = new Intl.Collator("en-AU", { sensitivity: "base", numeric: true });

/** The part of a supplier's settings this form edits. (The bank details have their own card.) */
interface CodingValues {
  line_mode: LineMode;
  default_account_list_id: string | null;
  default_class_list_id: string | null;
  default_tax_code: string | null;
  notes: string | null;
}

/** What the form shows for a supplier: the saved row, or the starting point when nothing has been saved yet. */
function valuesOf(s: SupplierSettings | null): CodingValues {
  return {
    line_mode: s?.line_mode ?? "summary",
    default_account_list_id: s?.default_account_list_id ?? null,
    default_class_list_id: s?.default_class_list_id ?? null,
    default_tax_code: s?.default_tax_code?.trim() || null,
    notes: s?.notes ?? null,
  };
}

/** What is saved: the notes without the white space around them, and nothing at all when the box is empty. */
function tidy(v: CodingValues): CodingValues {
  return { ...v, notes: v.notes?.trim() || null };
}

function taxCodeLabel(t: ReckonTaxCode): string {
  const rate = typeof t.purchase_rate_percent === "number" && Number.isFinite(t.purchase_rate_percent) ? `${Number(t.purchase_rate_percent.toFixed(2))}%` : null;
  return [t.name, t.description?.trim() || null, rate].filter(Boolean).join(" · ");
}

/**
 * How one supplier's bills are coded, and the notes for the reader: the form on a supplier's page.
 *
 * `settings` is the row as last known (null when nothing has been saved for the supplier). Saving sends only the
 * fields that changed (PUT /api/suppliers/[listId]) and hands the saved row to `onSaved`, which owns it; the page data
 * is then fetched again. A refresh of the page at any moment never throws away what is being typed (see useEdits).
 */
export default function SupplierCodingForm({ listId, settings, onSaved }: {
  listId: string;
  settings: SupplierSettings | null;
  onSaved: (saved: SupplierSettings) => void;
}) {
  const uid = useId();
  const router = useRouter();
  const { toast } = useToast();
  const { refData, accountOptions, classOptions, accountById, classById, labelFor } = useRefData();

  const server = useMemo(() => valuesOf(settings), [settings]);
  const form = useEdits(server, tidy);
  const v = form.values;

  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const savingRef = useRef(false);

  const taxCodes = useMemo(() => refData.taxCodes.filter((t) => t.is_active).sort((a, b) => collator.compare(a.name, b.name)), [refData.taxCodes]);
  const noLists = refData.accounts.length === 0 && refData.taxCodes.length === 0;

  // --- what to say under each box ---------------------------------------------------------------------------------
  const account = v.default_account_list_id ? accountById.get(v.default_account_list_id) ?? null : null;
  const accountProblem = !v.default_account_list_id ? null
    : !account ? "The saved account is no longer in Reckon. Choose the account this supplier's bills go to now."
    : !account.is_active ? `${account.full_name} is inactive in Reckon, so bills cannot be sent with it. Choose another account.`
    : null;

  const cls = v.default_class_list_id ? classById.get(v.default_class_list_id) ?? null : null;
  const classProblem = !v.default_class_list_id ? null
    : !cls ? "The saved class is no longer in Reckon. Choose another, or clear it."
    : !cls.is_active ? `${cls.full_name} is inactive in Reckon. Choose another class, or clear it.`
    : null;
  const showClass = classOptions.length > 0 || !!v.default_class_list_id;

  const taxCode = v.default_tax_code ? refData.taxCodes.find((t) => t.name === v.default_tax_code) ?? null : null;
  const taxCodeListed = !v.default_tax_code || taxCodes.some((t) => t.name === v.default_tax_code);
  const taxCodeProblem = !v.default_tax_code || taxCodeListed ? null
    : taxCode ? `${v.default_tax_code} is inactive in Reckon, so it is passed over. Choose another code, or Work it out from the invoice.`
    : `${v.default_tax_code} is not among the tax codes copied from Reckon. Choose another code, or Work it out from the invoice.`;

  const notesLength = (v.notes ?? "").length;
  const canSave = form.dirty && !saving;

  // Leaving the site or reloading with something typed and not saved: have the browser ask first.
  useEffect(() => {
    if (!form.dirty) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [form.dirty]);

  function undo() {
    form.reset();
    setProblem(null);
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (savingRef.current || !form.dirty) return;
    savingRef.current = true;
    setSaving(true);
    setProblem(null);
    try {
      const body: SaveSupplierSettingsBody = form.patch;
      const saved = await api<SupplierSettings>(supplierApiPath(listId), { method: "PUT", body });
      onSaved(saved);
      form.accept(valuesOf(saved));
      toast({ kind: "ok", text: "Saved. The next bill read for this supplier will use it." });
      router.refresh(); // the Suppliers list shows this coding too
    } catch (err) {
      setProblem(apiErrorMessage(err, "The changes were not saved. Try again."));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  return (
    <form onSubmit={(e) => void save(e)} noValidate className="space-y-4">
      <section className="card p-4 sm:p-5 space-y-4" aria-labelledby={`${uid}-coding-title`}>
        <div>
          <h2 id={`${uid}-coding-title`} className="font-semibold text-base">How bills are coded</h2>
          <p className="text-sm text-muted mt-0.5">
            What the app fills in when it reads an invoice from this supplier. The person checking a bill can still change anything on it.
          </p>
        </div>

        <fieldset className="space-y-2">
          <legend className="label">Lines on each bill</legend>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <ChoiceCard name={`${uid}-mode`} checked={v.line_mode === "summary"} onPick={() => form.set("line_mode", "summary")} title="One line" disabled={saving}>
              The whole invoice goes to the usual account, with one line for each GST treatment. Best when everything from this supplier goes to the same place.
            </ChoiceCard>
            <ChoiceCard name={`${uid}-mode`} checked={v.line_mode === "lines"} onPick={() => form.set("line_mode", "lines")} title="Every line" disabled={saving}>
              Every line of the invoice comes across and is coded on its own. Best when the lines go to different accounts or items.
            </ChoiceCard>
          </div>
        </fieldset>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-4">
          <div>
            <label className="label" htmlFor={`${uid}-account`}>Usual account</label>
            <SearchSelect
              id={`${uid}-account`}
              options={accountOptions}
              value={v.default_account_list_id}
              onChange={(id) => form.set("default_account_list_id", id)}
              fallbackLabel={labelFor("account", v.default_account_list_id) ?? (v.default_account_list_id ? "An account that is no longer in Reckon" : undefined)}
              placeholder={noLists ? "No accounts copied from Reckon yet" : "Type to search the accounts"}
              emptyText="No account matches. Check the spelling, or copy the lists from Reckon again."
              disabled={saving || (noLists && !v.default_account_list_id)}
              invalid={!!accountProblem}
              aria-describedby={`${uid}-account-note`}
            />
            <div id={`${uid}-account-note`} className="mt-1 text-xs">
              {accountProblem ? <p className="text-warn" role="status">{accountProblem}</p>
                : v.line_mode === "lines" ? <p className="text-muted">Used for any line the app has not learnt a rule for.</p>
                : v.default_account_list_id ? <p className="text-muted">Every bill from this supplier starts on this account.</p>
                : <p className="text-muted">With none chosen, the account is picked by hand on each bill.</p>}
            </div>
          </div>

          {showClass && (
            <div>
              <label className="label" htmlFor={`${uid}-class`}>Usual class</label>
              <SearchSelect
                id={`${uid}-class`}
                options={classOptions}
                value={v.default_class_list_id}
                onChange={(id) => form.set("default_class_list_id", id)}
                fallbackLabel={labelFor("class", v.default_class_list_id) ?? (v.default_class_list_id ? "A class that is no longer in Reckon" : undefined)}
                placeholder="No class"
                emptyText="No class matches."
                disabled={saving}
                invalid={!!classProblem}
                aria-describedby={`${uid}-class-note`}
              />
              <div id={`${uid}-class-note`} className="mt-1 text-xs">
                {classProblem ? <p className="text-warn" role="status">{classProblem}</p> : <p className="text-muted">Leave it empty unless this supplier&apos;s bills always carry the same class.</p>}
              </div>
            </div>
          )}

          <div>
            <label className="label" htmlFor={`${uid}-tax`}>Tax code when the invoice does not say</label>
            <select
              id={`${uid}-tax`}
              className={`field ${taxCodeProblem ? "field-invalid" : ""}`}
              value={v.default_tax_code ?? ""}
              disabled={saving}
              onChange={(e) => form.set("default_tax_code", e.target.value || null)}
              aria-describedby={`${uid}-tax-note`}
            >
              <option value="">Work it out from the invoice</option>
              {!taxCodeListed && v.default_tax_code && (
                <option value={v.default_tax_code}>{v.default_tax_code} ({taxCode ? "inactive in Reckon" : "not in the lists from Reckon"})</option>
              )}
              {taxCodes.map((t) => <option key={t.name} value={t.name}>{taxCodeLabel(t)}</option>)}
            </select>
            <div id={`${uid}-tax-note`} className="mt-1 text-xs">
              {taxCodeProblem ? <p className="text-warn" role="status">{taxCodeProblem}</p>
                : v.default_tax_code ? <p className="text-muted">Lines where the invoice does not show whether GST applies get {v.default_tax_code}.</p>
                : <p className="text-muted">Most invoices show their GST and the app works the code out from that. Choose a code only if this supplier&apos;s invoices leave it unclear.</p>}
            </div>
          </div>
        </div>
      </section>

      <section className="card p-4 sm:p-5 space-y-3" aria-labelledby={`${uid}-notes-title`}>
        <div>
          <h2 id={`${uid}-notes-title`} className="font-semibold text-base">Reading notes</h2>
          <p id={`${uid}-notes-help`} className="text-sm text-muted mt-0.5">
            Anything the reader should know about this supplier&apos;s invoices, in plain English. The notes are used from the next invoice read; bills already in the inbox do not change.
          </p>
        </div>
        <div>
          <label className="sr-only" htmlFor={`${uid}-notes`}>Reading notes for this supplier</label>
          <textarea
            id={`${uid}-notes`}
            className="field min-h-32 leading-relaxed"
            rows={5}
            maxLength={NOTES_MAX_LENGTH}
            placeholder={NOTES_EXAMPLES}
            value={v.notes ?? ""}
            disabled={saving}
            onChange={(e) => form.set("notes", e.target.value)}
            onKeyDown={(e) => {
              // Ctrl+Enter (Cmd+Enter on a Mac) saves from inside the box
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }
            }}
            aria-describedby={`${uid}-notes-help ${uid}-notes-count`}
          />
          <p id={`${uid}-notes-count`} className={`text-xs num ${notesLength >= NOTES_MAX_LENGTH ? "text-warn" : "text-muted"}`} aria-live="polite">
            {notesLength >= NOTES_COUNT_FROM ? <span className="block mt-1">{count(NOTES_MAX_LENGTH - notesLength, "character")} left</span> : null}
          </p>
        </div>
      </section>

      {problem && <Banner kind="danger" title="The changes were not saved">{problem}</Banner>}

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <button type="submit" className="btn btn-primary min-w-28" disabled={!canSave} aria-busy={saving || undefined}>
          {saving ? <Spinner size={15} /> : <Save size={15} aria-hidden="true" />}
          Save
        </button>
        <span className="text-xs text-muted" role="status" aria-live="polite">
          {saving ? "Saving…" : form.dirty ? "Not saved yet." : settings ? "Everything is saved." : "Nothing has been saved for this supplier yet."}
        </span>
        {form.dirty && !saving && (
          <button type="button" className="link" onClick={undo}><span className="text-xs">Undo changes</span></button>
        )}
      </div>
    </form>
  );
}
