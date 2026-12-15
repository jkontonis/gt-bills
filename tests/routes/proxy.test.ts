/**
 * The first lock on the door: the proxy (src/proxy.ts, which Next called middleware before version 16) turns away
 * anyone who is not signed in, for every page and every API route the app has, except what signing in itself needs
 * and /api/cron (which has its own key). A visit goes to the sign-in screen; a screen's call to the API is answered
 * "signed out" (401), as the route itself would answer it.
 *
 * The pages and routes are read from src/app, so a route added later is covered without touching this file, and one
 * added to the public list by mistake fails here.
 */
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Renewed = Array<{ name: string; value: string; options: Record<string, unknown> }>;
const h = vi.hoisted(() => ({
  user: null as { id: string } | null,
  made: [] as Array<{ url: string; key: string }>,
  /** Cookies getUser() writes, as @supabase/ssr does when it has just renewed the session (null: nothing renewed). */
  renewed: null as Renewed | null,
}));
vi.mock("@supabase/ssr", () => ({
  createServerClient: (url: string, key: string, options: { cookies: { setAll: (cookies: Renewed) => void } }) => {
    h.made.push({ url, key });
    return {
      auth: {
        getUser: async () => {
          if (h.renewed) options.cookies.setAll(h.renewed);
          return { data: { user: h.user }, error: null };
        },
      },
    };
  },
}));

import { NextRequest } from "next/server";
import { PUBLIC_PATHS, isPublicPath } from "@/lib/publicPaths";
import { config, proxy } from "@/proxy";

const SITE = "https://bills.test";
const APP_DIR = join(__dirname, "..", "..", "src", "app");

/** Every address the app serves, from its files: "(app)/bills/[id]/page.tsx" is "/bills/[id]". */
function addresses(): Array<{ path: string; kind: "page" | "route" }> {
  const found: Array<{ path: string; kind: "page" | "route" }> = [];
  const walk = (dir: string, segments: string[]) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full, /^\(.*\)$/.test(name) ? segments : [...segments, name]);
      else if (name === "page.tsx" || name === "route.ts") found.push({ path: `/${segments.join("/")}`, kind: name === "page.tsx" ? "page" : "route" });
    }
  };
  walk(APP_DIR, []);
  return found.sort((a, b) => a.path.localeCompare(b.path));
}
/** The address with something real-looking in place of each [parameter]. */
const concrete = (path: string) => path.replace(/\[[^\]]+\]/g, "7b0c5a3e-52d1-4d0e-9a36-0c7f1e2d3a4b");

/** Does the proxy run for this path at all? (Next compiles the matcher to this same expression.) */
function matched(pathname: string): boolean {
  return config.matcher.some((source) => new RegExp(`^${source}$`).test(pathname));
}

/** How a browser asks when it goes to an address itself: a link, a typed address, Reckon sending the admin back. */
const PAGE_VISIT = { "sec-fetch-mode": "navigate", accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" };
/** How a screen's script asks (fetch). */
const SCRIPT_CALL = { "sec-fetch-mode": "cors", accept: "application/json" };

async function visit(pathname: string, method = "GET", headers: Record<string, string> = PAGE_VISIT): Promise<{ status: number; location: string | null; passed: boolean; body: unknown }> {
  const response = await proxy(new NextRequest(`${SITE}${pathname}`, { method, headers }));
  const location = response.headers.get("location");
  const body = response.headers.get("content-type")?.includes("application/json") ? await response.json() : null;
  return { status: response.status, location, passed: response.headers.get("x-middleware-next") === "1", body };
}

/** Sent to the sign-in page, and back to this address afterwards. */
function expectSignIn(answer: Awaited<ReturnType<typeof visit>>, address: string) {
  expect(answer.passed).toBe(false);
  expect(answer.status).toBeGreaterThanOrEqual(300);
  expect(answer.status).toBeLessThan(400);
  const to = new URL(answer.location!);
  expect(to.pathname).toBe("/login");
  expect(to.searchParams.get("next")).toBe(address);
}

/** Refused as signed out, with the route's own answer: nothing of the route runs, and no sign-in page comes back. */
function expectSignedOut(answer: Awaited<ReturnType<typeof visit>>) {
  expect(answer.passed).toBe(false);
  expect(answer.status).toBe(401);
  expect(answer.location).toBeNull();
  expect(answer.body).toEqual({ error: "Your sign-in has run out. Sign in again, then try that once more.", code: "signed_out" });
}

/** What may be opened without signing in, and nothing else. */
const OPEN = ["/api/cron", "/auth/callback", "/auth/signout", "/login"];

beforeEach(() => {
  h.user = null;
  h.made = [];
  h.renewed = null;
  // D-2: the proxy reads its settings through lib/supabase/keys, which refuses to run without them
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://project.supabase.test");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "sb_publishable_proxy-test");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("the proxy", () => {
  const all = addresses();

  it("knows the app's pages and routes", () => {
    const paths = all.map((a) => a.path);
    expect(paths.length).toBeGreaterThan(30);
    for (const known of ["/", "/bills/[id]", "/settings", "/suppliers", "/suppliers/[listId]", "/not-staff", "/login", "/api/bills", "/api/reckon/post", "/api/documents/[id]/read", "/api/cron"]) expect(paths).toContain(known);
  });

  it("leaves open only what signing in needs, and the scheduled job", () => {
    expect([...PUBLIC_PATHS].sort()).toEqual(OPEN);
    expect(all.filter((a) => isPublicPath(a.path)).map((a) => a.path)).toEqual(OPEN);
  });

  for (const { path, kind } of addresses()) {
    const open = OPEN.includes(path);
    it(`${open ? "lets anyone reach" : "sends someone who is not signed in to sign in from"} ${path}`, async () => {
      const address = concrete(path);
      expect(matched(address), "the proxy runs for this address").toBe(true);
      for (const method of kind === "page" ? ["GET"] : ["GET", "POST", "PUT", "DELETE"]) {
        for (const asked of [PAGE_VISIT, SCRIPT_CALL, {}]) {
          const answer = await visit(address, method, asked);
          if (open) {
            expect(answer.passed).toBe(true);
            expect(answer.location).toBeNull();
          } else if (kind === "route" && asked !== PAGE_VISIT) {
            // a screen's call to the API (or a caller that says nothing about itself): refused as signed out
            expectSignedOut(answer);
          } else {
            expectSignIn(answer, address);
          }
        }
      }
    });
  }

  it("tells a visit from a script's call by how the browser asks, and by what it asks for when the browser does not say", async () => {
    expectSignIn(await visit("/api/reckon/callback", "GET", { accept: "text/html,*/*" }), "/api/reckon/callback");
    expectSignedOut(await visit("/api/bills", "GET", { accept: "*/*" }));
    // what the browser says about how it asks wins over the Accept header
    expectSignedOut(await visit("/api/bills", "GET", { "sec-fetch-mode": "cors", accept: "text/html" }));
    expectSignIn(await visit("/api/reckon/connect", "GET", { "sec-fetch-mode": "navigate", accept: "*/*" }), "/api/reckon/connect");
    // a page is always a visit
    expectSignIn(await visit("/settings", "GET", SCRIPT_CALL), "/settings");
  });

  it("lets a signed-in person through to everything, and straight past the sign-in screen", async () => {
    h.user = { id: "7b0c5a3e-52d1-4d0e-9a36-0c7f1e2d3a4b" };
    for (const { path } of all) {
      const answer = await visit(concrete(path));
      if (path === "/login") expect(new URL(answer.location!).pathname).toBe("/");
      else expect(answer.passed, path).toBe(true);
    }
  });

  it("cannot be walked around by an address that ends like a picture, or by one that only starts like an open one", async () => {
    for (const sneaky of ["/api/bills/x.png", "/api/reckon/log/a.svg", "/bills/7b0c5a3e.jpg", "/settings/logo.png", "/api/documents/1/read.webp", "/suppliers/x.ico", "/api/x.webmanifest"]) {
      expect(matched(sneaky), sneaky).toBe(true);
      expect(new URL((await visit(sneaky)).location!).pathname).toBe("/login");
      if (sneaky.startsWith("/api/")) expectSignedOut(await visit(sneaky, "GET", SCRIPT_CALL));
    }
    for (const lookalike of ["/login-as-admin", "/api/cronjobs", "/api/allowlist", "/auth/callbacks", "/not-staff", "/api", "/auth"]) {
      expect(isPublicPath(lookalike), lookalike).toBe(false);
      expect(new URL((await visit(lookalike)).location!).pathname).toBe("/login");
    }
  });

  it("talks to Supabase with the publishable key, or the old anon key when only that is set (D-2)", async () => {
    await visit("/");
    expect(h.made).toEqual([{ url: "https://project.supabase.test", key: "sb_publishable_proxy-test" }]);
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoiYW5vbiJ9.c2ln");
    await visit("/");
    expect(h.made[1].key).toBe("eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoiYW5vbiJ9.c2ln");
  });

  it("hands a renewed session to the page it lets through, and to the browser", async () => {
    // getUser() renews a session whose access token has run out: @supabase/ssr then writes the new cookie through
    // setAll. The page behind the proxy must read the new one (or it would try to renew with a spent refresh token),
    // and the browser must keep it. Next carries both from the proxy's answer: the x-middleware-request-* headers
    // replace the request's own, and Set-Cookie goes back to the browser. Since Next 16 the proxy runs on Node, not
    // at the edge; Next handles these headers the same way for both.
    h.user = { id: "7b0c5a3e-52d1-4d0e-9a36-0c7f1e2d3a4b" };
    const options = { path: "/", sameSite: "lax", httpOnly: false, maxAge: 34560000 };
    h.renewed = [{ name: "sb-project-auth-token", value: "base64-renewed", options }];
    const response = await proxy(new NextRequest(`${SITE}/settings`, { headers: { ...PAGE_VISIT, cookie: "sb-project-auth-token=base64-old; theme=dark" } }));

    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(response.headers.get("location")).toBeNull();
    // the page sees the renewed cookie in place of the old one, and the other cookies as they were
    expect(response.headers.get("x-middleware-override-headers")?.split(",")).toContain("cookie");
    const forwarded = response.headers.get("x-middleware-request-cookie") ?? "";
    expect(forwarded).toContain("sb-project-auth-token=base64-renewed");
    expect(forwarded).not.toContain("base64-old");
    expect(forwarded).toContain("theme=dark");
    // the other request headers still reach the page
    expect(response.headers.get("x-middleware-request-sec-fetch-mode")).toBe("navigate");
    // the browser is given the renewed cookie, with the options @supabase/ssr chose
    const setCookie = response.headers.getSetCookie();
    expect(setCookie).toHaveLength(1);
    expect(setCookie[0]).toMatch(/^sb-project-auth-token=base64-renewed; /);
    expect(setCookie[0]).toContain("Path=/");
    expect(setCookie[0]).toContain("Max-Age=34560000");
    expect(setCookie[0]).toMatch(/SameSite=lax/i);
    expect(setCookie[0]).not.toMatch(/HttpOnly/i);
  });

  it("passes the request on unchanged and sets no cookie when the session did not need renewing", async () => {
    h.user = { id: "7b0c5a3e-52d1-4d0e-9a36-0c7f1e2d3a4b" };
    const response = await proxy(new NextRequest(`${SITE}/settings`, { headers: { ...PAGE_VISIT, cookie: "sb-project-auth-token=base64-old" } }));
    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(response.headers.get("x-middleware-request-cookie")).toBe("sb-project-auth-token=base64-old");
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it("does not run for the app's own static files, which hold nothing private", () => {
    for (const file of readdirSync(join(APP_DIR, "..", "..", "public"))) expect(matched(`/${file}`), file).toBe(false);
    expect(matched("/_next/static/chunks/main.js")).toBe(false);
    expect(matched("/_next/image")).toBe(false);
  });
});
