/**
 * POST /api/staff/[id]/sign-in   Admin only. "Set up sign-in" / "Fix sign-in" on a row of Settings > Staff: makes the
 *                                person's sign-in match their row (made, linked, blocked or unblocked as it should be).
 *                                For rows put on the list with SQL, and for a change whose sign-in step failed.
 */
import { handle, requireAdmin, rowId } from "@/lib/api/server";
import { setUpSignIn, STAFF_SENTENCES } from "@/lib/staff/service";
import { supabaseStaffDeps } from "@/lib/staff/supabase";
import type { StaffChangeResult } from "@/lib/staff/types";

export const runtime = "nodejs";

export const POST = handle(async (_request, { params }: { params: Promise<{ id: string }> }) => {
  await requireAdmin();
  const id = rowId((await params).id, STAFF_SENTENCES.notFound);
  return (await setUpSignIn(supabaseStaffDeps(), id)) satisfies StaffChangeResult;
});
