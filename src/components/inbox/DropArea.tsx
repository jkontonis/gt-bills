"use client";

import { CloudUpload, Upload } from "lucide-react";
import EmptyState from "@/components/ui/EmptyState";
import { ACCEPTED_SUMMARY } from "@/lib/upload";
import { useUploader } from "./UploadProvider";

/**
 * What the To check tab shows when there is nothing to check: a plain invitation to add invoices, with a button for
 * people who would rather pick files than drag them (and for a phone, where the same button offers the camera and the
 * photo library). The drop itself is caught by the whole window (UploadProvider), so this is a sign, not the target.
 *
 * `first` is for a brand-new inbox with nothing in it at all.
 */
export default function DropArea({ first }: { first: boolean }) {
  const { pick } = useUploader();
  return (
    <div className="card border-dashed border-line-2">
      <EmptyState
        icon={CloudUpload}
        title={first ? "Add your first invoices" : "Nothing to check"}
        body={
          <>
            <span className="max-sm:hidden">Drop invoices here, or anywhere on this page. </span>
            <span className="sm:hidden">Take a photo of an invoice, or choose a file. </span>
            Each one is read for you, then waits here to be checked against the original.
            <span className="block mt-2 text-xs">{ACCEPTED_SUMMARY}.</span>
          </>
        }
        action={
          <button type="button" className="btn btn-primary" onClick={pick}>
            <Upload size={16} aria-hidden="true" />
            <span className="max-sm:hidden">Choose files</span>
            <span className="sm:hidden">Take a photo or choose files</span>
          </button>
        }
      />
    </div>
  );
}
