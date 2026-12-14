"use client";

import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { api, hasApiCode, isAbortError } from "@/lib/api/client";
import type { TickResponse } from "@/lib/api/types";

/**
 * Keeps the screen honest while something is still in progress: a bill on its way to Reckon, a send Reckon has not
 * confirmed yet, a document being read. Mounted once by the (app) layout; it draws nothing.
 *
 * While anything is in flight it asks the server to do its housekeeping (POST /api/reckon/tick) every 8 seconds and,
 * when the answer says something changed, calls router.refresh() so every screen shows the new state. It stops by
 * itself when nothing is left, pauses while the browser tab is hidden, never runs two calls at once, and slows to
 * every 30 seconds after a failed call.
 *
 * What screens need to do: nothing special. After starting something slow (sending bills, reading a document) call
 * router.refresh() as usual: the layout counts what is in flight again and this starts up. A screen that keeps its
 * own state and does not refresh can call nudgeInFlightWatcher() instead: the housekeeping then runs within 8
 * seconds and keeps going for as long as the server says bills are in flight.
 *
 * Because of this, router.refresh() can happen at any moment on any screen. A form must not throw away what a person
 * is typing just because fresh props arrived: reset its fields only when the record itself changed (its id or version).
 *
 * `initialInFlight` is the layout's own count: bills that are Sending or Checking with Reckon, plus documents being
 * read. Each router.refresh() hands in a fresh count.
 */
export const IN_FLIGHT_EVENT = "gt-bills:in-flight";

/** Tell the watcher that something slow has just been started, without waiting for a page refresh. */
export function nudgeInFlightWatcher(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(IN_FLIGHT_EVENT));
}

const EVERY_MS = 8_000;
/** Something was already in flight when the page opened: look sooner the first time. */
const FIRST_MS = 2_000;
const AFTER_ERROR_MS = 30_000;
/** The tick only counts bills. When the page says more is in flight than the tick does (a document is being read),
 *  the page data is fetched again every few quiet ticks, because the tick cannot say when the reading has finished. */
const QUIET_TICKS_BEFORE_REFRESH = 3;

export default function InFlightWatcher({ initialInFlight }: { initialInFlight: number }) {
  const router = useRouter();

  /** The newest count from the server-rendered layout. */
  const pageCount = useRef(initialInFlight);
  /** Set by the effect below; lets a new count or a nudge start the loop again. */
  const wake = useRef<(() => void) | null>(null);

  useEffect(() => {
    let timer: number | null = null;
    let running = false;
    let stopped = false;
    let signedOut = false;
    let quietTicks = 0;
    /** What the tick last said is still in flight; null before the first answer since waking. */
    let tickCount: number | null = null;
    let controller: AbortController | null = null;

    const wanted = () => !signedOut && (pageCount.current > 0 || (tickCount ?? 0) > 0);

    const schedule = (ms: number) => {
      if (timer !== null) window.clearTimeout(timer);
      timer = null;
      if (stopped || !wanted() || document.hidden) return;
      timer = window.setTimeout(() => { timer = null; void tick(); }, ms);
    };

    const tick = async () => {
      if (stopped || running || !wanted()) return;
      if (document.hidden) return; // picked up again when the tab is shown
      running = true;
      controller = new AbortController();
      let next = EVERY_MS;
      try {
        const answer = await api<TickResponse>("/api/reckon/tick", { method: "POST", signal: controller.signal });
        if (stopped) return;
        tickCount = Math.max(0, answer.in_flight ?? 0);
        if ((answer.changed ?? 0) > 0) {
          quietTicks = 0;
          router.refresh(); // brings every screen up to date, and a fresh page count with it
        } else if (pageCount.current > tickCount) {
          // The page knows of something the tick does not count (a document being read), or the page is out of
          // date: fetch it again now and then. The page count is only ever replaced by the layout's own figure.
          quietTicks += 1;
          if (quietTicks >= QUIET_TICKS_BEFORE_REFRESH) {
            quietTicks = 0;
            router.refresh();
          }
        } else {
          quietTicks = 0;
        }
      } catch (e) {
        if (stopped || isAbortError(e)) return;
        if (hasApiCode(e, "signed_out")) { signedOut = true; return; } // nothing more to do until the person signs in again
        next = AFTER_ERROR_MS;
      } finally {
        running = false;
        controller = null;
        if (!stopped) schedule(next);
      }
    };

    const onVisibility = () => {
      if (document.hidden) {
        if (timer !== null) window.clearTimeout(timer);
        timer = null;
      } else if (wanted() && !running && timer === null) {
        schedule(500); // back on the tab: catch up straight away
      }
    };

    wake.current = () => {
      if (stopped) return;
      signedOut = false;
      quietTicks = 0;
      if (!running && timer === null) schedule(EVERY_MS);
    };
    const onNudge = () => {
      // assume one thing is in flight until the next answer from the server says otherwise
      tickCount = Math.max(tickCount ?? 0, 1);
      wake.current?.();
    };

    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener(IN_FLIGHT_EVENT, onNudge);
    schedule(FIRST_MS);

    return () => {
      stopped = true;
      wake.current = null;
      if (timer !== null) window.clearTimeout(timer);
      controller?.abort();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener(IN_FLIGHT_EVENT, onNudge);
    };
  }, [router]);

  // A fresh count from the layout (after any router.refresh()): take it, and start up again if there is work.
  useEffect(() => {
    pageCount.current = initialInFlight;
    if (initialInFlight > 0) wake.current?.();
  }, [initialInFlight]);

  return null;
}
