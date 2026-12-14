/**
 * POST /api/reckon/post  { bill_ids }   sends approved bills to Reckon in one request. Can take a few minutes.
 * Any signed-in staff member.
 */
import { handle, postBillsBody, readBody, requireStaff } from "@/lib/api/server";
import type { PostBillsResponse } from "@/lib/api/types";
import { serverCtx } from "@/lib/app/ctx";
import { postBills } from "@/lib/bills/posting";

export const runtime = "nodejs";
export const maxDuration = 300;

export const POST = handle(async (request) => {
  const staff = await requireStaff();
  const body = await readBody(request, postBillsBody);
  const results = await postBills(serverCtx(), body.bill_ids, { id: staff.id });
  return { results } satisfies PostBillsResponse;
});
