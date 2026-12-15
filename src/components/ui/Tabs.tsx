"use client";

import { Suspense, useState, useTransition } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";

export interface TabItem {
  /** The value that goes in the address bar: ?tab=<id>. */
  id: string;
  label: string;
  /** Shown in a small badge beside the label. Leave out (or null) for no badge; 0 is shown as a quiet 0. */
  count?: number | null;
  /** Makes the badge red even when the tab is not the open one: something under this tab needs a person. */
  attention?: boolean;
}

interface TabsProps {
  tabs: TabItem[];
  /** The name in the address bar. Default "tab". */
  param?: string;
  /** The tab that is open when the address names none. Default: the first tab. */
  defaultTab?: string;
  /** Parameters to remove from the address when a tab is pressed (a page number, a selection). */
  drop?: string[];
  /** Add a history entry for each tab pressed, instead of replacing the current one. */
  push?: boolean;
  /** Names the strip for screen readers, e.g. "Bills". */
  label?: string;
  className?: string;
}

/**
 * A strip of tabs kept in the address bar, so a tab can be bookmarked, survives a refresh, and the server page can
 * read it. Each tab is a link; the page reads the same parameter and shows that tab's content.
 *
 *   // page.tsx (server)
 *   const { tab } = await searchParams;
 *   const open = billTab(tab);                       // lib/status
 *   <Tabs label="Bills" tabs={BILL_TABS.map((t) => ({ id: t.id, label: t.label, count: countForTab(counts, t.id) }))} />
 *
 * - The default tab has a clean address (no parameter); the others add ?tab=<id>. An unknown value in the address
 *   shows the default tab as open.
 * - Every other parameter in the address is kept when a tab is pressed, except those named in `drop`.
 * - The pressed tab lights up at once and its badge pulses while the server works; the page underneath stays on
 *   screen until the new content is ready, so nothing jumps. (Now and then React would leave a press waiting for
 *   good, the old tab's screen up under the lit tab: components/shell/TransitionWaker, in the page frame, sees to it.)
 * - Pressing a tab replaces the history entry, so Back leaves the screen rather than stepping through tabs (`push`
 *   changes that). Ctrl-click and middle-click open the tab in a new browser tab, as with any link.
 * - On a narrow screen the strip scrolls sideways rather than wrapping.
 */
export default function Tabs(props: TabsProps) {
  // Reading the address needs a Suspense boundary; until it is known, the default tab is shown as open.
  return (
    <Suspense fallback={<Strip {...props} pathname="" query="" active={props.defaultTab ?? props.tabs[0]?.id ?? ""} />}>
      <FromAddress {...props} />
    </Suspense>
  );
}

function FromAddress(props: TabsProps) {
  const pathname = usePathname();
  const search = useSearchParams();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [target, setTarget] = useState<string | null>(null);

  const param = props.param ?? "tab";
  const fallback = props.defaultTab ?? props.tabs[0]?.id ?? "";
  const wanted = search.get(param);
  const fromAddress = wanted && props.tabs.some((t) => t.id === wanted) ? wanted : fallback;
  const active = pending && target ? target : fromAddress;

  return (
    <Strip
      {...props}
      pathname={pathname}
      query={search.toString()}
      active={active}
      loading={pending ? target : null}
      onPick={(id, href) => {
        if (id === fromAddress && !pending) return;
        setTarget(id);
        startTransition(() => {
          if (props.push) router.push(href, { scroll: false });
          else router.replace(href, { scroll: false });
        });
      }}
    />
  );
}

function Strip({ tabs, param = "tab", defaultTab, drop, push, label, className = "", pathname, query, active, loading, onPick }: TabsProps & {
  pathname: string;
  query: string;
  active: string;
  loading?: string | null;
  onPick?: (id: string, href: string) => void;
}) {
  const fallback = defaultTab ?? tabs[0]?.id ?? "";
  const hrefFor = (id: string) => {
    const q = new URLSearchParams(query);
    for (const name of drop ?? []) q.delete(name);
    if (id === fallback) q.delete(param);
    else q.set(param, id);
    const s = q.toString();
    if (!pathname) return s ? `?${s}` : "?";
    return s ? `${pathname}?${s}` : pathname;
  };
  return (
    <nav className={`tabs ${className}`} aria-label={label ?? "Sections"} aria-busy={loading ? true : undefined}>
      {tabs.map((t) => {
        const isActive = t.id === active;
        const href = hrefFor(t.id);
        const showCount = t.count !== undefined && t.count !== null;
        return (
          <Link
            key={t.id}
            href={href}
            replace={!push}
            scroll={false}
            prefetch={false}
            className={`${isActive ? "active" : ""} ${loading === t.id ? "loading" : ""}`}
            aria-current={isActive ? "page" : undefined}
            onClick={(e) => {
              if (!onPick) return;
              // leave "open in a new tab" and friends to the browser
              if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
              e.preventDefault();
              onPick(t.id, href);
            }}
          >
            <span>{t.label}</span>
            {showCount && <span className={`c ${t.attention && (t.count ?? 0) > 0 ? "attn" : ""}`}>{t.count}</span>}
          </Link>
        );
      })}
    </nav>
  );
}
