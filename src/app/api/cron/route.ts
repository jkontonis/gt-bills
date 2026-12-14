/**
 * POST /api/cron  { job: "tick" | "sync" }   what the database's scheduled jobs call (supabase/cron.sql).
 *
 * Not for browsers: there is no sign-in here (the middleware lets this path through), so the caller must send
 * "Authorization: Bearer <CRON_SECRET>", the same arrangement as the PO tracker's /api/notify.
 *   tick   the housekeeping of /api/reckon/tick.                              Answers { job, tick: TickResponse }.
 *   sync   the housekeeping first, so nothing is left outstanding with Reckon, then a fresh copy of the lists.
 *                                                                              Answers { job, tick: TickResponse, sync: SyncResponse }.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { ApiFailure, cronBody, handle, readBody } from "@/lib/api/server";
import type { SyncResponse, TickResponse } from "@/lib/api/types";
import { serverCtx } from "@/lib/app/ctx";
import { FUNCTION_BUDGET_MS } from "@/lib/reckon/session";
import { syncReferenceData } from "@/lib/reckon/sync";
import { tick } from "@/lib/tick";

export const runtime = "nodejs";
export const maxDuration = 300;

export type CronResponse = { job: "tick"; tick: TickResponse } | { job: "sync"; tick: TickResponse; sync: SyncResponse };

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
  // One deadline for everything this request does with Reckon: the housekeeping and the refresh of the lists share
  // the function's 300 seconds, so the refresh is planned against what the housekeeping left, not a fresh 270.
  const deadline = new Date(ctx.now().getTime() + FUNCTION_BUDGET_MS);
  const ticked = await tick(ctx, { deadline });
  if (job === "tick") return { job, tick: ticked } satisfies CronResponse;
  return { job, tick: ticked, sync: await syncReferenceData(ctx, { deadline }) } satisfies CronResponse;
});
