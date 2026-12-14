import type { Metadata } from "next";
import { redirect } from "next/navigation";
import InboxScreen from "@/components/inbox/InboxScreen";
import {
  ATTENTION_DOCUMENT_STATUSES, ATTENTION_LIST_LIMIT, BILL_LIST_LIMIT, SEARCH_MAX_LENGTH, inboxTab, orderBills, toInboxBill,
} from "@/components/inbox/tabs";
import { serverRepo } from "@/lib/repo";
import { currentStaff } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Inbox" };

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/**
 * The inbox, at "/": where invoices arrive and where staff see what needs doing.
 *
 * This page reads the address (?tab= for the open tab, ?q= for the search on In Reckon and Discarded), fetches that
 * tab's bills, the count for every tab, the bills in Reckon that still need checking there, and the files that have
 * not become bills, and hands them to InboxScreen
 * (components/inbox). The screen never fetches the lists itself: after any change it calls router.refresh() and this
 * runs again.
 */
export default async function InboxPage({ searchParams }: { searchParams: Promise<{ tab?: string | string[]; q?: string | string[] }> }) {
  const sp = await searchParams;
  const tab = inboxTab(first(sp.tab));
  const search = tab.searchable ? (first(sp.q) ?? "").trim().slice(0, SEARCH_MAX_LENGTH) : "";

  // The data layer uses the service-role key, which sees everything, so this page checks who is asking for itself.
  // The layout checks too, but a change of tab or search re-runs only the page, not the layout. The fetch starts
  // alongside the check to save a round trip; nothing fetched is used or sent unless the check passes.
  const repo = serverRepo();
  const loading = Promise.all([
    repo.countBillsByStatus(),
    // one more than is shown, to know whether there are more
    repo.listBills({ status: tab.statuses, search: search || undefined, limit: BILL_LIST_LIMIT + 1 }),
    repo.listDocuments({ status: ATTENTION_DOCUMENT_STATUSES, limit: ATTENTION_LIST_LIMIT }),
    // In Reckon, but not as they should be (Reckon's total differs from the bill's, say). They are "posted", so
    // neither the counts by status nor the newest 200 under In Reckon would bring them to anyone's notice.
    repo.listPostedToCheck({ limit: BILL_LIST_LIMIT }),
  ]);
  loading.catch(() => {}); // a failure is reported by the await below, not as an unhandled rejection while the check runs

  const { staff, email } = await currentStaff();
  if (!email) redirect("/login");
  if (!staff || !staff.active) redirect("/not-staff");

  const [counts, found, documents, postedToCheck] = await loading;
  const hasMore = found.length > BILL_LIST_LIMIT;
  // only the fields a list needs go to the browser (a full row carries the AI's whole reading of the document)
  const bills = orderBills(tab.id, (hasMore ? found.slice(0, BILL_LIST_LIMIT) : found).map(toInboxBill));

  const toCheck = { count: postedToCheck.count, bills: postedToCheck.bills.map(toInboxBill) };

  return <InboxScreen tabId={tab.id} bills={bills} hasMore={hasMore} counts={counts} documents={documents} search={search} toCheck={toCheck} />;
}
