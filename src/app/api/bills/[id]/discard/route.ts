/**
 * POST /api/bills/[id]/discard  { reason }   throws out a bill that is not in Reckon and not on its way there
 * Any signed-in staff member.
 */
import { discardBody, handle, readBody, requireStaff, rowId } from "@/lib/api/server";
import type { SaveBillResponse } from "@/lib/api/types";
import { serverCtx } from "@/lib/app/ctx";
import { discardBill } from "@/lib/bills/service";

export const runtime = "nodejs";

export const POST = handle(async (request, { params }: { params: Promise<{ id: string }> }) => {
  const staff = await requireStaff();
  const id = rowId((await params).id, "That bill could not be found. It may have been removed. Refresh the page.");
  const body = await readBody(request, discardBody, { optional: true });
  return (await discardBill(serverCtx(), id, body.reason, staff.id)) satisfies SaveBillResponse;
});
