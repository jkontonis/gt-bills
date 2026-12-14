"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, Plus } from "lucide-react";

export type ComboOption = { value: string; label: string; hint?: string; keywords?: string };

/**
 * Searchable single-select that also accepts free text. Works with a mouse, a keyboard and a thumb.
 * - `value` is the selected option value (or null)
 * - `text` is what is shown / typed when nothing is selected
 *
 * Carried over from the PO tracker as it is. For choosing an entry from a Reckon list (suppliers, accounts, items,
 * classes, tax codes) use SearchSelect instead: it searches on any word, shows a second line, has a clear button and
 * copes with hundreds of entries. Use this one only where free text must be accepted as well.
 */
export default function Combobox({ options, value, text, onSelect, onText, placeholder, allowCreate, createLabel, disabled, id }: {
  options: ComboOption[];
  value: string | null;
  text: string;
  onSelect: (opt: ComboOption | null) => void;
  onText: (t: string) => void;
  placeholder?: string;
  allowCreate?: boolean;
  createLabel?: (t: string) => string;
  disabled?: boolean;
  id?: string;
}) {
  const [open, setOpen] = useState(false);
  const [hi, setHi] = useState(0);
  const wrap = useRef<HTMLDivElement>(null);
  const selected = useMemo(() => options.find((o) => o.value === value) || null, [options, value]);
  const shown = selected ? selected.label : text;

  const filtered = useMemo(() => {
    const q = (selected ? "" : text).trim().toLowerCase();
    if (!q) return options.slice(0, 60);
    return options
      .map((o) => {
        const hay = `${o.label} ${o.hint || ""} ${o.keywords || ""}`.toLowerCase();
        const score = o.label.toLowerCase().startsWith(q) ? 0 : o.label.toLowerCase().includes(q) ? 1 : hay.includes(q) ? 2 : -1;
        return { o, score };
      })
      .filter((x) => x.score >= 0)
      .sort((a, b) => a.score - b.score || a.o.label.localeCompare(b.o.label))
      .slice(0, 60)
      .map((x) => x.o);
  }, [options, text, selected]);

  const canCreate = allowCreate && !selected && text.trim().length > 1 && !options.some((o) => o.label.toLowerCase() === text.trim().toLowerCase());
  const items: (ComboOption | { create: true })[] = canCreate ? [...filtered, { create: true }] : filtered;

  useEffect(() => {
    const onDoc = (e: MouseEvent) => { if (wrap.current && !wrap.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, []);
  useEffect(() => { setHi(0); }, [text, open]);

  function choose(item: ComboOption | { create: true }) {
    if ("create" in item) { onSelect(null); onText(text.trim()); setOpen(false); return; }
    onSelect(item); setOpen(false);
  }

  return (
    <div className="relative" ref={wrap}>
      <div className="relative">
        <input
          id={id}
          className="field pr-8"
          value={shown}
          placeholder={placeholder}
          disabled={disabled}
          autoComplete="off"
          onFocus={() => setOpen(true)}
          onClick={() => setOpen(true)}
          onChange={(e) => { if (selected) onSelect(null); onText(e.target.value); setOpen(true); }}
          onKeyDown={(e) => {
            if (!open && (e.key === "ArrowDown" || e.key === "Enter")) { setOpen(true); return; }
            if (e.key === "ArrowDown") { e.preventDefault(); setHi((h) => Math.min(h + 1, items.length - 1)); }
            else if (e.key === "ArrowUp") { e.preventDefault(); setHi((h) => Math.max(h - 1, 0)); }
            else if (e.key === "Enter") { if (items[hi]) { e.preventDefault(); choose(items[hi]); } }
            else if (e.key === "Escape") { setOpen(false); }
          }}
        />
        <ChevronDown size={15} className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted pointer-events-none" />
      </div>
      {open && items.length > 0 && (
        <ul className="absolute z-50 mt-1 w-full max-h-64 overflow-auto card p-1 text-sm" role="listbox">
          {items.map((item, i) => (
            "create" in item ? (
              <li key="__create" role="option" aria-selected={hi === i} onMouseDown={(e) => { e.preventDefault(); choose(item); }} onMouseEnter={() => setHi(i)}
                  className={`px-2.5 py-2 rounded-md cursor-pointer flex items-center gap-2 text-accent ${hi === i ? "bg-ink/8" : ""}`}>
                <Plus size={14} /> {createLabel ? createLabel(text.trim()) : `Use "${text.trim()}"`}
              </li>
            ) : (
              <li key={item.value} role="option" aria-selected={hi === i} onMouseDown={(e) => { e.preventDefault(); choose(item); }} onMouseEnter={() => setHi(i)}
                  className={`px-2.5 py-2 rounded-md cursor-pointer flex items-baseline gap-2 ${hi === i ? "bg-ink/8" : ""} ${item.value === value ? "text-accent" : ""}`}>
                <span className="truncate">{item.label}</span>
                {item.hint && <span className="text-muted text-xs ml-auto shrink-0">{item.hint}</span>}
              </li>
            )
          ))}
        </ul>
      )}
    </div>
  );
}
