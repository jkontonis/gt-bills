/**
 * POST /api/reckon/disconnect   forgets the Reckon sign-in and the company-file password.
 * Admin only. Answers 204.
 */
import { handle, noContent, requireAdmin } from "@/lib/api/server";
import { serverCtx } from "@/lib/app/ctx";
import { disconnect } from "@/lib/reckon/session";

export const runtime = "nodejs";
// forgetting the sign-in may wait up to 45 seconds for a token refresh that is under way to finish
export const maxDuration = 60;

export const POST = handle(async () => {
  await requireAdmin();
  await disconnect(serverCtx());
  return noContent();
});
