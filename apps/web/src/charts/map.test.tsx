import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GeoOption } from "./geo";
import MapChart, { basemapColours, categoryColours, mapOption } from "./map";
import {
  clusterPoints,
  fitBounds,
  inSentence,
  MOST_PX_PER_DEGREE,
  pointsInView,
  radiusOf,
  rampStep,
  RADIUS,
  topPoints,
  valueRange,
  zoomLimit,
  type MapPoint,
} from "./map-layout";
import type { ChartTheme } from "./theme";

// The basemap and ECharts need a browser's layout; the chart here is a stub
// that records what the map asks of it.
const chart = vi.hoisted(() => ({
  setOption:
    vi.fn<(option: GeoOption, flags?: { notMerge?: boolean }) => void>(),
  resize: vi.fn(),
  dispose: vi.fn(),
  on: vi.fn<(name: string, handler: (event: unknown) => void) => void>(),
  convertToPixel: vi.fn<(finder: unknown, at: number[]) => number[]>(
    (_finder, at) => [(at[0] ?? 0) * 10, (at[1] ?? 0) * 10],
  ),
  convertFromPixel: vi.fn<(finder: unknown, at: number[]) => number[]>(
    (_finder, at) => [(at[0] ?? 0) / 10, 60 - (at[1] ?? 0) / 10],
  ),
  getWidth: () => 200,
  getHeight: () => 100,
}));
vi.mock("./geo", () => ({ BASEMAP: "world", echarts: { init: () => chart } }));
const theme = vi.hoisted(
  () =>
    ({
      roles: {
        current: "current-role",
        previous: "previous-role",
        surface: "surface-role",
        "surface-raised": "raised-role",
        "chart-grid": "grid-role",
        "chart-axis": "axis-role",
        "chart-text": "text-role",
      },
      categorical: ["cat-1", "cat-2"],
      echarts: {},
    }) as unknown as ChartTheme,
);
vi.mock("./theme", () => ({ useChartTheme: () => theme }));

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const point = (
  key: string,
  longitude: number,
  latitude: number,
  value: MapPoint["value"],
  category: string | null = null,
): MapPoint => ({
  key,
  label: `Store ${key}`,
  longitude,
  latitude,
  category,
  value,
});
const RAMP = ["seq-1", "seq-2", "seq-3"];
const format = (value: MapPoint["value"]) => String(value ?? "No value");
const base = {
  view: "points" as const,
  colour: "value" as const,
  scale: { min: 0, max: 400 },
  fit: fitBounds([point("a", 10, 50, 1), point("b", 12, 56, 1)]),
  categories: [] as string[],
  metric: "Number of store visits",
  format,
};
type Datum = {
  value: number[];
  symbolSize: number;
  itemStyle: { color: string };
  point?: MapPoint;
};
const series = (option: GeoOption) =>
  (Array.isArray(option.series) ? option.series : [option.series]) as {
    type: string;
    name?: string;
    data: Datum[];
  }[];

describe("the map's arithmetic", () => {
  it("draws a point's area in proportion to its value", () => {
    expect(radiusOf(400, 400)).toBe(RADIUS.max);
    expect(radiusOf(100, 400)).toBe(RADIUS.max / 2);
    expect(radiusOf(0, 400)).toBe(RADIUS.min);
    expect(radiusOf("closed", 400)).toBe(RADIUS.min);
  });

  it("puts a value on the sequential ramp, low values first", () => {
    expect(
      [0, 133, 134, 400].map((value) =>
        rampStep(value, { min: 0, max: 400 }, 3),
      ),
    ).toEqual([0, 0, 1, 2]);
    expect(rampStep("closed", { min: 0, max: 1 }, 3)).toBeNull();
    expect(valueRange([point("a", 0, 0, "x"), point("b", 0, 0, 3)])).toEqual({
      min: 3,
      max: 3,
    });
  });

  it("fits the view around the points with a margin, and keeps the points in view", () => {
    const points = [point("a", 10, 50, 1), point("b", 20, 60, 2)];
    expect(fitBounds(points)).toEqual({
      west: 9,
      east: 21,
      south: 49,
      north: 61,
    });
    expect(fitBounds([])).toBeNull();
    expect(
      pointsInView(points, { west: 15, east: 25, south: 55, north: 65 }),
    ).toEqual([points[1]]);
    // A view across the antimeridian wraps.
    expect(
      pointsInView([point("c", 179, 0, 1), point("d", -179, 0, 1)], {
        west: 170,
        east: -170,
        south: -10,
        north: 10,
      }),
    ).toHaveLength(2);
  });

  it("lists the highest values first and text values after, by name", () => {
    expect(
      topPoints(
        [
          point("a", 0, 0, "closed"),
          point("b", 0, 0, 5),
          point("c", 0, 0, null),
          point("d", 0, 0, 9),
        ],
        3,
      ).map((each) => each.key),
    ).toEqual(["d", "b", "a"]);
  });

  it("gathers points in one screen cell into a cluster at their mean place", () => {
    const clusters = clusterPoints(
      [point("a", 1, 1, 1), point("b", 3, 3, 1), point("c", 90, 90, 1)],
      (each) => [each.longitude, each.latitude],
      10,
    );
    expect(
      clusters.map((cluster) => [
        cluster.longitude,
        cluster.latitude,
        cluster.points.map((each) => each.key),
      ]),
    ).toEqual([
      [2, 2, ["a", "b"]],
      [90, 90, ["c"]],
    ]);
  });

  it("merges clusters whose circles would overlap, so no two cover each other", () => {
    // 600 places crowd a 600 by 400 px map, densest in one corner.
    let seed = 7;
    const random = () => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    };
    const points = Array.from({ length: 600 }, (_, index) =>
      point(String(index), 600 * random() ** 2, 400 * random() ** 2, index),
    );
    const clusters = clusterPoints(
      points,
      (each) => [each.longitude, each.latitude],
      48,
      { width: 600, height: 400 },
    );
    expect(clusters.flatMap((cluster) => cluster.points)).toHaveLength(600);
    for (const [index, one] of clusters.entries()) {
      // A count's circle fits inside its 48 px cell.
      expect(2 * one.radius).toBeLessThan(48);
      for (const other of clusters.slice(index + 1))
        expect(
          Math.hypot(one.x - other.x, one.y - other.y),
        ).toBeGreaterThanOrEqual(one.radius + other.radius);
    }
  });

  it("gathers only the points on screen and a cell around it", () => {
    const clusters = clusterPoints(
      [
        point("in", 10, 10, 1),
        point("near", 230, 10, 1),
        point("far", 900, 10, 1),
      ],
      (each) => [each.longitude, each.latitude],
      48,
      { width: 200, height: 100 },
    );
    expect(clusters.map((cluster) => cluster.points[0]?.key)).toEqual([
      "in",
      "near",
    ]);
  });

  it("stops zooming where the basemap has no more detail, and out at the world", () => {
    // A 312 px map of Europe, 23 degrees across, takes 13.5 px a degree.
    const europe = zoomLimit(312 / 23, 312);
    expect(europe?.max).toBeCloseTo(MOST_PX_PER_DEGREE / (312 / 23), 5);
    expect(europe?.max).toBeGreaterThan(38);
    expect(europe?.max).toBeLessThan(43);
    expect(europe?.min).toBeCloseTo(23 / 360, 5);
    expect(zoomLimit(0, 312)).toBeNull();
  });

  it("lowers a metric's first letter inside a sentence, but not an acronym's", () => {
    expect(inSentence("Number of store visits")).toBe("number of store visits");
    expect(inSentence("AOV")).toBe("AOV");
    expect(inSentence("ROAS by store")).toBe("ROAS by store");
  });
});

describe("the map's option", () => {
  it("draws points on the basemap fitted to them, sized and coloured by the metric", () => {
    const option = mapOption(
      { ...base, points: [point("a", 10, 50, 400), point("b", 12, 56, 100)] },
      theme,
      RAMP,
      [],
    );
    expect(option.geo).toMatchObject({
      map: "world",
      roam: true,
      // The whole map area zooms and pans.
      roamTrigger: "global",
      boundingCoords: [
        [9.5, 56.6],
        [12.5, 49.4],
      ],
      // Land, water and borders are the palette's chart roles.
      itemStyle: { areaColor: "axis-role", borderColor: "text-role" },
    });
    expect(basemapColours(theme)).toEqual({
      water: "surface-role",
      land: "axis-role",
      border: "text-role",
    });
    const [scatter] = series(option);
    expect(scatter?.type).toBe("scatter");
    expect(
      scatter?.data.map((datum) => [
        datum.value,
        datum.symbolSize,
        datum.itemStyle.color,
      ]),
    ).toEqual([
      [[10, 50], 2 * RADIUS.max, "seq-3"],
      [[12, 56], RADIUS.max, "seq-1"],
    ]);
  });

  it("colours points by category in name order, one series each", () => {
    const option = mapOption(
      {
        ...base,
        colour: "category",
        categories: ["", "Flagship", "Outlet"],
        points: [
          point("a", 10, 50, 1, "Outlet"),
          point("b", 12, 56, 1, "Flagship"),
          point("c", 12, 56, 1, null),
        ],
      },
      theme,
      RAMP,
      [],
    );
    expect(
      series(option).map((each) => [
        each.name,
        each.data.map((datum) => datum.itemStyle.color),
      ]),
    ).toEqual([
      ["No category", ["cat-1"]],
      ["Flagship", ["cat-2"]],
      ["Outlet", ["previous-role"]],
    ]);
    expect(
      [...categoryColours(["x"], ["c1"], "o")].map(
        ([name, colour]) => `${name}:${colour}`,
      ),
    ).toEqual(["x:c1"]);
  });

  it("keeps a category's colour in a half that lacks the categories before it", () => {
    const half = mapOption(
      {
        ...base,
        colour: "category",
        categories: ["", "Flagship", "Outlet"],
        points: [point("a", 10, 50, 1, "Outlet")],
      },
      theme,
      RAMP,
      [],
    );
    expect(
      series(half).map((each) => [each.name, each.data[0]?.itemStyle.color]),
    ).toEqual([["Outlet", "previous-role"]]);
  });

  it("shows warehouse text as plain rich text, braces removed", () => {
    const hostile = point("a", 10, 50, 1, "{b|<img src=x onerror=alert(1)>}");
    const option = mapOption(
      {
        ...base,
        points: [{ ...hostile, label: "<b>{red|Shop}</b>" }],
      },
      theme,
      RAMP,
      [],
    );
    const tooltip = option.tooltip as {
      renderMode: string;
      formatter: (hovered: unknown) => string;
    };
    expect(tooltip.renderMode).toBe("richText");
    const [scatter] = series(option);
    const text = tooltip.formatter({ data: scatter?.data[0] });
    expect(text).not.toMatch(/[{}]/u);
    expect(text).toBe(
      "<b>red|Shop</b>\nNumber of store visits: 1\nb|<img src=x onerror=alert(1)>",
    );
  });

  it("weights a heatmap by the metric, and a text metric by one per point", () => {
    const option = mapOption(
      {
        ...base,
        view: "heatmap",
        points: [point("a", 10, 50, 40), point("b", 12, 56, "closed")],
      },
      theme,
      RAMP,
      [],
    );
    const [heatmap] = series(option) as unknown as {
      type: string;
      coordinateSystem: string;
      data: number[][];
    }[];
    expect(heatmap?.type).toBe("heatmap");
    expect(heatmap?.coordinateSystem).toBe("geo");
    expect(heatmap?.data).toEqual([
      [10, 50, 40],
      [12, 56, 1],
    ]);
    // Both halves of a split map colour by the scale they share.
    expect(option.visualMap).toMatchObject({ min: 0, max: 400 });
    // An unseen circle on each place carries its tooltip.
    const [, places] = series(option);
    expect(places?.type).toBe("scatter");
    expect(places?.data.map((datum) => datum.point?.key)).toEqual(["a", "b"]);
  });

  it("turns each series' tooltip on, while the countries stay silent", () => {
    const points = [point("a", 10, 50, 1, "Outlet")];
    for (const shape of [
      { view: "points" as const },
      { view: "heatmap" as const },
      { view: "clusters" as const },
      { view: "points" as const, colour: "category" as const },
    ]) {
      const option = mapOption(
        { ...base, ...shape, categories: ["Outlet"], points },
        theme,
        RAMP,
        [{ longitude: 10, latitude: 50, points, x: 0, y: 0, radius: 6 }],
      );
      expect(option.geo).toMatchObject({ tooltip: { show: false } });
      const tipped = (
        series(option) as unknown as { type: string; tooltip?: unknown }[]
      ).filter((each) => each.type === "scatter");
      expect(tipped.length).toBeGreaterThan(0);
      for (const each of tipped) expect(each.tooltip).toEqual({ show: true });
    }
  });

  it("opens where the reader left the map, within the zoom limit", () => {
    const option = mapOption(
      { ...base, points: [point("a", 10, 50, 1)] },
      theme,
      RAMP,
      [],
      { roam: { center: [12, 55], zoom: 6 }, limit: { min: 0.1, max: 40 } },
    );
    expect(option.geo).toMatchObject({
      center: [12, 55],
      zoom: 6,
      scaleLimit: { min: 0.1, max: 40 },
    });
  });

  it("draws clusters sized by their count, with the count and the highest point in the tooltip", () => {
    const points = [point("a", 1, 1, 30), point("b", 1, 1, 70)];
    const option = mapOption(
      { ...base, view: "clusters", points },
      theme,
      RAMP,
      [{ longitude: 1, latitude: 1, points, x: 10, y: 10, radius: 15 }],
    );
    const [scatter] = series(option);
    expect(scatter?.data[0]?.value).toEqual([1, 1, 2]);
    expect(scatter?.data[0]?.symbolSize).toBe(30);
    const formatter = (
      option.tooltip as { formatter: (hovered: unknown) => string }
    ).formatter;
    expect(formatter({ data: scatter?.data[0] })).toBe(
      "2 points\nHighest number of store visits: 70 (Store b)",
    );
  });
});

it("tells the block the view after a zoom and opens the point the reader clicks", () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = vi.fn();
      disconnect = vi.fn();
    },
  );
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(200);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(100);
  const onBounds = vi.fn();
  const onSelect = vi.fn();
  const onRoam = vi.fn();
  const points = [point("a", 10, 50, 1)];
  act(() => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(
      <MapChart
        {...base}
        view="clusters"
        points={points}
        label="Number of store visits by place"
        onBounds={onBounds}
        onSelect={onSelect}
        onRoam={onRoam}
      />,
    );
  });
  expect(document.querySelector("[role=img]")?.getAttribute("aria-label")).toBe(
    "Number of store visits by place",
  );
  const handler = (name: string) =>
    chart.on.mock.calls.find(([event]) => event === name)?.[1];
  // Clusters gather again on each zoom, from the points' new places on screen.
  const drawn = chart.setOption.mock.calls.length;
  handler("georoam")?.({});
  expect(chart.setOption.mock.calls.length).toBe(drawn + 1);
  // The block hears where the reader left the map, to keep it.
  expect(onRoam).toHaveBeenCalledWith({ center: [10, 55], zoom: 1 });
  // The redraw sets only the series, merged, so the reader's zoom stays.
  const [redraw, mode] = chart.setOption.mock.calls.at(-1) ?? [];
  expect(Object.keys(redraw ?? {})).toEqual(["series"]);
  expect(mode).toBeUndefined();
  expect(onBounds).toHaveBeenCalledWith({
    west: 0,
    north: 60,
    east: 20,
    south: 50,
  });
  handler("click")?.({ data: { point: points[0] } });
  expect(onSelect).toHaveBeenCalledWith(points[0]);
});
