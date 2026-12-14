"use client";

/**
 * The original document, beside the bill that was read from it.
 *
 *   <DocumentViewer document={detail.document} url={detail.document_url} pageFrom={bill.page_from} pageTo={bill.page_to}
 *                   onFreshLink={reloadTheBill} />
 *
 * - PDFs are drawn with pdf.js: every page, one under the other, sharp on any screen. Pictures are shown as they are.
 *   Both can be zoomed (the buttons, or Ctrl and the mouse wheel), fitted back to the width, and turned.
 * - When one file holds several invoices (`pageFrom` is set), it opens at this bill's first page and tags its pages.
 * - Emails and anything else a browser cannot draw get a tidy panel with the file's name and "Open original".
 * - `url` is the short-lived link from GET /api/bills/[id]. The file is fetched once and held in memory, so the link
 *   running out afterwards does not matter. If it has run out before the file was fetched, "Try again" calls
 *   `onFreshLink` (which should fetch the bill again, bringing a new link) and then fetches the file.
 * - It fills the box it is put in (give the parent a height) and never changes that box's size, so nothing around it
 *   moves while the file loads. Nothing is fetched until the viewer is actually on screen.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ExternalLink, FileText, FileWarning, Mail, RefreshCw, RotateCw, ZoomIn, ZoomOut } from "lucide-react";
import type { PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import Spinner from "@/components/ui/Spinner";
import type { DocumentRow } from "@/lib/types";

type Kind = "pdf" | "image" | "email" | "other";

function kindOf(doc: DocumentRow | null): Kind {
  if (!doc) return "other";
  const name = (doc.file_name ?? "").toLowerCase();
  const type = (doc.content_type ?? "").toLowerCase();
  if (type === "application/pdf" || name.endsWith(".pdf")) return "pdf";
  if (/\.(eml|msg)$/.test(name) || type === "message/rfc822" || type === "application/vnd.ms-outlook") return "email";
  if (type.startsWith("image/") || /\.(png|jpe?g|webp|gif|bmp|avif)$/.test(name)) return "image";
  return "other";
}

/** The last few files shown, so the next bill from the same file (one PDF, several invoices) opens at once. */
const KEPT_FILES = 3;
const kept = new Map<string, Blob>();
function keep(id: string, blob: Blob) {
  kept.delete(id);
  kept.set(id, blob);
  while (kept.size > KEPT_FILES) {
    const oldest = kept.keys().next().value;
    if (oldest === undefined) break;
    kept.delete(oldest);
  }
}

const ZOOM_STEP = 1.25;
const ZOOM_MIN = 0.5;
const ZOOM_MAX = 4;
/** Room left around a page inside the scrolling area, in CSS pixels. */
const GUTTER = 12;

const clampZoom = (z: number) => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(z * 100) / 100));

interface HeldFile {
  id: string;
  blob: Blob;
  href: string;
}

export default function DocumentViewer({ document: doc, url, pageFrom, pageTo, onFreshLink, className = "" }: {
  document: DocumentRow | null;
  url: string | null;
  pageFrom?: number | null;
  pageTo?: number | null;
  onFreshLink?: () => Promise<void> | void;
  className?: string;
}) {
  const kind = kindOf(doc);
  const drawable = kind === "pdf" || kind === "image";
  const docId = doc?.id ?? null;

  const scroller = useRef<HTMLDivElement>(null);
  /** The width a page has to fit in. 0 until the viewer is on screen (it may be folded away on a small screen). */
  const [room, setRoom] = useState(0);
  const [file, setFile] = useState<HeldFile | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [retrying, setRetrying] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [turn, setTurn] = useState(0);
  const [pageNote, setPageNote] = useState<{ page: number; of: number } | null>(null);
  /** A picture the browser turned out not to be able to draw (a HEIC photo, a TIFF scan). */
  const [undrawable, setUndrawable] = useState(false);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const measure = () => setRoom(Math.max(0, Math.floor(el.clientWidth) - GUTTER * 2));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // ----- fetching the file, once ---------------------------------------------------------------------------------------
  const urlRef = useRef(url);
  useEffect(() => { urlRef.current = url; });
  const onScreen = room > 0;
  const hasUrl = !!url;

  useEffect(() => {
    if (!docId || !drawable || !onScreen) return;
    let cancelled = false;
    let href: string | null = null;
    const show = (blob: Blob) => {
      href = URL.createObjectURL(blob);
      setFile({ id: docId, blob, href });
      setFailed(false);
    };
    const already = kept.get(docId);
    if (already) {
      show(already);
      return () => { if (href) URL.revokeObjectURL(href); };
    }
    const link = urlRef.current;
    if (!link) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const res = await fetch(link, { signal: controller.signal });
        if (!res.ok) throw new Error(`The file could not be fetched (${res.status}).`);
        const blob = await res.blob();
        if (cancelled) return;
        keep(docId, blob);
        show(blob);
      } catch (e) {
        if (cancelled || controller.signal.aborted) return;
        console.error("[gt-bills] The original document could not be loaded.", e);
        setFailed(true);
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
      if (href) URL.revokeObjectURL(href);
    };
  }, [docId, drawable, onScreen, hasUrl, attempt]);

  const held = file && file.id === docId ? file : null;

  const tryAgain = useCallback(async () => {
    if (retrying) return;
    setRetrying(true);
    try {
      await onFreshLink?.(); // the link is only good for a short while: ask for a new one first
    } catch {
      // the fetch below says so if there is still no way to the file
    } finally {
      setRetrying(false);
    }
    setUndrawable(false);
    setFailed(false);
    setAttempt((n) => n + 1);
  }, [onFreshLink, retrying]);

  // ----- zooming ---------------------------------------------------------------------------------------------------------
  const zoomBy = useCallback((factor: number) => setZoom((z) => clampZoom(z * factor)), []);

  // Ctrl (or Cmd) and the wheel zooms the document, not the whole page. React's own wheel handler cannot stop the
  // browser doing that, so this one is attached by hand.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      zoomBy(e.deltaY < 0 ? 1.1 : 1 / 1.1);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [zoomBy]);

  function onKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === "+" || e.key === "=") { e.preventDefault(); zoomBy(ZOOM_STEP); }
    else if (e.key === "-") { e.preventDefault(); zoomBy(1 / ZOOM_STEP); }
    else if (e.key === "0") { e.preventDefault(); setZoom(1); }
  }

  const fileName = doc?.file_name?.trim() || "the original document";
  const openHref = held?.href ?? url ?? null;
  /** The file is here, but pdf.js could not open it (damaged, or locked with a password). */
  const pdfBroken = kind === "pdf" && !!held && failed;
  const showing = drawable && !!held && !undrawable && !pdfBroken;

  let body: React.ReactNode;
  if (!doc) {
    body = <Panel icon={FileText} title="No original document" text="This bill has no file attached, so there is nothing to check it against here." />;
  } else if (!drawable || undrawable) {
    body = (
      <Panel
        icon={kind === "email" ? Mail : FileText}
        title={kind === "email" ? "This arrived as an email" : "This kind of file cannot be shown here"}
        text={kind === "email"
          ? "Open the original to read the email in your mail program. If the invoice was an attachment, check the bill against that."
          : "Open the original to see it, then check the bill against it."}
        fileName={fileName}
        href={openHref}
      />
    );
  } else if (pdfBroken) {
    body = <Panel icon={FileWarning} title="This PDF could not be drawn" text="It may be damaged or protected with a password. Open the original to see it." fileName={fileName} href={openHref} />;
  } else if (held) {
    // folded away (no room): nothing is drawn until it is on screen again
    body = !onScreen ? null : kind === "pdf"
      ? <PdfPages key={held.id} blob={held.blob} room={room} zoom={zoom} turn={turn} scroller={scroller} pageFrom={pageFrom ?? null} pageTo={pageTo ?? null} onPage={setPageNote} onBroken={() => setFailed(true)} />
      : <Picture key={held.id} href={held.href} name={fileName} room={room} zoom={zoom} turn={turn} onBroken={() => setUndrawable(true)} />;
  } else if (failed || !url) {
    body = (
      <Panel
        icon={FileWarning}
        title="The document could not be loaded"
        text={url
          ? "The link to it may have run out, or the connection dropped. Nothing is wrong with the bill itself."
          : "The file could not be found in storage. The bill can still be checked against a copy of the invoice."}
        fileName={fileName}
        href={failed ? null : openHref}
        action={
          <button type="button" className="btn btn-sm" disabled={retrying} onClick={() => void tryAgain()}>
            {retrying ? <Spinner size={14} /> : <RefreshCw size={14} aria-hidden="true" />}
            Try again
          </button>
        }
      />
    );
  } else {
    body = <Spinner block label="Loading the document…" className="min-h-0! h-full" />;
  }

  const zoomPercent = `${Math.round(zoom * 100)}%`;

  return (
    <section className={`card flex flex-col overflow-hidden min-h-0 ${className}`} aria-label="Original document">
      <div className="flex items-center gap-1 px-2 h-11 shrink-0 border-b border-line">
        <FileText size={15} className="text-muted shrink-0 ml-1" aria-hidden="true" />
        <span className="text-sm text-ink-2 truncate min-w-0 flex-1" title={doc ? fileName : undefined}>{doc ? fileName : "No document"}</span>
        {showing && kind === "pdf" && pageNote && pageNote.of > 1 && (
          <span className="tally num shrink-0 px-1" aria-live="off">Page <b>{pageNote.page}</b> of <b>{pageNote.of}</b></span>
        )}
        {showing && (
          <div className="flex items-center shrink-0" role="group" aria-label="Zoom and turn">
            <button type="button" className="btn btn-ghost btn-sm w-8 px-0" onClick={() => zoomBy(1 / ZOOM_STEP)} disabled={zoom <= ZOOM_MIN} aria-label="Zoom out" title="Zoom out"><ZoomOut size={15} /></button>
            <button type="button" className="btn btn-ghost btn-sm px-1.5 min-w-[3.4rem] num" onClick={() => setZoom(1)} aria-label={`Zoom is ${zoomPercent}. Fit to the width`} title="Fit to the width">
              <span className="text-[.8rem] font-semibold normal-case tracking-normal">{zoom === 1 ? "Fit" : zoomPercent}</span>
            </button>
            <button type="button" className="btn btn-ghost btn-sm w-8 px-0" onClick={() => zoomBy(ZOOM_STEP)} disabled={zoom >= ZOOM_MAX} aria-label="Zoom in" title="Zoom in"><ZoomIn size={15} /></button>
            <button type="button" className="btn btn-ghost btn-sm w-8 px-0" onClick={() => setTurn((t) => (t + 90) % 360)} aria-label="Turn a quarter turn" title="Turn"><RotateCw size={15} /></button>
          </div>
        )}
        {openHref && (
          <a className="btn btn-ghost btn-sm shrink-0" href={openHref} target="_blank" rel="noreferrer" title="Open the original in a new tab" aria-label="Open original">
            <ExternalLink size={14} aria-hidden="true" /> <span className="hidden min-[480px]:inline">Open original</span>
          </a>
        )}
      </div>
      <div
        ref={scroller}
        className="relative flex-1 min-h-0 overflow-auto bg-bg-2 outline-none focus-visible:shadow-[inset_0_0_0_2px_var(--accent)] [scrollbar-gutter:stable]"
        tabIndex={showing ? 0 : -1}
        role={showing ? "region" : undefined}
        onKeyDown={showing ? onKeyDown : undefined}
        aria-label={showing ? "The original document. Arrow keys scroll; plus and minus zoom." : undefined}
      >
        {body}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------------------------------------------------

function Panel({ icon: Icon, title, text, fileName, href, action }: {
  icon: typeof FileText;
  title: string;
  text: string;
  fileName?: string;
  href?: string | null;
  action?: React.ReactNode;
}) {
  return (
    <div className="h-full min-h-56 flex flex-col items-center justify-center text-center gap-2 px-6 py-8">
      <Icon size={30} className="text-muted opacity-60 mb-1" aria-hidden="true" />
      <div className="font-semibold">{title}</div>
      {fileName && <div className="text-sm text-ink-2 break-all max-w-[40ch]">{fileName}</div>}
      <p className="text-sm text-muted max-w-[44ch] leading-relaxed">{text}</p>
      {(action || href) && (
        <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
          {action}
          {href && (
            <a className="btn btn-sm text-[15px] font-normal" href={href} target="_blank" rel="noreferrer">
              <ExternalLink size={14} aria-hidden="true" /> Open original
            </a>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Pictures
// ---------------------------------------------------------------------------------------------------------------------
function Picture({ href, name, room, zoom, turn, onBroken }: {
  href: string; name: string; room: number; zoom: number; turn: number; onBroken: () => void;
}) {
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const sideways = turn % 180 !== 0;
  // fitted to the width, but a small picture is never blown up past its own size when it is not zoomed
  const fitted = natural ? Math.min(room, sideways ? natural.h : natural.w) : room;
  const boxW = Math.max(1, Math.round(fitted * zoom));
  const boxH = natural ? Math.max(1, Math.round(boxW * (sideways ? natural.w / natural.h : natural.h / natural.w))) : 0;
  return (
    <div className="min-w-max min-h-full flex items-start justify-center" style={{ padding: GUTTER }}>
      <div className="relative shrink-0" style={natural ? { width: boxW, height: boxH } : { width: room, minHeight: "12rem" }}>
        {!natural && <Spinner block label="Loading the document…" className="min-h-0! absolute inset-0" />}
        {/* a file held in memory: there is nothing for the image optimiser to fetch */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={href}
          alt={`The original document: ${name}`}
          draggable={false}
          className="absolute left-1/2 top-1/2 max-w-none bg-white shadow-lg select-none"
          style={{
            width: natural ? (sideways ? boxH : boxW) : undefined,
            height: natural ? (sideways ? boxW : boxH) : undefined,
            transform: `translate(-50%, -50%) rotate(${turn}deg)`,
            visibility: natural ? "visible" : "hidden",
          }}
          onLoad={(e) => {
            const img = e.currentTarget;
            if (img.naturalWidth > 0 && img.naturalHeight > 0) setNatural({ w: img.naturalWidth, h: img.naturalHeight });
            else onBroken();
          }}
          onError={onBroken}
        />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// PDFs
// ---------------------------------------------------------------------------------------------------------------------
interface PageSize {
  /** At pdf.js scale 1, the way the page is meant to be read (its own rotation applied). */
  w: number;
  h: number;
}

/** No canvas is made larger than this many pixels, however far the page is zoomed (phones give up well before desktops). */
const MAX_CANVAS_PIXELS = 12_000_000;
/** Pages this far above or below what is in view are drawn ahead of time. */
const DRAW_AHEAD = "700px 0px";

function PdfPages({ blob, room, zoom, turn, scroller, pageFrom, pageTo, onPage, onBroken }: {
  blob: Blob;
  room: number;
  zoom: number;
  turn: number;
  scroller: React.RefObject<HTMLDivElement | null>;
  pageFrom: number | null;
  pageTo: number | null;
  onPage: (note: { page: number; of: number } | null) => void;
  onBroken: () => void;
}) {
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
  const [sizes, setSizes] = useState<PageSize[] | null>(null);
  const [near, setNear] = useState<ReadonlySet<number>>(() => new Set());
  const host = useRef<HTMLDivElement>(null);
  const onPageRef = useRef(onPage);
  const onBrokenRef = useRef(onBroken);
  useEffect(() => { onPageRef.current = onPage; onBrokenRef.current = onBroken; });

  // open the file and measure every page, so the whole document has its final height before anything is drawn
  useEffect(() => {
    let cancelled = false;
    let task: { destroy: () => Promise<void> } | null = null;
    void (async () => {
      try {
        const pdfjs = await import("pdfjs-dist");
        pdfjs.GlobalWorkerOptions.workerSrc = new URL("pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url).toString();
        // pdf.js takes the bytes it is given for itself, so it gets its own copy and the file in memory stays whole
        const data = await blob.arrayBuffer();
        if (cancelled) return;
        const loading = pdfjs.getDocument({ data });
        task = loading;
        const opened = await loading.promise;
        if (cancelled) return;
        const measured: PageSize[] = [];
        for (let n = 1; n <= opened.numPages; n++) {
          const page = await opened.getPage(n);
          if (cancelled) return;
          const view = page.getViewport({ scale: 1 });
          measured.push({ w: view.width, h: view.height });
        }
        setPdf(opened);
        setSizes(measured);
      } catch (e) {
        if (cancelled) return;
        console.error("[gt-bills] The PDF could not be opened.", e);
        onBrokenRef.current();
      }
    })();
    return () => {
      cancelled = true;
      void task?.destroy().catch(() => {});
    };
  }, [blob]);

  const sideways = turn % 180 !== 0;
  /** CSS pixels per pdf.js unit: the widest page fills the width at "Fit". */
  const scale = useMemo(() => {
    if (!sizes || sizes.length === 0 || room <= 0) return 0;
    const widest = Math.max(...sizes.map((s) => (sideways ? s.h : s.w)));
    return widest > 0 ? (room * zoom) / widest : 0;
  }, [sizes, room, zoom, sideways]);

  const count = sizes?.length ?? 0;
  /** The pages are on the page, each with its final size. */
  const laidOut = !!pdf && count > 0 && scale > 0;
  const first = pageFrom && pageFrom >= 1 && pageFrom <= count ? pageFrom : null;
  const last = first ? Math.max(first, Math.min(count, pageTo ?? first)) : null;
  /** Worth pointing out only when the file holds more than this bill. */
  const tagged = first !== null && last !== null && last - first + 1 < count;

  // which pages are in or near view: only those are drawn, and a page that scrolls well away is let go
  useEffect(() => {
    const root = scroller.current;
    const el = host.current;
    if (!root || !el || !laidOut) return;
    const observer = new IntersectionObserver((entries) => {
      setNear((before) => {
        const next = new Set(before);
        for (const entry of entries) {
          const n = Number((entry.target as HTMLElement).dataset.page);
          if (entry.isIntersecting) next.add(n);
          else next.delete(n);
        }
        return next;
      });
    }, { root, rootMargin: DRAW_AHEAD });
    el.querySelectorAll<HTMLElement>("[data-page]").forEach((page) => observer.observe(page));
    return () => observer.disconnect();
  }, [scroller, laidOut, count]);

  // open at this bill's first page (once per file, as soon as the pages have their sizes)
  const placed = useRef(false);
  useLayoutEffect(() => {
    if (placed.current || !laidOut) return;
    placed.current = true;
    const root = scroller.current;
    if (!root) return;
    if (first && first > 1) {
      const target = host.current?.querySelector<HTMLElement>(`[data-page="${first}"]`);
      if (target) root.scrollTop = Math.max(0, target.offsetTop - GUTTER);
    } else {
      root.scrollTop = 0;
    }
  }, [laidOut, first, scroller]);

  // zooming or turning keeps the same part of the document in the middle of the view
  const middle = useRef<{ x: number; y: number } | null>(null);
  useLayoutEffect(() => {
    const root = scroller.current;
    if (!root || !laidOut || !middle.current) return;
    root.scrollTop = middle.current.y * root.scrollHeight - root.clientHeight / 2;
    root.scrollLeft = middle.current.x * root.scrollWidth - root.clientWidth / 2;
  }, [scale, sideways, laidOut, scroller]);

  // "Page 2 of 5": the page that holds the middle of what is in view
  useEffect(() => {
    const root = scroller.current;
    const el = host.current;
    if (!root || !el || !laidOut) return;
    let frame = 0;
    const work = () => {
      frame = 0;
      const halfway = root.scrollTop + root.clientHeight / 2;
      let page = 1;
      el.querySelectorAll<HTMLElement>("[data-page]").forEach((node) => {
        if (node.offsetTop <= halfway) page = Number(node.dataset.page);
      });
      onPageRef.current({ page, of: count });
      middle.current = root.scrollHeight > 0 && root.scrollWidth > 0
        ? { x: (root.scrollLeft + root.clientWidth / 2) / root.scrollWidth, y: (root.scrollTop + root.clientHeight / 2) / root.scrollHeight }
        : null;
    };
    const onScroll = () => { if (!frame) frame = requestAnimationFrame(work); };
    work();
    root.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      root.removeEventListener("scroll", onScroll);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [scroller, laidOut, count, scale]);
  useEffect(() => () => onPageRef.current(null), []);

  if (!pdf || !sizes || !laidOut) return <Spinner block label="Loading the document…" className="min-h-0! h-full" />;

  return (
    <div ref={host} className="min-w-max flex flex-col items-center" style={{ padding: GUTTER, gap: GUTTER }}>
      {sizes.map((size, i) => {
        const n = i + 1;
        const w = Math.max(1, Math.floor((sideways ? size.h : size.w) * scale));
        const h = Math.max(1, Math.floor((sideways ? size.w : size.h) * scale));
        const mine = tagged && first !== null && last !== null && n >= first && n <= last;
        return (
          <div key={n} data-page={n} className="relative shrink-0 bg-white shadow-lg" style={{ width: w, height: h }}>
            <PdfPage pdf={pdf} number={n} width={w} height={h} scale={scale} turn={turn} draw={near.has(n)} />
            {tagged && (
              <span className={`absolute top-1.5 left-1.5 rounded px-1.5 py-0.5 text-[.72rem] font-semibold leading-tight pointer-events-none ${mine ? "bg-accent text-accent-ink" : "bg-panel text-ink-2 border border-line"}`}>
                {mine ? `This bill · page ${n}` : `Page ${n}`}
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}

/**
 * One page. Its box already has its size; this draws into it when asked to, and lets the drawing go when the page is
 * far out of view. A page that is zoomed or turned keeps its old drawing (stretched) until the new one is ready, so
 * it never flashes white.
 */
function PdfPage({ pdf, number, width, height, scale, turn, draw }: {
  pdf: PDFDocumentProxy; number: number; width: number; height: number; scale: number; turn: number; draw: boolean;
}) {
  const holder = useRef<HTMLDivElement>(null);
  const drawn = useRef<string | null>(null);

  useEffect(() => {
    const el = holder.current;
    if (!el) return;
    if (!draw) {
      // far out of view: give the memory back
      el.replaceChildren();
      drawn.current = null;
      return;
    }
    const wanted = `${width}x${height}@${turn}`;
    if (drawn.current === wanted) return;
    let cancelled = false;
    let task: RenderTask | null = null;
    // a moment's grace, so dragging the zoom or the window edge does not draw every size on the way
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const page = await pdf.getPage(number);
          if (cancelled) return;
          const viewport = page.getViewport({ scale, rotation: (page.rotate + turn) % 360 });
          const dpr = Math.min(window.devicePixelRatio || 1, 3);
          const sharp = Math.min(dpr, Math.sqrt(MAX_CANVAS_PIXELS / Math.max(1, viewport.width * viewport.height)));
          const canvas = document.createElement("canvas");
          canvas.width = Math.max(1, Math.floor(viewport.width * sharp));
          canvas.height = Math.max(1, Math.floor(viewport.height * sharp));
          canvas.className = "absolute inset-0 w-full h-full block";
          canvas.setAttribute("role", "img");
          canvas.setAttribute("aria-label", `Page ${number} of the original document`);
          task = page.render({ canvas, viewport, transform: sharp === 1 ? undefined : [sharp, 0, 0, sharp, 0, 0] });
          await task.promise;
          if (cancelled) return;
          el.replaceChildren(canvas);
          drawn.current = wanted;
        } catch (e) {
          // a cancelled drawing is the normal way out; anything else leaves the page blank and says why in the console
          if (!cancelled && !(e instanceof Error && e.name === "RenderingCancelledException")) {
            console.error(`[gt-bills] Page ${number} of the PDF could not be drawn.`, e);
          }
        }
      })();
    }, drawn.current === null ? 0 : 140);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      task?.cancel();
    };
  }, [pdf, number, width, height, scale, turn, draw]);

  return <div ref={holder} className="absolute inset-0 overflow-hidden" />;
}
