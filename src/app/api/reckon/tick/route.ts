/**
 * POST /api/reckon/tick   housekeeping the browser asks for every few seconds while anything is in flight: collects
 *                         answers Reckon was still working on, checks unconfirmed sends, finishes a pending sync,
 *                         releases documents stuck in "reading". The scheduled job does the same through /api/cron.
 * Any signed-in staff member.
 */
import { handle, requireStaff } from "@/lib/api/server";
import type { TickResponse } from "@/lib/api/types";
import { serverCtx } from "@/lib/app/ctx";
import { tick } from "@/lib/tick";

export const runtime = "nodejs";
export const maxDuration = 60;

export const POST = handle(async () => {
  await requireStaff();
  return (await tick(serverCtx())) satisfies TickResponse;
});
