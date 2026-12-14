#!/usr/bin/env node
/**
 * Writes the sample documents the fake Anthropic API knows about: for each one a small PDF with real text
 * (fixtures/<name>.pdf, to upload in the app) and the reading the fake reader gives back for it
 * (fixtures/<name>.json, in the shape the real model answers in: see src/lib/extract/schema.ts).
 * Both come from the one description below, so the page and the reading always agree.
 *
 *   node tools/dev-stack/make-fixtures.mjs                    write them again as committed (dates around 2026-12-10)
 *   node tools/dev-stack/make-fixtures.mjs --date 2027-06-01  the same documents dated around another day, for when
 *                                                             the committed dates have grown old enough to draw warnings
 *
 * The suppliers marked inReckon are in the pretend company file behind `npm run mock:reckon`
 * (DEFAULT_SEED in src/lib/reckon/mock/company.ts), names and ABNs copied from there. Everything is made up.
 * Each PDF carries a line "FIXTURE:<name>" at the foot of the page, which is how the fake reader recognises it
 * (it also goes by the file name). Node's standard library only.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const OUT = join(dirname(fileURLToPath(import.meta.url)), "fixtures");

const dateArg = process.argv.indexOf("--date");
const BASE = dateArg === -1 ? "2026-12-10" : process.argv[dateArg + 1];
if (!/^\d{4}-\d{2}-\d{2}$/.test(BASE ?? "") || Number.isNaN(Date.parse(`${BASE}T00:00:00Z`))) {
  console.error("--date needs a date after it, written yyyy-mm-dd.");
  process.exit(1);
}

/** A date `days` away from the base date: { iso: "2026-12-06", printed: "06/12/2026" }. */
function day(days) {
  const t = new Date(Date.parse(`${BASE}T00:00:00Z`) + days * 86400000);
  const iso = t.toISOString().slice(0, 10);
  return { iso, printed: `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` };
}
const money = (n) => n.toLocaleString("en-AU", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const US = "G&T Chickens Pty Ltd"; // BUSINESS_NAME in .env.local.example

// ---------------------------------------------------------------------------------------------------------------------
// The suppliers
// ---------------------------------------------------------------------------------------------------------------------
const IRONBARK = { name: "Ironbark Packaging Supplies Pty Ltd", abn: "18 087 654 321", address: ["14 Foundry Road", "Dandenong South VIC 3175"], contact: "ar@ironbarkpackaging.example   03 5550 0102", inReckon: true, bank: { bsb: "063-245", account: "1045 8832" } };
const WATTLE = { name: "Wattle Creek Growers Pty Ltd", abn: "42 600 100 200", address: ["880 Wattle Creek Road", "Nagambie VIC 3608"], contact: "accounts@wattlecreekgrowers.example   03 5550 0101", inReckon: true, bank: { bsb: "083-910", account: "55 201 7734" } };
const MALLEE = { name: "Mallee Transport & Logistics Pty Ltd", abn: "43 111 222 333", address: ["2 Depot Lane", "Laverton North VIC 3026"], contact: "03 5550 0103", inReckon: true, bank: { bsb: "033-088", account: "410 226" } };
const OBRIEN = { name: "O'Brien's Refrigeration Services", abn: "62 555 000 111", address: ["Unit 3, 71 Cool Store Drive", "Sunshine West VIC 3020"], contact: "0400 555 104", inReckon: true, bank: { bsb: "013-442", account: "2981 04417" } };
const BASSCOAST = { name: "Bass Coast Energy Ltd", abn: "18 640 209 876", address: ["Locked Bag 4100", "Wonthaggi VIC 3995"], contact: "13 00 555 106", inReckon: true, bank: null };
// not in the pretend company file, so the app has to ask which supplier this is (or offer to add it)
const KOOKABURRA = { name: "Kookaburra Cold Storage Pty Ltd", abn: "30 900 555 012", address: ["19 Freezer Court", "Truganina VIC 3029"], contact: "accounts@kookaburracold.example   03 5550 0177", inReckon: false, bank: { bsb: "193-879", account: "470 118 265" } };

const line = (description, quantity, unit, unit_price, amount, gst = "taxable", product_code = "") => ({ description, product_code, quantity, unit, unit_price, amount, gst });

// ---------------------------------------------------------------------------------------------------------------------
// The documents. `totals` are what is PRINTED, which for totals-mismatch is deliberately not what the lines add up to.
// ---------------------------------------------------------------------------------------------------------------------
const FIXTURES = {
  // 1. Every line carries GST; the supplier is in Reckon.
  "simple-gst": [
    {
      kind: "invoice", heading: "TAX INVOICE", supplier: IRONBARK, number: "INV-20418", date: day(-4), due: day(26), po: "PO 4471",
      lines: [
        line("Carton 15kg, waxed", 400, "ea", 1.85, 740.0, "taxable", "CTN15W"),
        line("Poly liner bags 600 x 900", 20, "ctn", 42.5, 850.0, "taxable", "PLB6090"),
        line("Carton tape 48mm clear", 36, "roll", 3.2, 115.2, "taxable", "TAPE48"),
      ],
      totals: { subtotal: 1705.2, gst: 170.52, total: 1875.72 },
      note: "", confidence: "high",
    },
  ],
  // 2. Six lines, two of them GST-free. An asterisk marks the taxable lines, as many suppliers print it.
  "mixed-gst": [
    {
      kind: "invoice", heading: "TAX INVOICE", supplier: WATTLE, number: "WCG-7731", date: day(-2), due: day(12), po: "",
      lines: [
        line("Live broilers, shed 4", 12480, "kg", 1.42, 17721.6, "gst_free", "LB-S4"),
        line("Live broilers, shed 6", 9860, "kg", 1.42, 14001.2, "gst_free", "LB-S6"),
        line("Catching crew", 2, "load", 380.0, 760.0, "taxable", "CATCH"),
        line("Live haul cartage", 2, "load", 450.0, 900.0, "taxable", "HAUL"),
        line("Module wash and sanitise", 2, "ea", 85.0, 170.0, "taxable", "WASH"),
        line("Weighbridge docket fee", 2, "ea", 12.5, 25.0, "taxable", "WBF"),
      ],
      totals: { subtotal: 33577.8, gst: 185.5, total: 33763.3 },
      footnote: "* taxable supply. Lines without an asterisk are GST-free.",
      note: "", confidence: "high",
    },
  ],
  // 3. A credit (adjustment) note. Amounts are positive in the reading however they are printed.
  "credit-note": [
    {
      kind: "credit_note", heading: "ADJUSTMENT NOTE (CREDIT)", supplier: IRONBARK, number: "CN-0977", date: day(-1), due: null, po: "",
      lines: [line("Carton 15kg, waxed: 60 arrived water damaged", 60, "ea", 1.85, 111.0, "taxable", "CTN15W")],
      totals: { subtotal: 111.0, gst: 11.1, total: 122.1 },
      footnote: "Credit against invoice INV-20391. This amount will come off your next payment.",
      note: "Credits invoice INV-20391.", confidence: "high",
    },
  ],
  // 4. A statement of account: not a bill, so nothing is read from it beyond what it is.
  "statement": [
    {
      kind: "statement", heading: "STATEMENT OF ACCOUNT", supplier: MALLEE, number: "", date: day(-9), due: null, po: "",
      kindNote: "statement of account",
      statement: [
        { date: day(-37), ref: "MTL-30911", amount: 2184.6 },
        { date: day(-30), ref: "MTL-30954", amount: 1962.4 },
        { date: day(-16), ref: "MTL-31020", amount: 2067.3 },
      ],
      lines: [], totals: null, note: "", confidence: "high",
    },
  ],
  // 5. A supplier Reckon does not have yet.
  "new-supplier": [
    {
      kind: "invoice", heading: "TAX INVOICE", supplier: KOOKABURRA, number: "KCS-5521", date: day(-6), due: day(8), po: "PO 4466",
      lines: [
        line("Frozen pallet storage, 14 pallets x 4 weeks", 56, "pallet wk", 6.5, 364.0),
        line("Blast freezing", 2400, "kg", 0.18, 432.0),
        line("Handling in and out", 14, "pallet", 9.0, 126.0),
      ],
      totals: { subtotal: 922.0, gst: 92.2, total: 1014.2 },
      note: "", confidence: "high",
    },
  ],
  // 6. Two invoices in the one file, a page each.
  "two-invoices": [
    {
      kind: "invoice", heading: "TAX INVOICE", supplier: BASSCOAST, number: "BCE-88120431", date: day(-7), due: day(7), po: "",
      subheading: "Electricity: processing plant, 1 Plant Road (NMI 6305 0041 772)",
      lines: [
        line("Usage", 18450, "kWh", 0.284, 5239.8),
        line("Daily supply charge", 30, "day", 1.95, 58.5),
      ],
      totals: { subtotal: 5298.3, gst: 529.83, total: 5828.13 },
      footnote: "Pay by BPAY. Biller code 55 1234, reference 8812 0431 7.",
      note: "", confidence: "high",
    },
    {
      kind: "invoice", heading: "TAX INVOICE", supplier: BASSCOAST, number: "BCE-88120432", date: day(-7), due: day(7), po: "",
      subheading: "Electricity: cold store, 3 Plant Road (NMI 6305 0041 780)",
      lines: [
        line("Usage", 6120, "kWh", 0.284, 1738.08),
        line("Daily supply charge", 30, "day", 1.95, 58.5),
      ],
      totals: { subtotal: 1796.58, gst: 179.66, total: 1976.24 },
      footnote: "Pay by BPAY. Biller code 55 1234, reference 8812 0432 5.",
      note: "", confidence: "high",
    },
  ],
  // 7. The lines add up to 1,071.90 but the page says 1,017.90 (two digits swapped), and the GST and total follow the
  //    wrong figure. The reader copies what is printed and says so; the app must stop the bill until someone decides.
  "totals-mismatch": [
    {
      kind: "invoice", heading: "TAX INVOICE", supplier: OBRIEN, number: "8841", date: day(-3), due: day(11), po: "",
      lines: [
        line("Call-out fee, chiller 2 not holding temperature", 1, "ea", 180.0, 180.0),
        line("Labour", 3.5, "hr", 125.0, 437.5),
        line("Compressor contactor 3-pole", 1, "ea", 86.4, 86.4, "taxable", "CC3P"),
        line("Refrigerant R404A", 4, "kg", 92.0, 368.0, "taxable", "R404A"),
      ],
      totals: { subtotal: 1017.9, gst: 101.79, total: 1119.69 },
      note: "The totals do not add up: the lines come to 1,071.90 but the subtotal printed is 1,017.90, and the GST and total follow the printed subtotal.",
      confidence: "low",
    },
  ],
};

// ---------------------------------------------------------------------------------------------------------------------
// The reading: one entry per document, every field present, text fields "" when there is nothing to copy
// ---------------------------------------------------------------------------------------------------------------------
function reading(doc, page) {
  const bill = doc.kind === "invoice" || doc.kind === "credit_note";
  return {
    kind: doc.kind,
    kind_note: bill ? "" : doc.kindNote ?? "",
    page_from: page,
    page_to: page,
    supplier_name: doc.supplier.name,
    supplier_abn: doc.supplier.abn,
    // "auto": the fake reader replaces this with the supplier's id from the KNOWN SUPPLIERS list in the request
    // (found by ABN, then by name), or with "" when the supplier is not on the list. The ids are Reckon's ListIDs,
    // which only exist once the app has copied the suppliers from Reckon, so they cannot be written down here.
    supplier_list_id: doc.supplier.inReckon ? "auto" : "",
    bill_to_name: US,
    invoice_number: doc.number,
    invoice_date_printed: doc.date.printed,
    invoice_date: doc.date.iso,
    due_date_printed: bill && doc.due ? doc.due.printed : "",
    due_date: bill && doc.due ? doc.due.iso : "",
    po_number: doc.po,
    currency: "",
    subtotal_ex_gst: doc.totals?.subtotal ?? null,
    gst_total: doc.totals?.gst ?? null,
    total_inc_gst: doc.totals?.total ?? null,
    amount_due: null,
    bank_bsb: bill ? doc.supplier.bank?.bsb ?? "" : "",
    bank_account: bill ? doc.supplier.bank?.account ?? "" : "",
    lines: doc.lines.map((l) => ({
      description: l.description,
      product_code: l.product_code,
      quantity: l.quantity,
      unit: l.unit,
      unit_price: l.unit_price,
      amount: l.amount,
      amount_includes_gst: false,
      gst_amount: null,
      gst_treatment: l.gst,
    })),
    note: doc.note,
    confidence: doc.confidence,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// The page: a minimal PDF (A4, the built-in Helvetica and Courier, text not compressed so it can be read in the file)
// ---------------------------------------------------------------------------------------------------------------------
const esc = (s) => String(s).replace(/[^\x20-\x7e]/g, "?").replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");

function drawPage(doc, name) {
  const ops = [];
  const text = (x, y, s, font = "F1", size = 10) => ops.push(`BT /${font} ${size} Tf ${x} ${y} Td (${esc(s)}) Tj ET`);
  // Courier is 0.6 of its size wide per character, so a column of figures can be lined up on its right edge
  const right = (x, y, s, size = 10, font = "F3") => text(Math.round((x - String(s).length * size * 0.6) * 100) / 100, y, s, font, size);
  const rule = (y, x1 = 50, x2 = 545) => ops.push(`0.6 w ${x1} ${y} m ${x2} ${y} l S`);

  text(50, 790, doc.supplier.name, "F2", 16);
  doc.supplier.address.forEach((a, i) => text(50, 773 - i * 13, a));
  text(50, 773 - doc.supplier.address.length * 13, `ABN ${doc.supplier.abn}`);
  text(50, 760 - doc.supplier.address.length * 13, doc.supplier.contact);
  text(545 - doc.heading.length * 14 * 0.62, 790, doc.heading, "F2", 14);

  const numberLabel = doc.kind === "credit_note" ? "Adjustment note no." : doc.kind === "statement" ? null : "Invoice number";
  const facts = [
    numberLabel ? [numberLabel, doc.number] : null,
    [doc.kind === "statement" ? "Statement date" : "Date", doc.date.printed],
    doc.due ? ["Due date", doc.due.printed] : null,
    doc.po ? ["Your order", doc.po] : null,
  ].filter(Boolean);
  facts.forEach(([label, value], i) => {
    text(360, 760 - i * 14, label);
    text(460, 760 - i * 14, value, "F2");
  });

  text(50, 690, doc.kind === "statement" ? "Account of:" : "Bill to:", "F2");
  [US, "Accounts Payable", "1 Plant Road, Thomastown VIC 3074"].forEach((s, i) => text(50, 676 - i * 13, s));
  if (doc.subheading) text(50, 628, doc.subheading, "F2");

  let y = 600;
  if (doc.kind === "statement") {
    rule(y + 14);
    text(50, y, "Date", "F2");
    text(150, y, "Invoice", "F2");
    right(545, y, "Amount", 10, "F2");
    rule(y - 6);
    y -= 22;
    let owing = 0;
    for (const row of doc.statement) {
      text(50, y, row.date.printed, "F3");
      text(150, y, row.ref, "F3");
      right(545, y, money(row.amount));
      owing += row.amount;
      y -= 16;
    }
    rule(y + 6);
    y -= 14;
    text(330, y, "Balance owing", "F2", 11);
    right(545, y, money(owing), 11);
    y -= 30;
    text(50, y, "This is a statement, not a tax invoice. Each invoice listed was sent to you when it was raised.");
  } else {
    rule(y + 14);
    text(50, y, "Description", "F2");
    right(345, y, "Qty", 10, "F2");
    text(352, y, "Unit", "F2");
    right(465, y, "Price", 10, "F2");
    right(545, y, "Amount", 10, "F2");
    rule(y - 6);
    y -= 22;
    const starred = doc.lines.some((l) => l.gst !== "taxable"); // only a mixed document needs the asterisks
    for (const l of doc.lines) {
      text(50, y, `${l.description}${l.product_code ? `  [${l.product_code}]` : ""}`);
      right(345, y, l.quantity.toLocaleString("en-AU"));
      text(352, y, l.unit);
      right(465, y, l.unit_price.toFixed(l.unit_price < 1 ? 4 : 2));
      right(545, y, `${money(l.amount)}${starred ? (l.gst === "taxable" ? "*" : " ") : ""}`);
      y -= 16;
    }
    rule(y + 6);
    y -= 14;
    const credit = doc.kind === "credit_note";
    [
      [credit ? "Credit before GST" : "Subtotal (ex GST)", doc.totals.subtotal, false],
      ["GST", doc.totals.gst, false],
      [credit ? "TOTAL CREDIT (inc GST)" : "TOTAL (inc GST)", doc.totals.total, true],
    ].forEach(([label, value, bold]) => {
      text(330, y, label, bold ? "F2" : "F1", bold ? 11 : 10);
      right(545, y, `${money(value)}${credit ? " CR" : ""}`, bold ? 11 : 10, "F3");
      y -= 16;
    });
    y -= 14;
    if (doc.footnote) {
      text(50, y, doc.footnote);
      y -= 16;
    }
    if (doc.supplier.bank && !credit) text(50, y, `Pay by direct deposit: BSB ${doc.supplier.bank.bsb}  Account ${doc.supplier.bank.account}  (${doc.supplier.name})`);
  }

  text(50, 40, `FIXTURE:${name}`, "F3", 8);
  text(50, 30, "A made-up document for trying gt-bills on your own machine. Not a real invoice.", "F1", 7);
  return ops.join("\n");
}

function pdf(pageStreams) {
  const objects = [];
  const add = (body) => objects.push(body) && objects.length; // returns the object number
  add("<< /Type /Catalog /Pages 2 0 R >>");
  add(null); // the page tree, filled in once the pages are known
  add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");
  add("<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>");
  const pages = pageStreams.map((stream) => {
    const contents = add(`<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}\nendstream`);
    return add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >> >> /Contents ${contents} 0 R >>`);
  });
  objects[1] = `<< /Type /Pages /Kids [${pages.map((n) => `${n} 0 R`).join(" ")}] /Count ${pages.length} >>`;

  let out = "%PDF-1.4\n%\xe2\xe3\xcf\xd3\n";
  const offsets = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out, "latin1"));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) out += `${String(offset).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

// ---------------------------------------------------------------------------------------------------------------------
mkdirSync(OUT, { recursive: true });
for (const [name, docs] of Object.entries(FIXTURES)) {
  writeFileSync(join(OUT, `${name}.json`), `${JSON.stringify({ invoices: docs.map((doc, i) => reading(doc, i + 1)) }, null, 2)}\n`);
  writeFileSync(join(OUT, `${name}.pdf`), pdf(docs.map((doc) => drawPage(doc, name))));
  console.log(`${name}.pdf and ${name}.json (${docs.length === 1 ? docs[0].kind.replace("_", " ") : `${docs.length} documents`})`);
}
console.log(`Written to ${OUT}, dated around ${BASE}.`);
