/**
 * A bill that is in Reckon, but not as it should be.
 *
 * Reckon sometimes creates a bill that differs from the one that was sent: it works the GST out itself and the total
 * lands a few cents (or more) away from the supplier's invoice; or the same bill turns out to be there twice; or it
 * went in on an earlier send, before it was changed here. The bill is "posted" all the same, and what is wrong is
 * kept on it as `post_error` (lib/bills/posting recordPosted, lib/bills/reconcile).
 *
 * That note is something a person has to act on in Reckon, so it is never treated as a harmless remark: such a bill
 * is counted and listed under "Sending and problems" in the inbox, marked on the bill's own screen and on the result
 * of the send, and stays that way until someone says it has been dealt with (lib/bills/checked markCheckedInReckon,
 * which clears the note and writes who did it into the bill's history).
 *
 * Nothing here needs the server, so the screens use the same code.
 */
import { formatMoney } from "@/lib/money";
import type { Bill, BillDocType } from "@/lib/types";

/**
 * How the reference the app writes at the front of a bill's Memo in Reckon begins ("GTB-7K2M9QXA"): what a person can
 * look for in Reckon to tell a bill this app sent from one typed in by hand. (The marker itself: lib/bills/mapping.)
 */
export const MARKER_PREFIX = "GTB-";

/** The history entry written when a person marks a bill as checked in Reckon (lib/bills/checked). */
export const CHECKED_IN_RECKON_EVENT = "checked_in_reckon";

/** One sentence for the hover text of a bill's status and its "Check in Reckon" tag, in place of "nothing more to do". */
export const CHECK_IN_RECKON_HINT = "This bill is in Reckon, but something about it needs checking there. Open it to see what, and mark it as checked when it has been dealt with.";

/** What is recorded against a bill that is in Reckon and still has to be checked there; null when there is nothing. */
export function reckonCheckNote(bill: Pick<Bill, "status" | "post_error">): string | null {
  if (bill.status !== "posted") return null;
  return typeof bill.post_error === "string" && bill.post_error !== "" ? bill.post_error : null;
}

/** True for a bill that is in Reckon with something against it that nobody has marked as dealt with yet. */
export function needsCheckInReckon(bill: Pick<Bill, "status" | "post_error">): boolean {
  return reckonCheckNote(bill) !== null;
}

const docWord = (bill: Pick<Bill, "doc_type">) => (bill.doc_type === "credit" ? "credit note" : "bill");
/** What Reckon calls the kind of transaction: "bill" or "bill credit". */
const reckonWord = (kind: BillDocType) => (kind === "credit" ? "bill credit" : "bill");
const trimmed = (s: string | null | undefined): string | null => (typeof s === "string" && s.trim() ? s.trim() : null);
/** A Ref No. as Reckon compares them: trimmed, any case. */
const sameRef = (a: string | null | undefined, b: string | null | undefined) => (trimmed(a) ?? "").toLowerCase() === (trimmed(b) ?? "").toLowerCase();

// ---------------------------------------------------------------------------------------------------------------------
// What is recorded against a bill that is in Reckon but not as it should be. The sentences are built here, and only
// here, so that the bill's screen can tell them apart (checkItems) and never gives the steps for one in place of another.
// ---------------------------------------------------------------------------------------------------------------------
/** The words every note about an earlier send carries, and nothing else does. */
export const EARLIER_SEND = "went into Reckon on an earlier send";
/** The words the note about a bill Reckon holds twice starts with (lib/bills/reconcile). */
export const HELD_TWICE = "Reckon holds this";

/**
 * The note for a bill whose total in Reckon is not its own, when nothing else explains it: Reckon worked the GST out
 * for itself. Null when the totals agree. (When the bill was changed after the send that went in, the difference is
 * that change, and earlierSendNote says so instead.)
 */
export function totalMismatchMessage(bill: Pick<Bill, "doc_type" | "total_cents">, reckonTotal: number): string | null {
  if (bill.total_cents === null || bill.total_cents === reckonTotal) return null;
  return `This ${docWord(bill)} is in Reckon, but the totals differ: Reckon has ${formatMoney(reckonTotal)} and this ${docWord(bill)} is for ${formatMoney(bill.total_cents)}. Open it in Reckon and check the GST on each line.`;
}

/** How the account part of totalsByAccountsMessage begins: what tells that note from the plain one. */
const BY_ACCOUNTS = "The difference is exactly the GST Reckon works out itself on the lines coded to";

/**
 * The note for a bill whose total in Reckon is not its own, when the default tax codes of its lines' accounts explain
 * the difference to the cent (lib/bills/validate accountsExplainingTotal, asked when the note is written): the plain
 * note (totalMismatchMessage), then which accounts did it and how to stop it. `accounts` are their names in Reckon.
 * Null when the totals agree.
 *
 * It is kept apart from the plain note because it says nothing about the supplier: a later bill from the same supplier
 * is not warned that Reckon works this supplier's GST out itself on account of it (lib/bills/validate
 * reckonLandingCandidates), whatever is later done to those accounts in Reckon. That was decided when the note was
 * written, with the lists as they were for the send (second repair round, R3-EVIDENCE).
 */
export function totalsByAccountsMessage(bill: Pick<Bill, "doc_type" | "total_cents">, reckonTotal: number, accounts: readonly string[]): string | null {
  const plain = totalMismatchMessage(bill, reckonTotal);
  const names = accounts.map((a) => a.trim()).filter((a) => a !== "");
  if (plain === null || names.length === 0) return plain;
  const one = names.length === 1;
  const list = one ? names[0] : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  return `${plain} ${BY_ACCOUNTS} ${list}, ${one ? "an account" : "accounts"} with a default tax code of ${one ? "its" : "their"} own in Reckon. To stop that happening on the next ${docWord(bill)}, remove the default tax code from ${one ? "the account" : "those accounts"} in Reckon, then refresh the lists in Settings.`;
}

/**
 * Which note about Reckon's own GST `text` holds for this bill, given Reckon's total for it: "totals"
 * (totalMismatchMessage), "totals_account" (totalsByAccountsMessage), or null for neither. `text` may hold more besides
 * (the history entry of a "Checked in Reckon" quotes the note it cleared).
 */
export function totalsNoteIn(bill: Pick<Bill, "doc_type" | "total_cents" | "reckon_total_cents">, text: string): "totals" | "totals_account" | null {
  const plain = typeof bill.reckon_total_cents === "number" ? totalMismatchMessage(bill, bill.reckon_total_cents) : null;
  if (plain === null || !text.includes(plain)) return null;
  return text.includes(`${plain} ${BY_ACCOUNTS} `) ? "totals_account" : "totals";
}

/** The note for a bill Reckon holds twice (lib/bills/reconcile). */
export function heldTwiceMessage(bill: Pick<Bill, "doc_type" | "ref_number">): string {
  return `${HELD_TWICE} ${docWord(bill)} twice (Ref No. ${bill.ref_number ?? ""}). Open the supplier in Reckon and delete one of the two.`;
}

/** What an earlier send put into Reckon, as the app knows it from the send and from what Reckon answered. */
export interface SentEarlier {
  /** The supplier Reckon files it under (or that it was sent under), by name; null when not known. */
  supplierName: string | null;
  supplierListId: string | null;
  refNumber: string | null;
  docType: BillDocType;
  /** Reckon's total for it. */
  totalCents: number;
  /** True when the bill here was changed after that send (a later version than the one sent). */
  changedSince: boolean;
}

/**
 * The note for a bill found in Reckon from an earlier send that is not the bill as it stands here: it was sent, the
 * send was written off as not sent, and the bill was then changed and approved again. Null when what went in is the
 * bill as it stands (same supplier, Ref No. and kind, and not changed since).
 *
 * The note says where Reckon has it (the kind, the supplier and the Ref No. it went in under, which is where staff
 * have to look), and what to do: make the same changes there, or, when it went in as the other kind of document,
 * delete it and enter it again by hand, since Reckon cannot turn a bill into a bill credit. `supplierNow` is the
 * name of the supplier on the bill here, when it is known.
 */
export function earlierSendNote(bill: Pick<Bill, "doc_type" | "supplier_list_id" | "ref_number" | "total_cents">, sent: SentEarlier, supplierNow: string | null): string | null {
  const supplierChanged = !!sent.supplierListId && !!bill.supplier_list_id && sent.supplierListId !== bill.supplier_list_id;
  const refChanged = !sameRef(sent.refNumber, bill.ref_number);
  const kindChanged = sent.docType !== bill.doc_type;
  if (!supplierChanged && !refChanged && !kindChanged && !sent.changedSince) return null;

  const doc = docWord(bill);
  const where = [sent.supplierName ? ` from ${sent.supplierName}` : "", trimmed(sent.refNumber) ? `, Ref No. ${trimmed(sent.refNumber)}` : ""].join("");
  const totals =
    bill.total_cents !== null && bill.total_cents !== sent.totalCents ? ` Reckon has it for ${formatMoney(sent.totalCents)}, and this ${doc} is now for ${formatMoney(bill.total_cents)}.` : "";
  const start = `This ${doc} ${EARLIER_SEND}, before it was changed here, so it was not sent again. Reckon has it as a ${reckonWord(sent.docType)}${where}, as it was first sent.${totals}`;
  if (kindChanged) {
    return `${start} Reckon cannot turn a ${reckonWord(sent.docType)} into a ${reckonWord(bill.doc_type)}: delete it in Reckon, then enter this ${doc} in Reckon by hand as a ${reckonWord(bill.doc_type)}, as it stands here.`;
  }
  const now = [
    supplierChanged ? `the supplier here is now ${supplierNow ?? "a different one"}` : null,
    refChanged && trimmed(bill.ref_number) ? `the Ref No. here is now ${trimmed(bill.ref_number)}` : null,
  ].filter((part): part is string => part !== null);
  return `${start} Open it in Reckon and make the same changes there${now.length ? ` (${now.join(", and ")})` : ""}, so that it matches this ${doc}.`;
}

// ---------------------------------------------------------------------------------------------------------------------
// A bill Reckon will not look up: "An admin needs to look at it"
// ---------------------------------------------------------------------------------------------------------------------
/** The words every note about a bill Reckon keeps refusing to look up carries (needsAdminMessage). */
export const NEEDS_ADMIN = "An admin needs to look at it";

/**
 * The reason shown on a bill Reckon keeps refusing to look up (lib/bills/reconcile). Still "will not be sent again":
 * only an admin can end the wait, with Mark as not sent, which then asks Reckon by the Ref No. alone.
 */
export function needsAdminMessage(bill: Pick<Bill, "doc_type" | "ref_number">): string {
  return `Reckon keeps answering with an error when it is asked about this supplier's ${bill.doc_type === "credit" ? "bill credits" : "bills"}, so the app cannot tell whether this ${docWord(bill)} went in. It will not be sent again until that is settled. ${NEEDS_ADMIN}: look in Reckon for Ref No. ${(bill.ref_number ?? "").trim()}, then use Mark as not sent here. The app looks in Reckon by Ref No. once more before it accepts that.`;
}

/** True for a bill waiting on Reckon that Reckon keeps refusing to look up, so that only an admin can settle it. */
export function needsAdmin(bill: Pick<Bill, "status" | "post_error">): boolean {
  return bill.status === "post_unknown" && typeof bill.post_error === "string" && bill.post_error.includes(NEEDS_ADMIN);
}

/**
 * The words of the admin's "Mark as not sent" question (NotSentDialog). Usually the admin is asked to look in Reckon
 * and say the bill is not there. For a bill Reckon will not look up (needsAdmin), the app cannot have looked for it
 * by its supplier, and pressing the button asks Reckon by the Ref No. alone and settles it either way: In Reckon when
 * a bill there carries this app's reference, Not sent when none does. So the person is asked only to say they have
 * looked, and the button says what it does.
 */
export function notSentQuestion(bill: Pick<Bill, "status" | "post_error" | "doc_type">): {
  cannotLookUp: boolean;
  title: string;
  tick: string;
  confirmLabel: string;
  outcomes: string[];
} {
  const doc = docWord(bill);
  if (needsAdmin(bill)) {
    return {
      cannotLookUp: true,
      title: `Settle this ${doc} by its Ref No.?`,
      tick: "I have looked in Reckon",
      confirmLabel: "Look by Ref No. and settle it",
      outcomes: [
        `Found, with that reference: the ${doc} is marked In Reckon, and nothing is sent again.`,
        `Not found: the ${doc} is marked Not sent. Refresh the lists from Reckon in Settings, choose the supplier again, then approve it and send it again.`,
        "Reckon does not answer that either: nothing changes, and you can try again in a few minutes.",
      ],
    };
  }
  return {
    cannotLookUp: false,
    title: `Mark this ${doc} as not sent?`,
    tick: `I have looked in Reckon and this ${doc} is not there`,
    confirmLabel: "Mark as not sent",
    outcomes: [
      `Found: the ${doc} is marked In Reckon, and nothing is sent again.`,
      `Not found: the ${doc} is marked Not sent, and it can then be sent again.`,
      `Reckon does not answer, or is still working on this ${doc}: nothing changes, and you can try again in a few minutes.`,
    ],
  };
}

export interface TotalsApart {
  /** The bill's own total: what the supplier's document says. */
  ours: number;
  /** The total Reckon recorded for it. */
  reckons: number;
  /** Reckon's total less the bill's: more than zero when Reckon has it for more. */
  over: number;
}

/**
 * The two totals of a bill that is in Reckon for a different amount, or null when they agree (or one is not known).
 * This comes from the figures themselves, not from the note, so it still says so after the note has been cleared.
 */
export function totalsApart(bill: Pick<Bill, "status" | "total_cents" | "reckon_total_cents">): TotalsApart | null {
  if (bill.status !== "posted") return null;
  const ours = bill.total_cents;
  const reckons = bill.reckon_total_cents;
  if (typeof ours !== "number" || typeof reckons !== "number" || ours === reckons) return null;
  return { ours, reckons, over: reckons - ours };
}

/** How far apart, as people say it: "1 cent more than", "$2.50 less than". */
export function apartWords(apart: TotalsApart): string {
  const by = Math.abs(apart.over);
  const amount = by < 100 ? `${by} ${by === 1 ? "cent" : "cents"}` : formatMoney(by);
  return `${amount} ${apart.over > 0 ? "more than" : "less than"}`;
}


/** One sentence with both totals: "Reckon has this bill for $110.01, 1 cent more than the bill here ($110.00)." */
export function totalsApartSentence(bill: Pick<Bill, "doc_type">, apart: TotalsApart): string {
  return `Reckon has this ${docWord(bill)} for ${formatMoney(apart.reckons)}, ${apartWords(apart)} the ${docWord(bill)} here (${formatMoney(apart.ours)}).`;
}

/**
 * What to do in Reckon about a bill that is there for a different total, one step to a sentence. `supplier` is the
 * supplier's name in Reckon when it is known.
 */
export function reckonFixSteps(bill: Pick<Bill, "doc_type" | "ref_number">, apart: TotalsApart, supplier: string | null): string[] {
  const doc = docWord(bill);
  const where = [supplier ? `supplier ${supplier}` : null, bill.ref_number?.trim() ? `Ref No. ${bill.ref_number.trim()}` : null].filter(Boolean).join(", ");
  return [
    `Open this ${doc} in Reckon${where ? ` (${where})` : ""}.`,
    `Compare the GST on each line there with the lines shown here. Reckon has worked the GST out for itself on at least one of them.`,
    `Correct the GST in Reckon so that the total there is ${formatMoney(apart.ours)}, the same as the supplier's document. Do not change the ${doc} here: this one matches the document.`,
    `When Reckon shows ${formatMoney(apart.ours)}, come back and press Checked in Reckon.`,
  ];
}

/** One thing recorded against a bill in Reckon: what it is about, and its words as recorded. */
export interface CheckItem {
  /**
   * "totals": Reckon worked the GST out for itself and its total is not the bill's (totalMismatchMessage);
   * "totals_account": the same, where the default tax codes of the bill's accounts explain the difference to the cent
   * (totalsByAccountsMessage);
   * "earlier_send": it went in on an earlier send, before it was changed here (earlierSendNote);
   * "held_twice": Reckon has it twice (heldTwiceMessage); "other": anything else, such as a note from an older version.
   */
  kind: "totals" | "totals_account" | "earlier_send" | "held_twice" | "other";
  text: string;
}

/**
 * The note against a bill in Reckon, split into the things it asks for, in the order they were recorded. A note can
 * carry more than one: the note about a bill Reckon holds twice is added beside whatever was there already.
 */
export function checkItems(bill: Pick<Bill, "status" | "post_error" | "doc_type" | "ref_number" | "total_cents" | "reckon_total_cents">): CheckItem[] {
  const note = reckonCheckNote(bill);
  if (!note) return [];
  const gst = typeof bill.reckon_total_cents === "number" ? totalMismatchMessage(bill, bill.reckon_total_cents) : null;
  const kindOf = (text: string): CheckItem["kind"] =>
    gst !== null && text === gst
      ? "totals"
      : gst !== null && text.startsWith(`${gst} ${BY_ACCOUNTS} `)
        ? "totals_account"
        : text.includes(EARLIER_SEND)
          ? "earlier_send"
          : text.startsWith(HELD_TWICE)
            ? "held_twice"
            : "other";
  const items: CheckItem[] = [];
  const add = (text: string) => {
    const t = text.trim();
    if (t) items.push({ kind: kindOf(t), text: t });
  };
  const twice = heldTwiceMessage(bill);
  const at = note.indexOf(twice);
  if (at < 0) {
    add(note);
  } else {
    add(note.slice(0, at));
    items.push({ kind: "held_twice", text: twice });
    add(note.slice(at + twice.length));
  }
  return items;
}

/** What the notice on a bill's screen sets out for a bill in Reckon that still needs checking there (PostedNotice). */
export interface ReckonCheckView {
  title: string;
  /** Each thing recorded against the bill, in full. */
  items: CheckItem[];
  /** The two totals, when they differ: shown as they are, whatever the reason. */
  apart: TotalsApart | null;
  /**
   * Only when the one thing recorded is that Reckon worked the GST out for itself: what that means if it is left, and
   * the steps to correct the GST in Reckon. Null for anything else, even when the totals differ too: then the
   * difference has another cause (a change made here after an earlier send, or a second copy in Reckon), and steps
   * about the GST would send staff to correct the wrong thing.
   */
  gst: { consequence: string; steps: string[] } | null;
}

/** The notice for a bill in Reckon that still needs checking there; null when nothing is recorded against it. */
export function reckonCheckView(
  bill: Pick<Bill, "status" | "post_error" | "doc_type" | "ref_number" | "total_cents" | "reckon_total_cents">,
  supplier: string | null,
): ReckonCheckView | null {
  const items = checkItems(bill);
  if (items.length === 0) return null;
  const apart = totalsApart(bill);
  const gstOnly = apart !== null && items.length === 1 && (items[0].kind === "totals" || items[0].kind === "totals_account");
  return {
    title: gstOnly ? "In Reckon, but for a different total" : "In Reckon, but it needs checking there",
    items,
    apart,
    gst: gstOnly ? { consequence: totalsApartConsequence(bill, apart), steps: reckonFixSteps(bill, apart, supplier) } : null,
  };
}

/** What it means if nobody fixes it, in one sentence. */
export function totalsApartConsequence(bill: Pick<Bill, "doc_type">, apart: TotalsApart): string {
  const by = Math.abs(apart.over);
  const amount = by < 100 ? `${by} ${by === 1 ? "cent" : "cents"}` : formatMoney(by);
  return bill.doc_type === "credit"
    ? `Until it is corrected, the credit in Reckon and the GST on it are out by ${amount}.`
    : `Until it is corrected, Reckon shows ${amount} ${apart.over > 0 ? "more" : "less"} owing to the supplier than their document asks for, and the GST claimed is out by the same amount.`;
}
