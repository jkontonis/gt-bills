/**
 * POST /api/bills/[id]/recheck  { give_up?: boolean }
 *
 * Looks in Reckon for a bill whose send was never confirmed and settles it one way or the other (the work is
 * lib/bills/reconcile's). Answers SaveBillResponse: the bill as it now stands, with its checks.
 * Any signed-in staff member may ask. `give_up: true` (stop waiting and treat the send as not having happened, so
 * the bill can be sent again) is for an admin only: it is the one step here that can lead to a bill entered twice.
 * Can take a few minutes, like anything that asks Reckon a question.
 */
import { ApiFailure, handle, notFound, readBody, recheckBody, requireStaff, rowId } from "@/lib/api/server";
import type { RecheckBody, RecheckResponse } from "@/lib/api/types";
import { serverCtx } from "@/lib/app/ctx";
import { reconcileBill } from "@/lib/bills/reconcile";
import { billAnswer } from "@/lib/bills/service";

export const runtime = "nodejs";
export const maxDuration = 300;

const BILL_NOT_FOUND = "That bill could not be found. It may have been removed. Refresh the page.";

export const POST = handle(async (request, { params }: { params: Promise<{ id: string }> }) => {
  const staff = await requireStaff();
  const id = rowId((await params).id, BILL_NOT_FOUND);
  const body: RecheckBody = await readBody(request, recheckBody, { optional: true });
  const giveUp = body.give_up === true;
  if (giveUp && staff.role !== "admin") {
    throw new ApiFailure(403, "Only an admin can stop waiting for Reckon on a bill. Ask an admin to look at this one.", "admin_only");
  }
  const ctx = serverCtx();
  if (!(await ctx.repo.getBill(id))) throw notFound(BILL_NOT_FOUND);
  await reconcileBill(ctx, id, giveUp ? { giveUp: true } : undefined);
  return (await billAnswer(ctx, id)) satisfies RecheckResponse;
});
