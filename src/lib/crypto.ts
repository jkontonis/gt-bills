/**
 * Encryption for the few secrets the app has to keep: the Reckon tokens and the company-file password
 * (the `_enc` columns of `reckon_connection`). Server only.
 *
 * AES-256-GCM with the key in SECRETS_KEY (base64 of exactly 32 random bytes; make one with `openssl rand -base64 32`).
 * A stored value looks like `v1.<iv>.<tag>.<ciphertext>`, each part base64url. Every call uses a fresh random IV,
 * so encrypting the same secret twice gives two different values.
 *
 * Nothing here ever puts the key, the secret or the stored value into an error message.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const VERSION = "v1";
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
/** Tied into the authentication tag, so a value written by a future format can never be read as this one. */
const ASSOCIATED_DATA = Buffer.from("gt-bills:secret:v1", "utf8");

const KEY_HELP = "Set it to the base64 of exactly 32 random bytes (for example the output of: openssl rand -base64 32).";

function loadKey(): Buffer {
  const raw = (process.env.SECRETS_KEY ?? "").trim();
  if (!raw) throw new Error(`SECRETS_KEY is not set. ${KEY_HELP}`);
  // Buffer.from quietly skips characters that are not base64, so check the alphabet first.
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) throw new Error(`SECRETS_KEY is not valid base64. ${KEY_HELP}`);
  const key = Buffer.from(raw, "base64");
  if (key.length !== KEY_BYTES) {
    throw new Error(`SECRETS_KEY is the wrong length: it decodes to ${key.length} bytes, not ${KEY_BYTES}. ${KEY_HELP}`);
  }
  return key;
}

/** Decodes one base64url part, refusing anything that is not exactly what `toString("base64url")` would write. */
function decodePart(part: string): Buffer | null {
  if (!/^[A-Za-z0-9_-]*$/.test(part)) return null;
  const bytes = Buffer.from(part, "base64url");
  return bytes.toString("base64url") === part ? bytes : null;
}

/** Encrypts a secret for storage. Needs SECRETS_KEY. */
export function encryptSecret(plain: string): string {
  if (typeof plain !== "string") throw new TypeError("encryptSecret needs a string.");
  const key = loadKey();
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(ASSOCIATED_DATA);
  const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString("base64url"), tag.toString("base64url"), ciphertext.toString("base64url")].join(".");
}

/**
 * Decrypts a value written by encryptSecret. Throws when the value was altered in any way, when it was encrypted
 * with a different key, or when it is not in the stored format at all.
 */
export function decryptSecret(enc: string): string {
  if (typeof enc !== "string") throw new TypeError("decryptSecret needs a string.");
  const key = loadKey();

  const parts = enc.split(".");
  if (parts.length !== 4 || parts[0] !== VERSION) {
    throw new Error("This is not a stored secret in a format this app knows (it should start with v1.).");
  }
  const iv = decodePart(parts[1]);
  const tag = decodePart(parts[2]);
  const ciphertext = decodePart(parts[3]);
  if (!iv || !tag || !ciphertext || iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    throw new Error("The stored secret is damaged: its parts are not the right shape.");
  }

  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(ASSOCIATED_DATA);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    // Deliberately no detail: the only useful facts are these two possibilities.
    throw new Error(
      "The stored secret could not be decrypted. Either it has been changed, or SECRETS_KEY is not the key it was encrypted with.",
    );
  }
}
