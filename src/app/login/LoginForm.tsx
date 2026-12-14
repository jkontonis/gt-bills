"use client";

import { useState } from "react";
import { Loader2, Mail, KeyRound, ArrowLeft } from "lucide-react";
import { landingUrl, signInCallbackUrl } from "@/lib/safeNext";
import { CODE_MAX_DIGITS, codeProblemText, isCodeShaped, sendProblemText } from "@/lib/signInMessages";
import { supabaseBrowser } from "@/lib/supabase/client";

type Step = "email" | "sent";

/**
 * `next` and `urlError` come from the page address, read and checked on the server (page.tsx), so the form is part of
 * the page the server sends rather than appearing only once the browser has loaded the app's scripts. `next` is
 * checked again here (safeNext, through signInCallbackUrl and landingUrl) before it goes anywhere, so this form is safe
 * whoever renders it. `urlError` is one of the screen's own sentences, never text from the address.
 *
 * Only people an admin has put on the staff list have a sign-in (the app makes it when they are added), and the form
 * asks the sign-in service never to make a new one (shouldCreateUser: false). An address that is not on the list is
 * turned away by the sign-in service itself, and the form says so in plain words.
 */
export default function LoginForm({ next, urlError }: { next: string; urlError: string | null }) {

  const [step, setStep] = useState<Step>("email");
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(urlError);

  async function sendLink(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const clean = email.trim().toLowerCase();
      const supabase = supabaseBrowser();
      const { error: otpError } = await supabase.auth.signInWithOtp({
        email: clean,
        options: { emailRedirectTo: signInCallbackUrl(window.location.origin, next), shouldCreateUser: false },
      });
      if (otpError) {
        setError(sendProblemText(otpError));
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
    if (!isCodeShaped(code)) return;
    setBusy(true);
    setError(null);
    try {
      const supabase = supabaseBrowser();
      const { error: vErr } = await supabase.auth.verifyOtp({ email: email.trim().toLowerCase(), token: code, type: "email" });
      if (vErr) {
        setError(codeProblemText(vErr));
        return;
      }
      window.location.assign(landingUrl(window.location.origin, next));
    } catch {
      setError("Something went wrong checking the code. Try again.");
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
            <h2 className="font-semibold">Check your email</h2>
            <p className="text-sm text-muted">We sent a sign-in code to <span className="text-ink">{email}</span>.</p>
          </div>
        </div>
        <p className="text-sm text-ink-2 mb-4">Type the code from the email below. It can take a minute to arrive; check the junk folder too. If the email has a sign-in link instead, open it on this device.</p>
        <form onSubmit={verifyCode} className="space-y-3">
          <div>
            <label className="label" htmlFor="code">Sign-in code</label>
            <div className="relative">
              <KeyRound size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted" />
              <input id="code" inputMode="numeric" autoComplete="one-time-code" pattern={`[0-9]{6,${CODE_MAX_DIGITS}}`} maxLength={CODE_MAX_DIGITS} className="field pl-9 tracking-[.35em] font-mono text-lg" placeholder="••••••" value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, CODE_MAX_DIGITS))} />
            </div>
          </div>
          {error && <p className="text-sm text-danger">{error}</p>}
          <button className="btn btn-primary w-full" disabled={busy || !isCodeShaped(code)}>{busy ? <Loader2 className="animate-spin" size={16} /> : "Sign in"}</button>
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
      <button className="btn btn-primary w-full" disabled={busy || !email}>{busy ? <Loader2 className="animate-spin" size={16} /> : "Email me a sign-in code"}</button>
      <p className="text-xs text-muted text-center">No passwords. Only email addresses on the staff list can sign in.</p>
    </form>
  );
}
