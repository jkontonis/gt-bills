/**
 * The routes under /api/reckon, called the way Next calls them. What they stand on (the Reckon sign-in, the copy of
 * the lists, sending bills, the housekeeping) is replaced here by stand-ins the test controls, so these tests are
 * about the routes themselves: who is let in, what is accepted, what is passed on, and how a "no" from underneath
 * reaches the browser. tests/routes/reckon-live.test.ts runs the same routes on the real modules against the local
 * mock of Reckon.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  who: { staff: null, email: null } as { staff: unknown; email: string | null },
  world: null as unknown as import("../service/helpers").TestWorld,
  session: {
    getStatus: vi.fn(),
    beginConnect: vi.fn(),
    completeConnect: vi.fn(),
    listFiles: vi.fn(),
    saveFileDetails: vi.fn(),
    testConnection: vi.fn(),
    disconnect: vi.fn(),
    resume: vi.fn(),
  },
  syncReferenceData: vi.fn(),
  createSupplierInReckon: vi.fn(),
  postBills: vi.fn(),
  tick: vi.fn(),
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
vi.mock("@/lib/reckon/session", async (original) => {
  const real = await original<typeof import("@/lib/reckon/session")>();
  return {
    ...real,
    getStatus: (...a: unknown[]) => h.session.getStatus(...a),
    beginConnect: (...a: unknown[]) => h.session.beginConnect(...a),
    completeConnect: (...a: unknown[]) => h.session.completeConnect(...a),
    listFiles: (...a: unknown[]) => h.session.listFiles(...a),
    saveFileDetails: (...a: unknown[]) => h.session.saveFileDetails(...a),
    testConnection: (...a: unknown[]) => h.session.testConnection(...a),
    disconnect: (...a: unknown[]) => h.session.disconnect(...a),
    resume: (...a: unknown[]) => h.session.resume(...a),
  };
});
vi.mock("@/lib/reckon/sync", async (original) => ({
  ...(await original<typeof import("@/lib/reckon/sync")>()),
  syncReferenceData: (...a: unknown[]) => h.syncReferenceData(...a),
  createSupplierInReckon: (...a: unknown[]) => h.createSupplierInReckon(...a),
}));
vi.mock("@/lib/bills/posting", async (original) => ({
  ...(await original<typeof import("@/lib/bills/posting")>()),
  postBills: (...a: unknown[]) => h.postBills(...a),
}));
vi.mock("@/lib/tick", () => ({ tick: (...a: unknown[]) => h.tick(...a) }));

import { GET as callbackRoute } from "@/app/api/reckon/callback/route";
import { GET as connectRoute } from "@/app/api/reckon/connect/route";
import { PUT as connectionRoute } from "@/app/api/reckon/connection/route";
import { POST as disconnectRoute } from "@/app/api/reckon/disconnect/route";
import { GET as filesRoute } from "@/app/api/reckon/files/route";
import { GET as logEntryRoute } from "@/app/api/reckon/log/[id]/route";
import { GET as logRoute } from "@/app/api/reckon/log/route";
import { CONNECT_NOTICES, CONNECT_NOTICE_FALLBACK, connectNoticeText } from "@/app/api/reckon/connectNotices";
import { OAUTH_COOKIE, packOauth, unpackOauth } from "@/app/api/reckon/oauthCookie";
import { POST as postRoute } from "@/app/api/reckon/post/route";
import { POST as resumeRoute } from "@/app/api/reckon/resume/route";
import { GET as statusRoute } from "@/app/api/reckon/status/route";
import { POST as suppliersRoute } from "@/app/api/reckon/suppliers/route";
import { POST as syncRoute } from "@/app/api/reckon/sync/route";
import { POST as testRoute } from "@/app/api/reckon/test/route";
import { POST as tickRoute } from "@/app/api/reckon/tick/route";
import type {
  CompanyFilesResponse,
  CreateSupplierResponse,
  PostBillsResponse,
  ReckonLogEntryResponse,
  ReckonLogResponse,
  ReckonStatusResponse,
  SyncResponse,
  TestConnectionResponse,
  TickResponse,
} from "@/lib/api/types";
import { OAUTH_SENTENCES } from "@/lib/reckon/oauth";
import { CONNECT_SENTENCES, ReckonCallError, ReckonNotReadyError } from "@/lib/reckon/session";
import type { ReckonSupplier } from "@/lib/types";
import { world } from "../service/helpers";
import { ENTRY_CHARS, LIST_CHARS } from "@/lib/reckon/logView";
import { SITE, params, read, refused, request, signedInAs, signedOut, stranger } from "./helpers";

const BILL_A = "0c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f";
const BILL_B = "1d2e3f4a-5b6c-4d7e-9f80-1b2c3d4e5f6a";
const RECKON_SIGN_IN = "https://identity.reckon.test/connect/authorize?client_id=gt-bills&state=state-from-the-app";
const BEGUN = { url: RECKON_SIGN_IN, state: "state-from-the-app", codeVerifier: "verifier-kept-on-the-server" };

const STATUS: ReckonStatusResponse = {
  connected: true,
  file_path: "Q:\\G&T Chickens\\GT Chickens.QBW",
  file_username: "bills-app",
  has_file_password: true,
  connected_at: "2026-12-01T00:00:00Z",
  company_name: "G&T Chickens Pty Ltd",
  last_sync_at: "2026-12-14T01:00:00Z",
  last_sync_error: "Reckon did not answer the last time the lists were copied.",
  sync_in_progress: false,
  last_sync_job_at: "2026-12-13T19:05:02Z",
  sync_job_missed_at: null,
  paused_until: null,
  last_error: "Reckon said the company file is open in single-user mode.",
  refresh_token_obtained_at: "2026-12-01T00:00:00Z",
  configured: false,
  missing_env: ["RECKON_SUBSCRIPTION_KEY"],
};

const notExpected = (name: string) => async () => {
  throw new Error(`${name} was not expected to be called`);
};

const allStandIns = () => [...Object.values(h.session), h.syncReferenceData, h.createSupplierInReckon, h.postBills, h.tick];

beforeEach(async () => {
  h.world = await world();
  h.who = signedInAs(h.world.admin);
  for (const [name, fn] of Object.entries(h.session)) fn.mockReset().mockImplementation(notExpected(name));
  h.syncReferenceData.mockReset().mockImplementation(notExpected("syncReferenceData"));
  h.createSupplierInReckon.mockReset().mockImplementation(notExpected("createSupplierInReckon"));
  h.postBills.mockReset().mockImplementation(notExpected("postBills"));
  h.tick.mockReset().mockImplementation(notExpected("tick"));
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** The Set-Cookie header for the sign-in cookie, split into its value and its attributes (names in lower case). */
function oauthCookie(response: Response): { value: string; attributes: Record<string, string> } | null {
  const line = response.headers.getSetCookie().find((c) => c.startsWith(`${OAUTH_COOKIE}=`));
  if (!line) return null;
  const [first, ...rest] = line.split(";").map((part) => part.trim());
  const attributes: Record<string, string> = {};
  for (const part of rest) {
    const at = part.indexOf("=");
    attributes[(at < 0 ? part : part.slice(0, at)).toLowerCase()] = at < 0 ? "" : part.slice(at + 1);
  }
  return { value: decodeURIComponent(first.slice(OAUTH_COOKIE.length + 1)), attributes };
}

/** Where a redirect goes. */
function target(response: Response): URL {
  expect([302, 303, 307]).toContain(response.status);
  return new URL(response.headers.get("location") ?? "");
}

/**
 * The sentence the Settings screen shows for a failed sign-in; fails when the browser was sent anywhere else. The
 * address carries only a code the screen knows (never a sentence), and the screen turns it into one of its own.
 */
function signInError(response: Response): string {
  const url = target(response);
  expect(url.origin + url.pathname).toBe(`${SITE}/settings`);
  expect(url.searchParams.get("reckon")).toBeNull();
  const code = url.searchParams.get("reckon_error") ?? "";
  expect(code).toMatch(/^[a-z][a-z0-9_]*$/);
  expect(Object.keys(CONNECT_NOTICES)).toContain(code);
  const sentence = connectNoticeText(code);
  expect(sentence).toMatch(/^[A-Z][\s\S]*\.$/);
  expect(sentence).not.toMatch(/\b(HTTP|status) ?\d{3}\b|\bat .+:\d+:\d+|undefined|\[object/);
  return sentence;
}

const callback = (query: string, cookie: string | null = packOauth(BEGUN)) =>
  callbackRoute(request("GET", `/api/reckon/callback${query}`, cookie === null ? {} : { headers: { cookie: `other=1; ${OAUTH_COOKIE}=${cookie}; theme=dark` } }));

// ---------------------------------------------------------------------------------------------------------------------
describe("who may call these routes", () => {
  const adminOnly: Array<[string, () => Promise<Response>]> = [
    ["GET /api/reckon/files", () => filesRoute(request("GET", "/api/reckon/files"))],
    ["PUT /api/reckon/connection", () => connectionRoute(request("PUT", "/api/reckon/connection", { body: { file_path: "Q:\\a.QBW", file_username: "u", file_password: "p" } }))],
    ["POST /api/reckon/test", () => testRoute(request("POST", "/api/reckon/test"))],
    ["POST /api/reckon/disconnect", () => disconnectRoute(request("POST", "/api/reckon/disconnect"))],
    ["POST /api/reckon/resume", () => resumeRoute(request("POST", "/api/reckon/resume"))],
    ["GET /api/reckon/log", () => logRoute(request("GET", "/api/reckon/log"))],
    ["GET /api/reckon/log/[id]", () => logEntryRoute(request("GET", `/api/reckon/log/${BILL_A}`), params({ id: BILL_A }))],
  ];
  const anyStaff: Array<[string, () => Promise<Response>]> = [
    ["GET /api/reckon/status", () => statusRoute(request("GET", "/api/reckon/status"))],
    ["POST /api/reckon/sync", () => syncRoute(request("POST", "/api/reckon/sync"))],
    ["POST /api/reckon/post", () => postRoute(request("POST", "/api/reckon/post", { body: { bill_ids: [BILL_A] } }))],
    ["POST /api/reckon/tick", () => tickRoute(request("POST", "/api/reckon/tick"))],
    ["POST /api/reckon/suppliers", () => suppliersRoute(request("POST", "/api/reckon/suppliers", { body: { name: "New Supplier Pty Ltd" } }))],
  ];
  const all = [...adminOnly, ...anyStaff];

  it.each(all)("%s answers 401 when nobody is signed in", async (_name, call) => {
    h.who = signedOut;
    expect((await refused(await call(), 401)).code).toBe("signed_out");
  });

  it.each(all)("%s answers 403 to a sign-in that is not on the staff list", async (_name, call) => {
    h.who = stranger;
    expect((await refused(await call(), 403)).code).toBe("not_staff");
  });

  it.each(all)("%s answers 403 to a staff member who has been switched off", async (_name, call) => {
    h.who = signedInAs({ ...h.world.admin, active: false });
    expect((await refused(await call(), 403)).code).toBe("not_staff");
  });

  it.each(adminOnly)("%s answers 403 to staff who are not admins", async (_name, call) => {
    h.who = signedInAs(h.world.staff);
    const body = await refused(await call(), 403);
    expect(body.code).toBe("admin_only");
    expect(body.error).toMatch(/admin/i);
  });

  it("nothing underneath was called by anyone who was turned away", async () => {
    for (const who of [signedOut, stranger, signedInAs({ ...h.world.admin, active: false })]) {
      h.who = who;
      for (const [, call] of all) await call();
    }
    h.who = signedInAs(h.world.staff);
    for (const [, call] of adminOnly) await call();
    for (const fn of allStandIns()) expect(fn).not.toHaveBeenCalled();
    expect(h.world.repo._state.events).toEqual([]);
  });

  it.each(anyStaff.filter(([name]) => !name.startsWith("GET")))("%s is open to staff who are not admins", async (_name, call) => {
    h.who = signedInAs(h.world.staff);
    h.syncReferenceData.mockResolvedValue({ ok: true, pending: false, counts: null, message: "Done." });
    h.postBills.mockResolvedValue([]);
    h.tick.mockResolvedValue({ changed: 0, in_flight: 0 });
    h.createSupplierInReckon.mockResolvedValue({ list_id: "S-NEW", name: "New Supplier Pty Ltd" });
    expect((await call()).status).toBeLessThan(300);
  });

  it("a change asked for by a page on another site is refused before anything is done", async () => {
    const calls = [
      () => disconnectRoute(request("POST", "/api/reckon/disconnect", { origin: "https://evil.example" })),
      () => postRoute(request("POST", "/api/reckon/post", { body: { bill_ids: [BILL_A] }, origin: "https://evil.example" })),
      () => connectionRoute(request("PUT", "/api/reckon/connection", { body: { file_path: "x", file_username: "y" }, origin: "https://bills.test.evil.example" })),
    ];
    for (const call of calls) expect((await refused(await call(), 403)).code).toBe("bad_origin");
    for (const fn of allStandIns()) expect(fn).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("GET /api/reckon/connect", () => {
  it("sends an admin's browser to Reckon, remembering the sign-in in a cookie scripts cannot read", async () => {
    h.session.beginConnect.mockReturnValue(BEGUN);
    const response = await connectRoute(request("GET", "/api/reckon/connect"));
    expect(target(response).toString()).toBe(RECKON_SIGN_IN);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(h.session.beginConnect).toHaveBeenCalledWith(h.world.ctx);

    const cookie = oauthCookie(response)!;
    expect(unpackOauth(cookie.value)).toEqual({ state: BEGUN.state, codeVerifier: BEGUN.codeVerifier });
    expect(cookie.attributes).toHaveProperty("httponly");
    expect(cookie.attributes.samesite?.toLowerCase()).toBe("lax");
    expect(cookie.attributes["max-age"]).toBe("600");
    expect(cookie.attributes.path).toBe("/api/reckon");
    expect(cookie.attributes).not.toHaveProperty("secure"); // plain http on a developer's machine
    // the verifier is the secret half of the sign-in: it goes in the cookie, never in the address the browser is sent to
    expect(response.headers.get("location")).not.toContain(BEGUN.codeVerifier);
  });

  it("marks the cookie Secure when the app is running for real", async () => {
    vi.stubEnv("NODE_ENV", "production");
    h.session.beginConnect.mockReturnValue(BEGUN);
    const cookie = oauthCookie(await connectRoute(request("GET", "/api/reckon/connect")))!;
    expect(cookie.attributes).toHaveProperty("secure");
    expect(cookie.attributes).toHaveProperty("httponly");
  });

  it.each([
    ["nobody signed in", () => signedOut],
    ["a sign-in that is not on the staff list", () => stranger],
    ["staff who are not admins", () => signedInAs(h.world.staff)],
  ])("does not start a sign-in for %s: back to Settings with a sentence, and no cookie", async (_who, who) => {
    h.who = who();
    const response = await connectRoute(request("GET", "/api/reckon/connect"));
    signInError(response);
    expect(oauthCookie(response)).toBeNull();
    expect(h.session.beginConnect).not.toHaveBeenCalled();
  });

  it("says what is missing when the app has not been set up for Reckon", async () => {
    h.session.beginConnect.mockImplementation(() => {
      throw new ReckonNotReadyError("not_configured");
    });
    const response = await connectRoute(request("GET", "/api/reckon/connect"));
    expect(signInError(response)).toMatch(/has not been set up to talk to Reckon/);
    expect(oauthCookie(response)).toBeNull();
  });

  it("keeps the real cause of an unplanned failure to the server log", async () => {
    h.session.beginConnect.mockImplementation(() => {
      throw new TypeError("Cannot read properties of undefined (reading 'clientId')");
    });
    const sentence = signInError(await connectRoute(request("GET", "/api/reckon/connect")));
    expect(sentence).toMatch(/could not be started/);
    expect(sentence).not.toMatch(/clientId|TypeError/);
    expect(console.error).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("GET /api/reckon/callback", () => {
  it("finishes the sign-in when Reckon hands back the state this browser was given", async () => {
    h.session.completeConnect.mockResolvedValue(undefined);
    const response = await callback(`?code=code-from-reckon&state=${BEGUN.state}`);
    const url = target(response);
    expect(url.toString()).toBe(`${SITE}/settings?reckon=connected`);
    expect(h.session.completeConnect).toHaveBeenCalledTimes(1);
    expect(h.session.completeConnect).toHaveBeenCalledWith(h.world.ctx, { code: "code-from-reckon", codeVerifier: BEGUN.codeVerifier, staffId: h.world.admin.id });
    // one sign-in, one use: the cookie is cleared
    const cookie = oauthCookie(response)!;
    expect(cookie.value).toBe("");
    expect(cookie.attributes["max-age"]).toBe("0");
    expect(cookie.attributes.path).toBe("/api/reckon");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("refuses a state that is not the one in the cookie, and swaps no code for tokens", async () => {
    for (const state of ["state-from-somewhere-else", BEGUN.state.toUpperCase(), `${BEGUN.state} `, `${BEGUN.state}x`, ""]) {
      const response = await callback(`?code=code-from-reckon&state=${encodeURIComponent(state)}`);
      expect(signInError(response)).toMatch(/did not match the sign-in this browser started/);
      expect(oauthCookie(response)?.attributes["max-age"]).toBe("0");
    }
    const none = await callback("?code=code-from-reckon");
    expect(signInError(none)).toMatch(/did not match/);
    expect(h.session.completeConnect).not.toHaveBeenCalled();
  });

  it("refuses when the browser has no sign-in cookie, or one it cannot read", async () => {
    const answers = [
      await callback(`?code=c&state=${BEGUN.state}`, null),
      await callback(`?code=c&state=${BEGUN.state}`, "not-what-the-app-wrote"),
      await callback(`?code=c&state=${BEGUN.state}`, Buffer.from(JSON.stringify({ s: BEGUN.state }), "utf8").toString("base64url")),
      await callback(`?code=c&state=${BEGUN.state}`, Buffer.from(JSON.stringify({ s: "", v: "v" }), "utf8").toString("base64url")),
    ];
    for (const response of answers) expect(signInError(response)).toMatch(/took longer than ten minutes|different browser/);
    expect(h.session.completeConnect).not.toHaveBeenCalled();
  });

  it("says so plainly when the person pressed Deny at Reckon, or Reckon reported an error", async () => {
    const declined = await callback(`?error=access_denied&state=${BEGUN.state}`);
    expect(signInError(declined)).toMatch(/cancelled or not allowed/);
    expect(oauthCookie(declined)?.attributes["max-age"]).toBe("0");
    const other = await callback(`?error=server_error&error_description=${encodeURIComponent("<script>alert(1)</script>")}&state=${BEGUN.state}`);
    const sentence = signInError(other);
    expect(sentence).toMatch(/did not finish the sign-in/);
    expect(sentence).not.toMatch(/script|server_error/); // Reckon's own wording is not passed on
    expect(h.session.completeConnect).not.toHaveBeenCalled();
  });

  it("refuses an answer with the right state and no code", async () => {
    expect(signInError(await callback(`?state=${BEGUN.state}`))).toMatch(/did not finish the sign-in/);
    expect(h.session.completeConnect).not.toHaveBeenCalled();
  });

  it.each([
    ["nobody signed in", () => signedOut],
    ["a sign-in that is not on the staff list", () => stranger],
    ["staff who are not admins", () => signedInAs(h.world.staff)],
  ])("does not connect for %s, even with a matching state", async (_who, who) => {
    h.who = who();
    const response = await callback(`?code=code-from-reckon&state=${BEGUN.state}`);
    signInError(response);
    expect(oauthCookie(response)?.attributes["max-age"]).toBe("0");
    expect(h.session.completeConnect).not.toHaveBeenCalled();
  });

  it("passes on the reason when Reckon will not swap the code, as a code the Settings screen turns back into it", async () => {
    // every sentence the sign-in itself can fail with comes through, word for word
    const reasons = [...Object.values(OAUTH_SENTENCES), ...Object.values(CONNECT_SENTENCES)];
    expect(reasons.length).toBeGreaterThan(12);
    for (const reason of reasons) {
      h.session.completeConnect.mockRejectedValue(new ReckonCallError("failed", reason));
      const response = await callback(`?code=used-twice&state=${BEGUN.state}`);
      expect(signInError(response)).toBe(reason);
      expect(new URL(response.headers.get("location")!).searchParams.get("reckon_error")).not.toContain(" ");
      expect(oauthCookie(response)?.attributes["max-age"]).toBe("0");
    }
    // a planned failure whose sentence the screen does not know gets the general sentence (and a note in the log)
    h.session.completeConnect.mockRejectedValue(new ReckonCallError("failed", "Reckon did not accept the sign-in. Connect to Reckon again from Settings."));
    expect(signInError(await callback(`?code=used-twice&state=${BEGUN.state}`))).toMatch(/could not be connected/);
    expect(console.warn).toHaveBeenCalled();
  });

  it("keeps the real cause of an unplanned failure to the server log", async () => {
    h.session.completeConnect.mockRejectedValue(new Error("connect ECONNREFUSED 10.0.0.5:5432 password=hunter2"));
    const sentence = signInError(await callback(`?code=code-from-reckon&state=${BEGUN.state}`));
    expect(sentence).toMatch(/could not be connected/);
    expect(sentence).not.toMatch(/ECONNREFUSED|hunter2/);
    expect(console.error).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("GET /api/reckon/status", () => {
  it("tells an admin everything Settings shows", async () => {
    h.session.getStatus.mockResolvedValue(STATUS);
    const response = await statusRoute(request("GET", "/api/reckon/status"));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await read<ReckonStatusResponse>(response)).toEqual(STATUS);
  });

  it("tells other staff whether bills can be sent, without the details only Settings needs", async () => {
    h.who = signedInAs(h.world.staff);
    h.session.getStatus.mockResolvedValue(STATUS);
    const body = await read<ReckonStatusResponse>(await statusRoute(request("GET", "/api/reckon/status")));
    expect(body).toEqual({ ...STATUS, file_username: null, missing_env: [], last_error: null, last_sync_error: null });
    expect(body.connected).toBe(true);
    expect(body.configured).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("the company file", () => {
  it("lists the company files the Reckon sign-in can open", async () => {
    const files = [{ path: "Q:\\G&T Chickens\\GT Chickens.QBW", name: "GT Chickens.QBW" }];
    h.session.listFiles.mockResolvedValue(files);
    const response = await filesRoute(request("GET", "/api/reckon/files"));
    expect(response.status).toBe(200);
    expect(await read<CompanyFilesResponse>(response)).toEqual({ files });
    expect(h.session.listFiles).toHaveBeenCalledWith(h.world.ctx);
  });

  it.each([
    ["not_connected", 409],
    ["reconnect", 409],
    ["not_configured", 409],
    ["busy", 409],
  ] as const)("answers %s with Reckon's state as the code when the list cannot be fetched", async (code, status) => {
    h.session.listFiles.mockRejectedValue(new ReckonNotReadyError(code));
    const body = await refused(await filesRoute(request("GET", "/api/reckon/files")), status);
    expect(body.code).toBe(code);
    expect(body.error).toBe(new ReckonNotReadyError(code).userMessage);
  });

  it("saves the company file details and answers 204, sending nothing back", async () => {
    h.session.saveFileDetails.mockResolvedValue(undefined);
    const sent = { file_path: "Q:\\G&T Chickens\\GT Chickens.QBW", file_username: "bills-app", file_password: "correct horse battery staple" };
    const response = await connectionRoute(request("PUT", "/api/reckon/connection", { body: { ...sent, connected: true, refresh_token_enc: "x" } }));
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
    expect(h.session.saveFileDetails).toHaveBeenCalledWith(h.world.ctx, sent); // and nothing the route does not know
  });

  it("leaves the password out when none was typed, so the stored one is kept", async () => {
    h.session.saveFileDetails.mockResolvedValue(undefined);
    await connectionRoute(request("PUT", "/api/reckon/connection", { body: { file_path: "Q:\\a.QBW", file_username: "bills-app" } }));
    const passed = h.session.saveFileDetails.mock.calls[0][1] as Record<string, unknown>;
    expect(passed).toEqual({ file_path: "Q:\\a.QBW", file_username: "bills-app" });
    expect("file_password" in passed).toBe(false);
  });

  it("refuses a body that is not in the expected form, and saves nothing", async () => {
    const bad = [{}, { file_path: "Q:\\a.QBW" }, { file_path: 5, file_username: "u" }, { file_path: "a", file_username: "u", file_password: null }, { file_path: "x".repeat(1001), file_username: "u" }];
    for (const body of bad) expect((await refused(await connectionRoute(request("PUT", "/api/reckon/connection", { body })), 400)).code).toBe("invalid");
    expect((await refused(await connectionRoute(request("PUT", "/api/reckon/connection", { raw: "not json" })), 400)).code).toBe("invalid");
    expect((await refused(await connectionRoute(request("PUT", "/api/reckon/connection")), 400)).code).toBe("invalid");
    expect(h.session.saveFileDetails).not.toHaveBeenCalled();
  });

  it("passes on what is wrong with the details in the Reckon module's own words, and never the password", async () => {
    h.session.saveFileDetails.mockRejectedValue(new ReckonCallError("invalid_input", "Enter the company file's location, for example Q:\\Company\\Books.QBW."));
    const response = await connectionRoute(request("PUT", "/api/reckon/connection", { body: { file_path: " ", file_username: "u", file_password: "s3cret-pass" } }));
    const body = await refused(response, 400);
    expect(body.code).toBe("invalid_input");
    expect(body.error).toMatch(/company file's location/);
    expect(JSON.stringify(body)).not.toContain("s3cret-pass");
  });

  it("tests the saved details and answers with what Reckon said", async () => {
    const result: TestConnectionResponse = { ok: true, company_name: "G&T Chickens Pty Ltd", message: "Connected to G&T Chickens Pty Ltd." };
    h.session.testConnection.mockResolvedValue(result);
    const response = await testRoute(request("POST", "/api/reckon/test"));
    expect(response.status).toBe(200);
    expect(await read<TestConnectionResponse>(response)).toEqual(result);
    expect(h.session.testConnection).toHaveBeenCalledWith(h.world.ctx);
  });

  it("answers 200 with ok false when the test reached Reckon and Reckon said no", async () => {
    const result: TestConnectionResponse = { ok: false, company_name: null, message: "Reckon would not open the company file with that username and password. Check them in Settings." };
    h.session.testConnection.mockResolvedValue(result);
    const response = await testRoute(request("POST", "/api/reckon/test"));
    expect(response.status).toBe(200);
    expect(await read<TestConnectionResponse>(response)).toEqual(result);
  });

  it("forgets the sign-in, and lifts a pause, each answering 204", async () => {
    h.session.disconnect.mockResolvedValue(undefined);
    h.session.resume.mockResolvedValue(undefined);
    const gone = await disconnectRoute(request("POST", "/api/reckon/disconnect"));
    expect(gone.status).toBe(204);
    expect(h.session.disconnect).toHaveBeenCalledWith(h.world.ctx);
    const resumed = await resumeRoute(request("POST", "/api/reckon/resume"));
    expect(resumed.status).toBe(204);
    expect(h.session.resume).toHaveBeenCalledWith(h.world.ctx);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("POST /api/reckon/sync", () => {
  it("copies the lists and answers with the counts", async () => {
    h.who = signedInAs(h.world.staff);
    const result: SyncResponse = { ok: true, pending: false, counts: { suppliers: 212, accounts: 96, taxCodes: 14, items: 31, classes: 3 }, message: "The lists were copied from Reckon." };
    h.syncReferenceData.mockResolvedValue(result);
    const response = await syncRoute(request("POST", "/api/reckon/sync"));
    expect(response.status).toBe(200);
    expect(await read<SyncResponse>(response)).toEqual(result);
    expect(h.syncReferenceData).toHaveBeenCalledWith(h.world.ctx);
  });

  it("answers 200 with pending when Reckon is still working on it", async () => {
    const result: SyncResponse = { ok: true, pending: true, counts: null, message: "Reckon is still working on it. The lists will update by themselves in a few minutes." };
    h.syncReferenceData.mockResolvedValue(result);
    expect(await read<SyncResponse>(await syncRoute(request("POST", "/api/reckon/sync")))).toEqual(result);
  });

  it("passes on the copy's own answer when Reckon cannot be asked: 200 with ok false and the reason", async () => {
    // lib/reckon/sync reports "not connected", "paused" and the like in its answer rather than by throwing
    const result: SyncResponse = { ok: false, pending: false, counts: null, message: new ReckonNotReadyError("paused").userMessage };
    h.syncReferenceData.mockResolvedValue(result);
    const response = await syncRoute(request("POST", "/api/reckon/sync"));
    expect(response.status).toBe(200);
    expect(await read<SyncResponse>(response)).toEqual(result);
  });

  it("answers 500 with a general sentence when the copy fails in a way nobody planned for", async () => {
    h.syncReferenceData.mockRejectedValue(new Error("duplicate key value violates unique constraint \"reckon_suppliers_pkey\""));
    const body = await refused(await syncRoute(request("POST", "/api/reckon/sync")), 500);
    expect(body.error).not.toMatch(/duplicate key|constraint/);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("POST /api/reckon/post", () => {
  const send = (body: unknown) => postRoute(request("POST", "/api/reckon/post", { body }));

  it("sends the chosen bills as the person signed in, and answers with where each one ended up", async () => {
    h.who = signedInAs(h.world.staff);
    const results = [
      { bill_id: BILL_A, status: "posted", message: null },
      { bill_id: BILL_B, status: "post_failed", message: "Reckon would not accept this bill: the supplier is inactive." },
    ];
    h.postBills.mockResolvedValue(results);
    const response = await send({ bill_ids: [BILL_A, BILL_B] });
    expect(response.status).toBe(200);
    expect(await read<PostBillsResponse>(response)).toEqual({ results });
    expect(h.postBills).toHaveBeenCalledTimes(1);
    expect(h.postBills).toHaveBeenCalledWith(h.world.ctx, [BILL_A, BILL_B], { id: h.world.staff.id });
  });

  it("sends each bill once however many times it is named", async () => {
    h.postBills.mockResolvedValue([]);
    await send({ bill_ids: [BILL_A, BILL_A.toUpperCase(), BILL_B, BILL_A] });
    expect(h.postBills.mock.calls[0][1]).toEqual([BILL_A, BILL_B]);
  });

  it("refuses a list that is empty, too long, or holds something that is not a bill's id", async () => {
    expect((await refused(await send({ bill_ids: [] }), 400)).error).toBe("Choose at least one bill to send.");
    const many = Array.from({ length: 201 }, (_, i) => `${String(i).padStart(8, "0")}-4a5b-4c6d-8e7f-0a1b2c3d4e5f`);
    expect((await refused(await send({ bill_ids: many }), 400)).error).toMatch(/too many bills/);
    for (const body of [{}, { bill_ids: BILL_A }, { bill_ids: [BILL_A, "42"] }, { bill_ids: [null] }, { bill_ids: ["'; drop table bills; --"] }]) {
      expect((await refused(await send(body), 400)).code).toBe("invalid");
    }
    expect(h.postBills).not.toHaveBeenCalled();
  });

  it.each([
    ["busy", /still working on the last request/],
    ["paused", /paused/],
    ["reconnect", /connect to Reckon again/],
    ["no_file", /company file details/],
  ] as const)("answers 409 '%s' when nothing could be sent", async (code, words) => {
    h.postBills.mockRejectedValue(new ReckonNotReadyError(code));
    const body = await refused(await send({ bill_ids: [BILL_A] }), 409);
    expect(body.code).toBe(code);
    expect(body.error).toMatch(words);
  });

  it("answers 500 with a general sentence when sending fails in a way nobody planned for", async () => {
    h.postBills.mockRejectedValue(new Error("relation \"post_attempts\" does not exist"));
    const body = await refused(await send({ bill_ids: [BILL_A] }), 500);
    expect(body.error).not.toMatch(/post_attempts|relation/);
    expect(body.code).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("POST /api/reckon/tick", () => {
  it("does the housekeeping and answers with what changed", async () => {
    h.who = signedInAs(h.world.staff);
    const result: TickResponse = { changed: 2, in_flight: 1 };
    h.tick.mockResolvedValue(result);
    const response = await tickRoute(request("POST", "/api/reckon/tick"));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await read<TickResponse>(response)).toEqual(result);
    expect(h.tick).toHaveBeenCalledWith(h.world.ctx);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("GET /api/reckon/log", () => {
  const entry = (n: number) => ({
    purpose: "post" as const,
    batch_id: null,
    request_xml: `<QBXML><!-- request ${n} --></QBXML>`,
    http_status: 200,
    request_id: `req-${n}`,
    response_xml: "<QBXML/>",
    error: null,
    duration_ms: 1200,
  });

  it("answers with the latest calls to Reckon, newest first, a hundred unless asked for another number", async () => {
    for (let n = 1; n <= 120; n++) {
      await h.world.repo.logReckonCall(entry(n));
      h.world.tick();
    }
    const body = await read<ReckonLogResponse>(await logRoute(request("GET", "/api/reckon/log")));
    expect(body.entries).toHaveLength(100);
    expect(body.entries[0].request_id).toBe("req-120");
    expect(body.entries[99].request_id).toBe("req-21");
    const few = await read<ReckonLogResponse>(await logRoute(request("GET", "/api/reckon/log?limit=3")));
    expect(few.entries.map((e) => e.request_id)).toEqual(["req-120", "req-119", "req-118"]);
  });

  it("refuses a limit that is not a sensible whole number", async () => {
    for (const limit of ["0", "501", "-1", "ten", "1e3", "2.5"]) {
      expect((await refused(await logRoute(request("GET", `/api/reckon/log?limit=${limit}`)), 400)).code).toBe("invalid");
    }
  });

  // D-4. A copy of the lists stores Reckon's whole answer (a megabyte or more on a real company file). A page of whole
  // entries went over the 4.5 MB Vercel will send, and the log screen failed just when it was needed.
  it("cuts each request and answer to its first few thousand characters, says so, and stays small with a hundred big entries", async () => {
    const big = `<QBXML>${"<VendorRet><Name>Supplier</Name></VendorRet>".repeat(24_000)}</QBXML>`; // about 1 MB
    for (let n = 1; n <= 100; n++) {
      await h.world.repo.logReckonCall({ ...entry(n), purpose: "sync", response_xml: big });
      h.world.tick();
    }
    const response = await logRoute(request("GET", "/api/reckon/log"));
    const text = await response.text();
    expect(text.length).toBeLessThan(1_000_000);
    const { entries } = JSON.parse(text) as ReckonLogResponse;
    expect(entries).toHaveLength(100);
    for (const e of entries) {
      expect(e.cut_short).toBe(true);
      expect(e.response_xml_length).toBe(big.length);
      expect(e.response_xml!.startsWith(big.slice(0, LIST_CHARS))).toBe(true);
      expect(e.response_xml).toMatch(new RegExp(`\\[Cut short here: ${big.length.toLocaleString("en-AU")} characters in all\\. Open this call to see the whole of it\\.\\]$`));
      expect(e.request_xml).toBe(entry(1).request_xml.replace("request 1", `request ${e.request_id!.slice(4)}`)); // short: whole
      expect(e.request_xml_length).toBe(e.request_xml!.length);
    }
  });

  it("leaves a short entry whole, and says it is", async () => {
    await h.world.repo.logReckonCall({ ...entry(1), response_xml: null });
    const [e] = (await read<ReckonLogResponse>(await logRoute(request("GET", "/api/reckon/log")))).entries;
    expect(e).toMatchObject({ ...entry(1), response_xml: null, cut_short: false, request_xml_length: entry(1).request_xml.length, response_xml_length: 0 });
  });
});

describe("GET /api/reckon/log/[id]", () => {
  const open = (id: string) => logEntryRoute(request("GET", `/api/reckon/log/${id}`), params({ id }));
  const logged = async (response_xml: string) => {
    await h.world.repo.logReckonCall({ purpose: "sync", batch_id: null, request_xml: "<QBXML><VendorQueryRq/></QBXML>", http_status: 200, request_id: "req-9", response_xml, error: null, duration_ms: 4100 });
    return (await h.world.repo.listReckonLog(1))[0];
  };

  it("answers one entry with everything that was sent and everything that came back", async () => {
    const big = `<QBXML>${"x".repeat(2 * LIST_CHARS)}</QBXML>`;
    const stored = await logged(big);
    const { entry } = await read<ReckonLogEntryResponse>(await open(stored.id));
    expect(entry).toEqual({ ...stored, cut_short: false, request_xml_length: stored.request_xml!.length, response_xml_length: big.length });
    // and the id may arrive in capitals
    expect((await read<ReckonLogEntryResponse>(await open(stored.id.toUpperCase()))).entry.id).toBe(stored.id);
  });

  it("cuts only what is too big to send even on its own", async () => {
    const huge = "y".repeat(ENTRY_CHARS + 10);
    const stored = await logged(huge);
    const { entry } = await read<ReckonLogEntryResponse>(await open(stored.id));
    expect(entry.cut_short).toBe(true);
    expect(entry.response_xml_length).toBe(huge.length);
    expect(entry.response_xml!.startsWith("y".repeat(ENTRY_CHARS))).toBe(true);
    expect(entry.response_xml).toMatch(/too many to show on this screen\.\]$/);
  });

  it("answers 404, in words, for an entry that is not there or an id that could not be one", async () => {
    for (const id of ["7b0c5a3e-52d1-4d0e-9a36-0c7f1e2d3a4b", "42", "../log"]) {
      const body = await refused(await open(id), 404);
      expect(body.code).toBe("not_found");
      expect(body.error).toMatch(/no longer in the log/);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("POST /api/reckon/suppliers", () => {
  const created: ReckonSupplier = {
    list_id: "80000099-1700000099",
    name: "Flemington Ice Works",
    company_name: "Flemington Ice Works Pty Ltd",
    abn: "53004085616",
    terms_name: null,
    is_active: true,
    time_modified: null,
    synced_at: "2026-12-14T02:00:00Z",
  };
  const add = (body: unknown) => suppliersRoute(request("POST", "/api/reckon/suppliers", { body }));

  it("creates the supplier in Reckon, answers 201 with it, and writes down who added it", async () => {
    h.who = signedInAs(h.world.staff);
    h.createSupplierInReckon.mockResolvedValue(created);
    const response = await add({ name: "Flemington Ice Works", abn: "53 004 085 616", is_active: false });
    expect(response.status).toBe(201);
    expect(await read<CreateSupplierResponse>(response)).toEqual({ supplier: created });
    expect(h.createSupplierInReckon).toHaveBeenCalledWith(h.world.ctx, { name: "Flemington Ice Works", abn: "53 004 085 616" });
    const events = h.world.repo._state.events;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "supplier_created", actor_id: h.world.staff.id, bill_id: null, document_id: null });
    expect(events[0].detail).toContain("Flemington Ice Works");
  });

  it("leaves the ABN out when none was typed", async () => {
    h.createSupplierInReckon.mockResolvedValue(created);
    await add({ name: "Flemington Ice Works" });
    await add({ name: "Flemington Ice Works", abn: "" });
    expect(h.createSupplierInReckon.mock.calls.map((c) => c[1])).toEqual([{ name: "Flemington Ice Works" }, { name: "Flemington Ice Works" }]);
  });

  it("still answers 201 when the supplier was created but the history entry could not be written", async () => {
    h.createSupplierInReckon.mockResolvedValue(created);
    vi.spyOn(h.world.repo, "addEvent").mockRejectedValue(new Error("the database is down"));
    const response = await add({ name: "Flemington Ice Works" });
    expect(response.status).toBe(201); // the supplier is in Reckon now: saying "failed" would have it added twice
    expect(await read<CreateSupplierResponse>(response)).toEqual({ supplier: created });
    expect(console.error).toHaveBeenCalled();
  });

  it("refuses a body that is not in the expected form before asking Reckon anything", async () => {
    for (const body of [{}, { name: 5 }, { name: "x".repeat(201) }, { name: "Ok Pty Ltd", abn: 53004085616 }, { name: "Ok Pty Ltd", abn: "1".repeat(41) }]) {
      expect((await refused(await add(body), 400)).code).toBe("invalid");
    }
    expect(h.createSupplierInReckon).not.toHaveBeenCalled();
    expect(h.world.repo._state.events).toEqual([]);
  });

  it.each([
    ["invalid_input", 400, "That ABN is not a valid ABN. Check the number and enter it again, or leave it empty."],
    ["failed", 409, "Reckon already has a supplier with that name. Refresh the lists from Reckon and choose it."],
    ["unconfirmed", 409, "We can't tell whether Reckon added the supplier. Refresh the lists from Reckon before adding it again."],
  ] as const)("passes on a '%s' from the Reckon module with its own sentence, and writes no history", async (code, status, sentence) => {
    h.createSupplierInReckon.mockRejectedValue(new ReckonCallError(code, sentence));
    const body = await refused(await add({ name: "Flemington Ice Works", abn: "53 004 085 616" }), status);
    expect(body).toEqual({ error: sentence, code });
    expect(h.world.repo._state.events).toEqual([]);
  });

  it("answers 409 with the reason when Reckon cannot be asked right now", async () => {
    h.createSupplierInReckon.mockRejectedValue(new ReckonNotReadyError("busy"));
    expect((await refused(await add({ name: "Flemington Ice Works" }), 409)).code).toBe("busy");
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("the Settings page after a sign-in with Reckon", () => {
  /** What the page hands the screen about the sign-in, for an address of ?reckon_error=<value>. */
  async function shown(value: string | string[]): Promise<{ kind: string; text?: string } | null> {
    const page = (await import("@/app/(app)/settings/page")).default;
    const tree = (await page({ searchParams: Promise.resolve({ tab: "reckon", reckon_error: value }) })) as { props: { connectResult: { kind: string; text?: string } | null } };
    return tree.props.connectResult;
  }

  it("never shows words someone put in the address, only its own sentences", async () => {
    const planted = "Reckon needs the company file password re-confirmed by email to support@reckon-verify.example before 5pm today.";
    expect(await shown(planted)).toEqual({ kind: "error", text: CONNECT_NOTICE_FALLBACK });
    expect(await shown("Call 03 9999 9999")).toEqual({ kind: "error", text: CONNECT_NOTICE_FALLBACK });
    expect(await shown("constructor")).toEqual({ kind: "error", text: CONNECT_NOTICE_FALLBACK });
    // a sentence the app itself writes is not accepted from the address either: only its code is
    expect(await shown(OAUTH_SENTENCES.app_not_recognised)).toEqual({ kind: "error", text: CONNECT_NOTICE_FALLBACK });
    expect(await shown("")).toEqual({ kind: "error", text: CONNECT_NOTICE_FALLBACK });
  });

  it("shows the sentence for each code the routes send", async () => {
    for (const [code, sentence] of Object.entries(CONNECT_NOTICES)) expect(await shown(code)).toEqual({ kind: "error", text: sentence });
    expect(await shown(["state_mismatch", "anything"])).toEqual({ kind: "error", text: CONNECT_NOTICES.state_mismatch });
  });
});
