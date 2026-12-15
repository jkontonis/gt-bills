/**
 * The inbox's check on Reckon before bills are sent: a weekday's automatic copy of the lists that never arrived is
 * passed on as a warning, without holding sending back.
 */
import { describe, expect, it } from "vitest";
import { judgeReadiness } from "@/components/inbox/ReckonReadiness";
import { connectStepWords } from "@/components/settings/reckonSteps";
import type { ReckonStatusResponse } from "@/lib/api/types";

const NOW = Date.parse("2026-12-15T03:00:00Z"); // Tue 15 Dec 2026, 2 pm in Melbourne

const READY: ReckonStatusResponse = {
  connected: true,
  file_path: "Q:\\G&T Chickens.QBW",
  file_username: "api",
  has_file_password: true,
  connected_at: "2026-11-02T00:00:00Z",
  company_name: "G&T Chickens Pty Ltd",
  last_sync_at: "2026-12-13T19:06:10Z",
  last_sync_error: null,
  sync_in_progress: false,
  last_sync_job_at: "2026-12-13T19:05:02Z",
  sync_job_missed_at: null,
  paused_until: null,
  last_error: null,
  refresh_token_obtained_at: "2026-11-02T00:00:00Z",
  configured: true,
  missing_env: [],
};

describe("judgeReadiness and the automatic morning copy", () => {
  it("is plainly ready when nothing was missed", () => {
    expect(judgeReadiness(READY, NOW)).toEqual({ phase: "ready" });
  });

  it("stays ready, with a warning naming when the copy was due, when one was missed", () => {
    const missed = { ...READY, sync_job_missed_at: "2026-12-14T19:05:00.000Z" };
    expect(judgeReadiness(missed, NOW)).toEqual({ phase: "ready", missedCopy: "2026-12-14T19:05:00.000Z" });
  });

  it("leaves a real block as it was: a missed copy is no reason to stop sending, and no reason to hide what does", () => {
    const paused = { ...READY, sync_job_missed_at: "2026-12-14T19:05:00.000Z", paused_until: "2026-12-15T04:00:00Z" };
    expect(judgeReadiness(paused, NOW)).toMatchObject({ phase: "blocked" });
  });
});

describe("judgeReadiness when the sign-in is gone", () => {
  it("says the connection has run out, and that an admin connects again, when Reckon ended a sign-in that worked", () => {
    const ended = { ...READY, connected: false, last_error: "Reckon would not renew the sign-in (invalid_grant)." };
    const said = judgeReadiness(ended, NOW);
    expect(said).toMatchObject({ phase: "blocked", title: "The connection to Reckon has run out", inSettings: true });
    expect(said.phase === "blocked" && said.body).toMatch(/nothing can be sent until an admin connects to Reckon again\.$/);
    expect(said.phase === "blocked" && said.body).toMatch(/they stay where they are/);
  });

  it("still says Reckon is not connected when it never was (or an admin disconnected it)", () => {
    const never = { ...READY, connected: false, connected_at: null, file_path: null, last_sync_at: null };
    expect(judgeReadiness(never, NOW)).toMatchObject({ phase: "blocked", title: "Reckon is not connected" });
  });
});

describe("Settings, step 2, when the sign-in is gone", () => {
  it("asks to connect again, keeping the company file, once Reckon has ended a sign-in that worked", () => {
    expect(connectStepWords({ connected_at: "2026-11-02T00:00:00Z" })).toEqual({
      summary: "Reckon has ended the app's sign-in, so nothing can be sent. Connect again: the company file details below are kept.",
      button: "Connect again",
    });
  });

  it("asks to connect to Reckon the first time", () => {
    expect(connectStepWords({ connected_at: null })).toEqual({ summary: "Sign in to Reckon once so the app can send bills for you.", button: "Connect to Reckon" });
  });
});
