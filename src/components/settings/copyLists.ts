"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { api, apiErrorMessage, hasApiCode, isAbortError } from "@/lib/api/client";
import type { SyncResponse, TickResponse } from "@/lib/api/types";
import { describeCounts } from "./reckonSteps";

/**
 * "Copy lists from Reckon" (POST /api/reckon/sync), shared by Settings and the Suppliers screen.
 *
 *   const lists = useCopyLists();
 *   <button disabled={lists.busy} onClick={() => void lists.copy().then((outcome) => ...say what happened...)}>
 *
 * `copy()` never throws and never runs twice at once (a second call while one is running answers null). It answers:
 *   done      the lists were copied; `text` says how many of each. The page data has been asked for again, so every
 *             screen sees the new lists.
 *   pending   Reckon is still working on it; the server finishes the copy later (see useWhilePending below).
 *   failed    nothing was copied; `text` is the server's own sentence.
 */
export type CopyOutcome =
  | { kind: "done"; text: string; counts: SyncResponse["counts"] }
  | { kind: "pending"; text: string }
  | { kind: "failed"; text: string };

const FAILED_FALLBACK = "The lists could not be copied from Reckon. Try again in a few minutes.";

export function useCopyLists(): { busy: boolean; last: CopyOutcome | null; copy: () => Promise<CopyOutcome | null>; clear: () => void } {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [last, setLast] = useState<CopyOutcome | null>(null);
  const running = useRef(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const copy = useCallback(async (): Promise<CopyOutcome | null> => {
    if (running.current) return null;
    running.current = true;
    setBusy(true);
    setLast(null);
    let outcome: CopyOutcome;
    try {
      const res = await api<SyncResponse>("/api/reckon/sync", { method: "POST" });
      if (res.pending) {
        outcome = { kind: "pending", text: res.message?.trim() || "Reckon is still working on it." };
      } else if (res.ok) {
        outcome = { kind: "done", counts: res.counts, text: res.counts ? `Copied ${describeCounts(res.counts)} from Reckon.` : res.message?.trim() || "The lists were copied from Reckon." };
      } else {
        outcome = { kind: "failed", text: res.message?.trim() || FAILED_FALLBACK };
      }
    } catch (e) {
      outcome = { kind: "failed", text: isAbortError(e) ? FAILED_FALLBACK : apiErrorMessage(e, FAILED_FALLBACK) };
    }
    running.current = false;
    if (mounted.current) {
      setBusy(false);
      setLast(outcome);
    }
    // the lists are loaded once for every screen (the page frame): fetch them again so the new ones are in use
    if (outcome.kind === "done") router.refresh();
    return outcome;
  }, [router]);

  const clear = useCallback(() => setLast(null), []);

  return { busy, last, copy, clear };
}

const EVERY_MS = 8_000;
const FIRST_MS = 3_000;

/**
 * While Reckon is still working on a copy of the lists (`active`), asks the server every 8 seconds to collect the
 * answer (POST /api/reckon/tick, the same housekeeping the page frame runs while bills are being sent) and then calls
 * `check`, where the screen looks again at where things stand. Pauses while the browser tab is hidden, never runs two
 * rounds at once, and stops when `active` turns false or the screen is left.
 */
export function useWhilePending(active: boolean, check: () => void | Promise<void>): void {
  const checkRef = useRef(check);
  useEffect(() => { checkRef.current = check; });

  useEffect(() => {
    if (!active) return;
    let stopped = false;
    let running = false;
    let timer: number | null = null;
    const controller = new AbortController();

    const schedule = (ms: number) => {
      if (timer !== null) window.clearTimeout(timer);
      timer = null;
      if (stopped || document.hidden) return;
      timer = window.setTimeout(() => { timer = null; void round(); }, ms);
    };

    const round = async () => {
      if (stopped || running || document.hidden) return;
      running = true;
      try {
        try {
          await api<TickResponse>("/api/reckon/tick", { method: "POST", signal: controller.signal });
        } catch (e) {
          if (stopped || isAbortError(e)) return;
          if (hasApiCode(e, "signed_out")) { stopped = true; return; } // nothing more to do until the person signs in again
          // any other failure: look again anyway, the scheduled job may have collected the answer
        }
        if (stopped) return;
        try {
          await checkRef.current();
        } catch {
          // the screen reports its own failures
        }
      } finally {
        running = false;
        if (!stopped) schedule(EVERY_MS);
      }
    };

    const onVisibility = () => {
      if (document.hidden) {
        if (timer !== null) window.clearTimeout(timer);
        timer = null;
      } else if (!running && timer === null) {
        schedule(500);
      }
    };

    document.addEventListener("visibilitychange", onVisibility);
    schedule(FIRST_MS);
    return () => {
      stopped = true;
      if (timer !== null) window.clearTimeout(timer);
      controller.abort();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [active]);
}
