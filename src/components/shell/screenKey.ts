/**
 * Which screen an address shows, as far as ScreenBoundary is concerned: the path, and the tab (?tab=) on the screens
 * that have tabs (the inbox, Settings). Two addresses with the same key are the same screen, drawn again with fresh
 * data (router.refresh(), a search typed into a box); a different key is a different screen.
 *
 * What is typed into a search box (?q=) and the Suppliers filter (?show=) are left out on purpose: a new key throws the
 * screen away and builds it afresh, which would take the box from under the person typing into it.
 */
export function screenKey(pathname: string | null, params: Pick<URLSearchParams, "get"> | null): string {
  const tab = params?.get("tab") ?? "";
  return `${pathname ?? ""}?tab=${tab}`;
}
