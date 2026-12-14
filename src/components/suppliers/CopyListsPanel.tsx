"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { RefreshCw } from "lucide-react";
import { useCopyLists, useWhilePending } from "@/components/settings/copyLists";
import { formatWhen } from "@/components/settings/when";
import Spinner from "@/components/ui/Spinner";
import { useToast } from "@/components/ui/Toast";

/** What the Suppliers page knows about the last copy from Reckon; null when it could not find out. */
export interface SyncState {
  lastSyncAt: string | null;
  lastSyncError: string | null;
  /** Reckon is still working on a copy right now. */
  inProgress: boolean;
}

/** Rounds to keep looking when the page cannot tell whether Reckon has finished. */
const BLIND_ROUNDS = 3;

/**
 * "Copy lists from Reckon" with the time of the last copy, for the top of the Suppliers screen.
 *
 * Pressing it sends POST /api/reckon/sync (which can take a minute or two) and says how it went in a toast. When
 * Reckon answers "still working", the panel says so and keeps the page up to date until the copy has finished: every
 * 8 seconds it has the server collect the answer and fetches the page data again.
 *
 * `sync` comes from the server page, so it is fresh after every router.refresh().
 */
export default function CopyListsPanel({ sync }: { sync: SyncState | null }) {
  const router = useRouter();
  const { toast } = useToast();
  const lists = useCopyLists();
  /** Reckon said "still working" to a copy started here, and the page data has not shown it finishing yet. */
  const [started, setStarted] = useState(false);
  const blindRounds = useRef(0);
  /** The time of the last copy when this one was started, to notice a copy that finished before the page looked. */
  const startedWith = useRef<string | null>(null);
  const inProgress = !!sync?.inProgress;
  const lastSyncAt = sync?.lastSyncAt ?? null;
  const lastSyncError = sync?.lastSyncError?.trim() || null;
  const pending = inProgress || started;

  async function copy() {
    const before = lastSyncAt;
    const outcome = await lists.copy();
    if (!outcome) return;
    if (outcome.kind === "done") {
      toast({ kind: "ok", text: outcome.text });
    } else if (outcome.kind === "failed") {
      toast({ kind: "error", text: outcome.text });
    } else {
      blindRounds.current = 0;
      startedWith.current = before;
      setStarted(true);
      router.refresh();
    }
  }

  useWhilePending(pending, () => {
    router.refresh();
    // the page cannot say whether a copy is running: stop waiting after a few rounds rather than spin for ever
    if (started && !inProgress) {
      blindRounds.current += 1;
      if (blindRounds.current >= BLIND_ROUNDS) setStarted(false);
    }
  });

  // The copy has finished: say so once. (The page data that showed it finishing already carries the new lists.)
  const wasInProgress = useRef(inProgress);
  useEffect(() => {
    if (inProgress) {
      wasInProgress.current = true;
      return;
    }
    const seenFinishing = wasInProgress.current;
    const finishedUnseen = started && lastSyncAt !== startedWith.current;
    if (!seenFinishing && !finishedUnseen) return;
    wasInProgress.current = false;
    startedWith.current = lastSyncAt;
    setStarted(false);
    if (seenFinishing && lastSyncError) toast({ kind: "error", text: `The copy from Reckon did not finish. ${lastSyncError}` });
    else toast({ kind: "ok", text: "Reckon has finished. The lists have been copied in." });
  }, [inProgress, started, lastSyncAt, lastSyncError, toast]);

  const when = formatWhen(lastSyncAt);
  const busy = lists.busy || pending;

  return (
    <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1.5">
      <p className="text-sm text-muted" role="status" aria-live="polite">
        {lists.busy ? "Copying from Reckon. This can take a minute or two."
          : pending ? "Reckon is still working. This page will update when it has finished."
          : when ? `Lists last copied ${when}`
          : sync ? "The lists have not been copied from Reckon yet" : ""}
      </p>
      <button type="button" className="btn btn-sm" onClick={() => void copy()} disabled={busy} aria-busy={busy || undefined} title="Fetch the suppliers, accounts, tax codes, items and classes from Reckon again">
        {busy ? <Spinner size={14} /> : <RefreshCw size={14} aria-hidden="true" />}
        Copy lists from Reckon
      </button>
    </div>
  );
}
