/**
 * Ticks against warnings.
 *
 * A reviewer ticks a warning to say "seen, and it is right". The tick belongs to that warning as it was shown, not to
 * every warning that happens to share its code: a tick given for "another bill with Ref No. 1001 is already in the
 * app" must not let through a different duplicate that turned up later, or the same bill under a corrected Ref No.
 *
 * So a tick is recorded as the warning's key: the code, then "#", then a short fingerprint of what the warning is
 * about (the line or field it points at, and the facts behind it). The same warning always has the same key; a
 * warning about something else has another. The server gives every warning its key (Issue.key), the screen sends back
 * the keys that were ticked, and a tick counts only while a warning with exactly that key is there: when the bill is
 * approved, and again when it is sent.
 *
 * Nothing here needs the server, so the screen uses the same code.
 */
import type { Bill, Issue, ReckonDuplicate } from "@/lib/types";

/** A short, steady fingerprint of some text (cyrb53). Not a secret and not for security: it only tells two warnings apart. */
export function fingerprint(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/**
 * The key of a warning: `code#fingerprint`. `facts` is what the warning is about, in a form that only changes when
 * the warning really is a different one (the ids of the other bills for a possible duplicate, say). When there are no
 * such facts to give, the sentence itself is used: a warning that reads differently is then a different warning.
 */
export function warningKey(issue: Pick<Issue, "code" | "message" | "line" | "field">, facts?: string): string {
  return `${issue.code}#${fingerprint(`${issue.line ?? ""}|${issue.field ?? ""}|${facts ?? issue.message}`)}`;
}

/** What a tick against this warning is recorded as. (A warning always has a key; the code alone is the fallback.) */
export function tickKey(issue: Pick<Issue, "code" | "key">): string {
  return issue.key ?? issue.code;
}

/** The warning code a recorded tick was for: "duplicate_in_app#1x2y3z" -> "duplicate_in_app". */
export function tickCode(key: string): string {
  const at = key.indexOf("#");
  return at < 0 ? key : key.slice(0, at);
}

/** The warning codes among recorded ticks, each once, in the order first seen. For history lines and simple questions. */
export function tickedCodes(keys: readonly string[] | null | undefined): string[] {
  return Array.from(new Set((keys ?? []).filter((k): k is string => typeof k === "string").map(tickCode)));
}

/** True when this warning, exactly as it is now, is among the recorded ticks. */
export function isTicked(issue: Pick<Issue, "code" | "key">, acknowledged: ReadonlySet<string> | readonly string[] | null | undefined): boolean {
  const key = tickKey(issue);
  if (!acknowledged) return false;
  return Array.isArray(acknowledged) ? acknowledged.includes(key) : (acknowledged as ReadonlySet<string>).has(key);
}

/** The warnings among `issues` that have not been ticked as they now stand. */
export function unticked(issues: readonly Issue[], acknowledged: readonly string[] | null | undefined): Issue[] {
  const ticked = new Set(acknowledged ?? []);
  return issues.filter((i) => i.level === "warning" && !ticked.has(tickKey(i)));
}

// ---------------------------------------------------------------------------------------------------------------------
// "Another document like this one is already in the app"
// ---------------------------------------------------------------------------------------------------------------------
/** The warning code for a document that may already be in the app under the same supplier and Ref No. */
export const DUPLICATE_IN_APP = "duplicate_in_app";
/**
 * The most other documents the key of that warning names one by one (each takes up to 12 characters of the key, and
 * a key is at most MAX_TICK_KEY_LENGTH long). Past this many, the key is for all of them together, as one.
 */
const MOST_NAMED_IN_KEY = 25;
/** The longest a tick's key can be (lib/api/server approveBody). */
export const MAX_TICK_KEY_LENGTH = 400;

/**
 * The key of the "already in the app" warning: one short fingerprint for each of the other documents it points at,
 * in a steady order. A tick is the reviewer saying "this is a separate document from each of those", so a tick given
 * when the warning pointed at some documents still counts while it points at some of the same ones and no others: after
 * a second scan among them has been thrown out, say. A document that was not among them (one that has come in since,
 * or one whose Ref No. was changed to this one) makes it a different warning, which needs a tick of its own.
 *
 * So, when one of the ticks in `acknowledged` was given for these documents and perhaps more, the warning takes that
 * tick's key, and the tick stands. `legacyKey` is the key the same warning had before keys named each document: a tick
 * recorded then still counts, for exactly the documents it was given for.
 */
export function inAppDuplicateKey(otherIds: readonly string[], acknowledged: readonly string[] | null | undefined, legacyKey?: string): string {
  const ids = Array.from(new Set(otherIds)).sort();
  if (ids.length > MOST_NAMED_IN_KEY) return `${DUPLICATE_IN_APP}#${fingerprint(ids.join(","))}`;
  const named = ids.map(fingerprint).sort();
  for (const key of acknowledged ?? []) {
    if (typeof key !== "string") continue;
    if (legacyKey !== undefined && key === legacyKey) return key;
    if (tickCode(key) !== DUPLICATE_IN_APP) continue;
    const covered = new Set(key.slice(DUPLICATE_IN_APP.length + 1).split("."));
    if (named.length > 0 && named.every((fp) => covered.has(fp))) return key;
  }
  return `${DUPLICATE_IN_APP}#${named.join(".")}`;
}

// ---------------------------------------------------------------------------------------------------------------------
// "Reckon already has a bill with this supplier and Ref No."
// ---------------------------------------------------------------------------------------------------------------------
/** The warning code a reviewer ticks to send a bill although Reckon already holds one with the same supplier and Ref No. */
export const DUPLICATE_IN_RECKON = "duplicate_in_reckon";

/** A Ref No. as Reckon's duplicates are compared: without the white space around it, in lower case. */
const refOf = (ref: string | null | undefined) => (typeof ref === "string" ? ref.trim().toLowerCase() : "");

/**
 * The key of the "already in Reckon" warning: this supplier, this Ref No., this kind of document, and exactly these
 * transactions in Reckon. A tick for it lets the bill past those transactions and no others.
 */
export function reckonDuplicateKey(about: Pick<ReckonDuplicate, "supplier_list_id" | "ref_number" | "doc_type" | "txn_ids">): string {
  const txns = Array.from(new Set(about.txn_ids)).sort().join(",");
  return `${DUPLICATE_IN_RECKON}#${fingerprint(`${about.supplier_list_id}|${refOf(about.ref_number)}|${about.doc_type}|${txns}`)}`;
}

/** True while the hold recorded on a bill is still about the bill as it stands: same supplier, same Ref No., same kind. */
export function reckonDuplicateStands(bill: Pick<Bill, "supplier_list_id" | "ref_number" | "doc_type" | "reckon_duplicate">): boolean {
  const hold = bill.reckon_duplicate;
  if (!hold || typeof hold !== "object") return false;
  return hold.supplier_list_id === bill.supplier_list_id && refOf(hold.ref_number) !== "" && refOf(hold.ref_number) === refOf(bill.ref_number) && hold.doc_type === bill.doc_type;
}
