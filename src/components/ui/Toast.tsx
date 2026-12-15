"use client";

import { createContext, useCallback, useContext, useRef, useState } from "react";
import { CheckCircle2, AlertTriangle, Info, X } from "lucide-react";

/**
 * Short messages that pop up in the corner for something that has just happened (for something that stays true, use
 * Banner). The (app) layout already provides ToastProvider, so any client component can do:
 *
 *   const { toast } = useToast();
 *   toast({ kind: "ok", text: "3 bills sent to Reckon." });
 *   toast({ kind: "error", text: apiErrorMessage(e) });          // lib/api/client
 *   toast({ kind: "info", text: "2 bills are ready to send.", href: "/?tab=send", hrefLabel: "Show them" });
 *
 * An error stays for 8 seconds, anything else for 4.5; each can be dismissed. `toast` is stable between renders.
 * They appear at the top right, under the header: at the bottom they covered the bill screen's Save and Approve buttons
 * for those seconds, just when the next press was due.
 */
type Toast = { id: number; kind: "ok" | "error" | "info"; text: string; href?: string; hrefLabel?: string };
type Ctx = { toast: (t: Omit<Toast, "id">) => void };

const ToastContext = createContext<Ctx>({ toast: () => {} });

export function useToast() {
  return useContext(ToastContext);
}

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [items, setItems] = useState<Toast[]>([]);
  const seq = useRef(1);
  const toast = useCallback((t: Omit<Toast, "id">) => {
    const id = seq.current++;
    setItems((xs) => [...xs, { ...t, id }]);
    window.setTimeout(() => setItems((xs) => xs.filter((x) => x.id !== id)), t.kind === "error" ? 8000 : 4500);
  }, []);
  return (
    <ToastContext.Provider value={{ toast }}>
      {children}
      <div className="fixed top-[calc(4.25rem+env(safe-area-inset-top))] right-4 z-[80] flex flex-col gap-2 w-[min(92vw,380px)]">
        {items.map((t) => (
          // read out as it appears (an error at once), the way it is seen appearing in the corner
          <div key={t.id} role={t.kind === "error" ? "alert" : "status"} className="card p-3 flex items-start gap-2.5 fade-in">
            {t.kind === "ok" && <CheckCircle2 size={18} className="text-ok shrink-0 mt-0.5" />}
            {t.kind === "error" && <AlertTriangle size={18} className="text-danger shrink-0 mt-0.5" />}
            {t.kind === "info" && <Info size={18} className="text-info shrink-0 mt-0.5" />}
            <div className="text-sm flex-1">
              <div>{t.text}</div>
              {t.href && <a href={t.href} className="text-accent underline underline-offset-2 text-xs">{t.hrefLabel || "Open"}</a>}
            </div>
            <button className="text-muted hover:text-ink" onClick={() => setItems((xs) => xs.filter((x) => x.id !== t.id))} aria-label="Dismiss"><X size={14} /></button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}
