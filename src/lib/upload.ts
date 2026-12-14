/**
 * Everything the browser needs to know about adding a file: what is accepted, why a file is turned away, where it is
 * stored, and how a large phone photo is made smaller first. Client-safe: no Node imports.
 *
 * How to use it (the order matters):
 *
 *   import { ACCEPT_ATTR, STORAGE_BUCKET, describeRejection, prepareImage, makeStoragePath, contentTypeFor } from "@/lib/upload";
 *
 *   <input type="file" multiple accept={ACCEPT_ATTR} />
 *
 *   const reason = describeRejection(file);            // 1. a plain sentence to show, or null when the file is fine
 *   if (reason) { ...show it and skip this file... }
 *   const ready = await prepareImage(file);            // 2. shrinks a big photo; every other file comes back untouched
 *   const path = makeStoragePath(ready, new Date());   // 3. "2026/12/<uuid>-Invoice-123.pdf" (Melbourne's year and month)
 *   const contentType = contentTypeFor(ready);         // 4. never empty, even when the browser gives no type
 *   await supabaseBrowser().storage.from(STORAGE_BUCKET).upload(path, ready, { contentType, upsert: false });
 *   await api<RegisterDocumentResponse>("/api/documents", { body: { storage_path: path, file_name: ready.name, content_type: contentType, size_bytes: ready.size } });
 *
 * Always register `ready` (the prepared file), not the original: its name, size and type are the ones that match the
 * bytes in storage.
 *
 * The "Add invoices" button in the header (components/shell/Nav) asks for the file picker with the window event
 * PICK_FILES_EVENT ("gt-bills:pick-files"). The inbox, which owns the <input type="file">, answers it in one line:
 *
 *   useEffect(() => onPickFilesRequested(() => inputRef.current?.click()), []);
 *
 * That listens for the event (the button was pressed on the inbox) and also opens the picker straight away when the
 * button was pressed on another page a moment ago and the header has just brought the person here. The two halves are
 * exported too (PICK_FILES_EVENT, takePendingPick) for an uploader that needs to do it by hand.
 *
 * While files are dragged over the window, put the class "dropzone-active" on <body> (as the PO tracker does): the
 * stylesheet then covers the page with "Drop invoices here".
 */

/** The private storage bucket the originals go in. */
export const STORAGE_BUCKET = "bill-documents";

/** Largest file accepted: 25 MB. */
export const MAX_FILE_BYTES = 25 * 1024 * 1024;

/** A photo above this size, or with a side longer than MAX_IMAGE_EDGE, is made smaller before it is uploaded. */
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
export const MAX_IMAGE_EDGE = 3000;
const JPEG_QUALITY = 0.85;

/** Accepted file extensions (lower case, with the dot) and the content type each one stands for. */
export const ACCEPTED_TYPES: Readonly<Record<string, string>> = {
  ".pdf": "application/pdf",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".eml": "message/rfc822",
  ".msg": "application/vnd.ms-outlook",
};

export const ACCEPTED_EXTENSIONS: readonly string[] = Object.keys(ACCEPTED_TYPES);
export const ACCEPTED_MIME_TYPES: readonly string[] = Array.from(new Set(Object.values(ACCEPTED_TYPES)));

/** For <input type="file" accept={ACCEPT_ATTR}>. */
export const ACCEPT_ATTR: string = [...ACCEPTED_EXTENSIONS, ...ACCEPTED_MIME_TYPES].join(",");

/** Short wording for a drop zone or a help line. */
export const ACCEPTED_SUMMARY = "PDF, photo (JPEG, PNG, WebP or GIF) or saved email (.eml or .msg), up to 25 MB each";

/** The window event the header's "Add invoices" button fires to ask the inbox for its file picker. */
export const PICK_FILES_EVENT = "gt-bills:pick-files";

// --- the "Add invoices" hand-off between the header and the inbox ---------------------------------------------------

let pickRequestedAt = 0;
/** A browser only lets a page open the file picker for a few seconds after a click, so the request does not keep. */
const PICK_KEEPS_MS = 4000;

/** Header only: remember that "Add invoices" was pressed on a page that has no file picker, before going to the inbox. */
export function markPendingPick(): void {
  pickRequestedAt = Date.now();
}

/**
 * Inbox: call once when the uploader mounts. True (one time only) when "Add invoices" was pressed on another page
 * within the last few seconds, which means the picker should open straight away.
 */
export function takePendingPick(): boolean {
  const fresh = pickRequestedAt > 0 && Date.now() - pickRequestedAt < PICK_KEEPS_MS;
  pickRequestedAt = 0;
  return fresh;
}

/**
 * Inbox: call inside an effect, with the function that opens the file picker; it returns the effect's clean-up.
 * `openPicker` runs each time "Add invoices" is pressed in the header while the inbox is on screen, and once straight
 * away when the button was pressed on another page within the last few seconds.
 */
export function onPickFilesRequested(openPicker: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onEvent = () => {
    pickRequestedAt = 0;
    openPicker();
  };
  window.addEventListener(PICK_FILES_EVENT, onEvent);
  if (takePendingPick()) openPicker();
  return () => window.removeEventListener(PICK_FILES_EVENT, onEvent);
}

// --- names and types --------------------------------------------------------------------------------------------------

/** The extension of a file name, lower case with the dot (".pdf"), or "" when there is none. */
export function extensionOf(fileName: string): string {
  const m = /\.([A-Za-z0-9]{1,10})$/.exec(fileName.trim());
  return m ? `.${m[1].toLowerCase()}` : "";
}

/** Other spellings browsers and mail programs use for the accepted types. */
const MIME_ALIASES: Readonly<Record<string, string>> = {
  "image/jpg": "image/jpeg",
  "image/pjpeg": "image/jpeg",
  "image/x-png": "image/png",
  "application/x-pdf": "application/pdf",
  "application/acrobat": "application/pdf",
  "application/vnd.ms-outlook-msg": "application/vnd.ms-outlook",
  "application/x-msg": "application/vnd.ms-outlook",
};

function cleanMime(type: string | null | undefined): string {
  const t = (type || "").split(";")[0].trim().toLowerCase();
  return MIME_ALIASES[t] ?? t;
}

/**
 * The content type to store and register for a file. The browser's own answer is used when it names an accepted
 * type; otherwise the extension decides (Windows often gives no type at all for .msg and .eml files).
 */
export function contentTypeFor(file: File): string {
  const fromBrowser = cleanMime(file.type);
  if (ACCEPTED_MIME_TYPES.includes(fromBrowser)) return fromBrowser;
  const fromName = ACCEPTED_TYPES[extensionOf(file.name)];
  if (fromName) return fromName;
  return fromBrowser || "application/octet-stream";
}

function isAccepted(file: File): boolean {
  return ACCEPTED_MIME_TYPES.includes(contentTypeFor(file));
}

/** "3.4 MB", "820 KB". */
export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  const mb = bytes / (1024 * 1024);
  return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)} MB`;
}

const HEIC_TYPES = ["image/heic", "image/heif", "image/heic-sequence", "image/heif-sequence"];
const OFFICE_EXTENSIONS = [".doc", ".docx", ".xls", ".xlsx", ".xlsm", ".csv", ".rtf", ".odt", ".ods", ".pages", ".numbers", ".txt", ".htm", ".html"];
const ARCHIVE_EXTENSIONS = [".zip", ".rar", ".7z", ".gz", ".tar"];
const OTHER_IMAGE_EXTENSIONS = [".tif", ".tiff", ".bmp", ".svg", ".avif"];

/**
 * Why this file cannot be added, as a complete sentence for staff, or null when it is fine. Check every file with
 * this before anything is uploaded.
 */
export function describeRejection(file: File): string | null {
  const name = file.name || "This file";
  const ext = extensionOf(file.name);
  const type = cleanMime(file.type);

  if (file.size === 0) return `${name} is empty. Check the file opens on your computer, then add it again.`;

  if (HEIC_TYPES.includes(type) || ext === ".heic" || ext === ".heif") {
    return `${name} is a HEIC photo (the format iPhones use), which cannot be read here. Send the photo as a JPEG or save it as a PDF, then add that instead.`;
  }

  if (!isAccepted(file)) {
    if (OFFICE_EXTENSIONS.includes(ext)) return `${name} cannot be read here. Save or print it as a PDF, then add the PDF.`;
    if (ARCHIVE_EXTENSIONS.includes(ext)) return `${name} is a zipped folder. Unzip it on your computer and add the files inside it.`;
    if (OTHER_IMAGE_EXTENSIONS.includes(ext) || type.startsWith("image/")) return `${name} is a kind of picture that cannot be read here. Save it as a JPEG, PNG or PDF, then add that instead.`;
    return `${name} is not a kind of file that can be read here. Add a PDF, a photo (JPEG, PNG, WebP or GIF) or a saved email (.eml or .msg).`;
  }

  if (file.size > MAX_FILE_BYTES) {
    return `${name} is ${formatFileSize(file.size)}, and the largest file that can be added is 25 MB. Scan it again at a lower quality, or split it into smaller files.`;
  }

  return null;
}

/**
 * A file name that is safe as a storage path: letters, digits, dot, dash and underscore only, at most 80 characters,
 * with the extension kept (lower case). Anything else becomes a dash. A name with no extension gets the one for
 * `contentType` when that is an accepted type.
 */
export function safeFileName(fileName: string, contentType?: string): string {
  const MAX = 80;
  const plain = fileName
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "") // accents: "é" is kept as "e"
    .trim();
  let ext = extensionOf(plain);
  let base = ext ? plain.slice(0, plain.length - ext.length) : plain;
  if (!ext && contentType) {
    const found = ACCEPTED_EXTENSIONS.find((e) => ACCEPTED_TYPES[e] === cleanMime(contentType));
    if (found) ext = found;
  }
  base = base
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/^[-._]+|[-._]+$/g, "");
  if (!base) base = "file";
  base = base.slice(0, Math.max(1, MAX - ext.length)).replace(/[-._]+$/g, "") || "file";
  return `${base}${ext}`;
}

/**
 * Where a file goes in the bucket: "yyyy/mm/<uuid>-<safe-file-name>". The year and month are Melbourne's at `now`
 * (the same rule the server uses for documents that arrive by email, see lib/storage), so the folders line up with
 * what the office calls "December". The uuid makes every path unique, so the same file name never overwrites another.
 */
export function makeStoragePath(file: File, now: Date): string {
  const { yyyy, mm } = melbourneYearMonth(now);
  return `${yyyy}/${mm}/${newUuid()}-${safeFileName(file.name, contentTypeFor(file))}`;
}

function melbourneYearMonth(now: Date): { yyyy: string; mm: string } {
  try {
    const parts = new Intl.DateTimeFormat("en-AU", { timeZone: "Australia/Melbourne", year: "numeric", month: "2-digit" }).formatToParts(now);
    const yyyy = parts.find((p) => p.type === "year")?.value ?? "";
    const mm = parts.find((p) => p.type === "month")?.value ?? "";
    if (/^\d{4}$/.test(yyyy) && /^\d{2}$/.test(mm)) return { yyyy, mm };
  } catch {
    // a browser without time zone data: fall through to UTC
  }
  return { yyyy: String(now.getUTCFullYear()).padStart(4, "0"), mm: String(now.getUTCMonth() + 1).padStart(2, "0") };
}

/** crypto.randomUUID(), with a stand-in for the one place it is missing: a page opened over plain http on the office network. */
function newUuid(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40; // version 4
  b[8] = (b[8] & 0x3f) | 0x80; // variant 1
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// --- photos -----------------------------------------------------------------------------------------------------------

type Drawable = { source: CanvasImageSource; width: number; height: number; release: () => void };

async function decode(file: File): Promise<Drawable> {
  if (typeof createImageBitmap === "function") {
    try {
      // "from-image" turns a phone photo the right way up before it is drawn
      const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
      return { source: bitmap, width: bitmap.width, height: bitmap.height, release: () => bitmap.close() };
    } catch {
      // some browsers cannot decode from a file this way: fall through to an <img>
    }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.decoding = "async";
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error("The picture could not be opened."));
      img.src = url;
    });
    return { source: img, width: img.naturalWidth, height: img.naturalHeight, release: () => URL.revokeObjectURL(url) };
  } catch (e) {
    URL.revokeObjectURL(url);
    throw e;
  }
}

/**
 * Makes a big photo small enough to upload and read quickly. A JPEG or PNG that is larger than 4 MB, or wider or
 * taller than 3000 pixels, comes back as a JPEG (quality 0.85) no more than 3000 pixels on its long edge. The name is
 * kept; only a PNG's extension changes to .jpg, so that the name, the type and the contents agree. Every other file,
 * and any photo the browser cannot redraw, comes back untouched. Never throws.
 */
export async function prepareImage(file: File): Promise<File> {
  const type = contentTypeFor(file);
  if (type !== "image/jpeg" && type !== "image/png") return file;
  if (typeof document === "undefined") return file;

  let drawable: Drawable | null = null;
  try {
    drawable = await decode(file);
    const { width, height } = drawable;
    if (!width || !height) return file;

    const longEdge = Math.max(width, height);
    const tooBig = file.size > MAX_IMAGE_BYTES;
    const tooWide = longEdge > MAX_IMAGE_EDGE;
    if (!tooBig && !tooWide) return file;

    const scale = tooWide ? MAX_IMAGE_EDGE / longEdge : 1;
    const w = Math.max(1, Math.round(width * scale));
    const h = Math.max(1, Math.round(height * scale));

    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return file;
    // paper white behind a see-through PNG, which would otherwise turn black as a JPEG
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, w, h);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(drawable.source, 0, 0, w, h);

    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", JPEG_QUALITY));
    canvas.width = 0;
    canvas.height = 0;
    if (!blob || blob.size === 0 || blob.type !== "image/jpeg") return file;
    // same dimensions and no saving: the original is the better copy
    if (!tooWide && blob.size >= file.size) return file;

    const ext = extensionOf(file.name);
    const name = type === "image/png" || (ext !== ".jpg" && ext !== ".jpeg")
      ? `${ext ? file.name.slice(0, file.name.length - ext.length) : file.name}.jpg`
      : file.name;
    return new File([blob], name, { type: "image/jpeg", lastModified: file.lastModified });
  } catch {
    return file;
  } finally {
    drawable?.release();
  }
}
