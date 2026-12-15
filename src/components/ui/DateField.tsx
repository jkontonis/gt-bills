"use client";

import { X } from "lucide-react";
import { formatAuDate, isIsoDate } from "@/lib/dates";

/**
 * A date box: the browser's own date picker, holding the date as yyyy-mm-dd (or null), with a clear button.
 *
 *   <label className="label" htmlFor="invoice_date">Invoice date</label>
 *   <DateField id="invoice_date" value={bill.invoice_date} onChange={(d) => set("invoice_date", d)} />
 *
 * - `value` is "yyyy-mm-dd" or null. `onChange` gets a complete date or null; a half-typed date is reported as null
 *   until it is complete, and the half-typed part stays on screen.
 * - A year typed as two digits ("26") is put in this century when the person leaves the box.
 * - The clear button always keeps its space, so the box does not change width when a date appears. It is skipped by
 *   the Tab key (Backspace clears a date from the keyboard). `clearable={false}` removes it.
 * - `min` and `max` default to 2000-01-01 and 2099-12-31. `size="sm"` is the shorter box for table rows; `invalid`
 *   outlines it in red.
 * - The box shows the date the way the browser's own language writes it, which on a computer set to US English is
 *   month first (6 December shows as 12/06/2026). So under a full-size box the date is also written out, "6 Dec 2026",
 *   which reads the same on every computer (`inWords`, on by default for size "md").
 */
export default function DateField({
  id, value, onChange, min = "2000-01-01", max = "2099-12-31", size = "md", invalid, disabled, required, clearable = true,
  autoFocus, name, className = "", onBlur, inWords,
  "aria-label": ariaLabel, "aria-labelledby": ariaLabelledBy, "aria-describedby": ariaDescribedBy,
}: {
  id?: string;
  value: string | null;
  onChange: (date: string | null) => void;
  min?: string;
  max?: string;
  size?: "md" | "sm";
  invalid?: boolean;
  disabled?: boolean;
  required?: boolean;
  clearable?: boolean;
  autoFocus?: boolean;
  name?: string;
  className?: string;
  onBlur?: (e: React.FocusEvent<HTMLInputElement>) => void;
  /** Write the date out under the box ("6 Dec 2026"). On by default for size "md". */
  inWords?: boolean;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  "aria-describedby"?: string;
}) {
  const hasValue = !!value;
  const showWords = inWords ?? size === "md";
  const row = (
    <div className={`flex items-center gap-1 ${showWords ? "" : className}`}>
      <input
        id={id}
        name={name}
        type="date"
        className={`field ${size === "sm" ? "field-sm" : ""} num min-w-0 flex-1 ${invalid ? "field-invalid" : ""}`}
        value={value ?? ""}
        min={min}
        max={max}
        disabled={disabled}
        required={required}
        autoFocus={autoFocus}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        aria-describedby={ariaDescribedBy}
        aria-invalid={invalid || undefined}
        onChange={(e) => onChange(e.target.value || null)}
        onBlur={(e) => {
          const fixed = fixShortYear(e.target.value);
          if (fixed !== e.target.value) onChange(fixed);
          onBlur?.(e);
        }}
      />
      {clearable && (
        <button
          type="button"
          tabIndex={-1}
          className={`btn btn-ghost btn-sm w-8 px-0 shrink-0 text-muted ${hasValue && !disabled ? "" : "invisible"}`}
          onClick={() => onChange(null)}
          aria-label="Clear the date"
          title="Clear the date"
        >
          <X size={14} />
        </button>
      )}
    </div>
  );
  if (!showWords) return row;
  return (
    <div className={className}>
      {row}
      {/* always one line high, so the form does not jump when a date is cleared or typed */}
      <p className="mt-1 text-xs text-muted min-h-[1rem]">{dateInWords(value)}</p>
    </div>
  );
}

/** A complete date written out the same way on every computer ("6 Dec 2026"), or "" for no date or a half-typed one. */
export function dateInWords(value: string | null | undefined): string {
  return isIsoDate(value) ? formatAuDate(value) : "";
}

/** A year typed as "26" arrives from the browser as 0026: read it as 2026. */
function fixShortYear(value: string): string {
  const m = /^00(\d{2})(-\d{2}-\d{2})$/.exec(value);
  return m ? `20${m[1]}${m[2]}` : value;
}
