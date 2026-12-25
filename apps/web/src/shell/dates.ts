import { dateTimeFormat, formatResultCell } from "@metrics-book/charts";
import type { TrendGrain } from "@metrics-book/charts/page-filters";

/** Timestamps belong to the viewer's local day; metric dates stay calendar dates. */
export function localDay(value: string | Date): string {
  const date = new Date(value);
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}

export function dayHeading(value: string, now = new Date()): string {
  if (localDay(value) === localDay(now)) return "Today";
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (localDay(value) === localDay(yesterday)) return "Yesterday";
  // Built each time, as localDay reads the zone each time: a kept formatter
  // would keep the zone it was built in.
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(new Date(value));
}

/** A moment inside a sentence: "today at 14:05", "on 2 Nov 2026 at 14:05". */
export function momentWords(value: string, now = new Date()): string {
  const day = dayHeading(value, now);
  const time = new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(value));
  const near = day === "Today" || day === "Yesterday";
  return `${near ? day.toLowerCase() : `on ${day}`} at ${time}`;
}

/** The whole moment by the reader's own clock, with its zone: "2 Nov 2026, 14:05 CET". */
export const fullMoment = (value: string) =>
  new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short",
  }).format(new Date(value));

export function calendarDate(value: string, grain: TrendGrain = "day"): string {
  const day = formatResultCell(value, { semantic_type: "date" });
  if (grain === "year") return day.slice(0, 4);
  if (grain === "quarter")
    return `Q${String(Math.ceil(Number(day.slice(5, 7)) / 3))} ${day.slice(0, 4)}`;
  return dateTimeFormat("en-GB", {
    day: grain === "month" ? undefined : "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${day}T00:00:00Z`));
}

const STORED_DAY = /^\d{4}-\d{2}-\d{2}$/u;

/**
 * How a block writes the dates of one column of values, for display alone:
 * queries, filters, links, addresses, sorting and the CSV keep the stored
 * value. Null when the column is not all dates.
 *
 * The wire names no grain for a field, only that it is a date, so the grain
 * is read from the values, and only where they are `groups`: a table's row
 * field, a pivot's rows or columns. Two or more different values, all the
 * first of a month, are months there ("Jan 2026", as a trend's axis writes
 * it): groups by day would not stop on the 1st each time. One value alone can
 * be a day, and a fact about a row, such as a contract's start, is a day even
 * when each happens to be a 1st. Quarters and years are not told apart from months,
 * since Jan, Apr, Jul and Oct (or every Jan) are months too, and a guess that
 * says "2026" for a month is worse than "Jan 2026". Any other date is a plain
 * date, as the filter bar writes one ("7 Sept 2026"). An empty value is left
 * as it is.
 */
export function dateWords(
  values: Iterable<unknown>,
  { groups }: { groups: boolean },
): ((value: string) => string) | null {
  let month = groups;
  const seen = new Set<string>();
  for (const value of values) {
    if (value === null || value === undefined || value === "") continue;
    if (typeof value !== "string" || !STORED_DAY.test(value)) return null;
    seen.add(value);
    if (!value.endsWith("-01")) month = false;
  }
  if (seen.size === 0) return null;
  const grain = month && seen.size > 1 ? "month" : "day";
  return (value) =>
    STORED_DAY.test(value) && !Number.isNaN(Date.parse(value))
      ? calendarDate(value, grain)
      : value;
}

export function periodLabel({
  start,
  end,
}: {
  start: string;
  end: string;
}): string {
  const first = new Date(`${start}T00:00:00Z`);
  const next = new Date(`${end}T00:00:00Z`);
  const monthEnd = new Date(first);
  monthEnd.setUTCMonth(monthEnd.getUTCMonth() + 1);
  if (first.getUTCDate() === 1 && next.getTime() === monthEnd.getTime())
    return dateTimeFormat("en-GB", {
      month: "long",
      year: "numeric",
      timeZone: "UTC",
    }).format(first);
  next.setUTCDate(next.getUTCDate() - 1);
  const last = next.toISOString().slice(0, 10);
  if (start === last) return calendarDate(start);
  const sameYear = first.getUTCFullYear() === next.getUTCFullYear();
  const sameMonth = sameYear && first.getUTCMonth() === next.getUTCMonth();
  const from = sameMonth
    ? String(first.getUTCDate())
    : sameYear
      ? dateTimeFormat("en-GB", {
          day: "numeric",
          month: "short",
          timeZone: "UTC",
        }).format(first)
      : calendarDate(start);
  return `${from} to ${calendarDate(last)}`;
}

const UTC_DATE_TIME = new Intl.DateTimeFormat("en-GB", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "UTC",
});

/** A recorded moment, the same for every viewer: "27 Nov 2026, 15:09 UTC". */
export function utcDateTime(value: string | Date): string {
  return `${UTC_DATE_TIME.format(new Date(value))} UTC`;
}
