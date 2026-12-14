/**
 * What every piece of server logic is handed: the database, the clock, the environment and a source of ids.
 * Route handlers make one with serverCtx(); tests make their own on the in-memory Repo with a clock they control.
 */
import { randomUUID } from "node:crypto";
import { serverRepo } from "@/lib/repo";
import type { Repo } from "@/lib/repo/types";

export interface Ctx {
  repo: Repo;
  now(): Date;
  env: Record<string, string | undefined>;
  /** For tests only. Production code leaves it out, so every call to Reckon goes through the send-once sender. */
  fetchImpl?: typeof fetch;
  newId(): string;
}

/** The real thing: the database through the service role, the real clock, process.env and random UUIDs. Server only. */
export function serverCtx(): Ctx {
  return {
    repo: serverRepo(),
    now: () => new Date(),
    env: process.env,
    newId: () => randomUUID(),
  };
}
