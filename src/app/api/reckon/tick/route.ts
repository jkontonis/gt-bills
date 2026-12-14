/**
 * POST /api/reckon/tick   housekeeping the browser asks for every few seconds while anything is in flight: collects
 *                         answers Reckon was still working on, checks unconfirmed sends, finishes a pending sync,
 *                         releases documents stuck in "reading". The scheduled job does the same through /api/cron.
 * Any signed-in staff member.
 *
 * The housekeeping plans its calls to Reckon against 270 seconds (lib/reckon/session FUNCTION_BUDGET_MS), so this
 * route is allowed the full 300: with less, the platform could stop it while Reckon was still answering, and the
 * answer would be lost. A tick with nothing to do still returns in well under a second.
 */
import { handle, requireStaff } from "@/lib/api/server";
import type { TickResponse } from "@/lib/api/types";
import { serverCtx } from "@/lib/app/ctx";
import { tick } from "@/lib/tick";

export const runtime = "nodejs";
export const maxDuration = 300;

export const POST = handle(async () => {
  await requireStaff();
  return (await tick(serverCtx())) satisfies TickResponse;
});
