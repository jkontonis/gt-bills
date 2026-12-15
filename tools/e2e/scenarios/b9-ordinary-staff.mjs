/**
 * B9. Ordinary staff (user@gtbills.test), people signed out, and people not on the staff list (docs/SETUP.md 8).
 *   staff cannot   change settings, disconnect Reckon, resume sending, add staff, read the Reckon log, or mark a bill
 *                  as not sent: the buttons are not there, and the server refuses when asked anyway
 *   staff can      add a bill, check it, approve it and send it; and settle a send Reckon has not confirmed with
 *                  Check with Reckon again
 *   signed out     pages send them to the sign-in page; the app's API answers that they are signed out
 *   not on the list  cannot sign in, and is told why
 */
import {
  APP, USER, addAndRead, apiAs, approveAsItIs, billInDb, checkHeldOnce, newWindow, openBill, openInbox, reckonBehaves, sendOnly, signIn,
  holdHousekeeping, letHousekeepingRun, staffId, toast,
} from "../lib.mjs";

export const id = "B9";
export const title = "Ordinary staff can do the daily work but not the admin's; signed-out and unknown people are kept out";

const REF = "INV-20680";

export async function run(t) {
  const staff = await newWindow(t.browser);
  try {
    await signIn(staff, USER);

    // --- what is not there for staff --------------------------------------------------------------------------------
    await openInbox(staff, "check");
    const nav = staff.getByRole("navigation").first();
    await t.see(nav.getByRole("link", { name: /Inbox/ }), "staff see the Inbox in the menu");
    t.equal(await staff.getByRole("link", { name: "Settings" }).count(), 0, "and no Settings");
    await staff.goto(`${APP}/settings`);
    await staff.waitForURL((u) => u.pathname === "/", { timeout: 20_000 }).catch(() => {});
    t.equal(new URL(staff.url()).pathname, "/", "going to /settings anyway lands back on the inbox");
    t.equal(await staff.getByRole("button", { name: /Disconnect|Resume sending|Add a person/ }).count(), 0, "no Disconnect, Resume sending or Add a person anywhere");

    // --- and the server refuses when asked anyway -------------------------------------------------------------------
    const refusals = [
      ["PUT", "/api/settings", { unknown_grace_minutes: 90 }, "change the bill settings"],
      ["POST", "/api/reckon/disconnect", undefined, "disconnect Reckon"],
      ["PUT", "/api/reckon/connection", { file_path: "Q:\\Other.QBW", file_username: "someone" }, "change the company file"],
      ["POST", "/api/reckon/resume", undefined, "resume sending"],
      ["POST", "/api/staff", { name: "Not Allowed", email: "not-allowed@gtbills.test", role: "admin" }, "add a person (as an admin, even)"],
      ["PATCH", `/api/staff/${await staffId(USER)}`, { role: "admin" }, "make themselves an admin"],
      ["GET", "/api/reckon/log", undefined, "read the Reckon log"],
    ];
    for (const [method, path, body, what] of refusals) {
      const res = await apiAs(staff, method, path, body);
      t.equal([res.status, res.body?.code], [403, "admin_only"], `the server will not let staff ${what}`);
    }
    t.equal((await apiAs(staff, "PUT", "/api/settings", { unknown_grace_minutes: 90 })).body?.error, "Only an admin can do that. Ask an admin to do it for you.", "and says so in plain words");
    const settings = await apiAs(staff, "GET", "/api/settings");
    t.check(settings.status === 200 && settings.body?.unknown_grace_minutes !== 90, "nothing was changed (staff may read the settings, which are as they were)", JSON.stringify(settings.body));

    // --- what staff can do: add, check, approve, send -------------------------------------------------------------
    await addAndRead(t, staff, ["ironbark-20680"]);
    const billId = await approveAsItIs(t, staff, REF);
    t.equal((await billInDb(billId)).approved_by, await staffId(USER), "approved by the staff member");

    // the answer to the send is lost, so the bill waits for Reckon to confirm it
    await holdHousekeeping(staff);
    try {
      await reckonBehaves({ dropNextAdd: "after" });
      await t.must(`the staff member sends ${REF}`, () => sendOnly(staff, [REF]));
      await t.see(toast(staff, "Reckon is still working on the bill"), "the send cannot be confirmed yet", { timeout: 60_000 });
      await openInbox(staff, "problems");
      await t.must(`${REF} opens`, () => openBill(staff, REF));
      const waiting = staff.getByRole("alert").filter({ hasText: "Sent, and waiting for Reckon to confirm it" });
      await t.see(waiting.getByRole("button", { name: "Check with Reckon again" }), "staff can ask Reckon again");
      t.equal(await staff.getByRole("button", { name: "Mark as not sent" }).count(), 0, "but there is no Mark as not sent for staff");
      await t.shot(staff, "staff-checking");
      const giveUp = await apiAs(staff, "POST", `/api/bills/${billId}/recheck`, { give_up: true });
      t.equal([giveUp.status, giveUp.body?.code], [403, "admin_only"], "and the server will not let staff mark a bill as not sent");
      t.equal((await billInDb(billId)).status, "post_unknown", "the bill is still being checked");
      await waiting.getByRole("button", { name: "Check with Reckon again" }).click();
      await t.see(toast(staff, "Reckon has this bill, so it is now marked In Reckon. Nothing was sent again."), "Check with Reckon again settles it as In Reckon", { timeout: 60_000 });
    } finally {
      await letHousekeepingRun(staff);
      await reckonBehaves({ dropNextAdd: null }).catch(() => {});
    }
    await checkHeldOnce(t, billId, REF);
    t.equal((await billInDb(billId)).posted_by, await staffId(USER), "recorded as sent by the staff member");
  } finally {
    await staff.context().close();
  }

  // --- signed out -------------------------------------------------------------------------------------------------------
  const nobody = await newWindow(t.browser);
  try {
    for (const path of ["/", "/?tab=send", "/settings", "/suppliers", "/bills/00000000-0000-4000-8000-000000000000"]) {
      await nobody.goto(`${APP}${path}`);
      await nobody.waitForURL(/\/login/, { timeout: 20_000 }).catch(() => {});
      t.check(new URL(nobody.url()).pathname === "/login", `signed out, ${path} goes to the sign-in page`, nobody.url());
    }
    await t.see(nobody.getByLabel("Work email"), "which asks for a work email");
    for (const [method, path, body] of [["GET", "/api/bills"], ["GET", "/api/reckon/status"], ["POST", "/api/reckon/post", { bill_ids: [] }], ["GET", "/api/settings"]]) {
      const res = await apiAs(nobody, method, path, body);
      t.equal([res.status, res.body?.code], [401, "signed_out"], `signed out, ${method} ${path} is refused as signed out`);
    }

    // --- not on the staff list ------------------------------------------------------------------------------------
    await nobody.goto(`${APP}/login`);
    await nobody.getByLabel("Work email").fill("someone.else@gtbills.test");
    await nobody.getByRole("button", { name: "Email me a sign-in code" }).click();
    await t.see(nobody.getByText("That email address is not on the G&T staff list. Ask John to add you, then try again."),
      "an email not on the staff list is told it is not on the list, and who to ask");
    t.equal(await nobody.getByLabel("Sign-in code").count(), 0, "and is not asked for a code");
    await t.shot(nobody, "not-on-list");
  } finally {
    await nobody.context().close();
  }
}
