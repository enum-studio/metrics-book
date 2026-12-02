export type ShellFilter = {
  name: string;
  kind: "period" | "compare" | "currency" | "dimension";
  dimension?: string;
  default?: unknown;
};
export type QueryInput = {
  filters: {
    field: string;
    operator: string;
    values: (string | boolean)[];
    modifier?: string;
    aggregation?: string;
  }[];
  conditions: { expr: string }[];
  sorts: { field: string; direction: "asc" | "desc" }[];
  dateDrills: { field: string; grain: string }[];
};

export const PERIODS = [
  "today",
  "yesterday",
  "week_to_date",
  "month_to_date",
  "quarter_to_date",
  "year_to_date",
  "last_7_days",
  "last_30_days",
  "last_month",
  "last_quarter",
  "last_year",
] as const;
export const COMPARES = ["prior_period", "prior_year", "none"] as const;
export const WEEK_DAYS = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
] as const;

export type Period = (typeof PERIODS)[number];
export type Compare = (typeof COMPARES)[number];
/** Inclusive calendar dates, YYYY-MM-DD. */
export type Range = { start: string; end: string };

/**
 * What the URL holds of the filter bar: one key per filter name, text for a
 * period, a comparison or a currency, a list of values for a dimension.
 */
export type FilterSearch = Readonly<Record<string, string | string[]>>;

export type PageFilters = {
  period: Period;
  compare: Compare;
  currency: string | null;
  /** The chosen values of each dimension filter, by filter name. */
  dimensions: Record<string, string[]>;
  range: Range;
  /** The comparison range, or null for "none". */
  comparison: Range | null;
  /** The dimension filters, as the query service's `input`. */
  input: QueryInput;
};

const DAY = 86_400_000;
const date = (value: string) => new Date(`${value}T00:00:00Z`);
const iso = (value: Date) => value.toISOString().slice(0, 10);
const addDays = (value: string, days: number) =>
  iso(new Date(date(value).getTime() + days * DAY));
/** A month step that stops at the month's last day: 31 March less a month is 28 February. */
function addMonths(value: string, months: number) {
  const at = date(value);
  const target = new Date(
    Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + months, 1),
  );
  const last = new Date(
    Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
  ).getUTCDate();
  target.setUTCDate(Math.min(at.getUTCDate(), last));
  return iso(target);
}
const blockStart = (value: string, months: number) => {
  const at = date(value);
  const month = at.getUTCMonth() - (at.getUTCMonth() % months);
  return iso(new Date(Date.UTC(at.getUTCFullYear(), month, 1)));
};

/** A period's range and how its prior period steps back: whole days, or calendar months. */
type Shape = {
  start: string;
  end: string;
  step: { days: number } | { months: number; full: boolean };
};

function shape(period: Period, today: string, weekStart: number): Shape {
  const rolling = (length: number, end = today): Shape => ({
    start: addDays(end, 1 - length),
    end,
    step: { days: length },
  });
  const toDate = (months: number): Shape => ({
    start: blockStart(today, months),
    end: today,
    step: { months, full: false },
  });
  const last = (months: number): Shape => {
    const start = addMonths(blockStart(today, months), -months);
    return {
      start,
      end: addDays(addMonths(start, months), -1),
      step: { months, full: true },
    };
  };
  switch (period) {
    case "today":
      return rolling(1);
    case "yesterday":
      return rolling(1, addDays(today, -1));
    case "week_to_date": {
      const back = (date(today).getUTCDay() - weekStart + 7) % 7;
      return {
        start: addDays(today, -back),
        end: today,
        step: { days: 7 },
      };
    }
    case "month_to_date":
      return toDate(1);
    case "quarter_to_date":
      return toDate(3);
    case "year_to_date":
      return toDate(12);
    case "last_7_days":
      return rolling(7);
    case "last_30_days":
      return rolling(30);
    case "last_month":
      return last(1);
    case "last_quarter":
      return last(3);
    case "last_year":
      return last(12);
  }
}

function shifted(base: Shape, compare: Exclude<Compare, "none">): Range {
  const { step } = base;
  if (compare === "prior_period" && "days" in step)
    return {
      start: addDays(base.start, -step.days),
      end: addDays(base.end, -step.days),
    };
  const back =
    compare === "prior_year" ? 12 : "months" in step ? step.months : 0;
  const start = addMonths(base.start, -back);
  return {
    start,
    end:
      "months" in step && step.full
        ? addDays(addMonths(start, step.months), -1)
        : addMonths(base.end, -back),
  };
}

const oneOf = <T extends string>(allowed: readonly T[], value: unknown) =>
  allowed.find((each) => each === value);
const text = (value: unknown) =>
  typeof value === "string" && value !== "" ? value : undefined;
const list = (value: string | string[] | undefined) =>
  (Array.isArray(value) ? value : value === undefined ? [] : [value]).filter(
    (each) => each !== "",
  );

/**
 * The one place a filter bar's URL becomes the query service's input.
 *
 * - The period and comparison ranges are calendar dates for the metric's
 *   dataset date (`values.date` of semantic/metric_values.yml, the field the
 *   metric values service filters on); `rangeFilter` writes them as AQL.
 * - A week starts on the brand's `week_starts`.
 * - A dimension filter is a query `filters` entry with the `is` operator.
 * - The query service has no currency input: currency is returned for the
 *   caller to label, and no query changes with it.
 *
 * A key the URL leaves out or mistypes reads as the shell's default.
 */
export function pageFilters(
  filters: readonly ShellFilter[],
  search: FilterSearch,
  context: {
    today: string;
    weekStarts: string;
    /** The page's `filters` list: a filter it leaves out reads its default, whatever the URL says. */
    shown?: readonly string[];
  },
): PageFilters {
  const asked = (filter: ShellFilter | undefined) =>
    filter === undefined ||
    (context.shown !== undefined && !context.shown.includes(filter.name))
      ? undefined
      : search[filter.name];
  const named = (kind: ShellFilter["kind"]) =>
    filters.find((filter) => filter.kind === kind);
  const read = <T extends string>(
    kind: "period" | "compare",
    allowed: readonly T[],
    otherwise: T,
  ): T => {
    const filter = named(kind);
    return (
      oneOf(allowed, asked(filter)) ??
      oneOf(allowed, filter?.default) ??
      otherwise
    );
  };
  const period = read("period", PERIODS, "month_to_date");
  const compare = read("compare", COMPARES, "prior_period");
  const currencyFilter = named("currency");
  const currency =
    currencyFilter === undefined
      ? null
      : (text(asked(currencyFilter)) ?? text(currencyFilter.default) ?? null);
  const dimensions: Record<string, string[]> = {};
  const input: QueryInput = {
    filters: [],
    conditions: [],
    sorts: [],
    dateDrills: [],
  };
  for (const filter of filters) {
    if (filter.kind !== "dimension" || filter.dimension === undefined) continue;
    const values = list(asked(filter));
    dimensions[filter.name] = values;
    if (values.length > 0)
      input.filters.push({ field: filter.dimension, operator: "is", values });
  }
  const base = shape(
    period,
    context.today,
    WEEK_DAYS.findIndex((day) => day === context.weekStarts),
  );
  return {
    period,
    compare,
    currency,
    dimensions,
    range: { start: base.start, end: base.end },
    comparison: compare === "none" ? null : shifted(base, compare),
    input,
  };
}

/**
 * A guide's period (G4): a guide has no filter bar, so it reads the last 90
 * days to today against the same days a year before.
 */
export function guideRanges(today: string): {
  range: Range;
  comparison: Range;
} {
  const base: Shape = {
    start: addDays(today, -89),
    end: today,
    step: { days: 90 },
  };
  return {
    range: { start: base.start, end: base.end },
    comparison: shifted(base, "prior_year"),
  };
}

/** The AQL `filters` entries that hold a metric to a range of its dataset's date field. */
export const rangeFilter = (field: string, range: Range) =>
  `${field} >= @${range.start}, ${field} <= @${range.end}`;

const GRAINS = ["day", "week", "month"] as const;

export function trendGrain(
  input: unknown,
  range: Range,
): "day" | "week" | "month" {
  const explicit = GRAINS.find((grain) => grain === input);
  const days =
    (Date.parse(range.end) - Date.parse(range.start)) / 86_400_000 + 1;
  return explicit ?? (days > 730 ? "month" : days > 90 ? "week" : "day");
}
