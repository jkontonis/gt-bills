#!/usr/bin/env node
/**
 * A pretend Anthropic Messages API for the local stack: listens on 127.0.0.1:54340 and answers POST /v1/messages the
 * way the reader in src/lib/extract expects, with a canned reading instead of a model's. Started by start.sh; point
 * the app at it with ANTHROPIC_BASE_URL=http://127.0.0.1:54340 and ANTHROPIC_API_KEY=dev. Nothing leaves this machine.
 *
 * The reader (src/lib/extract/reader.ts) streams its request through the SDK's beta.messages.stream() and takes the
 * answer's JSON from the text blocks once stop_reason is "end_turn". So a request with "stream": true gets the same
 * server-sent events the real API sends (message_start, content_block_start / _delta / _stop, message_delta,
 * message_stop); a request without it gets the whole message as one JSON body.
 *
 * Which reading comes back is decided by the uploaded document:
 *   1. a line "FIXTURE:<name>" anywhere in the request: in a text block, or inside a PDF sent as base64 (the sample
 *      PDFs in fixtures/ carry one at the foot of the page);
 *   2. otherwise the uploaded file's name without its extension ("statement.pdf" -> statement);
 *   3. otherwise the default (simple-gst, or FAKE_ANTHROPIC_DEFAULT), given an invoice number made from the file's
 *      contents and a note saying it is the stand-in answer, so two different unknown files do not look like the
 *      same bill twice.
 * The reading is fixtures/<name>.json (written by make-fixtures.mjs). Where it says "supplier_list_id": "auto", the
 * supplier's id is looked up in the KNOWN SUPPLIERS list the app sent, by ABN and then by name, as the real reader does.
 *
 * To rehearse a problem, upload a file named after one of these (or containing FIXTURE:<name>):
 *   busy       the API answers "overloaded" (HTTP 529)
 *   refusal    the model declines the document (stop_reason "refusal")
 *   garbled    the answer is not valid JSON
 * A fixture named "<problem>-then-<anything>" (busy-then-ironbark-20701, say) has that problem the first time a file is
 * read and is read normally from then on, so the app's "Try again" can be seen to work. The fake reader remembers which
 * files it has turned away by their contents, until it is restarted.
 *
 * Optional settings (environment variables):
 *   FAKE_ANTHROPIC_DEFAULT    the fixture used when nothing matches (simple-gst)
 *   FAKE_ANTHROPIC_DELAY_MS   how long each answer takes, so the "reading" state can be seen in the app (400)
 *   FAKE_ANTHROPIC_FIXTURES   the folder the readings are taken from (fixtures/ beside this file). tools/e2e points it
 *                             at a set written by make-fixtures.mjs --date <today> --out <folder>
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { STACK_DIR, env } from "./lib.mjs";

const PORT = Number(env.DEV_ANTHROPIC_PORT);
const FIXTURES = (process.env.FAKE_ANTHROPIC_FIXTURES ?? "").trim() || join(STACK_DIR, "fixtures");
const DEFAULT_FIXTURE = (process.env.FAKE_ANTHROPIC_DEFAULT ?? "").trim() || "simple-gst";
const DELAY_MS = Math.max(0, Number(process.env.FAKE_ANTHROPIC_DELAY_MS ?? 400) || 0);
const PROBLEMS = ["busy", "refusal", "garbled"];
const MAX_BODY = 80 * 1024 * 1024; // a 25 MB upload is about 34 MB as base64

const log = (...parts) => console.log(new Date().toISOString(), ...parts);
const fixtureNames = () => readdirSync(FIXTURES).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).sort();
const known = (name) => PROBLEMS.includes(name) || existsSync(join(FIXTURES, `${name}.json`));
/** The problem a "<problem>-then-<name>" fixture has on its first reading, or null. */
const problemFirst = (name) => PROBLEMS.find((p) => name.startsWith(`${p}-then-`)) ?? null;
/**
 * How many problem answers each "<problem>-then-" file (by contents) has had. A file has its problem for the whole of
 * its first read: a busy answer is asked again once by the app's own client (READER_MAX_RETRIES in src/lib/intake.ts),
 * so "busy" is given twice; the other problems are not asked again, so once.
 */
const problemsGiven = new Map();
const PROBLEM_ANSWERS_PER_READ = { busy: 2, refusal: 1, garbled: 1 };

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text), "request-id": "req_dev_stack" });
  res.end(text);
}
const apiError = (res, status, type, message) => sendJson(res, status, { type: "error", error: { type, message }, request_id: "req_dev_stack" });

// ---------------------------------------------------------------------------------------------------------------------
// Choosing the reading
// ---------------------------------------------------------------------------------------------------------------------
const MARKER = /FIXTURE:([a-z0-9][a-z0-9-]*)/;

/** Looks through the user's turn for a marker and for the uploaded file's name. */
function inspect(body) {
  let marker = null;
  let fileName = null;
  const digest = createHash("sha256");
  const see = (text) => {
    if (!marker) marker = MARKER.exec(text)?.[1] ?? null;
  };
  for (const message of Array.isArray(body.messages) ? body.messages : []) {
    if (message?.role !== "user") continue;
    const blocks = typeof message.content === "string" ? [{ type: "text", text: message.content }] : Array.isArray(message.content) ? message.content : [];
    for (const block of blocks) {
      if (block?.type === "text" && typeof block.text === "string") {
        // the reader opens the file with: UPLOADED FILE "<name>" (everything from here to the end marker is the file)
        const named = /^UPLOADED FILE "([^"]*)"/.exec(block.text);
        if (named && !fileName) fileName = named[1];
        else if (!named) digest.update(block.text);
        see(block.text);
      } else if ((block?.type === "document" || block?.type === "image") && block.source) {
        if (typeof block.title === "string" && !fileName) fileName = block.title;
        if (block.source.type === "base64" && typeof block.source.data === "string") {
          digest.update(block.source.data);
          // the sample PDFs are not compressed, so the marker can be found in the bytes as they are
          if (block.type === "document") see(Buffer.from(block.source.data, "base64").toString("latin1"));
        } else if (block.source.type === "text" && typeof block.source.data === "string") {
          digest.update(block.source.data);
          see(block.source.data);
        }
      }
    }
  }
  return { marker, fileName, contentHash: digest.digest("hex") };
}

function choose(seen) {
  if (seen.marker && known(seen.marker)) return { name: seen.marker, why: "the FIXTURE marker in the document" };
  const stem = (seen.fileName ?? "").toLowerCase().replace(/\.[a-z0-9]{1,5}$/, "").trim();
  if (stem && /^[a-z0-9][a-z0-9-]*$/.test(stem) && known(stem)) return { name: stem, why: "the file's name" };
  return { name: known(DEFAULT_FIXTURE) ? DEFAULT_FIXTURE : "simple-gst", why: seen.marker ? `no fixture is called "${seen.marker}", so the default` : "nothing matched, so the default", isDefault: true };
}

/** The suppliers the app listed in its system prompt: lines like "- id: 8000000A-1 | name: Acme | ABN: 12345678901". */
function knownSuppliers(body) {
  const system = typeof body.system === "string" ? body.system : Array.isArray(body.system) ? body.system.map((b) => (typeof b?.text === "string" ? b.text : "")).join("\n") : "";
  const out = [];
  for (const m of system.matchAll(/^- id: (.+?) \| name: (.*?) \| ABN: (.*)$/gm)) {
    out.push({ id: m[1].trim(), name: m[2].trim().toLowerCase(), abn: m[3].replace(/\D/g, "") });
  }
  return out;
}

const plain = (s) => String(s ?? "").toLowerCase().replace(/\b(pty|ltd|limited|services)\b\.?/g, "").replace(/[^a-z0-9]+/g, " ").trim();

function pickSupplier(invoice, suppliers) {
  const abn = String(invoice.supplier_abn ?? "").replace(/\D/g, "");
  const byAbn = abn ? suppliers.filter((s) => s.abn === abn) : [];
  if (byAbn.length === 1) return byAbn[0].id;
  const name = plain(invoice.supplier_name);
  const byName = name ? suppliers.filter((s) => plain(s.name) === name) : [];
  return byName.length === 1 ? byName[0].id : "";
}

function loadReading(choice, body, seen) {
  const reading = JSON.parse(readFileSync(join(FIXTURES, `${choice.name}.json`), "utf8"));
  if (!reading || !Array.isArray(reading.invoices) || reading.invoices.length === 0) {
    throw new Error(`fixtures/${choice.name}.json does not hold { "invoices": [...] } with at least one entry`);
  }
  const suppliers = knownSuppliers(body);
  for (const invoice of reading.invoices) {
    if (invoice.supplier_list_id === "auto") invoice.supplier_list_id = pickSupplier(invoice, suppliers);
  }
  if (choice.isDefault) {
    const first = reading.invoices[0];
    first.invoice_number = `DEV-${seen.contentHash.slice(0, 6).toUpperCase()}`;
    first.note = "Stand-in reading: the local fake reader did not recognise this file, so these are its default sample figures, not what the file says.";
    first.confidence = "low";
  }
  return reading;
}

// ---------------------------------------------------------------------------------------------------------------------
// Answering in the API's own formats
// ---------------------------------------------------------------------------------------------------------------------
const usage = (text) => ({ input_tokens: 1200, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: Math.max(1, Math.ceil(text.length / 4)) });

function sendMessage(res, { model, text, stopReason, stream }) {
  const id = `msg_dev_${Date.now().toString(36)}`;
  if (!stream) {
    return sendJson(res, 200, {
      id, type: "message", role: "assistant", model, content: text ? [{ type: "text", text }] : [],
      stop_reason: stopReason, stop_sequence: null, stop_details: null, usage: usage(text),
    });
  }
  const event = (name, data) => res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", "request-id": "req_dev_stack" });
  event("message_start", {
    type: "message_start",
    message: { id, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, stop_details: null, usage: { ...usage(""), output_tokens: 1 } },
  });
  event("ping", { type: "ping" });
  if (text) {
    event("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
    // in pieces, as a real stream arrives
    for (let at = 0; at < text.length; at += 200) {
      event("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: text.slice(at, at + 200) } });
    }
    event("content_block_stop", { type: "content_block_stop", index: 0 });
  }
  event("message_delta", { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null, stop_details: null }, usage: { output_tokens: usage(text).output_tokens } });
  event("message_stop", { type: "message_stop" });
  res.end();
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size <= MAX_BODY) chunks.push(c);
    });
    req.on("end", () => {
      if (size > MAX_BODY) return resolve({ tooLarge: true });
      try {
        resolve({ body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      } catch {
        resolve({ body: null });
      }
    });
    req.on("error", reject);
  });
}

async function messages(req, res) {
  const { body, tooLarge } = await readJsonBody(req);
  // the real API refuses a request without a key before it looks at anything else; any value will do here
  if (!req.headers["x-api-key"] && !req.headers.authorization) {
    return apiError(res, 401, "authentication_error", "No API key was sent. Set ANTHROPIC_API_KEY=dev for the local stack.");
  }
  if (tooLarge) return apiError(res, 413, "request_too_large", "The request is larger than the fake API accepts.");
  if (!body || typeof body !== "object" || !Array.isArray(body.messages) || typeof body.model !== "string") {
    return apiError(res, 400, "invalid_request_error", "The request body must be JSON with a model and a list of messages.");
  }

  const seen = inspect(body);
  const choice = choose(seen);
  log(`reading "${seen.fileName ?? "(no file name)"}" as ${choice.name} (${choice.why})${body.stream ? "" : " [not streamed]"}`);
  if (DELAY_MS) await new Promise((r) => setTimeout(r, DELAY_MS));

  const first = problemFirst(choice.name);
  const given = first ? (problemsGiven.get(seen.contentHash) ?? 0) : 0;
  const problem = first && given < PROBLEM_ANSWERS_PER_READ[first] ? first : PROBLEMS.includes(choice.name) ? choice.name : null;
  if (first && problem) {
    problemsGiven.set(seen.contentHash, given + 1);
    log(`  (the first read of this file, so it gets the problem "${first}"; the next read goes normally)`);
  }
  if (problem === "busy") return apiError(res, 529, "overloaded_error", "Overloaded (rehearsal: the file was named busy)");
  if (problem === "refusal") return sendMessage(res, { model: body.model, text: "", stopReason: "refusal", stream: body.stream === true });
  if (problem === "garbled") return sendMessage(res, { model: body.model, text: '{"invoices": [{"kind": "invoice", "supplier_na', stopReason: "end_turn", stream: body.stream === true });

  let reading;
  try {
    reading = loadReading(choice, body, seen);
  } catch (e) {
    log(`could not use the fixture: ${e.message}`);
    return apiError(res, 500, "api_error", `The fake API could not use its fixture: ${e.message}`);
  }
  return sendMessage(res, { model: body.model, text: JSON.stringify(reading), stopReason: "end_turn", stream: body.stream === true });
}

const server = http.createServer((req, res) => {
  const path = (req.url ?? "/").split("?")[0];
  if (req.method === "GET" && path === "/") {
    return sendJson(res, 200, { name: "gt-bills fake Anthropic API", fixtures: fixtureNames(), problems: PROBLEMS, default: DEFAULT_FIXTURE });
  }
  if (req.method === "POST" && path === "/v1/messages") {
    return void messages(req, res).catch((e) => {
      log(`error: ${e instanceof Error ? e.message : String(e)}`);
      if (!res.headersSent) apiError(res, 500, "api_error", "The fake API hit an error. See fake-anthropic.log (tools/dev-stack/status.sh says where the logs are).");
      else res.destroy();
    });
  }
  req.resume();
  log(`NOT SERVED: ${req.method} ${path}`);
  apiError(res, 404, "not_found_error", `The fake Anthropic API only serves POST /v1/messages, not ${req.method} ${path}.`);
});

server.on("error", (e) => {
  console.error(e.code === "EADDRINUSE" ? `Port ${PORT} is already in use, so the fake Anthropic API cannot start.` : `The fake Anthropic API could not start: ${e.message}`);
  process.exit(1);
});
server.listen(PORT, "127.0.0.1", () => log(`fake Anthropic API listening on http://127.0.0.1:${PORT} (fixtures: ${fixtureNames().join(", ")})`));

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.closeAllConnections();
    server.close(() => process.exit(0));
  });
}
