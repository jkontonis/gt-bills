/**
 * The tabs on the Settings screen. Safe to import in the server page and in the browser.
 *
 *   reckon   Reckon connection   the set-up checklist (the default tab, so /settings opens on it)
 *   bills    Bills               tax codes, how amounts are sent, the Accounts Payable account
 *   staff    Staff               who can sign in
 *   log      Reckon log          what was sent to Reckon and what came back
 */
export type SettingsTabId = "reckon" | "bills" | "staff" | "log";

export const SETTINGS_TABS: readonly { id: SettingsTabId; label: string }[] = [
  { id: "reckon", label: "Reckon connection" },
  { id: "bills", label: "Bills" },
  { id: "staff", label: "Staff" },
  { id: "log", label: "Reckon log" },
];

export const DEFAULT_SETTINGS_TAB: SettingsTabId = "reckon";

/** The tab for a `?tab=` value from the address bar; anything unknown is the default tab. */
export function settingsTab(id: string | null | undefined): SettingsTabId {
  return SETTINGS_TABS.find((t) => t.id === id)?.id ?? DEFAULT_SETTINGS_TAB;
}
