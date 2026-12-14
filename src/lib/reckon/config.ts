import { ReckonConfigError, type ReckonConfig } from "@/lib/reckon/types";

/** Reckon's live services. RECKON_API_BASE / RECKON_IDENTITY_BASE override them, e.g. to point at the local mock. */
export const DEFAULT_API_BASE = "https://api.reckon.com/RAH";
export const DEFAULT_IDENTITY_BASE = "https://identity.reckon.com";
/**
 * Reckon's authorisation guide: "you should always be asking for read, write and offline access. Offline access
 * allows you to use refresh tokens with the API." Their sample call and Postman collection also ask for openid.
 */
export const DEFAULT_SCOPE = "openid read write offline_access";

const REQUIRED = ["RECKON_CLIENT_ID", "RECKON_CLIENT_SECRET", "RECKON_REDIRECT_URI", "RECKON_SUBSCRIPTION_KEY"] as const;

/**
 * Reads the Reckon settings from the environment. Throws ReckonConfigError naming every setting that is missing
 * (or unusable), so whoever is setting the app up can fix them all in one go.
 */
export function reckonConfigFromEnv(env: Record<string, string | undefined> = process.env): ReckonConfig {
  const read = (name: string) => (env[name] ?? "").trim();

  const problems: string[] = REQUIRED.filter((name) => !read(name));

  const apiBase = cleanBase(read("RECKON_API_BASE") || DEFAULT_API_BASE);
  const identityBase = cleanBase(read("RECKON_IDENTITY_BASE") || DEFAULT_IDENTITY_BASE);
  const apiProblem = baseProblem(apiBase);
  const identityProblem = baseProblem(identityBase);
  if (apiProblem) problems.push(`RECKON_API_BASE (${apiProblem})`);
  // The API version is added per call (v4 to send and check, v2 for the file list). Reckon's Postman environment
  // keeps ".../RAH/v4" in one variable, so it is an easy thing to paste here by mistake.
  else if (/\/v\d+$/i.test(apiBase)) problems.push("RECKON_API_BASE (leave the /v4 off the end, e.g. https://api.reckon.com/RAH)");
  if (identityProblem) problems.push(`RECKON_IDENTITY_BASE (${identityProblem})`);

  if (problems.length) throw new ReckonConfigError(problems);

  return {
    apiBase,
    identityBase,
    clientId: read("RECKON_CLIENT_ID"),
    clientSecret: read("RECKON_CLIENT_SECRET"),
    // Only trimmed, never tidied up: Reckon rejects a callback that is not "a direct match" with the registered one.
    redirectUri: read("RECKON_REDIRECT_URI"),
    subscriptionKey: read("RECKON_SUBSCRIPTION_KEY"),
    scope: read("RECKON_SCOPE").split(/\s+/).filter(Boolean).join(" ") || DEFAULT_SCOPE,
  };
}

function cleanBase(value: string): string {
  return value.replace(/\/+$/, "");
}

/**
 * Every call carries the access token, and sending a bill carries the company-file password, so a base address
 * must be https. Plain http is allowed only for this machine (the local mock).
 */
function baseProblem(base: string): string | null {
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    return "not a full web address";
  }
  if (url.search || url.hash) return "must not contain ? or #";
  if (url.username || url.password) return "must not contain a username or password";
  if (url.protocol === "https:") return null;
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol === "http:" && local) return null;
  return "must start with https://";
}
