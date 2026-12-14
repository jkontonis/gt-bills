import { redirect, unstable_rethrow } from "next/navigation";
import ReloadButton from "@/components/ui/ReloadButton";
import { currentStaff } from "@/lib/supabase/server";

export const metadata = { title: "Not on the staff list" };
// who is signed in is read from the request's cookies, every time
export const dynamic = "force-dynamic";

/**
 * Where a signed-in person lands when their address is not active on the staff list. It checks again for itself, so
 * it only ever says "not on the staff list" when the staff list said so:
 *   on the list after all (added a moment ago, or sent here by mistake)   -> the inbox
 *   signed out                                                            -> the sign-in page
 *   the check could not be made                                           -> says that, with "Try again"
 */
export default async function NotStaffPage() {
  let who: Awaited<ReturnType<typeof currentStaff>> | null;
  try {
    who = await currentStaff();
  } catch (e) {
    unstable_rethrow(e);
    console.error("[gt-bills] The staff list could not be checked.", e instanceof Error ? e.message : e);
    who = null;
  }
  if (who && !who.email) redirect("/login");
  if (who?.staff?.active) redirect("/");

  return (
    <main className="min-h-dvh flex items-center justify-center p-6">
      {who ? (
        <div className="card p-6 max-w-md w-full text-center">
          <h1 className="text-xl font-bold mb-2">Not on the staff list</h1>
          <p className="text-sm text-ink-2 mb-4">
            You are signed in as <span className="text-ink">{who.email}</span>, but that address is not active on the G&amp;T staff list. Ask John to add you, then sign in again.
          </p>
          <form action="/auth/signout" method="post">
            <button className="btn w-full">Sign out</button>
          </form>
        </div>
      ) : (
        <div className="card p-6 max-w-md w-full text-center" role="alert">
          <h1 className="text-xl font-bold mb-2">The staff list could not be checked</h1>
          <p className="text-sm text-ink-2 mb-1">Bills could not reach its database to see who is signed in. This is usually a short interruption.</p>
          <p className="text-sm text-muted mb-5">Wait a minute, then try again. If it keeps happening, let John know.</p>
          <div className="flex flex-col gap-2">
            <ReloadButton />
            <form action="/auth/signout" method="post">
              <button className="btn btn-ghost w-full">Sign out</button>
            </form>
          </div>
        </div>
      )}
    </main>
  );
}
