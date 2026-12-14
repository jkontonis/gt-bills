"use client";

/**
 * What shows inside the page frame when a screen fails to load or crashes: the header stays, the screen is replaced
 * by a plain message and two ways forward. A screen can add its own error.tsx beside its page.tsx for a more
 * specific message; this one covers every screen that does not.
 */
import { useEffect, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AlertTriangle, Loader2, RotateCw } from "lucide-react";

export default function AppError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [tries, setTries] = useState(0);

  useEffect(() => {
    console.error(error);
  }, [error]);

  function tryAgain() {
    setTries((n) => n + 1);
    startTransition(() => {
      router.refresh(); // fetch the screen's data again
      reset(); // and draw the screen again with it
    });
  }

  return (
    <div className="flex items-center justify-center min-h-[55dvh] p-2 fade-in">
      <div className="card p-6 max-w-md w-full text-center" role="alert">
        <AlertTriangle size={30} className="mx-auto mb-3 text-warn" aria-hidden="true" />
        <h1 className="text-lg font-bold mb-2">This screen could not be shown</h1>
        <p className="text-sm text-ink-2 mb-1">Something went wrong while loading it. Everything already saved is still there.</p>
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
    </div>
  );
}
