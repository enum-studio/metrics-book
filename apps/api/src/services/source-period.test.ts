import { describe, expect, it } from "vitest";
import {
  dayCounts,
  describeSchedule,
  freshnessOf,
  nearestZone,
  periodRefusal,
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

  it("refuses what cannot be a period, and says what passes", () => {
    const now = at("2026-12-18T12:00:00Z");
    const refusal = (query: object) =>
      periodRefusal(sourcesPeriodQuery.parse(query), now);
    expect(refusal({ day: "2026-12-17" })).toBeNull();
    expect(refusal({ tz: "Europe/Copenhagen" })).toBeNull();
    expect(refusal({ since: "2026-11-18", until: "2026-12-18" })).toBeNull();
    expect(refusal({ day: "2026-12-17", since: "2026-12-01" })).toMatchObject({
      field: "day",
      suggestion: "Send day=2026-12-17 alone, or since and until without day.",
    });
    expect(refusal({ until: "2026-12-17" })).toMatchObject({ field: "until" });
    expect(refusal({ day: "2026-02-31" })).toMatchObject({
      field: "day",
      rule: "Use a real calendar date.",
    });
    expect(refusal({ since: "2026-12-18", until: "2026-12-17" })).toMatchObject(
      {
        field: "since",
        suggestion: "Send since=2026-12-17 and until=2026-12-18.",
      },
    );
    // At most 31 days: 18 November to 18 December is 31 days; one more is refused.
    expect(refusal({ since: "2026-11-17", until: "2026-12-18" })).toMatchObject(
      {
        field: "until",
        suggestion: "Send until=2026-12-17 or earlier.",
      },
    );
    // At most 400 days back.
    expect(refusal({ day: "2025-11-01" })).toMatchObject({
      field: "day",
      suggestion: "Start on 2025-11-13 or later.",
    });
    expect(refusal({ day: "2025-11-13" })).toBeNull();
  });

  it("validates the zone against the runtime's list and names the nearest", () => {
    const now = at("2026-12-18T12:00:00Z");
    const refusal = (tz: string) => periodRefusal({ tz }, now);
    expect(refusal("UTC")).toBeNull();
    expect(refusal("America/Los_Angeles")).toBeNull();
    expect(refusal("Europe/Copenhagn")).toMatchObject({
      field: "tz",
      value: "Europe/Copenhagn",
      suggestion: "Send tz=Europe/Copenhagen.",
    });
    expect(refusal("Mars/Olympus")).toMatchObject({
      suggestion: "Send tz=UTC.",
    });
    // A value that could reach SQL is a bad name, never an interpolation.
    expect(refusal("UTC'; select 1;--")).toMatchObject({ field: "tz" });
    expect(refusal("+05:00")).toMatchObject({ field: "tz" });
    expect(nearestZone("europe/copenhagen")).toBe("Europe/Copenhagen");
  });

  it("starts the day at the zone's midnight across the clock change", () => {
    const now = at("2027-03-29T12:00:00Z");
    const days = resolvePeriod(
      { since: "2027-03-27", until: "2027-03-29", tz: "Europe/Copenhagen" },
      now,
    ).days;
    expect(days.map((day) => (day.end - day.start) / 3_600_000)).toEqual([
      24, 23, 24,
    ]);
    expect(new Date(days[2]?.start ?? 0).toISOString()).toBe(
      "2027-03-28T22:00:00.000Z",
    );
    const autumn = resolvePeriod(
      { day: "2026-10-25", tz: "Europe/Copenhagen" },
      now,
    );
    expect((autumn.until - autumn.since) / 3_600_000).toBe(25);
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
  it("names the reader's time first and UTC second", () => {
    const winter = at("2026-12-18T12:00:00Z");
    const summer = at("2026-07-18T12:00:00Z");
    expect(
      describeSchedule(daily("0 2 * * *", [120]), "Europe/Copenhagen", winter),
    ).toBe("Every day at 03:00 CET (02:00 UTC)");
    expect(
      describeSchedule(daily("0 2 * * *", [120]), "Europe/Copenhagen", summer),
    ).toBe("Every day at 04:00 CEST (02:00 UTC)");
    expect(
      describeSchedule(daily("0 6 * * 1", [360]), "Asia/Tokyo", winter),
    ).toBe("Every Monday at 15:00 GMT+9 (06:00 UTC)");
    // A cadence of whole gaps needs no zone.
    expect(
      describeSchedule(
        daily("0 */6 * * *", [0, 360, 720, 1080]),
        "Europe/Copenhagen",
        winter,
      ),
    ).toBe("Every 6 hours");
    // Past midnight in the reader's zone, the weekday is still the UTC one.
    expect(
      describeSchedule(
        daily("30 23 * * 1-5", [1410]),
        "Europe/Copenhagen",
        winter,
      ),
    ).toBe("On weekdays at 00:30 CET (23:30 UTC), on the UTC days");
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
  it.each([
    ["hourly at five past", "5 * * * *", 60, 5],
    ["every 15 minutes", "*/15 * * * *", 15, 0],
    ["every 5 minutes", "*/5 * * * *", 5, 0],
  ])(
    "stays late at every minute of a dead schedule: %s",
    (_, cron, gap, from) => {
      const often = [
        daily(
          cron,
          Array.from({ length: 1440 / gap }, (_, index) => from + index * gap),
        ),
      ];
      const states = (last: string) =>
        new Set(
          Array.from({ length: 60 }, (_, minute) => {
            const time = at("2026-12-18T10:00:30Z") + minute * 60_000;
            return freshnessOf(often, last, time).state;
          }),
        );
      // Nothing loaded for three days: no new planned time makes it look fine.
      expect(states("2026-12-15T10:06:00.000Z")).toEqual(new Set(["late"]));
      // The load of the time before is enough until this one's grace has passed.
      const newest = at("2026-12-18T10:00:00Z") + from * 60_000;
      const before = new Date(newest - gap * 60_000 + 60_000).toISOString();
      expect(freshnessOf(often, before, newest + 14 * 60_000).state).toBe(
        gap < 15 ? "late" : "fresh",
      );
      expect(freshnessOf(often, before, newest + 16 * 60_000).state).toBe(
        "late",
      );
    },
  );
  it("says failed, not late, when the latest load failed", () => {
    const id = "11111111-1111-4111-8111-111111111111";
    expect(
      freshnessOf(schedules, "2026-12-17T02:10:00.000Z", now, {
        status: "failed",
        run_id: id,
        at: "2026-12-18T02:00:10.000Z",
      }),
    ).toMatchObject({
      state: "failed",
      failed_run_id: id,
      failed_at: "2026-12-18T02:00:10.000Z",
      last_success_at: "2026-12-17T02:10:00.000Z",
    });
    expect(
      freshnessOf([], null, now, {
        status: "failed",
        run_id: id,
        at: "2026-12-18T02:00:10.000Z",
      }).state,
    ).toBe("failed");
    // A later success leaves nothing to report but the schedule.
    expect(
      freshnessOf(schedules, "2026-12-18T02:10:00.000Z", now, {
        status: "passed",
        run_id: id,
        at: "2026-12-18T02:00:10.000Z",
      }).state,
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
  it("does not mark a planned load missed when its run starts a little late", () => {
    const now = at("2026-12-18T12:00:00Z");
    const period = resolvePeriod({ day: "2026-12-18" }, now);
    const run = (started: string) => ({
      job: "chain",
      trigger: "schedule",
      started_at: at(started),
      status: "passed",
      rows: 1,
    });
    const schedule = [daily("0 2 * * *", [120])];
    for (const started of [
      "2026-12-18T02:02:00Z",
      "2026-12-18T01:59:00Z",
      "2026-12-18T03:10:00Z",
    ])
      expect(
        dayCounts(period, [run(started)], schedule, now).days[0],
      ).toMatchObject({ planned: 1, missed: 0 });
    // Not yet past its grace: nothing is missed that may still start.
    expect(
      dayCounts(period, [], schedule, at("2026-12-18T02:10:00Z")).days[0],
    ).toMatchObject({ missed: 0 });
    expect(dayCounts(period, [], schedule, now).days[0]).toMatchObject({
      missed: 1,
    });
  });
  it("keeps the planned time a first run served and the times ahead, and drops the past before it", () => {
    const period = resolvePeriod(
      { day: "2026-12-18" },
      at("2026-12-18T12:00:00Z"),
    );
    const schedule = [daily("0 2,8,20 * * *", [120, 480, 1200])];
    const planned = (first: string | null) =>
      dayCounts(
        period,
        first
          ? [
              {
                job: "chain",
                trigger: "schedule",
                started_at: at(first),
                status: "passed",
                rows: 1,
              },
            ]
          : [],
        schedule,
        at("2026-12-18T12:00:00Z"),
        null,
        first ? at(first) : null,
      ).planned.map((entry) => [entry.at.slice(11, 16), entry.missed]);
    expect(planned("2026-12-18T08:00:09Z")).toEqual([
      ["08:00", false],
      ["20:00", false],
    ]);
    expect(planned(null)).toEqual([["20:00", false]]);
  });
  it("counts a month of every-minute loads without a plan per load", () => {
    const period = resolvePeriod(
      { since: "2026-11-18", until: "2026-12-18" },
      at("2026-12-19T00:00:00Z"),
    );
    const everyMinute = Array.from({ length: 1440 }, (_, minute) => minute);
    const started = Date.now();
    const { days } = dayCounts(
      period,
      [],
      [daily("* * * * *", everyMinute)],
      at("2026-12-19T00:00:00Z"),
    );
    expect(days).toHaveLength(31);
    expect(days[0]).toMatchObject({ planned: 1440, missed: 1440 });
    // Every planned minute with no run is missed; the work is one pass.
    expect(Date.now() - started).toBeLessThan(3000);
  });
  it("lists no planned instants for a long period", () => {
    const period = resolvePeriod(
      { since: "2026-11-20", until: "2026-12-18" },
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
