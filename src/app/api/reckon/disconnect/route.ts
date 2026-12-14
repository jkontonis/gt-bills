/**
 * POST /api/reckon/disconnect   forgets the Reckon sign-in and the company-file password.
 * Admin only. Answers 204.
 */
import { handle, noContent, requireAdmin } from "@/lib/api/server";
import { serverCtx } from "@/lib/app/ctx";
import { disconnect } from "@/lib/reckon/session";

export const runtime = "nodejs";

export const POST = handle(async () => {
  await requireAdmin();
  await disconnect(serverCtx());
  return noContent();
});
