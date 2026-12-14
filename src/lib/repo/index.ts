/**
 * The way in to the data-access layer.
 *
 *   import { serverRepo, StaleVersionError } from "@/lib/repo";
 *   const repo = serverRepo();            // in a route handler or server component, after checking who is signed in
 *
 * Tests of logic that sits on top of the Repo use the in-memory one instead:
 *
 *   import { createMemoryRepo } from "@/lib/repo/memory";
 */
import { missingSupabaseSettings } from "@/lib/supabase/keys";
import { supabaseAdmin } from "@/lib/supabase/server";
import { createSupabaseRepo } from "./supabase";
import type { Repo } from "./types";

/**
 * The Repo on the real database, using the secret (service-role) key. Server only. It bypasses row-level security, so the
 * caller must already have checked the signed-in staff member (currentStaff in lib/supabase/server).
 */
export function serverRepo(): Repo {
  if (typeof window !== "undefined") {
    throw new Error("serverRepo() was called in the browser. It holds the service-role key and only ever runs on the server.");
  }
  // Said here by name, because supabase-js would only say "supabaseUrl is required" (the values are never printed).
  const missing = missingSupabaseSettings();
  if (missing.length) {
    throw new Error(`The server cannot reach the database: ${missing.join(" and ")} ${missing.length === 1 ? "is" : "are"} not set.`);
  }
  return createSupabaseRepo(supabaseAdmin());
}

export { createSupabaseRepo } from "./supabase";
export { createMemoryRepo, memoryStaff, DEFAULT_SETTINGS } from "./memory";
export type { MemoryRepo, MemoryState } from "./memory";
export { BillNotEditableError, NotFoundError, RepoDatabaseError, RepoInputError, StaleVersionError } from "./errors";
export { SAVEABLE_STATUSES, isStorableText, isUuid, refKey } from "./checks";
export type { BillFilter, BillPatch, BillSystemPatch, NewDocument, Repo } from "./types";
