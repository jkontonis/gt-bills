/**
 * Reads one uploaded document with Claude and returns what is printed on it, checked against the contract in types.ts.
 *
 * How the API is called, and why (all from the Claude API documentation and the installed SDK's own types):
 *   - the answer is held to our JSON schema with structured outputs (`output_config.format`). A forced tool call,
 *     the older way of getting JSON, is rejected by this model, and so are a thinking budget and sampling settings,
 *     so none of those are sent. Thinking is always on; `output_config.effort` says how hard to think;
 *   - the request is streamed and collected with the SDK's `finalMessage()`, which is what the documentation
 *     recommends for long requests: a big scan can take minutes and a plain request could time out on the way;
 *   - `fallbacks: "default"` (a beta) lets the API hand a request the model declines to the model Anthropic recommends
 *     instead, within the same call. The `model` on the answer is the model that actually wrote it;
 *   - `stop_reason` is looked at before anything is read: a declined or cut-off answer is never parsed.
 *
 * Every failure leaves here as a ReaderError whose message can be shown to office staff as it is.
 */
import Anthropic from "@anthropic-ai/sdk";
import { fileToBlocks, requestTooBig } from "./blocks";
import { buildSystem, buildUserContent, oneLine } from "./prompt";
import { EXTRACTION_JSON_SCHEMA, extractionSchema, MAX_LINES_PER_INVOICE } from "./schema";
import { ReaderError, type ExtractedInvoice, type Extraction, type ReaderContext, type ReaderInput } from "./types";

/** The answer's form goes in every request too. */
const SCHEMA_BYTES = Buffer.byteLength(JSON.stringify(EXTRACTION_JSON_SCHEMA), "utf8");

export const DEFAULT_MODEL = "claude-opus-5-5";
export const DEFAULT_EFFORT = "medium";
/** The most the model may write for one document, its thinking included. Past this the read fails and staff are told to split the file. */
export const MAX_OUTPUT_TOKENS = 16000;
/** The beta that `fallbacks: "default"` belongs to. The API accepts the parameter under exactly this date. */
export const FALLBACK_BETA = "server-side-fallback-2026-07-01";

type Effort = NonNullable<Anthropic.Beta.BetaOutputConfig["effort"]>;
const EFFORTS: readonly Effort[] = ["low", "medium", "high", "xhigh", "max"];

export interface ReaderDeps {
  /** A ready-made client (tests point one at a local server). Left out, a client with the SDK's defaults is made. */
  client?: Anthropic;
  /** Overrides CLAUDE_MODEL. */
  model?: string;
  /** Overrides CLAUDE_EFFORT: low, medium, high, xhigh or max. */
  effort?: string;
}

const ADMIN = "whoever looks after the app";
const set = (v: string | undefined) => (v && v.trim() ? v.trim() : undefined);

function resolveEffort(value: string): Effort {
  const effort = EFFORTS.find((e) => e === value.toLowerCase());
  if (!effort) {
    throw new ReaderError(`The reader is set to a thinking level it does not know ("${oneLine(value).slice(0, 40)}"). Ask ${ADMIN} to set CLAUDE_EFFORT to low, medium, high, xhigh or max.`);
  }
  return effort;
}

/**
 * Reads one document. Throws a ReaderError (message safe to show to staff) when the file cannot be read, the
 * service cannot be reached, or the answer does not pass the checks; it never returns a partial reading.
 */
export async function readDocument(input: ReaderInput, ctx: ReaderContext, deps: ReaderDeps = {}): Promise<Extraction> {
  const model = set(deps.model) ?? set(process.env.CLAUDE_MODEL) ?? DEFAULT_MODEL;
  const effort = resolveEffort(set(deps.effort) ?? set(process.env.CLAUDE_EFFORT) ?? DEFAULT_EFFORT);
  // On unless switched off: only there in case an account is ever refused the beta, which would stop every read.
  const fallbacks = (process.env.CLAUDE_FALLBACKS ?? "").trim().toLowerCase() !== "off";

  // Everything that can be refused for free is refused before the request is made.
  const blocks = await fileToBlocks(input);
  const system = buildSystem(ctx);
  const content = buildUserContent(blocks, input);
  // The API's 32 MB applies to the whole request, so it is checked on everything that goes in: the file (as base64),
  // the instructions and supplier list, and the answer's form. Only a saved email turns into more than one block.
  const tooBig = requestTooBig([...system, ...content], input.bytes.length, { email: blocks.length > 1, extraBytes: SCHEMA_BYTES });
  if (tooBig) throw tooBig;

  let message: Anthropic.Beta.BetaMessage;
  try {
    const client = deps.client ?? new Anthropic();
    const stream = client.beta.messages.stream({
      model,
      max_tokens: MAX_OUTPUT_TOKENS,
      ...(fallbacks ? { betas: [FALLBACK_BETA], fallbacks: "default" as const } : {}),
      output_config: { effort, format: { type: "json_schema", schema: EXTRACTION_JSON_SCHEMA } },
      system,
      messages: [{ role: "user", content }],
    });
    message = await stream.finalMessage();
  } catch (e) {
    throw apiError(e);
  }

  return { invoices: readAnswer(message, ctx), model: servingModel(message) };
}

/**
 * The model that wrote the answer. When a second model took over part-way, the stream had already opened under the
 * first one's name, and the documentation says to take the name from the `fallback` block instead.
 */
function servingModel(message: Anthropic.Beta.BetaMessage): string {
  let model = message.model;
  for (const block of message.content) if (block.type === "fallback") model = block.to.model;
  return model;
}

// ---------------------------------------------------------------------------------------------------------------------
// The answer
// ---------------------------------------------------------------------------------------------------------------------
function readAnswer(message: Anthropic.Beta.BetaMessage, ctx: ReaderContext): ExtractedInvoice[] {
  const stopped = { stop_reason: message.stop_reason, stop_details: message.stop_details };
  switch (message.stop_reason) {
    case "end_turn":
      break;
    case "refusal":
      throw new ReaderError(`The AI reader declined to read this document, which can happen when a file holds something unusual. Check it is the right file. If it is an ordinary supplier invoice, enter the bill by hand this time and tell ${ADMIN}.`, stopped);
    case "max_tokens":
      throw new ReaderError("This document is too long for the reader to finish in one go. If the file holds several invoices, split it and upload a few at a time. If it is one very long invoice, enter it by hand.", stopped);
    case "model_context_window_exceeded":
      throw new ReaderError("This file is too big for the reader to take in at once. Split it into smaller files and upload them separately.", stopped);
    default:
      throw new ReaderError(`The reader stopped before it finished this document. Try again; if it happens again, tell ${ADMIN}.`, stopped);
  }

  // The JSON is the text of the answer. When a second model took over part-way (a `fallback` block marks the spot)
  // it either carried on from the first model's text or began again, so both readings are tried: at most one of
  // them can be a whole JSON document.
  const all: string[] = [];
  let sinceFallback: string[] | null = null;
  for (const block of message.content) {
    if (block.type === "fallback") sinceFallback = [];
    else if (block.type === "text") {
      all.push(block.text);
      sinceFallback?.push(block.text);
    }
  }
  const candidates = sinceFallback ? [sinceFallback.join(""), all.join("")] : [all.join("")];

  let answer: unknown;
  let found = false;
  let problem: unknown = null;
  for (const candidate of candidates) {
    try {
      answer = JSON.parse(candidate);
      found = true;
      break;
    } catch (e) {
      problem = e;
    }
  }
  if (!found) {
    throw new ReaderError(`The reader's answer for this document came back garbled, so nothing has been filled in. Try again; if it happens again, tell ${ADMIN}.`, problem);
  }

  const checked = extractionSchema.safeParse(answer);
  if (!checked.success) {
    const issues = checked.error.issues;
    if (issues.some((i) => i.code === "too_big" && i.path.includes("lines"))) {
      throw new ReaderError(`An invoice in this file has more than ${MAX_LINES_PER_INVOICE} lines, which is more than the reader takes. Enter that invoice by hand.`, issues);
    }
    throw new ReaderError(`The reader's answer for this document did not pass our checks, so nothing has been filled in. Try again; if it happens again, enter the bill by hand and tell ${ADMIN}.`, issues);
  }

  return checked.data.invoices.map((invoice) => crossCheck(invoice, ctx));
}

const digits = (s: string | null) => (s ?? "").replace(/\D/g, "");

/** The two things only this module can check, because only it knows who we are and which suppliers were offered. */
function crossCheck(invoice: ExtractedInvoice, ctx: ReaderContext): ExtractedInvoice {
  let out = invoice;

  // An id that was never on the list is a slip, not a pick: the reviewer chooses the supplier instead.
  if (out.supplier_list_id !== null) {
    const known = ctx.suppliers.find((s) => oneLine(s.list_id) === out.supplier_list_id);
    out = { ...out, supplier_list_id: known ? known.list_id : null };
  }

  // Our own ABN in the supplier's place means the reader took the customer for the issuer. That is never right
  // (on an invoice we wrote ourselves the supplier is the other party), so it is put in front of the reviewer.
  const ours = digits(ctx.businessAbn);
  if (ours.length === 11 && digits(out.supplier_abn) === ours && (out.kind === "invoice" || out.kind === "credit_note")) {
    const warning = "Check who issued this document: the ABN read as the supplier's is our own.";
    out = { ...out, supplier_list_id: null, confidence: "low", note: out.note ? `${warning} ${out.note}` : warning };
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Failures talking to the API, in words for the office
// ---------------------------------------------------------------------------------------------------------------------
const BUSY = "The AI reader is busy at the moment. Wait a minute and try again.";
const TOO_BIG = "This file is too big for the reader. Scan it at a lower quality or split it into smaller files, and upload those.";

/**
 * Sorted by the SDK's error classes and the API's own error type and code, never by the wording of a message
 * (the documentation warns the wording can change). An error that arrives part-way through a stream has no HTTP
 * status, only a type, so both are looked at.
 */
function apiError(e: unknown): ReaderError {
  if (e instanceof ReaderError) return e;
  const api = e instanceof Anthropic.APIError ? e : null;
  const type = api?.type ?? null;

  if (e instanceof Anthropic.CredentialsError || e instanceof Anthropic.AuthenticationError || type === "authentication_error") {
    return new ReaderError(`The AI reader is not connected: its key is missing or was not accepted. Ask ${ADMIN} to check the Anthropic API key (ANTHROPIC_API_KEY).`, e);
  }
  if (e instanceof Anthropic.PaymentRequiredError || type === "billing_error") {
    return new ReaderError(`The AI reader's account needs attention before it can read documents (a billing problem). Tell ${ADMIN}; bills can still be entered by hand.`, e);
  }
  if (e instanceof Anthropic.PermissionDeniedError || type === "permission_error") {
    return new ReaderError(`The AI reader's key is not allowed to do this. Ask ${ADMIN} to check the Anthropic account.`, e);
  }
  if (e instanceof Anthropic.NotFoundError || type === "not_found_error") {
    return new ReaderError(`The AI reader is set to a model that is not available. Ask ${ADMIN} to check the CLAUDE_MODEL setting.`, e);
  }

  switch (api?.errorCode) {
    case "enforced_spend_limit_reached":
    case "contract_spend_limit_reached":
    case "linked_organization_spend_limit_reached":
      return new ReaderError(`The AI reader has reached its spending limit, so it cannot read documents until the limit is raised or the month rolls over. Tell ${ADMIN}; bills can still be entered by hand.`, e);
    case "request_body_too_large_after_decoding":
    case "document_text_limit_exceeded":
      return new ReaderError(TOO_BIG, e);
    case "image_dimensions_too_large":
      return new ReaderError("A picture in this file is too large for the reader. Save a smaller copy, or scan the page to PDF, and upload that.", e);
    case "media_processing_failed":
      return new ReaderError("The reader could not open this file. It may be damaged, or locked with a password. Save or scan it again as an ordinary PDF and upload that.", e);
  }

  if (e instanceof Anthropic.ContentTooLargeError) return new ReaderError(TOO_BIG, e);
  if (e instanceof Anthropic.RateLimitError || type === "rate_limit_error") return new ReaderError(BUSY, e);
  if (e instanceof Anthropic.OverloadedError || type === "overloaded_error") return new ReaderError(BUSY, e);
  if (
    e instanceof Anthropic.APIConnectionTimeoutError || e instanceof Anthropic.RequestTimeoutError
    || e instanceof Anthropic.GatewayTimeoutError || type === "timeout_error"
  ) {
    return new ReaderError("The AI reader took too long to answer. Try again in a minute. If it keeps happening with this file, split it into smaller files.", e);
  }
  if (e instanceof Anthropic.APIConnectionError) {
    return new ReaderError("The AI reader could not be reached. Check the internet connection and try again in a minute.", e);
  }
  if (e instanceof Anthropic.InternalServerError || type === "api_error") {
    return new ReaderError("The AI reader had a problem at its end. Try again in a minute.", e);
  }
  if (e instanceof Anthropic.BadRequestError || e instanceof Anthropic.UnprocessableEntityError || type === "invalid_request_error") {
    return new ReaderError(`The AI reader would not take this document. If it is a very long or unusual file, save the invoice on its own as a PDF and try again. If it happens with every document, tell ${ADMIN}: the reader's set-up may need attention.`, e);
  }
  if (!api && e instanceof Anthropic.AnthropicError) {
    // the SDK's own complaint, for example about a stream that ended before the answer was complete
    return new ReaderError("The AI reader's answer was cut off on the way. Try again in a minute.", e);
  }
  return new ReaderError(`Something went wrong while reading this document. Try again; if it keeps happening, tell ${ADMIN}.`, e);
}
