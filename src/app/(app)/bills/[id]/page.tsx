import type { Metadata } from "next";
import Link from "next/link";
import { redirect, unstable_rethrow } from "next/navigation";
import { FileQuestion } from "lucide-react";
import BillReview from "@/components/review/BillReview";
import EmptyState from "@/components/ui/EmptyState";
import type { BillDetail } from "@/lib/api/types";
import { serverCtx } from "@/lib/app/ctx";
import { getBillDetail } from "@/lib/bills/service";
import { supabaseDocStore } from "@/lib/intake";
import { isUuid } from "@/lib/repo";
import { currentStaff } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Check a bill" };

/**
 * The review screen, at /bills/[id]: one bill beside its original document, to be checked and approved.
 *
 * This page loads the bill with the same service GET /api/bills/[id] uses, so the screen arrives filled in, and hands
 * it to BillReview (components/review), which owns every edit from then on. After a change the screen calls
 * router.refresh() and this runs again; `stamp` tells it that a newer copy has arrived.
 *
 * When the load fails here the screen is still drawn and fetches the bill from the API itself, so a passing fault
 * shows a "Try again" in place of the app's error page.
 */
export default async function BillPage({ params }: { params: Promise<{ id: string }> }) {
  const { id: given } = await params;
  // an address that cannot be a bill's is not looked up at all
  const id = isUuid(given) ? given.toLowerCase() : null;

  // The data layer uses the service-role key, which sees everything, so this page checks who is asking for itself
  // (the layout checks too, but moving from one bill to the next re-runs only the page). The fetch starts alongside
  // the check to save a round trip; nothing fetched is used or sent unless the check passes.
  const loading = id ? load(id) : Promise.resolve<Loaded>({ detail: null, failed: false, toCheck: null });

  const { staff, email } = await currentStaff();
  if (!email) redirect("/login");
  if (!staff || !staff.active) redirect("/not-staff");

  const { detail, failed, toCheck } = await loading;

  if (!id || (!detail && !failed)) {
    return (
      <div className="card fade-in">
        <EmptyState
          icon={FileQuestion}
          title="This bill could not be found"
          body="It may have been removed, or the link may be wrong."
          action={<Link href="/" className="btn btn-primary text-[15px] font-normal">Back to the inbox</Link>}
        />
      </div>
    );
  }

  // keyed by the bill, so "Approve and next" starts the next one with a clean slate
  return <BillReview key={id} id={id} initial={detail} toCheck={toCheck} stamp={Date.now()} />;
}

interface Loaded {
  /** The bill, or null when there is no such bill (or it could not be loaded: see `failed`). */
  detail: BillDetail | null;
  /** True when loading went wrong, as opposed to the bill not being there. */
  failed: boolean;
  /** How many bills are waiting to be checked; null when that could not be counted. */
  toCheck: number | null;
}

/** Never rejects: a failure is logged here and reported as `failed`, and the screen then asks the API itself. */
async function load(id: string): Promise<Loaded> {
  try {
    const ctx = serverCtx();
    const counting = ctx.repo.countBillsByStatus().then(
      (counts) => counts.needs_review ?? 0,
      () => null, // the screen works without the count
    );
    const detail = await getBillDetail(ctx, supabaseDocStore(), id);
    return { detail: detail ? forTheBrowser(detail) : null, failed: false, toCheck: await counting };
  } catch (e) {
    unstable_rethrow(e); // Next's own signals (a redirect, "this page is dynamic") are not failures
    console.error("bills/[id]: could not load the bill on the server; the screen will fetch it instead", e);
    return { detail: null, failed: true, toCheck: null };
  }
}

/**
 * The bill as it is sent to the browser. A stored bill carries the AI's whole reading of the document, which the
 * screen has no use for and which can be large; it stays on the server.
 */
function forTheBrowser(detail: BillDetail): BillDetail {
  return {
    ...detail,
    bill: { ...detail.bill, extraction: null },
    duplicates: detail.duplicates.map((other) => ({ ...other, extraction: null })),
  };
}
