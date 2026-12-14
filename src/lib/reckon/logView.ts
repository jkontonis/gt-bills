/**
 * How the Reckon log is shown, and how long it is kept.
 *
 * Every call to Reckon is logged with what was sent and what came back, in full. A copy of the lists brings back the
 * whole supplier, account and item lists in one answer, which on a real company file is a megabyte or more, and
 * Vercel will not send a page more than 4.5 MB. So the list of calls (GET /api/reckon/log) carries only the first
 * LIST_CHARS characters of each, marked as cut short, and one entry is fetched in full when it is opened
 * (GET /api/reckon/log/[id]), cut at ENTRY_CHARS only if it would still be too big to send.
 *
 * What is stored is never cut: the copy of the lists is asked for in full on purpose, because the app reads every
 * field of the answer (whether an entry is active, its tax codes, the GST rates).
 */
import type { ReckonLogEntry, ReckonLogEntryShown } from "@/lib/types";

/** Characters of each of request_xml and response_xml in the list: 100 entries stay well under a megabyte. */
export const LIST_CHARS = 4000;
/** Characters of each in one entry opened on its own: two of these stay under Vercel's 4.5 MB. */
export const ENTRY_CHARS = 1_500_000;
/** How long the log keeps an entry. The daily scheduled copy of the lists deletes older ones (POST /api/cron). */
export const LOG_KEEP_DAYS = 180;

const grouped = (n: number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** The first `max` characters of `text`, never splitting a character made of two UTF-16 units. */
function head(text: string, max: number): string {
  let end = max;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

function cut(text: string | null, max: number, mark: (total: string) => string): { text: string | null; cut: boolean; length: number } {
  if (text === null) return { text: null, cut: false, length: 0 };
  if (text.length <= max) return { text, cut: false, length: text.length };
  return { text: `${head(text, max)}\n\n${mark(grouped(text.length))}`, cut: true, length: text.length };
}

function shown(entry: ReckonLogEntry, max: number, mark: (total: string) => string): ReckonLogEntryShown {
  const request = cut(entry.request_xml, max, mark);
  const response = cut(entry.response_xml, max, mark);
  return {
    ...entry,
    request_xml: request.text,
    response_xml: response.text,
    cut_short: request.cut || response.cut,
    request_xml_length: request.length,
    response_xml_length: response.length,
  };
}

/** An entry as the list of calls shows it. */
export function forList(entry: ReckonLogEntry): ReckonLogEntryShown {
  return shown(entry, LIST_CHARS, (total) => `[Cut short here: ${total} characters in all. Open this call to see the whole of it.]`);
}

/** One entry opened on its own: in full, unless it is too big to send even then. */
export function forEntry(entry: ReckonLogEntry): ReckonLogEntryShown {
  return shown(entry, ENTRY_CHARS, (total) => `[Cut short here: ${total} characters in all, too many to show on this screen.]`);
}
