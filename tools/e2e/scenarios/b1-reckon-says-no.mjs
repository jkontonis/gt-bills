/**
 * B1. Reckon turns bills away because something they use changed in Reckon after they were approved (docs/SETUP.md
 * 9.5 and 9.7):
 *   an account made inactive   the bill is Not sent, with Reckon's reason and what to do; after Copy lists again the
 *                              bill itself says the account is inactive; another account is chosen, the bill is approved
 *                              again and sent, and Reckon holds it once
 *   a supplier made inactive   Not sent the same way; once the supplier is active again in Reckon, Send again (without
 *                              changing the bill) puts it in, once
 */
import {
  APP, accountId, addAndRead, approveAsItIs, billByRef, billInDb, billRow, checkHeldOnce, codeLine, copyListsAgain, heldInReckon, openBill,
  openInbox, reckonEdits, sendAgain, sendOnly, toast,
} from "../lib.mjs";

export const id = "B1";
export const title = "Reckon turns bills away: the reason, what to do, and the bill goes in once it is fixed";

const ACCOUNT_REF = "INV-20611";
const SUPPLIER_REF = "BCE-88120507";
const PACKAGING = "Cost of Goods Sold:Packaging";

export async function run(t) {
  const page = t.page;
  await addAndRead(t, page, ["ironbark-20611", "basscoast-dec"]);
  const ironbarkId = await approveAsItIs(t, page, ACCOUNT_REF);
  const bassId = await approveAsItIs(t, page, SUPPLIER_REF);

  try {
    // --- in Reckon, behind the app's back: the packaging account and the electricity supplier are made inactive ------
    await reckonEdits({ setActive: { list: "accounts", name: PACKAGING, active: false } });
    await reckonEdits({ setActive: { list: "vendors", name: "Bass Coast Energy", active: false } });

    await t.must("both bills are sent", () => sendOnly(page, [ACCOUNT_REF, SUPPLIER_REF]));
    await t.see(toast(page, "2 not sent"), "the send says both were not sent", { timeout: 60_000 });
    await t.shot(page, "both-turned-away");
    t.equal((await heldInReckon(ACCOUNT_REF)).length + (await heldInReckon(SUPPLIER_REF)).length, 0, "Reckon holds neither");

    // what the person reads on Sending and problems
    await openInbox(page, "problems");
    const ironbarkRow = billRow(page, ACCOUNT_REF);
    const bassRow = billRow(page, SUPPLIER_REF);
    await t.see(ironbarkRow.getByText("Not sent", { exact: true }), `${ACCOUNT_REF} is listed as Not sent`);
    await t.see(ironbarkRow.getByText(/Reckon would not create this bill\. Reckon said: .*Cost of Goods Sold:Packaging.* is inactive/),
      "with Reckon's own words, which name the inactive account");
    await t.see(ironbarkRow.getByText(/Refresh the lists from Reckon in Settings, check the bill, then send it again\./), "and what to do about it");
    await t.see(bassRow.getByText(/Reckon would not create this bill\. Reckon said: .*Bass Coast Energy.* is inactive/), `${SUPPLIER_REF}: Reckon's words name the inactive supplier`);
    await t.see(page.getByRole("button", { name: "Send Ironbark Packaging Supplies again", exact: true }), "each has a Send again button");
    await t.shot(page, "problems");
    const failed = await billInDb(ironbarkId);
    t.equal([failed.status, failed.approved_version === failed.version], ["post_failed", true], "the bill is Not sent, and still approved as it stands");

    // --- the account: Copy lists again, and the bill itself now says the account is inactive -----------------------
    await copyListsAgain(t, page);
    await openInbox(page, "problems");
    await t.must(`${ACCOUNT_REF} opens from Sending and problems`, () => openBill(page, ACCOUNT_REF));
    const notice = page.getByRole("alert").or(page.getByRole("status")).filter({ hasText: "Reckon did not create this bill" });
    await t.see(notice, "the bill says Reckon did not create it");
    await t.see(notice.getByText(/change what the reason points to in the bill below, then press Approve again/), "and how to send it again");
    const checks = page.getByRole("region", { name: "Checks", exact: true });
    await t.see(checks.getByText(/inactive/i), "the checks now say the account is inactive in Reckon");
    await t.shot(page, "bill-account-inactive");
    t.check(await page.getByRole("button", { name: "Approve again", exact: true }).isDisabled(), "Approve again stays off until the account is changed");

    // the bookkeeper's answer: packaging now goes to Cost of Goods Sold itself
    await codeLine(page, 1, "Cost of Goods", "5000 · Cost of Goods Sold");
    await page.getByRole("button", { name: "Approve again", exact: true }).click();
    await t.see(toast(page, /^Approved\./), `${ACCOUNT_REF} is approved again on the new account`);
    await t.until(async () => (await billInDb(ironbarkId))?.status === "approved", `${ACCOUNT_REF} approved again in the database`);
    const recoded = await billInDb(ironbarkId);
    t.equal(recoded.lines.map((l) => l.account_list_id), [await accountId("Cost of Goods Sold")], "its line is on Cost of Goods Sold now");

    await t.must(`${ACCOUNT_REF} is sent again from Ready to send`, () => sendOnly(page, [ACCOUNT_REF]));
    await t.see(toast(page, "The bill is in Reckon"), "this time it is in Reckon", { timeout: 60_000 });
    await checkHeldOnce(t, ironbarkId, ACCOUNT_REF);

    // --- the supplier: the copy made above has it as inactive, and so does the bill -----------------------------------
    await openInbox(page, "problems");
    await t.must(`${SUPPLIER_REF} opens from Sending and problems`, () => openBill(page, SUPPLIER_REF));
    await t.see(page.getByRole("region", { name: "Checks", exact: true }).getByText(/Bass Coast Energy is marked inactive in Reckon/),
      `${SUPPLIER_REF}: since the lists were copied, its checks say the supplier is inactive in Reckon`);
    await t.shot(page, "bill-supplier-inactive");
    // made active again in Reckon, the lists copied again (docs/SETUP.md 9.7), then Send again, unchanged
    await reckonEdits({ setActive: { list: "vendors", name: "Bass Coast Energy", active: true } });
    await copyListsAgain(t, page);
    await t.must(`${SUPPLIER_REF}: Send again on Sending and problems`, () => sendAgain(page, "Bass Coast Energy"));
    await t.see(toast(page, "The bill is in Reckon"), `${SUPPLIER_REF} is in Reckon`, { timeout: 60_000 });
    await checkHeldOnce(t, bassId, SUPPLIER_REF);
    t.equal((await billByRef(SUPPLIER_REF))?.status, "posted", `${SUPPLIER_REF} is In Reckon`);
    await openInbox(page, "problems");
    await t.gone(billRow(page, SUPPLIER_REF), "and neither is on Sending and problems any more");
    await t.shot(page, "problems-clear");
  } finally {
    // put Reckon back as the later scenarios expect it, and the app's copy of the lists with it
    await reckonEdits({ setActive: { list: "accounts", name: PACKAGING, active: true } }).catch(() => {});
    await reckonEdits({ setActive: { list: "vendors", name: "Bass Coast Energy", active: true } }).catch(() => {});
    await page.goto(`${APP}/settings`).catch(() => {});
    await copyListsAgain(t, page).catch(() => {});
  }
}
