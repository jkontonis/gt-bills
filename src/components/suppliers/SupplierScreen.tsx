"use client";

import { useCallback, useState } from "react";
import Link from "next/link";
import { ArrowLeft, ArrowUpRight } from "lucide-react";
import { SEARCH_MAX_LENGTH, inboxTabHref } from "@/components/inbox/tabs";
import Banner from "@/components/ui/Banner";
import { formatAbn } from "@/lib/abn";
import type { ReckonSupplier, SupplierLineRule, SupplierSettings } from "@/lib/types";
import BankDetailsCard from "./BankDetailsCard";
import LineRulesCard from "./LineRulesCard";
import SupplierCodingForm from "./SupplierCodingForm";

export interface SupplierScreenProps {
  /** The supplier as copied from Reckon. */
  supplier: ReckonSupplier;
  /** What the app has saved for it; null when nothing has been saved yet. */
  settings: SupplierSettings | null;
  /** The line rules learnt from approved bills. */
  rules: SupplierLineRule[];
}

/**
 * One supplier, at "/suppliers/<Reckon ListID>": how its bills are coded and the notes for the reader (a form), the
 * bank details last confirmed, and the line rules learnt from approved bills. The server page hands in what it read;
 * everything is saved through /api/suppliers.
 *
 * The saved row is shared by the form and the bank details card, so it is kept here: what the server answered to the
 * last save is shown until the refreshed page data arrives.
 */
export default function SupplierScreen({ supplier, settings, rules }: SupplierScreenProps) {
  /** What the server answered to the last save, and the page data it was laid over. */
  const [saved, setSaved] = useState<{ value: SupplierSettings; over: SupplierSettings | null } | null>(null);
  const current = saved && saved.over === settings ? saved.value : settings;
  const onSaved = useCallback((value: SupplierSettings) => setSaved({ value, over: settings }), [settings]);

  const name = supplier.name.trim() || "Supplier with no name";
  const company = supplier.company_name?.trim() && supplier.company_name.trim().toLowerCase() !== name.toLowerCase() ? supplier.company_name.trim() : null;
  const facts = [
    company,
    supplier.abn ? `ABN ${formatAbn(supplier.abn)}` : "No ABN in Reckon",
    supplier.terms_name?.trim() ? `Terms ${supplier.terms_name.trim()}` : null,
  ].filter(Boolean);

  return (
    <div className="space-y-4 fade-in">
      <div>
        <Link href="/suppliers" className="inline-flex items-center gap-1.5 text-sm text-ink-2 hover:text-ink">
          <ArrowLeft size={15} aria-hidden="true" />
          All suppliers
        </Link>
        <div className="mt-2 flex flex-wrap items-start gap-x-4 gap-y-2">
          <div className="min-w-0 flex-1 basis-64">
            <h1 className="page-title break-words">{name}</h1>
            <p className="text-sm text-muted mt-1 num break-words">{facts.join(" · ")}</p>
          </div>
          <Link href={inboxTabHref("done", name.slice(0, SEARCH_MAX_LENGTH).trim())} className="btn btn-sm shrink-0">
            Bills sent to Reckon
            <ArrowUpRight size={14} aria-hidden="true" />
          </Link>
        </div>
      </div>

      {!supplier.is_active && (
        <Banner kind="warn" title="This supplier is inactive in Reckon">
          Bills cannot be sent to Reckon for an inactive supplier. If it is still in use, make it active in Reckon, then press Copy lists from Reckon on the Suppliers screen.
        </Banner>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_22rem] gap-4 items-start">
        <SupplierCodingForm listId={supplier.list_id} settings={current} onSaved={onSaved} />
        <BankDetailsCard listId={supplier.list_id} supplierName={name} bsb={current?.bank_bsb ?? null} account={current?.bank_account ?? null} onSaved={onSaved} />
      </div>

      <LineRulesCard rules={rules} lineMode={current?.line_mode ?? "summary"} />
    </div>
  );
}
