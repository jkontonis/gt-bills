/**
 * A6. Sending: on Ready to send every bill starts ticked. One is unticked and stays behind; the rest, the credit note
 * among them, are sent together while the person watches; then the one left behind is sent on its own. Afterwards all
 * are under In Reckon, and the pretend company file holds each exactly once, with the right figures: bills as Bills,
 * the credit note as a Bill Credit, the supplier, Ref No., dates, each line's account, amount, tax code and GST, the
 * total to the cent, and the GTB- marker in the memo.
 */
import { APP, billRow, db, money, openInbox, reckonBehaves, reckonHolds } from "../lib.mjs";

export const id = "A6";
export const title = "Sending to Reckon, and what the company file then holds";

const tabCount = (page, name, n) => page.getByRole("link", { name: new RegExp(`^${name}\\s*${n}$`) });

export async function run(t) {
  const page = t.page;
  const approved = await db("bills", "select=id,ref_number,doc_type,total_cents&status=eq.approved&order=created_at");
  const refs = approved.map((b) => b.ref_number);
  t.check(approved.length === 8 && approved.filter((b) => b.doc_type === "credit").length === 1, "eight are approved: seven bills and the credit note", refs.join(", "));
  const later = approved.find((b) => b.ref_number === "BCE-88120432");
  const first = approved.filter((b) => b !== later);

  // Reckon takes a couple of seconds over each request, as the real one does, so the progress can be seen
  await reckonBehaves({ processingMs: 2000 });
  try {
    await openInbox(page, "send");
    const ticks = page.getByRole("checkbox", { name: /^Send / });
    await t.see(ticks.first(), "Ready to send has a tick box for each bill");
    t.equal(await ticks.count(), 8, "eight tick boxes");
    t.check((await Promise.all((await ticks.all()).map((b) => b.isChecked()))).every(Boolean), "every one starts ticked");
    await t.see(page.getByRole("status").filter({ hasText: /^8 of 8 ticked: 7 bills totalling \$[\d,]+\.\d\d and 1 credit note for \$122\.10$/ }), "it says 8 of 8 ticked: 7 bills and 1 credit note, with their totals");

    await page.getByRole("checkbox", { name: "Send Bass Coast Energy, Ref No. BCE-88120432" }).uncheck();
    const sum = (bs) => money(bs.filter((b) => b.doc_type !== "credit").reduce((s, b) => s + Number(b.total_cents), 0));
    await t.see(page.getByRole("status").filter({ hasText: `7 of 8 ticked: 6 bills totalling ${sum(first)} and 1 credit note for $122.10` }), "unticking one says 7 of 8, with the new total");
    await t.shot(page, "ready-to-send");

    await page.getByRole("button", { name: "Send 7 to Reckon" }).click();
    const ask = page.getByRole("dialog", { name: "Send 7 bills to Reckon?" });
    await t.see(ask, "Send asks first: Send 7 bills to Reckon?");
    await t.see(ask.getByText(`6 bills totalling ${sum(first)} and 1 credit note for $122.10 will be created in Reckon.`), "saying what will be created");
    await t.see(ask.getByText("The company file must be in multi-user mode", { exact: false }), "and that the company file must be in multi-user mode");
    await ask.getByRole("button", { name: "Send 7 to Reckon" }).click();
    await t.see(page.getByRole("status").filter({ hasText: "Sending 7 bills to Reckon" }), "while it sends, the inbox says Sending 7 bills to Reckon");
    await t.see(page.getByText(/This can take a few minutes; you can keep working\. Started at \d{1,2}:\d{2} [ap]m\./), "that it can take a few minutes, and when it started");
    await t.see(page.getByRole("button", { name: "Sending" }).and(page.locator(":disabled")), "the Send button says Sending and cannot be pressed twice");
    // docs/SETUP.md 9.4: the bills move to Sending and problems, shown as Sending, then to In Reckon
    await t.see(tabCount(page, "Sending and problems", 7), "while Reckon works, the 7 bills move to Sending and problems");
    await t.shot(page, "sending");
    const look = await page.context().newPage(); // a second tab, so this one keeps its ticks
    try {
      await look.goto(`${APP}/?tab=problems`);
      await t.see(billRow(look, "INV-20418").getByText("Sending", { exact: true }), "  where each shows Sending (seen from a second tab)");
    } finally {
      await look.close();
    }
    await t.see(page.getByRole("status").filter({ hasText: "All 7 bills are in Reckon" }), "then: All 7 bills are in Reckon", { timeout: 60_000 });
    await t.see(page.getByText("Nothing more to do for them here."), "Nothing more to do for them here");
    await t.see(tabCount(page, "Ready to send", 1), "Ready to send has the one left behind");
    await t.see(billRow(page, "BCE-88120432"), "which is BCE-88120432");
    await t.shot(page, "sent");

    // the one left behind, on its own: it is still unticked, as the person left it
    await t.see(page.getByRole("status").filter({ hasText: /^The bill is not ticked\.$/ }), "the one left behind is still unticked, and the tab says so plainly");
    await page.getByRole("checkbox", { name: "Send Bass Coast Energy, Ref No. BCE-88120432" }).check();
    await page.getByRole("button", { name: "Send 1 to Reckon" }).click();
    const askOne = page.getByRole("dialog", { name: "Send 1 bill to Reckon?" });
    await t.see(askOne.getByText(`Bass Coast Energy, Ref No. BCE-88120432: 1 bill for ${money(Number(later.total_cents))}. It will be created in Reckon.`), "sending one names it: supplier, Ref No. and total");
    await askOne.getByRole("button", { name: "Send 1 to Reckon" }).click();
    await t.see(page.getByRole("status").filter({ hasText: "The bill is in Reckon" }), "then: The bill is in Reckon", { timeout: 60_000 });
    await t.see(tabCount(page, "Ready to send", 0), "Ready to send is empty");
  } finally {
    await reckonBehaves({ processingMs: 0 });
  }

  await openInbox(page, "done");
  await t.see(tabCount(page, "In Reckon", 8), "In Reckon has all eight");
  for (const ref of refs) await t.see(billRow(page, ref).getByText("In Reckon", { exact: true }), `${ref} is listed as In Reckon`);
  await t.shot(page, "in-reckon");

  // --- what the company file holds -----------------------------------------------------------------------------------
  const held = await reckonHolds();
  const txns = [...held.bills, ...held.vendorCredits];
  t.equal(held.bills.length, 7, "the company file holds seven Bills");
  t.equal(held.vendorCredits.length, 1, "and one Bill Credit");
  const posted = await db("bills", "select=*&status=eq.posted&order=created_at");
  t.equal(posted.length, 8, "the database holds the eight as posted");
  for (const bill of posted) {
    const what = `${bill.ref_number}`;
    const same = txns.filter((x) => x.refNumber === bill.ref_number && x.vendor.listId === bill.supplier_list_id);
    if (!t.check(same.length === 1, `${what}: in the company file exactly once`, `found ${same.length}`)) continue;
    const txn = same[0];
    const lines = await db("bill_lines", `select=*&bill_id=eq.${bill.id}&order=position`);
    const [attempt] = await db("post_attempts", `select=marker,txn_id&bill_id=eq.${bill.id}&outcome=eq.succeeded`);
    t.equal(txn.type, bill.doc_type === "credit" ? "VendorCredit" : "Bill", `${what}: as a ${bill.doc_type === "credit" ? "Bill Credit" : "Bill"}`);
    t.equal(txn.txnId, bill.reckon_txn_id, `${what}: the app keeps Reckon's transaction number`);
    t.equal([txn.txnDate, txn.dueDate ?? null], [bill.invoice_date, bill.doc_type === "credit" ? null : bill.due_date], `${what}: dated ${bill.invoice_date}${bill.doc_type === "credit" ? "" : `, due ${bill.due_date}`}`);
    t.check(!!attempt && typeof txn.memo === "string" && txn.memo.includes(attempt.marker) && /GTB-/.test(attempt.marker), `${what}: the memo carries its GTB- marker`, `memo ${JSON.stringify(txn.memo)}, marker ${attempt?.marker}`);
    t.equal(txn.lines.map((l) => [l.account?.listId ?? null, l.net, l.taxCode, l.tax]), lines.map((l) => [l.account_list_id, Number(l.amount_ex_cents), l.tax_code, Number(l.gst_cents)]),
      `${what}: each line's account, amount, tax code and GST as approved`);
    t.equal([txn.subtotal, txn.taxTotal, txn.total], [Number(bill.subtotal_cents), Number(bill.gst_cents), Number(bill.total_cents)], `${what}: subtotal, GST and total to the cent (${money(Number(bill.total_cents))})`);
  }

  // and against the documents themselves, not only against what the app sent
  const byRef = new Map(txns.map((x) => [x.refNumber, x]));
  const printed = [
    ["INV-20418", 187572, 17052], ["WCG-7731", 3376330, 18550], ["8841", 117909, 10719], ["KCS-5521", 101420, 9220], ["CN-0977", 12210, 1110],
    ["BCE-88120431", 582813, 52983], ["BCE-88120432", 197624, 17966], ["INV-20502", 138996, 12636],
  ];
  t.equal(printed.map(([ref]) => [ref, byRef.get(ref)?.total, byRef.get(ref)?.taxTotal]), printed,
    "the company file's totals and GST are the documents' (8841 as corrected), to the cent");
  t.equal(byRef.get("WCG-7731")?.lines.filter((l) => l.taxCode === "NCF").map((l) => [l.account?.fullName, l.net, l.tax]),
    [["Cost of Goods Sold:Live Birds", 1772160, 0], ["Cost of Goods Sold:Live Birds", 1400120, 0]], "Wattle Creek's birds went GST-free to Live Birds, line by line");
  t.equal(byRef.get("CN-0977")?.vendor.fullName, "Ironbark Packaging Supplies", "the credit note is against Ironbark");
  t.equal(byRef.get("KCS-5521")?.vendor.listId, t.state.kookaburraListId, "Kookaburra's bill is against the supplier added from the review screen");
}
