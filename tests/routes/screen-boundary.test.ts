/**
 * A tab pressed, a supplier opened, a search sent or a refresh must always end with the new screen drawn. In the
 * browser runs some were lost, the old screen left up for good: Next runs each as a React transition, and when the new
 * data was still arriving inside a loading boundary already on show, React kept the old screen and waited to be woken,
 * and that wake-up could be lost (components/shell/TransitionWaker explains it). A supplier opened from the list stayed
 * on the list about 1 time in 3, an inbox tab pressed about 2 times in 100, a search sent with Enter about 1 in 20.
 *
 * Two pieces in the page frame get round it, and these tests pin them down:
 *   ScreenBoundary   a boundary of its own for each screen path, so a move to another screen shows that screen's
 *                    outline at once and never waits on the wake-up (screenKey says what is another screen)
 *   TransitionWaker  a harmless update every half second, which makes React look again at a transition it had put
 *                    aside: for what stays on one screen (a tab, a search, a refresh), where an outline would blank the
 *                    screen, tab strip and all, and take the search box from under the person typing
 *
 * tools/e2e (A8, A10) opens suppliers, presses tabs and sends searches in a real browser many times over.
 */
import { Suspense, createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MemoryRepo } from "@/lib/repo/memory";

const h = vi.hoisted(() => ({ pathname: "/" as string | null, search: "", repo: null as unknown, who: null as unknown }));
vi.mock("next/navigation", () => ({
  usePathname: () => h.pathname,
  useSearchParams: () => new URLSearchParams(h.search),
  useRouter: () => ({}),
  redirect: (to: string) => {
    throw new Error(`redirect to ${to}`);
  },
  unstable_rethrow: () => {},
}));
vi.mock("@/lib/supabase/server", () => ({
  currentStaff: async () => h.who,
  supabaseAdmin: () => {
    throw new Error("there is no database in this test");
  },
  supabaseServer: async () => {
    throw new Error("there is no database in this test");
  },
}));
vi.mock("@/lib/repo", async (original) => ({
  ...(await original<typeof import("@/lib/repo")>()),
  serverRepo: () => h.repo,
}));

import ScreenBoundary from "@/components/shell/ScreenBoundary";
import ScreenOutline from "@/components/shell/ScreenOutline";
import { screenKey } from "@/components/shell/screenKey";
import TransitionWaker from "@/components/shell/TransitionWaker";
import { WAKE_EVERY_MS, startWaking } from "@/components/shell/transitionWaker";
import { createMemoryRepo, memoryStaff } from "@/lib/repo/memory";

describe("screenKey: which addresses are another screen", () => {
  it("is another screen for another path: the inbox, the supplier list and one supplier, two bills, Settings", () => {
    const keys = ["/", "/suppliers", "/suppliers/80000001-1234567890", "/suppliers/80000002-1234567890", "/bills/a", "/bills/b", "/settings"]
      .map((p) => screenKey(p));
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("copes with an address it cannot read yet", () => {
    expect(typeof screenKey(null)).toBe("string");
    expect(screenKey(null)).not.toBe(screenKey("/"));
  });
});

describe("ScreenBoundary: a boundary of its own for each screen", () => {
  function boundaryAt(pathname: string, search: string): ReactElement<{ fallback: ReactNode; children: ReactNode }> {
    h.pathname = pathname;
    h.search = search;
    const out = (ScreenBoundary as (props: { children: ReactNode }) => ReactNode)({ children: "the screen" });
    if (!isValidElement(out)) throw new Error("ScreenBoundary drew nothing");
    return out as ReactElement<{ fallback: ReactNode; children: ReactNode }>;
  }

  it("is a Suspense boundary that shows the screen's outline while the screen is on its way", () => {
    const b = boundaryAt("/", "tab=send");
    expect(b.type).toBe(Suspense);
    expect(isValidElement(b.props.fallback) && b.props.fallback.type).toBe(ScreenOutline);
    expect(b.props.children).toBe("the screen");
  });

  it("is a new boundary (a new key) for another screen: a supplier opened from the list, another bill", () => {
    const list = boundaryAt("/suppliers", "").key;
    expect(list).not.toBeNull();
    expect(boundaryAt("/suppliers/80000001-1234567890", "").key).not.toBe(list);
    expect(boundaryAt("/bills/a", "").key).not.toBe(boundaryAt("/bills/b", "").key);
    expect(boundaryAt("/", "tab=done").key).not.toBe(boundaryAt("/settings", "tab=bills").key);
  });

  it("is the same boundary for a tab, a search, a filter or a refresh, so the screen stays up while the new content comes", () => {
    const inbox = boundaryAt("/", "").key;
    for (const search of ["tab=check", "tab=send", "tab=problems", "tab=done", "tab=done&q=ironbark", "q=ironbark&tab=discarded"]) {
      expect(boundaryAt("/", search).key, search).toBe(inbox);
    }
    const settings = boundaryAt("/settings", "").key;
    for (const search of ["tab=bills", "tab=staff", "tab=log", "tab=reckon&reckon=connected"]) {
      expect(boundaryAt("/settings", search).key, search).toBe(settings);
    }
    expect(boundaryAt("/suppliers", "q=mallee&show=coded").key).toBe(boundaryAt("/suppliers", "").key);
  });
});

describe("the page frame puts every screen inside ScreenBoundary", () => {
  let repo: MemoryRepo;
  beforeEach(() => {
    repo = createMemoryRepo();
    h.repo = repo;
    const mary = memoryStaff("Mary Office");
    h.who = { staff: mary, email: mary.email };
  });

  /** The path of element types from `node` down to the element whose props.children is `target`, or null. */
  function pathTo(node: unknown, target: unknown, trail: unknown[] = []): unknown[] | null {
    if (node === null || typeof node !== "object") return null;
    if (Array.isArray(node)) {
      for (const child of node) {
        const found = pathTo(child, target, trail);
        if (found) return found;
      }
      return null;
    }
    const element = node as { type?: unknown; props?: { children?: unknown } };
    const here = [...trail, element.type];
    if (element.props?.children === target) return here;
    return pathTo(element.props?.children, target, here);
  }

  it("wraps the screen it is given, and nothing else, in ScreenBoundary", async () => {
    const screen = createElement("p", null, "the screen");
    const AppLayout = (await import("@/app/(app)/layout")).default;
    const frame = await AppLayout({ children: screen });
    const trail = pathTo(frame, screen);
    expect(trail, "the screen is drawn inside the frame").not.toBeNull();
    // the screen's own parent is ScreenBoundary: no other wrapper between them that could keep the old screen up
    expect(trail?.at(-1)).toBe(ScreenBoundary);
    expect(trail?.filter((t) => t === ScreenBoundary)).toHaveLength(1);
    expect(trail).toContain("main");
  });

  it("holds TransitionWaker, once, outside the screen (so it keeps going whichever screen is drawn)", async () => {
    const screen = createElement("p", null, "the screen");
    const AppLayout = (await import("@/app/(app)/layout")).default;
    const frame = await AppLayout({ children: screen });
    const found: unknown[][] = [];
    (function walk(node: unknown, trail: unknown[]) {
      if (node === null || typeof node !== "object") return;
      if (Array.isArray(node)) return node.forEach((child) => walk(child, trail));
      const element = node as { type?: unknown; props?: { children?: unknown } };
      if (element.type === TransitionWaker) found.push(trail);
      walk(element.props?.children, [...trail, element.type]);
    })(frame, []);
    expect(found).toHaveLength(1);
    expect(found[0]).not.toContain(ScreenBoundary);
  });
});

describe("startWaking: the nudge TransitionWaker gives React", () => {
  afterEach(() => vi.useRealTimers());

  function clock() {
    vi.useFakeTimers();
    const doc = { visibilityState: "visible" as DocumentVisibilityState };
    const timers = { setInterval: (fn: () => void, ms: number) => setInterval(fn, ms), clearInterval: (id: unknown) => clearInterval(id as number) };
    return { doc, timers };
  }

  it("wakes every half second while the page is on screen", () => {
    const { doc, timers } = clock();
    const wake = vi.fn();
    startWaking(wake, { doc, timers });
    expect(WAKE_EVERY_MS).toBe(500);
    vi.advanceTimersByTime(499);
    expect(wake).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(wake).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2000);
    expect(wake).toHaveBeenCalledTimes(5);
  });

  it("does not wake while the browser tab is in the background, and starts again when it is back", () => {
    const { doc, timers } = clock();
    const wake = vi.fn();
    startWaking(wake, { doc, timers });
    doc.visibilityState = "hidden";
    vi.advanceTimersByTime(5000);
    expect(wake).not.toHaveBeenCalled();
    doc.visibilityState = "visible";
    vi.advanceTimersByTime(500);
    expect(wake).toHaveBeenCalledTimes(1);
  });

  it("stops for good when the frame goes (signing out, say)", () => {
    const { doc, timers } = clock();
    const wake = vi.fn();
    const stop = startWaking(wake, { doc, timers });
    vi.advanceTimersByTime(1000);
    stop();
    vi.advanceTimersByTime(5000);
    expect(wake).toHaveBeenCalledTimes(2);
  });
});
