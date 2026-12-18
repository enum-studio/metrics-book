import { bytes, dateTime, shortDate, clockTime, duration } from "./format";
import type { components } from "../../api/schema";
import type { ChartOption } from "../../charts/echarts";
import type { ChartTheme } from "../../charts/theme";
export type Usage = components["schemas"]["OpsUsage"];
export type Graph = "cpu" | "memory" | "disk" | "queries";
export const CONTAINERS = [
  "postgres",
  "anfra",
  "api",
  "jobs",
  "monitoring",
  "cerbos",
];
const ordered = (series: Usage["cpu"]) =>
  CONTAINERS.flatMap((name) => series.filter((item) => item.name === name));
export const queryPeriod = (usage: Usage) =>
  usage.queries_step_seconds === 86400 ? "day" : "hour";
const whole = (value: number) =>
  new Intl.NumberFormat("en-GB", { maximumFractionDigits: 0 }).format(value);

/** How long until the disk fills at the API's fitted growth, in words. */
export function diskWords(disk: Usage["disk"]) {
  const days = disk.days_left;
  if (days === null)
    return "no forecast: too few readings, or the disk is not growing";
  const at = "at the last 7 days' growth";
  if (days < 1) return `full within a day ${at}`;
  if (days < 60) return `full in about ${whole(days)} days ${at}`;
  if (days < 730) return `full in about ${whole(days / 30.44)} months ${at}`;
  return `full in about ${whole(days / 365.25)} years ${at}`;
}

type Reading = { at: string; value: number };

/** The containers' readings summed at each time; a time with no reading is left out. */
function totals(series: Usage["cpu"]): Reading[] {
  const byTime = new Map<string, number>();
  for (const item of series)
    for (const point of item.points)
      if (point.value !== null)
        byTime.set(point.at, (byTime.get(point.at) ?? 0) + point.value);
  return [...byTime]
    .map(([at, value]) => ({ at, value }))
    .toSorted((left, right) => Date.parse(left.at) - Date.parse(right.at));
}

function peak(readings: readonly Reading[]) {
  return readings.reduce<Reading | undefined>(
    (best, reading) =>
      best === undefined || reading.value > best.value ? reading : best,
    undefined,
  );
}

const readings = (points: Usage["queries"]): Reading[] =>
  points.flatMap(({ at, value }) => (value === null ? [] : [{ at, value }]));

/** A time as the range reads it: the clock within 24 hours, else the day too. */
export function when(usage: Usage, at: string | number) {
  return usage.range === "24h"
    ? clockTime(Date.parse(String(at)))
    : `${shortDate(Date.parse(String(at)))}, ${clockTime(Date.parse(String(at)))}`;
}

function duringRun(usage: Usage, at: string) {
  const time = Date.parse(at);
  return usage.chain_runs.some(
    (run) =>
      time >= Date.parse(run.start) &&
      (run.end === null || time <= Date.parse(run.end)),
  );
}

/**
 * The line above the chart: the current value and the peak with its time,
 * or for disk what is used and when it fills. Null when there is no reading.
 */
export function headline(usage: Usage, graph: Graph): string | null {
  if (graph === "disk") {
    const used = readings(usage.disk.used).at(-1);
    if (used === undefined) return null;
    const share =
      usage.disk.size_bytes > 0
        ? ` (${whole((used.value / usage.disk.size_bytes) * 100)}%)`
        : "";
    return `${bytes(used.value)} of ${bytes(usage.disk.size_bytes)} used${share} · ${diskWords(usage.disk)}`;
  }
  if (graph === "queries") {
    const counts = readings(usage.queries);
    const busiest = peak(counts);
    if (busiest === undefined) return null;
    const total = counts.reduce((sum, { value }) => sum + value, 0);
    return `${whole(total)} queries · busiest ${queryPeriod(usage)} ${when(usage, busiest.at)}, ${whole(busiest.value)} queries`;
  }
  const series = totals(usage[graph]).map(({ at, value }) => ({
    at,
    value: graph === "memory" ? memoryPercent(usage, value) : value,
  }));
  const now = series.at(-1);
  const top = peak(series);
  if (now === undefined || top === undefined) return null;
  const run = duringRun(usage, top.at) ? ", during a pipeline run" : "";
  const current =
    graph === "memory"
      ? `${bytes((now.value / 100) * usage.memory_total_bytes)} of ${bytes(usage.memory_total_bytes)} now (${whole(now.value)}%)`
      : `${whole(now.value)}% now`;
  return `${current} · peak ${whole(top.value)}% at ${when(usage, top.at)}${run}`;
}

/** Each container's latest and highest reading, in the chart's order. */
export function containerLoad(usage: Usage, graph: "cpu" | "memory") {
  return ordered(usage[graph]).flatMap((item) => {
    const values = readings(item.points);
    const now = values.at(-1);
    const top = peak(values);
    return now === undefined || top === undefined
      ? []
      : [{ name: item.name, now: now.value, peak: top.value }];
  });
}
const STORAGE_NAMES = {
  warehouse: "Warehouse",
  app_database: "Postgres",
  images_logical: "Images",
} as const;

/**
 * What uses the disk: the items the latest disk report measured, then
 * Other for the rest of the latest reading, so the rows sum to it. Null
 * without a reading or a measured item.
 */
export function diskUse(disk: Usage["disk"]) {
  const used = readings(disk.used).at(-1)?.value;
  if (used === undefined || disk.storage.length === 0) return null;
  const items = disk.storage.map((item) => ({
    name: STORAGE_NAMES[item.scope],
    bytes: item.bytes,
  }));
  const measured = items.reduce((sum, item) => sum + item.bytes, 0);
  const rows = [
    ...items,
    { name: "Other", bytes: Math.max(0, used - measured) },
  ];
  const observed = disk.storage
    .map((item) => item.observed_at)
    .filter((at): at is string => at !== null)
    .toSorted()[0];
  return { used, rows, observed: observed ?? null };
}

const memoryPercent = (usage: Usage, value: number) =>
  usage.memory_total_bytes > 0 ? (value / usage.memory_total_bytes) * 100 : 0;
export function usageOptions(
  usage: Usage,
  theme: ChartTheme,
  graph: Graph,
  width = 1280,
): ChartOption {
  const values = (points: Usage["queries"]) =>
    points.map(({ at, value }) => [at, value]);
  const axis = {
    type: "time" as const,
    boundaryGap: [0, 0] as [number, number],
    axisLabel: {
      formatter: (value: number) =>
        usage.range === "24h" && new Date(value).getUTCHours() !== 0
          ? clockTime(value)
          : shortDate(value),
      hideOverlap: true,
    },
  };
  const base: ChartOption = {
    animation: false,
    grid: { left: 64, right: 24, top: 36, bottom: 40 },
    tooltip: { trigger: "axis", renderMode: "richText" },
    legend: { show: false },
    xAxis: axis,
    yAxis: { type: "value", min: 0 },
  };
  if (graph === "cpu" || graph === "memory") {
    const series = ordered(usage[graph]);
    const end = series.flatMap((item) => item.points).at(-1)?.at;
    return {
      ...base,
      yAxis: {
        type: "value",
        min: 0,
        max: 100,
        interval: 25,
        name:
          graph === "cpu"
            ? "% of VM cores"
            : `% of ${bytes(usage.memory_total_bytes)} VM memory`,
        axisLabel: { formatter: "{value}%" },
      },
      series: series.map((item, index) => ({
        name: item.name,
        type: "line",
        stack: "containers",
        showSymbol: false,
        connectNulls: false,
        areaStyle: {},
        lineStyle: {
          width: width - 88 >= item.points.length * 4 ? 2 : 0,
          color: theme.roles["surface-raised"],
        },
        itemStyle: { color: theme.categorical[CONTAINERS.indexOf(item.name)] },
        data: item.points.map(({ at, value }) => [
          at,
          value === null
            ? null
            : graph === "memory"
              ? memoryPercent(usage, value)
              : value,
        ]),
        ...(index === 0
          ? {
              markArea: {
                silent: true,
                itemStyle: {
                  color: theme.roles.previous,
                  opacity: 0.2,
                  borderColor: theme.roles.previous,
                  borderWidth: 1,
                },
                label: { show: false },
                data: usage.chain_runs.map((run) => [
                  { name: "chain run", xAxis: run.start },
                  { xAxis: run.end ?? end },
                ]),
              },
            }
          : {}),
        tooltip: {
          valueFormatter: (value) => `${String(value)}%`,
        },
      })),
      tooltip: {
        trigger: "axis",
        renderMode: "richText",
        formatter: (params) => {
          const items = Array.isArray(params) ? params : [params];
          const first = items[0]?.value;
          const at =
            Array.isArray(first) && typeof first[0] === "string"
              ? Date.parse(first[0])
              : undefined;
          const chain = usage.chain_runs.some(
            (run) =>
              typeof at === "number" &&
              at >= Date.parse(run.start) &&
              at <= Date.parse(run.end ?? end ?? run.start),
          );
          return [
            typeof at === "number" ? dateTime(at) : "",
            ...(chain ? ["chain run"] : []),
            ...items.map(
              (item) =>
                `${String(item.seriesName)}: ${Array.isArray(item.value) ? (typeof item.value[1] === "number" ? `${new Intl.NumberFormat("en-GB", { maximumFractionDigits: 1 }).format(item.value[1])}%` : "No reading") : "No reading"}`,
            ),
          ].join("\n");
        },
      },
    };
  }
  if (graph === "disk") {
    const used = usage.disk.used.map(
      ({ at, value }): [string, number | null] => [at, value],
    );
    const labelledUsed = used.filter(
      (point): point is [string, number] => typeof point[1] === "number",
    );
    const middleUsed = labelledUsed[Math.floor(labelledUsed.length / 2)];
    const gibibytes = usage.disk.size_bytes / 2 ** 30;
    const magnitude =
      10 ** Math.floor(Math.log10(Math.max(gibibytes / 4, 0.000001)));
    const step =
      ([1, 2, 2.5, 5, 10].find((value) => value * magnitude >= gibibytes / 4) ??
        10) * magnitude;
    const first = usage.disk.used[0]?.at;
    const last = usage.disk.used.at(-1)?.at;
    const start = first
      ? Math.floor(Date.parse(first) / 86400000) * 86400000
      : 0;
    const end = last ? Date.parse(last) : start + 86400000;
    const days = (end - start) / 86400000 / (width < 500 ? 3 : 6);
    const interval =
      ([1, 2, 7, 14, 30, 90, 365].find((value) => value >= days) ??
        Math.ceil(days)) * 86400000;
    const points = (data: (string | number | null)[][]) =>
      data.map(([at, value]) => [
        Date.parse(String(at)),
        typeof value === "number" ? value / 2 ** 30 : null,
      ]);
    return {
      ...base,
      // Equal UTC intervals keep the history on one continuous axis.
      xAxis: {
        type: "value",
        min: start,
        max: start + Math.ceil((end - start) / interval) * interval,
        interval,
        axisLabel: { formatter: shortDate, hideOverlap: true },
      },
      yAxis: {
        type: "value",
        min: 0,
        max: Math.ceil((gibibytes * 1.1) / step) * step,
        interval: step,
        name: "GiB",
      },
      tooltip: {
        trigger: "axis",
        renderMode: "richText",
        formatter: (params) => {
          const items = Array.isArray(params) ? params : [params];
          const first = items[0]?.value;
          return [
            Array.isArray(first) && typeof first[0] === "number"
              ? dateTime(first[0])
              : "",
            ...items.map(
              (item) =>
                `${String(item.seriesName)}: ${Array.isArray(item.value) ? new Intl.NumberFormat("en-GB", { maximumFractionDigits: 1 }).format(Number(item.value[1])) : "No reading"} GiB`,
            ),
          ].join("\n");
        },
      },
      series: [
        {
          name: "Used",
          type: "line",
          showSymbol: false,
          lineStyle: { color: theme.roles.current },
          // The dot a hover shows takes the line's colour, not the palette's.
          color: [theme.roles.current],
          markLine: {
            symbol: "none",
            silent: true,
            label: {
              position: "insideEndTop",
              formatter: `Disk size, ${bytes(usage.disk.size_bytes)}`,
              color: theme.roles["chart-text"],
            },
            lineStyle: { type: "dashed", color: theme.roles["chart-axis"] },
            data: [{ yAxis: gibibytes }],
          },
          markPoint: middleUsed
            ? {
                symbol: "circle",
                symbolSize: 0,
                data: [
                  {
                    name: "Used",
                    coord: [Date.parse(middleUsed[0]), middleUsed[1] / 2 ** 30],
                  },
                ],
                label: {
                  show: true,
                  formatter: "Used",
                  position: "top",
                  offset: [0, -8],
                  color: theme.roles["chart-text"],
                },
              }
            : undefined,
          data: points(used),
        },
      ],
    };
  }
  const bounds = {
    ...axis,
    min: usage.queries[0]?.at,
    max: usage.queries.at(-1)?.at,
  };
  return {
    ...base,
    tooltip: {
      trigger: "axis",
      renderMode: "richText",
      formatter: (params) => {
        const items = Array.isArray(params) ? params : [params];
        const first = items[0]?.value;
        return [
          Array.isArray(first) ? dateTime(String(first[0])) : "",
          ...items.map((item) => {
            const value = Array.isArray(item.value) ? item.value[1] : null;
            return `${String(item.seriesName)}: ${typeof value !== "number" ? "No reading" : item.seriesName === "p95" ? duration(value) : String(value)}`;
          }),
        ].join("\n");
      },
    },
    grid: [
      { left: 64, right: 24, top: 30, height: "32%" },
      { left: 64, right: 24, top: "58%", bottom: 35 },
    ],
    axisPointer: { link: [{ xAxisIndex: "all" }] },
    xAxis: [
      { ...bounds, gridIndex: 0, axisLabel: { show: false } },
      { ...bounds, gridIndex: 1 },
    ],
    yAxis: [
      {
        type: "value",
        min: 0,
        minInterval: 1,
        gridIndex: 0,
        name: `Queries / ${queryPeriod(usage)}`,
      },
      {
        type: "value",
        min: 0,
        gridIndex: 1,
        name: "p95 · ms",
        max: ({ max }) => Math.max(max, usage.budget_p95_ms ?? 0) * 1.1,
      },
    ],
    series: [
      {
        name: "Queries",
        type: "bar",
        xAxisIndex: 0,
        yAxisIndex: 0,
        barGap: "2px",
        barCategoryGap: "2px",
        color: [theme.roles.current],
        data: values(usage.queries),
      },
      {
        name: "p95",
        type: "line",
        xAxisIndex: 1,
        yAxisIndex: 1,
        showSymbol: false,
        lineStyle: { color: theme.roles.current },
        color: [theme.roles.current],
        data: values(usage.p95_ms),
        markLine: {
          symbol: "none",
          label: {
            position: "insideEndTop",
            formatter: "Strictest budget {c} ms",
            color: theme.roles["chart-text"],
          },
          lineStyle: { type: "dashed", color: theme.roles.plan },
          data:
            usage.budget_p95_ms === null
              ? []
              : [{ yAxis: usage.budget_p95_ms }],
        },
      },
    ],
  };
}
export function usageCsv(usage: Usage, graph: Graph): string {
  if (graph === "queries")
    return (
      `at,Queries / ${queryPeriod(usage)},p95_ms,budget_p95_ms\r\n` +
      usage.queries
        .map(
          ({ at, value }, index) =>
            [at, value, usage.p95_ms[index]?.value, usage.budget_p95_ms].join(
              ",",
            ) + "\r\n",
        )
        .join("")
    );
  const series =
    graph === "cpu" || graph === "memory"
      ? ordered(usage[graph]).map((item) => ({
          ...item,
          points: item.points.map((point) => ({
            ...point,
            value:
              graph === "memory" && point.value !== null
                ? memoryPercent(usage, point.value)
                : point.value,
          })),
        }))
      : [{ name: "used_bytes", points: usage.disk.used }];
  return (
    "at,series,value\r\n" +
    series
      .flatMap((item) =>
        item.points.map(
          ({ at, value }) =>
            `${at},${item.name},${value === null ? "" : String(value)}\r\n`,
        ),
      )
      .join("")
  );
}
