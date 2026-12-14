"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import Tabs from "@/components/ui/Tabs";
import type { StaffList } from "@/lib/staff/types";
import type { AppSettings } from "@/lib/types";
import BillSettingsTab from "./BillSettingsTab";
import ReckonConnectionTab, { type ConnectResult } from "./ReckonConnectionTab";
import ReckonLogTab from "./ReckonLogTab";
import StaffTab from "./StaffTab";
import { DEFAULT_SETTINGS_TAB, SETTINGS_TABS, type SettingsTabId } from "./tabs";

export interface SettingsScreenProps {
  /** The tab the server page built the data for (from ?tab=). */
  tab: SettingsTabId;
  /** The app settings, read fresh by the page. Only sent for the Bills tab. */
  settings: AppSettings | null;
  /** The staff list with each person's sign-in. Only sent for the Staff tab. */
  staff: StaffList | null;
  /** What Reckon's sign-in page sent the admin back with (?reckon=connected or ?reckon_error=...), if anything. */
  connectResult: ConnectResult | null;
}

/**
 * Settings (admins only; the page sends everyone else to the inbox). Four tabs kept in the address bar:
 *
 *   Reckon connection   ReckonConnectionTab   fetches GET /api/reckon/status itself
 *   Bills               BillSettingsTab       the page hands in the settings
 *   Staff               StaffTab              the page hands in the list
 *   Reckon log          ReckonLogTab          fetches GET /api/reckon/log itself
 *
 * The result of a Reckon sign-in arrives in the address. It is shown once, above the checklist, and taken out of the
 * address straight away so that refreshing the page (or a bookmark) does not show it again.
 */
export default function SettingsScreen({ tab, settings, staff, connectResult }: SettingsScreenProps) {
  const router = useRouter();
  const [shownResult, setShownResult] = useState<ConnectResult | null>(connectResult);

  useEffect(() => {
    if (!connectResult) return;
    const q = new URLSearchParams(window.location.search);
    q.delete("reckon");
    q.delete("reckon_error");
    const rest = q.toString();
    router.replace(rest ? `/settings?${rest}` : "/settings", { scroll: false });
  }, [connectResult, router]);

  return (
    <div className="space-y-4 fade-in">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <h1 className="page-title">Settings</h1>
        <p className="text-sm text-muted max-sm:hidden">The Reckon connection, how bills are sent, and who can sign in.</p>
      </div>

      <Tabs label="Settings" defaultTab={DEFAULT_SETTINGS_TAB} tabs={SETTINGS_TABS.map((t) => ({ id: t.id, label: t.label }))} />

      {tab === "reckon" && <ReckonConnectionTab connectResult={shownResult} onDismissConnectResult={() => setShownResult(null)} />}
      {tab === "bills" && settings && <BillSettingsTab settings={settings} />}
      {tab === "staff" && staff && <StaffTab list={staff} />}
      {tab === "log" && <ReckonLogTab />}
    </div>
  );
}
