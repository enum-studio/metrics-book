import {
  formatDifference,
  formatValue,
  type NumberBrand,
} from "@metrics-book/charts";
import type { TrendGrain } from "@metrics-book/charts/page-filters";
import { X } from "lucide-react";
import { calendarDate } from "../shell/dates";
import { useEffect, useRef, useState } from "react";
import { pointTooltip, type Direction } from "./change";
import { compactValue } from "./compact-value";
import { echarts, type ChartOption } from "./echarts";
import { LEGEND, legendFlow } from "./legend-rows";
import { redrawOnResize } from "./resize";
import { publishHover, type SeriesScope } from "./hover-sync";
import {
  crossesBox,
  lastValueAt,
  placeEnds,
  zoomWindow,
  type Segment,
  type ZoomWindow,
} from "./line-ends";
import { onPoint, touched } from "./select-point";
import {
  placeTooltip,
  pointLines,
  rangeSummary,
  stepIndex,
  tooltipElement,
} from "./sparkline-tooltip";
import { useChartTheme } from "./theme";
import { withToDate, type ToDate } from "./to-date";

/**
 * The significant digits a tick has, so its compact label keeps them all: an
 * axis's ticks are distinct round numbers, and labels rounded to the format's
 * whole units read "4K, 4K, 3K" where the ticks are 4,000, 3,500 and 3,000.
 */
function significantDigits(value: number): number {
  const mantissa = Math.abs(value).toExponential(14).split("e")[0] ?? "0";
  const digits = mantissa.replace(".", "").replace(/0+$/, "");
  return Math.min(21, Math.max(1, digits.length));
}

export type Line = {
  name: string;
  values: readonly (number | null)[];
  /** The comparison period: a second, quieter line. */
  previous?: boolean;
  /** The plan: dotted in the plan role. With an actual line, the tooltip adds the variance. */
  plan?: true;
};
/** A note pinned to a category of the first line. */
export type Marker = { category: string; text: string };
/**
 * Whether a datazoom event leaves a chart of `points` categories zoomed in.
 * A drag arrives as a batch naming the window's first and last point
 * (startValue, endValue), and Reset zoom as percentages (start, end). The
 * event is the one place that says it: ECharts' getOption leaves out the
 * zoom the toolbox adds.
 */
const zoomedBy = (event: unknown, points: number): boolean => {
  const batch: unknown =
    typeof event === "object" && event !== null
      ? Reflect.get(event, "batch")
      : undefined;
  return (Array.isArray(batch) ? (batch as unknown[]) : [event]).some(
    (each) => {
      if (typeof each !== "object" || each === null) return false;
      const at = (key: string, otherwise: number) => {
        const value: unknown = Reflect.get(each, key);
        return typeof value === "number" ? value : otherwise;
      };
      return (
        at("startValue", 0) > 0 ||
        at("endValue", points - 1) < points - 1 ||
        at("start", 0) > 0 ||
        at("end", 100) < 100
      );
    },
  );
};

/**
 * A line's values in two parts: without the step that is not whole, and that
 * step with its neighbours, which is drawn dashed. The second is null where
 * there is no such step or no piece of line reaches it.
 */
function parted(
  values: readonly (number | null)[],
  at: number,
): [(number | null)[], (number | null)[] | null] {
  const reaches = at > 0 && values[at] != null && values[at - 1] != null;
  if (!reaches) return [[...values], null];
  return [
    values.map((value, index) => (index === at ? null : value)),
    values.map((value, index) => (Math.abs(index - at) <= 1 ? value : null)),
  ];
}

/** The plot's own rectangle in px, inside its axes and legend, where it is known. */
function plotRect(
  chart: object,
): { x: number; y: number; width: number; height: number } | null {
  // ECharts keeps its model private; the grid's rectangle is read from it.
  const getModel: unknown = Reflect.get(chart, "getModel");
  const model: unknown =
    typeof getModel === "function" ? getModel.call(chart) : undefined;
  const getComponent: unknown =
    typeof model === "object" && model !== null
      ? Reflect.get(model, "getComponent")
      : undefined;
  const grid: unknown =
    typeof getComponent === "function"
      ? getComponent.call(model, "grid")
      : undefined;
  const system: unknown =
    typeof grid === "object" && grid !== null
      ? Reflect.get(grid, "coordinateSystem")
      : undefined;
  const getRect: unknown =
    typeof system === "object" && system !== null
      ? Reflect.get(system, "getRect")
      : undefined;
  if (typeof getRect !== "function") return null;
  const rect: unknown = getRect.call(system);
  if (typeof rect !== "object" || rect === null) return null;
  const number = (key: string) => {
    const value: unknown = Reflect.get(rect, key);
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  };
  const [x, y, width, height] = ["x", "y", "width", "height"].map(number);
  return x == null || y == null || width == null || height == null
    ? null
    : { x, y, width, height };
}

/** What the legend calls the dashed step of a line that is not yet whole. */
const PARTIAL = "Partial period";
/** A legend swatch drawn as two dashes, as a dashed line is. */
const DASHED_SWATCH = "path://M0,0 L9,0 L9,2 L0,2 Z M15,0 L24,0 L24,2 L15,2 Z";
/** A legend swatch drawn as dots, as a plan's dotted line is. */
const DOTTED_SWATCH =
  "path://M0,0 L2,0 L2,2 L0,2 Z M6,0 L8,0 L8,2 L6,2 Z M12,0 L14,0 L14,2 L12,2 Z M18,0 L20,0 L20,2 L18,2 Z";

/** Where the plot starts under one row of legend, and what each more row adds. */
const PLOT_TOP = 40;
const LEGEND_ROW = 12 + LEGEND.itemGap;

/** One empty list, so a chart without notes keeps its option between renders. */
const NO_MARKERS: readonly Marker[] = [];

/** Fewer points than this read at a glance; dragging to zoom would only hide them. */
const ZOOM_POINTS = 5;

/** A line's end: the dot's width, the gap before its label and the label's text size. */
const END_DOT = 8;
const END_GAP = 6;
const END_TEXT = 12;
/** The marker before an end label, in its line's colour, and the space after it. */
const END_MARK = 7;
const END_MARK_GAP = 4;
/** A label's height, and how far one may move from its dot: one line of text. */
const END_LINE = 15;
/** The share of a chart's width the labels may take; past it they are left out. */
const END_SHARE = 0.35;

/**
 * One or more lines over the same categories, drawn in the palette's roles.
 * `sparkline` is the bare form: no axes, sized by its box. Its tooltip shows
 * the period and value of the point nearest the pointer, with a dot on it;
 * the arrow keys step through the points while it has focus.
 * `scope` publishes the hovered point for other charts and tiles
 * (`hover-sync.ts`); `zoom` lets a mouse drag across it to zoom, which a
 * "Reset zoom" button undoes. A zoom is a reading aid: it is never kept and
 * goes when the data changes.
 * `toDate` names the step that holds only part of its days: the piece of a
 * solid line that leads to it is dashed, and its tooltip says so.
 * `dotLonePoints` marks a value with none on either side, which a line without
 * symbols does not draw. `fromZero` starts the value axis at zero instead of
 * near the smallest value.
 * `onSelect` hears the category of a point a reader clicks; its tooltip says
 * what a click opens.
 */
export function LineView({
  categories,
  lines,
  markers = NO_MARKERS,
  sparkline = false,
  format,
  brand,
  label,
  dateGrain,
  comparisonLabel,
  better = null,
  scope,
  zoom = false,
  steppable = true,
  toDate,
  onSelect,
  dotLonePoints = false,
  fromZero = false,
}: {
  categories: readonly string[];
  lines: readonly Line[];
  markers?: readonly Marker[];
  sparkline?: boolean;
  format: string | null;
  brand: NumberBrand;
  label: string;
  dateGrain?: TrendGrain;
  /** The comparison line's name in the tooltip, such as "Last year". */
  comparisonLabel?: string;
  better?: Direction;
  scope?: SeriesScope;
  zoom?: boolean;
  /** A sparkline takes focus and steps through its points with the arrow keys. */
  steppable?: boolean;
  toDate?: ToDate;
  onSelect?: (category: string) => void;
  dotLonePoints?: boolean;
  fromZero?: boolean;
}) {
  const target = useRef<HTMLDivElement>(null);
  const chartRef = useRef<ReturnType<typeof echarts.init>>(null);
  const [zoomed, setZoomed] = useState(false);
  const stepped = useRef<number | null>(null);
  /** The series that holds the first line's unfinished step, for the arrow keys. */
  const tail = useRef<{ series: number; at: number }>(null);
  // Read when a point is clicked, so a new handler never draws the chart again.
  const select = useRef(onSelect);
  useEffect(() => {
    select.current = onSelect;
  });
  const selectable = onSelect !== undefined;
  const theme = useChartTheme();
  const plan = lines.find((line) => line.plan === true);
  const actual = lines.find(
    (line) => line.plan !== true && line.previous !== true,
  );
  const zoomable = zoom && !sparkline && categories.length >= ZOOM_POINTS;
  useEffect(() => {
    const element = target.current;
    if (!element) return;
    const { roles } = theme;
    const chart = echarts.init(element, theme.echarts, { renderer: "svg" });
    chartRef.current = chart;
    const colour = (line: Line) =>
      line.plan === true
        ? roles.plan
        : line.previous === true
          ? roles.previous
          : roles.current;
    const unfinished =
      toDate === undefined ? -1 : categories.indexOf(toDate.category);
    const parts = lines.map((line) =>
      parted(
        line.values,
        line.previous === true || line.plan === true ? -1 : unfinished,
      ),
    );
    const whole = lines.map((line, index) => ({
      // Every series has an id, so a later update finds the one it means
      // although several share a line's name.
      id: `line-${String(index)}`,
      type: "line" as const,
      name: line.name,
      data: parts[index]?.[0] ?? [],
      showSymbol: false,
      // The sparkline's dot on the hovered point, in the line's own colour.
      ...(sparkline ? { symbol: "circle", symbolSize: 7 } : {}),
      silent: false,
      lineStyle: {
        width:
          line.previous === true ? theme.lines.previous : theme.lines.current,
        // Told apart by pattern as well as colour: the plan is dotted, the
        // previous period dashed, and a step not yet whole dashed too.
        type:
          line.plan === true
            ? ("dotted" as const)
            : line.previous === true
              ? ("dashed" as const)
              : ("solid" as const),
        color: colour(line),
      },
      itemStyle: { color: colour(line) },
      ...(index === 0 && markers.length > 0
        ? {
            markPoint: {
              symbol: "circle",
              symbolSize: 10,
              // The line's own colour, ringed in the surface so the note's dot
              // stays apart from the line it sits on.
              itemStyle: {
                color: colour(line),
                borderColor: roles.surface,
                borderWidth: 2,
              },
              label: { show: false },
              data: markers.flatMap((marker) => {
                const at = categories.indexOf(marker.category);
                const y = line.values[at];
                return at < 0 || y === undefined || y === null
                  ? []
                  : [{ name: marker.text, coord: [marker.category, y] }];
              }),
              tooltip: { formatter: "{b}" },
            },
          }
        : {}),
    }));
    // The same name and colour, so the legend and the eye read one line.
    const drawn = [
      ...whole,
      ...whole.flatMap(({ lineStyle, ...line }, index) => {
        const data = parts[index]?.[1] ?? null;
        return data === null
          ? []
          : [
              {
                ...line,
                id: `dashed-${String(index)}`,
                data,
                lineStyle: { ...lineStyle, type: "dashed" as const },
                markPoint: undefined,
              },
            ];
      }),
      ...whole.flatMap((line, index) => {
        const values = lines[index]?.values ?? [];
        const data = values.map((value, at) =>
          values[at - 1] == null && values[at + 1] == null ? value : null,
        );
        return !dotLonePoints || data.every((value) => value === null)
          ? []
          : [
              {
                ...line,
                id: `lone-${String(index)}`,
                data,
                showSymbol: true,
                // Also where the axis has no room to label the category.
                showAllSymbol: true,
                symbol: "circle",
                symbolSize: 7,
                markPoint: undefined,
              },
            ];
      }),
    ];
    // The end of each line, on a full chart: its last point with a value.
    const ends = sparkline
      ? []
      : lines.flatMap((line, index) => {
          // A line can hold more values than the axis has categories; only
          // those on the axis are drawn.
          const at = lastValueAt(line.values.slice(0, categories.length));
          const value = at < 0 ? null : (line.values[at] ?? null);
          return value === null
            ? []
            : [
                {
                  index,
                  at,
                  value,
                  quiet: line.previous === true || line.plan === true,
                  // Hollow, for a comparison, a plan, or a figure that is
                  // only so far: it is not where the line stands yet.
                  hollow:
                    line.previous === true ||
                    line.plan === true ||
                    at === unfinished,
                },
              ];
        });
    // A label's words, as a KPI tile shows the value (the tooltip keeps the
    // whole of it); two ends that would read alike take one more digit each.
    // A chart too narrow for them takes the axis's compact form, and one too
    // narrow for that leaves the labels out. Their widest sets the room kept
    // right of the plot.
    const tileWording = () => {
      const written = (value: number, digits: number) =>
        compactValue(value, format, brand, digits) ??
        formatValue(value, format, brand);
      const texts = ends.map((end) => written(end.value, 1));
      // Judged on what each wrote before this digit, so a pair moves together.
      for (const digits of [2, 3]) {
        const before = [...texts];
        ends.forEach((end, at) => {
          const alike = ends.some(
            (other, to) =>
              to !== at &&
              other.value !== end.value &&
              before[to] === before[at],
          );
          if (alike) texts[at] = written(end.value, digits);
        });
      }
      return texts;
    };
    const labelsFor = (width: number) => {
      const wording = (compact: boolean) =>
        ends.map((end) =>
          formatValue(
            end.value,
            format,
            compact
              ? {
                  ...brand,
                  notation: "compact",
                  maximumSignificantDigits: Math.min(
                    4,
                    significantDigits(end.value),
                  ),
                }
              : brand,
          ),
        );
      for (const texts of [tileWording(), wording(true)]) {
        const widths = texts.map(
          (text, at) =>
            END_MARK +
            END_MARK_GAP +
            echarts.format.getTextRect(
              text,
              `${ends[at]?.hollow === true ? "400" : "500"} ${String(END_TEXT)}px ${theme.font}`,
            ).width,
        );
        const room = END_DOT / 2 + END_GAP + Math.ceil(Math.max(0, ...widths));
        if (room <= width * END_SHARE) return { texts, widths, room };
      }
      return { texts: [], widths: [], room: 0 };
    };
    let labels = labelsFor(element.clientWidth);
    const gridRight = () => (labels.room === 0 ? 16 : labels.room + 4);
    // A dot in the line's colour; a comparison's or a plan's is a ring in it,
    // and the label beside it is written once the plot says where the dots are.
    const endSeries = (offsets: readonly (number | null)[]) =>
      ends.map((end, at) => {
        const line = lines[end.index];
        const own = line === undefined ? roles.current : colour(line);
        const text = labels.texts[at];
        const offset = offsets[at] ?? null;
        return {
          id: `end-${String(end.index)}`,
          type: "line" as const,
          name: line?.name ?? "",
          data: (line?.values ?? []).map((_, index) =>
            index === end.at ? end.value : null,
          ),
          silent: true,
          showSymbol: true,
          showAllSymbol: true,
          symbol: "circle",
          symbolSize: END_DOT,
          lineStyle: { color: own },
          itemStyle: end.hollow
            ? { color: roles.surface, borderColor: own, borderWidth: 2 }
            : { color: own },
          label: {
            show: offset !== null && text !== undefined,
            position: "right" as const,
            distance: END_GAP,
            offset: [0, offset ?? 0],
            // A marker of the line's colour before the words, as the end dot
            // is drawn, so the pair reads as one wherever the label lands.
            formatter: `{m| }{g| }{t|${(text ?? "").replace(/[{}|]/g, "")}}`,
            fontSize: END_TEXT,
            fontWeight: end.hollow ? 400 : 500,
            color: end.hollow ? roles["chart-text"] : roles.ink,
            rich: {
              m: {
                width: END_MARK,
                height: END_MARK,
                borderRadius: END_MARK / 2,
                verticalAlign: "middle" as const,
                backgroundColor: end.hollow ? roles.surface : own,
                borderColor: own,
                borderWidth: end.hollow ? 1.5 : 0,
              },
              g: { width: END_MARK_GAP, height: END_MARK },
              t: {
                fontSize: END_TEXT,
                fontWeight: end.hollow ? 400 : 500,
                color: end.hollow ? roles["chart-text"] : roles.ink,
                verticalAlign: "middle" as const,
              },
            },
          },
        };
      });
    // A dashed step is explained by a key of its own, on a chart with one line
    // too: a series with no points, in the colour of the line it dashes.
    const partialLine = lines.find((_, index) => parts[index]?.[1] != null);
    const showPartial = !sparkline && partialLine !== undefined;
    const series = [
      ...drawn,
      ...endSeries(ends.map(() => null)),
      ...(partialLine === undefined || !showPartial
        ? []
        : [
            {
              id: "partial",
              name: PARTIAL,
              type: "line" as const,
              data: [],
              silent: true,
              lineStyle: {
                color: colour(partialLine),
                type: "dashed" as const,
              },
              itemStyle: { color: colour(partialLine) },
            },
          ]),
    ];
    tail.current =
      parts[0]?.[1] == null ? null : { series: whole.length, at: unfinished };
    const current = lines.find((line) => line.previous !== true);
    const previous = lines.find((line) => line.previous === true);
    // One line has no legend of its own; a narrow chart wraps a long one, and
    // the plot starts under its last row. The key for a dashed step follows
    // the legend's last item, or starts a row when it does not fit.
    const names = lines.length > 1 ? lines.map((line) => line.name) : [];
    const flow = () =>
      legendFlow(
        showPartial ? [...names, PARTIAL] : names,
        element.clientWidth,
        theme.font,
      );
    const plotTop = () =>
      names.length > 0 || showPartial
        ? PLOT_TOP + (flow().rows - 1) * LEGEND_ROW
        : 16;
    // Where the key sits: a plain key, not one of the legend's own items, so
    // choosing it toggles nothing.
    const keyAt = () => {
      const { row, x } = flow().last;
      return { left: LEGEND.left + x, top: (row - 1) * LEGEND_ROW };
    };
    let key = keyAt();
    let top = plotTop();
    let shownRight = gridRight();
    const option: ChartOption = sparkline
      ? {
          animation: false,
          grid: { left: 0, right: 0, top: 2, bottom: 2 },
          xAxis: { type: "category", show: false, data: [...categories] },
          yAxis: { type: "value", show: false, scale: true },
          tooltip: {
            trigger: "axis",
            axisPointer: { type: "none" },
            // The theme draws tooltips inside the chart, which a 32 px line
            // would clip: this one is a page-level element that ignores the
            // pointer, so a click still reaches what is under it.
            renderMode: "html",
            appendToBody: true,
            confine: false,
            enterable: false,
            // ECharts glides it after the pointer otherwise, also for a
            // reader who asked for less motion.
            transitionDuration: 0,
            padding: [4, 8],
            textStyle: { fontSize: 12 },
            position: (point, _params, _dom, _rect, size) =>
              placeTooltip({
                point: [point[0], point[1]],
                box: element.getBoundingClientRect(),
                size: {
                  width: size.contentSize[0],
                  height: size.contentSize[1],
                },
                viewport: {
                  width: document.documentElement.clientWidth,
                  height: document.documentElement.clientHeight,
                },
              }),
            formatter: (items) => {
              const index = [items].flat()[0]?.dataIndex ?? 0;
              return tooltipElement(
                pointLines({
                  category: categories[index] ?? "",
                  name: current?.name ?? label,
                  value: current?.values[index] ?? null,
                  dateGrain,
                  format,
                  brand,
                  toDate,
                }),
              );
            },
          },
          series,
        }
      : {
          animation: false,
          // Series names, so a reader can tell the actual from the plan or
          // the previous period; one line needs none.
          ...(names.length > 0 || showPartial
            ? {
                legend: [
                  ...(names.length > 0
                    ? [
                        {
                          ...LEGEND,
                          top: 0,
                          itemHeight: 2,
                          // A swatch in the line's own style, so dashed reads
                          // as dashed.
                          data: lines.map((line) => ({
                            name: line.name,
                            icon:
                              line.plan === true
                                ? DOTTED_SWATCH
                                : line.previous === true
                                  ? DASHED_SWATCH
                                  : "path://M0,0 L24,0 L24,2 L0,2 Z",
                          })),
                        },
                      ]
                    : []),
                  ...(showPartial
                    ? [
                        {
                          ...LEGEND,
                          ...key,
                          itemHeight: 2,
                          selectedMode: false,
                          data: [{ name: PARTIAL, icon: DASHED_SWATCH }],
                        },
                      ]
                    : []),
                ],
              }
            : {}),
          grid: {
            left: 8,
            right: gridRight(),
            top,
            bottom: 8,
            containLabel: true,
          },
          tooltip: {
            trigger: "axis",
            formatter: (items) => {
              const index = [items].flat()[0]?.dataIndex ?? 0;
              const category = categories[index] ?? "";
              const date =
                dateGrain === undefined
                  ? category
                  : calendarDate(category, dateGrain);
              // The tooltip is rich text: braces would start a style, so a
              // note's text loses them and nothing else is interpreted.
              const noted = markers
                .filter((marker) => marker.category === category)
                .map((marker) => `Note: ${marker.text.replace(/[{}]/gu, "")}`);
              const click =
                selectable && (current?.values[index] ?? null) !== null
                  ? [`${touched() ? "Tap again" : "Click"} to see the rows`]
                  : [];
              const withNotes = (text: string) =>
                [text, ...noted, ...click].join("\n");
              if (plan !== undefined && actual !== undefined) {
                // Every line's value, then the variance: actual minus plan,
                // shown when both have a value. A plan covers its whole
                // period, so only the other lines are said to be to date.
                const a = actual.values[index] ?? null;
                const p = plan.values[index] ?? null;
                return withNotes(
                  [
                    date,
                    ...lines.map(
                      (line) =>
                        `${line.plan === true ? line.name : withToDate(line.name, category, toDate)}: ${formatValue(line.values[index] ?? null, format, brand)}`,
                    ),
                    ...(a !== null && p !== null
                      ? [`Variance: ${formatDifference(a - p, format, brand)}`]
                      : []),
                  ].join("\n"),
                );
              }
              return withNotes(
                pointTooltip({
                  date: withToDate(date, category, toDate),
                  name: current?.name ?? label,
                  value: current?.values[index] ?? null,
                  ...(previous === undefined
                    ? {}
                    : { previous: previous.values[index] ?? null }),
                  comparisonLabel: comparisonLabel ?? previous?.name ?? "",
                  format,
                  brand,
                  direction: better,
                }),
              );
            },
          },
          xAxis: {
            type: "category",
            data: [...categories],
            boundaryGap: false,
            ...(dateGrain === undefined
              ? {}
              : {
                  axisLabel: {
                    formatter: (value: string) =>
                      calendarDate(value, dateGrain),
                  },
                }),
          },
          yAxis: {
            type: "value",
            scale: !fromZero,
            axisLabel: {
              formatter: (value: number) =>
                formatValue(value, format, {
                  ...brand,
                  notation: "compact",
                  maximumSignificantDigits: significantDigits(value),
                }),
            },
          },
          series,
        };
    // Where the labels go is known only once the plot is drawn: each dot's
    // height sets how far its label may move, and a line the legend hides or
    // a zoom cuts off before its end writes none. A draw that changes nothing
    // here ends it.
    let inView: ZoomWindow | null = null;
    let placed = "";
    const place = () => {
      if (ends.length === 0) return;
      const legend = chart.getOption().legend as
        { selected?: Record<string, boolean> }[] | undefined;
      const selected = legend?.[0]?.selected;
      // Every shown line's pieces in px, to see what a label would cover.
      const toPixel = (index: number, at: number, value: number) => {
        const pixel: unknown = chart.convertToPixel(
          { seriesId: `line-${String(index)}` },
          [at, value],
        );
        const x = Array.isArray(pixel) ? Number(pixel[0]) : Number.NaN;
        const y = Array.isArray(pixel) ? Number(pixel[1]) : Number.NaN;
        return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
      };
      const strokes: Segment[][] =
        ends.length < 2
          ? []
          : lines.map((line, index) => {
              if (selected?.[line.name] === false) return [];
              const points = line.values
                .slice(0, categories.length)
                .map((value, at) =>
                  value === null ? null : toPixel(index, at, value),
                );
              return points.flatMap((point, at) => {
                const next = points[at + 1];
                return point == null || next == null
                  ? []
                  : [[point.x, point.y, next.x, next.y] as const];
              });
            });
      const found = ends.map((end, at) => {
        const name = lines[end.index]?.name ?? "";
        const cut =
          inView !== null && (end.at < inView.first || end.at > inView.last);
        const pixel: unknown = chart.convertToPixel(
          { seriesId: `end-${String(end.index)}` },
          [end.at, end.value],
        );
        const x = Array.isArray(pixel) ? Number(pixel[0]) : Number.NaN;
        const y = Array.isArray(pixel) ? Number(pixel[1]) : Number.NaN;
        const left = x + END_DOT / 2 + END_GAP;
        const right = left + (labels.widths[at] ?? 0);
        const covers =
          Number.isFinite(x) &&
          Number.isFinite(y) &&
          crossesBox(strokes.filter((_, index) => index !== end.index).flat(), {
            left,
            right,
            top: y - END_TEXT / 2,
            bottom: y + END_TEXT / 2,
          });
        return {
          y: Number.isFinite(y) ? y : 0,
          left: Number.isFinite(x) ? left : 0,
          right: Number.isFinite(x) ? right : 0,
          quiet: end.quiet,
          blocked: covers,
          shown:
            !cut &&
            selected?.[name] !== false &&
            Number.isFinite(y) &&
            Number.isFinite(x),
        };
      });
      // A label stays inside the plot, not over the legend or the axis.
      const rect = plotRect(chart);
      const offsets = placeEnds(found, END_LINE, END_LINE, {
        top: rect?.y ?? 0,
        bottom: rect === null ? chart.getHeight() : rect.y + rect.height,
      });
      const key = JSON.stringify([offsets, labels.texts]);
      if (key === placed) return;
      placed = key;
      chart.setOption({ series: endSeries(offsets) });
    };
    // ECharts reports the first draw from inside setOption, which a setOption
    // made then loses: the labels are placed once that call has returned.
    let queued = false;
    let gone = false;
    if (ends.length > 0)
      chart.on("finished", () => {
        if (queued) return;
        queued = true;
        queueMicrotask(() => {
          queued = false;
          if (!gone) place();
        });
      });
    // ECharts draws as setOption returns, so the handler is there first.
    chart.setOption(option);
    // Drag to zoom is ECharts' toolbox data zoom with its toolbar hidden. It
    // is added as a mouse first arrives, not as the chart draws: on a page of
    // many charts its brush and toolbox would lay out in every chart while
    // the load is busiest, for a drag only a mouse makes.
    let armed = false;
    const arm = () => {
      if (armed) return;
      armed = true;
      chart.setOption({
        toolbox: {
          show: true,
          itemSize: 0,
          showTitle: false,
          feature: {
            dataZoom: {
              yAxisIndex: "none",
              icon: { zoom: "path://M0,0", back: "path://M0,0" },
              brushStyle: { color: roles.current, opacity: 0.12 },
            },
          },
        },
      });
    };
    // Only a mouse drags to zoom; a finger scrolls the page and reads points.
    const selecting = (active: boolean) => {
      if (active) arm();
      if (!armed) return;
      chart.dispatchAction({
        type: "takeGlobalCursor",
        key: "dataZoomSelect",
        dataZoomSelectActive: active,
      });
    };
    const pointer = (event: PointerEvent) => {
      selecting(event.pointerType === "mouse");
    };
    const enter = (event: PointerEvent) => {
      if (event.pointerType === "mouse") selecting(true);
    };
    if (zoomable) {
      element.addEventListener("pointerenter", enter);
      element.addEventListener("pointerdown", pointer, { capture: true });
      chart.on("datazoom", (event) => {
        inView = zoomWindow(event, categories.length) ?? inView;
        setZoomed(zoomedBy(event, categories.length));
      });
    }
    const stopSelecting = selectable
      ? onPoint(chart, element, (index) => {
          const category = categories[index];
          if (
            category !== undefined &&
            (current?.values[index] ?? null) !== null
          )
            select.current?.(category);
        })
      : undefined;
    let published = false;
    if (scope !== undefined) {
      chart.on("updateAxisPointer", (event) => {
        const info = (
          event as { axesInfo?: { axisDim?: string; value?: unknown }[] }
        ).axesInfo?.find((axis) => axis.axisDim === "x");
        const date =
          typeof info?.value === "number" ? categories[info.value] : undefined;
        published = date !== undefined;
        publishHover(date === undefined ? null : { ...scope, date });
      });
      chart.on("globalout", () => {
        published = false;
        publishHover(null);
      });
    }
    const observer = redrawOnResize(chart, element, () => {
      if (sparkline) return;
      labels = labelsFor(element.clientWidth);
      const right = gridRight();
      const moved = keyAt();
      if (
        top === plotTop() &&
        right === shownRight &&
        moved.left === key.left &&
        moved.top === key.top
      )
        return;
      top = plotTop();
      shownRight = right;
      key = moved;
      chart.setOption(
        {
          grid: { top, right },
          // Merged by position: the key is the last of the legends.
          ...(showPartial
            ? { legend: [...(names.length > 0 ? [{}] : []), key] }
            : {}),
        },
        { lazyUpdate: true },
      );
    });
    return () => {
      gone = true;
      observer.disconnect();
      stopSelecting?.();
      element.removeEventListener("pointerenter", enter);
      element.removeEventListener("pointerdown", pointer, { capture: true });
      if (published) publishHover(null);
      chartRef.current = null;
      chart.dispose();
      setZoomed(false);
    };
  }, [
    categories,
    lines,
    markers,
    sparkline,
    format,
    brand,
    theme,
    dateGrain,
    plan,
    actual,
    comparisonLabel,
    better,
    scope,
    zoomable,
    label,
    toDate,
    selectable,
    dotLonePoints,
    fromZero,
  ]);
  const summary = sparkline
    ? rangeSummary({
        label,
        categories,
        values: lines.find((line) => line.previous !== true)?.values ?? [],
        dateGrain,
        format,
        brand,
        toDate,
      })
    : label;
  // A full chart says what it shows in one line for a screen reader; the
  // drawing says it to everyone else, and a sparkline's tile says it already.
  const shown = lines.find((line) => line.previous !== true);
  const caption =
    sparkline || shown === undefined
      ? null
      : rangeSummary({
          label: shown.name,
          categories,
          values: shown.values,
          dateGrain,
          format,
          brand,
          toDate,
        });
  const hideTip = () => {
    stepped.current = null;
    chartRef.current?.dispatchAction({ type: "hideTip" });
  };
  const chart = (
    <div
      ref={target}
      role="img"
      aria-label={summary}
      tabIndex={sparkline && steppable ? 0 : undefined}
      onKeyDown={
        sparkline && steppable
          ? (event) => {
              if (event.key === "Escape") {
                hideTip();
                return;
              }
              const next = stepIndex(
                stepped.current,
                event.key,
                categories.length,
              );
              if (next === null) return;
              event.preventDefault();
              stepped.current = next;
              chartRef.current?.dispatchAction({
                type: "showTip",
                seriesIndex:
                  tail.current?.at === next ? tail.current.series : 0,
                dataIndex: next,
              });
            }
          : undefined
      }
      onBlur={sparkline && steppable ? hideTip : undefined}
      data-line-chart
      className={sparkline ? "h-8 min-w-0" : "h-72 min-w-0"}
    />
  );
  const summaryLine =
    caption === null ? null : (
      <p data-mb-summary className="sr-only">
        {caption}
      </p>
    );
  if (!zoomable)
    return summaryLine === null ? (
      chart
    ) : (
      <div className="min-w-0">
        {summaryLine}
        {chart}
      </div>
    );
  return (
    <div className="relative min-w-0">
      {summaryLine}
      {chart}
      {zoomed && (
        <button
          type="button"
          data-zoom-reset
          className="mb-button absolute top-0 right-0 z-10"
          onClick={() => {
            chartRef.current?.dispatchAction({
              type: "dataZoom",
              start: 0,
              end: 100,
            });
          }}
        >
          <X size={13} aria-hidden="true" />
          Reset zoom
        </button>
      )}
    </div>
  );
}
