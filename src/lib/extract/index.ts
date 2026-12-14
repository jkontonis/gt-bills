/**
 * The AI reader: one uploaded document in, structured invoice data out.
 * Import from here (`@/lib/extract`); the files behind it are an implementation detail.
 */
export { readDocument, DEFAULT_MODEL, DEFAULT_EFFORT, MAX_OUTPUT_TOKENS, FALLBACK_BETA, type ReaderDeps } from "./reader";
export {
  fileToBlocks,
  htmlToText,
  imageSize,
  plainName,
  MAX_UPLOAD_BYTES,
  MAX_IMAGE_BASE64_BYTES,
  MAX_IMAGE_SIDE_PX,
  MAX_PDF_PAGES,
  MAX_EMAIL_ATTACHMENTS,
  MIN_EMAIL_IMAGE_BYTES,
  MAX_REQUEST_BYTES,
  requestBytes,
  requestTooBig,
  type ReaderBlock,
} from "./blocks";
export { buildSystem, buildUserContent, type SystemBlock } from "./prompt";
export { EXTRACTION_JSON_SCHEMA, extractionSchema, isIsoDate, MAX_LINES_PER_INVOICE } from "./schema";
export {
  ReaderError,
  type DocKind,
  type GstTreatment,
  type ExtractedLine,
  type ExtractedInvoice,
  type Extraction,
  type ReaderContext,
  type ReaderInput,
} from "./types";
