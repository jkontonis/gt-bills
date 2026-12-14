"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, Plus, X } from "lucide-react";

/** One choice. The same shape as Combobox's option, so one list of options feeds either. */
export interface SelectOption {
  value: string;
  label: string;
  /** A second, quieter line under the label: the account type, the ABN. It is searched too. */
  hint?: string;
  /** Extra words to search on that are not shown: an account number, a trading name. */
  keywords?: string;
}

/**
 * Pick one entry from a long list (hundreds of suppliers or accounts) by typing a few letters. Use this for anything
 * that comes from Reckon. (Combobox is the older control that also accepts free text; this one only ever holds an
 * entry from the list, or nothing.)
 *
 *   const { supplierOptions, supplierById } = useRefData();
 *   <label className="label" htmlFor="supplier">Supplier</label>
 *   <SearchSelect id="supplier" options={supplierOptions} value={bill.supplier_list_id}
 *                 onChange={(listId) => set("supplier_list_id", listId)}
 *                 fallbackLabel={labelFor("supplier", bill.supplier_list_id) ?? undefined} />
 *
 * - `value` is the chosen option's value, or null. `onChange(value, option)` gets null when the box is cleared.
 * - Typing filters on every word, in any order, across the label, the hint and the keywords ("poultry baiada" finds
 *   "Baiada Poultry"). The best matches come first; at most 80 rows are drawn, with a line saying how many more
 *   there are.
 * - Keyboard: type to search; Down and Up move; Enter chooses; Tab chooses the lit row when something was typed, then
 *   moves on; Escape closes the list and puts the old choice back (it does not close a dialog the box is in).
 *   Tabbing into the box does not open the list, so a form can be tabbed through quickly; typing or Down opens it.
 * - A clear button (the cross) shows when something is chosen; `clearable={false}` removes it. Deleting all the text
 *   and leaving the box also clears it.
 * - `fallbackLabel` is what to show when `value` is not among the options, typically an entry that has been made
 *   inactive in Reckon since the bill was coded (the options hold active entries only).
 * - `onCreate` adds a last row, "Add ...", when what was typed is not in the list; `createLabel` words it.
 * - The list is drawn above everything else (it is not cut off by a scrolling table or a dialog) and flips above the
 *   box when there is no room below. `menuWidth` is its least width in pixels (default 280), so a narrow table cell
 *   still gets a readable list.
 * - `size="sm"` is the shorter box for table rows; `invalid` outlines it in red.
 */
export default function SearchSelect({
  id, options, value, onChange, placeholder = "Type to search", disabled, clearable = true, size = "md", invalid,
  fallbackLabel, emptyText, onCreate, createLabel, menuWidth = 280, autoFocus, className = "",
  "aria-label": ariaLabel, "aria-labelledby": ariaLabelledBy, "aria-describedby": ariaDescribedBy,
}: {
  id?: string;
  options: SelectOption[];
  value: string | null;
  onChange: (value: string | null, option: SelectOption | null) => void;
  placeholder?: string;
  disabled?: boolean;
  clearable?: boolean;
  size?: "md" | "sm";
  invalid?: boolean;
  fallbackLabel?: string;
  emptyText?: string;
  onCreate?: (text: string) => void;
  createLabel?: (text: string) => string;
  menuWidth?: number;
  autoFocus?: boolean;
  className?: string;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  "aria-describedby"?: string;
}) {
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const [open, setOpen] = useState(false);
  /** null: nothing typed since the box was entered (it shows the current choice). */
  const [query, setQuery] = useState<string | null>(null);
  /** The row lit by the keyboard or the mouse; null until one of them moves it (see `hi` below). */
  const [moved, setMoved] = useState<number | null>(null);
  const [pos, setPos] = useState<Placement | null>(null);
  /** True once this visit to the box has ended in a choice or a clear, so leaving it changes nothing more. */
  const settled = useRef(false);

  const byValue = useMemo(() => lookupFor(options), [options]);
  const selected = value !== null ? byValue.get(value) ?? null : null;
  const selectedLabel = selected ? selected.label : value !== null ? fallbackLabel ?? "No longer in the list" : "";

  const typed = (query ?? "").trim();
  const results = useMemo(() => (open ? search(options, typed) : EMPTY), [open, options, typed]);
  const rows = useMemo(() => {
    const shown = results.slice(0, MAX_ROWS);
    // nothing typed and the current choice is further down than the list goes: put it on top so it can be seen
    if (!typed && selected && !shown.includes(selected)) shown.unshift(selected);
    return shown;
  }, [results, typed, selected]);
  const hidden = Math.max(0, results.length - rows.length);
  const canCreate = !!onCreate && typed.length > 1 && !options.some((o) => o.label.trim().toLowerCase() === typed.toLowerCase());
  const count = rows.length + (canCreate ? 1 : 0);
  // Until it is moved, the lit row is the current choice (nothing typed), the best match (something typed), or no row
  // at all (the text was deleted: Enter then clears the box rather than picking the first entry).
  const resting = query === null ? Math.max(0, selected ? rows.indexOf(selected) : 0) : typed ? 0 : -1;
  const hi = Math.min(count - 1, moved ?? resting);

  const close = useCallback(() => {
    setOpen(false);
    setQuery(null);
    setMoved(null);
  }, []);

  function openList() {
    if (disabled || open) return;
    setMoved(null);
    setOpen(true);
  }

  function choose(index: number) {
    if (index < 0 || index >= count) return;
    settled.current = true;
    if (index >= rows.length) {
      onCreate?.(typed);
    } else {
      const option = rows[index];
      if (option.value !== value) onChange(option.value, option);
    }
    close();
  }

  function clear() {
    settled.current = true;
    if (value !== null) onChange(null, null);
    close();
  }

  // Keep the list glued to the box while anything scrolls or resizes.
  useLayoutEffect(() => {
    if (!open) { setPos(null); return; }
    let frame = 0;
    const place = () => {
      const el = inputRef.current;
      if (!el) return;
      const next = placementFor(el.getBoundingClientRect(), menuWidth);
      if (!next) { close(); return; } // the box has scrolled out of sight
      setPos((prev) => (prev && samePlacement(prev, next) ? prev : next));
    };
    const later = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(place); };
    place();
    window.addEventListener("resize", later);
    window.addEventListener("scroll", later, true);
    window.visualViewport?.addEventListener("resize", later);
    window.visualViewport?.addEventListener("scroll", later);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", later);
      window.removeEventListener("scroll", later, true);
      window.visualViewport?.removeEventListener("resize", later);
      window.visualViewport?.removeEventListener("scroll", later);
    };
  }, [open, menuWidth, close]);

  // Keep the lit row in view when it is moved with the keyboard.
  useEffect(() => {
    if (!open || hi < 0) return;
    const list = listRef.current;
    const row = list?.querySelector<HTMLElement>(`[data-row="${hi}"]`);
    if (!list || !row) return;
    if (row.offsetTop < list.scrollTop) list.scrollTop = row.offsetTop;
    else if (row.offsetTop + row.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = row.offsetTop + row.offsetHeight - list.clientHeight;
  }, [hi, open, pos]);

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (disabled) return;
    switch (e.key) {
      case "ArrowDown":
      case "ArrowUp": {
        e.preventDefault();
        if (!open) { openList(); return; }
        if (count === 0) return;
        const step = e.key === "ArrowDown" ? 1 : -1;
        setMoved(Math.min(count - 1, Math.max(0, hi + step)));
        return;
      }
      case "PageDown":
      case "PageUp": {
        if (!open || count === 0) return;
        e.preventDefault();
        const step = e.key === "PageDown" ? 8 : -8;
        setMoved(Math.min(count - 1, Math.max(0, hi + step)));
        return;
      }
      case "Enter": {
        if (!open) return; // the form gets it
        e.preventDefault();
        if (hi >= 0 && hi < count) choose(hi);
        else if (query !== null && !typed && clearable) clear(); // the text was deleted: Enter empties the box
        else close();
        return;
      }
      case "Tab": {
        // moving on after typing (or after moving to a row) takes the lit row, as a ledger program does
        if (open && (typed || moved !== null) && hi >= 0 && hi < count) choose(hi);
        return;
      }
      case "Escape": {
        if (!open) return;
        e.preventDefault();
        e.stopPropagation(); // do not close the dialog this box sits in as well
        close();
        return;
      }
    }
  }

  const showClear = clearable && value !== null && !disabled;
  const activeId = open && hi >= 0 && hi < count ? `${listId}-${hi}` : undefined;

  return (
    <div className={`relative ${className}`}>
      <input
        ref={inputRef}
        id={id}
        type="text"
        role="combobox"
        aria-expanded={open}
        aria-controls={listId}
        aria-haspopup="listbox"
        aria-autocomplete="list"
        aria-activedescendant={activeId}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        aria-describedby={ariaDescribedBy}
        aria-invalid={invalid || undefined}
        className={`field ${size === "sm" ? "field-sm" : ""} pr-8 text-ellipsis ${invalid ? "field-invalid" : ""}`}
        value={query ?? selectedLabel}
        title={query === null && selectedLabel ? selectedLabel : undefined}
        placeholder={placeholder}
        disabled={disabled}
        autoFocus={autoFocus}
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        onChange={(e) => {
          settled.current = false;
          setQuery(e.target.value);
          setMoved(null);
          setOpen(true);
        }}
        onFocus={(e) => e.currentTarget.select()}
        onMouseDown={(e) => {
          if (disabled) return;
          // first click: take the keyboard and select the text, so typing replaces the old choice
          if (document.activeElement !== e.currentTarget) {
            e.preventDefault();
            e.currentTarget.focus();
            e.currentTarget.select();
          }
          openList();
        }}
        onBlur={() => {
          // text deleted and the box left: that is a clear
          if (!settled.current && query !== null && !typed && clearable && value !== null) onChange(null, null);
          settled.current = false;
          close();
        }}
        onKeyDown={onKeyDown}
      />
      {showClear ? (
        <button
          type="button"
          tabIndex={-1}
          className="absolute right-1 top-1/2 -translate-y-1/2 h-7 w-7 inline-flex items-center justify-center rounded-md text-muted hover:text-ink hover:bg-ink/8"
          aria-label="Clear"
          title="Clear"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => { clear(); inputRef.current?.focus(); }}
        >
          <X size={14} />
        </button>
      ) : (
        <ChevronDown size={15} className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted pointer-events-none" aria-hidden="true" />
      )}
      {open && pos && createPortal(
        <div
          className="card search-menu fade-in"
          style={{ position: "fixed", left: pos.left, width: pos.width, top: pos.top, bottom: pos.bottom, maxHeight: pos.maxHeight }}
          onMouseDown={(e) => e.preventDefault() /* keep the keyboard in the box while the list is clicked or scrolled */}
        >
          <ul ref={listRef} id={listId} role="listbox" className="search-menu-list">
            {rows.map((o, i) => (
              <li
                key={o.value}
                id={`${listId}-${i}`}
                data-row={i}
                role="option"
                aria-selected={o.value === value}
                className={`search-menu-row ${hi === i ? "lit" : ""}`}
                onMouseMove={() => { if (hi !== i) setMoved(i); }}
                onClick={() => choose(i)}
              >
                <span className="min-w-0 flex-1">
                  <span className="block break-words">{o.label}</span>
                  {o.hint && <span className="block truncate text-xs text-muted">{o.hint}</span>}
                </span>
                {o.value === value && <Check size={14} className="text-accent shrink-0 mt-1" aria-hidden="true" />}
              </li>
            ))}
            {canCreate && (
              <li
                id={`${listId}-${rows.length}`}
                data-row={rows.length}
                role="option"
                aria-selected={false}
                className={`search-menu-row text-accent ${hi === rows.length ? "lit" : ""}`}
                onMouseMove={() => { if (hi !== rows.length) setMoved(rows.length); }}
                onClick={() => choose(rows.length)}
              >
                <Plus size={14} className="shrink-0 mt-1" aria-hidden="true" />
                <span className="min-w-0 flex-1 break-words">{createLabel ? createLabel(typed) : `Add "${typed}"`}</span>
              </li>
            )}
          </ul>
          {rows.length === 0 && (
            <div className="px-3 py-3 text-sm text-muted">
              {typed ? emptyText ?? `Nothing in the list matches "${typed}".` : "There is nothing in this list yet."}
            </div>
          )}
          {hidden > 0 && (
            <div className="px-3 py-1.5 text-xs text-muted border-t border-line">
              Showing the first {rows.length} of {results.length}. Keep typing to narrow it down.
            </div>
          )}
        </div>,
        document.body,
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------------

const MAX_ROWS = 80;
const EMPTY: SelectOption[] = [];

/** One lookup and one search index per list of options, shared by every box that is given the same list. */
const lookups = new WeakMap<SelectOption[], Map<string, SelectOption>>();
const indexes = new WeakMap<SelectOption[], Indexed[]>();

interface Indexed {
  option: SelectOption;
  label: string; // lower case
  words: string[]; // the label's words, lower case
  hay: string; // everything that can be searched, lower case
}

function lookupFor(options: SelectOption[]): Map<string, SelectOption> {
  let map = lookups.get(options);
  if (!map) {
    map = new Map(options.map((o) => [o.value, o]));
    lookups.set(options, map);
  }
  return map;
}

function indexFor(options: SelectOption[]): Indexed[] {
  let index = indexes.get(options);
  if (!index) {
    index = options.map((option) => {
      const label = fold(option.label);
      return { option, label, words: label.split(/[^a-z0-9]+/).filter(Boolean), hay: fold(`${option.label} ${option.hint ?? ""} ${option.keywords ?? ""}`) };
    });
    indexes.set(options, index);
  }
  return index;
}

/** Lower case, without accents, so "cafe" finds "Café". */
function fold(s: string): string {
  return s.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

/**
 * The options that contain every typed word, best first: the label starts with what was typed, then a word of the
 * label starts with the first typed word, then the label contains it, then a match only in the hint or keywords.
 * Within each group the list's own order is kept.
 */
function search(options: SelectOption[], typed: string): SelectOption[] {
  const q = fold(typed).trim();
  if (!q) return options;
  const terms = q.split(/\s+/);
  const groups: SelectOption[][] = [[], [], [], []];
  for (const entry of indexFor(options)) {
    let all = true;
    for (const term of terms) {
      if (!entry.hay.includes(term)) { all = false; break; }
    }
    if (!all) continue;
    const rank = entry.label.startsWith(q) ? 0 : entry.words.some((w) => w.startsWith(terms[0])) ? 1 : entry.label.includes(terms[0]) ? 2 : 3;
    groups[rank].push(entry.option);
  }
  return groups[0].concat(groups[1], groups[2], groups[3]);
}

interface Placement {
  left: number;
  width: number;
  top?: number;
  bottom?: number;
  maxHeight: number;
}

/** Where the list goes for a box at `box` (viewport coordinates): under it, or above when there is more room there. */
function placementFor(box: DOMRect, minWidth: number): Placement | null {
  // A fixed element is placed against the layout viewport (the root element's client box); what can be seen of it is
  // the visual viewport, which is smaller while a phone's keyboard is up.
  const layoutHeight = document.documentElement.clientHeight || window.innerHeight;
  const vv = window.visualViewport;
  const viewTop = vv ? vv.offsetTop : 0;
  const viewBottom = vv ? vv.offsetTop + vv.height : layoutHeight;
  const viewWidth = document.documentElement.clientWidth || window.innerWidth;
  if (box.bottom < viewTop || box.top > viewBottom) return null;

  const gap = 4;
  const margin = 8;
  const below = viewBottom - box.bottom - gap - margin;
  const above = box.top - viewTop - gap - margin;
  const goAbove = below < 220 && above > below;
  const width = Math.min(Math.max(box.width, minWidth), viewWidth - margin * 2);
  const left = Math.max(margin, Math.min(box.left, viewWidth - margin - width));
  const maxHeight = Math.max(120, Math.min(380, goAbove ? above : below));
  return goAbove
    ? { left, width, bottom: layoutHeight - box.top + gap, maxHeight }
    : { left, width, top: box.bottom + gap, maxHeight };
}

function samePlacement(a: Placement, b: Placement): boolean {
  return a.left === b.left && a.width === b.width && a.top === b.top && a.bottom === b.bottom && a.maxHeight === b.maxHeight;
}
