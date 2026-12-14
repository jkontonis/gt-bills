/**
 * What the reader's tests share: a tiny local stand-in for the Claude API's POST /v1/messages (answering in the same
 * streaming format, so the real SDK is what talks to it), sample files built from their tell-tale bytes, and a
 * sample answer. Nothing here ever leaves this machine.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import Anthropic from "@anthropic-ai/sdk";
import { burn, type Entry } from "@kenjiuno/msgreader/lib/Burner";
import { TypeEnum } from "@kenjiuno/msgreader/lib/Reader";
import type { ReaderContext, ReaderInput } from "@/lib/extract";

// ---------------------------------------------------------------------------------------------------------------------
// The stand-in API
// ---------------------------------------------------------------------------------------------------------------------
export interface SeenRequest {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  // deliberately loose: the tests look inside whatever JSON the SDK actually sent
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: any;
}

export type FakeBlock =
  | { type: "thinking"; thinking: string }
  | { type: "text"; text: string }
  | { type: "fallback"; from: string; to: string };

export type Reply =
  /** An ordinary streamed answer. `model` is what the API says wrote it (the requested model when left out). */
  | { kind: "message"; blocks: FakeBlock[]; stop_reason?: string; stop_details?: unknown; model?: string }
  /** An error before any answer, as an HTTP status with the API's JSON error body. */
  | { kind: "http_error"; status: number; type: string; error_code?: string }
  /** An error after the stream has started (HTTP 200 already sent). */
  | { kind: "stream_error"; type: string }
  /** The connection drops after the first event. */
  | { kind: "cut_off" }
  /** The server takes the request and never answers. */
  | { kind: "hang" };

export interface FakeApi {
  baseURL: string;
  requests: SeenRequest[];
  /** What the next request gets. Stays until changed. */
  reply: Reply;
  close(): Promise<void>;
}

/** Wording that must never reach a staff-facing message: it stands in for whatever the API might say. */
export const API_WORDING = "raw wording from the API mentioning key sk-ant-do-not-show";

function event(res: http.ServerResponse, name: string, data: unknown): void {
  res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
}

function streamMessage(res: http.ServerResponse, reply: Extract<Reply, { kind: "message" }>, requestedModel: string): void {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", "request-id": "req_test" });
  event(res, "message_start", {
    type: "message_start",
    message: {
      id: "msg_test", type: "message", role: "assistant", model: reply.model ?? requestedModel, content: [],
      stop_reason: null, stop_sequence: null, stop_details: null, usage: { input_tokens: 1200, output_tokens: 1 },
    },
  });
  reply.blocks.forEach((block, index) => {
    if (block.type === "thinking") {
      event(res, "content_block_start", { type: "content_block_start", index, content_block: { type: "thinking", thinking: "", signature: "" } });
      event(res, "content_block_delta", { type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: block.thinking } });
      event(res, "content_block_delta", { type: "content_block_delta", index, delta: { type: "signature_delta", signature: "c2lnbmF0dXJl" } });
    } else if (block.type === "text") {
      event(res, "content_block_start", { type: "content_block_start", index, content_block: { type: "text", text: "" } });
      // in pieces that split the JSON mid-token, the way a real stream does
      for (let at = 0; at < block.text.length; at += 41) {
        event(res, "content_block_delta", { type: "content_block_delta", index, delta: { type: "text_delta", text: block.text.slice(at, at + 41) } });
      }
    } else {
      event(res, "content_block_start", {
        type: "content_block_start", index,
        content_block: { type: "fallback", from: { model: block.from }, to: { model: block.to }, trigger: { type: "refusal", category: null } },
      });
    }
    event(res, "content_block_stop", { type: "content_block_stop", index });
  });
  event(res, "message_delta", {
    type: "message_delta",
    delta: { stop_reason: reply.stop_reason ?? "end_turn", stop_sequence: null, stop_details: reply.stop_details ?? null },
    usage: { output_tokens: 250 },
  });
  event(res, "message_stop", { type: "message_stop" });
  res.end();
}

export async function startFakeApi(): Promise<FakeApi> {
  const requests: SeenRequest[] = [];
  const api: FakeApi = {
    baseURL: "",
    requests,
    reply: { kind: "message", blocks: [] },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const path = (req.url ?? "").split("?")[0];
      let body: unknown = null;
      try {
        body = JSON.parse(raw);
      } catch {
        body = raw;
      }
      requests.push({ method: req.method ?? "", path, headers: req.headers, body });

      if (req.method !== "POST" || path !== "/v1/messages") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: "no such route in the stand-in" } }));
        return;
      }
      const reply = api.reply;
      switch (reply.kind) {
        case "message":
          streamMessage(res, reply, (body as { model?: string } | null)?.model ?? "unknown");
          return;
        case "http_error":
          res.writeHead(reply.status, { "content-type": "application/json", "request-id": "req_test" });
          res.end(JSON.stringify({
            type: "error",
            error: { type: reply.type, message: API_WORDING, ...(reply.error_code ? { details: { error_code: reply.error_code } } : {}) },
            request_id: "req_test",
          }));
          return;
        case "stream_error":
          res.writeHead(200, { "content-type": "text/event-stream" });
          event(res, "error", { type: "error", error: { type: reply.type, message: API_WORDING } });
          res.end();
          return;
        case "cut_off":
          res.writeHead(200, { "content-type": "text/event-stream" });
          event(res, "ping", { type: "ping" });
          res.end();
          return;
        case "hang":
          return; // the client's own timeout ends it
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  api.baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return api;
}

/** The real SDK, pointed at the stand-in. No retries, so a 429 or 529 comes straight back instead of after a wait. */
export function clientFor(api: FakeApi, options: { timeout?: number } = {}): Anthropic {
  return new Anthropic({ apiKey: "test", baseURL: api.baseURL, maxRetries: 0, ...options });
}

// ---------------------------------------------------------------------------------------------------------------------
// Sample files
// ---------------------------------------------------------------------------------------------------------------------
const enc = new TextEncoder();
export const bytesOf = (s: string) => enc.encode(s);
export const base64Of = (b: Uint8Array) => Buffer.from(b).toString("base64");

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** Enough of a PDF to be recognised as one. `inside` is put in its body (for an /Encrypt entry, extra pages ...). */
export function pdfBytes(inside = ""): Uint8Array {
  return bytesOf(`%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Count 1 /Kids [3 0 R] >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R >>\nendobj\n${inside}\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n`);
}

/** A JPEG header saying the picture is `width` x `height`, padded out to `size` bytes. */
export function jpegBytes(width = 1200, height = 1600, size = 0): Uint8Array {
  const head = Uint8Array.from([
    0xff, 0xd8, // start of image
    0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, // JFIF
    0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, // frame
    0xff, 0xd9, // end of image
  ]);
  return size > head.length ? concat(head, new Uint8Array(size - head.length)) : head;
}

/** A PNG header saying the picture is `width` x `height`. */
export function pngBytes(width = 64, height = 64, size = 0): Uint8Array {
  const u32 = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
  const head = Uint8Array.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, ...u32(width), ...u32(height), 0x08, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  ]);
  return size > head.length ? concat(head, new Uint8Array(size - head.length)) : head;
}

/** The first bytes of an iPhone HEIC photo. */
export function heicBytes(): Uint8Array {
  return concat(Uint8Array.from([0x00, 0x00, 0x00, 0x18]), bytesOf("ftypheic"), new Uint8Array(4), bytesOf("mif1heic"), new Uint8Array(64));
}

export interface MailAttachment {
  fileName: string;
  contentType: string;
  bytes: Uint8Array;
  /** An inline picture (a logo in the signature) rather than an attached file. */
  inline?: boolean;
}

function mimeFile(a: MailAttachment, index: number): string {
  const body = base64Of(a.bytes).replace(/(.{76})/g, "$1\r\n");
  return [
    `Content-Type: ${a.contentType}; name="${a.fileName}"`,
    "Content-Transfer-Encoding: base64",
    a.inline ? `Content-Disposition: inline; filename="${a.fileName}"` : `Content-Disposition: attachment; filename="${a.fileName}"`,
    ...(a.inline ? [`Content-ID: <part${index}@example.test>`] : []),
    "",
    body,
  ].join("\r\n");
}

/** A saved email (.eml): plain text and HTML bodies, inline pictures beside the HTML, then the attached files. */
export function emlBytes(mail: { from: string; subject: string; date: string; text: string; attachments: MailAttachment[] }): Uint8Array {
  const inline = mail.attachments.filter((a) => a.inline);
  const attached = mail.attachments.filter((a) => !a.inline);
  const alternative = [
    "Content-Type: multipart/alternative; boundary=\"alt\"",
    "",
    "--alt",
    "Content-Type: text/plain; charset=utf-8",
    "",
    mail.text,
    "--alt",
    "Content-Type: text/html; charset=utf-8",
    "",
    `<html><body><p>${mail.text}</p>${inline.map((_, i) => `<img src="cid:part${i}@example.test">`).join("")}</body></html>`,
    "--alt--",
  ].join("\r\n");
  const related = [
    "Content-Type: multipart/related; boundary=\"rel\"",
    "",
    "--rel",
    alternative,
    ...inline.flatMap((a, i) => ["--rel", mimeFile(a, i)]),
    "--rel--",
  ].join("\r\n");
  const whole = [
    `From: ${mail.from}`,
    "To: Accounts <accounts@example.test>",
    `Subject: ${mail.subject}`,
    `Date: ${mail.date}`,
    "MIME-Version: 1.0",
    "Content-Type: multipart/mixed; boundary=\"mix\"",
    "",
    "--mix",
    related,
    ...attached.flatMap((a, i) => ["--mix", mimeFile(a, inline.length + i)]),
    "--mix--",
    "",
  ].join("\r\n");
  return bytesOf(whole);
}

/** A saved Outlook message (.msg), written with the same compound-file writer msgreader uses for embedded messages. */
export function msgBytes(mail: { senderName: string; senderEmail: string; subject: string; body: string; attachments: MailAttachment[] }): Uint8Array {
  const utf16 = (s: string) => Uint8Array.from(Buffer.from(s, "utf16le"));
  const entries: Entry[] = [{ name: "Root Entry", type: TypeEnum.ROOT, children: [], length: 0 }];
  const add = (parent: number, name: string, data: Uint8Array) => {
    entries[parent].children?.push(entries.length);
    entries.push({ name, type: TypeEnum.DOCUMENT, binaryProvider: () => data, length: data.length });
  };
  add(0, "__properties_version1.0", new Uint8Array(32));
  add(0, "__substg1.0_001A001F", utf16("IPM.Note"));
  add(0, "__substg1.0_0037001F", utf16(mail.subject));
  add(0, "__substg1.0_0C1A001F", utf16(mail.senderName));
  add(0, "__substg1.0_5D01001F", utf16(mail.senderEmail));
  add(0, "__substg1.0_1000001F", utf16(mail.body));
  mail.attachments.forEach((a, i) => {
    const folder = entries.length;
    entries[0].children?.push(folder);
    entries.push({ name: `__attach_version1.0_#${i.toString(16).padStart(8, "0").toUpperCase()}`, type: TypeEnum.DIRECTORY, children: [], length: 0 });
    add(folder, "__properties_version1.0", new Uint8Array(8));
    add(folder, "__substg1.0_37010102", a.bytes);
    add(folder, "__substg1.0_3707001F", utf16(a.fileName));
    add(folder, "__substg1.0_370E001F", utf16(a.contentType));
  });
  return burn(entries);
}

export function fileInput(bytes: Uint8Array, fileName: string, contentType = ""): ReaderInput {
  return { bytes, fileName, contentType };
}

// ---------------------------------------------------------------------------------------------------------------------
// Sample context and answer (all made up)
// ---------------------------------------------------------------------------------------------------------------------
export const HILLSIDE_ID = "80000012-1700000001";

export const CTX: ReaderContext = {
  businessName: "Southside Poultry Pty Ltd",
  businessAbn: "98 765 432 109",
  today: "2026-04-10",
  suppliers: [
    { list_id: "80000031-1700000002", name: "Riverbend Transport", abn: null, notes: null },
    { list_id: HILLSIDE_ID, name: "Hillside Packaging Pty Ltd", abn: "12 345 678 901", notes: "Their prices include GST.\nThe docket number is the invoice number." },
  ],
};

/** One line the way the model writes it: every key present, text that is not shown as an empty string. */
export function wireLine(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    description: " Carton 400x300x200 ",
    product_code: "CTN-400",
    quantity: 500,
    unit: "ea",
    unit_price: 0.2,
    amount: 100,
    amount_includes_gst: false,
    gst_amount: null,
    gst_treatment: "taxable",
    ...over,
  };
}

/** One invoice the way the model writes it. */
export function wireInvoice(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: "invoice",
    kind_note: "",
    page_from: 1,
    page_to: 1,
    supplier_name: "  Hillside Packaging Pty Ltd ",
    supplier_abn: "12 345 678 901",
    supplier_list_id: HILLSIDE_ID,
    bill_to_name: "Southside Poultry Pty Ltd",
    invoice_number: "INV-00123",
    invoice_date_printed: "03/04/26",
    invoice_date: "2026-04-03",
    due_date_printed: "",
    due_date: "",
    po_number: "",
    currency: "",
    subtotal_ex_gst: 100,
    gst_total: 10,
    total_inc_gst: 110,
    amount_due: null,
    bank_bsb: "063-123",
    bank_account: "1234 5678",
    lines: [wireLine()],
    note: "",
    confidence: "high",
    ...over,
  };
}

/** The same object with one key taken out, for answers that leave a field off. */
export function without(o: Record<string, unknown>, key: string): Record<string, unknown> {
  const copy = { ...o };
  delete copy[key];
  return copy;
}

/** A whole answer as the text the API would stream. */
export const answerText = (...invoices: Array<Record<string, unknown>>) => JSON.stringify({ invoices });
