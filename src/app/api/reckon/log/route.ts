/**
 * GET /api/reckon/log?limit=   the latest requests to Reckon and its answers, newest first, for finding a fault.
 * Admin only. The log never holds a token, a key or the company-file password.
 */
import { handle, requireAdmin, wholeParam } from "@/lib/api/server";
import type { ReckonLogResponse } from "@/lib/api/types";
import { serverCtx } from "@/lib/app/ctx";

export const runtime = "nodejs";

export const GET = handle(async (request) => {
  await requireAdmin();
  const limit = wholeParam(new URL(request.url), "limit", 1, 500) ?? 100;
  return { entries: await serverCtx().repo.listReckonLog(limit) } satisfies ReckonLogResponse;
});
