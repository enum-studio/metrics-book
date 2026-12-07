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
  /** The current and comparison lines' widths in px, from the brand's charts.line. */
  lines: { current: number; previous: number };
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
  // An inverse tooltip is the palette's ink on its surface, turned around: the
  // same pair the palette holds to 4.5:1.
  const inverse = root.getAttribute("data-chart-tooltip") === "inverse";
  const axis = {
    axisLine: { lineStyle: { color: roles["chart-axis"] } },
    axisTick: { lineStyle: { color: roles["chart-axis"] } },
    axisLabel: { color: roles["chart-text"] },
    splitLine: { lineStyle: { color: roles["chart-grid"] } },
  };
  return {
    roles,
    categorical,
    lines: LINE_WIDTHS[bold ? "bold" : "regular"],
    echarts: {
      color: categorical,
      backgroundColor: "transparent",
      textStyle: { color: roles["chart-text"], fontFamily: read("font-text") },
      legend: { textStyle: { color: roles["chart-text"] } },
      tooltip: inverse
        ? {
            renderMode: "richText",
            backgroundColor: roles.ink,
            borderColor: roles.ink,
            borderRadius: radius("--radius-control"),
            padding: [8, 12],
            textStyle: { color: roles.surface },
          }
        : {
            renderMode: "richText",
            backgroundColor: roles["surface-raised"],
            borderColor: roles.border,
            textStyle: { color: roles.ink },
          },
      categoryAxis: axis,
      valueAxis: axis,
      timeAxis: axis,
      // Solid markers in the line's own colour: a hollow one shows a white centre in dark.
      line: { symbol: "circle" },
    },
  };
}

/** The chart theme, read again each time the shown theme changes; a chart re-initialises on a new one. */
export function useChartTheme(): ChartTheme {
  const shown = useShownTheme();
  return useMemo(() => readChartTheme(), [shown]);
}
