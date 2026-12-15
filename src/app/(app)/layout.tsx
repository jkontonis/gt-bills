/**
 * The frame around every signed-in screen: who is signed in, the lists copied from Reckon, the app settings, the
 * header, toasts, and the watcher that keeps the screen up to date while anything is with Reckon or being read. Two
 * pieces make sure a tab pressed, a search or a refresh always ends with the new screen drawn: ScreenBoundary (a
 * boundary of its own for each screen) and TransitionWaker (see each for the React problem they get round).
 *
 * Screens under (app) get all of this for free:
 *   useStaff()        components/shell/StaffProvider      the signed-in staff member
 *   useToast()        components/ui/Toast                 toast({ kind: "ok" | "error" | "info", text })
 *   useRefData()      components/shell/RefDataProvider    suppliers, accounts, tax codes, items, classes, settings
 * and they render inside <main>, which already has the page width and paddings (including room for the phone tab
 * bar), so a page starts straight away with its own content.
 */
import { redirect, unstable_rethrow } from "next/navigation";
import InFlightWatcher from "@/components/shell/InFlightWatcher";
import Logo from "@/components/shell/Logo";
import Nav from "@/components/shell/Nav";
import { refDataIsEmpty } from "@/components/shell/emptyNotice";
import { RefDataEmptyNotice, RefDataProvider } from "@/components/shell/RefDataProvider";
import ScreenBoundary from "@/components/shell/ScreenBoundary";
import { StaffProvider } from "@/components/shell/StaffProvider";
import TransitionWaker from "@/components/shell/TransitionWaker";
import ReloadButton from "@/components/ui/ReloadButton";
import { ToastProvider } from "@/components/ui/Toast";
import { serverRepo } from "@/lib/repo";
import { DOCUMENT_IN_FLIGHT_STATUSES, IN_FLIGHT_STATUSES } from "@/lib/status";
import { currentStaff } from "@/lib/supabase/server";
import type { AppSettings, RefData } from "@/lib/types";

interface ShellData {
  refData: RefData;
  settings: AppSettings;
  toCheck: number;
  inFlight: number;
  /** Only looked up while the lists are empty (a new installation): null otherwise, or when it could not be found out. */
  reckonConnected: boolean | null;
}

async function loadShellData(): Promise<ShellData | null> {
  try {
    const repo = serverRepo();
    const [refData, settings, counts, busyDocuments] = await Promise.all([
      // inactive entries too: an older bill may point at a supplier or account that has since been switched off
      repo.getRefData({ includeInactive: true }),
      repo.getSettings(),
      repo.countBillsByStatus(),
      repo.listDocuments({ status: DOCUMENT_IN_FLIGHT_STATUSES }),
    ]);
    const inFlightBills = IN_FLIGHT_STATUSES.reduce((sum, status) => sum + (counts[status] ?? 0), 0);
    // the strip shown while the lists are empty says whether Reckon is connected at all; a failed look is not a failed page
    const reckonConnected = refDataIsEmpty(refData)
      ? await repo.getConnection().then((c) => c.refresh_token_enc !== null, () => null)
      : null;
    return { refData, settings, toCheck: counts.needs_review ?? 0, inFlight: inFlightBills + busyDocuments.length, reckonConnected };
  } catch (e) {
    unstable_rethrow(e); // Next's own signals (a redirect, "this page is dynamic") must pass straight through
    console.error("[gt-bills] The app could not load its data for the page frame.", e);
    return null;
  }
}

async function whoIsSignedIn(): Promise<Awaited<ReturnType<typeof currentStaff>> | null> {
  try {
    return await currentStaff();
  } catch (e) {
    unstable_rethrow(e);
    console.error("[gt-bills] The app could not check who is signed in.", e);
    return null;
  }
}

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const who = await whoIsSignedIn();
  if (!who) return <DatabaseUnreachable />;
  const { staff, email } = who;
  if (!email) redirect("/login");
  if (!staff || !staff.active) redirect("/not-staff");

  const data = await loadShellData();
  if (!data) return <DatabaseUnreachable />;

  return (
    <StaffProvider staff={staff}>
      <ToastProvider>
        <RefDataProvider refData={data.refData} settings={data.settings}>
          <Nav toCheck={data.toCheck} />
          <InFlightWatcher initialInFlight={data.inFlight} />
          <TransitionWaker />
          <main className="mx-auto max-w-[1600px] px-3 sm:px-5 py-4 pb-[calc(4.2rem+env(safe-area-inset-bottom))] sm:pb-4">
            <RefDataEmptyNotice reckonConnected={data.reckonConnected} />
            <ScreenBoundary>{children}</ScreenBoundary>
          </main>
        </RefDataProvider>
      </ToastProvider>
    </StaffProvider>
  );
}

/** Shown instead of the app when its database cannot be reached: say so plainly, and offer the way forward. */
function DatabaseUnreachable() {
  return (
    <main className="min-h-dvh flex items-center justify-center p-6">
      <div className="card p-6 max-w-md w-full text-center fade-in" role="alert">
        <div className="mx-auto mb-4 flex items-center justify-center"><Logo size={44} wordmark={false} /></div>
        <h1 className="text-xl font-bold mb-2">Bills cannot reach its database</h1>
        <p className="text-sm text-ink-2 mb-1">
          This is usually a short interruption. Everything already saved is still there.
        </p>
        <p className="text-sm text-muted mb-5">
          Wait a minute, then try again. If it keeps happening, let John know.
        </p>
        <div className="flex flex-col gap-2">
          <ReloadButton />
          <form action="/auth/signout" method="post">
            <button className="btn btn-ghost w-full">Sign out</button>
          </form>
        </div>
      </div>
    </main>
  );
}
