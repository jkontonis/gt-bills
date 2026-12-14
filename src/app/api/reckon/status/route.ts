/**
 * GET /api/reckon/status   whether the app can talk to Reckon, and what is missing if it cannot.
 * Any signed-in staff member: the inbox asks, so that everyone is told why nothing can be sent. The details only
 * Settings needs (the company-file user name, the names of missing settings, Reckon's last error) go to admins alone.
 * Never includes a token, a key or the company-file password.
 */
import { handle, requireStaff } from "@/lib/api/server";
import type { ReckonStatusResponse } from "@/lib/api/types";
import { serverCtx } from "@/lib/app/ctx";
import { getStatus } from "@/lib/reckon/session";

export const runtime = "nodejs";

export const GET = handle(async () => {
  const staff = await requireStaff();
  const status = await getStatus(serverCtx());
  if (staff.role === "admin") return status satisfies ReckonStatusResponse;
  return { ...status, file_username: null, missing_env: [], last_error: null, last_sync_error: null } satisfies ReckonStatusResponse;
});
