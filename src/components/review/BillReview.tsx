"use client";

/**
 * The review screen at /bills/[id]: the original document on the left, the bill on the right, and one strip of
 * actions. Built to be quick: look, confirm, Approve and next.
 *
 * What is where:
 *   useBillEditor      all the state and every call to the server (the single source of truth for edits)
 *   DocumentViewer     the original (PDF pages, a picture, or a panel for an email)
 *   BillForm           kind, supplier (SupplierPicker, AddSupplierDialog), Ref No., dates, PO, memo, printed totals
 *   LinesTable         one line or every line, the lines, and whether they add up
 *   IssuesPanel        Must fix / Please confirm, from the server's checks
 *   ActionsBar         Discard, Save, Approve, Approve and next
 *   StatusNotice       where the bill is up to when it is not simply waiting to be checked; for a send Reckon never
 *                      confirmed it offers "Check with Reckon again" and, to an admin, "Mark as not sent" (NotSentDialog)
 *   BillSummary        the bill read-only (approved, with Reckon, in Reckon, discarded)
 *   ActivityTimeline   what has happened to it
 *
 * The page hands in the bill it loaded on the server (`initial`). When it could not, this fetches the bill from
 * GET /api/bills/[id] instead, behind the same outline the route shows while loading.
 *
 * Keyboard: Ctrl or Cmd with S saves; Ctrl or Cmd with Enter approves and opens the next bill; Enter in a one-line
 * box saves. Leaving with changes that have not been saved asks first.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowLeft, FileQuestion, FileText, RefreshCw, TriangleAlert } from "lucide-react";
import { INBOX_TABS, inboxTabHref } from "@/components/inbox/tabs";
import { useStaff } from "@/components/shell/StaffProvider";
import Banner from "@/components/ui/Banner";
import ConfirmDialog from "@/components/ui/ConfirmDialog";
import EmptyState from "@/components/ui/EmptyState";
import Spinner from "@/components/ui/Spinner";
import StatusPill from "@/components/ui/StatusPill";
import { ApiClientError, api, apiErrorMessage, isAbortError } from "@/lib/api/client";
import type { BillDetail } from "@/lib/api/types";
import { CHECK_IN_RECKON_HINT, needsCheckInReckon } from "@/lib/bills/inReckon";
import type { BillStatus } from "@/lib/types";
import ActionsBar from "./ActionsBar";
import ActivityTimeline from "./ActivityTimeline";
import AddSupplierDialog from "./AddSupplierDialog";
import BillForm from "./BillForm";
import BillSummary from "./BillSummary";
import DiscardDialog from "./DiscardDialog";
import DocumentViewer from "./DocumentViewer";
import { FIELD_ID } from "./focus";
import IssuesPanel from "./IssuesPanel";
import { BILL_PANE, DOCUMENT_PANE, HEADER_STRIP, PANES } from "./layout";
import LinesTable from "./LinesTable";
import ReviewSkeleton from "./ReviewSkeleton";
import StatusNotice from "./StatusNotice";
import { useBillEditor } from "./useBillEditor";

export interface BillReviewProps {
  id: string;
  /** The bill as the server page loaded it, or null when it could not (this screen then fetches it). */
  initial: BillDetail | null;
  /** How many bills are waiting to be checked, this one included; null when not known. */
  toCheck: number | null;
  /** A new number every time the server page is drawn, so the screen notices router.refresh(). */
  stamp: number;
}

/**
 * The inbox tab a bill in this state is listed under, for the way back. A bill that is in Reckon but still needs
 * checking there is listed under Sending and problems until someone marks it as checked.
 */
function inboxHrefFor(status: BillStatus, toCheckInReckon = false): string {
  if (toCheckInReckon) return inboxTabHref("problems");
  return inboxTabHref(INBOX_TABS.find((t) => t.statuses.includes(status))?.id ?? "check");
}

export default function BillReview({ id, initial, toCheck, stamp }: BillReviewProps) {
  const [first, setFirst] = useState<BillDetail | null>(initial);
  const [problem, setProblem] = useState<{ text: string; gone: boolean } | null>(null);
  const [attempt, setAttempt] = useState(0);

  // Each bill opens at its top. Going from one bill straight to the next (Approve and next, Discard) left the window
  // scrolled to where the last one ended, by the action bar at the foot of the form, so the next bill opened halfway
  // down with its supplier and Ref No. out of sight: Next.js leaves the scroll alone when the top of the new page is
  // already on screen, and the short loading outline it shows first always is. (Found by tools/e2e, A3.)
  useEffect(() => { window.scrollTo(0, 0); }, [id]);

  // the server page could not load the bill the first time but has now
  useEffect(() => {
    if (initial) setFirst((have) => have ?? initial);
  }, [initial]);

  const waiting = first === null;
  useEffect(() => {
    if (!waiting) return;
    const controller = new AbortController();
    api<BillDetail>(`/api/bills/${id}`, { signal: controller.signal })
      .then((detail) => {
        if (detail && detail.bill) setFirst((have) => have ?? detail);
        else setProblem({ text: "The server sent back something the app could not read. Try again.", gone: false });
      })
      .catch((e) => {
        if (isAbortError(e)) return;
        setProblem({ text: apiErrorMessage(e), gone: e instanceof ApiClientError && e.status === 404 });
      });
    return () => controller.abort();
  }, [id, waiting, attempt]);

  if (first) return <ReviewScreen first={first} fromServer={initial} stamp={stamp} toCheck={toCheck} />;

  if (problem) {
    return (
      <div className="card fade-in" role="alert">
        <EmptyState
          icon={problem.gone ? FileQuestion : TriangleAlert}
          title={problem.gone ? "This bill could not be found" : "This bill could not be loaded"}
          body={problem.gone ? "It may have been removed, or the link may be wrong." : problem.text}
          action={
            <>
              {!problem.gone && (
                <button type="button" className="btn btn-primary" onClick={() => { setProblem(null); setAttempt((n) => n + 1); }}>
                  <RefreshCw size={15} aria-hidden="true" /> Try again
                </button>
              )}
              <Link href="/" className="btn text-[15px] font-normal">Back to the inbox</Link>
            </>
          }
        />
      </div>
    );
  }
  return <ReviewSkeleton />;
}

// ---------------------------------------------------------------------------------------------------------------------

function ReviewScreen({ first, fromServer, stamp, toCheck }: { first: BillDetail; fromServer: BillDetail | null; stamp: number; toCheck: number | null }) {
  const staff = useStaff();
  const editor = useBillEditor({ first, fromServer, stamp });
  const { detail, draft, canEdit } = editor;
  const bill = detail.bill;

  const [documentOpen, setDocumentOpen] = useState(false);
  /** The name the "add a supplier" dialog opens with; null while it is closed. */
  const [addingSupplier, setAddingSupplier] = useState<string | null>(null);
  const [discarding, setDiscarding] = useState(false);
  const leaving = useLeaveGuard(editor.dirty);

  const supplier = editor.supplierName(editor.supplierId) ?? bill.supplier_name_printed?.trim() ?? null;
  const ref = (canEdit ? draft.ref_number : bill.ref_number ?? "").trim();
  /** Nothing may be typed or pressed: something that replaces the form is running, or the bill changed underneath. */
  const off = editor.locked || editor.stale;

  // the browser tab says which bill this is, which matters when two are open side by side
  useEffect(() => {
    const parts = [supplier, ref ? `Ref No. ${ref}` : null].filter(Boolean);
    if (parts.length > 0) document.title = `${parts.join(", ")} · G&T Bills`;
  }, [supplier, ref]);

  // ----- keyboard --------------------------------------------------------------------------------------------------------
  const { save, approve } = editor;
  const canEditNow = useRef(canEdit);
  useEffect(() => { canEditNow.current = canEdit; });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
      const key = e.key.toLowerCase();
      if (key !== "s" && key !== "enter") return;
      if (key === "s") e.preventDefault(); // never the browser's own "save this page"
      if (document.querySelector('[role="dialog"]')) return; // a question is open: it gets answered first
      if (!canEditNow.current) return;
      e.preventDefault();
      if (key === "s") void save();
      else void approve(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [save, approve]);

  /** Enter in a one-line box saves, as a form would. A box that used the Enter itself (a list that was open) has said so. */
  function onKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (e.key !== "Enter" || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.nativeEvent.isComposing) return;
    const target = e.target as HTMLElement;
    if (target.tagName !== "INPUT") return;
    const type = (target as HTMLInputElement).type;
    if (type === "checkbox" || type === "radio" || type === "button" || type === "submit" || type === "file") return;
    e.preventDefault();
    void save();
  }

  return (
    <div className="fade-in">
      <div className={HEADER_STRIP}>
        <Link href={inboxHrefFor(bill.status, needsCheckInReckon(bill))} className="btn btn-ghost btn-sm -ml-1.5 shrink-0" title="Back to the inbox">
          <ArrowLeft size={15} aria-hidden="true" /> Inbox
        </Link>
        <h1 className="page-title min-w-0 flex-1 basis-[12rem] truncate" title={[supplier, ref ? `Ref No. ${ref}` : null].filter(Boolean).join(", ") || undefined}>
          {supplier ?? "Supplier not chosen"}
          <span className="text-ink-2 font-semibold">{ref ? ` · Ref No. ${ref}` : " · no Ref No."}</span>
        </h1>
        <StatusPill status={bill.status} className="shrink-0" explanation={needsCheckInReckon(bill) ? CHECK_IN_RECKON_HINT : undefined} />
        {bill.status === "needs_review" && toCheck !== null && toCheck > 0 && (
          <span className="tally shrink-0" title="Bills waiting to be checked, this one included"><b>{toCheck}</b> to check</span>
        )}
      </div>

      {editor.stale && (
        <div id={FIELD_ID.stale} tabIndex={-1} className="mb-3 rounded-lg outline-none focus:shadow-[0_0_0_2px_var(--danger)]">
          <Banner
            kind="danger"
            title="Someone else changed this bill"
            action={
              <button type="button" className="btn btn-sm btn-primary" disabled={editor.busy !== null} onClick={() => void editor.reload()}>
                {editor.busy === "reload" ? <Spinner size={14} /> : <RefreshCw size={14} aria-hidden="true" />}
                Reload
              </button>
            }
          >
            It changed while you were working on it, so nothing more is saved from this screen: that would overwrite their work.
            Reload to see the bill as it is now.{editor.dirty ? " Your unsaved changes will be lost, so note down anything you still need first." : ""}
          </Banner>
        </div>
      )}

      <div className="xl:hidden mb-3">
        <button type="button" className="btn btn-sm" aria-expanded={documentOpen} onClick={() => setDocumentOpen((open) => !open)}>
          <FileText size={14} aria-hidden="true" /> {documentOpen ? "Hide document" : "Show document"}
        </button>
      </div>

      <div className={PANES}>
        <div className={`${DOCUMENT_PANE} ${documentOpen ? "block" : "hidden"} xl:block`}>
          <DocumentViewer
            key={detail.document?.id ?? "none"}
            className="h-full"
            document={detail.document}
            url={detail.document_url}
            pageFrom={bill.page_from}
            pageTo={bill.page_to}
            onFreshLink={editor.refresh}
          />
        </div>

        {canEdit ? (
          <div className={BILL_PANE} onKeyDown={onKeyDown}>
            <StatusNotice editor={editor} />
            <fieldset disabled={off} className="min-w-0 space-y-4">
              <legend className="sr-only">The bill</legend>
              <BillForm editor={editor} disabled={off} onAddSupplier={setAddingSupplier} />
              <LinesTable editor={editor} disabled={off} />
              <IssuesPanel editor={editor} />
            </fieldset>
            <ActionsBar editor={editor} onDiscard={() => setDiscarding(true)} />
            <ActivityTimeline key="while-checking" detail={detail} staff={staff} startOpen={false} />
          </div>
        ) : (
          <div className={BILL_PANE}>
            <StatusNotice editor={editor} />
            <BillSummary detail={detail} supplierName={supplier} />
            {bill.status === "approved" && editor.issues.length > 0 && <IssuesPanel editor={editor} readOnly />}
            <ActivityTimeline key="read-only" detail={detail} staff={staff} startOpen />
          </div>
        )}
      </div>

      <ConfirmDialog
        open={editor.question !== null}
        onClose={() => void editor.answerQuestion(false)}
        onConfirm={() => void editor.answerQuestion(true)}
        title={editor.question?.kind === "supplier" ? `Change the supplier to ${editor.question.name}?` : `Rebuild this bill as ${editor.question?.kind === "mode" && editor.question.mode === "lines" ? "every line" : "one line"}?`}
        body={
          editor.question?.kind === "supplier"
            ? "The lines are rebuilt from the document with this supplier's usual coding. That replaces the changes made to the lines by hand. The lines as they are now can be put back afterwards, until you save."
            : "The lines are rebuilt from the document. That replaces the changes made to the lines by hand. The lines as they are now can be put back afterwards, until you save."
        }
        confirmLabel={editor.question?.kind === "supplier" ? "Change supplier" : "Rebuild the lines"}
      />

      <AddSupplierDialog
        open={addingSupplier !== null}
        name={addingSupplier ?? ""}
        abn={bill.supplier_abn_printed}
        onClose={() => setAddingSupplier(null)}
        onAdded={(added) => editor.chooseSupplier(added.list_id, added)}
      />

      <DiscardDialog
        open={discarding}
        onClose={() => setDiscarding(false)}
        onDiscard={editor.discard}
        likelyDuplicate={(detail.duplicates ?? []).length > 0}
        unsaved={editor.dirty}
      />

      <ConfirmDialog
        open={leaving.asking}
        onClose={leaving.stay}
        onConfirm={leaving.leave}
        title="Leave without saving?"
        body="Your changes to this bill have not been saved. If you leave now they are lost."
        confirmLabel="Leave"
        cancelLabel="Stay"
        danger
      />
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------------

/**
 * Asks before unsaved changes are lost. Closing the tab, reloading and typing a new address get the browser's own
 * question; a click on any link inside the app gets ours (`asking`), with `stay` and `leave` as the two answers.
 * The browser's Back button, and the header's "Add invoices" button, are not caught.
 */
function useLeaveGuard(unsaved: boolean): { asking: boolean; stay: () => void; leave: () => void } {
  const router = useRouter();
  const [goingTo, setGoingTo] = useState<string | null>(null);

  useEffect(() => {
    if (!unsaved) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = ""; // older browsers ask only when this is set
    };
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const link = e.target instanceof Element ? e.target.closest<HTMLAnchorElement>("a[href]") : null;
      if (!link || link.target === "_blank" || link.hasAttribute("download")) return;
      let to: URL;
      try {
        to = new URL(link.href, window.location.href);
      } catch {
        return;
      }
      if (to.origin !== window.location.origin) return; // leaving the app altogether: the browser asks
      if (to.pathname === window.location.pathname && to.search === window.location.search) return;
      e.preventDefault();
      e.stopPropagation();
      setGoingTo(`${to.pathname}${to.search}${to.hash}`);
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    document.addEventListener("click", onClick, true);
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      document.removeEventListener("click", onClick, true);
    };
  }, [unsaved]);

  const stay = useCallback(() => setGoingTo(null), []);
  const leave = useCallback(() => {
    const to = goingTo;
    setGoingTo(null);
    if (to) router.push(to);
  }, [goingTo, router]);

  return { asking: goingTo !== null, stay, leave };
}
