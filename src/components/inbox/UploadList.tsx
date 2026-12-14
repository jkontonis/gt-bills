"use client";

import Link from "next/link";
import { ArrowRight, FileText, RotateCw, X } from "lucide-react";
import { useStaff } from "@/components/shell/StaffProvider";
import { DOCUMENT_STATUS } from "@/lib/status";
import { formatFileSize } from "@/lib/upload";
import { billHref, count, formatWhen } from "./format";
import RemoveFileButton from "./RemoveFileButton";
import {
  addDuplicateAnyway, clearFinishedUploads, dismissUpload, hasFinishedUploads, isActive, retryUpload, useUploads, type UploadItem,
} from "./uploadStore";

/**
 * The files added in this browser tab and where each one is up to. Draws nothing until a file has been added.
 *
 *   Uploading            on its way to storage
 *   Waiting to be read   stored; three files are read at a time
 *   Reading              the AI is reading it (up to a minute or two)
 *   Ready to check       a link to the bill, or how many invoices were found in the one file
 *   Not an invoice       with what it looks like; it can be removed
 *   Could not be read    the reason, with Try again
 *   Already added        the same file is here already: add it again anyway, or skip it
 *   Not added            the kind of file cannot be read; nothing was uploaded
 */
export default function UploadList() {
  const uploads = useUploads();
  if (uploads.length === 0) return null;

  const active = uploads.filter((u) => isActive(u.stage)).length;
  const waitingOnYou = uploads.filter((u) => u.stage === "duplicate").length;
  const finished = uploads.length - active - waitingOnYou;

  return (
    <section className="card fade-in" aria-labelledby="inbox-uploads-title">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 border-b border-line min-h-[3rem]">
        <h2 id="inbox-uploads-title" className="text-sm font-semibold">{active > 0 ? "Adding your files" : "Files you added"}</h2>
        <span className="text-xs text-muted num" role="status" aria-live="polite">
          {active > 0 ? `${finished} of ${uploads.length} done` : count(uploads.length, "file")}
          {waitingOnYou > 0 ? ` · ${waitingOnYou} already here` : ""}
        </span>
        {hasFinishedUploads(uploads) && (
          <button type="button" className="btn btn-ghost btn-sm ml-auto" onClick={clearFinishedUploads}>Clear finished</button>
        )}
      </div>
      <ul className="divide-y divide-line max-h-[20rem] overflow-y-auto">
        {uploads.map((item) => <UploadRow key={item.key} item={item} />)}
      </ul>
    </section>
  );
}

function stateOf(item: UploadItem): { label: string; pill: string } {
  switch (item.stage) {
    case "uploading": return { label: "Uploading", pill: DOCUMENT_STATUS.reading.pill };
    case "queued": return { label: DOCUMENT_STATUS.uploaded.label, pill: DOCUMENT_STATUS.uploaded.pill };
    case "reading": return { label: DOCUMENT_STATUS.reading.label, pill: DOCUMENT_STATUS.reading.pill };
    case "ready": return { label: "Ready to check", pill: "pill-to-check" };
    case "no_bill": return { label: DOCUMENT_STATUS.no_bill.label, pill: DOCUMENT_STATUS.no_bill.pill };
    case "duplicate": return { label: "Already added", pill: "pill-today" };
    case "rejected": return { label: "Not added", pill: DOCUMENT_STATUS.failed.pill };
    case "failed": return { label: item.failedStep === "read" ? DOCUMENT_STATUS.failed.label : "Not uploaded", pill: DOCUMENT_STATUS.failed.pill };
  }
}

function UploadRow({ item }: { item: UploadItem }) {
  const staff = useStaff();
  const state = stateOf(item);
  const busy = isActive(item.stage);
  const plain = item.stage === "failed" || item.stage === "rejected" || item.stage === "duplicate";

  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2.5">
      <FileText size={16} className="text-muted shrink-0 max-sm:hidden" aria-hidden="true" />
      <div className="min-w-0 flex-1 basis-64">
        <div className="text-sm font-medium truncate" title={item.fileName}>{item.fileName}</div>
        <div className={`text-xs leading-snug ${plain ? "text-ink-2" : "text-muted"}`}><Detail item={item} staffId={staff.id} /></div>
      </div>
      <span className={`pill ${state.pill} sm:w-40`}>{state.label}</span>
      {/* a fixed width, so the status words line up down the list whatever buttons a row has */}
      <div className="flex flex-wrap items-center justify-end gap-1.5 ml-auto sm:w-[19.5rem]">
        {item.stage === "ready" && item.billIds.length > 0 && (
          <Link href={billHref(item.billIds[0])} className="btn btn-sm text-[15px] font-normal">
            {item.billIds.length === 1 ? "Check it" : "Check them"} <ArrowRight size={14} aria-hidden="true" />
          </Link>
        )}
        {item.stage === "failed" && (
          <button type="button" className="btn btn-sm" onClick={() => retryUpload(item.key)} aria-label={`Try ${item.fileName} again`}>
            <RotateCw size={14} aria-hidden="true" /> Try again
          </button>
        )}
        {item.documentId && (item.stage === "no_bill" || (item.stage === "failed" && item.failedStep === "read")) && (
          <RemoveFileButton documentId={item.documentId} fileName={item.fileName} onRemoved={() => dismissUpload(item.key)} />
        )}
        {item.stage === "duplicate" && (
          <>
            <button type="button" className="btn btn-sm" onClick={() => addDuplicateAnyway(item.key)}>Add it again anyway</button>
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => dismissUpload(item.key)}>Skip</button>
          </>
        )}
        {!busy && item.stage !== "duplicate" && (
          <button type="button" className="btn btn-ghost btn-sm px-1.5" onClick={() => dismissUpload(item.key)} title="Take it off this list" aria-label={`Take ${item.fileName} off this list`}>
            <X size={15} aria-hidden="true" />
          </button>
        )}
      </div>
    </li>
  );
}

function Detail({ item, staffId }: { item: UploadItem; staffId: string }) {
  switch (item.stage) {
    case "uploading":
      return <>{formatFileSize(item.sizeBytes)}</>;
    case "queued":
      return <>In the queue. Three files are read at a time.</>;
    case "reading":
      return <>This usually takes under a minute. A long document can take a couple.</>;
    case "ready":
      return item.billIds.length === 1
        ? <>Read. One bill is ready to check against the original.</>
        : <>{count(item.billIds.length, "invoice")} found in this file. Each one is its own bill to check.</>;
    case "no_bill":
      return <>{item.detail ? `Looks like: ${item.detail}. ` : "It is not an invoice or a credit note. "}No bill was made from it.</>;
    case "duplicate":
      return <Duplicate item={item} staffId={staffId} />;
    case "rejected":
    case "failed":
      return <>{item.detail}</>;
  }
}

function Duplicate({ item, staffId }: { item: UploadItem; staffId: string }) {
  const dup = item.duplicate;
  if (!dup) return <>This exact file is already here.</>;
  const doc = dup.document;
  const who = doc.source === "email"
    ? (doc.source_from ? `arrived by email from ${doc.source_from}` : "arrived by email")
    : doc.uploaded_by && doc.uploaded_by === staffId ? "was added by you" : "was added by someone else";
  const when = formatWhen(doc.created_at);
  return (
    <>
      This exact file {who}{when ? ` on ${when}` : ""}.{" "}
      {dup.billIds.length === 1 && <Link href={billHref(dup.billIds[0])} className="link">Open its bill</Link>}
      {dup.billIds.length > 1 && (
        <>
          Its bills:{" "}
          {dup.billIds.map((id, i) => (
            <span key={id}>
              {i > 0 ? ", " : ""}
              <Link href={billHref(id)} className="link">bill {i + 1}</Link>
            </span>
          ))}
        </>
      )}
      {dup.billIds.length === 0 && <>No bill was made from it ({(DOCUMENT_STATUS[doc.status]?.label ?? "not read").toLowerCase()}).</>}
    </>
  );
}
