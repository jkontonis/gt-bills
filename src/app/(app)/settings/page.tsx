import type { Metadata } from "next";
import { redirect } from "next/navigation";
import type { ConnectResult } from "@/components/settings/ReckonConnectionTab";
import SettingsScreen from "@/components/settings/SettingsScreen";
import { settingsTab } from "@/components/settings/tabs";
import { connectNoticeText } from "@/app/api/reckon/connectNotices";
import { serverRepo } from "@/lib/repo";
import { listStaff } from "@/lib/staff/service";
import { supabaseStaffDeps } from "@/lib/staff/supabase";
import type { StaffList } from "@/lib/staff/types";
import { currentStaff } from "@/lib/supabase/server";
import type { AppSettings } from "@/lib/types";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Settings" };

type Param = string | string[] | undefined;
const first = (v: Param) => (Array.isArray(v) ? v[0] : v);

/**
 * Settings, at "/settings": admins only. Anyone else who is signed in is sent to the inbox.
 *
 * The address holds the open tab (?tab=reckon | bills | staff | log; Reckon connection when there is none) and, right
 * after a sign-in at Reckon, its result (?reckon=connected or ?reckon_error=<code>). The code is looked up in the
 * page's own sentences (app/api/reckon/connectNotices): text in the address is never shown. This page checks who is asking,
 * fetches what the open tab needs and hands it to SettingsScreen (components/settings):
 *
 *   Bills   the app settings, read fresh (the copy every screen shares was loaded when the page frame was)
 *   Staff   the staff list with each person's sign-in (lib/staff/service: read with the secret key, which only the
 *           server holds, because who has signed in is known only to Supabase Auth's admin side)
 *
 * The Reckon connection and Reckon log tabs fetch their own data from /api/reckon/status and /api/reckon/log.
 */
export default async function SettingsPage({ searchParams }: { searchParams: Promise<{ tab?: Param; reckon?: Param; reckon_error?: Param }> }) {
  const sp = await searchParams;

  // The layout checks who is signed in too, but a change of tab runs only this page again.
  const { staff, email } = await currentStaff();
  if (!email) redirect("/login");
  if (!staff || !staff.active) redirect("/not-staff");
  if (staff.role !== "admin") redirect("/");

  const tab = settingsTab(first(sp.tab));

  let settings: AppSettings | null = null;
  let people: StaffList | null = null;
  if (tab === "bills") {
    settings = await serverRepo().getSettings();
  } else if (tab === "staff") {
    people = await listStaff(supabaseStaffDeps());
  }

  const failed = first(sp.reckon_error);
  const connectResult: ConnectResult | null =
    failed !== undefined ? { kind: "error", text: connectNoticeText(failed) }
    : first(sp.reckon) === "connected" ? { kind: "connected" }
    : null;

  return <SettingsScreen tab={tab} settings={settings} staff={people} connectResult={connectResult} />;
}
