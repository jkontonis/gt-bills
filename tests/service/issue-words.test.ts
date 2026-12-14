/**
 * The tables that say something about a check by its code are held to the checks themselves, so a check added to
 * lib/bills/validate (or lib/bills/derive, or the "already in Reckon" hold in lib/bills/posting) cannot be forgotten
 * in one of them:
 *
 *   WARNING_WORDS      (lib/bills/service)        a few words for each warning, for the history line of an approval
 *   LINE_PART_BY_CODE  (components/review/focus)  which box of a line a check about that line points at
 *   the field table    (components/review/focus)  which box on the form a check about a field points at
 *
 * The codes are read from the source of the checks, not from a list kept here: every check is raised through the
 * error("code", ...) and warning("code", ...) helpers with the code written out.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { LINE_PART_BY_CODE, targetIdFor } from "@/components/review/focus";
import { DUPLICATE_IN_RECKON, duplicateInReckonIssue } from "@/lib/bills/posting";
import { WARNING_WORDS } from "@/lib/bills/service";
import { validateBill } from "@/lib/bills/validate";
import type { BillWithLines, Issue } from "@/lib/types";
import { bill as makeBill, billLine, refData, settings } from "../bills/helpers";

const source = (path: string) => readFileSync(fileURLToPath(new URL(`../../src/lib/bills/${path}`, import.meta.url)), "utf8");
const VALIDATE = source("validate.ts");
const DERIVE = source("derive.ts");

interface Raised {
  code: string;
  level: "error" | "warning";
  /** Where in the source the call starts. */
  at: number;
}

/** Every check a source file raises: error("code" ...) and warning("code" ...), and any { code: "..." } written out by hand. */
function raisedIn(text: string): Raised[] {
  const found: Raised[] = [];
  for (const m of text.matchAll(/\b(error|warning)\(\s*"([a-z0-9_]+)"/g)) found.push({ level: m[1] as Raised["level"], code: m[2], at: m.index });
  for (const m of text.matchAll(/\bcode:\s*"([a-z0-9_]+)"\s*,\s*level:\s*"(error|warning)"/g)) found.push({ level: m[2] as Raised["level"], code: m[1], at: m.index });
  return found;
}

const raised = [...raisedIn(VALIDATE), ...raisedIn(DERIVE)];
const warningCodes = new Set([...raised.filter((r) => r.level === "warning").map((r) => r.code), DUPLICATE_IN_RECKON]);
const errorCodes = new Set(raised.filter((r) => r.level === "error").map((r) => r.code));

/** The checks made inside the loop over the bill's lines: each of those is about one line. */
function lineCodes(): Set<string> {
  const from = VALIDATE.indexOf("for (const line of lines) {");
  const to = VALIDATE.indexOf("// --- the lines against the totals");
  expect(from, "the loop over the lines in validate.ts").toBeGreaterThan(0);
  expect(to, "the end of the loop over the lines in validate.ts").toBeGreaterThan(from);
  return new Set(raisedIn(VALIDATE).filter((r) => r.at > from && r.at < to).map((r) => r.code));
}

describe("the checks as the source raises them", () => {
  it("are found: the reading of the source has not gone blind", () => {
    // if the helpers are ever renamed this file would pass with nothing in it; these few pin it to real checks
    expect(errorCodes.size).toBeGreaterThan(25);
    expect(warningCodes.size).toBeGreaterThan(12);
    for (const code of ["supplier_missing", "total_mismatch", "gst_mismatch", "line_no_account", "currency_not_aud"]) expect(errorCodes).toContain(code);
    for (const code of ["duplicate_in_app", "bank_details_changed", "reading_lines_mismatch", "currency_unclear", "duplicate_in_reckon"]) expect(warningCodes).toContain(code);
  });

  it("really are what validateBill hands out", () => {
    // a bill with nearly everything wrong: every code it produces has to be one the source reading found
    const wrong: BillWithLines = makeBill({
      supplier_list_id: null,
      ref_number: null,
      invoice_date: null,
      total_cents: 5000,
      gst_cents: 100,
      subtotal_cents: 1,
      confidence: "low",
      reader_note: "Faint scan.",
      lines: [billLine({ account_list_id: null, tax_code: null, amount_ex_cents: 0, gst_cents: 0 })],
    });
    const issues = validateBill(wrong, { refData: refData(), settings: settings(), supplierSettings: null, duplicates: [], today: "2026-12-14", businessName: "G&T Chickens Pty Ltd" });
    expect(issues.length).toBeGreaterThan(6);
    for (const issue of issues) expect(issue.level === "error" ? errorCodes : warningCodes, `${issue.level} ${issue.code}`).toContain(issue.code);
  });
});

describe("WARNING_WORDS", () => {
  it("has words for every warning a bill can carry", () => {
    const missing = [...warningCodes].filter((code) => !(code in WARNING_WORDS)).sort();
    expect(missing).toEqual([]);
  });

  it("has no entry for a warning that no longer exists", () => {
    const stale = Object.keys(WARNING_WORDS).filter((code) => !warningCodes.has(code)).sort();
    expect(stale).toEqual([]);
  });

  it("says each one in a few plain words, not in the code", () => {
    for (const [code, words] of Object.entries(WARNING_WORDS)) {
      expect(words.trim(), code).toBe(words);
      expect(words.length, code).toBeGreaterThan(5);
      expect(words, code).not.toContain("_");
      expect(words, code).not.toMatch(/\.$/); // they are joined with commas into one sentence
    }
  });

  it("covers the warning for a bill Reckon already seems to have", () => {
    const message = "Reckon already has a bill from this supplier with Ref No. 1, so this bill was not sent. If it really is a separate bill, open it, tick the duplicate warning and send it again.";
    const about = { supplier_list_id: "S-1", ref_number: "1", doc_type: "bill" as const };
    const held = duplicateInReckonIssue({ status: "post_failed", ...about, reckon_duplicate: { ...about, txn_ids: ["T-1"], message } });
    expect(held).not.toBeNull();
    expect(held).toMatchObject({ level: "warning", message });
    expect(WARNING_WORDS[held!.code]).toBeTruthy();
    // the sentence on its own is no longer what makes the warning: it is the hold recorded on the bill
    expect(duplicateInReckonIssue({ status: "post_failed", ...about, reckon_duplicate: null })).toBeNull();
  });
});

describe("where a check sends the reviewer on the form", () => {
  const lines = lineCodes();

  it("has a box for every check about one line", () => {
    expect(lines.size).toBeGreaterThan(12);
    const missing = [...lines].filter((code) => !(code in LINE_PART_BY_CODE)).sort();
    expect(missing).toEqual([]);
  });

  it("has no entry for a line check that no longer exists", () => {
    const stale = Object.keys(LINE_PART_BY_CODE).filter((code) => !lines.has(code)).sort();
    expect(stale).toEqual([]);
  });

  it("has a box for every field a check names", () => {
    const fields = new Set([...VALIDATE.matchAll(/\bfield:\s*"([a-z_]+)"/g)].map((m) => m[1]));
    expect(fields.size).toBeGreaterThan(6);
    for (const field of fields) {
      const issue: Issue = { code: "any", level: "error", message: "Any.", field };
      expect(targetIdFor(issue, []), `a check about ${field}`).not.toBeNull();
    }
  });
});
