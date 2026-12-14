/**
 * Copying Reckon's lists into the app (suppliers, accounts, tax codes with their purchase rates, items, classes), and
 * adding a supplier to Reckon.
 *
 * One request document asks for every list. A list that comes back whole replaces the app's copy: entries Reckon no
 * longer returns are marked inactive, never deleted, because bills may point at them. A list Reckon could not answer
 * for is left exactly as it was, and the message says which one.
 */
import type { Ctx } from "@/lib/app/ctx";
import type { SyncResponse } from "@/lib/api/types";
import { isValidAbn, normaliseAbn } from "@/lib/abn";
import {
  accountQueryRq,
  classQueryRq,
  itemQueryRq,
  itemSalesTaxQueryRq,
  preferencesQueryRq,
  QbxmlBuildError,
  salesTaxCodeQueryRq,
  toAccounts,
  toClasses,
  toItemSalesTaxes,
  toItems,
  toSalesTaxCodes,
  toTaxPreferences,
  toVendors,
  vendorAddRq,
  vendorQueryRq,
} from "@/lib/reckon/qbxml";
import type { ItemSalesTaxRet, QbxmlResponse, VendorRet, XmlNode } from "@/lib/reckon/qbxml/types";
import type { ReckonAccount, ReckonClass, ReckonItem, ReckonSupplier, ReckonTaxCode } from "@/lib/types";
import { FUNCTION_BUDGET_MS, MIN_TIME_TO_SEND_MS, ReckonCallError, ReckonNotReadyError, runQbxml } from "./session";

type Counts = NonNullable<SyncResponse["counts"]>;

const LIST_RESPONSES = new Set(["VendorQueryRs", "AccountQueryRs", "SalesTaxCodeQueryRs", "ItemSalesTaxQueryRs", "ItemQueryRs", "ClassQueryRs"]);
/** Item kinds that are not things a supplier can bill for: tax items carry rates, the rest only exist on sales forms. */
const NOT_PURCHASE_ITEMS = new Set(["SalesTax", "SalesTaxGroup", "Subtotal", "Payment", "Group"]);

const STILL_WORKING = "Reckon is still working on it. The lists will update by themselves in a few minutes; there is no need to refresh again.";

/** Later entries win, so a list_id is never handed to the Repo twice. */
function unique<T extends { list_id: string }>(rows: T[]): T[] {
  return Array.from(new Map(rows.map((row) => [row.list_id, row])).values());
}

function supplierRow(v: VendorRet): Omit<ReckonSupplier, "synced_at"> {
  return { list_id: v.listId, name: v.name, company_name: v.companyName, abn: v.abn, terms_name: v.termsName, is_active: v.isActive, time_modified: v.timeModified };
}

/** A response that carries an answer: present, and not an error. (A query that matched nothing is an answer.) */
function answered(rs: QbxmlResponse | undefined): rs is QbxmlResponse {
  return rs !== undefined && rs.statusSeverity !== "Error";
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function listOf(names: string[]): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** What a refresh answers when the server function it runs in has too little of its life left to ask Reckon safely. */
export const NO_TIME_TO_REFRESH =
  "There was not enough time left to refresh the lists from Reckon this time, so they were left as they are. They will be refreshed at the next scheduled run (tomorrow), or sooner if someone uses Refresh in Settings.";

/**
 * Asks Reckon for every list in one document and applies the answer.
 * `pending` means Reckon is still working: the RequestId is on the connection row and the tick finishes the job.
 *
 * `opts.deadline` is when the server function running this must be finished (default: 270 seconds from now). The
 * scheduled job passes the deadline it shares with the housekeeping it runs first. With too little time left, Reckon
 * is not asked at all and the answer says so; that is not a failed refresh, and nothing is recorded as one.
 */
export async function syncReferenceData(ctx: Ctx, opts: { deadline?: Date } = {}): Promise<SyncResponse> {
  const before = await ctx.repo.getConnection();
  if (before.pending_request_id && before.pending_request_purpose === "sync") {
    return { ok: true, pending: true, counts: null, message: STILL_WORKING };
  }
  const deadline = opts.deadline ?? new Date(ctx.now().getTime() + FUNCTION_BUDGET_MS);
  const outOfTime = () => deadline.getTime() - ctx.now().getTime() < MIN_TIME_TO_SEND_MS;
  if (outOfTime()) return { ok: false, pending: false, counts: null, message: NO_TIME_TO_REFRESH };

  const all = { activeStatus: "All" as const };
  let requests: XmlNode[];
  try {
    requests = [
      vendorQueryRq({ requestId: ctx.newId(), ...all }),
      accountQueryRq({ requestId: ctx.newId(), ...all }),
      salesTaxCodeQueryRq({ requestId: ctx.newId(), ...all }),
      itemSalesTaxQueryRq({ requestId: ctx.newId(), ...all }),
      itemQueryRq({ requestId: ctx.newId(), ...all }),
      classQueryRq({ requestId: ctx.newId(), ...all }),
      // not a list: Reckon's own tax preferences, for the "use supplier tax code" setting (see applySyncResponses)
      preferencesQueryRq(ctx.newId()),
    ];
  } catch (e) {
    if (!(e instanceof QbxmlBuildError)) throw e;
    console.error("syncReferenceData: the list queries could not be built", e.message);
    const message = "The app could not put together its request for Reckon's lists. This is a fault in the app; let whoever looks after it know.";
    await ctx.repo.saveConnection({ last_sync_error: message });
    return { ok: false, pending: false, counts: null, message };
  }

  const failed = async (message: string, record = true): Promise<SyncResponse> => {
    if (record) await ctx.repo.saveConnection({ last_sync_error: message });
    return { ok: false, pending: false, counts: null, message };
  };

  let run;
  try {
    run = await runQbxml(ctx, "sync", requests, { deadline });
  } catch (e) {
    if (!(e instanceof ReckonNotReadyError)) throw e;
    // "busy" is not a failed refresh, just a bad moment for one (and so is running out of time while waiting a turn)
    if (e.code === "busy" && outOfTime()) return failed(NO_TIME_TO_REFRESH, false);
    return failed(e.userMessage, e.code !== "busy");
  }
  const { outcome, responses } = run;
  if (outcome.kind === "pending") return { ok: true, pending: true, counts: null, message: STILL_WORKING };
  if (outcome.kind === "rejected") return failed(outcome.message);
  if (outcome.kind === "unknown" || !responses) {
    return failed("Reckon did not give a usable answer, so the lists were not updated. Try again in a few minutes.");
  }
  return applySyncResponses(ctx, responses);
}

/**
 * Applies Reckon's answer to the list queries. Used straight after a refresh and by the tick, for a refresh Reckon
 * was still working on. Also takes the answer to a supplier being added (a VendorAddRs), which the tick hands over
 * when Reckon was slow to create one.
 */
export async function applySyncResponses(ctx: Ctx, responses: QbxmlResponse[]): Promise<SyncResponse> {
  const { repo } = ctx;
  const find = (name: string) => responses.find((r) => r.name === name);

  // A supplier that was added: goes into the local list without touching anything else.
  let added = 0;
  for (const rs of responses.filter((r) => r.name === "VendorAddRs")) {
    if (rs.statusSeverity === "Error") continue;
    try {
      const rows = unique(toVendors(rs).map(supplierRow));
      if (rows.length) await repo.syncSuppliers(rows, false);
      added += rows.length;
    } catch (e) {
      console.error("applySyncResponses: an added supplier could not be read", e instanceof Error ? e.message : e);
    }
  }
  if (!responses.some((r) => LIST_RESPONSES.has(r.name))) {
    if (added > 0) return { ok: true, pending: false, counts: null, message: `Added ${plural(added, "supplier", "suppliers")} from Reckon to the supplier list.` };
    const message = "Reckon's answer did not hold any of the lists, so nothing was updated. Try again in a few minutes.";
    await repo.saveConnection({ last_sync_error: message });
    return { ok: false, pending: false, counts: null, message };
  }

  const counts: Counts = { suppliers: 0, accounts: 0, taxCodes: 0, items: 0, classes: 0 };
  const notUpdated: string[] = [];
  /** Reads one list and stores it; a list that cannot be read is left as it was. */
  const apply = async <T>(label: string, rs: QbxmlResponse | undefined, read: (rs: QbxmlResponse) => T[], store: (rows: T[]) => Promise<void>): Promise<number> => {
    if (!answered(rs)) {
      notUpdated.push(label);
      return 0;
    }
    let rows: T[];
    try {
      rows = read(rs);
    } catch (e) {
      console.error(`applySyncResponses: the ${label} list could not be read`, e instanceof Error ? e.message : e);
      notUpdated.push(label);
      return 0;
    }
    await store(rows);
    return rows.length;
  };

  counts.suppliers = await apply("supplier", find("VendorQueryRs"), (rs) => unique(toVendors(rs).map(supplierRow)), (rows) => repo.syncSuppliers(rows, true));

  counts.accounts = await apply(
    "account",
    find("AccountQueryRs"),
    (rs) =>
      unique(
        toAccounts(rs).map(
          (a): Omit<ReckonAccount, "synced_at"> => ({
            list_id: a.listId,
            full_name: a.fullName,
            account_type: a.accountType,
            account_number: a.accountNumber,
            tax_code: a.taxCode,
            description: a.desc,
            is_active: a.isActive,
          }),
        ),
      ),
    (rows) => repo.syncAccounts(rows, true),
  );

  // Tax items carry the percentages. They come in their own query and again among the items; either will do.
  const itemsRs = find("ItemQueryRs");
  const taxItemsRs = find("ItemSalesTaxQueryRs");
  let taxItems: ItemSalesTaxRet[] | null = null;
  /** The tax items' own list came back whole, so a tax item that is not in it does not exist. */
  let taxItemListWhole = false;
  for (const rs of [taxItemsRs, itemsRs]) {
    if (!answered(rs)) continue;
    try {
      taxItems = [...(taxItems ?? []), ...toItemSalesTaxes(rs)];
      if (rs === taxItemsRs) taxItemListWhole = true;
    } catch (e) {
      console.error("applySyncResponses: the tax items could not be read", e instanceof Error ? e.message : e);
    }
  }
  const rateOf = (ref: { listId: string | null; fullName: string | null } | null): number | null => {
    if (!ref || !taxItems) return null;
    const byId = ref.listId ? taxItems.find((t) => t.listId === ref.listId) : undefined;
    const wanted = ref.fullName?.trim().toLowerCase();
    const item = byId ?? (wanted ? taxItems.find((t) => t.name.trim().toLowerCase() === wanted) : undefined);
    return item ? item.taxRatePercent : null;
  };
  /**
   * Without the rates a tax code would be stored as "no rate", and every bill using it would fail its GST check.
   * So when the tax items' own list did not arrive, the tax codes are only updated if every purchase tax item they
   * name was found some other way; otherwise they are left as they were.
   */
  const ratesKnown = (rs: QbxmlResponse): boolean => {
    if (taxItemListWhole) return true;
    try {
      return toSalesTaxCodes(rs).every((c) => !c.purchaseTaxItem || rateOf(c.purchaseTaxItem) !== null);
    } catch {
      return true; // unreadable: apply() reports it
    }
  };
  const taxCodesRs = find("SalesTaxCodeQueryRs");
  if (taxItems === null || (answered(taxCodesRs) && !ratesKnown(taxCodesRs))) {
    notUpdated.push("tax code");
  } else {
    counts.taxCodes = await apply(
      "tax code",
      taxCodesRs,
      (rs) =>
        unique(
          toSalesTaxCodes(rs).map(
            (c): Omit<ReckonTaxCode, "synced_at"> => ({
              list_id: c.listId,
              name: c.name,
              description: c.desc,
              is_taxable: c.isTaxable,
              purchase_rate_percent: rateOf(c.purchaseTaxItem),
              is_active: c.isActive,
            }),
          ),
        ),
      (rows) => repo.syncTaxCodes(rows, true),
    );
  }

  counts.items = await apply(
    "item",
    itemsRs,
    (rs) =>
      unique(
        toItems(rs)
          .filter((i) => !NOT_PURCHASE_ITEMS.has(i.itemType))
          .map(
            (i): Omit<ReckonItem, "synced_at"> => ({
              list_id: i.listId,
              full_name: i.fullName,
              item_type: i.itemType,
              description: i.desc,
              purchase_tax_code: i.purchaseTaxCode,
              is_active: i.isActive,
            }),
          ),
      ),
    (rows) => repo.syncItems(rows, true),
  );

  counts.classes = await apply(
    "class",
    find("ClassQueryRs"),
    (rs) => unique(toClasses(rs).map((c): Omit<ReckonClass, "synced_at"> => ({ list_id: c.listId, full_name: c.fullName, is_active: c.isActive }))),
    (rows) => repo.syncClasses(rows, true),
  );

  await applyTaxPreferences(ctx, find("PreferencesQueryRs"));

  if (notUpdated.length === 0) {
    await repo.saveConnection({ last_sync_at: ctx.now().toISOString(), last_sync_error: null });
    const message = `Copied ${plural(counts.suppliers, "supplier", "suppliers")}, ${plural(counts.accounts, "account", "accounts")}, ${plural(counts.taxCodes, "tax code", "tax codes")}, ${plural(counts.items, "item", "items")} and ${plural(counts.classes, "class", "classes")} from Reckon.`;
    return { ok: true, pending: false, counts, message };
  }

  const names = Array.from(new Set(notUpdated));
  const all = names.length === 5;
  const message = all
    ? "Reckon did not send any of the lists, so nothing was updated. Try again in a few minutes."
    : `Reckon did not send the ${listOf(names)} ${names.length === 1 ? "list, so it was left as it was" : "lists, so they were left as they were"}. The other lists were updated. Try again in a few minutes.`;
  await repo.saveConnection({ last_sync_error: message });
  return { ok: false, pending: false, counts, message };
}

/**
 * Keeps Reckon's "use supplier tax code" preference with the settings, where the checks on a bill read it: with it
 * on, Reckon works a bill line's GST out itself and ignores the GST it is sent (see gst_override_may_be_ignored in
 * lib/bills/validate). The supplier list Reckon sends has no tax code on it, so this one company-wide answer is all
 * there is to go on.
 *
 * It is not one of the lists. When Reckon does not answer it, or does not say, what was known before stays, and the
 * refresh is not called a failure on its account.
 */
async function applyTaxPreferences(ctx: Ctx, rs: QbxmlResponse | undefined): Promise<void> {
  if (!answered(rs)) return;
  let uses: boolean | null;
  try {
    uses = toTaxPreferences(rs).usesVendorTaxCode;
  } catch (e) {
    console.error("applySyncResponses: Reckon's tax preferences could not be read", e instanceof Error ? e.message : e);
    return;
  }
  if (uses === null) return;
  if ((await ctx.repo.getSettings()).reckon_uses_supplier_tax_code !== uses) await ctx.repo.saveSettings({ reckon_uses_supplier_tax_code: uses });
}

/**
 * Adds a supplier to Reckon and to the app's supplier list, and returns it.
 *
 * Throws ReckonCallError with a sentence for staff when the name is not usable or already taken ("invalid_input"),
 * when Reckon says no ("failed"), or when Reckon did not confirm it ("unconfirmed": the supplier may have been added;
 * refresh the lists before trying again). Throws ReckonNotReadyError when nothing could be sent.
 */
export async function createSupplierInReckon(ctx: Ctx, input: { name: string; abn?: string }): Promise<ReckonSupplier> {
  const invalid = (message: string) => new ReckonCallError("invalid_input", message);
  const name = typeof input.name === "string" ? input.name.replace(/\s+/g, " ").trim() : "";
  if (!name) throw invalid("Enter the supplier's name.");
  if (name.length > 41) throw invalid(`Reckon allows supplier names of up to 41 characters, and this one has ${name.length}. Shorten it and try again.`);
  if (name.includes(":")) throw invalid("Reckon does not allow a colon (:) in a supplier's name. Take it out and try again.");
  if (/[\u0000-\u001f\u007f]/.test(name)) throw invalid("That supplier name has characters in it that Reckon cannot store. Type it again.");

  let abn: string | undefined;
  if (typeof input.abn === "string" && input.abn.trim() !== "") {
    const digits = normaliseAbn(input.abn);
    if (!digits || !isValidAbn(digits)) throw invalid("That ABN is not a valid ABN. Check it against the invoice and try again, or leave it out.");
    abn = digits;
  }

  const taken = (existing: { name: string; is_active: boolean }) =>
    invalid(
      existing.is_active
        ? `There is already a supplier called ${existing.name} in Reckon. Choose it from the supplier list instead of adding it again.`
        : `Reckon already has a supplier called ${existing.name}, but it is marked inactive. Make it active again in Reckon, then refresh the lists in Settings.`,
    );
  const known = (await ctx.repo.getRefData({ includeInactive: true })).suppliers.find((s) => s.name.trim().toLowerCase() === name.toLowerCase());
  if (known) throw taken(known);

  let request: XmlNode;
  try {
    request = vendorAddRq({ requestId: ctx.newId(), name, companyName: name, ...(abn ? { abn } : {}) });
  } catch (e) {
    if (!(e instanceof QbxmlBuildError)) throw e;
    throw invalid("That supplier name cannot be sent to Reckon as it is. Check it for unusual characters and try again.");
  }

  // There is no log purpose of its own for this in the contract; it is filed with the list refreshes.
  const { outcome, responses } = await runQbxml(ctx, "sync", [request]);
  if (outcome.kind === "rejected") throw new ReckonCallError("failed", outcome.message);
  if (outcome.kind === "pending") {
    throw new ReckonCallError(
      "unconfirmed",
      `Reckon is still working on adding ${name}. Don't add it again: it will appear in the supplier list by itself in a few minutes.`,
    );
  }
  if (outcome.kind === "unknown" || !responses) {
    throw new ReckonCallError(
      "unconfirmed",
      `We can't tell whether Reckon added ${name}. Don't add it again yet: refresh the lists from Reckon in Settings first, and add it only if it is still missing.`,
    );
  }

  const answer = responses.find((r) => r.name === "VendorAddRs");
  if (!answer) {
    throw new ReckonCallError("unconfirmed", `Reckon's answer did not say whether ${name} was added. Refresh the lists from Reckon in Settings, and add it only if it is still missing.`);
  }
  if (answer.statusSeverity === "Error") {
    const said = (answer.statusMessage ?? "").replace(/\s+/g, " ").trim();
    if (/already in use|already exists|name .*in use/i.test(said)) {
      throw new ReckonCallError(
        "failed",
        `Reckon already has something called ${name}. A name can only be used once across suppliers, customers and employees in Reckon. If it is the supplier you want, refresh the lists from Reckon in Settings and choose it; otherwise add this one under a slightly different name.`,
      );
    }
    const quoted = said && said.length <= 300 && !/[<>{}]/.test(said) ? ` Reckon said: "${said.replace(/QuickBooks/g, "Reckon")}"` : "";
    throw new ReckonCallError(
      "failed",
      `Reckon would not add ${name}.${quoted} The usual reason is that the name is already used by a supplier, customer or employee in Reckon. Check in Reckon, then try again.`,
    );
  }

  let vendor: VendorRet | undefined;
  try {
    vendor = toVendors(answer)[0];
  } catch (e) {
    console.error("createSupplierInReckon: the new supplier could not be read", e instanceof Error ? e.message : e);
  }
  if (!vendor) {
    throw new ReckonCallError("unconfirmed", `Reckon seems to have added ${name}, but its answer could not be read. Refresh the lists from Reckon in Settings and the supplier should appear.`);
  }
  await ctx.repo.syncSuppliers([supplierRow(vendor)], false);
  const saved = await ctx.repo.getSupplier(vendor.listId);
  if (saved) return saved;
  return { ...supplierRow(vendor), synced_at: ctx.now().toISOString() };
}
