/**
 * A4. The other samples, each checked the way its oddity needs:
 *   mixed GST (Wattle Creek)       every line brought across; the birds GST-free, the rest with GST; coded with the mouse
 *   totals do not add up (O'Brien's) not approvable until the warning is ticked or the figures corrected: both routes,
 *                                   and this one is done with the keyboard (Tab order, typing into money boxes, Ctrl+S,
 *                                   Ctrl+Enter)
 *   a new supplier (Kookaburra)    added to Reckon from the review screen
 *   the credit note (Ironbark)     goes as a credit note
 *   the two Bass Coast bills       from the one file, both approved
 */
import {
  accountId, billIdOf, billInDb, billLines, boxMoney, boxValue, cents, codeLine, db, focusedId, openBill, openInbox, reading,
  reckonHolds, toast,
} from "../lib.mjs";

export const id = "A4";
export const title = "Every sample: mixed GST, totals that do not add up, a new supplier, a credit note";

const checksOf = (page) => page.getByRole("region", { name: "Checks", exact: true });
const approveButton = (page) => page.getByRole("button", { name: /^Approve( again)?$/ });

export async function run(t) {
  await mixedGst(t);
  await totalsMismatch(t);
  await newSupplier(t);
  await creditNote(t);
  await bassCoast(t);
}

// --- mixed GST, with the mouse ------------------------------------------------------------------------------------------
async function mixedGst(t) {
  const page = t.page;
  const want = reading("mixed-gst").invoices[0];
  await openInbox(page, "check");
  await t.must("Wattle Creek WCG-7731 opens", () => openBill(page, "WCG-7731"));
  t.state.mixedGst = billIdOf(page);
  t.equal(await boxValue(page, "Supplier"), "Wattle Creek Growers", "Supplier: Wattle Creek Growers");
  t.equal(
    [await page.locator("#bill-subtotal").inputValue(), await page.locator("#bill-gst").inputValue(), await page.locator("#bill-total").inputValue()],
    [boxMoney(cents(want.subtotal_ex_gst)), boxMoney(cents(want.gst_total)), boxMoney(cents(want.total_inc_gst))],
    "the printed totals are as on the document",
  );
  // one line for each GST treatment to start with: the GST-free birds and the rest
  const gstFree = want.lines.filter((l) => l.gst_treatment === "gst_free").reduce((s, l) => s + cents(l.amount), 0);
  const taxable = want.lines.filter((l) => l.gst_treatment === "taxable").reduce((s, l) => s + cents(l.amount), 0);
  const summary = [];
  for (let n = 1; n <= (await billLines(page).count()); n++) {
    summary.push([await boxValue(page, `Line ${n}: amount excluding GST`), await boxValue(page, `Line ${n}: tax code`)]);
  }
  t.equal(summary.sort(), [[boxMoney(gstFree), "NCF"], [boxMoney(taxable), "NCG"]].sort(), "as one line per GST treatment: the GST-free part on NCF, the rest on NCG");
  await t.shot(page, "mixed-one-line");

  await page.getByRole("button", { name: "Every line" }).click();
  await t.see(toast(page, "The bill now has every line from the document."), "Every line brings every line of the document across");
  await t.step(`there are ${want.lines.length} lines`, () => t.until(async () => (await billLines(page).count()) === want.lines.length, "the lines"));
  const accounts = {
    "Live broilers": ["live", "Cost of Goods Sold:Live Birds"],
    "Catching crew": ["labour", "Labour Hire"],
    "Live haul cartage": ["inbound", "Freight:Inbound"],
    "Module wash and sanitise": ["clean", "Cleaning & Hygiene"],
    "Weighbridge docket fee": ["inbound", "Freight:Inbound"],
  };
  for (const [i, line] of want.lines.entries()) {
    const n = i + 1;
    const free = line.gst_treatment === "gst_free";
    t.equal(
      [await boxValue(page, `Line ${n}: description`), await boxValue(page, `Line ${n}: amount excluding GST`), await boxValue(page, new RegExp(`^Line ${n}: GST`)), await boxValue(page, `Line ${n}: tax code`)],
      [line.description, boxMoney(cents(line.amount)), boxMoney(free ? 0 : Math.round(cents(line.amount) / 10)), free ? "NCF" : "NCG"],
      `line ${n} (${line.description}): as on the document, ${free ? "GST-free" : "with GST"}`,
    );
    const [typed, account] = accounts[Object.keys(accounts).find((k) => line.description.startsWith(k))];
    await codeLine(page, n, typed, account);
  }
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await t.see(toast(page, "Saved."), "Save says Saved.");
  await t.see(checksOf(page).getByText("Nothing to fix or confirm"), "Checks: Nothing to fix or confirm");
  await t.shot(page, "mixed-coded");
  await approveButton(page).click();
  await t.see(page.getByRole("status").filter({ hasText: "Ready to send" }), "Approve (and stay) shows the bill as Ready to send");
  const held = await billInDb(t.state.mixedGst);
  t.equal(held.status, "approved", "the database holds it as approved");
  t.equal(held.line_mode, "lines", "coded line by line");
  t.equal(held.lines.reduce((s, l) => s + Number(l.gst_cents), 0), cents(want.gst_total), "its lines' GST adds up to the GST printed, to the cent");
  t.equal(held.lines.filter((l) => l.tax_code === "NCF").map((l) => l.account_list_id), [await accountId("Cost of Goods Sold:Live Birds"), await accountId("Cost of Goods Sold:Live Birds")], "both lines of birds are GST-free, on Live Birds");
}

// --- totals that do not add up, with the keyboard -----------------------------------------------------------------------
async function totalsMismatch(t) {
  const page = t.page;
  const want = reading("totals-mismatch").invoices[0];
  const linesTotal = want.lines.reduce((s, l) => s + cents(l.amount), 0); // 107190
  const linesGst = Math.round(linesTotal / 10); // 10719
  await openInbox(page, "check");
  // from the list with the keyboard: the supplier's name in each row is a link
  await page.getByRole("link", { name: "O'Brien's Refrigeration" }).focus();
  await page.keyboard.press("Enter");
  await t.must("O'Brien's 8841 opens from the keyboard (Enter on its row)", async () => {
    await page.waitForURL(/\/bills\//);
    await page.getByRole("heading", { level: 1, name: /Ref No\. 8841/ }).waitFor();
  });
  const billId = billIdOf(page);
  t.state.totalsMismatch = billId;
  const checks = checksOf(page);
  const warning = checks.getByText(/The lines read from the document add up to \$1,179\.09 including GST, but the total here is \$1,119\.69: a difference of \$59\.40/);
  await t.see(warning, "Please confirm: the lines add up to $1,179.09 but the total is $1,119.69, a difference of $59.40");
  await t.see(checks.getByText(want.note), "and the reader's own note says the same");
  await t.shot(page, "mismatch-open");

  // the account, from the keyboard: type part of the name, Enter picks the first match
  await page.getByRole("combobox", { name: "Line 1: account" }).focus();
  await page.keyboard.type("repairs");
  await page.getByRole("option").filter({ hasText: "Repairs & Maintenance" }).first().waitFor();
  await page.keyboard.press("Enter");
  t.equal(await boxValue(page, "Line 1: account"), "6400 · Repairs & Maintenance", "typing \"repairs\" and Enter in the account box picks Repairs & Maintenance");
  t.equal(await boxValue(page, "Line 1: tax code"), "NCG", "the tax code is NCG");

  // still not approvable: the warning has not been ticked
  await t.see(approveButton(page).and(page.locator(":disabled")), "with the warning unticked, Approve is switched off");
  await t.see(page.getByRole("group", { name: "Actions for this bill" }).getByText(/confirm/i), "and the bar says there is something to confirm");

  // route 1: tick it (Space on the box). The reader was also unsure of the document and left a note: two more ticks.
  const ticks = checks.getByRole("checkbox");
  t.equal(await ticks.count(), 3, "three things to confirm: the totals, the reader not being confident, and the reader's note");
  const tick = ticks.first();
  await tick.focus();
  await page.keyboard.press("Space");
  t.check(await tick.isChecked(), "Space ticks the totals warning");
  await t.see(page.getByRole("group", { name: "Actions for this bill" }).getByText("Tick the 2 items under Please confirm first."), "the bar says which are left: the 2 other items");
  for (const n of [1, 2]) {
    await ticks.nth(n).focus();
    await page.keyboard.press("Space");
  }
  await t.see(approveButton(page).and(page.locator(":enabled")), "all three ticked, Approve is switched on");
  await approveButton(page).click();
  await t.see(page.getByRole("status").filter({ hasText: "Ready to send" }), "approved with the warnings ticked: Ready to send");
  let held = await billInDb(billId);
  t.check(held.status === "approved" && held.acknowledged_warnings.length === 3 && held.acknowledged_warnings.some((k) => k.startsWith("reading_lines_mismatch")),
    "the database holds it approved, with the three warnings ticked", JSON.stringify([held.status, held.acknowledged_warnings]));

  // then the person thinks better of it: take the approval back and correct the figures instead
  await page.getByRole("button", { name: "Change it" }).click();
  await t.see(approveButton(page), "Change it takes the approval back");
  t.equal((await billInDb(billId)).status, "needs_review", "and the bill is back to be checked");
  const totalsTick = checks.getByRole("checkbox", { name: /^The lines read from the document add up to/ });
  if (await totalsTick.isChecked()) {
    await totalsTick.focus();
    await page.keyboard.press("Space");
  }
  await t.see(approveButton(page).and(page.locator(":disabled")), "with the totals warning unticked, Approve is switched off again");

  // route 2: the right figures, typed in. Tab goes subtotal, GST, total.
  await page.locator("#bill-subtotal").focus();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("1071.9");
  await page.keyboard.press("Tab");
  t.equal(await focusedId(page), "bill-gst", "Tab from the subtotal goes to the GST box");
  t.equal(await page.locator("#bill-subtotal").inputValue(), boxMoney(linesTotal), "the subtotal box tidies 1071.9 to 1,071.90 on leaving it");
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("107.19");
  await page.keyboard.press("Tab");
  t.equal(await focusedId(page), "bill-total", "Tab from the GST box goes to the total");
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("$1,179.09");
  await page.keyboard.press("Tab");
  t.equal(await page.locator("#bill-total").inputValue(), boxMoney(linesTotal + linesGst), "the total box takes $1,179.09 as typed");
  // the one line, too
  const amount = page.getByLabel("Line 1: amount excluding GST", { exact: true });
  await amount.focus();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("1071.90");
  await page.keyboard.press("Tab");
  t.check((await focusedId(page)).endsWith("-gst"), "Tab from a line's amount goes to its GST", await focusedId(page));
  t.equal(await boxValue(page, /^Line 1: GST/), boxMoney(linesGst), "the line's GST is worked out from NCG: 107.19");
  await page.keyboard.press("ControlOrMeta+s");
  await t.see(toast(page, "Saved."), "Ctrl+S saves");
  await t.gone(warning, "with the figures right, the warning has gone");
  await t.see(approveButton(page).and(page.locator(":enabled")), "and Approve is on without ticking it");
  await t.shot(page, "mismatch-corrected");
  await page.keyboard.press("ControlOrMeta+Enter");
  await t.see(toast(page, /^Approved\./), "Ctrl+Enter approves");
  await t.step("and opens the next bill", () => page.waitForURL((u) => !u.pathname.endsWith(billId), { timeout: 20_000 }));
  held = await billInDb(billId);
  t.equal([held.status, held.subtotal_cents, held.gst_cents, held.total_cents], ["approved", linesTotal, linesGst, linesTotal + linesGst], "the database holds the corrected figures, approved");
  t.equal(held.lines.map((l) => [l.amount_ex_cents, l.gst_cents, l.tax_code, l.account_list_id]), [[linesTotal, linesGst, "NCG", await accountId("Repairs & Maintenance")]], "one line: 1,071.90 + 107.19 GST, NCG, Repairs & Maintenance");
  t.check(held.acknowledged_warnings.length === 2 && !held.acknowledged_warnings.some((k) => k.startsWith("reading_lines_mismatch")),
    "the totals warning was not ticked the second time (only the reader's two)", JSON.stringify(held.acknowledged_warnings));
}

// --- a supplier Reckon does not have yet ---------------------------------------------------------------------------------
async function newSupplier(t) {
  const page = t.page;
  const want = reading("new-supplier").invoices[0];
  await openInbox(page, "check");
  await t.see(page.getByRole("row").filter({ hasText: "KCS-5521" }).getByText("No supplier yet"), "the inbox shows KCS-5521 with No supplier yet");
  await t.must("Kookaburra KCS-5521 opens", () => openBill(page, "KCS-5521"));
  const billId = billIdOf(page);
  t.state.newSupplier = billId;
  await t.see(page.getByRole("heading", { level: 1, name: `${want.supplier_name} · Ref No. KCS-5521` }), "the heading gives the supplier's name as printed");
  t.equal(await boxValue(page, "Supplier"), "", "the Supplier box is empty: no supplier in Reckon is chosen");
  await t.see(page.getByRole("group", { name: "Actions for this bill" }).getByText("Choose the supplier first."), "the bar says to choose the supplier first");
  await t.see(page.locator("#bill-printed").getByText(want.supplier_name, { exact: true }), "under it, the name on the document");
  const before = (await reckonHolds()).vendors.length;

  await page.getByRole("button", { name: "Not in Reckon yet? Add supplier" }).click();
  const dialog = page.getByRole("dialog", { name: "Add a supplier to Reckon" });
  await t.see(dialog, "Add supplier opens a dialog named Add a supplier to Reckon");
  await t.see(dialog.getByText("This creates the supplier in Reckon straight away"), "which warns that it creates the supplier in Reckon straight away");
  t.equal(await dialog.getByLabel("Supplier name").inputValue(), want.supplier_name, "the name is filled in from the document");
  const abn = dialog.getByLabel(/^ABN/);
  if ((await abn.inputValue()) === "") await abn.fill(want.supplier_abn.replace(/ /g, ""));
  await t.shot(page, "add-supplier");
  await dialog.getByRole("button", { name: "Add to Reckon" }).click();
  await t.see(toast(page, `${want.supplier_name} was added to Reckon.`), "it says the supplier was added to Reckon");
  await t.gone(dialog, "the dialog closes");
  t.equal(await boxValue(page, "Supplier"), want.supplier_name, "and the new supplier is chosen on the bill");
  const vendors = (await reckonHolds()).vendors;
  const made = vendors.filter((v) => v.name === want.supplier_name);
  t.check(vendors.length === before + 1 && made.length === 1, "Reckon's company file now has the supplier, once", `${before} suppliers before, ${vendors.length} after; ${made.length} called ${want.supplier_name}`);
  t.state.kookaburraListId = made[0]?.listId;

  await codeLine(page, 1, "inbound", "Freight:Inbound", "NCG");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await t.see(toast(page, "Saved."), "Save says Saved.");
  await t.see(checksOf(page).getByText("Nothing to fix or confirm"), "Checks: Nothing to fix or confirm");
  await approveButton(page).click();
  await t.see(page.getByRole("status").filter({ hasText: "Ready to send" }), "approved: Ready to send");
  const held = await billInDb(billId);
  t.equal([held.status, held.supplier_list_id], ["approved", made[0]?.listId], "the database holds it approved, for the supplier just added to Reckon");
  const supplierRow = await db("reckon_suppliers", `select=name&list_id=eq.${encodeURIComponent(made[0]?.listId ?? "")}`);
  t.equal(supplierRow.map((r) => r.name), [want.supplier_name], "and the app's copy of the supplier list has it too");
}

// --- the credit note ------------------------------------------------------------------------------------------------------
async function creditNote(t) {
  const page = t.page;
  const want = reading("credit-note").invoices[0];
  await openInbox(page, "check");
  await t.see(page.getByRole("row").filter({ hasText: "CN-0977" }).getByText("Credit note", { exact: true }), "the inbox marks CN-0977 as a credit note");
  await t.must("Ironbark CN-0977 opens", () => openBill(page, "CN-0977"));
  const billId = billIdOf(page);
  t.state.creditNote = billId;
  await t.see(page.getByRole("group", { name: "What kind of document this is" }).getByRole("button", { name: "Credit note", pressed: true }), "it is marked Credit note");
  await t.see(page.getByText(/Reckon records it as a Bill Credit\./), "and says Reckon records it as a Bill Credit");
  t.equal(await page.locator("#bill-total").inputValue(), boxMoney(cents(want.total_inc_gst)), "the total is as printed, 122.10");
  await codeLine(page, 1, "packag", "Cost of Goods Sold:Packaging", "NCG");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await t.see(toast(page, "Saved."), "Save says Saved.");
  // the reader noted which invoice it credits: that is for the person to see and tick
  const note = checksOf(page).getByRole("checkbox", { name: `The reader left a note about this document: ${want.note}` });
  await t.see(note, "Please confirm: the reader's note says which invoice it credits");
  await note.check();
  await t.see(checksOf(page).getByText("All confirmed"), "ticked: Checks says All confirmed");
  await t.shot(page, "credit-note");
  await approveButton(page).click();
  await t.see(page.getByRole("status").filter({ hasText: "Ready to send" }), "approved: Ready to send");
  const held = await billInDb(billId);
  t.equal([held.status, held.doc_type, held.total_cents], ["approved", "credit", cents(want.total_inc_gst)], "the database holds it approved, as a credit, for 122.10");
}

// --- the two bills from one file ------------------------------------------------------------------------------------------
async function bassCoast(t) {
  const page = t.page;
  for (const ref of ["BCE-88120431", "BCE-88120432"]) {
    await openInbox(page, "check");
    await t.must(`Bass Coast ${ref} opens`, () => openBill(page, ref));
    t.state[ref] = billIdOf(page);
    await codeLine(page, 1, "electric", "Utilities:Electricity", "NCG");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await t.see(toast(page, "Saved."), `${ref}: saved`);
    await approveButton(page).click();
    await t.see(page.getByRole("status").filter({ hasText: "Ready to send" }), `${ref}: approved`);
  }
  await openInbox(page, "check");
  await t.see(page.getByText("Nothing to check", { exact: true }), "To check is empty: every sample has been checked");
  await t.see(page.getByRole("link", { name: /^Ready to send\s*7$/ }), "and Ready to send has seven");
}
