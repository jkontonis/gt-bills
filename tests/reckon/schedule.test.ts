/**
 * Noticing that the scheduled copy of the lists from Reckon (6:05 am Melbourne time, Monday to Friday) never arrived.
 * The database reports its call as a success as soon as it has queued it, so this is the only place a wrong secret
 * or address in supabase/cron.sql shows up. A warning must appear only once a weekday's 6:05 am plus the grace time
 * has gone by with no arrival: never on a weekend, never on a Monday morning before 8:05 am, and at the right moment
 * on either side of a change to or from daylight saving.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createMemoryRepo } from "@/lib/repo/memory";
import { getStatus } from "@/lib/reckon/session";
import { latestSyncJobDue, missedSyncJob, SYNC_JOB_GRACE_MS, SYNC_JOB_HOUR, SYNC_JOB_MINUTE } from "@/lib/reckon/schedule";
import type { Ctx } from "@/lib/app/ctx";

const MINUTE = 60_000;
const at = (iso: string) => new Date(iso);
const due = (iso: string) => new Date(latestSyncJobDue(Date.parse(iso))).toISOString();

// Melbourne is UTC+10 (AEST) from the first Sunday in April to the first Sunday in October, and UTC+11 (AEDT) for
// the rest of the year. 6:05 am AEDT is 19:05 UTC the day before; 6:05 am AEST is 20:05 UTC the day before.
//   Mon 14 Dec 2026, 6:05 am AEDT = 2026-12-13T19:05Z
//   Sun 4 Oct 2026, 2 am: daylight saving starts.   Sun 4 Apr 2027, 3 am: daylight saving ends.

describe("latestSyncJobDue: the latest weekday 6:05 am in Melbourne", () => {
  it("is this morning's 6:05 am on a weekday after it, and the last weekday's before it", () => {
    expect(due("2026-12-14T03:00:00Z")).toBe("2026-12-13T19:05:00.000Z"); // Mon 2 pm -> Mon 6:05
    expect(due("2026-12-13T19:05:00Z")).toBe("2026-12-13T19:05:00.000Z"); // exactly Mon 6:05
    expect(due("2026-12-13T19:04:59Z")).toBe("2026-12-10T19:05:00.000Z"); // Mon 6:04:59 -> Fri 6:05
    expect(due("2026-12-15T12:59:00Z")).toBe("2026-12-14T19:05:00.000Z"); // Tue 11:59 pm -> Tue 6:05
    expect(due("2026-12-15T13:01:00Z")).toBe("2026-12-14T19:05:00.000Z"); // Wed 12:01 am -> Tue 6:05
  });

  it("skips Saturday and Sunday", () => {
    expect(due("2026-12-12T01:00:00Z")).toBe("2026-12-10T19:05:00.000Z"); // Sat 12 pm -> Fri 6:05
    expect(due("2026-12-13T12:00:00Z")).toBe("2026-12-10T19:05:00.000Z"); // Sun 11 pm -> Fri 6:05
  });

  it("uses Melbourne's date, not UTC's: at 8 am Monday in Melbourne it is still Sunday in UTC", () => {
    expect(due("2026-12-13T21:00:00Z")).toBe("2026-12-13T19:05:00.000Z");
  });

  it("follows the change to daylight saving (first Sunday in October)", () => {
    expect(due("2026-10-02T01:00:00Z")).toBe("2026-10-01T20:05:00.000Z"); // Fri 2 Oct 11 am AEST -> 6:05 AEST
    expect(due("2026-10-04T12:00:00Z")).toBe("2026-10-01T20:05:00.000Z"); // Sun 4 Oct, after the change
    expect(due("2026-10-04T19:04:00Z")).toBe("2026-10-01T20:05:00.000Z"); // Mon 5 Oct 6:04 am AEDT
    expect(due("2026-10-04T19:05:00Z")).toBe("2026-10-04T19:05:00.000Z"); // Mon 5 Oct 6:05 am AEDT
  });

  it("follows the change back from daylight saving (first Sunday in April)", () => {
    expect(due("2027-04-02T01:00:00Z")).toBe("2027-04-01T19:05:00.000Z"); // Fri 2 Apr 12 pm AEDT -> 6:05 AEDT
    expect(due("2027-04-04T20:04:00Z")).toBe("2027-04-01T19:05:00.000Z"); // Mon 5 Apr 6:04 am AEST
    expect(due("2027-04-04T20:05:00Z")).toBe("2027-04-04T20:05:00.000Z"); // Mon 5 Apr 6:05 am AEST
  });
});

describe("missedSyncJob: whether a scheduled copy that was due never came", () => {
  const CONNECTED = "2026-11-02T00:00:00Z"; // set up weeks ago

  it("raises nothing when this morning's copy arrived", () => {
    expect(missedSyncJob(at("2026-12-14T03:00:00Z"), "2026-12-13T19:05:02Z", CONNECTED)).toBeNull();
    expect(missedSyncJob(at("2026-12-15T12:00:00Z"), "2026-12-14T19:05:40Z", CONNECTED)).toBeNull(); // Tue 11 pm
  });

  it("warns once 6:05 am plus the grace time has passed with no arrival that day", () => {
    const fridays = "2026-12-10T19:05:01Z"; // last arrival: Friday 11 Dec
    expect(SYNC_JOB_GRACE_MS).toBe(2 * 60 * MINUTE);
    expect(missedSyncJob(at("2026-12-14T21:04:00Z"), "2026-12-13T19:05:01Z", CONNECTED)).toBeNull(); // Tue 8:04 am: still in grace
    expect(missedSyncJob(at("2026-12-14T21:06:00Z"), "2026-12-13T19:05:01Z", CONNECTED)).toBe("2026-12-14T19:05:00.000Z"); // Tue 8:06 am
    expect(missedSyncJob(at("2026-12-14T03:00:00Z"), fridays, CONNECTED)).toBe("2026-12-13T19:05:00.000Z"); // Mon 2 pm: Monday's never came
  });

  it("raises nothing over a weekend, or on a Monday morning before 8:05 am, when Friday's copy came", () => {
    const fridays = "2026-12-10T19:05:01Z";
    expect(missedSyncJob(at("2026-12-11T23:00:00Z"), fridays, CONNECTED)).toBeNull(); // Sat 10 am
    expect(missedSyncJob(at("2026-12-13T12:59:00Z"), fridays, CONNECTED)).toBeNull(); // Sun 11:59 pm
    expect(missedSyncJob(at("2026-12-13T19:30:00Z"), fridays, CONNECTED)).toBeNull(); // Mon 6:30 am: due, but in grace
    expect(missedSyncJob(at("2026-12-13T21:04:00Z"), fridays, CONNECTED)).toBeNull(); // Mon 8:04 am
    expect(missedSyncJob(at("2026-12-13T21:06:00Z"), fridays, CONNECTED)).toBe("2026-12-13T19:05:00.000Z"); // Mon 8:06 am
  });

  it("names Friday's copy over the weekend when Friday's never came", () => {
    const thursdays = "2026-12-09T19:05:01Z";
    expect(missedSyncJob(at("2026-12-12T01:00:00Z"), thursdays, CONNECTED)).toBe("2026-12-10T19:05:00.000Z"); // Sat
    expect(missedSyncJob(at("2026-12-13T20:00:00Z"), thursdays, CONNECTED)).toBe("2026-12-10T19:05:00.000Z"); // Mon 7 am
  });

  it("counts an arrival a little before 6:05 am (the two clocks may differ), but not one the evening before", () => {
    expect(missedSyncJob(at("2026-12-14T03:00:00Z"), "2026-12-13T18:40:00Z", CONNECTED)).toBeNull(); // Mon 5:40 am
    expect(missedSyncJob(at("2026-12-14T03:00:00Z"), "2026-12-13T18:30:00Z", CONNECTED)).toBe("2026-12-13T19:05:00.000Z"); // Mon 5:30 am
    expect(missedSyncJob(at("2026-12-14T03:00:00Z"), "2026-12-13T09:00:00Z", CONNECTED)).toBe("2026-12-13T19:05:00.000Z"); // Sun 8 pm
  });

  it("gets the hour right on the Monday after daylight saving starts", () => {
    const fridayAest = "2026-10-01T20:05:03Z"; // Fri 2 Oct, 6:05 am AEST
    // Mon 5 Oct: 6:05 am AEDT is 19:05 UTC on the Sunday; the warning may come from 8:05 am AEDT (21:05 UTC)
    expect(missedSyncJob(at("2026-10-04T21:04:00Z"), fridayAest, CONNECTED)).toBeNull();
    expect(missedSyncJob(at("2026-10-04T21:06:00Z"), fridayAest, CONNECTED)).toBe("2026-10-04T19:05:00.000Z");
    expect(missedSyncJob(at("2026-10-04T21:06:00Z"), "2026-10-04T19:05:03Z", CONNECTED)).toBeNull();
    // the weekend of the change itself raises nothing
    expect(missedSyncJob(at("2026-10-03T16:30:00Z"), fridayAest, CONNECTED)).toBeNull(); // Sun 4 Oct 3:30 am AEDT
  });

  it("gets the hour right on the Monday after daylight saving ends", () => {
    const fridayAedt = "2027-04-01T19:05:03Z"; // Fri 2 Apr, 6:05 am AEDT
    // Mon 5 Apr: 6:05 am AEST is 20:05 UTC on the Sunday; the warning may come from 8:05 am AEST (22:05 UTC)
    expect(missedSyncJob(at("2027-04-04T22:04:00Z"), fridayAedt, CONNECTED)).toBeNull();
    expect(missedSyncJob(at("2027-04-04T22:06:00Z"), fridayAedt, CONNECTED)).toBe("2027-04-04T20:05:00.000Z");
    // an hour out, either way, would have warned at 7:05 am AEST (21:05 UTC)
    expect(missedSyncJob(at("2027-04-04T21:06:00Z"), fridayAedt, CONNECTED)).toBeNull();
  });

  it("when no copy has ever arrived, warns only about one due after the app was set up", () => {
    expect(missedSyncJob(at("2026-12-14T03:00:00Z"), null, null)).toBeNull();
    expect(missedSyncJob(at("2026-12-14T03:00:00Z"), null, "2026-12-14T00:00:00Z")).toBeNull(); // connected Mon 11 am, after 6:05
    expect(missedSyncJob(at("2026-12-15T21:06:00Z"), null, "2026-12-14T00:00:00Z")).toBe("2026-12-15T19:05:00.000Z"); // Wed 8:06 am
    expect(missedSyncJob(at("2026-12-14T03:00:00Z"), null, "2026-12-11T00:00:00Z")).toBe("2026-12-13T19:05:00.000Z"); // connected Fri 11 am
    expect(missedSyncJob(at("2026-12-13T03:00:00Z"), null, "2026-12-11T00:00:00Z")).toBeNull(); // ...but not that Sunday
  });

  it("does not depend on the server's own time zone", () => {
    const before = process.env.TZ;
    try {
      for (const tz of ["UTC", "America/Los_Angeles", "Australia/Perth"]) {
        process.env.TZ = tz;
        expect(due("2026-12-14T03:00:00Z"), tz).toBe("2026-12-13T19:05:00.000Z");
        expect(due("2027-04-04T20:05:00Z"), tz).toBe("2027-04-04T20:05:00.000Z");
      }
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });
});

describe("supabase/cron.sql", () => {
  const sql = readFileSync("supabase/cron.sql", "utf8");

  it("calls for the copy at the time the warning expects: 6:05 am Melbourne time, Monday to Friday", () => {
    const job = /cron\.schedule\('gt-bills-sync', '(\d+) ([\d,]+) \* \* \*', \$job\$([\s\S]*?)\$job\$\)/.exec(sql);
    expect(job).not.toBeNull();
    const [, minute, hours, body] = job!;
    expect(Number(minute)).toBe(SYNC_JOB_MINUTE);
    expect(hours).toBe("19,20"); // 6 am AEDT and 6 am AEST, in UTC
    expect(body).toContain(`extract(hour from (now() at time zone 'Australia/Melbourne')) = ${SYNC_JOB_HOUR}`);
    expect(body).toContain("extract(isodow from (now() at time zone 'Australia/Melbourne')) between 1 and 5");
    expect(body).toContain(`'{"job": "sync"}'::jsonb`);
  });

  it("says how to make the secret and where to see whether the calls got through", () => {
    for (const text of [sql, readFileSync(".env.example", "utf8")]) {
      expect(text).toContain("openssl rand -hex 32");
      expect(text).toContain("net._http_response");
    }
    // the place that always says "succeeded" is named only to warn against it
    expect(sql).toMatch(/Do not go by cron\.job_run_details/);
  });
});

describe("the Reckon status the screens read", () => {
  function ctxAt(iso: string): Ctx {
    const now = () => new Date(iso);
    return { repo: createMemoryRepo({ now }), now, env: {}, newId: () => crypto.randomUUID() };
  }

  it("says when the scheduled copy last arrived and which one is overdue, once Reckon is connected", async () => {
    const ctx = ctxAt("2026-12-15T03:00:00Z"); // Tue 2 pm
    await ctx.repo.saveConnection({ refresh_token_enc: "v1.q83vEjRWeJA.ASNFZ4mrze8BI0VniavN7w.3q2-7w", connected_at: "2026-11-02T00:00:00Z", last_sync_job_at: "2026-12-13T19:05:02Z" });
    const status = await getStatus(ctx);
    expect(moment(status.last_sync_job_at)).toBe(Date.parse("2026-12-13T19:05:02Z"));
    expect(status.sync_job_missed_at).toBe("2026-12-14T19:05:00.000Z");

    await ctx.repo.saveConnection({ last_sync_job_at: "2026-12-14T19:05:01Z" });
    expect((await getStatus(ctx)).sync_job_missed_at).toBeNull();
  });

  it("raises nothing before Reckon is connected", async () => {
    const ctx = ctxAt("2026-12-15T03:00:00Z");
    expect(await getStatus(ctx)).toMatchObject({ connected: false, last_sync_job_at: null, sync_job_missed_at: null });
    await ctx.repo.saveConnection({ connected_at: "2026-11-02T00:00:00Z" }); // details saved, but never signed in
    expect((await getStatus(ctx)).sync_job_missed_at).toBeNull();
  });
});

function moment(iso: string | null): number {
  expect(iso).not.toBeNull();
  return Date.parse(iso as string);
}
