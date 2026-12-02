import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import {
  SourceScheduleSummary,
  SourceSchedules,
  TodaysRefreshes,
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

it("puts every pipeline on one day track with the next run outlined and the stages in a legend", async () => {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-31T12:10:00Z"));
  const source = (name: string, ...schedules: Schedule[]): Source => ({
    id: `source:${name.toLowerCase()}`,
    label: name,
    name: name.toLowerCase(),
    description: null,
    resources: [],
    refresh_schedules: schedules,
  });
  const early: Schedule = {
    ...hourly,
    cron: "0 5 * * *",
    daily_minutes: [300],
    job: "chain",
    example: false,
  };
  const late: Schedule = {
    ...early,
    cron: "0 18 * * *",
    daily_minutes: [1080],
  };
  const sources = [
    source("Orders", early, late),
    source("Inventory", hourly),
    { ...source("Rates"), refresh_schedules: undefined },
  ];
  const base = createRootRoute();
  const list = createRoute({
    getParentRoute: () => base,
    path: "/",
    component: () => <TodaysRefreshes sources={sources} />,
  });
  const detail = createRoute({
    getParentRoute: () => base,
    path: "catalog/data-sources/$source",
  });
  const router = createRouter({
    routeTree: base.addChildren([list, detail]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(<RouterProvider router={router} />);
      await router.load();
    });
    expect(host.querySelector("h2")?.textContent).toBe("Today's refreshes");
    expect(host.textContent).toMatch(/Load.*Transform.*Publish/u);
    const orders = host.querySelector('[data-refresh-track="Orders"]');
    const marks = orders?.querySelectorAll(".refresh-run");
    expect(marks).toHaveLength(2);
    expect(marks?.[0]?.classList.contains("refresh-run-past")).toBe(true);
    expect(marks?.[1]?.getAttribute("data-next")).toBe("true");
    expect(
      [...(marks?.[1]?.children ?? [])].map((stage) => stage.className),
    ).toEqual(["refresh-load", "refresh-transform", "refresh-publish"]);
    expect(
      (marks?.[1] as HTMLElement | undefined)?.style.getPropertyValue("--x"),
    ).toBe("75%");
    expect(orders?.getAttribute("aria-label")).toContain(
      "Orders refreshes 2 schedules; 2 runs today, next",
    );
    expect(
      (
        orders?.querySelector(".refresh-now") as HTMLElement | null
      )?.style.getPropertyValue("--x"),
    ).toMatch(/^50\.69/u);
    const inventory = host.querySelector('[data-refresh-track="Inventory"]');
    expect(inventory?.querySelectorAll(".refresh-run")).toHaveLength(24);
    expect(inventory?.querySelector("[data-next]")?.getAttribute("title")).toBe(
      "13:00 UTC: load, then transform, then publish",
    );
    expect(
      host.querySelector('a[href="/catalog/data-sources/source%3Arates"]')
        ?.nextElementSibling?.textContent,
    ).toBe("No schedule published");
    expect(
      host
        .querySelector('[data-refresh-track="Rates"]')
        ?.getAttribute("aria-label"),
    ).toContain("no run today");
  } finally {
    act(() => {
      root.unmount();
    });
  }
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
          <SourceScheduleSummary schedules={[hourly]} />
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
