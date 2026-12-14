/**
 * GET /api/bills/[id]   everything the checking screen shows for one bill
 * PUT /api/bills/[id]   saves a reviewer's edits; 409 with code "stale" when someone else saved first
 * Any signed-in staff member.
 */
import { handle, notFound, readBody, requireStaff, rowId, saveBillBody } from "@/lib/api/server";
import type { BillDetail, SaveBillResponse } from "@/lib/api/types";
import { serverCtx } from "@/lib/app/ctx";
import { getBillDetail, saveBillEdits } from "@/lib/bills/service";
import { supabaseDocStore } from "@/lib/intake";

export const runtime = "nodejs";

const BILL_NOT_FOUND = "That bill could not be found. It may have been removed. Refresh the page.";
type Params = { params: Promise<{ id: string }> };

export const GET = handle(async (_request, { params }: Params) => {
  await requireStaff();
  const id = rowId((await params).id, BILL_NOT_FOUND);
  const detail = await getBillDetail(serverCtx(), supabaseDocStore(), id);
  if (!detail) throw notFound(BILL_NOT_FOUND);
  return detail satisfies BillDetail;
});

export const PUT = handle(async (request, { params }: Params) => {
  const staff = await requireStaff();
  const id = rowId((await params).id, BILL_NOT_FOUND);
  const body = await readBody(request, saveBillBody);
  return (await saveBillEdits(serverCtx(), id, body, staff.id)) satisfies SaveBillResponse;
});
