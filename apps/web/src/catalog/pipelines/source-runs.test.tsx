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
  aheadWords,
  lengthWords,
  momentWords,
  periodRequest,
  zoneName,
} from "./period";
import type { Sources, Syncs } from "./queries";
import { RunList, SourcesPanel } from "./source-runs";
import { sourceState, verdict } from "./source-state";
import { deliveryFailure, loadFailure } from "./status";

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
  run_status: more.status ?? "passed",
  broke_at: null,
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
    run_count: days.reduce((total, entry) => total + entry.runs, 0),
    without_load: 0,
    passed: runs.filter((entry) => entry.status === "passed").length,
    failed: runs.filter((entry) => entry.status === "failed").length,
    skipped: 0,
    rows_loaded: 0,
  },
});

const NOW = Date.parse("2026-12-18T08:00:00Z");

const marksOf = (track: Element | null | undefined) =>
  [...(track?.querySelectorAll(".source-mark") ?? [])].map(
    (mark) => /source-mark-(\w+)/u.exec(mark.className)?.[1],
  );

async function show(sources: Source[], period: Period) {
  const data = { sources, period, truncated: false };
  const card = (
    <>
      <SourcesPanel data={data} now={NOW} />
      <RunList data={data} />
    </>
  );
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
  const { host, close } = await show([orders], yesterday);
  try {
    const track = host.querySelector('[data-source-track="Orders"]');
    expect(marksOf(track)).toEqual(["loaded", "failed", "missed"]);
    const bar = track?.querySelector<HTMLElement>(".source-mark-loaded");
    expect(bar?.title).toBe(
      "03:00 (02:00 UTC) · loaded · load, transform, publish · schedule · took 8 min",
    );
    // 03:00 in a day of 24 hours.
    expect(bar?.style.getPropertyValue("--x")).toMatch(/^12\.5/u);
    // A failed run opens its history, filtered to failures.
    const failedBar = track?.querySelector("a.source-mark-failed");
    expect(failedBar?.getAttribute("href")).toBe(
      "/catalog/data-sources/source%3Aorders?tab=history&only=failed",
    );
    expect(failedBar?.getAttribute("title")).toContain("started by hand");
    expect(track?.getAttribute("aria-label")).toBe(
      "Orders: 2 runs, 1 failed, 1 planned load did not run",
    );
    // The legend names the marks drawn, and no others.
    expect(host.querySelector(".source-foot > :first-child")?.textContent).toBe(
      "LoadedFailedDid not run",
    );
    expect(host.querySelector(".source-foot")?.textContent).toContain("CET");
    // The same runs as a list, one row each, in the reader's time.
    const rows = [...host.querySelectorAll("[data-run]")].map(
      (row) => row.textContent,
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain("10:00");
    expect(rows[0]).toContain("Started by hand");
    expect(rows[0]).toContain("Failed");
    expect(rows[0]).toContain("in Orders");
    expect(rows[1]).toContain("03:00");
    expect(rows[1]).toContain("Load, transform, publish");
    expect(rows[1]).toContain("Schedule");
    expect(rows[1]).toContain("Succeeded");
  } finally {
    close();
  }
});

it("shows what ran by hand when nothing is scheduled, with no planned mark", async () => {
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
  const { host, close } = await show(sources, yesterday);
  try {
    expect(
      [...host.querySelectorAll("[data-source-track]")].map(marksOf),
    ).toEqual([["loaded"], [], []]);
  } finally {
    close();
  }
});

it("draws a cell per day for several days and opens a day from its cell", async () => {
  const days = ["2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17"];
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
      // Before its first run nothing was planned, so the day stays empty.
      counts("2026-12-14", { planned: 0 }),
      counts("2026-12-15", { runs: 1, passed: 1 }),
      counts("2026-12-16", { runs: 2, passed: 1, failed: 1 }),
      counts("2026-12-17", { missed: 1 }),
    ],
  );
  const { host, close } = await show([orders], period);
  try {
    const cells = [...host.querySelectorAll("a.source-day")];
    // Each day's share of what loaded, failed and did not run.
    expect(
      cells.map((cell) =>
        [...cell.children].map((part) =>
          part.className.replace("source-part source-mark-", ""),
        ),
      ),
    ).toEqual([[], ["loaded"], ["failed", "loaded"], ["missed"]]);
    expect(cells[2]?.getAttribute("href")).toBe(
      "/catalog/data-sources?period=day&day=2026-12-16",
    );
    expect(cells[2]?.getAttribute("aria-label")).toContain("2 runs, 1 failed");
    expect(host.querySelector("[data-run]")).toBeNull();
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
  expect(aheadWords(20.2 * 60_000)).toBe("in 21 min");
  expect(aheadWords(5 * 3_600_000)).toBe("in 5 h");
  expect(
    zoneName("Europe/Copenhagen", Date.parse("2026-12-18T12:00:00Z")),
  ).toBe("CET");
  expect(ageWords(6 * 3600)).toBe("6 h ago");
  expect(ageWords(40)).toBe("just now");
  expect(lengthWords(9 * 60_000)).toBe("9 min");
  expect(lengthWords(65 * 60_000)).toBe("1 h 05 min");
});

it("draws a run that loaded nothing apart from a load, and says which one built some models", async () => {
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
    [orders, source("Stock", [nightly], [], [])],
    yesterday,
  );
  try {
    const track = host.querySelector('[data-source-track="Orders"]');
    expect(marksOf(track)).toEqual(["models", "loaded"]);
    expect(
      track?.querySelector(".source-mark-models")?.getAttribute("title"),
    ).toContain("transform, publish");
    expect(
      track?.querySelector(".source-mark-loaded")?.getAttribute("title"),
    ).toContain("only some models");
    const rows = [...host.querySelectorAll("[data-run]")].map(
      (row) => row.textContent,
    );
    expect(rows[0]).toContain("(some models)");
    expect(rows[1]).toContain("Transform, publish");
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
  const { host, close } = await show(sources, {
    ...yesterday,
    counts_since: "2026-12-17T02:00:10.000Z",
  });
  try {
    const rows = [...host.querySelectorAll("[data-run]")].map(
      (row) => row.textContent,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain("Failed");
    expect(rows[0]).not.toContain("in Orders");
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
      failed_at: null,
      loading_since: null,
    },
  } satisfies Source;
  expect(loadFailure(late)).toBe(
    "The load at 17 Dec 2026, 00:30 CET failed. The raw tables hold what the load at 16 Dec 2026, 03:01 CET brought.",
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

it("says where each source stands, and what the reader can still trust", () => {
  const stands = (more: Partial<Source>) => {
    const { tone, words, note } = sourceState(
      {
        ...source("Orders", [nightly], [], []),
        history_visible: true,
        ...more,
      },
      NOW,
      "Europe/Copenhagen",
    );
    return [tone, words, note];
  };
  const fresh = (more: object) =>
    ({
      freshness: {
        state: "fresh",
        last_success_at: "2026-12-18T02:01:00Z",
        age_seconds: 1,
        expected_after: "2026-12-18T02:00:00Z",
        grace_seconds: 900,
        failed_run_id: null,
        failed_at: null,
        loading_since: null,
        ...more,
      },
    }) as Partial<Source>;
  expect(stands(fresh({}))).toEqual(["good", "03:01", null]);
  expect(
    stands(fresh({ state: "late", last_success_at: "2026-12-17T02:01:00Z" })),
  ).toEqual(["bad", "No load since yesterday 03:01", "Planned for 03:00"]);
  expect(
    stands({
      ...fresh({ state: "failed", last_success_at: "2026-12-17T02:01:00Z" }),
      recent_runs: [
        {
          run_id: "00000000-0000-4000-8000-000000000008",
          started_at: "2026-12-18T02:00:00Z",
          status: "failed",
          duration_ms: 1,
          loaded_rows: null,
          resource_count: 1,
          steps: [
            {
              run_id: "00000000-0000-4000-8000-000000000008",
              started_at: "2026-12-18T02:00:00Z",
              status: "failed",
              resource: "refunds",
              rows: null,
            },
          ],
        },
      ],
    }),
  ).toEqual([
    "bad",
    "Failed 03:00",
    "In Refunds. Holds data from yesterday 03:01",
  ]);
  // A load that died recorded no step: its run says when, not the older failure listed.
  expect(
    stands(
      fresh({
        state: "failed",
        failed_run_id: "00000000-0000-4000-8000-000000000009",
        failed_at: "2026-12-18T06:00:00Z",
      }),
    ),
  ).toEqual(["bad", "Failed 07:00", "Holds data from 03:01"]);
  // A long load that is still going is no alarm, and says what is there meanwhile.
  expect(
    stands(
      fresh({
        state: "loading",
        last_success_at: "2026-12-17T02:01:00Z",
        loading_since: "2026-12-18T02:00:00Z",
      }),
    ),
  ).toEqual(["idle", "Loading now", "Holds data from yesterday 03:01"]);
  expect(
    stands(fresh({ state: "failed", loading_since: "2026-12-18T07:00:00Z" })),
  ).toEqual(["bad", "Failed", "Loading again. Holds data from 03:01"]);
  // No schedule: when it loaded, and no judgement.
  expect(
    stands(
      fresh({ state: "unscheduled", last_success_at: "2026-12-17T02:01:00Z" }),
    ),
  ).toEqual(["idle", "Yesterday 03:01", null]);
  // Nothing has loaded: no alarm, whatever was planned.
  expect(stands(fresh({ state: "never", last_success_at: null }))).toEqual([
    "idle",
    "Not loaded yet",
    null,
  ]);
  expect(
    stands(
      fresh({ state: "quiet", no_new_rows_since: "2026-12-08T23:30:00Z" }),
    ),
  ).toEqual(["idle", "No new rows since 9 Dec 2026", null]);
  // A copy says so to a reader who may not see its loads, too.
  for (const history_visible of [true, false])
    expect(
      stands({
        ...fresh({ state: "copy" }),
        history_visible,
        one_time_copy: { copied_on: null },
      }),
    ).toEqual(["idle", "One-time copy", null]);
  expect(stands({ history_visible: false })[1]).toBe("Not shown");
});

it("says how a run ended, not only its load: failed models, a stopped runner, one still going", async () => {
  const runs = [
    run("1", { run_status: "failed", broke_at: "transform", stages: [] }),
    run("2", { run_status: "failed", broke_at: "publish" }),
    run("3", { run_status: "failed", broke_at: "finish" }),
    run("4", { run_status: "running", stages: [] }),
    // An anonymous reader gets the recorded stage and no more.
    run("5", {
      stages: [
        {
          stage: "transform",
          status: "failed",
          started_at: "2026-12-17T02:03:00.000Z",
          duration_ms: 1000,
        },
      ],
    }),
  ];
  const { host, close } = await show(
    [source("Orders", [nightly], runs, [])],
    yesterday,
  );
  try {
    const outcome = (id: string) =>
      host.querySelector(`[data-run$="${id}"] .run-outcome`)?.textContent;
    expect(outcome("1")).toBe("Failedbefore the models were built");
    expect(outcome("2")).toBe("Failedbefore the reports were published");
    expect(outcome("3")).toBe("Failedafter publishing");
    expect(outcome("4")).toBe("Running");
    expect(outcome("5")).toBe("Failedbefore the models were built");
  } finally {
    close();
  }
});

type Freshness = NonNullable<Source["freshness"]>;
const known = (label: string, state: Freshness["state"] | "hidden"): Source =>
  state === "hidden"
    ? { ...source(label, [nightly], [], []), activity: undefined }
    : {
        ...source(label, state === "unscheduled" ? [] : [nightly], [], []),
        history_visible: true,
        freshness: {
          state,
          last_success_at: state === "never" ? null : "2026-12-18T02:01:00Z",
          age_seconds: 1,
          expected_after: null,
          grace_seconds: null,
          failed_run_id: null,
          failed_at: null,
          loading_since: state === "loading" ? "2026-12-18T07:00:00Z" : null,
        },
      };
const MODELS = {
  current: { state: "current", broke_at: null, run_id: null, started_at: null },
  transform: {
    state: "failed",
    broke_at: "transform",
    run_id: "00000000-0000-4000-8000-000000000001",
    started_at: "2026-12-18T02:00:10Z",
  },
  publish: {
    state: "failed",
    broke_at: "publish",
    run_id: "00000000-0000-4000-8000-000000000001",
    started_at: "2026-12-18T02:00:10Z",
  },
  waiting: {
    state: "waiting",
    broke_at: "transform",
    run_id: "00000000-0000-4000-8000-000000000001",
    started_at: "2026-12-18T02:00:10Z",
  },
} satisfies Record<string, Sources["models"]>;

it.each<
  [
    string,
    Parameters<typeof known>[1][],
    keyof typeof MODELS,
    string,
    string | null,
  ]
>([
  [
    "all on time",
    ["fresh", "fresh"],
    "current",
    "good",
    "All sources are up to date",
  ],
  ["one failed", ["failed", "fresh"], "current", "bad", "A needs attention"],
  [
    "two behind",
    ["failed", "late", "fresh"],
    "current",
    "bad",
    "2 of 3 sources need attention",
  ],
  [
    "a bad source before failed models",
    ["late", "fresh"],
    "transform",
    "bad",
    "A needs attention",
  ],
  [
    "failed models",
    ["fresh", "fresh"],
    "transform",
    "bad",
    "The latest run failed before the models were built",
  ],
  [
    "a failed publish",
    ["fresh"],
    "publish",
    "bad",
    "The latest run failed before the reports were published",
  ],
  [
    "rebuilt, not published",
    ["fresh"],
    "waiting",
    "idle",
    "Some reports still show an earlier build",
  ],
  ["one loading", ["loading", "fresh"], "current", "idle", "A is loading now"],
  [
    "one never loaded",
    ["never", "fresh"],
    "current",
    "good",
    "1 source is up to date",
  ],
  [
    "one never loaded, one late",
    ["never", "late"],
    "current",
    "bad",
    "B needs attention",
  ],
  [
    "a copy and one that reads nothing",
    ["copy", "quiet", "fresh"],
    "current",
    "good",
    "1 source is up to date",
  ],
  [
    "nothing loaded",
    ["never", "never"],
    "current",
    "idle",
    "Nothing has loaded yet",
  ],
  // Neither a claim about the hidden one nor a claim about all.
  [
    "one hidden",
    ["fresh", "hidden"],
    "current",
    "good",
    "1 source is up to date",
  ],
  [
    "one hidden, one bad",
    ["hidden", "late"],
    "current",
    "bad",
    "B needs attention",
  ],
  ["all hidden", ["hidden"], "current", "idle", null],
  // Nothing says when it should have loaded, so it is not judged.
  ["no schedule", ["unscheduled"], "current", "idle", "Last load 03:01"],
  [
    "one without a schedule",
    ["fresh", "fresh", "unscheduled"],
    "current",
    "good",
    "2 sources are up to date",
  ],
])("sums up %s", (_, states, models, tone, words) => {
  const data: Sources = {
    sources: states.map((state, at) => known("ABC".charAt(at), state)),
    truncated: false,
    models: MODELS[models],
  };
  const read = (period?: Period) => {
    const { tone, words } = verdict(
      { ...data, ...(period && { period }) },
      NOW,
      "Europe/Copenhagen",
      (entry) => entry.label ?? "",
    );
    return { tone, words };
  };
  expect(read()).toEqual({ tone, words });
  // Whatever period the page shows.
  expect(read(yesterday)).toEqual({ tone, words });
  // Not told of the models, or none built yet: only the loads are fine.
  if (words?.endsWith("up to date")) {
    delete data.models;
    expect(read().words).toMatch(/loaded on time$/u);
    data.models = null;
    expect(read().words).toMatch(/loaded on time$/u);
  }
});
