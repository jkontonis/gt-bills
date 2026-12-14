/**
 * What the supplier routes do. Not a route: the routes under /api/suppliers call these.
 *
 * A supplier's settings are what the app has learnt about it: how its bills are usually coded, notes for the AI
 * reader, and the bank details a person last confirmed. A usual account, class or tax code has to be one Reckon
 * really has, so that a new bill is never drafted with coding that cannot be sent.
 */
import type { SaveSupplierSettingsBody, SupplierDetail } from "@/lib/api/types";
import type { Ctx } from "@/lib/app/ctx";
import { findTaxCode } from "@/lib/bills/gst";
import { Refusal } from "@/lib/bills/service";
import type { SupplierSettings } from "@/lib/types";

const SUPPLIER_NOT_FOUND = "That supplier is not in the supplier list copied from Reckon. Refresh the lists from Reckon and try again.";
const no = (sentence: string, code: string) => new Refusal(sentence, "invalid", code);

/** GET /api/suppliers/[listId]: the supplier with what the app has learnt about it, or null when Reckon has no such supplier. */
export async function supplierDetail(ctx: Ctx, listId: string): Promise<SupplierDetail | null> {
  const { repo } = ctx;
  const supplier = await repo.getSupplier(listId);
  if (!supplier) return null;
  const [settings, rules] = await Promise.all([repo.getSupplierSettings(listId), repo.listLineRules(listId)]);
  return { supplier, settings, rules };
}

/** Typed text with the spaces trimmed off; nothing typed means "not set". */
const tidy = (v: string | null): string | null => (v === null ? null : v.replace(/\s+/g, " ").trim() || null);

/** Bank numbers are kept as digits only; spaces and dashes are how people write them. Null when anything else was typed. */
function bankDigits(v: string): string | null {
  const stripped = v.replace(/[\s-]/g, "");
  return /^\d+$/.test(stripped) ? stripped : null;
}

const bsbWords = (digits: string | null) => (digits ? `${digits.slice(0, 3)}-${digits.slice(3)}` : "none");

/** PUT /api/suppliers/[listId]: checks the fields being changed and saves them. Answers the settings as saved. */
export async function saveSupplierSettings(ctx: Ctx, listId: string, body: SaveSupplierSettingsBody, staffId: string): Promise<SupplierSettings> {
  const { repo } = ctx;
  const supplier = await repo.getSupplier(listId);
  if (!supplier) throw new Refusal(SUPPLIER_NOT_FOUND, "not_found");

  const [refData, before] = await Promise.all([repo.getRefData({ includeInactive: true }), repo.getSupplierSettings(listId)]);
  const patch: SaveSupplierSettingsBody = {};

  if (body.line_mode !== undefined) patch.line_mode = body.line_mode;

  if (body.default_account_list_id !== undefined) {
    const wanted = tidy(body.default_account_list_id);
    if (wanted !== null) {
      const account = refData.accounts.find((a) => a.list_id === wanted);
      if (!account) throw no("That account is not in the account list copied from Reckon. Choose the usual account again.", "account_unknown");
      if (!account.is_active) throw no(`The account ${account.full_name} is marked inactive in Reckon. Choose a different usual account.`, "account_inactive");
    }
    patch.default_account_list_id = wanted;
  }

  if (body.default_class_list_id !== undefined) {
    const wanted = tidy(body.default_class_list_id);
    if (wanted !== null) {
      const cls = refData.classes.find((c) => c.list_id === wanted);
      if (!cls) throw no("That class is not in the class list copied from Reckon. Choose the usual class again, or clear it.", "class_unknown");
      if (!cls.is_active) throw no(`The class ${cls.full_name} is marked inactive in Reckon. Choose a different usual class, or clear it.`, "class_inactive");
    }
    patch.default_class_list_id = wanted;
  }

  if (body.default_tax_code !== undefined) {
    const wanted = tidy(body.default_tax_code);
    if (wanted === null) {
      patch.default_tax_code = null; // follow what each invoice shows
    } else {
      const code = findTaxCode(wanted, refData.taxCodes);
      if (!code) throw no(`${wanted} is not one of the tax codes copied from Reckon. Choose the usual tax code again, or clear it.`, "tax_code_unknown");
      if (!code.is_active) throw no(`The tax code ${code.name} is marked inactive in Reckon. Choose a different usual tax code, or clear it.`, "tax_code_inactive");
      patch.default_tax_code = code.name;
    }
  }

  if (body.notes !== undefined) patch.notes = body.notes === null ? null : body.notes.trim() || null;

  if (body.bank_bsb !== undefined) {
    const typed = tidy(body.bank_bsb);
    const digits = typed === null ? null : bankDigits(typed);
    if (typed !== null && (digits === null || digits.length !== 6)) throw no("A BSB has six digits, like 063-000. Check the BSB and enter it again, or clear it.", "bsb_invalid");
    patch.bank_bsb = digits;
  }
  if (body.bank_account !== undefined) {
    const typed = tidy(body.bank_account);
    const digits = typed === null ? null : bankDigits(typed);
    if (typed !== null && (digits === null || digits.length > 10)) {
      throw no("A bank account number is digits only, ten at most. Check the account number and enter it again, or clear it.", "bank_account_invalid");
    }
    patch.bank_account = digits;
  }

  const saved = await repo.saveSupplierSettings(listId, patch);

  // Bank details decide where money goes, so a change made by hand is written down with who made it.
  const bsbChanged = patch.bank_bsb !== undefined && patch.bank_bsb !== (before?.bank_bsb ?? null);
  const accountChanged = patch.bank_account !== undefined && patch.bank_account !== (before?.bank_account ?? null);
  if (bsbChanged || accountChanged) {
    await repo.addEvent({
      bill_id: null,
      document_id: null,
      actor_id: staffId,
      type: "supplier_bank_details_changed",
      detail: `${supplier.name}: bank details changed by hand to BSB ${bsbWords(saved.bank_bsb)}, account ${saved.bank_account ?? "none"}.`,
    });
  }
  return saved;
}
