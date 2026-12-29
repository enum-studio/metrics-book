import { expect, it } from "vitest";
import {
  pageFilters,
  pageOwnFilters,
  PERIODS,
  rangeFilter,
  readFilters,
  type ShellFilter,
  type Period,
} from "./filters";

const SHELL: ShellFilter[] = [
  { name: "period", kind: "period", default: "month_to_date" },
  { name: "compare", kind: "compare", default: "prior_period" },
  { name: "country", kind: "dimension", dimension: "partners.country" },
  { name: "currency", kind: "currency", default: "EUR" },
];
// A Tuesday.
const TODAY = "2026-11-24";
const run = (
  search: Record<string, string | string[]>,
  today = TODAY,
  weekStarts: "monday" | "sunday" | "wednesday" = "monday",
) => pageFilters(SHELL, search, { today, weekStarts });
const span = (start: string, end: string) => ({ start, end });
const spanOrNone = (days: [string, string] | null) =>
  days === null ? null : span(...days);

// The last complete day is Monday 23 November. A period that is still running
// compares its days up to then; today alone has no complete day to compare.
const EXPECTED: Record<
  Period,
  {
    range: [string, string];
    whole?: [string, string];
    prior: [string, string] | null;
    year: [string, string] | null;
  }
> = {
  today: {
    range: ["2026-11-24", "2026-11-24"],
    prior: null,
    year: null,
  },
  yesterday: {
    range: ["2026-11-23", "2026-11-23"],
    prior: ["2026-11-22", "2026-11-22"],
    year: ["2025-11-23", "2025-11-23"],
  },
  week_to_date: {
    range: ["2026-11-23", "2026-11-24"],
    whole: ["2026-11-23", "2026-11-23"],
    prior: ["2026-11-16", "2026-11-16"],
    year: ["2025-11-23", "2025-11-23"],
  },
  month_to_date: {
    range: ["2026-11-01", "2026-11-24"],
    whole: ["2026-11-01", "2026-11-23"],
    prior: ["2026-10-01", "2026-10-23"],
    year: ["2025-11-01", "2025-11-23"],
  },
  quarter_to_date: {
    range: ["2026-10-01", "2026-11-24"],
    whole: ["2026-10-01", "2026-11-23"],
    prior: ["2026-07-01", "2026-08-23"],
    year: ["2025-10-01", "2025-11-23"],
  },
  year_to_date: {
    range: ["2026-01-01", "2026-11-24"],
    whole: ["2026-01-01", "2026-11-23"],
    prior: ["2025-01-01", "2025-11-23"],
    year: ["2025-01-01", "2025-11-23"],
  },
  last_7_days: {
    range: ["2026-11-18", "2026-11-24"],
    whole: ["2026-11-18", "2026-11-23"],
    prior: ["2026-11-11", "2026-11-16"],
    year: ["2025-11-18", "2025-11-23"],
  },
  last_30_days: {
    range: ["2026-10-26", "2026-11-24"],
    whole: ["2026-10-26", "2026-11-23"],
    prior: ["2026-09-26", "2026-10-24"],
    year: ["2025-10-26", "2025-11-23"],
  },
  last_month: {
    range: ["2026-10-01", "2026-10-31"],
    prior: ["2026-09-01", "2026-09-30"],
    year: ["2025-10-01", "2025-10-31"],
  },
  last_quarter: {
    range: ["2026-07-01", "2026-09-30"],
    prior: ["2026-04-01", "2026-06-30"],
    year: ["2025-07-01", "2025-09-30"],
  },
  last_year: {
    range: ["2025-01-01", "2025-12-31"],
    prior: ["2024-01-01", "2024-12-31"],
    year: ["2024-01-01", "2024-12-31"],
  },
};

it.each(PERIODS)("%s and both comparisons on a fixed date", (period) => {
  const want = EXPECTED[period];
  const prior = run({ period });
  expect(prior.range).toEqual(span(...want.range));
  expect(prior.whole).toEqual(
    want.whole === undefined ? undefined : span(...want.whole),
  );
  expect(prior.comparison).toEqual(spanOrNone(want.prior));
  expect(run({ period, compare: "prior_year" }).comparison).toEqual(
    spanOrNone(want.year),
  );
  expect(run({ period, compare: "none" }).comparison).toBeNull();
});

it("starts a week on the brand's first day", () => {
  expect(run({ period: "week_to_date" }, TODAY, "sunday").range.start).toBe(
    "2026-11-22",
  );
  expect(run({ period: "week_to_date" }, TODAY, "wednesday").range.start).toBe(
    "2026-11-18",
  );
  const sunday = run({ period: "week_to_date" }, "2026-11-22", "monday");
  expect(sunday.range).toEqual(span("2026-11-16", "2026-11-22"));
});

it("stops a month step at the shorter month's last day", () => {
  expect(run({}, "2028-03-31").comparison).toEqual(
    span("2028-02-01", "2028-02-29"),
  );
  expect(
    run({ period: "last_month", compare: "prior_year" }, "2029-03-15")
      .comparison,
  ).toEqual(span("2028-02-01", "2028-02-29"));
});

it("reads a missing or mistyped key as the shell's default", () => {
  const filters = run({ period: "someday", compare: "never" });
  expect(filters.period).toBe("month_to_date");
  expect(filters.compare).toBe("prior_period");
  expect(filters.currency).toBe("EUR");
  expect(run({ currency: "DKK" }).currency).toBe("DKK");
});

it("turns dimension values into the query input's filters", () => {
  expect(run({}).input.filters).toEqual([]);
  const filters = run({ country: ["DK", "SE"] });
  expect(filters.dimensions).toEqual({ country: ["DK", "SE"] });
  expect(filters.input.filters).toEqual([
    { field: "partners.country", operator: "is", values: ["DK", "SE"] },
  ]);
  expect(run({ country: "DK" }).input.filters[0]?.values).toEqual(["DK"]);
});

it("writes a range as AQL filters on the dataset's date field", () => {
  expect(rangeFilter("dates.day", span("2026-11-01", "2026-11-24"))).toBe(
    "dates.day >= @2026-11-01, dates.day <= @2026-11-24",
  );
});

it("reads a filter the page's list leaves out at its default, whatever the URL says", () => {
  const view = pageFilters(
    SHELL,
    { period: "last_month", country: "DK", compare: "none", currency: "USD" },
    { today: TODAY, weekStarts: "monday", shown: ["compare"] },
  );
  expect(view.period).toBe("month_to_date");
  expect(view.compare).toBe("none");
  expect(view.currency).toBe("EUR");
  expect(view.dimensions.country).toEqual([]);
  expect(view.input.filters).toEqual([]);
});

it("sends no period, comparison or name an old address holds and the page cannot read, so it opens on the default", () => {
  const old = {
    period: "last month",
    compare: "last_year",
    country: ["DK"],
    gone: "x",
  };
  expect(readFilters(SHELL, old)).toEqual({ country: ["DK"] });
  expect(
    pageFilters(SHELL, old, { today: TODAY, weekStarts: "monday" }),
  ).toMatchObject({ period: "month_to_date", compare: "prior_period" });
  const page = {
    filters: ["period", "country"],
    filter_definitions: SHELL,
  } as unknown as Parameters<typeof pageOwnFilters>[0];
  expect(pageOwnFilters(page, old)).toEqual({ country: ["DK"] });
  expect(
    pageOwnFilters(page, { period: "last_month", compare: "none" }),
  ).toEqual({ period: "last_month" });
  expect(pageOwnFilters(undefined, old)).toEqual({});
});
