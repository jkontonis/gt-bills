import { NextResponse } from "next/server";
import { safeNext } from "@/lib/safeNext";
import { linkProblem, type SignInProblem } from "@/lib/signInMessages";
import { supabaseServer } from "@/lib/supabase/server";

/** The link types the sign-in email can carry as a token hash. */
const TOKEN_TYPES = new Set(["email", "magiclink", "signup"]);

/**
 * Where the link in the sign-in email lands: swaps its one-time code for a session cookie, then opens the page the
 * person was trying to reach (`next`, checked by safeNext, so it is always a page on this site).
 *
 * When the link does not work, the sign-in screen is opened with a short code (`/login?error=link_expired`), never
 * with the sign-in service's own words: the screen shows only its own sentences (lib/signInMessages). It keeps the
 * checked `next`, so signing in with the code from the same email still lands on that page.
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const { searchParams, origin } = url;
  const code = searchParams.get("code");
  const tokenHash = searchParams.get("token_hash");
  const type = searchParams.get("type");
  // checked here whatever the sign-in screen did: anyone can ask the sign-in service for an email whose link
  // comes back to this address with a `next` of their choosing
  const next = safeNext(searchParams.get("next"));

  const home = (path: string) => NextResponse.redirect(new URL(path, origin));
  const problem = (why: SignInProblem) => home(`/login?${new URLSearchParams(next === "/" ? { error: why } : { error: why, next })}`);

  // the sign-in service refused the link itself (run out, already used) and says so on the address
  if (!code && !tokenHash && (searchParams.get("error") || searchParams.get("error_code"))) {
    return problem(linkProblem({ code: searchParams.get("error_code") ?? undefined }));
  }

  if (code) {
    const supabase = await supabaseServer();
    const { error } = await supabase.auth.exchangeCodeForSession(code);
    return error ? problem(linkProblem(error)) : home(next);
  }
  if (tokenHash && type && TOKEN_TYPES.has(type)) {
    const supabase = await supabaseServer();
    const { error } = await supabase.auth.verifyOtp({ token_hash: tokenHash, type: type as "email" | "magiclink" | "signup" });
    return error ? problem(linkProblem(error)) : home(next);
  }
  return problem("link_incomplete");
}
