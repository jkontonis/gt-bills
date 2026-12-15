/**
 * A9. A poultry farm's weekly invoice (Red Gum, not yet in Reckon): live birds GST-free, only the cartons carry GST, and
 * the invoice marks only the cartons. Week 1 asks about the birds once; once that coding is remembered, week 2 goes
 * through with nothing to tick; week 3 carries a "balance brought forward" line, which is still asked about, and the
 * person takes it off.
 */
import {
  accountId, addFiles, billIdOf, billInDb, billLines, boxMoney, boxValue, cents, codeLine, openBill, openInbox, reading, reckonHolds, toast,
  uploadRow,
} from "../lib.mjs";

export const id = "A9";
export const title = "A poultry farm's weekly invoice: birds GST-free, cartons with GST, learnt once";

const checksOf = (page) => page.getByRole("region", { name: "Checks", exact: true });
const approveNext = (page) => page.getByRole("button", { name: /^Approve and (next|close)$/ });

async function arrive(t, sample) {
  const page = t.page;
  const want = reading(sample).invoices[0];
  await openInbox(page, "check");
  await t.must(`${sample}.pdf is added`, () => addFiles(page, [sample]));
  await t.see(uploadRow(page, `${sample}.pdf`).getByText("Ready to check", { exact: true }), `${sample}.pdf is read`);
  await t.must(`${want.invoice_number} opens`, () => openBill(page, want.invoice_number));
  return { want, billId: billIdOf(page) };
}

export async function run(t) {
  const page = t.page;
  const liveBirds = await accountId("Cost of Goods Sold:Live Birds");
  const packaging = await accountId("Cost of Goods Sold:Packaging");

  // --- week 1: a new supplier; the birds are asked about once ---------------------------------------------------------
  {
    const { want, billId } = await arrive(t, "redgum-week-1");
    await page.getByRole("button", { name: "Not in Reckon yet? Add supplier" }).click();
    const dialog = page.getByRole("dialog", { name: "Add a supplier to Reckon" });
    const abn = dialog.getByLabel(/^ABN/);
    if ((await abn.inputValue()) === "") await abn.fill(want.supplier_abn);
    await dialog.getByRole("button", { name: "Add to Reckon" }).click();
    await t.see(toast(page, `${want.supplier_name} was added to Reckon.`), "week 1: Red Gum is added to Reckon from the review screen");
    t.check((await reckonHolds()).vendors.some((v) => v.name === want.supplier_name), "  and the company file has it");

    await page.getByRole("button", { name: "Every line" }).click();
    await t.see(toast(page, "The bill now has every line from the document."), "week 1: Every line brings the birds and the cartons across");
    await t.step("week 1: two lines", () => t.until(async () => (await billLines(page).count()) === 2, "two lines"));
    t.equal([await boxValue(page, "Line 1: amount excluding GST"), await boxValue(page, /^Line 1: GST/)], [boxMoney(cents(want.lines[0].amount)), "0.00"], "week 1: the birds carry no GST");
    t.equal([await boxValue(page, "Line 2: amount excluding GST"), await boxValue(page, /^Line 2: GST/)], [boxMoney(cents(want.lines[1].amount)), boxMoney(cents(want.gst_total))], "week 1: the cartons carry all the GST");
    await codeLine(page, 1, "live", "Cost of Goods Sold:Live Birds", "NCF");
    await codeLine(page, 2, "packag", "Cost of Goods Sold:Packaging", "NCG");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await t.see(toast(page, "Saved."), "week 1: saved");
    // nothing on the invoice says the birds are GST-free: the first time, a person says so
    const asked = checksOf(page).getByRole("checkbox", { name: /Live broilers, batch 51.*treated as GST-free.*Nothing read from the document marks that line as GST-free/ });
    await t.see(asked, "week 1: Please confirm asks whether the birds really are GST-free, since nothing on the invoice says so");
    await t.shot(page, "week-1-asked");
    await asked.check();
    await t.see(checksOf(page).getByText("All confirmed"), "week 1: ticked, All confirmed");
    await approveNext(page).click();
    await t.see(toast(page, /^Approved\./), "week 1: approved");
    const held = await billInDb(billId);
    t.equal(held.lines.map((l) => [l.account_list_id, l.tax_code, Number(l.gst_cents)]), [[liveBirds, "NCF", 0], [packaging, "NCG", cents(want.gst_total)]], "week 1: the database holds the birds on Live Birds, NCF, and the cartons on Packaging, NCG");
  }

  // --- week 2: nothing to tick -----------------------------------------------------------------------------------------
  {
    const { want, billId } = await arrive(t, "redgum-week-2");
    await t.see(page.getByRole("button", { name: "Every line", pressed: true }), "week 2: arrives coded line by line, as last week");
    t.equal([await boxValue(page, "Line 1: account"), await boxValue(page, "Line 1: tax code")], ["5010 · Cost of Goods Sold:Live Birds", "NCF"], "week 2: the birds are already on Live Birds, NCF");
    t.equal([await boxValue(page, "Line 2: account"), await boxValue(page, "Line 2: tax code")], ["5020 · Cost of Goods Sold:Packaging", "NCG"], "week 2: the cartons are already on Packaging, NCG");
    await t.see(checksOf(page).getByText("Nothing to fix or confirm"), "week 2: Checks: Nothing to fix or confirm (nothing to tick)");
    t.equal(await checksOf(page).getByRole("checkbox").count(), 0, "week 2: not a single tick box");
    await t.shot(page, "week-2-nothing-to-tick");
    await approveNext(page).click();
    await t.see(toast(page, /^Approved\./), "week 2: approved as it arrived");
    const held = await billInDb(billId);
    t.equal([held.status, held.acknowledged_warnings, held.total_cents], ["approved", [], cents(want.total_inc_gst)], "week 2: the database holds it approved with nothing ticked");
  }

  // --- week 3: a balance brought forward is still asked about ---------------------------------------------------------
  {
    const { want, billId } = await arrive(t, "redgum-week-3");
    await t.step("week 3: three lines, the third the balance brought forward", () => t.until(async () => (await billLines(page).count()) === 3, "three lines"));
    t.equal(await boxValue(page, "Line 3: description"), "Balance brought forward, invoice RG-1043", "week 3: line 3 is the balance brought forward");
    t.equal([await boxValue(page, "Line 1: account"), await boxValue(page, "Line 1: tax code")], ["5010 · Cost of Goods Sold:Live Birds", "NCF"], "week 3: the birds are coded as learnt");
    const asked = checksOf(page).getByRole("checkbox", { name: /Balance brought forward, invoice RG-1043/ });
    await t.see(asked, "week 3: Please confirm asks about the balance brought forward");
    const words = await asked.getAttribute("id").then((id) => page.locator(`label[for="${id}"]`).innerText());
    t.check(/owed on an earlier invoice/.test(words), "  saying it may be owed on an earlier invoice", words);
    t.check(!/Live broilers/.test(await checksOf(page).innerText()), "week 3: the birds are not asked about");
    await t.shot(page, "week-3-balance-asked");

    // the right thing: take the balance off (it is on invoice RG-1043, already approved)
    await page.getByRole("button", { name: "Remove line 3" }).click();
    const sub = cents(want.subtotal_ex_gst) - cents(want.lines[2].amount);
    const total = cents(want.total_inc_gst) - cents(want.lines[2].amount);
    await page.locator("#bill-subtotal").fill(boxMoney(sub));
    await page.locator("#bill-total").fill(boxMoney(total));
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await t.see(toast(page, "Saved."), "week 3: with the balance taken off and the totals corrected, saved");
    await t.see(checksOf(page).getByText("Nothing to fix or confirm"), "week 3: nothing left to fix or confirm");
    await t.shot(page, "week-3-balance-removed");
    await approveNext(page).click();
    await t.see(toast(page, /^Approved\./), "week 3: approved");
    const held = await billInDb(billId);
    t.equal([held.status, held.subtotal_cents, held.gst_cents, held.total_cents, held.lines.length], ["approved", sub, cents(want.gst_total), total, 2],
      "week 3: the database holds it without the balance: two lines, the totals less 1,250.00");
  }
}
