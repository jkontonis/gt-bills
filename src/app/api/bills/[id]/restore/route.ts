/**
 * POST /api/bills/[id]/restore   a discarded bill comes back to be checked
 * Any signed-in staff member.
 */
import { handle, requireStaff, rowId } from "@/lib/api/server";
import type { SaveBillResponse } from "@/lib/api/types";
import { serverCtx } from "@/lib/app/ctx";
import { restoreBill } from "@/lib/bills/service";

export const runtime = "nodejs";

export const POST = handle(async (_request, { params }: { params: Promise<{ id: string }> }) => {
  const staff = await requireStaff();
  const id = rowId((await params).id, "That bill could not be found. It may have been removed. Refresh the page.");
  return (await restoreBill(serverCtx(), id, staff.id)) satisfies SaveBillResponse;
});
