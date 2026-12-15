/**
 * G1. The pictures in README.md and docs/SETUP.md, taken from the app as it runs: light look, 1440 x 900 at twice the
 * pixels, believable bills, and no error on screen except on "Sending and problems", which is about one.
 *
 * Only run when asked for, straight after A1 on a fresh stack (it needs Reckon connected and nothing else in it):
 *
 *   E2E_GUIDE_SHOTS=1 bash tools/e2e/run.sh --only A1 G1
 *
 * With E2E_GUIDE_SHOTS=1 the pictures are written to docs/screenshots/ as well as the run's own shots folder; never
 * from a development build (E2E_NEXT_DEV=1), which draws its own badges on the page.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { constants, crc32, deflateSync, inflateSync } from "node:zlib";
import {
  ADMIN, APP, ROOT, SHOTS, accountId, addAndRead, apiAs, approveAsItIs, billRow, db, newWindow, openBill, openInbox, reading, reckonEdits, sendOnly,
  signIn, toast,
} from "../lib.mjs";

export const id = "G1";
export const title = "The pictures for the guide";
/** Not part of an ordinary run: it wants a stack with nothing but A1 in it. */
export const onRequest = true;

const PACKAGING = "Cost of Goods Sold:Packaging";
const ref = (name) => reading(name).invoices[0].invoice_number;

/** In Reckon, Ready to send, To check, and the one Reckon turns away. */
const SENT = ["ironbark-20660", "obrien-service", "mallee-linehaul"];
const READY = ["ironbark-20670", "ironbark-20674"];
const REFUSED = "ironbark-20611";
const TO_CHECK = ["mallee-31162", "obrien-8915", "ironbark-20690", "basscoast-dec", "ironbark-20672"];
/** Each supplier's usual account, as the office would have saved it on the supplier's screen by now (A5 and A8 do it by hand). */
const USUAL = [
  ["Ironbark Packaging Supplies", "Cost of Goods Sold:Packaging"],
  ["O'Brien's Refrigeration", "Repairs & Maintenance"],
  ["Mallee Transport & Logistics", "Freight:Inbound"],
  ["Bass Coast Energy", "Utilities:Electricity"],
];

/** Waits until nothing on the page is still moving or loading, so the picture is of the screen as it settles. */
async function settled(page) {
  await page.getByRole("status").filter({ hasText: "Loading…" }).waitFor({ state: "detached", timeout: 20_000 }).catch(() => {});
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== "running"), null, { timeout: 20_000 });
  await page.evaluate(() => document.fonts.ready);
}

/**
 * The same PNG with its picture data packed as tightly as zlib can: the same pixels and the same row filters, about
 * 40% smaller than the browser's quick packing, so the pictures in the repository are not needlessly large.
 */
function packedHarder(png) {
  const chunk = (type, data) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, "latin1");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
    return Buffer.concat([head, data, crc]);
  };
  const out = [png.subarray(0, 8)];
  const pixels = [];
  for (let at = 8; at < png.length; ) {
    const length = png.readUInt32BE(at);
    const type = png.toString("latin1", at + 4, at + 8);
    const data = png.subarray(at + 8, at + 8 + length);
    if (type === "IDAT") pixels.push(data);
    else {
      if (type === "IEND") out.push(chunk("IDAT", deflateSync(inflateSync(Buffer.concat(pixels)), { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY })));
      out.push(chunk(type, data));
    }
    at += 12 + length;
  }
  return Buffer.concat(out);
}

export async function run(t) {
  const page = t.page;
  const forTheGuide = process.env.E2E_GUIDE_SHOTS === "1" && process.env.E2E_NEXT_DEV !== "1";
  const into = join(ROOT, "docs", "screenshots");
  if (forTheGuide) mkdirSync(into, { recursive: true });
  mkdirSync(SHOTS, { recursive: true });

  // --- the suppliers' usual coding, then the bills ---------------------------------------------------------------
  await page.goto(`${APP}/suppliers`);
  for (const [name, account] of USUAL) {
    const [supplier] = await db("reckon_suppliers", `select=list_id&name=eq.${encodeURIComponent(name)}`);
    const saved = supplier
      ? await apiAs(page, "PUT", `/api/suppliers/${encodeURIComponent(supplier.list_id)}`, { line_mode: "summary", default_account_list_id: await accountId(account), default_tax_code: "NCG" })
      : { status: 0 };
    t.equal(saved.status, 200, `${name}'s usual account is ${account}`);
  }
  await addAndRead(t, page, [...SENT, ...READY, REFUSED]);
  for (const name of [...SENT, ...READY, REFUSED]) await approveAsItIs(t, page, ref(name));
  await t.must("three are sent", () => sendOnly(page, SENT.map(ref)));
  await t.see(toast(page, "All 3 bills are in Reckon"), "and go in", { timeout: 60_000 });
  await addAndRead(t, page, TO_CHECK);

  // --- the pictures, in the light look --------------------------------------------------------------------------
  const light = await newWindow(t.browser, { deviceScaleFactor: 2 });
  try {
    await light.context().addInitScript(() => { try { window.localStorage.setItem("gt-theme", "light"); } catch { /* the dark look, then */ } });
    await signIn(light, ADMIN);
    const picture = async (name, what) => {
      await settled(light);
      const file = join(SHOTS, `G1-${name}.png`);
      await light.screenshot({ path: file });
      if (forTheGuide) writeFileSync(join(into, `${name}.png`), packedHarder(readFileSync(file)));
      t.check(true, `picture: ${what}`);
    };

    // first the screens with nothing wrong on them: no bill has been turned away yet, so no screen points to one
    await openInbox(light, "check");
    await t.see(billRow(light, ref("mallee-31162")).first(), "To check lists the new bills");
    await picture("inbox-to-check", "the inbox, To check");

    await t.must(`${ref("mallee-31162")} opens`, () => openBill(light, ref("mallee-31162")));
    await t.see(light.getByRole("img", { name: /^The original document: mallee-31162/ }).or(light.locator("canvas")).first(), "with the original beside the form");
    await t.see(light.getByRole("region", { name: "Checks", exact: true }).getByText("Nothing to fix or confirm"), "and nothing to fix");
    await picture("review", "checking a bill against the original");

    await openInbox(light, "send");
    await t.see(light.getByRole("button", { name: `Send ${READY.length + 1} to Reckon`, exact: true }), "Ready to send, with its Send button");
    await t.gone(light.getByText(/was not sent|were not sent/), "and nothing on it about a bill not sent");
    await picture("ready-to-send", "Ready to send");

    await openInbox(light, "done");
    await t.see(billRow(light, ref("mallee-linehaul")).first(), "In Reckon lists the bills sent");
    await picture("in-reckon", "In Reckon");

    await light.goto(`${APP}/settings?tab=reckon`);
    await t.see(light.getByRole("region", { name: /Step \d: Copy/ }), "Settings, Reckon connection");
    await picture("settings-reckon", "Settings, Reckon connection");

    const [mallee] = await db("reckon_suppliers", "select=list_id&name=eq.Mallee%20Transport%20%26%20Logistics");
    await light.goto(`${APP}/suppliers/${encodeURIComponent(mallee.list_id)}`);
    await t.see(light.getByRole("heading", { name: /Mallee Transport/ }).first(), "a supplier's own screen");
    await picture("supplier", "a supplier's screen");

    // then the one Reckon turns away: the account it uses is switched off in Reckon behind the app's back
    await reckonEdits({ setActive: { list: "accounts", name: PACKAGING, active: false } });
    try {
      await t.must(`${ref(REFUSED)} is sent`, () => sendOnly(page, [ref(REFUSED)]));
      await t.see(toast(page, "The bill was not sent"), "Reckon turns it away", { timeout: 60_000 });

      await openInbox(light, "problems");
      await t.see(light.getByRole("row").filter({ hasText: ref(REFUSED) }).first(), "Sending and problems shows the bill Reckon turned away");
      await t.see(light.getByRole("button", { name: /^Send Ironbark Packaging Supplies again$/ }), "with Send again");
      await picture("sending-and-problems", "Sending and problems, with one bill Reckon turned away");
    } finally {
      await reckonEdits({ setActive: { list: "accounts", name: PACKAGING, active: true } }).catch(() => {});
    }
  } finally {
    await light.context().close();
  }
  if (forTheGuide) console.log(`        (the pictures are in ${into})`);
}
