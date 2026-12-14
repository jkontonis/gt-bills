/**
 * How Settings and Suppliers write a moment in time and a length of time. Times are always Melbourne's, whatever the
 * computer or the server is set to, and are put together by hand so the server and the browser print exactly the same
 * characters.
 */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

interface Parts { year: number; month: number; day: number; hour: number; minute: number; second: number }

let melbourne: Intl.DateTimeFormat | null = null;

function melbourneParts(iso: string | null | undefined): Parts | null {
  if (!iso) return null;
  const when = new Date(iso);
  if (Number.isNaN(when.getTime())) return null;
  try {
    melbourne ??= new Intl.DateTimeFormat("en-AU", {
      timeZone: "Australia/Melbourne", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric", hourCycle: "h23",
    });
    const found: Record<string, number> = {};
    for (const part of melbourne.formatToParts(when)) {
      if (part.type !== "literal") found[part.type] = Number(part.value);
    }
    const { year, month, day, hour, minute, second } = found;
    if (![year, month, day, hour, minute, second].every((n) => Number.isFinite(n))) return null;
    return { year, month, day, hour: hour % 24, minute, second };
  } catch {
    return null;
  }
}

const two = (n: number) => String(n).padStart(2, "0");

function clock(p: Parts, seconds: boolean): string {
  const hour = p.hour % 12 === 0 ? 12 : p.hour % 12;
  return `${hour}:${two(p.minute)}${seconds ? `:${two(p.second)}` : ""} ${p.hour < 12 ? "am" : "pm"}`;
}

/**
 * A timestamp as people say it, in Melbourne time: "3 Dec 2026, 2:15 pm". With `seconds`, "3 Dec 2026, 2:15:07 pm"
 * (for the Reckon log, where two calls can fall in the same minute). Nothing usable gives "".
 */
export function formatWhen(iso: string | null | undefined, opts: { seconds?: boolean } = {}): string {
  const p = melbourneParts(iso);
  return p ? `${p.day} ${MONTHS[p.month - 1]} ${p.year}, ${clock(p, !!opts.seconds)}` : "";
}

/** The Melbourne calendar date of a timestamp: "3 Dec 2026". */
export function formatDay(iso: string | null | undefined): string {
  const p = melbourneParts(iso);
  return p ? `${p.day} ${MONTHS[p.month - 1]} ${p.year}` : "";
}

/** Just the time of day, in Melbourne time: "2:15 pm". */
export function formatClock(iso: string | null | undefined): string {
  const p = melbourneParts(iso);
  return p ? clock(p, false) : "";
}

/** "2:15 pm" when the moment is on the same Melbourne day as `nowIso`, else "3 Dec 2026, 2:15 pm". */
export function formatWhenShort(iso: string | null | undefined, nowIso: string): string {
  return formatDay(iso) && formatDay(iso) === formatDay(nowIso) ? formatClock(iso) : formatWhen(iso);
}

/** How long something took, from milliseconds: "0.4 s", "12 s", "2 min 5 s". Nothing usable gives "". */
export function formatDuration(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "";
  if (ms < 950) return `${(Math.max(ms, 50) / 1000).toFixed(1)} s`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest ? `${minutes} min ${rest} s` : `${minutes} min`;
}

/** "1 supplier", "3 suppliers". */
export function count(n: number, one: string, many: string = `${one}s`): string {
  // grouped by hand (1,234) so the server and the browser always agree
  return `${String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",")} ${n === 1 ? one : many}`;
}
