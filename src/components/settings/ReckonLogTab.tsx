"use client";

import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { Check, ChevronDown, ChevronRight, Copy, RotateCw, ScrollText } from "lucide-react";
import Banner from "@/components/ui/Banner";
import EmptyState from "@/components/ui/EmptyState";
import Spinner from "@/components/ui/Spinner";
import { api, apiErrorMessage, isAbortError } from "@/lib/api/client";
import type { ReckonLogEntryResponse, ReckonLogResponse } from "@/lib/api/types";
import type { ReckonLogEntry, ReckonLogEntryShown } from "@/lib/types";
import { count, formatDuration, formatWhen } from "./when";

/** What each call to Reckon was for, in words. */
const PURPOSE: Record<ReckonLogEntry["purpose"], string> = {
  post: "Sending bills",
  duplicate_check: "Checking a bill is not already in Reckon",
  reconcile: "Checking whether a sent bill arrived",
  sync: "Copying the lists",
  test: "Testing the connection",
  poll: "Collecting an answer Reckon was still working on",
};

interface Result { text: string; tone: "ok" | "wait" | "bad" }

/** How a call ended, in words. The raw details are in the row's expander, for Reckon support. */
function resultOf(e: ReckonLogEntry): Result {
  const error = e.error?.trim();
  if (error) return { text: error, tone: "bad" };
  if (e.http_status === 202) return { text: "Reckon was still working on it", tone: "wait" };
  if (e.http_status !== null && e.http_status >= 200 && e.http_status < 300) return { text: "Reckon answered", tone: "ok" };
  if (e.http_status === null) return { text: "No answer came back", tone: "bad" };
  return { text: "Reckon turned it away", tone: "bad" };
}

const TONE_COLOUR: Record<Result["tone"], string> = { ok: "var(--ok)", wait: "var(--warn)", bad: "var(--danger)" };

/** The whole of one long call, fetched when its row is opened. */
type Full = { state: "loading" } | { state: "done"; entry: ReckonLogEntryShown } | { state: "failed"; text: string };

/**
 * Settings, "Reckon log": every call the app has made to Reckon, newest first (GET /api/reckon/log), for sorting out
 * a problem with Reckon support. Each row says when, what the call was for, how it ended and how long it took;
 * opening a row shows exactly what was sent and what came back, with a button to copy each.
 *
 * The list is fetched when the tab opens and again with Refresh. It never contains the company-file password or the
 * sign-in tokens (the server leaves them out before anything is logged).
 *
 * To keep the page small, the list carries only the start of what was sent and what came back (a copy of the lists
 * can bring back megabytes). Opening a row that was cut short fetches that one call in full
 * (GET /api/reckon/log/[id]); until it arrives the start is shown and the copy buttons wait, so what is copied for
 * Reckon support is the whole of it. Calls older than six months are cleared out by the daily copy of the lists.
 */
export default function ReckonLogTab() {
  const [entries, setEntries] = useState<ReckonLogEntryShown[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [full, setFull] = useState<ReadonlyMap<string, Full>>(new Map());
  const mounted = useRef(true);
  const fetchNo = useRef(0);

  const load = useCallback(async (signal?: AbortSignal) => {
    const mine = ++fetchNo.current;
    setLoading(true);
    try {
      const res = await api<ReckonLogResponse>("/api/reckon/log", { signal });
      if (!mounted.current || mine !== fetchNo.current) return;
      setEntries(Array.isArray(res.entries) ? res.entries : []);
      setProblem(null);
    } catch (e) {
      if (isAbortError(e) || !mounted.current || mine !== fetchNo.current) return;
      setProblem(apiErrorMessage(e, "The log could not be loaded. Try again."));
    } finally {
      if (mounted.current && mine === fetchNo.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    void load(controller.signal);
    return () => {
      mounted.current = false;
      controller.abort();
    };
  }, [load]);

  const fetchFull = useCallback(async (id: string) => {
    setFull((was) => new Map(was).set(id, { state: "loading" }));
    try {
      const res = await api<ReckonLogEntryResponse>(`/api/reckon/log/${encodeURIComponent(id)}`);
      if (mounted.current) setFull((was) => new Map(was).set(id, { state: "done", entry: res.entry }));
    } catch (e) {
      if (mounted.current) setFull((was) => new Map(was).set(id, { state: "failed", text: apiErrorMessage(e, "The whole of this call could not be fetched. Try again.") }));
    }
  }, []);

  const toggle = (e: ReckonLogEntryShown) => {
    const opening = !open.has(e.id);
    setOpen((was) => {
      const next = new Set(was);
      if (next.has(e.id)) next.delete(e.id);
      else next.add(e.id);
      return next;
    });
    const got = full.get(e.id)?.state;
    if (opening && e.cut_short && got !== "done" && got !== "loading") void fetchFull(e.id);
  };

  const refresh = (
    <button type="button" className="btn btn-sm" onClick={() => void load()} disabled={loading} aria-busy={loading || undefined}>
      {loading ? <Spinner size={14} /> : <RotateCw size={14} aria-hidden="true" />} Refresh
    </button>
  );

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <p className="text-sm text-muted flex-1 min-w-[16rem] max-w-3xl">
          Every call the app has made to Reckon in the last six months, newest first. If Reckon support asks what was sent, open the row and copy it for them. Passwords and sign-in keys are never recorded here.
        </p>
        {entries !== null && <span className="text-sm text-ink-2 num" role="status" aria-live="polite">{entries.length === 0 ? "" : `Showing the latest ${count(entries.length, "call")}`}</span>}
        {refresh}
      </div>

      {problem && (
        <Banner kind="danger" title={entries === null ? "The log could not be shown" : "The log could not be refreshed"}>{problem}</Banner>
      )}

      {entries === null && !problem && <LogSkeleton />}

      {entries !== null && entries.length === 0 && (
        <div className="card">
          <EmptyState icon={ScrollText} title="Nothing has been sent to Reckon yet" body="Calls show here as soon as the app talks to Reckon: testing the connection, copying the lists, sending bills." />
        </div>
      )}

      {entries !== null && entries.length > 0 && (
        <div className={`card overflow-auto sm:max-h-[calc(100dvh-16rem)] ${loading ? "opacity-70" : ""}`}>
          <table className="table min-w-[44rem]">
            <caption className="sr-only">Calls made to Reckon, newest first</caption>
            <thead>
              <tr>
                <th scope="col" className="w-10"><span className="sr-only">Show what was sent</span></th>
                <th scope="col">When</th>
                <th scope="col">What it was for</th>
                <th scope="col">How it ended</th>
                <th scope="col" className="text-right">Took</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((e) => {
                const isOpen = open.has(e.id);
                const result = resultOf(e);
                const detailId = `log-${e.id}`;
                const got = full.get(e.id);
                const whole = got?.state === "done" ? got.entry : e;
                const fetching = e.cut_short && got?.state !== "done" && got?.state !== "failed";
                return (
                  <Fragment key={e.id}>
                    <tr className="cursor-pointer" onClick={() => toggle(e)}>
                      <td className="w-10 pr-0">
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm px-1.5"
                          onClick={(ev) => { ev.stopPropagation(); toggle(e); }}
                          aria-expanded={isOpen}
                          aria-controls={detailId}
                          aria-label={`${isOpen ? "Hide" : "Show"} what was sent and what came back, ${formatWhen(e.created_at, { seconds: true })}`}
                        >
                          {isOpen ? <ChevronDown size={15} aria-hidden="true" /> : <ChevronRight size={15} aria-hidden="true" />}
                        </button>
                      </td>
                      <td className="whitespace-nowrap num">{formatWhen(e.created_at, { seconds: true })}</td>
                      <td>{PURPOSE[e.purpose] ?? "Talking to Reckon"}</td>
                      <td className="max-w-[28rem]">
                        <span className="flex items-start gap-2">
                          <span className="pill shrink-0 mt-[.2rem]" style={{ "--pc": TONE_COLOUR[result.tone] } as React.CSSProperties} aria-hidden="true" />
                          <span className={`${result.tone === "bad" ? "text-danger" : "text-ink-2"} ${isOpen ? "" : "line-clamp-2"}`}>{result.text}</span>
                        </span>
                      </td>
                      <td className="text-right whitespace-nowrap num text-ink-2">{formatDuration(e.duration_ms)}</td>
                    </tr>
                    {isOpen && (
                      <tr id={detailId}>
                        <td colSpan={5} className="pt-0">
                          <div className="space-y-3 pb-1">
                            <dl className="flex flex-wrap gap-x-6 gap-y-1 text-xs text-muted">
                              <div className="flex gap-1.5"><dt>For Reckon support, the request ID:</dt><dd className="font-mono text-ink-2 break-all">{e.request_id || "none"}</dd></div>
                              <div className="flex gap-1.5"><dt>Answer code:</dt><dd className="font-mono text-ink-2">{e.http_status ?? "none"}</dd></div>
                              {e.batch_id && <div className="flex gap-1.5"><dt>Batch:</dt><dd className="font-mono text-ink-2 break-all">{e.batch_id}</dd></div>}
                            </dl>
                            {fetching && (
                              <p className="text-xs text-muted inline-flex items-center gap-2" role="status" aria-live="polite">
                                <Spinner size={12} /> This call is long, so only the start is shown below. Fetching the whole of it…
                              </p>
                            )}
                            {got?.state === "failed" && (
                              <Banner
                                kind="warn"
                                title="Only the start of this call is shown"
                                action={<button type="button" className="btn btn-sm" onClick={() => void fetchFull(e.id)}><RotateCw size={14} aria-hidden="true" /> Try again</button>}
                              >
                                {got.text}
                              </Banner>
                            )}
                            {got?.state === "done" && got.entry.cut_short && (
                              <p className="text-xs text-muted">This call is too long to show in full on this screen, so the end of it has been left off.</p>
                            )}
                            <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
                              <RawBox title="What was sent" text={whole.request_xml} empty="Nothing was recorded for this call." waiting={fetching} />
                              <RawBox title="What came back" text={whole.response_xml} empty="Nothing came back." waiting={fetching} />
                            </div>
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/** One of the two scrollable boxes in an open row, with a button that copies its text (once the whole of it is here). */
function RawBox({ title, text, empty, waiting = false }: { title: string; text: string | null; empty: string; waiting?: boolean }) {
  const [copied, setCopied] = useState<"yes" | "failed" | null>(null);
  const timer = useRef<number | null>(null);
  useEffect(() => () => { if (timer.current !== null) window.clearTimeout(timer.current); }, []);

  async function copy() {
    if (!text) return;
    let ok = false;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch {
      ok = false;
    }
    setCopied(ok ? "yes" : "failed");
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(null), 2500);
  }

  return (
    <div className="min-w-0">
      <div className="relative flex items-center justify-between gap-2 mb-1">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-muted">{title}</h3>
        {text && (
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => void copy()} disabled={waiting} aria-label={`Copy ${title.toLowerCase()}`}>
            {copied === "yes" ? <Check size={14} className="text-ok" aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
            {copied === "yes" ? "Copied" : copied === "failed" ? "Could not copy: select the text instead" : "Copy"}
          </button>
        )}
        {/* said aloud by a screen reader; kept outside the button so the button keeps its name */}
        <span className="sr-only" role="status" aria-live="polite">{copied === "yes" ? "Copied." : copied === "failed" ? "Could not copy. Select the text instead." : ""}</span>
      </div>
      {text ? (
        <pre tabIndex={0} className="font-mono text-xs leading-relaxed text-ink-2 bg-bg-2 border border-line rounded-md p-3 max-h-80 overflow-auto whitespace-pre-wrap break-all">{text}</pre>
      ) : (
        <p className="text-sm text-muted bg-bg-2 border border-line rounded-md p-3">{empty}</p>
      )}
    </div>
  );
}

function LogSkeleton() {
  return (
    <div className="card p-4 space-y-3" role="status" aria-live="polite" aria-busy="true">
      <span className="sr-only">Loading the log…</span>
      {["w-11/12", "w-9/12", "w-full", "w-10/12", "w-8/12", "w-11/12"].map((w, i) => (
        <div key={i} className="flex items-center gap-4" aria-hidden="true">
          <div className="skeleton h-4 w-36 shrink-0" />
          <div className={`skeleton h-4 ${w}`} />
          <div className="skeleton h-4 w-12 shrink-0 hidden sm:block" />
        </div>
      ))}
    </div>
  );
}
