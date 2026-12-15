"use client";

import { Suspense, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import ScreenOutline from "./ScreenOutline";
import { screenKey } from "./screenKey";

/**
 * Wraps every screen inside the page frame ((app)/layout.tsx), so that a move to another screen (a supplier opened
 * from the list, a bill opened from the inbox) always has something it can show at once.
 *
 * Why: a move to another screen is a navigation that React runs as a transition. While the next screen's data is
 * still arriving, the transition waits, and a transition whose waiting would hide a screen already on show keeps the
 * old screen up and waits for React to be woken when the data is there. That wake-up can be lost: when it arrives
 * while React is already in the middle of drawing and has decided to wait, React neither starts again nor notes it
 * (pingSuspendedRoot in the React that Next 15.5 ships), so the transition stays pending until something else on the
 * page changes. The person sees the old screen, and nothing more happens. Next keeps one loading boundary per part of
 * the address, so a move between two screens under one part (/suppliers to /suppliers/<id>) waits inside the
 * boundary already showing the old screen: in the browser tests a supplier opened the moment the list appeared stayed
 * on the list about 1 time in 3.
 *
 * The cure here: a boundary of its own for each screen (screenKey: the path). Moving to another screen mounts a new
 * boundary, which React can show the outline in straight away, so the transition always finishes; the new screen
 * replaces the outline as soon as its data is in, by React's ordinary retry, which does not depend on that wake-up.
 * tools/e2e (A8) opens a supplier the moment the list appears, many times over, to check it.
 *
 * What stays on one screen (a tab pressed, a search, a refresh) keeps the key on purpose, so the screen stays up
 * while the new content comes (a new boundary would blank the whole screen, tab strip included, for at least a third
 * of a second on every press, and would take the search box from under the person typing). For those, the same lost
 * wake-up is made up for by TransitionWaker.
 */
export default function ScreenBoundary({ children }: { children: ReactNode }) {
  const key = screenKey(usePathname());
  return (
    <Suspense key={key} fallback={<ScreenOutline />}>
      {children}
    </Suspense>
  );
}
