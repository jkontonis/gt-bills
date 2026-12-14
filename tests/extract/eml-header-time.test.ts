/**
 * An uploaded email is opened with postal-mime. Before version 4.0.8 it took time that grew with the square of the
 * number of encoded words in a header that could be joined (advisory GHSA-f2hq-32vh-53cc): an email of a little under
 * 2 MB, with a subject made of 100,000 such words, held the server for about seven seconds, and one with ten such
 * emails attached inside it for over a minute. Anyone who can send the business an email can upload one.
 *
 * These tests build those emails and hold the time each takes to open, or to be turned away, to a bound the old
 * version could not meet. (Second repair round, POSTAL-MIME.)
 */
import { describe, expect, it } from "vitest";
import { fileToBlocks } from "@/lib/extract/blocks";
import { emlBytes, fileInput } from "./helpers";

/** "=?UTF-8?B?QUFB?=" is "AAA": each word ends on a whole base64 group, so each can be joined to the next. */
const WORD = "=?UTF-8?B?QUFB?=";

/**
 * An email with a header of `words` encoded words, all on one line (`folded` false) or each on a line of its own the
 * way mail programs fold a long header.
 */
function crafted(words: number, opts: { header?: string; folded?: boolean } = {}): Uint8Array {
  const value = Array.from({ length: words }, () => WORD).join(opts.folded ? "\r\n " : " ");
  const header = opts.header ?? "Subject";
  const lines = [
    header === "From" ? null : "From: Accounts <accounts@supplier.example>",
    `${header}: ${value}`,
    "Date: Thu, 3 Dec 2026 09:15:00 +1100",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Invoice attached.",
    "",
  ];
  return new TextEncoder().encode(lines.filter((l) => l !== null).join("\r\n"));
}

async function timeToOpen(bytes: Uint8Array, fileName = "invoice.eml"): Promise<{ ms: number; outcome: string }> {
  const started = performance.now();
  const outcome = await fileToBlocks(fileInput(bytes, fileName, "message/rfc822")).then(
    (blocks) => `read: ${blocks.map((b) => (b.type === "text" ? b.text.slice(0, 200) : b.type)).join(" / ")}`,
    (e: unknown) => `refused: ${e instanceof Error ? e.message : String(e)}`,
  );
  return { ms: performance.now() - started, outcome };
}

describe("POSTAL-MIME: an email with a header of many joinable encoded words is opened, or turned away, in short order", () => {
  it("a subject of 100,000 encoded words on one line (1.7 MB, under the 2 MB headers may take) is read in well under two seconds", async () => {
    const bytes = crafted(100_000);
    expect(bytes.length).toBeLessThan(2 * 1024 * 1024);
    const { ms, outcome } = await timeToOpen(bytes);
    // postal-mime 3.0.1 took about 7 seconds over this one header
    expect(ms, outcome).toBeLessThan(2000);
    expect(outcome).toMatch(/^read: EMAIL "invoice\.eml"/);
    expect(outcome).toContain("AAAAAAAAA");
  }, 30_000);

  it("four times the words take about four times as long, not sixteen times as long", async () => {
    // warm up first, so the first run does not carry the cost of loading the parser
    await timeToOpen(crafted(1_000));
    const small = (await timeToOpen(crafted(25_000))).ms;
    const large = (await timeToOpen(crafted(100_000))).ms;
    // about four times where the time grows in step with the size, sixteen where it grows with the square
    // (3.0.1: about 200 ms against 7 seconds). Room is left for a busy machine.
    expect(large).toBeLessThan(Math.max(small, 25) * 9);
  }, 60_000);

  it("the same words folded onto 100,000 lines are turned away at once, in plain words", async () => {
    const { ms, outcome } = await timeToOpen(crafted(100_000, { folded: true }));
    // postal-mime 3.0.1 read it, in about 7 seconds; 4.x counts each header line as 64 bytes at least
    expect(ms, outcome).toBeLessThan(2000);
    expect(outcome).toBe(
      "refused: This email file is put together in a way the reader will not open: it is far bigger or more layered inside than any ordinary email. Save the invoice itself as a PDF and upload that instead.",
    );
  }, 30_000);

  it("ten such emails attached inside one email (under the 25 MB an upload may be): read in a few seconds at most, not minutes", async () => {
    const inner = crafted(100_000);
    const outer = emlBytes({
      from: "Accounts <accounts@supplier.example>",
      subject: "Invoices",
      date: "Thu, 3 Dec 2026 09:15:00 +1100",
      text: "Invoices attached.",
      attachments: Array.from({ length: 10 }, (_, i) => ({ fileName: `invoice ${i + 1}.eml`, contentType: "message/rfc822", bytes: inner })),
    });
    expect(outer.length).toBeLessThan(25 * 1024 * 1024);
    const { ms, outcome } = await timeToOpen(outer, "invoices.eml");
    // 3.0.1: about seven seconds for each of the ten
    expect(ms, outcome).toBeLessThan(10_000);
  }, 120_000);

  it("a sender's name made of such words is read in short order too", async () => {
    const { ms, outcome } = await timeToOpen(crafted(100_000, { header: "From" }));
    expect(ms, outcome).toBeLessThan(2000);
  }, 30_000);
});
