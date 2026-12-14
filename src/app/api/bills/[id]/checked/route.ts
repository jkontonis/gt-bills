/**
 * POST /api/bills/[id]/checked  { seen }
 *
 * A person says that what is recorded against a bill already in Reckon has been dealt with there: Reckon's total was
 * not the bill's, Reckon held it twice, and so on (lib/bills/inReckon). Until then the bill is listed under "Sending
 * and problems" in the inbox. `seen` is the note exactly as the person was shown it; if the bill says something else
 * by now, nothing is cleared and the answer is 409 (code "stale"). Any signed-in staff member; who did it is written
 * into the bill's history. Answers SaveBillResponse: the bill as it now stands, with its checks.
 */
import { checkedInReckonBody, handle, readBody, requireStaff, rowId } from "@/lib/api/server";
import type { SaveBillResponse } from "@/lib/api/types";
import { serverCtx } from "@/lib/app/ctx";
import { markCheckedInReckon } from "@/lib/bills/checked";

export const runtime = "nodejs";

export const POST = handle(async (request, { params }: { params: Promise<{ id: string }> }) => {
  const staff = await requireStaff();
  const id = rowId((await params).id, "That bill could not be found. It may have been removed. Refresh the page.");
  const body = await readBody(request, checkedInReckonBody);
  return (await markCheckedInReckon(serverCtx(), id, body.seen, staff.id)) satisfies SaveBillResponse;
});
