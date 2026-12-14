/**
 * POST /api/reckon/test   asks Reckon for the company name using the saved details, to prove they work.
 * Admin only. Can take a few minutes.
 */
import { handle, requireAdmin } from "@/lib/api/server";
import type { TestConnectionResponse } from "@/lib/api/types";
import { serverCtx } from "@/lib/app/ctx";
import { testConnection } from "@/lib/reckon/session";

export const runtime = "nodejs";
export const maxDuration = 300;

export const POST = handle(async () => {
  await requireAdmin();
  return (await testConnection(serverCtx())) satisfies TestConnectionResponse;
});
