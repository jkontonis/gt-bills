/**
 * Telling "not on the staff list" apart from "could not check". A lookup that fails (the sign-in service or the
 * database not answering) is not a "no": real staff must never be sent to /not-staff, or told they have no access,
 * because the database had a bad minute.
 *
 *   whoIsThis()      the decision itself, on stand-in lookups
 *   requireStaff()   what an API route answers
 *   the page frame   where a screen sends the person
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StaffCheckFailed, meansSignedOut, whoIsThis, type LookupError, type WhoLookups } from "@/lib/supabase/who";

const h = vi.hoisted(() => ({ lookups: null as unknown, redirects: [] as string[] }));
vi.mock("@/lib/supabase/server", async () => {
  const who = await import("@/lib/supabase/who");
  return {
    currentStaff: async () => who.whoIsThis(h.lookups as WhoLookups),
    supabaseAdmin: () => {
      throw new Error("there is no database in this test");
    },
    supabaseServer: async () => {
      throw new Error("there is no database in this test");
    },
  };
});
class Redirected extends Error {
  constructor(readonly to: string) {
    super(`redirect to ${to}`);
  }
}
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    h.redirects.push(to);
    throw new Redirected(to);
  },
  unstable_rethrow: (e: unknown) => {
    if (e instanceof Redirected) throw e;
  },
  useRouter: () => ({}),
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/repo", async (original) => ({
  ...(await original<typeof import("@/lib/repo")>()),
  serverRepo: () => {
    throw new Error("the database did not answer");
  },
}));

import { handle, requireAdmin, requireStaff } from "@/lib/api/server";
import { memoryStaff } from "@/lib/repo/memory";
import { read, request } from "./helpers";

const USER_ID = "7b0c1c6e-58c7-4c6f-9d2a-3d6d3b0f2a11";
const mary = memoryStaff("Mary Office", { user_id: USER_ID });
const john = memoryStaff("John Owner", { role: "admin", user_id: USER_ID });
const USER = { id: USER_ID, email: mary.email };

const lookups = (over: Partial<WhoLookups> = {}): WhoLookups => ({
  getUser: async () => ({ user: USER, error: null }),
  findStaff: async () => ({ data: mary, error: null }),
  ...over,
});
const authFails = (error: LookupError): Partial<WhoLookups> => ({ getUser: async () => ({ user: null, error }) });
const listFails = (error: LookupError): Partial<WhoLookups> => ({ findStaff: async () => ({ data: null, error }) });

/** Every way a lookup can fail to answer, as Supabase reports them. */
const AUTH_OUTAGES: Array<[string, Partial<WhoLookups>]> = [
  ["the sign-in service cannot be reached", authFails({ name: "AuthRetryableFetchError", status: 0, message: "fetch failed" })],
  ["the sign-in service answers 500", authFails({ name: "AuthApiError", status: 500, message: "Internal Server Error" })],
  ["the sign-in service answers 503", authFails({ name: "AuthRetryableFetchError", status: 503, message: "Service Unavailable" })],
  ["the sign-in service says too many requests", authFails({ name: "AuthApiError", status: 429, message: "rate limit" })],
  ["the sign-in service gives an answer nobody can read", authFails({ name: "AuthUnknownError", message: "Unexpected token <" })],
  ["the sign-in lookup throws", { getUser: async () => Promise.reject(new TypeError("fetch failed")) }],
];
const LIST_OUTAGES: Array<[string, Partial<WhoLookups>]> = [
  ["the database cannot be reached", listFails({ message: "TypeError: fetch failed" })],
  ["the database answers with an error", listFails({ code: "PGRST301", message: "JWT expired" })],
  ["the database is restarting", listFails({ code: "57P03", message: "the database system is starting up" })],
  ["the staff list holds the same person twice", listFails({ code: "PGRST116", message: "JSON object requested, multiple (or no) rows returned" })],
  ["the staff lookup throws", { findStaff: async () => Promise.reject(new Error("socket hang up")) }],
  ["the staff lookup gives no answer at all", { findStaff: async () => undefined as never }],
];

beforeEach(() => {
  h.lookups = lookups();
  h.redirects = [];
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

// ---------------------------------------------------------------------------------------------------------------------
describe("whoIsThis", () => {
  it("knows active staff, people who are not on the list, and people who are signed out", async () => {
    expect(await whoIsThis(lookups())).toEqual({ staff: mary, email: mary.email });
    expect(await whoIsThis(lookups({ findStaff: async () => ({ data: null, error: null }) }))).toEqual({ staff: null, email: mary.email });
    expect(await whoIsThis(lookups({ getUser: async () => ({ user: null, error: null }) }))).toEqual({ staff: null, email: null });
  });

  it("reads a session the sign-in service no longer accepts as signed out, without asking the staff list", async () => {
    const findStaff = vi.fn(async () => ({ data: mary, error: null }));
    for (const error of [{ name: "AuthSessionMissingError", status: 400, message: "Auth session missing!" }, { name: "AuthApiError", status: 401, message: "invalid JWT" }, { name: "AuthApiError", status: 403, message: "User from sub claim in JWT does not exist" }]) {
      expect(meansSignedOut(error)).toBe(true);
      expect(await whoIsThis(lookups({ ...authFails(error), findStaff }))).toEqual({ staff: null, email: null });
    }
    expect(findStaff).not.toHaveBeenCalled();
  });

  for (const [what, broken] of AUTH_OUTAGES) {
    it(`does not call it signed out when ${what}`, async () => {
      const e = await whoIsThis(lookups(broken)).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(StaffCheckFailed);
      expect((e as StaffCheckFailed).step).toBe("sign-in");
    });
  }

  for (const [what, broken] of LIST_OUTAGES) {
    it(`does not call it "not on the staff list" when ${what}`, async () => {
      const e = await whoIsThis(lookups(broken)).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(StaffCheckFailed);
      expect((e as StaffCheckFailed).step).toBe("staff list");
      expect((e as StaffCheckFailed).userMessage).toMatch(/could not check who is signed in/);
    });
  }

  it("keeps a signed-in person signed in even when their account has no address on record", async () => {
    const who = await whoIsThis(lookups({ getUser: async () => ({ user: { id: USER.id, email: null }, error: null }) }));
    expect(who.staff).toEqual(mary);
    expect(who.email).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("an API route while the check cannot be made", () => {
  const route = handle(async () => {
    const staff = await requireStaff();
    return { hello: staff.full_name };
  });
  const adminRoute = handle(async () => ({ hello: (await requireAdmin()).full_name }));

  it("answers as usual when the check can be made", async () => {
    expect(await read(await route(request("GET", "/api/x")))).toEqual({ hello: mary.full_name });
    h.lookups = lookups({ findStaff: async () => ({ data: null, error: null }) });
    expect((await route(request("GET", "/api/x"))).status).toBe(403);
    h.lookups = lookups({ getUser: async () => ({ user: null, error: null }) });
    expect((await route(request("GET", "/api/x"))).status).toBe(401);
    h.lookups = lookups({ findStaff: async () => ({ data: john, error: null }) });
    expect(await read(await adminRoute(request("GET", "/api/x")))).toEqual({ hello: john.full_name });
  });

  for (const [what, broken] of [...AUTH_OUTAGES, ...LIST_OUTAGES]) {
    it(`says "try again in a minute", not "no access" or "signed out", when ${what}`, async () => {
      h.lookups = lookups(broken);
      for (const r of [route, adminRoute]) {
        const response = await r(request("POST", "/api/x", { body: {} }));
        expect(response.status).toBe(503);
        const body = await read<{ error: string; code: string }>(response);
        expect(body.code).toBe("unavailable");
        expect(body.error).toBe("The app could not check who is signed in just now. This is usually a short interruption: wait a minute, then try again.");
      }
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
describe("the page frame and the not-staff page", () => {
  /** Where the screen sends the person: a redirect target, or "stays" with the heading of what it shows instead. */
  async function door(render: () => Promise<unknown>): Promise<string> {
    try {
      const shown = await render();
      return `stays: ${headingOf(shown) ?? "the app"}`;
    } catch (e) {
      if (e instanceof Redirected) return e.to;
      throw e;
    }
  }
  /** The text of the first <h1> in what a server component returned, following plain function components. */
  function headingOf(node: unknown): string | null {
    if (node === null || typeof node !== "object") return null;
    if (Array.isArray(node)) {
      for (const child of node) {
        const found = headingOf(child);
        if (found) return found;
      }
      return null;
    }
    const element = node as { type?: unknown; props?: { children?: unknown } & Record<string, unknown> };
    if (element.type === "h1") return String(element.props?.children ?? "");
    if (typeof element.type === "function" && !/^class\s/.test(Function.prototype.toString.call(element.type))) {
      try {
        return headingOf((element.type as (props: unknown) => unknown)(element.props));
      } catch {
        return null; // a client component that needs the browser: nothing to read here
      }
    }
    return headingOf(element.props?.children);
  }

  const frame = async () => (await import("@/app/(app)/layout")).default({ children: null });
  const notStaff = async () => (await import("@/app/not-staff/page")).default();

  it("sends someone who is signed out to sign in, and someone who is not on the list to the not-staff page", async () => {
    h.lookups = lookups({ getUser: async () => ({ user: null, error: null }) });
    expect(await door(frame)).toBe("/login");
    h.lookups = lookups({ findStaff: async () => ({ data: null, error: null }) });
    expect(await door(frame)).toBe("/not-staff");
    h.lookups = lookups({ findStaff: async () => ({ data: { ...mary, active: false }, error: null }) });
    expect(await door(frame)).toBe("/not-staff");
  });

  for (const [what, broken] of [...AUTH_OUTAGES, ...LIST_OUTAGES]) {
    it(`sends nobody to /not-staff or to sign in when ${what}`, async () => {
      h.lookups = lookups(broken);
      expect(await door(frame)).toBe("stays: Bills cannot reach its database");
      expect(await door(notStaff)).toBe("stays: The staff list could not be checked");
      expect(h.redirects).toEqual([]);
    });
  }

  it("the not-staff page says so only when the staff list said so, and lets real staff straight back in", async () => {
    h.lookups = lookups({ findStaff: async () => ({ data: null, error: null }) });
    expect(await door(notStaff)).toBe("stays: Not on the staff list");
    h.lookups = lookups({ findStaff: async () => ({ data: { ...mary, active: false }, error: null }) });
    expect(await door(notStaff)).toBe("stays: Not on the staff list");
    h.lookups = lookups();
    expect(await door(notStaff)).toBe("/");
    h.lookups = lookups({ getUser: async () => ({ user: null, error: null }) });
    expect(await door(notStaff)).toBe("/login");
  });
});
