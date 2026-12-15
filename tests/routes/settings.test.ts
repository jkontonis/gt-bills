/**
 * The routes for the app's settings (/api/settings), what it has learnt about each supplier (/api/suppliers) and the
 * scheduled jobs' door (/api/cron), called the way Next calls them on the in-memory Repo. The housekeeping and the
 * copy of the lists that /api/cron runs are stand-ins here; they have tests of their own.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  who: { staff: null, email: null } as { staff: unknown; email: string | null },
  world: null as unknown as import("../service/helpers").TestWorld,
  order: [] as string[],
  tick: vi.fn(),
  syncReferenceData: vi.fn(),
}));

vi.mock("@/lib/supabase/server", () => ({
  currentStaff: async () => h.who,
  supabaseAdmin: () => {
    throw new Error("there is no database in this test");
  },
  supabaseServer: async () => {
    throw new Error("there is no database in this test");
  },
}));
vi.mock("@/lib/app/ctx", () => ({ serverCtx: () => h.world.ctx }));
vi.mock("@/lib/tick", () => ({ tick: (...a: unknown[]) => h.tick(...a) }));
vi.mock("@/lib/reckon/sync", async (original) => ({
  ...(await original<typeof import("@/lib/reckon/sync")>()),
  syncReferenceData: (...a: unknown[]) => h.syncReferenceData(...a),
}));

import { POST as cronRoute } from "@/app/api/cron/route";
import { GET as getSettingsRoute, PUT as putSettingsRoute } from "@/app/api/settings/route";
import { MAX_GRACE_MINUTES, MIN_GRACE_MINUTES } from "@/app/api/settings/save";
import { graceMinutesProblem } from "@/lib/graceMinutes";
import { GET as getSupplierRoute, PUT as putSupplierRoute } from "@/app/api/suppliers/[listId]/route";
import { DELETE as deleteRuleRoute } from "@/app/api/suppliers/rules/[id]/route";
import type { SettingsResponse, SupplierDetail, SyncResponse, TickResponse } from "@/lib/api/types";
import { DEFAULT_SETTINGS } from "@/lib/repo/memory";
import { ReckonNotReadyError } from "@/lib/reckon/session";
import type { SupplierSettings } from "@/lib/types";
import { ACC_AP, ACC_OLD, CLASS_OLD, CLASS_PLANT } from "../bills/helpers";
import { ACC_FREIGHT, ACC_POULTRY, SUP, world } from "../service/helpers";
import { params, read, refused, request, signedInAs, signedOut, stranger } from "./helpers";

const NO_SUCH_ID = "7b0c5a3e-52d1-4d0e-9a36-0c7f1e2d3a4b";
const CRON_SECRET = "a-long-secret-only-the-scheduled-jobs-know";

beforeEach(async () => {
  h.world = await world();
  h.who = signedInAs(h.world.admin);
  h.order = [];
  h.tick.mockReset().mockImplementation(async () => {
    throw new Error("tick was not expected to be called");
  });
  h.syncReferenceData.mockReset().mockImplementation(async () => {
    throw new Error("syncReferenceData was not expected to be called");
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const settingsNow = () => h.world.repo.getSettings();
const events = () => h.world.repo._state.events;
const putSettings = (body: unknown) => putSettingsRoute(request("PUT", "/api/settings", { body }));
const supplierPath = (listId: string) => `/api/suppliers/${encodeURIComponent(listId)}`;
const getSupplier = (listId: string) => getSupplierRoute(request("GET", supplierPath(listId)), params({ listId }));
const putSupplier = (listId: string, body: unknown) => putSupplierRoute(request("PUT", supplierPath(listId), { body }), params({ listId }));
const deleteRule = (id: string) => deleteRuleRoute(request("DELETE", `/api/suppliers/rules/${id}`), params({ id }));

// ---------------------------------------------------------------------------------------------------------------------
describe("who may call these routes", () => {
  const routes: Array<[string, () => Promise<Response>]> = [
    ["GET /api/settings", () => getSettingsRoute(request("GET", "/api/settings"))],
    ["PUT /api/settings", () => putSettings({ unknown_grace_minutes: 120 })],
    ["GET /api/suppliers/[listId]", () => getSupplier(SUP)],
    ["PUT /api/suppliers/[listId]", () => putSupplier(SUP, { notes: "Prices are per kilo." })],
    ["DELETE /api/suppliers/rules/[id]", () => deleteRule(NO_SUCH_ID)],
  ];

  it.each(routes)("%s answers 401 when nobody is signed in", async (_name, call) => {
    h.who = signedOut;
    expect((await refused(await call(), 401)).code).toBe("signed_out");
  });

  it.each(routes)("%s answers 403 to a sign-in that is not on the staff list", async (_name, call) => {
    h.who = stranger;
    expect((await refused(await call(), 403)).code).toBe("not_staff");
  });

  it.each(routes)("%s answers 403 to a staff member who has been switched off", async (_name, call) => {
    h.who = signedInAs({ ...h.world.staff, active: false });
    expect((await refused(await call(), 403)).code).toBe("not_staff");
  });

  it("nothing was changed by anyone who was turned away", async () => {
    for (const who of [signedOut, stranger, signedInAs({ ...h.world.admin, active: false })]) {
      h.who = who;
      for (const [, call] of routes) await call();
    }
    expect(await settingsNow()).toEqual(DEFAULT_SETTINGS);
    expect(await h.world.repo.getSupplierSettings(SUP)).toBeNull();
    expect(events()).toEqual([]);
  });

  it("only an admin may change the settings; any staff member may read them", async () => {
    h.who = signedInAs(h.world.staff);
    const body = await refused(await putSettings({ unknown_grace_minutes: 120 }), 403);
    expect(body.code).toBe("admin_only");
    expect(await settingsNow()).toEqual(DEFAULT_SETTINGS);
    const response = await getSettingsRoute(request("GET", "/api/settings"));
    expect(response.status).toBe(200);
    expect(await read<SettingsResponse>(response)).toEqual(DEFAULT_SETTINGS);
  });

  it("staff who are not admins may look after what the app has learnt about a supplier", async () => {
    h.who = signedInAs(h.world.staff);
    expect((await getSupplier(SUP)).status).toBe(200);
    expect((await putSupplier(SUP, { notes: "Prices are per kilo." })).status).toBe(200);
    expect((await deleteRule(NO_SUCH_ID)).status).toBe(204);
  });

  it("a change asked for by a page on another site is refused", async () => {
    const response = await putSettingsRoute(request("PUT", "/api/settings", { body: { unknown_grace_minutes: 120 }, origin: "https://evil.example" }));
    expect((await refused(response, 403)).code).toBe("bad_origin");
    expect(await settingsNow()).toEqual(DEFAULT_SETTINGS);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("PUT /api/settings", () => {
  it("saves the fields sent, answers with the settings as saved, and writes down who changed what", async () => {
    const response = await putSettings({ gst_tax_code: "CAG", ap_account_list_id: ACC_AP, unknown_grace_minutes: 120 });
    expect(response.status).toBe(200);
    const saved = await read<SettingsResponse>(response);
    expect(saved).toEqual({ ...DEFAULT_SETTINGS, gst_tax_code: "CAG", ap_account_list_id: ACC_AP, unknown_grace_minutes: 120 });
    expect(await settingsNow()).toEqual(saved);
    expect(events()).toHaveLength(1);
    expect(events()[0]).toMatchObject({ type: "settings_changed", actor_id: h.world.admin.id, bill_id: null, document_id: null });
    expect(events()[0].detail).toMatch(/tax code for purchases with GST/);
    expect(events()[0].detail).toMatch(/Accounts Payable account/);
    expect(events()[0].detail).toMatch(/time to wait/);
  });

  it("writes nothing down when nothing really changed", async () => {
    const response = await putSettings({ gst_tax_code: DEFAULT_SETTINGS.gst_tax_code, amounts_mode: "net", ap_account_list_id: null });
    expect(await read<SettingsResponse>(response)).toEqual(DEFAULT_SETTINGS);
    expect((await putSettings({})).status).toBe(200);
    expect(events()).toEqual([]);
  });

  it("refuses amounts including GST with a sentence that says why, and saves nothing sent with it", async () => {
    const body = await refused(await putSettings({ amounts_mode: "gross", unknown_grace_minutes: 120 }), 400);
    expect(body.code).toBe("gross_not_supported");
    expect(body.error).toMatch(/always sends amounts excluding GST/);
    expect(body.error).toMatch(/company preference/);
    expect(await settingsNow()).toEqual(DEFAULT_SETTINGS);
    expect(events()).toEqual([]);
  });

  it("refuses a tax code that Reckon does not have, has switched off, or that is the wrong kind", async () => {
    const cases: Array<[Record<string, unknown>, string, RegExp]> = [
      [{ gst_tax_code: "GST" }, "tax_code_unknown", /GST is not one of the tax codes copied from Reckon/],
      [{ gst_free_tax_code: "FRE" }, "tax_code_unknown", /FRE is not one of the tax codes/],
      [{ gst_tax_code: "OLD" }, "tax_code_inactive", /OLD is marked inactive/],
      [{ gst_tax_code: "NCF" }, "tax_code_wrong_kind", /NCF is a GST-free tax code/],
      [{ gst_free_tax_code: "CAG" }, "tax_code_wrong_kind", /CAG carries GST/],
      [{ gst_tax_code: "CAG", gst_free_tax_code: "cag" }, "tax_code_wrong_kind", /carries GST/],
      // ODD is a code Reckon gives no rate for, so it could be either kind; it still cannot be both at once
      [{ gst_tax_code: "ODD", gst_free_tax_code: "odd" }, "tax_codes_same", /cannot be the same code/],
    ];
    for (const [sent, code, words] of cases) {
      const body = await refused(await putSettings(sent), 400);
      expect(body.code).toBe(code);
      expect(body.error).toMatch(words);
    }
    expect(await settingsNow()).toEqual(DEFAULT_SETTINGS);
    expect(events()).toEqual([]);
  });

  it("stores a tax code under the name Reckon gives it, however it was typed", async () => {
    const saved = await read<SettingsResponse>(await putSettings({ gst_tax_code: " cag " }));
    expect(saved.gst_tax_code).toBe("CAG");
  });

  it("refuses an Accounts Payable account that Reckon does not have, has switched off, or that is another kind of account", async () => {
    const cases: Array<[string, string]> = [
      ["80000099-1700000099", "ap_account_unknown"],
      [ACC_OLD, "ap_account_inactive"],
      [ACC_FREIGHT, "ap_account_wrong_type"],
    ];
    for (const [id, code] of cases) expect((await refused(await putSettings({ ap_account_list_id: id }), 400)).code).toBe(code);
    expect((await settingsNow()).ap_account_list_id).toBeNull();
  });

  it("takes an Accounts Payable account Reckon has, and clears it again", async () => {
    expect((await read<SettingsResponse>(await putSettings({ ap_account_list_id: ACC_AP }))).ap_account_list_id).toBe(ACC_AP);
    expect((await read<SettingsResponse>(await putSettings({ ap_account_list_id: null }))).ap_account_list_id).toBeNull();
    expect((await read<SettingsResponse>(await putSettings({ ap_account_list_id: ACC_AP }))).ap_account_list_id).toBe(ACC_AP);
    expect((await read<SettingsResponse>(await putSettings({ ap_account_list_id: "  " }))).ap_account_list_id).toBeNull();
  });

  it("keeps the wait for an unconfirmed bill within limits that cannot lead to a bill sent twice", async () => {
    for (const minutes of [MIN_GRACE_MINUTES - 1, 0, -5, MAX_GRACE_MINUTES + 1]) {
      const body = await refused(await putSettings({ unknown_grace_minutes: minutes }), 400);
      expect(body.code).toBe("grace_out_of_range");
      expect(body.error).toMatch(/between 30 minutes and 7 days/);
    }
    expect((await refused(await putSettings({ unknown_grace_minutes: 45.5 }), 400)).error).toBe("Enter the waiting time as a whole number of minutes.");
    expect((await refused(await putSettings({ unknown_grace_minutes: "60" }), 400)).code).toBe("invalid");
    expect((await settingsNow()).unknown_grace_minutes).toBe(DEFAULT_SETTINGS.unknown_grace_minutes);
    for (const minutes of [MIN_GRACE_MINUTES, MAX_GRACE_MINUTES]) {
      expect((await read<SettingsResponse>(await putSettings({ unknown_grace_minutes: minutes }))).unknown_grace_minutes).toBe(minutes);
    }
  });

  it("Settings > Bills lets through exactly the waiting times the server takes, and says why it turns the others away", async () => {
    // Settings once took 1 to 1440 minutes: 10 passed the screen and was then refused here, 2000 the other way round
    for (const text of ["10", "1", "29", "30", "65", "1440", "2000", String(MAX_GRACE_MINUTES), String(MAX_GRACE_MINUTES + 1)]) {
      const minutes = Number(text);
      const screen = graceMinutesProblem(text);
      const res = await putSettings({ unknown_grace_minutes: minutes });
      expect({ text, screenTakesIt: screen === null }).toEqual({ text, screenTakesIt: res.status === 200 });
      if (screen !== null) expect(screen).toBe("Enter a number of minutes from 30 to 10,080 (a week). Any shorter and a bill Reckon is still working on could be sent twice.");
    }
    for (const text of ["", "  ", "abc", "45.5", "-5", "1e3"]) expect(graceMinutesProblem(text)).toBe("Enter a whole number of minutes.");
    expect(graceMinutesProblem(" 90 ")).toBeNull();
  });

  it("refuses a body that is not in the expected form, and drops fields it does not know", async () => {
    for (const body of [{ amounts_mode: "both" }, { gst_tax_code: "" }, { gst_tax_code: 10 }, { ap_account_list_id: 7 }, []]) {
      expect((await refused(await putSettings(body), 400)).code).toBe("invalid");
    }
    expect((await refused(await putSettingsRoute(request("PUT", "/api/settings", { raw: "{" })), 400)).code).toBe("invalid");
    const saved = await read<Record<string, unknown>>(await putSettings({ unknown_grace_minutes: 90, id: 2, role: "admin" }));
    expect(saved).toEqual({ ...DEFAULT_SETTINGS, unknown_grace_minutes: 90 });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("GET /api/suppliers/[listId]", () => {
  it("answers with the supplier, what has been set for it, and the line rules learnt for it", async () => {
    await h.world.repo.saveSupplierSettings(SUP, { default_account_list_id: ACC_POULTRY, notes: "Prices are per kilo." });
    await h.world.repo.upsertLineRule({ supplier_list_id: SUP, match_text: "freight", target: "account", account_list_id: ACC_FREIGHT, item_list_id: null, class_list_id: null, tax_code: "NCG" });
    await h.world.repo.upsertLineRule({ supplier_list_id: "S-VISY", match_text: "cartons", target: "account", account_list_id: ACC_FREIGHT, item_list_id: null, class_list_id: null, tax_code: null });
    const response = await getSupplier(SUP);
    expect(response.status).toBe(200);
    const detail = await read<SupplierDetail>(response);
    expect(detail.supplier).toMatchObject({ list_id: SUP, name: "Hazeldene's Chicken Farm" });
    expect(detail.settings).toMatchObject({ supplier_list_id: SUP, default_account_list_id: ACC_POULTRY, notes: "Prices are per kilo." });
    expect(detail.rules.map((r) => r.match_text)).toEqual(["freight"]);
  });

  it("answers with no settings and no rules for a supplier nothing has been learnt about", async () => {
    const detail = await read<SupplierDetail>(await getSupplier("S-VISY"));
    expect(detail.supplier.name).toBe("Visy Board");
    expect(detail.settings).toBeNull();
    expect(detail.rules).toEqual([]);
  });

  it("answers 404 with a sentence for a supplier that is not in the list copied from Reckon", async () => {
    for (const listId of ["80000099-1700000099", " ", "x".repeat(101), "S-VISY\u0000"]) {
      const body = await refused(await getSupplier(listId), 404);
      expect(body.code).toBe("not_found");
      expect(body.error).toMatch(/not in the supplier list copied from Reckon/);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("PUT /api/suppliers/[listId]", () => {
  it("saves the fields sent and answers with the settings as saved", async () => {
    const response = await putSupplier(SUP, { line_mode: "lines", default_account_list_id: ACC_POULTRY, default_class_list_id: CLASS_PLANT, default_tax_code: "ncg", notes: "  Prices are per kilo.  " });
    expect(response.status).toBe(200);
    const saved = await read<SupplierSettings>(response);
    expect(saved).toMatchObject({
      supplier_list_id: SUP,
      line_mode: "lines",
      default_account_list_id: ACC_POULTRY,
      default_class_list_id: CLASS_PLANT,
      default_tax_code: "NCG",
      notes: "Prices are per kilo.",
      bank_bsb: null,
      bank_account: null,
    });
    expect(await h.world.repo.getSupplierSettings(SUP)).toEqual(saved);
    expect(events()).toEqual([]); // coding habits are not bank details: no history entry
  });

  it("changes only what was sent, and clears what is sent empty", async () => {
    await putSupplier(SUP, { default_account_list_id: ACC_POULTRY, default_tax_code: "NCG", notes: "Prices are per kilo." });
    const saved = await read<SupplierSettings>(await putSupplier(SUP, { default_tax_code: "", notes: "   ", default_class_list_id: null }));
    expect(saved).toMatchObject({ default_account_list_id: ACC_POULTRY, default_tax_code: null, notes: null, default_class_list_id: null });
  });

  it("refuses usual coding that Reckon does not have or has switched off", async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ default_account_list_id: "80000099-1700000099" }, "account_unknown"],
      [{ default_account_list_id: ACC_OLD }, "account_inactive"],
      [{ default_class_list_id: "80000098-1700000098" }, "class_unknown"],
      [{ default_class_list_id: CLASS_OLD }, "class_inactive"],
      [{ default_tax_code: "GST" }, "tax_code_unknown"],
      [{ default_tax_code: "OLD" }, "tax_code_inactive"],
    ];
    for (const [sent, code] of cases) expect((await refused(await putSupplier(SUP, { notes: "kept out", ...sent }), 400)).code).toBe(code);
    expect(await h.world.repo.getSupplierSettings(SUP)).toBeNull();
  });

  it("keeps bank details as digits, and writes down who changed them by hand", async () => {
    h.who = signedInAs(h.world.staff);
    const saved = await read<SupplierSettings>(await putSupplier(SUP, { bank_bsb: "063-000", bank_account: "1234 5678" }));
    expect(saved).toMatchObject({ bank_bsb: "063000", bank_account: "12345678" });
    expect(events()).toHaveLength(1);
    expect(events()[0]).toMatchObject({ type: "supplier_bank_details_changed", actor_id: h.world.staff.id, bill_id: null });
    expect(events()[0].detail).toBe("Hazeldene's Chicken Farm: bank details changed by hand to BSB 063-000, account 12345678.");

    await putSupplier(SUP, { bank_bsb: "063 000", bank_account: "12345678", notes: "Same details, typed again." });
    expect(events()).toHaveLength(1); // nothing about the bank details changed

    const cleared = await read<SupplierSettings>(await putSupplier(SUP, { bank_bsb: "", bank_account: null }));
    expect(cleared).toMatchObject({ bank_bsb: null, bank_account: null });
    expect(events()).toHaveLength(2);
    expect(events()[1].detail).toMatch(/BSB none, account none/);
  });

  it("refuses bank details that could not be real, and keeps the ones already there", async () => {
    await putSupplier(SUP, { bank_bsb: "063-000", bank_account: "12345678" });
    for (const bank_bsb of ["06300", "0630001", "063-00A", "BSB 063-000"]) expect((await refused(await putSupplier(SUP, { bank_bsb }), 400)).code).toBe("bsb_invalid");
    for (const bank_account of ["12345678901", "1234-56x8", "acct 12345678"]) expect((await refused(await putSupplier(SUP, { bank_account }), 400)).code).toBe("bank_account_invalid");
    expect(await h.world.repo.getSupplierSettings(SUP)).toMatchObject({ bank_bsb: "063000", bank_account: "12345678" });
    expect(events()).toHaveLength(1);
  });

  it("answers 404 for a supplier that is not in the list, and saves nothing for it", async () => {
    const body = await refused(await putSupplier("80000099-1700000099", { notes: "x" }), 404);
    expect(body.code).toBe("not_found");
    expect(body.error).toMatch(/not in the supplier list copied from Reckon/);
    expect(await h.world.repo.listSupplierSettings()).toEqual([]);
  });

  it("refuses a body that is not in the expected form, and never takes the supplier or the time from the body", async () => {
    for (const body of [{ line_mode: "detail" }, { notes: 5 }, { default_account_list_id: 12 }, []]) {
      expect((await refused(await putSupplier(SUP, body), 400)).code).toBe("invalid");
    }
    expect((await refused(await putSupplier(SUP, { notes: "x".repeat(2001) }), 400)).error).toBe("The reading notes is too long. Shorten it to 2000 characters or fewer.");
    const saved = await read<SupplierSettings>(await putSupplier(SUP, { notes: "ok", supplier_list_id: "S-VISY", updated_at: "1999-01-01T00:00:00Z" }));
    expect(saved.supplier_list_id).toBe(SUP);
    expect(saved.updated_at).not.toBe("1999-01-01T00:00:00Z");
    expect(await h.world.repo.getSupplierSettings("S-VISY")).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("DELETE /api/suppliers/rules/[id]", () => {
  it("forgets one learnt rule and leaves the others", async () => {
    const rule = { supplier_list_id: SUP, target: "account" as const, account_list_id: ACC_FREIGHT, item_list_id: null, class_list_id: null, tax_code: null };
    await h.world.repo.upsertLineRule({ ...rule, match_text: "freight" });
    await h.world.repo.upsertLineRule({ ...rule, match_text: "pallets" });
    const [freight] = (await h.world.repo.listLineRules(SUP)).filter((r) => r.match_text === "freight");
    const response = await deleteRule(freight.id);
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
    expect((await h.world.repo.listLineRules(SUP)).map((r) => r.match_text)).toEqual(["pallets"]);
    expect((await deleteRule(freight.id)).status).toBe(204); // already gone is not an error
  });

  it("answers 404 for an id that could not be a rule's", async () => {
    for (const id of ["42", "freight", "../settings"]) expect((await refused(await deleteRule(id), 404)).code).toBe("not_found");
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("POST /api/cron", () => {
  const TICKED: TickResponse = { changed: 1, in_flight: 0 };
  const SYNCED: SyncResponse = { ok: true, pending: false, counts: { suppliers: 4, accounts: 5, taxCodes: 5, items: 2, classes: 2 }, message: "The lists were copied from Reckon." };
  /** A call the way pg_net makes it: no Origin, no sign-in cookie, the secret as a bearer token. */
  const cron = (body: unknown, authorization: string | null = `Bearer ${CRON_SECRET}`) =>
    cronRoute(request("POST", "/api/cron", { body, origin: null, headers: authorization === null ? {} : { authorization } }));

  beforeEach(() => {
    vi.stubEnv("CRON_SECRET", CRON_SECRET);
    h.who = signedOut; // the scheduled job has no sign-in
    h.tick.mockImplementation(async () => {
      h.order.push("tick");
      return TICKED;
    });
    h.syncReferenceData.mockImplementation(async () => {
      h.order.push("sync");
      return SYNCED;
    });
  });

  it("runs the housekeeping for the job 'tick'", async () => {
    const response = await cron({ job: "tick" });
    expect(response.status).toBe(200);
    expect(await read(response)).toEqual({ job: "tick", tick: TICKED });
    expect(h.order).toEqual(["tick"]);
    // the housekeeping is told when this request must be finished: 270 of the 300 seconds the route is allowed
    expect(h.tick).toHaveBeenCalledWith(h.world.ctx, { deadline: new Date(h.world.ctx.now().getTime() + 270_000) });
  });

  it("runs the housekeeping and then copies the lists for the job 'sync'", async () => {
    const response = await cron({ job: "sync" });
    expect(response.status).toBe(200);
    // (log_removed: D-4, the old Reckon log entries cleared after the copy; none are old here)
    expect(await read(response)).toEqual({ job: "sync", tick: TICKED, sync: SYNCED, log_removed: 0 });
    expect(h.order).toEqual(["tick", "sync"]);
    // X-2: one deadline for both. The refresh is planned against what the housekeeping left of the request's
    // 270 seconds, not against a fresh 270 of its own (which would run past the 300 the route is allowed).
    const started = h.world.ctx.now().getTime();
    const [, tickOpts] = h.tick.mock.calls[0] as [unknown, { deadline: Date }];
    const [syncCtx, syncOpts] = h.syncReferenceData.mock.calls[0] as [unknown, { deadline: Date }];
    expect(syncCtx).toBe(h.world.ctx);
    expect(tickOpts.deadline).toBeInstanceOf(Date);
    expect(syncOpts.deadline).toBe(tickOpts.deadline);
    expect(tickOpts.deadline.getTime()).toBe(started + 270_000);
  });

  it("gives the refresh the same deadline however long the housekeeping took", async () => {
    const started = h.world.ctx.now().getTime();
    h.tick.mockImplementation(async () => {
      h.world.tick(200_000); // the housekeeping used 200 seconds
      return TICKED;
    });
    await cron({ job: "sync" });
    const [, syncOpts] = h.syncReferenceData.mock.calls[0] as [unknown, { deadline: Date }];
    expect(syncOpts.deadline.getTime()).toBe(started + 270_000);
  });

  it("lets nobody in without the secret, signed in or not", async () => {
    h.who = signedInAs(h.world.admin);
    const attempts = [null, "", "Bearer", "Bearer ", `Bearer ${CRON_SECRET}x`, `Bearer ${CRON_SECRET.slice(0, -1)}`, `bearer ${CRON_SECRET}`, `Basic ${CRON_SECRET}`, CRON_SECRET, `Bearer  ${CRON_SECRET}`];
    for (const authorization of attempts) {
      const body = await refused(await cron({ job: "sync" }, authorization), 401);
      expect(body.code).toBe("unauthorised");
      expect(JSON.stringify(body)).not.toContain(CRON_SECRET);
    }
    expect(h.order).toEqual([]);
  });

  it("lets nobody in at all when the server has no secret set", async () => {
    for (const value of ["", "   "]) {
      vi.stubEnv("CRON_SECRET", value);
      for (const authorization of [null, "Bearer ", "Bearer", `Bearer ${value}`, "Bearer undefined"]) {
        expect((await refused(await cron({ job: "tick" }, authorization), 401)).code).toBe("unauthorised");
      }
    }
    expect(h.order).toEqual([]);
  });

  it("checks the secret before it reads the body", async () => {
    const response = await cronRoute(request("POST", "/api/cron", { raw: "not json", origin: null }));
    expect((await refused(response, 401)).code).toBe("unauthorised");
  });

  it("refuses a job it does not know, with the secret, and runs nothing", async () => {
    for (const body of [{}, { job: "post" }, { job: ["tick"] }, { job: "TICK" }]) expect((await refused(await cron(body), 400)).code).toBe("invalid");
    expect((await refused(await cronRoute(request("POST", "/api/cron", { origin: null, headers: { authorization: `Bearer ${CRON_SECRET}` } })), 400)).code).toBe("invalid");
    expect(h.order).toEqual([]);
  });

  it("answers with the copy's own reason when Reckon cannot be asked, so the job's log shows why", async () => {
    // lib/reckon/sync reports "not connected" and the like in its answer rather than by throwing
    const failed: SyncResponse = { ok: false, pending: false, counts: null, message: new ReckonNotReadyError("not_connected").userMessage };
    h.syncReferenceData.mockResolvedValue(failed);
    const response = await cron({ job: "sync" });
    expect(response.status).toBe(200);
    expect(await read(response)).toEqual({ job: "sync", tick: TICKED, sync: failed, log_removed: 0 });
    expect(h.tick).toHaveBeenCalledTimes(1); // the housekeeping still ran first
  });

  it("answers 500 with a general sentence when the housekeeping fails in a way nobody planned for", async () => {
    h.tick.mockRejectedValue(new Error("connection terminated unexpectedly"));
    const body = await refused(await cron({ job: "sync" }), 500);
    expect(body.error).not.toMatch(/connection terminated/);
    expect(h.syncReferenceData).not.toHaveBeenCalled();
  });

  // D-5. The database calls this route and reports success as soon as the call is queued, so a call turned away for a
  // wrong secret was seen nowhere. The arrival of the morning copy is written down, once the secret has been checked.
  describe("writing down that the scheduled copy of the lists arrived", () => {
    const arrived = async () => (await h.world.repo.getConnection()).last_sync_job_at;

    it("records the time when the 'sync' job gets in (200)", async () => {
      expect(await arrived()).toBeNull();
      const response = await cron({ job: "sync" });
      expect(response.status).toBe(200);
      expect(await arrived()).toBe(h.world.ctx.now().toISOString());
    });

    it("records nothing for a call turned away for its secret (401), however it is sent", async () => {
      for (const authorization of [null, "Bearer wrong", `Bearer ${CRON_SECRET}x`, CRON_SECRET]) {
        expect((await cron({ job: "sync" }, authorization)).status).toBe(401);
      }
      vi.stubEnv("CRON_SECRET", "");
      expect((await cron({ job: "sync" })).status).toBe(401);
      expect(await arrived()).toBeNull();
    });

    it("records nothing for the housekeeping job, which only calls when something is in flight", async () => {
      expect((await cron({ job: "tick" })).status).toBe(200);
      expect(await arrived()).toBeNull();
    });

    it("records nothing for a body it cannot read", async () => {
      expect((await cron({ job: "SYNC" })).status).toBe(400);
      expect(await arrived()).toBeNull();
    });

    it("records the arrival even when the copy itself then fails: the job arrived, and the copy's own error says the rest", async () => {
      h.syncReferenceData.mockRejectedValue(new Error("connection terminated unexpectedly"));
      expect((await cron({ job: "sync" })).status).toBe(500);
      expect(await arrived()).toBe(h.world.ctx.now().toISOString());
      const later = new Date(h.world.ctx.now().getTime() + 86_400_000);
      h.world.tick(86_400_000);
      h.syncReferenceData.mockResolvedValue(SYNCED);
      await cron({ job: "sync" });
      expect(await arrived()).toBe(later.toISOString());
    });
  });

  // D-4. The Reckon log grew without limit: a copy of the lists stores the whole of Reckon's answer, every weekday.
  describe("clearing old entries from the Reckon log", () => {
    const DAY = 86_400_000;
    const entry = (n: number) => ({ purpose: "sync" as const, batch_id: null, request_xml: `<QBXML><!-- ${n} --></QBXML>`, http_status: 200, request_id: `req-${n}`, response_xml: "<QBXML/>", error: null, duration_ms: 900 });

    it("deletes what is more than 180 days old after the morning copy, and keeps the rest", async () => {
      await h.world.repo.logReckonCall(entry(1)); // will be 181 days old
      h.world.tick(DAY);
      await h.world.repo.logReckonCall(entry(2)); // will be exactly 180 days old: kept
      h.world.tick(100 * DAY);
      await h.world.repo.logReckonCall(entry(3));
      h.world.tick(80 * DAY);
      await h.world.repo.logReckonCall(entry(4));

      const response = await cron({ job: "sync" });
      expect(response.status).toBe(200);
      expect((await read<{ log_removed: number }>(response)).log_removed).toBe(1);
      expect((await h.world.repo.listReckonLog(500)).map((e) => e.request_id).sort()).toEqual(["req-2", "req-3", "req-4"]);
      expect(h.order).toEqual(["tick", "sync"]); // after the copy, never instead of it
    });

    it("leaves the log alone on the housekeeping job and on a refused call", async () => {
      await h.world.repo.logReckonCall(entry(1));
      h.world.tick(400 * DAY);
      await cron({ job: "tick" });
      await cron({ job: "sync" }, "Bearer wrong");
      expect(await h.world.repo.listReckonLog(500)).toHaveLength(1);
    });

    it("still answers 200 with the copy's result when the clearing fails, and says so", async () => {
      vi.spyOn(h.world.repo, "deleteReckonLogBefore").mockRejectedValue(new Error("statement timeout"));
      const response = await cron({ job: "sync" });
      expect(response.status).toBe(200);
      expect(await read(response)).toEqual({ job: "sync", tick: TICKED, sync: SYNCED, log_removed: null });
    });
  });
});
