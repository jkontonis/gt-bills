/**
 * The strip every screen shows while nothing has been copied from Reckon yet (RefDataEmptyNotice): what it says.
 * A plain module, so the (app) layout (a server component) and the strip (a client component) share it.
 *
 * On a new installation the first thing missing is the connection itself, so the strip says that, not that the lists
 * are missing: an admin opening the app for the first time must see "Reckon is not connected" and where to go.
 */
import type { RefData } from "@/lib/types";

/** True when nothing has been copied from Reckon yet (a new installation, or a company file with empty lists). */
export function refDataIsEmpty(refData: Pick<RefData, "suppliers" | "accounts" | "taxCodes">): boolean {
  return refData.suppliers.length === 0 && refData.accounts.length === 0 && refData.taxCodes.length === 0;
}

/**
 * The title and words of the strip. `reckonConnected` is null when it could not be found out; the words then cover
 * both cases, as they did before the connection was looked at.
 */
export function emptyNoticeWords({ admin, reckonConnected }: { admin: boolean; reckonConnected: boolean | null }): { title: string; body: string } {
  if (reckonConnected === false) {
    return {
      title: "Reckon is not connected yet",
      body: admin
        ? "Invoices can be added and read, but they cannot be coded or sent until Reckon is connected and its suppliers, accounts and tax codes are copied in. Open Settings to connect it."
        : "Invoices can be added and read, but they cannot be coded or sent yet. Ask an admin to connect Reckon in Settings.",
    };
  }
  if (reckonConnected === true) {
    return {
      title: "The lists from Reckon have not been copied in yet",
      body: admin
        ? "Reckon is connected, but its suppliers, accounts and tax codes have not been copied in, so invoices can be added and read but not coded or sent. Finish the steps in Settings."
        : "Invoices can be added and read, but they cannot be coded or sent yet. Ask an admin to copy the lists from Reckon in Settings.",
    };
  }
  return {
    title: "The lists from Reckon have not been copied in yet",
    body: admin
      ? "Invoices can be added and read, but they cannot be coded or sent until Reckon is connected and its suppliers, accounts and tax codes are copied in."
      : "Invoices can be added and read, but they cannot be coded or sent yet. Ask an admin to connect Reckon in Settings.",
  };
}
