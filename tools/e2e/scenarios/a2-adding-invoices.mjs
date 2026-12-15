/**
 * A2. Adding invoices: the samples, some through the Add invoices button and some dragged onto the page. They are read
 * while the person watches, without reloading; the statement ends up under the files that did not become a bill as
 * "not an invoice"; the PDF holding two invoices becomes two bills; the same file added again is refused in plain words.
 *
 * The samples added later (ironbark-next, mallee-freight, redgum-week-*) are added by the scenarios they belong to: each
 * is there to arrive after something has been learnt.
 */
import { addFiles, billRow, db, dragFilesOver, dropFiles, openInbox, reading, uploadRow } from "../lib.mjs";

export const id = "A2";
export const title = "Adding invoices: button, drag and drop, statement, two in one file, the same file twice";

/** The bills these samples make, by Ref No. A3 onwards open them from the inbox. */
export const ADDED = ["simple-gst", "statement", "two-invoices", "totals-mismatch", "mixed-gst", "new-supplier", "credit-note"];

export async function run(t) {
  const page = t.page;
  await openInbox(page, "check");
  // a mark in the page: if it is still there at the end, the page was never reloaded
  await page.evaluate(() => { window.__e2eNoReload = "still the same page"; });

  // --- through the Add invoices button --------------------------------------------------------------------------------
  await t.must("the Add invoices button opens the file picker", () => addFiles(page, ["simple-gst", "statement", "two-invoices", "totals-mismatch"]));
  await t.see(page.getByRole("heading", { name: "Adding your files" }), "the inbox lists the files as they are added");
  await t.see(page.getByRole("region", { name: "Adding your files" }).getByText(/^\d of 4 done$/), "with how many are done so far");
  await t.see(page.getByRole("region", { name: /your files|you added/ }).getByText("Reading", { exact: true }), "a file shows as Reading while it is read");
  await t.shot(page, "reading");
  await t.see(page.getByRole("heading", { name: "Files you added" }), "when all four are done the list says Files you added");
  await t.see(page.getByRole("region", { name: "Files you added" }).getByText("4 files", { exact: true }), "and counts four files");

  const simple = uploadRow(page, "simple-gst.pdf");
  await t.see(simple.getByText("Ready to check", { exact: true }), "simple-gst.pdf: Ready to check");
  await t.see(simple.getByText("Read. One bill is ready to check against the original."), "simple-gst.pdf: says one bill is ready to check");
  await t.see(simple.getByRole("link", { name: "Check it" }), "simple-gst.pdf: with a Check it link");

  const statement = uploadRow(page, "statement.pdf");
  await t.see(statement.getByText("Not an invoice", { exact: true }), "statement.pdf: Not an invoice");
  await t.see(statement.getByText("Looks like: statement of account. No bill was made from it."), "statement.pdf: says what it looks like and that no bill was made");
  await t.see(statement.getByRole("button", { name: /Remove/ }), "statement.pdf: can be removed");

  const two = uploadRow(page, "two-invoices.pdf");
  await t.see(two.getByText("2 invoices found in this file. Each one is its own bill to check."), "two-invoices.pdf: says two invoices were found");
  await t.see(two.getByRole("link", { name: "Check them" }), "two-invoices.pdf: with a Check them link");
  await t.see(uploadRow(page, "totals-mismatch.pdf").getByText("Ready to check", { exact: true }), "totals-mismatch.pdf: Ready to check");

  // the bills list fills in by itself
  for (const ref of ["INV-20418", "BCE-88120431", "BCE-88120432", "8841"]) {
    await t.see(billRow(page, ref), `the To check list shows ${ref} without a reload`);
  }
  t.check(!(await billRow(page, "Mallee").count()), "and no bill for the statement");

  // --- dragged onto the page ------------------------------------------------------------------------------------------
  const drag = await dragFilesOver(page, ["mixed-gst", "new-supplier", "credit-note"]);
  // the sign is drawn by the stylesheet over the whole page (body.dropzone-active::after), so it is read from there
  const sign = () => page.evaluate(() => (document.body.classList.contains("dropzone-active") ? getComputedStyle(document.body, "::after").content : ""));
  await t.step("dragging files over the page covers it with Drop invoices here", () => t.until(async () => (await sign()).includes("Drop invoices here"), "the drop sign"));
  await t.shot(page, "dragging");
  await dropFiles(page, drag);
  await t.step("the drop sign goes once they are dropped", () => t.until(async () => (await sign()) === "", "the drop sign gone"));
  for (const [file, ref] of [["mixed-gst.pdf", "WCG-7731"], ["new-supplier.pdf", "KCS-5521"], ["credit-note.pdf", "CN-0977"]]) {
    await t.see(uploadRow(page, file).getByText("Ready to check", { exact: true }), `${file} (dropped): Ready to check`);
    await t.see(billRow(page, ref), `the To check list shows ${ref}`);
  }
  await t.see(page.getByRole("link", { name: /^To check\s*7$/ }), "the To check tab counts seven bills");
  t.equal(await page.evaluate(() => window.__e2eNoReload), "still the same page", "all of it happened without reloading the page");
  await t.shot(page, "all-read");

  // --- what the database holds ----------------------------------------------------------------------------------------
  const docs = await db("documents", "select=file_name,status,kind_note&order=file_name");
  t.equal(docs.map((d) => `${d.file_name}:${d.status}`), [
    "credit-note.pdf:read", "mixed-gst.pdf:read", "new-supplier.pdf:read", "simple-gst.pdf:read", "statement.pdf:no_bill", "totals-mismatch.pdf:read", "two-invoices.pdf:read",
  ], "the database holds each file once: six read, the statement as no bill");
  const twoDoc = await db("documents", "select=id&file_name=eq.two-invoices.pdf");
  const twoBills = await db("bills", `select=ref_number,page_from,page_to,total_cents&document_id=eq.${twoDoc[0]?.id}&order=page_from`);
  const want = reading("two-invoices").invoices;
  t.equal(twoBills.map((b) => [b.ref_number, b.page_from, b.total_cents]), want.map((i) => [i.invoice_number, i.page_from, Math.round(i.total_inc_gst * 100)]),
    "the two-invoice file made two bills, one per invoice, with their own pages and totals");

  // --- the same file again -------------------------------------------------------------------------------------------
  const checkIt = await simple.getByRole("link", { name: "Check it" }).getAttribute("href");
  await t.must("the same file can be picked again", () => addFiles(page, ["simple-gst"]));
  const dup = page.getByRole("region", { name: "Files you added" }).getByRole("listitem").filter({ hasText: "Already added" });
  await t.see(dup, "adding simple-gst.pdf again shows Already added");
  await t.see(dup.getByText(/^This exact file was added by you on \d{1,2} \w{3}( \d{4})?(, \d{1,2}:\d{2} [ap]m)?\./), "it says plainly that this exact file was added by you, and when");
  t.equal(await dup.getByRole("link", { name: "Open its bill" }).getAttribute("href").catch(() => null), checkIt, "it links to the bill already made from it");
  await t.see(dup.getByRole("button", { name: "Add it again anyway" }), "it offers to add it again anyway");
  await t.shot(page, "already-added");
  await dup.getByRole("button", { name: "Skip" }).click();
  await t.gone(page.getByRole("region", { name: "Files you added" }).getByText("Already added", { exact: true }), "Skip takes it off the list");
  t.equal((await db("documents", "select=id&file_name=eq.simple-gst.pdf")).length, 1, "and nothing more was stored");
  t.equal((await db("bills", "select=id&invoice_number=eq.INV-20418")).length, 1, "and no second bill was made");

  // --- after a reload: the statement is still there to deal with ------------------------------------------------------
  await page.reload();
  const attention = page.getByRole("region", { name: "Files that need attention" });
  await t.see(attention.getByText("1 file did not become a bill"), "after a reload, Files that need attention says one file did not become a bill");
  await t.see(attention.getByRole("listitem").filter({ hasText: "statement.pdf" }).getByText("Not an invoice", { exact: true }), "and it is the statement, as Not an invoice");
  await t.see(page.getByRole("link", { name: /^To check\s*7$/ }), "the seven bills are still to check");
  await t.shot(page, "after-reload");
}
