import { expect, it } from "vitest";
import {
  containerLoad,
  diskUse,
  diskWords,
  headline,
  usageCsv,
  usageOptions,
} from "./usage";
import type { components } from "../../api/schema";
import type { ChartTheme } from "../../charts/theme";
const points = [
  { at: "2026-11-01T00:00:00Z", value: 20 },
  { at: "2026-11-02T00:00:00Z", value: null },
];
const usage: components["schemas"]["OpsUsage"] = {
  data_up_to: null,
  range: "24h",
  step_seconds: 3600,
  queries_step_seconds: 3600,
  cpu: [
    { name: "jobs", points },
    { name: "postgres", points },
  ],
  memory: [
    {
      name: "postgres",
      points: points.map((point) => ({
        ...point,
        value: point.value === null ? null : point.value * 2 ** 30,
      })),
    },
  ],
  memory_total_bytes: 100 * 2 ** 30,
  disk: {
    used: points,
    size_bytes: 100,
    full_on: "2026-11-05T00:00:00Z",
    days_left: 3,
    storage: [],
  },
  queries: points,
  p95_ms: points,
  budget_p95_ms: 500,
  chain_runs: [{ start: "2026-11-01T00:00:00Z", end: null }],
};
const theme: ChartTheme = {
  tones: { bad: "bad", watch: "watch", fine: "fine" },
  roles: {
    "chart-text": "var(--mb-chart-text)",
    "chart-grid": "var(--mb-chart-grid)",
    "chart-axis": "var(--mb-chart-axis)",
    current: "var(--mb-current)",
    previous: "var(--mb-previous)",
    plan: "var(--mb-plan)",
    better: "var(--mb-better)",
    worse: "var(--mb-worse)",
    "surface-raised": "var(--mb-surface-raised)",
    surface: "var(--mb-surface)",
    ink: "var(--mb-ink)",
    border: "var(--mb-border)",
  },
  categorical: Array.from(
    { length: 8 },
    (_, i) => `var(--mb-cat-${String(i + 1)})`,
  ),
  tooltip: {
    ground: "var(--mb-surface-raised)",
    ink: "var(--mb-ink)",
    border: "var(--mb-border)",
  },
  band: { ground: "var(--mb-warning-soft)" },
  lines: { current: 2, previous: 1 },
  font: "sans-serif",
  echarts: {},
};
it("keeps container order, entity colours, missing readings and chain-run bands", () => {
  const cpu = usageOptions(usage, theme, "cpu");
  expect(cpu.legend).toMatchObject({ show: false });
  expect(cpu.series).toMatchObject([
    {
      name: "postgres",
      stack: "containers",
      itemStyle: { color: theme.categorical[0] },
      data: [
        [points[0]?.at, 20],
        [points[1]?.at, null],
      ],
      markArea: {
        data: [
          [
            { name: "chain run", xAxis: points[0]?.at },
            { xAxis: points[1]?.at },
          ],
        ],
      },
    },
    { name: "jobs", itemStyle: { color: theme.categorical[3] } },
  ]);
  const tooltip = cpu.tooltip;
  if (
    !tooltip ||
    Array.isArray(tooltip) ||
    typeof tooltip.formatter !== "function"
  )
    throw new Error("Missing resource tooltip");
  expect(
    Reflect.apply(tooltip.formatter, undefined, [
      [{ value: ["2026-11-01T01:00:00Z", 20], seriesName: "postgres" }],
    ]),
  ).toContain("chain run");
  // Memory plots as a share of the VM's total: 20 GiB of 100 GiB.
  expect(usageOptions(usage, theme, "memory").series).toMatchObject([
    {
      data: [
        [points[0]?.at, 20],
        [points[1]?.at, null],
      ],
    },
  ]);
});
it("labels CPU and memory from 0 to 100% and names the VM's memory", () => {
  expect(usageOptions(usage, theme, "memory").yAxis).toMatchObject({
    min: 0,
    max: 100,
    name: "% of 100 GiB VM memory",
    axisLabel: { formatter: "{value}%" },
  });
  expect(usageOptions(usage, theme, "cpu").yAxis).toMatchObject({
    max: 100,
    name: "% of VM cores",
    axisLabel: { formatter: "{value}%" },
  });
});

it("says now and the peak with its time, and whether a pipeline ran then", () => {
  const at = (hour: number) =>
    `2026-11-01T${String(hour).padStart(2, "0")}:00:00Z`;
  const busy = {
    ...usage,
    cpu: [
      {
        name: "postgres",
        points: [
          { at: at(4), value: 10 },
          { at: at(5), value: 50 },
          { at: at(6), value: 6 },
        ],
      },
      {
        name: "jobs",
        points: [
          { at: at(4), value: 5 },
          { at: at(5), value: 19 },
          { at: at(6), value: null },
        ],
      },
    ],
    chain_runs: [{ start: at(5), end: "2026-11-01T05:20:00Z" }],
  };
  expect(headline(busy, "cpu")).toBe(
    "6% now · peak 69% at 05:00, during a pipeline run",
  );
  expect(headline({ ...busy, range: "7d" }, "cpu")).toBe(
    "6% now · peak 69% at 1 Nov, 05:00, during a pipeline run",
  );
  expect(containerLoad(busy, "cpu")).toEqual([
    { name: "postgres", now: 6, peak: 50 },
    { name: "jobs", now: 19, peak: 19 },
  ]);
  expect(headline(usage, "memory")).toBe(
    "20 GiB of 100 GiB now (20%) · peak 20% at 00:00, during a pipeline run",
  );
  expect(
    headline({ ...usage, cpu: [], memory: [], queries: [] }, "cpu"),
  ).toBeNull();
});

it("uses separate grids with the same time bounds and a dashed p95 budget", () => {
  const option = usageOptions(usage, theme, "queries");
  expect(option.grid).toHaveLength(2);
  expect(option.xAxis).toMatchObject([
    { min: points[0]?.at, max: points[1]?.at },
    { min: points[0]?.at, max: points[1]?.at },
  ]);
  expect(option.yAxis).toMatchObject([{ gridIndex: 0 }, { gridIndex: 1 }]);
  const p95Axis = Array.isArray(option.yAxis) ? option.yAxis[1] : undefined;
  if (typeof p95Axis?.max !== "function")
    throw new Error("Budget must be inside the plot extent");
  expect(p95Axis.max({ min: 0, max: 400 })).toBeGreaterThan(500);
  expect(option.series).toMatchObject([
    { type: "bar", xAxisIndex: 0, yAxisIndex: 0, barGap: "2px" },
    {
      type: "line",
      xAxisIndex: 1,
      yAxisIndex: 1,
      markLine: { lineStyle: { type: "dashed" }, data: [{ yAxis: 500 }] },
    },
  ]);
});
it("draws area separators only when samples have at least four plot pixels at either width", () => {
  const history = Array.from({ length: 249 }, (_, index) => ({
    at: new Date(
      Date.parse("2026-10-02T00:00:00Z") + index * 10800000,
    ).toISOString(),
    value: 20,
  }));
  for (const graph of ["cpu", "memory"] as const) {
    const dense = {
      ...usage,
      [graph]: [{ name: "postgres", points: history }],
    };
    for (const [width, stroke] of [
      [375, 0],
      [530, 0],
      [1083, 0],
      [1084, 2],
      [1280, 2],
    ]) {
      expect(usageOptions(dense, theme, graph, width).series).toMatchObject([
        {
          lineStyle: { width: stroke },
          markArea: { itemStyle: { borderWidth: 1 } },
        },
      ]);
    }
    for (const width of [375, 1280]) {
      const sparse = {
        ...usage,
        [graph]: [{ name: "postgres", points: history.slice(0, 25) }],
      };
      expect(usageOptions(sparse, theme, graph, width).series).toMatchObject([
        { lineStyle: { width: 2 } },
      ]);
    }
  }
});
it("names daily query buckets in the axis and CSV while shorter ranges stay hourly", () => {
  const daily = {
    ...usage,
    range: "31d" as const,
    queries_step_seconds: 86400,
  };
  expect(usageOptions(daily, theme, "queries").yAxis).toMatchObject([
    { name: "Queries / day" },
    {},
  ]);
  expect(usageCsv(daily, "queries").split("\r\n")[0]).toBe(
    "at,Queries / day,p95_ms,budget_p95_ms",
  );
  expect(usageOptions(usage, theme, "queries").yAxis).toMatchObject([
    { name: "Queries / hour" },
    {},
  ]);
  expect(usageCsv(usage, "queries").split("\r\n")[0]).toBe(
    "at,Queries / hour,p95_ms,budget_p95_ms",
  );
});
it("gives the disk forecast in words at the API's 7-day growth", () => {
  const words = (days: number | null) =>
    diskWords({ ...usage.disk, days_left: days });
  expect(words(0.4)).toBe("full within a day at the last 7 days' growth");
  expect(words(3)).toBe("full in about 3 days at the last 7 days' growth");
  expect(words(426)).toBe("full in about 14 months at the last 7 days' growth");
  expect(words(1100)).toBe("full in about 3 years at the last 7 days' growth");
  expect(words(null)).toBe(
    "no forecast: too few readings, or the disk is not growing",
  );
  const disk = {
    ...usage,
    disk: {
      ...usage.disk,
      size_bytes: 80 * 2 ** 30,
      used: [{ at: points[0]?.at ?? "", value: 20 * 2 ** 30 }],
    },
  };
  expect(headline(disk, "disk")).toBe(
    "20 GiB of 80 GiB used (25%) · full in about 3 days at the last 7 days' growth",
  );
});
it("exports all plotted series, gaps and projection as CSV", () => {
  expect(usageCsv(usage, "cpu")).toMatch(/^at,series,value/);
  expect(usageCsv(usage, "cpu")).toContain(
    "2026-11-02T00:00:00Z,postgres,\r\n",
  );
  expect(usageCsv(usage, "memory")).toContain(
    "2026-11-01T00:00:00Z,postgres,20",
  );
  expect(usageCsv(usage, "disk")).toContain(
    "2026-11-01T00:00:00Z,used_bytes,20",
  );
  expect(usageCsv(usage, "disk")).not.toContain("projection");
  expect(usageCsv(usage, "queries")).toContain(
    "2026-11-01T00:00:00Z,20,20,500",
  );
});

it("uses round disk capacity ticks, one evenly spaced date axis and the size as a dashed line", () => {
  const option = usageOptions(
    { ...usage, disk: { ...usage.disk, size_bytes: 100 * 2 ** 30 } },
    theme,
    "disk",
    375,
  );
  expect(option.legend).toMatchObject({ show: false });
  expect(option.xAxis).toMatchObject({ type: "value", interval: 86400000 });
  expect(option.yAxis).toMatchObject({ min: 0, interval: 25, max: 125 });
  expect(option.series).toMatchObject([
    {
      markPoint: {
        data: [{ coord: [Date.parse(String(points[0]?.at)), 20 / 2 ** 30] }],
        label: { formatter: "Used", position: "top" },
      },
      lineStyle: { color: theme.roles.current },
    },
  ]);
  // The disk's size is a dashed line, labelled.
  expect(option.series).toMatchObject([
    {
      markLine: {
        lineStyle: { type: "dashed" },
        data: [{ yAxis: 100 }],
        label: { formatter: "Disk size, 100 GiB" },
      },
    },
  ]);
});

it("lists what the disk report measured, then Other, summing to the latest reading", () => {
  const GIB = 2 ** 30;
  const disk = {
    ...usage.disk,
    used: [
      { at: "2026-11-01T00:00:00Z", value: 30 * GIB },
      { at: "2026-11-02T00:00:00Z", value: 40 * GIB },
      { at: "2026-11-03T00:00:00Z", value: null },
    ],
    storage: [
      {
        scope: "warehouse" as const,
        bytes: 12 * GIB,
        observed_at: "2026-11-02T03:00:00Z",
      },
      {
        scope: "app_database" as const,
        bytes: 3 * GIB,
        observed_at: "2026-11-02T04:00:00Z",
      },
      { scope: "images_logical" as const, bytes: 5 * GIB, observed_at: null },
    ],
  };
  expect(diskUse(disk)).toEqual({
    used: 40 * GIB,
    rows: [
      { name: "Warehouse", bytes: 12 * GIB },
      { name: "Postgres", bytes: 3 * GIB },
      { name: "Images", bytes: 5 * GIB },
      { name: "Other", bytes: 20 * GIB },
    ],
    observed: "2026-11-02T03:00:00Z",
  });
  // Never a negative Other, and nothing without a report.
  expect(
    diskUse({
      ...disk,
      used: [{ at: "2026-11-01T00:00:00Z", value: GIB }],
    })?.rows.at(-1),
  ).toEqual({ name: "Other", bytes: 0 });
  expect(diskUse({ ...disk, storage: [] })).toBeNull();
  expect(diskUse({ ...disk, used: [] })).toBeNull();
});
