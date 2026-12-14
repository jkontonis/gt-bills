"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { ACCEPT_ATTR, onPickFilesRequested } from "@/lib/upload";
import { addFiles } from "./uploadStore";

/**
 * The ways files get into the inbox, in one place:
 *   - dropping files anywhere on the page (the whole window is the target; the page shows "Drop invoices here")
 *   - the header's "Add invoices" button, on this screen or pressed on another screen a moment ago
 *   - any button on the inbox itself, through useUploader().pick()
 * On a phone the same file picker offers the camera and the photo library, because it accepts pictures as well as
 * PDFs and does not force either one.
 *
 * The files go to the upload queue (uploadStore), which outlives this component, so leaving the inbox does not stop
 * anything.
 */
interface Uploader {
  /** Opens the file picker. */
  pick: () => void;
}

const UploaderContext = createContext<Uploader>({ pick: () => {} });

export function useUploader(): Uploader {
  return useContext(UploaderContext);
}

const draggingFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files");

export default function UploadProvider({ children }: { children: React.ReactNode }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const depth = useRef(0);
  const [dragging, setDragging] = useState(false);

  const pick = useCallback(() => inputRef.current?.click(), []);

  // the header's "Add invoices" button
  useEffect(() => onPickFilesRequested(() => inputRef.current?.click()), []);

  // files dragged over, and dropped on, any part of the window
  useEffect(() => {
    const stop = () => {
      depth.current = 0;
      setDragging(false);
    };
    const onEnter = (e: DragEvent) => {
      if (!draggingFiles(e)) return;
      depth.current += 1;
      setDragging(true);
    };
    const onLeave = (e: DragEvent) => {
      if (!draggingFiles(e)) return;
      depth.current = Math.max(0, depth.current - 1);
      if (depth.current === 0) setDragging(false);
    };
    const onOver = (e: DragEvent) => {
      if (!draggingFiles(e)) return;
      e.preventDefault(); // without this the browser opens the file instead of handing it over
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    };
    const onDrop = (e: DragEvent) => {
      if (!draggingFiles(e)) return;
      e.preventDefault();
      stop();
      const files = Array.from(e.dataTransfer?.files ?? []);
      if (files.length) addFiles(files);
    };
    window.addEventListener("dragenter", onEnter);
    window.addEventListener("dragleave", onLeave);
    window.addEventListener("dragover", onOver);
    window.addEventListener("drop", onDrop);
    window.addEventListener("dragend", stop);
    return () => {
      window.removeEventListener("dragenter", onEnter);
      window.removeEventListener("dragleave", onLeave);
      window.removeEventListener("dragover", onOver);
      window.removeEventListener("drop", onDrop);
      window.removeEventListener("dragend", stop);
    };
  }, []);

  // the stylesheet covers the page with "Drop invoices here" while this class is on <body>
  useEffect(() => {
    document.body.classList.toggle("dropzone-active", dragging);
    return () => document.body.classList.remove("dropzone-active");
  }, [dragging]);

  const value = useMemo<Uploader>(() => ({ pick }), [pick]);

  return (
    <UploaderContext.Provider value={value}>
      {children}
      <input
        ref={inputRef}
        type="file"
        multiple
        accept={ACCEPT_ATTR}
        className="hidden"
        tabIndex={-1}
        aria-hidden="true"
        onChange={(e) => {
          // copy the list first: clearing the box (so the same file can be picked again) empties it
          const files = Array.from(e.target.files ?? []);
          e.target.value = "";
          if (files.length) addFiles(files);
        }}
      />
    </UploaderContext.Provider>
  );
}
