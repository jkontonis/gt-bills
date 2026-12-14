"use client";

import { useState } from "react";
import { Loader2, RotateCw } from "lucide-react";

/**
 * A "Try again" button that loads the page afresh. For full-page messages shown when the page could not be built at
 * all (the database could not be reached). Inside a working page, prefer router.refresh().
 *
 *   <ReloadButton />                       "Try again"
 *   <ReloadButton label="Reload" />
 */
export default function ReloadButton({ label = "Try again", className = "btn btn-primary" }: { label?: string; className?: string }) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      className={className}
      disabled={busy}
      onClick={() => {
        setBusy(true);
        window.location.reload();
      }}
    >
      {busy ? <Loader2 size={15} className="animate-spin" aria-hidden="true" /> : <RotateCw size={15} aria-hidden="true" />}
      {label}
    </button>
  );
}
