/**
 * D-2. Supabase's legacy anon and service_role keys stop working after the end of 2026. The app now reads the new
 * publishable (sb_publishable_...) and secret (sb_secret_...) keys under new setting names, falls back to the old
 * names, reads them in one place (lib/supabase/keys), and refuses a key in the wrong setting, above all a secret key
 * in the setting that is built into every browser page.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ made: [] as Array<{ fn: string; url: string; key: string }> }));
vi.mock("@supabase/supabase-js", async (original) => ({
  ...(await original<typeof import("@supabase/supabase-js")>()),
  createClient: (url: string, key: string) => {
    h.made.push({ fn: "createClient", url, key });
    return {};
  },
}));
vi.mock("@supabase/ssr", async (original) => ({
  ...(await original<typeof import("@supabase/ssr")>()),
  createServerClient: (url: string, key: string) => {
    h.made.push({ fn: "createServerClient", url, key });
    return {};
  },
  createBrowserClient: (url: string, key: string) => {
    h.made.push({ fn: "createBrowserClient", url, key });
    return {};
  },
}));
vi.mock("next/headers", () => ({ cookies: async () => ({ getAll: () => [], set: () => {} }) }));

import {
  BROWSER_SETTINGS,
  SupabaseSettingsError,
  holdsSecretKey,
  keyKind,
  missingSupabaseSettings,
  publicSettingsProblems,
  publishableKey,
  publishableKeyProblem,
  secretKey,
  secretKeyProblem,
  supabaseUrl,
} from "@/lib/supabase/keys";
import { supabaseAdmin, supabaseServer } from "@/lib/supabase/server";
import { supabaseBrowser } from "@/lib/supabase/client";
import { serverRepo } from "@/lib/repo";

/** JWTs shaped like Supabase's legacy keys (the local stack still uses these). Only the role matters here. */
const jwt = (role: string) => `eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.${Buffer.from(JSON.stringify({ iss: "supabase", role })).toString("base64url")}.c2lnbmF0dXJl`;
const LEGACY_ANON = jwt("anon");
const LEGACY_SERVICE = jwt("service_role");
const PUBLISHABLE = "sb_publishable_9Gx2QcPb-test";
const SECRET = "sb_secret_N7rTq1sW-test";
const URL_ = "https://abcdefghij.supabase.co";

const SETTINGS = ["NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "NEXT_PUBLIC_SUPABASE_ANON_KEY", "SUPABASE_SECRET_KEY", "SUPABASE_SERVICE_ROLE_KEY"];

beforeEach(() => {
  h.made = [];
  for (const name of SETTINGS) vi.stubEnv(name, "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("keyKind", () => {
  it("knows the new keys by their prefix and the legacy keys by the role inside them", () => {
    expect(keyKind(PUBLISHABLE)).toBe("publishable");
    expect(keyKind(SECRET)).toBe("secret");
    expect(keyKind(LEGACY_ANON)).toBe("anon");
    expect(keyKind(LEGACY_SERVICE)).toBe("service_role");
    for (const other of ["", "not-a-key", "a.b.c", jwt("authenticated"), "sb_temp_x"]) expect(keyKind(other), other).toBeNull();
  });

  it("recognises the local stack's own keys (printed in .env.local.example)", () => {
    const local = readFileSync(join(__dirname, "..", "..", ".env.local.example"), "utf8");
    const value = (name: string) => new RegExp(`^${name}=(\\S+)$`, "m").exec(local)?.[1] ?? "";
    expect(keyKind(value("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY"))).toBe("anon");
    expect(keyKind(value("SUPABASE_SECRET_KEY"))).toBe("service_role");
  });
});

describe("publishableKey", () => {
  it("reads NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, falling back to the old NEXT_PUBLIC_SUPABASE_ANON_KEY", () => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", LEGACY_ANON);
    expect(publishableKey()).toBe(LEGACY_ANON);
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", ` ${PUBLISHABLE}\n`);
    expect(publishableKey()).toBe(PUBLISHABLE); // the new name wins, and stray spaces from pasting go
  });

  it("names the setting when neither is set", () => {
    expect(() => publishableKey()).toThrow(SupabaseSettingsError);
    expect(() => publishableKey()).toThrow(/NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY is not set/);
  });

  it("refuses a secret key, new or old, because this one is sent to every browser", () => {
    for (const [name, value] of [["NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", SECRET], ["NEXT_PUBLIC_SUPABASE_ANON_KEY", LEGACY_SERVICE]] as const) {
      for (const n of SETTINGS) vi.stubEnv(n, "");
      vi.stubEnv(name, value);
      expect(() => publishableKey(), name).toThrow(/holds a SECRET key/);
      expect(publishableKeyProblem(value)).toMatch(/make a new secret key/);
    }
    expect(publishableKeyProblem(PUBLISHABLE)).toBeNull();
    expect(publishableKeyProblem(LEGACY_ANON)).toBeNull();
    expect(publishableKeyProblem(undefined)).toBeNull();
  });

  it("refuses a secret key left in the old setting even when the new one is right, because both are built into the pages", () => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", PUBLISHABLE);
    for (const value of [SECRET, LEGACY_SERVICE]) {
      vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", value);
      expect(() => publishableKey()).toThrow(/^NEXT_PUBLIC_SUPABASE_ANON_KEY holds a SECRET key/);
    }
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", LEGACY_ANON);
    expect(publishableKey()).toBe(PUBLISHABLE);
  });

  it("finds a secret key however it was pasted", () => {
    for (const value of [`"${SECRET}"`, `Bearer ${SECRET}`, ` '${LEGACY_SERVICE}' `, `key=${LEGACY_SERVICE}`]) {
      expect(holdsSecretKey(value), value).toBe(true);
      expect(publishableKeyProblem(value), value).not.toBeNull();
    }
    for (const value of [PUBLISHABLE, LEGACY_ANON, `"${LEGACY_ANON}"`, URL_, "", undefined, jwt("authenticated")]) {
      expect(holdsSecretKey(value), String(value)).toBe(false);
    }
  });
});

describe("publicSettingsProblems", () => {
  it("checks each setting built into the pages on its own, and names each one holding a secret key", () => {
    expect(publicSettingsProblems({ NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: PUBLISHABLE, NEXT_PUBLIC_SUPABASE_ANON_KEY: LEGACY_ANON, NEXT_PUBLIC_SUPABASE_URL: URL_ })).toEqual([]);
    const problems = publicSettingsProblems({
      NEXT_PUBLIC_SUPABASE_URL: `${URL_}?apikey=${LEGACY_SERVICE}`,
      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: PUBLISHABLE,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: SECRET,
      SUPABASE_SECRET_KEY: SECRET, // a server-only setting is where the secret key belongs
    });
    expect(problems).toHaveLength(2);
    expect(problems[0]).toMatch(/^NEXT_PUBLIC_SUPABASE_URL holds a SECRET key/);
    expect(problems[1]).toMatch(/^NEXT_PUBLIC_SUPABASE_ANON_KEY holds a SECRET key/);
  });

  it("leaves alone the NEXT_PUBLIC_ settings the app never names, which are never built into the pages", () => {
    expect(
      publicSettingsProblems({
        NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: PUBLISHABLE,
        NEXT_PUBLIC_VERCEL_GIT_COMMIT_MESSAGE: "Accept sb_secret_ keys in SUPABASE_SECRET_KEY",
        NEXT_PUBLIC_VERCEL_ENV: "production",
      }),
    ).toEqual([]);
  });

  // Next.js builds in the value of every NEXT_PUBLIC_ setting the code spells out. If someone adds one and forgets
  // the list, a secret key in it would be published without the build stopping, so this fails first.
  it("lists exactly the NEXT_PUBLIC_ settings the code names", () => {
    const SRC = join(__dirname, "..", "..", "src");
    const files = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const full = join(dir, name);
        return statSync(full).isDirectory() ? files(full) : /\.(tsx?|jsx?|mjs)$/.test(name) ? [full] : [];
      });
    const named = new Set<string>();
    for (const file of files(SRC)) {
      const code = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      for (const m of code.matchAll(/\bNEXT_PUBLIC_[A-Z0-9_]+/g)) named.add(m[0]);
    }
    expect([...named].sort()).toEqual([...BROWSER_SETTINGS].sort());
  });
});

describe("secretKey", () => {
  it("reads SUPABASE_SECRET_KEY, falling back to the old SUPABASE_SERVICE_ROLE_KEY", () => {
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", LEGACY_SERVICE);
    expect(secretKey()).toBe(LEGACY_SERVICE);
    vi.stubEnv("SUPABASE_SECRET_KEY", SECRET);
    expect(secretKey()).toBe(SECRET);
  });

  it("names the setting when neither is set", () => {
    expect(() => secretKey()).toThrow(/SUPABASE_SECRET_KEY is not set/);
  });

  it("refuses the publishable key, which cannot do the server's work", () => {
    for (const value of [PUBLISHABLE, LEGACY_ANON]) {
      vi.stubEnv("SUPABASE_SECRET_KEY", value);
      expect(() => secretKey()).toThrow(/holds the publishable key/);
      expect(secretKeyProblem(value)).not.toBeNull();
    }
    expect(secretKeyProblem(SECRET)).toBeNull();
  });

  it("is never handed out in a browser", () => {
    vi.stubEnv("SUPABASE_SECRET_KEY", SECRET);
    vi.stubGlobal("window", {});
    expect(() => secretKey()).toThrow(/for the server alone/);
  });
});

describe("missingSupabaseSettings", () => {
  it("lists what the server lacks, under the new names, and is satisfied by the old ones", () => {
    expect(missingSupabaseSettings()).toEqual(["NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_SECRET_KEY"]);
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", URL_);
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", LEGACY_SERVICE);
    expect(missingSupabaseSettings()).toEqual([]);
    expect(supabaseUrl()).toBe(URL_);
  });
});

describe("every client the app makes takes its key from here", () => {
  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", URL_);
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", PUBLISHABLE);
    vi.stubEnv("SUPABASE_SECRET_KEY", SECRET);
  });

  it("the signed-in server client and the browser client use the publishable key; the server's own client the secret key", async () => {
    await supabaseServer();
    supabaseAdmin();
    supabaseBrowser();
    expect(h.made).toEqual([
      { fn: "createServerClient", url: URL_, key: PUBLISHABLE },
      { fn: "createClient", url: URL_, key: SECRET },
      { fn: "createBrowserClient", url: URL_, key: PUBLISHABLE },
    ]);
  });

  it("the Repo says which setting is missing, by its new name", () => {
    vi.stubEnv("SUPABASE_SECRET_KEY", "");
    expect(() => serverRepo()).toThrow("The server cannot reach the database: SUPABASE_SECRET_KEY is not set.");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", LEGACY_SERVICE);
    expect(() => serverRepo()).not.toThrow();
    expect(h.made.at(-1)).toEqual({ fn: "createClient", url: URL_, key: LEGACY_SERVICE });
  });

  it("nothing else in the app reads the Supabase settings itself", () => {
    const SRC = join(__dirname, "..", "..", "src");
    const files = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const full = join(dir, name);
        return statSync(full).isDirectory() ? files(full) : /\.tsx?$/.test(name) ? [full] : [];
      });
    const readers = files(SRC).filter((f) => /(NEXT_PUBLIC_SUPABASE_|SUPABASE_SECRET_KEY|SUPABASE_SERVICE_ROLE_KEY)/.test(readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "")));
    expect(readers.map((f) => f.slice(SRC.length + 1))).toEqual(["lib/supabase/keys.ts"]);
  });
});

describe("the build refuses a secret key in the browser's setting", () => {
  const load = async () => {
    vi.resetModules();
    return (await import("../../next.config")).default;
  };

  it("loads with a publishable key, a legacy anon key, or none", async () => {
    expect(await load()).toBeTruthy();
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", PUBLISHABLE);
    expect(await load()).toBeTruthy();
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", LEGACY_ANON);
    expect(await load()).toBeTruthy();
  });

  it("stops with the reason when the setting holds a secret key", async () => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", SECRET);
    await expect(load()).rejects.toThrow(/holds a SECRET key/);
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", LEGACY_SERVICE);
    await expect(load()).rejects.toThrow(/holds a SECRET key/);
  });

  // Both settings set: the new one right, a secret key left (or put by mistake) in the old one. The app uses the new
  // one, but Next.js still writes the old one's value into the browser's code as the fallback, so the build must stop.
  it("stops when the new setting is right but the old one still holds a secret key", async () => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", PUBLISHABLE);
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "sb_secret_LEFTOVERsecretKEYputHEREbyMISTAKE0123456789");
    await expect(load()).rejects.toThrow(/^NEXT_PUBLIC_SUPABASE_ANON_KEY holds a SECRET key/);
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", LEGACY_SERVICE);
    await expect(load()).rejects.toThrow(/^NEXT_PUBLIC_SUPABASE_ANON_KEY holds a SECRET key/);
    // and the other way round: a secret key in the new setting with a harmless anon key in the old one
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", SECRET);
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", LEGACY_ANON);
    await expect(load()).rejects.toThrow(/^NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY holds a SECRET key/);
  });

  it("loads when both are set to keys that are safe in a browser", async () => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", PUBLISHABLE);
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", LEGACY_ANON);
    expect(await load()).toBeTruthy();
  });

  it("stops when the project address setting, also built into the pages, holds a secret key", async () => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", PUBLISHABLE);
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", `${URL_}?apikey=${SECRET}`);
    await expect(load()).rejects.toThrow(/^NEXT_PUBLIC_SUPABASE_URL holds a SECRET key/);
  });

  // Vercel adds NEXT_PUBLIC_VERCEL_... settings to every build of a Next.js project, the commit message among them.
  // The app never names them, so they are not built into the pages, and a commit about sb_secret_ keys must still deploy.
  it("does not stop for a NEXT_PUBLIC_ setting the app never names, such as Vercel's commit message", async () => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", PUBLISHABLE);
    vi.stubEnv("NEXT_PUBLIC_VERCEL_GIT_COMMIT_MESSAGE", "Accept sb_secret_ keys in SUPABASE_SECRET_KEY");
    expect(await load()).toBeTruthy();
  });
});

/**
 * What the installed libraries do with the new keys (checked in node_modules: @supabase/supabase-js 2.120.0, and
 * @supabase/ssr 0.12.7, which hands the key straight to that createClient). Run on the real libraries, with a fetch
 * that records what would have been sent, so an upgrade that stops accepting them shows up here.
 */
describe("the installed Supabase libraries accept the new keys", () => {
  type Sent = { url: string; headers: Headers };
  const recorder = () => {
    const sent: Sent[] = [];
    const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      sent.push({ url: String(input), headers: new Headers(init?.headers) });
      return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
    };
    return { sent, fetch: fetch as typeof globalThis.fetch };
  };

  it("supabase-js createClient sends a secret key as the apikey", async () => {
    const real = await vi.importActual<typeof import("@supabase/supabase-js")>("@supabase/supabase-js");
    const { sent, fetch } = recorder();
    const client = real.createClient(URL_, SECRET, { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch } });
    await client.from("staff").select("id");
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain("/rest/v1/staff");
    expect(sent[0].headers.get("apikey")).toBe(SECRET);
  });

  it("@supabase/ssr createServerClient and createBrowserClient take a publishable key", async () => {
    const real = await vi.importActual<typeof import("@supabase/ssr")>("@supabase/ssr");
    const { sent, fetch } = recorder();
    const server = real.createServerClient(URL_, PUBLISHABLE, { cookies: { getAll: () => [], setAll: () => {} }, global: { fetch } });
    await server.from("staff").select("id");
    const browser = real.createBrowserClient(URL_, PUBLISHABLE, { isSingleton: false, cookies: { getAll: () => [], setAll: () => {} }, global: { fetch } });
    await browser.from("staff").select("id");
    expect(sent.map((s) => s.headers.get("apikey"))).toEqual([PUBLISHABLE, PUBLISHABLE]);
  });
});
