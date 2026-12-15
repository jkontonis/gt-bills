/**
 * Where the app finds Supabase: the project's address and its two API keys, read here and nowhere else (the
 * proxy (src/proxy.ts), the browser and server clients, and the service-role Repo all come through this file).
 *
 *   NEXT_PUBLIC_SUPABASE_URL               the project's address
 *   NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY   the publishable key, sb_publishable_... (Supabase: Project Settings > API Keys).
 *                                          Safe in a browser: row-level security decides what it can reach.
 *   SUPABASE_SECRET_KEY                    a secret key, sb_secret_... (same page). Server only: it gets past
 *                                          row-level security.
 *
 * Supabase's older JWT keys (anon and service_role) still work in the same two settings, and so do the old setting
 * names NEXT_PUBLIC_SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY: the new name wins when both are set. The old
 * keys stop working on Supabase after the end of 2026. The local stack (tools/dev-stack) only understands JWT keys,
 * which is why both kinds are accepted.
 *
 * Every NEXT_PUBLIC_ value below is written out in full, never looked up by a name held in a variable: Next.js copies
 * these into the browser's code when the app is built, and it only recognises them spelt out.
 */

/** A setting the app needs is missing, or holds the wrong kind of key. The message names the setting to fix. */
export class SupabaseSettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SupabaseSettingsError";
  }
}

const filled = (v: string | undefined) => (v && v.trim() ? v.trim() : undefined);

/** "publishable", "secret", "anon" or "service_role" for a key this file can recognise; null for anything else. */
export function keyKind(key: string): "publishable" | "secret" | "anon" | "service_role" | null {
  if (key.startsWith("sb_publishable_")) return "publishable";
  if (key.startsWith("sb_secret_")) return "secret";
  const parts = key.split(".");
  if (parts.length !== 3) return null;
  try {
    const json = atob(parts[1].replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(parts[1].length / 4) * 4, "="));
    const role = (JSON.parse(json) as { role?: unknown }).role;
    return role === "anon" || role === "service_role" ? role : null;
  } catch {
    return null;
  }
}

/**
 * True when a value holds a key that gets past row-level security: a secret key (sb_secret_...) or a legacy
 * service_role key. Looked for anywhere in the value, not only at its start, so a key pasted with quotes round it,
 * with "Bearer " in front or with other text still counts.
 */
export function holdsSecretKey(value: string | undefined): boolean {
  if (!value) return false;
  if (value.includes("sb_secret_")) return true;
  for (const token of value.match(/[\w-]+\.[\w-]+\.[\w-]+/g) ?? []) {
    if (keyKind(token) === "service_role") return true;
  }
  return false;
}

/**
 * What is wrong with a value for the browser's key, or null when nothing is. A secret or service-role key in a
 * NEXT_PUBLIC_ setting would be built into every page and sent to every browser, giving anyone who opens the app
 * the whole database. `setting` names the setting the value came from, so the message says which one to fix.
 */
export function publishableKeyProblem(key: string | undefined, setting = "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY"): string | null {
  if (!holdsSecretKey(key)) return null;
  return `${setting} holds a SECRET key, which would be sent to every browser. Take it out of that setting (the browser's setting takes only the publishable key, sb_publishable_...), and make a new secret key in Supabase (Project Settings > API Keys) because this one may have been seen.`;
}

/**
 * The NEXT_PUBLIC_ settings the app's code names, which is every one Next.js builds into the pages: it writes in the
 * value of each NEXT_PUBLIC_ setting the code spells out, and of no other. There are two for the browser's key, the
 * new NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY and, as a fallback, the old NEXT_PUBLIC_SUPABASE_ANON_KEY, and both are
 * built in even when only the first is used. (tests/supabase/keys.test.ts fails if the code names one not listed.)
 */
export const BROWSER_SETTINGS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
] as const;

/**
 * Each setting that is built into the pages (BROWSER_SETTINGS) and holds a secret or service-role key, one message
 * each, checked one by one, not only the one in use (empty when none does). next.config.ts passes process.env and
 * stops the build (and `next dev`) on any of these. Other NEXT_PUBLIC_ settings are never built in, so they are not
 * looked at: Vercel adds its own for every build, NEXT_PUBLIC_VERCEL_GIT_COMMIT_MESSAGE among them, and a commit
 * message that mentions sb_secret_ must not stop a deployment.
 */
export function publicSettingsProblems(settings: Record<string, string | undefined>): string[] {
  return BROWSER_SETTINGS.map((name) => publishableKeyProblem(settings[name], name)).filter(
    (problem): problem is string => problem !== null,
  );
}

/** What is wrong with a value for the server's key, or null when nothing is. */
export function secretKeyProblem(key: string | undefined): string | null {
  if (!key) return null;
  const kind = keyKind(key);
  if (kind === "publishable" || kind === "anon") {
    return "SUPABASE_SECRET_KEY (or SUPABASE_SERVICE_ROLE_KEY) holds the publishable key. The server needs a secret key (sb_secret_..., from Supabase Project Settings > API Keys).";
  }
  return null;
}

/** The project's address. */
export function supabaseUrl(): string {
  const url = filled(process.env.NEXT_PUBLIC_SUPABASE_URL);
  if (!url) throw new SupabaseSettingsError("NEXT_PUBLIC_SUPABASE_URL is not set, so the app cannot reach Supabase.");
  return url;
}

/** The key the browser, the proxy and the signed-in server client use (row-level security applies). */
export function publishableKey(): string {
  const current = filled(process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY);
  const old = filled(process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY);
  // Both settings are checked, not only the one in use: Next.js builds both values into the browser's code.
  const problem = publishableKeyProblem(current) ?? publishableKeyProblem(old, "NEXT_PUBLIC_SUPABASE_ANON_KEY");
  if (problem) throw new SupabaseSettingsError(problem);
  const key = current ?? old;
  if (!key) throw new SupabaseSettingsError("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY is not set, so the app cannot reach Supabase.");
  return key;
}

/** The server's key, which gets past row-level security. Never called in a browser. */
export function secretKey(): string {
  if (typeof window !== "undefined") throw new SupabaseSettingsError("The Supabase secret key was asked for in the browser. It is for the server alone.");
  const key = filled(process.env.SUPABASE_SECRET_KEY) ?? filled(process.env.SUPABASE_SERVICE_ROLE_KEY);
  if (!key) throw new SupabaseSettingsError("SUPABASE_SECRET_KEY is not set, so the server cannot reach the database.");
  const problem = secretKeyProblem(key);
  if (problem) throw new SupabaseSettingsError(problem);
  return key;
}

/** The names of the Supabase settings the server is missing, for a message that says which ones to set. */
export function missingSupabaseSettings(): string[] {
  const missing: string[] = [];
  if (!filled(process.env.NEXT_PUBLIC_SUPABASE_URL)) missing.push("NEXT_PUBLIC_SUPABASE_URL");
  if (!filled(process.env.SUPABASE_SECRET_KEY) && !filled(process.env.SUPABASE_SERVICE_ROLE_KEY)) missing.push("SUPABASE_SECRET_KEY");
  return missing;
}
