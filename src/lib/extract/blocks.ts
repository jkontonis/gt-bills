/**
 * Turns one uploaded file (PDF, scan, phone photo, saved email, text) into the content blocks sent to Claude.
 *
 * What a file is gets decided from its bytes first (a PDF starts with %PDF-, a JPEG with FF D8 FF ...) and from the
 * content type and file name second: browsers often send no type at all for .eml and .msg, phones mislabel photos,
 * and the API rejects an image whose declared type does not match its data.
 *
 * Limits come from the Claude API documentation (vision and PDF support pages, read December 2026): images up to
 * 10 MB once base64-encoded and 8000 px on a side; more than 20 images in one request brings a much lower size
 * limit; PDFs up to 600 pages and never password-protected. On top of those the app takes 25 MB per upload.
 * A file over a limit is refused here with a message staff can act on, instead of failing later at the API.
 */
import type Anthropic from "@anthropic-ai/sdk";
import { ReaderError, type ReaderInput } from "./types";

/** The blocks this module produces: text, base64 images and base64 PDFs, in the SDK's own types. */
export type ReaderBlock =
  | Anthropic.Beta.BetaTextBlockParam
  | Anthropic.Beta.BetaImageBlockParam
  | Anthropic.Beta.BetaRequestDocumentBlock;

type ImageMediaType = Anthropic.Beta.BetaBase64ImageSource["media_type"];

const MB = 1024 * 1024;
export const MAX_UPLOAD_BYTES = 25 * MB;
/** "10 MB" in the documentation, taken as the smaller of its two possible meanings. About 7.5 million bytes of picture. */
export const MAX_IMAGE_BASE64_BYTES = 10_000_000;
export const MAX_IMAGE_SIDE_PX = 8000;
export const MAX_PDF_PAGES = 600;
/** Above 20 images or PDFs in one request the API applies a stricter per-image size limit, so an email stops here. */
export const MAX_EMAIL_ATTACHMENTS = 20;
/**
 * The API refuses a request over 32 MB, and a file goes in as base64, a third bigger than the file itself, so a PDF
 * of about 23 MB already fills it. 30,000,000 bytes of blocks and text leaves room for the rest of the request (the
 * answer's form, the JSON around everything). Checked by requestTooBig before the request is made.
 */
export const MAX_REQUEST_BYTES = 30_000_000;
/** Images smaller than this inside an email are logos and signature art, never a legible invoice. */
export const MIN_EMAIL_IMAGE_BYTES = 8 * 1024;
const MAX_TEXT_FILE_CHARS = 400_000;
const MAX_EMAIL_BODY_CHARS = 60_000;
const MAX_EMAIL_DEPTH = 3; // an email attached to an email attached to an email

const IMAGE_TYPES: Record<string, ImageMediaType> = { jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp" };

type Magic = "pdf" | "jpeg" | "png" | "gif" | "webp" | "heic" | "ole" | "zip" | "tiff" | "bmp";
type Declared = "pdf" | "jpeg" | "png" | "gif" | "webp" | "heic" | "eml" | "msg" | "html" | "text" | "office" | "tiff" | "bmp";

interface FileIn {
  bytes: Uint8Array;
  contentType: string;
  fileName: string;
}

// ---------------------------------------------------------------------------------------------------------------------
// Working out what a file is
// ---------------------------------------------------------------------------------------------------------------------
const ascii = (b: Uint8Array, from: number, to: number) => String.fromCharCode(...b.subarray(from, Math.min(to, b.length)));
const startsWith = (b: Uint8Array, sig: number[], at = 0) => b.length >= at + sig.length && sig.every((v, i) => b[at + i] === v);

const HEIF_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "heim", "heis", "hevm", "hevs", "mif1", "msf1", "avif", "avis"]);

function sniff(b: Uint8Array): Magic | null {
  if (ascii(b, 0, 5) === "%PDF-") return "pdf";
  if (startsWith(b, [0xff, 0xd8, 0xff])) return "jpeg";
  if (startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "png";
  if (ascii(b, 0, 6) === "GIF87a" || ascii(b, 0, 6) === "GIF89a") return "gif";
  if (ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 12) === "WEBP") return "webp";
  if (ascii(b, 4, 8) === "ftyp" && HEIF_BRANDS.has(ascii(b, 8, 12))) return "heic";
  if (startsWith(b, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) return "ole"; // Outlook .msg, and old Word / Excel
  if (startsWith(b, [0x50, 0x4b, 0x03, 0x04])) return "zip"; // .docx / .xlsx are zip files
  if (startsWith(b, [0x49, 0x49, 0x2a, 0x00]) || startsWith(b, [0x4d, 0x4d, 0x00, 0x2a])) return "tiff";
  // "BM" alone would catch any text that starts with those letters; the reserved zeros after it settle it
  if (ascii(b, 0, 2) === "BM" && startsWith(b, [0, 0, 0, 0], 6)) return "bmp";
  if (ascii(b, 0, 1024).includes("%PDF-")) return "pdf"; // some PDFs carry a few bytes of junk before the header
  return null;
}

function extension(fileName: string): string {
  const base = fileName.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).trim().toLowerCase() : "";
}

function fromContentType(contentType: string): Declared | null {
  const ct = contentType.split(";")[0].trim().toLowerCase();
  switch (ct) {
    case "application/pdf":
    case "application/x-pdf":
      return "pdf";
    case "image/jpeg":
    case "image/jpg":
    case "image/pjpeg":
      return "jpeg";
    case "image/png":
      return "png";
    case "image/gif":
      return "gif";
    case "image/webp":
      return "webp";
    case "image/heic":
    case "image/heif":
    case "image/heic-sequence":
    case "image/heif-sequence":
    case "image/avif":
      return "heic";
    case "image/tiff":
      return "tiff";
    case "image/bmp":
      return "bmp";
    case "message/rfc822":
      return "eml";
    case "application/vnd.ms-outlook":
      return "msg";
    case "text/html":
    case "application/xhtml+xml":
      return "html";
    case "application/msword":
    case "application/vnd.ms-excel":
      return "office";
  }
  if (ct.startsWith("application/vnd.openxmlformats-officedocument.")) return "office";
  if (ct.startsWith("text/")) return "text";
  return null; // empty, application/octet-stream and anything else: go by the name and the bytes
}

function fromExtension(ext: string): Declared | null {
  switch (ext) {
    case "pdf":
      return "pdf";
    case "jpg":
    case "jpeg":
    case "jpe":
    case "jfif":
      return "jpeg";
    case "png":
      return "png";
    case "gif":
      return "gif";
    case "webp":
      return "webp";
    case "heic":
    case "heif":
    case "avif":
      return "heic";
    case "tif":
    case "tiff":
      return "tiff";
    case "bmp":
      return "bmp";
    case "eml":
      return "eml";
    case "msg":
      return "msg";
    case "html":
    case "htm":
      return "html";
    case "txt":
    case "text":
    case "csv":
      return "text";
    case "doc":
    case "docx":
    case "xls":
    case "xlsx":
    case "rtf":
    case "odt":
    case "ods":
      return "office";
  }
  return null;
}

type Kind =
  | { kind: "pdf" }
  | { kind: "image"; mediaType: ImageMediaType }
  | { kind: "eml" | "msg" | "html" | "text" }
  | { kind: "unreadable"; why: string; advice: string; heic?: true }; // `why` finishes the sentence "This file is ..."

const SAVE_AS = "Save or export it as a PDF or a JPEG and upload that instead.";

function classify(file: FileIn): Kind {
  const magic = sniff(file.bytes);
  const ext = extension(file.fileName);
  const byType = fromContentType(file.contentType);
  const byName = fromExtension(ext);
  // "text/plain" is what a browser says when it does not know better, so a telling name (.eml, .html) outranks it
  const declared = byType && byType !== "text" ? byType : byName ?? byType;

  if (magic === "pdf") return { kind: "pdf" };
  if (magic === "jpeg" || magic === "png" || magic === "gif" || magic === "webp") return { kind: "image", mediaType: IMAGE_TYPES[magic] };
  if (magic === "heic" || declared === "heic") {
    return { kind: "unreadable", heic: true, why: "a HEIC photo, which the reader cannot open", advice: "Save or export it as a JPEG or a PDF and upload that instead (on an iPhone: Settings > Camera > Formats > Most Compatible makes the camera save JPEGs)." };
  }
  if (magic === "tiff" || magic === "bmp" || declared === "tiff" || declared === "bmp") {
    return { kind: "unreadable", why: "a TIFF or BMP image, which the reader cannot open", advice: SAVE_AS };
  }
  if (magic === "ole" && (declared === "msg" || declared === null)) return { kind: "msg" };
  if (magic === "ole" || magic === "zip" || declared === "office") {
    return { kind: "unreadable", why: "a Word, Excel or zip file, which the reader cannot open", advice: SAVE_AS };
  }

  // No tell-tale bytes from here on: either it is text of some kind, or the name promises something the bytes are not.
  if (declared === "pdf") return { kind: "unreadable", why: "named as a PDF but is not one (it may be damaged or only partly downloaded)", advice: "Download or export it again and upload the new copy." };
  if (declared === "jpeg" || declared === "png" || declared === "gif" || declared === "webp") {
    return { kind: "unreadable", why: "named as a picture but is not one the reader can open (it may be damaged)", advice: SAVE_AS };
  }
  if (declared === "msg") return { kind: "unreadable", why: "named as an Outlook message but is not one (it may be damaged)", advice: "Save the email again from Outlook, or save its attachment as a PDF, and upload that." };
  if (declared === "eml") return { kind: "eml" };
  if (looksBinary(file.bytes)) {
    return { kind: "unreadable", why: `a kind of file the reader cannot open${ext ? ` (.${ext})` : ""}`, advice: "Upload a PDF, a photo (JPEG or PNG) or a saved email (.eml or .msg)." };
  }
  // A saved email passed off as plain text would otherwise go to the reader as pages of encoded attachment.
  const head = ascii(file.bytes, 0, 4096).replace(/^\xef\xbb\xbf/, ""); // minus a UTF-8 byte-order mark
  if (looksLikeEmail(head)) return { kind: "eml" };
  if (declared === "html" || /^\s*(<!doctype html|<html[\s>])/i.test(head)) return { kind: "html" };
  if (declared === "text") return { kind: "text" };
  return { kind: "unreadable", why: `a kind of file the reader does not know${ext ? ` (.${ext})` : ""}`, advice: "Upload a PDF, a photo (JPEG or PNG) or a saved email (.eml or .msg)." };
}

/** A saved email with no name to go by: mail headers from the first line down. */
function looksLikeEmail(head: string): boolean {
  return /^(Received|Return-Path|Delivered-To|From|To|Subject|Date|MIME-Version|Message-ID|Content-Type|X-[\w-]+):/i.test(head)
    && /^(From|Subject|Date|MIME-Version):/im.test(head);
}

function looksBinary(b: Uint8Array): boolean {
  if (startsWith(b, [0xff, 0xfe]) || startsWith(b, [0xfe, 0xff])) return false; // UTF-16 text has a zero in every other byte
  const n = Math.min(b.length, 8192);
  for (let i = 0; i < n; i++) if (b[i] === 0) return true;
  return false;
}

// ---------------------------------------------------------------------------------------------------------------------
// Checks against the API's limits
// ---------------------------------------------------------------------------------------------------------------------
const u16be = (b: Uint8Array, o: number) => (b[o] << 8) | b[o + 1];
const u16le = (b: Uint8Array, o: number) => b[o] | (b[o + 1] << 8);
const u24le = (b: Uint8Array, o: number) => b[o] | (b[o + 1] << 8) | (b[o + 2] << 16);
const u32be = (b: Uint8Array, o: number) => b[o] * 0x1000000 + ((b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]);

/** Width and height from the image's own header, or null when the header cannot be followed (the API then decides). */
export function imageSize(b: Uint8Array, mediaType: ImageMediaType): { width: number; height: number } | null {
  if (mediaType === "image/png") {
    return b.length >= 24 && ascii(b, 12, 16) === "IHDR" ? { width: u32be(b, 16), height: u32be(b, 20) } : null;
  }
  if (mediaType === "image/gif") {
    return b.length >= 10 ? { width: u16le(b, 6), height: u16le(b, 8) } : null;
  }
  if (mediaType === "image/webp") {
    if (b.length < 30) return null;
    const chunk = ascii(b, 12, 16);
    if (chunk === "VP8X") return { width: u24le(b, 24) + 1, height: u24le(b, 27) + 1 };
    if (chunk === "VP8 ") return startsWith(b, [0x9d, 0x01, 0x2a], 23) ? { width: u16le(b, 26) & 0x3fff, height: u16le(b, 28) & 0x3fff } : null;
    if (chunk === "VP8L") {
      if (b[20] !== 0x2f) return null;
      const bits = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24);
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    return null;
  }
  // JPEG: walk the segments to the start-of-frame, which holds the size
  let o = 2;
  while (o + 9 < b.length) {
    if (b[o] !== 0xff) return null;
    const marker = b[o + 1];
    if (marker === 0xff) { o += 1; continue; } // padding
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { o += 2; continue; } // markers with no length
    if (marker === 0xd9 || marker === 0xda) return null; // image data reached with no frame header seen
    const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrame) return { height: u16be(b, o + 5), width: u16be(b, o + 7) };
    const length = u16be(b, o + 2);
    if (length < 2) return null;
    o += 2 + length;
  }
  return null;
}

const base64Length = (byteLength: number) => 4 * Math.ceil(byteLength / 3);
const megabytes = (byteLength: number) => (byteLength / MB).toFixed(1);

function toBase64(b: Uint8Array): string {
  return Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString("base64");
}

/**
 * A name safe to show in a message or hand to the model: one line, no control characters, not endless, and no double
 * quotes, because it is always shown between a pair of them and must not be able to close them early.
 */
export function plainName(fileName: string): string {
  const s = fileName.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/"/g, "'").replace(/\s+/g, " ").trim();
  return s.length > 120 ? `${s.slice(0, 117)}...` : s || "file";
}

/** "This file" for the upload itself, "The attachment "x.pdf" in this email" for something inside an email. */
type Subject = { top: true } | { top: false; name: string };
const the = (s: Subject) => (s.top ? "This file" : `The attachment "${plainName(s.name)}" in this email`);
const sep = (s: Subject) => (s.top ? "" : " Save it from the email first.");

function imageBlock(bytes: Uint8Array, mediaType: ImageMediaType, subject: Subject): ReaderBlock {
  if (base64Length(bytes.length) > MAX_IMAGE_BASE64_BYTES) {
    throw new ReaderError(`${the(subject)} is a ${megabytes(bytes.length)} MB picture, which is too big for the reader (pictures can be up to about 7 MB).${sep(subject)} Save a smaller copy, or scan the page to PDF, and upload that.`);
  }
  const size = imageSize(bytes, mediaType);
  if (size && (size.width > MAX_IMAGE_SIDE_PX || size.height > MAX_IMAGE_SIDE_PX)) {
    throw new ReaderError(`${the(subject)} is a picture of ${size.width} x ${size.height} pixels, which is too big for the reader (the longest side can be ${MAX_IMAGE_SIDE_PX}).${sep(subject)} Save a smaller copy (or take the photo at the normal camera setting rather than the highest-resolution one) and upload that.`);
  }
  return { type: "image", source: { type: "base64", media_type: mediaType, data: toBase64(bytes) } };
}

/** `tally.pages` runs across every PDF going into the same request, because the API's page limit does too. */
function pdfBlock(bytes: Uint8Array, fileName: string, subject: Subject, tally: { pages: number }): ReaderBlock {
  // latin1 keeps one character per byte, so the PDF's own keywords can be looked for without parsing it
  const raw = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("latin1");
  if (/\/Encrypt\s*(\d+\s+\d+\s+R|<<)/.test(raw)) {
    throw new ReaderError(`${the(subject)} is a password-protected or locked PDF, which the reader cannot open.${sep(subject)} Open it, print it to PDF (Print > Save as PDF) to make an unlocked copy, and upload that.`);
  }
  // Page objects can sit inside compressed streams, where this finds none; then the API's own limit applies.
  const pages = raw.match(/\/Type\s*\/Page(?![A-Za-z])/g)?.length ?? 0;
  if (pages > MAX_PDF_PAGES) {
    throw new ReaderError(`${the(subject)} has ${pages} pages, which is more than the reader can take at once (${MAX_PDF_PAGES}).${sep(subject)} Split it into smaller PDFs and upload them separately.`);
  }
  tally.pages += pages;
  if (tally.pages > MAX_PDF_PAGES) {
    throw new ReaderError(`The PDFs attached to this email have ${tally.pages} pages between them, which is more than the reader can take at once (${MAX_PDF_PAGES}). Save them from the email and upload them separately.`);
  }
  return { type: "document", source: { type: "base64", media_type: "application/pdf", data: toBase64(bytes) }, title: plainName(fileName) };
}

// ---------------------------------------------------------------------------------------------------------------------
// Text and HTML
// ---------------------------------------------------------------------------------------------------------------------
function decodeText(b: Uint8Array): string {
  const encoding = startsWith(b, [0xff, 0xfe]) ? "utf-16le" : startsWith(b, [0xfe, 0xff]) ? "utf-16be" : "utf-8";
  return new TextDecoder(encoding).decode(b); // the decoder drops the byte-order mark itself
}

const ENTITIES: Record<string, string> = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", ndash: "-", mdash: "-", rsquo: "'", lsquo: "'", ldquo: '"', rdquo: '"', bull: "*", middot: "*", copy: "(c)", reg: "(R)", trade: "(TM)", hellip: "..." };

/** HTML as plain text: scripts and styles dropped, table cells kept apart, rows and paragraphs on their own lines. */
export function htmlToText(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|head|title)\b[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(td|th)\s*>/gi, "\t")
    .replace(/<\/(p|div|tr|li|h\d|table|blockquote)\s*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
      if (code[0] !== "#") return ENTITIES[code.toLowerCase()] ?? whole;
      const n = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : whole;
    })
    .replace(/\u00a0/g, " ")
    .replace(/[ \f\v]+/g, " ")
    .replace(/ ?\t ?/g, "\t")
    .replace(/[ \t]*\n[ \t]*/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function textFileBlock(file: FileIn, isHtml: boolean): ReaderBlock {
  const raw = decodeText(file.bytes);
  const body = (isHtml ? htmlToText(raw) : raw.replace(/\r\n?/g, "\n")).trim();
  if (!body) throw new ReaderError("This file has no text in it, so there is nothing to read. Check that the right file was uploaded.");
  if (body.length > MAX_TEXT_FILE_CHARS) {
    throw new ReaderError("This file holds too much text for the reader to take at once. Save the invoice on its own as a PDF and upload that.");
  }
  return { type: "text", text: `${isHtml ? "WEB PAGE" : "TEXT FILE"} "${plainName(file.fileName)}"\n\n${body}` };
}

// ---------------------------------------------------------------------------------------------------------------------
// Emails (.eml through postal-mime, Outlook .msg through msgreader)
// ---------------------------------------------------------------------------------------------------------------------
interface MailPart {
  fileName: string;
  contentType: string;
  bytes: Uint8Array;
}
interface Mail {
  from: string;
  subject: string;
  date: string;
  body: string;
  parts: MailPart[];
}

/** Counts across a whole email, nested emails included. */
interface EmailTally {
  attachments: number;
  pages: number; // PDF pages so far
  heic: string[]; // HEIC photos met on the way, in case nothing readable turns up
}

/**
 * True for postal-mime's refusal of an email past one of its limits (version 4.1 on gives every error a code): headers
 * of more than 2 MB in all (each line counting for 64 bytes at least), more than 10,000 parts, or parts nested more
 * than 256 deep. An ordinary email comes nowhere near them; one built to tie the server up does.
 */
function pastMailLimit(e: unknown): boolean {
  const code = e !== null && typeof e === "object" ? (e as { code?: unknown }).code : undefined;
  return typeof code === "string" && code.startsWith("EMAX");
}

async function parseEml(bytes: Uint8Array): Promise<Mail> {
  // postal-mime 4.0.8 or later: before it, a header of many joinable encoded words took time that grew with the
  // square of their number (GHSA-f2hq-32vh-53cc). Its limits are left at their defaults (see pastMailLimit).
  const { default: PostalMime } = await import("postal-mime");
  const mail = await PostalMime.parse(bytes);
  const from = mail.from ? `${mail.from.name || ""} <${mail.from.address || ""}>`.trim() : "";
  const parts: MailPart[] = (mail.attachments || []).map((a, i) => ({
    fileName: a.filename || `attachment ${i + 1}`,
    contentType: a.mimeType || "",
    bytes: typeof a.content === "string" ? new TextEncoder().encode(a.content) : new Uint8Array(a.content),
  }));
  return { from, subject: mail.subject || "", date: mail.date || "", body: (mail.text || "").trim() || htmlToText(mail.html || ""), parts };
}

async function parseMsg(bytes: Uint8Array): Promise<Mail> {
  const { default: MsgReader } = await import("@kenjiuno/msgreader");
  const copy = new Uint8Array(bytes); // msgreader wants an ArrayBuffer that holds exactly this file
  const reader = new MsgReader(copy.buffer);
  const data = reader.getFileData();
  if (data.dataType !== "msg" || data.error) throw new Error(data.error || "not an Outlook message");
  const address = data.senderSmtpAddress || data.senderEmail || "";
  const html = data.bodyHtml || (data.html ? new TextDecoder().decode(data.html) : "");
  // Old Word and Excel files share the container format and come through msgreader as a message with nothing in it.
  const hasAnything = data.messageClass || data.subject || data.body || html || data.senderName || address
    || data.attachments?.length || data.recipients?.length;
  if (!hasAnything) throw new Error("no Outlook message found in the file");
  const parts: MailPart[] = [];
  (data.attachments || []).forEach((meta, i) => {
    const fallbackName = `attachment ${i + 1}${meta.innerMsgContent ? ".msg" : ""}`;
    let bytes: Uint8Array;
    let name = meta.fileName || meta.name || "";
    try {
      const att = reader.getAttachment(meta);
      bytes = att.content;
      name = meta.innerMsgContent ? att.fileName || name : name || att.fileName;
    } catch {
      bytes = new Uint8Array(0); // listed for the reader as an attachment that could not be opened
    }
    parts.push({
      fileName: name || fallbackName,
      contentType: meta.innerMsgContent ? "application/vnd.ms-outlook" : meta.attachMimeTag || "",
      bytes,
    });
  });
  return {
    from: data.senderName || address ? `${data.senderName || ""} <${address}>`.trim() : "",
    subject: data.subject || "",
    date: data.messageDeliveryTime || data.clientSubmitTime || "",
    body: (data.body || "").trim() || htmlToText(html),
    parts,
  };
}

/**
 * When an email was sent, in Melbourne time. Mail libraries hand the time over in UTC, where a morning email shows
 * the day before, and the reader should not have to do that sum to make sense of "sent the day after the invoice".
 */
function mailDate(raw: string): string {
  const when = new Date(raw);
  if (!raw.trim() || Number.isNaN(when.getTime())) return plainName(raw || "not shown");
  const local = new Intl.DateTimeFormat("en-AU", {
    timeZone: "Australia/Melbourne", weekday: "long", day: "numeric", month: "long", year: "numeric", hour: "numeric", minute: "2-digit",
  }).format(when);
  return `${local} (Melbourne time)`;
}

async function emailBlocks(file: FileIn, kind: "eml" | "msg", depth: number, tally: EmailTally): Promise<ReaderBlock[]> {
  const top = depth === 0;
  let mail: Mail;
  try {
    mail = kind === "eml" ? await parseEml(file.bytes) : await parseMsg(file.bytes);
  } catch (e) {
    const which = top ? "This email file" : `The email "${plainName(file.fileName)}" attached to this email`;
    if (pastMailLimit(e)) {
      throw new ReaderError(`${which} is put together in a way the reader will not open: it is far bigger or more layered inside than any ordinary email. Save the invoice itself as a PDF and upload that instead.`, e);
    }
    throw new ReaderError(`${which} could not be opened (it may be damaged, or not an email at all). Save the invoice itself as a PDF and upload that instead.`, e);
  }

  // The mail parser takes almost anything without complaint; a "message" with no sender, subject, text or
  // attachment was never an email.
  if (!mail.from && !mail.subject && !mail.body && !mail.parts.length) {
    throw new ReaderError(`${top ? "This file was uploaded as a saved email but has no email in it" : `The email "${plainName(file.fileName)}" attached to this email has nothing in it`}. Save the invoice itself as a PDF and upload that instead.`);
  }

  const listing: string[] = [];
  const attached: ReaderBlock[] = [];
  for (const part of mail.parts) {
    const name = plainName(part.fileName);
    if (part.bytes.length === 0) {
      listing.push(`- ${name}: NOT SHOWN TO YOU (it is empty or could not be opened)`);
      continue;
    }
    const what = classify(part);
    if (what.kind === "image" && part.bytes.length < MIN_EMAIL_IMAGE_BYTES) {
      listing.push(`- ${name}: small picture (a logo or signature), left out`);
      continue;
    }
    if (what.kind === "pdf" || what.kind === "image") {
      tally.attachments += 1;
      if (tally.attachments > MAX_EMAIL_ATTACHMENTS) {
        throw new ReaderError(`This email has more than ${MAX_EMAIL_ATTACHMENTS} attachments, which is more than the reader can take at once. Save the invoices from the email as separate files and upload those.`);
      }
      const subject: Subject = { top: false, name: part.fileName };
      const block = what.kind === "pdf" ? pdfBlock(part.bytes, part.fileName, subject, tally) : imageBlock(part.bytes, what.mediaType, subject);
      listing.push(`- ${name}: ${what.kind === "pdf" ? "PDF" : "picture"}, shown below as attachment ${tally.attachments}`);
      attached.push({ type: "text", text: `ATTACHMENT ${tally.attachments}: "${name}"` }, block);
      continue;
    }
    if ((what.kind === "eml" || what.kind === "msg") && depth + 1 < MAX_EMAIL_DEPTH) {
      listing.push(`- ${name}: an attached email, shown below`);
      attached.push(...(await emailBlocks(part, what.kind, depth + 1, tally)));
      continue;
    }
    if (what.kind === "unreadable") {
      if (what.heic) tally.heic.push(name);
      listing.push(`- ${name}: NOT SHOWN TO YOU (it is ${what.why})`);
      continue;
    }
    listing.push(`- ${name}: NOT SHOWN TO YOU (${what.kind === "eml" || what.kind === "msg" ? "an email nested too deeply" : "a text attachment"})`);
  }

  let body = mail.body.replace(/\r\n?/g, "\n");
  if (body.length > MAX_EMAIL_BODY_CHARS) {
    // Said in so many words, so the reader can tell the reviewer the body was not complete.
    body = `${body.slice(0, MAX_EMAIL_BODY_CHARS)}\n[THE REST OF THIS EMAIL'S TEXT WAS LEFT OUT BECAUSE IT IS VERY LONG]`;
  }
  const header = [
    `${top ? "EMAIL" : "ATTACHED EMAIL"} "${plainName(file.fileName)}"`,
    `From: ${mail.from ? plainName(mail.from) : "not shown"}`,
    `Subject: ${mail.subject ? plainName(mail.subject) : "not shown"}`,
    `Sent: ${mailDate(mail.date)}`,
    listing.length ? `Attachments:\n${listing.join("\n")}` : "Attachments: none",
  ].join("\n");
  return [{ type: "text", text: `${header}\n\n${body || "(the email has no text of its own)"}` }, ...attached];
}

// ---------------------------------------------------------------------------------------------------------------------
// The size of the whole request
// ---------------------------------------------------------------------------------------------------------------------
/** Any block the request carries: the file's own, the markers around them and the system prompt's. */
type AnyBlock = ReaderBlock | Anthropic.Beta.BetaTextBlockParam;

/** About how many bytes the blocks take up in the request: base64 data as it is, text as UTF-8. */
export function requestBytes(blocks: readonly AnyBlock[]): number {
  let total = 0;
  for (const block of blocks) {
    if (block.type === "text") total += Buffer.byteLength(block.text, "utf8");
    else if (block.source.type === "base64") total += block.source.data.length;
    else if (block.source.type === "text") total += Buffer.byteLength(block.source.data, "utf8");
    if (block.type === "document" && block.title) total += Buffer.byteLength(block.title, "utf8");
  }
  return total;
}

/**
 * A ReaderError when the request would be over the API's size limit, else null. A file between about 21 MB and the
 * 25 MB upload limit gets here: it is under the upload limit, but too big once it is packed into the request, and
 * the API would turn it away every time. `fileBytes` is the size of the uploaded file, for the message.
 */
export function requestTooBig(blocks: readonly AnyBlock[], fileBytes: number, opts: { email?: boolean; extraBytes?: number } = {}): ReaderError | null {
  const size = requestBytes(blocks) + (opts.extraBytes ?? 0);
  if (size <= MAX_REQUEST_BYTES) return null;
  // the largest file that fits, said the way the upload screen says sizes
  const fits = ((MAX_REQUEST_BYTES * 3) / 4 / MB).toFixed(0);
  const what = opts.email ? `This email and its attachments come to ${megabytes(fileBytes)} MB` : `This file is ${megabytes(fileBytes)} MB`;
  const advice = opts.email
    ? "Save the attachments from the email and upload them one at a time. A large scan can also be scanned again at a lower resolution (200 dpi is plenty), which makes it much smaller."
    : "Split the PDF into smaller files (a few pages each) and upload those, or scan it again at a lower resolution (200 dpi is plenty), which makes it much smaller.";
  return new ReaderError(`${what}, which is too big for the reader to take in one go (it can take files up to about ${fits} MB). ${advice}`, { requestBytes: size, limit: MAX_REQUEST_BYTES });
}

// ---------------------------------------------------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------------------------------------------------
/**
 * The content blocks for one uploaded file, in the order the model should read them.
 * Throws a ReaderError (safe to show to staff) for anything that cannot be read or is over a limit.
 */
export async function fileToBlocks(input: ReaderInput): Promise<ReaderBlock[]> {
  const file: FileIn = { bytes: input.bytes, contentType: input.contentType || "", fileName: input.fileName || "" };
  if (!file.bytes || file.bytes.length === 0) {
    throw new ReaderError("This file is empty, so there is nothing to read. Check that it saved or downloaded properly and upload it again.");
  }
  if (file.bytes.length > MAX_UPLOAD_BYTES) {
    throw new ReaderError(`This file is ${megabytes(file.bytes.length)} MB, which is over the 25 MB the reader can take. Scan at a lower quality or split it into smaller files, and upload those.`);
  }

  const what = classify(file);
  switch (what.kind) {
    case "pdf":
      return [pdfBlock(file.bytes, file.fileName, { top: true }, { pages: 0 })];
    case "image":
      return [imageBlock(file.bytes, what.mediaType, { top: true })];
    case "html":
      return [textFileBlock(file, true)];
    case "text":
      return [textFileBlock(file, false)];
    case "unreadable":
      throw new ReaderError(`This file is ${what.why}. ${what.advice}`);
    case "eml":
    case "msg": {
      const tally: EmailTally = { attachments: 0, pages: 0, heic: [] };
      const blocks = await emailBlocks(file, what.kind, 0, tally);
      // A photo taken on an iPhone and mailed in is the usual way a HEIC arrives; with nothing else to read, say so.
      if (tally.attachments === 0 && tally.heic.length) {
        throw new ReaderError(`The photo attached to this email ("${tally.heic[0]}") is a HEIC photo, which the reader cannot open. Save it from the email, export it as a JPEG or a PDF, and upload that instead.`);
      }
      return blocks;
    }
  }
}
