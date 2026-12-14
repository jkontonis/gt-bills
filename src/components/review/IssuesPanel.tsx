"use client";

/**
 * Checks: what the server found when it last looked at the bill.
 *
 *   Must fix         errors. The bill cannot be approved while one remains. Clicking one goes to the box it is about.
 *   Please confirm   warnings. Each needs a tick to say "seen, and it is right" before the bill can be approved.
 *
 * The list is the server's (BillDetail.issues, refreshed by every save and by a refused approval); nothing is checked
 * again in the browser. While the form has changes the server has not seen, the panel says so rather than pretending
 * the list is current. Every warning has its own tick: a tick is for that warning exactly as it is shown (its key,
 * lib/bills/ticks), so two warnings of one kind are confirmed one by one, and a warning that changes comes back unticked.
 *
 * Also here: how sure the reader was, and links to other documents from the same supplier with the same invoice number
 * (the same Ref No., or the same number written differently: exactly the bills the duplicate warning is about).
 * `readOnly` is for a bill that is already approved: the same list, with the ticks as they were recorded. A warning
 * that has turned up or changed since then shows unticked, and the panel says it was not confirmed.
 */
import { AlertTriangle, CheckCircle2, ExternalLink, OctagonX } from "lucide-react";
import StatusPill from "@/components/ui/StatusPill";
import { formatAuDate } from "@/lib/dates";
import { formatMoney } from "@/lib/money";
import { tickKey } from "@/lib/bills/ticks";
import type { Bill, Issue } from "@/lib/types";
import { warningsToConfirm } from "./editorModel";
import { countOf } from "./format";
import { FIELD_ID, targetIdFor } from "./focus";
import type { BillEditor } from "./useBillEditor";

const CONFIDENCE_WORDS: Record<NonNullable<Bill["confidence"]>, string> = {
  high: "The reader was confident about this document.",
  medium: "The reader was fairly confident about this document.",
  low: "The reader was not confident about this document.",
};

export default function IssuesPanel({ editor, readOnly = false }: { editor: BillEditor; readOnly?: boolean }) {
  const { errors, warnings, ticked, detail } = editor;
  const bill = detail.bill;
  const canGo = (issue: Issue) => !readOnly && targetIdFor(issue, editor.checkedLineKeys) !== null;
  const unticked = warningsToConfirm(warnings, ticked).length;
  const clear = errors.length === 0 && warnings.length === 0;
  const duplicates = detail.duplicates ?? [];
  const note = bill.reader_note?.trim();
  const noteShown = warnings.some((w) => w.code === "reader_note");
  // "not confident" is one of the warnings above; the other two are worth a quiet line
  const confidence = bill.confidence && bill.confidence !== "low" ? CONFIDENCE_WORDS[bill.confidence] : null;

  return (
    <section id={FIELD_ID.checks} tabIndex={-1} className="card p-4 outline-none focus:shadow-[0_0_0_2px_var(--accent)]" aria-label="Checks">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mb-2">
        <h2 className="text-[.78rem] font-semibold uppercase tracking-[.1em] text-muted">Checks</h2>
        <div className="ml-auto flex flex-wrap items-center gap-x-3 gap-y-1 text-sm" aria-live="polite">
          {errors.length > 0 && <span className="inline-flex items-center gap-1.5 font-semibold text-danger"><OctagonX size={15} aria-hidden="true" />{errors.length} to fix</span>}
          {!readOnly && unticked > 0 && <span className="inline-flex items-center gap-1.5 font-semibold text-warn"><AlertTriangle size={15} aria-hidden="true" />{unticked} to confirm</span>}
          {clear && <span className="inline-flex items-center gap-1.5 font-semibold text-ok"><CheckCircle2 size={15} aria-hidden="true" />Nothing to fix or confirm</span>}
          {readOnly && unticked > 0 && (
            <span className="inline-flex items-center gap-1.5 font-semibold text-warn"><AlertTriangle size={15} aria-hidden="true" />{unticked} not confirmed when it was approved</span>
          )}
          {!clear && errors.length === 0 && unticked === 0 && (
            <span className="inline-flex items-center gap-1.5 font-semibold text-ok"><CheckCircle2 size={15} aria-hidden="true" />{readOnly ? "Confirmed when it was approved" : "All confirmed"}</span>
          )}
        </div>
      </div>

      {!readOnly && editor.checksOutOfDate && !clear && (
        <p className="text-xs text-muted mb-2.5">These were worked out before your latest changes. They are worked out again when you save or approve.</p>
      )}
      {!readOnly && editor.checksOutOfDate && clear && (
        <p className="text-xs text-muted mb-1">The bill is checked again when you save or approve.</p>
      )}

      {errors.length > 0 && (
        <div className="mb-3">
          <h3 className="text-sm font-semibold text-danger mb-1.5">Must fix</h3>
          <ul className="space-y-1.5">
            {errors.map((issue, i) => (
              <li key={`${issue.code}-${issue.line ?? ""}-${i}`} className="flex items-start gap-2.5">
                <OctagonX size={16} className="text-danger shrink-0 mt-[.2rem]" aria-hidden="true" />
                {canGo(issue) ? (
                  <button type="button" className="text-left min-w-0 rounded hover:underline underline-offset-2 decoration-[var(--danger)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]" onClick={() => editor.focusIssue(issue)} title="Go to it">
                    <span className="text-sm leading-snug">{issue.message}</span>
                  </button>
                ) : (
                  <span className="text-sm leading-snug min-w-0">{issue.message}</span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {warnings.length > 0 && (
        <div className="mb-1">
          <h3 className="text-sm font-semibold text-warn mb-1.5">{!readOnly ? "Please confirm" : unticked > 0 ? "Warnings" : "Confirmed"}</h3>
          {readOnly && unticked > 0 && (
            <p className="text-xs text-ink-2 mb-2">
              {unticked === 1 ? "The warning without a tick has" : "The warnings without a tick have"} turned up or changed since this bill was approved. If one of them matters, press Change it,
              check the bill and approve it again.
            </p>
          )}
          <ul className="space-y-1.5">
            {warnings.map((issue, i) => {
              const id = `bill-check-${issue.code}-${i}`;
              return (
                <li key={`${issue.code}-${issue.line ?? ""}-${i}`} className="flex items-start gap-2.5">
                  <input
                    id={id}
                    type="checkbox"
                    className="shrink-0 mt-[.15rem]"
                    checked={ticked.has(tickKey(issue))}
                    disabled={readOnly}
                    onChange={(e) => editor.tick(tickKey(issue), e.target.checked)}
                  />
                  <div className="min-w-0 text-sm leading-snug">
                    <label htmlFor={id} className={readOnly ? "" : "cursor-pointer"}>{issue.message}</label>
                    {canGo(issue) && (
                      <>
                        {" "}
                        <button type="button" className="link" onClick={() => editor.focusIssue(issue)}><span className="text-xs">Show it</span></button>
                      </>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {(confidence || (note && !noteShown)) && (
        <div className="mt-2.5 text-xs text-muted space-y-1">
          {confidence && <p>{confidence}</p>}
          {note && !noteShown && <p>Note from the reader: <span className="text-ink-2">{note}</span></p>}
        </div>
      )}

      {duplicates.length > 0 && (
        <div className="mt-3 pt-3 border-t border-line">
          <h3 className="text-sm font-semibold mb-1.5">
            {countOf(duplicates.length, "other document", "other documents")} from this supplier with the same invoice number
          </h3>
          {/* the list is the one behind the duplicate warning: the same Ref No., or the same number written differently */}
          <ul className="space-y-1">
            {duplicates.map((other) => (
              <li key={other.id} className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-sm">
                <StatusPill status={other.status} />
                <span className="text-ink-2">Ref No. {other.ref_number?.trim() || other.invoice_number?.trim() || "not entered"}</span>
                <span className="num text-ink-2">{other.invoice_date ? formatAuDate(other.invoice_date) : "no date"}</span>
                <span className="num text-ink-2">{other.total_cents === null ? "no total" : formatMoney(other.total_cents)}</span>
                <a className="link inline-flex items-center gap-1" href={`/bills/${other.id}`} target="_blank" rel="noreferrer">
                  Open in a new tab <ExternalLink size={12} aria-hidden="true" />
                </a>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
