/**
 * Copying Reckon's lists into the app, and adding a supplier to Reckon.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SEED } from "@/lib/reckon/mock/company";
import { ReckonCallError } from "@/lib/reckon/session";
import { createSupplierInReckon, syncReferenceData } from "@/lib/reckon/sync";
import { getStatus } from "@/lib/reckon/session";
import { tick } from "@/lib/tick";
import { closeWorlds, isStaffSentence, MALLEE, posts, sleep, vendorId, world, type World } from "./helpers";

afterEach(async () => {
  vi.restoreAllMocks();
  await closeWorlds();
});

/** Entries the app has that Reckon does not: what is left when something is deleted in Reckon. */
async function addStrays(w: World): Promise<void> {
  await w.repo.syncSuppliers([{ list_id: "80000901-1700000901", name: "Deleted Supplier", company_name: null, abn: null, terms_name: null, is_active: true, time_modified: null }], false);
  await w.repo.syncAccounts([{ list_id: "80000902-1700000902", full_name: "Deleted Account", account_type: "Expense", account_number: null, tax_code: null, description: null, is_active: true }], false);
  await w.repo.syncTaxCodes([{ list_id: "80000903-1700000903", name: "DEL", description: null, is_taxable: true, purchase_rate_percent: 10, is_active: true }], false);
  await w.repo.syncItems([{ list_id: "80000904-1700000904", full_name: "Deleted Item", item_type: "Service", description: null, purchase_tax_code: null, is_active: true }], false);
  await w.repo.syncClasses([{ list_id: "80000905-1700000905", full_name: "Deleted Class", is_active: true }], false);
}

async function strays(w: World) {
  const data = await w.repo.getRefData({ includeInactive: true });
  return {
    supplier: data.suppliers.find((s) => s.name === "Deleted Supplier")?.is_active,
    account: data.accounts.find((a) => a.full_name === "Deleted Account")?.is_active,
    taxCode: data.taxCodes.find((c) => c.name === "DEL")?.is_active,
    item: data.items.find((i) => i.full_name === "Deleted Item")?.is_active,
    class: data.classes.find((c) => c.full_name === "Deleted Class")?.is_active,
  };
}

describe("syncReferenceData", () => {
  it("copies every list in one request, with each tax code's purchase rate", async () => {
    const w = await world({ lists: false });

    const result = await syncReferenceData(w.ctx);

    expect(result.ok).toBe(true);
    expect(result.pending).toBe(false);
    expect(result.counts).toEqual({
      suppliers: w.company.vendors.length,
      accounts: w.company.accounts.length,
      taxCodes: w.company.taxCodes.length,
      items: w.company.items.length,
      classes: w.company.classes.length,
    });
    expect(isStaffSentence(result.message)).toBe(true);
    // one document asked for the lot
    expect(posts(w)).toHaveLength(1);
    for (const query of ["VendorQueryRq", "AccountQueryRq", "SalesTaxCodeQueryRq", "ItemSalesTaxQueryRq", "ItemQueryRq", "ClassQueryRq"]) {
      expect(w.processed[0]).toContain(`<${query}`);
    }

    const data = await w.repo.getRefData({ includeInactive: true });
    // suppliers: Reckon's own ListIDs, ABNs as 11 digits, inactive ones included and marked
    const mallee = data.suppliers.find((s) => s.name === MALLEE)!;
    expect(mallee).toMatchObject({ list_id: vendorId(w, MALLEE), company_name: "Mallee Transport & Logistics Pty Ltd", abn: "43111222333", terms_name: "Net 30", is_active: true });
    expect(data.suppliers.find((s) => s.name === "Brolga Freight (old account)")?.is_active).toBe(false);
    expect(data.suppliers.find((s) => s.name === "Quoll Stationery")?.abn).toBeNull();
    // accounts with their default tax code
    expect(data.accounts.find((a) => a.full_name === "Utilities:Electricity")).toMatchObject({ account_type: "Expense", account_number: "6310", tax_code: "NCG", is_active: true });
    expect(data.accounts.find((a) => a.full_name === "Freight:Inbound")?.tax_code).toBeNull();
    expect(data.accounts.find((a) => a.full_name === "Old Freight Account")?.is_active).toBe(false);
    // tax codes: the rate comes from the code's purchase tax item; a sales-only code has none
    const rates = Object.fromEntries(data.taxCodes.map((c) => [c.name, c.purchase_rate_percent]));
    expect(rates).toEqual({ GST: 10, FRE: 0, EXP: null, NCG: 10, NCF: 0, CAG: 10, INP: 0 });
    expect(data.taxCodes.find((c) => c.name === "NCG")?.is_taxable).toBe(true);
    // items a supplier can bill for, not the tax items that travel in the same answer
    expect(data.items.map((i) => i.full_name).sort()).toEqual(w.company.items.map((i) => i.fullName).sort());
    expect(data.items.find((i) => i.full_name === "Cartons:Carton 15kg")).toMatchObject({ item_type: "NonInventory", purchase_tax_code: "NCG", description: "Carton 15kg, waxed" });
    expect(data.items.find((i) => i.full_name === "Pallet Hire")?.is_active).toBe(false);
    expect(data.classes.map((c) => c.full_name).sort()).toEqual(["Distribution", "Processing"]);

    const conn = await w.repo.getConnection();
    expect(conn.last_sync_at).toBe(w.ctx.now().toISOString());
    expect(conn.last_sync_error).toBeNull();
    // the active-only view is what the pickers use
    expect((await w.repo.getRefData()).suppliers.some((s) => s.name === "Brolga Freight (old account)")).toBe(false);
  });

  it("marks entries Reckon no longer has as inactive, and never deletes them", async () => {
    const w = await world();
    await addStrays(w);
    expect(await strays(w)).toEqual({ supplier: true, account: true, taxCode: true, item: true, class: true });

    expect((await syncReferenceData(w.ctx)).ok).toBe(true);

    expect(await strays(w)).toEqual({ supplier: false, account: false, taxCode: false, item: false, class: false });
    expect((await w.repo.getSupplier(vendorId(w, MALLEE)))?.is_active).toBe(true);
  });

  it("leaves a list alone when Reckon answers it with an error, and says which list", async () => {
    const w = await world();
    await addStrays(w);
    const before = (await w.repo.getRefData({ includeInactive: true })).classes;
    w.rewriteAnswer = (_rq, answer) => answer.replace(/<ClassQueryRs([^>]*)statusCode="\d+" statusSeverity="\w+"/, '<ClassQueryRs$1statusCode="3250" statusSeverity="Error"').replace(/<ClassRet>[\s\S]*?<\/ClassRet>/g, "");

    const result = await syncReferenceData(w.ctx);

    expect(result.ok).toBe(false);
    expect(result.pending).toBe(false);
    expect(result.message).toMatch(/did not send the class list/);
    expect(result.message).toMatch(/other lists were updated/);
    expect(isStaffSentence(result.message)).toBe(true);
    // the class list is exactly as it was: nothing marked inactive on the strength of an answer that never came
    expect((await w.repo.getRefData({ includeInactive: true })).classes).toEqual(before);
    expect(await strays(w)).toEqual({ supplier: false, account: false, taxCode: false, item: false, class: true });
    const conn = await w.repo.getConnection();
    expect(conn.last_sync_error).toBe(result.message);
    expect(conn.last_sync_at).toBeNull();
    expect(result.counts).toMatchObject({ classes: 0, suppliers: w.company.vendors.length });
  });

  it("keeps the tax codes and their rates as they were when the rates did not arrive", async () => {
    const w = await world();
    await addStrays(w);
    const before = (await w.repo.getRefData({ includeInactive: true })).taxCodes;
    // the tax item list fails, and the items answer carries no tax items either
    w.rewriteAnswer = (_rq, answer) =>
      answer.replace(/<ItemSalesTaxQueryRs([^>]*)statusCode="\d+" statusSeverity="\w+"/, '<ItemSalesTaxQueryRs$1statusCode="3250" statusSeverity="Error"').replace(/<ItemSalesTaxRet>[\s\S]*?<\/ItemSalesTaxRet>/g, "");

    const result = await syncReferenceData(w.ctx);

    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/tax code list/);
    const after = (await w.repo.getRefData({ includeInactive: true })).taxCodes;
    expect(after).toEqual(before);
    expect(after.find((c) => c.name === "NCG")?.purchase_rate_percent).toBe(10);
    expect((await strays(w)).supplier).toBe(false);
  });

  it("changes nothing when Reckon turns the request away, and records why", async () => {
    const w = await world({ behaviour: { singleUserMode: true } });
    await addStrays(w);
    const before = await w.repo.getRefData({ includeInactive: true });

    const result = await syncReferenceData(w.ctx);

    expect(result).toMatchObject({ ok: false, pending: false, counts: null });
    expect(result.message).toMatch(/single-user mode/);
    expect(await w.repo.getRefData({ includeInactive: true })).toEqual(before);
    expect((await w.repo.getConnection()).last_sync_error).toBe(result.message);
  });

  it("when Reckon is still working, records the request and the tick finishes the job", async () => {
    const w = await world({ lists: false, behaviour: { processingMs: 150, pendingAfterMs: 20 } });

    const result = await syncReferenceData(w.ctx);

    expect(result).toMatchObject({ ok: true, pending: true, counts: null });
    expect(result.message).toMatch(/still working/);
    const conn = await w.repo.getConnection();
    expect(conn.pending_request_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(conn.pending_request_purpose).toBe("sync");
    expect(conn.pending_request_started_at).toBe(w.ctx.now().toISOString());
    expect((await getStatus(w.ctx)).sync_in_progress).toBe(true);
    expect((await w.repo.getRefData({ includeInactive: true })).suppliers).toHaveLength(0);

    // asking again while it runs sends nothing new
    expect(await syncReferenceData(w.ctx)).toMatchObject({ ok: true, pending: true });
    expect(posts(w)).toHaveLength(1);
    // too early: the tick asks, Reckon is not done, nothing changes
    await tick(w.ctx);
    expect((await getStatus(w.ctx)).sync_in_progress).toBe(true);

    await sleep(250);
    await tick(w.ctx);

    const data = await w.repo.getRefData({ includeInactive: true });
    expect(data.suppliers).toHaveLength(w.company.vendors.length);
    expect(data.taxCodes.find((c) => c.name === "NCG")?.purchase_rate_percent).toBe(10);
    const after = await w.repo.getConnection();
    expect(after).toMatchObject({ pending_request_id: null, pending_request_purpose: null, pending_request_started_at: null, last_sync_error: null });
    expect(after.last_sync_at).toBe(w.ctx.now().toISOString());
    expect((await getStatus(w.ctx)).sync_in_progress).toBe(false);
    expect(posts(w)).toHaveLength(1);
  });

  it("clears a refresh Reckon has lost track of, with a message, so that sending can go on", async () => {
    const w = await world({ lists: false });
    await w.repo.saveConnection({ pending_request_id: "9999da23-b388-43d6-9832-59bcebeedda0", pending_request_purpose: "sync", pending_request_started_at: w.ctx.now().toISOString() });

    await tick(w.ctx);

    const conn = await w.repo.getConnection();
    expect(conn.pending_request_id).toBeNull();
    expect(conn.last_sync_error).toMatch(/Refresh them again in Settings/);
    expect((await syncReferenceData(w.ctx)).ok).toBe(true);
  });
});

describe("Reckon's own setting for taking tax codes from its suppliers (M-2)", () => {
  // With the setting on, Reckon works a bill line's GST out itself and ignores the GST it is sent. The supplier list
  // Reckon sends has no tax code on it, so this one answer is what the warning before a send goes on.
  const supplierWithTaxCode = { vendors: [...DEFAULT_SEED.vendors, { name: "Defaulted Supplier", defaultTaxCode: "NCG" }] };
  const failPreferences = (_rq: string, answer: string) =>
    answer.replace(/<PreferencesQueryRs([^>]*)statusCode="\d+" statusSeverity="\w+"/, '<PreferencesQueryRs$1statusCode="3260" statusSeverity="Error"').replace(/<PreferencesRet>[\s\S]*?<\/PreferencesRet>/g, "");

  it("is asked for with the lists and kept with the settings", async () => {
    const w = await world({ lists: false, seed: supplierWithTaxCode });
    expect((await w.repo.getSettings()).reckon_uses_supplier_tax_code).toBeNull();

    const result = await syncReferenceData(w.ctx);

    expect(result.ok).toBe(true);
    expect(posts(w)).toHaveLength(1);
    expect(w.processed[0]).toContain("<PreferencesQueryRq");
    expect((await w.repo.getSettings()).reckon_uses_supplier_tax_code).toBe(true);
  });

  it("is recorded as off when Reckon says it is off", async () => {
    const w = await world({ lists: false });
    await w.repo.saveSettings({ reckon_uses_supplier_tax_code: true });

    expect((await syncReferenceData(w.ctx)).ok).toBe(true);

    expect((await w.repo.getSettings()).reckon_uses_supplier_tax_code).toBe(false);
  });

  it("stays as it was, and the refresh still counts, when Reckon does not answer that one question", async () => {
    const w = await world({ lists: false });
    await w.repo.saveSettings({ reckon_uses_supplier_tax_code: true });
    w.rewriteAnswer = failPreferences;

    const result = await syncReferenceData(w.ctx);

    // the lists came whole: not a failed refresh, and nothing is said about a list that was not sent
    expect(result.ok).toBe(true);
    expect(result.counts?.suppliers).toBe(w.company.vendors.length);
    expect((await w.repo.getConnection()).last_sync_error).toBeNull();
    // what was known is kept: an answer that never came is not "off"
    expect((await w.repo.getSettings()).reckon_uses_supplier_tax_code).toBe(true);

    // and when Reckon answers but leaves the setting out, the same
    w.rewriteAnswer = (_rq, answer) => answer.replace(/<IsUsingVendorTaxCode>\w+<\/IsUsingVendorTaxCode>/, "");
    expect((await syncReferenceData(w.ctx)).ok).toBe(true);
    expect((await w.repo.getSettings()).reckon_uses_supplier_tax_code).toBe(true);
  });

  it("is picked up by the tick when Reckon was still working on the refresh", async () => {
    const w = await world({ lists: false, seed: supplierWithTaxCode, behaviour: { processingMs: 150, pendingAfterMs: 20 } });

    expect(await syncReferenceData(w.ctx)).toMatchObject({ ok: true, pending: true });
    expect((await w.repo.getSettings()).reckon_uses_supplier_tax_code).toBeNull();
    await sleep(250);
    await tick(w.ctx);

    expect((await w.repo.getSettings()).reckon_uses_supplier_tax_code).toBe(true);
  });
});

describe("createSupplierInReckon", () => {
  it("adds the supplier to Reckon and to the app's list without touching the rest of the list", async () => {
    const w = await world();
    await addStrays(w);

    const supplier = await createSupplierInReckon(w.ctx, { name: "  Kookaburra   Cold Storage ", abn: "51 824 753 556" });

    const inFile = w.company.vendors.find((v) => v.name === "Kookaburra Cold Storage")!;
    expect(inFile).toBeDefined();
    expect(supplier).toMatchObject({ list_id: inFile.listId, name: "Kookaburra Cold Storage", abn: "51824753556", is_active: true });
    expect(await w.repo.getSupplier(inFile.listId)).toEqual(supplier);
    // an added supplier is not a complete list: nothing else is marked inactive
    expect((await strays(w)).supplier).toBe(true);
    expect((await w.repo.listReckonLog(1))[0].request_xml).toContain("<VendorAddRq");
  });

  it("refuses a name or ABN Reckon could not take, before anything is sent", async () => {
    const w = await world();
    const bad: Array<{ name: string; abn?: string }> = [
      { name: "   " },
      { name: "A supplier name that is far too long for Reckon to hold" },
      { name: "Parent:Child" },
      { name: "Good Name", abn: "12 345 678 901" },
      { name: MALLEE.toUpperCase() },
      { name: "Brolga Freight (old account)" },
    ];
    for (const input of bad) {
      const error = await createSupplierInReckon(w.ctx, input).catch((e: unknown) => e);
      expect(error, input.name).toBeInstanceOf(ReckonCallError);
      expect((error as ReckonCallError).code).toBe("invalid_input");
      expect(isStaffSentence((error as ReckonCallError).userMessage)).toBe(true);
    }
    expect(posts(w)).toHaveLength(0);
    expect(w.company.vendors).toHaveLength((await w.repo.getRefData({ includeInactive: true })).suppliers.length);
  });

  it("turns Reckon's duplicate-name error into a plain message", async () => {
    // the app's list is out of date: the name is taken in Reckon, and the app does not know
    const w = await world({ lists: false });
    const count = w.company.vendors.length;

    const error = await createSupplierInReckon(w.ctx, { name: "Quoll Stationery" }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ReckonCallError);
    expect((error as ReckonCallError).code).toBe("failed");
    expect((error as ReckonCallError).userMessage).toMatch(/already/);
    expect((error as ReckonCallError).userMessage).toMatch(/Quoll Stationery/);
    expect((error as ReckonCallError).userMessage).not.toMatch(/statusCode|3100|QuickBooks/);
    expect(isStaffSentence((error as ReckonCallError).userMessage)).toBe(true);
    expect(w.company.vendors).toHaveLength(count);
    expect((await w.repo.getRefData({ includeInactive: true })).suppliers).toHaveLength(0);
  });

  it("when Reckon is slow to add it, says not to add it again, and the tick brings it into the list", async () => {
    const w = await world();
    w.mock.setBehaviour({ processingMs: 80, pendingAfterMs: 10 });

    const error = await createSupplierInReckon(w.ctx, { name: "Lyrebird Laundry" }).catch((e: unknown) => e);
    w.mock.setBehaviour({ processingMs: 0, pendingAfterMs: 150_000 });

    expect(error).toBeInstanceOf(ReckonCallError);
    expect((error as ReckonCallError).code).toBe("unconfirmed");
    expect((error as ReckonCallError).userMessage).toMatch(/Don't add it again/);
    await sleep(150);
    await tick(w.ctx);
    const inFile = w.company.vendors.find((v) => v.name === "Lyrebird Laundry")!;
    expect(await w.repo.getSupplier(inFile.listId)).toMatchObject({ name: "Lyrebird Laundry", is_active: true });
    expect((await w.repo.getConnection()).pending_request_id).toBeNull();
    expect(w.company.vendors.filter((v) => v.name === "Lyrebird Laundry")).toHaveLength(1);
  });
});
