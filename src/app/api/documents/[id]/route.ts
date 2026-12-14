/**
 * DELETE /api/documents/[id]   removes a file no bill was made from (a failed read, a statement). Answers 204.
 * Any signed-in staff member.
 *
 * The stored file is removed from the bucket first and the row after it, and only when no bill refers to the
 * document; lib/intake's removeDocument holds that order and the refusals. The two database steps the Repo has no
 * method for (counting the bills made from a document, deleting its row) are done here on the service-role client.
 */
import { handle, noContent, requireStaff, rowId } from "@/lib/api/server";
import { serverCtx } from "@/lib/app/ctx";
import { removeDocument, supabaseDocStore, type DocumentRows } from "@/lib/intake";
import { supabaseAdmin } from "@/lib/supabase/server";

export const runtime = "nodejs";

const FILE_NOT_FOUND = "That file could not be found. It may already have been removed.";

function documentRows(): DocumentRows {
  const db = supabaseAdmin();
  return {
    async countBills(documentId) {
      const { count, error } = await db.from("bills").select("id", { count: "exact", head: true }).eq("document_id", documentId);
      // no count is not "no bills": without a number the file stays
      if (error || typeof count !== "number") throw new Error(`Could not count the bills made from a document: ${error?.message ?? "the database gave no count"}`);
      return count;
    },
    async deleteRow(documentId) {
      // the document's own history entries point at its row, so they go first
      const events = await db.from("bill_events").delete().eq("document_id", documentId).is("bill_id", null);
      if (events.error) throw new Error(`Could not remove a document's history: ${events.error.message}`);
      const row = await db.from("documents").delete().eq("id", documentId);
      if (row.error) throw new Error(`Could not remove a document's row: ${row.error.message}`);
    },
  };
}

export const DELETE = handle(async (_request, { params }: { params: Promise<{ id: string }> }) => {
  const staff = await requireStaff();
  const id = rowId((await params).id, FILE_NOT_FOUND);
  await removeDocument(serverCtx(), supabaseDocStore(), documentRows(), id, staff.id);
  return noContent();
});
