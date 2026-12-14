/**
 * GET /api/suppliers/[listId]   a supplier with what the app has learnt about it (settings and line rules)
 * PUT /api/suppliers/[listId]   body is the settings to change; answers the saved SupplierSettings
 * Any signed-in staff member. The checks are in ../save.ts.
 */
import { handle, notFound, readBody, requireStaff, saveSupplierSettingsBody } from "@/lib/api/server";
import type { SupplierDetail } from "@/lib/api/types";
import { serverCtx } from "@/lib/app/ctx";
import type { SupplierSettings } from "@/lib/types";
import { saveSupplierSettings, supplierDetail } from "../save";

export const runtime = "nodejs";

const SUPPLIER_NOT_FOUND = "That supplier is not in the supplier list copied from Reckon. Refresh the lists from Reckon and try again.";
type Params = { params: Promise<{ listId: string }> };

/** A Reckon ListID from the address. Anything that could not be one is "not found". */
function supplierId(value: string | undefined): string {
  const id = (value ?? "").trim();
  if (!id || id.length > 100 || /[\u0000-\u001f\u007f]/.test(id)) throw notFound(SUPPLIER_NOT_FOUND);
  return id;
}

export const GET = handle(async (_request, { params }: Params) => {
  await requireStaff();
  const detail = await supplierDetail(serverCtx(), supplierId((await params).listId));
  if (!detail) throw notFound(SUPPLIER_NOT_FOUND);
  return detail satisfies SupplierDetail;
});

export const PUT = handle(async (request, { params }: Params) => {
  const staff = await requireStaff();
  const listId = supplierId((await params).listId);
  const body = await readBody(request, saveSupplierSettingsBody);
  return (await saveSupplierSettings(serverCtx(), listId, body, staff.id)) satisfies SupplierSettings;
});
