import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { decryptSecret, encryptSecret } from "@/lib/crypto";

const KEY_A = randomBytes(32).toString("base64");
const KEY_B = randomBytes(32).toString("base64");
const FORMAT = /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/;
/** The same pattern the database insists on for the `_enc` columns (supabase/schema.sql). */
const DATABASE_CHECK = /^v[0-9]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/;

let savedKey: string | undefined;
beforeEach(() => {
  savedKey = process.env.SECRETS_KEY;
  process.env.SECRETS_KEY = KEY_A;
});
afterEach(() => {
  if (savedKey === undefined) delete process.env.SECRETS_KEY;
  else process.env.SECRETS_KEY = savedKey;
});

/** Changes one character of a base64url string to a different base64url character. */
function flipChar(s: string, index: number): string {
  const replacement = s[index] === "A" ? "B" : "A";
  return s.slice(0, index) + replacement + s.slice(index + 1);
}

function messageOf(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  throw new Error("expected it to throw");
}

describe("encryptSecret / decryptSecret", () => {
  it("round-trips a secret", () => {
    const secret = "refresh-token-0123456789abcdef";
    const enc = encryptSecret(secret);
    expect(enc).not.toContain(secret);
    expect(decryptSecret(enc)).toBe(secret);
  });

  it("writes v1.<iv>.<tag>.<ciphertext> in base64url, with a 12-byte IV and a 16-byte tag", () => {
    const enc = encryptSecret("Hunter2!");
    expect(enc).toMatch(FORMAT);
    expect(enc).toMatch(DATABASE_CHECK);
    const [version, iv, tag, ciphertext] = enc.split(".");
    expect(version).toBe("v1");
    expect(Buffer.from(iv, "base64url")).toHaveLength(12);
    expect(Buffer.from(tag, "base64url")).toHaveLength(16);
    expect(Buffer.from(ciphertext, "base64url")).toHaveLength(Buffer.byteLength("Hunter2!", "utf8"));
  });

  it("uses a fresh IV every time, so the same secret never encrypts the same way twice", () => {
    const seen = new Set<string>();
    const ivs = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const enc = encryptSecret("same secret");
      seen.add(enc);
      ivs.add(enc.split(".")[1]);
      expect(decryptSecret(enc)).toBe("same secret");
    }
    expect(seen.size).toBe(200);
    expect(ivs.size).toBe(200);
  });

  it("round-trips unicode, including characters outside the basic plane", () => {
    for (const secret of ["pässwörd", "Q:\\G&T Chickens.QBW", "密码🐔🔑", "e\u0301 vs \u00e9", "tab\tnewline\nnull\u0000end", " leading and trailing "]) {
      expect(decryptSecret(encryptSecret(secret))).toBe(secret);
    }
  });

  it("round-trips an empty string and a long one", () => {
    const empty = encryptSecret("");
    expect(empty).toMatch(FORMAT);
    expect(empty).toMatch(DATABASE_CHECK);
    expect(empty.split(".")[3]).toBe("");
    expect(decryptSecret(empty)).toBe("");

    const long = "x".repeat(10_000) + "🐔";
    expect(decryptSecret(encryptSecret(long))).toBe(long);
  });

  describe("tampering", () => {
    const secret = "the company file password";

    it("detects a change anywhere in the IV", () => {
      const [v, iv, tag, ct] = encryptSecret(secret).split(".");
      for (let i = 0; i < iv.length; i++) {
        expect(() => decryptSecret([v, flipChar(iv, i), tag, ct].join("."))).toThrow();
      }
    });

    it("detects a change anywhere in the tag", () => {
      const [v, iv, tag, ct] = encryptSecret(secret).split(".");
      for (let i = 0; i < tag.length; i++) {
        expect(() => decryptSecret([v, iv, flipChar(tag, i), ct].join("."))).toThrow();
      }
    });

    it("detects a change anywhere in the ciphertext", () => {
      const [v, iv, tag, ct] = encryptSecret(secret).split(".");
      for (let i = 0; i < ct.length; i++) {
        expect(() => decryptSecret([v, iv, tag, flipChar(ct, i)].join("."))).toThrow();
      }
    });

    it("detects ciphertext that was cut short, extended or swapped for another secret's", () => {
      const [v, iv, tag, ct] = encryptSecret(secret).split(".");
      expect(() => decryptSecret([v, iv, tag, ct.slice(0, -4)].join("."))).toThrow();
      expect(() => decryptSecret([v, iv, tag, ct + "AAAA"].join("."))).toThrow();
      expect(() => decryptSecret([v, iv, tag, ""].join("."))).toThrow();
      const other = encryptSecret("a different secret entirely").split(".");
      expect(() => decryptSecret([v, iv, tag, other[3]].join("."))).toThrow();
      expect(() => decryptSecret([v, other[1], tag, ct].join("."))).toThrow();
      expect(() => decryptSecret([v, iv, other[2], ct].join("."))).toThrow();
    });

    it("refuses a different version, missing or extra parts, and characters that are not base64url", () => {
      const enc = encryptSecret(secret);
      const [, iv, tag, ct] = enc.split(".");
      expect(() => decryptSecret(["v2", iv, tag, ct].join("."))).toThrow(/format/);
      expect(() => decryptSecret(["V1", iv, tag, ct].join("."))).toThrow(/format/);
      expect(() => decryptSecret([iv, tag, ct].join("."))).toThrow(/format/);
      expect(() => decryptSecret(enc + ".extra")).toThrow(/format/);
      expect(() => decryptSecret("")).toThrow(/format/);
      expect(() => decryptSecret(secret)).toThrow(/format/);
      expect(() => decryptSecret(["v1", iv + "=", tag, ct].join("."))).toThrow(/damaged/);
      expect(() => decryptSecret(["v1", iv, tag, ct + "+/"].join("."))).toThrow(/damaged/);
      expect(() => decryptSecret(["v1", iv, tag, ct + " "].join("."))).toThrow(/damaged/);
      expect(() => decryptSecret(["v1", iv.slice(0, -2), tag, ct].join("."))).toThrow(/damaged/);
      expect(() => decryptSecret(["v1", iv, tag.slice(0, -2), ct].join("."))).toThrow(/damaged/);
    });

    it("refuses base64url that decodes to the same bytes but is not written the canonical way", () => {
      // 12 bytes of IV are exactly 16 characters, so the IV has no spare bits; the 16-byte tag (22 characters) does.
      const [v, iv, tag, ct] = encryptSecret(secret).split(".");
      const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
      const last = alphabet.indexOf(tag[tag.length - 1]);
      // the last character of 22 carries 2 real bits and 4 spare ones: change only spare bits
      const sameBytes = tag.slice(0, -1) + alphabet[(last & 0b110000) | ((last & 0b001111) ^ 0b000001)];
      expect(Buffer.from(sameBytes, "base64url").equals(Buffer.from(tag, "base64url"))).toBe(true);
      expect(() => decryptSecret([v, iv, sameBytes, ct].join("."))).toThrow(/damaged/);
    });
  });

  describe("the key", () => {
    it("cannot decrypt with a different key", () => {
      const enc = encryptSecret("only key A opens this");
      process.env.SECRETS_KEY = KEY_B;
      expect(() => decryptSecret(enc)).toThrow(/could not be decrypted/);
      process.env.SECRETS_KEY = KEY_A;
      expect(decryptSecret(enc)).toBe("only key A opens this");
    });

    it("throws a clear error naming SECRETS_KEY when the key is missing", () => {
      const enc = encryptSecret("x");
      delete process.env.SECRETS_KEY;
      expect(() => encryptSecret("x")).toThrow(/SECRETS_KEY is not set/);
      expect(() => decryptSecret(enc)).toThrow(/SECRETS_KEY is not set/);
      process.env.SECRETS_KEY = "";
      expect(() => encryptSecret("x")).toThrow(/SECRETS_KEY is not set/);
      process.env.SECRETS_KEY = "   ";
      expect(() => encryptSecret("x")).toThrow(/SECRETS_KEY is not set/);
    });

    it("throws a clear error naming SECRETS_KEY when the key is the wrong length", () => {
      for (const bytes of [1, 16, 24, 31, 33, 64]) {
        process.env.SECRETS_KEY = randomBytes(bytes).toString("base64");
        expect(() => encryptSecret("x")).toThrow(/SECRETS_KEY is the wrong length/);
        expect(() => decryptSecret("v1.AAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAA.AA")).toThrow(/SECRETS_KEY is the wrong length/);
      }
    });

    it("throws a clear error naming SECRETS_KEY when the key is not base64", () => {
      for (const bad of ["not base64 at all!", "a".repeat(64) + "!", randomBytes(32).toString("hex") + "$"]) {
        process.env.SECRETS_KEY = bad;
        expect(() => encryptSecret("x")).toThrow(/SECRETS_KEY is not valid base64/);
      }
      // a hex key is the classic mistake: 64 hex characters are valid base64, but of 48 bytes
      process.env.SECRETS_KEY = randomBytes(32).toString("hex");
      expect(() => encryptSecret("x")).toThrow(/SECRETS_KEY is the wrong length/);
    });

    it("accepts a key with or without base64 padding, and with white space around it", () => {
      const raw = randomBytes(32);
      process.env.SECRETS_KEY = raw.toString("base64");
      const enc = encryptSecret("padding should not matter");
      process.env.SECRETS_KEY = raw.toString("base64").replace(/=+$/, "");
      expect(decryptSecret(enc)).toBe("padding should not matter");
      process.env.SECRETS_KEY = `  ${raw.toString("base64")}\n`;
      expect(decryptSecret(enc)).toBe("padding should not matter");
    });

    it("reads the key on every call, so a corrected key works without a restart", () => {
      delete process.env.SECRETS_KEY;
      expect(() => encryptSecret("x")).toThrow();
      process.env.SECRETS_KEY = KEY_A;
      expect(decryptSecret(encryptSecret("x"))).toBe("x");
    });
  });

  describe("error messages never give anything away", () => {
    it("does not include the key, the secret or the stored value", () => {
      const secret = "Sup3r-S3cret-Passw0rd";
      const enc = encryptSecret(secret);
      const [v, iv, tag, ct] = enc.split(".");
      const messages: string[] = [];

      messages.push(messageOf(() => decryptSecret([v, iv, tag, flipChar(ct, 0)].join("."))));
      messages.push(messageOf(() => decryptSecret(["v9", iv, tag, ct].join("."))));
      messages.push(messageOf(() => decryptSecret(secret)));
      process.env.SECRETS_KEY = KEY_B;
      messages.push(messageOf(() => decryptSecret(enc)));
      const shortKey = randomBytes(16).toString("base64");
      process.env.SECRETS_KEY = shortKey;
      messages.push(messageOf(() => encryptSecret(secret)));
      messages.push(messageOf(() => decryptSecret(enc)));
      const badKey = "!!" + KEY_A;
      process.env.SECRETS_KEY = badKey;
      messages.push(messageOf(() => encryptSecret(secret)));

      for (const m of messages) {
        for (const forbidden of [secret, KEY_A, KEY_B, shortKey, badKey, enc, iv, tag, ct]) {
          expect(m).not.toContain(forbidden);
        }
      }
    });

    it("refuses anything that is not a string without echoing it", () => {
      // @ts-expect-error deliberately wrong type
      expect(() => encryptSecret(undefined)).toThrow(TypeError);
      // @ts-expect-error deliberately wrong type
      expect(() => encryptSecret({ password: "leak-me" })).toThrow(/needs a string/);
      // @ts-expect-error deliberately wrong type
      expect(() => decryptSecret(null)).toThrow(TypeError);
    });
  });
});
