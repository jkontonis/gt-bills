import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { ArrowLeft, Building2 } from "lucide-react";
import SupplierScreen from "@/components/suppliers/SupplierScreen";
import EmptyState from "@/components/ui/EmptyState";
import { serverRepo } from "@/lib/repo";
import { currentStaff } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Supplier" };

/** A Reckon ListID from the address, or null for anything that could not be one (the same test the API route makes). */
function supplierId(value: string): string | null {
  let id = value;
  try {
    id = decodeURIComponent(value);
  } catch {
    // not something a browser would have built from a ListID: use it as it came
  }
  id = id.trim();
  return !id || id.length > 100 || /[\u0000-\u001f\u007f]/.test(id) ? null : id;
}

/**
 * One supplier, at "/suppliers/<Reckon ListID>": for all staff. What the app has saved about how this supplier's
 * bills are coded, the notes for the reader, the bank details last confirmed and the line rules learnt from approved
 * bills. This page checks who is asking, reads those (the same three reads as GET /api/suppliers/[listId]) and hands
 * them to SupplierScreen (components/suppliers), which saves through PUT /api/suppliers/[listId].
 */
export default async function SupplierPage({ params }: { params: Promise<{ listId: string }> }) {
  const listId = supplierId((await params).listId);

  // The data layer uses the service-role key, so this page checks who is asking for itself (the layout checks too,
  // but not on every visit to the page). The reads start alongside the check; nothing read is used unless it passes.
  const repo = serverRepo();
  const loading = listId
    ? Promise.all([repo.getSupplier(listId), repo.getSupplierSettings(listId), repo.listLineRules(listId)])
    : Promise.resolve([null, null, []] as const);
  loading.catch(() => {}); // a failure is reported by the await below, not as an unhandled rejection while the check runs

  const { staff, email } = await currentStaff();
  if (!email) redirect("/login");
  if (!staff || !staff.active) redirect("/not-staff");

  const [supplier, settings, rules] = await loading;

  if (!supplier) {
    return (
      <div className="space-y-4 fade-in">
        <Link href="/suppliers" className="inline-flex items-center gap-1.5 text-sm text-ink-2 hover:text-ink">
          <ArrowLeft size={15} aria-hidden="true" />
          All suppliers
        </Link>
        <div className="card">
          <EmptyState
            icon={Building2}
            title="That supplier is not in the list copied from Reckon"
            body="It may have been removed or merged in Reckon, or the link may be an old one. Find the supplier in the list, or press Copy lists from Reckon there if it was added recently."
            action={<Link href="/suppliers" className="btn btn-primary">Back to Suppliers</Link>}
          />
        </div>
      </div>
    );
  }

  // keyed by supplier, so going from one supplier to another never carries over what was typed for the first
  return <SupplierScreen key={supplier.list_id} supplier={supplier} settings={settings} rules={[...rules]} />;
}
