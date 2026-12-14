"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { Building2, Inbox, LogOut, Plus, Settings, type LucideIcon } from "lucide-react";
import { PICK_FILES_EVENT, markPendingPick } from "@/lib/upload";
import Logo from "./Logo";
import ThemeToggle from "./ThemeToggle";
import { useStaff } from "./StaffProvider";

/**
 * The header on every signed-in screen, and the tab bar along the bottom on a phone. Mounted once by the (app)
 * layout: screens do not render it.
 *
 * - Links: Inbox (/), Suppliers (/suppliers) and, for admins, Settings (/settings). Suppliers and Settings are lit on
 *   their own screens and anything under them; Inbox is lit everywhere else (the inbox itself, a bill being checked),
 *   whatever address that screen has.
 * - `toCheck` is the number of bills waiting to be checked; above zero it shows as a red badge on Inbox.
 * - "Add invoices" asks the inbox for its file picker by firing the window event PICK_FILES_EVENT
 *   ("gt-bills:pick-files", from lib/upload). The inbox listens for it and opens its own <input type="file">.
 *   Pressed on any other screen, the header goes to the inbox first and leaves word that the picker was asked for.
 *   The inbox handles both cases with one line in its uploader:
 *     useEffect(() => onPickFilesRequested(() => inputRef.current?.click()), []);      // from lib/upload
 */
export default function Nav({ toCheck = 0 }: { toCheck?: number }) {
  const pathname = usePathname();
  const router = useRouter();
  const staff = useStaff();
  const admin = staff.role === "admin";

  const links: { href: string; label: string; icon: LucideIcon; badge?: number }[] = [
    { href: "/", label: "Inbox", icon: Inbox, badge: toCheck },
    { href: "/suppliers", label: "Suppliers", icon: Building2 },
    ...(admin ? [{ href: "/settings", label: "Settings", icon: Settings }] : []),
  ];
  const under = (base: string) => pathname === base || pathname.startsWith(`${base}/`);
  const isActive = (l: { href: string }) => (l.href === "/" ? !under("/suppliers") && !under("/settings") : under(l.href));
  const badgeText = (n: number | undefined) => (n && n > 0 ? (n > 99 ? "99+" : String(n)) : null);
  const spoken = (l: { label: string; badge?: number }) => (l.badge && l.badge > 0 ? `${l.label}, ${l.badge} to check` : l.label);

  function addInvoices() {
    if (pathname === "/") {
      window.dispatchEvent(new Event(PICK_FILES_EVENT));
      return;
    }
    // the picker lives on the inbox: go there, and leave word that it was asked for
    markPendingPick();
    router.push("/");
  }

  return (
    <>
      <header className="sticky top-0 z-40 border-b border-line bg-bg/75 backdrop-blur-md pt-[env(safe-area-inset-top)]">
        <div className="mx-auto max-w-[1600px] px-3 sm:px-5 h-[3.75rem] flex items-center gap-3">
          <Link href="/" className="flex items-center gap-2.5 shrink-0 mr-2" aria-label="G&T Chickens Bills: inbox">
            <Logo size={34} wordmark={false} />
            <span className="font-semibold tracking-tight hidden min-[440px]:inline">Bills</span>
          </Link>
          {/* larger screens: links in the header; phones: the tab bar at the bottom */}
          <nav className="hidden sm:flex items-center gap-0.5" aria-label="Main">
            {links.map((l) => {
              const Icon = l.icon;
              const active = isActive(l);
              const badge = badgeText(l.badge);
              return (
                <Link key={l.href} href={l.href} className={`btn btn-ghost btn-sm nav-link ${active ? "active text-ink" : ""}`} title={spoken(l)} aria-label={spoken(l)} aria-current={active ? "page" : undefined}>
                  <Icon size={15} /> <span className="hidden md:inline">{l.label}</span>
                  {badge && <span className="badge-n num">{badge}</span>}
                </Link>
              );
            })}
          </nav>
          <div className="ml-auto flex items-center gap-1.5 sm:gap-2">
            <button type="button" className="btn btn-primary btn-sm" onClick={addInvoices} title="Choose invoices to add" aria-label="Add invoices">
              {/* the type sits on the span: a <button> takes its font from the page, and this must match the links */}
              <Plus size={15} /> <span className="hidden min-[360px]:inline text-[.74rem] font-semibold">Add invoices</span>
            </button>
            <ThemeToggle />
            <div className="hidden xl:flex flex-col items-end leading-tight mr-1">
              <span className="text-sm font-medium">{staff.full_name}</span>
              <span className="text-xs text-muted">{admin ? "Admin" : "Staff"}</span>
            </div>
            <form action="/auth/signout" method="post">
              <button className="btn btn-ghost btn-sm" title="Sign out" aria-label="Sign out"><LogOut size={15} /></button>
            </form>
          </div>
        </div>
      </header>
      <nav className="tabbar sm:hidden" aria-label="Main">
        {links.map((l) => {
          const Icon = l.icon;
          const active = isActive(l);
          const badge = badgeText(l.badge);
          return (
            <Link key={l.href} href={l.href} className={active ? "active" : ""} aria-current={active ? "page" : undefined} aria-label={spoken(l)}>
              <span className="relative">
                <Icon size={20} />
                {badge && <span className="badge-n num tabbar-badge">{badge}</span>}
              </span>
              <span>{l.label}</span>
            </Link>
          );
        })}
      </nav>
    </>
  );
}
