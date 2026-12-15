/**
 * B10. Discard a bill with a reason, then restore it (docs/SETUP.md 9.3). A discarded bill is on the Discarded tab with
 * its reason, cannot be sent (nor approved) even when the server is asked directly, and Restore puts it back to be
 * checked: not approved, so it is not sent until someone approves it again.
 */
import {
  addAndRead, apiAs, billInDb, billRow, heldInReckon, openBill, openInbox, toast,
} from "../lib.mjs";

export const id = "B10";
export const title = "Discard and restore: the reason is kept, a discarded bill cannot be sent, restored it is checked again";

const REF = "INV-20671";
const REASON = "Ordered twice by mistake; Ironbark are sending a credit";

export async function run(t) {
  const page = t.page;
  await addAndRead(t, page, ["ironbark-20671"]);
  await openInbox(page, "check");
  await t.must(`${REF} opens`, () => openBill(page, REF));
  const billId = new URL(page.url()).pathname.split("/").pop();

  // discard, with a reason in the person's own words
  await page.getByRole("button", { name: "Discard", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Discard this bill?" });
  await t.see(dialog, "Discard asks first, and why");
  const confirm = dialog.getByRole("button", { name: "Discard", exact: true });
  await dialog.getByRole("radio", { name: "Something else" }).check();
  const box = dialog.getByLabel("The reason, in a few words");
  await t.see(box, "Something else asks for the reason in a few words");
  t.check(await confirm.isDisabled(), "and Discard stays off until it is given");
  await box.fill(REASON);
  await t.shot(page, "discard-dialog");
  await confirm.click();
  await t.see(toast(page, "Discarded. It can be restored from the Discarded tab."), "the bill is discarded, and the person is told it can be restored");
  await t.until(async () => (await billInDb(billId))?.status === "discarded", `${REF} discarded in the database`);
  t.equal((await billInDb(billId)).discard_reason, REASON, "the reason is kept as typed");

  await openInbox(page, "discarded");
  await t.see(billRow(page, REF), "it is on the Discarded tab");
  await openInbox(page, "check");
  t.equal(await billRow(page, REF).count(), 0, "and no longer on To check");
  await openInbox(page, "discarded");
  await t.must(`${REF} opens from Discarded`, () => openBill(page, REF));
  const notice = page.getByRole("status").filter({ hasText: "It will not go to Reckon unless it is restored." });
  await t.see(notice.getByText(`Reason: ${REASON}.`, { exact: false }), "the bill shows the reason it was discarded");
  t.equal(await page.getByRole("button", { name: /^Approve/ }).count(), 0, "it cannot be approved");
  await t.shot(page, "discarded");

  // the server will not send or approve it
  const send = await apiAs(page, "POST", "/api/reckon/post", { bill_ids: [billId] });
  t.equal([send.status, send.body?.results?.[0]?.message], [200, "This bill has been discarded, so it was not sent."], "the server will not send it, and says why");
  const bill = await billInDb(billId);
  const approve = await apiAs(page, "POST", `/api/bills/${billId}/approve`, { version: bill.version, patch: {}, acknowledged: [] });
  t.check(approve.status === 409 && typeof approve.body?.error === "string", "nor approve it, and says why", `HTTP ${approve.status} ${JSON.stringify(approve.body)}`);
  t.equal([(await billInDb(billId)).status, (await heldInReckon(REF)).length], ["discarded", 0], "it is still discarded, and not in Reckon");

  // restore: back to be checked, not approved
  await notice.getByRole("button", { name: "Restore" }).click();
  await t.see(toast(page, "Restored. It is waiting to be checked again."), "Restore says it is waiting to be checked again");
  await t.until(async () => (await billInDb(billId))?.status === "needs_review", `${REF} back to be checked in the database`);
  const back = await billInDb(billId);
  t.equal([back.approved_at, back.discard_reason ?? null], [null, null], "not approved, and the discard reason is cleared");
  await t.see(page.getByRole("button", { name: "Approve", exact: true }), "the bill can be checked and approved again");
  await openInbox(page, "check");
  await t.see(billRow(page, REF), "it is back on To check");
  await openInbox(page, "send");
  t.equal(await page.getByRole("checkbox", { name: new RegExp(`Ref No\\. ${REF}$`) }).count(), 0, "and not on Ready to send");
  await t.shot(page, "restored");
}
