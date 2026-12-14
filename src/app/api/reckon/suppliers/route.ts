/**
 * POST /api/reckon/suppliers  { name, abn? }   creates a supplier in Reckon and in the app's copy of the list.
 * Any signed-in staff member: "Add supplier" is offered to whoever is checking a bill. Writes to Reckon straight
 * away, so it can take a few minutes.
 */
import { createSupplierBody, handle, json, readBody, requireStaff } from "@/lib/api/server";
import type { CreateSupplierResponse } from "@/lib/api/types";
import { serverCtx } from "@/lib/app/ctx";
import { createSupplierInReckon } from "@/lib/reckon/sync";

export const runtime = "nodejs";
export const maxDuration = 300;

export const POST = handle(async (request) => {
  const staff = await requireStaff();
  const body = await readBody(request, createSupplierBody);
  const ctx = serverCtx();
  const supplier = await createSupplierInReckon(ctx, body.abn ? { name: body.name, abn: body.abn } : { name: body.name });
  // who added a supplier to the books is worth knowing afterwards; the supplier is in Reckon whether or not this is written
  await ctx.repo
    .addEvent({ bill_id: null, document_id: null, actor_id: staff.id, type: "supplier_created", detail: `${supplier.name} was added to Reckon as a supplier.` })
    .catch((e: unknown) => console.error("POST /api/reckon/suppliers: the supplier was created, but the history entry could not be written", e instanceof Error ? e.message : typeof e));
  return json({ supplier } satisfies CreateSupplierResponse, 201);
});
