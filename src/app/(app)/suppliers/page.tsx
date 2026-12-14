import type { Metadata } from "next";
import { redirect, unstable_rethrow } from "next/navigation";
import type { SyncState } from "@/components/suppliers/CopyListsPanel";
import { codingOf, type SupplierCoding } from "@/components/suppliers/search";
import SuppliersScreen, { type SupplierFilter } from "@/components/suppliers/SuppliersScreen";
import { serverRepo } from "@/lib/repo";
import type { Repo } from "@/lib/repo/types";
import { currentStaff } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Suppliers" };

type Param = string | string[] | undefined;
const first = (v: Param) => (Array.isArray(v) ? v[0] : v);

/**
 * When the lists were last copied from Reckon, and whether a copy is running now. Only these three facts leave the
 * server: the rest of the connection row (the encrypted sign-in and password) stays here. Not being able to read it
 * must not take the supplier list down with it, so a failure gives null and the screen simply shows no time.
 */
async function syncState(repo: Repo): Promise<SyncState | null> {
  try {
    const c = await repo.getConnection();
    return { lastSyncAt: c.last_sync_at, lastSyncError: c.last_sync_error, inProgress: c.pending_request_purpose === "sync" && !!c.pending_request_id };
  } catch (e) {
    unstable_rethrow(e);
    console.error("[gt-bills] The Suppliers page could not read when the lists were last copied.", e);
    return null;
  }
}

/**
 * Suppliers, at "/suppliers": for all staff. The suppliers themselves are already in the browser (the page frame
 * loads the lists copied from Reckon); this page adds what the app has saved about how each one's bills are coded,
 * and when the lists were last copied. The address can hold a search (?q=) and a filter (?show=coded), which the
 * screen keeps up to date as the person types, so Back from a supplier's page returns to the same list.
 */
export default async function SuppliersPage({ searchParams }: { searchParams: Promise<{ q?: Param; show?: Param }> }) {
  const sp = await searchParams;

  // The data layer uses the service-role key, so this page checks who is asking for itself (the layout checks too,
  // but not on every visit to the page). The reads start alongside the check; nothing read is used unless it passes.
  const repo = serverRepo();
  const loading = Promise.all([repo.listSupplierSettings(), syncState(repo)]);
  loading.catch(() => {}); // a failure is reported by the await below, not as an unhandled rejection while the check runs

  const { staff, email } = await currentStaff();
  if (!email) redirect("/login");
  if (!staff || !staff.active) redirect("/not-staff");

  const [allSettings, read] = await loading;
  // What Reckon said when a copy failed is for admins (the same rule as GET /api/reckon/status); other staff are told
  // only that it did not finish.
  const sync: SyncState | null = read && read.lastSyncError?.trim() && staff.role !== "admin"
    ? { ...read, lastSyncError: "An admin can see what went wrong, in Settings." }
    : read;
  const coding: Record<string, SupplierCoding> = {};
  for (const s of allSettings) {
    const c = codingOf(s);
    if (c) coding[s.supplier_list_id] = c;
  }

  const initialFilter: SupplierFilter = first(sp.show) === "coded" ? "coded" : "all";
  return <SuppliersScreen coding={coding} sync={sync} initialSearch={(first(sp.q) ?? "").slice(0, 80)} initialFilter={initialFilter} />;
}
