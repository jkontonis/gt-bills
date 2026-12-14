/**
 * POST /api/reckon/resume   lifts the pause the app puts on sending after several errors in a row.
 * Admin only. Answers 204.
 */
import { handle, noContent, requireAdmin } from "@/lib/api/server";
import { serverCtx } from "@/lib/app/ctx";
import { resume } from "@/lib/reckon/session";

export const runtime = "nodejs";

export const POST = handle(async () => {
  await requireAdmin();
  await resume(serverCtx());
  return noContent();
});
