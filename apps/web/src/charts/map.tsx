import { useEffect, useRef } from "react";
import { BASEMAP, echarts, type GeoOption } from "./geo";
import {
  clusterPoints,
  numeric,
  radiusOf,
  rampStep,
  type Bounds,
  type Cluster,
  type MapPoint,
} from "./map-layout";
import { useChartTheme, type ChartTheme } from "./theme";

export type MapChartView = "points" | "heatmap" | "clusters";

export type MapChartProps = {
  points: readonly MapPoint[];
  view: MapChartView;
  /** Colour each point by the metric on the sequential ramp, or by its category. */
  colour: "value" | "category";
  /** The values the size and colour scale over, shared by a split map's two halves. */
  scale: { min: number; max: number } | null;
  /** Where the map opens: around its points. */
  fit: Bounds | null;
  /** Every category either half of a split map holds, so a category keeps its colour across halves. */
  categories: readonly string[];
  /** What the map shows, for a screen reader; the list beside it holds the points. */
  label: string;
  metric: string;
  format: (value: MapPoint["value"]) => string;
  /** The view's edges when the map draws and after each zoom or pan, so the list can follow; null when they cannot be read. */
  onBounds?: (bounds: Bounds | null) => void;
  /** A point the reader clicked, when points link somewhere. */
  onSelect?: (point: MapPoint) => void;
};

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

/** Each category's colour in name order, so a category keeps its colour as the view changes; past eight, the quiet comparison colour. */
export function categoryColours(
  names: readonly string[],
  categorical: readonly string[],
  other: string,
): Map<string, string> {
  return new Map(
    names.map((name, index) => [name, categorical[index] ?? other]),
  );
}

/** Warehouse text for a rich-text tooltip, where braces would open a style. */
const plain = (text: string) => text.replace(/[{}]/gu, "");

const tooltipText = (
  point: MapPoint,
  metric: string,
  format: MapChartProps["format"],
) =>
  [
    plain(point.label),
    plain(`${metric}: ${format(point.value)}`),
    ...(point.category === null ? [] : [plain(point.category)]),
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
    `${String(cluster.points.length)} points`,
    ...(highest === undefined
      ? []
      : [
          plain(
            `Highest ${metric}: ${format(highest.value)} (${highest.label})`,
          ),
        ]),
  ].join("\n");
};

/** The option for one view of the points, on the basemap fitted to `fit`. */
export function mapOption(
  props: Pick<
    MapChartProps,
    | "points"
    | "view"
    | "colour"
    | "scale"
    | "fit"
    | "categories"
    | "metric"
    | "format"
  >,
  theme: ChartTheme,
  ramp: readonly string[],
  clusters: readonly Cluster[],
): GeoOption {
  const { points, view, colour, scale, fit, categories, metric, format } =
    props;
  const { roles } = theme;
  const largest = scale?.max ?? 0;
  const rampColour = (value: MapPoint["value"]) => {
    const step = scale === null ? null : rampStep(value, scale, ramp.length);
    return step === null ? roles.current : (ramp[step] ?? roles.current);
  };
  const geo: GeoOption["geo"] = {
    map: BASEMAP,
    roam: true,
    ...(fit === null
      ? {}
      : {
          boundingCoords: [
            [fit.west, fit.north],
            [fit.east, fit.south],
          ],
        }),
    itemStyle: {
      areaColor: roles["surface-raised"],
      borderColor: roles["chart-grid"],
      borderWidth: 0.5,
    },
    emphasis: { disabled: true },
    select: { disabled: true },
    tooltip: { show: false },
  };
  const pointData = (list: readonly MapPoint[]) =>
    list.map((point) => ({
      name: point.label,
      value: [point.longitude, point.latitude],
      point,
      symbolSize: 2 * radiusOf(point.value, largest),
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
    formatter: (hovered: unknown) => {
      const data = (
        hovered as { data?: { point?: MapPoint; cluster?: Cluster } }
      ).data;
      if (data?.cluster !== undefined)
        return clusterText(data.cluster, metric, format);
      return data?.point === undefined
        ? ""
        : tooltipText(data.point, metric, format);
    },
  };
  if (view === "heatmap") {
    const weights = points.map((point) =>
      numeric(point.value) ? point.value : 1,
    );
    return {
      geo,
      tooltip: { show: false },
      visualMap: {
        show: false,
        min: 0,
        max: Math.max(1, ...weights),
        inRange: { color: [...ramp] },
        seriesIndex: 0,
      },
      series: [
        {
          type: "heatmap",
          coordinateSystem: "geo",
          pointSize: 12,
          blurSize: 18,
          data: points.map((point, index) => [
            point.longitude,
            point.latitude,
            weights[index] ?? 1,
          ]),
        },
      ],
    };
  }
  if (view === "clusters") {
    const most = Math.max(1, ...clusters.map((each) => each.points.length));
    return {
      geo,
      tooltip,
      series: [
        {
          type: "scatter",
          coordinateSystem: "geo",
          data: clusters.map((cluster) => ({
            value: [cluster.longitude, cluster.latitude, cluster.points.length],
            cluster,
            ...(cluster.points.length === 1 && cluster.points[0] !== undefined
              ? { point: cluster.points[0] }
              : {}),
            symbolSize:
              2 * Math.max(8, 24 * Math.sqrt(cluster.points.length / most)),
            label: {
              show: cluster.points.length > 1,
              formatter: String(cluster.points.length),
              color: roles.surface,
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
    const colours = categoryColours(
      categories,
      theme.categorical,
      roles.previous,
    );
    return {
      geo,
      tooltip,
      legend: { bottom: 0, type: "scroll" },
      series: [...colours]
        .filter(([name]) =>
          points.some((point) => (point.category ?? "") === name),
        )
        .map(([name, fill]) => ({
          type: "scatter" as const,
          coordinateSystem: "geo" as const,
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
        data: pointData(points),
      },
    ],
  };
}

/**
 * Points on a world basemap drawn from Natural Earth, which the reader zooms
 * and pans. It opens fitted to `fit`; there is no street-level detail.
 */
export default function MapChart(props: MapChartProps) {
  const target = useRef<HTMLDivElement>(null);
  const theme = useChartTheme();
  const { points, view, colour, scale, fit, categories } = props;
  const { label, metric, format } = props;
  const { onBounds, onSelect } = props;
  const callbacks = useRef({ onBounds, onSelect });
  callbacks.current = { onBounds, onSelect };
  useEffect(() => {
    const element = target.current;
    if (!element) return;
    const chart = echarts.init(element, theme.echarts, { renderer: "svg" });
    const ramp = sequentialRamp(theme);
    const pixel = (point: MapPoint) => {
      const at: unknown = chart.convertToPixel({ geoIndex: 0 }, [
        point.longitude,
        point.latitude,
      ]);
      return Array.isArray(at) &&
        typeof at[0] === "number" &&
        typeof at[1] === "number"
        ? ([at[0], at[1]] as const)
        : null;
    };
    const option = (clusters: readonly Cluster[]) =>
      mapOption(
        { points, view, colour, scale, fit, categories, metric, format },
        theme,
        ramp,
        clusters,
      );
    // Clusters gather in screen space, so they need the map laid out first.
    chart.setOption(option([]), { notMerge: true });
    if (view === "clusters")
      chart.setOption(option(clusterPoints(points, pixel, CLUSTER_CELL)), {
        notMerge: true,
      });
    const bounds = (): Bounds | null => {
      const corner = (x: number, y: number) => {
        const at: unknown = chart.convertFromPixel({ geoIndex: 0 }, [x, y]);
        return Array.isArray(at) &&
          typeof at[0] === "number" &&
          typeof at[1] === "number"
          ? [at[0], at[1]]
          : null;
      };
      const topLeft = corner(0, 0);
      const bottomRight = corner(chart.getWidth(), chart.getHeight());
      if (topLeft === null || bottomRight === null) return null;
      const [west = 0, north = 0] = topLeft;
      const [east = 0, south = 0] = bottomRight;
      return [west, east, north, south].every(Number.isFinite)
        ? { west, east, north, south }
        : null;
    };
    const moved = () => {
      // Only the series change: the geo component carries the fit, and
      // setting it again would snap the reader's zoom and pan back to it.
      if (view === "clusters")
        chart.setOption({
          series: option(clusterPoints(points, pixel, CLUSTER_CELL)).series,
        });
      callbacks.current.onBounds?.(bounds());
    };
    // A redraw opens on the fit again, so the list follows it from the start.
    callbacks.current.onBounds?.(bounds());
    chart.on("georoam", moved);
    chart.on("click", (clicked: unknown) => {
      const data = (clicked as { data?: { point?: MapPoint } }).data;
      if (data?.point !== undefined) callbacks.current.onSelect?.(data.point);
    });
    const observer = new ResizeObserver(() => {
      chart.resize();
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      chart.dispose();
    };
  }, [points, view, colour, scale, fit, categories, metric, format, theme]);
  return (
    <div
      ref={target}
      role="img"
      aria-label={label}
      data-map-chart={view}
      className="h-80 w-full min-w-0 sm:h-96"
    />
  );
}
