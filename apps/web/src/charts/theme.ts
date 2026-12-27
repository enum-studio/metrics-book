import {
  tooltipColours,
  type TooltipLook,
  type ValueTone,
} from "@metrics-book/charts";
import { useMemo } from "react";
import { useShownTheme } from "../shell/theme";

const ROLE_NAMES = [
  "chart-text",
  "chart-grid",
  "chart-axis",
  "current",
  "previous",
  "plan",
  "better",
  "worse",
  "surface-raised",
  "surface",
  "ink",
  "border",
] as const;
type Role = (typeof ROLE_NAMES)[number];

export type ChartTheme = {
  roles: Readonly<Record<Role, string>>;
  /** cat-1 to cat-8, in order: a colour follows its entity, and the list is never cycled. */
  categorical: readonly string[];
  /** The fill of a value that is a state (value_tones). */
  tones: Readonly<Record<ValueTone, string>>;
  /** The look's tooltip style, raised or inverse, as the page shows it now. */
  tooltip: TooltipLook;
  /** The current and comparison lines' widths in px, from the brand's charts.line. */
  lines: { current: number; previous: number };
  /** The last steps of a line whose values can still change. */
  band: { ground: string };
  /** The text font, for a chart that measures its own words. */
  font: string;
  /** The ECharts theme object for echarts.init, built from the roles above. */
  echarts: Record<string, unknown>;
};

/** The line widths of each charts.line setting (brand.ts sets data-chart-line). */
const LINE_WIDTHS = {
  regular: { current: 2, previous: 1 },
  bold: { current: 2.5, previous: 1.5 },
} as const;

/**
 * The palette's roles as the page shows them now, read from the custom
 * properties /brand/palette.css sets, so a chart takes the brand and the
 * theme like every other part of a screen.
 */
export function readChartTheme(
  root: Element = document.documentElement,
): ChartTheme {
  const style = getComputedStyle(root);
  const read = (name: string): string => {
    const value = style.getPropertyValue(`--${name}`).trim();
    if (value === "")
      throw new Error(`--${name} is not set: /brand/palette.css did not load`);
    return value;
  };
  const roles = Object.fromEntries(
    ROLE_NAMES.map((name) => [name, read(`mb-${name}`)]),
  ) as Record<Role, string>;
  const categorical = Array.from({ length: 8 }, (_, index) =>
    read(`mb-cat-${String(index + 1)}`),
  );
  const radius = (name: string) =>
    Number.parseFloat(style.getPropertyValue(name)) || 0;
  const bold = root.getAttribute("data-chart-line") === "bold";
  // look.css sets the tooltip's two tokens and palette.css the tones; one written
  // before they existed draws raised, and with the palette's own red and green.
  const optional = (name: string, fallback: string): string =>
    style.getPropertyValue(`--${name}`).trim() || fallback;
  const tones = {
    bad: optional("mb-tone-bad", roles.worse),
    watch: optional("mb-tone-watch", categorical[3] ?? roles.plan),
    fine: optional("mb-tone-fine", roles.better),
  };
  // The brand's charts.tooltip turns a chart's tooltip around whatever the look's
  // tooltip.style is: the palette's ink on its surface, a pair it holds to 4.5:1.
  // Its `dark` is a dark tooltip in both modes: inverse in light, raised in dark.
  const asked = root.getAttribute("data-chart-tooltip");
  const dark = root.classList.contains("dark");
  const chartInverse = asked === "inverse" || (asked === "dark" && !dark);
  const chartRaised = asked === "dark" && dark;
  const inverse =
    chartInverse ||
    (!chartRaised && root.getAttribute("data-tooltip") === "inverse");
  const ground = chartInverse
    ? roles.ink
    : chartRaised
      ? roles["surface-raised"]
      : optional("mb-tooltip-ground", roles["surface-raised"]);
  const tooltip: TooltipLook = {
    ground,
    ink: chartInverse
      ? roles.surface
      : chartRaised
        ? roles.ink
        : optional("mb-tooltip-ink", roles.ink),
    // An inverse tooltip is its own edge; a raised one has the hairline.
    border: inverse ? ground : roles.border,
  };
  const axis = {
    axisLine: { lineStyle: { color: roles["chart-axis"] } },
    axisTick: { lineStyle: { color: roles["chart-axis"] } },
    axisLabel: { color: roles["chart-text"] },
    splitLine: { lineStyle: { color: roles["chart-grid"] } },
  };
  return {
    roles,
    categorical,
    tones,
    tooltip,
    band: {
      ground: optional("mb-warning-soft", roles.border),
    },
    lines: LINE_WIDTHS[bold ? "bold" : "regular"],
    font: read("font-text"),
    echarts: {
      color: categorical,
      backgroundColor: "transparent",
      textStyle: { color: roles["chart-text"], fontFamily: read("font-text") },
      legend: { textStyle: { color: roles["chart-text"] } },
      tooltip: {
        renderMode: "richText",
        ...tooltipColours(tooltip),
        // charts.tooltip's own tooltips have the control's round corners.
        ...(chartInverse || chartRaised
          ? { borderRadius: radius("--radius-control"), padding: [8, 12] }
          : {}),
      },
      categoryAxis: axis,
      valueAxis: axis,
      timeAxis: axis,
      // Solid markers in the line's own colour: a hollow one shows a white centre in dark.
      line: { symbol: "circle" },
    },
  };
}

// The last theme read and what the root looked like then: its attributes
// name the brand's choices and the shown theme, and palette.css answers by them.
let lastRead: { key: string; theme: ChartTheme } | undefined;

/**
 * The chart theme as the page shows it now, read once for every chart: each
 * read is a style lookup, and a page of many charts would pay it per chart.
 */
export function sharedChartTheme(
  root: Element = document.documentElement,
): ChartTheme {
  const key = [...root.attributes]
    .map(({ name, value }) => `${name}=${value}`)
    .join("\n");
  if (lastRead?.key !== key) lastRead = { key, theme: readChartTheme(root) };
  return lastRead.theme;
}

/** The chart theme, read again each time the shown theme changes; a chart re-initialises on a new one. */
export function useChartTheme(): ChartTheme {
  const shown = useShownTheme();
  return useMemo(() => sharedChartTheme(), [shown]);
}
