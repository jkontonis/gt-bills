/**
 * B2. Reckon's answer is lost (docs/SETUP.md 10, "Not sure if it went in"):
 *   created, answer lost   Reckon makes the bill but the answer never arrives. The bill shows Checking with Reckon,
 *                          cannot be sent again (on screen, nor by asking the server directly), and Check with Reckon
 *                          again settles it as In Reckon, held once.
 *   never got there        the request never reaches Reckon. Checking finds nothing, so the bill keeps waiting (the
 *                          app never sends again on a guess); an admin who has looked in Reckon marks it as not sent;
 *                          it is then sendable again, and sending it creates it once.
 *
 * The page's own housekeeping (POST /api/reckon/tick, every few seconds while a bill is with Reckon) would settle the
 * first bill by itself within seconds, before the screen could be looked at. It is held back in this browser while the
 * checks are made, as if the person had opened the bill straight away: the outcome is the same, only sooner.
 */
import {
  addAndRead, apiAs, approveAsItIs, billByRef, billInDb, billRow, checkHeldOnce, heldInReckon, openBill, openInbox, reckonBehaves,
  holdHousekeeping, letHousekeepingRun, sendAgain, sendOnly, toast,
} from "../lib.mjs";

export const id = "B2";
export const title = "Reckon's answer is lost: Checking with Reckon, never sent twice, settled once";

const CREATED = "INV-20612";
const NEVER_ARRIVED = "INV-20640";
const IRONBARK = "Ironbark Packaging Supplies";

export async function run(t) {
  const page = t.page;
  await addAndRead(t, page, ["ironbark-20612", "ironbark-20640"]);
  const createdId = await approveAsItIs(t, page, CREATED);
  const lostId = await approveAsItIs(t, page, NEVER_ARRIVED);

  await holdHousekeeping(page);
  try {
    // --- created in Reckon, but the answer never arrives ---------------------------------------------------------
    await reckonBehaves({ dropNextAdd: "after" });
    await t.must(`${CREATED} is sent`, () => sendOnly(page, [CREATED]));
    await t.see(toast(page, "Reckon is still working on the bill"), "the send says Reckon is still working on it", { timeout: 60_000 });
    await t.see(toast(page, "No answer came back from Reckon, so we can't yet tell whether this went in."), "and that no answer came back, so it is being checked");
    await t.shot(page, "answer-lost");
    t.equal((await heldInReckon(CREATED)).length, 1, "(Reckon did create it)");
    t.equal((await billByRef(CREATED))?.status, "post_unknown", "the bill is Checking with Reckon");

    await openInbox(page, "problems");
    const row = billRow(page, CREATED);
    await t.see(row.getByText("Checking with Reckon", { exact: true }), "Sending and problems lists it as Checking with Reckon");
    await t.see(row.getByRole("button", { name: `Check with Reckon again about ${IRONBARK}` }), "with Check with Reckon again");
    t.equal(await row.getByRole("button", { name: `Send ${IRONBARK} again` }).count(), 0, "and no Send again");
    await t.shot(page, "problems-checking");
    await openInbox(page, "send");
    t.equal(await page.getByRole("checkbox", { name: new RegExp(`Ref No\\. ${CREATED}$`) }).count(), 0, "it is not among the bills ready to send");

    // asked for anyway, straight to the server: nothing goes to Reckon
    const forced = await apiAs(page, "POST", "/api/reckon/post", { bill_ids: [createdId] });
    t.equal([forced.status, forced.body?.results?.[0]?.status], [200, "post_unknown"], "the server will not send it either: it stays Checking with Reckon");
    t.check(/will not be sent again until that is settled/.test(forced.body?.results?.[0]?.message ?? ""), "and says it will not be sent again until that is settled", forced.body?.results?.[0]?.message);
    t.equal((await heldInReckon(CREATED)).length, 1, "Reckon still holds it once");

    // the bill's own page
    await openInbox(page, "problems");
    await t.must(`${CREATED} opens`, () => openBill(page, CREATED));
    const waiting = page.getByRole("status").or(page.getByRole("alert")).filter({ hasText: "Sent, and waiting for Reckon to confirm it" });
    await t.see(waiting, "the bill says it was sent and is waiting for Reckon to confirm it");
    await t.see(waiting.getByText(/Please do not enter it in Reckon by hand/), "and asks that it not be entered in Reckon by hand");
    t.equal(await page.getByRole("button", { name: /^Approve/ }).count(), 0, "it cannot be approved or changed while it is being checked");
    await t.shot(page, "bill-checking");
    await waiting.getByRole("button", { name: "Check with Reckon again" }).click();
    await t.see(toast(page, "Reckon has this bill, so it is now marked In Reckon. Nothing was sent again."), "Check with Reckon again finds it: In Reckon, nothing sent again", { timeout: 60_000 });
    await t.until(async () => (await billInDb(createdId))?.status === "posted", `${CREATED} In Reckon in the database`);
    await checkHeldOnce(t, createdId, CREATED);
    await t.shot(page, "bill-settled");

    // --- the request never reaches Reckon ------------------------------------------------------------------------
    await reckonBehaves({ dropNextAdd: "before" });
    await t.must(`${NEVER_ARRIVED} is sent`, () => sendOnly(page, [NEVER_ARRIVED]));
    await t.see(toast(page, "Reckon is still working on the bill"), "the send cannot tell either way, so the bill is being checked", { timeout: 60_000 });
    t.equal((await heldInReckon(NEVER_ARRIVED)).length, 0, "(Reckon never got it)");
    await openInbox(page, "problems");
    await t.must(`${NEVER_ARRIVED} opens`, () => openBill(page, NEVER_ARRIVED));
    const notice = page.getByRole("status").or(page.getByRole("alert")).filter({ hasText: "Sent, and waiting for Reckon to confirm it" });
    await notice.getByRole("button", { name: "Check with Reckon again" }).click();
    await t.see(toast(page, "Reckon does not show this bill yet. It may still be working on it, so the app keeps checking and will not send it twice."),
      "checking finds nothing yet, so the app keeps waiting rather than guess", { timeout: 60_000 });
    t.equal((await billInDb(lostId))?.status, "post_unknown", "the bill is still Checking with Reckon");

    // an admin has looked in Reckon: it is not there
    await notice.getByRole("button", { name: "Mark as not sent" }).click();
    const dialog = page.getByRole("dialog");
    await t.see(dialog.getByRole("heading", { name: "Mark this bill as not sent?" }), "Mark as not sent asks first");
    const confirm = dialog.getByRole("button", { name: "Mark as not sent", exact: true });
    t.check(await confirm.isDisabled(), "and its button stays off until the admin says they have looked in Reckon");
    await t.shot(page, "mark-not-sent");
    await dialog.getByRole("checkbox", { name: "I have looked in Reckon and this bill is not there" }).check();
    await confirm.click();
    await t.see(toast(page, /^Marked as not sent\./), "the bill is marked as not sent", { timeout: 60_000 });
    await t.until(async () => (await billInDb(lostId))?.status === "post_failed", `${NEVER_ARRIVED} Not sent in the database`);
    const failed = page.getByRole("status").or(page.getByRole("alert")).filter({ hasText: "Reckon did not create this bill" });
    await t.see(failed.getByText(/It is safe to send it again\./), "the bill says Reckon was checked and it is safe to send it again");
    await t.shot(page, "marked");

    // and it is sendable again: Send again, as it stands, puts it in once
    await t.must(`${NEVER_ARRIVED}: Send again on Sending and problems`, () => sendAgain(page, IRONBARK));
    await t.see(toast(page, "The bill is in Reckon"), `${NEVER_ARRIVED} is in Reckon`, { timeout: 60_000 });
    await checkHeldOnce(t, lostId, NEVER_ARRIVED);
  } finally {
    await letHousekeepingRun(page);
    await reckonBehaves({ dropNextAdd: null }).catch(() => {});
  }
}
