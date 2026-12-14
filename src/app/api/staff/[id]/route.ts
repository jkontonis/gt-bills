/**
 * PATCH  /api/staff/[id]   body: the fields to change (full_name, role, active, email). Admin only. Switching someone
 *                          off also blocks their sign-in; switching them on lifts the block. The email can be changed
 *                          only until the person has signed in. An admin cannot demote or switch off themselves.
 * DELETE /api/staff/[id]   Admin only. Takes off the list someone who has never signed in, and deletes their sign-in.
 * See lib/staff/service for the rules.
 */
import { handle, readBody, requireAdmin, rowId } from "@/lib/api/server";
import { removeStaff, saveStaff, saveStaffBody, STAFF_SENTENCES } from "@/lib/staff/service";
import { supabaseStaffDeps } from "@/lib/staff/supabase";
import type { StaffChangeResult, StaffRemoveResult } from "@/lib/staff/types";

export const runtime = "nodejs";

type Params = { params: Promise<{ id: string }> };

export const PATCH = handle(async (request, { params }: Params) => {
  const me = await requireAdmin();
  const id = rowId((await params).id, STAFF_SENTENCES.notFound);
  const body = await readBody(request, saveStaffBody);
  return (await saveStaff(supabaseStaffDeps(), me, id, body)) satisfies StaffChangeResult;
});

export const DELETE = handle(async (_request, { params }: Params) => {
  const me = await requireAdmin();
  const id = rowId((await params).id, STAFF_SENTENCES.notFound);
  return (await removeStaff(supabaseStaffDeps(), me, id)) satisfies StaffRemoveResult;
});
