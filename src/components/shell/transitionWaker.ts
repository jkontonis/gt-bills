/**
 * How often TransitionWaker gives React a nudge (see TransitionWaker.tsx for why). Short enough that a search or a
 * refresh caught by the problem it works around shows up about as fast as one that was not; long enough to cost
 * nothing that can be measured.
 */
export const WAKE_EVERY_MS = 500;

interface WakeTimers {
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(id: unknown): void;
}

/**
 * Calls `wake` every `everyMs` while the page is on screen (not while the browser tab is in the background, where
 * nothing is being looked at and timers are slowed anyway). Returns the function that stops it.
 */
export function startWaking(
  wake: () => void,
  { everyMs = WAKE_EVERY_MS, doc = document, timers = window as WakeTimers }: { everyMs?: number; doc?: Pick<Document, "visibilityState">; timers?: WakeTimers } = {},
): () => void {
  const id = timers.setInterval(() => {
    if (doc.visibilityState === "visible") wake();
  }, everyMs);
  return () => timers.clearInterval(id);
}
