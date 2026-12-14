/**
 * GET /api/reckon/log?limit=   the latest requests to Reckon and its answers, newest first, for finding a fault.
 * Admin only. The log never holds a token, a key or the company-file password.
 *
 * Each entry's request_xml and response_xml are cut to their first few thousand characters (cut_short says when):
 * a copy of the lists can bring back a megabyte or more, and a page of whole entries would be over the 4.5 MB Vercel
 * will send. GET /api/reckon/log/[id] has one entry in full. (lib/reckon/logView)
 */
import { handle, requireAdmin, wholeParam } from "@/lib/api/server";
import type { ReckonLogResponse } from "@/lib/api/types";
import { serverCtx } from "@/lib/app/ctx";
import { forList } from "@/lib/reckon/logView";

export const runtime = "nodejs";

export const GET = handle(async (request) => {
  await requireAdmin();
  const limit = wholeParam(new URL(request.url), "limit", 1, 500) ?? 100;
  const entries = await serverCtx().repo.listReckonLog(limit);
  return { entries: entries.map(forList) } satisfies ReckonLogResponse;
});
