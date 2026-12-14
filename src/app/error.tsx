"use client";

/**
 * What shows when a page fails outside the signed-in frame, or when the frame itself fails (the header, the lists
 * from Reckon): a full-page message in the app's look, with a way to try again and a way back to the inbox.
 * Screens inside the frame have their own, which keeps the header: (app)/error.tsx.
 */
import { useEffect, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Loader2, RotateCw } from "lucide-react";
import Logo from "@/components/shell/Logo";

export default function RootError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [tries, setTries] = useState(0);

  useEffect(() => {
    console.error(error);
  }, [error]);

  function tryAgain() {
    setTries((n) => n + 1);
    startTransition(() => {
      router.refresh(); // fetch the page's data again
      reset(); // and draw the page again with it
    });
  }

  return (
    <main className="min-h-dvh flex items-center justify-center p-6">
      <div className="card p-6 max-w-md w-full text-center fade-in" role="alert">
        <div className="mx-auto mb-4 flex items-center justify-center"><Logo size={44} wordmark={false} /></div>
        <h1 className="text-xl font-bold mb-2">Something went wrong</h1>
        <p className="text-sm text-ink-2 mb-1">This page could not be shown. Everything already saved is still there.</p>
        <p className="text-sm text-muted mb-5">
          {tries < 2
            ? "Try again. If you were part way through sending bills to Reckon, check the inbox before sending anything again."
            : "It is still not working. Go back to the inbox, and if it keeps happening let John know what you were doing."}
        </p>
        <div className="flex flex-col sm:flex-row gap-2 justify-center">
          <button type="button" className="btn btn-primary" disabled={pending} onClick={tryAgain}>
            {pending ? <Loader2 size={15} className="animate-spin" aria-hidden="true" /> : <RotateCw size={15} aria-hidden="true" />}
            Try again
          </button>
          {/* a link styled as a button gets smaller, bolder type than a real <button> beside it: match the button */}
          <Link href="/" className="btn text-[15px] font-normal">Back to the inbox</Link>
        </div>
        {error.digest && <p className="text-xs text-muted mt-4">Reference for support: <span className="font-mono">{error.digest}</span></p>}
      </div>
    </main>
  );
}
