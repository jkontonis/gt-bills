import Link from "next/link";
import Logo from "@/components/shell/Logo";

export const metadata = { title: "Page not found" };

/**
 * An address the app has no page for: a mistyped link, or a bill or supplier that is no longer there. Says so plainly
 * and offers the way back. (Someone who is not signed in never gets this far: they are sent to sign in first.)
 */
export default function NotFound() {
  return (
    <main className="min-h-dvh flex items-center justify-center p-6">
      <div className="card p-6 max-w-md w-full text-center fade-in">
        <div className="mx-auto mb-4 flex items-center justify-center"><Logo size={44} wordmark={false} /></div>
        <h1 className="text-xl font-bold mb-2">That page could not be found</h1>
        <p className="text-sm text-ink-2 mb-1">There is nothing at this address. The link may be mistyped, or what it pointed to may have been removed.</p>
        <p className="text-sm text-muted mb-5">Nothing has been lost: every bill is still in the inbox.</p>
        <div className="flex flex-col sm:flex-row gap-2 justify-center">
          <Link href="/" className="btn btn-primary">Back to the inbox</Link>
        </div>
      </div>
    </main>
  );
}
