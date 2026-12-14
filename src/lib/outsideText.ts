/**
 * Cleaning text that arrives from outside the app, at the door it comes in by: what the AI reader says it read from a
 * scanned document, what Reckon answers, and what a browser sends.
 *
 * Two things can turn up in such text that the database cannot hold in a text or JSON column, and that the Repo
 * therefore refuses outright (lib/repo/checks): the character U+0000 (padding in a Reckon answer, a stray byte in a
 * scan's text layer) and one half of a two-part character on its own (an emoji or rare letter cut in two when a
 * string was shortened). Neither is something a person can see or meant to type, and neither may be the reason a
 * document cannot be read, a bill cannot be saved or a call to Reckon goes missing from the log. So they are taken
 * out here, once, where the text enters, and everything downstream can rely on text the database will take.
 *
 * Nothing else is changed: line breaks, tabs, accents and whole emoji all stay exactly as they arrived.
 */

/** `text` without U+0000 and without unpaired surrogates. Text that has neither comes back as the same string. */
export function storableText(text: string): string {
  // Ordinary text has neither a NUL nor any surrogate: one quick look settles it without walking the string.
  if (!/[\u0000\ud800-\udfff]/.test(text)) return text;
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 0) continue;
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += text[i] + text[i + 1]; // a whole pair (an emoji, say): kept
        i += 1;
      }
      continue; // the first half on its own: dropped
    }
    if (c >= 0xdc00 && c <= 0xdfff) continue; // the second half on its own: dropped
    out += text[i];
  }
  return out;
}

/** The same for text that may be missing: null and undefined come back as they are. */
export function storableTextOrNull<T extends string | null | undefined>(text: T): T {
  return (typeof text === "string" ? storableText(text) : text) as T;
}

/**
 * The same for anything that came out of JSON (a reading, a request body): every piece of text in it, at any depth,
 * and every key. Numbers, true, false and null are left alone. A value with nothing to clean comes back as the same
 * object, so this costs nothing on the usual path. Anything that is not plain data (a Date, a class instance) is
 * returned untouched.
 */
export function storableDeep<T>(value: T): T {
  return clean(value, 0) as T;
}

/** Deeper than any honest JSON goes; past this the value is left as it is rather than risk the stack. */
const MAX_DEPTH = 200;

function clean(value: unknown, depth: number): unknown {
  if (typeof value === "string") return storableText(value);
  if (value === null || typeof value !== "object" || depth > MAX_DEPTH) return value;
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((item) => {
      const cleaned = clean(item, depth + 1);
      if (cleaned !== item) changed = true;
      return cleaned;
    });
    return changed ? out : value;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  let changed = false;
  const entries = Object.entries(value as Record<string, unknown>).map(([key, item]): [string, unknown] => {
    const cleanedKey = storableText(key);
    const cleaned = clean(item, depth + 1);
    if (cleanedKey !== key || cleaned !== item) changed = true;
    return [cleanedKey, cleaned];
  });
  // (two keys that only differed by a removed character: the later one wins, as it would in JSON. fromEntries makes
  //  plain own properties, so a key such as "__proto__" stays a key.)
  return changed ? Object.fromEntries(entries) : value;
}
