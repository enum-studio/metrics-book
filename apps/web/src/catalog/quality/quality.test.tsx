import type * as apiClient from "../../api/client";
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { close, openAt } from "../../pages/test-open";
import { metricQuery, type Metric } from "../metric/queries";
import type { ChartOption } from "../../charts/echarts";
import {
  ordinal,
  qualityQuery,
  resourceLink,
  resourceQualityQuery,
  type ProjectQuality,
  type ResourceQuality,
  type Week,
} from "./queries";
import { CHECK_IDS, checkName } from "./check-names";

vi.mock("../../api/client", async (importOriginal) => {
  const client = await importOriginal<typeof apiClient>();
  return {
    ...client,
    api: client.createApi({
      baseUrl: "https://app.example.test",
      fetch: (request) => fetch(request),
    }),
  };
});
const chart = vi.hoisted(() => ({
  setOption: vi.fn<(option: ChartOption) => void>(),
  resize: vi.fn(),
  dispose: vi.fn(),
}));
vi.mock("../../charts/echarts", () => ({ echarts: { init: () => chart } }));
const theme = vi.hoisted(() => ({
  roles: { ink: "ink-role" },
  categorical: ["cat-1", "cat-2", "cat-3", "cat-4", "cat-5"],
  echarts: {},
}));
vi.mock("../../charts/theme", () => ({ useChartTheme: () => theme }));

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = vi.fn();
      disconnect = vi.fn();
    },
  );
});
afterEach(() => {
  close();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const week = (day: string, score: number, merged = false): Week => ({
  week: day,
  score,
  documentation_score: score - 10,
  merged,
});
const HISTORY = [
  week("2026-09-07", 58),
  week("2026-10-05", 61, true),
  week("2026-11-23", 64),
];
const type = (score: number | null, count: number, poor: number) => ({
  score,
  documentation_score: score === null ? null : score - 5,
  count,
  poor,
  history: score === null ? [] : HISTORY,
});
const gap = (key: string, gain: number): ProjectQuality["gaps"][number] => ({
  resource: { kind: "metric", key, label: `Label ${key}`, area: "sales" },
  score: 42,
  gain,
  checks: [
    {
      dimension: "documentation",
      check: "Watch out",
      missing_points: 5,
      who: "git",
      file: "metrics/shop.yml",
      detail: null,
    },
    {
      dimension: "ownership",
      check: "Business owner assigned",
      missing_points: 10,
      who: "app",
      file: null,
      detail: null,
    },
  ],
});
const PROJECT: ProjectQuality = {
  project: {
    score: 64,
    documentation_score: 54,
    band: "fair",
    history: HISTORY,
  },
  types: {
    metric: type(70, 12, 1),
    model: type(55, 9, 3),
    dataset: type(80, 2, 0),
    source: type(40, 4, 2),
    page: type(50, 6, 2),
  },
  areas: [
    { area: "sales", score: 72, count: 8, poor: 0 },
    { area: "marketing", score: 38, count: 4, poor: 1 },
  ],
  gaps: [gap("shop.total_sales", 1.25)],
  computed_at: "2026-11-24T06:00:00Z",
  next_cursor: null,
};
const EMPTY: ProjectQuality = {
  project: { score: null, documentation_score: null, band: null, history: [] },
  types: {
    metric: type(null, 0, 0),
    model: type(null, 0, 0),
    dataset: type(null, 0, 0),
    source: type(null, 0, 0),
    page: type(null, 0, 0),
  },
  areas: [],
  gaps: [],
  computed_at: null,
  next_cursor: null,
};
const RESOURCE: ResourceQuality = {
  resource: { kind: "model", key: "orders", label: "Orders", area: null },
  score: 44,
  documentation_score: 30,
  band: "poor",
  rank: 2,
  of: 9,
  dimensions: [
    { name: "documentation", points: 20, max: 45 },
    { name: "ownership", points: 10, max: 10 },
    { name: "tests", points: 14, max: 35 },
    { name: "freshness", points: 0, max: 10 },
  ],
  checks: [
    {
      dimension: "documentation",
      check: "description",
      points: 10,
      earned: 1,
      who: "git",
      file: "models/orders.yml",
      detail: null,
      required: true,
      origin: null,
    },
    {
      dimension: "documentation",
      check: "columns_described",
      points: 10,
      earned: 0.5,
      who: "git",
      file: "models/orders.yml",
      detail: "50% of columns described",
      required: false,
      origin: null,
    },
    {
      dimension: "documentation",
      check: "owner_in_meta",
      points: 5,
      earned: 0,
      who: "git",
      file: "conventions.yml",
      detail: null,
      required: false,
      origin: "project",
    },
    {
      dimension: "freshness",
      check: "built_in_last_run",
      points: 10,
      earned: 0,
      who: "measured",
      file: null,
      detail: null,
      required: false,
      origin: null,
    },
  ],
  history: HISTORY,
  gain: 0.8,
};

const text = () => document.querySelector("main")?.textContent ?? "";
const link = (label: string, within = "main") => {
  const found = [
    ...document.querySelectorAll<HTMLAnchorElement>(`${within} a`),
  ].find((node) => node.textContent.trim() === label);
  if (!found) throw new Error(`Missing link ${label}`);
  return found;
};
async function settle() {
  await act(async () => {
    await vi.dynamicImportSettled();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}
async function openPage(search = "", first = PROJECT) {
  const opened = await openAt(`/settings/quality${search}`, (client) => {
    for (const who of [undefined, "git", "app", "measured"] as const)
      client.setQueryData(qualityQuery(who).queryKey, {
        pages: [first],
        pageParams: [undefined],
      });
  });
  await settle();
  return opened;
}
async function openTab(answer: ResourceQuality | "404") {
  vi.stubGlobal("fetch", (request: Request) =>
    Promise.resolve(
      answer === "404"
        ? Response.json(
            {
              error: "node_not_found",
              message: "No such node",
              field: null,
              value: null,
              rule: null,
              suggestion: null,
            },
            { status: 404 },
          )
        : new URL(request.url).pathname === "/api/v1/quality/model/orders"
          ? Response.json(answer)
          : Response.json(null, { status: 500 }),
    ),
  );
  const opened = await openAt("/catalog/lineage/dbt_model:orders?tab=quality");
  await act(async () => {
    await opened.client.query(resourceQualityQuery("model", "orders"));
  });
  await settle();
  return opened;
}

const NO_SCORE =
  "No score yetThe score is computed after the next pipeline run. To score your working tree now, run mb quality --local.";

it("says when the project's score will appear before the first run", async () => {
  await openPage("", EMPTY);
  expect(document.querySelector("[data-empty-state]")?.textContent).toBe(
    NO_SCORE,
  );
  expect(document.querySelector("[data-quality-page]")).toBeNull();
  expect(document.querySelector("[data-quality-chart]")).toBeNull();
  expect(
    document.querySelector("[data-empty-state] code")?.className,
  ).toContain("whitespace-nowrap");
});

it("lives in Settings, offers no catalog path, and sits in the Settings frame", async () => {
  await openPage();
  expect(
    document.querySelector('aside nav[aria-label="Settings sections"]'),
  ).not.toBeNull();
  expect(
    document.querySelector('nav[aria-label="Main"] a[href="/catalog/quality"]'),
  ).toBeNull();
  expect(link("By type").getAttribute("href")).toBe(
    "/settings/quality?chart=types",
  );
});

it("draws two weeks in the last slots of the 13-week axis, not spread across it", async () => {
  const two = [week("2026-11-16", 60), week("2026-11-23", 64)];
  await openPage("", {
    ...PROJECT,
    project: { ...PROJECT.project, history: two },
  });
  const option = chart.setOption.mock.calls.at(-1)?.[0] as {
    xAxis: { data: string[] };
    series: { data: (number | null)[] }[];
  };
  expect(option.xAxis.data).toHaveLength(13);
  expect(option.xAxis.data.at(-1)).toBe("2026-11-23");
  expect(option.xAxis.data.at(0)).toBe("2026-08-31");
  expect(option.series[0]?.data).toEqual([
    ...Array<null>(11).fill(null),
    60,
    64,
  ]);
});

it("shows one line and no chart with fewer than two weeks", async () => {
  await openPage("", {
    ...PROJECT,
    project: { ...PROJECT.project, history: [week("2026-11-23", 64)] },
  });
  expect(document.querySelector("[data-quality-chart]")).toBeNull();
  expect(document.querySelector("[data-quality-short]")?.textContent).toBe(
    "Scored since 23 Nov. The chart starts after two weeks.",
  );
});

it("marks each merged week once, with a tooltip that names no pull request", async () => {
  await openPage();
  const option = chart.setOption.mock.calls.at(-1)?.[0] as {
    series: {
      markLine?: { data: unknown[]; tooltip: { formatter: string } };
    }[];
  };
  expect(option.series[0]?.markLine?.data).toEqual([{ xAxis: "2026-10-05" }]);
  expect(option.series[0]?.markLine?.tooltip.formatter).toBe(
    "A merged pull request moved the score this week",
  );
  expect(text()).not.toMatch(/#\d/u);
});

it("shows the project's band in words, each type's Poor count and areas lowest first", async () => {
  await openPage();
  const ring = document.querySelector("[data-band]");
  expect(ring?.getAttribute("data-band")).toBe("fair");
  expect(ring?.textContent).toBe("64Fair");
  expect(text()).toContain("Up 6 since 7 Sept.");
  const types = document.querySelector('[aria-label="Score by type"]');
  expect(types?.textContent).toContain("Metrics701 poor of 12");
  expect(types?.textContent).toContain("Sources402 poor of 4");
  expect(types?.textContent).toContain("Reports502 poor of 6");
  const areas = [
    ...document.querySelectorAll('[aria-label="Metrics by area"] tbody th'),
  ].map((cell) => cell.textContent);
  expect(areas).toEqual(["Marketing", "Sales"]);
  expect(link("Label shop.total_sales").getAttribute("href")).toBe(
    "/catalog/metrics/shop/total_sales?tab=quality",
  );
  expect(text()).toContain("+1.25");
  expect(text()).toContain("In git");
  expect(text()).toContain("In the app");
  // The legend names every line with its latest value.
  expect(
    document.querySelector('[aria-label="Legend"]')?.textContent,
  ).toContain(
    "Project64Documentation54A merged pull request moved the score this week",
  );
  const option = chart.setOption.mock.calls.at(-1)?.[0];
  expect(JSON.stringify(option)).toContain('"xAxis":"2026-10-05"');
});

it("opens a report's gap on the report, and names its checks", () => {
  expect(resourceLink("page", "partners/[partner]")).toMatchObject({
    to: "/pages/$",
    params: { _splat: "partners/[partner]" },
  });
  expect(checkName("decision")).toBe("The decision it helps with");
});

it("keeps the who filter and the chart switch in the URL", async () => {
  const { router } = await openPage("?who=measured");
  expect(link("Measured").getAttribute("aria-current")).toBe("page");
  expect(link("All").getAttribute("aria-current")).toBeNull();
  await act(async () => {
    link("In git").click();
    await router.load();
  });
  expect(router.state.location.search).toEqual({ who: "git" });
  await act(async () => {
    link("All").click();
    await router.load();
  });
  expect(router.state.location.search).toEqual({});
  await act(async () => {
    link("By type").click();
    await router.load();
  });
  expect(router.state.location.search).toEqual({ chart: "types" });
  expect(link("By type").getAttribute("aria-current")).toBe("page");
  expect(
    document.querySelector('[aria-label="Legend"]')?.textContent,
  ).toContain("Metrics64dbt models64Datasets64Sources64Reports64");
});

it("asks for the next page of gaps with its cursor when Show more is pressed", async () => {
  const requests: string[] = [];
  vi.stubGlobal("fetch", (request: Request) => {
    // Only the gaps' next page answers; the shell's own requests wait.
    if (new URL(request.url).pathname !== "/api/v1/quality")
      return new Promise(() => undefined);
    requests.push(request.url);
    return Promise.resolve(
      Response.json({
        ...PROJECT,
        gaps: [gap("shop.orders", 0.5)],
        next_cursor: null,
      }),
    );
  });
  await openPage("?who=git", { ...PROJECT, next_cursor: "next-1" });
  const more = [...document.querySelectorAll("button")].find(
    (button) => button.textContent === "Show more",
  );
  expect(more).toBeDefined();
  await act(async () => {
    more?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await settle();
  const asked = new URL(requests[0] ?? "");
  expect(asked.pathname).toBe("/api/v1/quality");
  expect(asked.searchParams.get("cursor")).toBe("next-1");
  expect(asked.searchParams.get("who")).toBe("git");
  expect(text()).toContain("Label shop.total_sales");
  expect(text()).toContain("Label shop.orders");
  expect(
    [...document.querySelectorAll("button")].some(
      (button) => button.textContent === "Show more",
    ),
  ).toBe(false);
});

it("treats a 404 on the Quality tab as no score for the resource", async () => {
  await openTab("404");
  const quality = link("Quality");
  expect(quality.getAttribute("aria-current")).toBe("page");
  expect(link("Overview").getAttribute("aria-current")).toBeNull();
  expect(document.querySelector("[data-empty-state]")?.textContent).toBe(
    NO_SCORE,
  );
  expect(document.querySelector('[role="alert"]')).toBeNull();
  expect(
    document.querySelector("[data-empty-state] code")?.className,
  ).toContain("whitespace-nowrap");
  expect(
    document.querySelector("[data-quality-tab-empty]")?.className,
  ).toContain("mt-6");
});

it("shows a resource's score, rank, gain, missing checks and every check by dimension", async () => {
  await openTab(RESOURCE);
  const tab = document.querySelector("[data-quality-tab]");
  expect(tab).not.toBeNull();
  expect(document.querySelector("[data-band]")?.textContent).toBe("44Poor");
  expect(tab?.textContent).toContain(
    "Up 6 since 7 Sept. Ranks 2nd of 9 dbt models.",
  );
  expect(tab?.textContent).toContain("Ranks 2nd of 9 dbt models");
  expect(tab?.textContent).toContain(
    "Fixing everything missing adds +0.8 to the project score.",
  );
  expect(
    document.querySelector('[aria-label="Dimensions"]')?.textContent,
  ).toContain("Documentation20 / 45");
  // Only a dimension with every point is drawn quieter.
  for (const row of document.querySelectorAll('[aria-label="Dimensions"] li')) {
    const [points, max] = (row.lastElementChild?.textContent ?? "").split(
      " / ",
    );
    expect(row.querySelector(".quality-bar")?.hasAttribute("data-full")).toBe(
      points === max,
    );
  }
  const missing = [
    ...document.querySelectorAll('table[aria-label="Missing"] tbody tr'),
  ].map((row) => row.textContent);
  expect(missing).toHaveLength(3);
  expect(missing[0]).toContain("Built in the last run");
  expect(missing[0]).toContain("built_in_last_run");
  expect(missing[0]).toContain("Measured");
  expect(missing[0]).toContain("+10");
  expect(missing[1]).toContain("Columns described");
  expect(missing[1]).toContain("models/orders.yml");
  expect(missing[2]).toContain("Owner in meta");
  expect(missing[2]).toContain("owner_in_meta");
  expect(missing[2]).toContain("Added by this project");
  // A core check, and one with no origin, say nothing about where they came from.
  expect(missing[0]).not.toContain("Added by this project");
  expect(missing[1]).not.toContain("Added by this project");
  const groups = [
    ...document.querySelectorAll(
      'table[aria-label="Every check"] .table-group',
    ),
  ].map((cell) => cell.textContent);
  expect(groups).toEqual([
    "Documentation, 45 points",
    "Ownership, 10 points",
    "Tests, 35 points",
    "Freshness, 10 points",
  ]);
  const description = [
    ...document.querySelectorAll('table[aria-label="Every check"] tr'),
  ].find((row) => row.textContent.includes("Description"));
  expect(description?.textContent).toContain("Required");
  expect(description?.textContent).toContain("10 / 10");
});

it("says nothing about change with fewer than two weeks, and words each band", async () => {
  await openTab({
    ...RESOURCE,
    score: 85,
    band: "good",
    history: [week("2026-11-23", 85)],
    checks: RESOURCE.checks.map((check) => ({ ...check, earned: 1 })),
  });
  expect(document.querySelector("[data-band]")?.textContent).toBe("85Good");
  const tab = document.querySelector("[data-quality-tab]")?.textContent ?? "";
  expect(tab).not.toMatch(/(?:Up|Down) \d+ since|No change since/u);
  expect(tab).not.toContain("Fixing everything missing");
  expect(document.querySelector('table[aria-label="Missing"]')).toBeNull();
});

it("leaves the Quality tab for a view, and the view tabs clear it", async () => {
  const { router } = await openTab(RESOURCE);
  await act(async () => {
    link("Tests").click();
    await router.load();
  });
  expect(router.state.location.search).not.toHaveProperty("tab");
  expect(document.querySelector("[data-quality-tab]")).toBeNull();
});

it("shows an error, not no score, for a 404 that is not node_not_found", async () => {
  vi.stubGlobal("fetch", () =>
    Promise.resolve(
      Response.json(
        {
          error: "route_missing",
          message: "No such route",
          field: null,
          value: null,
          rule: null,
          suggestion: null,
        },
        { status: 404 },
      ),
    ),
  );
  const opened = await openAt("/catalog/lineage/dbt_model:orders?tab=quality");
  await act(async () => {
    await opened.client
      .query(resourceQualityQuery("model", "orders"))
      .catch(() => undefined);
  });
  await settle();
  expect(document.querySelector("[data-empty-state]")?.textContent).not.toBe(
    NO_SCORE,
  );
  expect(document.querySelector('[role="alert"]')).not.toBeNull();
});

it("lists only checks that miss points and hides the gain line when it is 0", async () => {
  await openTab({
    ...RESOURCE,
    gain: 0,
    checks: [
      ...RESOURCE.checks,
      {
        dimension: "tests",
        check: "Optional note",
        points: 0,
        earned: 0,
        who: "git",
        file: null,
        detail: null,
        required: false,
        origin: null,
      },
    ],
  });
  const missing = [
    ...document.querySelectorAll('table[aria-label="Missing"] tbody tr'),
  ].map((row) => row.textContent);
  expect(missing).toHaveLength(3);
  expect(missing.join("")).not.toContain("Optional note");
  expect(missing.join("")).not.toContain("+0");
  expect(text()).not.toContain("Fixing everything missing adds");
});

it("ends the axis at the current week's Monday, leaving a stale score as a gap", async () => {
  // openAt fixes the clock at Tuesday 2026-11-24, in the week of Monday 2026-11-23.
  const stale = [week("2026-10-26", 60), week("2026-11-02", 64)];
  await openPage("", {
    ...PROJECT,
    project: { ...PROJECT.project, history: stale },
  });
  const option = chart.setOption.mock.calls.at(-1)?.[0] as {
    xAxis: { data: string[] };
    series: { data: (number | null)[] }[];
  };
  expect(option.xAxis.data.at(-1)).toBe("2026-11-23");
  expect(option.series[0]?.data.at(-1)).toBeNull();
  expect(option.series[0]?.data.filter((value) => value !== null)).toEqual([
    60, 64,
  ]);
});

it("shows a resource once when two pages of gaps both hold it", async () => {
  vi.stubGlobal("fetch", (request: Request) => {
    if (new URL(request.url).pathname !== "/api/v1/quality")
      return new Promise(() => undefined);
    return Promise.resolve(
      Response.json({
        ...PROJECT,
        gaps: [gap("shop.total_sales", 1.25), gap("shop.orders", 0.5)],
        next_cursor: null,
      }),
    );
  });
  await openPage("", { ...PROJECT, next_cursor: "next-1" });
  const more = [...document.querySelectorAll("button")].find(
    (button) => button.textContent === "Show more",
  );
  await act(async () => {
    more?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await settle();
  const rows = [
    ...document.querySelectorAll('table[aria-label="Fix first"] tbody tr'),
  ].map((row) => row.textContent);
  expect(rows).toHaveLength(2);
  expect(
    rows.filter((row) => row.includes("Label shop.total_sales")),
  ).toHaveLength(1);
});

it("asks for a metric's score at /api/v1/quality/metric/<dataset>.<metric>", async () => {
  const asked: string[] = [];
  vi.stubGlobal("fetch", (request: Request) => {
    asked.push(new URL(request.url).pathname);
    return Promise.resolve(Response.json(RESOURCE));
  });
  const opened = await openAt(
    "/catalog/metrics/shop/net_sales?tab=quality",
    (client) => {
      client.setQueryData(metricQuery("shop", "net_sales").queryKey, {
        id: "metric:shop.net_sales",
        name: "net_sales",
        label: "Net sales",
        dataset: "shop",
        tags: [],
        from_template: false,
      } as unknown as Metric);
    },
  );
  // The page watches this key (queries are off in tests); run that query as the page would.
  const watched = opened.client
    .getQueryCache()
    .findAll()
    .find(
      (query) =>
        query.queryKey.includes("quality") && query.getObserversCount() > 0,
    );
  expect(watched?.queryKey).toEqual(
    resourceQualityQuery("metric", "shop.net_sales").queryKey,
  );
  await act(async () => {
    await opened.client.query(resourceQualityQuery("metric", "shop.net_sales"));
  });
  await settle();
  expect(asked).toContain("/api/v1/quality/metric/shop.net_sales");
});

it("names each check in words, with its id beside it in code", async () => {
  await openTab(RESOURCE);
  const row = [
    ...document.querySelectorAll('table[aria-label="Every check"] tr'),
  ].find((row) => row.textContent.includes("Built in the last run"));
  expect(row?.querySelector("code")?.textContent).toBe("built_in_last_run");
});

it("shows Added by this project for a project check only, and nothing for core", async () => {
  await openTab({
    ...RESOURCE,
    checks: RESOURCE.checks.map((check, index) => ({
      ...check,
      origin: index === 0 ? "core" : index === 1 ? "project" : null,
    })),
  });
  const rows = [
    ...document.querySelectorAll('table[aria-label="Every check"] tr'),
  ];
  const added = (name: string) =>
    rows
      .find((row) => row.textContent.includes(name))
      ?.querySelector("[data-origin]") ?? null;
  expect(added("Description")).toBeNull();
  expect(added("Columns described")).not.toBeNull();
  expect(added("Owner in meta")).toBeNull();
  expect(added("Built in the last run")).toBeNull();
});

it("leaves the File cell empty for a check with no file", async () => {
  await openTab(RESOURCE);
  const cells = [
    ...document.querySelectorAll(
      'table[aria-label="Missing"] tbody tr:first-child td',
    ),
  ];
  const file = cells.find((cell) => cell.getAttribute("data-label") === "File");
  expect(file?.classList.contains("data-empty")).toBe(true);
  const filled = [
    ...document.querySelectorAll('table[aria-label="Missing"] tbody tr'),
  ]
    .at(1)
    ?.querySelector('td[data-label="File"]');
  expect(filled?.classList.contains("data-empty")).toBe(false);
});

it("names every check id the score defines", () => {
  expect(CHECK_IDS).toHaveLength(30);
  for (const id of CHECK_IDS) {
    expect(checkName(id)).not.toBe(id);
    expect(checkName(id)).toMatch(/^[A-Z][A-Za-z ]+$/);
  }
  expect(checkName("definition")).toBe("What it measures");
  expect(checkName("watch_out")).toBe("What to watch out for");
  expect(checkName("use_instead")).toBe("What to use instead");
  expect(checkName("inputs_fresh")).toBe("Inputs are fresh");
  expect(checkName("a_project_section")).toBe("A project section");
});

it("writes a rank with its English ordinal", () => {
  const words = new Map(
    [1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 101, 111, 112, 113, 121].map(
      (n) => [n, ordinal(n)] as const,
    ),
  );
  expect([...words.values()]).toEqual([
    "1st",
    "2nd",
    "3rd",
    "4th",
    "11th",
    "12th",
    "13th",
    "21st",
    "22nd",
    "23rd",
    "101st",
    "111th",
    "112th",
    "113th",
    "121st",
  ]);
});
