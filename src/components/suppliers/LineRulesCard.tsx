"use client";

import { useId, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { ListChecks, Trash2 } from "lucide-react";
import { useRefData } from "@/components/shell/RefDataProvider";
import { count } from "@/components/settings/when";
import ConfirmDialog from "@/components/ui/ConfirmDialog";
import EmptyState from "@/components/ui/EmptyState";
import { useToast } from "@/components/ui/Toast";
import { api, apiErrorMessage } from "@/lib/api/client";
import type { LineMode, SupplierLineRule } from "@/lib/types";

const collator = new Intl.Collator("en-AU", { sensitivity: "base", numeric: true });

/**
 * The line rules the app has learnt for one supplier: "a line reading X is coded to Y". They are learnt whenever a
 * bill coded line by line is approved, and used the next time a line with the same wording is read. Each can be
 * forgotten (DELETE /api/suppliers/rules/[id]) after asking.
 *
 * `rules` comes from the server page, so it is fresh after every router.refresh(); a rule just forgotten is hidden
 * here straight away, without waiting for that.
 */
export default function LineRulesCard({ rules, lineMode }: { rules: SupplierLineRule[]; lineMode: LineMode }) {
  const uid = useId();
  const router = useRouter();
  const { toast } = useToast();
  const { labelFor } = useRefData();
  /** Rules forgotten here that the page data may still list. */
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
  const [asking, setAsking] = useState<SupplierLineRule | null>(null);

  const shown = useMemo(
    () => rules.filter((r) => !gone.has(r.id)).sort((a, b) => b.uses - a.uses || collator.compare(a.match_text, b.match_text)),
    [rules, gone],
  );

  /** Where a rule codes its line, in words: the account or item, then the class and tax code when it sets them. */
  function codedTo(r: SupplierLineRule): { main: string; kind: string; extra: string | null } {
    const isItem = r.target === "item";
    const id = isItem ? r.item_list_id : r.account_list_id;
    const main = labelFor(isItem ? "item" : "account", id) ?? (isItem ? "An item that is no longer in Reckon" : "An account that is no longer in Reckon");
    const cls = r.class_list_id ? labelFor("class", r.class_list_id) ?? "a class that is no longer in Reckon" : null;
    const extra = [cls ? `Class ${cls}` : null, r.tax_code?.trim() ? `Tax code ${r.tax_code.trim()}` : null].filter(Boolean).join(" · ") || null;
    return { main, kind: isItem ? "Item" : "Account", extra };
  }

  async function forget(rule: SupplierLineRule) {
    try {
      await api<void>(`/api/suppliers/rules/${encodeURIComponent(rule.id)}`, { method: "DELETE" });
      setGone((s) => new Set(s).add(rule.id));
      setAsking(null);
      toast({ kind: "ok", text: "Rule forgotten." });
      router.refresh();
    } catch (e) {
      toast({ kind: "error", text: apiErrorMessage(e, "The rule was not removed. Try again.") });
    }
  }

  const askingAbout = asking ? codedTo(asking) : null;

  return (
    <section className="card" aria-labelledby={`${uid}-title`}>
      <div className="p-4 sm:p-5 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 id={`${uid}-title`} className="font-semibold text-base">Learnt line rules</h2>
        {shown.length > 0 && <span className="text-sm text-muted num">{count(shown.length, "rule")}</span>}
        <p className="text-sm text-muted w-full">
          When a bill coded line by line is approved, the app remembers where each line went and codes a line with the same wording the same way next time.
          {shown.length > 0 && lineMode === "summary" ? " They are used only on bills shown as Every line." : ""}
        </p>
      </div>

      {shown.length === 0 ? (
        <div className="border-t border-line">
          <EmptyState
            compact
            icon={ListChecks}
            title="Nothing learnt yet"
            body={lineMode === "lines"
              ? "Rules appear here after the first bill from this supplier is approved."
              : "Rules are learnt when a bill shown as Every line is approved. This supplier's bills start as One line."}
          />
        </div>
      ) : (
        <div className="overflow-auto sm:max-h-[32rem] border-t border-line">
          <table className="table">
            <caption className="sr-only">Line rules learnt for this supplier</caption>
            <thead>
              <tr>
                <th scope="col"><span className="max-sm:hidden">What the line said</span><span className="sm:hidden">Line and coding</span></th>
                <th scope="col" className="max-sm:hidden">Where it is coded</th>
                <th scope="col" className="text-right"><span className="max-sm:hidden">Times used</span><span className="sm:hidden">Used</span></th>
                <th scope="col" className="w-12"><span className="sr-only">Forget</span></th>
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => {
                const to = codedTo(r);
                return (
                  <tr key={r.id}>
                    <td className="sm:min-w-[12rem] max-w-[28rem] text-ink break-words">
                      {r.match_text}
                      {/* on a phone the coding sits under the wording, so the row fits without scrolling sideways */}
                      <div className="sm:hidden text-xs text-ink-2 mt-1"><span className="text-muted">{to.kind}: </span>{to.main}</div>
                      {to.extra && <div className="sm:hidden text-xs text-muted mt-0.5">{to.extra}</div>}
                    </td>
                    <td className="min-w-[12rem] max-sm:hidden">
                      <div className="text-ink"><span className="text-muted">{to.kind}: </span>{to.main}</div>
                      {to.extra && <div className="text-xs text-muted mt-0.5">{to.extra}</div>}
                    </td>
                    <td className="num text-right whitespace-nowrap text-ink-2">{r.uses}</td>
                    <td className="w-12 text-right">
                      <button type="button" className="btn btn-ghost btn-sm px-2" onClick={() => setAsking(r)} title="Forget this rule" aria-label={`Forget the rule for ${r.match_text}`}>
                        <Trash2 size={15} aria-hidden="true" />
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <ConfirmDialog
        open={!!asking}
        onClose={() => setAsking(null)}
        onConfirm={() => (asking ? forget(asking) : undefined)}
        title="Forget this rule?"
        body={asking && askingAbout && (
          <>
            <span className="block">
              A line reading <span className="text-ink font-semibold break-words">{asking.match_text}</span> will no longer be coded to {askingAbout.main} for you.
            </span>
            <span className="block mt-2">Bills already in the inbox do not change. The app learns the rule again the next time a bill with that line is approved.</span>
          </>
        )}
        confirmLabel="Forget"
        danger
      />
    </section>
  );
}
