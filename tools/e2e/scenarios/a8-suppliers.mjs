/**
 * A8. The supplier list and one supplier's screen. The list shows what has been learnt; a supplier's usual coding is
 * set on its own screen (Mallee Transport: every line, to Freight:Inbound), and the next document read from that
 * supplier (mallee-freight.pdf) arrives coded that way. A supplier clicked the moment the list appears opens (with the
 * React that Next 15.5 shipped, that click was lost about 1 time in 3: see A10, which does the same for tabs and
 * searches).
 */
import { APP, accountId, addFiles, billIdOf, billInDb, billLines, boxValue, db, openBill, openInbox, reading, toast, uploadRow } from "../lib.mjs";

export const id = "A8";
export const title = "The supplier list, one supplier's usual coding, and the next document using it";

export async function run(t) {
  const page = t.page;
  await page.getByRole("link", { name: "Suppliers", exact: true }).first().click();
  await t.must("Suppliers opens from the menu", async () => {
    await page.waitForURL(/\/suppliers$/);
    await page.getByRole("heading", { level: 1, name: "Suppliers" }).waitFor();
  });
  const rowOf = (name) => page.getByRole("row").filter({ has: page.getByRole("link", { name, exact: true }) });

  // what has been learnt so far shows in the list
  await t.see(rowOf("Ironbark Packaging Supplies").getByText("One line", { exact: true }), "Ironbark: One line");
  await t.see(rowOf("Ironbark Packaging Supplies").getByText(/Cost of Goods Sold:Packaging/), "  to Packaging, as learnt when its bills were approved");
  await t.see(rowOf("Wattle Creek Growers").getByText("Every line", { exact: true }), "Wattle Creek: Every line");
  await t.see(rowOf("Mallee Transport & Logistics").getByText("Nothing saved yet"), "Mallee Transport: Nothing saved yet");
  await t.see(rowOf("Kookaburra Cold Storage Pty Ltd"), "Kookaburra, added from a review screen, is in the list");
  await t.shot(page, "suppliers");

  // search by name, by ABN; the coded ones
  const search = page.getByLabel("Search suppliers by name or ABN");
  await search.fill("mallee");
  await t.see(page.getByRole("status").filter({ hasText: /^1 match$/ }), "searching \"mallee\": 1 match");
  await search.fill("43 111 222 333");
  await t.see(page.getByRole("status").filter({ hasText: /^1 match$/ }), "searching Mallee's ABN: 1 match");
  await t.see(rowOf("Mallee Transport & Logistics"), "  and it is Mallee Transport");
  await page.getByRole("button", { name: "Clear the search" }).click();
  await page.getByRole("button", { name: /^With coding saved/ }).click();
  const coded = await db("supplier_settings", "select=supplier_list_id");
  await t.see(page.getByRole("status").filter({ hasText: `${coded.length} matches` }), `With coding saved shows the ${coded.length} suppliers the database has coding for`);
  t.check((await rowOf("Mallee Transport & Logistics").count()) === 0, "  and Mallee is not among them");
  await page.getByRole("button", { name: /^All/ }).click();

  // Wattle Creek's screen shows the rules learnt in A4
  await rowOf("Wattle Creek Growers").getByRole("link").click();
  await page.getByRole("heading", { level: 1, name: "Wattle Creek Growers" }).waitFor();
  const rules = page.getByRole("region", { name: "Learnt line rules" });
  const [birdsRule] = await db("supplier_line_rules", "select=match_text&match_text=like.live*&order=match_text");
  await t.see(rules.getByRole("row").filter({ hasText: birdsRule?.match_text ?? "live broilers" }).getByRole("cell").nth(1).filter({ hasText: /Live Birds/ }), `Wattle Creek's screen lists the rule "${birdsRule?.match_text}", to Live Birds`);
  await t.shot(page, "wattle-rules");

  // a supplier clicked the moment the list appears opens, every time (it used to stay on the list about 1 time in 3)
  let lost = 0;
  for (let i = 0; i < 10; i++) {
    await page.goto(`${APP}/suppliers`);
    await rowOf("Ironbark Packaging Supplies").getByRole("link").click();
    const opened = await page.getByRole("heading", { level: 1, name: "Ironbark Packaging Supplies" }).waitFor({ timeout: 10_000 }).then(() => true, () => false);
    if (!opened) lost++;
  }
  t.check(lost === 0, "a supplier clicked the moment the list appears opens (10 times out of 10)", `${lost} of 10 clicks left the list showing`);

  // Mallee: set its usual coding. Back to the list with the link at the top, and straight on to Mallee.
  await page.getByRole("link", { name: "All suppliers" }).click();
  await page.getByRole("heading", { level: 1, name: "Suppliers" }).waitFor();
  await rowOf("Mallee Transport & Logistics").getByRole("link").click();
  await t.must("Mallee Transport's screen opens", () => page.getByRole("heading", { level: 1, name: "Mallee Transport & Logistics" }).waitFor());
  await t.see(page.getByText("Nothing has been saved for this supplier yet."), "it says nothing has been saved for it yet");
  await page.getByRole("radio", { name: /^Every line/ }).check();
  const account = page.getByRole("combobox", { name: "Usual account" });
  await account.click();
  await account.fill("inbound");
  await page.getByRole("option").filter({ hasText: "Freight:Inbound" }).first().click();
  await page.getByLabel("Tax code when the invoice does not say").selectOption("NCG");
  await t.see(page.getByText("Not saved yet."), "changes not yet saved are marked Not saved yet.");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await t.see(toast(page, "Saved. The next bill read for this supplier will use it."), "Save says the next bill read for this supplier will use it");
  await t.see(page.getByText("Everything is saved."), "and Everything is saved.");
  await t.shot(page, "mallee-coding");
  const mallee = (await db("reckon_suppliers", "select=list_id&name=eq.Mallee%20Transport%20%26%20Logistics"))[0]?.list_id;
  const inbound = await accountId("Freight:Inbound");
  const [saved] = await db("supplier_settings", `select=line_mode,default_account_list_id,default_tax_code&supplier_list_id=eq.${encodeURIComponent(mallee)}`);
  t.equal(saved, { line_mode: "lines", default_account_list_id: inbound, default_tax_code: "NCG" }, "the database holds Mallee's usual coding: every line, Freight:Inbound, NCG");

  // the proof: Mallee's next document
  const want = reading("mallee-freight").invoices[0];
  await openInbox(page, "check");
  await t.must("Mallee's freight invoice is added", () => addFiles(page, ["mallee-freight"]));
  await t.see(uploadRow(page, "mallee-freight.pdf").getByText("Ready to check", { exact: true }), "it is read: Ready to check");
  await t.must("MTL-31107 opens", () => openBill(page, want.invoice_number));
  const billId = billIdOf(page);
  await t.see(page.getByRole("button", { name: "Every line", pressed: true }), "it arrives coded line by line, as saved for Mallee");
  t.equal(await billLines(page).count(), want.lines.length, `with its ${want.lines.length} lines`);
  for (let n = 1; n <= want.lines.length; n++) {
    t.equal([await boxValue(page, `Line ${n}: account`), await boxValue(page, `Line ${n}: tax code`)], ["6110 · Freight:Inbound", "NCG"], `line ${n} is on Freight:Inbound, NCG`);
  }
  await t.see(page.getByRole("region", { name: "Checks", exact: true }).getByText("Nothing to fix or confirm"), "Checks: Nothing to fix or confirm");
  await t.shot(page, "mallee-arrived-coded");
  await page.getByRole("button", { name: /^Approve and (next|close)$/ }).click();
  await t.see(toast(page, /^Approved\./), "approved as it arrived");
  await t.step("the screen moves on", () => page.waitForURL((u) => !u.pathname.endsWith(billId), { timeout: 20_000 }));
  const held = await billInDb(billId);
  t.equal(held.lines.map((l) => [l.account_list_id, l.tax_code]), want.lines.map(() => [inbound, "NCG"]), "the database holds both lines on Freight:Inbound, NCG");
}
