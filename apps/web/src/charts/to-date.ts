import type { ValuesAnswer } from "@metrics-book/charts";
import {
  heldDays,
  unfinishedWords,
  type StepPage,
  type TrendGrain,
} from "@metrics-book/charts/page-filters";
import { calendarDate } from "../shell/dates";

/** The step of a line that holds only part of its days, and how its date says so. */
export type ToDate = {
  category: string;
  /** Follows the step's own date: "to date", "to 30 Nov 2026", "only" or "(1 of 7 days)". */
  words: string;
  /** The first unfinished step, where a source days behind leaves several. */
  from?: string;
};

/** Whether a step holds a day that is not complete, so no change can be shown of it. */
export const isUnfinished = (date: string, toDate: ToDate | undefined) =>
  toDate !== undefined && date >= (toDate.from ?? toDate.category);

/** Every step of a line that is not whole: at most its first and its last. */
export type PartSteps = ToDate | readonly ToDate[] | undefined;

export const partSteps = (steps: PartSteps): readonly ToDate[] =>
  steps === undefined ? [] : "category" in steps ? [steps] : steps;

/** A date as a person reads it, with the words of the step it may be the start of. */
export function withToDate(date: string, category: string, steps: PartSteps) {
  const part = partSteps(steps).find((step) => step.category === category);
  return part === undefined ? date : `${date} ${part.words}`;
}

/**
 * The steps of a metric's values that the api marks as not whole. A window of
 * days, such as the last 90, can begin inside its first week or month, which
 * then says how many of its days it holds, as a trend's does.
 */
export function valuesPartSteps(
  answer: Pick<ValuesAnswer, "from" | "to" | "grain" | "series">,
): readonly ToDate[] {
  const points =
    answer.series.find((each) => each.name === "current")?.points ?? [];
  const first = points[0];
  const last = valuesToDate(answer);
  const cut =
    first?.partial === true &&
    points.length > 1 &&
    first.start.slice(0, 10) < answer.from;
  return [
    ...(cut
      ? [
          {
            category: first.start,
            words: heldDays(first.start, answer.grain, {
              start: answer.from,
              end: answer.to,
            }),
          },
        ]
      : []),
    ...(last === undefined ? [] : [last]),
  ];
}

/**
 * The last step of a metric's values where the api marks it as not whole, with
 * the last complete day it holds. That can be long before today, as for a
 * metric that matures after 90 days. Where it is the step's own first day, a
 * day is whole and says nothing, and a week, already written as that day, says
 * "only".
 */
export function valuesToDate({
  to,
  grain,
  series,
}: Pick<ValuesAnswer, "to" | "grain" | "series">): ToDate | undefined {
  const last = series.find((each) => each.name === "current")?.points.at(-1);
  if (last?.partial !== true) return undefined;
  const category = last.start;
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
  filters: StepPage,
): ToDate | undefined {
  const category = steps.at(-1)?.date;
  if (category === undefined) return undefined;
  const words = unfinishedWords(category, grain, filters);
  if (words === null) return undefined;
  const from = steps.find(
    ({ date }) => unfinishedWords(date, grain, filters) !== null,
  )?.date;
  return {
    category,
    words,
    ...(from !== undefined && from !== category && { from }),
  };
}
