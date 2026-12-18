import type { ValuesAnswer } from "@metrics-book/charts";
import {
  pointDays,
  unfinishedStep,
  type PageFilters,
  type TrendGrain,
} from "@metrics-book/charts/page-filters";
import { calendarDate } from "../shell/dates";

/** The step of a line that holds only part of its days, and how its date says so. */
export type ToDate = {
  category: string;
  /** Follows the step's own date: "to date", "to 30 Nov 2026", "only" or "(1 of 7 days)". */
  words: string;
};

/** A date as a person reads it, with the words of the step it may be the start of. */
export const withToDate = (
  date: string,
  category: string,
  toDate: ToDate | undefined,
) => (toDate?.category === category ? `${date} ${toDate.words}` : date);

/**
 * The last step of a metric's values where the api marks it as not whole. Its
 * data can end before today, as for a metric that matures after 90 days. Where
 * it ends on the step's own first day, a day is whole and says nothing, and a
 * week, already written as that day, says "only".
 */
export function valuesToDate(
  { to, grain, series }: Pick<ValuesAnswer, "to" | "grain" | "series">,
  today: string,
): ToDate | undefined {
  const last = series.find((each) => each.name === "current")?.points.at(-1);
  if (last?.partial !== true) return undefined;
  const category = last.start;
  if (to >= today) return { category, words: "to date" };
  if (to === category && grain === "day") return undefined;
  const oneDay = to === category && grain === "week";
  return { category, words: oneDay ? "only" : `to ${calendarDate(to)}` };
}

/**
 * The last of a trend's steps when the page's period ends before the step
 * does. A period that is over draws whole steps (`wholeSteps`), so a step cut
 * short is only left where the period holds no whole one: it says how many of
 * its days it holds.
 */
export function lastToDate(
  steps: readonly { date: string }[],
  grain: TrendGrain,
  filters: Pick<PageFilters, "period" | "range">,
): ToDate | undefined {
  const category = steps.at(-1)?.date;
  if (category === undefined) return undefined;
  const unfinished = unfinishedStep(category, grain, filters);
  if (unfinished === null) return undefined;
  if (unfinished === "running") return { category, words: "to date" };
  const days = (range: { start: string; end: string }) =>
    Math.round((Date.parse(range.end) - Date.parse(range.start)) / 86_400_000) +
    1;
  const held = days(pointDays(category, { grain, range: filters.range }));
  const whole = days(
    pointDays(category, {
      grain,
      range: { start: "0001-01-01", end: "9999-12-31" },
    }),
  );
  return { category, words: `(${String(held)} of ${String(whole)} days)` };
}
