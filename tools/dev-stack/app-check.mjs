#!/usr/bin/env node
/**
 * Checks the real app against the local stack, from the outside, the way a browser would use it.
 *
 *   node tools/dev-stack/app-check.mjs                              sign in, open the inbox, ask for the Reckon status
 *   node tools/dev-stack/app-check.mjs --full                       and then the whole journey: connect the pretend Reckon,
 *                                                                   copy its lists, upload every sample document, have
 *                                                                   them read, approve one bill and send it to Reckon
 *   node tools/dev-stack/app-check.mjs --app http://localhost:3001  when the app is not on port 3000
 *
 * Needs running: tools/dev-stack/start.sh, the app (npm run dev) and, for --full, npm run mock:reckon.
 * It signs in through the gateway with the same two calls the sign-in screen makes (signInWithOtp, then verifyOtp
 * with the code 000000) and keeps the cookies those calls write, so the cookie the app reads is the real thing.
 * --full leaves what it made in the local database (tools/dev-stack/reset.sh wipes it). Exit code 0 when every step passed.
 */
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createServerClient } from "@supabase/ssr";
import { STACK_DIR, SUPABASE_URL, anonKey, env } from "./lib.mjs";

const args = process.argv.slice(2);
const FULL = args.includes("--full");
const appAt = args.indexOf("--app");
const APP = (appAt === -1 ? "http://localhost:3000" : args[appAt + 1] ?? "").replace(/\/+$/, "");
const EMAIL = env.DEV_ADMIN_EMAIL;

let failed = 0;
function report(ok, what, detail = "") {
  if (!ok) failed += 1;
  console.log(`${ok ? "ok  " : "FAIL"}  ${what}${detail ? `  (${detail})` : ""}`);
  return ok;
}
const short = (value, max = 220) => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max)}...` : text;
};

// The browser's cookies for the app: the Supabase session (written by supabase-js) and whatever the app sets itself.
const jar = new Map();
const cookieHeader = () => [...jar].map(([name, value]) => `${name}=${value}`).join("; ");

/** One request to the app, as the signed-in browser. Redirects are not followed, so each one can be looked at. */
async function app(path, { method = "GET", body, signedIn = true } = {}) {
  const res = await fetch(path.startsWith("http") ? path : `${APP}${path}`, {
    method,
    redirect: "manual",
    headers: { ...(signedIn && jar.size ? { cookie: cookieHeader() } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (signedIn) {
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(";");
      const at = pair.indexOf("=");
      const name = pair.slice(0, at).trim();
      const value = pair.slice(at + 1).trim();
      if (value === "" || /max-age=0/i.test(line)) jar.delete(name);
      else jar.set(name, decodeURIComponent(value));
    }
  }
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON: a page or a redirect
  }
  return { status: res.status, location: res.headers.get("location"), text, json };
}

async function main() {
  // --- is everything there? -------------------------------------------------------------------------------------------
  try {
    await fetch(`${APP}/login`, { redirect: "manual" });
  } catch {
    console.error(`Nothing answers at ${APP}. Start the app (npm run dev), or pass --app with its address.`);
    process.exit(1);
  }
  try {
    await fetch(`${SUPABASE_URL}/auth/v1/health`);
  } catch {
    console.error(`Nothing answers at ${SUPABASE_URL}. Start the stack first: tools/dev-stack/start.sh`);
    process.exit(1);
  }

  // --- signed out -----------------------------------------------------------------------------------------------------
  const away = await app("/", { signedIn: false });
  report(away.status >= 300 && away.status < 400 && (away.location ?? "").includes("/login"), "signed out, the inbox sends you to the sign-in screen", `HTTP ${away.status} to ${away.location}`);
  const loginPage = await app("/login", { signedIn: false });
  report(loginPage.status === 200 && /sign-in link/i.test(loginPage.text), "the sign-in screen opens", `HTTP ${loginPage.status}`);
  const stranger = await app("/api/allowlist", { method: "POST", body: { email: "stranger@example.test" }, signedIn: false });
  report(stranger.json?.allowed === false, "an email that is not on the staff list is turned away before any email is sent", short(stranger.json?.reason ?? stranger.text));

  // --- sign in, as the sign-in screen does ----------------------------------------------------------------------------
  const allowed = await app("/api/allowlist", { method: "POST", body: { email: EMAIL }, signedIn: false });
  report(allowed.json?.allowed === true, `the staff list lets ${EMAIL} in`, short(allowed.json ?? allowed.text));

  const supabase = createServerClient(SUPABASE_URL, anonKey(), {
    cookies: {
      getAll: () => [...jar].map(([name, value]) => ({ name, value })),
      setAll: (list) => list.forEach(({ name, value }) => (value ? jar.set(name, value) : jar.delete(name))),
    },
  });
  const otp = await supabase.auth.signInWithOtp({ email: EMAIL, options: { emailRedirectTo: `${APP}/auth/callback?next=%2F`, shouldCreateUser: true } });
  report(!otp.error, "the gateway takes the request for a sign-in email (signInWithOtp)", otp.error?.message ?? "the gateway log shows the request (tools/dev-stack/status.sh says where the logs are)");
  const verified = await supabase.auth.verifyOtp({ email: EMAIL, token: "000000", type: "email" });
  if (!report(!verified.error && Boolean(verified.data.session), "the code 000000 signs in (verifyOtp)", verified.error?.message ?? `cookies: ${[...jar.keys()].join(", ")}`)) return;

  // --- the two things every later step leans on -----------------------------------------------------------------------
  const inbox = await app("/");
  report(inbox.status === 200 && /Inbox/.test(inbox.text), "signed in, the inbox page loads", `HTTP ${inbox.status}${inbox.location ? ` to ${inbox.location}` : ""}, ${inbox.text.length} characters`);
  const status = await app("/api/reckon/status");
  report(status.status === 200 && typeof status.json?.connected === "boolean", "GET /api/reckon/status answers", short(status.json ?? status.text, 400));

  if (!FULL) return;
  console.log("\nThe whole journey (--full):");

  // --- connect the pretend Reckon ------------------------------------------------------------------------------------
  if (status.json?.configured === false) {
    report(false, "the app has its Reckon settings", `missing: ${(status.json.missing_env ?? []).join(", ")}`);
    return;
  }
  const begin = await app("/api/reckon/connect");
  const toReckon = begin.location ?? "";
  if (!report(begin.status === 302 && /\/connect\/authorize|authorize/.test(toReckon), "Settings > connect sends the browser to Reckon's sign-in", `HTTP ${begin.status} to ${toReckon.split("?")[0]}`)) return;
  const consent = await fetch(toReckon, { redirect: "manual" }); // the pretend Reckon signs in by itself
  const back = consent.headers.get("location") ?? "";
  await consent.arrayBuffer();
  if (!report(consent.status >= 300 && consent.status < 400 && back.startsWith(`${APP}/api/reckon/callback`), "the pretend Reckon sends the browser back to the app", `HTTP ${consent.status} to ${back.split("?")[0]}`)) return;
  const landed = await app(back);
  report((landed.location ?? "").includes("reckon=connected"), "the app finishes the sign-in with Reckon", `HTTP ${landed.status} to ${landed.location}`);

  const files = await app("/api/reckon/files");
  report(files.status === 200 && files.json?.files?.length > 0, "the company files are listed", short(files.json?.files?.map((f) => f.filePath ?? f.file_path ?? f) ?? files.text));
  const saved = await app("/api/reckon/connection", { method: "PUT", body: { file_path: "Q:\\Mock Company.QBW", file_username: "GT Bills", file_password: "mock-file-password" } });
  report(saved.status >= 200 && saved.status < 300, "the company file details are saved", `HTTP ${saved.status} ${short(saved.json ?? saved.text, 160)}`);
  const test = await app("/api/reckon/test", { method: "POST", body: {} });
  report(test.json?.ok === true, "the connection test reaches the company file", short(test.json ?? test.text));
  const sync = await app("/api/reckon/sync", { method: "POST", body: {} });
  report(sync.json?.ok === true, "the lists are copied from Reckon", short(sync.json ?? sync.text, 300));
  const suppliers = await supabase.from("reckon_suppliers").select("list_id, name").order("name");
  const accounts = await supabase.from("reckon_accounts").select("list_id, full_name, account_type, is_active");
  report(!suppliers.error && !accounts.error && suppliers.data.length > 0 && accounts.data.length > 0, "staff can read the copied suppliers and accounts", suppliers.error?.message ?? accounts.error?.message ?? `${suppliers.data.length} suppliers, ${accounts.data.length} accounts`);

  // --- upload every sample document and have it read -------------------------------------------------------------------
  const parts = new Intl.DateTimeFormat("en-AU", { timeZone: "Australia/Melbourne", year: "numeric", month: "2-digit" }).formatToParts(new Date());
  const folder = `${parts.find((p) => p.type === "year").value}/${parts.find((p) => p.type === "month").value}`;
  const billsByFixture = {};
  for (const fileName of readdirSync(join(STACK_DIR, "fixtures")).filter((f) => f.endsWith(".pdf")).sort()) {
    const bytes = readFileSync(join(STACK_DIR, "fixtures", fileName));
    const path = `${folder}/${randomUUID()}-${fileName}`;
    const up = await supabase.storage.from("bill-documents").upload(path, new File([bytes], fileName, { type: "application/pdf" }), { contentType: "application/pdf", upsert: false });
    if (!report(!up.error, `${fileName}: uploaded to storage as staff`, up.error?.message ?? "")) continue;
    const body = { storage_path: path, file_name: fileName, content_type: "application/pdf", size_bytes: bytes.length };
    let registered = await app("/api/documents", { method: "POST", body });
    if (registered.status === 409 && registered.json?.code === "duplicate_file") {
      // this script has been run before: the app spotted the same file, which is the right answer; carry on regardless
      registered = await app("/api/documents", { method: "POST", body: { ...body, allow_duplicate: true } });
    }
    const document = registered.json?.document;
    if (!report(Boolean(document?.id), `${fileName}: registered with the app`, `HTTP ${registered.status} ${document ? `status ${document.status}` : short(registered.json ?? registered.text)}`)) continue;
    const read = await app(`/api/documents/${document.id}/read`, { method: "POST", body: {} });
    const billIds = read.json?.bill_ids ?? [];
    report(read.status === 200, `${fileName}: read by the (fake) AI reader`, read.status === 200 ? `document ${read.json.document.status}${read.json.document.kind_note ? ` ("${read.json.document.kind_note}")` : ""}, ${billIds.length} bill(s)` : `HTTP ${read.status} ${short(read.json ?? read.text)}`);
    billsByFixture[fileName] = billIds;
    for (const id of billIds) {
      const detail = await app(`/api/bills/${id}`);
      const bill = detail.json?.bill;
      if (!bill) {
        report(false, `${fileName}: the bill opens`, `HTTP ${detail.status} ${short(detail.json ?? detail.text)}`);
        continue;
      }
      const issues = (detail.json.issues ?? []).map((i) => `${i.level} ${i.code}`).join(", ") || "none";
      console.log(`        bill ${bill.ref_number ?? bill.invoice_number}: ${bill.doc_type}, supplier ${detail.json.supplier?.name ?? "not matched"}, total ${bill.total_cents} cents, ${bill.lines.length} line(s), issues: ${issues}`);
    }
  }

  // --- approve the simple one and send it to Reckon -----------------------------------------------------------------------
  const billId = billsByFixture["simple-gst.pdf"]?.[0];
  if (!billId) {
    report(false, "there is a bill from simple-gst.pdf to approve");
    return;
  }
  const detail = (await app(`/api/bills/${billId}`)).json;
  const packaging = (accounts.data ?? []).find((a) => a.full_name === "Cost of Goods Sold:Packaging") ?? (accounts.data ?? []).find((a) => a.account_type === "Expense" && a.is_active);
  // what a reviewer does on the screen: give each line an account where the reader's guess left it open, tick the warnings
  const lines = detail.bill.lines.map(({ id: _id, bill_id: _bill, ...l }) => ({ ...l, account_list_id: l.target === "account" ? l.account_list_id ?? packaging?.list_id ?? null : l.account_list_id }));
  const first = await app(`/api/bills/${billId}/approve`, { method: "POST", body: { version: detail.bill.version, patch: {}, lines, acknowledged: [] } });
  let approved = first;
  if (first.status === 422 && first.json?.code === "not_approvable" && first.json.issues.every((i) => i.level === "warning")) {
    const now = (await app(`/api/bills/${billId}`)).json;
    approved = await app(`/api/bills/${billId}/approve`, { method: "POST", body: { version: now.bill.version, patch: {}, lines, acknowledged: first.json.issues.map((i) => i.code) } });
  }
  const why = approved.json?.issues?.length ? `; ${approved.json.issues.map((i) => `${i.level} ${i.code}: ${i.message}`).join(" | ")}` : "";
  if (!report(approved.json?.bill?.status === "approved", `the simple invoice is approved (account: ${packaging?.full_name ?? "none found"})`, approved.json?.bill ? `HTTP ${approved.status}, status ${approved.json.bill.status}${short(why, 500)}` : `HTTP ${approved.status} ${short(approved.json ?? approved.text, 500)}`)) return;
  const posted = await app("/api/reckon/post", { method: "POST", body: { bill_ids: [billId] } });
  const result = posted.json?.results?.[0];
  report(result?.status === "posted", "the bill is sent to the pretend Reckon", result ? `status ${result.status}${result.message ? `: ${result.message}` : ""}` : `HTTP ${posted.status} ${short(posted.json ?? posted.text, 400)}`);
  const after = (await app(`/api/bills/${billId}`)).json?.bill;
  report(Boolean(after?.reckon_txn_id), "the bill carries Reckon's transaction id", after ? `TxnID ${after.reckon_txn_id}, Reckon total ${after.reckon_total_cents} cents, ours ${after.total_cents} cents` : "");
}

main()
  .catch((e) => {
    failed += 1;
    console.error(`The check stopped: ${e instanceof Error ? e.stack : String(e)}`);
  })
  .finally(() => {
    console.log(failed === 0 ? "\nEvery step passed." : `\n${failed} step(s) FAILED.`);
    process.exit(failed === 0 ? 0 : 1);
  });
