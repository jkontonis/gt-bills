#!/usr/bin/env node
/**
 * Prints the local stack's two API keys and, for a staff email, the cookie that signs a browser in as that person.
 *
 *   node tools/dev-stack/mint-session.mjs                      keys, and a session for the seeded admin
 *   node tools/dev-stack/mint-session.mjs user@gtbills.test    keys, and a session for that staff member
 *   node tools/dev-stack/mint-session.mjs --json [email]       the same as JSON (for scripts)
 *   node tools/dev-stack/mint-session.mjs --anon-key           only the anon key (NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY)
 *   node tools/dev-stack/mint-session.mjs --service-key        only the service-role key (SUPABASE_SECRET_KEY)
 *   node tools/dev-stack/mint-session.mjs --url http://localhost:54321 [email]
 *                                                              when the app's NEXT_PUBLIC_SUPABASE_URL is spelt that
 *                                                              way (the cookie's name comes from the URL's host)
 *
 * For the two seeded staff members the session is made right here (their auth user ids are fixed in seed.sql), so
 * the stack does not have to be running. For anyone else on the staff list the running gateway is asked, exactly as
 * the sign-in screen would ask it (code 000000); that works once their sign-in has been made (adding them in Settings >
 * Staff makes it, or "Set up sign-in" on their row), as on Supabase with sign-ups off.
 *
 * In a Playwright test:
 *   import { mintSession } from "../tools/dev-stack/mint-session.mjs";
 *   const { cookies } = await mintSession("admin@gtbills.test");
 *   await context.addCookies(cookies.map((c) => ({ ...c, url: "http://localhost:3000" })));
 */
import { pathToFileURL } from "node:url";
import {
  SEEDED_STAFF, SUPABASE_URL, anonKey, cookieHeader, cookieNameFor, env, serviceKey, sessionCookies, sessionFor,
} from "./lib.mjs";

export { anonKey, serviceKey, cookieNameFor, sessionCookies, cookieHeader, sessionFor, SUPABASE_URL, SEEDED_STAFF };

/**
 * A signed-in session for a staff email.
 * Returns { email, session, cookies: [{ name, value }], cookieHeader }.
 * `supabaseUrl` is the app's NEXT_PUBLIC_SUPABASE_URL; `gatewayUrl` is where the gateway answers (the same thing
 * unless the app spells the address differently).
 */
export async function mintSession(email = env.DEV_ADMIN_EMAIL, { supabaseUrl = SUPABASE_URL, gatewayUrl = SUPABASE_URL } = {}) {
  const clean = String(email).trim().toLowerCase();
  const seeded = SEEDED_STAFF.find((s) => s.email === clean);
  let session;
  if (seeded) {
    session = sessionFor({ id: seeded.id, email: seeded.email, created_at: "2026-01-01T00:00:00Z" });
  } else {
    let res;
    try {
      res = await fetch(`${gatewayUrl}/auth/v1/verify`, {
        method: "POST",
        headers: { "content-type": "application/json", apikey: anonKey(), authorization: `Bearer ${anonKey()}` },
        body: JSON.stringify({ email: clean, token: "000000", type: "email" }),
      });
    } catch {
      throw new Error(`${clean} is not one of the two seeded staff members, so the gateway has to be asked for a session, and nothing answers at ${gatewayUrl}. Start the stack (tools/dev-stack/start.sh) and try again.`);
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.access_token) {
      throw new Error(`The gateway would not sign ${clean} in (${body.msg || `HTTP ${res.status}`}). Only active people on the staff list whose sign-in has been made (Settings > Staff) can sign in.`);
    }
    session = body;
  }
  const cookies = sessionCookies(session, supabaseUrl);
  return { email: clean, session, cookies, cookieHeader: cookieHeader(cookies) };
}

async function main(argv) {
  const args = [...argv];
  const take = (flag) => {
    const at = args.indexOf(flag);
    if (at === -1) return false;
    args.splice(at, 1);
    return true;
  };
  if (take("--anon-key")) return void console.log(anonKey());
  if (take("--service-key")) return void console.log(serviceKey());
  const json = take("--json");
  let supabaseUrl = SUPABASE_URL;
  const urlAt = args.indexOf("--url");
  if (urlAt !== -1) {
    supabaseUrl = (args[urlAt + 1] ?? "").replace(/\/+$/, "");
    args.splice(urlAt, 2);
    try {
      new URL(supabaseUrl);
    } catch {
      throw new Error("--url needs a full address after it, for example --url http://localhost:54321");
    }
  }
  const unknown = args.find((a) => a.startsWith("-"));
  if (unknown) throw new Error(`Unknown option: ${unknown}. The top of tools/dev-stack/mint-session.mjs lists the options.`);

  const minted = await mintSession(args[0] ?? env.DEV_ADMIN_EMAIL, { supabaseUrl });
  if (json) {
    console.log(JSON.stringify({ supabaseUrl, anonKey: anonKey(), serviceKey: serviceKey(), ...minted }, null, 2));
    return;
  }
  const expires = new Date(minted.session.expires_at * 1000).toISOString();
  console.log(
    [
      `Supabase URL       ${supabaseUrl}`,
      `Anon key           ${anonKey()}   (NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY)`,
      `Service-role key   ${serviceKey()}   (SUPABASE_SECRET_KEY)`,
      "",
      `Session for ${minted.email} (the access token runs out at ${expires}; the app then renews it by itself while the gateway is running)`,
      ...minted.cookies.flatMap((c) => [`Cookie name        ${c.name}`, `Cookie value       ${c.value}`]),
      "",
      "As a request header:",
      `Cookie: ${minted.cookieHeader}`,
    ].join("\n"),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
}
