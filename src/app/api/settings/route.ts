/**
 * GET /api/settings   the app's settings. Any signed-in staff member (the checking screen needs the tax codes).
 * PUT /api/settings   body is the fields to change. Admin only. Refuses amounts_mode "gross", and a tax code or an
 *                     Accounts Payable account that is not in the lists copied from Reckon (see ./save.ts).
 */
import { handle, readBody, requireAdmin, requireStaff, saveSettingsBody } from "@/lib/api/server";
import type { SettingsResponse } from "@/lib/api/types";
import { serverCtx } from "@/lib/app/ctx";
import { saveAppSettings } from "./save";

export const runtime = "nodejs";

export const GET = handle(async () => {
  await requireStaff();
  return (await serverCtx().repo.getSettings()) satisfies SettingsResponse;
});

export const PUT = handle(async (request) => {
  const staff = await requireAdmin();
  const body = await readBody(request, saveSettingsBody);
  return (await saveAppSettings(serverCtx(), body, staff.id)) satisfies SettingsResponse;
});
