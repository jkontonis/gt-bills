/**
 * How each API route is run. A route that waits on Reckon or on the AI reader can take minutes, so it has to say so
 * (`maxDuration`), and every route runs on Node (`runtime = "nodejs"`): the Reckon client, the encryption and the PDF
 * reader all need it. Read from the route files themselves, so a route added later is held to the same rule.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FUNCTION_BUDGET_MS } from "@/lib/reckon/session";

const API_DIR = join(__dirname, "..", "..", "src", "app", "api");

function routes(dir = API_DIR, at = "/api"): Array<{ path: string; source: string }> {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return routes(full, `${at}/${name}`);
    return name === "route.ts" ? [{ path: at, source: readFileSync(full, "utf8") }] : [];
  });
}
const declared = (source: string, name: string) => new RegExp(`^export const ${name} = ("?)([A-Za-z0-9-]+)\\1;`, "m").exec(source)?.[2] ?? null;

/** Calls that go out to Reckon or to the reader (or wait on something that does), by the name the route imports. */
const SLOW_CALLS = ["runQbxml", "pollQbxml", "postBills", "reconcileBill", "reconcileOutstanding", "tick", "readDocumentIntoBills", "completeConnect", "disconnect", "testConnection", "listFiles", "syncReferenceData", "createSupplierInReckon"];

/** How long each route that waits on Reckon or the reader may run, in seconds. */
const EXPECTED: Record<string, number> = {
  "/api/bills/[id]/recheck": 300,
  "/api/cron": 300,
  "/api/documents/[id]/read": 300,
  "/api/reckon/callback": 120,
  "/api/reckon/disconnect": 60,
  "/api/reckon/files": 300,
  "/api/reckon/post": 300,
  "/api/reckon/suppliers": 300,
  "/api/reckon/sync": 300,
  "/api/reckon/test": 300,
  // 300, not 60: the housekeeping plans its calls to Reckon against 270 seconds like every other caller (see below)
  "/api/reckon/tick": 300,
};

// ---------------------------------------------------------------------------------------------------------------------
// Which routes can end up in runQbxml, worked out from the source rather than from a list someone has to keep up.
// ---------------------------------------------------------------------------------------------------------------------
const SRC_DIR = join(__dirname, "..", "..", "src");

function sourceFiles(dir = SRC_DIR): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return name === "mock" ? [] : sourceFiles(full);
    return /\.tsx?$/.test(name) ? [full] : [];
  });
}

const withoutComments = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

/**
 * Every top-level function in the source, by name, with the text of its body: from its declaration to the next
 * top-level declaration. (Two functions of the same name in different files are taken together, which can only make
 * the answer wider.)
 */
function topLevelFunctions(): Map<string, string> {
  const bodies = new Map<string, string>();
  const start = /^(?:export\s+)?(?:(?:async\s+)?function\s+([A-Za-z0-9_$]+)|const\s+([A-Za-z0-9_$]+)\s*=\s*(?:async\s*)?(?:\(|[A-Za-z0-9_$]+\s*=>|handle\())/;
  for (const file of sourceFiles()) {
    let name: string | null = null;
    for (const line of withoutComments(readFileSync(file, "utf8")).split("\n")) {
      const m = start.exec(line);
      if (m) name = m[1] ?? m[2];
      else if (/^(?:export\s+)?(?:const|let|class|interface|type|enum)\s/.test(line)) name = null;
      if (name) bodies.set(name, `${bodies.get(name) ?? ""}\n${line}`);
    }
  }
  return bodies;
}

/** The names of every function from which a call to `target` can be reached, `target` included. */
function reaching(target: string): Set<string> {
  const bodies = topLevelFunctions();
  const calls = (body: string, name: string) => new RegExp(`(?<![A-Za-z0-9_$.])${name.replace(/\$/g, "\\$")}\\s*\\(`).test(body);
  const found = new Set([target]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [name, body] of bodies) {
      if (found.has(name)) continue;
      // (the first line is the function's own declaration, which names itself, not a call)
      const inside = body.split("\n").slice(2).join("\n");
      if ([...found].some((callee) => calls(inside, callee) || calls(body.split("\n")[1].replace(new RegExp(`function\\s+${name}\\s*\\(`), ""), callee))) {
        found.add(name);
        grew = true;
      }
    }
  }
  return found;
}

describe("how the API routes are run", () => {
  const all = routes();

  it("every route runs on Node, except the one that only looks an email up", () => {
    expect(all.length).toBeGreaterThan(25);
    const notNode = all.filter((r) => declared(r.source, "runtime") !== "nodejs").map((r) => r.path);
    expect(notNode).toEqual(["/api/allowlist"]); // no runtime named: Next's default, which is Node
    for (const r of all) expect(declared(r.source, "runtime"), r.path).not.toBe("edge");
  });

  it("every route that waits on Reckon or the reader says how long it may take", () => {
    const withDuration = Object.fromEntries(all.filter((r) => declared(r.source, "maxDuration") !== null).map((r) => [r.path, Number(declared(r.source, "maxDuration"))]));
    expect(withDuration).toEqual(EXPECTED);
  });

  it("and no route makes one of those calls without saying so", () => {
    const imported = (source: string) => [...source.matchAll(/import\s*\{([^}]*)\}\s*from/g)].flatMap((m) => m[1].split(",").map((n) => n.trim().split(/\s+as\s+/)[0]));
    const silent = all.filter((r) => imported(r.source).some((name) => SLOW_CALLS.includes(name)) && declared(r.source, "maxDuration") === null).map((r) => r.path);
    expect(silent).toEqual([]);
    // the list above is worth something only if it names what the slow routes really import
    const slow = all.filter((r) => imported(r.source).some((name) => SLOW_CALLS.includes(name))).map((r) => r.path).sort();
    expect(slow).toEqual(Object.keys(EXPECTED).sort());
  });

  // X-2. Every caller of runQbxml plans against FUNCTION_BUDGET_MS (270 seconds): a call to Reckon is given up to
  // the time left less ten seconds. A route that can get there while allowed less than that would be stopped by
  // the platform in the middle of a call it believes it still has minutes for, and Reckon's answer would be lost.
  it("every route that can reach runQbxml is allowed the full 300 seconds", () => {
    const names = reaching("runQbxml");
    // the analysis is worth something only if it finds the callers that are known to be there
    for (const known of ["postBills", "reconcileBill", "reconcileOutstanding", "tick", "syncReferenceData", "createSupplierInReckon", "testConnection"]) {
      expect(names.has(known), known).toBe(true);
    }
    const imported = (source: string) => [...source.matchAll(/import\s*\{([^}]*)\}\s*from/g)].flatMap((m) => m[1].split(",").map((n) => n.trim().split(/\s+as\s+/)[0]));
    const canReach = all.filter((r) => imported(r.source).some((name) => names.has(name)) || /\brunQbxml\s*\(/.test(r.source));
    expect(canReach.map((r) => r.path).sort()).toEqual(["/api/bills/[id]/recheck", "/api/cron", "/api/reckon/post", "/api/reckon/suppliers", "/api/reckon/sync", "/api/reckon/test", "/api/reckon/tick"]);

    const tooShort = canReach.filter((r) => !(Number(declared(r.source, "maxDuration")) >= 300)).map((r) => `${r.path} (${declared(r.source, "maxDuration") ?? "not set"})`);
    expect(tooShort).toEqual([]);
    // and the budget the calls are planned against leaves room inside that allowance
    expect(FUNCTION_BUDGET_MS).toBeLessThanOrEqual(300_000 - 30_000);
  });

  it("no route is cached or prerendered: each one reads who is asking", () => {
    for (const r of all) {
      expect(declared(r.source, "dynamic"), r.path).not.toBe("force-static");
      expect(r.source, r.path).toMatch(/requireStaff|requireAdmin|requireCron|CRON_SECRET|supabaseAdmin\(\)|cronSecret|authorised|authorized/);
    }
  });
});

// D-8. Vercel runs functions in Washington (iad1) unless told otherwise. The database and Reckon are both in Sydney,
// and a request makes many calls to each one after the other, so every function is pinned to Sydney (syd1).
describe("where the functions run", () => {
  const ROOT = join(__dirname, "..", "..");

  it("vercel.json puts every function in Sydney, and only there", () => {
    const config = JSON.parse(readFileSync(join(ROOT, "vercel.json"), "utf8")) as { regions?: unknown; functions?: Record<string, { regions?: unknown }> };
    expect(config.regions).toEqual(["syd1"]);
    // a per-function region would quietly move that one function somewhere else
    for (const [name, fn] of Object.entries(config.functions ?? {})) expect(fn.regions, name).toBeUndefined();
  });

  it("no page or route asks for a region of its own", () => {
    const pinned = sourceFiles().filter((file) => /^export const preferredRegion\b/m.test(readFileSync(file, "utf8")));
    expect(pinned).toEqual([]);
  });
});
