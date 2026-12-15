/**
 * The second repair round (LINES-GSTFREE), after the second attack: a remembered line vouches for a person's coding
 * only while an approval stands behind it (lib/bills/learn rulesStillTaught).
 *
 * Remembered lines are written when a bill is approved, and nothing took them back when the approval was: a bill
 * approved with a "Sundry adjustment" coded GST-free and then discarded went on excusing next month's adjustment from
 * the GST-free warning. Now validation is handed only the remembered lines that a bill still approved (or in Reckon)
 * teaches as it stands. These tests are about what is looked up to know that; the routes are in
 * tests/routes/carried-over.test.ts.
 */
import { describe, expect, it } from "vitest";
import { approvalStands, MOST_TEACHERS_LOOKED_AT, rulesStillTaught } from "@/lib/bills/learn";
import { rateFor } from "@/lib/bills/gst";
import { normaliseDescription } from "@/lib/text";
import type { Bill, BillStatus, BillWithLines, SupplierLineRule } from "@/lib/types";
import { ACC_POULTRY, SUP, bill, billLine, refData, rule } from "./helpers";

const gstFree = (code: string | null) => !!code?.trim() && rateFor(code, refData().taxCodes) === 0;
const remembered = (description: string, taxCode: string | null = "NCF"): SupplierLineRule => rule({ match_text: normaliseDescription(description), account_list_id: ACC_POULTRY, tax_code: taxCode });
const line = (position: number, description: string, taxCode: string, ex = 50000) =>
  billLine({ id: `l-${position}-${description}`, position, description, tax_code: taxCode, amount_ex_cents: ex, gst_cents: taxCode === "NCG" ? ex / 10 : 0 });

/** The bill being checked: a $500.00 "Sundry adjustment" coded GST-free, and cartons with GST. */
const checking = bill({ id: "nov", lines: [line(0, "Sundry adjustment", "NCF"), line(1, "Cartons 20kg", "NCG", 30000)] });
const rules = [remembered("Sundry adjustment"), remembered("Cartons 20kg", "NCG"), remembered("Whole birds size 16")];
const matchTexts = (rs: SupplierLineRule[]) => rs.map((r) => r.match_text);

/** One of the supplier's other bills, approved at `at`, with these lines. */
function other(id: string, status: BillStatus, at: string, lines = [line(0, "Sundry adjustment", "NCF"), line(1, "Cartons 20kg", "NCG", 30000)], over: Partial<BillWithLines> = {}): BillWithLines {
  return bill({ id, status, approved_at: status === "needs_review" || status === "discarded" ? null : at, updated_at: at, lines, ...over });
}
/** A lookup that answers from `bills` and records what was asked. */
function lookUp(bills: BillWithLines[]) {
  const asked: string[] = [];
  const byId = new Map(bills.map((b) => [b.id, b]));
  return { asked, get: async (id: string) => (asked.push(id), byId.get(id) ?? null) };
}
const header = (b: BillWithLines): Bill => ({ ...b, lines: undefined } as unknown as Bill);

describe("approvalStands", () => {
  it("is true while a person's approval has not been taken back", () => {
    for (const status of ["approved", "posting", "post_unknown", "posted", "post_failed"] as const) expect(approvalStands({ status }), status).toBe(true);
    for (const status of ["needs_review", "discarded"] as const) expect(approvalStands({ status }), status).toBe(false);
  });
});

describe("rulesStillTaught", () => {
  it("keeps a GST-free remembered line that a bill still approved teaches, and passes the rest through", async () => {
    const october = other("oct", "approved", "2026-10-31T01:00:00.000Z");
    const { asked, get } = lookUp([october]);
    expect(matchTexts(await rulesStillTaught(checking, rules, [header(october)], get, gstFree))).toEqual(matchTexts(rules));
    expect(asked).toEqual(["oct"]);
  });

  it("drops it when no bill whose approval stands teaches it: discarded, taken back, or approved without that line", async () => {
    const takenBack = other("oct", "needs_review", "2026-10-31T01:00:00.000Z");
    const without = other("sep", "posted", "2026-09-30T01:00:00.000Z", [line(0, "Cartons 20kg", "NCG", 30000)]);
    const taxable = other("aug", "posted", "2026-08-31T01:00:00.000Z", [line(0, "Sundry adjustment", "NCG", 50000)]);
    const summary = other("jul", "posted", "2026-07-31T01:00:00.000Z", undefined, { line_mode: "summary" });
    const elsewhere = other("jun", "posted", "2026-06-30T01:00:00.000Z", undefined, { supplier_list_id: "S-VISY" });
    const all = [takenBack, without, taxable, summary, elsewhere];
    const { asked, get } = lookUp(all);
    const kept = await rulesStillTaught(checking, rules, all.map(header), get, gstFree);
    expect(matchTexts(kept)).toEqual([normaliseDescription("Cartons 20kg"), normaliseDescription("Whole birds size 16")]);
    // only bills of this supplier whose approval stands were looked up, newest first
    expect(asked).toEqual(["sep", "aug", "jul"]);
  });

  it("looks the bill up again: one taken back since the list was read does not count", async () => {
    const listed = other("oct", "approved", "2026-10-31T01:00:00.000Z");
    const now = { ...listed, status: "discarded" as const };
    const { get } = lookUp([now]);
    expect(matchTexts(await rulesStillTaught(checking, rules, [header(listed)], get, gstFree))).not.toContain("sundry adjustment");
  });

  it("never counts the bill being checked", async () => {
    const itself = { ...checking, status: "approved" as const, approved_at: "2026-11-30T01:00:00.000Z" };
    const { asked, get } = lookUp([itself]);
    expect(matchTexts(await rulesStillTaught(checking, rules, [header(itself)], get, gstFree))).not.toContain("sundry adjustment");
    expect(asked).toEqual([]);
  });

  it("looks nothing up when no GST-free line of the bill has a GST-free remembered line", async () => {
    const october = other("oct", "approved", "2026-10-31T01:00:00.000Z");
    const { asked, get } = lookUp([october]);
    const taxableOnly = bill({ id: "nov", lines: [line(0, "Cartons 20kg", "NCG", 30000)] });
    const unremembered = bill({ id: "nov", lines: [line(0, "Pallet hire", "NCF")] });
    const rememberedTaxable = bill({ id: "nov", lines: [line(0, "Sundry adjustment", "NCF")] });
    for (const b of [taxableOnly, unremembered]) expect(await rulesStillTaught(b, rules, [header(october)], get, gstFree)).toEqual(rules);
    const asTaxable = [remembered("Sundry adjustment", "NCG")];
    expect(await rulesStillTaught(rememberedTaxable, asTaxable, [header(october)], get, gstFree)).toEqual(asTaxable);
    expect(await rulesStillTaught({ ...checking, supplier_list_id: null }, rules, [header(october)], get, gstFree)).toEqual(rules);
    expect(asked).toEqual([]);
  });

  it(`stops at the first bill that teaches it, and looks through at most ${MOST_TEACHERS_LOOKED_AT}`, async () => {
    const day = (n: number) => `2026-${String(1 + Math.floor(n / 28)).padStart(2, "0")}-${String(1 + (n % 28)).padStart(2, "0")}T01:00:00.000Z`;
    // 40 approved bills with only cartons, the newest first; the adjustment was last approved on the oldest
    const plain = Array.from({ length: 40 }, (_, i) => other(`b-${i}`, "posted", day(300 - i), [line(0, "Cartons 20kg", "NCG", 30000)]));
    const oldest = other("first", "posted", day(1));
    const one = lookUp([...plain, oldest]);
    const kept = await rulesStillTaught(checking, rules, [...plain, oldest].map(header), one.get, gstFree);
    expect(one.asked).toHaveLength(MOST_TEACHERS_LOOKED_AT);
    expect(one.asked).not.toContain("first");
    expect(matchTexts(kept)).not.toContain("sundry adjustment"); // asked about once more; approving it teaches it again
    // the newest approval teaches it: one lookup batch is enough
    const newest = other("newest", "approved", day(310));
    const two = lookUp([newest, ...plain]);
    expect(matchTexts(await rulesStillTaught(checking, rules, [newest, ...plain].map(header), two.get, gstFree))).toContain("sundry adjustment");
    expect(two.asked.length).toBeLessThanOrEqual(5);
    expect(two.asked[0]).toBe("newest");
  });

  it("keeps only the remembered line of this supplier", async () => {
    const october = other("oct", "approved", "2026-10-31T01:00:00.000Z");
    const visy = { ...remembered("Sundry adjustment"), id: "visy", supplier_list_id: "S-VISY" };
    const { get } = lookUp([]);
    // Visy's rule says nothing about Hazeldene's bill; it is passed through untouched (validation ignores it anyway)
    const kept = await rulesStillTaught(checking, [visy, ...rules], [header(october)], get, gstFree);
    expect(kept.map((r) => r.id)).toContain("visy");
    expect(kept.filter((r) => r.supplier_list_id === SUP).map((r) => r.match_text)).not.toContain("sundry adjustment");
  });
});
