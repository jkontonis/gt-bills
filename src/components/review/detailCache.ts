/**
 * A bill fetched a moment before it is opened, so "Approve and next" lands on a screen that is already filled in.
 *
 * While one bill is being checked, the screen asks for the next one in the background (fetchAhead). When the next
 * screen opens it starts from that copy (recentDetail) and at once checks it against the server, so a copy that has
 * gone out of date is corrected before anyone can act on it. Nothing here is ever relied on for saving: every save
 * names the bill's version, and the server refuses one made from an old copy.
 *
 * Browser only. A copy is kept for a minute at most, and only the last few are kept at all.
 */
import { api } from "@/lib/api/client";
import type { BillDetail } from "@/lib/api/types";

const GOOD_FOR_MS = 60_000;
const KEPT = 3;

const kept = new Map<string, { detail: BillDetail; at: number }>();
const asking = new Set<string>();

function fresh(id: string): BillDetail | null {
  const hit = kept.get(id);
  if (!hit) return null;
  if (Date.now() - hit.at > GOOD_FOR_MS) {
    kept.delete(id);
    return null;
  }
  return hit.detail;
}

/** The copy fetched ahead for this bill, if there is one and it is recent. */
export function recentDetail(id: string): BillDetail | null {
  return typeof window === "undefined" ? null : fresh(id);
}

/** Asks for a bill in the background. Says nothing if that fails: the screen fetches it properly when it opens. */
export function fetchAhead(id: string | null | undefined): void {
  if (typeof window === "undefined" || !id || asking.has(id) || fresh(id)) return;
  asking.add(id);
  api<BillDetail>(`/api/bills/${id}`)
    .then((detail) => {
      if (!detail || !detail.bill || detail.bill.id !== id) return;
      kept.delete(id);
      kept.set(id, { detail, at: Date.now() });
      while (kept.size > KEPT) {
        const oldest = kept.keys().next().value;
        if (oldest === undefined) break;
        kept.delete(oldest);
      }
    })
    .catch(() => {})
    .finally(() => asking.delete(id));
}

/** Drops a copy that is known to be out of date (the bill has just been changed from this screen). */
export function forgetDetail(id: string): void {
  kept.delete(id);
}
