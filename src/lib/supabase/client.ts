"use client";

import { createBrowserClient } from "@supabase/ssr";
import { publishableKey, supabaseUrl } from "./keys";

let client: ReturnType<typeof createBrowserClient> | null = null;

export function supabaseBrowser() {
  if (!client) {
    client = createBrowserClient(supabaseUrl(), publishableKey());
  }
  return client;
}
