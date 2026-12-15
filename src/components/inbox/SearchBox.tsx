"use client";

import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Search, X } from "lucide-react";
import Spinner from "@/components/ui/Spinner";
import { SEARCH_MAX_LENGTH, inboxTabHref, type InboxTabId } from "./tabs";

/**
 * The search box on the In Reckon and Discarded tabs. What is typed goes into the address bar (?q=) a moment after
 * the typing stops, and the server page lists the matches; Enter searches at once, Escape clears the box.
 *
 * The server matches the supplier's name (in Reckon or as printed), the invoice number and the Ref No., ignoring case.
 *
 * Give it `key={tabId}` so that it starts afresh on each tab. It does not follow later changes to `initial`: what the
 * person is typing always wins over a page that arrives late.
 */
export default function SearchBox({ tabId, initial, label }: { tabId: InboxTabId; initial: string; label: string }) {
  const router = useRouter();
  const [value, setValue] = useState(initial);
  const [pending, startTransition] = useTransition();
  const applied = useRef(initial);

  const apply = useCallback((raw: string) => {
    const q = raw.trim().slice(0, SEARCH_MAX_LENGTH);
    if (q === applied.current) return;
    applied.current = q;
    startTransition(() => router.replace(inboxTabHref(tabId, q), { scroll: false }));
  }, [router, tabId]);

  // search a moment after the typing stops
  useEffect(() => {
    const timer = window.setTimeout(() => apply(value), 350);
    return () => window.clearTimeout(timer);
  }, [value, apply]);

  return (
    <div className="relative w-full sm:w-80" role="search">
      <label htmlFor="inbox-search" className="sr-only">{label}</label>
      <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted pointer-events-none" aria-hidden="true" />
      <input
        id="inbox-search"
        type="text"
        inputMode="search"
        enterKeyHint="search"
        autoComplete="off"
        spellCheck={false}
        maxLength={SEARCH_MAX_LENGTH}
        className="field field-sm pl-9 pr-9"
        placeholder="Supplier or Ref No."
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            apply(value);
          } else if (e.key === "Escape" && value) {
            e.preventDefault();
            setValue("");
            apply("");
          }
        }}
      />
      {pending ? (
        <Spinner size={14} className="absolute right-3 top-1/2 -translate-y-1/2 text-muted" />
      ) : value ? (
        <button
          type="button"
          className="absolute right-1 top-1/2 -translate-y-1/2 btn btn-ghost btn-sm px-1.5"
          onClick={() => { setValue(""); apply(""); }}
          aria-label="Clear the search"
        >
          <X size={14} aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}
