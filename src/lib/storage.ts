/**
 * The private storage bucket that holds the original documents, and the few helpers that go with it.
 *
 * Nothing in here needs Node, so the browser (which uploads straight into the bucket) and the server can both use it.
 * That is why the SHA-256 below is plain JavaScript and not node:crypto.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

/** The private bucket created by supabase/schema.sql. */
export const BUCKET = "bill-documents";

const MAX_NAME_LENGTH = 80;

/**
 * The file name made safe to use inside an object path: no folders, only letters, digits, dot, dash and underscore,
 * the extension kept (in lower case), at most 80 characters. Anything else becomes an underscore. What the person
 * called the file is kept separately in `documents.file_name`; this is only the key it is stored under.
 *
 * This is the one rule for stored names. The browser's uploader (lib/upload makeStoragePath) and the server
 * (storagePathFor below) both use it, so a path one of them makes is always a path the other expects.
 * `extensionIfNone` (".pdf") is added to a name that has no extension of its own.
 */
export function storedFileName(fileName: string, extensionIfNone = ""): string {
  // "C:\Users\me\Invoice.pdf" and "../../etc/passwd" both come down to their last part
  const lastPart = (String(fileName ?? "").split(/[\\/]/).pop() ?? "")
    .normalize("NFKD") // before the extension is looked for, so a full-width ".ｐｄｆ" is seen as ".pdf"
    .replace(/[\u0300-\u036f]/g, "") // accents: "Café" is stored as "Cafe"
    .trim();
  // the extension is set aside first, so a name with nothing else usable in it still keeps it ("发票.pdf")
  const match = /^([\s\S]*)\.([A-Za-z0-9]{1,10})$/.exec(lastPart);
  const fallback = /^\.[A-Za-z0-9]{1,10}$/.test(extensionIfNone) ? extensionIfNone.toLowerCase() : "";
  const extension = match ? `.${match[2].toLowerCase()}` : fallback;
  const stem = (match ? match[1] : lastPart)
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/_{2,}/g, "_")
    .replace(/\.{2,}/g, ".")
    .replace(/^[._-]+/, "") // no hidden files, nothing that reads as an option or a parent folder
    .replace(/[._-]+$/, "")
    .slice(0, MAX_NAME_LENGTH - extension.length)
    .replace(/[._-]+$/, "");
  return (stem || "document") + extension;
}

/**
 * Where a document is stored inside the bucket: `2026/12/<id>-<safe-file-name>`.
 * The year and month are Melbourne's, so the folders line up with what the office calls "December".
 * The id is a fresh random UUID made by the caller, there only to keep the path unique when two files share a name.
 * It is NOT the document's id: the file has to be in the bucket before the `documents` row is written, and the
 * database gives that row its own id. So never rebuild a path from `document.id`; the stored
 * `documents.storage_path` is the only way to find a file again.
 */
export function storagePathFor(fileName: string, now: Date, id: string): string {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new Error("storagePathFor needs a valid date.");
  if (typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/.test(id)) {
    throw new Error("storagePathFor needs an id made of letters, digits and dashes (a UUID).");
  }
  const parts = new Intl.DateTimeFormat("en-AU", { timeZone: "Australia/Melbourne", year: "numeric", month: "2-digit" }).formatToParts(now);
  const year = parts.find((p) => p.type === "year")?.value ?? "";
  const month = parts.find((p) => p.type === "month")?.value ?? "";
  if (!/^\d{4}$/.test(year) || !/^\d{2}$/.test(month)) throw new Error("storagePathFor could not work out the year and month.");
  return `${year}/${month}/${id}-${storedFileName(fileName)}`;
}

/** Reads a stored document's bytes. Throws with a plain message when it cannot be read. */
export async function downloadDocument(client: SupabaseClient, path: string): Promise<Uint8Array> {
  const { data, error } = await client.storage.from(BUCKET).download(path);
  if (error || !data) {
    throw new Error(`Could not read the stored file: ${error?.message || "nothing came back from storage"}`);
  }
  return new Uint8Array(await data.arrayBuffer());
}

/** A link that opens one stored document for a short time (the bucket itself is private). */
export async function signedUrl(client: SupabaseClient, path: string, seconds: number): Promise<string> {
  if (!Number.isInteger(seconds) || seconds <= 0) throw new Error("signedUrl needs a whole number of seconds above zero.");
  const { data, error } = await client.storage.from(BUCKET).createSignedUrl(path, seconds);
  if (error || !data?.signedUrl) {
    throw new Error(`Could not make a link to the stored file: ${error?.message || "nothing came back from storage"}`);
  }
  return data.signedUrl;
}

// ---------------------------------------------------------------------------------------------------------------------
// SHA-256 (FIPS 180-4). Used as a fingerprint of a file's bytes, to notice the same file dropped in twice.
// tests/repo/storage.test.ts checks it against node:crypto for every length around the block boundaries.
// ---------------------------------------------------------------------------------------------------------------------
const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be,
  0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa,
  0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85,
  0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3,
  0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f,
  0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function compress(state: Uint32Array, w: Uint32Array, block: Uint8Array, offset: number): void {
  for (let i = 0; i < 16; i++) {
    const j = offset + i * 4;
    w[i] = ((block[j] << 24) | (block[j + 1] << 16) | (block[j + 2] << 8) | block[j + 3]) >>> 0;
  }
  for (let i = 16; i < 64; i++) {
    const a = w[i - 15];
    const b = w[i - 2];
    const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
    const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10);
    w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
  }

  let a = state[0], b = state[1], c = state[2], d = state[3], e = state[4], f = state[5], g = state[6], h = state[7];
  for (let i = 0; i < 64; i++) {
    const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
    const ch = (e & f) ^ (~e & g);
    const t1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
    const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
    const maj = (a & b) ^ (a & c) ^ (b & c);
    const t2 = (S0 + maj) >>> 0;
    h = g;
    g = f;
    f = e;
    e = (d + t1) >>> 0;
    d = c;
    c = b;
    b = a;
    a = (t1 + t2) >>> 0;
  }
  state[0] = (state[0] + a) >>> 0;
  state[1] = (state[1] + b) >>> 0;
  state[2] = (state[2] + c) >>> 0;
  state[3] = (state[3] + d) >>> 0;
  state[4] = (state[4] + e) >>> 0;
  state[5] = (state[5] + f) >>> 0;
  state[6] = (state[6] + g) >>> 0;
  state[7] = (state[7] + h) >>> 0;
}

/** SHA-256 of some bytes, as 64 lower-case hex characters. */
export function sha256Hex(bytes: Uint8Array | ArrayBuffer): string {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const state = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const w = new Uint32Array(64);

  const length = data.length;
  const whole = length - (length % 64);
  for (let offset = 0; offset < whole; offset += 64) compress(state, w, data, offset);

  // the last, padded block (or two): what is left, a 1 bit, zeros, then the length in bits as a 64-bit number
  const rest = length - whole;
  const tail = new Uint8Array(rest < 56 ? 64 : 128);
  tail.set(data.subarray(whole));
  tail[rest] = 0x80;
  const view = new DataView(tail.buffer);
  view.setUint32(tail.length - 8, Math.floor(length / 0x20000000), false); // high 32 bits of length * 8
  view.setUint32(tail.length - 4, (length << 3) >>> 0, false); // low 32 bits of length * 8
  for (let offset = 0; offset < tail.length; offset += 64) compress(state, w, tail, offset);

  let hex = "";
  for (let i = 0; i < 8; i++) hex += state[i].toString(16).padStart(8, "0");
  return hex;
}
