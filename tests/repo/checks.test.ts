/**
 * The shared checks (src/lib/repo/checks.ts) on their own: the rules both Repos lean on, held to the things they
 * have to agree with. Those are JavaScript's own trim(), the list spelt out in supabase/schema.sql, and what
 * Postgres will and will not store (tools/sql/09_text.sql records the database's side of each of these).
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as repoModule from "@/lib/repo";
import {
  POSTED_HAS_TXN_CONSTRAINT,
  REF_WHITE_SPACE,
  checkPostedHasTxn,
  checkedBillFilter,
  checkedBillSystemPatch,
  checkedNewBill,
  isStorableText,
  postedWithoutTxn,
  refKey,
} from "@/lib/repo/checks";
import { RepoInputError } from "@/lib/repo/errors";
import type { NewBill } from "@/lib/types";

const SCHEMA = readFileSync(fileURLToPath(new URL("../../supabase/schema.sql", import.meta.url)), "utf8");

const hex = (code: number) => `U+${code.toString(16).toUpperCase().padStart(4, "0")}`;
const char = (code: number) => String.fromCodePoint(code);

/** What one bad input is refused with: a RepoInputError, and its words. */
function refusal(run: () => unknown): string {
  try {
    run();
  } catch (e) {
    expect(e).toBeInstanceOf(RepoInputError);
    return (e as Error).message;
  }
  throw new Error("expected a refusal, and there was none");
}

function bill(overrides: Partial<NewBill> = {}): NewBill {
  return {
    document_id: null, doc_type: "bill", status: "needs_review", supplier_list_id: null, supplier_name_printed: null,
    supplier_abn_printed: null, invoice_number: null, ref_number: null, invoice_date: null, due_date: null, po_number: null,
    memo: null, subtotal_cents: null, gst_cents: null, total_cents: null, line_mode: "summary", page_from: null, page_to: null,
    extraction: null, reader_note: null, confidence: null, bank_bsb_printed: null, bank_account_printed: null,
    acknowledged_warnings: [], approved_by: null, approved_at: null, posted_by: null, posted_at: null, reckon_txn_id: null,
    reckon_total_cents: null, post_error: null, discard_reason: null, created_by: null,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
describe("refKey: a Ref No. as the duplicate check compares it", () => {
  // characters that show as nothing, or as a gap, and are NOT white space to trim(): next line, soft hyphen, the
  // Mongolian vowel separator, zero width space / non-joiner / joiner, word joiner
  const NOT_WHITE_SPACE = [0x0085, 0x00ad, 0x180e, 0x200b, 0x200c, 0x200d, 0x2060];

  it("lists exactly the characters String.prototype.trim removes, found by trying every one", () => {
    const trimmed: number[] = [];
    for (let code = 0; code <= 0xffff; code++) {
      if (code >= 0xd800 && code <= 0xdfff) continue; // half a character on its own is never white space
      if (`${char(code)}x${char(code)}`.trim() === "x") trimmed.push(code);
    }
    expect(trimmed.map(hex)).toEqual([...REF_WHITE_SPACE].map(hex));
    expect(REF_WHITE_SPACE).toHaveLength(25);
    expect(new Set(REF_WHITE_SPACE).size).toBe(25);
    // nothing above the first 65,536 characters is white space (a sample: the last of each plane's first block)
    for (const code of [0x1f414, 0x1d4b3, 0x10000, 0x2fa1d, 0xe0020, 0xe0001]) {
      expect(`${char(code)}x${char(code)}`.trim(), hex(code)).not.toBe("x");
    }
  });

  it("ignores each of them around a Ref No., keeps each of them inside one, and lowers the letters", () => {
    for (const code of REF_WHITE_SPACE) {
      const ws = char(code);
      expect(refKey(`${ws}Inv-1${ws}`), hex(code)).toBe("inv-1");
      expect(refKey(`${ws}${ws}Inv-1`), hex(code)).toBe("inv-1");
      expect(refKey(`Inv${ws}1`), hex(code)).toBe(`inv${ws}1`);
      expect(refKey(ws), hex(code)).toBe("");
    }
    const all = REF_WHITE_SPACE.map(char).join("");
    expect(refKey(`${all}INV-1001${all}`)).toBe("inv-1001");
    expect(refKey(all)).toBe("");
  });

  it("is the same rule as trim() followed by lower case, for any text", () => {
    const samples = ["INV-1001", "  inv-1001 ", "\tInv 1001\r\n", "", "   ", "ÄB-9", "Straße 7", "№ 12", "🐔-1", "A\u0000B"];
    for (const code of [...REF_WHITE_SPACE, ...NOT_WHITE_SPACE]) samples.push(`${char(code)}Ab${char(code)}Cd${char(code)}`);
    for (const sample of samples) expect(refKey(sample), JSON.stringify(sample)).toBe(sample.trim().toLowerCase());
  });

  it("keeps what only looks like white space", () => {
    for (const code of NOT_WHITE_SPACE) {
      expect(refKey(`Inv-1${char(code)}`), hex(code)).toBe(`inv-1${char(code)}`);
      expect(refKey(`${char(code)}Inv-1`), hex(code)).toBe(`${char(code)}inv-1`);
    }
  });

  it("gives anything that is not text no key at all", () => {
    for (const value of [null, undefined, 42, 0, true, {}, ["INV-1"], Symbol("x")]) expect(refKey(value as never)).toBe("");
  });

  it("is spelt out the same way in ref_key() in supabase/schema.sql, in plain ASCII", () => {
    const found = /create or replace function public\.ref_key\(p_ref text\)[^$]*\$\$\s*select lower\(btrim\(p_ref,\s*E'([^']*)'\)\)\s*\$\$/.exec(SCHEMA);
    expect(found, "ref_key() was not found in schema.sql in the shape this test reads").not.toBeNull();
    const literal = (found as RegExpExecArray)[1];
    // Invisible characters typed straight into the file could be lost in an editor or on the way through a paste
    // into the SQL editor, and nobody would see it happen: every one of them is written as an escape.
    expect(/^[\x20-\x7e]*$/.test(literal), "the list in ref_key() must be written with escapes only").toBe(true);

    const simple: Record<string, number> = { t: 0x09, n: 0x0a, f: 0x0c, r: 0x0d };
    const codes: number[] = [];
    for (let i = 0; i < literal.length; i++) {
      if (literal[i] !== "\\") {
        codes.push(literal.charCodeAt(i));
        continue;
      }
      const next = literal[i + 1];
      if (next === "u") {
        const digits = literal.slice(i + 2, i + 6);
        expect(digits).toMatch(/^[0-9A-Fa-f]{4}$/);
        codes.push(Number.parseInt(digits, 16));
        i += 5;
      } else {
        expect(Object.keys(simple), `an escape this test does not know: \\${next}`).toContain(next);
        codes.push(simple[next]);
        i += 1;
      }
    }
    expect(new Set(codes).size, "a character is listed twice").toBe(codes.length);
    expect([...codes].sort((a, b) => a - b).map(hex)).toEqual([...REF_WHITE_SPACE].map(hex));

    // and it is what both the duplicate check and its index use
    expect(SCHEMA).toContain("on public.bills(supplier_list_id, public.ref_key(ref_number))");
    expect(SCHEMA).toContain("public.ref_key(b.ref_number) = public.ref_key(p_ref)");
  });

  it("is what the rest of the app gets from @/lib/repo", () => {
    expect(repoModule.refKey).toBe(refKey);
    expect(repoModule.isStorableText).toBe(isStorableText);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("timestamps: only moments both JavaScript and the database accept", () => {
  const check = (when: unknown) => checkedBillSystemPatch({ approved_at: when as string });
  const FORMAT = "bill.approved_at must be an ISO timestamp with a time zone, like 2026-12-14T02:00:00Z.";
  const NO_DAY = "bill.approved_at is not a day that exists.";
  const OFFSET = "bill.approved_at has a time zone offset further from UTC than the database accepts.";

  it("refuses a day the calendar does not have, which JavaScript would quietly read as another day", () => {
    // (Date.parse takes 30 February as 2 March. Postgres answers "date/time field value out of range".)
    expect(Number.isNaN(Date.parse("2026-02-30T10:00:00Z"))).toBe(false);
    for (const when of [
      "2026-02-30T10:00:00Z",
      "2026-02-29T10:00:00Z",
      "2026-02-31T00:00:00+11:00",
      "2026-04-31T00:00:00Z",
      "2026-06-31T12:00:00.5Z",
      "2026-09-31T12:00Z",
      "2026-11-31T23:59:59-08:00",
      "2100-02-29T00:00:00Z", // a century year that is not a leap year
      "0000-01-01T00:00:00Z", // Postgres has no year 0000
      "0000-12-31T23:59:59Z",
    ]) {
      expect(refusal(() => check(when)), when).toBe(NO_DAY);
    }
  });

  it("refuses a time zone offset beyond what the database takes (15:59 either side of UTC)", () => {
    for (const when of ["2026-12-14T02:00:00+16:00", "2026-12-14T02:00:00-16:00", "2026-12-14T02:00:00+23:59", "2026-12-14T02:00:00+1600", "2026-12-14T02:00:00-2300"]) {
      expect(refusal(() => check(when)), when).toBe(OFFSET);
    }
  });

  it("refuses anything that is not a full ISO timestamp with its time zone", () => {
    for (const when of [
      "2026-12-14T02:00:00", // no zone: a different moment to the database and to JavaScript
      "2026-12-14",
      "2026-12-14 02:00:00Z",
      "14/12/2026 02:00",
      "2026-13-01T00:00:00Z",
      "2026-00-10T00:00:00Z",
      "2026-12-00T00:00:00Z",
      "2026-12-32T00:00:00Z",
      "2026-12-14T25:00:00Z",
      "2026-12-14T02:60:00Z",
      "2026-12-14T02:00:60Z",
      "2026-12-14T02:00:00+11",
      "2026-12-14T02:00:00+11:60",
      "2026-12-14T02:00:00Z ",
      "today",
      "",
      1765677600000,
      new Date("2026-12-14T02:00:00Z"),
      {},
    ]) {
      expect(refusal(() => check(when)), String(when)).toBe(FORMAT);
    }
  });

  it("accepts the moments that do exist, edges included, and hands them back untouched", () => {
    for (const when of [
      "2026-12-14T02:00:00Z",
      "2026-12-14T02:00Z",
      "2026-12-14T02:00:00.123Z",
      "2026-12-14T02:00:00.123456Z",
      "2026-12-14T13:00:00+11:00",
      "2026-12-14T13:00:00+1100",
      "2026-12-14T02:00:00-00:00",
      "2026-12-14T02:00:00+15:59",
      "2026-12-14T02:00:00-15:59",
      "2026-12-14T02:00:00+14:00", // the furthest clock on Earth
      "2028-02-29T23:59:59Z",
      "2000-02-29T00:00:00Z",
      "2026-01-31T00:00:00Z",
      "2026-12-31T23:59:59.999Z",
      "0001-01-01T00:00:00Z",
      "9999-12-31T23:59:59Z",
    ]) {
      expect(check(when), when).toEqual({ approved_at: when });
    }
    expect(check(null)).toEqual({ approved_at: null });
    expect(check(undefined)).toEqual({});
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("text the database cannot store", () => {
  const HIGH = "\ud83d"; // the first half of the chicken emoji
  const LOW = "\udc14"; // and the second

  it("tells storable text from text holding a NUL or half of a two-part character", () => {
    for (const fine of ["", "plain", "é", "🐔", `${HIGH}${LOW}`, `a${HIGH}${LOW}b${HIGH}${LOW}`, "\u0001\u001f\u007f", "\uffff\ufffe", "tab\tand\nline"]) {
      expect(isStorableText(fine), JSON.stringify(fine)).toBe(true);
    }
    for (const bad of ["\u0000", "a\u0000b", "end\u0000", HIGH, LOW, `a${HIGH}`, `${LOW}b`, `${LOW}${HIGH}`, `${HIGH}${HIGH}${LOW}`, `${HIGH}${LOW}${LOW}`, `🐔${HIGH}`]) {
      expect(isStorableText(bad), JSON.stringify(bad)).toBe(false);
    }
    for (const notText of [null, undefined, 42, {}, ["a"]]) expect(isStorableText(notText)).toBe(false);
  });

  it("refuses it by the name of the field, saying which of the two it is and never repeating the text", () => {
    expect(refusal(() => checkedNewBill(bill({ memo: "secret\u0000memo" })))).toBe(
      "bill.memo contains a NUL character (U+0000), which the database cannot store. Take it out before saving.",
    );
    expect(refusal(() => checkedNewBill(bill({ memo: `secret${HIGH}memo` })))).toBe(
      "bill.memo contains half of a two-part character (an unpaired surrogate), which the database cannot store. Take it out before saving.",
    );
    expect(refusal(() => checkedNewBill(bill({ acknowledged_warnings: ["ok", `x${LOW}`] })))).toMatch(/^bill\.acknowledged_warnings contains half of /);
    expect(refusal(() => checkedBillSystemPatch({ post_error: "Reckon said\u0000\u0000" }))).toMatch(/^bill\.post_error contains a NUL /);
  });

  it("looks all the way into what is stored as JSON: values and keys, however deep", () => {
    const at = (depth: number, leaf: unknown): unknown => {
      let value = leaf;
      for (let i = 0; i < depth; i++) value = i % 2 === 0 ? [value] : { inner: value };
      return value;
    };
    for (const extraction of [
      "a\u0000b",
      { text: "a\u0000b" },
      { ["key\u0000"]: 1 },
      { [`key${HIGH}`]: 1 },
      [1, 2, [3, { four: [`five${LOW}`] }]],
      at(400, "deep\u0000down"),
      at(401, { [`deep${HIGH}`]: true }),
    ]) {
      expect(refusal(() => checkedNewBill(bill({ extraction })))).toMatch(/^bill\.extraction contains /);
    }
    // the same shapes without it are kept as they are
    const fine = { text: "a🐔b", [`key${HIGH}${LOW}`]: [1, "two", { three: null }], deep: at(400, "down") };
    expect(checkedNewBill(bill({ extraction: fine })).extraction).toEqual(fine);
    expect(checkedNewBill(bill({ extraction: "just text" })).extraction).toBe("just text");
    expect(checkedNewBill(bill({ extraction: null })).extraction).toBeNull();
  });

  it("never takes anything out of the text itself", () => {
    const text = "  kept \u00a0 as\tit is 🐔 ";
    expect(checkedNewBill(bill({ memo: text, ref_number: text })).memo).toBe(text);
    expect(checkedNewBill(bill({ memo: text, ref_number: text })).ref_number).toBe(text);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("checkedBillFilter: what listBills was asked for", () => {
  const NOTHING_ASKED = { statuses: null, supplierListId: null, search: "", limit: 200, offset: 0, matchesNothing: false };

  it("reads a missing, undefined or null part as 'not filtered on'", () => {
    expect(checkedBillFilter(undefined)).toEqual(NOTHING_ASKED);
    expect(checkedBillFilter(null)).toEqual(NOTHING_ASKED);
    expect(checkedBillFilter({})).toEqual(NOTHING_ASKED);
    expect(checkedBillFilter({ status: undefined, supplierListId: undefined, search: undefined, limit: undefined, offset: undefined })).toEqual(NOTHING_ASKED);
    expect(checkedBillFilter({ status: null, supplierListId: null, search: null, limit: null, offset: null } as never)).toEqual(NOTHING_ASKED);
  });

  it("spells out what was asked for", () => {
    expect(checkedBillFilter({ status: ["approved", "posted"], supplierListId: "S-1", search: " \u00a0Acme\t", limit: 10, offset: 5 })).toEqual({
      statuses: ["approved", "posted"],
      supplierListId: "S-1",
      search: "Acme",
      limit: 10,
      offset: 5,
      matchesNothing: false,
    });
    // the supplier id is taken as it is: it is an id, not something a person typed
    expect(checkedBillFilter({ supplierListId: " S-1 " }).supplierListId).toBe(" S-1 ");
    expect(checkedBillFilter({ supplierListId: "" })).toMatchObject({ supplierListId: "", matchesNothing: false });
    expect(checkedBillFilter({ search: "   " })).toMatchObject({ search: "", matchesNothing: false });
    expect(checkedBillFilter({ limit: -3, offset: 2.9 })).toMatchObject({ limit: 0, offset: 2 });
  });

  it("knows when nothing could match, so nothing need be asked", () => {
    expect(checkedBillFilter({ status: [] }).matchesNothing).toBe(true);
    expect(checkedBillFilter({ search: "a\u0000b" }).matchesNothing).toBe(true);
    expect(checkedBillFilter({ search: "half \ud83d" }).matchesNothing).toBe(true);
    expect(checkedBillFilter({ supplierListId: "S\u0000" }).matchesNothing).toBe(true);
    expect(checkedBillFilter({ supplierListId: "\udc14" }).matchesNothing).toBe(true);
    expect(checkedBillFilter({ search: "🐔", supplierListId: "🐔" }).matchesNothing).toBe(false);
  });

  it("refuses a filter that is not what it says it is, by name", () => {
    expect(refusal(() => checkedBillFilter({ supplierListId: 42 } as never))).toBe("filter.supplierListId must be text.");
    expect(refusal(() => checkedBillFilter({ supplierListId: ["S-1"] } as never))).toBe("filter.supplierListId must be text.");
    expect(refusal(() => checkedBillFilter({ supplierListId: false } as never))).toBe("filter.supplierListId must be text.");
    expect(refusal(() => checkedBillFilter({ search: 42 } as never))).toBe("filter.search must be text.");
    expect(refusal(() => checkedBillFilter({ status: "approved" } as never))).toBe("filter.status must be a list of statuses.");
    expect(refusal(() => checkedBillFilter({ status: ["sent"] } as never))).toMatch(/must be one of: needs_review, approved/);
    expect(refusal(() => checkedBillFilter("approved" as never))).toBe("filter must be an object.");
    expect(refusal(() => checkedBillFilter(["approved"] as never))).toBe("filter must be an object.");
    expect(refusal(() => checkedBillFilter({ limit: "ten" } as never))).toBe("limit must be a number.");
    expect(refusal(() => checkedBillFilter({ offset: Number.NaN }))).toBe("offset must be a number.");
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("a posted bill carries Reckon's transaction id", () => {
  it("is refused in the same words wherever it is noticed", () => {
    const words = "A bill cannot be marked posted without the transaction id Reckon gave it.";
    expect(postedWithoutTxn()).toBeInstanceOf(RepoInputError);
    expect(postedWithoutTxn().message).toBe(words);
    expect(refusal(() => checkPostedHasTxn("posted", null))).toBe(words);
    expect(refusal(() => checkPostedHasTxn("posted", ""))).toBe(words);
    expect(refusal(() => checkedNewBill(bill({ status: "posted" })))).toBe(words);
    expect(() => checkPostedHasTxn("posted", "T-1")).not.toThrow();
    for (const status of ["needs_review", "approved", "posting", "post_failed", "post_unknown", "discarded"] as const) {
      expect(() => checkPostedHasTxn(status, null)).not.toThrow();
    }
  });

  it("names the constraint the database really has, since the Supabase Repo recognises the refusal by that name", () => {
    expect(POSTED_HAS_TXN_CONSTRAINT).toBe("bills_posted_has_txn");
    expect(SCHEMA).toContain(`add constraint ${POSTED_HAS_TXN_CONSTRAINT}\n  check (status <> 'posted' or (reckon_txn_id is not null and reckon_txn_id <> ''));`);
  });
});
