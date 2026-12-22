import { color } from "echarts/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ScatterSeriesOption } from "echarts/charts";
import type { GeoOption } from "./geo";
import MapChart, { basemapColours, mapOption, NO_LAYOUT } from "./map";
import {
  categoryColours,
  categoryNames,
  clusterPoints,
  fitBounds,
  HEAT,
  heatCells,
  heatWeight,
  MOST_PX_PER_DEGREE,
  pointsInView,
  radiusOf,
  rampStep,
  EVEN_RADIUS,
  RADIUS,
  topPoints,
  valueRange,
  zoomLimit,
  clampCenter,
  type HeatCell,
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
  dispatchAction: vi.fn<(action: unknown) => void>(),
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
      tones: { bad: "tone-bad", watch: "tone-watch", fine: "tone-fine" },
      echarts: {},
    }) as unknown as ChartTheme,
);
vi.mock("./theme", () => ({ useChartTheme: () => theme }));
// The heat's ramp follows the shown theme; the tests draw in light.
vi.mock("../shell/theme", () => ({ useShownTheme: () => "light" }));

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
  sized: true,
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
/** The option's scatter series, the only type the map draws with. */
const scatters = (option: GeoOption) =>
  [option.series ?? []]
    .flat()
    .filter((each): each is ScatterSeriesOption => each.type === "scatter");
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
    // A lone point near a pole keeps south below north, and a pole itself fits.
    expect(fitBounds([point("a", 10, 88.5, 1)])).toEqual({
      west: 9.5,
      east: 10.5,
      south: 88,
      north: 89,
    });
    expect(fitBounds([point("a", 10, 90, 1)])).toEqual({
      west: 9.5,
      east: 10.5,
      south: 89.5,
      north: 90,
    });
    expect(
      pointsInView(points, { west: 15, east: 25, south: 55, north: 65 }),
    ).toEqual([points[1]]);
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

  it("keeps a view's edges inside the world, and a view wider than it on its middle", () => {
    const span = { longitude: 40, latitude: 20 };
    expect(clampCenter([0, 0], span)).toEqual([0, 0]);
    expect(clampCenter([-180, 90], span)).toEqual([-160, 80]);
    expect(clampCenter([500, -500], span)).toEqual([160, -80]);
    // The whole world or more across an axis centres that axis.
    expect(clampCenter([15.4, 60.2], { longitude: 360, latitude: 20 })).toEqual(
      [0, 60.2],
    );
    expect(
      clampCenter([15.4, 60.2], { longitude: 400, latitude: 332.7 }),
    ).toEqual([0, 0]);
  });

  it("zooms out until the whole world fits the box, whatever its shape", () => {
    // Zoom 1 fits Europe, 23 degrees across, so a degree takes the same px each way.
    for (const [width, height] of [
      [312, 300],
      [312, 600],
      [1200, 300],
      [1200, 700],
    ] as const) {
      const perDegree = width / 23;
      const limit = zoomLimit(perDegree, width, { perDegree, height });
      const zoom = limit?.min ?? 1;
      const lon = width / (perDegree * zoom);
      const lat = height / (perDegree * zoom);
      // The whole world fits, and it fills the box on one side.
      expect(lon).toBeGreaterThanOrEqual(360 - 1e-6);
      expect(lat).toBeGreaterThanOrEqual(170 - 1e-6);
      expect(Math.min(lon / 360, lat / 170)).toBeCloseTo(1, 6);
    }
  });
});

describe("the map's option", () => {
  it("draws points on the basemap fitted to them, sized and coloured by the metric", () => {
    const option = mapOption(
      { ...base, points: [point("a", 10, 50, 400), point("b", 12, 56, 100)] },
      theme,
      RAMP,
      NO_LAYOUT,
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
      itemStyle: { areaColor: "axis-role", borderColor: "surface-role" },
      // A degree of longitude is as narrow as at the points' middle latitude.
      aspectScale: expect.closeTo(Math.cos((53 * Math.PI) / 180), 6) as number,
    });
    expect(basemapColours(theme)).toEqual({
      water: "surface-role",
      land: "axis-role",
      border: "surface-role",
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

  it("draws a rate's points at one size, leaves out the faintest steps and names the highest", () => {
    const points = Array.from({ length: 12 }, (_, index) =>
      point(String(index), 10 + index, 50, index / 12),
    );
    const [scatter] = scatters(
      mapOption(
        { ...base, sized: false, scale: { min: 0, max: 1 }, points },
        theme,
        ["seq-1", "seq-2", "seq-3", "seq-4", "seq-5", "seq-6"],
        NO_LAYOUT,
      ),
    );
    const data = scatter?.data as unknown as (Datum & {
      label: { show: boolean };
    })[];
    expect(new Set(data.map(({ symbolSize }) => symbolSize))).toEqual(
      new Set([2 * EVEN_RADIUS]),
    );
    expect(data.map(({ itemStyle }) => itemStyle.color)).not.toContain("seq-2");
    expect(
      data.filter(({ label }) => label.show).map(({ point }) => point?.key),
    ).toEqual(["2", "3", "4", "5", "6", "7", "8", "9", "10", "11"]);
    expect(scatter?.labelLayout).toEqual({ hideOverlap: true });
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
      NO_LAYOUT,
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
  });

  it("takes a category's place and colour from the project's order, and a state's colour from its tone", () => {
    const points = ["Ending", "Ended", "New", "Active"].map((name, index) =>
      point(String(index), 10, 50, 1, name),
    );
    const values = {
      order: ["Active", "Ending", "Ended"],
      tones: { Ending: "watch", Ended: "bad" },
    } as const;
    const ordered = { order: [...values.order] };
    const names = categoryNames(points, ordered);
    expect(names).toEqual(["Active", "Ending", "Ended", "New"]);
    // By its place in the order, though others may be missing.
    expect([...categoryColours(["Ending"], theme, ordered)]).toEqual([
      ["Ending", "cat-2"],
    ]);
    // The tone wins the colour; the order keeps the place.
    expect([
      ...categoryColours(names, theme, { ...ordered, tones: values.tones }),
    ]).toEqual([
      ["Active", "cat-1"],
      ["Ending", "tone-watch"],
      ["Ended", "tone-bad"],
      ["New", "previous-role"],
    ]);
    const option = mapOption(
      {
        ...base,
        colour: "category",
        categories: names,
        values: { ...ordered, tones: values.tones },
        points,
      },
      theme,
      RAMP,
      NO_LAYOUT,
    );
    expect(
      series(option).map((each) => [each.name, each.data[0]?.itemStyle.color]),
    ).toEqual([
      ["Active", "cat-1"],
      ["Ending", "tone-watch"],
      ["Ended", "tone-bad"],
      ["New", "previous-role"],
    ]);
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
      NO_LAYOUT,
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
      NO_LAYOUT,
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

  it("keeps a tooltip inside the map and wraps its long lines", () => {
    const long = point("a", 10, 50, 54758, "Copenhagen Harbour Flagship");
    const option = mapOption(
      { ...base, points: [long, { ...long, key: "b" }], view: "clusters" },
      theme,
      RAMP,
      {
        ...NO_LAYOUT,
        clusters: [
          {
            key: "c",
            longitude: 10,
            latitude: 50,
            x: 0,
            y: 0,
            points: [long, { ...long, key: "b" }],
          } as never,
        ],
      },
    );
    const tooltip = option.tooltip as {
      confine: boolean;
      formatter: (hovered: unknown) => string;
    };
    expect(tooltip.confine).toBe(true);
    const [layer] = series(option);
    const text = tooltip.formatter({ data: layer?.data[0] });
    expect(text).toContain("Highest Number of store visits");
    for (const line of text.split("\n"))
      expect(line.length).toBeLessThanOrEqual(48);
  });

  it("weights a heatmap by the metric on the shared scale, and a text metric by one per point", () => {
    const scale = { min: 0, max: 400 };
    expect(heatWeight(400, scale)).toBe(1);
    expect(heatWeight(100, scale)).toBe(0.25);
    expect(heatWeight(800, scale)).toBe(1);
    expect(heatWeight(-5, scale)).toBe(0);
    expect(heatWeight("closed", null)).toBe(1);
  });

  it("heats the cells near a point most at its middle, and adds up points that crowd together", () => {
    const at = (each: MapPoint) => [each.longitude, each.latitude] as const;
    const hottest = (cells: HeatCell[]) => cells[cells.length - 1];
    // A point in the middle of a grid cell, four cells from the corner.
    const middle = 4.5 * HEAT.cell;
    const placed = point("a", middle, middle, 1);
    const one = heatCells([placed], at, () => 0.25);
    expect(one.length).toBeGreaterThan(1);
    // Every cell within reach of the point, none beyond it.
    for (const cell of one)
      expect(Math.hypot(cell.x - middle, cell.y - middle)).toBeLessThan(
        HEAT.reach,
      );
    // Coolest first, so the hottest is drawn on top, and that is the middle.
    expect(one.map((cell) => cell.heat)).toEqual(
      [...one.map((cell) => cell.heat)].sort((left, right) => left - right),
    );
    const heatOf = (weight: number) => 1 - Math.exp(-weight / HEAT.crowd);
    expect(hottest(one)).toEqual({ x: middle, y: middle, heat: heatOf(0.25) });
    // Four such points on one spot weigh four times as much, and each place
    // more heats it further without a cap: a crowd reads hotter than a few.
    const crowd = (count: number) =>
      hottest(
        heatCells(
          Array.from({ length: count }, (_, index) =>
            point(String(index), middle, middle, 1),
          ),
          at,
          () => 0.25,
        ),
      )?.heat ?? 0;
    expect(crowd(4)).toBeCloseTo(heatOf(1), 9);
    expect(crowd(8)).toBeGreaterThan(crowd(4));
    expect(crowd(40)).toBeGreaterThan(crowd(20));
    expect(crowd(40)).toBeLessThan(1);
    // Only the cells on screen and one cell around it are kept.
    const area = { width: 3 * HEAT.cell, height: 3 * HEAT.cell };
    const clipped = heatCells([placed], at, () => 1, area);
    expect(clipped.length).toBeGreaterThan(0);
    expect(clipped.length).toBeLessThan(one.length);
    for (const cell of clipped)
      expect(cell.x).toBeLessThanOrEqual(area.width + HEAT.cell);
  });

  it("draws at most one heat cell per grid cell on screen, however many points", () => {
    // 5,000 places scattered over a 1,280 by 400 px map.
    let seed = 11;
    const random = () => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    };
    const many = Array.from({ length: 5000 }, (_, index) =>
      point(String(index), random() * 1280, random() * 400, 1),
    );
    const area = { width: 1280, height: 400 };
    const cells = heatCells(
      many,
      (each) => [each.longitude, each.latitude],
      () => 0.1,
      area,
    );
    const onScreen =
      Math.ceil(area.width / HEAT.cell + 2) *
      Math.ceil(area.height / HEAT.cell + 2);
    expect(cells.length).toBeLessThanOrEqual(onScreen);
    expect(
      new Set(cells.map((cell) => `${String(cell.x)}:${String(cell.y)}`)).size,
    ).toBe(cells.length);
  });

  it("draws the heat cells as soft circles on the ramp, hottest on top, and keeps an unseen circle on each place for its tooltip", () => {
    const option = mapOption(
      {
        ...base,
        view: "heatmap",
        points: [point("a", 10, 50, 40), point("b", 12, 56, "closed")],
      },
      theme,
      // Named colours: the heat ramp is parsed, so each step must be a colour.
      ["aliceblue", "slategray", "navy"],
      {
        ...NO_LAYOUT,
        heat: [
          { x: 0, y: 0, heat: 0.1, at: [10, 50] },
          { x: 12, y: 0, heat: 1, at: [11, 50] },
        ],
      },
    );
    // Nothing ECharts would draw on a canvas: no heatmap, no visual map.
    expect(option).not.toHaveProperty("visualMap");
    const [density, places] = series(option) as unknown as [
      {
        type: string;
        silent: boolean;
        data: {
          value: number[];
          itemStyle: {
            opacity: number;
            color: { type: string; colorStops: { color: string }[] };
          };
        }[];
      },
      { type: string; data: Datum[] },
    ];
    expect(density.type).toBe("scatter");
    expect(density.silent).toBe(true);
    expect(density.data.map((datum) => datum.value)).toEqual([
      [10, 50],
      [11, 50],
    ]);
    const [cool, hot] = density.data;
    expect(cool?.itemStyle.color.type).toBe("radial");
    // The coolest cell takes the ramp's first step, the hottest its last.
    expect(cool?.itemStyle.color.colorStops[0]?.color).toBe("aliceblue");
    expect(hot?.itemStyle.color.colorStops[0]?.color).toBe("navy");
    // Fading to none at its edge, so neighbouring cells blend.
    expect(
      color.parse(hot?.itemStyle.color.colorStops[2]?.color ?? ""),
    ).toEqual([0, 0, 128, 0]);
    expect(hot?.itemStyle.opacity).toBeGreaterThan(
      cool?.itemStyle.opacity ?? 1,
    );
    // An unseen circle on each place carries its tooltip.
    expect(places.type).toBe("scatter");
    expect(places.data.map((datum) => datum.point?.key)).toEqual(["a", "b"]);
  });

  it("lays a heat layer's cells under the points, silent, and draws nothing more without one", () => {
    const props = {
      ...base,
      points: [point("a", 10, 50, 400), point("b", 12, 56, 100)],
    };
    const plain = mapOption(props, theme, RAMP, NO_LAYOUT);
    const heated = mapOption(
      props,
      theme,
      RAMP,
      { ...NO_LAYOUT, under: [{ x: 0, y: 0, heat: 1, at: [11, 52] }] },
      undefined,
      ["aliceblue", "slategray", "navy"],
    );
    const [under, ...above] = series(heated) as unknown as [
      { type: string; silent: boolean; data: { value: number[] }[] },
      ...ReturnType<typeof series>,
    ];
    // First, so it lies under the points; silent, so hovers and clicks pass it.
    expect(under.type).toBe("scatter");
    expect(under.silent).toBe(true);
    expect(under.data.map((datum) => datum.value)).toEqual([[11, 52]]);
    // The points are drawn exactly as on a map without heat.
    expect(above).toEqual(series(plain));
    expect(scatters(plain).some((each) => each.silent === true)).toBe(false);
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
        {
          ...NO_LAYOUT,
          clusters: [
            { longitude: 10, latitude: 50, points, x: 0, y: 0, radius: 6 },
          ],
        },
      );
      expect(option.geo).toMatchObject({ tooltip: { show: false } });
      // The heatmap's density is silent: its places' circles carry the tips.
      const tipped = scatters(option).filter((each) => each.silent !== true);
      expect(tipped.length).toBeGreaterThan(0);
      for (const each of tipped) expect(each.tooltip).toEqual({ show: true });
    }
  });

  it("opens where the reader left the map, within the zoom limit", () => {
    const option = mapOption(
      { ...base, points: [point("a", 10, 50, 1)] },
      theme,
      RAMP,
      NO_LAYOUT,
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
      {
        ...NO_LAYOUT,
        clusters: [
          { longitude: 1, latitude: 1, points, x: 10, y: 10, radius: 15 },
        ],
      },
    );
    const [scatter] = series(option);
    expect(scatter?.data[0]?.value).toEqual([1, 1, 2]);
    expect(scatter?.data[0]?.symbolSize).toBe(30);
    const formatter = (
      option.tooltip as { formatter: (hovered: unknown) => string }
    ).formatter;
    expect(formatter({ data: scatter?.data[0] })).toBe(
      "2 points\nHighest Number of store visits: 70 (Store b)",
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
  // The page, and so an export, waits until the first render has finished.
  const settled = () =>
    document.querySelector("[role=img]")?.getAttribute("data-custom-settled");
  const loading = () =>
    document.querySelector("[role=img]")?.hasAttribute("data-loading");
  expect(settled()).toBe("pending");
  expect(loading()).toBe(true);
  handler("finished")?.({});
  expect(settled()).toBe("passed");
  expect(loading()).toBe(false);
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

it("pulls a view that reaches past the pole back to the pole, its polar point still in view", () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = vi.fn();
      disconnect = vi.fn();
    },
  );
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(200);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(100);
  const onRoam = vi.fn();
  act(() => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(
      <MapChart
        {...base}
        view="clusters"
        points={[point("a", 10, 89, 1)]}
        label="Number of store visits by place"
        onRoam={onRoam}
      />,
    );
  });
  const handler = chart.on.mock.calls.find(
    ([event]) => event === "georoam",
  )?.[1];
  chart.convertFromPixel.mockImplementation((_finder, at) => [
    (at[0] ?? 0) / 10,
    89 - (at[1] ?? 0) / 100,
  ]);
  try {
    handler?.({});
  } finally {
    chart.convertFromPixel.mockImplementation((_finder, at) => [
      (at[0] ?? 0) / 10,
      60 - (at[1] ?? 0) / 10,
    ]);
  }
  // The box shows 10 degrees up, so its top reaches 93.5, past the pole: the
  // map pans to a centre of 85 by a roam action, 800 px down at 10 px a degree.
  // The point at 88.5 stays in view.
  expect(chart.dispatchAction).toHaveBeenCalledWith({
    type: "geoRoam",
    componentType: "geo",
    geoIndex: 0,
    dx: 0,
    dy: -800,
  });
  expect(onRoam).toHaveBeenCalled();
});
