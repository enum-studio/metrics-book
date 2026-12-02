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
  "ink",
  "border",
] as const;
type Role = (typeof ROLE_NAMES)[number];

export type ChartTheme = {
  roles: Readonly<Record<Role, string>>;
  /** cat-1 to cat-8, in order: a colour follows its entity, and the list is never cycled. */
  categorical: readonly string[];
  /** The ECharts theme object for echarts.init, built from the roles above. */
  echarts: Record<string, unknown>;
};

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
  const axis = {
    axisLine: { lineStyle: { color: roles["chart-axis"] } },
    axisTick: { lineStyle: { color: roles["chart-axis"] } },
    axisLabel: { color: roles["chart-text"] },
    splitLine: { lineStyle: { color: roles["chart-grid"] } },
  };
  return {
    roles,
    categorical,
    echarts: {
      color: categorical,
      backgroundColor: "transparent",
      textStyle: { color: roles["chart-text"], fontFamily: read("font-text") },
      legend: { textStyle: { color: roles["chart-text"] } },
      tooltip: {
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
