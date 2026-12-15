/**
 * B11. Settings, as an admin uses it (docs/SETUP.md 7.3, 8, 9.6, 10).
 *   Bills tab        nonsense is refused in plain words, on the screen and by the server, and nothing is saved
 *   Staff tab        a person is added and can sign in with the emailed code; switched off, they are shut out at once
 *                    and cannot sign in again, and are told why; a mistyped address that never signed in is removed
 *   Reckon log       lists the calls to Reckon; no password, token, key or secret of the stack is on the page or in any
 *                    answer from the app's API
 *   Check in Reckon  a bill Reckon created with a total a cent away from the invoice's: the red banner on every inbox
 *                    tab, the tag in the lists, the bill's notice with both totals and what to do in Reckon, and
 *                    Checked in Reckon, which clears it and writes the admin's name into the bill's history
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ADMIN, APP, ROOT, addAndRead, apiAs, billInDb, billRow, db, money, newWindow, openBill, openInbox, sendOnly, signIn, toast,
} from "../lib.mjs";
import { env } from "../../dev-stack/lib.mjs";

export const id = "B11";
export const title = "Settings: nonsense refused, staff added and switched off, a Reckon log with no secrets, Check in Reckon";

const CHECK_REF = "BCE-88120519";

/** Every secret the stack runs with, as written in .env.local.example and the stack's own settings. */
function stackSecrets() {
  const example = Object.fromEntries(readFileSync(join(ROOT, ".env.local.example"), "utf8").split("\n")
    .map((l) => l.match(/^([A-Z0-9_]+)=(.*)$/)).filter(Boolean).map((m) => [m[1], m[2].trim()]));
  const named = ["SUPABASE_SECRET_KEY", "RECKON_CLIENT_SECRET", "RECKON_SUBSCRIPTION_KEY", "SECRETS_KEY", "CRON_SECRET"]
    .map((k) => [k, example[k]]);
  return [
    ...named,
    ["DEV_JWT_SECRET", env.DEV_JWT_SECRET],
    ["DEV_AUTHENTICATOR_PASSWORD", env.DEV_AUTHENTICATOR_PASSWORD],
    ["the company-file password", "mock-file-password"],
    ["the wrong company-file password typed in B5", "not-the-password"],
    ["a Reckon access token", "mock-access-"],
    ["a Reckon refresh token", "mock-refresh-"],
    ["an Authorization header", "Bearer "],
  ].filter(([, v]) => typeof v === "string" && v.length >= 6);
}

function leaks(text, secrets) {
  return secrets.filter(([, v]) => text.includes(v)).map(([k]) => k);
}

export async function run(t) {
  const page = t.page;
  await billsTab(t, page);
  await staffTab(t, page);
  await reckonLog(t, page);
  await checkInReckon(t, page);
}

// --- Bills tab --------------------------------------------------------------------------------------------------------
async function billsTab(t, page) {
  const before = (await db("app_settings", "select=*"))[0];
  await page.goto(`${APP}/settings?tab=bills`);
  const minutes = page.getByLabel("Minutes to wait before an unconfirmed send counts as failed");
  await t.must("Settings > Bills opens", () => minutes.waitFor());
  const save = page.getByRole("button", { name: "Save", exact: true });
  for (const [typed, said] of [
    ["soon", "Enter a whole number of minutes."],
    ["10", "Enter a number of minutes from 30 to 10,080 (a week). Any shorter and a bill Reckon is still working on could be sent twice."],
    ["99999", "Enter a number of minutes from 30 to 10,080 (a week). Any shorter and a bill Reckon is still working on could be sent twice."],
  ]) {
    await minutes.fill(typed);
    await t.see(page.getByRole("alert").filter({ hasText: said }), `"${typed}" minutes is refused: ${said}`);
    t.check(await save.isDisabled(), `and Save is off for "${typed}"`);
  }
  await minutes.fill("45");
  await t.see(page.getByRole("status").filter({ hasText: "Shorter than the usual 65 minutes." }), "45 is taken, with a warning that it is shorter than usual");
  await t.shot(page, "bills-warning");
  await minutes.fill(String(before.unknown_grace_minutes));

  const gst = page.getByLabel("Tax code for purchases with GST");
  await gst.selectOption("FRE");
  await t.see(page.getByText("FRE has a rate of 0% in Reckon. The code for purchases with GST normally has 10%. Check it is the right one."), "a GST-free code chosen for purchases with GST is questioned");
  await t.shot(page, "bills-wrong-code");
  await gst.selectOption(before.gst_tax_code);

  // the server refuses nonsense too, in plain words
  for (const [body, said, what] of [
    [{ unknown_grace_minutes: 5 }, /between 30 minutes and 7 days/, "a wait of 5 minutes"],
    [{ unknown_grace_minutes: "an hour" }, /./, "a wait in words"],
    [{ gst_tax_code: "ZZZ" }, /ZZZ is not one of the tax codes copied from Reckon/, "a tax code Reckon does not have"],
    [{ ap_account_list_id: "80000099-0000000000" }, /not in the account list copied from Reckon/, "an Accounts Payable account Reckon does not have"],
    [{ amounts_mode: "gross" }, /always sends amounts excluding GST/, "amounts including GST"],
  ]) {
    const res = await apiAs(page, "PUT", "/api/settings", body);
    t.check(res.status === 400 && said.test(res.body?.error ?? ""), `the server refuses ${what}: "${res.body?.error}"`, `HTTP ${res.status}`);
  }
  const after = (await db("app_settings", "select=*"))[0];
  t.equal([after.unknown_grace_minutes, after.gst_tax_code, after.ap_account_list_id, after.amounts_mode],
    [before.unknown_grace_minutes, before.gst_tax_code, before.ap_account_list_id, before.amounts_mode], "nothing was saved");
}

// --- Staff tab --------------------------------------------------------------------------------------------------------
async function staffTab(t, page) {
  const PAT = { name: "Pat Nguyen", email: "pat.nguyen@gtbills.test" };
  const TYPO = { name: "Sam Taylor", email: "sam.taylor@gtbils.test" };
  await page.goto(`${APP}/settings?tab=staff`);
  const add = page.getByRole("form", { name: "Add a person" });
  for (const p of [PAT, TYPO]) {
    await add.getByLabel("Name", { exact: true }).fill(p.name);
    await add.getByLabel("Email", { exact: true }).fill(p.email);
    await add.getByRole("button", { name: "Add person" }).click();
    await t.see(toast(page, `${p.name} was added. They can sign in now.`), `${p.name} is added, and can sign in now`);
  }
  await t.see(page.getByLabel(`Name of ${PAT.name}`), `${PAT.name} is on the list`);
  await t.shot(page, "staff-added");

  // Pat signs in with the emailed code
  const pat = await newWindow(t.browser);
  try {
    await t.must(`${PAT.name} signs in with the emailed code`, () => signIn(pat, PAT.email));
    await t.see(pat.getByRole("link", { name: /^To check/ }), `${PAT.name} sees the inbox`);
    t.equal(await pat.getByRole("link", { name: "Settings" }).count(), 0, "as staff, without Settings");

    // switched off
    await page.goto(`${APP}/settings?tab=staff`);
    await page.getByRole("checkbox", { name: `${PAT.name} can sign in` }).uncheck();
    await page.getByRole("button", { name: `Save the changes to ${PAT.name}` }).click();
    await t.see(toast(page, `${PAT.name} can no longer sign in.`), `${PAT.name} is switched off: they can no longer sign in`);
    t.check(await page.getByRole("button", { name: `Remove ${PAT.name} from the list` }).isDisabled(), "someone who has signed in cannot be removed, only switched off");

    // Pat's open window is shut out at once, and the API refuses them
    await pat.goto(`${APP}/?tab=check`);
    await pat.waitForURL((u) => !u.pathname.startsWith("/?") && u.pathname !== "/", { timeout: 20_000 }).catch(() => {});
    await t.see(pat.getByRole("heading", { name: /Not on the staff list|Sign in/ }), `${PAT.name}'s open window no longer shows the inbox`);
    t.equal(await pat.getByRole("link", { name: /^To check/ }).count(), 0, "nothing of the app is shown to them");
    const refused = await apiAs(pat, "GET", "/api/bills");
    t.check(refused.status === 401 || refused.status === 403, "the app's API refuses them", `HTTP ${refused.status}`);
    await t.shot(pat, "switched-off");
  } finally {
    await pat.context().close();
  }
  const again = await newWindow(t.browser);
  try {
    await again.goto(`${APP}/login`);
    await again.getByLabel("Work email").fill(PAT.email);
    await again.getByRole("button", { name: "Email me a sign-in code" }).click();
    // The sign-in service may still send the email (a switched-off person keeps their sign-in, with a block on it), so
    // the refusal comes either now or when the code is typed in: either way, before anything of the app is shown.
    const notActive = again.getByText("That email address is not active on the G&T staff list, so it cannot sign in. Ask John if you need to.");
    const codeBox = again.getByLabel("Sign-in code");
    await notActive.or(codeBox).first().waitFor({ timeout: 20_000 }).catch(() => {});
    if (await codeBox.isVisible()) {
      await codeBox.fill("000000");
      await again.getByRole("button", { name: "Sign in", exact: true }).click();
    }
    await t.see(notActive, `${PAT.name}, switched off, cannot sign in again and is told why`);
    t.check(new URL(again.url()).pathname === "/login", "and stays on the sign-in page", again.url());
    await t.shot(again, "switched-off-sign-in");
  } finally {
    await again.context().close();
  }

  // the mistyped address that never signed in is removed
  await page.goto(`${APP}/settings?tab=staff`);
  await page.getByRole("button", { name: `Remove ${TYPO.name} from the list` }).click();
  const ask = page.getByRole("dialog", { name: `Remove ${TYPO.name}?` });
  await t.see(ask.getByText(`${TYPO.email} comes off the list and their sign-in is deleted, so they cannot sign in.`), "Remove asks first, and says what it does");
  await ask.getByRole("button", { name: "Remove", exact: true }).click();
  await t.gone(page.getByLabel(`Name of ${TYPO.name}`), `${TYPO.name} is removed from the list`);
  t.equal((await db("staff", `select=id&email=eq.${encodeURIComponent(TYPO.email)}`)).length, 0, "and from the app");
}

// --- Reckon log -------------------------------------------------------------------------------------------------------
async function reckonLog(t, page) {
  const secrets = stackSecrets();
  t.check(secrets.length >= 10, `(looking for ${secrets.length} secrets of the stack)`);
  await page.goto(`${APP}/settings?tab=log`);
  const shows = page.getByRole("button", { name: /^Show what was sent and what came back, / });
  await t.must("the Reckon log lists calls to Reckon", () => shows.first().waitFor());
  const n = Math.min(await shows.count(), 6);
  for (let i = 0; i < n; i++) await shows.first().click(); // each opened row turns its button into "Hide ..."
  await t.see(page.getByRole("button", { name: /^Hide what was sent and what came back, / }), "a call opens to show what was sent and what came back");
  await t.shot(page, "log", { fullPage: false });
  const html = await page.content();
  t.equal(leaks(html, secrets), [], "the Reckon log page holds no password, token, key or secret");

  // and none of the API's answers do
  const list = await apiAs(page, "GET", "/api/reckon/log");
  const entries = list.body?.entries ?? [];
  t.check(list.status === 200 && entries.length > 0, "the log's API answers with the calls", `HTTP ${list.status}`);
  let text = JSON.stringify(list.body);
  for (const e of entries.slice(0, 40)) text += JSON.stringify((await apiAs(page, "GET", `/api/reckon/log/${e.id}`)).body);
  const bill = (await db("bills", "select=id&status=eq.posted&limit=1"))[0];
  for (const path of ["/api/reckon/status", "/api/settings", "/api/bills", `/api/bills/${bill.id}`]) text += JSON.stringify((await apiAs(page, "GET", path)).body);
  t.equal(leaks(text, secrets), [], "nor do the answers from the app's API (the log, each call in it, the Reckon status, settings, bills)");
  t.check(/<\?qbxml|<QBXML/i.test(text), "(the log's answers do hold what was sent: the qbXML)");
}

// --- Check in Reckon ----------------------------------------------------------------------------------------------------
async function checkInReckon(t, page) {
  await addAndRead(t, page, ["basscoast-plant"]);
  await openInbox(page, "check");
  await t.must(`${CHECK_REF} opens`, () => openBill(page, CHECK_REF));
  const billId = new URL(page.url()).pathname.split("/").pop();
  // the GST on this invoice was worked out on each charge; Reckon works it out on the total, and may ignore ours
  const checks = page.getByRole("region", { name: "Checks", exact: true });
  for (const box of await checks.getByRole("checkbox").all()) if (!(await box.isChecked())) await box.check();
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  await t.see(toast(page, /^Approved\./), `${CHECK_REF} is approved, its warnings ticked`);
  await t.must(`${CHECK_REF} is sent`, () => sendOnly(page, [CHECK_REF]));
  await t.see(toast(page, "The bill is in Reckon, but it needs checking there"), "the send says it is in Reckon but needs checking there", { timeout: 60_000 });
  const bill = await billInDb(billId);
  t.check(bill.status === "posted" && bill.post_error, "the bill is In Reckon with a note to check it there", JSON.stringify(bill.post_error));

  for (const tab of ["check", "send", "problems", "done", "discarded"]) {
    await openInbox(page, tab);
    await t.see(page.getByRole("alert").filter({ hasText: "1 bill in Reckon needs checking there" }), `the red banner is on the inbox's ${tab} tab`);
  }
  await openInbox(page, "check");
  await t.see(page.getByRole("alert").filter({ hasText: "1 bill in Reckon needs checking there" }).getByRole("link", { name: "See Sending and problems" }), "with See Sending and problems");
  await t.shot(page, "banner");
  await openInbox(page, "done");
  await t.see(billRow(page, CHECK_REF).getByText("Check in Reckon", { exact: true }), "the bill carries a red Check in Reckon tag in the lists");

  await t.must(`${CHECK_REF} opens from In Reckon`, () => openBill(page, CHECK_REF));
  const notice = page.getByRole("alert").filter({ has: page.getByRole("button", { name: "Checked in Reckon" }) });
  await t.see(notice.getByText(money(Number(bill.total_cents))), `the bill's notice shows its own total, ${money(Number(bill.total_cents))}`);
  await t.see(notice.getByText(money(Number(bill.total_cents) - 1)), `and Reckon's, ${money(Number(bill.total_cents) - 1)}`);
  await t.see(notice.getByText("What to do in Reckon"), "and what to do in Reckon");
  await t.shot(page, "bill-check-in-reckon");
  await notice.getByRole("button", { name: "Checked in Reckon" }).click();
  const ask = page.getByRole("dialog");
  await t.see(ask.getByText(/Your name goes into the history of this bill\./), "Checked in Reckon asks first, and says the name goes into the history");
  await ask.getByRole("button", { name: "Yes, it has been checked" }).click();
  await t.gone(page.getByRole("button", { name: "Checked in Reckon" }), "the red notice goes");
  await t.until(async () => (await billInDb(billId)).post_error === null, "the note is cleared in the database");
  const events = await db("bill_events", `select=type,actor_id&bill_id=eq.${billId}&type=eq.checked_in_reckon`);
  const admin = (await db("staff", `select=id&email=eq.${encodeURIComponent(ADMIN)}`))[0];
  t.check(events.some((e) => e.actor_id === admin.id), "the bill's history records the admin as having checked it");
  await openInbox(page, "check");
  t.equal(await page.getByRole("alert").filter({ hasText: /in Reckon needs? checking there/ }).count(), 0, "and the banner is gone from the inbox");
}
