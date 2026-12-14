/**
 * GET /api/reckon/files   the company files the signed-in Reckon user can open, for the pick list in Settings.
 * Admin only. Asks Reckon, so it can take a while.
 */
import { handle, requireAdmin } from "@/lib/api/server";
import type { CompanyFilesResponse } from "@/lib/api/types";
import { serverCtx } from "@/lib/app/ctx";
import { listFiles } from "@/lib/reckon/session";

export const runtime = "nodejs";
export const maxDuration = 300;

export const GET = handle(async () => {
  await requireAdmin();
  return { files: await listFiles(serverCtx()) } satisfies CompanyFilesResponse;
});
