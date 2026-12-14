"use client";

import { useId, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Save } from "lucide-react";
import { useRefData } from "@/components/shell/RefDataProvider";
import Banner from "@/components/ui/Banner";
import Spinner from "@/components/ui/Spinner";
import { useToast } from "@/components/ui/Toast";
import { api, apiErrorMessage } from "@/lib/api/client";
import type { SettingsResponse } from "@/lib/api/types";
import type { AppSettings, ReckonTaxCode } from "@/lib/types";
import ChoiceCard from "./ChoiceCard";
import { useEdits } from "./useEdits";

/** What the app starts with; shorter than this and a slow answer from Reckon could be mistaken for a failure. */
const USUAL_GRACE_MINUTES = 65;
const MAX_GRACE_MINUTES = 1440;

const collator = new Intl.Collator("en-AU", { sensitivity: "base", numeric: true });

function rateText(rate: number | null): string | null {
  return typeof rate === "number" && Number.isFinite(rate) ? `${Number(rate.toFixed(2))}%` : null;
}

function taxCodeLabel(t: ReckonTaxCode): string {
  const rate = rateText(t.purchase_rate_percent);
  return [t.name, t.description?.trim() || null, rate].filter(Boolean).join(" · ");
}

/** What is saved: the settings exactly as they are (nothing here is free text). */
function tidy(v: AppSettings): AppSettings {
  return v;
}

/**
 * Settings, "Bills": how bills are coded for GST and how they are sent to Reckon (the AppSettings row).
 *
 * `settings` is what the server page read just now. Saving sends only the fields that changed (PUT /api/settings),
 * shows what the server saved, and refreshes the page data so every screen uses the new settings.
 */
export default function BillSettingsTab({ settings }: { settings: AppSettings }) {
  const uid = useId();
  const router = useRouter();
  const { toast } = useToast();
  const { refData } = useRefData();
  const form = useEdits(settings, tidy);
  const v = form.values;

  /** What is in the minutes box while it is being typed in; null when it simply shows the saved number. */
  const [minutesText, setMinutesText] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const savingRef = useRef(false);

  const taxCodes = useMemo(() => refData.taxCodes.filter((t) => t.is_active).sort((a, b) => collator.compare(a.name, b.name)), [refData.taxCodes]);
  const payables = useMemo(
    () => refData.accounts.filter((a) => a.is_active && a.account_type === "AccountsPayable").sort((a, b) => collator.compare(a.full_name, b.full_name)),
    [refData.accounts],
  );
  const noLists = refData.taxCodes.length === 0;

  const codeNamed = (name: string) => refData.taxCodes.find((t) => t.name === name) ?? null;
  const gstCode = codeNamed(v.gst_tax_code);
  const freeCode = codeNamed(v.gst_free_tax_code);

  /** What to say under a tax code box when the choice looks wrong; null when it looks right. */
  function codeWarning(name: string, code: ReckonTaxCode | null, wantRate: number, purpose: string): string | null {
    if (noLists) return null;
    if (!code) return `${name} is not among the tax codes copied from Reckon. Choose one from the list, or bills using it will be turned away.`;
    if (!code.is_active) return `${name} is inactive in Reckon. Choose a code that is in use.`;
    const rate = code.purchase_rate_percent;
    if (rate === null || rate === undefined) return `Reckon gives no rate for ${name}. The code for ${purpose} normally has a rate of ${wantRate}%. Check it is the right one.`;
    if (Math.abs(rate - wantRate) > 0.0001) return `${name} has a rate of ${rateText(rate)} in Reckon. The code for ${purpose} normally has ${wantRate}%. Check it is the right one.`;
    return null;
  }
  const gstWarning = codeWarning(v.gst_tax_code, gstCode, 10, "purchases with GST");
  const freeWarning = codeWarning(v.gst_free_tax_code, freeCode, 0, "GST-free purchases");
  const sameCode = v.gst_tax_code === v.gst_free_tax_code;

  const apAccount = v.ap_account_list_id ? refData.accounts.find((a) => a.list_id === v.ap_account_list_id) ?? null : null;
  const apListed = !v.ap_account_list_id || payables.some((a) => a.list_id === v.ap_account_list_id);

  const minutesShown = minutesText ?? String(v.unknown_grace_minutes);
  const minutesProblem = minutesText === null ? null
    : !/^\d{1,5}$/.test(minutesText.trim()) ? "Enter a whole number of minutes."
    : Number(minutesText.trim()) < 1 || Number(minutesText.trim()) > MAX_GRACE_MINUTES ? `Enter a number of minutes from 1 to ${MAX_GRACE_MINUTES}.`
    : null;
  const minutesShort = !minutesProblem && v.unknown_grace_minutes < USUAL_GRACE_MINUTES;

  const valid = !minutesProblem;
  const canSave = form.dirty && valid && !saving;

  function undo() {
    form.reset();
    setMinutesText(null);
    setProblem(null);
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (savingRef.current || !form.dirty || !valid) return;
    savingRef.current = true;
    setSaving(true);
    setProblem(null);
    try {
      const saved = await api<SettingsResponse>("/api/settings", { method: "PUT", body: form.patch });
      form.accept(saved);
      setMinutesText(null);
      toast({ kind: "ok", text: "Settings saved." });
      router.refresh(); // the settings are loaded once for every screen: fetch them again
    } catch (err) {
      setProblem(apiErrorMessage(err, "The settings were not saved. Try again."));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  const codeOptions = (current: string) => (
    <>
      {!taxCodes.some((t) => t.name === current) && (
        <option value={current}>{current}{noLists ? "" : codeNamed(current) ? " (inactive in Reckon)" : " (not in the lists from Reckon)"}</option>
      )}
      {taxCodes.map((t) => <option key={t.name} value={t.name}>{taxCodeLabel(t)}</option>)}
    </>
  );

  return (
    <form onSubmit={(e) => void save(e)} noValidate className="space-y-4 max-w-3xl">
      {noLists && (
        <Banner kind="info" title="The tax codes have not been copied from Reckon yet">
          The two tax codes below are the usual ones and cannot be changed until the lists are copied in (Reckon connection tab, step 5).
        </Banner>
      )}

      <section className="card p-4 sm:p-5 space-y-4" aria-labelledby={`${uid}-gst-title`}>
        <div>
          <h2 id={`${uid}-gst-title`} className="font-semibold text-base">GST</h2>
          <p className="text-sm text-muted mt-0.5">The Reckon tax codes the app puts on bill lines. A person checking a bill can still change the code on any line.</p>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-4">
          <div>
            <label className="label" htmlFor={`${uid}-gst`}>Tax code for purchases with GST</label>
            <select id={`${uid}-gst`} className="field" value={v.gst_tax_code} disabled={saving || noLists} onChange={(e) => form.set("gst_tax_code", e.target.value)} aria-describedby={`${uid}-gst-note`}>
              {codeOptions(v.gst_tax_code)}
            </select>
            <div id={`${uid}-gst-note`} className="mt-1 text-xs">
              {gstWarning ? <p className="text-warn" role="status">{gstWarning}</p> : <p className="text-muted">Normally NCG, at 10%.</p>}
            </div>
          </div>
          <div>
            <label className="label" htmlFor={`${uid}-free`}>Tax code for GST-free purchases</label>
            <select id={`${uid}-free`} className="field" value={v.gst_free_tax_code} disabled={saving || noLists} onChange={(e) => form.set("gst_free_tax_code", e.target.value)} aria-describedby={`${uid}-free-note`}>
              {codeOptions(v.gst_free_tax_code)}
            </select>
            <div id={`${uid}-free-note`} className="mt-1 text-xs">
              {freeWarning ? <p className="text-warn" role="status">{freeWarning}</p> : <p className="text-muted">Normally NCF, at 0%.</p>}
            </div>
          </div>
        </div>
        {sameCode && <p className="text-xs text-warn" role="status">Both boxes hold the same code. Purchases with GST and GST-free purchases need different codes.</p>}
      </section>

      <section className="card p-4 sm:p-5 space-y-4" aria-labelledby={`${uid}-send-title`}>
        <div>
          <h2 id={`${uid}-send-title`} className="font-semibold text-base">Sending to Reckon</h2>
          <p className="text-sm text-muted mt-0.5">These apply to every bill sent from now on. Bills already in Reckon are not changed.</p>
        </div>

        <fieldset className="space-y-2">
          <legend className="label">How amounts are sent</legend>
          <ChoiceCard name={`${uid}-mode`} checked={v.amounts_mode === "net"} onPick={() => form.set("amounts_mode", "net")} title="Net (recommended)" disabled={saving}>
            Each line goes to Reckon without GST, and the tax code adds the GST. This works with Reckon as it comes.
          </ChoiceCard>
          <ChoiceCard name={`${uid}-mode`} checked={v.amounts_mode === "gross"} onPick={() => form.set("amounts_mode", "gross")} title="Gross" disabled={saving}>
            Each line goes to Reckon including GST. Reckon needs <span className="text-ink-2 font-semibold">Allow tax inclusive (gross) prices and costs to be entered</span> switched
            on first (in Reckon: Edit, Preferences, Tax, Company Preferences). Without it Reckon turns the bills away.
          </ChoiceCard>
        </fieldset>

        <div className="max-w-md">
          <label className="label" htmlFor={`${uid}-ap`}>Accounts Payable account</label>
          <select id={`${uid}-ap`} className="field" value={v.ap_account_list_id ?? ""} disabled={saving} onChange={(e) => form.set("ap_account_list_id", e.target.value || null)} aria-describedby={`${uid}-ap-note`}>
            <option value="">Let Reckon choose</option>
            {!apListed && v.ap_account_list_id && (
              <option value={v.ap_account_list_id}>{apAccount ? `${apAccount.full_name} (${apAccount.is_active ? "not an Accounts Payable account" : "inactive in Reckon"})` : "An account that is no longer in Reckon"}</option>
            )}
            {payables.map((a) => <option key={a.list_id} value={a.list_id}>{a.account_number && !a.full_name.includes(a.account_number) ? `${a.full_name} · No. ${a.account_number}` : a.full_name}</option>)}
          </select>
          <div id={`${uid}-ap-note`} className="mt-1 text-xs">
            {!apListed
              ? <p className="text-warn" role="status">The saved account cannot be used for bills any more. Choose another, or let Reckon choose.</p>
              : <p className="text-muted">Leave it on Let Reckon choose unless the company file has more than one Accounts Payable account.{payables.length === 0 && !noLists ? " None were found in the lists copied from Reckon." : ""}</p>}
          </div>
        </div>

        <div>
          <label className="label" htmlFor={`${uid}-minutes`}>Minutes to wait before an unconfirmed send counts as failed</label>
          <div className="flex items-center gap-2">
            <input
              id={`${uid}-minutes`}
              className={`field num w-24 text-right ${minutesProblem ? "field-invalid" : ""}`}
              inputMode="numeric"
              autoComplete="off"
              value={minutesShown}
              disabled={saving}
              onFocus={(e) => e.currentTarget.select()}
              onChange={(e) => {
                const text = e.target.value;
                setMinutesText(text);
                const clean = text.trim();
                if (/^\d{1,5}$/.test(clean) && Number(clean) >= 1 && Number(clean) <= MAX_GRACE_MINUTES) form.set("unknown_grace_minutes", Number(clean));
              }}
              aria-invalid={!!minutesProblem || undefined}
              aria-describedby={`${uid}-minutes-note`}
            />
            <span className="text-sm text-muted">minutes</span>
          </div>
          <div id={`${uid}-minutes-note`} className="mt-1 text-xs space-y-0.5 max-w-2xl">
            {minutesProblem && <p className="text-danger" role="alert">{minutesProblem}</p>}
            {minutesShort && <p className="text-warn" role="status">Shorter than the usual {USUAL_GRACE_MINUTES} minutes. A bill Reckon is slow to confirm could be marked Not sent while Reckon is still working on it.</p>}
            <p className="text-muted">
              When Reckon does not confirm a bill, the app keeps looking for it in Reckon. If it has not turned up after this long, the bill is marked Not sent so it can be sent again. Leave it at {USUAL_GRACE_MINUTES} unless there is a reason to change it.
            </p>
          </div>
        </div>
      </section>

      {problem && <Banner kind="danger" title="The settings were not saved">{problem}</Banner>}

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <button type="submit" className="btn btn-primary min-w-28" disabled={!canSave} aria-busy={saving || undefined}>
          {saving ? <Spinner size={15} /> : <Save size={15} aria-hidden="true" />}
          Save
        </button>
        <span className="text-xs text-muted" role="status" aria-live="polite">{saving ? "Saving…" : form.dirty || minutesProblem ? "Not saved yet." : "Everything is saved."}</span>
        {(form.dirty || minutesText !== null) && !saving && (
          <button type="button" className="link" onClick={undo}><span className="text-xs">Undo changes</span></button>
        )}
      </div>
    </form>
  );
}
