import { valuesOption, type NumberBrand } from "@metrics-book/charts";
import { useEffect, useRef } from "react";
import { echarts } from "../../charts/echarts";
import { onPoint } from "../../charts/select-point";
import { useChartTheme } from "../../charts/theme";
import type { Values } from "./queries";

export function ValuesChart({
  brand,
  answer,
  lines,
  memberName,
  onSelect,
}: {
  brand: NumberBrand;
  answer: Values;
  lines: boolean;
  /** A member as a person reads it. */
  memberName: (member: string) => string;
  /** Hears the first day of the step a reader clicks. */
  onSelect?: (start: string) => void;
}) {
  const target = useRef<HTMLDivElement>(null);
  const select = useRef(onSelect);
  useEffect(() => {
    select.current = onSelect;
  });
  const named = useRef(memberName);
  useEffect(() => {
    named.current = memberName;
  });
  const selectable = onSelect !== undefined;
  const theme = useChartTheme();
  useEffect(() => {
    const element = target.current;
    if (!element) return;
    const category = (index: number) => {
      const colour = theme.categorical[index];
      if (colour === undefined)
        throw new Error("The chart theme is missing a member colour");
      return colour;
    };
    const roles = {
      ...theme.roles,
      "cat-1": category(0),
      "cat-2": category(1),
      "cat-3": category(2),
      "cat-4": category(3),
      "cat-5": category(4),
      "cat-6": category(5),
      "cat-7": category(6),
      "cat-8": category(7),
    };
    const chart = echarts.init(element, theme.echarts, { renderer: "svg" });
    const draw = () => {
      chart.resize();
      chart.setOption(
        valuesOption(answer, roles, {
          brand,
          width: element.clientWidth,
          height: element.clientHeight,
          breakdownLines: lines,
          memberName: (member) => named.current(member),
          tooltipMode: "richText",
          tooltip: theme.tooltip,
        }),
        true,
      );
    };
    draw();
    const observer = new ResizeObserver(draw);
    observer.observe(element);
    const stopSelecting = selectable
      ? onPoint(chart, element, (index) => {
          const point = answer.series[0]?.points[index];
          if (point !== undefined && point.value !== null)
            select.current?.(point.start);
        })
      : undefined;
    return () => {
      stopSelecting?.();
      observer.disconnect();
      chart.dispose();
    };
  }, [answer, lines, theme, brand, selectable]);
  return (
    <div
      ref={target}
      data-values-chart
      role="img"
      aria-label="Metric values over time. Numbers are available through Download CSV."
      className="h-96 min-w-0"
    />
  );
}
