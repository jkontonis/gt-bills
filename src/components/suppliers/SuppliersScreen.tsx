"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Building2, ChevronRight, NotebookPen, Search, SearchX, X } from "lucide-react";
import { useRefData } from "@/components/shell/RefDataProvider";
import { useStaff } from "@/components/shell/StaffProvider";
import { count } from "@/components/settings/when";
import Banner from "@/components/ui/Banner";
import EmptyState from "@/components/ui/EmptyState";
import { formatAbn } from "@/lib/abn";
import CopyListsPanel, { type SyncState } from "./CopyListsPanel";
import { searchSuppliers, supplierHref, type SupplierCoding } from "./search";

/** The most rows drawn at once. Searching narrows the list, so the rest are never out of reach. */
const MAX_ROWS = 300;
const SEARCH_MAX_LENGTH = 80;

export type SupplierFilter = "all" | "coded";

export interface SuppliersScreenProps {
  /** The coding saved for each supplier that has any, by Reckon ListID. */
  coding: Record<string, SupplierCoding>;
  /** The last copy from Reckon; null when the page could not find out. */
  sync: SyncState | null;
  /** The search and filter from the address (?q= and ?show=coded), so Back from a supplier returns to the same list. */
  initialSearch: string;
  initialFilter: SupplierFilter;
}

/**
 * Suppliers, at "/suppliers": every active supplier copied from Reckon, with its ABN and whether the app has coding
 * saved for it. Typing in the box narrows the list at once (name, company name or ABN); pressing a supplier opens its
 * page, where the coding is set.
 *
 * The suppliers themselves come from the lists the page frame loaded (useRefData); the page hands in what the app has
 * saved about them and when the lists were last copied. "Copy lists from Reckon" fetches the lists again.
 */
export default function SuppliersScreen({ coding, sync, initialSearch, initialFilter }: SuppliersScreenProps) {
  const router = useRouter();
  const staff = useStaff();
  const { refData, labelFor } = useRefData();
  const [query, setQuery] = useState(initialSearch);
  const [filter, setFilter] = useState<SupplierFilter>(initialFilter);
  const inputRef = useRef<HTMLInputElement>(null);

  const active = useMemo(() => refData.suppliers.filter((s) => s.is_active), [refData.suppliers]);
  const codedCount = useMemo(() => active.reduce((n, s) => n + (coding[s.list_id] ? 1 : 0), 0), [active, coding]);
  const matches = useMemo(() => {
    const found = searchSuppliers(active, query);
    return filter === "coded" ? found.filter((s) => coding[s.list_id]) : found;
  }, [active, query, filter, coding]);
  const rows = matches.length > MAX_ROWS ? matches.slice(0, MAX_ROWS) : matches;

  // Coming Back from a supplier's page, the browser can draw this screen again from what the server sent the first
  // time, before anything was typed. The address is the truth, so the search and the filter are taken from it.
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    setQuery((q.get("q") ?? "").slice(0, SEARCH_MAX_LENGTH));
    setFilter(q.get("show") === "coded" ? "coded" : "all");
  }, []);

  // Keep the search and the filter in the address, without asking the server for anything, so that Back from a
  // supplier's page (and a refresh) returns to the same list.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const q = new URLSearchParams(window.location.search);
      const text = query.trim();
      if (text) q.set("q", text);
      else q.delete("q");
      if (filter === "coded") q.set("show", "coded");
      else q.delete("show");
      const rest = q.toString();
      const href = rest ? `${window.location.pathname}?${rest}` : window.location.pathname;
      if (href !== `${window.location.pathname}${window.location.search}`) window.history.replaceState(null, "", href);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [query, filter]);

  const lastSyncError = sync?.lastSyncError?.trim() || null;
  const searching = query.trim() !== "";

  return (
    <div className="space-y-4 fade-in">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <h1 className="page-title">Suppliers</h1>
        <p className="text-sm text-muted max-sm:hidden">How each supplier&apos;s bills are coded.</p>
        <div className="ml-auto"><CopyListsPanel sync={sync} /></div>
      </div>

      {lastSyncError && !sync?.inProgress && (
        <Banner
          kind="warn"
          title="The last copy from Reckon did not finish"
          action={staff.role === "admin" ? <Link href="/settings" className="btn btn-sm">Open Settings</Link> : undefined}
        >
          {lastSyncError} The suppliers below are the ones copied before that.
        </Banner>
      )}

      {active.length === 0 ? (
        <div className="card">
          <EmptyState
            icon={Building2}
            title="No suppliers yet"
            body={
              staff.role === "admin"
                ? "Suppliers are copied from Reckon. Once Reckon is connected in Settings, press Copy lists from Reckon."
                : "Suppliers are copied from Reckon. Ask an admin to connect Reckon in Settings, then press Copy lists from Reckon."
            }
            action={staff.role === "admin" ? <Link href="/settings" className="btn btn-primary">Open Settings</Link> : undefined}
          />
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <div className="relative w-full sm:w-96" role="search">
              <label htmlFor="supplier-search" className="sr-only">Search suppliers by name or ABN</label>
              <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted pointer-events-none" aria-hidden="true" />
              <input
                ref={inputRef}
                id="supplier-search"
                type="text"
                inputMode="search"
                enterKeyHint="search"
                autoComplete="off"
                spellCheck={false}
                maxLength={SEARCH_MAX_LENGTH}
                className="field pl-9 pr-10"
                placeholder="Search by name or ABN"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape" && query) {
                    e.preventDefault();
                    setQuery("");
                  } else if (e.key === "Enter" && rows.length === 1) {
                    // one supplier left: Enter opens it
                    e.preventDefault();
                    router.push(supplierHref(rows[0].list_id));
                  }
                }}
              />
              {query && (
                <button type="button" className="absolute right-1 top-1/2 -translate-y-1/2 btn btn-ghost btn-sm px-1.5" onClick={() => { setQuery(""); inputRef.current?.focus(); }} aria-label="Clear the search">
                  <X size={14} aria-hidden="true" />
                </button>
              )}
            </div>
            <div className="fchips" role="group" aria-label="Which suppliers to show">
              <button type="button" className={`chip ${filter === "all" ? "active" : ""}`} aria-pressed={filter === "all"} onClick={() => setFilter("all")}>
                All <span className="c">{active.length}</span>
              </button>
              <button type="button" className={`chip ${filter === "coded" ? "active" : ""}`} aria-pressed={filter === "coded"} onClick={() => setFilter("coded")}>
                With coding saved <span className="c">{codedCount}</span>
              </button>
            </div>
            <p className="text-sm text-ink-2 ml-auto num" role="status" aria-live="polite">
              {searching || filter === "coded" ? (matches.length === 0 ? "No matches" : count(matches.length, "match", "matches")) : count(active.length, "supplier")}
            </p>
          </div>

          {rows.length === 0 ? (
            <div className="card">
              {searching ? (
                <EmptyState
                  icon={SearchX}
                  title={`Nothing matches “${query.trim()}”`}
                  body={filter === "coded" ? "No supplier with coding saved matches. Try All, or check the spelling." : "Check the spelling, or try part of the name or the ABN. A supplier added to Reckon recently shows here after Copy lists from Reckon."}
                  action={filter === "coded" ? <button type="button" className="btn" onClick={() => setFilter("all")}>Show all suppliers</button> : undefined}
                />
              ) : (
                <EmptyState
                  icon={NotebookPen}
                  title="No coding has been saved yet"
                  body="Open a supplier to set how its bills are coded. The app also learns as bills are approved."
                  action={<button type="button" className="btn" onClick={() => setFilter("all")}>Show all suppliers</button>}
                />
              )}
            </div>
          ) : (
            <div className="card overflow-auto sm:max-h-[calc(100dvh-15.5rem)]">
              <table className="table">
                <caption className="sr-only">Suppliers copied from Reckon</caption>
                <thead>
                  <tr>
                    <th scope="col">Supplier</th>
                    <th scope="col" className="max-sm:hidden">ABN</th>
                    <th scope="col">How bills are coded</th>
                    <th scope="col" className="w-10 max-sm:hidden"><span className="sr-only">Open</span></th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((s) => {
                    const c = coding[s.list_id] ?? null;
                    const href = supplierHref(s.list_id);
                    const account = c?.account_list_id ? labelFor("account", c.account_list_id) ?? "an account that is no longer in Reckon" : null;
                    const trading = s.company_name?.trim() && s.company_name.trim().toLowerCase() !== s.name.trim().toLowerCase() ? s.company_name.trim() : null;
                    return (
                      <tr key={s.list_id} className="cursor-pointer" onClick={(e) => { if (!(e.target as HTMLElement).closest("a")) router.push(href); }}>
                        <td className="sm:min-w-[12rem]">
                          <Link href={href} className="font-semibold text-ink hover:text-accent-2 focus-visible:underline underline-offset-2">{s.name}</Link>
                          {trading && <div className="text-xs text-muted">{trading}</div>}
                          {s.abn && <div className="text-xs text-muted num whitespace-nowrap sm:hidden">ABN {formatAbn(s.abn)}</div>}
                        </td>
                        <td className="whitespace-nowrap num text-ink-2 max-sm:hidden">{s.abn ? formatAbn(s.abn) : <span className="text-muted">None in Reckon</span>}</td>
                        <td className="sm:min-w-[11rem]">
                          {c ? (
                            <div className="flex flex-col gap-0.5">
                              <span className="pill" style={{ "--pc": "var(--ok)" } as React.CSSProperties}>{c.line_mode === "lines" ? "Every line" : "One line"}</span>
                              {account && <span className="text-xs text-ink-2">{c.line_mode === "lines" ? "Usual account: " : ""}{account}</span>}
                              {c.has_notes && <span className="text-xs text-muted">Has reading notes</span>}
                            </div>
                          ) : (
                            <span className="text-sm text-muted">Nothing saved yet</span>
                          )}
                        </td>
                        <td className="w-10 text-muted max-sm:hidden"><ChevronRight size={16} aria-hidden="true" /></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {matches.length > rows.length && (
                <p className="text-sm text-muted px-4 py-3 border-t border-line">
                  Showing the first {rows.length} of {count(matches.length, "supplier")}. Type in the search box to find the others.
                </p>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
