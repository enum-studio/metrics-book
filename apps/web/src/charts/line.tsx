import {
  formatDifference,
  formatValue,
  type NumberBrand,
  type ValuesAnswer,
} from "@metrics-book/charts";
import { X } from "lucide-react";
import { calendarDate } from "../shell/dates";
import { useEffect, useRef, useState } from "react";
import { pointTooltip, type Direction } from "./change";
import { echarts, type ChartOption } from "./echarts";
import { drawWhenSeen } from "./draw-queue";
import { redrawOnResize } from "./resize";
import { publishHover, type SeriesScope } from "./hover-sync";
import {
  placeTooltip,
  pointLines,
  rangeSummary,
  stepIndex,
  tooltipElement,
} from "./sparkline-tooltip";
import { useChartTheme } from "./theme";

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
  /** The plan: dashed in the plan role. With an actual line, the tooltip adds the variance. */
  plan?: true;
};
/** A note pinned to a category of the first line. */
export type Marker = { category: string; text: string };
const zoomedIn = (option: unknown) => {
  const zooms =
    typeof option === "object" && option !== null && "dataZoom" in option
      ? option.dataZoom
      : [];
  return (Array.isArray(zooms) ? (zooms as unknown[]) : []).some(
    (zoom) =>
      typeof zoom === "object" &&
      zoom !== null &&
      (("start" in zoom && typeof zoom.start === "number" && zoom.start > 0) ||
        ("end" in zoom && typeof zoom.end === "number" && zoom.end < 100)),
  );
};

/** One empty list, so a chart without notes keeps its option between renders. */
const NO_MARKERS: readonly Marker[] = [];

/** Fewer points than this read at a glance; dragging to zoom would only hide them. */
const ZOOM_POINTS = 5;

/**
 * One or more lines over the same categories, drawn in the palette's roles.
 * `sparkline` is the bare form: no axes, sized by its box. Its tooltip shows
 * the period and value of the point nearest the pointer, with a dot on it;
 * the arrow keys step through the points while it has focus.
 * `scope` publishes the hovered point for other charts and tiles
 * (`hover-sync.ts`); `zoom` lets a mouse drag across it to zoom, which a
 * "Reset zoom" button undoes. A zoom is a reading aid: it is never kept and
 * goes when the data changes.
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
}: {
  categories: readonly string[];
  lines: readonly Line[];
  markers?: readonly Marker[];
  sparkline?: boolean;
  format: string | null;
  brand: NumberBrand;
  label: string;
  dateGrain?: ValuesAnswer["grain"];
  /** The comparison line's name in the tooltip, such as "Last year". */
  comparisonLabel?: string;
  better?: Direction;
  scope?: SeriesScope;
  zoom?: boolean;
  /** A sparkline takes focus and steps through its points with the arrow keys. */
  steppable?: boolean;
}) {
  const target = useRef<HTMLDivElement>(null);
  const chartRef = useRef<ReturnType<typeof echarts.init>>(null);
  const [zoomed, setZoomed] = useState(false);
  const stepped = useRef<number | null>(null);
  const theme = useChartTheme();
  const plan = lines.find((line) => line.plan === true);
  const actual = lines.find(
    (line) => line.plan !== true && line.previous !== true,
  );
  const zoomable = zoom && !sparkline && categories.length >= ZOOM_POINTS;
  useEffect(() => {
    const element = target.current;
    if (!element) return;
    const draw = () => {
      const { roles } = theme;
      const chart = echarts.init(element, theme.echarts, { renderer: "svg" });
      chartRef.current = chart;
      const colour = (line: Line) =>
        line.plan === true
          ? roles.plan
          : line.previous === true
            ? roles.previous
            : roles.current;
      const series = lines.map((line, index) => ({
        type: "line" as const,
        name: line.name,
        data: [...line.values],
        showSymbol: false,
        // The sparkline's dot on the hovered point, in the line's own colour.
        ...(sparkline ? { symbol: "circle", symbolSize: 7 } : {}),
        silent: false,
        lineStyle: {
          width:
            line.previous === true ? theme.lines.previous : theme.lines.current,
          type:
            line.previous === true || line.plan === true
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
                itemStyle: { color: roles.ink },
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
      const current = lines.find((line) => line.previous !== true);
      const previous = lines.find((line) => line.previous === true);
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
            ...(lines.length > 1
              ? {
                  legend: {
                    top: 0,
                    left: 8,
                    itemWidth: 24,
                    itemHeight: 2,
                    itemGap: 20,
                    // A swatch in the line's own style, so dashed reads as dashed.
                    data: lines.map((line) => ({
                      name: line.name,
                      icon:
                        line.plan === true || line.previous === true
                          ? "path://M0,0 L9,0 L9,2 L0,2 Z M15,0 L24,0 L24,2 L15,2 Z"
                          : "path://M0,0 L24,0 L24,2 L0,2 Z",
                    })),
                  },
                }
              : {}),
            grid: {
              left: 8,
              right: 16,
              top: lines.length > 1 ? 40 : 16,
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
                  .map(
                    (marker) => `Note: ${marker.text.replace(/[{}]/gu, "")}`,
                  );
                const withNotes = (text: string) => [text, ...noted].join("\n");
                if (plan !== undefined && actual !== undefined) {
                  // Every line's value, then the variance: actual minus plan,
                  // shown when both have a value.
                  const a = actual.values[index] ?? null;
                  const p = plan.values[index] ?? null;
                  return withNotes(
                    [
                      date,
                      ...lines.map(
                        (line) =>
                          `${line.name}: ${formatValue(line.values[index] ?? null, format, brand)}`,
                      ),
                      ...(a !== null && p !== null
                        ? [
                            `Variance: ${formatDifference(a - p, format, brand)}`,
                          ]
                        : []),
                    ].join("\n"),
                  );
                }
                return withNotes(
                  pointTooltip({
                    date,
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
            ...(zoomable
              ? {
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
                }
              : {}),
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
              scale: true,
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
      chart.setOption(option);
      // Only a mouse drags to zoom; a finger scrolls the page and reads points.
      const selecting = (active: boolean) => {
        chart.dispatchAction({
          type: "takeGlobalCursor",
          key: "dataZoomSelect",
          dataZoomSelectActive: active,
        });
      };
      const pointer = (event: PointerEvent) => {
        selecting(event.pointerType === "mouse");
      };
      if (zoomable) {
        selecting(
          typeof window.matchMedia === "function" &&
            window.matchMedia("(hover: hover) and (pointer: fine)").matches,
        );
        element.addEventListener("pointerdown", pointer, { capture: true });
        chart.on("datazoom", () => {
          setZoomed(zoomedIn(chart.getOption()));
        });
      }
      let published = false;
      if (scope !== undefined) {
        chart.on("updateAxisPointer", (event) => {
          const info = (
            event as { axesInfo?: { axisDim?: string; value?: unknown }[] }
          ).axesInfo?.find((axis) => axis.axisDim === "x");
          const date =
            typeof info?.value === "number"
              ? categories[info.value]
              : undefined;
          published = date !== undefined;
          publishHover(date === undefined ? null : { ...scope, date });
        });
        chart.on("globalout", () => {
          published = false;
          publishHover(null);
        });
      }
      const observer = redrawOnResize(chart, element);
      return () => {
        observer.disconnect();
        element.removeEventListener("pointerdown", pointer, { capture: true });
        if (published) publishHover(null);
        chartRef.current = null;
        chart.dispose();
        setZoomed(false);
      };
    };
    // The figures around it show first; the page settles, and an export
    // prints, only once it has drawn (draw-queue.ts, pages/settled.ts).
    element.setAttribute("data-custom-settled", "pending");
    element.setAttribute("data-loading", "");
    let undraw: (() => void) | undefined;
    const cancel = drawWhenSeen(element, () => {
      undraw = draw();
      element.setAttribute("data-custom-settled", "passed");
      element.removeAttribute("data-loading");
    });
    return () => {
      cancel();
      undraw?.();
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
  ]);
  const summary = sparkline
    ? rangeSummary({
        label,
        categories,
        values: lines.find((line) => line.previous !== true)?.values ?? [],
        dateGrain,
        format,
        brand,
      })
    : label;
  // A full chart says what it shows in one visible line under its title,
  // as the kit's chart rule asks; a sparkline's tile says it already.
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
        });
  const hideTip = () => {
    stepped.current = null;
    chartRef.current?.dispatchAction({ type: "hideTip" });
  };
  const chart = (
    <div
      ref={target}
      data-custom-settled="pending"
      data-loading=""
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
                seriesIndex: 0,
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
      <p data-mb-summary className="mb-1 text-meta text-ink-secondary">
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
