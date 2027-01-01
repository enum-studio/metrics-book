import type { ValuesAnswer } from "@metrics-book/charts";
import { aqlLiteral } from "@metrics-book/charts/page-queries";
type Grain = ValuesAnswer["grain"];

const NUMBER = /^-?[0-9]+(\.[0-9]+)?([eE][-+]?[0-9]+)?$/u;
export const day = (date: Date) => date.toISOString().slice(0, 10);
export const addDays = (date: string, days: number) =>
  day(new Date(Date.parse(date) + days * 86_400_000));

export function bucketOf(date: string, grain: Grain, weekStart: number) {
  if (grain === "day") return date;
  if (grain === "month") return `${date.slice(0, 7)}-01`;
  return addDays(date, -((new Date(date).getUTCDay() - weekStart + 7) % 7));
}

/**
 * How many days back a week's comparison reads: whole weeks, so each week
 * meets one with the same weekdays. A year is a day or two more than 52 weeks,
 * and a week moved by it takes days of two weeks: a level read at the end of
 * each week would then be there twice. Last year is 52 weeks back, as on a page
 * (`yearEarlier` in page-filters.ts). The previous period is the fewest whole
 * weeks that hold it, so its weeks never reach into the view's own.
 */
export const weekShiftDays = (
  compare: ValuesAnswer["compare"],
  start: string,
  previousStart: string,
) =>
  compare === "last_year"
    ? 364
    : Math.ceil(
        (Date.parse(start) - Date.parse(previousStart)) / (7 * 86_400_000),
      ) * 7;

/** anfra answers every number as text: a decimal's digits or a double's shortest form. */
export function numeric(cell: unknown): string | null {
  if (cell === null || cell === undefined) return null;
  // A double divided by zero: no number the wire can carry, and no value to read.
  if (cell === "NaN" || cell === "Infinity" || cell === "-Infinity")
    return null;
  if (typeof cell !== "string" || !NUMBER.test(cell))
    throw new Error("A values query answered a cell that is not a number");
  return cell;
}

export function compared(
  { value, comparison }: { value: string | null; comparison: string | null },
  direction: string | undefined,
) {
  const change =
    value === null || comparison === null || Number(comparison) === 0
      ? null
      : (Number(value) - Number(comparison)) / Math.abs(Number(comparison));
  if (change === null) return { change, verdict: null };
  if (Math.abs(change) < 0.005) return { change, verdict: "flat" as const };
  if (direction !== "higher_is_better" && direction !== "lower_is_better")
    return { change, verdict: null };
  return {
    change,
    verdict:
      change > 0 === (direction === "higher_is_better")
        ? ("better" as const)
        : ("worse" as const),
  };
}

/**
 * A picked member as the AQL filter clause it stands for, or null when its text
 * holds a control character a pasted command could act on. The service sends
 * the member as a structured filter; the shown query writes it out, so the
 * query a reader copies is the query that ran.
 */
export function memberFilter(
  field: string,
  member: string | number | boolean | null,
): string | null {
  if (member === null) return `${field} is null`;
  const literal = aqlLiteral(member);
  return literal === null ? null : `${field} == ${literal}`;
}

/**
 * The one query of a view: each level's numbers are columns of the same rows.
 * A period's comparison and a total's have their own shift, since a week
 * compares with a week and the headline with the exact days. Without its
 * shift, a level has no comparison column.
 */
export function valuesAql(view: {
  metric: string;
  date: string;
  field: string | null;
  /** The totals' shift as an AQL interval: the exact period before. */
  shift: string | null;
  /** The periods' shift: the same, but whole weeks at the week grain. */
  rowShift: string | null;
  grain: Grain;
  start: string;
  end: string;
  /** One more filter clause, as memberFilter writes it. */
  filter?: string | null;
}) {
  const { metric, date, field, shift, rowShift } = view;
  const pair = (name: string, by: string | null, ...over: string[]) => {
    const value = over.length
      ? `${metric} | of_all(${over.join(", ")}, keep_filters: true)`
      : metric;
    return [
      `${name === "" ? "" : `${name}_`}value: ${value}`,
      ...(by === null
        ? []
        : [
            `${name === "" ? "" : `${name}_`}comparison: ${value} | relative_period(${date}, interval(${by}))`,
          ]),
    ];
  };
  const measures = [
    ...pair("", rowShift),
    ...(field === null
      ? []
      : [...pair("period", rowShift, field), ...pair("member", shift, date)]),
    ...pair("total", shift, date, ...(field === null ? [] : [field])),
  ];
  return `explore {
  dimensions {
    period: ${date} | ${view.grain}()${field === null ? "" : `,\n    member: ${field}`}
  }
  measures {
    ${measures.join(",\n    ")}
  }
  filters { ${date} >= @${view.start}, ${date} <= @${view.end}${view.filter ? `, ${view.filter}` : ""} }
  sorts { period asc }
}`;
}
