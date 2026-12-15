/**
 * POST /api/cron  { job: "tick" | "sync" }   what the database's scheduled jobs call (supabase/cron.sql).
 *
 * Not for browsers: there is no sign-in here (the proxy, src/proxy.ts, lets this path through), so the caller must send
 * "Authorization: Bearer <CRON_SECRET>", the same arrangement as the PO tracker's /api/notify.
 *   tick   the housekeeping of /api/reckon/tick.                              Answers { job, tick: TickResponse }.
 *   sync   the housekeeping first, so nothing is left outstanding with Reckon, then a fresh copy of the lists,
 *          then the Reckon log entries older than LOG_KEEP_DAYS are deleted.
 *                                                                              Answers { job, tick: TickResponse, sync: SyncResponse, log_removed }.
 *
 * The database reports its call as done as soon as it is queued, so a call this route turns away (wrong secret) is
 * seen nowhere. Each "sync" call that gets past the secret is therefore recorded (reckon_connection.last_sync_job_at)
 * before anything else happens, and Settings and the inbox warn when a weekday's call has not arrived (lib/reckon/schedule).
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { ApiFailure, cronBody, handle, readBody } from "@/lib/api/server";
import type { SyncResponse, TickResponse } from "@/lib/api/types";
import { serverCtx, type Ctx } from "@/lib/app/ctx";
import { LOG_KEEP_DAYS } from "@/lib/reckon/logView";
import { FUNCTION_BUDGET_MS } from "@/lib/reckon/session";
import { syncReferenceData } from "@/lib/reckon/sync";
import { tick } from "@/lib/tick";

export const runtime = "nodejs";
export const maxDuration = 300;

export type CronResponse =
  | { job: "tick"; tick: TickResponse }
  /** `log_removed`: how many old Reckon log entries were deleted, or null if that failed (it is tried again next time). */
  | { job: "sync"; tick: TickResponse; sync: SyncResponse; log_removed: number | null };

/** True when the request carries the scheduled job's secret. With no secret set on the server, nothing gets in. */
function hasCronSecret(request: Request): boolean {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret) return false;
  const digest = (s: string) => createHash("sha256").update(s, "utf8").digest();
  // compared as digests, so the comparison takes the same time whatever was sent
  return timingSafeEqual(digest(request.headers.get("authorization") ?? ""), digest(`Bearer ${secret}`));
}

export const POST = handle(async (request) => {
  if (!hasCronSecret(request)) throw new ApiFailure(401, "This address is for the app's scheduled jobs only.", "unauthorised");
  const { job } = await readBody(request, cronBody);
  const ctx = serverCtx();
  // the scheduled copy arrived: written down first, so it counts whatever becomes of the copy itself
  if (job === "sync") await ctx.repo.saveConnection({ last_sync_job_at: ctx.now().toISOString() });
  // One deadline for everything this request does with Reckon: the housekeeping and the refresh of the lists share
  // the function's 300 seconds, so the refresh is planned against what the housekeeping left, not a fresh 270.
  const deadline = new Date(ctx.now().getTime() + FUNCTION_BUDGET_MS);
  const ticked = await tick(ctx, { deadline });
  if (job === "tick") return { job, tick: ticked } satisfies CronResponse;
  const sync = await syncReferenceData(ctx, { deadline });
  return { job, tick: ticked, sync, log_removed: await clearOldLog(ctx) } satisfies CronResponse;
});

/** Deletes the Reckon log entries older than LOG_KEEP_DAYS. A failure is logged and left for the next morning. */
async function clearOldLog(ctx: Ctx): Promise<number | null> {
  try {
    return await ctx.repo.deleteReckonLogBefore(new Date(ctx.now().getTime() - LOG_KEEP_DAYS * 86_400_000).toISOString());
  } catch (e) {
    console.error("cron: the old Reckon log entries could not be deleted", e);
    return null;
  }
}
