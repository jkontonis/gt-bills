import { createServerClient } from "@supabase/ssr";
import { createClient } from "@supabase/supabase-js";
import { cookies } from "next/headers";
import type { Staff } from "@/lib/types";

/** Session-bound client for server components and route handlers (respects RLS). */
export async function supabaseServer() {
  const cookieStore = await cookies();
  return createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return cookieStore.getAll();
        },
        setAll(cookiesToSet) {
          try {
            cookiesToSet.forEach(({ name, value, options }) => cookieStore.set(name, value, options));
          } catch {
            // Called from a Server Component: the middleware refreshes sessions instead.
          }
        },
      },
    },
  );
}

/** Service-role client: bypasses RLS. Server only. Use sparingly (allow-list check, document reading). */
export function supabaseAdmin() {
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

/** The signed-in user's staff record, or null when signed out / not on the staff list. */
export async function currentStaff(): Promise<{ staff: Staff | null; email: string | null }> {
  const supabase = await supabaseServer();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { staff: null, email: null };
  const { data } = await supabase.from("staff").select("*").eq("user_id", user.id).maybeSingle();
  return { staff: (data as Staff | null) ?? null, email: user.email ?? null };
}
