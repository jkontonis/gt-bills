/**
 * What PUT /api/settings will and will not accept. Not a route: the route beside it calls this.
 *
 * The settings steer every bill that is sent, so nothing is saved that would make bills fail later or be entered
 * wrongly: a tax code or an Accounts Payable account has to be one Reckon really has (as last copied in), and the
 * amounts are always sent excluding GST.
 */
import type { Ctx } from "@/lib/app/ctx";
import { findTaxCode, rateFor } from "@/lib/bills/gst";
import { Refusal } from "@/lib/bills/service";
import type { AppSettings, RefData } from "@/lib/types";

/** A send may not be written off as "never arrived" sooner than this: Reckon can sit on a request for a long while. */
export const MIN_GRACE_MINUTES = 30;
/** A week. Longer than that and a lost send would never be noticed. */
export const MAX_GRACE_MINUTES = 7 * 24 * 60;

const GROSS_REFUSED =
  "This version of the app always sends amounts excluding GST, with the GST stated on each line. Reckon only accepts amounts that include GST when a company preference is switched on, so that choice is not offered. Leave the setting as it is.";

const no = (sentence: string, code: string) => new Refusal(sentence, "invalid", code);

function checkedTaxCode(name: string, refData: RefData, what: "with GST" | "GST-free"): string {
  const code = findTaxCode(name.trim(), refData.taxCodes);
  if (!code) {
    throw no(`${name.trim() || "That"} is not one of the tax codes copied from Reckon. Refresh the lists from Reckon, then choose the tax code for purchases ${what === "with GST" ? "with GST" : "that are GST-free"} again.`, "tax_code_unknown");
  }
  if (!code.is_active) throw no(`The tax code ${code.name} is marked inactive in Reckon. Choose a different tax code, or make it active in Reckon and refresh the lists.`, "tax_code_inactive");
  const rate = rateFor(code.name, refData.taxCodes);
  if (what === "with GST" && rate === 0) {
    throw no(`${code.name} is a GST-free tax code in Reckon, so it cannot be the tax code for purchases with GST. Choose a code that carries GST, such as NCG.`, "tax_code_wrong_kind");
  }
  if (what === "GST-free" && rate !== null && rate > 0) {
    throw no(`${code.name} carries GST in Reckon, so it cannot be the tax code for GST-free purchases. Choose a GST-free code, such as NCF.`, "tax_code_wrong_kind");
  }
  return code.name;
}

/** Checks the fields being changed against the lists copied from Reckon and saves them. Answers the settings as saved. */
export async function saveAppSettings(ctx: Ctx, body: Partial<AppSettings>, staffId: string): Promise<AppSettings> {
  const { repo } = ctx;
  if (body.amounts_mode === "gross") throw no(GROSS_REFUSED, "gross_not_supported");

  const [current, refData] = await Promise.all([repo.getSettings(), repo.getRefData({ includeInactive: true })]);
  const patch: Partial<AppSettings> = {};

  if (body.gst_tax_code !== undefined) patch.gst_tax_code = checkedTaxCode(body.gst_tax_code, refData, "with GST");
  if (body.gst_free_tax_code !== undefined) patch.gst_free_tax_code = checkedTaxCode(body.gst_free_tax_code, refData, "GST-free");
  if (patch.gst_tax_code !== undefined || patch.gst_free_tax_code !== undefined) {
    const withGst = patch.gst_tax_code ?? current.gst_tax_code;
    const gstFree = patch.gst_free_tax_code ?? current.gst_free_tax_code;
    if (withGst.trim().toLowerCase() === gstFree.trim().toLowerCase()) {
      throw no("The tax code for purchases with GST and the tax code for GST-free purchases cannot be the same code. Choose two different codes.", "tax_codes_same");
    }
  }

  if (body.ap_account_list_id !== undefined) {
    const wanted = body.ap_account_list_id?.trim() || null;
    if (wanted === null) {
      patch.ap_account_list_id = null; // Reckon uses its own default Accounts Payable account
    } else {
      const account = refData.accounts.find((a) => a.list_id === wanted);
      if (!account) throw no("That account is not in the account list copied from Reckon. Refresh the lists from Reckon, then choose the Accounts Payable account again.", "ap_account_unknown");
      if (!account.is_active) throw no(`The account ${account.full_name} is marked inactive in Reckon. Choose a different Accounts Payable account.`, "ap_account_inactive");
      if (account.account_type !== "AccountsPayable") {
        throw no(`${account.full_name} is not an Accounts Payable account in Reckon, and bills can only be entered against one that is. Choose an Accounts Payable account, or leave it empty to use Reckon's own.`, "ap_account_wrong_type");
      }
      patch.ap_account_list_id = account.list_id;
    }
  }

  if (body.unknown_grace_minutes !== undefined) {
    const minutes = body.unknown_grace_minutes;
    if (!Number.isInteger(minutes) || minutes < MIN_GRACE_MINUTES || minutes > MAX_GRACE_MINUTES) {
      throw no(
        `The time to wait for Reckon to confirm a bill has to be between ${MIN_GRACE_MINUTES} minutes and ${MAX_GRACE_MINUTES / (24 * 60)} days (${MAX_GRACE_MINUTES} minutes). Any shorter and a bill Reckon is still working on could be sent twice.`,
        "grace_out_of_range",
      );
    }
    patch.unknown_grace_minutes = minutes;
  }
  if (body.amounts_mode !== undefined) patch.amounts_mode = "net";

  const WORDS: Record<keyof AppSettings, string> = {
    gst_tax_code: "tax code for purchases with GST",
    gst_free_tax_code: "tax code for GST-free purchases",
    amounts_mode: "how amounts are sent",
    ap_account_list_id: "Accounts Payable account",
    unknown_grace_minutes: "time to wait for Reckon to confirm a bill",
    reckon_uses_supplier_tax_code: "Reckon's supplier tax code setting", // copied from Reckon with the lists; never in a patch from staff
  };
  const changed = (Object.keys(patch) as Array<keyof AppSettings>).filter((key) => patch[key] !== current[key]);
  if (changed.length === 0) return current;

  const saved = await repo.saveSettings(patch);
  await repo.addEvent({ bill_id: null, document_id: null, actor_id: staffId, type: "settings_changed", detail: `Settings changed: ${changed.map((key) => WORDS[key]).join(", ")}.` });
  return saved;
}
