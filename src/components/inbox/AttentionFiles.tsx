"use client";

import { useMemo, useState } from "react";
import { FileText, RotateCw, ScanSearch } from "lucide-react";
import { DocumentStatusPill } from "@/components/ui/StatusPill";
import { documentProblem } from "@/lib/status";
import type { DocumentRow, DocumentStatus } from "@/lib/types";
import { count, formatWhen } from "./format";
import RemoveFileButton from "./RemoveFileButton";
import { ATTENTION_DOCUMENT_STATUSES } from "./tabs";
import { readStoredDocument, useUploads } from "./uploadStore";

/**
 * "Files that need attention": documents that were added (by anyone, or by email) and have not become bills.
 *
 *   Could not be read    the reason, Try again, Remove
 *   Waiting to be read   stored but never read (the tab was closed too soon): Read it now, Remove
 *   Reading              being read somewhere else right now; it updates by itself
 *   Not an invoice       what it looks like, Remove
 *
 * A file that is also in this tab's own list (UploadList) is left out here, so it never shows twice. Draws nothing
 * when there is nothing to deal with.
 */
export default function AttentionFiles({ documents }: { documents: DocumentRow[] }) {
  const uploads = useUploads();
  // removed here a moment ago; the refreshed page will drop them for good
  const [removed, setRemoved] = useState<ReadonlySet<string>>(() => new Set());

  const shown = useMemo(() => {
    const inMyList = new Set(uploads.map((u) => u.documentId).filter((id): id is string => !!id));
    const rank = (s: DocumentStatus) => {
      const i = ATTENTION_DOCUMENT_STATUSES.indexOf(s);
      return i < 0 ? ATTENTION_DOCUMENT_STATUSES.length : i;
    };
    return documents
      .filter((d) => !inMyList.has(d.id) && !removed.has(d.id) && ATTENTION_DOCUMENT_STATUSES.includes(d.status))
      .map((d, i) => ({ d, i }))
      .sort((a, b) => rank(a.d.status) - rank(b.d.status) || a.i - b.i) // newest first within each kind, as the server sent them
      .map((x) => x.d);
  }, [documents, uploads, removed]);

  if (shown.length === 0) return null;

  return (
    <section className="card" aria-labelledby="inbox-attention-title">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 border-b border-line min-h-[3rem]">
        <h2 id="inbox-attention-title" className="text-sm font-semibold">Files that need attention</h2>
        <span className="text-xs text-muted num">{count(shown.length, "file")} did not become a bill</span>
      </div>
      <ul className="divide-y divide-line max-h-[16.5rem] overflow-y-auto">
        {shown.map((doc) => (
          <li key={doc.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2.5">
            <FileText size={16} className="text-muted shrink-0 max-sm:hidden" aria-hidden="true" />
            <div className="min-w-0 flex-1 basis-64">
              <div className="text-sm font-medium truncate" title={doc.file_name}>{doc.file_name}</div>
              <div className="text-xs leading-snug text-ink-2">{explain(doc)} <span className="text-muted">{origin(doc)}.</span></div>
            </div>
            <DocumentStatusPill status={doc.status} className="sm:w-40" />
            {/* a fixed width, so the status words line up down the list whatever buttons a row has */}
            <div className="flex flex-wrap items-center justify-end gap-1.5 ml-auto sm:w-[19.5rem]">
              {doc.status === "failed" && (
                <button type="button" className="btn btn-sm" onClick={() => readStoredDocument(doc)} aria-label={`Try reading ${doc.file_name} again`}>
                  <RotateCw size={14} aria-hidden="true" /> Try again
                </button>
              )}
              {doc.status === "uploaded" && (
                <button type="button" className="btn btn-sm" onClick={() => readStoredDocument(doc)} aria-label={`Read ${doc.file_name} now`}>
                  <ScanSearch size={14} aria-hidden="true" /> Read it now
                </button>
              )}
              {doc.status !== "reading" && (
                <RemoveFileButton documentId={doc.id} fileName={doc.file_name} onRemoved={() => setRemoved((s) => new Set(s).add(doc.id))} />
              )}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

function explain(doc: DocumentRow): string {
  const problem = documentProblem(doc); // the reason it could not be read; never the note kept while it is being read
  if (problem) return problem;
  if (doc.status === "no_bill") return `${doc.kind_note?.trim() ? `Looks like: ${doc.kind_note.trim()}. ` : "It is not an invoice or a credit note. "}No bill was made from it.`;
  if (doc.status === "uploaded") return "It was stored but never read. Read it now to turn it into a bill.";
  return "Being read now. This list updates by itself.";
}

function origin(doc: DocumentRow): string {
  const when = formatWhen(doc.created_at);
  const how = doc.source === "email" ? (doc.source_from ? `Arrived by email from ${doc.source_from}` : "Arrived by email") : "Added";
  return when ? `${how} ${when}` : how;
}
