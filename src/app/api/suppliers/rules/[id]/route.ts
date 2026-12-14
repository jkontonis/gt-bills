/**
 * DELETE /api/suppliers/rules/[id]   forgets one learnt line rule ("a line reading X goes to account Y"). Answers 204.
 * Any signed-in staff member. Forgetting a rule that is already gone is not an error.
 */
import { handle, noContent, requireStaff, rowId } from "@/lib/api/server";
import { serverCtx } from "@/lib/app/ctx";

export const runtime = "nodejs";

export const DELETE = handle(async (_request, { params }: { params: Promise<{ id: string }> }) => {
  await requireStaff();
  const id = rowId((await params).id, "That rule could not be found. It may already have been removed.");
  await serverCtx().repo.deleteLineRule(id);
  return noContent();
});
