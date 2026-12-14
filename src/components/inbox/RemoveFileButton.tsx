"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Trash2 } from "lucide-react";
import ConfirmDialog from "@/components/ui/ConfirmDialog";
import { useToast } from "@/components/ui/Toast";
import { ApiClientError, api, apiErrorMessage } from "@/lib/api/client";

/**
 * "Remove" for a file that did not become a bill (it could not be read, or it is not an invoice). Asks first, because
 * the original file is deleted and cannot be brought back. `onRemoved` runs once the server has removed it; the page
 * is refreshed here.
 */
export default function RemoveFileButton({ documentId, fileName, disabled, onRemoved }: {
  documentId: string;
  fileName: string;
  disabled?: boolean;
  onRemoved?: () => void;
}) {
  const [asking, setAsking] = useState(false);
  const { toast } = useToast();
  const router = useRouter();

  async function remove() {
    try {
      await api<void>(`/api/documents/${encodeURIComponent(documentId)}`, { method: "DELETE" });
      setAsking(false);
      onRemoved?.();
      toast({ kind: "ok", text: `${fileName} was removed.` });
      router.refresh();
    } catch (e) {
      toast({ kind: "error", text: apiErrorMessage(e, "The file could not be removed. Try again.") });
      // someone else has already removed it: close, and show the list as it is now
      if (e instanceof ApiClientError && e.status === 404) {
        setAsking(false);
        onRemoved?.();
        router.refresh();
      }
    }
  }

  return (
    <>
      <button type="button" className="btn btn-sm btn-danger" disabled={disabled} onClick={() => setAsking(true)} aria-label={`Remove ${fileName}`}>
        <Trash2 size={14} aria-hidden="true" /> Remove
      </button>
      <ConfirmDialog
        open={asking}
        danger
        title="Remove this file?"
        body={
          <>
            <span className="font-medium text-ink break-all">{fileName}</span> will be deleted from Bills. No bill was made from it, so nothing else changes.
            This cannot be undone.
          </>
        }
        confirmLabel="Remove"
        cancelLabel="Keep it"
        onClose={() => setAsking(false)}
        onConfirm={remove}
      />
    </>
  );
}
