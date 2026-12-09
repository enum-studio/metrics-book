import type { Value } from "@metrics-book/charts/scenario";
import { useEffect, useRef } from "react";
import { echarts, type ChartOption } from "../../../charts/echarts";
import { useChartTheme } from "../../../charts/theme";

type Line = { name: string; values: readonly Value[] };

/**
 * The series' governed lines in the current role, solid, and one dashed
 * line per scenario in the categorical palette, so a reader tells the
 * governed numbers from the modelled ones.
 */
export function ScenarioChart({
  categories,
  series,
  scenarios,
  label,
}: {
  categories: readonly string[];
  series: readonly Line[];
  scenarios: readonly Line[];
  label: string;
}) {
  const target = useRef<HTMLDivElement>(null);
  const theme = useChartTheme();
  useEffect(() => {
    const element = target.current;
    if (!element) return;
    const chart = echarts.init(element, theme.echarts, { renderer: "svg" });
    const line = (entry: Line, color: string, dashed: boolean) => ({
      type: "line" as const,
      name: entry.name,
      data: [...entry.values],
      showSymbol: false,
      lineStyle: {
        width: dashed ? theme.lines.previous : theme.lines.current,
        type: dashed ? ("dashed" as const) : ("solid" as const),
        color,
      },
      itemStyle: { color },
    });
    const option: ChartOption = {
      animation: false,
      legend: { top: 0, left: 8, type: "scroll" },
      grid: { left: 8, right: 16, top: 40, bottom: 8, containLabel: true },
      tooltip: { trigger: "axis" },
      xAxis: { type: "category", data: [...categories] },
      yAxis: { type: "value", scale: true },
      series: [
        ...series.map((entry) => line(entry, theme.roles.current, false)),
        ...scenarios.map((entry, index) =>
          line(entry, theme.categorical[index] ?? theme.roles.ink, true),
        ),
      ],
    };
    chart.setOption(option);
    const observer = new ResizeObserver(() => {
      chart.resize();
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      chart.dispose();
    };
  }, [categories, series, scenarios, theme]);
  return (
    <div
      ref={target}
      className="mb-scenario-chart"
      role="img"
      aria-label={`The series by ${label}, with one dashed line per scenario`}
    />
  );
}
