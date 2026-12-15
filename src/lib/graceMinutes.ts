/**
 * How long a send may stay unconfirmed before "not found in Reckon" means it never arrived (AppSettings
 * unknown_grace_minutes). One rule for Settings > Bills and for PUT /api/settings (app/api/settings/save), so the
 * screen never lets through a number the server then turns away, nor turns away one the server would take.
 */

/** A send may not be written off as "never arrived" sooner than this: Reckon can sit on a request for a long while. */
export const MIN_GRACE_MINUTES = 30;
/** A week. Longer than that and a lost send would never be noticed. */
export const MAX_GRACE_MINUTES = 7 * 24 * 60;
/** What the app starts with (supabase/schema.sql); shorter than this and a slow answer from Reckon could be mistaken for a failure. */
export const USUAL_GRACE_MINUTES = 65;

/** What Settings says under the box when `text` is not a waiting time the app takes; null when it is. */
export function graceMinutesProblem(text: string): string | null {
  const clean = text.trim();
  if (!/^\d{1,6}$/.test(clean)) return "Enter a whole number of minutes.";
  const minutes = Number(clean);
  if (minutes < MIN_GRACE_MINUTES || minutes > MAX_GRACE_MINUTES) {
    return `Enter a number of minutes from ${MIN_GRACE_MINUTES} to ${MAX_GRACE_MINUTES.toLocaleString("en-AU")} (a week). Any shorter and a bill Reckon is still working on could be sent twice.`;
  }
  return null;
}
