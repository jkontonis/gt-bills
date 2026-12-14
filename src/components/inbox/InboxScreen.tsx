"use client";

import { useEffect } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { CheckCircle2, SearchX, Trash2 } from "lucide-react";
import { useRefData } from "@/components/shell/RefDataProvider";
import { useStaff } from "@/components/shell/StaffProvider";
import Banner from "@/components/ui/Banner";
import EmptyState from "@/components/ui/EmptyState";
import Tabs from "@/components/ui/Tabs";
import type { BillStatus, DocumentRow } from "@/lib/types";
import AttentionFiles from "./AttentionFiles";
import BillsTable from "./BillsTable";
import DropArea from "./DropArea";
import { count } from "./format";
import ProblemsPanel from "./ProblemsPanel";
import ReckonChecksPanel from "./ReckonChecksPanel";
import SearchBox from "./SearchBox";
import SendPanel from "./SendPanel";
import SendStatus from "./SendStatus";
import { onSendSettled, takeUnseenSendChanges } from "./sendStore";
import { BILL_LIST_LIMIT, DEFAULT_INBOX_TAB, INBOX_TABS, inboxTab, inboxTabCount, inboxTabHref, inboxTabNeedsAttention, type InboxBill, type InboxTabId } from "./tabs";
import UploadList from "./UploadList";
import UploadProvider from "./UploadProvider";
import { onUploadsSettled, takeUnseenUploadChanges } from "./uploadStore";

export interface InboxScreenProps {
  /** The tab the server built `bills` for (from ?tab=). */
  tabId: InboxTabId;
  /** That tab's bills, already in the order to show them. */
  bills: InboxBill[];
  /** True when the tab holds more bills than were sent. */
  hasMore: boolean;
  counts: Record<BillStatus, number>;
  /** Documents that have not become bills (failed, waiting, being read, not an invoice). */
  documents: DocumentRow[];
  /** The search the server applied (In Reckon and Discarded only). */
  search: string;
  /**
   * Bills that are in Reckon but still need a person to check them there (Reckon's total is not the bill's, say):
   * how many there are, and the most recently sent of them. They are counted on "Sending and problems" and listed
   * there, whichever tab `bills` is for.
   */
  toCheck: { count: number; bills: InboxBill[] };
}

/**
 * The inbox: where invoices arrive and where staff see what needs doing. From the top:
 *
 *   SendStatus        the send to Reckon in progress, then its outcome
 *   UploadList        the files added in this browser tab, each with its progress
 *   AttentionFiles    files (from anyone) that did not become bills
 *   a red notice      when a bill is in Reckon but needs checking there (on every tab, until it is marked as checked)
 *   Tabs              To check, Ready to send, Sending and problems, In Reckon, Discarded, each with its count
 *   the open tab      a list of bills; Ready to send adds tick boxes and the send button
 *
 * The page (app/(app)/page.tsx) fetches everything on the server and hands it in. Nothing here fetches the lists
 * itself: after anything changes (a file is read, bills are sent, a file is removed) it calls router.refresh() and
 * the server sends fresh props. Tabs and the search live in the address bar, so they survive that.
 */
export default function InboxScreen({ tabId, bills, hasMore, counts, documents, search, toCheck }: InboxScreenProps) {
  const router = useRouter();
  const staff = useStaff();
  const { refData, isEmpty } = useRefData();
  const tab = inboxTab(tabId);

  // A file finished being read, or a send finished: the lists are out of date. Several finishing together refresh once.
  useEffect(() => {
    let timer: number | undefined;
    const refresh = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => router.refresh(), 250);
    };
    const offUploads = onUploadsSettled(refresh);
    const offSends = onSendSettled(refresh);
    // something finished while the person was on another screen
    const missedUploads = takeUnseenUploadChanges();
    const missedSends = takeUnseenSendChanges();
    if (missedUploads || missedSends) refresh();
    return () => {
      window.clearTimeout(timer);
      offUploads();
      offSends();
    };
  }, [router]);

  const total = Object.values(counts).reduce((sum, n) => sum + (n ?? 0), 0);
  const brandNew = total === 0 && documents.length === 0;
  // The page frame already says so when nothing at all has been copied from Reckon. This covers the one case it does
  // not: accounts and tax codes are there but there is not a single supplier to match a bill to.
  const noSuppliers = !isEmpty && refData.suppliers.length === 0;

  return (
    <UploadProvider>
      <div className="space-y-4 fade-in">
        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
          <h1 className="page-title">Inbox</h1>
          <p className="text-sm text-muted max-sm:hidden">Drop invoices anywhere on this page, or press Add invoices.</p>
        </div>

        {noSuppliers && (
          <Banner
            kind="warn"
            title="No suppliers have been copied from Reckon yet"
            action={staff.role === "admin" ? <Link href="/settings" className="btn btn-sm text-[15px] font-normal">Open Settings</Link> : undefined}
          >
            {staff.role === "admin"
              ? "Invoices can be added and read, but a bill cannot be matched to a supplier or sent until the supplier list is copied in from Reckon."
              : "Invoices can be added and read, but they cannot be matched to a supplier or sent yet. Ask an admin to copy the lists in from Reckon in Settings."}
          </Banner>
        )}

        <SendStatus />
        {toCheck.count > 0 && tab.id !== "problems" && (
          // On every other tab: a bill the app only later found to be wrong in Reckon never passes through SendStatus.
          <Banner
            kind="danger"
            title={`${count(toCheck.count, "bill")} in Reckon ${toCheck.count === 1 ? "needs" : "need"} checking there`}
            action={<Link href={inboxTabHref("problems")} className="btn btn-sm text-[15px] font-normal">See Sending and problems</Link>}
          >
            Reckon created {toCheck.count === 1 ? "it" : "them"}, but not as {toCheck.count === 1 ? "it was" : "they were"} sent: most often Reckon&apos;s total is not the
            total on the supplier&apos;s invoice. {toCheck.count === 1 ? "It stays" : "They stay"} listed under Sending and problems until someone has checked{" "}
            {toCheck.count === 1 ? "it" : "them"} in Reckon and marked {toCheck.count === 1 ? "it" : "them"} as checked.
          </Banner>
        )}
        <UploadList />
        <AttentionFiles documents={documents} />

        <div className="space-y-3">
          <Tabs
            label="Bills"
            defaultTab={DEFAULT_INBOX_TAB}
            drop={["q"]}
            tabs={INBOX_TABS.map((t) => ({
              id: t.id,
              label: t.label,
              count: inboxTabCount(counts, t, toCheck.count),
              attention: inboxTabNeedsAttention(counts, t, toCheck.count),
            }))}
          />

          {tab.id === "check" && (
            bills.length === 0
              ? <DropArea first={brandNew} />
              : <BillsTable bills={bills} tabId="check" caption="Bills to check" />
          )}

          {tab.id === "send" && <SendPanel bills={bills} notSent={counts.post_failed ?? 0} toCheck={counts.needs_review ?? 0} />}

          {tab.id === "problems" && (
            <>
              <ReckonChecksPanel bills={toCheck.bills} count={toCheck.count} />
              {/* with nothing sending and nothing failed, "nothing has gone wrong" is only true when nothing needs checking either */}
              {(bills.length > 0 || toCheck.count === 0) && <ProblemsPanel bills={bills} />}
            </>
          )}

          {(tab.id === "done" || tab.id === "discarded") && (
            <>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                <SearchBox key={tab.id} tabId={tab.id} initial={search} label={tab.id === "done" ? "Search the bills in Reckon" : "Search the discarded bills"} />
                {search && (
                  <p className="text-sm text-ink-2" role="status" aria-live="polite">
                    {bills.length === 0 ? "No matches" : `${hasMore ? "More than " : ""}${count(bills.length, "match", "matches")}`}
                  </p>
                )}
              </div>
              {bills.length > 0 ? (
                <BillsTable bills={bills} tabId={tab.id} caption={tab.id === "done" ? "Bills in Reckon" : "Discarded bills"} />
              ) : (
                <div className="card">
                  {search ? (
                    <EmptyState icon={SearchX} title={`Nothing matches “${search}”`} body="Check the spelling, or try part of the supplier's name or the invoice number." />
                  ) : tab.id === "done" ? (
                    <EmptyState icon={CheckCircle2} title="No bills are in Reckon yet" body="Bills show here once they have been sent to Reckon and Reckon has created them." />
                  ) : (
                    <EmptyState icon={Trash2} title="Nothing has been discarded" body="A bill that is thrown out while it is being checked shows here, and can be brought back." />
                  )}
                </div>
              )}
            </>
          )}

          {hasMore && bills.length > 0 && (
            <p className="text-sm text-muted px-1">
              Showing the newest {BILL_LIST_LIMIT}.{tab.searchable ? " Use the search box to find an older one." : " The rest show as these are dealt with."}
            </p>
          )}
        </div>
      </div>
    </UploadProvider>
  );
}
