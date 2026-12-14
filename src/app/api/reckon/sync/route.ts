/**
 * POST /api/reckon/sync   copies suppliers, accounts, tax codes, items and classes from Reckon.
 * Any signed-in staff member: the checks on a bill tell the reviewer to refresh the lists when a supplier or an
 * account is missing, and the copy only ever reads from Reckon. Can take a few minutes.
 */
import { handle, requireStaff } from "@/lib/api/server";
import type { SyncResponse } from "@/lib/api/types";
import { serverCtx } from "@/lib/app/ctx";
import { syncReferenceData } from "@/lib/reckon/sync";

export const runtime = "nodejs";
export const maxDuration = 300;

export const POST = handle(async () => {
  await requireStaff();
  return (await syncReferenceData(serverCtx())) satisfies SyncResponse;
});
