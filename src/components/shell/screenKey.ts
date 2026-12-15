/**
 * Which screen an address shows, as far as ScreenBoundary is concerned: its path. Two addresses with the same path are
 * the same screen, whatever follows the "?": another tab (?tab=), a search (?q=), the Suppliers filter (?show=), or the
 * same address drawn again with fresh data (router.refresh()). A different path is a different screen.
 *
 * The tab is left out on purpose: a new key throws the screen away and shows the outline in its place, and a tab
 * pressed should leave the screen up, tab strip and all, until the new tab's list is ready (TransitionWaker makes sure
 * that always happens). A search keeps the key so the box is not rebuilt under the person typing.
 */
export function screenKey(pathname: string | null): string {
  return pathname ?? "";
}
