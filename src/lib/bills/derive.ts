/**
 * Turns the AI reader's account of a document into a draft bill for a person to check.
 *
 * The lines produced here are stored exactly as they will later be sent to Reckon: an amount excluding GST and an
 * explicit GST amount each. Two shapes are possible. "Summary" builds one or two lines from the document's totals
 * (everything with GST, everything GST-free) coded to the supplier's usual account. "Lines" keeps one line per invoice
 * line. Either way the aim is the same: the lines add up to the printed total, and their GST to the printed GST, to
 * the cent. Where the reading cannot be made to add up, or does not say how a line is taxed, nothing is guessed:
 * the gap is left visible for the reviewer and validation will not let the bill through until it is closed.
 */
import { normaliseAbn } from "@/lib/abn";
import { resolveReaderDate } from "@/lib/dates";
import type { ExtractedInvoice, ExtractedLine } from "@/lib/extract/types";
import { dollarsToCents } from "@/lib/money";
import { normaliseDescription } from "@/lib/text";
import type { AppSettings, BillDocType, Cents, LineMode, NewBill, NewBillLine, RefData, SupplierLineRule, SupplierSettings } from "@/lib/types";
import { readsAsEarlierBalance } from "./balances";
import { findTaxCode, GST_RATE_PERCENT, gstAtRate, isWorkableCents, MAX_CENTS, rateFor, splitInclusive, spreadGst, taxableAmountForGst } from "./gst";

export interface DeriveContext {
  documentId: string | null;
  createdBy: string | null;
  supplierListId: string | null; // the matched Reckon supplier, if any (see matchSupplier)
  refData: RefData;
  settings: AppSettings;
  supplierSettings: SupplierSettings | null; // what the app has learnt about that supplier
  rules: SupplierLineRule[]; // that supplier's line-coding rules
  today: string; // yyyy-mm-dd, Melbourne
}

/** What deriveLines needs. A full DeriveContext can be passed as it is. */
export type DeriveLinesContext = Pick<DeriveContext, "supplierListId" | "refData" | "settings" | "supplierSettings" | "rules"> & Partial<DeriveContext>;

/** Reckon's limit for a line memo / description. */
const MAX_DESCRIPTION = 4095;

const tidy = (s: unknown): string | null => {
  if (typeof s !== "string") return null;
  const t = s.replace(/\s+/g, " ").trim();
  return t || null;
};
const digitsOnly = (s: unknown): string | null => (typeof s === "string" ? s.replace(/\D/g, "") || null : null);
const sum = (xs: readonly Cents[]) => xs.reduce((a, b) => a + b, 0);

/**
 * The largest figure taken from a document: a hundred million dollars. Anything beyond it is a misreading (a barcode or
 * a phone number in an amount column), and is treated as not read at all, so it shows up as a missing total or as
 * lines that do not add up. Kept well inside what the GST arithmetic can hold, so nothing worked out here can overflow.
 */
const MAX_READ_CENTS: Cents = MAX_CENTS / 10;
const believable = (v: Cents | null | undefined): Cents | null => (typeof v === "number" && Number.isSafeInteger(v) && Math.abs(v) <= MAX_READ_CENTS ? v : null);
/** Dollars from the reading as whole cents; null when not shown, not an amount, or not a believable one. */
const readCents = (v: unknown): Cents | null => believable(dollarsToCents(v as number | string | null | undefined));

// ---------------------------------------------------------------------------------------------------------------------
// Header: what kind of document it is and its three totals
// ---------------------------------------------------------------------------------------------------------------------
interface Header {
  docType: BillDocType;
  subtotal: Cents | null;
  gst: Cents | null;
  total: Cents | null;
  /** -1 when the line amounts are printed as negatives on a credit note and need turning over. */
  lineSign: 1 | -1;
}

function readHeader(inv: ExtractedInvoice): Header {
  let subtotal = readCents(inv.subtotal_ex_gst);
  let gst = readCents(inv.gst_total);
  let total = readCents(inv.total_inc_gst);
  const lineSum = sum(readableLines(inv).map((l) => readCents(l.amount) ?? 0));

  // A credit is a document the reader calls a credit note, or one read as an invoice whose figures are all printed
  // as negatives. Credits are stored as positive amounts, whichever way round the supplier printed them.
  // One minus sign among positive figures is far more likely a misread than a credit, and taking it for one would turn
  // money owed to a supplier into money owed by them. So when the total, the subtotal, the GST and the lines do not
  // agree on the sign, the document stays a bill with its figures as read, and validation stops it (a total that is
  // not above zero, or lines that do not add up) until a person has looked and set the type. The GST counts too: with
  // no subtotal and no lines read, it is the only figure there is to hold a stray minus sign on the total against.
  const signs = [total, subtotal, gst, lineSum].filter((v): v is Cents => v !== null && v !== 0).map((v) => v < 0);
  const isCredit = inv.kind === "credit_note" || (signs.length > 0 && signs.every(Boolean));
  let lineSign: 1 | -1 = 1;
  if (isCredit) {
    const printed = { subtotal, gst, total };
    subtotal = subtotal === null ? null : Math.abs(subtotal);
    gst = gst === null ? null : Math.abs(gst);
    total = total === null ? null : Math.abs(total);
    // The bare amounts are right for nearly every credit note, whichever figures carry the minus sign. The exception
    // is a credit whose GST runs the other way from its total (GST-free goods returned, less a taxable fee). When all
    // three figures are printed and add up as printed but not as bare amounts, the signs mean something and are kept,
    // turned over together when the total is printed as a negative.
    if (printed.subtotal !== null && printed.gst !== null && printed.total !== null) {
      const addsBare = subtotal! + gst! === total!;
      const addsAsPrinted = printed.subtotal + printed.gst === printed.total;
      if (!addsBare && addsAsPrinted) {
        const turn = (v: Cents) => (printed.total! < 0 && v !== 0 ? -v : v);
        subtotal = turn(printed.subtotal);
        gst = turn(printed.gst);
      }
    }
    if (lineSum < 0) lineSign = -1;
  }

  // The three figures are the document's own and nothing else. A GST the document does not print is never taken to be
  // the total less the subtotal: that difference is as often freight, a levy or a deposit, and a GST made up from it
  // would be claimed from the tax office on the strength of nothing. It stays missing, and the reviewer is asked. A
  // missing subtotal stays missing too (nothing is built from it).
  // One figure is worked out, because no bill can be built without it: a total the reader did not find, as the
  // subtotal plus the GST. It is never passed off as read: validation marks it (total_not_read) and the reviewer has
  // to confirm it against the document before the bill can go.
  if (total === null && subtotal !== null && gst !== null) total = subtotal + gst;
  return { docType: isCredit ? "credit" : "bill", subtotal, gst, total, lineSign };
}

/** The figures the reader found on a document, in cents, as amounts (a credit's minus signs taken off). Null: not found. */
export interface FiguresRead {
  subtotalCents: Cents | null;
  gstCents: Cents | null;
  totalCents: Cents | null;
  /** The amount still to pay, which the reader gives only when the document prints one that is not the total. */
  amountDueCents: Cents | null;
  /** True when at least one line has a GST amount other than zero printed against it. */
  gstOnLines: boolean;
}

/**
 * What the stored reading itself says the document shows: its three totals, its amount due and whether any line has
 * GST printed against it. Nothing here is worked out. Null when there is no reading to ask (a bill entered by hand).
 *
 * Validation holds a bill's figures against this, so that a figure the reader never found (worked out here, typed in
 * by a person, or stored by an earlier version of the app) is never taken for one read from the document.
 */
export function figuresRead(inv: unknown): FiguresRead | null {
  if (!inv || typeof inv !== "object" || Array.isArray(inv)) return null;
  const reading = inv as ExtractedInvoice;
  const amount = (v: unknown): Cents | null => {
    const cents = readCents(v);
    return cents === null ? null : Math.abs(cents);
  };
  return {
    subtotalCents: amount(reading.subtotal_ex_gst),
    gstCents: amount(reading.gst_total),
    totalCents: amount(reading.total_inc_gst),
    amountDueCents: amount(reading.amount_due),
    gstOnLines: readableLines(reading).some((l) => {
      const gst = readCents(l.gst_amount);
      return gst !== null && gst !== 0;
    }),
  };
}

function readableLines(inv: ExtractedInvoice): ExtractedLine[] {
  return Array.isArray(inv.lines) ? inv.lines.filter((l): l is ExtractedLine => !!l && typeof l === "object") : [];
}

// ---------------------------------------------------------------------------------------------------------------------
// Tax codes and coding
// ---------------------------------------------------------------------------------------------------------------------
interface Tax {
  code: string | null; // null: the document does not say and nothing else settles it; the reviewer chooses
  rate: number; // percent used for the arithmetic (0 while unresolved)
  settled: boolean; // false when the code is missing or its rate is not known
}
const UNSETTLED: Tax = { code: null, rate: 0, settled: false };

interface Coding {
  gstRate: number; // the GST rate, from the GST tax code in Reckon (10 by law when Reckon has not said)
  taxable(rule: SupplierLineRule | null): Tax;
  gstFree(rule: SupplierLineRule | null): Tax;
  supplierDefault: Tax | null; // the supplier's own default tax code, when one is set
  hint(rule: SupplierLineRule | null): Tax | null; // how a remembered line was taxed last time
  ruleFor(description: string): SupplierLineRule | null;
  defaultAccount: string | null;
  defaultClass: string | null;
}

/**
 * How this supplier's line with this description was coded when a person last approved one (lib/bills/learn): the
 * remembered line used most often, then the latest. Null when there is none, or the description is too short to go by.
 * The one rule for it: a new bill is coded by it here, and validation asks it whether a person stands behind a line.
 */
export function rememberedLine(rules: readonly SupplierLineRule[], supplierListId: string | null, description: string): SupplierLineRule | null {
  if (!supplierListId) return null;
  const key = normaliseDescription(description);
  if (key.length < 3) return null;
  const hits = rules.filter((r) => r.supplier_list_id === supplierListId && r.match_text === key);
  hits.sort((a, b) => b.uses - a.uses || (a.updated_at < b.updated_at ? 1 : -1));
  return hits[0] ?? null;
}

function coding(ctx: DeriveLinesContext): Coding {
  const codes = ctx.refData.taxCodes;
  // settings for another supplier say nothing about this one
  const supplier = ctx.supplierSettings && ctx.supplierListId && ctx.supplierSettings.supplier_list_id === ctx.supplierListId ? ctx.supplierSettings : null;
  const rules = ctx.supplierListId ? ctx.rules.filter((r) => r.supplier_list_id === ctx.supplierListId) : [];

  const known = rateFor(ctx.settings.gst_tax_code, codes);
  const gstRate = known !== null && known > 0 ? known : GST_RATE_PERCENT;
  const supplierCode = supplier?.default_tax_code?.trim() || null;

  /**
   * The first code on offer whose rate is the one the document calls for; the house code when none is.
   * A remembered code that has since been made inactive in Reckon is passed over, not handed to the reviewer as an error.
   */
  const pick = (rate: number, rule: SupplierLineRule | null, house: string): Tax => {
    for (const code of [rule?.tax_code, supplierCode]) {
      if (code && rateFor(code, codes) === rate && findTaxCode(code, codes)?.is_active !== false) return { code, rate, settled: true };
    }
    return { code: house, rate, settled: true };
  };

  let supplierDefault: Tax | null = null;
  if (supplierCode) {
    const rate = rateFor(supplierCode, codes);
    supplierDefault = rate === null ? { code: supplierCode, rate: 0, settled: false } : { code: supplierCode, rate, settled: true };
  }

  return {
    gstRate,
    taxable: (rule) => pick(gstRate, rule, ctx.settings.gst_tax_code),
    gstFree: (rule) => pick(0, rule, ctx.settings.gst_free_tax_code),
    supplierDefault,
    hint: (rule) => {
      const rate = rule?.tax_code ? rateFor(rule.tax_code, codes) : null;
      return rule?.tax_code && rate !== null ? { code: rule.tax_code, rate, settled: true } : null;
    },
    ruleFor: (description) => rememberedLine(rules, ctx.supplierListId, description),
    defaultAccount: supplier?.default_account_list_id ?? null,
    defaultClass: supplier?.default_class_list_id ?? null,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Reading the lines
// ---------------------------------------------------------------------------------------------------------------------
interface RawLine {
  description: string;
  quantity: number | null;
  unitPrice: number | null;
  amount: Cents; // the printed amount, sign already turned for credits
  printedGst: Cents | null; // GST printed against this line, when the document has a GST column
  includesGst: boolean | null; // null: the reader could not tell
  treatment: "taxable" | "gst_free" | "unknown";
  rule: SupplierLineRule | null;
}

interface Reading {
  raw: RawLine[];
  ex: Cents[];
  gst: Cents[];
  tax: Tax[];
  /** The lines add up to the printed total (and their GST to the printed GST) exactly. */
  reconciled: boolean;
  /** Every line has a tax code whose rate is known. */
  settled: boolean;
}

function rawLines(inv: ExtractedInvoice, header: Header, c: Coding): RawLine[] {
  const out: RawLine[] = [];
  for (const l of readableLines(inv)) {
    // a row with no amount is a heading or a note, not something to post; a real line that lost its amount shows up as lines not adding up
    const printed = readCents(l.amount);
    if (printed === null) continue;
    const amount = printed === 0 ? 0 : printed * header.lineSign;
    const gstRead = readCents(l.gst_amount);
    const printedGst = gstRead === null ? null : gstRead === 0 ? 0 : gstRead * header.lineSign;

    // GST printed against the line settles how it is taxed, whatever else the reading says
    let treatment: RawLine["treatment"] = l.gst_treatment === "taxable" || l.gst_treatment === "gst_free" ? l.gst_treatment : "unknown";
    if (printedGst !== null && printedGst !== 0) treatment = "taxable";
    else if (printedGst === 0 && treatment === "unknown") treatment = "gst_free";

    let quantity = typeof l.quantity === "number" && Number.isFinite(l.quantity) ? l.quantity : null;
    let unitPrice = typeof l.unit_price === "number" && Number.isFinite(l.unit_price) ? l.unit_price : null;
    if (header.lineSign === -1) {
      // a credit printed as "-5 x 10.00" or "5 x -10.00": turn over whichever one carries the minus
      if (quantity !== null && quantity < 0) quantity = -quantity;
      else if (unitPrice !== null && unitPrice < 0) unitPrice = -unitPrice;
    }

    const description = (tidy(l.description) ?? tidy(l.product_code) ?? "").slice(0, MAX_DESCRIPTION);
    out.push({
      description,
      quantity,
      unitPrice,
      amount,
      printedGst,
      includesGst: typeof l.amount_includes_gst === "boolean" ? l.amount_includes_gst : null,
      treatment,
      rule: c.ruleFor(description),
    });
  }
  return out;
}

interface Attempt {
  ex: Cents[];
  gst: Cents[];
  residual: Cents; // printed GST minus the lines' GST, when it could not be spread
  rounding: boolean; // the GST difference before spreading is no more than rounding can explain
  totalOk: boolean | null; // the lines add up to the printed total (null: there is no total to test against)
  gap: number; // how far the lines are from the printed total, for choosing the least bad reading
}

/** Works the lines out one way (each line's tax, and whether its amount includes GST) and tests it against the totals. */
function attempt(raw: RawLine[], tax: Tax[], includes: boolean[], header: Header): Attempt {
  const base: Cents[] = raw.map((l, i) => lineGst(l, tax[i].rate, includes[i]));
  const eligible: boolean[] = raw.map((l, i) => tax[i].rate > 0 && l.amount !== 0);

  const count = eligible.filter(Boolean).length;
  const { gst, residual } = spreadGst(
    base,
    raw.map((l) => l.amount),
    eligible,
    header.gst,
  );
  // a line printed including GST keeps its printed amount: a cent moved onto its GST comes off its ex-GST amount
  const ex = raw.map((l, i) => (includes[i] ? l.amount - gst[i] : l.amount));

  const linesTotal = sum(ex) + sum(gst);
  let totalOk: boolean | null = null;
  let gap = 0;
  if (header.total !== null) {
    totalOk = linesTotal === header.total;
    gap = Math.abs(linesTotal - header.total);
  } else if (header.subtotal !== null) {
    totalOk = sum(ex) === header.subtotal;
    gap = Math.abs(sum(ex) - header.subtotal);
  }
  return { ex, gst, residual, rounding: withinRounding(raw, tax, includes, count, header.gst), totalOk, gap };
}

/** The GST one line carries at a rate: what is printed against it when the document has a GST column, otherwise worked out. */
function lineGst(l: RawLine, rate: number, includesGst: boolean): Cents {
  if (rate <= 0) return 0;
  if (l.printedGst !== null) return l.printedGst;
  return includesGst ? splitInclusive(l.amount, rate).gst : gstAtRate(l.amount, rate);
}

/**
 * The GST a set of lines comes to, worked the two ways a supplier might: rounded on each line and added up, or
 * rounded once on the total (lines at the same rate, printed the same way, added up first). Null when a sum is too
 * large to work GST out on exactly.
 */
function gstBothWays(raw: RawLine[], tax: Tax[], includes: boolean[]): { lineByLine: Cents; onTotal: Cents } | null {
  let lineByLine: Cents = 0;
  let onTotal: Cents = 0;
  const groups = new Map<string, { rate: number; inclusive: boolean; amount: Cents }>();
  raw.forEach((l, i) => {
    const rate = tax[i].rate;
    if (rate <= 0) return;
    lineByLine += lineGst(l, rate, includes[i]);
    if (l.printedGst !== null) {
      onTotal += l.printedGst; // GST printed against a line is that line's GST, however the rest is rounded
      return;
    }
    const key = `${rate}|${includes[i] ? "inc" : "ex"}`;
    const g = groups.get(key) ?? { rate, inclusive: includes[i], amount: 0 };
    g.amount += l.amount;
    groups.set(key, g);
  });
  for (const g of groups.values()) {
    if (!isWorkableCents(g.amount)) return null;
    onTotal += g.inclusive ? splitInclusive(g.amount, g.rate).gst : gstAtRate(g.amount, g.rate);
  }
  return { lineByLine, onTotal };
}

/** How far the printed GST is from what these lines give, by whichever way of rounding comes nearer. Zero is an exact fit. */
function gstDistance(raw: RawLine[], tax: Tax[], includes: boolean[], printedGst: Cents): number {
  const ways = gstBothWays(raw, tax, includes);
  if (ways === null) return Number.POSITIVE_INFINITY;
  return Math.min(Math.abs(printedGst - ways.lineByLine), Math.abs(printedGst - ways.onTotal));
}

/**
 * Whether the printed GST is what these lines would give, allowing only for where the supplier rounded.
 *
 * A supplier rounds GST either on each line or once on the total, and the two answers bracket anything rounding can
 * produce. The printed GST has to sit within a cent of that bracket, and within half a cent a line of the line-by-line
 * figure. Anything further out is a real difference: a GST-free charge among the lines, however small, or a misread.
 * The half-cent-a-line allowance alone is not enough of a test: on a long invoice it adds up to many cents, and a
 * $1.50 GST-free deposit among forty taxable lines would pass as rounding and be coded taxable.
 */
function withinRounding(raw: RawLine[], tax: Tax[], includes: boolean[], taxableCount: number, printedGst: Cents | null): boolean {
  if (printedGst === null) return true; // nothing printed to be out from
  const ways = gstBothWays(raw, tax, includes);
  if (ways === null) return false; // a sum too large to work GST out on exactly cannot be rounding's doing either
  const { lineByLine, onTotal } = ways;
  if (Math.abs(printedGst - lineByLine) > Math.floor((taxableCount + 1) / 2)) return false;
  return printedGst >= Math.min(lineByLine, onTotal) - 1 && printedGst <= Math.max(lineByLine, onTotal) + 1;
}

function readLines(inv: ExtractedInvoice, header: Header, c: Coding): Reading {
  const raw = rawLines(inv, header, c);
  if (!raw.length) return { raw, ex: [], gst: [], tax: [], reconciled: false, settled: false };

  const unknown = raw.map((l) => l.treatment === "unknown");
  const anyUnknown = unknown.some(Boolean);
  const anyHint = raw.some((l, i) => unknown[i] && c.hint(l.rule) !== null);

  /** Tax for every line, given a way of settling the lines the document says nothing about. */
  const taxWith = (forUnknown: (l: RawLine) => Tax): Tax[] =>
    raw.map((l, i) => (unknown[i] ? forUnknown(l) : l.treatment === "taxable" ? c.taxable(l.rule) : c.gstFree(l.rule)));

  // Ways to settle the unknown lines, most trusted first. `assumed` ones are accepted only when the GST they
  // produce matches the printed GST to within rounding; `fallback` is what is used when nothing adds up.
  interface Plan {
    tax: Tax[];
    assumed: boolean;
  }
  const plans: Plan[] = [];
  let fallback: Tax[];
  if (!anyUnknown) {
    fallback = taxWith(() => UNSETTLED);
    plans.push({ tax: fallback, assumed: false });
  } else if (c.supplierDefault) {
    // the supplier has a default tax code: unknown lines take it, unless a remembered line says otherwise and that adds up
    const byDefault = c.supplierDefault;
    fallback = taxWith(() => byDefault);
    if (anyHint && byDefault.settled) plans.push({ tax: taxWith((l) => c.hint(l.rule) ?? byDefault), assumed: true });
    plans.push({ tax: fallback, assumed: false });
  } else {
    fallback = taxWith(() => UNSETTLED);
    if (header.gst !== null) {
      if (anyHint) {
        plans.push({ tax: taxWith((l) => c.hint(l.rule) ?? c.taxable(l.rule)), assumed: true });
        plans.push({ tax: taxWith((l) => c.hint(l.rule) ?? c.gstFree(l.rule)), assumed: true });
      }
      plans.push({ tax: taxWith((l) => c.taxable(l.rule)), assumed: true });
      plans.push({ tax: taxWith((l) => c.gstFree(l.rule)), assumed: true });
    }
    // with no GST printed there is nothing to test an assumption against, so the lines stay unsettled
    plans.push({ tax: fallback, assumed: false });
  }

  // Whether each printed amount includes GST: as the reader says, and where it does not say, whichever way adds up.
  const anyUnsaid = raw.some((l) => l.includesGst === null);
  const asRead = (unsaid: boolean) => raw.map((l) => (l.includesGst === null ? unsaid : l.includesGst));
  const includesOptions: boolean[][] = anyUnsaid ? [asRead(false), asRead(true)] : [asRead(false)];
  const sameAs = (a: boolean[]) => includesOptions.some((b) => b.every((v, i) => v === a[i]));

  const accept = (tax: Tax[], a: Attempt): Reading => ({ raw, ex: a.ex, gst: a.gst, tax, reconciled: true, settled: tax.every((t) => t.settled) });
  const good = (a: Attempt, strict: boolean) => a.totalOk === true && a.residual === 0 && (!strict || a.rounding);

  /**
   * For a plan that assumes how the unmarked lines are taxed: is there one of those lines which, taxed the other way,
   * would explain the printed GST better than the assumption does?
   *
   * Forty trays at $55.54 and a $1.50 deposit, GST printed $222.16: with every line taxable the GST is a cent out
   * whichever way it is rounded, which passes for rounding. With the deposit GST-free it is exact. When the document
   * can be read that way, calling every line taxable would be a guess, so nothing is assumed and the reviewer says.
   * An assumption that fits the printed GST exactly is never second-guessed.
   */
  const anotherReadingFitsBetter = (tax: Tax[], includes: boolean[]): boolean => {
    if (header.gst === null) return false;
    const printedGst = header.gst;
    const here = gstDistance(raw, tax, includes, printedGst);
    if (here === 0) return false;
    return raw.some((l, i) => {
      if (!unknown[i] || l.amount === 0 || !tax[i].settled) return false;
      const other = tax.slice();
      other[i] = tax[i].rate > 0 ? c.gstFree(l.rule) : c.taxable(l.rule);
      return gstDistance(raw, other, includes, printedGst) < here;
    });
  };
  const takes = (plan: Plan, a: Attempt, includes: boolean[], strict: boolean) => good(a, strict) && !(plan.assumed && anotherReadingFitsBetter(plan.tax, includes));

  for (const plan of plans) {
    for (const includes of includesOptions) {
      const a = attempt(raw, plan.tax, includes, header);
      if (takes(plan, a, includes, plan.assumed)) return accept(plan.tax, a);
    }
  }

  // Nothing adds up as read. The reader's "includes GST" flag is the likeliest thing to be wrong, so the other
  // reading is tried for all lines at once, and taken only when it matches the printed total and GST exactly.
  for (const plan of plans) {
    for (const includes of [raw.map(() => false), raw.map(() => true)]) {
      if (sameAs(includes)) continue;
      const a = attempt(raw, plan.tax, includes, header);
      if (takes(plan, a, includes, true)) return accept(plan.tax, a);
    }
  }

  // Still nothing: keep the reading that comes closest and leave the difference for the reviewer to see.
  let best: Attempt | null = null;
  for (const includes of includesOptions) {
    const a = attempt(raw, fallback, includes, header);
    if (best === null || a.gap < best.gap) best = a;
  }
  return { raw, ex: best!.ex, gst: best!.gst, tax: fallback, reconciled: false, settled: fallback.every((t) => t.settled) };
}

function toBillLines(reading: Reading, c: Coding): NewBillLine[] {
  return reading.raw.map((l, i) => {
    const rule = l.rule;
    const toItem = rule?.target === "item" && !!rule.item_list_id;
    const account = rule?.target === "account" && rule.account_list_id ? rule.account_list_id : c.defaultAccount;
    return {
      position: i,
      description: l.description,
      quantity: l.quantity,
      unit_price: l.unitPrice,
      amount_ex_cents: reading.ex[i],
      gst_cents: reading.gst[i],
      tax_code: reading.tax[i].code,
      target: toItem ? "item" : "account",
      account_list_id: toItem ? null : account,
      item_list_id: toItem ? rule!.item_list_id : null,
      class_list_id: rule?.class_list_id ?? c.defaultClass,
    };
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Summary lines
// ---------------------------------------------------------------------------------------------------------------------
export interface SummaryInput {
  docType: BillDocType;
  refNumber: string | null; // goes into the line descriptions ("Invoice 12345: ...")
  totalCents: Cents | null; // including GST, positive
  gstCents: Cents | null; // null when the document does not state its GST
  /**
   * The amount excluding GST that carries the GST, when it is known from the invoice lines. Leave it out (or null) to
   * have the split worked out from the GST total.
   */
  taxableExCents?: Cents | null;
}

/**
 * Builds the one or two lines of a "summary" bill from its totals, so that they add up to the total and their GST is
 * the stated GST, exactly. One line when everything carries GST or nothing does; two when the document is mixed.
 * The lines are coded to the supplier's usual account. Returns no lines when there is no total to build from (none
 * given, or a figure no bill could be for).
 *
 * The screen can call this again when a person corrects the total or the GST of a summary bill.
 */
export function summaryLines(input: SummaryInput, ctx: DeriveLinesContext): NewBillLine[] {
  const c = coding(ctx);
  const total = believable(input.totalCents);
  if (total === null) return [];
  const gst = believable(input.gstCents);

  const label = `${input.docType === "credit" ? "Credit note" : "Invoice"}${input.refNumber ? ` ${input.refNumber}` : ""}: goods and services`;
  const line = (suffix: string, ex: Cents, gstCents: Cents, tax: Tax): NewBillLine => ({
    position: 0,
    description: `${label}${suffix}`.slice(0, MAX_DESCRIPTION),
    quantity: null,
    unit_price: null,
    amount_ex_cents: ex,
    gst_cents: gstCents,
    tax_code: tax.code,
    target: "account",
    account_list_id: c.defaultAccount,
    item_list_id: null,
    class_list_id: c.defaultClass,
  });
  const withGst = (ex: Cents, g: Cents) => line(" with GST", ex, g, c.taxable(null));
  const gstFree = (ex: Cents) => line(" GST-free", ex, 0, c.gstFree(null));
  const number = (lines: NewBillLine[]) => lines.map((l, i) => ({ ...l, position: i }));

  if (gst === null) {
    // The document does not state its GST. The supplier's default tax code decides if there is one; otherwise the
    // reviewer does, and until then the whole total sits on one line with no tax code.
    const byDefault = c.supplierDefault;
    if (byDefault && byDefault.settled) {
      const split = splitInclusive(total, byDefault.rate);
      return [line(byDefault.rate > 0 ? " with GST" : " GST-free", split.ex, split.gst, byDefault)];
    }
    return [line("", total, 0, byDefault ?? UNSETTLED)];
  }

  const ex = total - gst; // everything excluding GST
  if (gst === 0) return [gstFree(ex)];

  let taxableEx: Cents;
  const givenTaxableEx = believable(input.taxableExCents);
  if (givenTaxableEx !== null) {
    taxableEx = givenTaxableEx;
  } else {
    // No lines to go by. GST within two cents of the rate on the whole amount means the whole amount is taxable
    // (a GST-free part of a few cents is not a thing). Otherwise the GST says how much of it was taxable.
    if (Math.abs(gst - gstAtRate(ex, c.gstRate)) <= 2) return [withGst(ex, gst)];
    taxableEx = taxableAmountForGst(gst, c.gstRate);
    // More GST than the rate allows on the whole amount cannot be split. It goes on one line as printed and
    // validation points out that the GST does not fit the tax code.
    if (ex - taxableEx < 0) return [withGst(ex, gst)];
  }
  const freeEx = ex - taxableEx;
  if (freeEx === 0) return [withGst(ex, gst)];
  return number([withGst(taxableEx, gst), gstFree(freeEx)]);
}

function summaryFromReading(inv: ExtractedInvoice, header: Header, ctx: DeriveLinesContext, refNumber?: string | null): NewBillLine[] {
  const c = coding(ctx);
  const input: SummaryInput = { docType: header.docType, refNumber: refNumber === undefined ? tidy(inv.invoice_number) : tidy(refNumber), totalCents: header.total, gstCents: header.gst };
  if (header.total === null) return [];

  // When the invoice lines add up and every one has a settled tax treatment, they say exactly how much carries GST.
  const reading = readLines(inv, header, c);
  const usable = reading.reconciled && reading.settled && reading.tax.every((t) => t.rate === 0 || t.rate === c.gstRate);
  if (usable) {
    const taxableEx = sum(reading.ex.filter((_, i) => reading.tax[i].rate > 0));
    const lineGst = sum(reading.gst);
    // with no GST printed, the GST worked out from the lines stands in for it (the bill itself still records "not stated")
    if (header.gst === null && lineGst === 0) return summaryLines({ ...input, gstCents: 0 }, ctx);
    return summaryLines({ ...input, gstCents: header.gst ?? lineGst, taxableExCents: taxableEx }, ctx);
  }
  // No lines to go by, or lines that do not bear the totals out. The bill is still built from the totals, because the
  // reader misses a line far more often than it misreads a total, but it is not left at that: validation holds the
  // lines against the totals again (readingMismatch) and makes the reviewer look when they disagree.
  return summaryLines(input, ctx);
}

// ---------------------------------------------------------------------------------------------------------------------
// Does the reading stand behind a summary bill's figures?
// ---------------------------------------------------------------------------------------------------------------------
/** How the invoice lines of a reading disagree with the total and GST of the bill made from it. */
export interface ReadingMismatch {
  /**
   * "total": the lines, with their GST, do not add up to the total.
   * "gst": the lines add up to the total, but their GST is not the bill's GST.
   * "amounts": the document does not say how its lines are taxed, and their amounts add up to neither the total nor
   *   the total less GST.
   */
  kind: "total" | "gst" | "amounts";
  /** What the lines come to: including GST for "total", their GST alone for "gst", the amounts as printed for "amounts". */
  linesCents: Cents;
}

/** A bill's total and GST, in cents, as they stand now (after any correction made on screen). */
export interface ReadingFigures {
  totalCents: Cents | null;
  gstCents: Cents | null; // null when the document does not state its GST
}

/**
 * Holds the invoice lines of a stored reading against a bill's total and GST, and says how they disagree, or null
 * when they agree or there is nothing to compare (no reading, no line with an amount, no total above zero).
 *
 * This exists for summary bills. Their lines are built from the total and the GST alone, so they add up whatever
 * those two figures are: a total misread as $1,700 on an invoice whose lines come to $1,100 would otherwise go through
 * without a word. Validation raises what this finds as a warning the reviewer has to look at.
 *
 * The bill's own figures are passed in, not the reading's, so that the answer follows a correction made on screen.
 * The supplier's default tax code and remembered lines are deliberately left out: the question is what the document
 * itself says, and the answer must not change with what the app has learnt since.
 */
export function readingMismatch(inv: unknown, figures: ReadingFigures, ctx: Pick<DeriveLinesContext, "refData" | "settings">): ReadingMismatch | null {
  const held = holdAgainst(inv, figures, ctx);
  return held === null ? null : held.mismatch;
}

/**
 * True when the stored reading has invoice lines and they bear the bill's total and GST out: the one case in which a
 * summary bill's figures have something behind them besides each other. False when the lines disagree, and false when
 * there are no lines to ask (no reading, no line with an amount, no total above zero).
 *
 * Validation uses this to decide how hard to press when the subtotal does not agree with the total and the GST. With
 * the lines behind the total it is the subtotal that is the odd one out (freight added after it, say); with nothing
 * behind the total, a disagreement among the three figures cannot be let through.
 */
export function readingBearsOut(inv: unknown, figures: ReadingFigures, ctx: Pick<DeriveLinesContext, "refData" | "settings">): boolean {
  const held = holdAgainst(inv, figures, ctx);
  return held !== null && held.mismatch === null;
}

/**
 * How much of a bill, excluding GST, the document itself says is GST-free: the amounts of the invoice lines the reader
 * saw marked GST-free (or with a GST of zero printed against them), when the reading's lines bear the bill's total and
 * GST out. Zero when they do not, and zero when there are no lines to ask.
 *
 * Validation holds the GST-free part of a summary bill against this. A summary is split by its GST: whatever the GST
 * does not cover lands on a GST-free line, and a balance brought forward or a misread figure lands there just the
 * same as eggs would. Only the document saying "this is GST-free" tells them apart. A line the document does not mark
 * counts for nothing here, even where calling it GST-free is what makes the sums work: that is this app's assumption,
 * not the document's word. As with readingMismatch, the supplier's default tax code and remembered lines are left out.
 */
export function gstFreeOnDocument(inv: unknown, figures: ReadingFigures, ctx: Pick<DeriveLinesContext, "refData" | "settings">): Cents {
  return sum(gstFreeLinesOnDocument(inv, figures, ctx));
}

/**
 * The same, line by line: the amount excluding GST of each invoice line the document itself marks GST-free, in the
 * order printed. Empty when the reading's lines do not bear the bill's total and GST out, or there are none.
 *
 * A bill entered line by line is held against this one line at a time: each of its GST-free lines has to be one of
 * these, or a person has to look (see validate).
 */
export function gstFreeLinesOnDocument(inv: unknown, figures: ReadingFigures, ctx: Pick<DeriveLinesContext, "refData" | "settings">): Cents[] {
  const held = linesAgainst(inv, figures, ctx);
  if (held === null || !held.lines.reconciled) return [];
  // A row that reads as money carried over from another invoice marks nothing, however it is marked: it is not part of
  // this invoice at all (lib/bills/balances; second repair round, LINES-GSTFREE).
  return held.lines.ex.filter((_, i) => held.lines.raw[i].treatment === "gst_free" && !readsAsEarlierBalance(held.lines.raw[i].description));
}

/**
 * The rows of the stored reading that read as money carried over from another invoice (lib/bills/balances): a balance
 * brought forward, an amount overdue, a payment received. Each with its wording and its amount as printed, in the
 * order printed; rows with no amount are left out. Empty when there is no reading. Never throws.
 *
 * Validation asks this for a summary bill, whose lines are made from the total and the GST alone: when the reading's
 * lines bear that total out and one of them is such a row, the total holds money that is not this invoice's.
 */
export function earlierBalancesRead(inv: unknown): Array<{ description: string; amountCents: Cents }> {
  if (!inv || typeof inv !== "object" || Array.isArray(inv)) return [];
  const out: Array<{ description: string; amountCents: Cents }> = [];
  for (const l of readableLines(inv as ExtractedInvoice)) {
    const printed = readCents(l.amount);
    if (printed === null || printed === 0) continue;
    const description = tidy(l.description) ?? tidy(l.product_code) ?? "";
    if (readsAsEarlierBalance(description)) out.push({ description, amountCents: printed });
  }
  return out;
}

/** The reading's lines worked out against a bill's own total and GST, knowing nothing about the supplier. Null: nothing to work out. */
function linesAgainst(inv: unknown, figures: ReadingFigures, ctx: Pick<DeriveLinesContext, "refData" | "settings">): { lines: Reading; total: Cents; gst: Cents | null } | null {
  if (!inv || typeof inv !== "object" || Array.isArray(inv)) return null;
  const reading = inv as ExtractedInvoice;
  const total = believable(figures.totalCents);
  if (total === null || total <= 0) return null; // validation already stops a bill with no usable total
  const gst = believable(figures.gstCents);

  const read = readHeader(reading); // only for which way round the lines are printed
  const header: Header = { docType: read.docType, lineSign: read.lineSign, total, gst, subtotal: gst === null ? null : total - gst };
  const c = coding({ supplierListId: null, supplierSettings: null, rules: [], refData: ctx.refData, settings: ctx.settings });
  const lines = readLines(reading, header, c);
  return lines.raw.length ? { lines, total, gst } : null;
}

/** The reading's lines held against the figures: null when there is nothing to compare, otherwise how they disagree (or that they do not). */
function holdAgainst(inv: unknown, figures: ReadingFigures, ctx: Pick<DeriveLinesContext, "refData" | "settings">): { mismatch: ReadingMismatch | null } | null {
  const held = linesAgainst(inv, figures, ctx);
  if (held === null) return null;
  const { lines, total, gst } = held;
  if (lines.reconciled) return { mismatch: null };

  if (lines.raw.some((l) => l.treatment === "unknown")) {
    // The document does not say which lines carry GST, so GST cannot be tested line by line. The amounts still have to
    // be the total (lines printed including GST) or the total less GST (lines printed excluding it).
    const amounts = sum(lines.raw.map((l) => l.amount));
    if (amounts === total || (gst !== null && amounts === total - gst)) return { mismatch: null };
    return { mismatch: { kind: "amounts", linesCents: amounts } };
  }
  const linesGst = sum(lines.gst);
  const linesTotal = sum(lines.ex) + linesGst;
  return { mismatch: linesTotal !== total ? { kind: "total", linesCents: linesTotal } : { kind: "gst", linesCents: linesGst } };
}

// ---------------------------------------------------------------------------------------------------------------------
// Public entry points
// ---------------------------------------------------------------------------------------------------------------------
/**
 * The bill lines for a reading, in the given mode. Used when a bill is first made and again whenever a person switches
 * between "summary" and "lines" (the reading is kept on the bill for exactly this).
 * "lines" gives no lines when the reading has none with an amount; "summary" gives none when there is no total.
 */
export function deriveLines(inv: ExtractedInvoice, mode: LineMode, ctx: DeriveLinesContext, figures?: BillFigures): NewBillLine[] {
  // a bill with no reading stored (the column is nullable) has nothing to derive from
  if (!inv || typeof inv !== "object") return [];
  const header = headerFor(inv, figures);
  if (mode === "summary") return summaryFromReading(inv, header, ctx, figures?.refNumber);
  const c = coding(ctx);
  return toBillLines(readLines(inv, header, c), c);
}

/**
 * A bill's own figures as they stand now, for rebuilding its lines once a person has corrected what the reader
 * read. The lines of a reading are only ever right against a total and a GST; when a reviewer has put those right on
 * the bill, a rebuild has to hold the lines against the corrected figures, not against the misread ones.
 */
export interface BillFigures extends ReadingFigures {
  docType?: BillDocType;
  /** The bill's Ref No., which a summary line carries in its description. Leave out to use the number as read. */
  refNumber?: string | null;
}

/**
 * The header the lines are worked out against: the reading's own, unless the bill's total or GST now differ from it.
 * Then the bill's figures stand, and the subtotal is what they leave (the reading's subtotal belonged to the figures
 * that were corrected). A bill with no total at all has given nothing to go by, so the reading's is kept.
 */
function headerFor(inv: ExtractedInvoice, figures: BillFigures | undefined): Header {
  const read = readHeader(inv);
  if (!figures) return read;
  const docType = figures.docType ?? read.docType;
  const total = believable(figures.totalCents);
  const gst = believable(figures.gstCents);
  if (total === null || (total === read.total && gst === read.gst)) return { ...read, docType };
  return { docType, lineSign: read.lineSign, total, gst, subtotal: gst === null ? null : total - gst };
}

// ---------------------------------------------------------------------------------------------------------------------
// A summary bill whose total or GST a person has corrected
// ---------------------------------------------------------------------------------------------------------------------
export interface SummaryCorrection {
  docType: BillDocType;
  refNumber: string | null;
  /** The total and GST the lines were built for: the figures as they were before the correction. */
  from: ReadingFigures;
  /** The total and GST as corrected. */
  to: ReadingFigures;
  /** The bill's lines as they stand. Their coding and their wording are carried over to the rebuilt lines. */
  lines: readonly NewBillLine[];
}

type LineKind = "taxable" | "free" | "open";

/**
 * The lines of a summary bill after a person has corrected its total or its GST, or null when the lines should be
 * left exactly as they are.
 *
 * A summary bill's one or two lines are made from the total and the GST and from nothing else, so when a reviewer
 * puts one of those two figures right the lines have to follow, or the bill stops adding up and the reviewer is left
 * to redo by hand a sum the app has already done once. The rebuilt lines add up to the corrected total and carry the
 * corrected GST, exactly as summaryLines makes them. What the reviewer chose on the old lines is kept: the account or
 * item, the class, a tax code of the same kind, and any wording they changed.
 *
 * Null (leave the lines alone) when:
 *   * neither figure has changed;
 *   * the lines are no longer the ones a summary is made of, because a person has reshaped them (more than two lines,
 *     two of the same kind, or lines that did not add up to the old figures): their work is not thrown away, and
 *     validation says what does not add up;
 *   * there is no usable total to build from;
 *   * the GST has been cleared on a bill split over two lines, where nothing says how much of the total is taxable.
 *
 * Both the review screen (as the figure is typed) and the server (when a save changes a figure and brings no lines
 * of its own) ask this, so what the reviewer sees is what is stored. Never throws.
 */
export function summaryLinesAfterCorrection(input: SummaryCorrection, ctx: DeriveLinesContext): NewBillLine[] | null {
  try {
    return followCorrection(input, ctx);
  } catch {
    // a figure no sum can be done on (it is typed a keystroke at a time): the lines stay, and validation speaks
    return null;
  }
}

function followCorrection(input: SummaryCorrection, ctx: DeriveLinesContext): NewBillLine[] | null {
  const from = { total: believable(input.from.totalCents), gst: believable(input.from.gstCents) };
  const to = { total: believable(input.to.totalCents), gst: believable(input.to.gstCents) };
  if (to.total === from.total && to.gst === from.gst) return null;
  if (to.total === null) return null;

  const codes = ctx.refData.taxCodes;
  const current = input.lines.slice().sort((a, b) => a.position - b.position);
  const kindOf = (l: Pick<NewBillLine, "tax_code" | "gst_cents">): LineKind => {
    const rate = rateFor(l.tax_code, codes);
    if (rate !== null) return rate > 0 ? "taxable" : "free";
    return l.gst_cents !== 0 ? "taxable" : "open";
  };

  // Are these still the lines a summary is made of? At most one line that carries GST and one that does not, adding up
  // to the figures they were built for. (A bill with no lines has nothing to lose.)
  if (current.length > 2) return null;
  if (current.some((l) => !Number.isSafeInteger(l.amount_ex_cents) || !Number.isSafeInteger(l.gst_cents))) return null;
  if (current.length === 2 && (kindOf(current[0]) === "taxable") === (kindOf(current[1]) === "taxable")) return null;
  if (current.length > 0) {
    const linesGst = sum(current.map((l) => l.gst_cents));
    const linesTotal = sum(current.map((l) => l.amount_ex_cents)) + linesGst;
    if (from.total !== null && linesTotal !== from.total) return null;
    if (from.gst !== null && linesGst !== from.gst) return null;
  }

  const base: SummaryInput = { docType: input.docType, refNumber: tidy(input.refNumber), totalCents: to.total, gstCents: to.gst };
  let fresh: NewBillLine[];
  if (to.gst === null && current.length === 2) {
    return null; // two lines and no GST figure: nothing says where the split falls
  } else if (to.gst === null && current.length === 1 && rateFor(current[0].tax_code, codes) !== null) {
    // The document states no GST and the reviewer has said how the whole of it is taxed: that tax code decides, as a
    // supplier's default tax code would.
    const rate = rateFor(current[0].tax_code, codes)!;
    const split = splitInclusive(to.total, rate);
    fresh = summaryLines({ ...base, gstCents: split.gst, taxableExCents: rate > 0 ? split.ex : 0 }, ctx);
  } else {
    fresh = summaryLines(base, ctx);
  }
  if (fresh.length === 0) return null;

  const used = new Set<NewBillLine>();
  const rebuilt = fresh.map((line) => {
    const kind = kindOf(line);
    // the old line of the same kind; failing that, for a line without GST, the old line without GST of the other sort
    const same = current.find((l) => !used.has(l) && kindOf(l) === kind) ?? (kind === "taxable" ? undefined : current.find((l) => !used.has(l) && kindOf(l) !== "taxable"));
    if (same) used.add(same);
    const coded = same ?? current[0]; // a line of a kind the bill did not have before is coded like the line it sits beside
    if (!coded) return line;
    const keepsTaxCode = same !== undefined && !!same.tax_code && rateFor(same.tax_code, codes) !== null && rateFor(same.tax_code, codes) === rateFor(line.tax_code, codes);
    const toItem = coded.target === "item" && !!coded.item_list_id;
    return {
      ...line,
      description: same && kindOf(same) === kind && same.description.trim() ? same.description : line.description,
      tax_code: keepsTaxCode ? same.tax_code : line.tax_code,
      target: toItem ? ("item" as const) : ("account" as const),
      account_list_id: toItem ? null : (coded.account_list_id ?? line.account_list_id),
      item_list_id: toItem ? coded.item_list_id : null,
      class_list_id: coded.class_list_id ?? line.class_list_id,
    };
  });
  return rebuilt.map((l, position) => ({ ...l, position }));
}

/**
 * A draft bill, with its lines, from one invoice or credit note in the reader's output. Nothing is saved here.
 * Throws for a document the reader says is not an invoice or credit note: those never become bills.
 */
export function deriveBill(inv: ExtractedInvoice, ctx: DeriveContext): { bill: NewBill; lines: NewBillLine[] } {
  if (!inv || typeof inv !== "object" || (inv.kind !== "invoice" && inv.kind !== "credit_note")) {
    throw new Error("Only an invoice or a credit note can be turned into a bill. This document was read as something else.");
  }
  const header = readHeader(inv);
  const supplier = ctx.supplierSettings && ctx.supplierListId && ctx.supplierSettings.supplier_list_id === ctx.supplierListId ? ctx.supplierSettings : null;

  let mode: LineMode = supplier?.line_mode === "lines" ? "lines" : "summary";
  let lines = deriveLines(inv, mode, ctx);
  if (mode === "lines" && lines.length === 0) {
    // nothing readable line by line: fall back to the totals rather than hand the reviewer an empty bill
    mode = "summary";
    lines = deriveLines(inv, mode, ctx);
  }

  const invoiceNumber = tidy(inv.invoice_number);
  // With no year printed, an invoice date is the latest such date that is not in the future, and a due date is the
  // first one on or after the invoice date. "Nearest to today" put a June invoice read in December into next June.
  const invoiceDate = resolveReaderDate(inv.invoice_date_printed, inv.invoice_date, ctx.today, "past");
  const dueDate = resolveReaderDate(inv.due_date_printed, inv.due_date, ctx.today, invoiceDate ? { after: invoiceDate } : "nearest");
  const bill: NewBill = {
    document_id: ctx.documentId,
    doc_type: header.docType,
    status: "needs_review",
    supplier_list_id: ctx.supplierListId,
    supplier_name_printed: tidy(inv.supplier_name),
    supplier_abn_printed: normaliseAbn(inv.supplier_abn),
    invoice_number: invoiceNumber,
    ref_number: invoiceNumber, // not shortened here: an over-long number is for a person to shorten, knowingly
    invoice_date: invoiceDate,
    due_date: dueDate,
    po_number: tidy(inv.po_number),
    memo: null,
    subtotal_cents: header.subtotal,
    gst_cents: header.gst,
    total_cents: header.total,
    line_mode: mode,
    page_from: Number.isInteger(inv.page_from) ? inv.page_from : null,
    page_to: Number.isInteger(inv.page_to) ? inv.page_to : null,
    extraction: inv,
    reader_note: tidy(inv.note),
    confidence: inv.confidence === "high" || inv.confidence === "medium" || inv.confidence === "low" ? inv.confidence : null,
    bank_bsb_printed: digitsOnly(inv.bank_bsb),
    bank_account_printed: digitsOnly(inv.bank_account),
    acknowledged_warnings: [],
    approved_by: null,
    approved_at: null,
    posted_by: null,
    posted_at: null,
    reckon_txn_id: null,
    reckon_total_cents: null,
    post_error: null,
    discard_reason: null,
    created_by: ctx.createdBy,
  };
  return { bill, lines };
}
