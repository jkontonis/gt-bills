"use client";

/**
 * The lines of the bill: how it is coded (one line, or every line of the invoice), the lines themselves, and whether
 * they add up to what the document says.
 *
 * Each line takes two rows, so nothing is squeezed and nothing runs off the side: what it is and its figures on the
 * first, where it is coded on the second. On a phone the same boxes stack.
 *
 *   description | amount ex GST | GST | total
 *   Account or Item | which one | (quantity, for an item) | (class, when the company uses classes) | tax code
 *
 * GST is worked out from the tax code's rate whenever the amount or the tax code changes, until a figure is typed
 * into the GST box: from then on that line's GST is left alone. Emptying the box hands it back to the tax code.
 */
import { memo, useMemo } from "react";
import { CheckCircle2, CircleDashed, Plus, Trash2, XCircle } from "lucide-react";
import Banner from "@/components/ui/Banner";
import MoneyInput from "@/components/ui/MoneyInput";
import SearchSelect, { type SelectOption } from "@/components/ui/SearchSelect";
import Spinner from "@/components/ui/Spinner";
import { reckonTypeLabel, useRefData, type RefDataValue } from "@/components/shell/RefDataProvider";
import { formatMoney } from "@/lib/money";
import type { LineMode } from "@/lib/types";
import type { BalanceCheck, LineChange, LineDraft } from "./editorModel";
import { FIELD_ID, focusById, lineFieldId, linePartFor, type LinePart } from "./focus";
import type { BillEditor } from "./useBillEditor";

const MODES: Array<{ mode: LineMode; label: string; explanation: string }> = [
  {
    mode: "summary",
    label: "One line",
    explanation: "The whole document is coded to this supplier's usual account, with one line for each GST treatment. Best when everything on the invoice goes to the same place.",
  },
  {
    mode: "lines",
    label: "Every line",
    explanation: "Every line of the invoice comes across and is coded on its own. Best when the lines go to different accounts or items.",
  },
];

/** The columns of a line on a wide screen: number, description, amount, GST, total, remove. */
const COLUMNS = "sm:grid-cols-[1.5rem_minmax(0,1fr)_7.25rem_5.75rem_6.5rem_2rem]";
const FIGURES = "sm:grid-cols-[7.25rem_5.75rem_6.5rem]";

export default function LinesTable({ editor, disabled }: { editor: BillEditor; disabled: boolean }) {
  const ref = useRefData();
  const { draft, balance } = editor;
  const rebuilding = editor.busy === "rebuild" || editor.busy === "supplier";

  /** Accounts as the office knows them: "6-1200 · Freight", with the kind of account underneath. */
  const accountChoices = useMemo<SelectOption[]>(
    () => ref.accountOptions.map((option) => {
      const account = ref.accountById.get(option.value);
      if (!account) return option;
      const number = account.account_number?.trim();
      return {
        value: option.value,
        label: number && !account.full_name.startsWith(number) ? `${number} · ${account.full_name}` : account.full_name,
        hint: reckonTypeLabel(account.account_type) || undefined,
        keywords: [account.description, number].filter(Boolean).join(" ") || undefined,
      };
    }),
    [ref.accountOptions, ref.accountById],
  );

  /** Which boxes of which lines the server's last check found wrong, for the lines that have not been touched since. */
  const { errors, checkedLineKeys, lineUnchanged } = editor;
  const troubleByKey = useMemo(() => {
    const found = new Map<string, string>();
    for (const issue of errors) {
      if (typeof issue.line !== "number") continue;
      const key = checkedLineKeys[issue.line];
      if (!key || !lineUnchanged(key)) continue;
      const part = linePartFor(issue);
      const so = found.get(key);
      found.set(key, so ? `${so},${part}` : part);
    }
    return found;
  }, [errors, checkedLineKeys, lineUnchanged]);

  const hasItems = ref.itemOptions.length > 0;
  const hasClasses = ref.classOptions.length > 0;
  const current = MODES.find((m) => m.mode === draft.line_mode) ?? MODES[0];

  function addLine() {
    const key = editor.addLine();
    window.setTimeout(() => focusById(lineFieldId(key, "description")), 0);
  }

  return (
    <section className="card p-4" aria-label="Lines">
      <div className="flex flex-wrap items-start gap-x-4 gap-y-2 mb-3">
        <div className="seg w-full sm:w-64 shrink-0" role="group" aria-label="How this bill is coded">
          {MODES.map((m) => (
            <button key={m.mode} type="button" className={draft.line_mode === m.mode ? "active" : ""} aria-pressed={draft.line_mode === m.mode} disabled={disabled} onClick={() => editor.chooseMode(m.mode)}>
              <span className="text-[.86rem] font-semibold">{m.label}</span>
            </button>
          ))}
        </div>
        <div className="flex-1 min-w-[14rem] text-xs text-muted leading-relaxed sm:pt-0.5">
          {rebuilding ? <Spinner size={13} label="Rebuilding the lines from the document…" className="text-xs" /> : current.explanation}
        </div>
      </div>

      {editor.hasEarlierLines && (
        <Banner
          kind="info"
          className="mb-3"
          onDismiss={editor.forgetEarlierLines}
          action={<button type="button" className="btn btn-sm" onClick={editor.putLinesBack}>Put them back</button>}
        >
          The lines were rebuilt from the document. The lines that were here before can be put back until you save.
        </Banner>
      )}

      {draft.lines.length === 0 ? (
        <p className="text-sm text-muted py-4 text-center">This bill has no lines yet. Add one below.</p>
      ) : (
        <>
          <div className={`hidden sm:grid ${COLUMNS} gap-x-2 pb-1.5 border-b border-line text-[.72rem] font-semibold uppercase tracking-[.08em] text-muted`} aria-hidden="true">
            <span />
            <span>Description</span>
            <span className="text-right pr-3">Amount ex GST</span>
            <span className="text-right pr-3">GST</span>
            <span className="text-right pr-1">Total</span>
            <span />
          </div>
          <ol>
            {draft.lines.map((line, index) => (
              <LineRow
                key={line.key}
                line={line}
                index={index}
                trouble={troubleByKey.get(line.key) ?? ""}
                disabled={disabled}
                hasItems={hasItems}
                hasClasses={hasClasses}
                accountChoices={accountChoices}
                refData={ref}
                onChange={editor.changeLine}
                onGst={editor.typeLineGst}
                onGstLeft={editor.leaveLineGst}
                onRemove={editor.removeLine}
              />
            ))}
          </ol>
        </>
      )}

      <div className="mt-2.5">
        <button id={FIELD_ID.addLine} type="button" className="btn btn-sm" disabled={disabled} onClick={addLine}>
          <Plus size={14} aria-hidden="true" /> Add a line
        </button>
      </div>

      {/* what the lines come to, against what is printed */}
      <div id={FIELD_ID.balance} tabIndex={-1} className="mt-3 pt-3 border-t border-line rounded outline-none focus:shadow-[0_0_0_2px_var(--accent)]">
        {/* wide: a label and three figures under the columns above; phone: each label on its own row over its figures */}
        <div className="grid grid-cols-3 sm:grid-cols-[minmax(0,1fr)_7.25rem_5.75rem_6.5rem_2rem] gap-x-2 gap-y-1 text-sm items-baseline">
          <span className="sm:hidden text-right text-[.7rem] uppercase tracking-wide text-muted">Ex GST</span>
          <span className="sm:hidden text-right text-[.7rem] uppercase tracking-wide text-muted">GST</span>
          <span className="sm:hidden text-right text-[.7rem] uppercase tracking-wide text-muted">Total</span>

          <span className="col-span-3 sm:col-span-1 font-semibold">The lines add up to</span>
          <span className="num text-right font-semibold sm:pr-3">{formatMoney(balance.linesEx)}</span>
          <span className="num text-right font-semibold sm:pr-3">{formatMoney(balance.linesGst)}</span>
          <span className="num text-right font-semibold sm:pr-1">{formatMoney(balance.linesTotal)}</span>
          <span className="hidden sm:block" />

          <span className="col-span-3 sm:col-span-1 text-muted">Printed on the document</span>
          <span className="num text-right text-ink-2 sm:pr-3">{printed(draft.subtotal_cents)}</span>
          <span className="num text-right text-ink-2 sm:pr-3">{printed(draft.gst_cents)}</span>
          <span className="num text-right text-ink-2 sm:pr-1">{printed(draft.total_cents)}</span>
          <span className="hidden sm:block" />
        </div>
        <div className="mt-2.5 flex flex-wrap justify-end gap-2" aria-live="polite">
          <Verdict what="GST" check={balance.gst} />
          <Verdict what="Total" check={balance.total} />
        </div>
      </div>
    </section>
  );
}

const printed = (cents: number | null) => (cents === null ? <span className="text-muted">not entered</span> : formatMoney(cents));

/** The green tick or the red difference for one figure. */
function Verdict({ what, check }: { what: "Total" | "GST"; check: BalanceCheck }) {
  if (check.state === "unknown") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-md border border-line-2 px-2.5 py-1 text-sm text-muted">
        <CircleDashed size={15} aria-hidden="true" />
        {what === "Total" ? "Enter the document total to check the lines against it" : "No GST entered for the document to check against"}
      </span>
    );
  }
  if (check.state === "ok") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-sm font-semibold text-ok border-[color-mix(in_srgb,var(--ok)_40%,transparent)] bg-[color-mix(in_srgb,var(--ok)_8%,transparent)]">
        <CheckCircle2 size={16} aria-hidden="true" />
        {what} agrees
      </span>
    );
  }
  const over = check.difference > 0;
  return (
    <span className="inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-sm font-semibold text-danger border-[color-mix(in_srgb,var(--danger)_50%,transparent)] bg-[color-mix(in_srgb,var(--danger)_10%,transparent)]">
      <XCircle size={16} aria-hidden="true" />
      <span>
        {what} is out by <span className="num">{formatMoney(Math.abs(check.difference))}</span>
        <span className="font-normal"> (the lines are {over ? "over" : "under"})</span>
      </span>
    </span>
  );
}

// ---------------------------------------------------------------------------------------------------------------------

interface LineRowProps {
  line: LineDraft;
  index: number;
  /** The boxes the last check found wrong, as "amount,tax". Empty when there is nothing, or the line has changed since. */
  trouble: string;
  disabled: boolean;
  hasItems: boolean;
  hasClasses: boolean;
  accountChoices: SelectOption[];
  refData: RefDataValue;
  onChange: (key: string, change: LineChange) => void;
  onGst: (key: string, cents: number | null) => void;
  onGstLeft: (key: string) => void;
  onRemove: (key: string) => void;
}

/** One line. Drawn again only when this line (or what is known to be wrong with it) changes, so typing stays quick on a long bill. */
const LineRow = memo(function LineRow({ line, index, trouble, disabled, hasItems, hasClasses, accountChoices, refData, onChange, onGst, onGstLeft, onRemove }: LineRowProps) {
  const { key } = line;
  const n = index + 1;
  const wrong = (part: LinePart) => trouble !== "" && trouble.split(",").includes(part);
  const isItem = line.target === "item";
  const total = line.amount_ex_cents === null ? null : line.amount_ex_cents + (line.gst_cents ?? 0);

  /** The tax code a newly chosen account or item normally carries, when the line has none yet and Reckon still uses it. */
  const usualTaxCode = (code: string | null | undefined) =>
    !line.tax_code && code && refData.taxCodeByName.get(code)?.is_active ? code : line.tax_code;

  function chooseAccount(listId: string | null) {
    const account = listId ? refData.accountById.get(listId) : undefined;
    onChange(key, { account_list_id: listId, tax_code: usualTaxCode(account?.tax_code) });
  }

  function chooseItem(listId: string | null) {
    const item = listId ? refData.itemById.get(listId) : undefined;
    const itemWords = item?.description?.trim();
    onChange(key, {
      item_list_id: listId,
      tax_code: usualTaxCode(item?.purchase_tax_code),
      description: !line.description.trim() && itemWords ? itemWords : line.description,
    });
  }

  return (
    <li className="py-2.5 border-b border-[var(--hair)] last:border-b-0" aria-label={`Line ${n}`}>
      <div className={`grid grid-cols-[1.5rem_minmax(0,1fr)_2rem] ${COLUMNS} gap-x-2 gap-y-2 items-center`}>
        <span className="num text-xs text-muted text-right row-start-1 col-start-1" aria-hidden="true">{n}</span>

        <input
          id={lineFieldId(key, "description")}
          className={`field field-sm row-start-1 col-start-2 ${wrong("description") ? "field-invalid" : ""}`}
          value={line.description}
          onChange={(e) => onChange(key, { description: e.target.value })}
          disabled={disabled}
          placeholder="Description"
          autoComplete="off"
          aria-label={`Line ${n}: description`}
        />

        <div className={`row-start-2 col-start-2 col-span-2 sm:row-start-1 sm:col-start-3 sm:col-span-3 grid grid-cols-3 ${FIGURES} gap-x-2 items-end sm:items-center`}>
          <div>
            <span className="sm:hidden block text-[.7rem] text-muted mb-0.5">Amount ex GST</span>
            <MoneyInput
              id={lineFieldId(key, "amount")}
              size="sm"
              value={line.amount_ex_cents}
              onChange={(cents) => onChange(key, { amount_ex_cents: cents })}
              invalid={wrong("amount")}
              disabled={disabled}
              aria-label={`Line ${n}: amount excluding GST`}
            />
          </div>
          <div>
            <span className="sm:hidden block text-[.7rem] text-muted mb-0.5">GST</span>
            <MoneyInput
              id={lineFieldId(key, "gst")}
              size="sm"
              value={line.gst_cents}
              onChange={(cents) => onGst(key, cents)}
              onBlur={() => onGstLeft(key)}
              invalid={wrong("gst")}
              disabled={disabled}
              aria-label={`Line ${n}: GST${line.gst_typed ? ", typed in" : ", worked out from the tax code"}`}
            />
          </div>
          <div>
            <span className="sm:hidden block text-[.7rem] text-muted mb-0.5 text-right">Total</span>
            <div className="num text-right text-sm font-semibold h-[2.1rem] flex items-center justify-end pr-1" title="Amount plus GST">
              {total === null ? <span className="text-muted font-normal">–</span> : formatMoney(total)}
            </div>
          </div>
        </div>

        <div className="row-start-3 col-start-2 col-span-2 sm:row-start-2 sm:col-start-2 sm:col-span-5 flex flex-wrap items-center gap-2">
          {(hasItems || isItem) && (
            <select
              id={lineFieldId(key, "target")}
              className="field field-sm w-[6.75rem] shrink-0"
              value={line.target}
              onChange={(e) => onChange(key, { target: e.target.value === "item" ? "item" : "account" })}
              disabled={disabled}
              aria-label={`Line ${n}: coded to an account or an item`}
            >
              <option value="account">Account</option>
              <option value="item">Item</option>
            </select>
          )}
          {isItem ? (
            <SearchSelect
              id={lineFieldId(key, "coding")}
              className="flex-1 min-w-[11rem]"
              size="sm"
              options={refData.itemOptions}
              value={line.item_list_id}
              onChange={chooseItem}
              placeholder="Choose the item"
              fallbackLabel={refData.labelFor("item", line.item_list_id) ?? undefined}
              invalid={wrong("coding")}
              disabled={disabled}
              clearable={false}
              menuWidth={340}
              aria-label={`Line ${n}: item`}
            />
          ) : (
            <SearchSelect
              id={lineFieldId(key, "coding")}
              className="flex-1 min-w-[11rem]"
              size="sm"
              options={accountChoices}
              value={line.account_list_id}
              onChange={chooseAccount}
              placeholder="Choose the account"
              fallbackLabel={refData.labelFor("account", line.account_list_id) ?? undefined}
              invalid={wrong("coding")}
              disabled={disabled}
              clearable={false}
              menuWidth={340}
              aria-label={`Line ${n}: account`}
            />
          )}
          {isItem && (
            <input
              id={lineFieldId(key, "quantity")}
              type="number"
              step="any"
              inputMode="decimal"
              className={`field field-sm num text-right w-[4.75rem] shrink-0 ${wrong("quantity") ? "field-invalid" : ""}`}
              value={line.quantity ?? ""}
              onChange={(e) => {
                const typed = e.target.value === "" ? null : Number(e.target.value);
                onChange(key, { quantity: typed !== null && Number.isFinite(typed) ? typed : null });
              }}
              disabled={disabled}
              placeholder="Qty"
              aria-label={`Line ${n}: quantity`}
            />
          )}
          {(hasClasses || line.class_list_id) && (
            <SearchSelect
              id={lineFieldId(key, "class")}
              className="w-[8.5rem] shrink-0"
              size="sm"
              options={refData.classOptions}
              value={line.class_list_id}
              onChange={(listId) => onChange(key, { class_list_id: listId })}
              placeholder="Class"
              fallbackLabel={refData.labelFor("class", line.class_list_id) ?? undefined}
              invalid={wrong("class")}
              disabled={disabled}
              menuWidth={260}
              aria-label={`Line ${n}: class`}
            />
          )}
          <SearchSelect
            id={lineFieldId(key, "tax")}
            className="w-[6.5rem] shrink-0"
            size="sm"
            options={refData.taxCodeOptions}
            value={line.tax_code}
            onChange={(name) => onChange(key, { tax_code: name })}
            placeholder="Tax code"
            fallbackLabel={refData.labelFor("taxCode", line.tax_code) ?? line.tax_code ?? undefined}
            invalid={wrong("tax")}
            disabled={disabled}
            clearable={false}
            menuWidth={280}
            aria-label={`Line ${n}: tax code`}
          />
        </div>

        <button
          type="button"
          className="btn btn-ghost btn-sm w-8 px-0 text-muted row-start-1 col-start-3 sm:col-start-6"
          disabled={disabled}
          onClick={() => onRemove(key)}
          aria-label={`Remove line ${n}`}
          title={`Remove line ${n}`}
        >
          <Trash2 size={14} />
        </button>
      </div>
    </li>
  );
});
