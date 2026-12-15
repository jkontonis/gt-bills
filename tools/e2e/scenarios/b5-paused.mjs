/**
 * B5. After several errors in a row the app stops sending by itself (lib/reckon/session.ts: three rejections that say
 * something is wrong with the setup pause sending for 30 minutes), rather than keep trying until Reckon blocks the
 * company file. Here the company-file password the app holds is wrong (someone typed it wrong, or changed it in
 * Reckon). The inbox and Settings both say sending is paused; while it is, nothing is sent, not even when the server is
 * asked directly. An admin fixes the password and presses Resume sending, and the bill goes in once.
 *
 * The pretend Reckon blocks a company file by itself after a few errors too, as Reckon's firewall does. It is switched
 * off for this scenario, so that what is seen is the app's own pause, and switched back on (with its memory of errors
 * cleared) at the end.
 */
import {
  APP, addAndRead, apiAs, approveAsItIs, billByRef, checkHeldOnce, db, heldInReckon, openInbox, reckonBehaves, sendOnly, stepCard, toast,
} from "../lib.mjs";

export const id = "B5";
export const title = "Errors in a row pause sending: the inbox and Settings say so, nothing is sent, an admin resumes";

const REF = "8902";
const PAUSED = /^Sending to Reckon is paused until /;

async function setFilePassword(t, page, password, what) {
  await page.goto(`${APP}/settings`);
  const step = stepCard(page, "Company file");
  await t.must(what, async () => {
    await step.getByRole("button", { name: "Replace", exact: true }).click();
    await step.getByLabel("Password for that user", { exact: true }).fill(password);
    await step.getByRole("button", { name: "Save", exact: true }).click();
    await toast(page, "Company file details saved.").first().waitFor();
  });
}

const logCount = async () => (await db("reckon_log", "select=id")).length;

export async function run(t) {
  const page = t.page;
  await addAndRead(t, page, ["obrien-service"]);
  const billId = await approveAsItIs(t, page, REF);

  await reckonBehaves({ blockAfterErrors: 0 });
  try {
    await setFilePassword(t, page, "not-the-password", "an admin saves a wrong company-file password in Settings");

    // three sends in a row, each turned away by Reckon
    for (const n of [1, 2, 3]) {
      await t.must(`send ${n}: ${REF} is sent`, () => sendOnly(page, [REF]));
      await t.see(toast(page, "The bill was not sent"), `send ${n}: the bill was not sent`, { timeout: 60_000 });
      if (n === 1) {
        await t.shot(page, "first-error");
        t.equal((await billByRef(REF))?.status, "approved", "the bill stays approved, ready to send once the cause is fixed");
      }
    }
    t.equal((await heldInReckon(REF)).length, 0, "nothing went into Reckon");

    // the inbox says sending is paused, and there is no Send button
    await openInbox(page, "send");
    const strip = page.getByRole("alert").filter({ hasText: PAUSED });
    await t.see(strip, "Ready to send says sending to Reckon is paused until a time");
    await t.see(strip.getByText(/Reckon gave errors several times in a row, so the app has stopped sending for now rather than keep trying\./), "and why, in plain words");
    await t.see(strip.getByText(/The last thing Reckon said:/), "with what Reckon last said, for the admin");
    t.equal(await page.getByRole("button", { name: /^Send \d+ to Reckon$/ }).count(), 0, "there is no Send button while it is paused");
    await t.shot(page, "inbox-paused");

    // nothing is sent while paused, even when the server is asked directly
    const before = await logCount();
    const forced = await apiAs(page, "POST", "/api/reckon/post", { bill_ids: [billId] });
    t.equal([forced.status, forced.body?.code], [409, "paused"], "the server refuses to send while it is paused");
    t.check(/paused .*so nothing was sent/i.test(forced.body?.error ?? ""), "and says sending is paused, so nothing was sent", forced.body?.error);
    t.equal(await logCount(), before, "no call went to Reckon");
    t.equal((await billByRef(REF))?.status, "approved", "the bill is left as it was");

    // Settings says the same, with Resume sending
    await page.goto(`${APP}/settings`);
    const banner = page.getByRole("alert").filter({ hasText: PAUSED });
    await t.see(banner, "Settings says sending to Reckon is paused until a time");
    await t.see(banner.getByText(/Sort out the cause, then resume\. It starts again by itself when the pause runs out\./), "with what to do");
    await t.see(banner.getByRole("button", { name: "Resume sending" }), "and a Resume sending button");
    await t.shot(page, "settings-paused");

    // the admin fixes the password, then resumes
    await setFilePassword(t, page, "mock-file-password", "the admin saves the right password");
    await page.getByRole("button", { name: "Resume sending" }).click();
    await t.gone(page.getByRole("alert").filter({ hasText: PAUSED }), "after Resume sending, the paused banner goes");
    await openInbox(page, "send");
    t.equal(await page.getByRole("alert").filter({ hasText: PAUSED }).count(), 0, "and the inbox no longer says it is paused");

    await t.must(`${REF} is sent`, () => sendOnly(page, [REF]));
    await t.see(toast(page, "The bill is in Reckon"), "the bill goes in", { timeout: 60_000 });
    await checkHeldOnce(t, billId, REF);
  } finally {
    await reckonBehaves({ blocked: false, blockAfterErrors: 3 }).catch(() => {});
    // if the scenario stopped half way, leave the app able to send for the scenarios after this one
    const status = (await apiAs(page, "GET", "/api/reckon/status").catch(() => null))?.body;
    if (status && (status.paused_until || status.last_error)) {
      await apiAs(page, "PUT", "/api/reckon/connection", { file_path: status.file_path, file_username: status.file_username, file_password: "mock-file-password" }).catch(() => {});
      await apiAs(page, "POST", "/api/reckon/resume").catch(() => {});
    }
  }
}
