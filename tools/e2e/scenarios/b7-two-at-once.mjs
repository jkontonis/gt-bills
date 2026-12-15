/**
 * B7. Two people at once.
 *   the same bill, open twice   the admin and a staff member open the same bill. One saves; when the other then saves
 *                               (or approves), they are told someone else changed it, nothing of theirs is saved over
 *                               it, and Reload shows the bill as it now is. Nothing is lost without the person being told.
 *   Send at the same moment     both press Send on the same two bills at the same moment: each bill is created once,
 *                               and each person is told rightly how each bill went (never "not sent": both went in).
 */
import {
  ADMIN, USER, addAndRead, approveAsItIs, billIdOf, billInDb, checkHeldOnce, cornerMessage, db, heldInReckon, newWindow, openBill, openInbox, signIn,
  toast,
} from "../lib.mjs";

export const id = "B7";
export const title = "Two people at once: told when the bill changed under them, and a bill sent at the same moment goes in once";

const SHARED = "INV-20670";
const OTHER = "INV-20674";
const stale = (page) => page.getByRole("alert").filter({ hasText: "Someone else changed this bill" });
/** The strip at the top of the inbox for this window's send (components/inbox/SendStatus). */
const sendStrip = (page) => page.locator(".banner").filter({ has: page.locator(".banner-title", { hasText: /Sending \d+ bills? to Reckon|in Reckon|still with Reckon|not sent/i }) });
/** What a bill sent by the other person may be said to be, as the strip lists it. */
const OTHERS_BILL = {
  posting: "Reckon is still working on it. This bill is already being sent to Reckon, so it was not sent a second time.",
  posted: "In Reckon. This bill is already in Reckon, so it was not sent again.",
};

/**
 * Reads the strip after a send and works out what it and the corner message must say, given who sent each bill:
 * the bills this person sent are not listed (In Reckon, nothing to say); each the other person sent is listed with
 * one of OTHERS_BILL. Anything else is in `wrong`.
 */
async function outcomeTold(page, myId, sentBy) {
  const strip = sendStrip(page).first();
  const title = (await strip.locator(".banner-title").innerText()).trim();
  const items = (await strip.locator("li").allInnerTexts()).map((x) => x.replace(/\s+/g, " ").trim());
  const wrong = [];
  let inReckon = 0, still = 0, remarks = 0;
  for (const [ref, by] of Object.entries(sentBy)) {
    const lines = items.filter((x) => x.includes(`Ref No. ${ref}:`));
    if (by === myId) {
      inReckon++;
      if (lines.length) wrong.push(`${ref} was sent by this person but is listed: ${lines.join(" / ")}`);
      continue;
    }
    const said = lines.length === 1 ? lines[0].slice(lines[0].indexOf(":") + 1).trim() : null;
    if (said === OTHERS_BILL.posting) still++;
    else if (said === OTHERS_BILL.posted) { inReckon++; remarks++; }
    else wrong.push(`${ref} was sent by the other person but is listed as: ${lines.join(" / ") || "(not listed)"}`);
  }
  if (items.length !== 2 - Object.values(sentBy).filter((by) => by === myId).length) wrong.push(`the strip lists ${items.length} bills: ${items.join(" / ")}`);
  const expectedTitle = inReckon === 2 ? "All 2 bills are in Reckon" : [inReckon ? `${inReckon} in Reckon` : null, still ? `${still} still with Reckon` : null].filter(Boolean).join(", ");
  const expectedToast = still > 0
    ? `${expectedTitle}. The details are at the top of the inbox.`
    : remarks === 0 ? `${expectedTitle}.` : `${expectedTitle}. There is a note about ${remarks === 1 ? "one of them" : `${remarks} of them`} at the top of the inbox.`;
  // each listed bill's outcome: the words after "Ref No. ...:" ("Reckon is still working on it. ...", "Not sent", ...)
  const outcomes = items.map((x) => x.slice(x.indexOf(":") + 1).trim());
  return { title, expectedTitle, expectedToast, wrong, outcomes, strip: [title, ...items].join(" / ") };
}

export async function run(t) {
  const admin = t.page;
  await addAndRead(t, admin, ["ironbark-20670", "ironbark-20674"]);
  const staffPage = await newWindow(t.browser);
  try {
    await signIn(staffPage, USER);

    // --- both open the same bill -------------------------------------------------------------------------------------
    await openInbox(admin, "check");
    await t.must(`the admin opens ${SHARED}`, () => openBill(admin, SHARED));
    const billId = billIdOf(admin);
    await openInbox(staffPage, "check");
    await t.must(`the staff member opens ${SHARED} too`, () => openBill(staffPage, SHARED));

    // the admin changes the PO number and saves
    await admin.getByLabel("PO number", { exact: true }).fill("PO 4521-A");
    await admin.getByRole("button", { name: "Save", exact: true }).click();
    await t.see(toast(admin, "Saved."), "the admin's change is saved");

    // the staff member, still looking at the old version, adds a memo and saves
    await staffPage.getByLabel("Memo", { exact: true }).fill("Checked against delivery docket 7731");
    await staffPage.getByRole("button", { name: "Save", exact: true }).click();
    await t.see(stale(staffPage), "the staff member is told someone else changed this bill");
    await t.see(stale(staffPage).getByText(/nothing more is saved from this screen: that would overwrite their work/), "that nothing of theirs was saved over it");
    await t.see(stale(staffPage).getByText(/Your unsaved changes will be lost, so note down anything you still need first\./), "and that their unsaved change will be lost on Reload, so nothing goes without warning");
    await t.shot(staffPage, "told-it-changed");
    let saved = await billInDb(billId);
    t.equal([saved.po_number, saved.memo ?? ""], ["PO 4521-A", ""], "the database has the admin's change, and the memo was not saved over it");
    t.check(await staffPage.getByRole("button", { name: "Save", exact: true }).isDisabled(), "Save is off on the out-of-date screen");

    await stale(staffPage).getByRole("button", { name: "Reload", exact: true }).click();
    await t.gone(stale(staffPage), "Reload clears the message");
    t.equal(await staffPage.getByLabel("PO number", { exact: true }).inputValue(), "PO 4521-A", "and shows the bill as it is now, with the admin's PO number");
    t.equal(await staffPage.getByLabel("Memo", { exact: true }).inputValue(), "", "(the memo the staff member typed is gone, as they were told)");

    // the staff member types the memo again and saves: this time it goes in
    await staffPage.getByLabel("Memo", { exact: true }).fill("Checked against delivery docket 7731");
    await staffPage.getByRole("button", { name: "Save", exact: true }).click();
    await t.see(toast(staffPage, "Saved."), "typed again, the memo is saved");

    // now the admin's screen is the old one: approving it is refused the same way
    await admin.getByRole("button", { name: "Approve", exact: true }).click();
    await t.see(stale(admin), "the admin, approving from the older screen, is told someone else changed this bill");
    t.equal((await billInDb(billId)).status, "needs_review", "and it was not approved: nobody has approved what the bill now says");
    await t.shot(admin, "approve-refused");
    await stale(admin).getByRole("button", { name: "Reload", exact: true }).click();
    await t.gone(stale(admin), "Reload clears the message for the admin too");
    const memoShown = await t.until(async () => (await admin.getByLabel("Memo", { exact: true }).inputValue()) === "Checked against delivery docket 7731", "the memo")
      .then(() => true, () => false);
    t.check(memoShown, "Reload shows the staff member's memo", await admin.getByLabel("Memo", { exact: true }).inputValue());
    await admin.getByRole("button", { name: "Approve", exact: true }).click();
    await t.see(toast(admin, /^Approved\./), "approved, as it now stands");
    saved = await billInDb(billId);
    t.equal([saved.status, saved.po_number, saved.memo], ["approved", "PO 4521-A", "Checked against delivery docket 7731"], "both people's changes are in the approved bill");

    // --- both press Send on the same two bills at the same moment --------------------------------------------------
    const otherId = await approveAsItIs(t, admin, OTHER);
    for (const page of [admin, staffPage]) {
      await openInbox(page, "send");
      const boxes = page.getByRole("checkbox", { name: /^Send / });
      await boxes.first().waitFor();
      for (const box of await boxes.all()) {
        const name = (await box.getAttribute("aria-label")) ?? "";
        const wanted = name.endsWith(`Ref No. ${SHARED}`) || name.endsWith(`Ref No. ${OTHER}`);
        if ((await box.isChecked()) !== wanted) await box.setChecked(wanted);
      }
      await page.getByRole("button", { name: "Send 2 to Reckon", exact: true }).click();
      await page.getByRole("dialog").getByRole("button", { name: "Send 2 to Reckon", exact: true }).waitFor();
    }
    await t.shot(staffPage, "both-about-to-send");
    await Promise.all([admin, staffPage].map((page) => page.getByRole("dialog").getByRole("button", { name: "Send 2 to Reckon", exact: true }).click()));
    // Each send ends with the strip at the top of the inbox saying how it went (no longer "Sending 2 bills"), and a
    // message in the corner for a few seconds: each window is watched on its own, so neither message is missed.
    const ended = await Promise.all([admin, staffPage].map(async (page) => {
      const done = await sendStrip(page).filter({ hasNotText: /^Sending/ }).first().waitFor({ timeout: 60_000 }).then(() => true, () => false);
      const said = cornerMessage(page, /Reckon/);
      const corner = done && (await said.first().waitFor().then(() => true, () => false))
        ? await said.locator("div.text-sm > div:first-child").allInnerTexts()
        : [];
      return { done, corner: corner.map((x) => x.trim()) };
    }));
    t.check(ended[0].done, "the admin's send ends");
    t.check(ended[1].done, "the staff member's send ends");
    await t.shot(admin, "admin-after");
    await t.shot(staffPage, "staff-after");
    await t.until(async () => (await billInDb(billId)).status === "posted" && (await billInDb(otherId)).status === "posted", "both bills In Reckon", { timeout: 60_000 });
    t.equal([(await heldInReckon(SHARED)).length, (await heldInReckon(OTHER)).length], [1, 1], "Reckon holds each bill exactly once");
    await checkHeldOnce(t, billId, SHARED);
    await checkHeldOnce(t, otherId, OTHER);

    // What each person is told, bill by bill, against who really sent it (the database's posted_by). A bill one sent
    // is simply In Reckon for them; a bill the other sent is "already being sent" (or, if the other's send had
    // finished first, "already in Reckon"). Nobody is told a bill was not sent: both went in.
    const staffIds = Object.fromEntries((await db("staff", "select=id,email")).map((s) => [s.email, s.id]));
    const sentBy = { [SHARED]: (await billInDb(billId)).posted_by, [OTHER]: (await billInDb(otherId)).posted_by };
    t.check(
      [SHARED, OTHER].every((ref) => sentBy[ref] === staffIds[ADMIN] || sentBy[ref] === staffIds[USER]),
      "each bill was sent by one of the two people",
      JSON.stringify(sentBy),
    );
    for (const [i, page, email, who] of [[0, admin, ADMIN, "the admin"], [1, staffPage, USER, "the staff member"]]) {
      const told = await outcomeTold(page, staffIds[email], sentBy);
      t.check(told.wrong.length === 0, `${who} is told each bill's outcome rightly`, told.wrong.join("; "));
      t.equal(told.title, told.expectedTitle, `${who}'s strip sums it up`);
      // the app's own words for a bill that did not go: "2 not sent" in the title, "Not sent..." as a bill's outcome (the
      // note "so it was not sent a second time" under a bill the other person is sending is right, and allowed)
      t.check(!/\bnot sent\b/i.test(told.title) && !told.outcomes.some((o) => /^not sent/i.test(o)),
        `${who} is never told in the strip that a bill was not sent`, told.strip);
      t.equal(ended[i].corner, [told.expectedToast], `${who}'s message in the corner says so too`);
    }
  } finally {
    await staffPage.context().close();
  }
}
