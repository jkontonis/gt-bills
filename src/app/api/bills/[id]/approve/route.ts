/**
 * POST /api/bills/[id]/approve   saves the last edits, runs every check, and marks the bill ready to send.
 *                                422 with code "not_approvable", the issues and the bill as saved when a check fails.
 * Any signed-in staff member.
 */
import { approveBody, handle, readBody, requireStaff, rowId } from "@/lib/api/server";
import type { SaveBillResponse } from "@/lib/api/types";
import { serverCtx } from "@/lib/app/ctx";
import { approveBill } from "@/lib/bills/service";

export const runtime = "nodejs";

export const POST = handle(async (request, { params }: { params: Promise<{ id: string }> }) => {
  const staff = await requireStaff();
  const id = rowId((await params).id, "That bill could not be found. It may have been removed. Refresh the page.");
  const body = await readBody(request, approveBody);
  return (await approveBill(serverCtx(), id, body, staff.id)) satisfies SaveBillResponse;
});
