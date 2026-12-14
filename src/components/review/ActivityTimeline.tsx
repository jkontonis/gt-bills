"use client";

/**
 * What has happened to the bill, newest first, in plain words: read from the document, edited, approved, sent, and
 * what Reckon said.
 *
 * The story comes from the bill's events (BillDetail.events), which carry who did it and a sentence of detail. The
 * send attempts (BillDetail.attempts) are woven in only where the events say nothing about that moment, so a send is
 * never missing from the story and never told twice. Nothing technical is shown: no status codes, no request ids.
 *
 * `whoDid` (below) is also how the rest of the screen finds the name of the person who approved or sent the bill: the
 * bill itself only holds their staff id.
 */
import { useMemo, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import type { BillDetail } from "@/lib/api/types";
import type { BillEvent, PostAttempt, Staff } from "@/lib/types";
import { formatWhen } from "./format";

const EVENT_WORDS: Record<string, string> = {
  uploaded: "Document added",
  received: "Document arrived by email",
  read: "Read from the document",
  read_failed: "The document could not be read",
  no_bill: "Read, and found not to be an invoice",
  created: "Bill created",
  edited: "Edited",
  rederived: "Lines rebuilt from the document",
  approved: "Approved",
  unapproved: "Sent back to be checked",
  sent: "Sent to Reckon",
  posting: "Sent to Reckon",
  posted: "Created in Reckon",
  post_failed: "Reckon did not create it",
  post_unknown: "Sent, but Reckon has not confirmed it yet",
  reconciled: "Checked against Reckon",
  checked_in_reckon: "Marked as checked in Reckon",
  discarded: "Discarded",
  restored: "Restored",
  bank_details_saved: "Supplier's bank details recorded",
  coding_remembered: "Remembered for this supplier",
  not_sent: "Not sent",
};

/** Events that are about sending. An attempt with one of these close by is already in the story. */
const SEND_EVENTS = new Set(["sent", "posting", "posted", "post_failed", "post_unknown", "reconciled"]);
const APPROVE_EVENTS = new Set(["approved"]);
const CLOSE_BY_MS = 90_000;

type Tone = "plain" | "ok" | "bad" | "wait";

interface Entry {
  key: string;
  at: string;
  title: string;
  who: string | null;
  detail: string | null;
  tone: Tone;
}

const EVENT_TONE: Record<string, Tone> = { posted: "ok", approved: "ok", post_failed: "bad", read_failed: "bad", post_unknown: "wait", posting: "wait" };

function titleFor(type: string): string {
  if (EVENT_WORDS[type]) return EVENT_WORDS[type];
  const words = type.replace(/[_-]+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : "Something changed";
}

const time = (iso: string | null | undefined) => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isNaN(t) ? 0 : t;
};

/** The name of whoever approved ("approved") or sent ("sent") the bill, when the history or the sign-in gives it. */
export function whoDid(detail: BillDetail, staff: Staff, what: "approved" | "sent"): string | null {
  const types = what === "approved" ? APPROVE_EVENTS : SEND_EVENTS;
  const events = detail.events ?? [];
  for (let i = events.length - 1; i >= 0; i--) {
    const name = events[i].actor_name?.trim();
    if (types.has(events[i].type) && name) return name;
  }
  const id = what === "approved" ? detail.bill.approved_by : detail.bill.posted_by;
  return id && id === staff.id ? staff.full_name : null;
}

function fromEvent(event: BillEvent): Entry {
  const name = event.actor_name?.trim();
  return {
    key: `e-${event.id}`,
    at: event.created_at,
    title: titleFor(event.type),
    who: name || (event.actor_id ? null : "The app"),
    detail: event.detail?.trim() || null,
    tone: EVENT_TONE[event.type] ?? "plain",
  };
}

function fromAttempt(attempt: PostAttempt, staff: Staff, told: (iso: string | null) => boolean): Entry[] {
  const entries: Entry[] = [];
  const who = attempt.started_by && attempt.started_by === staff.id ? staff.full_name : null;
  const said = attempt.status_message?.trim();
  const settled = attempt.outcome === "succeeded" || attempt.outcome === "failed" || attempt.outcome === "unknown";
  if (!told(attempt.started_at)) {
    entries.push({
      key: `a-${attempt.id}-start`,
      at: attempt.started_at,
      title: attempt.outcome === "pending" ? "Sent to Reckon, which is still working on it" : attempt.outcome === "sending" ? "Being sent to Reckon" : "Sent to Reckon",
      who,
      detail: null,
      tone: settled ? "plain" : "wait",
    });
  }
  if (settled && !told(attempt.resolved_at ?? attempt.started_at)) {
    entries.push({
      key: `a-${attempt.id}-end`,
      at: attempt.resolved_at ?? attempt.started_at,
      title: attempt.outcome === "succeeded" ? "Reckon created the bill" : attempt.outcome === "failed" ? "Reckon did not create it" : "No clear answer came back from Reckon",
      who: null,
      detail: attempt.outcome === "unknown"
        ? "The app checks Reckon for the bill before anything is sent again."
        : said && attempt.outcome === "failed" ? `Reckon said: ${said}` : null,
      tone: attempt.outcome === "succeeded" ? "ok" : attempt.outcome === "failed" ? "bad" : "wait",
    });
  }
  return entries;
}

const DOT: Record<Tone, string> = { plain: "", ok: "text-ok", bad: "text-danger", wait: "text-warn" };

export default function ActivityTimeline({ detail, staff, startOpen }: { detail: BillDetail; staff: Staff; startOpen: boolean }) {
  const [open, setOpen] = useState(startOpen);

  const entries = useMemo(() => {
    const events = detail.events ?? [];
    const sendTimes = events.filter((e) => SEND_EVENTS.has(e.type)).map((e) => time(e.created_at));
    const told = (iso: string | null) => {
      const at = time(iso);
      return sendTimes.some((t) => Math.abs(t - at) <= CLOSE_BY_MS);
    };
    const all = [...events.map(fromEvent), ...(detail.attempts ?? []).flatMap((a) => fromAttempt(a, staff, told))];
    // newest first; things from the same moment keep the order they happened in, turned round
    return all.map((entry, i) => ({ entry, i })).sort((a, b) => time(b.entry.at) - time(a.entry.at) || b.i - a.i).map((x) => x.entry);
  }, [detail.events, detail.attempts, staff]);

  return (
    <section className="card" aria-label="Activity">
      <h2>
        <button type="button" className="w-full flex items-center gap-2 px-4 py-3 text-left" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          {open ? <ChevronDown size={15} className="text-muted" aria-hidden="true" /> : <ChevronRight size={15} className="text-muted" aria-hidden="true" />}
          <span className="text-[.78rem] font-semibold uppercase tracking-[.1em] text-muted">Activity</span>
          <span className="text-xs text-muted num">{entries.length}</span>
          {!open && entries[0] && (
            <span className="ml-auto text-xs text-muted truncate min-w-0">
              Last: {entries[0].title.charAt(0).toLowerCase() + entries[0].title.slice(1)}, {formatWhen(entries[0].at)}
            </span>
          )}
        </button>
      </h2>
      {open && (
        <div className="px-4 pb-2">
          {entries.length === 0 ? (
            <p className="text-sm text-muted pb-2">Nothing has been recorded for this bill yet.</p>
          ) : (
            <ol className="timeline">
              {entries.map((entry) => (
                <li key={entry.key}>
                  <div className="text-sm leading-snug">
                    <span className={`font-semibold ${DOT[entry.tone]}`}>{entry.title}</span>
                    <span className="text-muted">
                      {entry.who ? ` · ${entry.who}` : ""} · <time dateTime={entry.at} className="num">{formatWhen(entry.at)}</time>
                    </span>
                  </div>
                  {entry.detail && <div className="text-xs text-muted mt-0.5 break-words">{entry.detail}</div>}
                </li>
              ))}
            </ol>
          )}
        </div>
      )}
    </section>
  );
}
