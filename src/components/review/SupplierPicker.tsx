"use client";

/**
 * Who the bill is from: the supplier from Reckon's list, what the document itself has printed (so the two can be
 * compared at a glance), the app's best guesses while none is chosen, and a way to add a supplier Reckon does not
 * have yet.
 *
 * Choosing a supplier is not just a field change: the lines are rebuilt with that supplier's usual coding, so the
 * choice goes to the editor (editor.chooseSupplier), which saves, rebuilds and reloads, asking first when lines that
 * were edited by hand would be replaced.
 */
import SearchSelect from "@/components/ui/SearchSelect";
import Spinner from "@/components/ui/Spinner";
import { useRefData } from "@/components/shell/RefDataProvider";
import { abnLabel, formatBsb } from "./format";
import { FIELD_ID } from "./focus";
import type { BillEditor } from "./useBillEditor";

/** The most guesses offered. Past a handful they stop being guesses. */
const MAX_GUESSES = 4;

export default function SupplierPicker({ editor, invalid, disabled, onAddSupplier }: {
  editor: BillEditor;
  invalid: boolean;
  disabled: boolean;
  /** Opens the "add a supplier" dialog, with this name already filled in. */
  onAddSupplier: (name: string) => void;
}) {
  const { supplierOptions } = useRefData();
  const { detail } = editor;
  const bill = detail.bill;
  const applying = editor.busy === "supplier";
  const guesses = editor.supplierId ? [] : (detail.candidates ?? []).slice(0, MAX_GUESSES);

  const printedName = bill.supplier_name_printed?.trim() || null;
  const printedAbn = abnLabel(bill.supplier_abn_printed);
  const bsb = formatBsb(bill.bank_bsb_printed);
  const account = bill.bank_account_printed?.trim() || "";
  const payTo = [bsb ? `BSB ${bsb}` : "", account ? `account ${account}` : ""].filter(Boolean).join(", ");

  return (
    <div>
      <div className="flex items-baseline justify-between gap-3">
        <label className="label" htmlFor={FIELD_ID.supplier}>Supplier</label>
        {applying && <Spinner size={13} label="Applying this supplier's usual coding…" className="text-xs mb-1" />}
      </div>
      <SearchSelect
        id={FIELD_ID.supplier}
        options={supplierOptions}
        value={editor.supplierId}
        onChange={(listId) => { if (listId) editor.chooseSupplier(listId); }}
        placeholder="Type a few letters of the supplier's name"
        clearable={false}
        disabled={disabled}
        invalid={invalid}
        fallbackLabel={editor.supplierName(editor.supplierId) ?? undefined}
        emptyText="No supplier in Reckon matches that."
        onCreate={onAddSupplier}
        createLabel={(text) => `Add "${text}" as a new supplier in Reckon`}
        menuWidth={360}
        aria-describedby={FIELD_ID.printed}
      />

      {/* what the document says, right under what was chosen; checks about the ABN or the bank details land here */}
      <div id={FIELD_ID.printed} tabIndex={-1} className="mt-1.5 flex flex-wrap gap-x-4 gap-y-0.5 text-xs text-muted rounded outline-none focus:shadow-[0_0_0_2px_var(--accent)]">
        <span className="min-w-0 break-words">
          On the document: <span className="text-ink-2 font-medium">{printedName ?? "no supplier name was read"}</span>
        </span>
        {printedAbn && <span className="num text-ink-2">{printedAbn}</span>}
        {payTo && <span className="num">Pay to {payTo}</span>}
      </div>

      {guesses.length > 0 && (
        <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
          <span className="text-xs text-muted mr-0.5">Could be</span>
          {guesses.map((guess) => (
            <button key={guess.list_id} type="button" className="chip max-w-full" disabled={disabled} onClick={() => editor.chooseSupplier(guess.list_id)} title={`Choose ${guess.name}`}>
              <span className="text-[.86rem] font-semibold truncate">{guess.name}</span>
            </button>
          ))}
        </div>
      )}

      <div className="mt-2">
        <button type="button" className="link" disabled={disabled} onClick={() => onAddSupplier(printedName ?? "")}>
          <span className="text-xs">Not in Reckon yet? Add supplier</span>
        </button>
      </div>
    </div>
  );
}
