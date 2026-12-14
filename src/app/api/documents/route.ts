/**
 * GET  /api/documents?status=uploaded,reading,failed,no_bill&limit=   the files that have not (yet) become bills
 * POST /api/documents                                                 records a file the browser has just uploaded
 * Any signed-in staff member.
 */
import { ApiFailure, handle, json, listParam, readBody, registerDocumentBody, requireStaff, wholeParam } from "@/lib/api/server";
import type { DocumentsResponse, RegisterDocumentResponse } from "@/lib/api/types";
import { serverCtx } from "@/lib/app/ctx";
import { registerDocument, supabaseDocStore } from "@/lib/intake";
import type { DocumentStatus } from "@/lib/types";

export const runtime = "nodejs";

const DOCUMENT_STATUSES: readonly DocumentStatus[] = ["uploaded", "reading", "read", "no_bill", "failed"];
/** What the list shows when the address does not say: everything that is not a bill yet. */
const NOT_BILLS_YET: DocumentStatus[] = ["uploaded", "reading", "failed", "no_bill"];

export const GET = handle(async (request) => {
  await requireStaff();
  const url = new URL(request.url);
  const status = listParam(url, "status", DOCUMENT_STATUSES) ?? NOT_BILLS_YET;
  const limit = wholeParam(url, "limit", 1, 500);
  const documents = await serverCtx().repo.listDocuments({ status, ...(limit === undefined ? {} : { limit }) });
  return { documents } satisfies DocumentsResponse;
});

export const POST = handle(async (request) => {
  const staff = await requireStaff();
  const body = await readBody(request, registerDocumentBody);
  const outcome = await registerDocument(serverCtx(), supabaseDocStore(), body, staff.id);
  if ("duplicateOf" in outcome) {
    throw new ApiFailure(409, "This exact file has already been added. Check the earlier copy before adding it again.", "duplicate_file", {
      duplicate_of: outcome.duplicateOf,
      bill_ids: outcome.billIds,
    });
  }
  return json({ document: outcome.document } satisfies RegisterDocumentResponse, 201);
});
