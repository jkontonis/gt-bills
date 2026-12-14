/**
 * When the scheduled copy of the lists from Reckon is due, and whether one that was due never arrived.
 *
 * supabase/cron.sql has the database call POST /api/cron {"job": "sync"} at 6:05 am Melbourne time, Monday to
 * Friday. The database reports that call as a success as soon as it has queued it, so a wrong secret or address in
 * cron.sql (the app answers 401, or nothing answers at all) is never seen anywhere. The app therefore records each
 * arrival that gets past the secret (reckon_connection.last_sync_job_at), and this file says when one is overdue:
 * only once the latest weekday 6:05 am plus SYNC_JOB_GRACE_MS has passed with no arrival for it. A quiet day, a
 * weekend, or a Monday before 8:05 am raises nothing. Times are worked out in Melbourne, daylight saving included,
 * whatever the server's own clock is set to.
 *
 * The other scheduled job (the housekeeping every 5 minutes) only calls the app while something is in flight, so
 * its silence says nothing and it is not watched.
 */

export const SYNC_JOB_HOUR = 6;
export const SYNC_JOB_MINUTE = 5;
/** How long after 6:05 am to wait before a missing arrival is worth a warning. */
export const SYNC_JOB_GRACE_MS = 2 * 60 * 60 * 1000;
/** An arrival this much before the time it was due still counts for it (the database's clock and ours may differ a little). */
const EARLY_MS = 30 * 60 * 1000;

const DAY_MS = 86_400_000;

let melbourne: Intl.DateTimeFormat | null = null;

/** The Melbourne wall-clock time at the moment `ms`, written as if it were UTC (so the difference is the offset). */
function melbourneWallClock(ms: number): number {
  melbourne ??= new Intl.DateTimeFormat("en-AU", {
    timeZone: "Australia/Melbourne", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric", hourCycle: "h23",
  });
  const p: Record<string, number> = {};
  for (const part of melbourne.formatToParts(new Date(ms))) if (part.type !== "literal") p[part.type] = Number(part.value);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second) + (ms % 1000 + 1000) % 1000;
}

/** The moment it is `hour`:`minute` in Melbourne on the Melbourne date y-m-d (m from 1). */
function melbourneMoment(y: number, m: number, d: number, hour: number, minute: number): number {
  const wall = Date.UTC(y, m - 1, d, hour, minute);
  let at = wall - 10 * 60 * 60 * 1000; // a first guess: Melbourne is 10 or 11 hours ahead of UTC
  for (let i = 0; i < 3; i++) at = wall - (melbourneWallClock(at) - at);
  return at;
}

/** The latest weekday 6:05 am in Melbourne at or before the moment `atMs`. */
export function latestSyncJobDue(atMs: number): number {
  const wall = new Date(melbourneWallClock(atMs));
  let day = Date.UTC(wall.getUTCFullYear(), wall.getUTCMonth(), wall.getUTCDate());
  for (let i = 0; i < 8; i++, day -= DAY_MS) {
    const date = new Date(day);
    const weekday = date.getUTCDay(); // 0 Sunday ... 6 Saturday, of the Melbourne date
    if (weekday === 0 || weekday === 6) continue;
    const due = melbourneMoment(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), SYNC_JOB_HOUR, SYNC_JOB_MINUTE);
    if (due <= atMs) return due;
  }
  throw new Error("latestSyncJobDue: no weekday in the last eight days"); // cannot happen
}

/**
 * The time (ISO) the scheduled copy of the lists was due and did not arrive, or null when nothing is overdue.
 *   now          the current time
 *   lastArrival  when the scheduled job last reached the app (reckon_connection.last_sync_job_at), or null if never
 *   since        when the app was ready for the job (the Reckon connection was made): before then nothing was due.
 *                With neither, null.
 */
export function missedSyncJob(now: Date, lastArrival: string | null, since: string | null): string | null {
  const due = latestSyncJobDue(now.getTime() - SYNC_JOB_GRACE_MS);
  const arrived = lastArrival ? Date.parse(lastArrival) : NaN;
  if (!Number.isNaN(arrived)) return arrived >= due - EARLY_MS ? null : new Date(due).toISOString();
  const ready = since ? Date.parse(since) : NaN;
  if (Number.isNaN(ready) || ready > due) return null; // nothing has been due since the app was set up
  return new Date(due).toISOString();
}
