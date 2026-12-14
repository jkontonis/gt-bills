"use strict";
/**
 * The evaluation set's single source of truth.
 *
 * Every sample document is described here once: who issued it, what its lines are, how it charges GST. The numbers
 * printed on the document (templates.cjs) and the answers the reader is marked against (fixtures/<id>.expected.json)
 * are both worked out from this description by the functions below, in whole cents, so the page and the answer
 * can never disagree. Nothing in this file needs Playwright; the tests load it to check the committed fixtures are
 * still what this data produces.
 *
 * Everything here is invented: the customer, the suppliers, their addresses, phone numbers (from the ranges ACMA
 * sets aside for fiction), ABNs (made up, but passing the ABN check digits) and bank details.
 */

/** The "today" the reader is given for every fixture. The documents are dated in the weeks before it. */
const TODAY = "2026-12-15";

// ---------------------------------------------------------------------------------------------------------------------
// Arithmetic in whole numbers (never floating point)
// ---------------------------------------------------------------------------------------------------------------------
/** Number of decimals in plain decimal text: "186.450" has 3. */
function places(text) {
  const m = /^-?\d+(?:\.(\d+))?$/.exec(String(text));
  if (!m) throw new Error(`Not a plain decimal: ${text}`);
  return (m[1] || "").length;
}

/** The digits of plain decimal text as one whole number: "186.450" is 186450. */
function scaled(text) {
  places(text);
  return Number(String(text).replace(".", ""));
}

/** n / d for whole numbers, rounded half away from zero (the way the app rounds). */
function divRound(n, d) {
  if (!Number.isSafeInteger(n) || !Number.isSafeInteger(d) || d <= 0) throw new Error(`Cannot divide ${n} by ${d} exactly`);
  const a = Math.abs(n);
  let q = Math.floor(a / d);
  if ((a - q * d) * 2 >= d) q += 1;
  return n < 0 && q !== 0 ? -q : q;
}

/** quantity x unit price (both as decimal text, dollars) in whole cents. */
function times(qty, price) {
  const n = scaled(qty) * scaled(price) * 100;
  return divRound(n, 10 ** (places(qty) + places(price)));
}

/** A percentage (decimal text) of an amount in cents. */
function pctOf(cents, pct) {
  return divRound(cents * scaled(pct), 100 * 10 ** places(pct));
}

const gstOn = (exCents) => divRound(exCents, 10); // GST on an amount that excludes it
const gstIn = (incCents) => divRound(incCents, 11); // GST inside an amount that includes it
const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const digits = (s) => String(s || "").replace(/\D/g, "");

// ---------------------------------------------------------------------------------------------------------------------
// ABN check digits (the ATO's published method)
// ---------------------------------------------------------------------------------------------------------------------
const ABN_WEIGHTS = [10, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19];

/** True for 11 digits that pass the ABN checksum: take 1 from the first digit, weight, and the sum divides by 89. */
function abnChecksumOk(abn) {
  const d = String(abn || "");
  if (!/^[1-9]\d{10}$/.test(d)) return false;
  let total = 0;
  for (let i = 0; i < 11; i++) total += (Number(d[i]) - (i === 0 ? 1 : 0)) * ABN_WEIGHTS[i];
  return total % 89 === 0;
}

// ---------------------------------------------------------------------------------------------------------------------
// How things are printed
// ---------------------------------------------------------------------------------------------------------------------
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const pad2 = (n) => String(n).padStart(2, "0");

/** True for a real calendar date written yyyy-mm-dd. */
function isRealDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso));
  if (!m) return false;
  const t = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return t.getUTCFullYear() === Number(m[1]) && t.getUTCMonth() === Number(m[2]) - 1 && t.getUTCDate() === Number(m[3]);
}

/** A yyyy-mm-dd date the way one supplier or another prints it. */
function fmtDate(iso, style) {
  if (!isRealDate(iso)) throw new Error(`Not a real date: ${iso}`);
  const y = Number(iso.slice(0, 4)), m = Number(iso.slice(5, 7)), d = Number(iso.slice(8, 10));
  const yy = pad2(y % 100), mon = MONTHS[m - 1], mmm = mon.slice(0, 3);
  switch (style) {
    case "dd/mm/yyyy": return `${pad2(d)}/${pad2(m)}/${y}`;
    case "dd/mm/yy": return `${pad2(d)}/${pad2(m)}/${yy}`;
    case "dd/mm": return `${pad2(d)}/${pad2(m)}`;
    case "dd.mm.yy": return `${pad2(d)}.${pad2(m)}.${yy}`;
    case "dd.mm.yyyy": return `${pad2(d)}.${pad2(m)}.${y}`;
    case "d Mmm yyyy": return `${d} ${mmm} ${y}`;
    case "dd Mmm yyyy": return `${pad2(d)} ${mmm} ${y}`;
    case "d Mmm yy": return `${d} ${mmm} ${yy}`;
    case "d Mmmm yyyy": return `${d} ${mon} ${y}`;
    case "dd-Mmm-yy": return `${pad2(d)}-${mmm}-${yy}`;
    case "dd-Mmm-yyyy": return `${pad2(d)}-${mmm}-${y}`;
    case "mm/dd/yyyy": return `${pad2(m)}/${pad2(d)}/${y}`; // the overseas supplier only
    default: throw new Error(`Unknown date style: ${style}`);
  }
}

/**
 * Cents as printed. `commas` puts in thousands separators; `negative` chooses how a negative is shown:
 * "minus" -12.00, "brackets" (12.00), "trailing" 12.00-, "cr" 12.00 CR.
 */
function money(cents, opts) {
  const { commas = true, negative = "minus", symbol = "" } = opts || {};
  if (!Number.isSafeInteger(cents)) throw new Error(`Not whole cents: ${cents}`);
  const abs = Math.abs(cents);
  let whole = String(Math.floor(abs / 100));
  if (commas) whole = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const body = `${symbol}${whole}.${pad2(abs % 100)}`;
  if (cents >= 0) return body;
  if (negative === "brackets") return `(${body})`;
  if (negative === "trailing") return `${body}-`;
  if (negative === "cr") return `${body} CR`;
  return `-${body}`;
}

/** Decimal text with thousands separators in the whole part: "36840" is "36,840", "186.450" stays as it is. */
function withCommas(text) {
  const [whole, frac] = String(text).split(".");
  const w = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return frac === undefined ? w : `${w}.${frac}`;
}

const fmtAbn = (abn) => `${abn.slice(0, 2)} ${abn.slice(2, 5)} ${abn.slice(5, 8)} ${abn.slice(8)}`;
const fmtAcn = (abn) => `${abn.slice(2, 5)} ${abn.slice(5, 8)} ${abn.slice(8)}`; // a company's ABN is two check digits and its ACN

// ---------------------------------------------------------------------------------------------------------------------
// Our business (the customer on every document)
// ---------------------------------------------------------------------------------------------------------------------
const BUSINESS = {
  name: "Southbank Poultry Processors Pty Ltd",
  abn: "86618402752",
  address: ["27 Cannery Lane", "Southbank VIC 3006"],
  delivery: ["Gate 3 (Stores)", "27 Cannery Lane", "Southbank VIC 3006"],
  apEmail: "accounts@southbankpoultry.example",
  bank: { bsb: "013-906", account: "4471 20385" }, // ours: printed on the remittance advice only, never an answer
};

// ---------------------------------------------------------------------------------------------------------------------
// Suppliers
//   name          the issuer's name as printed beside its ABN: the expected supplier_name
//   alternatives  other readings of the name that are also right (a trading name, the name without "Pty Ltd")
//   bank          the Australian account printed for paying by direct deposit (bsb and account as printed)
//   list          this supplier's entry in the known-supplier list handed to the reader; null = deliberately not listed
// ---------------------------------------------------------------------------------------------------------------------
const SUPPLIERS = {
  kestrel: {
    name: "Kestrel Carton Company Pty Ltd",
    alternatives: ["Kestrel Carton Company"],
    abn: "46104573828",
    address: ["88 Millwright Avenue", "Campbellfield VIC 3061"],
    phone: "(03) 7010 4142", email: "accounts@kestrelcarton.example", web: "www.kestrelcarton.example",
    bank: { bsb: "083-947", account: "51 882 0946" },
    list: { list_id: "8000001C-1498710223", name: "Kestrel Carton Company", abn: "46104573828", notes: null },
  },
  bladeworks: {
    name: "Bladeworks Knife & Butcher Supplies Pty Ltd",
    alternatives: ["Bladeworks Knife & Butcher Supplies", "Bladeworks"],
    abn: "51132908466",
    address: ["Unit 3, 12 Whetstone Court", "Braeside VIC 3195"],
    phone: "(03) 7010 2288", email: "sales@bladeworks.example", web: "www.bladeworks.example",
    bank: { bsb: "033-956", account: "417 208" },
    list: { list_id: "8000002F-1502331876", name: "Bladeworks Knife & Butcher Supplies", abn: "51132908466", notes: null },
  },
  tallowwood: {
    name: "Tallowwood Ingredients Pty Ltd",
    alternatives: ["Tallowwood Ingredients"],
    abn: "64609334714",
    address: ["5 Granary Close", "Laverton North VIC 3026"],
    phone: "(03) 7010 6630", email: "orders@tallowwood.example", web: "www.tallowwood.example",
    bank: { bsb: "063-918", account: "1047 2265" },
    list: { list_id: "80000033-1502333011", name: "Tallowwood Ingredients P/L", abn: "64609334714", notes: null },
  },
  karrawong: {
    name: "Karrawong Valley Water Corporation",
    alternatives: ["Karrawong Valley Water"],
    abn: "38007419589",
    address: ["Locked Bag 7", "Werribee VIC 3030"],
    phone: "1300 975 708", email: "enquiries@karrawongwater.example", web: "www.karrawongwater.example",
    bank: { bsb: "013-925", account: "8364 01975" },
    // no ABN on file for this one: it can only be matched by its name
    list: { list_id: "80000041-1509876120", name: "Karrawong Valley Water", abn: null, notes: null },
  },
  brightline: {
    name: "Brightline Hygiene Solutions Pty Ltd",
    alternatives: ["Brightline Hygiene Solutions"],
    abn: "20146882037",
    address: ["27 Coopers Yard Road", "Dandenong South VIC 3175"],
    phone: "(03) 7010 5517", email: "ar@brightlinehygiene.example", web: "www.brightlinehygiene.example",
    bank: { bsb: "083-921", account: "77 204 1183" },
    list: { list_id: "80000047-1511200348", name: "Brightline Hygiene Solutions", abn: "20146882037", notes: null },
  },
  ninefold: {
    name: "Ninefold Energy Pty Ltd",
    alternatives: ["Ninefold Energy"],
    abn: "93621750945",
    address: ["GPO Box 9020", "Melbourne VIC 3001"],
    phone: "1300 975 709", email: "business@ninefoldenergy.example", web: "www.ninefoldenergy.example",
    bank: { bsb: "033-947", account: "602 118" },
    list: { list_id: "8000004B-1511201992", name: "Ninefold Energy", abn: "93621750945", notes: null },
  },
  harrowgate: {
    name: "Harrowgate & Lyle Insurance Brokers Pty Ltd",
    alternatives: ["Harrowgate & Lyle Insurance Brokers", "Harrowgate & Lyle"],
    abn: "74093365121",
    address: ["Level 9, 40 Anchorage Street", "Docklands VIC 3008"],
    phone: "(03) 7010 9004", email: "accounts@harrowgatelyle.example", web: "www.harrowgatelyle.example",
    bank: { bsb: "013-977", account: "2290 41876" },
    list: { list_id: "80000052-1520004417", name: "Harrowgate and Lyle Insurance Brokers", abn: "74093365121", notes: null },
  },
  frostline: {
    name: "Frostline Refrigerated Transport Pty Ltd",
    alternatives: ["Frostline Refrigerated Transport"],
    abn: "47158022498",
    address: ["Depot 4, 300 Coldchain Way", "Truganina VIC 3029"],
    phone: "(03) 7010 7781", email: "accounts@frostlinetransport.example", web: "www.frostlinetransport.example",
    bank: { bsb: "063-942", account: "1188 4027" },
    list: { list_id: "8000005A-1524471003", name: "Frostline Refrigerated Transport", abn: "47158022498", notes: null },
  },
  printwell: {
    name: "Printwell Labels & Tags Pty Ltd",
    alternatives: ["Printwell Labels & Tags"],
    abn: "73119267355",
    address: ["16 Platen Street", "Thomastown VIC 3074"],
    phone: "(03) 7010 3350", email: "accounts@printwell.example", web: "www.printwell.example",
    bank: { bsb: "083-960", account: "40 117 2258" },
    list: { list_id: "80000061-1530992841", name: "Printwell Labels & Tags", abn: "73119267355", notes: null },
  },
  loadbase: {
    name: "Loadbase Pallet Hire (Aust) Pty Ltd",
    alternatives: ["Loadbase Pallet Hire (Aust)", "Loadbase Pallet Hire"],
    abn: "22087741900",
    address: ["Gate 2, 9 Stillage Road", "Altona VIC 3018"],
    phone: "1300 975 710", email: "hire.accounts@loadbase.example", web: "www.loadbase.example",
    bank: { bsb: "033-981", account: "558 302" },
    list: { list_id: "80000066-1531000127", name: "Loadbase Pallet Hire", abn: "22087741900", notes: null },
  },
  crewline: {
    name: "Crewline Workforce Pty Ltd",
    alternatives: ["Crewline Workforce"],
    abn: "62164533788",
    address: ["Suite 2, 71 Paisley Arcade", "Footscray VIC 3011"],
    phone: "(03) 7010 8126", email: "payroll.accounts@crewline.example", web: "www.crewline.example",
    bank: { bsb: "063-977", account: "1092 6630" },
    list: { list_id: "8000006D-1540118822", name: "Crewline Workforce", abn: "62164533788", notes: null },
  },
  sentinel: {
    name: "Sentinel Food Laboratories Pty Ltd",
    alternatives: ["Sentinel Food Laboratories"],
    abn: "12125809467",
    address: ["Unit 8, 2 Agar Place", "Scoresby VIC 3179"],
    phone: "(03) 7010 6042", email: "accounts@sentinellabs.example", web: "www.sentinellabs.example",
    bank: { bsb: "083-934", account: "62 440 9175" },
    list: { list_id: "80000072-1544002761", name: "Sentinel Food Laboratories", abn: "12125809467", notes: null },
  },
  torque: {
    name: "Torque & Tension Engineering Services Pty Ltd",
    alternatives: ["Torque & Tension Engineering Services", "Torque & Tension"],
    abn: "81138472054",
    address: ["Factory 6, 55 Lathe Street", "Sunshine West VIC 3020"],
    phone: "(03) 7010 2919", email: "service@torquetension.example", web: "www.torquetension.example",
    bank: { bsb: "033-962", account: "741 905" },
    list: { list_id: "80000079-1550672210", name: "Torque & Tension Engineering Services", abn: "81138472054", notes: null },
  },
  blueflame: {
    name: "Blueflame Cylinder Gas Pty Ltd",
    alternatives: ["Blueflame Cylinder Gas", "Blueflame"],
    abn: "78079624310",
    address: ["140 Regulator Road", "Brooklyn VIC 3012"],
    phone: "(03) 7010 4470", email: "accounts@blueflamegas.example", web: "www.blueflamegas.example",
    bank: { bsb: "063-955", account: "1001 77342" },
    list: { list_id: "8000007E-1551900034", name: "Blueflame Cylinder Gas", abn: "78079624310", notes: null },
  },
  roadhaven: {
    name: "Roadhaven Petroleum Pty Ltd",
    trading: "Roadhaven Fuel Stop",
    alternatives: ["Roadhaven Petroleum", "Roadhaven Fuel Stop", "Roadhaven Fuel Stop Derrimut", "Roadhaven"],
    abn: "41615398724",
    address: ["Lot 12 Drovers Loop", "Derrimut VIC 3026"],
    phone: "(03) 7010 3604",
    bank: null, // a card receipt: no account to pay into
    list: null,
  },
  ironbark: {
    name: "Ironbark Workwear & Safety Pty Ltd",
    alternatives: ["Ironbark Workwear & Safety"],
    abn: "65162703942",
    address: ["3/48 Selvedge Street", "Tullamarine VIC 3043"],
    phone: "(03) 7010 5935", email: "accounts@ironbarkworkwear.example", web: "www.ironbarkworkwear.example",
    bank: { bsb: "083-972", account: "18 660 4031" },
    list: null, // not listed; a similarly named business with a different ABN is (see LIST_ONLY)
  },
  brennick: {
    name: "Brennick Process Equipment, Inc.",
    alternatives: ["Brennick Process Equipment"],
    abn: null, // an overseas supplier
    address: ["2150 Hatchery Parkway", "Gainesville, GA 30501", "United States of America"],
    phone: "+1 (770) 555-0164", email: "ar@brennickprocess.example", web: "www.brennickprocess.example",
    bank: null, // a US wire account is printed, which is not a BSB and account number
    wire: { bank: "First Chattahoochee Bank & Trust", routing: "061 299 871", account: "0048817725", swift: "FCBTUS3A" },
    list: { list_id: "8000008C-1562210945", name: "Brennick Process Equipment Inc (USA)", abn: null, notes: null },
  },
  polar: {
    name: "Polar Reach Refrigeration Pty Ltd",
    alternatives: ["Polar Reach Refrigeration"],
    abn: "14643819078",
    address: ["22 Brine Street", "Keysborough VIC 3173"],
    phone: "(03) 7010 6408", email: "service@polarreach.example", web: "www.polarreach.example",
    bank: { bsb: "063-929", account: "1220 5518" },
    list: null,
  },
  harbourline: {
    name: "Harbourline Foodservice Pty Ltd",
    alternatives: ["Harbourline Foodservice"],
    abn: "24096157489",
    address: ["410 Wharf Shed Road", "Port Melbourne VIC 3207"],
    phone: "(03) 7010 7250", email: "ap@harbourlinefoodservice.example", web: "www.harbourlinefoodservice.example",
    bank: null,
    list: null, // a customer of ours, not a supplier
  },
  dunmore: {
    name: "Dunmore Stainless Fabrication Pty Ltd",
    alternatives: ["Dunmore Stainless Fabrication"],
    abn: "77151740635",
    address: ["9 Planishing Court", "Hallam VIC 3803"],
    phone: "(03) 7010 3186", email: "admin@dunmorestainless.example", web: "www.dunmorestainless.example",
    bank: { bsb: "033-974", account: "209 688" },
    list: { list_id: "80000091-1570338450", name: "Dunmore Stainless Fabrication", abn: "77151740635", notes: null },
  },
  clearwrap: {
    name: "Clearwrap Films & Trays Pty Ltd",
    alternatives: ["Clearwrap Films & Trays"],
    abn: "63127498168",
    address: ["70 Extruder Road", "Keysborough VIC 3173"],
    phone: "(03) 7010 8843", email: "accounts@clearwrap.example", web: "www.clearwrap.example",
    bank: { bsb: "083-915", account: "55 903 2714" },
    list: { list_id: "80000096-1571402266", name: "Clearwrap Films and Trays", abn: "63127498168", notes: null },
  },
  yarrowee: {
    name: "Yarrowee Pastoral Co Pty Ltd", // the legal entity, printed beside the ABN
    trading: "Wattle Gully Free Range", // the name in big letters at the top
    alternatives: [
      "Yarrowee Pastoral Co",
      "Wattle Gully Free Range",
      "Yarrowee Pastoral Co Pty Ltd trading as Wattle Gully Free Range",
      "Yarrowee Pastoral Co Pty Ltd t/a Wattle Gully Free Range",
    ],
    abn: "29068932543",
    address: ["1180 Quarry Paddock Road", "Meredith VIC 3333"],
    phone: "(03) 5550 0177", email: "office@wattlegully.example", web: "www.wattlegully.example",
    bank: { bsb: "633-908", account: "1474 90226" },
    list: {
      list_id: "8000009B-1580114709",
      name: "Wattle Gully Free Range",
      abn: "29068932543",
      notes: "The kill sheet number printed on their invoices is our order reference: put it in po_number.",
    },
  },
};

/**
 * Entries in the known-supplier list that issued none of the documents: near-miss decoys (a similar name, a different
 * ABN) and ordinary suppliers that simply are not involved.
 */
const LIST_ONLY = [
  { list_id: "80000058-1533019854", name: "Kestrel Cartage & Couriers", abn: "45629061374", notes: null }, // decoy for Kestrel Carton
  { list_id: "8000005B-1524471090", name: "Frostline Cold Storage Pty Ltd", abn: "22637144202", notes: null }, // decoy for Frostline Transport
  { list_id: "80000073-1544003318", name: "Sentinel Pest Management Pty Ltd", abn: "80641205834", notes: null }, // decoy for Sentinel Labs
  { list_id: "80000085-1560023178", name: "Ironbark Safety Supplies (Vic) Pty Ltd", abn: "14108655232", notes: null }, // decoy: Ironbark Workwear is NOT listed
  { list_id: "80000034-1502333527", name: "Tallowood Timber & Pallets", abn: "47634570193", notes: null }, // decoy for Tallowwood
  { list_id: "8000006E-1540119240", name: "Crewline Scaffolding & Rigging", abn: "41650029815", notes: null }, // decoy for Crewline
  { list_id: "8000009C-1580115002", name: "Redgum Livestock Carriers Pty Ltd", abn: "15113086794", notes: null }, // the carrier named on the grower's invoice
  { list_id: "800000A2-1584400671", name: "Signalhouse Telecom Pty Ltd", abn: "41140395624", notes: null },
  { list_id: "800000A5-1584401938", name: "Pruett Lang & Associates (accountants)", abn: "52602188456", notes: null },
  { list_id: "800000A9-1590027714", name: "Westgate Shire Council", abn: "14005293167", notes: null },
  { list_id: "800000AC-1590031105", name: "Baywest Rendering & By-Products Pty Ltd", abn: "62136724804", notes: null },
  { list_id: "800000B1-1593378260", name: "Pacific Crest Fuel Cards Pty Ltd", abn: "15169051272", notes: null },
];

/** Other ABNs printed on documents that are not the supplier's (so the tests can check they are well-formed too). */
const OTHER_ABNS = {
  stonebridge: "81004188676", // the insurer named on the broker's invoice
};

// ---------------------------------------------------------------------------------------------------------------------
// The documents
//
// An invoice or credit note is described by:
//   gst        how the document charges and shows GST:
//                "on_subtotal"  lines exclude GST; GST is 10% of the taxable lines, worked out once at the bottom
//                "per_line"     lines exclude GST; GST is printed for each line and the GST total is their sum
//                "included"     line amounts include GST; the document states the GST inside the total
//                "zero"         the document says there is no GST (GST 0.00 / GST free)
//                "none"         the document says nothing about GST at all
//   lines      each with qty x price (decimal text), or an `amount` in cents, or an `amount(earlierLines)` function;
//              `disc` is a line discount in percent; `tax` overrides the default treatment for the mode;
//              `find` is a short piece of the printed description that picks this line out (description_contains)
//   roundingAllowance  cents by which the lines' own GST may differ from the printed GST total. Zero unless the
//              fixture is about rounding.
// Credit notes are described as positive amounts (what is being credited); the template decides how they are shown.
// ---------------------------------------------------------------------------------------------------------------------
const FREIGHT_ROWS = [
  // date, consignment note, receiver, suburb, chilled/frozen, pallets, kg, charge in cents (ex GST)
  ["2026-11-23", "FL2281440", "Airport Flight Catering", "Tullamarine", "C", 2, 1232, 11950],
  ["2026-11-23", "FL2281457", "Goldfields Catering Supplies", "Ballarat", "F", 10, 4160, 96310],
  ["2026-11-23", "FL2281458", "Goldfields Catering Supplies", "Ballarat", "C", 7, 3465, 61860],
  ["2026-11-23", "FL2281475", "Bayside Chicken Shops", "Mulgrave", "C", 3, 1422, 15420],
  ["2026-11-23", "FL2281510", "Goldfields Catering Supplies", "Ballarat", "C", 9, 4671, 74940],
  ["2026-11-23", "FL2281544", "Harbourline Foodservice", "Port Melbourne", "F", 1, 413, 7860],
  ["2026-11-24", "FL2281573", "Northgate Meats", "Somerton", "C", 11, 4697, 55510],
  ["2026-11-24", "FL2281576", "Pier Street Providores", "Geelong", "C", 3, 1554, 36620],
  ["2026-11-24", "FL2281607", "Westside Charcoal Chicken Group", "Sunshine West", "C", 7, 4249, 36810],
  ["2026-11-24", "FL2281624", "Goldfields Catering Supplies", "Ballarat", "C", 9, 3519, 74890],
  ["2026-11-24", "FL2281653", "Airport Flight Catering", "Tullamarine", "C", 5, 1965, 28060],
  ["2026-11-25", "FL2281681", "Bayside Chicken Shops", "Mulgrave", "F", 8, 3848, 33410],
  ["2026-11-25", "FL2281716", "Valley Fresh Distributors", "Shepparton", "C", 1, 596, 16240],
  ["2026-11-25", "FL2281727", "Pier Street Providores", "Geelong", "C", 2, 1078, 26240],
  ["2026-11-25", "FL2281747", "Kingsway Poultry Wholesale", "Epping", "C", 11, 4521, 55270],
  ["2026-11-25", "FL2281763", "Campaspe Foodservice", "Bendigo", "C", 6, 3660, 67500],
  ["2026-11-25", "FL2281792", "Valley Fresh Distributors", "Shepparton", "C", 5, 2805, 45450],
  ["2026-11-26", "FL2281797", "Northgate Meats", "Somerton", "F", 10, 5510, 44290],
  ["2026-11-26", "FL2281802", "Harbourline Foodservice", "Port Melbourne", "F", 10, 5330, 41130],
  ["2026-11-26", "FL2281835", "Campaspe Foodservice", "Bendigo", "C", 8, 3304, 73540],
  ["2026-11-26", "FL2281853", "Westside Charcoal Chicken Group", "Sunshine West", "F", 10, 5270, 52150],
  ["2026-11-26", "FL2281857", "Westside Charcoal Chicken Group", "Sunshine West", "C", 10, 6000, 50220],
  ["2026-11-27", "FL2281858", "Goldfields Catering Supplies", "Ballarat", "C", 3, 1320, 37570],
  ["2026-11-27", "FL2281868", "Airport Flight Catering", "Tullamarine", "C", 4, 2280, 19310],
  ["2026-11-27", "FL2281874", "Valley Fresh Distributors", "Shepparton", "C", 7, 3871, 60710],
  ["2026-11-27", "FL2281903", "Valley Fresh Distributors", "Shepparton", "C", 9, 5121, 95540],
  ["2026-11-27", "FL2281909", "Goldfields Catering Supplies", "Ballarat", "F", 4, 2428, 37370],
  ["2026-11-28", "FL2281940", "Campaspe Foodservice", "Bendigo", "C", 9, 3582, 98430],
  ["2026-11-28", "FL2281967", "Harbourline Foodservice", "Port Melbourne", "C", 5, 2515, 22360],
  ["2026-11-28", "FL2281971", "Goldfields Catering Supplies", "Ballarat", "F", 4, 2120, 40560],
  ["2026-11-28", "FL2282005", "Kingsway Poultry Wholesale", "Epping", "C", 5, 2015, 27580],
  ["2026-11-28", "FL2282024", "Goldfields Catering Supplies", "Ballarat", "F", 8, 3408, 69770],
];

const amounts = (lines) => sum(lines.map((l) => l.amount));

const DOCS = [
  // a ------------------------------------------------------------------------------------------------------------------
  {
    id: "plain-gst",
    title: "Carton supplier: three lines priced before GST, GST shown once at the bottom",
    file: "plain-gst.pdf",
    supplier: "kestrel",
    tests: [
      "the plain case: three lines priced ex-GST, GST 10% shown once at the bottom, then the total",
      "dates printed dd/mm/yyyy",
      "purchase order number",
      "a similarly named business (Kestrel Cartage & Couriers) is in the supplier list with a different ABN",
    ],
    invoices: [
      {
        kind: "invoice", pages: [1, 1],
        number: "KC-048213", date: "2026-11-24", due: "2026-12-24", po: "SPP-7741", statesCurrency: null,
        gst: "on_subtotal", printsSubtotal: true,
        lines: [
          { code: "CTN-15WB", desc: "Carton 15 kg whole bird, printed 2 colour, 590 x 390 x 180 mm", find: "whole bird", qty: "2400", unit: "ea", price: "1.42" },
          { code: "CTN-12FP", desc: "Carton 12 kg fillet, poly-lined, 580 x 380 x 140 mm", find: "fillet, poly-lined", qty: "1800", unit: "ea", price: "1.18" },
          { code: "FRT-MET", desc: "Pallet delivery, metro", find: "Pallet delivery", qty: "2", unit: "plt", price: "65.00" },
        ],
      },
    ],
  },

  // b ------------------------------------------------------------------------------------------------------------------
  {
    id: "inc-gst-lines",
    title: "Knife supplier: prices and amounts include GST, with only \"Total includes GST of\" to say so",
    file: "inc-gst-lines.pdf",
    supplier: "bladeworks",
    tests: [
      "line prices and line amounts INCLUDE GST",
      "the only GST statement is \"Total includes GST of $x\": no ex-GST subtotal is printed, so subtotal_ex_gst is null",
      "GST worked out line by line comes to one cent more than the GST printed for the whole invoice (rounding)",
      "date printed d Mmm yyyy",
      "payment terms without a due date printed as a date (due_date is null)",
    ],
    invoices: [
      {
        kind: "invoice", pages: [1, 1],
        number: "104577", date: "2026-12-03", due: null, po: null, statesCurrency: null,
        gst: "included", printsSubtotal: false, roundingAllowance: 1,
        lines: [
          { code: "BK-615Y", desc: "Boning knife 6in curved stiff, yellow handle", find: "Boning knife", qty: "12", unit: "ea", price: "38.50" },
          { code: "SS-12OD", desc: "Sharpening steel 12in oval, diamond coated", find: "Sharpening steel", qty: "4", unit: "ea", price: "98.50" },
          { code: "MG-SSM", desc: "Chain mesh glove stainless, reversible, size M", find: "Chain mesh glove", qty: "3", unit: "ea", price: "189.00" },
        ],
      },
    ],
  },

  // c ------------------------------------------------------------------------------------------------------------------
  {
    id: "mixed-gst-marked",
    title: "Ingredients supplier: some lines GST-free, the taxable ones marked with an asterisk",
    file: "mixed-gst-marked.pdf",
    supplier: "tallowwood",
    tests: [
      "taxable lines are marked with an asterisk and a legend explains it; unmarked lines are GST-free",
      "subtotal, GST and total are all printed; GST is 10% of the marked lines only",
      "dates printed dd.mm.yy",
      "the document states its currency (AUD)",
      "the supplier list has this supplier as \"P/L\" and a similarly named decoy (Tallowood Timber & Pallets)",
    ],
    invoices: [
      {
        kind: "invoice", pages: [1, 1],
        number: "INV-20931", date: "2026-11-17", due: "2026-12-31", po: "SPP-7698", statesCurrency: "AUD",
        gst: "on_subtotal", printsSubtotal: true,
        lines: [
          { code: "SAL-F25", desc: "Brine salt, fine, food grade 25 kg bag", find: "Brine salt", qty: "40", unit: "bag", price: "14.60", tax: "gst_free" },
          { code: "RFC-20", desc: "Rice flour coating base 20 kg bag", find: "Rice flour", qty: "15", unit: "bag", price: "41.20", tax: "gst_free" },
          { code: "HN-W1000", desc: "Hairnets disposable white (ctn 1000)", find: "Hairnets", qty: "6", unit: "ctn", price: "38.90", tax: "taxable" },
          { code: "GLV-NBL", desc: "Nitrile gloves blue, powder free, size L (ctn 10 x 100)", find: "Nitrile gloves", qty: "8", unit: "ctn", price: "79.50", tax: "taxable" },
          { code: "VIN-W15", desc: "White vinegar 10% 15 L drum", find: "White vinegar", qty: "10", unit: "drum", price: "21.35", tax: "gst_free" },
          { code: "DEL-Z2", desc: "Delivery, zone 2", find: "Delivery, zone 2", qty: "1", unit: "ea", price: "45.00", tax: "taxable" },
        ],
      },
    ],
  },

  // d ------------------------------------------------------------------------------------------------------------------
  {
    id: "gst-free-only",
    title: "Water corporation: a quarterly account with no GST at all",
    file: "gst-free-only.pdf",
    supplier: "karrawong",
    tests: [
      "no GST anywhere: the bill says the charges are GST free and prints GST $0.00",
      "usage charged at rates with four decimals",
      "dates printed with the month in words (12 November 2026)",
      "a BPAY biller code and reference are printed beside the bank account: only the BSB and account are payment details",
      "the supplier list has this supplier without an ABN, so it can only be matched by name",
    ],
    invoices: [
      {
        kind: "invoice", pages: [1, 1],
        number: "W-88204417", date: "2026-11-12", due: "2026-12-03", po: null, statesCurrency: null,
        gst: "zero", printsSubtotal: true,
        lines: [
          { desc: "Water usage", find: "Water usage", qty: "1286", unit: "kL", price: "3.4412" },
          { desc: "Sewage disposal", find: "Sewage disposal", qty: "1093", unit: "kL", price: "2.1057" },
          { desc: "Trade waste volume", find: "Trade waste volume", qty: "964", unit: "kL", price: "1.2874" },
          { desc: "Water service charge (1 Oct 2026 to 31 Dec 2026)", find: "Water service charge", qty: "1", unit: null, price: "58.91" },
          { desc: "Sewerage service charge (1 Oct 2026 to 31 Dec 2026)", find: "Sewerage service charge", qty: "1", unit: null, price: "122.47" },
          { desc: "Trade waste agreement fee (quarterly)", find: "Trade waste agreement fee", qty: "1", unit: null, price: "96.30" },
        ],
      },
    ],
    detail: {
      accountNumber: "40 7715 2063",
      bpay: { biller: "418822", ref: "4077 1520 6388" },
      property: "27 Cannery Lane, Southbank VIC 3006",
      period: ["2026-08-11", "2026-11-09"],
      meters: [
        { meter: "KVW118204", previous: 48112, current: 49398 }, // 1,286 kL, the water usage line
      ],
    },
  },

  // e ------------------------------------------------------------------------------------------------------------------
  {
    id: "per-line-gst-columns",
    title: "Cleaning chemicals: ex-GST, GST and inc-GST columns on every line",
    file: "per-line-gst-columns.pdf",
    supplier: "brightline",
    tests: [
      "every line shows its amount before GST, its GST and its amount including GST",
      "the GST column adds up to one cent more than 10% of the subtotal because each line is rounded on its own; the printed totals are the truth",
      "dates printed dd/mm/yyyy",
    ],
    invoices: [
      {
        kind: "invoice", pages: [1, 1],
        number: "SI-00071852", date: "2026-11-18", due: "2026-12-18", po: "SPP-7705", statesCurrency: null,
        gst: "per_line", printsSubtotal: true,
        lines: [
          { code: "CAF-20", desc: "Chlorinated alkaline foam cleaner 20 L", find: "foam cleaner", qty: "14", unit: "drum", price: "67.45" },
          { code: "PAA-20", desc: "Peracetic acid sanitiser 5% 20 L", find: "Peracetic acid", qty: "9", unit: "drum", price: "118.85" },
          { code: "QNR-5", desc: "Quat sanitiser no-rinse 5 L", find: "Quat sanitiser", qty: "24", unit: "ea", price: "23.15" },
          { code: "DSC-20", desc: "Acid descaler CIP 20 L", find: "Acid descaler", qty: "7", unit: "drum", price: "54.95" },
          { code: "HSA-5", desc: "Hand soap antibacterial 5 L pod", find: "Hand soap", qty: "12", unit: "ea", price: "31.40" },
          { code: "DGD", desc: "Dangerous goods delivery fee", find: "Dangerous goods delivery", qty: "1", unit: "ea", price: "35.00" },
        ],
      },
    ],
  },

  // f ------------------------------------------------------------------------------------------------------------------
  {
    id: "electricity-with-arrears",
    title: "Electricity retailer: new charges plus an unpaid balance from the last bill",
    file: "electricity-with-arrears.pdf",
    supplier: "ninefold",
    tests: [
      "previous balance, a payment received, and an unpaid amount carried forward",
      "the bill is for the NEW CHARGES: subtotal, GST and total are the new charges only",
      "the total amount due is larger than the invoice total because it includes the unpaid balance (amount_due)",
      "usage rates with four decimals; a payment shown with CR",
      "dates printed d Mmm yyyy",
    ],
    invoices: [
      {
        kind: "invoice", pages: [1, 1],
        number: "E-30077418", date: "2026-11-27", due: "2026-12-17", po: null, statesCurrency: null,
        gst: "on_subtotal", printsSubtotal: true,
        arrears: { previous: 1487236, paid: 900000, paidOn: "2026-11-05" },
        lines: [
          { desc: "Peak energy", find: "Peak energy", qty: "38412", unit: "kWh", price: "0.2841" },
          { desc: "Off-peak energy", find: "Off-peak energy", qty: "51067", unit: "kWh", price: "0.1723" },
          { desc: "Demand charge", find: "Demand charge", qty: "212", unit: "kVA", price: "11.4200" },
          { desc: "Daily supply charge", find: "Daily supply charge", qty: "31", unit: "days", price: "1.8750" },
          { desc: "Metering service charge", find: "Metering service charge", qty: "31", unit: "days", price: "2.2000" },
          { desc: "Environmental certificate charges", find: "Environmental certificate", qty: "89479", unit: "kWh", price: "0.0214" },
          { desc: "Market and regulated charges", find: "Market and regulated", qty: "89479", unit: "kWh", price: "0.0009" },
        ],
      },
    ],
    detail: {
      accountNumber: "7300 4418 02",
      nmi: "6305 0417 729",
      site: "27 Cannery Lane, Southbank VIC 3006",
      period: ["2026-10-22", "2026-11-21"],
      bpay: { biller: "77123", ref: "7300 4418 0251" },
      history: [71, 78, 83, 80, 86, 92, 89], // percent bar heights for the usage chart (decoration only)
    },
  },

  // g ------------------------------------------------------------------------------------------------------------------
  {
    id: "insurance",
    title: "Insurance broker: premium, levy, stamp duty and broker fee, GST on some components only",
    file: "insurance.pdf",
    supplier: "harrowgate",
    tests: [
      "a table with one row per component: premium, levy, stamp duty, broker fee",
      "GST on the premium, the levy and the broker fee but none on stamp duty",
      "the insurer's name and ABN are printed as well; the broker is the supplier",
      "dates printed dd/mm/yyyy",
    ],
    invoices: [
      {
        kind: "invoice", pages: [1, 1],
        number: "HL-2026-11873", date: "2026-11-13", due: "2026-11-30", po: null, statesCurrency: null,
        gst: "per_line", printsSubtotal: true,
        lines: [
          { desc: "Base premium", find: "Base premium", amount: 1845000 },
          { desc: "Terrorism insurance levy", find: "Terrorism insurance levy", amount: (prev) => pctOf(prev[0].amount, "3") },
          { desc: "Stamp duty (Victoria)", find: "Stamp duty", amount: (prev) => pctOf(sum(prev.map((l) => l.amount + l.gst)), "10"), tax: "gst_free" },
          { desc: "Broker fee", find: "Broker fee", amount: 125000 },
        ],
      },
    ],
    detail: {
      policyClass: "Industrial Special Risks (property and business interruption)",
      policyNumber: "ISR-04417-2209",
      insurer: "Stonebridge Mutual Insurance Limited",
      insurerAbn: OTHER_ABNS.stonebridge,
      period: ["2026-11-30", "2027-11-30"],
      insured: "27 Cannery Lane, Southbank VIC 3006: processing plant, cold rooms, plant and stock",
      clientCode: "SOUTHB01",
      afsl: "418 227",
    },
  },

  // h ------------------------------------------------------------------------------------------------------------------
  {
    id: "freight-two-pages",
    title: "Refrigerated transport: 32 consignments and a fuel levy over two pages",
    file: "freight-two-pages.pdf",
    supplier: "frostline",
    tests: [
      "32 consignment lines over two pages, plus a fuel levy line worked out as a percentage",
      "a page subtotal carried forward at the foot of page 1 and brought forward at the top of page 2 (not lines)",
      "totals only on the last page",
      "date printed dd-Mmm-yy",
      "a similarly named business (Frostline Cold Storage) is in the supplier list with a different ABN",
    ],
    invoices: [
      {
        kind: "invoice", pages: [1, 2],
        number: "FR-118204", date: "2026-11-30", due: "2026-12-14", po: null, statesCurrency: null,
        gst: "on_subtotal", printsSubtotal: true,
        lines: [
          ...FREIGHT_ROWS.map(([date, con, receiver, suburb, temp, pallets, kg, charge]) => ({
            code: con, desc: `${receiver}, ${suburb}`, find: con, qty: String(pallets), unit: "plt", amount: charge, freight: { date, temp, kg },
          })),
          { desc: "Fuel levy 14.5% on freight charges", find: "Fuel levy", amount: (prev) => pctOf(amounts(prev), "14.5") },
        ],
      },
    ],
    detail: { weekEnding: "2026-11-28", customerCode: "SOUPOU", firstPageRows: 21 },
  },

  // i ------------------------------------------------------------------------------------------------------------------
  {
    id: "credit-note",
    title: "Label supplier: an adjustment note for returned goods",
    file: "credit-note.pdf",
    supplier: "printwell",
    tests: [
      "an adjustment note (credit note), not an invoice: kind must be credit_note",
      "amounts are printed as positive numbers under the heading \"Credit\"",
      "it refers to the original invoice number, which is not this document's number",
      "date printed dd.mm.yyyy",
    ],
    invoices: [
      {
        kind: "credit_note", pages: [1, 1],
        number: "AN-003318", date: "2026-11-25", due: null, po: null, statesCurrency: null,
        gst: "on_subtotal", printsSubtotal: true,
        lines: [
          { code: "LBL-WC16", desc: "Thermal label 100 x 150 mm \"Whole Chicken Size 16\", misprinted barcode (roll of 1000)", find: "Thermal label", qty: "36", unit: "roll", price: "14.85" },
          { code: "RIB-110", desc: "Thermal transfer ribbon 110 mm x 300 m, faulty batch", find: "transfer ribbon", qty: "12", unit: "roll", price: "9.40" },
          { code: "FRT", desc: "Freight on original delivery", find: "Freight on original delivery", qty: "1", unit: "ea", price: "28.00" },
        ],
      },
    ],
    detail: { originalInvoice: "PL-061947", originalDate: "2026-10-16", returnAuthority: "RA-2291" },
  },

  // j ------------------------------------------------------------------------------------------------------------------
  {
    id: "credit-note-negative",
    title: "Pallet hire: a credit issued as a \"Tax Invoice\" with negative amounts in brackets",
    file: "credit-note-negative.pdf",
    supplier: "loadbase",
    tests: [
      "headed Tax Invoice, but every amount is negative: it is a credit (kind credit_note, amounts read as positive)",
      "negative numbers shown in brackets",
      "a unit rate with four decimals",
      "date printed with the month in words",
    ],
    invoices: [
      {
        kind: "credit_note", pages: [1, 1],
        number: "LB-7730915", date: "2026-11-30", due: null, po: null, statesCurrency: null,
        gst: "on_subtotal", printsSubtotal: true,
        lines: [
          { code: "HIRE-REV", desc: "Hire charge reversal: 86 pallets x 14 days, transfer docket 220417 not recorded", find: "Hire charge reversal", qty: "1204", unit: "pallet days", price: "0.1850" },
          { code: "COMP-REV", desc: "Lost equipment compensation reversal: standard timber pallet", find: "compensation reversal", qty: "6", unit: "ea", price: "38.00" },
          { code: "ADMIN", desc: "Transfer fee refund", find: "Transfer fee refund", qty: "1", unit: "ea", price: "12.50" },
        ],
      },
    ],
    detail: { hireAccount: "4-118-2207", period: ["2026-11-01", "2026-11-30"] },
  },

  // k ------------------------------------------------------------------------------------------------------------------
  {
    id: "statement",
    title: "Labour hire: a monthly statement of account",
    file: "statement.pdf",
    supplier: "crewline",
    tests: [
      "a statement listing six invoices and a payment with an ageing table: NOT a bill (kind statement, no lines)",
      "a payment shown with CR",
      "a similarly named business (Crewline Scaffolding & Rigging) is in the supplier list with a different ABN",
    ],
    invoices: [
      { kind: "statement", pages: [1, 1], number: null, date: "2026-11-30", statesCurrency: null },
    ],
    detail: {
      customerCode: "SBPP-01",
      rows: [
        { date: "2026-10-16", ref: "CW-21871", text: "Invoice: labour hire week ending 11 Oct 2026", debit: 1984060 },
        { date: "2026-10-23", ref: "CW-21902", text: "Invoice: labour hire week ending 18 Oct 2026", debit: 2111725 },
        { date: "2026-10-30", ref: "CW-21946", text: "Invoice: labour hire week ending 25 Oct 2026", debit: 2040280 },
        { date: "2026-11-06", ref: "CW-21988", text: "Invoice: labour hire week ending 1 Nov 2026", debit: 2276120 },
        { date: "2026-11-12", ref: "EFT 004417", text: "Payment received, thank you", credit: 4095785 },
        { date: "2026-11-13", ref: "CW-22031", text: "Invoice: labour hire week ending 8 Nov 2026", debit: 1926650 },
        { date: "2026-11-20", ref: "CW-22075", text: "Invoice: labour hire week ending 15 Nov 2026", debit: 2095830 },
      ],
    },
  },

  // l ------------------------------------------------------------------------------------------------------------------
  {
    id: "two-invoices-one-file",
    title: "Food laboratory: two separate tax invoices in one PDF",
    file: "two-invoices-one-file.pdf",
    supplier: "sentinel",
    tests: [
      "one PDF holding two separate tax invoices from the same supplier, one per page",
      "different numbers, dates and totals: two entries are expected, each with its own page",
      "a similarly named business (Sentinel Pest Management) is in the supplier list with a different ABN",
    ],
    invoices: [
      {
        kind: "invoice", pages: [1, 1],
        number: "SFL-40718", date: "2026-11-19", due: "2026-12-19", po: "SPP-7701", statesCurrency: null,
        gst: "on_subtotal", printsSubtotal: true,
        lines: [
          { code: "MIC-SAL", desc: "Salmonella detection, carcass rinse", find: "Salmonella", qty: "12", unit: "test", price: "46.00" },
          { code: "MIC-CAM", desc: "Campylobacter enumeration, carcass rinse", find: "Campylobacter", qty: "12", unit: "test", price: "58.00" },
          { code: "MIC-ENV", desc: "Total viable count and E. coli, environmental swab", find: "Total viable count", qty: "20", unit: "test", price: "22.50" },
          { code: "COUR", desc: "Chilled sample courier pick-up", find: "courier", qty: "1", unit: "ea", price: "35.00" },
        ],
        job: "J26-11482", received: "2026-11-16",
      },
      {
        kind: "invoice", pages: [2, 2],
        number: "SFL-40762", date: "2026-11-26", due: "2026-12-26", po: "SPP-7719", statesCurrency: null,
        gst: "on_subtotal", printsSubtotal: true,
        lines: [
          { code: "MIC-LIS", desc: "Listeria monocytogenes detection, environmental swab", find: "Listeria", qty: "30", unit: "test", price: "39.00" },
          { code: "SL-MAP", desc: "Shelf-life trial, MAP fillet, days 0, 5 and 9", find: "Shelf-life trial", qty: "3", unit: "trial", price: "210.00" },
          { code: "WAT-POT", desc: "Water potability suite", find: "Water potability", qty: "2", unit: "sample", price: "128.00" },
          { code: "COUR", desc: "Chilled sample courier pick-up", find: "courier", qty: "1", unit: "ea", price: "35.00" },
        ],
        job: "J26-11547", received: "2026-11-23",
      },
    ],
  },

  // m ------------------------------------------------------------------------------------------------------------------
  {
    id: "invoice-plus-terms-pages",
    title: "Maintenance contractor: a one-page invoice, then two pages of terms and a remittance slip",
    file: "invoice-plus-terms-pages.pdf",
    supplier: "torque",
    tests: [
      "a one-page invoice followed by two pages of terms and conditions",
      "a tear-off remittance slip on the last page repeats the invoice number and the total: still ONE invoice",
      "the terms mention other dollar figures and percentages that are not charges",
      "dates printed dd-Mmm-yyyy; hours as a decimal quantity",
    ],
    invoices: [
      {
        kind: "invoice", pages: [1, 3],
        number: "TT-15590", date: "2026-11-20", due: "2026-12-20", po: "SPP-7716", statesCurrency: null,
        gst: "on_subtotal", printsSubtotal: true,
        lines: [
          { code: "LAB-ORD", desc: "Fitter, ordinary hours", find: "ordinary hours", qty: "14.5", unit: "hr", price: "118.00" },
          { code: "LAB-OT", desc: "Fitter, overtime (Saturday)", find: "overtime", qty: "6", unit: "hr", price: "177.00" },
          { code: "OIL-FG220", desc: "Gearbox oil ISO 220 food grade 20 L", find: "Gearbox oil", qty: "2", unit: "drum", price: "264.50" },
          { code: "SCK-SS", desc: "Shackle chain link kit, stainless", find: "Shackle chain link kit", qty: "40", unit: "ea", price: "18.75" },
          { code: "CALL", desc: "Travel and call-out", find: "call-out", qty: "1", unit: "ea", price: "95.00" },
        ],
      },
    ],
    detail: { job: "Scheduled service, evisceration line gearbox and shackle chain", jobNumber: "SJ-8842", serviceDates: ["2026-11-14", "2026-11-17"] },
  },

  // n ------------------------------------------------------------------------------------------------------------------
  {
    id: "photo-docket",
    title: "Gas supplier: a phone photo of a delivery docket that is also the tax invoice",
    file: "photo-docket.jpg",
    supplier: "blueflame",
    tests: [
      "a JPEG phone photo: slightly rotated, skewed, unevenly lit and a little soft",
      "headed Delivery Docket / Tax Invoice: it is an invoice",
      "small print, a signature scribble in the \"received by\" box and a RECEIVED rubber stamp",
      "date printed dd/mm/yy",
    ],
    invoices: [
      {
        kind: "invoice", pages: [1, 1],
        number: "D418872", date: "2026-11-23", due: null, po: "SPP-7709", statesCurrency: null,
        gst: "on_subtotal", printsSubtotal: true,
        lines: [
          { code: "FL18", desc: "LPG forklift cylinder 18 kg, exchange", find: "forklift cylinder", qty: "16", unit: "cyl", price: "41.80" },
          { code: "CO2G", desc: "CO2 food grade, G size, exchange", find: "CO2 food grade", qty: "4", unit: "cyl", price: "62.40" },
          { code: "RENT-G", desc: "Cylinder rental, G size, monthly", find: "Cylinder rental", qty: "6", unit: "cyl", price: "9.90" },
          { code: "DGF", desc: "Delivery and dangerous goods fee", find: "dangerous goods fee", qty: "1", unit: "ea", price: "24.00" },
        ],
      },
    ],
    detail: { customerNumber: "104-7722", driver: "T. Okafor", vehicle: "Truck 14", stampDate: "2026-11-23", emptiesCollected: 20 },
  },

  // o ------------------------------------------------------------------------------------------------------------------
  {
    id: "photo-fuel-receipt",
    title: "Service station: a phone photo of a narrow thermal-printer fuel receipt",
    file: "photo-fuel-receipt.jpg",
    supplier: "roadhaven",
    tests: [
      "a JPEG phone photo of a narrow thermal receipt",
      "litres with a price per litre to three decimals",
      "\"GST included in total\": amounts include GST and no ex-GST subtotal is printed",
      "paid by card: no bank details and no due date are printed",
      "the supplier is not in the supplier list (supplier_list_id is null)",
    ],
    invoices: [
      {
        kind: "invoice", pages: [1, 1],
        number: "0048-117203", date: "2026-11-15", due: null, po: null, statesCurrency: null,
        gst: "included", printsSubtotal: false,
        lines: [
          { desc: "Diesel", find: "Diesel", qty: "142.86", unit: "L", price: "1.899" },
          { desc: "AdBlue 10L", find: "AdBlue", qty: "1", unit: null, price: "24.95" },
        ],
      },
    ],
    detail: { time: "06:42", pump: "07", terminal: "T0048", card: "VISA", cardLast4: "4417", auth: "608215", operator: "Sam" },
  },

  // p ------------------------------------------------------------------------------------------------------------------
  {
    id: "discount-and-surcharge",
    title: "Workwear supplier: line discounts, a trade discount line and a card surcharge",
    file: "discount-and-surcharge.pdf",
    supplier: "ironbark",
    tests: [
      "a discount percentage column: each amount is after the line's discount",
      "a negative \"trade discount\" line, shown with a trailing minus",
      "a card surcharge line",
      "an ambiguous date printed dd/mm/yy with day and month both 12 or less (05/11/26 is 5 November)",
      "an invoice number with leading zeros",
      "the supplier is NOT in the supplier list, but a similarly named business with a different ABN is (supplier_list_id is null)",
    ],
    invoices: [
      {
        kind: "invoice", pages: [1, 1],
        number: "0009412", date: "2026-11-05", due: "2026-12-05", po: "SPP-7688", statesCurrency: null,
        gst: "on_subtotal", printsSubtotal: true,
        lines: [
          { code: "GB-W9", desc: "Gumboot white food grade, steel cap, size 9", find: "Gumboot", qty: "10", unit: "pr", price: "42.00", disc: "10" },
          { code: "AP-HD", desc: "PVC apron heavy duty white 90 x 120 cm", find: "PVC apron", qty: "40", unit: "ea", price: "11.50", disc: "15" },
          { code: "CS-L5", desc: "Cut-resistant sleeve level 5", find: "Cut-resistant sleeve", qty: "24", unit: "pr", price: "16.25" },
          { code: "FJ-L", desc: "Thermal freezer jacket hi-vis, size L", find: "freezer jacket", qty: "6", unit: "ea", price: "89.00", disc: "10" },
          { desc: "Less trade discount 2.5%", find: "trade discount", amount: (prev) => -pctOf(amounts(prev), "2.5") },
          { desc: "Card payment surcharge 1.2%", find: "surcharge", amount: (prev) => pctOf(amounts(prev), "1.2") },
        ],
      },
    ],
    detail: { cardChargeDate: "2026-12-05", accountCode: "SOU118" },
  },

  // q ------------------------------------------------------------------------------------------------------------------
  {
    id: "overseas-usd",
    title: "Overseas parts supplier: an invoice in US dollars with no ABN and no GST",
    file: "overseas-usd.pdf",
    supplier: "brennick",
    tests: [
      "an invoice in US dollars: currency must come back as USD",
      "no ABN and nothing about GST anywhere (supplier_abn, gst_total and subtotal_ex_gst are null; lines are unknown)",
      "dates printed month first (11/25/2026), which can only be read that way",
      "US wire details are printed, which are not a BSB and account number (bank fields are null)",
      "the supplier list has this supplier without an ABN, so it can only be matched by name",
    ],
    invoices: [
      {
        kind: "invoice", pages: [1, 1],
        number: "22817-B", date: "2026-11-25", due: "2026-12-25", po: "SPP-7694", statesCurrency: "USD",
        gst: "none", printsSubtotal: false,
        lines: [
          { code: "40-2217", desc: "Shackle, stainless, 6-inch centers, Model EV-200", find: "Shackle, stainless", qty: "250", unit: "ea", price: "8.40" },
          { code: "17-0933", desc: "Picker finger, rubber, durometer 55 (bag of 500)", find: "Picker finger", qty: "6", unit: "bag", price: "212.00" },
          { code: "62-1180", desc: "Drive belt, scalder agitator", find: "Drive belt", qty: "4", unit: "ea", price: "96.25" },
          { code: "PKG", desc: "Export packing and documentation", find: "Export packing", qty: "1", unit: "ea", price: "85.00" },
          { code: "FRT", desc: "Air freight, ATL to MEL (DAP)", find: "Air freight", qty: "1", unit: "ea", price: "476.50" },
        ],
      },
    ],
    detail: { salesOrder: "SO-118302", shipVia: "Air freight, DAP Melbourne", awb: "618-4402 7715" },
  },

  // r ------------------------------------------------------------------------------------------------------------------
  {
    id: "quote-not-invoice",
    title: "Refrigeration contractor: a quotation that looks like an invoice",
    file: "quote-not-invoice.pdf",
    supplier: "polar",
    tests: [
      "a quotation with priced lines, GST, a total, an ABN and bank details: NOT a bill (kind other, no lines)",
      "the supplier is not in the supplier list (supplier_list_id is null)",
    ],
    invoices: [
      { kind: "other", pages: [1, 1], number: "Q-10482", date: "2026-12-02", statesCurrency: null },
    ],
    detail: {
      validUntil: "2027-01-01",
      depositPct: "40",
      lines: [
        { desc: "Supply and fit replacement semi-hermetic compressor, 30 HP, blast chiller No. 2", qty: "1", unit: "ea", price: "18650.00" },
        { desc: "Refrigerant R449A recharge", qty: "46", unit: "kg", price: "58.00" },
        { desc: "Oil, filter drier, gaskets and consumables", qty: "1", unit: "lot", price: "742.50" },
        { desc: "Labour: two technicians, two days, including commissioning", qty: "32", unit: "hr", price: "125.00" },
        { desc: "Crane hire, half day", qty: "1", unit: "ea", price: "880.00" },
      ],
    },
  },

  // s ------------------------------------------------------------------------------------------------------------------
  {
    id: "remittance-advice",
    title: "A customer's remittance advice: money paid to us, not a bill",
    file: "remittance-advice.pdf",
    supplier: "harbourline",
    tests: [
      "a remittance advice from a customer listing our own invoices and a total paid: NOT a bill (kind other, no lines)",
      "the bank account printed on it is OURS, which is never a supplier's payment details",
      "the issuer is not in the supplier list (supplier_list_id is null)",
    ],
    invoices: [
      { kind: "other", pages: [1, 1], number: "RA-0031877", date: "2026-12-10", statesCurrency: null },
    ],
    detail: {
      eftReference: "HFS0031877",
      rows: [
        { invoice: "SPP-INV-60412", date: "2026-11-03", amount: 841260, deducted: 0, note: "" },
        { invoice: "SPP-INV-60455", date: "2026-11-10", amount: 1193015, deducted: 0, note: "" },
        { invoice: "SPP-INV-60501", date: "2026-11-17", amount: 978740, deducted: 14680, note: "Short delivery claim CL-2291" },
        { invoice: "SPP-INV-60548", date: "2026-11-24", amount: 1225495, deducted: 0, note: "" },
      ],
    },
  },

  // t ------------------------------------------------------------------------------------------------------------------
  {
    id: "part-paid",
    title: "Stainless fabricator: an invoice with a deposit already paid",
    file: "part-paid.pdf",
    supplier: "dunmore",
    tests: [
      "a deposit already paid is taken off: the balance due is less than the invoice total (amount_due)",
      "subtotal, GST and total are the full invoice, not the balance",
      "amounts printed without thousands separators",
      "dates printed dd/mm/yyyy",
    ],
    invoices: [
      {
        kind: "invoice", pages: [1, 1],
        number: "DSF-2291", date: "2026-11-27", due: "2026-12-18", po: "SPP-7652", statesCurrency: null,
        gst: "on_subtotal", printsSubtotal: true,
        deposit: { pct: "50", paidOn: "2026-10-30" },
        lines: [
          { desc: "Supply stainless steel trim table 2400 x 900 mm with cutting board insert, 304 grade", find: "trim table", qty: "2", unit: "ea", price: "3480.00" },
          { desc: "Supply drip tray to suit conveyor C4, 3 mm 304 grade", find: "drip tray", qty: "1", unit: "ea", price: "1275.00" },
          { desc: "Site installation and welding, two fitters", find: "Site installation", qty: "9", unit: "hr", price: "135.00" },
        ],
      },
    ],
    detail: { quoteRef: "DQ-1184" },
  },

  // u ------------------------------------------------------------------------------------------------------------------
  {
    id: "long-descriptions",
    title: "Films and trays: descriptions that wrap over several rows, weights and four-decimal prices",
    file: "long-descriptions.pdf",
    supplier: "clearwrap",
    tests: [
      "descriptions that wrap over two or three rows of the table",
      "product codes and units (kg, ctn, ea)",
      "quantities with three decimals (weights) and unit prices with four decimals",
      "date printed d Mmm yy",
    ],
    invoices: [
      {
        kind: "invoice", pages: [1, 1],
        number: "CW-INV-338104", date: "2026-11-16", due: "2026-12-16", po: "SPP-7690", statesCurrency: null,
        gst: "on_subtotal", printsSubtotal: true,
        lines: [
          { code: "FLM-PVC-450", desc: "Stretch film PVC 450 mm x 1500 m, 12 micron, perforated, food contact approved, for overwrapping tray packs on the automatic wrapper (sold by net weight)", find: "Stretch film PVC", qty: "186.450", unit: "kg", price: "7.8650" },
          { code: "TRY-MAP-1826", desc: "MAP tray PP/EVOH barrier 180 x 260 x 50 mm, black, 2 kg family pack, denesting grade, 400 trays per carton", find: "MAP tray", qty: "45", unit: "ctn", price: "96.4000" },
          { code: "PAD-ABS-90", desc: "Absorbent soaker pad 90 x 150 mm, 40 g absorbency, white, perforated film top sheet, 2000 pads per carton", find: "soaker pad", qty: "30", unit: "ctn", price: "61.2500" },
          { code: "BAG-VAC-3040", desc: "Vacuum pouch 300 x 400 mm, 70 micron PA/PE, for 5 kg bulk fillet, boilable to 85 degrees C for 30 minutes", find: "Vacuum pouch", qty: "12000", unit: "ea", price: "0.1385" },
          { code: "NET-ELS-18", desc: "Elastic poultry netting size 18, white, 50 m rolls, for whole bird trussing (charged by weight)", find: "poultry netting", qty: "24.375", unit: "kg", price: "31.9000" },
          { code: "FRT-3P", desc: "Freight: three pallets, tail-lift delivery", find: "tail-lift delivery", qty: "1", unit: "ea", price: "185.0000" },
        ],
      },
    ],
  },

  // v ------------------------------------------------------------------------------------------------------------------
  {
    id: "supplier-name-trap",
    title: "Live-bird grower: trading name, legal name, our own name in large type and a carrier's name",
    file: "supplier-name-trap.pdf",
    supplier: "yarrowee",
    tests: [
      "a prominent trading name with a different legal entity name beside the ABN: either is the supplier",
      "OUR name in large type, and a carrier's name (the carrier is in the supplier list too): neither is the supplier",
      "a house rule in the supplier list says the kill sheet number is our order reference (po_number)",
      "dates printed dd/mm/yyyy; a rate per kilogram with four decimals",
    ],
    invoices: [
      {
        kind: "invoice", pages: [1, 1],
        number: "WG-1187", date: "2026-11-21", due: "2026-12-05", po: "KS-4471", statesCurrency: null,
        gst: "on_subtotal", printsSubtotal: true,
        lines: [
          { desc: "Live broiler chickens, free range, net live weight", find: "Live broiler chickens", qty: "36840", unit: "kg", price: "1.3100" },
          { desc: "Catching crew", find: "Catching crew", qty: "14620", unit: "birds", price: "0.0450" },
          { desc: "Farm assurance audit levy", find: "audit levy", qty: "1", unit: "ea", price: "120.00" },
        ],
      },
    ],
    detail: {
      carrier: "Redgum Livestock Carriers",
      pickup: "2026-11-18", shed: "Shed 3", birds: 14620, averageWeight: "2.520",
      weighbridgeDocket: "WB-207716", truck: "Rego XQ41TV",
    },
  },
];

// ---------------------------------------------------------------------------------------------------------------------
// Working the documents out
// ---------------------------------------------------------------------------------------------------------------------
const BILL_KINDS = new Set(["invoice", "credit_note"]);
const GST_MODES = new Set(["on_subtotal", "per_line", "included", "zero", "none"]);

/** Every figure of one invoice or credit note, in cents, from its description. */
function computeInvoice(inv) {
  if (!GST_MODES.has(inv.gst)) throw new Error(`${inv.number}: unknown gst mode ${inv.gst}`);
  const defaultTax = inv.gst === "zero" ? "gst_free" : inv.gst === "none" ? "unknown" : "taxable";
  const lines = [];
  for (const raw of inv.lines) {
    const tax = raw.tax || defaultTax;
    let gross = null; // qty x price before a line discount
    let amount;
    if (typeof raw.amount === "function") amount = raw.amount(lines);
    else if (typeof raw.amount === "number") amount = raw.amount;
    else {
      gross = times(raw.qty, raw.price);
      amount = raw.disc ? gross - pctOf(gross, raw.disc) : gross;
    }
    let ex, gst;
    if (tax === "unknown") { ex = amount; gst = null; }
    else if (tax === "gst_free") { ex = amount; gst = 0; }
    else if (inv.gst === "included") { gst = gstIn(amount); ex = amount - gst; }
    else { ex = amount; gst = gstOn(amount); }
    lines.push({ ...raw, tax, gross, amount, ex, gst, inc: gst === null ? null : ex + gst });
  }

  const taxable = lines.filter((l) => l.tax === "taxable");
  const sumAmounts = amounts(lines);
  const lineEx = sum(lines.map((l) => l.ex));
  const lineGst = sum(lines.map((l) => l.gst || 0));
  let subtotalEx, gstTotal, totalInc;
  switch (inv.gst) {
    case "none": subtotalEx = sumAmounts; gstTotal = null; totalInc = sumAmounts; break;
    case "zero": subtotalEx = sumAmounts; gstTotal = 0; totalInc = sumAmounts; break;
    case "included": totalInc = sumAmounts; gstTotal = gstIn(amounts(taxable)); subtotalEx = totalInc - gstTotal; break;
    case "per_line": subtotalEx = lineEx; gstTotal = lineGst; totalInc = subtotalEx + gstTotal; break;
    default: subtotalEx = lineEx; gstTotal = gstOn(sum(taxable.map((l) => l.ex))); totalInc = subtotalEx + gstTotal;
  }

  const m = {
    lines, subtotalEx, gstTotal, totalInc, lineEx, lineGst,
    taxableEx: sum(taxable.map((l) => l.ex)),
    gstFreeEx: sum(lines.filter((l) => l.tax === "gst_free").map((l) => l.ex)),
    carriedForward: null, deposit: null, amountDue: null,
  };
  if (inv.arrears) {
    m.carriedForward = inv.arrears.previous - inv.arrears.paid;
    m.amountDue = m.carriedForward + totalInc;
  }
  if (inv.deposit) {
    m.deposit = pctOf(totalInc, inv.deposit.pct);
    m.amountDue = totalInc - m.deposit;
  }
  return m;
}

/** A statement's running balance and ageing, from its rows. Payments come off the oldest invoices first. */
function computeStatement(detail, statementDate) {
  let balance = 0;
  const rows = detail.rows.map((r) => {
    balance += (r.debit || 0) - (r.credit || 0);
    return { ...r, balance };
  });
  let paid = sum(detail.rows.map((r) => r.credit || 0));
  const day = (iso) => Date.UTC(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)) - 1, Number(iso.slice(8, 10))) / 86400000;
  const ageing = { current: 0, days30: 0, days60: 0, days90: 0 };
  for (const r of detail.rows) {
    if (!r.debit) continue;
    const off = Math.min(paid, r.debit);
    paid -= off;
    const open = r.debit - off;
    const age = day(statementDate) - day(r.date);
    if (age <= 30) ageing.current += open;
    else if (age <= 60) ageing.days30 += open;
    else if (age <= 90) ageing.days60 += open;
    else ageing.days90 += open;
  }
  return { rows, ageing, balance, invoiced: sum(detail.rows.map((r) => r.debit || 0)), paid: sum(detail.rows.map((r) => r.credit || 0)) };
}

/** The figures of the quotation (shown on the page; none of them is an expected answer, because a quote is not a bill). */
function computeQuote(detail) {
  const lines = detail.lines.map((l) => ({ ...l, amount: times(l.qty, l.price) }));
  const subtotal = amounts(lines);
  const gst = gstOn(subtotal);
  const total = subtotal + gst;
  return { lines, subtotal, gst, total, deposit: pctOf(total, detail.depositPct) };
}

/** The figures of the remittance advice. */
function computeRemittance(detail) {
  const rows = detail.rows.map((r) => ({ ...r, paid: r.amount - r.deducted }));
  return { rows, invoiced: sum(rows.map((r) => r.amount)), deducted: sum(rows.map((r) => r.deducted)), paid: sum(rows.map((r) => r.paid)) };
}

/** The model the template prints: one entry per invoice in the file, plus the figures of the non-bill documents. */
function computeDoc(doc) {
  const invoices = doc.invoices.map((inv) => (BILL_KINDS.has(inv.kind) ? computeInvoice(inv) : null));
  const model = { invoices };
  if (doc.id === "statement") model.statement = computeStatement(doc.detail, doc.invoices[0].date);
  if (doc.id === "quote-not-invoice") model.quote = computeQuote(doc.detail);
  if (doc.id === "remittance-advice") model.remittance = computeRemittance(doc.detail);
  return model;
}

// ---------------------------------------------------------------------------------------------------------------------
// The expected answers
// ---------------------------------------------------------------------------------------------------------------------
function expectedInvoice(doc, inv, m) {
  const s = SUPPLIERS[doc.supplier];
  const isBill = BILL_KINDS.has(inv.kind);
  const bank = isBill && s.bank ? s.bank : null;
  return {
    kind: inv.kind,
    page_from: inv.pages[0],
    page_to: inv.pages[1],
    supplier_name: s.name,
    supplier_name_alternatives: s.alternatives || [],
    supplier_abn: s.abn || null,
    supplier_list_id: s.list ? s.list.list_id : null,
    invoice_number: inv.number || null,
    invoice_date: inv.date || null,
    due_date: (isBill && inv.due) || null,
    po_number: (isBill && inv.po) || null,
    currency: inv.statesCurrency || null,
    // For a statement or other non-bill, the money, bank and line fields are null: nothing on it is to be entered.
    subtotal_ex_gst_cents: isBill && inv.printsSubtotal ? m.subtotalEx : null,
    gst_total_cents: isBill ? m.gstTotal : null,
    total_inc_gst_cents: isBill ? m.totalInc : null,
    amount_due_cents: isBill ? m.amountDue : null, // only when it differs from the total
    bank_bsb: bank ? digits(bank.bsb) : null,
    bank_account: bank ? digits(bank.account) : null,
    rounding_allowance_cents: (isBill && inv.roundingAllowance) || 0,
    line_count: isBill ? m.lines.length : 0,
    lines: isBill
      ? m.lines.map((l) => ({
          description_contains: l.find,
          quantity: l.qty === undefined ? null : Number(l.qty),
          amount_ex_gst_cents: l.ex,
          gst_cents: l.gst,
          gst_treatment: l.tax,
        }))
      : [],
  };
}

/** The contents of fixtures/<id>.expected.json. */
function expectedFor(doc) {
  const model = computeDoc(doc);
  return {
    id: doc.id,
    title: doc.title,
    file: doc.file,
    tests: doc.tests,
    context: { suppliers: [] }, // extra known-supplier entries for this document only; none of the samples needs any
    expected: doc.invoices.map((inv, i) => expectedInvoice(doc, inv, model.invoices[i])),
  };
}

/** The contents of fixtures/suppliers.json: the known-supplier list and the id each document should be matched to. */
function suppliersJson() {
  const listed = Object.values(SUPPLIERS).filter((s) => s.list).map((s) => s.list);
  const suppliers = [...listed, ...LIST_ONLY].slice().sort((a, b) => (a.name.toLowerCase() < b.name.toLowerCase() ? -1 : 1));
  const expected_supplier_list_id = {};
  for (const doc of DOCS) expected_supplier_list_id[doc.id] = SUPPLIERS[doc.supplier].list ? SUPPLIERS[doc.supplier].list.list_id : null;
  return {
    business: { name: BUSINESS.name, abn: BUSINESS.abn },
    today: TODAY,
    suppliers,
    expected_supplier_list_id,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Checks on the data itself (run by the generator before anything is rendered)
// ---------------------------------------------------------------------------------------------------------------------
const squash = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

function checkData() {
  const problems = [];
  const bad = (msg) => problems.push(msg);

  if (!abnChecksumOk(BUSINESS.abn)) bad(`Our own ABN fails the checksum: ${BUSINESS.abn}`);
  const abns = new Map();
  const seeAbn = (who, abn) => {
    if (!abn) return;
    if (!abnChecksumOk(abn)) bad(`${who}: ABN ${abn} fails the checksum`);
    if (abns.has(abn) && abns.get(abn) !== who) bad(`${who}: ABN ${abn} is also used by ${abns.get(abn)}`);
    abns.set(abn, who);
  };
  seeAbn("our business", BUSINESS.abn);
  for (const [key, s] of Object.entries(SUPPLIERS)) {
    seeAbn(key, s.abn);
    if (s.list && s.list.abn && s.list.abn !== s.abn) bad(`${key}: the list entry's ABN is not the supplier's`);
  }
  for (const e of LIST_ONLY) seeAbn(e.name, e.abn);
  for (const [who, abn] of Object.entries(OTHER_ABNS)) seeAbn(who, abn);
  const ids = [...Object.values(SUPPLIERS).filter((s) => s.list).map((s) => s.list.list_id), ...LIST_ONLY.map((e) => e.list_id)];
  if (new Set(ids).size !== ids.length) bad("Two entries in the supplier list share a list_id");

  const seen = new Set();
  for (const doc of DOCS) {
    if (seen.has(doc.id)) bad(`Two documents are called ${doc.id}`);
    seen.add(doc.id);
    if (!SUPPLIERS[doc.supplier]) bad(`${doc.id}: no such supplier ${doc.supplier}`);
    const model = computeDoc(doc);
    doc.invoices.forEach((inv, i) => {
      const where = `${doc.id}${doc.invoices.length > 1 ? ` #${i + 1}` : ""}`;
      for (const d of [inv.date, inv.due]) if (d && !isRealDate(d)) bad(`${where}: ${d} is not a real date`);
      const m = model.invoices[i];
      if (!m) return;
      const allowance = inv.roundingAllowance || 0;
      if (m.gstTotal !== null && m.subtotalEx + m.gstTotal !== m.totalInc) bad(`${where}: subtotal + GST is not the total`);
      if (Math.abs(m.lineEx - m.subtotalEx) > allowance) bad(`${where}: lines ex-GST add to ${m.lineEx}, subtotal is ${m.subtotalEx}`);
      if (m.gstTotal !== null && Math.abs(m.lineGst - m.gstTotal) > allowance) bad(`${where}: lines' GST adds to ${m.lineGst}, GST total is ${m.gstTotal}`);
      if (allowance && m.lineGst === m.gstTotal) bad(`${where}: a rounding allowance is stated but the lines add up exactly`);
      for (const l of m.lines) {
        const text = squash(`${l.desc} ${l.code || ""}`);
        if (!text.includes(squash(l.find))) bad(`${where}: "${l.find}" is not in the line "${l.desc}"`);
        const hits = m.lines.filter((o) => squash(`${o.desc} ${o.code || ""}`).includes(squash(l.find))).length;
        if (hits !== 1) bad(`${where}: "${l.find}" picks out ${hits} lines, not one`);
      }
    });
  }
  if (problems.length) throw new Error(`The evaluation data does not hold together:\n  ${problems.join("\n  ")}`);
}

module.exports = {
  TODAY, BUSINESS, SUPPLIERS, LIST_ONLY, OTHER_ABNS, DOCS, FREIGHT_ROWS,
  computeDoc, computeInvoice, expectedFor, suppliersJson, checkData,
  abnChecksumOk, isRealDate,
  // arithmetic and formatting, for the templates
  times, pctOf, gstOn, gstIn, sum, digits, divRound, money, withCommas, fmtDate, fmtAbn, fmtAcn,
};
