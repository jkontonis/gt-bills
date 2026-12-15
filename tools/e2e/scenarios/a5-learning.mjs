/**
 * A5. Learning: Ironbark's first invoice was coded and approved in A3 (Packaging, NCG). Its next invoice arrives already
 * coded the same way, so it can be approved without touching anything. What was learnt is in the database: the
 * supplier's usual coding for Ironbark (one line), and a rule per line for Wattle Creek (coded line by line in A4).
 */
import { accountId, addFiles, billIdOf, billInDb, boxValue, cents, db, openBill, openInbox, reading, toast, uploadRow } from "../lib.mjs";

export const id = "A5";
export const title = "Learning: the next invoice from a supplier arrives already coded";

export async function run(t) {
  const page = t.page;
  const want = reading("ironbark-next").invoices[0];
  const ironbark = (await db("reckon_suppliers", "select=list_id&name=eq.Ironbark%20Packaging%20Supplies"))[0]?.list_id;
  const packaging = await accountId("Cost of Goods Sold:Packaging");

  // what was learnt from approving INV-20418, before the next one arrives
  const [usual] = await db("supplier_settings", `select=line_mode,default_account_list_id,default_tax_code&supplier_list_id=eq.${encodeURIComponent(ironbark)}`);
  t.equal([usual?.line_mode, usual?.default_account_list_id], ["summary", packaging], "the database learnt Ironbark's usual coding: one line, to Packaging");

  await openInbox(page, "check");
  await t.must("Ironbark's next invoice is added", () => addFiles(page, ["ironbark-next"]));
  await t.see(uploadRow(page, "ironbark-next.pdf").getByText("Ready to check", { exact: true }), "it is read: Ready to check");
  await t.must("INV-20502 opens", () => openBill(page, want.invoice_number));
  const billId = billIdOf(page);
  t.state.ironbarkNext = billId;

  // already coded, before anyone touches it
  t.equal(await boxValue(page, "Supplier"), "Ironbark Packaging Supplies", "the supplier is Ironbark");
  await t.see(page.getByRole("button", { name: "One line", pressed: true }), "it is coded as one line, as last time");
  t.equal(await boxValue(page, "Line 1: account"), "5020 · Cost of Goods Sold:Packaging", "line 1 already has the Packaging account chosen last time");
  t.equal(await boxValue(page, "Line 1: tax code"), "NCG", "and the NCG tax code chosen last time");
  t.equal(await boxValue(page, "Line 1: amount excluding GST"), "1,263.60", "for the invoice's subtotal");
  await t.see(page.getByRole("region", { name: "Checks", exact: true }).getByText("Nothing to fix or confirm"), "Checks: Nothing to fix or confirm");
  await t.see(page.getByRole("button", { name: "Save", exact: true }).and(page.locator(":disabled")), "nothing has been changed, so there is nothing to save");
  await t.shot(page, "arrived-coded");

  // approved as it arrived: nothing typed, nothing chosen
  await page.getByRole("button", { name: /^Approve and (next|close)$/ }).click();
  await t.see(toast(page, /^Approved\./), "approved without changing anything");
  await t.step("the screen moves on", () => page.waitForURL((u) => !u.pathname.endsWith(billId), { timeout: 20_000 }));
  const held = await billInDb(billId);
  t.equal(held.status, "approved", "the database holds it approved");
  t.equal(held.lines.map((l) => [l.amount_ex_cents, l.gst_cents, l.tax_code, l.account_list_id]), [[cents(want.subtotal_ex_gst), cents(want.gst_total), "NCG", packaging]],
    "as one line: 1,263.60 + 126.36 GST, NCG, Packaging");
  const events = await db("bill_events", `select=type&bill_id=eq.${billId}&order=created_at`);
  t.check(!events.some((e) => e.type === "edited"), "and nobody changed it first", events.map((e) => e.type).join(", "));

  // Wattle Creek was coded line by line: a rule for each kind of line
  const wattle = (await db("reckon_suppliers", "select=list_id&name=eq.Wattle%20Creek%20Growers"))[0]?.list_id;
  const rules = await db("supplier_line_rules", `select=match_text,account_list_id,tax_code&supplier_list_id=eq.${encodeURIComponent(wattle)}&order=match_text`);
  const birds = rules.filter((r) => r.match_text.includes("live broilers"));
  t.check(birds.length > 0 && birds.every((r) => r.tax_code === "NCF"), "the database learnt Wattle Creek's birds are GST-free (NCF)", JSON.stringify(rules));
  t.check(rules.some((r) => r.match_text.includes("catching crew") && r.tax_code === "NCG"), "and its catching crew carries GST (NCG)", JSON.stringify(rules.map((r) => r.match_text)));
}
