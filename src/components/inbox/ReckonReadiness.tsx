"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { RotateCw } from "lucide-react";
import { useStaff } from "@/components/shell/StaffProvider";
import Banner from "@/components/ui/Banner";
import Spinner from "@/components/ui/Spinner";
import { api, isAbortError } from "@/lib/api/client";
import type { ReckonStatusResponse } from "@/lib/api/types";
import { formatClock, formatDay, formatWhen } from "./format";

/**
 * Whether bills can be sent to Reckon right now, from GET /api/reckon/status.
 *
 *   checking   not known yet (the first answer has not come back): the send button waits
 *   ready      nothing in the way
 *   blocked    something is missing; `title` and `body` say what, in words for staff
 *   unknown    the question could not be answered (no connection, or this person may not see the connection):
 *              sending is NOT held back, because the server checks again and says what is wrong when it is asked to send
 */
export type Readiness =
  | { phase: "checking" }
  | { phase: "ready"; /** When a weekday's automatic copy of the lists was due and never came: worth knowing, not in the way. */ missedCopy?: string }
  | { phase: "unknown" }
  | { phase: "blocked"; title: string; body: string; /** Settings is where it gets fixed. */ inSettings: boolean; lastError: string | null };

/** Works out what, if anything, stands between the app and Reckon. `now` is the current time in milliseconds. */
export function judgeReadiness(s: ReckonStatusResponse, now: number): Readiness {
  if (!s.configured) {
    return { phase: "blocked", title: "Reckon has not been set up for this app yet", body: "The app is missing the details it needs to talk to Reckon, so nothing can be sent.", inSettings: true, lastError: null };
  }
  if (!s.connected) {
    // connected_at outlives a sign-in that Reckon has ended (run out, or revoked); only Disconnect clears it
    return s.connected_at
      ? {
          phase: "blocked",
          title: "The connection to Reckon has run out",
          body: "Reckon has ended the app's sign-in. It does that after 12 months, after 45 days without use, or when the sign-in is removed in Reckon. Bills can still be checked and approved, and they stay where they are, but nothing can be sent until an admin connects to Reckon again.",
          inSettings: true,
          lastError: null,
        }
      : { phase: "blocked", title: "Reckon is not connected", body: "Bills can be checked and approved, but nothing can be sent until Reckon is connected.", inSettings: true, lastError: null };
  }
  if (!s.file_path) {
    return { phase: "blocked", title: "No Reckon company file has been chosen", body: "The app is signed in to Reckon but does not know which company file the bills belong in.", inSettings: true, lastError: null };
  }
  if (!s.last_sync_at) {
    return s.sync_in_progress
      ? { phase: "blocked", title: "The lists from Reckon are being copied in now", body: "This takes a minute or two. Bills can be sent as soon as it has finished.", inSettings: false, lastError: null }
      : { phase: "blocked", title: "The lists from Reckon have not been copied in yet", body: "Suppliers, accounts and tax codes have to be copied from Reckon once before any bill can be sent.", inSettings: true, lastError: null };
  }
  const pausedUntil = s.paused_until ? Date.parse(s.paused_until) : NaN;
  if (!Number.isNaN(pausedUntil) && pausedUntil > now) {
    const sameDay = formatWhen(s.paused_until).split(",")[0] === formatWhen(new Date(now).toISOString()).split(",")[0];
    const until = sameDay ? formatClock(s.paused_until) : formatWhen(s.paused_until);
    return {
      phase: "blocked",
      title: `Sending to Reckon is paused until ${until}`,
      body: "Reckon gave errors several times in a row, so the app has stopped sending for now rather than keep trying.",
      inSettings: true,
      lastError: s.last_error?.trim() || null,
    };
  }
  return s.sync_job_missed_at ? { phase: "ready", missedCopy: s.sync_job_missed_at } : { phase: "ready" };
}

/**
 * Asks once when `enabled` first becomes true, and again whenever `refreshKey` changes (after a send, say) or
 * `recheck` is called. While a later answer is on its way the last one stays, so nothing flickers.
 */
export function useReckonReadiness(enabled: boolean, refreshKey: string = ""): { readiness: Readiness; recheck: () => void; rechecking: boolean } {
  const [readiness, setReadiness] = useState<Readiness>({ phase: "checking" });
  const [attempt, setAttempt] = useState(0);
  const [rechecking, setRechecking] = useState(false);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    api<ReckonStatusResponse>("/api/reckon/status", { signal: controller.signal })
      .then((status) => {
        if (!controller.signal.aborted) setReadiness(judgeReadiness(status, Date.now()));
      })
      .catch((e) => {
        if (!isAbortError(e) && !controller.signal.aborted) setReadiness({ phase: "unknown" });
      })
      .finally(() => {
        if (!controller.signal.aborted) setRechecking(false);
      });
    return () => controller.abort();
  }, [enabled, refreshKey, attempt]);

  const recheck = useCallback(() => {
    setRechecking(true);
    setAttempt((n) => n + 1);
  }, []);

  return { readiness, recheck, rechecking };
}

/** The strip shown in place of the send button while Reckon is not ready: what is missing, and who can fix it. */
export function ReckonNotReady({ readiness, recheck, rechecking }: {
  readiness: Extract<Readiness, { phase: "blocked" }>;
  recheck: () => void;
  rechecking: boolean;
}) {
  const admin = useStaff().role === "admin";
  return (
    <Banner
      kind="warn"
      title={readiness.title}
      action={
        <>
          {/* a link styled as a button gets smaller, bolder type than the real button beside it: match the button */}
          {admin && readiness.inSettings && <Link href="/settings" className="btn btn-sm text-[15px] font-normal">Open Settings</Link>}
          <button type="button" className="btn btn-sm btn-ghost" onClick={recheck} disabled={rechecking}>
            {rechecking ? <Spinner size={14} /> : <RotateCw size={14} aria-hidden="true" />} Check again
          </button>
        </>
      }
    >
      {readiness.body}
      {readiness.inSettings && (admin ? " You can sort this out in Settings." : " Ask an admin to sort this out in Settings.")}
      {/* what Reckon itself said is for the person who can act on it */}
      {admin && readiness.lastError && <span className="block mt-1 text-muted">The last thing Reckon said: {readiness.lastError}</span>}
    </Banner>
  );
}

/** Shown above the send button when the automatic morning copy of the lists from Reckon did not happen. Sending still works. */
export function ReckonCopyMissed({ due }: { due: string }) {
  const admin = useStaff().role === "admin";
  return (
    <Banner kind="warn" title="The automatic morning copy from Reckon did not happen" action={admin ? <Link href="/settings" className="btn btn-sm text-[15px] font-normal">Open Settings</Link> : undefined}>
      The app copies suppliers, accounts and tax codes from Reckon by itself at 6:05 am each weekday, and the copy due on {formatDay(due)} did not happen.
      Bills can still be sent, but anything added in Reckon since the last copy is not in the app yet.
      {admin ? " Copy the lists again in Settings, and ask whoever set up the app to check its scheduled jobs." : " Ask an admin to copy the lists again in Settings."}
    </Banner>
  );
}
