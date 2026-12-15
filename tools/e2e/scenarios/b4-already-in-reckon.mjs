/**
 * B4. Reckon already has a bill from the supplier with the same Ref No., typed in by hand (no GTB- reference in its
 * Memo). Sending stops with a clear warning (lib/bills/posting.ts: the bill is held, Not sent, and only a person who has
 * been shown exactly what Reckon holds and ticked the warning can send it past it). What staff do next is what
 * docs/SETUP.md 9.7 says:
 *   usually it is the same invoice, already in Reckon   discard it; Reckon keeps the one it has
 *   it really is a separate invoice                     Send again on its own is held again; open it, tick the
 *                                                       duplicate warning, approve it again and send it: Reckon then
 *                                                       holds both, the one typed by hand and the app's
 */
import {
  addAndRead, approveAsItIs, billByRef, billInDb, billRow, heldInReckon, money, openBill, openInbox, reading, reckonEdits, sendAgain,
  sendOnly, shortDate, toast,
} from "../lib.mjs";

export const id = "B4";
export const title = "A bill already typed into Reckon by hand: sending stops, then discard it or send it on purpose";

const SAME = "INV-20673";
const SEPARATE = "MTL-31150";
const held = (page) => page.getByRole("status").or(page.getByRole("alert")).filter({ hasText: "Reckon did not create this bill" });

export async function run(t) {
  const page = t.page;

  // --- in Reckon, by hand: the same Ironbark invoice; and an old Mallee invoice that happens to share the number ------
  const same = reading("ironbark-20673").invoices[0];
  await reckonEdits({
    typeBill: { vendor: "Ironbark Packaging Supplies", refNumber: SAME, txnDate: same.invoice_date, dueDate: same.due_date,
      lines: [{ account: "Cost of Goods Sold:Packaging", amount: Math.round(same.subtotal_ex_gst * 100), taxCode: "GST" }] },
  });
  await reckonEdits({
    typeBill: { vendor: "Mallee Transport & Logistics", refNumber: SEPARATE, txnDate: "2025-03-03", dueDate: "2025-04-02", memo: "Linehaul Feb 2025",
      lines: [{ account: "Freight:Inbound", amount: 41250, taxCode: "NCG" }] },
  });
  t.equal([(await heldInReckon(SAME)).length, (await heldInReckon(SEPARATE)).length], [1, 1], "(Reckon has one of each, typed in by hand)");

  await addAndRead(t, page, ["ironbark-20673", "mallee-linehaul"]);
  const sameId = await approveAsItIs(t, page, SAME);
  const separateId = await approveAsItIs(t, page, SEPARATE);

  // --- sending stops, for both, with what Reckon has ----------------------------------------------------------------
  await t.must("both are sent", () => sendOnly(page, [SAME, SEPARATE]));
  await t.see(toast(page, "2 not sent"), "neither is sent", { timeout: 60_000 });
  const sameTotal = money(Math.round(same.total_inc_gst * 100));
  await t.see(toast(page, `Reckon already has a bill from this supplier with Ref No. ${SAME}, dated ${shortDate(same.invoice_date)} for ${sameTotal}, so this bill was not sent.`),
    "the person is told Reckon already has a bill from this supplier with that Ref No., with its date and total");
  await t.see(toast(page, "If it really is a separate bill, open it, tick the duplicate warning, approve it again and send it again."), "and what to do if it really is a separate bill");
  await t.shot(page, "held");
  t.equal([(await heldInReckon(SAME)).length, (await heldInReckon(SEPARATE)).length], [1, 1], "Reckon still has only the ones typed by hand");
  t.equal([(await billByRef(SAME))?.status, (await billByRef(SEPARATE))?.status], ["post_failed", "post_failed"], "both bills are Not sent");

  // --- the same invoice: discard it ---------------------------------------------------------------------------------
  await openInbox(page, "problems");
  await t.see(billRow(page, SAME).getByText(/Reckon already has a bill from this supplier/), `Sending and problems shows why ${SAME} was not sent`);
  await t.must(`${SAME} opens`, () => openBill(page, SAME));
  await t.see(held(page).getByText(/Reckon already has a bill from this supplier with Ref No\. INV-20673/), "the bill says Reckon already has it");
  await page.getByRole("button", { name: "Discard", exact: true }).click();
  const discard = page.getByRole("dialog");
  await discard.getByRole("radio", { name: "Duplicate" }).check();
  await discard.getByRole("button", { name: "Discard", exact: true }).click();
  await t.see(toast(page, /discarded/i), `${SAME} is discarded`);
  await t.until(async () => (await billInDb(sameId))?.status === "discarded", `${SAME} discarded in the database`);
  t.equal((await heldInReckon(SAME)).length, 1, "Reckon keeps the one it has, and nothing more");

  // --- a separate invoice that shares the number ----------------------------------------------------------------------
  // Send again on its own: still held, because nobody has said it is a different bill
  await t.must(`${SEPARATE}: Send again, unchanged`, () => sendAgain(page, "Mallee Transport & Logistics"));
  await t.see(toast(page, "The bill was not sent"), "Send again on its own is held again", { timeout: 60_000 });
  await t.see(toast(page, `Reckon already has a bill from this supplier with Ref No. ${SEPARATE}, dated 3 Mar 2025 for ${money(45375)}`), "with the old bill's date and total, which show it is a different one");
  t.equal((await heldInReckon(SEPARATE)).length, 1, "Reckon still has only the old one");

  await openInbox(page, "problems");
  await t.must(`${SEPARATE} opens`, () => openBill(page, SEPARATE));
  const checks = page.getByRole("region", { name: "Checks", exact: true });
  const warning = checks.getByRole("checkbox", { name: new RegExp(`^Reckon already has a bill from this supplier with Ref No\\. ${SEPARATE}`) });
  await t.see(warning, "the checks show the warning, with a box to tick");
  const approveAgain = page.getByRole("button", { name: "Approve again", exact: true });
  t.check(await approveAgain.isDisabled(), "Approve again stays off until it is ticked");
  await t.shot(page, "duplicate-warning");
  await warning.check();
  await approveAgain.click();
  await t.see(toast(page, /^Approved\./), `${SEPARATE} is approved again with the warning ticked`);
  await t.until(async () => (await billInDb(separateId))?.status === "approved", `${SEPARATE} approved in the database`);

  await t.must(`${SEPARATE} is sent from Ready to send`, () => sendOnly(page, [SEPARATE]));
  await t.see(toast(page, "The bill is in Reckon"), `${SEPARATE} goes in`, { timeout: 60_000 });
  const bill = await billInDb(separateId);
  const both = await heldInReckon(SEPARATE);
  t.equal(both.length, 2, "Reckon now holds two with that Ref No.: the old one typed by hand and this one");
  const ours = both.find((x) => x.txnId === bill.reckon_txn_id);
  t.check(ours && /^GTB-/.test(ours.memo ?? "") && ours.total === Number(bill.total_cents),
    "the new one is the app's, with its reference in the Memo and the invoice's total", JSON.stringify(ours ?? null));
  t.check(both.some((x) => x.txnId !== bill.reckon_txn_id && x.total === 45375), "and the old one is untouched");
}
