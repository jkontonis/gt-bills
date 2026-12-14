/**
 * POST /api/bills/[id]/rederive   rebuilds the lines from the AI's reading (summary or every line), with the coding
 *                                 of the supplier the bill has now
 * Any signed-in staff member.
 */
import { handle, readBody, rederiveBody, requireStaff, rowId } from "@/lib/api/server";
import type { SaveBillResponse } from "@/lib/api/types";
import { serverCtx } from "@/lib/app/ctx";
import { rederiveBill } from "@/lib/bills/service";

export const runtime = "nodejs";

export const POST = handle(async (request, { params }: { params: Promise<{ id: string }> }) => {
  const staff = await requireStaff();
  const id = rowId((await params).id, "That bill could not be found. It may have been removed. Refresh the page.");
  const body = await readBody(request, rederiveBody);
  return (await rederiveBill(serverCtx(), id, body, staff.id)) satisfies SaveBillResponse;
});
