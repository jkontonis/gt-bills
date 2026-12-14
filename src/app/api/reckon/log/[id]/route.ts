/**
 * GET /api/reckon/log/[id]   one call to Reckon from the log, with everything that was sent and everything that came
 * back (the list at GET /api/reckon/log has only the start of each). Admin only. 404 when there is no such entry,
 * for instance one deleted as more than six months old.
 */
import { handle, notFound, requireAdmin, rowId } from "@/lib/api/server";
import type { ReckonLogEntryResponse } from "@/lib/api/types";
import { serverCtx } from "@/lib/app/ctx";
import { forEntry } from "@/lib/reckon/logView";

export const runtime = "nodejs";

const GONE = "That call is no longer in the log. Entries older than six months are cleared out. Refresh the log.";

export const GET = handle(async (_request, { params }: { params: Promise<{ id: string }> }) => {
  await requireAdmin();
  const id = rowId((await params).id, GONE);
  const entry = await serverCtx().repo.getReckonLogEntry(id);
  if (!entry) throw notFound(GONE);
  return { entry: forEntry(entry) } satisfies ReckonLogEntryResponse;
});
