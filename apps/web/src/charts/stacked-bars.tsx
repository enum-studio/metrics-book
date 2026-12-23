import { useEffect, useRef } from "react";
import { echarts, type ChartOption } from "./echarts";
import { redrawOnResize } from "./resize";
import { useChartTheme } from "./theme";

export type Stack = { name: string; values: readonly number[] };

/**
 * Bars over the same categories, one series stacked on the next, each in the
 * categorical colour of its place in the list: a colour follows its series,
 * never its size. `label` is what a screen reader hears.
 */
export function StackedBars({
  categories,
  stacks,
  label,
}: {
  categories: readonly string[];
  stacks: readonly Stack[];
  label: string;
}) {
  const target = useRef<HTMLDivElement>(null);
  const theme = useChartTheme();
  useEffect(() => {
    const element = target.current;
    if (!element) return;
    const chart = echarts.init(element, theme.echarts, { renderer: "svg" });
    const option: ChartOption = {
      animation: false,
      color: [...theme.categorical],
      // eslint-disable-next-line @typescript-eslint/no-deprecated -- its successor measures the labels another way and moves the plot
      grid: { left: 8, right: 8, top: 12, bottom: 8, containLabel: true },
      tooltip: { trigger: "axis", axisPointer: { type: "shadow" } },
      xAxis: { type: "category", data: [...categories] },
      yAxis: { type: "value" },
      series: stacks.map((stack) => ({
        type: "bar" as const,
        name: stack.name,
        stack: "reads",
        data: [...stack.values],
      })),
    };
    chart.setOption(option);
    const observer = redrawOnResize(chart, element);
    return () => {
      observer.disconnect();
      chart.dispose();
    };
  }, [categories, stacks, theme]);
  return (
    <div
      ref={target}
      role="img"
      aria-label={label}
      data-stacked-bars
      className="h-56 min-w-0"
    />
  );
}
