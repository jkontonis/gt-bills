#!/usr/bin/env node
/**
 * A quick end-to-end check of the running local stack, using the Supabase clients exactly as the app does:
 *   - a signed-in staff member: @supabase/ssr's createServerClient with the anon key and the session cookie that
 *     mint-session.mjs makes (the same call as supabaseServer() in src/lib/supabase/server.ts), so the cookie's name
 *     and encoding are checked along the way;
 *   - the server: createClient with the service-role key (the same call as supabaseAdmin()).
 *
 *   tools/dev-stack/start.sh && node tools/dev-stack/smoke.mjs
 *
 * It checks that staff can read bills but not write them, that the Reckon connection is hidden from them, and that
 * a file can be uploaded by staff, downloaded by the server and opened through a signed link, and that the link in
 * the sign-in "email" (a line in the gateway's log) signs a staff member in. It also checks sign-ins as Settings >
 * Staff makes them (the admin user routes): a confirmed user with no password is linked to its staff row and can sign in
 * with the code, a blocked one cannot, nobody can make a user by asking for a sign-in email, and an unconfirmed one is
 * never linked. The one file it uploads, and the one person it adds, are removed again. Exit code 0 when every check
 * passes.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createServerClient } from "@supabase/ssr";
import { createClient } from "@supabase/supabase-js";
import { STACK_DIR, SUPABASE_URL, anonKey, dataDir, env, serviceKey } from "./lib.mjs";
import { mintSession } from "./mint-session.mjs";

const BUCKET = "bill-documents";
let failed = 0;
function check(what, ok, detail = "") {
  if (!ok) failed += 1;
  console.log(`${ok ? "ok  " : "FAIL"}  ${what}${detail ? `  (${detail})` : ""}`);
}
const reason = (error) => (error ? `${error.code ? `${error.code}: ` : ""}${error.message}` : "no error");

/** A client signed in as a staff member through the session cookie, the way the app's server code makes one. */
async function staffClient(email) {
  const { cookies } = await mintSession(email);
  const jar = new Map(cookies.map((c) => [c.name, c.value]));
  return createServerClient(SUPABASE_URL, anonKey(), {
    cookies: {
      getAll: () => [...jar].map(([name, value]) => ({ name, value })),
      setAll: (list) => list.forEach(({ name, value }) => (value ? jar.set(name, value) : jar.delete(name))),
    },
  });
}

async function main() {
  try {
    const health = await fetch(`${SUPABASE_URL}/auth/v1/health`);
    if (!health.ok) throw new Error(`HTTP ${health.status}`);
  } catch {
    console.error(`Nothing answers at ${SUPABASE_URL}. Start the stack first: tools/dev-stack/start.sh`);
    process.exit(1);
  }

  const user = await staffClient(env.DEV_USER_EMAIL); // an ordinary staff member
  const admin = await staffClient(env.DEV_ADMIN_EMAIL);
  const server = createClient(SUPABASE_URL, serviceKey(), { auth: { persistSession: false, autoRefreshToken: false } });
  const signedOut = createClient(SUPABASE_URL, anonKey(), { auth: { persistSession: false, autoRefreshToken: false } });

  // --- who am I -----------------------------------------------------------------------------------------------------
  const me = await user.auth.getUser();
  check("the minted session cookie signs a staff member in (auth.getUser)", me.data.user?.email === env.DEV_USER_EMAIL, me.data.user?.email ?? reason(me.error));
  const staffRow = await user.from("staff").select("email, role, active").eq("user_id", me.data.user?.id ?? "").maybeSingle();
  check("that person finds their own staff record (as currentStaff does)", staffRow.data?.email === env.DEV_USER_EMAIL && staffRow.data?.active === true, staffRow.data ? `role ${staffRow.data.role}` : reason(staffRow.error));

  // --- the database rules -------------------------------------------------------------------------------------------
  const bills = await user.from("bills").select("id").limit(5);
  check("staff can read bills", !bills.error && Array.isArray(bills.data), bills.error ? reason(bills.error) : `${bills.data.length} row(s)`);

  // A row the table itself would accept (every other column has a default or may be empty), so the only thing that
  // can refuse it is the rule that nobody writes bills from the browser. 42501 is Postgres for "not allowed".
  const row = { doc_type: "bill", status: "needs_review", invoice_number: `SMOKE-${randomUUID().slice(0, 8)}` };
  for (const [who, client] of [["staff", user], ["even an admin", admin]]) {
    const insert = await client.from("bills").insert(row).select("id");
    check(`${who} cannot insert a bill from the browser`, insert.error?.code === "42501" && !insert.data?.length, reason(insert.error));
    if (insert.data?.length) await server.from("bills").delete().eq("invoice_number", row.invoice_number); // tidy up after a failed check
  }

  const connection = await user.from("reckon_connection").select("*");
  check("staff cannot see the Reckon connection", Boolean(connection.error) || connection.data?.length === 0, connection.error ? reason(connection.error) : "no rows");

  const connectionServer = await server.from("reckon_connection").select("id");
  check("the server (service-role key) can see the Reckon connection row", !connectionServer.error && connectionServer.data?.length === 1, connectionServer.error ? reason(connectionServer.error) : `${connectionServer.data.length} row`);

  const nobody = await signedOut.from("bills").select("id").limit(1);
  check("someone who is not signed in cannot read bills", Boolean(nobody.error) || nobody.data?.length === 0, nobody.error ? reason(nobody.error) : "no rows");

  // --- the stored files ---------------------------------------------------------------------------------------------
  const bytes = readFileSync(join(STACK_DIR, "fixtures", "simple-gst.pdf"));
  const now = new Date();
  const path = `${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, "0")}/${randomUUID()}-smoke-test.pdf`;
  // a File, as the browser's uploader sends it (supabase-js then posts multipart/form-data)
  const file = new File([bytes], "smoke-test.pdf", { type: "application/pdf" });

  const up = await user.storage.from(BUCKET).upload(path, file, { contentType: "application/pdf", upsert: false });
  check("staff can upload a file to bill-documents", !up.error && up.data?.path === path, up.error ? reason(up.error) : up.data.fullPath);

  const again = await user.storage.from(BUCKET).upload(path, file, { contentType: "application/pdf", upsert: false });
  check("the same address cannot be uploaded to twice", Boolean(again.error), reason(again.error));

  const overwrite = await user.storage.from(BUCKET).upload(path, file, { contentType: "application/pdf", upsert: true });
  check("staff cannot replace a stored file", Boolean(overwrite.error), reason(overwrite.error));

  const wrongType = await user.storage.from(BUCKET).upload(`${path}.zip`, new File([bytes], "x.zip", { type: "application/zip" }), { upsert: false });
  check("a file type the bucket does not allow is refused", Boolean(wrongType.error), reason(wrongType.error));

  const anonUp = await signedOut.storage.from(BUCKET).upload(`${path}.anon.pdf`, file, { upsert: false });
  check("someone who is not signed in cannot upload", Boolean(anonUp.error), reason(anonUp.error));

  const anonDown = await signedOut.storage.from(BUCKET).download(path);
  check("someone who is not signed in cannot download", Boolean(anonDown.error), reason(anonDown.error));

  const down = await server.storage.from(BUCKET).download(path);
  const got = down.data ? Buffer.from(await down.data.arrayBuffer()) : null;
  check("the server can download it with the service-role key", !down.error && got !== null && got.equals(bytes), down.error ? reason(down.error) : `${got.length} bytes, identical`);

  const link = await server.storage.from(BUCKET).createSignedUrl(path, 60);
  check("the server can make a signed link", !link.error && typeof link.data?.signedUrl === "string", link.error ? reason(link.error) : link.data.signedUrl.replace(/token=.*/, "token=..."));
  if (link.data?.signedUrl) {
    const opened = await fetch(link.data.signedUrl); // no key, no cookie: the link is the permission
    const body = Buffer.from(await opened.arrayBuffer());
    check("the signed link opens the file without signing in", opened.ok && body.equals(bytes), `HTTP ${opened.status}, ${opened.headers.get("content-type")}, ${body.length} bytes`);
    const tampered = await fetch(link.data.signedUrl.replace(/token=(.{10})/, "token=AAAAAAAAAA"));
    await tampered.arrayBuffer();
    check("a link with a changed token is refused", !tampered.ok, `HTTP ${tampered.status}`);
  }

  const userRemove = await user.storage.from(BUCKET).remove([path]);
  const stillThere = await server.storage.from(BUCKET).download(path);
  check("an ordinary staff member cannot delete a stored file", !stillThere.error, userRemove.error ? reason(userRemove.error) : `remove() answered with ${userRemove.data?.length ?? 0} file(s) deleted`);

  const adminRemove = await admin.storage.from(BUCKET).remove([path]);
  const gone = await server.storage.from(BUCKET).download(path);
  check("an admin can delete it", !adminRemove.error && adminRemove.data?.length === 1 && Boolean(gone.error), adminRemove.error ? reason(adminRemove.error) : `${adminRemove.data.length} file deleted`);

  // --- signing in through the link in the "email" (the other way in is the code 000000; app-check.mjs does that) ------
  const kept = new Map();
  const browser = createClient(SUPABASE_URL, anonKey(), {
    auth: {
      flowType: "pkce",
      autoRefreshToken: false,
      detectSessionInUrl: false,
      storage: { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => void kept.set(k, v), removeItem: (k) => void kept.delete(k) },
    },
  });
  const callback = "http://localhost:3000/auth/callback";
  const asked = await browser.auth.signInWithOtp({ email: env.DEV_ADMIN_EMAIL, options: { emailRedirectTo: callback, shouldCreateUser: false } });
  check("a staff member can ask for a sign-in email", !asked.error, reason(asked.error));
  const logFile = join(dataDir(), "logs", "gateway.log");
  let emailLink = null;
  try {
    emailLink = readFileSync(logFile, "utf8").match(/open \(in the same browser\) \S+/g)?.pop()?.split(" ").pop() ?? null;
  } catch {
    // reported by the next check
  }
  const opened = emailLink ? await fetch(emailLink, { redirect: "manual" }) : null;
  const back = opened?.headers.get("location") ? new URL(opened.headers.get("location")) : null;
  const code = back?.searchParams.get("code") ?? null;
  check("the link in the email sends the browser back to the app with a one-time code", opened?.status === 303 && `${back?.origin}${back?.pathname}` === callback && Boolean(code), emailLink ? `HTTP ${opened.status} to ${back ? `${back.origin}${back.pathname}` : "nowhere"}` : `no link found in ${logFile}`);
  const swapped = code ? await browser.auth.exchangeCodeForSession(code) : { data: {}, error: { message: "there was no code to swap" } };
  check("the app can swap that code for a session (exchangeCodeForSession)", !swapped.error && swapped.data.session?.user?.email === env.DEV_ADMIN_EMAIL, swapped.error ? reason(swapped.error) : swapped.data.session.user.email);
  const second = emailLink ? await fetch(emailLink, { redirect: "manual" }) : null;
  const secondBack = second?.headers.get("location") ? new URL(second.headers.get("location")) : null;
  check("the link works once only", secondBack?.searchParams.get("error_code") === "otp_expired", secondBack?.searchParams.get("error_description") ?? "no answer");
  const stranger = await browser.auth.signInWithOtp({ email: "stranger@example.com", options: { emailRedirectTo: callback, shouldCreateUser: false } });
  check("an email with no sign-in gets no sign-in email (as the app asks: shouldCreateUser false)", stranger.error?.code === "otp_disabled", reason(stranger.error));
  const signUp = await browser.auth.signInWithOtp({ email: "stranger@example.com", options: { emailRedirectTo: callback } });
  check("asking for one with shouldCreateUser left on makes no user either (sign-ups are off)", signUp.error?.code === "signup_disabled", reason(signUp.error));

  // --- sign-ins as Settings > Staff makes them (POST /api/staff calls these) ------------------------------------------
  const newcomer = `smoke-${randomUUID().slice(0, 8)}@gtbills.test`;
  const notStaff = await server.auth.admin.createUser({ email: newcomer, email_confirm: true });
  check("a user cannot be made for an address that is not on the staff list", Boolean(notStaff.error) && !notStaff.data?.user, reason(notStaff.error));
  const noKey = await signedOut.auth.admin.createUser({ email: newcomer, email_confirm: true });
  check("the publishable key cannot make users", Boolean(noKey.error), reason(noKey.error));

  const added = await server.from("staff").insert({ email: newcomer, full_name: "Smoke Test" }).select("id").single();
  const made = await server.auth.admin.createUser({ email: newcomer, email_confirm: true });
  const madeUser = made.data?.user;
  check("a user is made, confirmed, for someone on the staff list", !made.error && Boolean(madeUser?.email_confirmed_at) && !madeUser?.last_sign_in_at, made.error ? reason(made.error) : madeUser?.id);
  const linkedRow = await server.from("staff").select("user_id").eq("email", newcomer).maybeSingle();
  check("and linked to the staff row", Boolean(madeUser) && linkedRow.data?.user_id === madeUser.id, linkedRow.data?.user_id ?? reason(linkedRow.error));
  const twice = await server.auth.admin.createUser({ email: newcomer, email_confirm: true });
  check("a second user for the same address is refused as email_exists", twice.error?.code === "email_exists", reason(twice.error));

  const freshClient = () => createClient(SUPABASE_URL, anonKey(), { auth: { persistSession: false, autoRefreshToken: false } });
  const newcomerAsks = await freshClient().auth.signInWithOtp({ email: newcomer, options: { shouldCreateUser: false } });
  const newcomerIn = await freshClient().auth.verifyOtp({ email: newcomer, token: "000000", type: "email" });
  check("they can ask for a sign-in email and sign in with the code", !newcomerAsks.error && Boolean(newcomerIn.data?.session), reason(newcomerAsks.error ?? newcomerIn.error));
  const listed = await server.auth.admin.listUsers({ page: 1, perPage: 1000 });
  const seen = listed.data?.users?.find((u) => u.email === newcomer);
  check("the user list shows they have signed in", Boolean(seen?.last_sign_in_at), listed.error ? reason(listed.error) : seen?.last_sign_in_at ?? "not shown");

  const banned = madeUser ? await server.auth.admin.updateUserById(madeUser.id, { ban_duration: "876000h" }) : { error: { message: "no user" } };
  const refusedIn = await freshClient().auth.verifyOtp({ email: newcomer, token: "000000", type: "email" });
  check("switched off (blocked), they cannot sign in", !banned.error && refusedIn.error?.code === "user_banned", reason(banned.error ?? refusedIn.error));
  const renewed = newcomerIn.data?.session ? await freshClient().auth.refreshSession({ refresh_token: newcomerIn.data.session.refresh_token }) : { error: { message: "no session" } };
  check("nor renew the session they had", Boolean(renewed.error), reason(renewed.error));
  const unbanned = madeUser ? await server.auth.admin.updateUserById(madeUser.id, { ban_duration: "none" }) : { error: { message: "no user" } };
  const backIn = await freshClient().auth.verifyOtp({ email: newcomer, token: "000000", type: "email" });
  check("switched back on, they can", !unbanned.error && Boolean(backIn.data?.session), reason(unbanned.error ?? backIn.error));

  const removed = madeUser ? await server.auth.admin.deleteUser(madeUser.id) : { error: { message: "no user" } };
  const afterRemoval = await freshClient().auth.signInWithOtp({ email: newcomer, options: { shouldCreateUser: false } });
  check("with the user deleted, no sign-in email is sent", !removed.error && afterRemoval.error?.code === "otp_disabled", reason(removed.error ?? afterRemoval.error));

  const unconfirmed = await server.auth.admin.createUser({ email: newcomer });
  const unlinked = await server.from("staff").select("user_id").eq("email", newcomer).maybeSingle();
  const noEmail = await freshClient().auth.signInWithOtp({ email: newcomer, options: { shouldCreateUser: false } });
  check("a user made unconfirmed (as a sign-up from outside would be) is not linked and gets no sign-in email", !unconfirmed.error && unlinked.data?.user_id === null && noEmail.error?.code === "signup_disabled", reason(unconfirmed.error ?? noEmail.error));
  if (unconfirmed.data?.user) await server.auth.admin.deleteUser(unconfirmed.data.user.id);
  if (added.data?.id) await server.from("staff").delete().eq("id", added.data.id);
  const settings = await (await fetch(`${SUPABASE_URL}/auth/v1/settings`, { headers: { apikey: anonKey() } })).json();
  check("the sign-in settings say sign-ups are off", settings.disable_signup === true, JSON.stringify(settings.disable_signup));

  console.log(failed === 0 ? "\nAll checks passed." : `\n${failed} check(s) FAILED.`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(`The smoke test stopped: ${e instanceof Error ? e.stack : String(e)}`);
  process.exit(1);
});
