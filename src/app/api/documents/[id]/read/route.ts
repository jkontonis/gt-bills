/**
 * POST /api/documents/[id]/read   has the AI read the document and makes the draft bill(s). Can take a few minutes.
 * Any signed-in staff member.
 */
import { handle, requireStaff, rowId } from "@/lib/api/server";
import type { ReadDocumentResponse } from "@/lib/api/types";
import { serverCtx } from "@/lib/app/ctx";
import { readDocumentIntoBills, supabaseDocStore } from "@/lib/intake";

export const runtime = "nodejs";
export const maxDuration = 300;

export const POST = handle(async (_request, { params }: { params: Promise<{ id: string }> }) => {
  const staff = await requireStaff();
  const id = rowId((await params).id, "That file could not be found. It may have been removed. Refresh the page.");
  return (await readDocumentIntoBills(serverCtx(), supabaseDocStore(), id, staff.id)) satisfies ReadDocumentResponse;
});
