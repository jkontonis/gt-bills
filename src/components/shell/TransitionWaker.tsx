"use client";

import { useEffect, useState } from "react";
import { startWaking } from "./transitionWaker";

/**
 * Makes sure a screen that is being brought up to date (a tab pressed, a search, a refresh after a send) always ends
 * up drawn, by giving React a harmless nudge twice a second. It draws nothing.
 *
 * Why: Next runs every move and every router.refresh() as a React transition. When the new page's data is still
 * streaming in and the screen it belongs in is already on show, React keeps the old screen and waits to be woken when
 * the data is there. That wake-up can be lost. A piece of the page can arrive while React is part-way through drawing,
 * and the React that Next 15.5 ships (pingSuspendedRoot, in react-dom-client) then neither starts again nor notes it, so
 * the transition waits until something else on the page changes, which may be never: the pressed tab stays lit over
 * the old tab's list, the search box spins and the list never changes, or the refreshed list never comes. In the
 * browser tests, straight after a page load, about 2 inbox tab presses in 100 stayed that way, a search sent with
 * Enter about 1 in 20, and a refresh about 1 in 150.
 *
 * Any state update anywhere in the page makes React look again at every transition it had put aside (markRootUpdated
 * clears the root's suspended lanes), and by then the data is in, so the screen is drawn at once: in the probes,
 * within about 50 ms of the next update, every time. So this makes such an update every WAKE_EVERY_MS. Each one draws
 * only this component (it renders nothing) and, while nothing is waiting, costs nothing anyone could notice.
 *
 * ScreenBoundary handles a move to another screen in a way that does not need this (it shows the screen's outline at
 * once); this is for what stays on the same screen, where an outline would blank the screen, tab strip and all, on
 * every tab pressed or refresh, and take the search box from under the person typing. tools/e2e (A10) presses tabs
 * and sends searches with Enter the moment the screen appears, many times over, and fails if any takes more than a
 * few seconds: so if a later React stops looking again at put-aside work on an update, the run says so.
 */
export default function TransitionWaker() {
  const [, setNudges] = useState(0);
  // a new value every time: setting the same value would let React skip the update, and the update is the point
  useEffect(() => startWaking(() => setNudges((n) => (n + 1) % 1_000_000)), []);
  return null;
}
