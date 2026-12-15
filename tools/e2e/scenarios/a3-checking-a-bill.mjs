/**
 * A3. Checking a bill: the simplest GST invoice (Ironbark, INV-20418) opened from To check. The original is drawn beside
 * the form, every box holds what the document says, and since nothing has been learnt about this supplier yet the line
 * has no account: the person chooses the account and the tax code, saves, approves, and the bill moves to Ready to send
 * while the screen offers the next bill.
 */
import {
  ADMIN, accountId, billIdOf, billInDb, billRow, boxMoney, boxValue, cents, choose, inked, openBill, openInbox, originalPage, reading,
  shortDate, sideBySide, staffId, toast,
} from "../lib.mjs";

export const id = "A3";
export const title = "Checking a bill against the original, coding it and approving it";

export async function run(t) {
  const page = t.page;
  const want = reading("simple-gst").invoices[0];
  await openInbox(page, "check");
  await t.must("the simple GST invoice opens from To check", () => openBill(page, want.invoice_number));
  const billId = billIdOf(page);
  t.state.simpleGst = billId;
  await t.see(page.getByRole("heading", { level: 1, name: "Ironbark Packaging Supplies · Ref No. INV-20418" }), "the heading names the supplier (as Reckon has it) and the Ref No.");

  // --- the original, beside the form ----------------------------------------------------------------------------------
  const canvas = originalPage(page, 1);
  await t.see(canvas, "the original document is on screen");
  await t.step("its page is really drawn, not a blank box", () => t.until(() => inked(canvas), "ink on the page"));
  const docBox = await page.getByRole("region", { name: "Original document", exact: true }).boundingBox();
  const formBox = await page.getByRole("region", { name: "Bill details", exact: true }).boundingBox();
  t.check(sideBySide(docBox, formBox), "the original sits beside the form at 1440 wide", `document ${JSON.stringify(docBox)}, form ${JSON.stringify(formBox)}`);
  await t.shot(page, "review");

  // --- every box holds what the document says -------------------------------------------------------------------------
  t.equal(await boxValue(page, "Supplier"), "Ironbark Packaging Supplies", "Supplier: matched to Ironbark in Reckon");
  const printed = page.locator("#bill-printed");
  await t.see(printed.getByText(want.supplier_name, { exact: true }), "under it, the name as printed on the document");
  await t.see(printed.getByText(`ABN ${want.supplier_abn}`, { exact: true }), "and the ABN as printed");
  t.equal(await boxValue(page, "Ref No."), want.invoice_number, "Ref No.");
  t.equal(await boxValue(page, "Invoice date"), want.invoice_date, "Invoice date");
  await t.see(page.getByText(shortDate(want.invoice_date), { exact: true }), `the invoice date is also written out (${shortDate(want.invoice_date)})`);
  t.equal(await boxValue(page, "Due date"), want.due_date, "Due date");
  await t.see(page.getByText(shortDate(want.due_date), { exact: true }), `the due date is also written out (${shortDate(want.due_date)})`);
  t.equal(await boxValue(page, "PO number"), want.po_number, "PO number");
  t.equal(await page.locator("#bill-subtotal").inputValue(), boxMoney(cents(want.subtotal_ex_gst)), "Subtotal before GST");
  t.equal(await page.locator("#bill-gst").inputValue(), boxMoney(cents(want.gst_total)), "GST");
  t.equal(await page.locator("#bill-total").inputValue(), boxMoney(cents(want.total_inc_gst)), "Total including GST");

  // one line for the whole invoice: nothing is known about this supplier yet
  await t.see(page.getByRole("button", { name: "One line", pressed: true }), "the bill is coded as one line");
  t.equal(await boxValue(page, "Line 1: description"), `Invoice ${want.invoice_number}: goods and services with GST`, "Line 1 says what it is");
  t.equal(await boxValue(page, "Line 1: amount excluding GST"), boxMoney(cents(want.subtotal_ex_gst)), "Line 1 amount is the subtotal");
  t.equal(await boxValue(page, /^Line 1: GST/), boxMoney(cents(want.gst_total)), "Line 1 GST is the GST");
  t.equal(await boxValue(page, "Line 1: account"), "", "Line 1 has no account yet");
  const checks = page.getByRole("region", { name: "Checks", exact: true });
  await t.see(checks.getByText(/Line 1 .*has no account/), "Checks: Must fix says line 1 has no account");
  await t.see(page.getByRole("button", { name: "Approve and next" }).and(page.locator(":disabled")), "Approve and next is switched off until then");

  // --- the person codes it ---------------------------------------------------------------------------------------------
  await t.must("the account can be found by typing part of its name", () => choose(page, page.getByRole("combobox", { name: "Line 1: account" }), "packag", "Cost of Goods Sold:Packaging"));
  t.equal(await boxValue(page, "Line 1: account"), "5020 · Cost of Goods Sold:Packaging", "Line 1 account shows the account number and name");
  await t.must("the tax code can be chosen the same way", () => choose(page, page.getByRole("combobox", { name: "Line 1: tax code" }), "NCG", "NCG"));
  t.equal(await boxValue(page, "Line 1: tax code"), "NCG", "Line 1 tax code is NCG");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await t.see(toast(page, "Saved."), "Save says Saved.");
  await t.see(checks.getByText("Nothing to fix or confirm"), "Checks: Nothing to fix or confirm");
  await t.see(page.getByText("Ready to approve. Ctrl+Enter approves and opens the next one."), "the bar says it is ready to approve, and how from the keyboard");
  await t.shot(page, "coded");

  // --- approve, and on to the next -------------------------------------------------------------------------------------
  await page.getByRole("button", { name: "Approve and next" }).click();
  await t.see(toast(page, "Approved. Here is the next one."), "Approve and next says it is approved and here is the next one");
  await t.step("the next bill to check opens", () => page.waitForURL((u) => u.pathname.startsWith("/bills/") && !u.pathname.endsWith(billId), { timeout: 20_000 }));
  await t.see(page.getByRole("heading", { level: 1 }).filter({ hasNotText: "INV-20418" }), "with its own heading");
  await t.step("the next bill's own original is drawn", () => t.until(() => inked(originalPage(page, 1)), "ink on the next bill's page"));
  // the person starts the next bill from its top: the supplier and Ref No., not halfway down where the last one ended
  const top = await page.getByRole("heading", { level: 1 }).first().evaluate((h) => h.getBoundingClientRect().top);
  t.check(top >= 0 && top < 200, "the next bill opens at its top, with its heading in view", `the heading is at ${Math.round(top)}px, the page scrolled to ${await page.evaluate(() => Math.round(window.scrollY))}px`);
  await t.shot(page, "next-bill");

  const held = await billInDb(billId);
  const packaging = await accountId("Cost of Goods Sold:Packaging");
  t.equal(held?.status, "approved", "the database holds the bill as approved");
  t.equal(held?.approved_by, await staffId(ADMIN), "approved by the admin who pressed the button");
  t.equal(held?.lines.map((l) => [l.amount_ex_cents, l.gst_cents, l.tax_code, l.account_list_id]), [[cents(want.subtotal_ex_gst), cents(want.gst_total), "NCG", packaging]],
    "with one line: the subtotal, the GST, NCG and the Packaging account");

  await openInbox(page, "send");
  await t.see(billRow(page, "INV-20418"), "Ready to send lists INV-20418");
  await t.see(page.getByRole("link", { name: /^Ready to send\s*1$/ }), "and counts one bill");
  await t.see(page.getByRole("link", { name: /^To check\s*6$/ }), "To check is down to six");
}
