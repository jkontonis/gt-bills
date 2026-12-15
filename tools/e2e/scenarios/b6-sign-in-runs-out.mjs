/**
 * B6. The Reckon sign-in runs out or is revoked (Reckon ends a sign-in unused for 45 days, or after 12 months, and an
 * admin can revoke it). The next send finds out: the app must say, in plain words, that an admin has to connect to
 * Reckon again, leave the bill exactly where it was (approved, not in Reckon), and once an admin has connected again
 * the same bill goes in, once.
 */
import {
  APP, USER, addAndRead, approveAsItIs, billByRef, checkHeldOnce, heldInReckon, newWindow, openInbox, reckonBehaves, sendOnly, signIn,
} from "../lib.mjs";

export const id = "B6";
export const title = "The Reckon sign-in runs out: an admin connects again, and nothing is lost";

const REF = "INV-20660";

export async function run(t) {
  const page = t.page;
  await addAndRead(t, page, ["ironbark-20660"]);
  const billId = await approveAsItIs(t, page, REF);

  // Reckon forgets the app's sign-in (revoked, or run out)
  await reckonBehaves({ revokeTokens: true });
  await t.must("Send is pressed for the approved bill", () => sendOnly(page, [REF]));
  await t.shot(page, "send-after-revoke");
  const said = page.getByRole("status").or(page.getByRole("alert")).filter({ hasText: /connect to Reckon again/i });
  await t.see(said, "the person is told an admin needs to connect to Reckon again");
  await t.shot(page, "told");
  const after = await billByRef(REF);
  t.equal(after?.status, "approved", "the bill stays approved, ready to send");
  t.equal((await heldInReckon(REF)).length, 0, "and nothing went to Reckon");

  // what the inbox says from now on, to the admin and to ordinary staff
  await openInbox(page, "send");
  const banner = page.getByRole("alert").filter({ hasText: /Reckon/ });
  await t.see(banner.filter({ hasText: "The connection to Reckon has run out" }).filter({ hasText: "nothing can be sent until an admin connects to Reckon again" }),
    "Ready to send says the connection has run out and an admin must connect again");
  await t.see(banner.filter({ hasText: "they stay where they are" }), "and that the bills stay where they are");
  await t.see(banner.getByRole("link", { name: "Open Settings" }), "with a way to Settings for the admin");
  t.check((await page.getByRole("button", { name: /^Send \d+ to Reckon$/ }).count()) === 0, "and no Send button while it is not connected");
  await t.shot(page, "inbox-admin");
  const staffPage = await newWindow(t.browser);
  try {
    await signIn(staffPage, USER);
    await openInbox(staffPage, "send");
    await t.see(staffPage.getByRole("alert").filter({ hasText: /Ask an admin/ }), "ordinary staff are told to ask an admin");
    await t.shot(staffPage, "inbox-staff");
  } finally {
    await staffPage.context().close();
  }

  // Settings: connect again
  await page.goto(`${APP}/settings`);
  const step = page.getByRole("region", { name: /Step \d: Connect to Reckon/ });
  await t.see(step.getByText("Reckon has ended the app's sign-in, so nothing can be sent. Connect again: the company file details below are kept."),
    "Settings, step 2, says Reckon has ended the sign-in and the company file details are kept");
  const connect = step.getByRole("button", { name: "Connect again", exact: true });
  await t.see(connect, "with a Connect again button, the words the guide uses");
  await t.shot(page, "settings-expired");
  await t.must("connecting again goes to Reckon and comes back", async () => {
    await connect.click();
    await page.waitForURL(/\/settings/, { timeout: 20_000 });
    await page.getByText("The sign-in worked.").waitFor();
  });
  await t.shot(page, "connected-again");
  await t.see(page.getByText("Bills go into Q:\\Mock Company.QBW, signed in as GT Bills."), "the company file details were kept");

  // and the same bill goes in, once
  await t.must("Send is pressed again", () => sendOnly(page, [REF]));
  await t.see(page.getByRole("status").filter({ hasText: "The bill is in Reckon" }), "the bill is in Reckon", { timeout: 60_000 });
  await checkHeldOnce(t, billId, REF);
}
