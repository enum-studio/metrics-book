import { describe, expect, it } from "vitest";
import {
  dayCounts,
  describeSchedule,
  freshnessOf,
  plannedIn,
  resolvePeriod,
  sourcesPeriodQuery,
  type Schedule,
} from "./source-period.js";

const daily = (cron: string, minutes: number[], more: Partial<Schedule> = {}) =>
  ({
    job: "chain",
    cron,
    timezone: "UTC",
    upcoming: [],
    daily_minutes: minutes,
    example: false,
    ...more,
  }) satisfies Schedule;
const at = (value: string) => Date.parse(value);

describe("period", () => {
  it("defaults to today in the zone and follows daylight saving", () => {
    const now = at("2026-12-18T23:30:00Z");
    const copenhagen = resolvePeriod({ tz: "Europe/Copenhagen" }, now);
    expect(copenhagen.days.map((day) => day.date)).toEqual(["2026-12-19"]);
    expect(new Date(copenhagen.since).toISOString()).toBe(
      "2026-12-18T23:00:00.000Z",
    );
    expect(resolvePeriod({}, now).days[0]?.date).toBe("2026-12-18");
    const spring = resolvePeriod(
      { day: "2027-03-28", tz: "Europe/Copenhagen" },
      now,
    );
    expect((spring.until - spring.since) / 3_600_000).toBe(23);
    const range = resolvePeriod(
      { since: "2026-12-12", until: "2026-12-18" },
      now,
    );
    expect(range.days).toHaveLength(7);
  });

  it("refuses what cannot be a period", () => {
    const refused = (query: object) =>
      sourcesPeriodQuery.safeParse(query).success;
    expect(refused({ day: "2026-12-17" })).toBe(true);
    expect(refused({ day: "2026-12-17", since: "2026-12-01" })).toBe(false);
    expect(refused({ until: "2026-12-17" })).toBe(false);
    expect(refused({ day: "2026-02-31" })).toBe(false);
    expect(refused({ since: "2026-12-18", until: "2026-12-17" })).toBe(false);
    expect(refused({ since: "2026-01-01", until: "2026-12-17" })).toBe(false);
    expect(refused({ tz: "Mars/Olympus" })).toBe(false);
    expect(refused({ tz: "Europe/Copenhagen" })).toBe(true);
  });
});

describe("schedule words", () => {
  it("says the cadence plainly", () => {
    expect(describeSchedule(daily("0 2 * * *", [120]))).toBe(
      "Every day at 02:00 UTC",
    );
    expect(describeSchedule(daily("30 6 * * 1-5", [390]))).toBe(
      "On weekdays at 06:30 UTC",
    );
    expect(describeSchedule(daily("0 6 * * 1", [360]))).toBe(
      "Every Monday at 06:00 UTC",
    );
    expect(describeSchedule(daily("0 */6 * * *", [0, 360, 720, 1080]))).toBe(
      "Every 6 hours",
    );
    expect(
      describeSchedule(
        daily(
          "0 * * * *",
          Array.from({ length: 24 }, (_, hour) => hour * 60),
        ),
      ),
    ).toBe("Every hour");
    expect(describeSchedule(daily("0 2,14 * * *", [120, 840]))).toBe(
      "Every 12 hours from 02:00 UTC",
    );
    expect(describeSchedule(daily("0 2,9,15 * * *", [120, 540, 900]))).toBe(
      "Every day at 02:00, 09:00, 15:00 UTC",
    );
  });
});

describe("planned runs", () => {
  it("lists a day's runs and honours the days a schedule is active", () => {
    const schedule = daily("0 2 * * 1", [120], {
      active_dates: ["2026-12-14"],
    });
    expect(
      plannedIn(
        schedule,
        at("2026-12-14T00:00:00Z"),
        at("2026-12-15T00:00:00Z"),
      ),
    ).toEqual([at("2026-12-14T02:00:00Z")]);
    expect(
      plannedIn(
        schedule,
        at("2026-12-15T00:00:00Z"),
        at("2026-12-16T00:00:00Z"),
      ),
    ).toEqual([]);
  });
});

describe("freshness", () => {
  const schedules = [daily("0 2 * * *", [120])];
  const now = at("2026-12-18T10:00:00Z");
  it("is late when the newest good load predates the latest planned one", () => {
    const late = freshnessOf(schedules, "2026-12-17T02:10:00.000Z", now);
    expect(late).toMatchObject({
      state: "late",
      expected_after: "2026-12-18T02:00:00.000Z",
    });
    expect(late.grace_seconds).toBe(2 * 3600);
    expect(freshnessOf(schedules, "2026-12-18T02:10:00.000Z", now).state).toBe(
      "fresh",
    );
  });
  it("waits out the grace before it calls a pipeline late", () => {
    expect(
      freshnessOf(
        schedules,
        "2026-12-17T02:10:00.000Z",
        at("2026-12-18T03:00:00Z"),
      ).state,
    ).toBe("fresh");
  });
  it("never calls an unscheduled project late", () => {
    expect(freshnessOf([], "2026-11-01T02:10:00.000Z", now).state).toBe(
      "unscheduled",
    );
    expect(freshnessOf(undefined, null, now).state).toBe("never");
    expect(
      freshnessOf(
        [{ ...daily("0 2 * * *", [120]), example: true }],
        "2026-11-01T02:10:00.000Z",
        now,
      ).state,
    ).toBe("unscheduled");
  });
});

describe("day counts", () => {
  it("counts what ran and marks a planned load nobody ran", () => {
    const period = resolvePeriod(
      { since: "2026-12-17", until: "2026-12-18" },
      at("2026-12-18T12:00:00Z"),
    );
    const runs = [
      {
        job: "chain",
        trigger: "schedule",
        started_at: at("2026-12-17T02:00:20Z"),
        status: "passed",
        rows: 100,
      },
      {
        job: "chain",
        trigger: "manual",
        started_at: at("2026-12-18T02:01:00Z"),
        status: "passed",
        rows: 5,
      },
      {
        job: "chain",
        trigger: "schedule",
        started_at: at("2026-12-17T09:00:00Z"),
        status: "failed",
        rows: 0,
      },
    ];
    const { days, planned } = dayCounts(
      period,
      runs,
      [daily("0 2 * * *", [120])],
      at("2026-12-18T12:00:00Z"),
    );
    expect(days[0]).toMatchObject({
      date: "2026-12-17",
      runs: 2,
      passed: 1,
      failed: 1,
      planned: 1,
      missed: 0,
      rows_loaded: 100,
    });
    // A run started by hand does not stand in for the scheduled one.
    expect(days[1]).toMatchObject({
      date: "2026-12-18",
      runs: 1,
      planned: 1,
      missed: 1,
    });
    expect(planned.map((entry) => entry.missed)).toEqual([false, true]);
  });
  it("lists no planned instants for a long period", () => {
    const period = resolvePeriod(
      { since: "2026-12-01", until: "2026-12-18" },
      at("2026-12-18T12:00:00Z"),
    );
    expect(
      dayCounts(
        period,
        [],
        [daily("0 2 * * *", [120])],
        at("2026-12-18T12:00:00Z"),
      ).planned,
    ).toEqual([]);
  });
});
