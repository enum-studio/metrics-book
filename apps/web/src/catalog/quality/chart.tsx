import { useEffect, useMemo, useRef } from "react";
import { echarts, type ChartOption } from "../../charts/echarts";
import { useChartTheme, type ChartTheme } from "../../charts/theme";
import { points, weekLabel, type Week } from "./queries";

/**
 * Each line's look, fixed to what it stands for, never to its rank: a colour
 * from the palette's categorical roles, and a width and dash of its own, so
 * the lines read apart without colour too. The legend's swatches draw the
 * same in quality.css.
 */
export const LINE_LOOK = {
  score: { cat: 0, width: 2.5, dash: "solid" },
  documentation: { cat: 1, width: 1.5, dash: "dashed" },
  metric: { cat: 0, width: 2.5, dash: "solid" },
  model: { cat: 1, width: 2, dash: "dashed" },
  dataset: { cat: 2, width: 2, dash: "dotted" },
  source: { cat: 3, width: 1.5, dash: [8, 3, 2, 3] },
  page: { cat: 4, width: 1.5, dash: [3, 3] },
} as const satisfies Record<
  string,
  { cat: number; width: number; dash: "solid" | "dashed" | "dotted" | number[] }
>;
export type LineKey = keyof typeof LINE_LOOK;

export type QualityLine = {
  key: LineKey;
  name: string;
  history: readonly Week[];
  pick: (week: Week) => number;
};

/** Every week any line holds, in order: a week without data is left out by the api, so lines can differ. */
export function chartWeeks(lines: readonly QualityLine[]): string[] {
  return [
    ...new Set(lines.flatMap((line) => line.history.map((week) => week.week))),
  ].sort();
}

/** The weeks the chart's axis holds, ending at the current week. */
export const AXIS_WEEKS = 13;
const WEEK_MS = 7 * 24 * 3600 * 1000;

const dayOf = (week: string) => Date.parse(`${week}T00:00:00Z`);

/** The Monday, in UTC, of the week a moment falls in. */
function mondayOf(moment: number): number {
  const day = new Date(moment);
  const sinceMonday = (day.getUTCDay() + 6) % 7;
  return (
    Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate()) -
    sinceMonday * 24 * 3600 * 1000
  );
}

/**
 * The 13 Mondays ending at the current week's Monday in UTC, oldest first, so a
 * stale score shows as a gap at the right; empty when no line has a point.
 */
export function axisWeeks(lines: readonly QualityLine[]): string[] {
  const latest = chartWeeks(lines).at(-1);
  if (latest === undefined) return [];
  const end = Math.max(dayOf(latest), mondayOf(Date.now()));
  return Array.from({ length: AXIS_WEEKS }, (_, index) =>
    new Date(end - (AXIS_WEEKS - 1 - index) * WEEK_MS)
      .toISOString()
      .slice(0, 10),
  );
}

/** What a merged mark says on hover. No pull request is named: the api knows only that one landed. */
export const MERGED_NOTE = "A merged pull request moved the score this week";

/** The weeks a merged pull request moved the score, as the api marks them. */
export function mergedWeeks(history: readonly Week[]): string[] {
  return history.filter((week) => week.merged).map((week) => week.week);
}

export function qualityChartOption(
  lines: readonly QualityLine[],
  merged: readonly string[],
  theme: ChartTheme,
): ChartOption {
  const weeks = axisWeeks(lines);
  const all = lines.flatMap((line) => line.history.map(line.pick));
  const low = Math.max(0, Math.floor((Math.min(100, ...all) - 5) / 10) * 10);
  return {
    animation: false,
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- its successor measures the labels another way and moves the plot
    grid: { left: 8, right: 16, top: 16, bottom: 8, containLabel: true },
    tooltip: {
      trigger: "axis",
      valueFormatter: (value) =>
        typeof value === "number" ? points(value) : "",
    },
    xAxis: {
      type: "category",
      data: weeks,
      boundaryGap: false,
      axisLabel: { formatter: (value: string) => weekLabel(value) },
    },
    yAxis: { type: "value", min: low, max: 100, interval: 10 },
    series: lines.map((line, index) => {
      const look = LINE_LOOK[line.key];
      const colour = theme.categorical[look.cat];
      // A point sits where its week falls on the axis; a week the api has no point for stays empty.
      const byWeek = new Map(
        line.history.map((week) => [week.week, line.pick(week)]),
      );
      const placed = weeks.filter((week) => byWeek.has(week)).length;
      return {
        type: "line" as const,
        name: line.name,
        data: weeks.map((week) => byWeek.get(week) ?? null),
        connectNulls: true,
        showSymbol: placed < weeks.length,
        symbolSize: 6,
        lineStyle: {
          width: look.width,
          type: look.dash === "solid" ? "solid" : look.dash,
          color: colour,
        },
        itemStyle: { color: colour },
        ...(index === 0 && merged.length > 0
          ? {
              markLine: {
                silent: false,
                symbol: "none",
                label: { show: false },
                tooltip: { trigger: "item" as const, formatter: MERGED_NOTE },
                lineStyle: {
                  color: theme.roles.ink,
                  type: "dotted" as const,
                  width: 1,
                },
                data: merged.map((week) => ({ xAxis: week })),
              },
            }
          : {}),
      };
    }),
  };
}

/** The score over the weeks the api holds, each line named in a legend with its latest value. */
export function QualityChart({
  lines,
  merged,
  label,
}: {
  lines: readonly QualityLine[];
  merged: readonly string[];
  label: string;
}) {
  const weeks = chartWeeks(lines);
  const first = weeks[0];
  const target = useRef<HTMLDivElement>(null);
  const theme = useChartTheme();
  const option = useMemo(
    () => qualityChartOption(lines, merged, theme),
    [lines, merged, theme],
  );
  const drawn = weeks.length >= 2;
  useEffect(() => {
    const element = target.current;
    if (!element || !drawn) return;
    const chart = echarts.init(element, theme.echarts, { renderer: "svg" });
    chart.setOption(option);
    const observer = new ResizeObserver(() => {
      chart.resize();
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      chart.dispose();
    };
  }, [option, theme, drawn]);
  return (
    <div className="min-w-0">
      {drawn ? (
        <div
          ref={target}
          role="img"
          aria-label={label}
          data-quality-chart
          className="h-56 min-w-0 md:h-64"
        />
      ) : (
        <p className="text-ink-secondary" data-quality-short>
          {first === undefined ? "" : `Scored since ${weekLabel(first)}. `}
          The chart starts after two weeks.
        </p>
      )}
      <ul aria-label="Legend" className="quality-legend">
        {lines.map((line) => {
          const last = line.history.at(-1);
          return (
            <li key={line.key}>
              <span
                aria-hidden="true"
                className={`quality-swatch quality-line-${line.key}`}
              />
              {line.name}
              {last !== undefined && (
                <strong className="tabular-nums">
                  {points(line.pick(last))}
                </strong>
              )}
            </li>
          );
        })}
        {merged.length > 0 && (
          <li>
            <span aria-hidden="true" className="quality-swatch quality-merge" />
            {MERGED_NOTE}
          </li>
        )}
      </ul>
    </div>
  );
}
