"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Link2, Link2Off, PlugZap, RefreshCw, RotateCw, Play, UsersRound } from "lucide-react";
import Banner from "@/components/ui/Banner";
import ConfirmDialog from "@/components/ui/ConfirmDialog";
import Spinner from "@/components/ui/Spinner";
import { useToast } from "@/components/ui/Toast";
import { api, apiErrorMessage, isAbortError } from "@/lib/api/client";
import type { ReckonStatusResponse, TestConnectionResponse } from "@/lib/api/types";
import CompanyFileStep from "./CompanyFileStep";
import { useCopyLists, useWhilePending } from "./copyLists";
import { allDone, connectStepWords, isPaused, reconnectBy, stepStates, type StepId } from "./reckonSteps";
import { Step, StepStrip } from "./Step";
import { formatDay, formatWhen, formatWhenShort } from "./when";

/** What came back from Reckon's sign-in page, read from the address by the server page. */
export type ConnectResult = { kind: "connected" } | { kind: "error"; text: string };

interface Loaded {
  status: ReckonStatusResponse;
  /** When this answer arrived, in milliseconds: the screen's idea of "now" (pauses, renewal dates). */
  at: number;
}

/**
 * Settings, "Reckon connection": a checklist that always shows where the set-up stands, from GET /api/reckon/status.
 *
 *   1 Keys installed          the hosting settings hold the Reckon keys (nothing to do here but read what is missing)
 *   2 Connect to Reckon       sends the admin to Reckon's sign-in (GET /api/reckon/connect); Disconnect when connected
 *   3 Company file            location, company-file user and password (CompanyFileStep)
 *   4 Test the connection     POST /api/reckon/test, shows the company name Reckon reports
 *   5 Copy lists from Reckon  POST /api/reckon/sync, shows what was copied and when
 *
 * Above the steps: the result of the sign-in just made (`connectResult`), a red strip while sending is paused (with
 * Resume), and the last problem Reckon reported. The status is fetched when the tab opens and again after every
 * action; while Reckon is still working on a copy of the lists it is looked at every 8 seconds.
 */
export default function ReckonConnectionTab({ connectResult, onDismissConnectResult }: {
  connectResult: ConnectResult | null;
  onDismissConnectResult: () => void;
}) {
  const router = useRouter();
  const { toast } = useToast();
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [loadProblem, setLoadProblem] = useState<string | null>(null);
  const [reloading, setReloading] = useState(false);
  const mounted = useRef(true);
  /** Counts the fetches, so an answer that arrives after a newer one was asked for is dropped. */
  const fetchNo = useRef(0);

  const load = useCallback(async (signal?: AbortSignal): Promise<ReckonStatusResponse | null> => {
    const mine = ++fetchNo.current;
    try {
      const status = await api<ReckonStatusResponse>("/api/reckon/status", { signal });
      if (!mounted.current || mine !== fetchNo.current) return status;
      setLoaded({ status, at: Date.now() });
      setLoadProblem(null);
      return status;
    } catch (e) {
      if (isAbortError(e) || !mounted.current || mine !== fetchNo.current) return null;
      setLoadProblem(apiErrorMessage(e, "The Reckon connection details could not be loaded. Try again."));
      return null;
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

  const reload = useCallback(async () => {
    setReloading(true);
    try {
      return await load();
    } finally {
      if (mounted.current) setReloading(false);
    }
  }, [load]);

  const status = loaded?.status ?? null;

  // --- step 2: connect and disconnect ---------------------------------------------------------------------------------
  const [leaving, setLeaving] = useState(false);
  const [askDisconnect, setAskDisconnect] = useState(false);

  // Back from Reckon's sign-in page with the browser's Back button: the page comes out of the browser's memory with
  // the button still spinning. Put it right.
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => { if (e.persisted) setLeaving(false); };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, []);

  function connect() {
    if (leaving) return;
    setLeaving(true);
    // a whole-page visit on purpose: the route answers with a redirect to Reckon's own sign-in, which the router cannot follow
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination
    window.location.assign("/api/reckon/connect");
  }

  async function disconnect() {
    try {
      await api<void>("/api/reckon/disconnect", { method: "POST" });
      setAskDisconnect(false);
      setTest(null);
      toast({ kind: "ok", text: "Disconnected from Reckon. Nothing can be sent until someone connects again." });
      await reload();
      router.refresh();
    } catch (e) {
      toast({ kind: "error", text: apiErrorMessage(e, "Reckon was not disconnected. Try again.") });
    }
  }

  // --- the pause after repeated errors ----------------------------------------------------------------------------------
  const [resuming, setResuming] = useState(false);
  const resumingRef = useRef(false);

  async function resume() {
    if (resumingRef.current) return;
    resumingRef.current = true;
    setResuming(true);
    try {
      await api<void>("/api/reckon/resume", { method: "POST" });
      toast({ kind: "ok", text: "Sending to Reckon has been resumed." });
      await reload();
      router.refresh();
    } catch (e) {
      toast({ kind: "error", text: apiErrorMessage(e, "Sending could not be resumed. Try again.") });
    } finally {
      resumingRef.current = false;
      if (mounted.current) setResuming(false);
    }
  }

  // --- step 4: test -------------------------------------------------------------------------------------------------------
  const [testing, setTesting] = useState(false);
  const [test, setTest] = useState<{ ok: boolean; text: string } | null>(null);
  /** The company-file details were saved in this visit and have not been tested since. */
  const [needsRetest, setNeedsRetest] = useState(false);
  const testingRef = useRef(false);

  async function runTest() {
    if (testingRef.current) return;
    testingRef.current = true;
    setTesting(true);
    setTest(null);
    try {
      const res = await api<TestConnectionResponse>("/api/reckon/test", { method: "POST" });
      if (!mounted.current) return;
      if (res.ok) {
        setNeedsRetest(false);
        setTest({ ok: true, text: res.company_name?.trim() ? `Reckon answered. The company file belongs to ${res.company_name.trim()}.` : res.message?.trim() || "Reckon answered. The connection works." });
      } else {
        setTest({ ok: false, text: res.message?.trim() || "Reckon did not answer the test. Check the company file details and try again." });
      }
    } catch (e) {
      if (mounted.current) setTest({ ok: false, text: apiErrorMessage(e, "The test could not be run. Try again in a minute.") });
    } finally {
      testingRef.current = false;
      if (mounted.current) setTesting(false);
    }
    await reload();
  }

  // --- step 5: copy the lists ---------------------------------------------------------------------------------------------
  const lists = useCopyLists();
  /** Reckon said "still working" to a copy started here, and the status has not caught up yet. */
  const [startedPending, setStartedPending] = useState(false);
  const syncPending = !!status?.sync_in_progress || startedPending;
  const wasPending = useRef(false);

  async function copyLists() {
    const outcome = await lists.copy();
    if (!outcome) return;
    if (outcome.kind === "pending") setStartedPending(true);
    await reload();
  }

  // While Reckon is still working on the copy: have the server collect the answer, then look at the status again.
  useWhilePending(syncPending, async () => {
    const fresh = await load();
    if (fresh && !fresh.sync_in_progress) setStartedPending(false);
  });

  // The copy that was pending has finished: say so once, and fetch the lists for every screen.
  useEffect(() => {
    if (syncPending) {
      wasPending.current = true;
      return;
    }
    if (!wasPending.current) return;
    wasPending.current = false;
    if (status?.last_sync_error?.trim()) {
      toast({ kind: "error", text: status.last_sync_error.trim() });
    } else {
      toast({ kind: "ok", text: "Reckon has finished. The lists have been copied in." });
    }
    router.refresh();
  }, [syncPending, status, toast, router]);

  // ---------------------------------------------------------------------------------------------------------------------------

  if (!status) {
    if (loadProblem) {
      return (
        <Banner
          kind="danger"
          title="The Reckon connection could not be shown"
          action={
            <button type="button" className="btn btn-sm" onClick={() => void reload()} disabled={reloading}>
              {reloading ? <Spinner size={14} /> : <RotateCw size={14} aria-hidden="true" />} Try again
            </button>
          }
        >
          {loadProblem}
        </Banner>
      );
    }
    return <ChecklistSkeleton />;
  }

  const now = loaded?.at ?? 0;
  const nowIso = new Date(now).toISOString();
  const states = stepStates(status, { needsRetest });
  const off = (id: StepId) => states[id] === "waiting";
  const paused = isPaused(status, now);
  const lastError = status.last_error?.trim() || null;
  const renew = reconnectBy(status, now);
  const companyName = status.company_name?.trim() || null;
  const lastSyncError = status.last_sync_error?.trim() || null;

  return (
    <div className="space-y-4">
      {connectResult?.kind === "connected" && (
        <Banner kind="ok" title="Connected to Reckon" onDismiss={onDismissConnectResult}>
          {states.file === "done" ? "The sign-in worked. Test the connection to make sure everything still lines up." : "The sign-in worked. Next, tell the app which company file to use (step 3)."}
        </Banner>
      )}
      {connectResult?.kind === "error" && (
        <Banner kind="danger" title="Reckon was not connected" onDismiss={onDismissConnectResult}>{connectResult.text}</Banner>
      )}

      {loadProblem && (
        <Banner kind="warn" title="This page may be out of date" action={<button type="button" className="btn btn-sm" onClick={() => void reload()} disabled={reloading}>{reloading ? <Spinner size={14} /> : <RotateCw size={14} aria-hidden="true" />} Check again</button>}>
          {loadProblem}
        </Banner>
      )}

      {paused && (
        <Banner
          kind="danger"
          title={`Sending to Reckon is paused until ${formatWhenShort(status.paused_until, nowIso)}`}
          action={
            <button type="button" className="btn btn-sm" onClick={() => void resume()} disabled={resuming} aria-busy={resuming || undefined}>
              {resuming ? <Spinner size={14} /> : <Play size={14} aria-hidden="true" />} Resume sending
            </button>
          }
        >
          Reckon gave errors several times in a row, so the app stopped sending rather than keep trying. Sort out the cause, then resume. It starts again by itself when the pause runs out.
          {lastError && <span className="block mt-1">The last thing Reckon said: {lastError}</span>}
        </Banner>
      )}
      {!paused && lastError && (
        <Banner kind="warn" title="The last problem Reckon reported">{lastError}</Banner>
      )}
      {status.sync_job_missed_at && (
        <Banner kind="warn" title="The automatic morning copy from Reckon did not happen">
          The app copies the lists from Reckon by itself at 6:05 am each weekday, but the copy due at 6:05 am on {formatDay(status.sync_job_missed_at)} never
          reached the app, so the lists may be out of date. Bills can still be sent. Use Copy lists again (step 5) to bring them up to date now, and ask
          whoever set up the app to check its scheduled jobs in Supabase. The setup notes say how.
        </Banner>
      )}
      {allDone(states) && !paused && (
        <Banner kind="ok" title="Reckon is set up">
          Bills go to {companyName ?? "the company file below"}. The lists were last copied {formatWhen(status.last_sync_at)}.
        </Banner>
      )}

      <StepStrip states={states} />

      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_19rem] gap-4 items-start">
        <div className="space-y-3 min-w-0">
          {/* 1 ------------------------------------------------------------------------------------------------------ */}
          <Step
            id="keys"
            state={states.keys}
            summary={status.configured ? "The app has the keys Reckon issued for it." : "The app is missing the keys Reckon issued for it, so it cannot talk to Reckon yet."}
          >
            {!status.configured && (
              <>
                <p className="text-sm text-ink-2">
                  They are added in the app&apos;s hosting settings, not on this page (SETUP.md has the steps). Whoever looks after the app needs to add
                  {status.missing_env.length === 1 ? " this setting" : " these settings"} and deploy again:
                </p>
                {status.missing_env.length > 0 ? (
                  <ul className="space-y-1">
                    {status.missing_env.map((name) => (
                      <li key={name} className="font-mono text-sm rounded-md border border-line bg-bg-2 px-2.5 py-1.5 break-words">{name}</li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-sm text-muted">The server did not say which settings are missing. SETUP.md lists all of them.</p>
                )}
                <div>
                  <button type="button" className="btn btn-sm" onClick={() => void reload()} disabled={reloading}>
                    {reloading ? <Spinner size={14} /> : <RotateCw size={14} aria-hidden="true" />} Check again
                  </button>
                </div>
              </>
            )}
          </Step>

          {/* 2 ------------------------------------------------------------------------------------------------------ */}
          <Step
            id="connect"
            state={states.connect}
            summary={
              status.connected
                ? (status.connected_at ? `Connected since ${formatWhen(status.connected_at)}.` : "Connected.")
                : off("connect") ? "Waiting for the keys (step 1)." : connectStepWords(status).summary
            }
          >
            {!status.connected && (
              <>
                <div className="text-sm text-ink-2 space-y-1.5">
                  <p>Reckon will ask for the Reckon Accounts Hosted login. Then it brings you back here.</p>
                  <p>
                    <span className="font-semibold text-ink">Use the User ID, not the username.</span> The User ID is the number that looks like <span className="font-mono">1234567-1</span>.
                  </p>
                </div>
                <div>
                  <button type="button" className="btn btn-primary" onClick={connect} disabled={off("connect") || leaving} aria-busy={leaving || undefined}>
                    {leaving ? <Spinner size={15} /> : <Link2 size={15} aria-hidden="true" />}
                    {connectStepWords(status).button}
                  </button>
                </div>
              </>
            )}
            {status.connected && (
              <>
                {renew && (
                  <p className={`text-sm ${renew.daysLeft <= 14 ? "text-warn font-semibold" : "text-muted"}`}>
                    {renew.daysLeft < 0
                      ? "Reckon has probably ended this sign-in by now. Connect again."
                      : renew.reason === "year"
                        ? `Reckon asks for a fresh sign-in every 12 months. Connect again before ${formatDay(renew.iso)}.`
                        : `Reckon ends a sign-in that goes 45 days without use. If the app is not used, connect again before ${formatDay(renew.iso)}.`}
                  </p>
                )}
                <div className="flex flex-wrap items-center gap-2">
                  <button type="button" className="btn btn-sm" onClick={connect} disabled={!status.configured || leaving} aria-busy={leaving || undefined} title="Sign in to Reckon again. Use the User ID (the number that looks like 1234567-1), not the username.">
                    {leaving ? <Spinner size={14} /> : <PlugZap size={14} aria-hidden="true" />} Connect again
                  </button>
                  <button type="button" className="btn btn-sm btn-danger" onClick={() => setAskDisconnect(true)} disabled={leaving}>
                    <Link2Off size={14} aria-hidden="true" /> Disconnect
                  </button>
                </div>
              </>
            )}
          </Step>

          {/* 3 ------------------------------------------------------------------------------------------------------ */}
          <Step
            id="file"
            state={states.file}
            summary={
              off("file") ? "Waiting for the connection (step 2)."
                : states.file === "done" ? <>Bills go into <span className="font-mono break-all">{status.file_path}</span>, signed in as {status.file_username}.</>
                : "Tell the app which company file the bills belong in, and the user it signs in to that file with."
            }
          >
            <CompanyFileStep
              status={status}
              disabled={off("file")}
              onSaved={async () => {
                setNeedsRetest(true);
                setTest(null);
                await reload();
              }}
            />
          </Step>

          {/* 4 ------------------------------------------------------------------------------------------------------ */}
          <Step
            id="test"
            state={states.test}
            summary={
              off("test") ? "Waiting for the company file details (step 3)."
                : states.test === "done" ? `Reckon answered for ${companyName}.`
                : needsRetest ? "The company file details changed. Test again to make sure they work."
                : "Ask Reckon for the company's name, to prove the details above work."
            }
          >
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <button type="button" className={`btn ${states.test === "current" ? "btn-primary" : ""}`} onClick={() => void runTest()} disabled={off("test") || testing || syncPending} aria-busy={testing || undefined}>
                {testing ? <Spinner size={15} /> : <PlugZap size={15} aria-hidden="true" />}
                {states.test === "done" ? "Test again" : "Test the connection"}
              </button>
              <span className="text-xs text-muted" role="status" aria-live="polite">
                {testing ? "Asking Reckon. This can take a minute, so leave this page open." : "It can take a minute."}
              </span>
            </div>
            {test && !testing && (
              <Banner kind={test.ok ? "ok" : "danger"} title={test.ok ? "The connection works" : "The test did not pass"} onDismiss={() => setTest(null)}>{test.text}</Banner>
            )}
          </Step>

          {/* 5 ------------------------------------------------------------------------------------------------------ */}
          <Step
            id="lists"
            state={states.lists}
            summary={
              status.last_sync_at ? `Last copied ${formatWhen(status.last_sync_at)}.`
                : off("lists") ? "Waiting for the steps above."
                : "Copy the suppliers, accounts, tax codes, items and classes from Reckon so bills can be coded."
            }
          >
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <button type="button" className={`btn ${states.lists === "current" ? "btn-primary" : ""}`} onClick={() => void copyLists()} disabled={off("lists") || lists.busy || syncPending || testing} aria-busy={lists.busy || undefined}>
                {lists.busy ? <Spinner size={15} /> : <RefreshCw size={15} aria-hidden="true" />}
                {status.last_sync_at ? "Copy lists again" : "Copy lists from Reckon"}
              </button>
              <span className="text-xs text-muted" role="status" aria-live="polite">
                {lists.busy ? "Copying from Reckon. This can take a minute or two, so leave this page open." : "Do this again whenever suppliers or accounts are added or changed in Reckon."}
              </span>
            </div>
            {status.connected && (
              <p className="text-xs text-muted">
                The app also copies the lists by itself at 6:05 am each weekday.{" "}
                {status.last_sync_job_at ? `The last automatic copy started ${formatWhen(status.last_sync_job_at)}.` : "It has not done one yet."}
              </p>
            )}
            {syncPending && !lists.busy && (
              <Banner kind="info" title="Reckon is still working">
                <span className="inline-flex items-center gap-2"><Spinner size={14} /> This page will update when the lists have been copied. You can leave it and come back.</span>
              </Banner>
            )}
            {!syncPending && lists.last?.kind === "done" && (
              <Banner kind="ok" title="Lists copied" onDismiss={lists.clear}>{lists.last.text}</Banner>
            )}
            {!syncPending && lists.last?.kind === "failed" && (
              <Banner kind="danger" title="The lists were not copied" onDismiss={lists.clear}>{lists.last.text}</Banner>
            )}
            {!syncPending && !lists.busy && lists.last?.kind !== "failed" && lists.last?.kind !== "done" && lastSyncError && (
              <Banner kind="warn" title="The last copy did not finish">{lastSyncError}</Banner>
            )}
          </Step>
        </div>

        <aside className="card p-4 space-y-2.5" aria-labelledby="before-sending-title">
          <div className="flex items-center gap-2">
            <UsersRound size={17} className="text-warn shrink-0" aria-hidden="true" />
            <h2 id="before-sending-title" className="font-semibold text-sm">Before sending bills</h2>
          </div>
          <p className="text-sm text-ink-2">
            The company file must be in <span className="font-semibold text-ink">multi-user mode</span>. In Reckon: File, then Switch to Multi-user Mode.
          </p>
          <p className="text-sm text-muted">
            While someone has the file open in single-user mode, Reckon turns away everything this app sends. The bills stay here, marked Not sent, and can be sent again once the file is back in multi-user mode.
          </p>
        </aside>
      </div>

      <ConfirmDialog
        open={askDisconnect}
        onClose={() => setAskDisconnect(false)}
        onConfirm={disconnect}
        title="Disconnect from Reckon?"
        body="The app forgets its Reckon sign-in and the company-file password. Nothing can be sent to Reckon, and no lists can be copied, until an admin connects again and enters the password again. Bills already in the app are not touched."
        confirmLabel="Disconnect"
        danger
      />
    </div>
  );
}

function ChecklistSkeleton() {
  return (
    <div className="space-y-4" role="status" aria-live="polite" aria-busy="true">
      <span className="sr-only">Loading the Reckon connection…</span>
      <div className="skeleton h-9 w-full max-w-2xl" />
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_19rem] gap-4 items-start" aria-hidden="true">
        <div className="space-y-3">
          {["h-16", "h-28", "h-72", "h-24", "h-24"].map((h, i) => (
            <div key={i} className="card p-4 sm:p-5">
              <div className="flex items-start gap-3">
                <div className="skeleton h-7 w-7 rounded-full shrink-0" />
                <div className="flex-1 space-y-2">
                  <div className="skeleton h-5 w-48" />
                  <div className={`skeleton ${h} w-full`} />
                </div>
              </div>
            </div>
          ))}
        </div>
        <div className="card p-4 space-y-2"><div className="skeleton h-5 w-40" /><div className="skeleton h-16 w-full" /></div>
      </div>
    </div>
  );
}
