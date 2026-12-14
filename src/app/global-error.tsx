"use client";

/**
 * The last resort: shown when the outermost layout itself fails, so nothing of the app is on the page. It has to
 * bring its own <html> and <body>, and it uses nothing that might be what broke (no providers, no data, no router):
 * a message, a button that loads the page afresh, and a plain link to the inbox.
 */
import { useEffect } from "react";
import "./globals.css";

export default function GlobalError({ error }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    console.error(error);
    try {
      // the look this device last chose (the layout that normally sets it is not on the page)
      if (localStorage.getItem("gt-theme") === "light") document.documentElement.dataset.theme = "light";
    } catch {
      // no storage: the dark look is fine
    }
  }, [error]);

  return (
    <html lang="en-AU" suppressHydrationWarning>
      <head>
        <title>Something went wrong · G&amp;T Bills</title>
      </head>
      {/* the colours are repeated inline so the page is readable even if the stylesheet did not arrive */}
      <body className="min-h-dvh antialiased" style={{ background: "var(--bg, #050506)", color: "var(--text, #f4f4f5)" }}>
        <main className="min-h-dvh flex items-center justify-center p-6" style={{ minHeight: "100dvh", display: "flex", alignItems: "center", justifyContent: "center", padding: 24 }}>
          <div className="card p-6 max-w-md w-full text-center" role="alert" style={{ maxWidth: 448, width: "100%", textAlign: "center" }}>
            <h1 className="text-xl font-bold mb-2">Bills has stopped working</h1>
            <p className="text-sm text-ink-2 mb-1">Something went wrong and the app could not show this page. Everything already saved is still there.</p>
            <p className="text-sm text-muted mb-5">
              Load the page again. If you were part way through sending bills to Reckon, check the inbox before sending anything again. If it keeps happening, let John know.
            </p>
            <div className="flex flex-col sm:flex-row gap-2 justify-center">
              <button type="button" className="btn btn-primary" onClick={() => window.location.reload()}>Load the page again</button>
              {/* a plain link on purpose: the app's own router may be part of what failed, so the inbox is loaded afresh */}
              {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
              <a href="/" className="btn text-[15px] font-normal">Back to the inbox</a>
            </div>
            {error.digest && <p className="text-xs text-muted mt-4">Reference for support: <span className="font-mono">{error.digest}</span></p>}
          </div>
        </main>
      </body>
    </html>
  );
}
