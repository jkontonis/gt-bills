/**
 * POST /api/staff   body { email, full_name, role }. Admin only. Puts the person on the staff list and makes their
 *                   sign-in in Supabase Auth (confirmed, no password), linked to the row. Answers StaffChangeResult;
 *                   `warning` says when the row went in but the sign-in could not be made (the row then shows
 *                   "Set up sign-in"). See lib/staff/service for the rules.
 */
import { handle, readBody, requireAdmin } from "@/lib/api/server";
import { addStaff, addStaffBody } from "@/lib/staff/service";
import { supabaseStaffDeps } from "@/lib/staff/supabase";
import type { StaffChangeResult } from "@/lib/staff/types";

export const runtime = "nodejs";

export const POST = handle(async (request) => {
  await requireAdmin();
  const body = await readBody(request, addStaffBody);
  return (await addStaff(supabaseStaffDeps(), body)) satisfies StaffChangeResult;
});
