/**
 * B8. The AI reader fails: it is busy (and stays busy through the app's own retry), it declines the document, or its
 * answer comes back garbled. Each file shows as Could not be read, with a plain reason, in the list of files just added
 * and, for anyone who opens the inbox later, under Files that need attention (docs/SETUP.md 9.1). Try again works once
 * the reader does. Removing a file asks first, and a file that has become a bill cannot be removed: not from a list
 * that is out of date in another window, nor by asking the server directly.
 */
import {
  USER, addFiles, apiAs, billByRef, db, newWindow, openInbox, signIn, toast, uploadRow,
} from "../lib.mjs";

export const id = "B8";
export const title = "The reader fails: a plain reason, Try again, and Remove that asks first and never removes a bill's file";

const BUSY_ONCE = "busy-then-ironbark-20701.pdf";
const GARBLED_ONCE = "garbled-then-ironbark-20702.pdf";
const REASONS = {
  "busy.pdf": "The AI reader is busy at the moment. Wait a minute and try again.",
  [BUSY_ONCE]: "The AI reader is busy at the moment. Wait a minute and try again.",
  "refusal.pdf": "The AI reader declined to read this document",
  "garbled.pdf": "The reader's answer for this document came back garbled",
  [GARBLED_ONCE]: "The reader's answer for this document came back garbled",
};
const attention = (page) => page.getByRole("region", { name: "Files that need attention" });
const documentNamed = async (fileName) => (await db("documents", `select=id,status,error&file_name=eq.${encodeURIComponent(fileName)}&order=created_at.desc`))[0] ?? null;

export async function run(t) {
  const page = t.page;
  await openInbox(page, "check");
  await t.must("five files the reader will have trouble with are added", () => addFiles(page, Object.keys(REASONS).map((f) => f.replace(/\.pdf$/, ""))));
  for (const [file, reason] of Object.entries(REASONS)) {
    const row = uploadRow(page, file);
    await t.see(row.getByText("Could not be read", { exact: true }), `${file}: Could not be read`, { timeout: 60_000 });
    await t.see(row.getByText(reason), `${file}: with the reason in plain words`);
  }
  await t.see(uploadRow(page, BUSY_ONCE).getByRole("button", { name: `Try ${BUSY_ONCE} again` }), "each has Try again");
  await t.see(uploadRow(page, "refusal.pdf").getByRole("button", { name: "Remove refusal.pdf" }), "and Remove");
  await t.shot(page, "just-added");
  t.equal((await documentNamed("garbled.pdf"))?.status, "failed", "(the database has the file as not read)");

  // someone else opens the inbox: the same files, under Files that need attention
  const other = await newWindow(t.browser);
  try {
    await signIn(other, USER);
    await openInbox(other, "check");
    const list = attention(other);
    await t.see(list, "another person sees Files that need attention");
    for (const [file, reason] of Object.entries(REASONS)) {
      await t.see(list.getByRole("listitem").filter({ hasText: file }).getByText(reason), `${file} is there, with its reason`);
    }
    await t.see(list.getByRole("button", { name: `Try reading ${BUSY_ONCE} again` }), "with Try again");
    await t.shot(other, "needs-attention");

    // Try again, now that the reader would read it
    await uploadRow(page, BUSY_ONCE).getByRole("button", { name: `Try ${BUSY_ONCE} again` }).click();
    await t.see(uploadRow(page, BUSY_ONCE).getByText("Ready to check", { exact: true }), `${BUSY_ONCE}: Try again reads it: Ready to check`, { timeout: 60_000 });
    t.equal((await billByRef("INV-20701"))?.status, "needs_review", "and its bill, INV-20701, is waiting to be checked");

    // the other window still offers to remove it: the server says no, because it is a bill's record now
    const stale = list.getByRole("listitem").filter({ hasText: BUSY_ONCE });
    await stale.getByRole("button", { name: `Remove ${BUSY_ONCE}` }).click();
    const ask = other.getByRole("dialog", { name: "Remove this file?" });
    await t.see(ask, "Remove asks first");
    await ask.getByRole("button", { name: "Remove", exact: true }).click();
    await t.see(toast(other, "A bill was made from this file, so the file cannot be removed: it is that bill's record. Discard the bill instead."),
      "removing a file that has become a bill is refused, with why and what to do instead");
    await t.shot(other, "remove-refused");
    t.check((await documentNamed(BUSY_ONCE)) !== null, "the file is still there");
    t.equal((await billByRef("INV-20701"))?.status, "needs_review", "and so is its bill");
    const forced = await apiAs(other, "DELETE", `/api/documents/${(await documentNamed(BUSY_ONCE)).id}`);
    t.equal([forced.status, forced.body?.code], [409, "has_bills"], "asking the server directly is refused the same way");
    if (await ask.isVisible()) await ask.getByRole("button", { name: "Keep it" }).click();

    // Try again from Files that need attention, for the garbled one
    await openInbox(other, "check");
    await list.getByRole("button", { name: `Try reading ${GARBLED_ONCE} again` }).click();
    await t.until(async () => (await billByRef("INV-20702"))?.status === "needs_review", `${GARBLED_ONCE}: read on the second go`, { timeout: 60_000 });
    await t.see(uploadRow(other, GARBLED_ONCE).getByText("Ready to check", { exact: true }), `${GARBLED_ONCE}: Try again reads it: Ready to check`);

    // a file that keeps failing keeps saying why
    await list.getByRole("button", { name: "Try reading busy.pdf again" }).click();
    await t.see(uploadRow(other, "busy.pdf").getByText(REASONS["busy.pdf"]), "busy.pdf, tried again while the reader is still busy, says so again", { timeout: 60_000 });

    // Remove asks first; Keep it keeps it
    await openInbox(other, "check");
    const refusalRow = list.getByRole("listitem").filter({ hasText: "refusal.pdf" });
    await refusalRow.getByRole("button", { name: "Remove refusal.pdf" }).click();
    await t.see(ask.getByText(/will be deleted from Bills\. No bill was made from it, so nothing else changes\. This cannot be undone\./), "Remove says what it will do, and that it cannot be undone");
    await ask.getByRole("button", { name: "Keep it" }).click();
    await t.gone(ask, "Keep it closes the question");
    t.check((await documentNamed("refusal.pdf")) !== null, "and the file is kept");
    await refusalRow.getByRole("button", { name: "Remove refusal.pdf" }).click();
    await ask.getByRole("button", { name: "Remove", exact: true }).click();
    await t.see(toast(other, "refusal.pdf was removed."), "Remove, confirmed, removes it");
    await t.gone(list.getByRole("listitem").filter({ hasText: "refusal.pdf" }), "it is gone from the list");
    t.equal(await documentNamed("refusal.pdf"), null, "and from the app");
    await t.shot(other, "after-remove");
  } finally {
    await other.context().close();
  }
}
