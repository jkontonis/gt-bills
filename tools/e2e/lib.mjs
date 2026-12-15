/**
 * What every scenario in tools/e2e/scenarios uses: where things are, the PASS/FAIL lines, signing in, waiting on what
 * the screen shows, screenshots, and asking the pretend Reckon what its company file holds.
 *
 * A scenario file exports `id` ("A3"), `title`, and `async run(t)`, where `t` is the Run below. Checks are made with
 * t.check / t.equal / t.see; each prints one line. A scenario that cannot go on throws: main.mjs prints that as a FAIL
 * and moves on to the next scenario.
 *
 * Waits are always on something visible or on what a system holds (t.see, t.until), never a fixed sleep.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SUPABASE_URL, env, serviceKey } from "../dev-stack/lib.mjs";

export const E2E_DIR = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(E2E_DIR, "..", "..");
export const APP = (process.env.E2E_APP_URL ?? `http://localhost:${env.E2E_APP_PORT}`).replace(/\/+$/, "");
export const RECKON = (process.env.E2E_RECKON_URL ?? `http://127.0.0.1:${env.E2E_RECKON_PORT}`).replace(/\/+$/, "");
export const OUT = process.env.E2E_OUT ?? join(process.env.TMPDIR ?? "/tmp", "gt-bills-e2e-out");
export const FIXTURES = process.env.E2E_FIXTURES ?? join(ROOT, "tools", "dev-stack", "fixtures");
export const SHOTS = join(OUT, "shots");
export const ADMIN = env.DEV_ADMIN_EMAIL;
export const USER = env.DEV_USER_EMAIL;
/** The screen size the run uses: a common office monitor. */
export const VIEWPORT = { width: 1440, height: 900 };
/** How long a visible state may take to appear before the check fails. Reading a file takes about half a second. */
export const WAIT_MS = 20_000;

mkdirSync(SHOTS, { recursive: true });

// ---------------------------------------------------------------------------------------------------------------------
// The sample documents
// ---------------------------------------------------------------------------------------------------------------------
/** The path of a sample PDF ("simple-gst" or "simple-gst.pdf"). */
export function fixturePdf(name) {
  return join(FIXTURES, name.endsWith(".pdf") ? name : `${name}.pdf`);
}

/** The reading the fake reader gives for a sample: { invoices: [...] } as in fixtures/<name>.json. */
export function reading(name) {
  return JSON.parse(readFileSync(join(FIXTURES, `${name.replace(/\.pdf$/, "")}.json`), "utf8"));
}

/** Dollars as the reading holds them (1875.72) to whole cents (187572). */
export const cents = (dollars) => Math.round(Number(dollars) * 100);

/** Whole cents as the screens show money: 187572 is "$1,875.72", -12210 is "-$122.10". */
export function money(c) {
  const sign = c < 0 ? "-" : "";
  const abs = Math.abs(c);
  return `${sign}$${Math.floor(abs / 100).toLocaleString("en-AU")}.${String(abs % 100).padStart(2, "0")}`;
}

/** Whole cents as a money box shows them, without the dollar sign: 187572 is "1,875.72". */
export const boxMoney = (c) => money(c).replace("$", "");

/** A yyyy-mm-dd date the way the lists show it: "2026-12-06" is "6 Dec 2026". */
export function shortDate(iso) {
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${Number(iso.slice(8, 10))} ${months[Number(iso.slice(5, 7)) - 1]} ${iso.slice(0, 4)}`;
}

// ---------------------------------------------------------------------------------------------------------------------
// The pretend Reckon
// ---------------------------------------------------------------------------------------------------------------------
/** What the pretend company file holds now: { bills, vendorCredits, vendors } (src/lib/reckon/mock/company.ts types). */
export async function reckonHolds() {
  const res = await fetch(`${RECKON}/__mock/company`);
  if (!res.ok) throw new Error(`the pretend Reckon did not say what it holds (HTTP ${res.status})`);
  return res.json();
}

/** Changes how the pretend Reckon behaves (see tools/mock-reckon.ts): { singleUserMode: true } and so on. */
export async function reckonBehaves(patch) {
  const res = await fetch(`${RECKON}/__mock/behaviour`, { method: "POST", body: JSON.stringify(patch) });
  if (!res.ok) throw new Error(`the pretend Reckon refused ${JSON.stringify(patch)}: HTTP ${res.status} ${await res.text()}`);
  return res.json();
}

// ---------------------------------------------------------------------------------------------------------------------
// The database
// ---------------------------------------------------------------------------------------------------------------------
/**
 * Rows from the app's database, read past the app with the service key through the stack's gateway (PostgREST), for
 * checking what the system holds rather than what the screen says: db("bills", "select=id,status&ref_no=eq.8841").
 */
export async function db(table, query = "") {
  const key = serviceKey();
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}${query ? `?${query}` : ""}`, { headers: { apikey: key, Authorization: `Bearer ${key}` } });
  if (!res.ok) throw new Error(`reading ${table} failed: HTTP ${res.status} ${await res.text()}`);
  return res.json();
}

// ---------------------------------------------------------------------------------------------------------------------
// The run: PASS / FAIL lines
// ---------------------------------------------------------------------------------------------------------------------
const firstLine = (e) => String(e instanceof Error ? e.message : e).split("\n").find((l) => l.trim())?.trim() ?? String(e);

export class Run {
  constructor(browser) {
    this.browser = browser;
    this.passed = 0;
    this.failed = 0;
    this.failures = [];
    this.scenario = "--";
    this.shotNo = 0;
    /** What one scenario leaves for the next: bill ids, names. */
    this.state = {};
    /** The admin's page, signed in (main.mjs opens it). */
    this.page = null;
  }

  line(ok, what, why = "") {
    if (ok) this.passed += 1;
    else {
      this.failed += 1;
      this.failures.push(`${this.scenario}  ${what}${why ? `: ${why}` : ""}`);
    }
    console.log(`${ok ? "PASS" : "FAIL"}  ${this.scenario.padEnd(3)} ${what}${!ok && why ? `: ${why}` : ""}`);
    return ok;
  }

  /** A check on a value already in hand. */
  check(ok, what, why = "") {
    return this.line(Boolean(ok), what, ok ? "" : why || "it was not so");
  }

  /** Two values that must be the same (compared as JSON). */
  equal(actual, expected, what) {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    return this.line(a === e, what, a === e ? "" : `expected ${e}, got ${a}`);
  }

  /** Waits for a locator to be visible. PASS when it shows within `timeout`, FAIL (with what was looked for) if not. */
  async see(locator, what, { timeout = WAIT_MS } = {}) {
    try {
      await locator.first().waitFor({ state: "visible", timeout });
      return this.line(true, what);
    } catch (e) {
      return this.line(false, what, `not seen within ${Math.round(timeout / 1000)} s (${firstLine(e)})`);
    }
  }

  /** Waits for a locator to be gone (hidden or detached). */
  async gone(locator, what, { timeout = WAIT_MS } = {}) {
    try {
      await locator.first().waitFor({ state: "hidden", timeout });
      return this.line(true, what);
    } catch (e) {
      return this.line(false, what, `still there after ${Math.round(timeout / 1000)} s (${firstLine(e)})`);
    }
  }

  /** Runs `fn`; PASS when it finishes, FAIL with its error when it throws. Returns what it returned (or undefined). */
  async step(what, fn) {
    try {
      const value = await fn();
      this.line(true, what);
      return value;
    } catch (e) {
      this.line(false, what, firstLine(e));
      return undefined;
    }
  }

  /** Like step, but a failure stops the scenario: for steps that everything after them depends on. */
  async must(what, fn) {
    try {
      const value = await fn();
      this.line(true, what);
      return value;
    } catch (e) {
      this.line(false, what, firstLine(e));
      throw new Stop(`cannot go on without: ${what}`);
    }
  }

  /** Polls `fn` until it returns something truthy (returned), or throws after `timeout` with `what` in the message. */
  async until(fn, what, { timeout = WAIT_MS, every = 250 } = {}) {
    const end = Date.now() + timeout;
    let last;
    for (;;) {
      try {
        last = await fn();
        if (last) return last;
      } catch (e) {
        last = e;
      }
      if (Date.now() > end) throw new Error(`${what}: still not so after ${Math.round(timeout / 1000)} s${last instanceof Error ? ` (${firstLine(last)})` : ""}`);
      await new Promise((r) => setTimeout(r, every));
    }
  }

  /** A screenshot of what the person sees now, in <E2E_OUT>/shots, named by scenario and order. */
  async shot(page, name, { fullPage = false } = {}) {
    this.shotNo += 1;
    const file = join(SHOTS, `${this.scenario}-${String(this.shotNo).padStart(2, "0")}-${name}.png`);
    await page.screenshot({ path: file, fullPage }).catch(() => {});
    return file;
  }
}

/** Thrown by t.must: the scenario stops here (main.mjs has already printed the FAIL). */
export class Stop extends Error {}

// ---------------------------------------------------------------------------------------------------------------------
// The browser
// ---------------------------------------------------------------------------------------------------------------------
/**
 * A browser window as an office computer in Melbourne has it. The locale and time zone are Australian; note that
 * Chromium draws a date box in the order of its own interface language whatever the page's locale (main.mjs starts it
 * in Australian English), and an office computer may not be set that way, which is why the app writes each date out
 * under its box.
 */
export async function newWindow(browser, options = {}) {
  const context = await browser.newContext({ viewport: VIEWPORT, locale: "en-AU", timezoneId: "Australia/Melbourne", ...options });
  const page = await context.newPage();
  // The HTML the server sent for the last full page load, kept so that a hydration error (React #418 and friends: the
  // browser drew something different from the server) can be looked into: both copies are saved under OUT.
  let served = null;
  page.on("response", (res) => {
    if (res.request().resourceType() !== "document" || res.request().frame() !== page.mainFrame()) return;
    served = { url: res.url(), html: res.text().catch(() => "") };
  });
  page.on("pageerror", async (e) => {
    const at = pageErrors.push(`${firstLine(e)} (at ${page.url()})`) - 1;
    console.log(`        (the page threw: ${firstLine(e)} at ${page.url()})`);
    if (!/Minified React error #4(18|19|20|21|22|23|25)\b/.test(String(e?.message)) || !served) return;
    const stem = join(OUT, `hydration-${Date.now()}`);
    try {
      writeFileSync(`${stem}-server.html`, await served.html);
      writeFileSync(`${stem}-browser.html`, await page.content());
      pageErrors[at] += ` [the server's HTML and the browser's are in ${stem}-*.html]`;
      console.log(`        (the server's HTML and the browser's are in ${stem}-*.html)`);
    } catch { /* the page went away first */ }
  });
  return page;
}

/** Errors thrown in any page of the run, in order: main.mjs fails a scenario during which one was thrown. */
export const pageErrors = [];

/** Signs in through the sign-in screen with the emailed code (always 000000 on the local stack). */
export async function signIn(page, email) {
  await page.goto(`${APP}/`);
  await page.waitForURL(/\/login/);
  await page.getByLabel("Work email").fill(email);
  await page.getByRole("button", { name: "Email me a sign-in code" }).click();
  await page.getByLabel("Sign-in code").fill("000000");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: WAIT_MS });
}

/** A toast (the short message in the corner) with these words. (Also matches a strip at the top with them.) */
export const toast = (page, text) => page.getByRole("status").or(page.getByRole("alert")).filter({ hasText: text });
/**
 * The message in the corner (components/ui/Toast) and nothing else: with `text`, only one whose words are exactly
 * those (a string) or match them (a pattern). Unlike toast(), never a strip at the top of the page.
 */
export function cornerMessage(page, text) {
  // Toast.tsx: a fixed column of cards in the corner, each with its words in the first line of its text block
  const all = page.locator('div.fixed > [role="status"].card, div.fixed > [role="alert"].card');
  if (text === undefined) return all;
  const words = typeof text === "string" ? new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) : text;
  return all.filter({ has: page.locator("div.text-sm > div:first-child", { hasText: words }) });
}

/**
 * Does one thing many times over, each time the moment a screen has loaded, and counts the times its result never
 * showed: for a move (a tab pressed, a search sent) that used to be lost now and then, with the old screen left up
 * for good. Each round: `open(i)` loads the starting screen, `act(i)` does the thing straight away, then up to
 * `timeout` ms is allowed for `arrived(i)` (a locator) to show. Returns { lost, rounds, slowest, details, shot }:
 * details says, for each lost round, the address and whether the tab strip was still waiting (aria-busy), and the
 * first lost round is photographed. `slowest` runs from just before act(i) to arrived(i) showing, so it includes
 * Playwright's own click or tap, which can take most of a second by itself: for a Settings tab the click() call
 * returned after about 0.9 s while the page showed the new tab 20 to 30 ms after the press. It says how long a round
 * took here, not how quick the app is.
 */
export async function repeatedMoves(t, page, { name, rounds, open, act, arrived, timeout = 10_000 }) {
  let lost = 0;
  let shot = null;
  const took = [];
  const details = [];
  for (let i = 0; i < rounds; i++) {
    await open(i);
    const started = Date.now();
    await act(i);
    const ok = await arrived(i).first().waitFor({ timeout }).then(() => true, () => false);
    if (ok) {
      took.push(Date.now() - started);
      continue;
    }
    lost++;
    const busy = await page.locator("nav.tabs[aria-busy=true]").count().catch(() => -1);
    details.push(`round ${i + 1} at ${page.url().replace(APP, "")}${busy > 0 ? ", tab strip still waiting" : ""}`);
    if (!shot) shot = await t.shot(page, `${name}-lost`);
  }
  took.sort((a, b) => a - b);
  return { lost, rounds, slowest: took.at(-1) ?? null, details: details.join("; ") + (shot ? ` (picture: ${shot})` : ""), shot };
}

/** The inbox on one tab: check, send, problems, done, discarded. */
export async function openInbox(page, tab = "check") {
  await page.goto(`${APP}/?tab=${tab}`);
  await page.getByRole("link", { name: /^To check/ }).first().waitFor({ timeout: WAIT_MS });
}

/** Adds sample documents the way most people do: the Add invoices button, then the file picker. */
export async function addFiles(page, names) {
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser", { timeout: WAIT_MS }),
    page.getByRole("button", { name: /^Add invoices$/i }).first().click(),
  ]);
  await chooser.setFiles(names.map(fixturePdf));
}

/**
 * Starts dragging sample documents over the page, as from a desktop folder; returns the drag, for dropFiles.
 * (Playwright cannot drag a file in from outside the browser, so the drag events are made in the page with real File
 * objects, which is what the browser itself hands the page.)
 */
export async function dragFilesOver(page, names) {
  const files = names.map((n) => ({ name: n.endsWith(".pdf") ? n : `${n}.pdf`, b64: readFileSync(fixturePdf(n)).toString("base64") }));
  const drag = await page.evaluateHandle((list) => {
    const dt = new DataTransfer();
    for (const f of list) {
      const bin = atob(f.b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      dt.items.add(new File([bytes], f.name, { type: "application/pdf" }));
    }
    return dt;
  }, files);
  await page.dispatchEvent("main", "dragenter", { dataTransfer: drag });
  await page.dispatchEvent("main", "dragover", { dataTransfer: drag });
  return drag;
}

/** Lets go of a drag started by dragFilesOver. */
export async function dropFiles(page, drag) {
  await page.dispatchEvent("main", "drop", { dataTransfer: drag });
}

/** The row for a file in the inbox's "Files you added" list (this tab's uploads). */
export const uploadRow = (page, fileName) =>
  page.getByRole("region", { name: /^(Files you added|Adding your files)$/ }).getByRole("listitem").filter({ hasText: fileName });

/** The row for a bill in the inbox's list, found by its Ref No. */
export const billRow = (page, ref) => page.getByRole("row").filter({ hasText: ref });

/** Opens a bill from the current inbox list by its Ref No. and waits for its screen. */
export async function openBill(page, ref) {
  await billRow(page, ref).first().click();
  await page.waitForURL(/\/bills\//, { timeout: WAIT_MS });
  await page.getByRole("heading", { level: 1 }).filter({ hasText: ref }).waitFor({ timeout: WAIT_MS });
}

/** What is in a box on screen, found by its label ("Ref No.", "Line 1: account"): the text a person reads in it. */
export const boxValue = (page, label) => page.getByLabel(label, { exact: true }).first().inputValue();

/** True when a canvas has a fair amount of drawing on it (the page of a PDF, not a blank rectangle). */
export async function inked(canvas) {
  return canvas.evaluate((c) => {
    if (!(c instanceof HTMLCanvasElement) || c.width === 0 || c.height === 0) return false;
    const data = c.getContext("2d")?.getImageData(0, 0, c.width, c.height).data;
    if (!data) return false;
    let dark = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i] < 128 && data[i + 3] > 0) dark += 1;
    return dark > 500;
  });
}

/** The page of the original document drawn on the review screen. */
export const originalPage = (page, n = 1) => page.locator(`canvas[aria-label="Page ${n} of the original document"]`);

/** True when two boxes sit side by side (one to the right of the other, overlapping top to bottom). */
export function sideBySide(a, b) {
  if (!a || !b) return false;
  const apart = a.x + a.width <= b.x + 1 || b.x + b.width <= a.x + 1;
  const overlap = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return apart && overlap > 100;
}

/** The staff row for an email address. */
export async function staffId(email) {
  const rows = await db("staff", `select=id&email=eq.${encodeURIComponent(email)}`);
  return rows[0]?.id ?? null;
}

/** The ListID of an account copied from Reckon, by its full name ("Cost of Goods Sold:Packaging"). */
export async function accountId(fullName) {
  const rows = await db("reckon_accounts", `select=list_id&full_name=eq.${encodeURIComponent(fullName)}`);
  if (!rows[0]) throw new Error(`no account called ${fullName} was copied from Reckon`);
  return rows[0].list_id;
}

/** A bill and its lines as the database holds them. */
export async function billInDb(id) {
  const [bill] = await db("bills", `select=*&id=eq.${id}`);
  const lines = await db("bill_lines", `select=*&bill_id=eq.${id}&order=position`);
  return bill ? { ...bill, lines } : null;
}

/** Codes line `n` of the open bill: the account (found by typing `typed`, picked by `accountLabel`) and the tax code. */
export async function codeLine(page, n, typed, accountLabel, taxCode) {
  await choose(page, page.getByRole("combobox", { name: `Line ${n}: account` }), typed, accountLabel);
  if (taxCode) await choose(page, page.getByRole("combobox", { name: `Line ${n}: tax code` }), taxCode, taxCode);
}

/** The lines of the open bill (each is a list item named "Line 1", "Line 2" ...). */
export const billLines = (page) => page.getByRole("listitem", { name: /^Line \d+$/ });

/** The id of the element that has the keyboard focus. */
export const focusedId = (page) => page.evaluate(() => document.activeElement?.id ?? "");

/** The id of the bill whose screen is open. */
export const billIdOf = (page) => new URL(page.url()).pathname.split("/").pop();

/** Chooses an entry in one of the app's search boxes (SearchSelect): types, then picks the option with that label. */
export async function choose(page, combobox, typed, optionText = typed) {
  await combobox.click();
  await combobox.fill(typed);
  const option = page.getByRole("option").filter({ hasText: optionText }).first();
  await option.waitFor({ timeout: WAIT_MS });
  await option.click();
}

// ---------------------------------------------------------------------------------------------------------------------
// Shared by the scenarios about things going wrong (B1 to B12): each adds bills of its own and sends them
// ---------------------------------------------------------------------------------------------------------------------
/** Adds sample documents from To check and waits until each one is read ("Ready to check"). */
export async function addAndRead(t, page, names) {
  await openInbox(page, "check");
  await t.must(`${names.join(", ")} ${names.length === 1 ? "is" : "are"} added`, () => addFiles(page, names));
  for (const name of names) await t.see(uploadRow(page, `${name}.pdf`).getByText("Ready to check", { exact: true }), `${name}.pdf is read: Ready to check`);
}

/** Opens a bill by its Ref No. from To check and approves it as it stands, staying on it. Returns the bill's id. */
export async function approveAsItIs(t, page, ref) {
  await openInbox(page, "check");
  await t.must(`${ref} opens from To check`, () => openBill(page, ref));
  const billId = billIdOf(page);
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  await t.see(toast(page, /^Approved\./), `${ref} is approved as it arrived`);
  await t.until(async () => (await billInDb(billId))?.status === "approved", `${ref} approved in the database`);
  return billId;
}

/** On Ready to send: ticks exactly these bills (by Ref No.), presses Send and confirms. */
export async function sendOnly(page, refs) {
  await openInbox(page, "send");
  const boxes = page.getByRole("checkbox", { name: /^Send / });
  await boxes.first().waitFor({ timeout: WAIT_MS });
  for (const box of await boxes.all()) {
    const name = (await box.getAttribute("aria-label")) ?? "";
    const wanted = refs.some((r) => name.endsWith(`Ref No. ${r}`));
    if ((await box.isChecked()) !== wanted) await box.setChecked(wanted);
  }
  const label = `Send ${refs.length} to Reckon`;
  await page.getByRole("button", { name: label, exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: label, exact: true }).click();
}

/** Every Bill and Bill Credit the pretend company file holds with this Ref No. */
export async function heldInReckon(ref) {
  const held = await reckonHolds();
  return [...held.bills, ...held.vendorCredits].filter((x) => (x.refNumber ?? "").trim() === ref);
}

/**
 * Checks that the company file holds this bill exactly once, as the database has it: supplier, Ref No., dates, each
 * line's account, amount, tax code and GST, and the totals to the cent (as A6 does for the everyday sends).
 */
export async function checkHeldOnce(t, billId, what) {
  const bill = await billInDb(billId);
  const same = (await heldInReckon(bill.ref_number)).filter((x) => x.vendor.listId === bill.supplier_list_id);
  if (!t.check(same.length === 1, `${what}: Reckon holds it exactly once`, `found ${same.length}`)) return null;
  const txn = same[0];
  t.equal(
    [txn.type, txn.txnId, txn.txnDate, txn.dueDate ?? null],
    [bill.doc_type === "credit" ? "VendorCredit" : "Bill", bill.reckon_txn_id, bill.invoice_date, bill.doc_type === "credit" ? null : bill.due_date],
    `${what}: as a ${bill.doc_type === "credit" ? "Bill Credit" : "Bill"}, the transaction the app recorded, dated ${bill.invoice_date}`,
  );
  t.equal(txn.lines.map((l) => [l.account?.listId ?? null, l.net, l.taxCode, l.tax]), bill.lines.map((l) => [l.account_list_id, Number(l.amount_ex_cents), l.tax_code, Number(l.gst_cents)]),
    `${what}: each line's account, amount, tax code and GST`);
  t.equal([txn.subtotal, txn.taxTotal, txn.total], [Number(bill.subtotal_cents), Number(bill.gst_cents), Number(bill.total_cents)], `${what}: subtotal, GST and total to the cent (${money(Number(bill.total_cents))})`);
  return txn;
}

/** The bill's status in the database, by its Ref No. (the newest one with it). */
export async function billByRef(ref) {
  const [row] = await db("bills", `select=id,status,post_error,version,approved_version&ref_number=eq.${encodeURIComponent(ref)}&order=created_at.desc&limit=1`);
  return row ?? null;
}

/** Calls the app's own API as the browser page does (with its sign-in cookie): { status, body }. */
export async function apiAs(page, method, path, body) {
  return page.evaluate(async ({ method, path, body }) => {
    const res = await fetch(path, { method, headers: body === undefined ? {} : { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    let parsed = null;
    try {
      parsed = await res.json();
    } catch { /* not JSON */ }
    return { status: res.status, body: parsed };
  }, { method, path, body });
}

/**
 * A change made in Reckon's own screens, behind the app's back (tools/mock-reckon.ts editCompany):
 * { setActive: { list: "vendors", name: "Bass Coast Energy", active: false } } or { typeBill: { ... } }.
 */
export async function reckonEdits(change) {
  const res = await fetch(`${RECKON}/__mock/company`, { method: "POST", body: JSON.stringify(change) });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`the pretend Reckon refused the change ${JSON.stringify(change)}: HTTP ${res.status} ${body?.error ?? ""}`);
  return body;
}

/** A numbered step on Settings > Reckon connection, by its title ("Copy lists from Reckon"). */
export const stepCard = (page, name) => page.getByRole("region", { name: new RegExp(`Step \\d: ${name}`) });

/** Settings > Reckon connection > Copy lists again, waiting until it says the lists were copied. */
export async function copyListsAgain(t, page) {
  await page.goto(`${APP}/settings`);
  const button = stepCard(page, "Copy lists from Reckon").getByRole("button", { name: "Copy lists again", exact: true });
  await t.must("Copy lists again is pressed in Settings", async () => {
    await button.waitFor({ timeout: WAIT_MS });
    await button.click();
  });
  await t.see(page.getByRole("status").filter({ hasText: "Lists copied" }), "Settings says the lists were copied");
}

/** On Sending and problems: Send again for one bill (by the supplier's name), and confirms it. */
export async function sendAgain(page, supplier) {
  await openInbox(page, "problems");
  await page.getByRole("button", { name: `Send ${supplier} again`, exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("heading", { name: "Send this bill to Reckon again?" }).waitFor({ timeout: WAIT_MS });
  await dialog.getByRole("button", { name: "Send again", exact: true }).click();
}

/** The bill as the app's own API returns it to a signed-in page: { bill, issues, ... }. */
export async function billAnswer(page, billId) {
  const res = await apiAs(page, "GET", `/api/bills/${billId}`);
  if (res.status !== 200) throw new Error(`the bill did not open through the app: HTTP ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

/**
 * What a person on a small screen would trip over: anything wider than the screen (the page scrolls sideways, or a
 * box runs off the edge), and any button, link or box that sits under something else, such as a bar fixed to the
 * bottom of the screen, when it is scrolled into view. Returns a list of sentences; empty when there is nothing.
 */
export async function layoutProblems(page) {
  return page.evaluate(async () => {
    const out = [];
    const width = window.innerWidth;
    const describe = (el) => {
      const label = el.getAttribute("aria-label") || el.textContent?.trim().replace(/\s+/g, " ").slice(0, 40) || el.getAttribute("placeholder") || "";
      return `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}${label ? ` "${label}"` : ""}`;
    };
    if (document.documentElement.scrollWidth > width + 1) out.push(`the page is ${document.documentElement.scrollWidth}px wide on a ${width}px screen`);
    const scrollsSideways = (el) => {
      for (let p = el.parentElement; p; p = p.parentElement) {
        const o = getComputedStyle(p).overflowX;
        if ((o === "auto" || o === "scroll" || o === "hidden" || o === "clip") && p.scrollWidth > p.clientWidth) return true;
      }
      return false;
    };
    const shown = (el) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 4 && r.height > 4 && s.visibility !== "hidden" && Number(s.opacity) > 0.05 && !el.closest("[aria-hidden='true'], .sr-only");
    };
    const all = Array.from(document.querySelectorAll("main *, header *, nav *, footer *, [role=group] *"));
    for (const el of all) {
      if (!shown(el)) continue;
      const r = el.getBoundingClientRect();
      if ((r.right > width + 1 || r.left < -1) && !scrollsSideways(el)) {
        out.push(`${describe(el)} runs off the ${r.left < -1 ? "left" : "right"} edge (${Math.round(r.left)} to ${Math.round(r.right)} of ${width})`);
        if (out.length > 12) break;
      }
    }
    const controls = Array.from(document.querySelectorAll("main button, main a[href], main input:not([type=hidden]):not([type=file]), main select, main textarea")).filter(shown);
    for (const el of controls) {
      el.scrollIntoView({ block: "center", inline: "nearest" });
      await new Promise((r) => requestAnimationFrame(() => r(null)));
      // the screen may have moved on meanwhile (a list refreshed after a send): a control no longer there is not covered
      if (!el.isConnected || !shown(el)) continue;
      const r = el.getBoundingClientRect();
      const x = Math.min(Math.max(r.left + r.width / 2, 1), width - 1);
      const y = Math.min(Math.max(r.top + Math.min(r.height / 2, 12), 1), window.innerHeight - 1);
      const hit = document.elementFromPoint(x, y);
      if (!hit || el === hit || el.contains(hit) || hit.contains(el)) continue;
      const label = hit.closest("label");
      if (label && (label.contains(el) || label.htmlFor === el.id)) continue;
      out.push(`${describe(el)} is under ${describe(hit)}`);
      if (out.length > 24) break;
    }
    window.scrollTo(0, 0);
    return out;
  });
}

/**
 * Text that is hard to read against what is behind it (WCAG contrast below 4.5:1, or 3:1 for large text), for the
 * look the page is in. Disabled controls are left out, as WCAG does. Returns up to `max` sentences.
 */
export async function contrastProblems(page, max = 12) {
  return page.evaluate((max) => {
    const parse = (c) => {
      const m = c.match(/rgba?\(([^)]+)\)/);
      if (!m) return null;
      const [r, g, b, a = "1"] = m[1].split(/[ ,/]+/).filter(Boolean);
      return [Number(r), Number(g), Number(b), Number(a)];
    };
    const lum = ([r, g, b]) => {
      const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const over = (top, bottom) => [0, 1, 2].map((i) => top[i] * top[3] + bottom[i] * (1 - top[3])).concat(1);
    const behind = (el) => {
      const layers = [];
      for (let p = el; p; p = p.parentElement) {
        const s = getComputedStyle(p);
        if (s.backgroundImage && s.backgroundImage !== "none" && !s.backgroundImage.startsWith("linear-gradient(90deg")) return null; // a picture or gradient: cannot tell
        const c = parse(s.backgroundColor);
        if (c && c[3] > 0) {
          layers.push(c);
          if (c[3] >= 1) break;
        }
      }
      let colour = [255, 255, 255, 1];
      const root = parse(getComputedStyle(document.body).backgroundColor);
      if (root && root[3] >= 1) colour = root;
      for (const l of layers.reverse()) colour = over(l, colour);
      return colour;
    };
    const out = [];
    const seen = new Set();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n && out.length < max; n = walker.nextNode()) {
      const text = n.textContent.trim();
      const el = n.parentElement;
      if (!text || !el || seen.has(el)) continue;
      seen.add(el);
      if (el.closest("[disabled], [aria-disabled='true'], .sr-only, script, style, noscript")) continue;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      if (r.width < 2 || r.height < 2 || s.visibility === "hidden" || Number(s.opacity) < 0.5) continue;
      const fg = parse(s.color);
      const bg = behind(el);
      if (!fg || !bg) continue;
      const fgOn = over(fg, bg);
      const [a, b] = [lum(fgOn), lum(bg)].sort((x, y) => y - x);
      const ratio = (a + 0.05) / (b + 0.05);
      const size = parseFloat(s.fontSize);
      const large = size >= 24 || (size >= 18.66 && Number(s.fontWeight) >= 700);
      const need = large ? 3 : 4.5;
      if (ratio < need) out.push(`"${text.slice(0, 50)}" is ${ratio.toFixed(2)}:1 (needs ${need}:1), ${s.color} on rgb(${bg.slice(0, 3).map(Math.round).join(", ")})`);
    }
    return out;
  }, max);
}

/** Installed in each page by holdHousekeeping: a call to the housekeeping fails while the window's flag is set. */
function housekeepingHold() {
  if (window.__e2eHold) return;
  window.__e2eHold = true;
  const realFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    let held = false;
    try { held = window.localStorage.getItem("e2e-hold-housekeeping") === "1"; } catch { /* no storage: not held */ }
    if (held && url.includes("/api/reckon/tick")) return Promise.reject(new TypeError("Failed to fetch"));
    return realFetch(input, init);
  };
}

/**
 * Stops the page's own housekeeping (POST /api/reckon/tick, which the screen calls every few seconds while a bill is
 * with Reckon) from settling a bill by itself, so that a scenario can show what a person sees and does in the
 * meantime. Done inside the page rather than with context.route(): routing sends every request of the window through
 * Playwright, which slows the page enough to bring out a rare hydration error (React #418, see tools/dev-stack/README)
 * that has nothing to do with what these scenarios test. `page` must be on the app. Lasts until letHousekeepingRun().
 */
export async function holdHousekeeping(page) {
  await page.context().addInitScript(housekeepingHold);
  await page.evaluate(housekeepingHold);
  await page.evaluate(() => window.localStorage.setItem("e2e-hold-housekeeping", "1"));
}

/** Lets the page's housekeeping run again (see holdHousekeeping). */
export async function letHousekeepingRun(page) {
  await page.evaluate(() => window.localStorage.removeItem("e2e-hold-housekeeping")).catch(() => {});
}
