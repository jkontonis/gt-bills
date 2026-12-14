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
 * It signs in through the gateway with the same two calls the sign-in screen makes (signInWithOtp with
 * shouldCreateUser false, then verifyOtp with the code 000000) and keeps the cookies those calls write, so the cookie
 * the app reads is the real thing. --full also adds a person in Settings > Staff, signs them in with the code and
 * switches them off again.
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
  report(loginPage.status === 200 && /sign-in code/i.test(loginPage.text), "the sign-in screen opens", `HTTP ${loginPage.status}`);
  const oldDoor = await app("/api/allowlist", { method: "POST", body: { email: EMAIL }, signedIn: false });
  report(oldDoor.json?.allowed === undefined && !/Dev Admin/.test(oldDoor.text), "nothing tells a stranger who is on the staff list (/api/allowlist is gone)", `HTTP ${oldDoor.status}`);

  // --- sign in, as the sign-in screen does ----------------------------------------------------------------------------
  const supabase = createServerClient(SUPABASE_URL, anonKey(), {
    cookies: {
      getAll: () => [...jar].map(([name, value]) => ({ name, value })),
      setAll: (list) => list.forEach(({ name, value }) => (value ? jar.set(name, value) : jar.delete(name))),
    },
  });
  const stranger = await supabase.auth.signInWithOtp({ email: "stranger@example.test", options: { shouldCreateUser: false } });
  report(stranger.error?.code === "otp_disabled", "an email that is not on the staff list gets no sign-in email", stranger.error?.message ?? "an email was sent");
  const otp = await supabase.auth.signInWithOtp({ email: EMAIL, options: { emailRedirectTo: `${APP}/auth/callback?next=%2F`, shouldCreateUser: false } });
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

  // --- Settings > Staff: a person added there can sign in with the code, and cannot once switched off ----------------
  const newcomer = `app-check-${randomUUID().slice(0, 8)}@gtbills.test`;
  const addedPerson = await app("/api/staff", { method: "POST", body: { email: newcomer, full_name: "App Check", role: "user" } });
  report(addedPerson.status === 200 && addedPerson.json?.member?.sign_in === "ready" && !addedPerson.json?.warning, "Settings > Staff adds a person and makes their sign-in", short(addedPerson.json ?? addedPerson.text));
  const theirJar = new Map();
  const theirs = createServerClient(SUPABASE_URL, anonKey(), {
    cookies: {
      getAll: () => [...theirJar].map(([name, value]) => ({ name, value })),
      setAll: (list) => list.forEach(({ name, value }) => (value ? theirJar.set(name, value) : theirJar.delete(name))),
    },
  });
  const theirOtp = await theirs.auth.signInWithOtp({ email: newcomer, options: { shouldCreateUser: false } });
  const theirCode = await theirs.auth.verifyOtp({ email: newcomer, token: "000000", type: "email" });
  report(!theirOtp.error && Boolean(theirCode.data?.session), "they can sign in with the code straight away", (theirOtp.error ?? theirCode.error)?.message ?? "signed in");
  const personId = addedPerson.json?.member?.id;
  const switchedOff = personId ? await app(`/api/staff/${personId}`, { method: "PATCH", body: { active: false } }) : { status: 0, json: null, text: "no person" };
  const offAgain = await theirs.auth.verifyOtp({ email: newcomer, token: "000000", type: "email" });
  report(switchedOff.status === 200 && offAgain.error?.code === "user_banned", "switched off in Settings > Staff, they cannot sign in", offAgain.error?.message ?? short(switchedOff.json ?? switchedOff.text));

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
    // a tick is sent as the warning's key (the warning exactly as it is shown), taken from the bill as it now stands;
    // the code alone ticks nothing
    const ticks = (now.issues ?? []).filter((i) => i.level === "warning").map((i) => i.key ?? i.code);
    approved = await app(`/api/bills/${billId}/approve`, { method: "POST", body: { version: now.bill.version, patch: {}, lines, acknowledged: ticks } });
  }
  const why = approved.json?.issues?.length ? `; ${approved.json.issues.map((i) => `${i.level} ${i.code}: ${i.message}`).join(" | ")}` : "";
  if (!report(approved.json?.bill?.status === "approved", `the simple invoice is approved (account: ${packaging?.full_name ?? "none found"})`, approved.json?.bill ? `HTTP ${approved.status}, status ${approved.json.bill.status}${short(why, 500)}` : `HTTP ${approved.status} ${short(approved.json ?? approved.text, 500)}`)) return;
  const posted = await app("/api/reckon/post", { method: "POST", body: { bill_ids: [billId] } });
  const result = posted.json?.results?.[0];
  report(result?.status === "posted", "the bill is sent to the pretend Reckon", result ? `status ${result.status}${result.message ? `: ${result.message}` : ""}` : `HTTP ${posted.status} ${short(posted.json ?? posted.text, 400)}`);
  const after = (await app(`/api/bills/${billId}`)).json?.bill;
  report(Boolean(after?.reckon_txn_id), "the bill carries Reckon's transaction id", after ? `TxnID ${after.reckon_txn_id}, Reckon total ${after.reckon_total_cents} cents, ours ${after.total_cents} cents` : "");

  // --- what that approval taught: the next invoice from the same supplier arrives already coded ---------------------------
  // The same sample again with a few bytes added, so it is a different file (the app refuses the very same file twice)
  // that the fake reader still answers with the simple-gst reading. Its awkward name goes through the same rule the
  // browser uses for the stored name: letters, digits, dot, dash and underscore, everything else an underscore.
  const awkwardName = "Ironbark – next invoice #2 (copy) 50%.PDF";
  const nextBytes = Buffer.concat([readFileSync(join(STACK_DIR, "fixtures", "simple-gst.pdf")), Buffer.from(`\n% another copy ${randomUUID()}\n`)]);
  const nextPath = `${folder}/${randomUUID()}-Ironbark_next_invoice_2_copy_50.pdf`;
  const nextUp = await supabase.storage.from("bill-documents").upload(nextPath, new File([nextBytes], awkwardName, { type: "application/pdf" }), { contentType: "application/pdf", upsert: false });
  const nextRegistered = nextUp.error ? null : await app("/api/documents", { method: "POST", body: { storage_path: nextPath, file_name: awkwardName, content_type: "application/pdf", size_bytes: nextBytes.length } });
  const nextDocument = nextRegistered?.json?.document;
  if (report(Boolean(nextDocument?.id) && nextDocument.file_name === awkwardName, "a file with an awkward name is stored and registered under the name the person gave it", nextUp.error?.message ?? `HTTP ${nextRegistered?.status} ${short(nextDocument ? nextDocument.file_name : nextRegistered?.json ?? nextRegistered?.text)}`)) {
    const nextRead = await app(`/api/documents/${nextDocument.id}/read`, { method: "POST", body: {} });
    const nextId = nextRead.json?.bill_ids?.[0];
    const next = nextId ? (await app(`/api/bills/${nextId}`)).json : null;
    const uncoded = (next?.bill?.lines ?? []).filter((l) => (l.target === "account" ? !l.account_list_id : !l.item_list_id) || !l.tax_code);
    const errors = (next?.issues ?? []).filter((i) => i.level === "error").map((i) => i.code);
    report(
      Boolean(next?.bill) && next.bill.lines.length > 0 && uncoded.length === 0 && errors.length === 0,
      "the next invoice from the same supplier arrives already coded, with nothing left to choose",
      next?.bill ? `${next.bill.lines.length} line(s), ${uncoded.length} without an account or tax code, errors: ${errors.join(", ") || "none"}, warnings: ${(next.issues ?? []).filter((i) => i.level === "warning").map((i) => i.code).join(", ") || "none"}` : `HTTP ${nextRead.status} ${short(nextRead.json ?? nextRead.text)}`,
    );
    // it is the same invoice number as the one just sent, so the app must say so before anyone approves it
    report((next?.issues ?? []).some((i) => i.code === "duplicate_in_app"), "and it is flagged as the same invoice number as the bill already sent", (next?.issues ?? []).map((i) => i.code).join(", ") || "no issues");
    if (nextId) {
      const gone = await app(`/api/bills/${nextId}/discard`, { method: "POST", body: { reason: "Made by the app check to see what an approval teaches." } });
      report(gone.json?.bill?.status === "discarded", "that second copy is discarded again", `HTTP ${gone.status} ${short(gone.json?.bill?.status ?? gone.json ?? gone.text)}`);
    }
  }

  // --- pages that are not there, and the way back ------------------------------------------------------------------------
  const nowhere = await app("/no-such-page");
  report(nowhere.status === 404 && /That page could not be found/.test(nowhere.text) && /Back to the inbox/.test(nowhere.text), "an address with no page says so in plain words, with a way back to the inbox", `HTTP ${nowhere.status}, ${nowhere.text.length} characters`);
  const nowhereSignedOut = await app("/no-such-page", { signedIn: false });
  report(nowhereSignedOut.status >= 300 && nowhereSignedOut.status < 400 && (nowhereSignedOut.location ?? "").includes("/login"), "signed out, the same address goes to the sign-in screen", `HTTP ${nowhereSignedOut.status} to ${nowhereSignedOut.location}`);
  const notStaff = await app("/not-staff");
  report(notStaff.status >= 300 && notStaff.status < 400 && new URL(notStaff.location ?? "/x", APP).pathname === "/", "a staff member who lands on the not-staff page is sent back to the inbox", `HTTP ${notStaff.status} to ${notStaff.location}`);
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
