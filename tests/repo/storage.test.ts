import { createHash, randomBytes } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { BUCKET, downloadDocument, sha256Hex, signedUrl, storagePathFor } from "@/lib/storage";

const ID = "3f2b8c1e-9a4d-4e7b-8c55-0123456789ab";
const DEC = new Date("2026-12-14T02:00:00Z");

describe("BUCKET", () => {
  it("is the private bucket the schema creates", () => {
    expect(BUCKET).toBe("bill-documents");
  });
});

describe("storagePathFor", () => {
  it("builds year/month/id-name", () => {
    expect(storagePathFor("Invoice 1001.pdf", DEC, ID)).toBe(`2026/12/${ID}-Invoice_1001.pdf`);
  });

  it("uses Melbourne's month, not the server's", () => {
    // 30 Nov 2026 14:30 UTC is already 1 Dec in Melbourne (UTC+11 in summer)
    expect(storagePathFor("a.pdf", new Date("2026-11-30T14:30:00Z"), ID)).toBe(`2026/12/${ID}-a.pdf`);
    // 31 Dec 2026 12:59 UTC is 23:59 on 31 Dec in Melbourne; one minute later it is the new year there
    expect(storagePathFor("a.pdf", new Date("2026-12-31T12:59:00Z"), ID)).toBe(`2026/12/${ID}-a.pdf`);
    expect(storagePathFor("a.pdf", new Date("2026-12-31T13:00:00Z"), ID)).toBe(`2027/01/${ID}-a.pdf`);
    // winter (UTC+10): 30 Jun 2026 13:59 UTC is still June in Melbourne, 14:00 UTC is July
    expect(storagePathFor("a.pdf", new Date("2026-06-30T13:59:00Z"), ID)).toBe(`2026/06/${ID}-a.pdf`);
    expect(storagePathFor("a.pdf", new Date("2026-06-30T14:00:00Z"), ID)).toBe(`2026/07/${ID}-a.pdf`);
  });

  it("strips folders, whichever way the slashes lean", () => {
    expect(storagePathFor("C:\\Users\\jo\\Desktop\\Invoice.pdf", DEC, ID)).toBe(`2026/12/${ID}-Invoice.pdf`);
    expect(storagePathFor("/home/jo/scans/Invoice.pdf", DEC, ID)).toBe(`2026/12/${ID}-Invoice.pdf`);
    expect(storagePathFor("../../../etc/passwd", DEC, ID)).toBe(`2026/12/${ID}-passwd`);
    expect(storagePathFor("..\\..\\secret.msg", DEC, ID)).toBe(`2026/12/${ID}-secret.msg`);
  });

  it("never lets a file name add a folder or climb out of one", () => {
    const hostile = ["..", ".", "...", "/", "\\", "a/../../b.pdf", "%2e%2e%2f", "..%2F..%2Fx.pdf", "x\u0000.pdf", "a\nb.pdf", "?#&=.pdf", " .pdf", "-rf.pdf", ".htaccess"];
    for (const name of hostile) {
      const path = storagePathFor(name, DEC, ID);
      expect(path.startsWith(`2026/12/${ID}-`)).toBe(true);
      const rest = path.slice(`2026/12/${ID}-`.length);
      expect(rest).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
      expect(rest).not.toContain("..");
      expect(path.split("/")).toHaveLength(3);
    }
  });

  it("replaces odd characters and keeps the name readable", () => {
    expect(storagePathFor("Tax Invoice #INV-1001 (final) & copy.PDF", DEC, ID)).toBe(`2026/12/${ID}-Tax_Invoice_INV-1001_final_copy.pdf`);
    expect(storagePathFor("Café Crème — facture.pdf", DEC, ID)).toBe(`2026/12/${ID}-Cafe_Creme_facture.pdf`);
    expect(storagePathFor("statement_2026.11.eml", DEC, ID)).toBe(`2026/12/${ID}-statement_2026.11.eml`);
  });

  it("keeps the extension, in lower case, even when nothing else of the name survives", () => {
    expect(storagePathFor("SCAN0001.JPG", DEC, ID)).toBe(`2026/12/${ID}-SCAN0001.jpg`);
    expect(storagePathFor("FW: Invoice.MSG", DEC, ID)).toBe(`2026/12/${ID}-FW_Invoice.msg`);
    expect(storagePathFor("发票.pdf", DEC, ID)).toBe(`2026/12/${ID}-document.pdf`);
    expect(storagePathFor("archive.tar.gz", DEC, ID)).toBe(`2026/12/${ID}-archive.tar.gz`);
  });

  it("copes with no name and no extension", () => {
    expect(storagePathFor("", DEC, ID)).toBe(`2026/12/${ID}-document`);
    expect(storagePathFor("   ", DEC, ID)).toBe(`2026/12/${ID}-document`);
    expect(storagePathFor("README", DEC, ID)).toBe(`2026/12/${ID}-README`);
    // @ts-expect-error a missing name must not crash an upload
    expect(storagePathFor(undefined, DEC, ID)).toBe(`2026/12/${ID}-document`);
  });

  it("caps the length and still keeps the extension", () => {
    const path = storagePathFor(`${"very-long-name-".repeat(30)}.pdf`, DEC, ID);
    const name = path.slice(`2026/12/${ID}-`.length);
    expect(name.length).toBeLessThanOrEqual(80);
    expect(name.endsWith(".pdf")).toBe(true);
    expect(name).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]*[A-Za-z0-9]\.pdf$/);
    // an "extension" that is too long to be one is treated as part of the name
    const odd = storagePathFor("notes.thisisnotanextension", DEC, ID);
    expect(odd).toBe(`2026/12/${ID}-notes.thisisnotanextension`);
  });

  it("gives different paths to two files with the same name", () => {
    const other = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    expect(storagePathFor("invoice.pdf", DEC, ID)).not.toBe(storagePathFor("invoice.pdf", DEC, other));
  });

  it("refuses an id that could change the path, and a date that is not one", () => {
    for (const bad of ["", "../x", "a/b", "a b", "a.b", "-leading", "x".repeat(65)]) {
      expect(() => storagePathFor("a.pdf", DEC, bad)).toThrow(/id/);
    }
    expect(() => storagePathFor("a.pdf", new Date("not a date"), ID)).toThrow(/date/);
    // @ts-expect-error deliberately wrong type
    expect(() => storagePathFor("a.pdf", "2026-12-14", ID)).toThrow(/date/);
  });
});

describe("sha256Hex", () => {
  const reference = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

  it("matches the published test vectors", () => {
    const enc = new TextEncoder();
    expect(sha256Hex(new Uint8Array(0))).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex(enc.encode("abc"))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha256Hex(enc.encode("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"))).toBe(
      "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
    );
    expect(sha256Hex(enc.encode("a".repeat(1_000_000)))).toBe("cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0");
  });

  it("agrees with node:crypto for every length from 0 to 300 bytes", () => {
    for (let length = 0; length <= 300; length++) {
      const bytes = randomBytes(length);
      expect(sha256Hex(bytes)).toBe(reference(bytes));
    }
  });

  it("agrees with node:crypto for large inputs around block boundaries", () => {
    for (const length of [4095, 4096, 4097, 65_535, 65_536, 1_048_575, 1_048_576, 1_048_577, 5_000_003]) {
      const bytes = randomBytes(length);
      expect(sha256Hex(bytes)).toBe(reference(bytes));
    }
  });

  it("takes an ArrayBuffer, a Buffer or a view into the middle of a larger buffer", () => {
    const whole = randomBytes(1000);
    const copy = new Uint8Array(whole);
    expect(sha256Hex(copy.buffer)).toBe(reference(copy));
    expect(sha256Hex(whole)).toBe(reference(whole));
    const middle = copy.subarray(100, 777);
    expect(sha256Hex(middle)).toBe(reference(middle));
  });

  it("returns 64 lower-case hex characters, keeping leading zeros", () => {
    for (let i = 0; i < 500; i++) {
      expect(sha256Hex(randomBytes(8))).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("gives the same answer for the same bytes and a different one when a single bit changes", () => {
    const bytes = randomBytes(2048);
    const first = sha256Hex(bytes);
    expect(sha256Hex(new Uint8Array(bytes))).toBe(first);
    const changed = new Uint8Array(bytes);
    changed[1024] ^= 1;
    expect(sha256Hex(changed)).not.toBe(first);
  });
});

/** A stand-in for the storage part of a Supabase client that records what it was asked for. */
function fakeClient(result: { download?: unknown; signed?: unknown }) {
  const calls: { bucket: string; method: string; args: unknown[] }[] = [];
  const client = {
    storage: {
      from(bucket: string) {
        return {
          async download(...args: unknown[]) {
            calls.push({ bucket, method: "download", args });
            return result.download;
          },
          async createSignedUrl(...args: unknown[]) {
            calls.push({ bucket, method: "createSignedUrl", args });
            return result.signed;
          },
        };
      },
    },
  } as unknown as SupabaseClient;
  return { client, calls };
}

describe("downloadDocument", () => {
  it("reads the bytes from the bill-documents bucket", async () => {
    const bytes = randomBytes(5000);
    const { client, calls } = fakeClient({ download: { data: new Blob([new Uint8Array(bytes)]), error: null } });
    const got = await downloadDocument(client, "2026/12/x-invoice.pdf");
    expect(got).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(got).equals(bytes)).toBe(true);
    expect(calls).toEqual([{ bucket: "bill-documents", method: "download", args: ["2026/12/x-invoice.pdf"] }]);
  });

  it("throws a plain message when storage reports an error or returns nothing", async () => {
    const missing = fakeClient({ download: { data: null, error: { message: "Object not found" } } });
    await expect(downloadDocument(missing.client, "nope.pdf")).rejects.toThrow("Could not read the stored file: Object not found");
    const empty = fakeClient({ download: { data: null, error: null } });
    await expect(downloadDocument(empty.client, "nope.pdf")).rejects.toThrow(/Could not read the stored file/);
  });
});

describe("signedUrl", () => {
  it("asks the bill-documents bucket for a link that lasts the given number of seconds", async () => {
    const { client, calls } = fakeClient({ signed: { data: { signedUrl: "https://example.test/signed?token=abc" }, error: null } });
    await expect(signedUrl(client, "2026/12/x-invoice.pdf", 300)).resolves.toBe("https://example.test/signed?token=abc");
    expect(calls).toEqual([{ bucket: "bill-documents", method: "createSignedUrl", args: ["2026/12/x-invoice.pdf", 300] }]);
  });

  it("throws a plain message when storage reports an error or returns no link", async () => {
    const denied = fakeClient({ signed: { data: null, error: { message: "new row violates row-level security policy" } } });
    await expect(signedUrl(denied.client, "x.pdf", 60)).rejects.toThrow(/Could not make a link to the stored file: new row violates/);
    const empty = fakeClient({ signed: { data: { signedUrl: "" }, error: null } });
    await expect(signedUrl(empty.client, "x.pdf", 60)).rejects.toThrow(/Could not make a link/);
  });

  it("refuses a lifetime that is not a whole number of seconds above zero, without calling storage", async () => {
    const { client, calls } = fakeClient({ signed: { data: { signedUrl: "https://example.test/x" }, error: null } });
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(signedUrl(client, "x.pdf", bad)).rejects.toThrow(/whole number of seconds/);
    }
    expect(calls).toHaveLength(0);
  });
});
