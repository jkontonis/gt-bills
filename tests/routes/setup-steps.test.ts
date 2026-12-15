/**
 * The setup steps that live in the repository's own files, read by whoever deploys the app, in the order they follow
 * them. Two of them went wrong when followed to the letter:
 *
 *  - supabase/cron.sql gave a .vercel.app address as its example, while the sign-in steps say to redirect that
 *    address to the custom domain. A redirected call arrives without its secret, so no scheduled call ever got
 *    through, and the file blamed a 401 on the secret alone. The file now names the custom domain, says what a 307
 *    or 308 means, and ends with a check that refuses a .vercel.app address (the check itself is run against
 *    Postgres by tools/check-schema.sh).
 *  - supabase/schema.sql's owner set-up said to sign in straight after adding the owner, before the Supabase Auth
 *    settings the sign-in email depends on. With a new project's defaults the email has no code and its link opens
 *    http://localhost:3000, so the owner cannot get in.
 *
 * Menu names are the Supabase dashboard's as they are now (Authentication > Emails > SMTP Settings / Templates,
 * Authentication > Sign In / Providers).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "..", "..");
const read = (file: string) => readFileSync(join(ROOT, file), "utf8");
const CUSTOM_DOMAIN = "https://bills.gtchickens.com";

describe("supabase/cron.sql: the address the scheduled calls go to", () => {
  const sql = read("supabase/cron.sql");
  const beforeRunning = sql.slice(sql.indexOf("BEFORE RUNNING"), sql.indexOf("Make the secret with"));

  it("gives the custom domain as the address, and says never to use a .vercel.app or preview address", () => {
    expect(beforeRunning).toContain(`https://YOUR-SITE-URL   the app's own domain`);
    expect(beforeRunning).toContain(CUSTOM_DOMAIN);
    expect(beforeRunning).toMatch(/Never a \.vercel\.app address or a preview address/);
    // no .vercel.app address is offered anywhere in the file, as an example or otherwise
    expect(sql).not.toMatch(/https?:\/\/[\w.-]*\.vercel\.app/);
  });

  it("says what a 307 or 308 means, and tells the app's own 401 apart from the secret being wrong", () => {
    const checking = sql.slice(sql.indexOf("CHECKING THAT THE CALLS GET THROUGH"), sql.indexOf("create extension"));
    expect(checking).toMatch(/307 or 308\s+the address is redirected[\s\S]*use the custom domain itself, https:\/\/bills\.gtchickens\.com/);
    // the sentence the file says to look for is the one the route really answers a wrong secret with
    const refusal = /ApiFailure\(401, "([^"]+)"/.exec(read("src/app/api/cron/route.ts"))?.[1];
    expect(refusal).toBeTruthy();
    expect(checking).toContain(`401, and the answer says "${refusal!.replace(/\.$/, "")}"`);
    expect(checking).toMatch(/the secret here does not match the CRON_SECRET setting/);
  });

  it("ends with the check that refuses a wrong address or secret and sends one tick call", () => {
    const check = sql.slice(sql.lastIndexOf("do $check$"));
    expect(sql.trimEnd().endsWith("$check$;")).toBe(true);
    expect(check).toMatch(/address ~\* '\\\.vercel\\\.app'/);
    // the placeholders are compared without being written out, so a "Replace All" of them leaves the check as it is
    expect(check).not.toContain("YOUR-SITE-URL");
    expect(check).not.toContain("CRON_SECRET");
    expect(check).toContain("'https://YOUR' || '-SITE-URL'");
    expect(check).toContain("'CRON' || '_SECRET'");
    expect(check).toContain("secret = secret_placeholder");
    expect(check).toMatch(/perform net\.http_post\([\s\S]*'\{"job": "tick"\}'::jsonb/);
    // and tools/check-schema.sh runs the file against stand-ins for pg_cron and pg_net, refusals included
    const checkSchema = read("tools/check-schema.sh");
    expect(checkSchema).toContain("tools/cron_stub.sql");
    expect(checkSchema).toMatch(/cron_refused "the production \.vercel\.app address"/);
    expect(checkSchema).toContain("cron.sql filled in with Replace All is accepted");
    expect(checkSchema).toContain("refuses a short secret without showing it");
  });
});

describe("supabase/schema.sql: the owner's first sign-in", () => {
  const sql = read("supabase/schema.sql");
  const steps = sql.slice(sql.indexOf("The first admin (the owner)"), sql.indexOf("create table if not exists public.staff"));

  it("adds the owner first, and signs in only after the settings the sign-in email depends on", () => {
    const at = (text: string) => {
      const i = steps.indexOf(text);
      expect(i, text).toBeGreaterThan(-1);
      return i;
    };
    const insert = at("insert into public.staff");
    const addUser = at("Authentication > Users > Add user");
    const signIn = at("3. Sign in to the app, but ONLY once all of these are done");
    const askForCode = at("ask for a sign-in code and type it in");
    expect(insert).toBeLessThan(addUser);
    expect(addUser).toBeLessThan(signIn);
    for (const needed of [
      "production is deployed and opens at https://bills.gtchickens.com",
      "Authentication > URL Configuration: Site URL https://bills.gtchickens.com",
      "https://bills.gtchickens.com/**",
      "Authentication > Emails > SMTP Settings",
      "Authentication > Rate Limits",
      "Authentication > Emails > Templates > Magic Link",
      "{{ .Token }}",
    ]) {
      const i = at(needed);
      expect(i, needed).toBeGreaterThan(signIn);
      expect(i, needed).toBeLessThan(askForCode);
    }
    expect(at("4. Add everyone else in Settings > Staff")).toBeGreaterThan(askForCode);
  });
});

describe("the Supabase dashboard's menu names", () => {
  function files(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return files(path);
      return /\.(ts|tsx|mjs|sql|md)$/.test(name) ? [path] : [];
    });
  }
  const texts = [
    ...files(join(ROOT, "src")),
    ...files(join(ROOT, "supabase")),
    ...files(join(ROOT, "tools", "sql")),
    join(ROOT, "tools", "dev-stack", "README.md"),
    join(ROOT, ".env.example"),
    join(ROOT, ".env.local.example"),
  ];

  it("uses the names the dashboard has now, never the old ones", () => {
    const old: Array<[RegExp, string]> = [
      [/Authentication > SMTP/, "Authentication > Emails > SMTP Settings"],
      [/Authentication > Email Templates/, "Authentication > Emails > Templates"],
      [/Authentication > Providers/, "Authentication > Sign In / Providers"],
      [/\bAuth > /, "Authentication > ..."],
    ];
    const found: string[] = [];
    for (const file of texts) {
      const text = readFileSync(file, "utf8");
      for (const [pattern, now] of old) {
        if (pattern.test(text)) found.push(`${relative(ROOT, file)}: ${pattern.source} (now "${now}")`);
      }
    }
    expect(found).toEqual([]);
  });
});
