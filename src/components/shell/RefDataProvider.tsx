"use client";

import { createContext, useContext, useMemo } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import Banner from "@/components/ui/Banner";
import type { SelectOption } from "@/components/ui/SearchSelect";
import { formatAbn } from "@/lib/abn";
import type { AppSettings, ReckonAccount, ReckonClass, ReckonItem, ReckonSupplier, ReckonTaxCode, RefData } from "@/lib/types";
import { useStaff } from "./StaffProvider";

/**
 * The lists copied from Reckon (suppliers, accounts, tax codes, items, classes) and the app settings, loaded once by
 * the (app) layout and shared with every screen. Read them with the hook; never fetch them again in a screen.
 *
 *   const { supplierById, accountOptions, settings, labelFor } = useRefData();
 *
 *   supplierById.get(bill.supplier_list_id)?.name            // lookups are Maps: by ListID, tax codes by name
 *   <SearchSelect options={accountOptions} value={line.account_list_id} onChange={...}
 *                 fallbackLabel={labelFor("account", line.account_list_id) ?? undefined} />
 *
 * - `refData` holds everything, INCLUDING entries that are now inactive in Reckon, so an old bill can still show the
 *   name of a supplier or account that has since been switched off. The lookups cover all of it.
 * - The `...Options` lists are for choosing: active entries only, sorted, with a second line (ABN, account type,
 *   description) and extra search words. They are stable between renders, so they can be passed straight to
 *   SearchSelect or Combobox.
 * - `labelFor(kind, id)` is the name to show for a stored id: null when the id is empty or unknown, and with
 *   "(inactive in Reckon)" added when the entry has been switched off.
 * - After anything that changes these lists or the settings (a sync, a new supplier, saving settings), call
 *   router.refresh(): the layout loads them again and every screen sees the new lists.
 */
export interface RefDataValue {
  refData: RefData;
  settings: AppSettings;
  /** True when nothing has been copied from Reckon yet (a new installation). */
  isEmpty: boolean;

  supplierById: ReadonlyMap<string, ReckonSupplier>;
  accountById: ReadonlyMap<string, ReckonAccount>;
  itemById: ReadonlyMap<string, ReckonItem>;
  classById: ReadonlyMap<string, ReckonClass>;
  /** Keyed by the tax code's Reckon name exactly as bills store it, e.g. "NCG". */
  taxCodeByName: ReadonlyMap<string, ReckonTaxCode>;

  /** value = supplier ListID; hint = "ABN 51 824 753 556" when Reckon has one. Sorted by name. */
  supplierOptions: SelectOption[];
  /** value = account ListID; hint = the account type in words ("Cost of goods sold"). Expense-type accounts first. */
  accountOptions: SelectOption[];
  /** value = item ListID; hint = the purchase description, or the item type. Sorted by name. */
  itemOptions: SelectOption[];
  /** value = class ListID. Sorted by name. */
  classOptions: SelectOption[];
  /** value = the tax code NAME (that is what a bill line stores); hint = description and rate ("10%"). */
  taxCodeOptions: SelectOption[];

  labelFor: (kind: RefKind, id: string | null | undefined) => string | null;
}

export type RefKind = "supplier" | "account" | "item" | "class" | "taxCode";

const RefDataContext = createContext<RefDataValue | null>(null);

export function useRefData(): RefDataValue {
  const v = useContext(RefDataContext);
  if (!v) throw new Error("useRefData must be used inside RefDataProvider");
  return v;
}

export function RefDataProvider({ refData, settings, children }: { refData: RefData; settings: AppSettings; children: React.ReactNode }) {
  const value = useMemo<RefDataValue>(() => build(refData, settings), [refData, settings]);
  return <RefDataContext.Provider value={value}>{children}</RefDataContext.Provider>;
}

/**
 * The strip the layout shows on every screen (except Settings) while nothing has been copied from Reckon yet. Screens
 * do not need their own "connect Reckon first" message for the empty lists; they can read `isEmpty` to switch
 * controls off.
 */
export function RefDataEmptyNotice() {
  const { isEmpty } = useRefData();
  const staff = useStaff();
  const pathname = usePathname();
  if (!isEmpty || pathname.startsWith("/settings")) return null;
  return (
    <Banner
      kind="warn"
      className="mb-4"
      title="The lists from Reckon have not been copied in yet"
      action={staff.role === "admin" ? <Link href="/settings" className="btn btn-sm">Open Settings</Link> : undefined}
    >
      {staff.role === "admin"
        ? "Invoices can be added and read, but they cannot be coded or sent until Reckon is connected and its suppliers, accounts and tax codes are copied in."
        : "Invoices can be added and read, but they cannot be coded or sent yet. Ask an admin to connect Reckon in Settings."}
    </Banner>
  );
}

// ---------------------------------------------------------------------------------------------------------------------

const collator = new Intl.Collator("en-AU", { sensitivity: "base", numeric: true });
const byText = (a: string, b: string) => collator.compare(a, b);

/** Where an account type sits in the list of choices: what a supplier bill is normally coded to comes first. */
const ACCOUNT_TYPE_ORDER = [
  "Expense", "CostOfGoodsSold", "OtherExpense",
  "FixedAsset", "OtherCurrentAsset", "OtherAsset",
  "OtherCurrentLiability", "LongTermLiability", "CreditCard",
  "Income", "OtherIncome", "Equity", "Bank",
  "AccountsReceivable", "AccountsPayable", "NonPosting",
];
const accountRank = (type: string) => {
  const i = ACCOUNT_TYPE_ORDER.indexOf(type);
  return i < 0 ? ACCOUNT_TYPE_ORDER.length : i;
};

const TYPE_WORDS: Record<string, string> = {
  CostOfGoodsSold: "Cost of goods sold",
  NonInventory: "Non-inventory part",
  Inventory: "Inventory part",
  InventoryAssembly: "Inventory assembly",
  NonPosting: "Non-posting",
  LongTermLiability: "Long-term liability",
};

/** A Reckon type name in words: "OtherCurrentAsset" is "Other current asset". */
export function reckonTypeLabel(type: string | null | undefined): string {
  if (!type) return "";
  if (TYPE_WORDS[type]) return TYPE_WORDS[type];
  const spaced = type.replace(/([a-z0-9])([A-Z])/g, "$1 $2").trim();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1).toLowerCase();
}

/** A tax rate as people write it: 10 is "10%", 0 is "0%", nothing is "". */
function rateLabel(rate: number | null): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return "";
  return `${Number(rate.toFixed(2))}%`;
}

function build(refData: RefData, settings: AppSettings): RefDataValue {
  const supplierById = new Map(refData.suppliers.map((s) => [s.list_id, s]));
  const accountById = new Map(refData.accounts.map((a) => [a.list_id, a]));
  const itemById = new Map(refData.items.map((i) => [i.list_id, i]));
  const classById = new Map(refData.classes.map((c) => [c.list_id, c]));
  const taxCodeByName = new Map(refData.taxCodes.map((t) => [t.name, t]));

  const supplierOptions: SelectOption[] = refData.suppliers
    .filter((s) => s.is_active)
    .sort((a, b) => byText(a.name, b.name))
    .map((s) => ({
      value: s.list_id,
      label: s.name,
      hint: s.abn ? `ABN ${formatAbn(s.abn)}` : undefined,
      keywords: [s.company_name && s.company_name !== s.name ? s.company_name : null, s.abn].filter(Boolean).join(" ") || undefined,
    }));

  const accountOptions: SelectOption[] = refData.accounts
    .filter((a) => a.is_active)
    .sort((a, b) => accountRank(a.account_type) - accountRank(b.account_type) || byText(a.full_name, b.full_name))
    .map((a) => ({
      value: a.list_id,
      label: a.full_name,
      hint: [reckonTypeLabel(a.account_type), a.account_number && !a.full_name.includes(a.account_number) ? `No. ${a.account_number}` : null].filter(Boolean).join(" · ") || undefined,
      keywords: [a.account_number, a.description].filter(Boolean).join(" ") || undefined,
    }));

  const itemOptions: SelectOption[] = refData.items
    .filter((i) => i.is_active)
    .sort((a, b) => byText(a.full_name, b.full_name))
    .map((i) => ({
      value: i.list_id,
      label: i.full_name,
      hint: i.description?.trim() || reckonTypeLabel(i.item_type) || undefined,
      keywords: reckonTypeLabel(i.item_type) || undefined,
    }));

  const classOptions: SelectOption[] = refData.classes
    .filter((c) => c.is_active)
    .sort((a, b) => byText(a.full_name, b.full_name))
    .map((c) => ({ value: c.list_id, label: c.full_name }));

  const taxCodeOptions: SelectOption[] = refData.taxCodes
    .filter((t) => t.is_active)
    .sort((a, b) => byText(a.name, b.name))
    .map((t) => ({
      value: t.name,
      label: t.name,
      hint: [t.description?.trim(), rateLabel(t.purchase_rate_percent)].filter(Boolean).join(" · ") || undefined,
    }));

  const labelFor = (kind: RefKind, id: string | null | undefined): string | null => {
    if (!id) return null;
    const found =
      kind === "supplier" ? named(supplierById.get(id), (s) => s.name)
      : kind === "account" ? named(accountById.get(id), (a) => a.full_name)
      : kind === "item" ? named(itemById.get(id), (i) => i.full_name)
      : kind === "class" ? named(classById.get(id), (c) => c.full_name)
      : named(taxCodeByName.get(id), (t) => t.name);
    return found;
  };

  const isEmpty = refData.suppliers.length === 0 && refData.accounts.length === 0 && refData.taxCodes.length === 0;

  return {
    refData, settings, isEmpty,
    supplierById, accountById, itemById, classById, taxCodeByName,
    supplierOptions, accountOptions, itemOptions, classOptions, taxCodeOptions,
    labelFor,
  };
}

function named<T extends { is_active: boolean }>(entry: T | undefined, name: (e: T) => string): string | null {
  if (!entry) return null;
  return entry.is_active ? name(entry) : `${name(entry)} (inactive in Reckon)`;
}
