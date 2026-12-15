/**
 * A11. Adding saved emails: an invoice that came by email, saved as an .eml file, and one saved from Outlook as a .msg
 * file (docs/SETUP.md 9.1 says the app takes both). The server takes the PDF out of each email and the reader reads
 * that: the email's own words carry no FIXTURE marker, so only the attached PDF can make the reader answer with its
 * sample. The email itself is the bill's original, shown on the bill's screen as "This arrived as an email".
 *
 * This is the run's only check that the parts that open emails (postal-mime for .eml, @kenjiuno/msgreader for .msg)
 * still work in the built app, after a change of Next or of how it bundles the server.
 *
 * The two emails are made here, in the run's own folder, from the samples ironbark-20672 and obrien-8915 (otherwise
 * only used by G1, which runs on a fresh stack). Like the B scenarios, this runs once on a stack: a second time the
 * files are "Already added".
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { OUT, WAIT_MS, billRow, cents, db, fixturePdf, money, openBill, openInbox, reading, uploadRow } from "../lib.mjs";

export const id = "A11";
export const title = "Saved emails: an .eml and an Outlook .msg, each read from the PDF attached to it";

const require = createRequire(import.meta.url);
const { burn } = require("@kenjiuno/msgreader/lib/Burner");
const { TypeEnum } = require("@kenjiuno/msgreader/lib/Reader");

const EML = { file: "emailed-invoice.eml", sample: "ironbark-20672", type: "message/rfc822" };
const MSG = { file: "outlook-invoice.msg", sample: "obrien-8915", type: "application/vnd.ms-outlook" };

/** A saved email (.eml) as a mail program writes one: a plain text body and an HTML body, then the attached PDF. */
function emlBytes({ from, subject, text, attachment }) {
  const pdf = readFileSync(attachment.path).toString("base64").replace(/(.{76})/g, "$1\r\n");
  return Buffer.from([
    `From: ${from}`,
    "To: Accounts <accounts@gtchickens.example>",
    `Subject: ${subject}`,
    "Date: Mon, 14 Dec 2026 09:12:00 +1100",
    "MIME-Version: 1.0",
    "Content-Type: multipart/mixed; boundary=\"mix\"",
    "",
    "--mix",
    "Content-Type: multipart/alternative; boundary=\"alt\"",
    "",
    "--alt",
    "Content-Type: text/plain; charset=utf-8",
    "",
    text,
    "--alt",
    "Content-Type: text/html; charset=utf-8",
    "",
    `<html><body><p>${text}</p></body></html>`,
    "--alt--",
    "--mix",
    `Content-Type: application/pdf; name="${attachment.name}"`,
    "Content-Transfer-Encoding: base64",
    `Content-Disposition: attachment; filename="${attachment.name}"`,
    "",
    pdf,
    "--mix--",
    "",
  ].join("\r\n"));
}

/** A message saved from Outlook (.msg), written with msgreader's own compound-file writer (as tests/extract does). */
function msgBytes({ senderName, senderEmail, subject, body, attachment }) {
  const utf16 = (s) => Uint8Array.from(Buffer.from(s, "utf16le"));
  const entries = [{ name: "Root Entry", type: TypeEnum.ROOT, children: [], length: 0 }];
  const add = (parent, name, data) => {
    entries[parent].children.push(entries.length);
    entries.push({ name, type: TypeEnum.DOCUMENT, binaryProvider: () => data, length: data.length });
  };
  add(0, "__properties_version1.0", new Uint8Array(32));
  add(0, "__substg1.0_001A001F", utf16("IPM.Note"));
  add(0, "__substg1.0_0037001F", utf16(subject));
  add(0, "__substg1.0_0C1A001F", utf16(senderName));
  add(0, "__substg1.0_5D01001F", utf16(senderEmail));
  add(0, "__substg1.0_1000001F", utf16(body));
  const folder = entries.length;
  entries[0].children.push(folder);
  entries.push({ name: "__attach_version1.0_#00000000", type: TypeEnum.DIRECTORY, children: [], length: 0 });
  add(folder, "__properties_version1.0", new Uint8Array(8));
  add(folder, "__substg1.0_37010102", Uint8Array.from(readFileSync(attachment.path)));
  add(folder, "__substg1.0_3707001F", utf16(attachment.name));
  add(folder, "__substg1.0_370E001F", utf16("application/pdf"));
  return Buffer.from(burn(entries));
}

export async function run(t) {
  const page = t.page;
  const invoice = (sample) => reading(sample).invoices[0];
  const dir = join(OUT, "emails");
  mkdirSync(dir, { recursive: true });
  const eml = invoice(EML.sample);
  writeFileSync(join(dir, EML.file), emlBytes({
    from: "Ironbark Packaging Supplies <ar@ironbarkpackaging.example>",
    subject: `Tax invoice ${eml.invoice_number}`,
    text: `Please find attached our tax invoice ${eml.invoice_number}. Thank you for your business.`,
    attachment: { name: `Invoice ${eml.invoice_number}.pdf`, path: fixturePdf(EML.sample) },
  }));
  const msg = invoice(MSG.sample);
  writeFileSync(join(dir, MSG.file), msgBytes({
    senderName: "O'Brien's Refrigeration Services",
    senderEmail: "accounts@obriensrefrigeration.example",
    subject: `Invoice ${msg.invoice_number}`,
    body: `Hi, invoice ${msg.invoice_number} for the cool room service is attached.`,
    attachment: { name: `INV-${msg.invoice_number}.pdf`, path: fixturePdf(MSG.sample) },
  }));

  await openInbox(page, "check");
  await t.must("the two saved emails are added with Add invoices", async () => {
    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser", { timeout: WAIT_MS }),
      page.getByRole("button", { name: /^Add invoices$/i }).first().click(),
    ]);
    await chooser.setFiles([join(dir, EML.file), join(dir, MSG.file)]);
  });
  for (const { file, sample } of [EML, MSG]) {
    const row = uploadRow(page, file);
    await t.see(row.getByText("Ready to check", { exact: true }), `${file}: Ready to check`, { timeout: 60_000 });
    await t.see(row.getByText("Read. One bill is ready to check against the original."), `${file}: one bill, read from the attached PDF`);
    await t.see(billRow(page, invoice(sample).invoice_number), `the To check list shows ${invoice(sample).invoice_number} from ${file}`);
  }
  await t.shot(page, "emails-read");

  // --- what the database holds: the email is the original, and the bill is the attachment's invoice ---------------------
  for (const { file, sample, type } of [EML, MSG]) {
    const docs = await db("documents", `select=id,status,content_type&file_name=eq.${encodeURIComponent(file)}`);
    t.equal(docs.map((d) => `${d.content_type}:${d.status}`), [`${type}:read`], `${file} is stored once, as ${type}, and read`);
    const bills = await db("bills", `select=ref_number,total_cents&document_id=eq.${docs[0]?.id}`);
    const want = invoice(sample);
    t.equal(bills.map((b) => [b.ref_number, b.total_cents]), [[want.invoice_number, cents(want.total_inc_gst)]],
      `${file} made one bill, ${want.invoice_number} for ${money(cents(want.total_inc_gst))}: the reader read the PDF inside it`);
  }

  // --- the bill's screen shows the email as the original ---------------------------------------------------------------
  await t.must(`${eml.invoice_number} opens from To check`, () => openBill(page, eml.invoice_number));
  await t.see(page.getByText("This arrived as an email", { exact: true }), "the bill's original is the email, shown as This arrived as an email");
  await t.see(page.getByText(EML.file, { exact: true }).first(), "with the email's file name");
  const open = page.getByRole("link", { name: "Open original" }).first();
  await t.see(open, "and an Open original link");
  const href = await open.getAttribute("href").catch(() => null);
  const original = href ? await page.request.get(new URL(href, page.url()).href).catch(() => null) : null;
  t.check(!!original && original.ok() && (await original.text()).startsWith("From: Ironbark Packaging Supplies"), "Open original gives back the email as it was added",
    original ? `HTTP ${original.status()}` : "no answer");
  await t.shot(page, "email-bill");
}
