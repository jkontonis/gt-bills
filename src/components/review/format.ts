/**
 * How the review screen writes a moment in time and a few other small things. Times are always Melbourne's, whatever
 * the computer or the server is set to, and are put together by hand so the server and the browser print exactly
 * the same characters.
 */
import { formatAbn } from "@/lib/abn";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const MELBOURNE = new Intl.DateTimeFormat("en-AU", {
  timeZone: "Australia/Melbourne",
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "numeric",
  minute: "numeric",
  hourCycle: "h23",
});

interface Parts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

function melbourneParts(when: Date): Parts | null {
  if (Number.isNaN(when.getTime())) return null;
  const found: Record<string, number> = {};
  for (const part of MELBOURNE.formatToParts(when)) {
    if (part.type !== "literal") found[part.type] = Number(part.value);
  }
  const { year, month, day, hour, minute } = found;
  if (![year, month, day, hour, minute].every((n) => Number.isFinite(n))) return null;
  return { year, month, day, hour: hour % 24, minute };
}

/**
 * A timestamp for people: "3 Dec, 2:14 pm", with the year added when it is not this year ("3 Dec 2025, 2:14 pm").
 * Nothing readable gives "".
 */
export function formatWhen(iso: string | null | undefined, now: Date = new Date()): string {
  if (!iso) return "";
  const p = melbourneParts(new Date(iso));
  if (!p) return "";
  const thisYear = melbourneParts(now)?.year;
  const hour12 = p.hour % 12 === 0 ? 12 : p.hour % 12;
  const time = `${hour12}:${String(p.minute).padStart(2, "0")} ${p.hour < 12 ? "am" : "pm"}`;
  const date = `${p.day} ${MONTHS[p.month - 1] ?? ""}${p.year === thisYear ? "" : ` ${p.year}`}`;
  return `${date}, ${time}`;
}

/** "ABN 51 824 753 556", or "" when there is none. */
export function abnLabel(abn: string | null | undefined): string {
  const text = (abn ?? "").trim();
  return text ? `ABN ${formatAbn(text)}` : "";
}

/** A BSB the way banks print it: 063-000. Anything that is not six digits comes back as it was. */
export function formatBsb(bsb: string | null | undefined): string {
  const digits = (bsb ?? "").replace(/\D/g, "");
  return digits.length === 6 ? `${digits.slice(0, 3)}-${digits.slice(3)}` : (bsb ?? "").trim();
}

/** "1 item", "3 items". */
export function countOf(n: number, one: string, many: string = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}
