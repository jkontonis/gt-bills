"use client";

import { useEffect, useRef, useState } from "react";
import { dollarsToCents, formatMoney } from "@/lib/money";

/**
 * A box for a dollar amount. It shows dollars ("1,234.50") and holds whole cents (123450), the way every amount is
 * kept in the app.
 *
 *   <label className="label" htmlFor="total">Total including GST</label>
 *   <MoneyInput id="total" value={bill.total_cents} onChange={(cents) => set("total_cents", cents)} />
 *
 * - `value` is cents or null (an empty box). `onChange` is called while the person types, with the cents for what is
 *   in the box so far, or null when the box is empty or is not an amount yet.
 * - Accepts "1234.5", "1,234.50", "$12", "-12" and "(12.00)". What the person typed is never rewritten while they are
 *   typing; the tidy form ("1,234.50") appears when they leave the box or press Enter.
 * - Something that is not an amount ("12x") stays in the box, outlined in red, and the value is null until it is fixed.
 * - `allowNegative={false}` for amounts that can never be below zero; a minus amount is then treated as not an amount.
 * - Right-aligned with tabular figures. Fills its container: set the width with `className` ("w-32") or a grid column.
 *   `size="sm"` is the shorter box for table rows. `invalid` outlines it in red for a failed check from the server.
 * - A change to `value` from outside (a reload, a recalculation) replaces what is shown, unless the person is in the
 *   middle of typing that very amount. When one form is reused for a different bill, give the form a `key` (the bill
 *   id) so every box starts afresh.
 */
export default function MoneyInput({
  id, value, onChange, allowNegative = true, size = "md", invalid, disabled, readOnly, required, autoFocus, name,
  placeholder = "0.00", className = "", onBlur, onFocus,
  "aria-label": ariaLabel, "aria-labelledby": ariaLabelledBy, "aria-describedby": ariaDescribedBy,
}: {
  id?: string;
  value: number | null;
  onChange: (cents: number | null) => void;
  allowNegative?: boolean;
  size?: "md" | "sm";
  invalid?: boolean;
  disabled?: boolean;
  readOnly?: boolean;
  required?: boolean;
  autoFocus?: boolean;
  name?: string;
  placeholder?: string;
  className?: string;
  onBlur?: (e: React.FocusEvent<HTMLInputElement>) => void;
  onFocus?: (e: React.FocusEvent<HTMLInputElement>) => void;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  "aria-describedby"?: string;
}) {
  const [text, setText] = useState(() => show(value));
  const [focused, setFocused] = useState(false);
  const textRef = useRef(text);
  const focusedRef = useRef(false);

  function put(next: string) {
    textRef.current = next;
    setText(next);
  }

  // The value changed from outside: show it, unless it is simply what the person is typing right now.
  useEffect(() => {
    const typed = read(textRef.current, allowNegative);
    if (focusedRef.current && typed.cents === value) return;
    if (!focusedRef.current && typed.bad && value === null) return; // keep "12x" on show until it is fixed
    const next = show(value);
    if (next !== textRef.current) {
      textRef.current = next;
      setText(next);
    }
  }, [value, allowNegative]);

  const current = read(text, allowNegative);
  const bad = !focused && current.bad;

  /** Swap what was typed for the tidy form of the amount it stands for. */
  function tidy() {
    const typed = read(textRef.current, allowNegative);
    if (typed.bad) return;
    const next = show(typed.cents);
    if (next !== textRef.current) put(next);
  }

  return (
    <input
      id={id}
      name={name}
      type="text"
      inputMode={allowNegative ? "text" : "decimal"}
      autoComplete="off"
      autoCorrect="off"
      spellCheck={false}
      enterKeyHint="done"
      className={`field ${size === "sm" ? "field-sm" : ""} text-right num ${invalid || bad ? "field-invalid" : ""} ${className}`}
      value={text}
      placeholder={placeholder}
      disabled={disabled}
      readOnly={readOnly}
      required={required}
      autoFocus={autoFocus}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      aria-describedby={ariaDescribedBy}
      aria-invalid={invalid || bad || undefined}
      title={bad ? "This is not an amount. Type it like 1,234.50" : undefined}
      onChange={(e) => {
        const next = e.target.value;
        put(next);
        const typed = read(next, allowNegative);
        if (typed.cents !== value) onChange(typed.cents);
      }}
      onFocus={(e) => {
        focusedRef.current = true;
        setFocused(true);
        if (!readOnly) e.currentTarget.select(); // typing replaces the old amount
        onFocus?.(e);
      }}
      onBlur={(e) => {
        focusedRef.current = false;
        setFocused(false);
        tidy();
        onBlur?.(e);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") tidy(); // the form still gets the Enter
      }}
    />
  );
}

/** Cents as they are shown in the box: "1,234.50", "-12.00", "" for nothing. */
function show(cents: number | null | undefined): string {
  if (cents === null || cents === undefined || !Number.isFinite(cents)) return "";
  const body = formatMoney(Math.abs(cents)).replace(/[^0-9.,]/g, "");
  if (!body) return "";
  return cents < 0 ? `-${body}` : body;
}

/** What the text in the box stands for. `bad` means there is text and it is not an acceptable amount. */
function read(text: string, allowNegative: boolean): { cents: number | null; bad: boolean } {
  const t = text.trim();
  if (!t) return { cents: null, bad: false };
  const cents = dollarsToCents(t);
  if (cents === null) return { cents: null, bad: true };
  if (cents < 0 && !allowNegative) return { cents: null, bad: true };
  return { cents, bad: false };
}
