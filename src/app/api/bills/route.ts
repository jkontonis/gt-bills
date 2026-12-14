/**
 * GET /api/bills?status=needs_review,approved&search=&supplier=&limit=   one page of bills, and how many are in each state
 * Any signed-in staff member.
 */
import { handle, listParam, requireStaff, textParam, wholeParam } from "@/lib/api/server";
import type { BillsResponse } from "@/lib/api/types";
import { serverCtx } from "@/lib/app/ctx";
import type { BillFilter } from "@/lib/repo";
import type { BillStatus } from "@/lib/types";

export const runtime = "nodejs";

const BILL_STATUSES: readonly BillStatus[] = ["needs_review", "approved", "posting", "posted", "post_failed", "post_unknown", "discarded"];

export const GET = handle(async (request) => {
  await requireStaff();
  const url = new URL(request.url);
  const filter: BillFilter = {};
  const status = listParam(url, "status", BILL_STATUSES);
  const search = textParam(url, "search", 200);
  const supplier = textParam(url, "supplier", 100);
  const limit = wholeParam(url, "limit", 1, 500);
  if (status) filter.status = status;
  if (search) filter.search = search;
  if (supplier) filter.supplierListId = supplier;
  if (limit !== undefined) filter.limit = limit;

  const { repo } = serverCtx();
  const [bills, counts] = await Promise.all([repo.listBills(filter), repo.countBillsByStatus()]);
  return { bills, counts } satisfies BillsResponse;
});
