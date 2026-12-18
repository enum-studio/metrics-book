import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { sourcesSearch } from "../../url-state";

const search = (value: object) =>
  sourcesSearch(value as Parameters<typeof sourcesSearch>[0]);
import {
  ageWords,
  lengthWords,
  momentWords,
  periodRequest,
  periodWords,
  zoneName,
} from "./period";
import type { Sources, Syncs } from "./queries";
import { RefreshesCard } from "./source-runs";
import { behindWords, deliveryFailure, loadFailure } from "./status";

vi.mock("./period", async (original) => ({
  ...(await original<typeof import("./period")>()),
  readerZone: () => "Europe/Copenhagen",
}));

type Source = Sources["sources"][number];
type Period = NonNullable<Sources["period"]>;
type Schedule = NonNullable<Source["refresh_schedules"]>[number];
type Run = NonNullable<Source["activity"]>["runs"][number];

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
afterEach(() => {
  vi.restoreAllMocks();
});

const nightly: Schedule = {
  job: "chain",
  cron: "0 2 * * *",
  timezone: "UTC",
  upcoming: [],
  daily_minutes: [120],
  example: false,
  summary: "Every day at 03:00 CET (02:00 UTC)",
  stages: ["load", "transform", "publish"],
  loads_pipelines: true,
};
const day = (date: string, start: string, end: string) => ({
  date,
  start,
  end,
});
const run = (id: string, more: Partial<Run>): Run => ({
  run_id: `00000000-0000-4000-8000-00000000000${id}`,
  job: "chain",
  trigger: "schedule",
  status: "passed",
  started_at: "2026-12-17T02:00:10.000Z",
  finished_at: "2026-12-17T02:09:00.000Z",
  duration_ms: 120_000,
  rows_loaded: 10,
  loaded: true,
  partial: false,
  stages: [
    {
      stage: "transform",
      status: "passed",
      started_at: "2026-12-17T02:03:00.000Z",
      duration_ms: 300_000,
    },
    {
      stage: "publish",
      status: "passed",
      started_at: "2026-12-17T02:08:00.000Z",
      duration_ms: 50_000,
    },
  ],
  ...more,
});
const counts = (date: string, more: object) => ({
  date,
  start: `${date}T00:00:00.000Z`,
  end: `${date}T23:59:59.000Z`,
  runs: 0,
  passed: 0,
  failed: 0,
  skipped: 0,
  planned: 1,
  missed: 0,
  rows_loaded: 0,
  ...more,
});
const source = (
  label: string,
  schedules: Schedule[],
  runs: Run[],
  days: ReturnType<typeof counts>[],
  planned: { at: string; job: string; missed: boolean; ran: boolean }[] = [],
): Source => ({
  id: `source:${label.toLowerCase()}`,
  name: label.toLowerCase(),
  label,
  description: null,
  resources: [],
  refresh_schedules: schedules,
  activity: {
    runs,
    runs_truncated: false,
    days,
    planned,
    run_count: runs.length,
    without_load: 0,
    passed: runs.filter((entry) => entry.status === "passed").length,
    failed: runs.filter((entry) => entry.status === "failed").length,
    skipped: 0,
    rows_loaded: 0,
  },
});

async function show(card: React.ReactNode, now: string) {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse(now));
  const base = createRootRoute();
  const index = createRoute({
    getParentRoute: () => base,
    path: "/catalog/data-sources",
    validateSearch: sourcesSearch,
    component: () => card,
  });
  const detail = createRoute({
    getParentRoute: () => base,
    path: "catalog/data-sources/$source",
  });
  const router = createRouter({
    routeTree: base.addChildren([index, detail]),
    history: createMemoryHistory({ initialEntries: ["/catalog/data-sources"] }),
  });
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () => {
    root.render(<RouterProvider router={router} />);
    await router.load();
  });
  return {
    host,
    close: () => {
      act(() => {
        root.unmount();
      });
    },
  };
}

const yesterday: Period = {
  since: "2026-12-16T23:00:00.000Z",
  until: "2026-12-17T23:00:00.000Z",
  tz: "Europe/Copenhagen",
  generated_at: "2026-12-18T08:00:00.000Z",
  counts_since: null,
  days: [
    day("2026-12-17", "2026-12-16T23:00:00.000Z", "2026-12-17T23:00:00.000Z"),
  ],
};

it("draws what ran by stage, the failed run as a way in, and a planned run nobody ran", async () => {
  const failed = run("2", {
    status: "failed",
    trigger: "manual",
    started_at: "2026-12-17T09:00:00.000Z",
    finished_at: "2026-12-17T09:01:00.000Z",
    stages: [],
  });
  const orders = source(
    "Orders",
    [nightly],
    [run("1", {}), failed],
    [counts("2026-12-17", { runs: 2, passed: 1, failed: 1 })],
    [
      {
        at: "2026-12-17T02:00:00.000Z",
        job: "chain",
        missed: false,
        ran: true,
      },
      {
        at: "2026-12-17T18:00:00.000Z",
        job: "chain",
        missed: true,
        ran: false,
      },
    ],
  );
  const { host, close } = await show(
    <RefreshesCard
      sources={[orders]}
      period={yesterday}
      state={{ period: "yesterday" }}
    />,
    "2026-12-18T08:00:00Z",
  );
  try {
    expect(host.querySelector("h2")?.textContent).toBe("Yesterday's refreshes");
    // The schedule in words: the reader's time first, UTC second.
    expect(host.textContent).toContain("Every day at 03:00 CET (02:00 UTC)");
    expect(host.textContent).toContain("loads this pipeline");
    const track = host.querySelector('[data-refresh-track="Orders"]');
    const bars = track?.querySelectorAll(".refresh-actual");
    expect(bars).toHaveLength(2);
    expect(
      [...(bars?.[0]?.children ?? [])].map((stage) => stage.className),
    ).toEqual(["refresh-load", "refresh-transform", "refresh-publish"]);
    // A failed run opens its history, filtered to failures.
    const failedBar = track?.querySelector("a.refresh-run-failed");
    expect(failedBar?.getAttribute("href")).toBe(
      "/catalog/data-sources/source%3Aorders?tab=history&only=failed",
    );
    expect(track?.querySelector(".refresh-run-manual")).not.toBeNull();
    expect(track?.querySelectorAll(".refresh-missed")).toHaveLength(1);
    expect(track?.getAttribute("aria-label")).toBe(
      "Orders: 2 runs, 1 failed, 1 planned load did not happen",
    );
    // The same runs as a list, one row each, in the reader's time.
    const rows = [...host.querySelectorAll("tbody tr")].map(
      (row) => row.textContent,
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain("10:00");
    expect(rows[0]).toContain("Started by hand");
    expect(rows[0]).toContain("Failed");
    expect(rows[0]).toContain("in Orders");
    expect(rows[1]).toContain("03:00");
    expect(rows[1]).toContain("Load, then transform, then publish");
    expect(rows[1]).toContain("Schedule");
    expect(rows[1]).toContain("Succeeded");
  } finally {
    close();
  }
});

it("says once that nothing is scheduled and still shows what ran", async () => {
  const sources = ["Orders", "Stock", "Rates"].map((label, index) =>
    source(
      label,
      [],
      index === 0 ? [run("3", { trigger: "manual", stages: [] })] : [],
      [
        counts("2026-12-17", {
          planned: 0,
          runs: index === 0 ? 1 : 0,
          passed: index === 0 ? 1 : 0,
        }),
      ],
    ),
  );
  const { host, close } = await show(
    <RefreshesCard
      sources={sources}
      period={yesterday}
      state={{ period: "yesterday" }}
    />,
    "2026-12-18T08:00:00Z",
  );
  try {
    expect(host.textContent.match(/Nothing is scheduled/gu)).toHaveLength(1);
    expect(host.textContent).toContain("Runs start by hand.");
    expect(host.textContent).not.toContain("No schedule configured");
    expect(host.querySelectorAll(".refresh-actual")).toHaveLength(1);
    expect(
      host.querySelectorAll("[data-refresh-track] .refresh-missed"),
    ).toHaveLength(0);
  } finally {
    close();
  }
});

it("draws a cell per day for several days and opens a day from its cell", async () => {
  const days = ["2026-12-15", "2026-12-16", "2026-12-17"];
  const period: Period = {
    ...yesterday,
    days: days.map((date) =>
      day(date, `${date}T00:00:00.000Z`, `${date}T23:59:59.000Z`),
    ),
  };
  const orders = source(
    "Orders",
    [nightly],
    [],
    [
      counts("2026-12-15", { runs: 1, passed: 1 }),
      counts("2026-12-16", { runs: 2, passed: 1, failed: 1 }),
      counts("2026-12-17", { missed: 1 }),
    ],
  );
  const { host, close } = await show(
    <RefreshesCard
      sources={[orders]}
      period={period}
      state={{ period: "7d" }}
    />,
    "2026-12-18T08:00:00Z",
  );
  try {
    expect(host.querySelector("h2")?.textContent).toBe(
      "Refreshes, last 7 days",
    );
    const cells = [...host.querySelectorAll("a.refresh-cell")];
    expect(cells.map((cell) => cell.className.split(" ")[1])).toEqual([
      "refresh-cell-passed",
      "refresh-cell-failed",
      "refresh-cell-missed",
    ]);
    expect(cells[1]?.getAttribute("href")).toBe(
      "/catalog/data-sources?period=day&day=2026-12-16",
    );
    expect(cells[1]?.getAttribute("aria-label")).toContain("2 runs, 1 failed");
    expect(host.querySelector("tbody")).toBeNull();
  } finally {
    close();
  }
});

it("reads the period from the address and asks the api for days in the reader's zone", () => {
  expect(search({})).toEqual({});
  expect(search({ period: "7d" })).toEqual({ period: "7d" });
  expect(search({ period: "day", day: "2026-12-17" })).toEqual({
    period: "day",
    day: "2026-12-17",
  });
  expect(search({ day: "2026-12-17" })).toEqual({
    period: "day",
    day: "2026-12-17",
  });
  expect(search({ period: "day", day: "last tuesday" })).toEqual({});
  expect(search({ period: "fortnight" })).toEqual({});
  // 23:30 UTC on the 18th is already the 19th in Copenhagen.
  const now = Date.parse("2026-12-18T23:30:00Z");
  expect(periodRequest({}, now, "Europe/Copenhagen")).toEqual({
    tz: "Europe/Copenhagen",
  });
  expect(
    periodRequest({ period: "yesterday" }, now, "Europe/Copenhagen"),
  ).toEqual({
    day: "2026-12-18",
    tz: "Europe/Copenhagen",
  });
  expect(periodRequest({ period: "7d" }, now, "UTC")).toEqual({
    since: "2026-12-12",
    until: "2026-12-18",
    tz: "UTC",
  });
  expect(periodRequest({ period: "30d" }, now, "UTC").since).toBe("2026-11-19");
  expect(periodWords({ period: "day", day: "2026-12-17" }).title).toBe(
    "Refreshes on Thu 17 Dec",
  );
  expect(
    zoneName("Europe/Copenhagen", Date.parse("2026-12-18T12:00:00Z")),
  ).toBe("CET");
  expect(ageWords(6 * 3600)).toBe("6 h ago");
  expect(ageWords(40)).toBe("just now");
  expect(lengthWords(9 * 60_000)).toBe("9 min");
  expect(lengthWords(65 * 60_000)).toBe("1 h 05 min");
});

it("draws no load bar for a run that loaded nothing, marks a partial one, and names no pipeline for a job that loads none", async () => {
  const rebuild = run("4", {
    trigger: "manual",
    loaded: false,
    duration_ms: null,
    rows_loaded: 0,
    started_at: "2026-12-17T09:00:00.000Z",
    finished_at: "2026-12-17T09:06:00.000Z",
  });
  const partial = run("5", {
    partial: true,
    started_at: "2026-12-17T11:00:00.000Z",
  });
  const rebuilds: Schedule = {
    ...nightly,
    job: "transform",
    cron: "0 5 * * *",
    summary: "Every day at 06:00 CET (05:00 UTC)",
    stages: ["transform"],
    loads_pipelines: false,
  };
  const publishes: Schedule = {
    ...rebuilds,
    job: "publish",
    cron: "0 6 * * *",
    stages: ["publish"],
  };
  const orders = source(
    "Orders",
    [nightly, rebuilds, publishes],
    [rebuild, partial],
    [counts("2026-12-17", { runs: 1, passed: 1 })],
  );
  const { host, close } = await show(
    <RefreshesCard
      sources={[orders, source("Stock", [nightly], [], [])]}
      period={yesterday}
      state={{ period: "yesterday" }}
    />,
    "2026-12-18T08:00:00Z",
  );
  try {
    const bars = host.querySelectorAll(
      '[data-refresh-track="Orders"] .refresh-actual',
    );
    expect(bars).toHaveLength(2);
    // The rebuild shows its transform and publish stages, and no load.
    expect(
      [...(bars[0]?.children ?? [])].map((stage) => stage.className),
    ).toEqual(["refresh-transform", "refresh-publish"]);
    expect(bars[0]?.classList.contains("refresh-run-partial")).toBe(false);
    expect(bars[1]?.classList.contains("refresh-run-partial")).toBe(true);
    const text = host.textContent;
    expect(text).toContain("loads all 2 pipelines");
    expect(text).toContain("Rebuilds the models from the rows already loaded");
    expect(text).toContain("Publishes the built models");
    // Only the job that loads says which pipelines it loads.
    expect(text.match(/loads all/gu)).toHaveLength(1);
    const rows = [...host.querySelectorAll("tbody tr")].map(
      (row) => row.textContent,
    );
    expect(rows[0]).toContain("(some models)");
    expect(rows[1]).toContain("Transform, then publish");
  } finally {
    close();
  }
});

it("shows a run that failed before its first load as failed in no pipeline, and says from when counts are complete", async () => {
  const early = run("6", {
    status: "failed",
    trigger: "manual",
    loaded: false,
    duration_ms: null,
    rows_loaded: 0,
    stages: [],
  });
  const sources = ["Orders", "Stock"].map((label) => {
    const built = source(
      label,
      [],
      [early],
      [counts("2026-12-17", { planned: 0 })],
    );
    if (built.activity)
      Object.assign(built.activity, {
        run_count: 0,
        failed: 0,
        without_load: 1,
      });
    return built;
  });
  const { host, close } = await show(
    <RefreshesCard
      sources={sources}
      period={{ ...yesterday, counts_since: "2026-12-17T02:00:10.000Z" }}
      state={{ period: "yesterday" }}
    />,
    "2026-12-18T08:00:00Z",
  );
  try {
    const rows = [...host.querySelectorAll("tbody tr")].map(
      (row) => row.textContent,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain("Failed");
    expect(rows[0]).not.toContain("in Orders");
    expect(host.textContent).not.toContain("Nothing ran");
    expect(host.textContent).toContain(
      "The counts cover what ran after 17 Dec 2026, 03:00 CET.",
    );
  } finally {
    close();
  }
});

it("writes the moments of a failure or a late load in the reader's zone", () => {
  const late = {
    ...source("Orders", [nightly], [], []),
    execution: {
      latest_status: "failed",
      last_success_at: "2026-12-16T02:01:00Z",
    },
    recent_runs: [
      {
        run_id: "00000000-0000-4000-8000-000000000007",
        started_at: "2026-12-16T23:30:00Z",
        status: "failed",
        duration_ms: 1,
        loaded_rows: null,
        resource_count: 0,
        steps: [],
      },
    ],
    freshness: {
      state: "late",
      last_success_at: "2026-12-16T02:01:00Z",
      age_seconds: 1,
      expected_after: "2026-12-17T02:00:00Z",
      grace_seconds: 900,
      failed_run_id: null,
    },
  } satisfies Source;
  expect(loadFailure(late)).toBe(
    "The load at 17 Dec 2026, 00:30 CET failed. The raw tables hold what the load at 16 Dec 2026, 03:01 CET brought.",
  );
  expect(behindWords(late)).toBe(
    "A load was planned for 17 Dec 2026, 03:00 CET. The raw tables hold what the load at 16 Dec 2026, 03:01 CET brought.",
  );
  expect(
    deliveryFailure({
      destination: "salesforce",
      execution: {
        latest_status: "failed",
        last_success_at: "2026-07-01T10:00:00Z",
      },
    } as Syncs["syncs"][number]),
  ).toContain("the delivery at 1 Jul 2026, 12:00 CEST sent");
  expect(momentWords("2026-12-17T02:00:00Z", "UTC")).toBe(
    "17 Dec 2026, 02:00 UTC",
  );
});
