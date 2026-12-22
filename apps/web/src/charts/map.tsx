import { color } from "echarts/core";
import { useEffect, useRef } from "react";
import { useShownTheme } from "../shell/theme";
import { cityColours, readCityRoles } from "./city/colours";
import { BASEMAP, echarts, type GeoOption } from "./geo";
import {
  categoryColours,
  type CategoryValues,
  clusterPoints,
  HEAT,
  heatCells,
  heatWeight,
  aspectAt,
  EVEN_RADIUS,
  numeric,
  radiusOf,
  rampStep,
  clampCenter,
  zoomLimit,
  type Bounds,
  type Cluster,
  type HeatCell,
  shownCategory,
  topPoints,
  type MapPoint,
  valueRange,
} from "./map-layout";
import { useChartTheme, type ChartTheme } from "./theme";

export type MapChartView = "points" | "heatmap" | "clusters";

/** Where the reader has zoomed and panned: the place at the map's middle, in degrees, and the zoom from the fitted view. */
export type MapRoam = { center: readonly [number, number]; zoom: number };

export type MapChartProps = {
  points: readonly MapPoint[];
  view: MapChartView;
  /** Colour each point by the metric on the sequential ramp, or by its category. */
  colour: "value" | "category";
  /** The metric is an amount, so a point's area follows it; a rate's points are all one size. */
  sized: boolean;
  /** The values the size and colour scale over, shared by a split map's two halves. */
  scale: { min: number; max: number } | null;
  /** Where the map opens: around its points. */
  fit: Bounds | null;
  /** Every category either half of a split map holds, so a category keeps its colour across halves. */
  categories: readonly string[];
  /** The project's order and tones of the category's values. */
  values?: CategoryValues | undefined;
  /** What the map shows, for a screen reader; the list beside it holds the points. */
  label: string;
  metric: string;
  format: (value: MapPoint["value"]) => string;
  /** The view's edges when the map draws and after each zoom or pan, so the list can follow; null when they cannot be read. */
  onBounds?: (bounds: Bounds | null) => void;
  /** A point the reader clicked, when points link somewhere. */
  onSelect?: (point: MapPoint) => void;
  /** Where the map is zoomed and panned; null opens on the fit. A new view, and a split map's other half, keep it. */
  roam?: MapRoam | null;
  /** The reader zoomed or panned this map. */
  onRoam?: (roam: MapRoam) => void;
  /**
   * A second set of places drawn as heat under the points, each weighted by
   * its value against the heaviest; none, or an empty list, draws no heat.
   */
  heat?: readonly MapPoint[] | undefined;
};

/**
 * The heat layer's steps, from the first warmth to the busiest land: the
 * street map's own, so heat reads alike on either basemap and apart from the
 * sequential ramp the points take.
 */
export const heatRamp = (dark: boolean): readonly string[] =>
  cityColours(readCityRoles(dark)).heat;

/** A cluster gathers the points within this many px of each other. */
const CLUSTER_CELL = 48;

/** The sequential ramp from the palette, seq-1 to seq-7; the current series' colour without one. */
function sequentialRamp(theme: ChartTheme): string[] {
  const style = getComputedStyle(document.documentElement);
  const ramp = Array.from({ length: 7 }, (_, index) =>
    style.getPropertyValue(`--mb-seq-${String(index + 1)}`).trim(),
  ).filter(Boolean);
  return ramp.length === 0 ? [theme.roles.current] : ramp;
}

/** Warehouse text for a rich-text tooltip, where braces would open a style. */
const plain = (text: string) => text.replace(/[{}]/gu, "");

/** The longest a tooltip line runs before it wraps, in characters. */
const TOOLTIP_LINE = 48;

/**
 * A rich-text tooltip does not wrap, so a long line breaks at its spaces here
 * (a word longer than the line stays whole) and the box stays inside the map.
 */
const wrapped = (text: string) =>
  text
    .split("\n")
    .flatMap((line) => {
      const rows: string[] = [];
      for (const word of line.split(" ")) {
        const last = rows.at(-1);
        if (last !== undefined && last.length + 1 + word.length <= TOOLTIP_LINE)
          rows[rows.length - 1] = `${last} ${word}`;
        else rows.push(word);
      }
      return rows;
    })
    .join("\n");

const tooltipText = (
  point: MapPoint,
  metric: string,
  format: MapChartProps["format"],
) =>
  [
    plain(point.label),
    plain(`${metric}: ${format(point.value)}`),
    ...(point.category === null
      ? []
      : [plain(point.categoryName ?? point.category)]),
  ].join("\n");

const clusterText = (
  cluster: Cluster,
  metric: string,
  format: MapChartProps["format"],
) => {
  if (cluster.points.length === 1 && cluster.points[0] !== undefined)
    return tooltipText(cluster.points[0], metric, format);
  // A metric need not add up across places, so a cluster names its highest
  // point rather than a total.
  const highest = cluster.points
    .filter((point) => numeric(point.value))
    .sort((left, right) => Number(right.value) - Number(left.value))[0];
  return [
    `${cluster.points.length.toLocaleString()} points`,
    ...(highest === undefined
      ? []
      : [
          plain(
            `Highest ${metric}: ${format(highest.value)} (${highest.label})`,
          ),
        ]),
  ].join("\n");
};

/** A heat cell with its middle's place on the map, in degrees. */
export type PlacedHeatCell = HeatCell & { at: readonly [number, number] };

/**
 * What a view lays out on screen as the map is zoomed now: the clusters, or
 * the heatmap's cells.
 */
export type ScreenLayout = {
  clusters: readonly Cluster[];
  heat: readonly PlacedHeatCell[];
  /** The heat layer's cells, drawn under the points. */
  under?: readonly PlacedHeatCell[];
};

/** Nothing laid out yet, before the map knows its size. */
export const NO_LAYOUT: ScreenLayout = { clusters: [], heat: [] };

/**
 * A heat cell's fill: its colour, even across the middle so a row of cells
 * draws no dots, fading to none at its edge so neighbouring cells blend. A
 * gradient is drawn as SVG, not as an image, so the app's content policy
 * lets it show.
 */
const glow = (colour: string) => ({
  type: "radial" as const,
  x: 0.5,
  y: 0.5,
  r: 0.5,
  colorStops: [
    { offset: 0, color: colour },
    { offset: 0.4, color: colour },
    { offset: 1, color: color.modifyAlpha(colour, 0) },
  ],
});

/** How the geo component opens: where the reader left it, and how far it may zoom. */
export type MapPlace = {
  roam: MapRoam | null;
  limit: { min: number; max: number } | null;
};

/**
 * The basemap's water, land and borders, from the palette's chart roles. The
 * map area is the surface; land takes the axis line's tone, and a border is a
 * hairline of the water's, so the countries part without a line that competes
 * with the points. In the five core palettes land is at least 1.3:1 from the
 * water in both themes; a test holds them to it. A project's own palette is
 * not checked for this.
 */
export function basemapColours(theme: ChartTheme) {
  const { roles } = theme;
  return {
    water: roles.surface,
    land: roles["chart-axis"],
    border: roles.surface,
  };
}

/** How many points carry their name on the map. */
const NAMED = 10;

/** The option for one view of the points, on the basemap fitted to `fit`. */
export function mapOption(
  props: Pick<
    MapChartProps,
    | "points"
    | "view"
    | "colour"
    | "sized"
    | "scale"
    | "fit"
    | "categories"
    | "values"
    | "metric"
    | "format"
  >,
  theme: ChartTheme,
  ramp: readonly string[],
  layout: ScreenLayout,
  place: MapPlace = { roam: null, limit: null },
  /** The heat layer's colours, from heatRamp; its cells are `layout.under`. */
  heatColours: readonly string[] = [],
): GeoOption {
  const option = viewOption(props, theme, ramp, layout, place);
  if (heatColours.length === 0) return option;
  // The heat's series stands first even before its cells are laid out, so a
  // regroup's series meet the same series by their place in the list.
  const series = Array.isArray(option.series) ? option.series : [];
  return {
    ...option,
    series: [
      heatSeries(layout.under ?? [], heatColours, theme.roles.current),
      ...series,
    ],
  };
}

/**
 * The heat layer as soft circles on a grid laid out on screen, as the
 * heatmap view draws them: silent, so every hover and click reaches the
 * points above it. Drawn first, it lies under them.
 */
function heatSeries(
  cells: readonly PlacedHeatCell[],
  colours: readonly string[],
  otherwise: string,
) {
  return {
    type: "scatter" as const,
    coordinateSystem: "geo" as const,
    silent: true,
    tooltip: { show: false },
    symbolSize: 2.5 * HEAT.cell,
    data: cells.map((cell) => {
      const step = rampStep(cell.heat, { min: 0, max: 1 }, colours.length);
      return {
        value: [...cell.at],
        itemStyle: {
          color: glow(step === null ? otherwise : (colours[step] ?? otherwise)),
          // The basemap shows through even the hottest cell.
          opacity: 0.25 + 0.45 * cell.heat,
        },
      };
    }),
  };
}

function viewOption(
  props: Parameters<typeof mapOption>[0],
  theme: ChartTheme,
  ramp: readonly string[],
  layout: ScreenLayout,
  place: MapPlace,
): GeoOption {
  const { points, view, colour, sized, scale, fit, categories, values } = props;
  const { metric, format } = props;
  const { roles } = theme;
  const largest = scale?.max ?? 0;
  const rampColour = (value: MapPoint["value"]) => {
    // The faintest steps are the land's own colour, so no point takes them.
    const shades = ramp.length > 5 ? ramp.slice(2) : ramp;
    const step = scale === null ? null : rampStep(value, scale, shades.length);
    return step === null ? roles.current : (shades[step] ?? roles.current);
  };
  const basemap = basemapColours(theme);
  const geo: GeoOption["geo"] = {
    map: BASEMAP,
    aspectScale: aspectAt(fit),
    roam: true,
    // The whole map area zooms and pans, not only the box around the points.
    roamTrigger: "global",
    ...(fit === null
      ? {}
      : {
          boundingCoords: [
            [fit.west, fit.north],
            [fit.east, fit.south],
          ],
        }),
    ...(place.roam === null
      ? {}
      : { center: [...place.roam.center], zoom: place.roam.zoom }),
    ...(place.limit === null ? {} : { scaleLimit: place.limit }),
    itemStyle: {
      areaColor: basemap.land,
      borderColor: basemap.border,
      borderWidth: 0.5,
    },
    emphasis: { disabled: true },
    select: { disabled: true },
    // The countries stay silent. A series on this geo takes the geo's
    // tooltip, so each series turns its own back on.
    tooltip: { show: false },
  };
  const tipped = { tooltip: { show: true } };
  // The highest points carry their name, as far as the names have room.
  const named = new Set(topPoints(points, NAMED));
  const spaced = { labelLayout: { hideOverlap: true } };
  const pointData = (list: readonly MapPoint[]) =>
    list.map((point) => ({
      name: point.label,
      value: [point.longitude, point.latitude],
      point,
      symbolSize: 2 * (sized ? radiusOf(point.value, largest) : EVEN_RADIUS),
      label: {
        show: named.has(point),
        formatter: "{b}",
        position: "right" as const,
        distance: 4,
        color: roles.ink,
        fontSize: 12,
        textBorderColor: roles.surface,
        textBorderWidth: 3,
      },
      itemStyle: {
        color: rampColour(point.value),
        borderColor: roles.surface,
        borderWidth: 1,
        opacity: 0.85,
      },
    }));
  const tooltip = {
    trigger: "item" as const,
    // Warehouse text goes into the tooltip, so it is never HTML.
    renderMode: "richText" as const,
    // A point at the map's edge keeps its tooltip inside the chart's box.
    confine: true,
    formatter: (hovered: unknown) => {
      const data = (
        hovered as { data?: { point?: MapPoint; cluster?: Cluster } }
      ).data;
      if (data?.cluster !== undefined)
        return wrapped(clusterText(data.cluster, metric, format));
      return data?.point === undefined
        ? ""
        : wrapped(tooltipText(data.point, metric, format));
    },
  };
  if (view === "heatmap") {
    return {
      geo,
      tooltip,
      series: [
        {
          // The density as soft circles on a grid laid out on screen, again
          // on each zoom and pan. Their heat is on the scale both halves of a
          // split map share. ECharts' own heatmap draws on a canvas, which
          // the SVG renderer embeds as a data: image the content policy
          // refuses.
          type: "scatter",
          coordinateSystem: "geo",
          silent: true,
          tooltip: { show: false },
          symbolSize: 2.5 * HEAT.cell,
          data: layout.heat.map((cell) => {
            const step = rampStep(cell.heat, { min: 0, max: 1 }, ramp.length);
            const fill =
              step === null ? roles.current : (ramp[step] ?? roles.current);
            return {
              value: [...cell.at],
              itemStyle: {
                color: glow(fill),
                // The basemap shows through even the hottest cell.
                opacity: 0.3 + 0.5 * cell.heat,
              },
            };
          }),
        },
        {
          // The density has nothing to hover, so each place has an unseen
          // circle that carries its tooltip and its link.
          type: "scatter",
          coordinateSystem: "geo",
          ...tipped,
          symbolSize: 12,
          itemStyle: { opacity: 0 },
          emphasis: { disabled: true },
          data: points.map((point) => ({
            name: point.label,
            value: [point.longitude, point.latitude],
            point,
          })),
        },
      ],
    };
  }
  if (view === "clusters") {
    return {
      geo,
      tooltip,
      series: [
        {
          type: "scatter",
          coordinateSystem: "geo",
          ...tipped,
          data: layout.clusters.map((cluster) => ({
            value: [cluster.longitude, cluster.latitude, cluster.points.length],
            cluster,
            ...(cluster.points.length === 1 && cluster.points[0] !== undefined
              ? { point: cluster.points[0] }
              : {}),
            symbolSize: 2 * cluster.radius,
            label: {
              show: cluster.points.length > 1,
              formatter: cluster.points.length.toLocaleString(),
              color: roles.surface,
              fontSize: 11,
            },
            itemStyle: {
              color: roles.current,
              borderColor: roles.surface,
              borderWidth: 1,
              opacity: 0.85,
            },
          })),
        },
      ],
    };
  }
  if (colour === "category") {
    const colours = categoryColours(categories, theme, values);
    // The legend is drawn under the map, so it hides no point.
    return {
      geo,
      tooltip,
      series: [...colours]
        .filter(([name]) =>
          points.some((point) => (point.category ?? "") === name),
        )
        .map(([name, fill]) => ({
          type: "scatter" as const,
          coordinateSystem: "geo" as const,
          ...tipped,
          ...spaced,
          name: name === "" ? "No category" : name,
          itemStyle: { color: fill },
          data: pointData(
            points.filter((point) => (point.category ?? "") === name),
          ).map((entry) => ({
            ...entry,
            itemStyle: { ...entry.itemStyle, color: fill },
          })),
        })),
    };
  }
  return {
    geo,
    tooltip,
    series: [
      {
        type: "scatter",
        coordinateSystem: "geo",
        ...tipped,
        ...spaced,
        data: pointData(points),
      },
    ],
  };
}

type Chart = ReturnType<typeof echarts.init>;

/** A place as two finite numbers, or null when the map cannot place it. */
function pair(at: unknown): readonly [number, number] | null {
  return Array.isArray(at) &&
    typeof at[0] === "number" &&
    typeof at[1] === "number" &&
    Number.isFinite(at[0]) &&
    Number.isFinite(at[1])
    ? [at[0], at[1]]
    : null;
}

/** The categories the points hold, each with its colour, under the map. */
function Legend({
  points,
  categories,
  values,
  theme,
}: {
  points: readonly MapPoint[];
  categories: readonly string[];
  /** The project's order and tones of the category's values. */
  values?: CategoryValues | undefined;
  theme: ChartTheme;
}) {
  const colours = [...categoryColours(categories, theme, values)].filter(
    ([name]) => points.some((point) => (point.category ?? "") === name),
  );
  return (
    <ul
      aria-label="Colours"
      data-map-legend
      className="flex min-w-0 flex-wrap gap-x-4 gap-y-1 text-meta text-ink-secondary"
    >
      {colours.map(([name, fill]) => (
        <li key={name} className="flex min-w-0 items-center gap-1.5">
          <span
            aria-hidden
            className="size-2.5 shrink-0 rounded-full"
            style={{ background: fill }}
          />
          <span className="truncate">
            {name === "" ? "No category" : shownCategory(name, points)}
          </span>
        </li>
      ))}
    </ul>
  );
}

/**
 * Points on a world basemap drawn from Natural Earth, which the reader zooms
 * and pans. It opens fitted to `fit`, or where `roam` says. The basemap has
 * no street-level detail, so zoom stops where it has no more.
 */
export default function MapChart(props: MapChartProps) {
  const target = useRef<HTMLDivElement>(null);
  const theme = useChartTheme();
  const { points, view, colour, sized: amount, scale, fit, categories } = props;
  const { values } = props;
  const { label, metric, format } = props;
  const { onBounds, onSelect, onRoam, roam = null, heat } = props;
  const dark = useShownTheme() === "dark";
  const callbacks = useRef({ onBounds, onSelect, onRoam });
  callbacks.current = { onBounds, onSelect, onRoam };
  // Where the map opens when it draws again, as on a new view.
  const opening = useRef(roam);
  opening.current = roam;
  const follow = useRef<((roam: MapRoam) => void) | null>(null);
  useEffect(() => {
    const element = target.current;
    if (!element) return;
    // The page settles, so an export prints, only once this drawing has
    // finished its render and animation (pages/settled.ts). Until then it is
    // loading, which an export checks before it prints.
    element.setAttribute("data-custom-settled", "pending");
    element.setAttribute("data-loading", "");
    const ramp = sequentialRamp(theme);
    const heated = heat !== undefined && heat.length > 0;
    const heatColours = heated ? heatRamp(dark) : [];
    // The heaviest place heats its spot most; one without a number adds none.
    const heatScale = heated ? valueRange(heat) : null;
    let chart: Chart | null = null;
    // The px a degree of longitude takes at zoom 1, read once laid out.
    let perDegree = 0;
    // Counts georoam events, to tell whether the clamp's own roam reached the handler.
    let roams = 0;
    const toPixel = (longitude: number, latitude: number) =>
      pair(chart?.convertToPixel({ geoIndex: 0 }, [longitude, latitude]));
    const pixel = (point: MapPoint) => toPixel(point.longitude, point.latitude);
    const degreeWidth = () => {
      const west = toPixel(0, 0);
      const east = toPixel(1, 0);
      return west === null || east === null ? 0 : Math.abs(east[0] - west[0]);
    };
    // The px a degree of latitude takes, against one of longitude. The two
    // do not change as the reader zooms.
    const latitudeRatio = () => {
      const south = toPixel(0, 0);
      const north = toPixel(0, 1);
      const across = degreeWidth();
      return south === null || north === null || across === 0
        ? 0
        : Math.abs(north[1] - south[1]) / across;
    };
    const option = (layout: ScreenLayout, place?: MapPlace) =>
      mapOption(
        {
          points,
          view,
          colour,
          sized: amount,
          scale,
          fit,
          categories,
          values,
          metric,
          format,
        },
        theme,
        ramp,
        layout,
        place,
        heatColours,
      );
    const toPlace = (x: number, y: number) =>
      pair(chart?.convertFromPixel({ geoIndex: 0 }, [x, y]));
    /** The heat cells on screen, each with its middle's place on the map. */
    const placedHeat = (area: { width: number; height: number }) =>
      heatCells(points, pixel, (point) => heatWeight(point.value, scale), area)
        .map((cell) => ({ ...cell, at: toPlace(cell.x, cell.y) }))
        .filter((cell): cell is PlacedHeatCell => cell.at !== null);
    const bounds = (): Bounds | null => {
      if (chart === null) return null;
      const topLeft = toPlace(0, 0);
      const bottomRight = toPlace(chart.getWidth(), chart.getHeight());
      if (topLeft === null || bottomRight === null) return null;
      const [west, north] = topLeft;
      const [east, south] = bottomRight;
      return { west, east, north, south };
    };
    /** Where the map is now: the place at its middle and the zoom from the fit. */
    const here = (): MapRoam | null => {
      if (chart === null) return null;
      // A map that drew before it could measure a degree measures on its
      // first roam, or a split map's other half could never follow it.
      if (perDegree === 0) {
        const geo = (
          chart.getOption().geo as { zoom?: number }[] | undefined
        )?.[0];
        perDegree = degreeWidth() / (geo?.zoom ?? 1);
        if (perDegree > 0) limit();
      }
      if (perDegree === 0) return null;
      const center = toPlace(chart.getWidth() / 2, chart.getHeight() / 2);
      return center === null
        ? null
        : { center, zoom: degreeWidth() / perDegree };
    };
    /** The heat layer's cells on screen, each with its middle's place. */
    const placedUnder = (area: { width: number; height: number }) =>
      heated
        ? heatCells(
            heat,
            pixel,
            (point) =>
              numeric(point.value) ? heatWeight(point.value, heatScale) : 0,
            area,
          )
            .map((cell) => ({ ...cell, at: toPlace(cell.x, cell.y) }))
            .filter((cell): cell is PlacedHeatCell => cell.at !== null)
        : [];
    // Only the series change: the geo component carries the fit and the
    // reader's zoom, and setting it again would snap them back.
    const regroup = () => {
      if (chart === null || (view === "points" && !heated)) return;
      const area = { width: chart.getWidth(), height: chart.getHeight() };
      const layout: ScreenLayout = {
        ...(view === "clusters"
          ? {
              ...NO_LAYOUT,
              clusters: clusterPoints(points, pixel, CLUSTER_CELL, area),
            }
          : view === "heatmap"
            ? { ...NO_LAYOUT, heat: placedHeat(area) }
            : NO_LAYOUT),
        under: placedUnder(area),
      };
      chart.setOption({ series: option(layout).series });
    };
    const limit = () => {
      if (chart === null) return;
      const scaleLimit = zoomLimit(perDegree, chart.getWidth(), {
        perDegree: perDegree * latitudeRatio(),
        height: chart.getHeight(),
      });
      if (scaleLimit !== null) chart.setOption({ geo: { scaleLimit } });
    };
    /**
     * Keeps the view's edges inside the world, whatever moved it: the centre
     * moves until no edge is past a pole or the date line, and a view wider
     * than the world sits on its middle. It pans by a roam action, not by
     * setOption: inside a georoam handler ECharts writes its own centre back
     * after, so a set centre would be lost on the next roam. The action's
     * georoam finds the view settled, so this does not loop. Returns where
     * the map is after, and whether it dispatched: that nested georoam has
     * already told the reader and regrouped, so the caller must not again.
     */
    const settle = (): { roam: MapRoam | null; dispatched: boolean } => {
      const now = here();
      if (chart === null || now === null)
        return { roam: now, dispatched: false };
      const across = degreeWidth();
      const down = across * latitudeRatio();
      const center = clampCenter(now.center, {
        longitude: chart.getWidth() / across,
        latitude: down > 0 ? chart.getHeight() / down : Number.NaN,
      });
      if (
        Math.abs(center[0] - now.center[0]) < 1e-9 &&
        Math.abs(center[1] - now.center[1]) < 1e-9
      )
        return { roam: now, dispatched: false };
      // Pan by the px that bring the clamped centre to the box's middle.
      const target = toPixel(center[0], center[1]);
      if (target === null) return { roam: now, dispatched: false };
      chart.dispatchAction({
        type: "geoRoam",
        componentType: "geo",
        geoIndex: 0,
        dx: chart.getWidth() / 2 - target[0],
        dy: chart.getHeight() / 2 - target[1],
      });
      return { roam: here(), dispatched: true };
    };
    const moved = () => {
      regroup();
      callbacks.current.onBounds?.(bounds());
    };
    const draw = () => {
      const drawn = echarts.init(element, theme.echarts, { renderer: "svg" });
      chart = drawn;
      drawn.on("finished", () => {
        element.setAttribute("data-custom-settled", "passed");
        element.removeAttribute("data-loading");
      });
      const place = { roam: opening.current, limit: null };
      drawn.setOption(option(NO_LAYOUT, place), { notMerge: true });
      perDegree = degreeWidth() / (place.roam?.zoom ?? 1);
      limit();
      settle();
      // Clusters and heat gather in screen space, so they need the map laid out first.
      moved();
      drawn.on("georoam", () => {
        roams += 1;
        const seen = roams;
        const { roam: now, dispatched } = settle();
        // The clamp's own georoam, run inside the dispatch, has already
        // reported and regrouped.
        if (dispatched && roams !== seen) return;
        if (now !== null) callbacks.current.onRoam?.(now);
        moved();
      });
      drawn.on("click", (clicked: unknown) => {
        const data = (clicked as { data?: { point?: MapPoint } }).data;
        if (data?.point !== undefined) callbacks.current.onSelect?.(data.point);
      });
    };
    // A box without a width or height has no layout, before the page lays
    // it out or while it reflows. ECharts' geo cannot invert a view of no
    // size and throws, so the map draws and resizes only with a size.
    const sized = () => element.clientWidth > 0 && element.clientHeight > 0;
    if (sized()) draw();
    follow.current = (next) => {
      const now = here();
      if (chart === null || now === null) return;
      const same =
        Math.abs(now.zoom - next.zoom) <= 1e-6 * next.zoom &&
        Math.abs(now.center[0] - next.center[0]) <= 1e-6 &&
        Math.abs(now.center[1] - next.center[1]) <= 1e-6;
      if (same) return;
      chart.setOption({ geo: { center: [...next.center], zoom: next.zoom } });
      moved();
    };
    const observer = new ResizeObserver(() => {
      if (!sized()) return;
      if (chart === null) {
        draw();
        return;
      }
      // The fit fills the new size, so a degree's width at zoom 1 changes
      // while the reader's zoom stays.
      const zoom = here()?.zoom ?? 1;
      chart.resize();
      perDegree = degreeWidth() / zoom;
      limit();
      settle();
      moved();
    });
    observer.observe(element);
    return () => {
      follow.current = null;
      observer.disconnect();
      chart?.dispose();
    };
  }, [
    points,
    view,
    colour,
    amount,
    scale,
    fit,
    categories,
    values,
    metric,
    format,
    theme,
    heat,
    dark,
  ]);
  // The other half of a split map, or the block, moved the map: follow it.
  useEffect(() => {
    if (roam !== null) follow.current?.(roam);
  }, [roam]);
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div
        ref={target}
        role="img"
        aria-label={label}
        data-map-chart={view}
        data-custom-settled="pending"
        data-loading=""
        className="h-80 w-full min-w-0 overflow-hidden rounded-card border border-border bg-surface sm:h-96"
      />
      {colour === "category" && view === "points" && (
        <Legend
          points={points}
          categories={categories}
          values={values}
          theme={theme}
        />
      )}
    </div>
  );
}
