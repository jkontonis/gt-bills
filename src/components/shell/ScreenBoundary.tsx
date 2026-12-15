"use client";

import { Suspense, type ReactNode } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import ScreenOutline from "./ScreenOutline";
import { screenKey } from "./screenKey";

/**
 * Wraps every screen inside the page frame ((app)/layout.tsx), so that a move to another screen always has something
 * it can show at once.
 *
 * Why: a move to another screen (a tab pressed, a supplier opened) is a navigation that React runs as a transition.
 * While the next screen's data is still arriving, the transition waits, and a transition whose waiting would hide a
 * screen already on show keeps the old screen up and waits for React to be woken when the data is there. That
 * wake-up can be lost: when it arrives while React is already in the middle of drawing and has decided to wait, React
 * neither starts again nor notes it (pingSuspendedRoot in the React that Next 15.5 ships), so the transition stays
 * pending for good. The person sees the tab they pressed lit over the old screen, and nothing more happens; in the
 * browser tests about 2 presses of an inbox tab in 100 did this. Next keeps one loading boundary per part of the address,
 * and it leaves the search out (?tab=), so a tab pressed waits inside the boundary already showing the old tab.
 *
 * The cure: a boundary of its own for each screen (screenKey: the path and the tab). Moving to another screen mounts a
 * new boundary, which React can show the outline in straight away, so the transition always finishes; the new screen
 * replaces the outline as soon as its data is in, by React's ordinary retry, which does not depend on that wake-up.
 * tools/e2e (A1, A8, B11) press tabs and open suppliers the moment the screen appears, many times over, to check it.
 *
 * A search typed into a box (?q=) keeps the key, so the box is not rebuilt under the person typing.
 */
export default function ScreenBoundary({ children }: { children: ReactNode }) {
  const key = screenKey(usePathname(), useSearchParams());
  return (
    <Suspense key={key} fallback={<ScreenOutline />}>
      {children}
    </Suspense>
  );
}
