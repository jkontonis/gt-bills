/**
 * PUT /api/reckon/connection  { file_path, file_username, file_password? }   saves which company file to use and the
 *                             company-file user the app signs in as. Leaving the password out keeps the stored one.
 * Admin only. Answers 204. The password is stored encrypted and is never sent back or logged.
 */
import { handle, noContent, readBody, requireAdmin, saveConnectionBody } from "@/lib/api/server";
import { serverCtx } from "@/lib/app/ctx";
import { saveFileDetails } from "@/lib/reckon/session";

export const runtime = "nodejs";

export const PUT = handle(async (request) => {
  await requireAdmin();
  const body = await readBody(request, saveConnectionBody);
  await saveFileDetails(serverCtx(), body);
  return noContent();
});
