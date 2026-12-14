/**
 * The first lock on the door: the middleware sends anyone who is not signed in to the sign-in screen, for every page
 * and every API route the app has, except what signing in itself needs and /api/cron (which has its own key).
 *
 * The pages and routes are read from src/app, so a route added later is covered without touching this file, and one
 * added to the public list by mistake fails here.
 */
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ user: null as { id: string } | null, made: [] as Array<{ url: string; key: string }> }));
vi.mock("@supabase/ssr", () => ({
  createServerClient: (url: string, key: string) => {
    h.made.push({ url, key });
    return { auth: { getUser: async () => ({ data: { user: h.user }, error: null }) } };
  },
}));

import { NextRequest } from "next/server";
import { PUBLIC_PATHS, isPublicPath } from "@/lib/publicPaths";
import { config, middleware } from "@/middleware";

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

/** Does the middleware run for this path at all? (Next compiles the matcher to this same expression.) */
function matched(pathname: string): boolean {
  return config.matcher.some((source) => new RegExp(`^${source}$`).test(pathname));
}

async function visit(pathname: string, method = "GET"): Promise<{ status: number; location: string | null; passed: boolean }> {
  const response = await middleware(new NextRequest(`${SITE}${pathname}`, { method }));
  const location = response.headers.get("location");
  return { status: response.status, location, passed: response.headers.get("x-middleware-next") === "1" };
}

/** What may be opened without signing in, and nothing else. */
const OPEN = ["/api/cron", "/auth/callback", "/auth/signout", "/login"];

beforeEach(() => {
  h.user = null;
  h.made = [];
  // D-2: the middleware reads its settings through lib/supabase/keys, which refuses to run without them
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://project.supabase.test");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "sb_publishable_middleware-test");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("the middleware", () => {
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
      expect(matched(address), "the middleware runs for this address").toBe(true);
      for (const method of kind === "page" ? ["GET"] : ["GET", "POST", "PUT", "DELETE"]) {
        const answer = await visit(address, method);
        if (open) {
          expect(answer.passed).toBe(true);
          expect(answer.location).toBeNull();
        } else {
          expect(answer.passed).toBe(false);
          expect(answer.status).toBeGreaterThanOrEqual(300);
          expect(answer.status).toBeLessThan(400);
          const to = new URL(answer.location!);
          expect(to.pathname).toBe("/login");
          expect(to.searchParams.get("next")).toBe(address);
        }
      }
    });
  }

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
    }
    for (const lookalike of ["/login-as-admin", "/api/cronjobs", "/api/allowlist", "/auth/callbacks", "/not-staff", "/api", "/auth"]) {
      expect(isPublicPath(lookalike), lookalike).toBe(false);
      expect(new URL((await visit(lookalike)).location!).pathname).toBe("/login");
    }
  });

  it("talks to Supabase with the publishable key, or the old anon key when only that is set (D-2)", async () => {
    await visit("/");
    expect(h.made).toEqual([{ url: "https://project.supabase.test", key: "sb_publishable_middleware-test" }]);
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoiYW5vbiJ9.c2ln");
    await visit("/");
    expect(h.made[1].key).toBe("eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoiYW5vbiJ9.c2ln");
  });

  it("does not run for the app's own static files, which hold nothing private", () => {
    for (const file of readdirSync(join(APP_DIR, "..", "..", "public"))) expect(matched(`/${file}`), file).toBe(false);
    expect(matched("/_next/static/chunks/main.js")).toBe(false);
    expect(matched("/_next/image")).toBe(false);
  });
});
