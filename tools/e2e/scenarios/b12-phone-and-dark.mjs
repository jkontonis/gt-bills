/**
 * B12. A phone, and the dark look.
 *   on a phone (390 x 844)   sign in, photograph an invoice with Add invoices, check and approve the bill, and send it.
 *                            On every screen on the way nothing runs off the side and nothing a person has to press or
 *                            read sits under the bar at the bottom of the screen. (In the light look, so both looks
 *                            are seen: the run is otherwise in the dark look, which is the app's own.)
 *   the dark look            a short pass at desktop width over the inbox, a bill, Settings and Suppliers: text must be
 *                            readable against what is behind it.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  ADMIN, APP, OUT, VIEWPORT, WAIT_MS, billInDb, checkHeldOnce, contrastProblems, layoutProblems, newWindow, openBill, openInbox, reading,
  sendOnly, signIn, toast, uploadRow,
} from "../lib.mjs";

export const id = "B12";
export const title = "On a phone: sign in, photograph an invoice, check, approve and send it; then the dark look at desktop width";

const REF = "INV-20690";
const PHONE = { width: 390, height: 844 };

/** A photo of the Ironbark invoice INV-20690 lying on a desk, as a phone takes it (a JPEG named after the sample). */
async function photographInvoice(browser) {
  const doc = reading("ironbark-20690").invoices[0];
  const page = await browser.newPage({ viewport: { width: 900, height: 1200 }, deviceScaleFactor: 1 });
  const money = (n) => n.toLocaleString("en-AU", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const rows = doc.lines.map((l) => `<tr><td>${l.description}</td><td>${l.quantity} ${l.unit}</td><td>${money(l.unit_price)}</td><td>${money(l.amount)}</td></tr>`).join("");
  await page.setContent(`<!doctype html><html><body style="margin:0;background:radial-gradient(circle at 30% 20%,#8a6a4a,#4e3826);height:1200px;font-family:Georgia,serif">
    <div style="position:absolute;left:90px;top:80px;width:700px;padding:48px;background:#fbfaf6;box-shadow:0 18px 40px rgba(0,0,0,.45);transform:rotate(-2.2deg);color:#222">
      <div style="font-size:30px;font-weight:bold">${doc.supplier_name}</div>
      <div style="font-size:15px;margin-top:4px">ABN ${doc.supplier_abn} · 14 Mill Road, Dandenong South VIC 3175</div>
      <div style="font-size:26px;margin:28px 0 8px;letter-spacing:2px">TAX INVOICE</div>
      <table style="font-size:16px;margin-bottom:20px"><tr><td style="width:150px">Invoice no.</td><td>${doc.invoice_number}</td></tr>
        <tr><td>Date</td><td>${doc.invoice_date_printed}</td></tr><tr><td>Due</td><td>${doc.due_date_printed}</td></tr>
        <tr><td>Your order</td><td>${doc.po_number}</td></tr><tr><td>Bill to</td><td>${doc.bill_to_name}</td></tr></table>
      <table style="width:100%;font-size:16px;border-collapse:collapse" cellpadding="6"><tr style="border-bottom:2px solid #444;text-align:left"><th>Description</th><th>Qty</th><th>Unit</th><th>Amount</th></tr>${rows}</table>
      <table style="margin-left:auto;margin-top:24px;font-size:17px" cellpadding="4"><tr><td>Subtotal</td><td style="text-align:right">${money(doc.subtotal_ex_gst)}</td></tr>
        <tr><td>GST</td><td style="text-align:right">${money(doc.gst_total)}</td></tr><tr style="font-weight:bold"><td>Total</td><td style="text-align:right">$${money(doc.total_inc_gst)}</td></tr></table>
    </div></body></html>`);
  const dir = join(OUT, "photos");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "ironbark-20690.jpg");
  await page.screenshot({ path, type: "jpeg", quality: 82 });
  await page.close();
  return path;
}

async function phoneWindow(browser) {
  const context = await browser.newContext({ viewport: PHONE, deviceScaleFactor: 3, isMobile: true, hasTouch: true, locale: "en-AU", timezoneId: "Australia/Melbourne" });
  await context.addInitScript(() => { try { localStorage.setItem("gt-theme", "light"); } catch { /* no storage */ } });
  return context.newPage();
}

async function fits(t, page, where) {
  const problems = await layoutProblems(page);
  t.check(problems.length === 0, `${where}: nothing runs off the side or sits under a bar`, problems.slice(0, 6).join("; "));
}

export async function run(t) {
  const photo = await photographInvoice(t.browser);
  const phone = await phoneWindow(t.browser);
  try {
    // --- sign in ---------------------------------------------------------------------------------------------------
    await phone.goto(`${APP}/login`);
    await phone.getByLabel("Work email").waitFor();
    await fits(t, phone, "the sign-in page");
    await t.shot(phone, "phone-sign-in");
    await t.must("signs in on the phone", () => signIn(phone, ADMIN));
    t.equal(await phone.evaluate(() => document.documentElement.dataset.theme ?? "dark"), "light", "(in the light look)");
    await openInbox(phone, "check");
    await t.see(phone.getByRole("navigation", { name: "Main" }).getByRole("link", { name: /Inbox/ }), "the menu is the bar at the bottom of the screen");
    await fits(t, phone, "the inbox");
    await t.shot(phone, "phone-inbox");

    // --- photograph an invoice ---------------------------------------------------------------------------------------
    const [chooser] = await Promise.all([
      phone.waitForEvent("filechooser", { timeout: WAIT_MS }),
      phone.getByRole("button", { name: /^Add invoices$/i }).first().tap(),
    ]);
    t.check(/image/.test((await chooser.element().getAttribute("accept")) ?? ""), "Add invoices takes photos", await chooser.element().getAttribute("accept"));
    await chooser.setFiles(photo);
    await t.see(uploadRow(phone, "ironbark-20690.jpg").getByText("Ready to check", { exact: true }), "the photo is read: Ready to check", { timeout: 60_000 });
    await fits(t, phone, "the inbox with the photo added");
    await t.shot(phone, "phone-photo-read");

    // --- check and approve ---------------------------------------------------------------------------------------
    await uploadRow(phone, "ironbark-20690.jpg").getByRole("link", { name: /Check it/ }).tap();
    await phone.waitForURL(/\/bills\//, { timeout: WAIT_MS });
    await phone.getByRole("heading", { level: 1 }).filter({ hasText: REF }).waitFor({ timeout: WAIT_MS });
    const billId = new URL(phone.url()).pathname.split("/").pop();
    await fits(t, phone, "the bill");
    await t.shot(phone, "phone-bill");
    await phone.getByRole("button", { name: "Show document" }).tap();
    await t.see(phone.getByRole("img", { name: "The original document: ironbark-20690.jpg" }), "Show document shows the photo");
    await fits(t, phone, "the bill with the photo shown");
    await t.shot(phone, "phone-bill-photo");
    await phone.getByRole("button", { name: "Hide document" }).tap();
    const bar = phone.getByRole("group", { name: "Actions for this bill" });
    await bar.getByRole("button", { name: /^Approve/ }).first().waitFor();
    const approve = bar.getByRole("button", { name: "Approve", exact: true });
    await approve.tap();
    await t.see(toast(phone, /^Approved\./), "approved on the phone");
    await t.until(async () => (await billInDb(billId))?.status === "approved", `${REF} approved in the database`);

    // --- send ------------------------------------------------------------------------------------------------------
    await openInbox(phone, "send");
    await fits(t, phone, "Ready to send");
    await t.shot(phone, "phone-ready");
    await t.must(`${REF} is sent from the phone`, () => sendOnly(phone, [REF]));
    await t.see(toast(phone, "The bill is in Reckon"), "the bill is in Reckon", { timeout: 60_000 });
    await t.gone(phone.getByRole("link").filter({ hasText: `Ref No. ${REF}` }), "and it leaves Ready to send");
    await fits(t, phone, "the inbox after sending");
    await t.shot(phone, "phone-sent");
    await checkHeldOnce(t, billId, REF);
    await openInbox(phone, "done");
    await fits(t, phone, "In Reckon");
    // on a phone the lists are cards, each a link, rather than a table
    await phone.getByRole("link").filter({ hasText: `Ref No. ${REF}` }).first().tap();
    await phone.waitForURL(/\/bills\//, { timeout: WAIT_MS });
    await t.see(phone.getByRole("heading", { level: 1 }).filter({ hasText: REF }), `${REF} opens from In Reckon on the phone`);
    await fits(t, phone, "a bill in Reckon");
    await phone.goto(`${APP}/suppliers`);
    await phone.getByRole("heading", { level: 1 }).first().waitFor();
    await fits(t, phone, "Suppliers");
    await phone.goto(`${APP}/settings`);
    await phone.getByRole("region", { name: /Step \d: Connect to Reckon/ }).waitFor();
    await fits(t, phone, "Settings");
    await t.shot(phone, "phone-settings");
  } finally {
    await phone.context().close();
  }

  // --- the dark look, at desktop width ---------------------------------------------------------------------------------
  const desk = await newWindow(t.browser);
  try {
    await signIn(desk, ADMIN);
    t.equal(await desk.evaluate(() => document.documentElement.dataset.theme ?? "dark"), "dark", "(the dark look, the app's own)");
    t.equal(desk.viewportSize(), VIEWPORT, "(at desktop width)");
    const screens = [
      ["the inbox, To check", "/?tab=check", (p) => p.getByRole("link", { name: /^To check/ }).first()],
      ["the inbox, In Reckon", "/?tab=done", (p) => p.getByRole("link", { name: /^To check/ }).first()],
      ["Suppliers", "/suppliers", (p) => p.getByRole("heading", { level: 1 }).first()],
      ["Settings, Reckon connection", "/settings", (p) => p.getByRole("region", { name: /Step \d: Connect to Reckon/ })],
      ["Settings, Bills", "/settings?tab=bills", (p) => p.getByLabel("Minutes to wait before an unconfirmed send counts as failed")],
      ["Settings, Staff", "/settings?tab=staff", (p) => p.getByRole("form", { name: "Add a person" })],
    ];
    for (const [name, path, ready] of screens) {
      await desk.goto(`${APP}${path}`);
      await ready(desk).waitFor({ timeout: WAIT_MS });
      const hard = await contrastProblems(desk);
      t.check(hard.length === 0, `dark look, ${name}: the text is readable`, hard.slice(0, 5).join("; "));
      await t.shot(desk, `dark-${name.replace(/[^a-z]+/gi, "-").toLowerCase()}`);
    }
    await openInbox(desk, "done");
    await openBill(desk, REF);
    const hard = await contrastProblems(desk);
    t.check(hard.length === 0, "dark look, a bill in Reckon with its document: the text is readable", hard.slice(0, 5).join("; "));
    await t.shot(desk, "dark-bill");
  } finally {
    await desk.context().close();
  }
}
