import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase/server";

/**
 * Checks whether an email is on the staff list before a sign-in email is sent,
 * so people who are not staff get a plain message and no email goes out.
 */
export async function POST(request: Request) {
  const body = (await request.json().catch(() => null)) as { email?: string } | null;
  const email = (body?.email || "").trim().toLowerCase();
  if (!email || !email.includes("@")) return NextResponse.json({ allowed: false, reason: "Enter an email address." }, { status: 400 });

  const admin = supabaseAdmin();
  const { data, error } = await admin.from("staff").select("id, full_name, active").eq("email", email).maybeSingle();
  if (error) return NextResponse.json({ allowed: false, reason: "Could not check the staff list." }, { status: 500 });
  if (!data || !data.active) return NextResponse.json({ allowed: false, reason: "That email is not on the G&T staff list. Ask John to add you." });
  return NextResponse.json({ allowed: true, name: data.full_name });
}
