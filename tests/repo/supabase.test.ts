/**
 * The Repo contract (tests/repo/contract.ts) against a real database, through createSupabaseRepo.
 *
 * Skipped unless both of these are set:
 *
 *   TEST_SUPABASE_URL          Where the API answers. Either a Supabase URL (PostgREST under /rest/v1, as on a real
 *                              project or `supabase start`) or a PostgREST server on its own, such as
 *                              http://localhost:3000. Which of the two it is gets worked out by asking.
 *   TEST_SUPABASE_SERVICE_KEY  A key PostgREST accepts as the service role: a JWT with "role": "service_role",
 *                              signed with that server's JWT secret.
 *
 * The database must have tools/supabase_stub.sql (unless it is a real Supabase) and supabase/schema.sql applied;
 * `tools/check-schema.sh --keep` leaves one running.
 *
 * THE DATABASE IS EMPTIED BEFORE EVERY TEST: every table of this app, the staff list included. So:
 *   * it runs straight away only when the URL points at this machine (localhost, 127.0.0.1 or ::1);
 *   * for any other host, TEST_SUPABASE_WIPE_HOST must also be set to that host name, spelt out, to show the
 *     database is one that may be emptied. Never point it at the database the office uses;
 *   * nothing else may use the test database while this file runs.
 */
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { RepoDatabaseError } from "@/lib/repo/errors";
import { createSupabaseRepo } from "@/lib/repo/supabase";
import type { Repo } from "@/lib/repo/types";
import { runRepoContract } from "./contract";

const url = (process.env.TEST_SUPABASE_URL ?? "").trim().replace(/\/+$/, "");
const key = (process.env.TEST_SUPABASE_SERVICE_KEY ?? "").trim();
const configured = url !== "" && key !== "";

/** Says why this database must not be emptied, or null when it may be. */
function whyNotSafeToWipe(): string | null {
  let host: string;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "TEST_SUPABASE_URL must start with http:// or https://.";
    host = parsed.hostname.toLowerCase();
  } catch {
    return "TEST_SUPABASE_URL is not a URL.";
  }
  if (host === "localhost" || host === "127.0.0.1" || host === "[::1]") return null;
  if ((process.env.TEST_SUPABASE_WIPE_HOST ?? "").trim().toLowerCase() === host) return null;
  return (
    `These tests empty the database before every test, and ${host} is not this machine. ` +
    `If it really is a database that may be emptied, set TEST_SUPABASE_WIPE_HOST=${host} as well.`
  );
}

/**
 * Every table of the app, with a column that is never null (a delete through the API must name a condition).
 * Each group is emptied before the next, so that nothing still points at a row being deleted.
 */
const WIPE_ORDER: Array<Array<[table: string, column: string]>> = [
  [
    ["bill_events", "id"],
    ["post_attempts", "id"],
    ["bill_lines", "id"],
    ["reckon_log", "id"],
    ["locks", "name"],
    ["supplier_line_rules", "id"],
    ["supplier_aliases", "id"],
    ["supplier_settings", "supplier_list_id"],
    ["reckon_suppliers", "list_id"],
    ["reckon_accounts", "list_id"],
    ["reckon_tax_codes", "list_id"],
    ["reckon_items", "list_id"],
    ["reckon_classes", "list_id"],
    ["reckon_connection", "id"],
    ["app_settings", "id"],
  ],
  [["bills", "id"]],
  [["documents", "id"]],
  [["staff", "id"]],
];

let client: SupabaseClient | null = null;

/** Works out whether PostgREST answers under /rest/v1 (Supabase) or at the top (PostgREST on its own). */
async function findRestPrefix(): Promise<string> {
  const headers = { apikey: key, Authorization: `Bearer ${key}` };
  const answers: string[] = [];
  for (const prefix of ["/rest/v1", ""]) {
    let res: Response;
    try {
      res = await fetch(`${url}${prefix}/app_settings?select=id&limit=1`, { headers });
    } catch (e) {
      throw new Error(`Nothing answers at TEST_SUPABASE_URL (${url}): ${e instanceof Error ? e.message : String(e)}`);
    }
    if (res.ok) return prefix;
    answers.push(`${prefix}/app_settings answered ${res.status}`);
  }
  throw new Error(
    `TEST_SUPABASE_URL (${url}) answers, but not as a database this key may use (${answers.join("; ")}). ` +
      "Check that supabase/schema.sql has been applied and that TEST_SUPABASE_SERVICE_KEY is a service-role key for this server.",
  );
}

async function testClient(): Promise<SupabaseClient> {
  if (client) return client;
  const prefix = await findRestPrefix();
  client = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      // supabase-js always asks under /rest/v1; a PostgREST server on its own answers at the top
      fetch: (input, init) => {
        const supabasePath = `${url}/rest/v1`;
        const asked = typeof input === "string" ? input : input instanceof URL ? input.href : null;
        if (prefix === "/rest/v1" || asked === null || !asked.startsWith(supabasePath)) return fetch(input, init);
        return fetch(`${url}${asked.slice(supabasePath.length)}`, init);
      },
    },
  });
  return client;
}

/** Leaves the database as supabase/schema.sql leaves a new one: no rows, except the settings row and the connection row. */
async function emptyDatabase(db: SupabaseClient): Promise<void> {
  for (const group of WIPE_ORDER) {
    await Promise.all(
      group.map(async ([table, column]) => {
        const { error } = await db.from(table).delete().not(column, "is", null);
        if (error) throw new Error(`Could not empty ${table}: ${error.message}`);
      }),
    );
  }
  for (const table of ["app_settings", "reckon_connection"]) {
    const { error } = await db.from(table).insert({ id: 1 });
    if (error) throw new Error(`Could not put back the ${table} row: ${error.message}`);
  }
}

async function freshRepo(): Promise<Repo> {
  const db = await testClient();
  await emptyDatabase(db);
  return createSupabaseRepo(db);
}

let staffCounter = 0;
async function addStaff(fullName: string): Promise<string> {
  const db = await testClient();
  staffCounter += 1;
  const email = `staff-${Date.now().toString(36)}-${staffCounter}@example.test`;
  const { data, error } = await db.from("staff").insert({ email, full_name: fullName }).select("id").single();
  if (error || !data) throw new Error(`Could not add a staff member: ${error?.message ?? "no row came back"}`);
  return String((data as { id: unknown }).id);
}

const refusal = configured ? whyNotSafeToWipe() : null;

if (!configured) {
  describe.skip("Repo contract: Supabase (set TEST_SUPABASE_URL and TEST_SUPABASE_SERVICE_KEY to run it)", () => {
    it("needs a test database", () => {});
  });
} else if (refusal !== null) {
  // Not a silent skip: someone asked for this run, and should be told why it did not happen.
  describe("Repo contract: Supabase", () => {
    it("only ever empties a database that is meant to be emptied", () => {
      throw new Error(refusal);
    });
  });
} else {
  runRepoContract("Supabase", freshRepo, { addStaff });

  describe("Supabase Repo: what only a real database shows", () => {
    it("puts the settings row back, with its defaults, if someone has deleted it", async () => {
      const repo = await freshRepo();
      const db = await testClient();
      expect((await db.from("app_settings").delete().eq("id", 1)).error).toBeNull();
      expect(await repo.getSettings()).toEqual({
        gst_tax_code: "NCG",
        gst_free_tax_code: "NCF",
        amounts_mode: "net",
        ap_account_list_id: null,
        unknown_grace_minutes: 65,
        reckon_uses_supplier_tax_code: null,
      });

      expect((await db.from("app_settings").delete().eq("id", 1)).error).toBeNull();
      const saved = await repo.saveSettings({ unknown_grace_minutes: 90 });
      expect(saved).toMatchObject({ gst_tax_code: "NCG", amounts_mode: "net", unknown_grace_minutes: 90 });
    });

    it("puts the connection row back if someone has deleted it", async () => {
      const repo = await freshRepo();
      const db = await testClient();
      expect((await db.from("reckon_connection").delete().eq("id", 1)).error).toBeNull();
      const connection = await repo.getConnection();
      expect(connection).toMatchObject({ id: 1, access_token_enc: null, refresh_token_enc: null, consecutive_errors: 0 });

      expect((await db.from("reckon_connection").delete().eq("id", 1)).error).toBeNull();
      const saved = await repo.saveConnection({ file_path: "Q:\\Test.QBW" });
      expect(saved).toMatchObject({ id: 1, file_path: "Q:\\Test.QBW", consecutive_errors: 0 });
    });

    it("refuses a staff id nobody has, with the database's own error code", async () => {
      const repo = await freshRepo();
      const attempt = repo.createDocument({
        storage_path: "2026/12/nobody.pdf",
        file_name: "nobody.pdf",
        content_type: "application/pdf",
        size_bytes: 10,
        sha256: "nobody",
        source: "upload",
        source_ref: null,
        source_from: null,
        uploaded_by: "99999999-9999-4999-8999-999999999999",
      });
      await expect(attempt).rejects.toBeInstanceOf(RepoDatabaseError);
      await expect(attempt).rejects.toMatchObject({ code: "23503" });
      expect(await repo.listDocuments()).toEqual([]);
    });

    it("reads a list that is longer than the API hands back in one go", async () => {
      const repo = await freshRepo();
      const db = await testClient();
      const started = Date.parse("2026-12-01T00:00:00Z");
      const entries = Array.from({ length: 1050 }, (_, i) => ({
        purpose: "sync",
        batch_id: `batch-${i}`,
        created_at: new Date(started + i * 1000).toISOString(),
      }));
      expect((await db.from("reckon_log").insert(entries)).error).toBeNull();

      const all = await repo.listReckonLog(5000);
      expect(all).toHaveLength(1050);
      // newest first, none missing and none twice
      expect(all.map((e) => e.batch_id)).toEqual(entries.map((e) => e.batch_id).reverse());

      const some = await repo.listReckonLog(1001);
      expect(some).toHaveLength(1001);
      expect(some[1000].batch_id).toBe("batch-49");
    });
  });
}
