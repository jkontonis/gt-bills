/**
 * How each API route is run. A route that waits on Reckon or on the AI reader can take minutes, so it has to say so
 * (`maxDuration`), and every route runs on Node (`runtime = "nodejs"`): the Reckon client, the encryption and the PDF
 * reader all need it. Read from the route files themselves, so a route added later is held to the same rule.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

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
  "/api/reckon/tick": 60,
};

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

  it("no route is cached or prerendered: each one reads who is asking", () => {
    for (const r of all) {
      expect(declared(r.source, "dynamic"), r.path).not.toBe("force-static");
      expect(r.source, r.path).toMatch(/requireStaff|requireAdmin|requireCron|CRON_SECRET|supabaseAdmin\(\)|cronSecret|authorised|authorized/);
    }
  });
});
