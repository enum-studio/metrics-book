export type ShellFilter = {
  name: string;
  kind: "period" | "compare" | "currency" | "dimension";
  dimension?: string;
  default?: unknown;
  /** The page keeps this dimension on its bar, with or without a value. */
  show?: "always" | undefined;
  /** The page reads nothing until this dimension has a value: one, or one or more. */
  needed?: "one" | "several" | undefined;
  /** Where a needed filter's values are listed, when the reader may query it. */
  choices?: { dataset: string } | undefined;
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
 * period, a comparison or a currency, a list of values for a dimension. A
 * dimension with no value, `country=` or an empty list, is one the reader
 * cleared: it filters nothing, where a missing key reads the shell's default.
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
  /** The brand's `week_starts`, where a week begins. */
  weekStarts: string;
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

/** The value a dimension filter opens on, as the address would hold it; none without a default. */
export const dimensionDefault = ({
  kind,
  default: value,
}: ShellFilter): string[] =>
  kind === "dimension" &&
  (typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean")
    ? list(String(value))
    : [];

/**
 * The needed filters a search leaves open: one with no value, or with several
 * where the page takes one. Until there is none the page reads nothing, so the
 * screen, the page read, the exports and the previews all ask here.
 */
export const openFilters = <T extends ShellFilter>(
  filters: readonly T[],
  search: FilterSearch,
): T[] =>
  filters.filter((filter) => {
    if (filter.needed === undefined) return false;
    const asked = search[filter.name];
    const values = asked === undefined ? dimensionDefault(filter) : list(asked);
    return (
      values.length === 0 || (filter.needed === "one" && values.length > 1)
    );
  });

/**
 * The one place a filter bar's URL becomes the query service's input.
 *
 * - The period and comparison ranges are calendar dates for the metric's
 *   dataset date (`values.date` of semantic/metric_values.yml, the field the
 *   metric values service filters on); `rangeFilter` writes them as AQL.
 * - A week starts on the brand's `week_starts`.
 * - A dimension filter is a query `filters` entry with the `is` operator.
 * - A dimension's default holds only where the page lists the filter (`shown`),
 *   so no page is narrowed by a filter its reader can neither see nor clear.
 * - The query service has no currency input: currency is returned for the
 *   caller to label, and no query changes with it.
 *
 * A key the URL leaves out or mistypes reads as the shell's default; a
 * dimension named with no value is cleared, not left out.
 */
export function pageFilters(
  filters: readonly ShellFilter[],
  search: FilterSearch,
  context: {
    today: string;
    weekStarts: string;
    /**
     * The page's `filters` list: a filter it leaves out reads its default,
     * whatever the URL says, and a dimension it leaves out filters nothing.
     */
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
    const chosen = asked(filter);
    const values =
      chosen !== undefined
        ? list(chosen)
        : context.shown?.includes(filter.name) === true
          ? dimensionDefault(filter)
          : [];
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
    weekStarts: context.weekStarts,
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
export type TrendGrain = (typeof GRAINS)[number];

export function trendGrain(input: unknown, range: Range): TrendGrain {
  const explicit = GRAINS.find((grain) => grain === input);
  const days =
    (Date.parse(range.end) - Date.parse(range.start)) / 86_400_000 + 1;
  return explicit ?? (days > 730 ? "month" : days > 90 ? "week" : "day");
}

/** What a trend reads: its grain, its range and the range its comparison line reads, or null. */
export type TrendRanges = {
  grain: TrendGrain;
  range: Range;
  comparison: Range | null;
};

const monthStart = (value: string) => `${value.slice(0, 8)}01`;
const monthEnd = (value: string) =>
  addDays(addMonths(monthStart(value), 1), -1);
/**
 * A range a year earlier. A week steps back 52 weeks, so each of its weeks
 * starts on the same weekday; a whole month's last day steps back to that
 * month's last day, so February 2024 keeps its 29th.
 */
function yearEarlier(range: Range, grain: TrendGrain): Range {
  if (grain === "week")
    return { start: addDays(range.start, -364), end: addDays(range.end, -364) };
  const end = addMonths(range.end, -12);
  return {
    start: addMonths(range.start, -12),
    end:
      grain === "month" && range.end === monthEnd(range.end)
        ? monthEnd(end)
        : end,
  };
}

/**
 * The one place a trend's ranges are decided (docs/specs/2026-12-07-trend-window.md),
 * so the page read's planner, the Markdown export and the browser ask the
 * same queries.
 *
 * - Without `window`, a trend reads the page's period at its grain
 *   (`trendGrain`).
 * - With `window` and `grain`, it reads that many steps of its grain. The
 *   last step holds the page period's last day and ends on it; a week starts
 *   on the brand's `week_starts`.
 * - A month trend compares its own range a year earlier, whatever the page's
 *   comparison. A windowed day or week trend compares the window a year
 *   earlier under `prior_year`, or moved back by its own length under
 *   `prior_period`. A day or week trend without a window compares the page's
 *   comparison range.
 * - With the page comparing nothing, the comparison is null. The block's own
 *   `compare: false` is its caller's to honour.
 */
export function trendRanges(
  inputs: Readonly<Record<string, unknown>>,
  page: Pick<PageFilters, "range" | "comparison" | "compare" | "weekStarts">,
): TrendRanges {
  const grain = trendGrain(inputs.grain, page.range);
  const explicit = GRAINS.some((each) => each === inputs.grain);
  const { window } = inputs;
  const steps =
    explicit &&
    typeof window === "number" &&
    Number.isInteger(window) &&
    window >= 2 &&
    window <= 60
      ? window
      : null;
  const { end } = page.range;
  let range = page.range;
  if (steps !== null) {
    const weekStart = WEEK_DAYS.findIndex((day) => day === page.weekStarts);
    const start =
      grain === "day"
        ? addDays(end, 1 - steps)
        : grain === "week"
          ? addDays(
              end,
              -((date(end).getUTCDay() - weekStart + 7) % 7) - 7 * (steps - 1),
            )
          : addMonths(monthStart(end), 1 - steps);
    range = { start, end };
  }
  if (page.comparison === null) return { grain, range, comparison: null };
  if (grain === "month")
    return { grain, range, comparison: yearEarlier(range, grain) };
  if (steps === null) return { grain, range, comparison: page.comparison };
  if (page.compare === "prior_year")
    return { grain, range, comparison: yearEarlier(range, grain) };
  const length = grain === "week" ? 7 * steps : steps;
  return {
    grain,
    range,
    comparison: {
      start: addDays(range.start, -length),
      end: addDays(range.end, -length),
    },
  };
}

/** The last day of a trend's step, given the day it starts on. */
const stepEnd = (step: string, grain: TrendGrain) => {
  const start = step.slice(0, 10);
  return grain === "day"
    ? start
    : addDays(grain === "week" ? addDays(start, 7) : addMonths(start, 1), -1);
};

/** The periods that ended before today; every other one holds today. */
const ENDED: readonly Period[] = [
  "yesterday",
  "last_month",
  "last_quarter",
  "last_year",
];

/**
 * Whether a step holds only part of its days: `running` where it holds today,
 * `cut` where a period that is over ends inside it, else null. Today counts as
 * part of a day, so a step that ends today is still running.
 */
export function unfinishedStep(
  step: string,
  grain: TrendGrain,
  { period, range }: Pick<PageFilters, "period" | "range">,
): "running" | "cut" | null {
  const end = stepEnd(step, grain);
  const running = !ENDED.includes(period);
  if (end < range.end || (end === range.end && !running)) return null;
  return running ? "running" : "cut";
}

/** The comparison line's name where a person reads it: "Last year" when the trend compares a year earlier. */
export const trendComparisonName = (grain: TrendGrain, compare: Compare) =>
  grain === "month" || compare === "prior_year"
    ? "Last year"
    : "Previous period";

/**
 * An entity's key as one segment of its page's path: a slash is written
 * `%2F`, since the path is split on slashes, and a percent sign `%25`, so a
 * key that holds the text `%2F` keeps it. The path is not a URL yet: whoever
 * builds one encodes it once, as the router does.
 */
export const keySegment = (key: string) =>
  key.replaceAll("%", "%25").replaceAll("/", "%2F");

/** The key a path segment names, as `keySegment` wrote it. */
export const segmentKey = (segment: string) =>
  segment.replace(/%2F|%25/giu, (escape) => (escape === "%25" ? "%" : "/"));

/** The path a `link` opens for one row: `stores/[store]` and `AE:12` give `stores/AE:12`. */
export const entityPagePath = (link: string, key: string) =>
  link.replace(/\[[^\]]+\]/u, () => keySegment(key));
