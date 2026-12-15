/**
 * B3. An admin marks a bill as not sent while Reckon does in fact take it: the request was cut off on the way, Reckon
 * worked on it all the same and the bill turned up there a little later, after the admin had looked. The bill is then
 * sent again. Reckon must still hold it once: the send looks in Reckon first, finds the app's own reference (GTB-) on
 * the bill there, records it as In Reckon and says why it was not sent again.
 */
import {
  addAndRead, approveAsItIs, billInDb, checkHeldOnce, heldInReckon, openBill, openInbox, reckonBehaves, sendAgain, sendOnly, toast,
} from "../lib.mjs";

export const id = "B3";
export const title = "Marked as not sent, but Reckon has it after all: sending again does not enter it twice";

const REF = "INV-20655";

export async function run(t) {
  const page = t.page;
  await addAndRead(t, page, ["ironbark-20655"]);
  const billId = await approveAsItIs(t, page, REF);

  try {
    // the request is cut off; Reckon takes it 20 seconds later
    await reckonBehaves({ dropNextAdd: "late", lateWriteMs: 20_000 });
    await t.must(`${REF} is sent`, () => sendOnly(page, [REF]));
    await t.see(toast(page, "Reckon is still working on the bill"), "no answer comes back, so the bill is being checked", { timeout: 60_000 });

    // the admin looks in Reckon (nothing there yet) and marks it as not sent
    await openInbox(page, "problems");
    await t.must(`${REF} opens`, () => openBill(page, REF));
    await page.getByRole("button", { name: "Mark as not sent" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("checkbox", { name: "I have looked in Reckon and this bill is not there" }).check();
    await dialog.getByRole("button", { name: "Mark as not sent", exact: true }).click();
    await t.see(toast(page, /^Marked as not sent\./), "it is marked as not sent: the app asked Reckon once more and found nothing", { timeout: 60_000 });
    await t.until(async () => (await billInDb(billId))?.status === "post_failed", `${REF} Not sent in the database`);
    t.equal((await heldInReckon(REF)).length, 0, "(at that moment Reckon did not have it)");

    // Reckon finishes the request it was cut off from
    await t.until(async () => (await heldInReckon(REF)).length === 1, "Reckon takes the cut-off request", { timeout: 60_000 });
    t.check(/^GTB-/.test((await heldInReckon(REF))[0].memo ?? ""), "the bill in Reckon carries the app's reference at the front of its Memo");

    // someone sends it again
    await t.must(`${REF}: Send again on Sending and problems`, () => sendAgain(page, "Ironbark Packaging Supplies"));
    await t.see(toast(page, "The bill is in Reckon"), "the send ends with the bill In Reckon", { timeout: 60_000 });
    await t.see(toast(page, "This was already in Reckon from an earlier send, so it was not sent again."), "and says it was already there from an earlier send, so it was not sent again");
    await t.shot(page, "not-sent-twice");
    await checkHeldOnce(t, billId, REF);

    // the bill's own page and its history say the same
    await openInbox(page, "done");
    await t.must(`${REF} opens from In Reckon`, () => openBill(page, REF));
    await t.see(page.getByText(/Found in Reckon from an earlier send, so it was not sent again\./), "its history says it was found in Reckon from an earlier send");
    await t.shot(page, "bill");
  } finally {
    await reckonBehaves({ dropNextAdd: null, lateWriteMs: 15_000 }).catch(() => {});
  }
}
