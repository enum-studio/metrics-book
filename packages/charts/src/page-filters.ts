export type ShellFilter = {
  name: string;
  kind: "period" | "compare" | "currency" | "dimension";
  dimension?: string;
  default?: unknown;
  /** The page keeps this dimension on its bar, with or without a value. */
  show?: "always" | undefined;
  /** The page reads nothing until this dimension has a value: one, or one or more. */
  needed?: "one" | "several" | undefined;
  /** A reader picks one value at a time; none still means all. */
  pick?: "one" | undefined;
  /** False where the filter's list is never narrowed by the other chosen filters. */
  narrowed?: boolean | undefined;
  /** The filter this one is under: it never narrows that one, nor anything above it. */
  under?: string | undefined;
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
 * The days a page's numbers run on, in the project's time zone (`brand.time_zone`).
 * The api works them out once from when each source was last read
 * (apps/api/src/services/data-days.ts) and sends them with the page, so the
 * screen, the exports, `get_page` and the previews compare the same days.
 */
export type DataDays = {
  /** The day it is. */
  today: string;
  /** The last complete day of every metric not in `late`. Absent: the day before `today`. */
  through?: string | undefined;
  /** The last complete day of each metric with a source that is behind, by `dataset.metric`. */
  late?: Readonly<Record<string, string>> | undefined;
};

/** A metric's name in `DataDays.late` and across the api. */
export const metricKey = ({
  dataset,
  metric,
}: {
  dataset: string;
  metric: string;
}) => `${dataset}.${metric}`;

/** The last complete day of a number, or of a block: that of the metric whose sources are furthest behind. */
export function lastCompleteDay(
  days: DataDays,
  metrics: readonly string[] = [],
): string {
  const through = days.through ?? addDays(days.today, -1);
  return metrics.reduce((day, metric) => {
    const own =
      days.late !== undefined && Object.hasOwn(days.late, metric)
        ? days.late[metric]
        : undefined;
    return own !== undefined && own < day ? own : day;
  }, through);
}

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
  /** The period's days. One that is running ends today, which is not over. */
  range: Range;
  /**
   * Said where the period to date holds no complete day on this page, so
   * `range` is the whole week, month, quarter or year before it: "January has
   * no complete day yet, so this is December." `period` keeps the name the
   * reader chose.
   */
  steppedBack?: string | undefined;
  /** The comparison range: as many whole days, or null for "none" and with `soFar`. */
  comparison: Range | null;
  /**
   * The complete days of `range`, where that is not all of it. A change is the
   * value over these days on the value over `comparison`, never the shown
   * number on it: an unfinished day is not set against a whole one.
   */
  whole?: Range | undefined;
  /**
   * The period holds no complete day yet, as in `today`, or for a block whose
   * own source is behind: it compares with nothing.
   */
  soFar?: boolean | undefined;
  /**
   * The period's own days, where `range` holds only its complete ones: the
   * numbers are set against a plan (`plannedMetrics`), and a plan already holds
   * all of a day that has only begun. With no complete day `range` ends before
   * it starts, so it reads nothing.
   */
  asked?: Range | undefined;
  /**
   * The metrics of a block that it sets against a plan, by `dataset.metric`.
   * Empty where the block has such metrics and keeps its own days.
   */
  planned?: readonly string[] | undefined;
  /** The last complete day behind these numbers. */
  through?: string | undefined;
  /** The days this was worked out from, for a block whose sources are behind (`filtersFor`). */
  days?: DataDays | undefined;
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
const minDay = (one: string, other: string) => (other < one ? other : one);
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

/** The whole week, month, quarter or year before the one a shape is in. */
function before({ start, step }: Shape): Shape {
  const end = addDays(start, -1);
  return "months" in step
    ? {
        start: addMonths(start, -step.months),
        end,
        step: { ...step, full: true },
      }
    : { start: addDays(start, -step.days), end, step };
}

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
  const last = (months: number) => before(toDate(months));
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

const weekDay = (weekStarts: string) =>
  WEEK_DAYS.findIndex((day) => day === weekStarts);

/** How a period to date names the one that holds a day; a week has no name. */
const NAMES: Partial<Record<Period, (day: string) => string>> = {
  // In English whatever the brand's locale, as the sentence around it is.
  month_to_date: (day) =>
    new Intl.DateTimeFormat("en-GB", {
      month: "long",
      timeZone: "UTC",
    }).format(date(day)),
  quarter_to_date: (day) =>
    `Q${String(Math.ceil(Number(day.slice(5, 7)) / 3))}`,
  year_to_date: (day) => day.slice(0, 4),
};

/**
 * Why a page on a period to date covers the one before it: none of the page's
 * days of it is complete. Undefined where it covers the period itself.
 */
function steppedBackWords(
  period: Period,
  days: DataDays,
  weekStarts: string,
): string | undefined {
  const name = NAMES[period];
  if (name === undefined && period !== "week_to_date") return undefined;
  const { start } = shape(period, days.today, weekDay(weekStarts));
  if (lastCompleteDay(days) >= start) return undefined;
  const [asked, shown] =
    name === undefined
      ? ["This week", "last week"]
      : [name(start), name(addDays(start, -1))];
  return `${asked} has no complete day yet, so this is ${shown}.`;
}

/**
 * The one rule for the days of a period and of what it compares with.
 *
 * - The number covers the period with today so far.
 * - The change compares complete days only: `whole` is the period to the last
 *   complete day, and `comparison` the same days before it. The two are set
 *   against each other, so an unfinished day never meets a whole one. A period
 *   that is over is cut the same way while a source has not brought its last
 *   days.
 * - A week, month, quarter or year to date without a complete day, as on its
 *   first day, is the whole one before it, compared as `last_month` is, and
 *   a whole week with the week 52 weeks earlier, as its chart is. The
 *   page's own day decides that, once for every block (`steppedBackWords`), so
 *   a late source never puts one number in another month than its neighbours.
 *   It steps back once: loads that are later still cut it as any past period.
 * - Any other period without a complete day, and `today`, compares with nothing.
 *
 * `through` is the last complete day of what reads the numbers: the page, or a
 * block whose source is behind it.
 */
function periodRanges(
  {
    period,
    compare,
    weekStarts,
    steppedBack,
  }: Pick<PageFilters, "period" | "compare" | "weekStarts" | "steppedBack">,
  today: string,
  through: string,
): Pick<PageFilters, "range" | "comparison" | "whole"> & {
  soFar: boolean;
  through: string;
} {
  const named = shape(period, today, weekDay(weekStarts));
  const base = steppedBack === undefined ? named : before(named);
  const { start, end } = base;
  const range = { start, end };
  if (period === "today" || through < start)
    return { range, comparison: null, whole: undefined, soFar: true, through };
  const cut: Shape =
    through >= end
      ? base
      : {
          start,
          end: through,
          step:
            "months" in base.step ? { ...base.step, full: false } : base.step,
        };
  const comparison =
    compare === "none"
      ? null
      : compare === "prior_year" &&
          period === "week_to_date" &&
          steppedBack !== undefined
        ? yearEarlier(cut, "week")
        : shifted(cut, compare);
  return {
    range,
    comparison,
    whole:
      comparison === null || cut.end === end
        ? undefined
        : { start, end: cut.end },
    soFar: false,
    through,
  };
}

/** The part of a page's filters that its days follow from. */
export type PeriodFilters = Pick<
  PageFilters,
  | "period"
  | "compare"
  | "weekStarts"
  | "range"
  | "steppedBack"
  | "comparison"
  | "whole"
  | "soFar"
  | "asked"
  | "planned"
  | "through"
  | "days"
>;

const PLAN = "plan_";
const VARIANCE = "plan_variance_of_";
const nameOf = (metric: string) => metric.slice(metric.indexOf(".") + 1);
const datasetOf = (metric: string) => metric.slice(0, metric.indexOf("."));
/**
 * The metric a plan is for, by the names the standard gives them
 * (docs/standards/naming.md): `plan_orders` and `plan_variance_of_orders` are
 * of `orders`. Any other metric is its own.
 */
const actualOf = (name: string) =>
  name.startsWith(VARIANCE)
    ? name.slice(VARIANCE.length)
    : name.startsWith(PLAN)
      ? name.slice(PLAN.length)
      : name;

/** The metrics among these that a plan or a gap is of: those of its own dataset, else of any. */
function actualsOf(metric: string, among: readonly string[]): string[] {
  const actual = actualOf(nameOf(metric));
  const named = among.filter((each) => nameOf(each) === actual);
  const own = named.filter((each) => datasetOf(each) === datasetOf(metric));
  return own.length > 0 ? own : named;
}

/**
 * The metrics among these (`dataset.metric`) that are set against a plan: a
 * plan's variance always, and a metric and its plan where both are there. A
 * plan alone is compared with nothing.
 */
export function plannedMetrics(metrics: readonly string[]): string[] {
  const planned = new Set<string>();
  for (const metric of metrics) {
    const name = nameOf(metric);
    const actual = actualOf(name);
    if (actual === name) continue;
    const actuals = actualsOf(metric, metrics);
    if (
      actuals.length > 0 ||
      metrics.some((each) => nameOf(each) === VARIANCE + actual)
    )
      for (const each of [metric, ...actuals]) planned.add(each);
  }
  return metrics.filter((metric) => planned.has(metric));
}

/**
 * The metrics whose sources say how far these are complete. A plan is written
 * ahead, so when it was last loaded says nothing about the days it is for: the
 * metric it is for decides, also where the block does not draw it.
 */
export function decidingDays(
  metrics: readonly string[],
  planned: readonly string[],
): string[] {
  const all = [...new Set([...metrics, ...planned])];
  return metrics.flatMap((metric) => {
    const actual = actualOf(nameOf(metric));
    if (actual === nameOf(metric) || !planned.includes(metric)) return [metric];
    const drawn = actualsOf(metric, all);
    return drawn.length > 0 ? drawn : [`${datasetOf(metric)}.${actual}`];
  });
}

/**
 * A page's filters for one number or one block, by the metrics it draws
 * (`dataset.metric`): the page's own, or with a change over fewer days when a
 * source of one of them is behind. Numbers set against a plan hold complete
 * days only, so the actual, the plan and the gap cover the same ones. Which
 * they are says the block (`planned`, none for one with days of its own), and
 * where it says nothing, their names.
 */
export function filtersFor<T extends PeriodFilters>(
  filters: T,
  metrics: readonly string[],
): T {
  const planned = filters.planned ?? plannedMetrics(metrics);
  const own = daysFor(filters, decidingDays(metrics, planned));
  return metrics.some((metric) => planned.includes(metric))
    ? completeDays(own, metrics)
    : own;
}

/**
 * Whether a metric is a plan, or the gap to one, in a table whose period has no
 * complete day yet. The table then shows the day so far and leaves these cells
 * empty: a plan already holds all of that day.
 */
export const plansWait = (
  { asked, planned, soFar }: Pick<PageFilters, "asked" | "planned" | "soFar">,
  metric: string,
): boolean =>
  soFar === true &&
  asked === undefined &&
  planned?.includes(metric) === true &&
  actualOf(nameOf(metric)) !== nameOf(metric);

/** The filters with the day of the slowest source of these metrics. */
function daysFor<T extends PeriodFilters>(
  filters: T,
  metrics: readonly string[],
): T {
  const { days } = filters;
  // No metric settles no day: a list of figures has one for each of them.
  if (days?.late === undefined || metrics.length === 0) return filters;
  const through = lastCompleteDay(days, metrics);
  return {
    ...filters,
    ...(through !== lastCompleteDay(days) &&
      periodRanges(filters, days.today, through)),
    // Its day is settled: a figure inside the block has the block's.
    days: { today: days.today, through },
  };
}

/**
 * The filters with their numbers over complete days only, for numbers set
 * against a plan. A metric keeps its number so far where the period has no
 * complete day yet; its plan and the gap then hold nothing.
 */
function completeDays<T extends PeriodFilters>(
  filters: T,
  metrics: readonly string[],
): T {
  const { range, through, soFar } = filters;
  if (filters.asked !== undefined || through === undefined) return filters;
  if (soFar !== true && through >= range.end) return filters;
  if (
    soFar === true &&
    metrics.every((metric) => actualOf(nameOf(metric)) === nameOf(metric))
  )
    return filters;
  return {
    ...filters,
    range: { start: range.start, end: through },
    asked: range,
    whole: undefined,
  };
}

/** The value a change is worked out from: the shown one, or that of its complete days where it holds more. */
export const changeBase = <T>({ value, whole }: { value: T; whole?: T }): T =>
  whole === undefined ? value : whole;

/** The days with only the metrics `kept` in `late`. */
export function daysOf(
  days: DataDays,
  kept: (metric: string) => boolean,
): DataDays {
  if (days.late === undefined) return days;
  const { late, ...rest } = days;
  const own = Object.entries(late).filter(([metric]) => kept(metric));
  return own.length === 0 ? rest : { ...rest, late: Object.fromEntries(own) };
}

/** A page's filters with only the metrics `kept` in `days.late`. */
export const withDaysOf = <T extends PeriodFilters>(
  filters: T,
  kept: (metric: string) => boolean,
): T =>
  filters.days?.late === undefined
    ? filters
    : { ...filters, days: daysOf(filters.days, kept) };

const oneOf = <T extends string>(allowed: readonly T[], value: unknown) =>
  allowed.find((each) => each === value);
const text = (value: unknown) =>
  typeof value === "string" && value !== "" ? value : undefined;
const list = (value: string | string[] | undefined) =>
  (Array.isArray(value) ? value : value === undefined ? [] : [value]).filter(
    (each) => each !== "",
  );

/** The one value of a period, a comparison or a currency: alone or in a list of one. */
const one = (value: string | string[] | undefined) => {
  const values = list(value);
  return values.length === 1 ? values[0] : undefined;
};

/** The names a period or a comparison may take; none for the other kinds. */
export const filterChoices = ({
  kind,
}: Pick<ShellFilter, "kind">): readonly string[] | undefined =>
  kind === "period" ? PERIODS : kind === "compare" ? COMPARES : undefined;

/**
 * Whether a page reads this value of a filter: `pageFilters` takes its default
 * for a period or comparison it has no name for. No value at all is read, as
 * the default. A dimension's values only the data knows.
 */
export function readsFilter(
  filter: Pick<ShellFilter, "kind">,
  value: string | string[],
): boolean {
  const choices = filterChoices(filter);
  if (choices === undefined || list(value).length === 0) return true;
  const named = one(value);
  return named !== undefined && choices.includes(named);
}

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
 * The filters a search leaves open: a needed one with no value, or with several
 * where the page takes one, and a `pick: one` filter with several. Until there
 * is none the page reads nothing, so the screen, the page read, the exports and
 * the previews all ask here.
 */
export const openFilters = <T extends ShellFilter>(
  filters: readonly T[],
  search: FilterSearch,
): T[] =>
  filters.filter((filter) => {
    const one = filter.needed === "one" || filter.pick === "one";
    if (filter.needed === undefined && !one) return false;
    const asked = search[filter.name];
    const values = asked === undefined ? dimensionDefault(filter) : list(asked);
    return values.length === 0
      ? filter.needed !== undefined
      : one && values.length > 1;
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
 * dimension named with no value is cleared, not left out. So an old address
 * still opens on a screen. The api refuses what it would leave out here
 * (apps/api/src/services/page-filter-refusals.ts).
 */
export function pageFilters(
  filters: readonly ShellFilter[],
  search: FilterSearch,
  context: DataDays & {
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
    // Prefer a control on this page. With none shown, the first shell
    // declaration still supplies the default even when its value is absent.
    const filter =
      filters.find(
        (entry) => entry.kind === kind && context.shown?.includes(entry.name),
      ) ?? named(kind);
    return (
      oneOf(allowed, one(asked(filter))) ??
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
      : (one(asked(currencyFilter)) ?? text(currencyFilter.default) ?? null);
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
  const { today, through, late, weekStarts } = context;
  const days: DataDays = { today, through, late };
  const steppedBack = steppedBackWords(period, days, weekStarts);
  return {
    period,
    compare,
    currency,
    dimensions,
    ...periodRanges(
      { period, compare, weekStarts, steppedBack },
      today,
      lastCompleteDay(days),
    ),
    steppedBack,
    input,
    weekStarts,
    days,
  };
}

/**
 * A guide's period (G4): a guide has no filter bar, so it reads the 90 days
 * to the figure's last complete day against the same days a year before.
 */
export function guideRanges(
  days: DataDays,
  metrics: readonly string[] = [],
): {
  range: Range;
  comparison: Range;
  /** Its days are its own and all complete, whatever the page's period holds. */
  whole: undefined;
  steppedBack: undefined;
} {
  const end = lastCompleteDay(days, metrics);
  const base: Shape = {
    start: addDays(end, -89),
    end,
    step: { days: 90 },
  };
  return {
    range: { start: base.start, end: base.end },
    comparison: shifted(base, "prior_year"),
    whole: undefined,
    steppedBack: undefined,
  };
}

/** The AQL `filters` entries that hold a metric to a range of its dataset's date field. */
export const rangeFilter = (field: string, range: Range) =>
  `${field} >= @${range.start}, ${field} <= @${range.end}`;

/** The steps a page file may draw a trend in (page.schema.json). */
const GRAINS = ["day", "week", "month"] as const;
/** The steps a reader may draw one in, finest first. */
export const TREND_GRAINS = [...GRAINS, "quarter", "year"] as const;
export type TrendGrain = (typeof TREND_GRAINS)[number];

/** The step the page's author draws a trend in: the page file's `grain`, or one that fits the period. */
function authorGrain(input: unknown, range: Range): TrendGrain {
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
/** The months in a step of whole months, or null for a day or a week. */
const MONTHS = {
  day: null,
  week: null,
  month: 1,
  quarter: 3,
  year: 12,
} satisfies Record<TrendGrain, number | null>;

/** The first day of the step that holds a day. A week starts on the brand's `week_starts`. */
function stepStart(value: string, grain: TrendGrain, weekStarts: string) {
  if (grain === "day") return value;
  const months = MONTHS[grain];
  if (months !== null) return blockStart(value, months);
  return addDays(
    value,
    -((date(value).getUTCDay() - weekDay(weekStarts) + 7) % 7),
  );
}

/** How many steps a range touches, its first and last ones counted whole. */
function stepsIn(range: Range, grain: TrendGrain, weekStarts: string) {
  const first = stepStart(range.start, grain, weekStarts);
  const last = stepStart(range.end, grain, weekStarts);
  const months = MONTHS[grain];
  if (months === null)
    return (
      Math.round((Date.parse(last) - Date.parse(first)) / DAY) /
        (grain === "week" ? 7 : 1) +
      1
    );
  const month = (value: string) =>
    Number(value.slice(0, 4)) * 12 + Number(value.slice(5, 7));
  return (month(last) - month(first)) / months + 1;
}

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
      MONTHS[grain] !== null && range.end === monthEnd(range.end)
        ? monthEnd(end)
        : end,
  };
}

type TrendPage = Pick<
  PageFilters,
  | "period"
  | "range"
  | "steppedBack"
  | "comparison"
  | "compare"
  | "weekStarts"
  | "soFar"
  | "through"
  | "asked"
>;
type TrendInputs = Readonly<Record<string, unknown>>;

/** The steps of a trend's own `window`, or null where it draws the page's period. */
function windowSteps({ grain, window }: TrendInputs): number | null {
  return GRAINS.some((each) => each === grain) &&
    typeof window === "number" &&
    Number.isInteger(window) &&
    window >= 2 &&
    window <= 60
    ? window
    : null;
}

/** The days a trend draws as its author set it: the page's period, or its own window. */
function authorRange(inputs: TrendInputs, page: TrendPage): Range {
  const steps = windowSteps(inputs);
  if (steps === null) return page.range;
  const grain = authorGrain(inputs.grain, page.range);
  const { end } = page.range;
  const last = stepStart(end, grain, page.weekStarts);
  const months = MONTHS[grain];
  return {
    start:
      months === null
        ? addDays(last, (1 - steps) * (grain === "week" ? 7 : 1))
        : addMonths(last, (1 - steps) * months),
    end,
  };
}

/**
 * The days a trend draws at one step. A period that is over draws whole steps
 * only (`wholeSteps`); a window ends on the last whole one and counts back
 * from there. A step the reader chose keeps the author's days, and a window
 * then starts where that step starts, so its first point is whole.
 */
function rangeAt(
  inputs: TrendInputs,
  page: TrendPage,
  grain: TrendGrain,
): Range {
  if (windowSteps(inputs) === null) return wholeSteps(page.range, grain, page);
  const end = wholeEnd(page.range.end, grain, page);
  const range = authorRange(inputs, { ...page, range: { ...page.range, end } });
  return { start: stepStart(range.start, grain, page.weekStarts), end };
}

/** A chart reads well between these many points. */
const FEWEST_POINTS = 3;
const MOST_POINTS = 120;

/** The points a trend would have at one step. */
const pointsAt = (inputs: TrendInputs, page: TrendPage, grain: TrendGrain) =>
  stepsIn(rangeAt(inputs, page, grain), grain, page.weekStarts);

/** Whether a trend can be drawn at another step than its author's. */
const changesStep = (inputs: TrendInputs) =>
  inputs.grain_switch !== false && inputs.draw === undefined;

/** The steps other than the author's that a trend reads well at. */
function readableSteps(inputs: TrendInputs, page: TrendPage): TrendGrain[] {
  const finest = TREND_GRAINS.findIndex((each) => each === inputs.finest_grain);
  return TREND_GRAINS.filter((grain, index) => {
    const points = pointsAt(inputs, page, grain);
    return index >= finest && points >= FEWEST_POINTS && points <= MOST_POINTS;
  });
}

/** A trend's steps are those of the whole period, also where its numbers hold complete days only. */
const wholePeriod = (page: TrendPage): TrendPage =>
  page.asked === undefined
    ? page
    : { ...page, range: page.asked, asked: undefined };

/**
 * The step a trend opens on: its author's. Where the page's period gives that
 * fewer than three points, such as seven days by month, it is the finest step
 * the trend offers that gives three or more, and the author's where none does.
 * A `window` holds the number of points its author chose, so it stays.
 */
export function trendGrain(
  inputs: TrendInputs,
  filters: TrendPage,
): TrendGrain {
  const page = wholePeriod(filters);
  const own = authorGrain(inputs.grain, page.range);
  if (
    !changesStep(inputs) ||
    windowSteps(inputs) !== null ||
    pointsAt(inputs, page, own) >= FEWEST_POINTS
  )
    return own;
  return readableSteps(inputs, page)[0] ?? own;
}

/**
 * The steps a reader may draw a trend in, finest first
 * (docs/decisions/pages.md, "A reader chooses a chart's step"). The author's
 * own is always one of them; another is offered where the chart would have a
 * readable number of points and no metric of it is kept coarser
 * (`finest_grain`, which mb build writes from metric_values.yml). A trend with
 * `grain_switch: false`, or drawn by the project's script, offers its
 * author's step alone.
 */
export function trendSteps(
  inputs: TrendInputs,
  filters: TrendPage,
): TrendGrain[] {
  const page = wholePeriod(filters);
  const own = authorGrain(inputs.grain, page.range);
  if (!changesStep(inputs)) return [own];
  const readable = readableSteps(inputs, page);
  return TREND_GRAINS.filter(
    (grain) => grain === own || readable.includes(grain),
  );
}

type TrendSections = readonly {
  blocks: readonly Readonly<Record<string, unknown>>[];
}[];

/**
 * The filter key that holds a reader's step for each trend of a page, by its
 * block's place (`1.0`, section then block, as `data-block-id` holds it). It
 * stands in the page's address, a saved view and the `filters` of a read or
 * an export.
 *
 * A key names a trend by its first metric, `trend.net_sales.grain`, so it
 * holds the same chart after its author adds or moves a section. Trends that
 * share a first metric are numbered in page order, the second
 * `trend.net_sales.2.grain`: turning those round turns their names round.
 */
export function trendGrainKeys(
  sections: TrendSections,
): Record<string, string> {
  const seen = new Map<string, number>();
  const keys: Record<string, string> = {};
  for (const [section, { blocks }] of sections.entries())
    for (const [block, { trend }] of blocks.entries()) {
      const metric = (
        trend as { metrics?: readonly { metric?: unknown }[] } | undefined
      )?.metrics?.[0]?.metric;
      if (typeof metric !== "string") continue;
      const count = (seen.get(metric) ?? 0) + 1;
      seen.set(metric, count);
      keys[`${String(section)}.${String(block)}`] =
        `trend.${metric}${count === 1 ? "" : `.${String(count)}`}.grain`;
    }
  return keys;
}
export const isTrendGrainKey = (key: string) => /^trend\..+\.grain$/u.test(key);

/** The step a value names, alone or as a list of one, as `mb page export --filter` sends it. */
const trendGrainOf = (value: unknown): TrendGrain | undefined => {
  const one: unknown =
    Array.isArray(value) && value.length === 1 ? value[0] : value;
  return TREND_GRAINS.find((each) => each === one);
};

/** Every trend's step an address, a saved view or a kept block holds; any other key is left out. */
export const trendGrains = (
  search: Readonly<Record<string, unknown>>,
): Record<string, TrendGrain> =>
  Object.fromEntries(
    Object.entries(search).flatMap(([key, value]) => {
      const grain = isTrendGrainKey(key) ? trendGrainOf(value) : undefined;
      return grain === undefined ? [] : [[key, grain] as const];
    }),
  );

/** A trend's inputs with the step a reader asks for; `trendRanges` takes it where the trend offers it. */
export const withTrendGrain = <T extends TrendInputs>(
  inputs: T,
  chosen: unknown,
): T => {
  const grain = trendGrainOf(chosen);
  return grain === undefined ? inputs : { ...inputs, shown_grain: grain };
};

/** A page's sections with each trend at the step `search` asks for. */
export const withTrendGrains = <
  Block extends Readonly<Record<string, unknown>>,
  Section extends { blocks: Block[] },
>(
  sections: readonly Section[],
  search: FilterSearch,
): Section[] => {
  const keys = trendGrainKeys(sections);
  return sections.map((section, at) => ({
    ...section,
    blocks: section.blocks.map((block, index) => {
      const key = keys[`${String(at)}.${String(index)}`];
      const chosen = key === undefined ? undefined : search[key];
      return chosen === undefined
        ? block
        : {
            ...block,
            trend: withTrendGrain(block.trend as TrendInputs, chosen),
          };
    }),
  }));
};

/** The steps in `search` that the page's trends offer: what an export takes. */
export const offeredTrendGrains = (
  sections: TrendSections,
  search: Readonly<Record<string, unknown>>,
  page: TrendPage,
): Record<string, TrendGrain> => {
  const chosen = trendGrains(search);
  return Object.fromEntries(
    Object.entries(trendGrainKeys(sections)).flatMap(([place, key]) => {
      const [section = -1, block = -1] = place.split(".").map(Number);
      const trend = sections[section]?.blocks[block]?.trend as TrendInputs;
      const grain = chosen[key];
      return grain !== undefined && trendSteps(trend, page).includes(grain)
        ? [[key, grain] as const]
        : [];
    }),
  );
};

/** One of the dimensions a table's rows can be split by: the fields its own table would have. */
export type TableSplit = {
  /** `model.field`, which also names the split in an address. */
  rows: string;
  /** The button's text when the page gives one. */
  button?: string;
  label?: string;
  link?: string;
  /** The page filter a press on a row of this split sets, as `filter` on a table. */
  filter?: string;
  dataset?: string;
  dates?: "all" | "rows";
  /** The finer dimension this split's rows fold out into (`tableBreakdown`). */
  breakdown?: { by: string; kind: "one" | "several" };
};

/** The splits a table offers as buttons, the one it opens on first; none for a table of one dimension. */
export const tableSplitsOf = (
  inputs: Readonly<Record<string, unknown>> | undefined,
): readonly TableSplit[] =>
  Array.isArray(inputs?.splits) ? (inputs.splits as TableSplit[]) : [];

/** The split a value names, alone or as a list of one; undefined when the table has none by that name. */
const splitOf = (
  inputs: Readonly<Record<string, unknown>>,
  chosen: unknown,
): TableSplit | undefined => {
  const one: unknown =
    Array.isArray(chosen) && chosen.length === 1 ? chosen[0] : chosen;
  return tableSplitsOf(inputs).find(({ rows }) => rows === one);
};

/**
 * A table's inputs at the split a reader chose: its rows, label, link, click
 * filter, dataset, date notice and breakdown belong to the split. A value
 * the table does not offer leaves it at its first split, which is how its
 * inputs arrive.
 */
export function withTableSplit<T extends Readonly<Record<string, unknown>>>(
  inputs: T,
  chosen: unknown,
): T {
  const split = splitOf(inputs, chosen);
  if (split === undefined || split.rows === inputs.rows) return inputs;
  const { rows, label, link, filter, dataset, dates, breakdown } = split;
  const ofSplit = { rows, label, link, filter, dataset, dates, breakdown };
  const own = Object.fromEntries(
    Object.entries(ofSplit).filter(([, value]) => value !== undefined),
  );
  const table = Object.fromEntries(
    Object.entries(inputs).filter(([key]) => !Object.hasOwn(ofSplit, key)),
  );
  return { ...table, ...own } as unknown as T;
}

/**
 * The filter key that holds a reader's split for each table that offers
 * several, by its block's place, as `trendGrainKeys` names a trend's step. A
 * key names a table by its first split, `table.orders.country.by`; tables that
 * open on the same one are numbered in page order.
 */
export function tableSplitKeys(
  sections: TrendSections,
): Record<string, string> {
  const seen = new Map<string, number>();
  const keys: Record<string, string> = {};
  for (const [section, { blocks }] of sections.entries())
    for (const [block, { table }] of blocks.entries()) {
      const inputs = table as Readonly<Record<string, unknown>> | undefined;
      const [first] = tableSplitsOf(inputs);
      if (first === undefined) continue;
      const count = (seen.get(first.rows) ?? 0) + 1;
      seen.set(first.rows, count);
      keys[`${String(section)}.${String(block)}`] =
        typeof inputs?.split_key === "string"
          ? inputs.split_key
          : `table.${first.rows}${count === 1 ? "" : `.${String(count)}`}.by`;
    }
  return keys;
}
export const isTableSplitKey = (key: string) => /^table\..+\.by$/u.test(key);

/** Every table's split an address, a saved view or a kept block holds; any other key is left out. */
const tableSplits = (
  search: Readonly<Record<string, unknown>>,
): Record<string, string> =>
  Object.fromEntries(
    Object.entries(search).flatMap(([key, value]) => {
      const one: unknown =
        Array.isArray(value) && value.length === 1 ? value[0] : value;
      return isTableSplitKey(key) &&
        typeof one === "string" &&
        /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)?$/u.test(one)
        ? [[key, one] as const]
        : [];
    }),
  );

/**
 * What a reader chose on the page's own blocks, beside its filters: a trend's
 * step (`trend.net_sales.grain`) and a table's split
 * (`table.orders.country.by`). Both stand in the page's address, a saved view
 * and the `filters` of a read or an export, under a key that names the block.
 */
export const blockChoiceKeys = (
  sections: TrendSections,
): Record<string, string> => ({
  ...trendGrainKeys(sections),
  ...tableSplitKeys(sections),
});
export const isBlockChoiceKey = (key: string) =>
  isTrendGrainKey(key) || isTableSplitKey(key);
export const blockChoices = (
  search: Readonly<Record<string, unknown>>,
): Record<string, string> => ({
  ...trendGrains(search),
  ...tableSplits(search),
});

/** A page's sections with each block as `search` asks for it. */
export const withBlockChoices = <
  Block extends Readonly<Record<string, unknown>>,
  Section extends { blocks: Block[] },
>(
  sections: readonly Section[],
  search: FilterSearch,
): Section[] => {
  const keys = tableSplitKeys(sections);
  return withTrendGrains(sections, search).map((section, at) => ({
    ...section,
    blocks: section.blocks.map((block, index) => {
      const key = keys[`${String(at)}.${String(index)}`];
      const chosen = key === undefined ? undefined : search[key];
      return chosen === undefined
        ? block
        : {
            ...block,
            table: withTableSplit(
              block.table as Readonly<Record<string, unknown>>,
              chosen,
            ),
          };
    }),
  }));
};

/** The choices in `search` that the page's blocks offer: what an export takes. */
export const offeredBlockChoices = (
  sections: TrendSections,
  search: Readonly<Record<string, unknown>>,
  page: TrendPage,
): Record<string, string> => {
  const chosen = tableSplits(search);
  return {
    ...offeredTrendGrains(sections, search, page),
    ...Object.fromEntries(
      Object.entries(tableSplitKeys(sections)).flatMap(([place, key]) => {
        const [section = -1, block = -1] = place.split(".").map(Number);
        const table = sections[section]?.blocks[block]?.table as Readonly<
          Record<string, unknown>
        >;
        const split = splitOf(table, chosen[key]);
        return split === undefined ? [] : [[key, split.rows] as const];
      }),
    ),
  };
};

/**
 * The one place a trend's ranges are decided (docs/specs/2026-12-07-trend-window.md),
 * so the page read's planner, the Markdown export and the browser ask the
 * same queries.
 *
 * - Without `window`, a trend reads the page's period at its grain, or at a
 *   finer one where that gives fewer than three points (`trendGrain`).
 * - With `window` and `grain`, it reads that many steps of its grain. The
 *   last step holds the page period's last day; over a period that is over it
 *   is the last step that is whole (`wholeEnd`). A week starts on the brand's
 *   `week_starts`.
 * - A step the reader chose (`withTrendGrain`) is taken where the trend offers
 *   it (`trendSteps`); it draws the same days.
 * - A month, quarter or year trend compares its own range a year earlier,
 *   whatever the page's comparison, and so does one that opens by month. A windowed day or week trend compares the window a year earlier
 *   under `prior_year`, or moved back by its own length under
 *   `prior_period`. A day or week trend without a window compares the page's
 *   comparison range, but whole weeks of a period that is over compare with as
 *   many whole weeks (`weeksBack`).
 * - A day trend the reader draws by week compares as a windowed one does:
 *   whole weeks back, so each week meets one with as many days.
 * - The comparison line ends with the last complete day (`through`), so the
 *   unfinished last step of the line is not set against a whole one.
 * - Set against a plan (`asked`), every line ends with that day.
 * - With the page comparing nothing, the comparison is null. The block's own
 *   `compare: false` is its caller's to honour.
 */
export function trendRanges(
  inputs: TrendInputs,
  filters: TrendPage,
): TrendRanges {
  const ranges = rangesOver(inputs, wholePeriod(filters));
  if (filters.asked === undefined) return ranges;
  const { start, end } = ranges.range;
  return {
    ...ranges,
    range: { start, end: minDay(end, filters.range.end) },
  };
}

function rangesOver(inputs: TrendInputs, page: TrendPage): TrendRanges {
  const own = trendGrain(inputs, page);
  const grain =
    (inputs.shown_grain === undefined
      ? undefined
      : trendSteps(inputs, page).find((each) => each === inputs.shown_grain)) ??
    own;
  // The comparison follows the days drawn.
  const range = rangeAt(inputs, page, grain);
  const windowed = windowSteps(inputs) !== null;
  // The comparison line stops with the last complete day, as a change does. A
  // window still has complete days where the page's period has none.
  const { through = range.end } = page;
  const done = { start: range.start, end: minDay(range.end, through) };
  if (
    done.end < done.start ||
    (page.comparison === null &&
      !(windowed && page.soFar === true && page.compare !== "none"))
  )
    return { grain, range, comparison: null };
  if (MONTHS[grain] !== null || MONTHS[own] !== null)
    return { grain, range, comparison: yearEarlier(done, grain) };
  if (page.comparison !== null && !windowed && grain === "day")
    return { grain, range, comparison: page.comparison };
  if (page.comparison !== null && !windowed && grain === own)
    return {
      grain,
      range,
      comparison: weeksBack(range, page.comparison, page),
    };
  if (page.compare === "prior_year")
    return { grain, range, comparison: yearEarlier(done, grain) };
  const length =
    stepsIn(range, grain, page.weekStarts) * (grain === "week" ? 7 : 1);
  return {
    grain,
    range,
    comparison: {
      start: addDays(done.start, -length),
      end: addDays(done.end, -length),
    },
  };
}

/** A point of a series: the first day of its step, and the value there. */
type StepPoint = { date: string; value: number | null };

/** The first day of the step after the one that starts on `date`. */
function nextStep(date: string, grain: TrendGrain) {
  const months = MONTHS[grain];
  return months === null
    ? addDays(date, grain === "week" ? 7 : 1)
    : addMonths(date, months);
}

/**
 * The first day of the step each step of a line compares with, or null where
 * there is none. A comparison a year earlier (every month, quarter and year
 * step, and ranges twelve months or 52 weeks apart) goes by the calendar: the
 * same day, month, quarter or year a year earlier, or the week 52 weeks
 * earlier. 29 February has no day a year earlier. Any other comparison is one
 * period back: the step as far into the comparison's range as the step is into
 * the line's own.
 */
function counterpart(
  { grain, range, comparison }: TrendRanges & { comparison: Range },
  weekStarts: string,
) {
  const aYearApart =
    MONTHS[grain] !== null ||
    comparison.start === addMonths(range.start, -12) ||
    (grain === "week" && comparison.start === addDays(range.start, -364));
  if (!aYearApart) {
    const back = Math.round(
      (Date.parse(stepStart(range.start, grain, weekStarts)) -
        Date.parse(stepStart(comparison.start, grain, weekStarts))) /
        DAY,
    );
    return (date: string) => addDays(date, -back);
  }
  if (grain === "week") return (date: string) => addDays(date, -364);
  return (date: string) =>
    grain === "day" && date.endsWith("-02-29") ? null : addMonths(date, -12);
}

/**
 * A line and its comparison, point for point, each found by its step and never
 * by its place in the rows, since a query answers only the steps that hold
 * rows. A step without rows between the line's first and last is a point with
 * no value. `previous` then holds one point for each of `current`: the value
 * of its `counterpart`, or null where there is none. A comparison without any
 * rows stays empty, as does the comparison of a page that compares nothing.
 */
export function pairSteps<P extends StepPoint>(
  current: readonly P[],
  previous: readonly P[],
  ranges: TrendRanges,
  weekStarts: string,
): { current: StepPoint[]; previous: StepPoint[] } {
  const line: StepPoint[] = [];
  for (const point of current) {
    const last = line.at(-1)?.date;
    if (last !== undefined)
      for (
        let date = nextStep(last, ranges.grain);
        Date.parse(date) < Date.parse(point.date);
        date = nextStep(date, ranges.grain)
      )
        line.push({ date, value: null });
    line.push(point);
  }
  const { comparison } = ranges;
  if (comparison === null || previous.length === 0)
    return { current: line, previous: [] };
  const at = counterpart({ ...ranges, comparison }, weekStarts);
  const values = new Map(previous.map((point) => [point.date, point.value]));
  return {
    current: line,
    previous: line.map(({ date }) => {
      const before = at(date);
      // 29 February keeps a date to be drawn at, and no value.
      return before === null
        ? { date: addMonths(date, -12), value: null }
        : { date: before, value: values.get(before) ?? null };
    }),
  };
}

/** The last day of a trend's step, given the day it starts on. */
const stepEnd = (step: string, grain: TrendGrain) => {
  const start = step.slice(0, 10);
  if (grain === "day") return start;
  const months = MONTHS[grain];
  return addDays(
    months === null ? addDays(start, 7) : addMonths(start, months),
    -1,
  );
};

/**
 * The first and last day a trend's point holds, given the day its step starts
 * on: the step's own days, cut to those the line covers.
 */
export function pointDays(
  step: string,
  { grain, range }: Pick<TrendRanges, "grain" | "range">,
): Range {
  const start = step.slice(0, 10);
  const end = stepEnd(step, grain);
  return {
    start: start < range.start ? range.start : start,
    end: end > range.end ? range.end : end,
  };
}

/** The periods that ended before today, whatever day it is. */
const ENDED: readonly Period[] = [
  "yesterday",
  "last_month",
  "last_quarter",
  "last_year",
];

/** Whether the days a page covers are over; those of any other period are running. */
const isOver = ({
  period,
  steppedBack,
}: Pick<PageFilters, "period" | "steppedBack">) =>
  steppedBack !== undefined || ENDED.includes(period);

/** What says whether a step is whole: the period drawn and its last complete day. */
export type StepPage = Pick<
  PageFilters,
  "period" | "range" | "steppedBack" | "soFar" | "through"
>;

/**
 * Whether a step holds only part of its days: `running` where a day of it is
 * not complete yet (`through`), `cut` where a period that is over ends inside
 * it, else null. Today is such a day, so a line that runs to today ends on an
 * unfinished point.
 */
export function unfinishedStep(
  step: string,
  grain: TrendGrain,
  { period, range, steppedBack, soFar = false, through }: StepPage,
): "running" | "cut" | null {
  const end = stepEnd(step, grain);
  const over = isOver({ period, steppedBack });
  // Every day the period holds is complete: the step only ends after it.
  if (over && end > range.end && (through ?? range.end) >= range.end)
    return "cut";
  if (through === undefined ? soFar && end >= range.end : end > through)
    return "running";
  return end > range.end ? "running" : null;
}

/**
 * The words that follow the date of a step that is not whole (`unfinishedStep`):
 * "to date" while it runs, and how many of its days it holds where a period
 * that is over cuts it. The chart and the Markdown export both say these.
 */
export function unfinishedWords(
  step: string,
  grain: TrendGrain,
  filters: StepPage,
): string | null {
  const unfinished = unfinishedStep(step, grain, filters);
  if (unfinished === null) return null;
  return unfinished === "running"
    ? "to date"
    : heldDays(step, grain, filters.range);
}

/** How many of a step's days a range holds: "(4 of 7 days)". */
export function heldDays(step: string, grain: TrendGrain, range: Range) {
  const days = ({ start, end }: Range) =>
    Math.round((Date.parse(end) - Date.parse(start)) / 86_400_000) + 1;
  const held = days(pointDays(step, { grain, range }));
  const whole = days(
    pointDays(step, {
      grain,
      range: { start: "0001-01-01", end: "9999-12-31" },
    }),
  );
  return `(${String(held)} of ${String(whole)} days)`;
}

/**
 * What weeks compare with. Over the whole weeks of a period that is over, it is
 * as many weeks back, or the same weeks a year earlier, so each week meets a
 * whole one. Otherwise it is the page's comparison.
 */
function weeksBack(
  range: Range,
  compared: Range,
  {
    period,
    steppedBack,
    compare,
    weekStarts,
    through = range.end,
  }: Pick<
    PageFilters,
    "period" | "steppedBack" | "compare" | "weekStarts" | "through"
  >,
): Range | null {
  const whole =
    isOver({ period, steppedBack }) &&
    stepStart(range.start, "week", weekStarts) === range.start &&
    stepEnd(stepStart(range.end, "week", weekStarts), "week") === range.end;
  if (!whole) return compared;
  // A source that is behind ends the line with its last complete day.
  const done = { start: range.start, end: minDay(range.end, through) };
  if (done.end < done.start) return null;
  if (compare === "prior_year") return yearEarlier(done, "week");
  const length = stepsIn(range, "week", weekStarts) * 7;
  return {
    start: addDays(done.start, -length),
    end: addDays(done.end, -length),
  };
}

/**
 * The days of a period that is over, cut to the steps it holds whole. A step
 * the period's start or end cuts holds some of its days: a rate over one day
 * of seven is noise, and a count over one reads as a collapse. A running
 * period keeps every step, its last one so far (`unfinishedStep`). A period
 * that holds no whole step keeps its days.
 */
export function wholeSteps(
  range: Range,
  grain: TrendGrain,
  page: Pick<PageFilters, "period" | "steppedBack" | "weekStarts">,
): Range {
  if (grain === "day" || !isOver(page)) return range;
  const { weekStarts } = page;
  const first = stepStart(range.start, grain, weekStarts);
  const months = MONTHS[grain];
  const start =
    first === range.start
      ? first
      : months === null
        ? addDays(first, grain === "week" ? 7 : 1)
        : addMonths(first, months);
  const end = wholeEnd(range.end, grain, page);
  return start <= end ? { start, end } : range;
}

/** The last day, up to `end`, that ends a whole step of a period that is over. */
function wholeEnd(
  end: string,
  grain: TrendGrain,
  page: Pick<PageFilters, "period" | "steppedBack" | "weekStarts">,
): string {
  if (grain === "day" || !isOver(page)) return end;
  const last = stepStart(end, grain, page.weekStarts);
  return stepEnd(last, grain) <= end ? stepEnd(last, grain) : addDays(last, -1);
}

/**
 * The days a trend draws where whole steps leave some of the period's days
 * out, so a reader can be told which it holds; else null.
 */
export function coveredDays(
  inputs: TrendInputs,
  page: TrendPage,
  { range }: TrendRanges,
): Range | null {
  const period = page.asked ?? page.range;
  const leftOut =
    range.end < period.end ||
    (windowSteps(inputs) === null && range.start > period.start);
  return leftOut && range.start <= range.end ? range : null;
}

/** The days a trend's notes cover: those it draws, and any that whole steps leave out. */
export function noteDays(
  inputs: TrendInputs,
  page: TrendPage,
  { range }: TrendRanges,
): Range {
  const period = page.asked ?? page.range;
  return {
    start: windowSteps(inputs) === null ? period.start : range.start,
    end: period.end,
  };
}

/**
 * The weekly points a tile's sparkline draws, and those of its comparison: the
 * page's period cut to whole weeks (`wholeSteps`), and as many whole weeks to
 * compare with (`weeksBack`). The tile's number stays the period's total.
 */
export function sparkRanges(
  filters: Pick<
    PageFilters,
    | "period"
    | "range"
    | "steppedBack"
    | "comparison"
    | "compare"
    | "weekStarts"
    | "soFar"
    | "through"
  >,
): { range: Range; comparison: Range | null } {
  const range = wholeSteps(filters.range, "week", filters);
  return {
    range,
    comparison:
      filters.comparison === null
        ? null
        : weeksBack(range, filters.comparison, filters),
  };
}

/**
 * The comparison line's name where a person reads it: "Last year" when the
 * trend compares a year earlier. `own` is the step it opens on (`trendGrain`).
 */
export const trendComparisonName = (
  grain: TrendGrain,
  compare: Compare,
  own: TrendGrain = grain,
) =>
  MONTHS[grain] !== null || MONTHS[own] !== null || compare === "prior_year"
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
