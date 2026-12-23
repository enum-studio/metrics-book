// The arithmetic a map block draws with, apart from ECharts so it can be
// proved on its own: which points are in view, how large and what colour
// each one is, and how points that crowd one spot gather into a cluster.

import type { ValueNames } from "@metrics-book/charts";
import {
  breakdownColours,
  byValueOrder,
} from "@metrics-book/charts/page-queries";
import type { ChartTheme } from "./theme";

/** One place on the map, with the chosen metric's value. */
export type MapPoint = {
  /** Its own id, where the category is not the point's but says what stands out in it. */
  id?: string;
  key: string;
  /** The key came masked for this reader, so it names no page. */
  keyMasked?: true;
  label: string;
  latitude: number;
  longitude: number;
  category: string | null;
  /** The category as a person reads it; as it is stored when not given. */
  categoryName?: string;
  /** A number for a numeric metric, text for a text or date metric, null for no value. */
  value: number | string | null;
};

/** A category as a person reads it, from the points that hold it. */
export const shownCategory = (
  category: string,
  points: readonly MapPoint[],
): string =>
  points.find((point) => point.category === category)?.categoryName ?? category;

/** West, south, east and north edges in degrees. */
export type Bounds = {
  west: number;
  south: number;
  east: number;
  north: number;
};

/** A point's id: two points can share a key where a row splits by place or category. */
export const pointId = ({ id, key, latitude, longitude, category }: MapPoint) =>
  id ?? JSON.stringify([key, latitude, longitude, category]);

export const numeric = (value: MapPoint["value"]): value is number =>
  typeof value === "number" && Number.isFinite(value);

/**
 * The points inside the bounds; all of them before the map knows its view.
 * ECharts never wraps the view across the antimeridian, so west is never past
 * east: points either side of 180 degrees do not cluster together.
 */
export function pointsInView(
  points: readonly MapPoint[],
  bounds: Bounds | null,
): MapPoint[] {
  if (bounds === null) return [...points];
  return points.filter(
    (point) =>
      point.latitude >= bounds.south &&
      point.latitude <= bounds.north &&
      point.longitude >= bounds.west &&
      point.longitude <= bounds.east,
  );
}

/**
 * The highest points by the metric, ties by label; points without a number
 * follow in label order, so a text metric lists its points by name.
 */
export function topPoints(points: readonly MapPoint[], count: number) {
  return [...points]
    .sort((left, right) => {
      const a = numeric(left.value) ? left.value : null;
      const b = numeric(right.value) ? right.value : null;
      if (a !== null && b !== null && a !== b) return b - a;
      if (a !== null && b === null) return -1;
      if (a === null && b !== null) return 1;
      return left.label.localeCompare(right.label);
    })
    .slice(0, count);
}

/**
 * The view that holds every point with a margin around it: the map opens
 * fitted to its points, not to the world. The margin is a tenth each side, and
 * at least `least` degrees: half a degree shows the land around one point or a
 * city's worth of points.
 */
export function fitBounds(
  points: readonly MapPoint[],
  least = 0.5,
): Bounds | null {
  if (points.length === 0) return null;
  const latitudes = points.map((point) => point.latitude);
  const longitudes = points.map((point) => point.longitude);
  const south = Math.min(...latitudes);
  const north = Math.max(...latitudes);
  const west = Math.min(...longitudes);
  const east = Math.max(...longitudes);
  const pad = (span: number) => Math.max(span * 0.1, least);
  // Points reach the poles, so the box does too; clamping after padding keeps
  // south at or below north for a single point at 88.5 or 90.
  const clampLatitude = (latitude: number) =>
    Math.min(90, Math.max(-90, latitude));
  return {
    west: Math.max(-180, west - pad(east - west)),
    east: Math.min(180, east + pad(east - west)),
    south: clampLatitude(south - pad(north - south)),
    north: clampLatitude(north + pad(north - south)),
  };
}

/** The smallest and largest radius a point is drawn with, in px. */
export const RADIUS = { min: 4, max: 14 } as const;

/** The radius every point takes when the metric is no amount, such as a rate. */
export const EVEN_RADIUS = 7;

/**
 * How wide a degree of longitude is drawn beside one of latitude, so the land
 * around the points keeps its shape: narrower the nearer a pole they lie.
 */
export function aspectAt(fit: Bounds | null): number {
  if (fit === null) return 0.75;
  const middle = (((fit.north + fit.south) / 2) * Math.PI) / 180;
  return Math.max(0.2, Math.cos(middle));
}

/**
 * A point's radius: its circle's area follows the value, so a place with
 * four times the visits looks four times as large. A point without a
 * positive number keeps the smallest size.
 */
export function radiusOf(value: MapPoint["value"], largest: number): number {
  if (!numeric(value) || value <= 0 || largest <= 0) return RADIUS.min;
  return Math.max(
    RADIUS.min,
    RADIUS.max * Math.sqrt(Math.min(value, largest) / largest),
  );
}

/** The step of a sequential ramp a value falls on, low values first. */
export function rampStep(
  value: MapPoint["value"],
  range: { min: number; max: number },
  steps: number,
): number | null {
  if (!numeric(value) || steps === 0) return null;
  if (range.max <= range.min) return steps - 1;
  const at = (value - range.min) / (range.max - range.min);
  return Math.min(steps - 1, Math.max(0, Math.floor(at * steps)));
}

/** The smallest and largest number among the points, null without one. */
export function valueRange(points: readonly MapPoint[]) {
  const values = points.map((point) => point.value).filter(numeric);
  return values.length === 0
    ? null
    : { min: Math.min(...values), max: Math.max(...values) };
}

/** A gathering of points that sit close on screen. */
export type Cluster = {
  /** Where it is drawn: the mean of its points' places. */
  longitude: number;
  latitude: number;
  points: MapPoint[];
  /** Where it sits on screen, in px, as the map is zoomed now. */
  x: number;
  y: number;
  /** Its circle's radius in px. */
  radius: number;
};

/** The space in px between two cluster circles, so neither covers the other. */
export const CLUSTER_GAP = 2;

/**
 * A cluster's radius: a single point is a small dot, and a cluster's area
 * follows its count up to a circle that fits its grid cell with a gap, so a
 * count stays inside its own circle.
 */
export function clusterRadius(count: number, most: number, cell: number) {
  if (count <= 1) return 6;
  const largest = cell / 2 - 2 * CLUSTER_GAP;
  return Math.max(11, largest * Math.sqrt(count / Math.max(count, most)));
}

/**
 * Points within one grid cell of `cell` px on screen gather into one
 * cluster. `pixel` places a point on screen as the map is zoomed now, so the
 * clusters change as the reader zooms. Two clusters whose circles would
 * overlap merge, until no two overlap. With `area`, only the points on
 * screen and one cell around it are gathered. Cells keep the order points
 * first reach them, so the same view always gathers the same clusters.
 */
export function clusterPoints(
  points: readonly MapPoint[],
  pixel: (point: MapPoint) => readonly [number, number] | null,
  cell: number,
  area: { width: number; height: number } | null = null,
): Cluster[] {
  type Group = { members: MapPoint[]; x: number; y: number };
  const cells = new Map<string, Group>();
  for (const point of points) {
    const at = pixel(point);
    if (at === null || !Number.isFinite(at[0]) || !Number.isFinite(at[1]))
      continue;
    const [x, y] = at;
    if (
      area !== null &&
      (x < -cell ||
        y < -cell ||
        x > area.width + cell ||
        y > area.height + cell)
    )
      continue;
    const key = `${String(Math.floor(x / cell))}:${String(Math.floor(y / cell))}`;
    const group = cells.get(key);
    if (group === undefined) cells.set(key, { members: [point], x, y });
    else {
      const count = group.members.length;
      group.x = (group.x * count + x) / (count + 1);
      group.y = (group.y * count + y) / (count + 1);
      group.members.push(point);
    }
  }
  const groups = [...cells.values()];
  // A merge can grow the largest count, which shrinks every other circle, so
  // the passes go on until one merges nothing.
  for (let merged = true; merged;) {
    merged = false;
    const most = Math.max(1, ...groups.map((group) => group.members.length));
    const radius = (group: Group) =>
      clusterRadius(group.members.length, most, cell);
    for (let first = 0; first < groups.length; first++) {
      const one = groups[first];
      if (one === undefined) continue;
      for (let second = first + 1; second < groups.length; second++) {
        const other = groups[second];
        if (other === undefined) continue;
        const apart = Math.hypot(one.x - other.x, one.y - other.y);
        if (apart >= radius(one) + radius(other) + CLUSTER_GAP) continue;
        const [a, b] = [one.members.length, other.members.length];
        one.x = (one.x * a + other.x * b) / (a + b);
        one.y = (one.y * a + other.y * b) / (a + b);
        one.members.push(...other.members);
        groups.splice(second, 1);
        second = first;
        merged = true;
      }
    }
  }
  const most = Math.max(1, ...groups.map((group) => group.members.length));
  return groups.map(({ members, x, y }) => ({
    longitude:
      members.reduce((sum, point) => sum + point.longitude, 0) / members.length,
    latitude:
      members.reduce((sum, point) => sum + point.latitude, 0) / members.length,
    points: members,
    x,
    y,
    radius: clusterRadius(members.length, most, cell),
  }));
}

/** One cell of the heatmap's grid on screen, and how much weight heaps up there. */
export type HeatCell = {
  /** The cell's middle on screen, in px, as the map is zoomed now. */
  x: number;
  y: number;
  /** How hot the cell is, from 0 towards 1, by the weight within reach of its middle. */
  heat: number;
};

/**
 * The heatmap's grid: cells of `cell` px, each point reaching `reach` px.
 * `crowd` is the weight that heats a cell to 63% (1 - 1/e): the largest
 * place alone heats its cell to 39%, five of them on one spot to 92%, so a
 * crowd still reads hotter than a few places, where a sum capped at 1 would
 * show both alike.
 */
export const HEAT = { cell: 16, reach: 32, crowd: 2 } as const;

/** Below this heat a cell is not drawn: it would be all but transparent. */
const COLDEST = 0.01;

/**
 * A point's weight on the heatmap: its value over the scale's largest, so a
 * split map's two halves heat up alike. A point without a number weighs as
 * one, as a text metric's points do.
 */
export function heatWeight(
  value: MapPoint["value"],
  scale: { min: number; max: number } | null,
): number {
  const largest = scale !== null && scale.max > 0 ? scale.max : 1;
  const weight = numeric(value) ? Math.max(0, value) : 1;
  return Math.min(1, weight / largest);
}

/**
 * The heatmap as a grid of `HEAT.cell` px cells on screen. Each point spreads
 * its weight over the cells within `HEAT.reach` px, most at its middle and
 * none at the edge (a quartic kernel). A cell's heat is 1 - e^(-sum / crowd),
 * so it rises with every place and nears 1 without a cap. With `area`, only
 * the cells on screen are kept. Cells come coolest first, so the hottest are
 * drawn on top.
 */
export function heatCells(
  points: readonly MapPoint[],
  pixel: (point: MapPoint) => readonly [number, number] | null,
  weight: (point: MapPoint) => number,
  area: { width: number; height: number } | null = null,
): HeatCell[] {
  const { cell, reach } = HEAT;
  const heat = new Map<number, number>();
  // A cell's key packs its column and row into one number, which keeps a
  // view of thousands of points quick to grid.
  const columns = 1 << 16;
  const offset = columns / 2;
  for (const point of points) {
    const at = pixel(point);
    if (at === null || !Number.isFinite(at[0]) || !Number.isFinite(at[1]))
      continue;
    const [x, y] = at;
    if (
      area !== null &&
      (x < -reach ||
        y < -reach ||
        x > area.width + reach ||
        y > area.height + reach)
    )
      continue;
    const mass = weight(point);
    if (mass <= 0) continue;
    for (
      let column = Math.floor((x - reach) / cell);
      column <= Math.floor((x + reach) / cell);
      column++
    ) {
      for (
        let row = Math.floor((y - reach) / cell);
        row <= Math.floor((y + reach) / cell);
        row++
      ) {
        const near =
          Math.hypot((column + 0.5) * cell - x, (row + 0.5) * cell - y) / reach;
        if (near >= 1) continue;
        const key = (column + offset) * columns + row + offset;
        heat.set(key, (heat.get(key) ?? 0) + mass * (1 - near * near) ** 2);
      }
    }
  }
  const cells: HeatCell[] = [];
  for (const [key, sum] of heat) {
    const hot = 1 - Math.exp(-sum / HEAT.crowd);
    if (hot < COLDEST) continue;
    const column = Math.floor(key / columns) - offset;
    const row = (key % columns) - offset;
    const x = (column + 0.5) * cell;
    const y = (row + 0.5) * cell;
    if (
      area !== null &&
      (x < -cell ||
        y < -cell ||
        x > area.width + cell ||
        y > area.height + cell)
    )
      continue;
    cells.push({ x, y, heat: hot });
  }
  return cells.sort((left, right) => left.heat - right.heat);
}

/**
 * The basemap's grid step in degrees of longitude: world-atlas quantizes
 * Natural Earth's 1:50m countries to 100,000 steps around the globe, so no
 * border bends between two steps.
 */
export const BASEMAP_STEP = 360 / 100_000;

/**
 * The most px one degree of longitude takes: zoomed past two px for each of
 * the basemap's grid steps, the map draws no more detail, only larger
 * straight lines. A 312 px wide map of Europe stops at about zoom 40.
 */
export const MOST_PX_PER_DEGREE = 2 / BASEMAP_STEP;

/** The latitudes the basemap covers, north to south, in degrees. */
export const WORLD_LATITUDE = 170;

/**
 * How far the reader may zoom from the fitted view: in until the basemap has
 * no more detail, and out until the whole world fits the box, so the reader
 * can always see all of it, with room beside it on the longer side. `perDegree` is the px a degree of
 * longitude takes at zoom 1, and `width` the map's width. With `latitude`,
 * the px a degree of latitude takes at zoom 1 and the map's height, the
 * zoom-out also stops where the world's 170 degrees of latitude fit the
 * height.
 */
export function zoomLimit(
  perDegree: number,
  width: number,
  latitude?: { perDegree: number; height: number },
): { min: number; max: number } | null {
  if (!(perDegree > 0) || !(width > 0) || !Number.isFinite(perDegree))
    return null;
  const across = width / (360 * perDegree);
  const down =
    latitude !== undefined &&
    latitude.perDegree > 0 &&
    latitude.height > 0 &&
    Number.isFinite(latitude.perDegree)
      ? latitude.height / (WORLD_LATITUDE * latitude.perDegree)
      : Infinity;
  return {
    min: Math.min(1, across, down),
    max: Math.max(1, MOST_PX_PER_DEGREE / perDegree),
  };
}

/** The world's edges in degrees, which no view of the map may reach past. */
const WORLD = { west: -180, east: 180, south: -90, north: 90 } as const;

/**
 * The centre that keeps a view inside the world. `span` is the degrees the
 * view shows, across and up: each of its edges stays within `WORLD`, so the
 * reader never sees blank space beyond a pole or the date line. An axis the
 * view covers whole centres on the world's middle. ECharts' geo is linear in
 * degrees on both axes, so the span is the box's px over the px a degree takes.
 * A span of NaN (or 0, or Infinity) means unknown: that axis is left alone.
 */
export function clampCenter(
  center: readonly [number, number],
  span: { longitude: number; latitude: number },
): [number, number] {
  const axis = (at: number, shown: number, low: number, high: number) => {
    if (!(shown > 0) || !Number.isFinite(shown)) return at;
    // A hair of slack, so a view at the zoom floor counts as the whole world.
    if (shown >= high - low - 1e-9) return (low + high) / 2;
    return Math.min(high - shown / 2, Math.max(low + shown / 2, at));
  };
  return [
    axis(center[0], span.longitude, WORLD.west, WORLD.east),
    axis(center[1], span.latitude, WORLD.south, WORLD.north),
  ];
}

/** What metric_values.yml says of a category's values: their order and which are states. */
export type CategoryValues = Pick<ValueNames[string], "order" | "tones">;

/** The categories of the points, the project's `value_order` first and the rest in name order, "" for a point with none. */
export function categoryNames(
  points: readonly MapPoint[],
  { order }: CategoryValues = {},
): string[] {
  return [...new Set(points.map((point) => point.category ?? ""))].sort(
    byValueOrder(order, (left, right) => left.localeCompare(right)),
  );
}

/**
 * Each category's colour. A state has its tone's, whatever its place. A value
 * the project orders has the colour of its place there, the same as in a tile;
 * without an order, colours go by name, so a category keeps its colour as the
 * view changes. Past eight, the quiet comparison colour.
 */
export function categoryColours(
  names: readonly string[],
  {
    categorical,
    tones,
    roles,
  }: Pick<ChartTheme, "categorical" | "tones"> & {
    roles: { previous: string };
  },
  values: CategoryValues = {},
): Map<string, string> {
  const places = values.order?.length
    ? breakdownColours(names, values.order)
    : new Map(names.map((name, index) => [name, index]));
  return new Map(
    names.map((name) => {
      const tone =
        values.tones && Object.hasOwn(values.tones, name)
          ? values.tones[name]
          : undefined;
      return [
        name,
        tone === undefined
          ? (categorical[places.get(name) ?? -1] ?? roles.previous)
          : tones[tone],
      ];
    }),
  );
}
