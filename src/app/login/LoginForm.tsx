"use client";

import { useState } from "react";
import { Loader2, Mail, KeyRound, ArrowLeft } from "lucide-react";
import { supabaseBrowser } from "@/lib/supabase/client";

type Step = "email" | "sent";

/**
 * `next` and `urlError` come from the page address, read on the server (page.tsx), so the form is part of the page
 * the server sends rather than appearing only once the browser has loaded the app's scripts.
 */
export default function LoginForm({ next, urlError }: { next: string; urlError: string | null }) {

  const [step, setStep] = useState<Step>("email");
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(urlError);
  const [name, setName] = useState<string | null>(null);

  async function sendLink(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const clean = email.trim().toLowerCase();
      const check = await fetch("/api/allowlist", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: clean }) });
      const result = (await check.json()) as { allowed: boolean; reason?: string; name?: string };
      if (!result.allowed) {
        setError(result.reason || "That email is not on the staff list.");
        return;
      }
      setName(result.name ?? null);
      const supabase = supabaseBrowser();
      const redirectTo = `${window.location.origin}/auth/callback?next=${encodeURIComponent(next)}`;
      const { error: otpError } = await supabase.auth.signInWithOtp({
        email: clean,
        options: { emailRedirectTo: redirectTo, shouldCreateUser: true },
      });
      if (otpError) {
        setError(otpError.message);
        return;
      }
      setStep("sent");
    } catch {
      setError("Something went wrong sending the email. Try again.");
    } finally {
      setBusy(false);
    }
  }

  async function verifyCode(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const supabase = supabaseBrowser();
      const { error: vErr } = await supabase.auth.verifyOtp({ email: email.trim().toLowerCase(), token: code.trim(), type: "email" });
      if (vErr) {
        setError(vErr.message.includes("expired") ? "That code has expired. Request a new one." : "That code did not match. Check the email and try again.");
        return;
      }
      window.location.href = next;
    } finally {
      setBusy(false);
    }
  }

  if (step === "sent") {
    return (
      <div className="card p-6 fade-in">
        <div className="flex items-center gap-3 mb-3">
          <div className="h-10 w-10 rounded-xl bg-accent/15 border border-accent/40 flex items-center justify-center"><Mail className="text-accent" size={18} /></div>
          <div>
            <h2 className="font-semibold">Check your email{name ? `, ${name.split(" ")[0]}` : ""}</h2>
            <p className="text-sm text-muted">We sent a sign-in email to <span className="text-ink">{email}</span>.</p>
          </div>
        </div>
        <p className="text-sm text-ink-2 mb-4">Open it on this device and tap the link, or type the 6-digit code from the email below.</p>
        <form onSubmit={verifyCode} className="space-y-3">
          <div>
            <label className="label" htmlFor="code">6-digit code</label>
            <div className="relative">
              <KeyRound size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted" />
              <input id="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} className="field pl-9 tracking-[.35em] font-mono text-lg" placeholder="••••••" value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} />
            </div>
          </div>
          {error && <p className="text-sm text-danger">{error}</p>}
          <button className="btn btn-primary w-full" disabled={busy || code.length !== 6}>{busy ? <Loader2 className="animate-spin" size={16} /> : "Sign in"}</button>
        </form>
        <button className="btn btn-ghost btn-sm mt-4" onClick={() => { setStep("email"); setError(null); setCode(""); }}><ArrowLeft size={14} /> Use a different email</button>
      </div>
    );
  }

  return (
    <form onSubmit={sendLink} className="card p-6 space-y-4 fade-in">
      <div>
        <label className="label" htmlFor="email">Work email</label>
        <div className="relative">
          <Mail size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted" />
          <input id="email" type="email" autoComplete="email" required className="field pl-9" placeholder="you@gtchickens.com" value={email} onChange={(e) => setEmail(e.target.value)} />
        </div>
      </div>
      {error && <p className="text-sm text-danger">{error}</p>}
      <button className="btn btn-primary w-full" disabled={busy || !email}>{busy ? <Loader2 className="animate-spin" size={16} /> : "Email me a sign-in link"}</button>
      <p className="text-xs text-muted text-center">No passwords. Only email addresses on the staff list can sign in.</p>
    </form>
  );
}
