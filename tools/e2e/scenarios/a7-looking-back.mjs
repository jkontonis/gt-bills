/**
 * A7. Looking back: a bill that is in Reckon opens read-only, says when it went in and who approved and sent it, gives
 * Reckon's transaction ID for it, and still shows the original document. The In Reckon tab is searched by supplier
 * and by Ref No.
 */
import { billInDb, billRow, inked, openBill, openInbox, originalPage, reckonHolds } from "../lib.mjs";

export const id = "A7";
export const title = "Looking back: a bill in Reckon, and searching for one";

export async function run(t) {
  const page = t.page;
  await openInbox(page, "done");
  await t.must("INV-20418 opens from In Reckon", () => openBill(page, "INV-20418"));
  const bill = await billInDb(t.state.simpleGst);
  const txn = (await reckonHolds()).bills.find((x) => x.refNumber === "INV-20418");

  const notice = page.getByRole("status").filter({ hasText: "Created in Reckon" });
  await t.see(notice, "a green notice says it was created in Reckon");
  const words = (await notice.first().innerText()).replace(/\s+/g, " ");
  t.check(/Created in Reckon on \d{1,2} \w{3}, \d{1,2}:\d{2} [ap]m/.test(words), "with the day and time it went in", words);
  t.check(!!txn && words.includes(`as transaction ${txn.txnId}.`), "and Reckon's transaction ID for it, as Reckon has it", `${words} / Reckon: ${txn?.txnId}`);
  t.check(words.includes("Approved by Dev Admin.") && words.includes("Sent by Dev Admin."), "who approved it and who sent it", words);
  t.check(words.includes("Reckon's total for it is $1,875.72."), "and Reckon's total for it", words);
  t.equal(bill.reckon_txn_id, txn?.txnId, "the transaction ID shown is the one the database keeps");

  // read-only: the bill is set out as text, with nothing to type in or choose, and nothing to press but Inbox
  const main = page.getByRole("main");
  t.equal([await main.getByRole("textbox").count(), await main.getByRole("combobox").count(), await main.getByRole("spinbutton").count()], [0, 0, 0],
    "read-only: not one box to type in or choose from");
  await t.see(main.getByText("INV-20418", { exact: true }), "the Ref No. is shown as text");
  await t.see(main.getByText("5020 · Cost of Goods Sold:Packaging", { exact: true }), "and the line's account");
  await t.see(main.getByText("$1,875.72", { exact: true }), "and the total");
  for (const name of ["Save", "Approve", "Approve and next", "Discard", "Change it"]) {
    t.check((await page.getByRole("button", { name, exact: true }).count()) === 0, `there is no ${name} button`);
  }
  // the original, still there
  await t.step("the original document is still drawn beside it", () => t.until(() => inked(originalPage(page, 1)), "ink on the page"));
  await t.shot(page, "in-reckon");

  // --- searching --------------------------------------------------------------------------------------------------------
  await openInbox(page, "done");
  const box = page.getByRole("searchbox", { name: "Search the bills in Reckon" }).or(page.getByLabel("Search the bills in Reckon"));
  await t.see(box, "In Reckon has a search box");
  const searchFor = async (text, refs, what) => {
    await box.first().fill(text);
    await t.step(what, () => page.waitForURL((u) => u.searchParams.get("q") === text, { timeout: 20_000 }));
    const matches = page.getByRole("status").filter({ hasText: /^(\d+ match(es)?|No matches)$/ });
    await t.see(matches.filter({ hasText: refs.length === 0 ? "No matches" : `${refs.length} match${refs.length === 1 ? "" : "es"}` }), `  it says ${refs.length === 0 ? "No matches" : `${refs.length} match${refs.length === 1 ? "" : "es"}`}`);
    for (const ref of refs) await t.see(billRow(page, ref), `  and lists ${ref}`);
  };
  await searchFor("ironbark", ["INV-20418", "CN-0977", "INV-20502"], "searching for \"ironbark\" (part of a supplier's name, in small letters)");
  await t.shot(page, "search-supplier");
  await searchFor("BCE-88120432", ["BCE-88120432"], "searching for a Ref No., BCE-88120432");
  t.check((await billRow(page, "BCE-88120431").count()) === 0, "  and not its sister bill BCE-88120431");
  await searchFor("kcs-5521", ["KCS-5521"], "searching for a Ref No. in small letters, kcs-5521");
  await searchFor("no such supplier", [], "searching for something that is not there");
  await t.see(page.getByText("Nothing matches “no such supplier”"), "  which says nothing matches, in plain words");
  await t.shot(page, "search-nothing");
  await box.first().press("Escape");
  await t.step("Escape clears the search", () => page.waitForURL((u) => !u.searchParams.get("q"), { timeout: 20_000 }));
  await t.see(page.getByRole("link", { name: /^In Reckon\s*8$/ }), "and all eight are listed again");
}
