import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import {
  nextRun,
  plannedWithin,
  SourceSchedules,
  useScheduleClock,
} from "./source-schedules";
import type { Sources } from "./queries";

type Source = Sources["sources"][number];
type Schedule = NonNullable<Source["refresh_schedules"]>[number];

const hourly: Schedule = {
  job: "chain",
  cron: "0 * * * *",
  timezone: "UTC",
  upcoming: [],
  daily_minutes: Array.from({ length: 24 }, (_, hour) => hour * 60),
  example: true,
};

function Next() {
  return <time dateTime={nextRun([hourly], useScheduleClock())} />;
}

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
afterEach(() => {
  vi.restoreAllMocks();
});

it("labels the demo schedule and continues an hourly recurrence across a UTC year boundary", () => {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-31T23:59:00Z"));
  const html = renderToStaticMarkup(<SourceSchedules schedules={[hourly]} />);
  expect(html).toContain("Example upcoming runs");
  expect(html).toContain("2027-01-01T00:00:00.000Z");
  expect(html).toContain("2027-01-01T03:00:00.000Z");
  expect(html).toContain("Hourly");
  expect(html).toMatch(/Load.*Transform.*Publish/u);
});

it("keeps restricted schedules on their published dates and omits expired forecasts", () => {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-31T23:59:00Z"));
  const restricted: Schedule = {
    ...hourly,
    cron: "0 8 * * 1-5",
    daily_minutes: [480],
    active_dates: ["2026-12-31", "2027-01-01", "2027-01-04"],
    upcoming: ["2026-12-31T08:00:00Z"],
    example: false,
  };
  const html = renderToStaticMarkup(
    <SourceSchedules schedules={[restricted]} />,
  );
  expect(html).toContain("2027-01-01T08:00:00.000Z");
  expect(html).toContain("2027-01-04T08:00:00.000Z");
  expect(html).not.toContain("2027-01-02T");
  expect(html).not.toContain("2026-12-31T");
  expect(html).not.toContain("Example");
  expect(html).toContain("1 run on scheduled days");
});

it("reports an empty or expired calendar without guessing its next date", () => {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2027-01-02T00:00:00Z"));
  const html = renderToStaticMarkup(
    <SourceSchedules
      schedules={[{ ...hourly, active_dates: ["2027-01-01"] }]}
    />,
  );
  expect(html).toContain("No upcoming runs are available");
  expect(html).not.toContain("<time");
  expect(renderToStaticMarkup(<SourceSchedules schedules={[]} />)).toContain(
    "No schedule configured",
  );
});

it("lists a day's planned loads from the schedules that load, once each", () => {
  const start = Date.parse("2026-12-31T23:00:00Z");
  const daily: Schedule = { ...hourly, daily_minutes: [300] };
  const iso = (schedules: Schedule[]) =>
    plannedWithin(schedules, start, start + 86_400_000).map((at) =>
      new Date(at).toISOString(),
    );
  expect(iso([daily, { ...daily, cron: "0 5 * * 5" }])).toEqual([
    "2027-01-01T05:00:00.000Z",
  ]);
  expect(iso([hourly])).toHaveLength(24);
  expect(iso([{ ...daily, loads_pipelines: false }])).toEqual([]);
  expect(iso([{ ...daily, active_dates: ["2026-12-31"] }])).toEqual([]);
});

it("updates open schedules together at the next minute boundary and cleans up the clock", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(Date.parse("2026-12-31T23:59:45Z"));
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    act(() => {
      root.render(
        <>
          <Next />
          <SourceSchedules schedules={[hourly]} />
        </>,
      );
    });
    const next = () =>
      [...host.querySelectorAll("time")]
        .slice(0, 2)
        .map((time) => time.dateTime);
    expect(next()).toEqual([
      "2027-01-01T00:00:00.000Z",
      "2027-01-01T00:00:00.000Z",
    ]);
    expect(vi.getTimerCount()).toBe(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(next()).toEqual([
      "2027-01-01T01:00:00.000Z",
      "2027-01-01T01:00:00.000Z",
    ]);
    expect(vi.getTimerCount()).toBe(1);
  } finally {
    act(() => {
      root.unmount();
    });
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  }
});
