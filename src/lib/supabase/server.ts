import { createServerClient } from "@supabase/ssr";
import { createClient } from "@supabase/supabase-js";
import { cookies } from "next/headers";
import { publishableKey, secretKey, supabaseUrl } from "./keys";
import { whoIsThis, type Who } from "./who";

/** Session-bound client for server components and route handlers (respects RLS). */
export async function supabaseServer() {
  const cookieStore = await cookies();
  return createServerClient(
    supabaseUrl(),
    publishableKey(),
    {
      cookies: {
        getAll() {
          return cookieStore.getAll();
        },
        setAll(cookiesToSet) {
          try {
            cookiesToSet.forEach(({ name, value, options }) => cookieStore.set(name, value, options));
          } catch {
            // Called from a Server Component: the proxy (src/proxy.ts) refreshes sessions instead.
          }
        },
      },
    },
  );
}

/**
 * Client with the secret key: bypasses RLS. Server only. Use sparingly (the staff list and its sign-ins, document reading).
 * (A secret key is refused by Supabase when the request looks like it came from a browser; this one never does.)
 */
export function supabaseAdmin() {
  return createClient(supabaseUrl(), secretKey(), {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

/**
 * The signed-in user's staff record: `{ staff: null, email: null }` when signed out, `{ staff: null, email }` when
 * signed in but not on the staff list. Throws StaffCheckFailed (lib/supabase/who) when the sign-in service or the
 * database could not answer: that is "could not check", and must never be treated as "not on the staff list".
 */
export async function currentStaff(): Promise<Who> {
  const supabase = await supabaseServer();
  return whoIsThis({
    async getUser() {
      const { data, error } = await supabase.auth.getUser();
      return { user: data?.user ?? null, error };
    },
    async findStaff(userId) {
      const { data, error } = await supabase.from("staff").select("*").eq("user_id", userId).maybeSingle();
      return { data, error };
    },
  });
}
