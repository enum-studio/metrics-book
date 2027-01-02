import { describe, expect, it } from "vitest";
import {
  changeBase,
  entityPagePath,
  filtersFor,
  guideRanges,
  offeredTrendGrains,
  openFilters,
  plannedMetrics,
  pageFilters,
  pointDays,
  readsFilter,
  segmentKey,
  trendComparisonName,
  trendGrainKeys,
  trendGrains,
  trendRanges,
  trendSteps,
  coveredDays,
  noteDays,
  sparkRanges,
  unfinishedStep,
  unfinishedWords,
  wholeSteps,
  withTrendGrain,
  withTrendGrains,
  type FilterSearch,
  type ShellFilter,
} from "./page-filters.js";

it("uses the visible calendar controls before hidden defaults, or the first shell pair when none are visible", () => {
  const first: ShellFilter[] = [
    { name: "dates", kind: "period" },
    { name: "comparison", kind: "compare" },
  ];
  const second: ShellFilter[] = [
    { name: "window", kind: "period", default: "year_to_date" },
    { name: "versus", kind: "compare", default: "prior_year" },
  ];
  const calendar = [...first, ...second];
  const context = { today: "2026-12-16", weekStarts: "monday" };
  const search = {
    dates: "today",
    comparison: "none",
    window: "last_month",
    versus: "prior_year",
  };
  expect(pageFilters(calendar, search, { ...context, shown: [] })).toEqual(
    pageFilters(first, {}, context),
  );
  const shown = ["window", "versus"];
  expect(pageFilters(calendar, search, { ...context, shown })).toEqual(
    pageFilters(second, search, context),
  );
  expect(pageFilters(calendar, {}, { ...context, shown })).toEqual(
    pageFilters(second, {}, context),
  );
});

it("reads a guide's last 90 days against the same days a year before", () => {
  expect(guideRanges({ today: "2026-12-01" })).toEqual({
    range: { start: "2026-09-02", end: "2026-11-30" },
    comparison: { start: "2025-09-02", end: "2025-11-30" },
  });
  // Laid over a page whose own period is running, it leaves none of its days.
  const page = { whole: { start: "2026-12-01", end: "2026-12-08" } };
  expect(
    { ...page, ...guideRanges({ today: "2026-12-09" }) }.whole,
  ).toBeUndefined();
});

it.each([
  // Today is Wednesday 9 December: its day, week and month are still running.
  ["month_to_date", "2026-12-09", "day", "2026-12-09", "running"],
  ["month_to_date", "2026-12-09", "day", "2026-12-08", null],
  ["month_to_date", "2026-12-09", "week", "2026-12-07", "running"],
  ["month_to_date", "2026-12-09", "week", "2026-11-30", null],
  ["year_to_date", "2026-12-09", "month", "2026-12-01", "running"],
  // A period that is over: its last month is whole, its last week is cut.
  ["last_month", "2026-11-30", "month", "2026-11-01", null],
  ["last_month", "2026-11-30", "week", "2026-11-30", "cut"],
  ["yesterday", "2026-12-08", "day", "2026-12-08", null],
] as const)(
  "under %s to %s, says of the %s of %s: %s",
  (period, end, grain, step, said) => {
    expect(
      unfinishedStep(step, grain, {
        period,
        through: "2026-12-08",
        range: { start: end, end },
      }),
    ).toBe(said);
  },
);

it("calls the last step of a period so far running, also on the step's own last day", () => {
  const sunday = {
    period: "month_to_date",
    range: { start: "2026-11-01", end: "2026-11-01" },
    soFar: true,
  } as const;
  expect(unfinishedStep("2026-11-01", "day", sunday)).toBe("running");
  expect(unfinishedStep("2026-10-26", "week", sunday)).toBe("running");
});

it("steps a leap day back to the last day of February", () => {
  expect(guideRanges({ today: "2028-03-01" })).toEqual({
    range: { start: "2027-12-02", end: "2028-02-29" },
    comparison: { start: "2026-12-02", end: "2027-02-28" },
  });
});

const SHELL: ShellFilter[] = [
  { name: "period", kind: "period" },
  { name: "compare", kind: "compare" },
];
/** The page's filters on Saturday 5 December 2026, whose last complete day is the 4th. */
const page = (search: FilterSearch = {}, weekStarts = "monday") =>
  pageFilters(SHELL, search, { today: "2026-12-05", weekStarts });

describe("the days of a period and of its change", () => {
  const on = (
    today: string,
    search: FilterSearch,
    days: { through?: string; late?: Record<string, string> } = {},
  ) =>
    pageFilters(
      SHELL,
      { compare: "prior_period", ...search },
      { today, ...days, weekStarts: "monday" },
    );

  // The period, its days with today so far, its complete days and the same days before.
  it.each([
    ["week_to_date", "2026-12-07", "2026-12-08", "2026-11-30", "2026-12-01"],
    ["month_to_date", "2026-12-01", "2026-12-08", "2026-11-01", "2026-11-08"],
    ["quarter_to_date", "2026-10-01", "2026-12-08", "2026-07-01", "2026-09-08"],
    ["year_to_date", "2026-01-01", "2026-12-08", "2025-01-01", "2025-12-08"],
    ["last_7_days", "2026-12-03", "2026-12-08", "2026-11-26", "2026-12-01"],
    ["last_30_days", "2026-11-10", "2026-12-08", "2026-10-11", "2026-11-08"],
  ])(
    "shows %s with today so far and compares its complete days",
    (period, start, end, from, to) => {
      expect(on("2026-12-09", { period })).toMatchObject({
        range: { start, end: "2026-12-09" },
        whole: { start, end },
        comparison: { start: from, end: to },
        soFar: false,
        through: "2026-12-08",
      });
    },
  );

  it.each([
    ["yesterday", "2026-12-08", "2026-12-08", "2026-12-07", "2026-12-07"],
    ["last_month", "2026-11-01", "2026-11-30", "2026-10-01", "2026-10-31"],
  ])(
    "compares the shown number itself where %s is over",
    (period, start, end, from, to) => {
      const filters = on("2026-12-09", { period });
      expect(filters).toMatchObject({
        range: { start, end },
        comparison: { start: from, end: to },
      });
      expect(filters.whole).toBeUndefined();
    },
  );

  it.each([
    // An ordinary day, and the first of a month, a quarter and a year.
    "2026-12-09",
    "2027-01-01",
  ])("shows today on %s as the day so far, compared with nothing", (today) => {
    const filters = on(today, { period: "today" });
    expect(filters).toMatchObject({
      range: { start: today, end: today },
      comparison: null,
      soFar: true,
    });
    expect(filters.whole).toBeUndefined();
    expect(filters.steppedBack).toBeUndefined();
  });

  // The period, its first day, the days shown instead, those before them, those
  // a year earlier, and the words for it.
  it.each([
    [
      "week_to_date",
      "2026-12-07",
      ["2026-11-30", "2026-12-06"],
      ["2026-11-23", "2026-11-29"],
      // 52 weeks earlier, so it is a Monday to a Sunday too.
      ["2025-12-01", "2025-12-07"],
      "This week has no complete day yet, so this is last week.",
    ],
    [
      "month_to_date",
      "2027-01-01",
      ["2026-12-01", "2026-12-31"],
      ["2026-11-01", "2026-11-30"],
      ["2025-12-01", "2025-12-31"],
      "January has no complete day yet, so this is December.",
    ],
    [
      // All of February, also in the leap year it is compared with.
      "month_to_date",
      "2029-03-01",
      ["2029-02-01", "2029-02-28"],
      ["2029-01-01", "2029-01-31"],
      ["2028-02-01", "2028-02-29"],
      "March has no complete day yet, so this is February.",
    ],
    [
      "quarter_to_date",
      "2026-10-01",
      ["2026-07-01", "2026-09-30"],
      ["2026-04-01", "2026-06-30"],
      ["2025-07-01", "2025-09-30"],
      "Q4 has no complete day yet, so this is Q3.",
    ],
    [
      "year_to_date",
      "2027-01-01",
      ["2026-01-01", "2026-12-31"],
      ["2025-01-01", "2025-12-31"],
      ["2025-01-01", "2025-12-31"],
      "2027 has no complete day yet, so this is 2026.",
    ],
  ] as const)(
    "shows the whole one before %s on %s, and says so",
    (period, today, shown, prior, year, words) => {
      const days = ([start, end]: readonly [string, string]) => ({
        start,
        end,
      });
      const filters = on(today, { period });
      expect(filters).toMatchObject({
        period,
        range: days(shown),
        comparison: days(prior),
        soFar: false,
        steppedBack: words,
      });
      // All of it is complete: the change is that of the shown number.
      expect(filters.whole).toBeUndefined();
      expect(on(today, { period, compare: "prior_year" }).comparison).toEqual(
        days(year),
      );
      expect(on(today, { period, compare: "none" })).toMatchObject({
        range: days(shown),
        comparison: null,
        soFar: false,
      });
      // The day after it is the period itself, with one complete day.
      const next = new Date(Date.parse(today) + 86_400_000)
        .toISOString()
        .slice(0, 10);
      const second = on(next, { period });
      expect(second).toMatchObject({
        range: { start: today, end: next },
        whole: { start: today, end: today },
        soFar: false,
      });
      expect(second.steppedBack).toBeUndefined();
    },
  );

  it.each([
    ["month_to_date", "last_month"],
    ["quarter_to_date", "last_quarter"],
    ["year_to_date", "last_year"],
  ])("covers on its first day in %s what %s covers", (period, last) => {
    for (const compare of ["prior_period", "prior_year", "none"])
      // Loaded to the last day, and two days short of it.
      for (const through of ["2026-12-31", "2026-12-29"]) {
        const first = on("2027-01-01", { period, compare }, { through });
        const over = on("2027-01-01", { period: last, compare }, { through });
        expect({ ...first, period: last, steppedBack: undefined }).toEqual(
          over,
        );
        // So its charts and sparklines draw the same whole weeks and months.
        expect(sparkRanges(first)).toEqual(sparkRanges(over));
        for (const inputs of [{}, { grain: "week" }, { grain: "month" }]) {
          expect(trendRanges(inputs, first)).toEqual(trendRanges(inputs, over));
          expect(trendRanges({ ...inputs, window: 13 }, first)).toEqual(
            trendRanges({ ...inputs, window: 13 }, over),
          );
        }
        for (const [step, grain] of [
          ["2026-12-01", "month"],
          ["2026-12-28", "week"],
          ["2026-12-31", "day"],
        ] as const)
          expect(unfinishedStep(step, grain, first)).toBe(
            unfinishedStep(step, grain, over),
          );
      }
  });

  it.each(["2026-12-06", "2026-12-04"])(
    "sets the week before against the same days of last year in the tile, its sparkline and its charts, loaded to %s",
    (through) => {
      const filters = on(
        "2026-12-07",
        { period: "week_to_date", compare: "prior_year" },
        { through },
      );
      const { comparison } = filters;
      expect(comparison?.start).toBe("2025-12-01");
      expect(Date.parse(through) - Date.parse(comparison?.end ?? "")).toBe(
        364 * 86_400_000,
      );
      expect(sparkRanges(filters).comparison).toEqual(comparison);
      for (const grain of ["day", "week"])
        expect(trendRanges({ grain }, filters).comparison).toEqual(comparison);
    },
  );

  it("steps back while the loads are days late, to the complete days of the month before", () => {
    // 2 January, loaded to 30 December.
    expect(
      on("2027-01-02", { period: "month_to_date" }, { through: "2026-12-30" }),
    ).toMatchObject({
      range: { start: "2026-12-01", end: "2026-12-31" },
      whole: { start: "2026-12-01", end: "2026-12-30" },
      comparison: { start: "2026-11-01", end: "2026-11-30" },
      soFar: false,
    });
  });

  it("steps back once, also where the week before has no complete day either", () => {
    const filters = on(
      "2026-12-07",
      { period: "week_to_date" },
      { through: "2026-11-28" },
    );
    expect(filters).toMatchObject({
      range: { start: "2026-11-30", end: "2026-12-06" },
      comparison: null,
      soFar: true,
    });
    expect(filters.steppedBack).toBeDefined();
  });

  it("lets the page's day decide the month, and a late source only where its change ends", () => {
    const late = { "web.visits": "2026-12-29" };
    const first = on(
      "2027-01-01",
      { period: "month_to_date" },
      { through: "2026-12-31", late },
    );
    const visits = filtersFor(first, ["web.visits"]);
    expect(visits).toMatchObject({
      range: first.range,
      whole: { start: "2026-12-01", end: "2026-12-29" },
      comparison: { start: "2026-11-01", end: "2026-11-29" },
      steppedBack: first.steppedBack,
    });
    expect(filtersFor(first, ["shop.orders"]).range).toEqual(first.range);
    // A day later the page is in January, and so is the source that is not.
    const second = on(
      "2027-01-02",
      { period: "month_to_date" },
      { through: "2027-01-01", late },
    );
    const behind = filtersFor(second, ["web.visits"]);
    expect(behind).toMatchObject({
      range: { start: "2027-01-01", end: "2027-01-02" },
      comparison: null,
      soFar: true,
    });
    expect(behind.steppedBack).toBeUndefined();
  });

  it("compares fewer days of a period that is over where a source stops short of its end", () => {
    expect(
      on("2026-12-01", { period: "last_month" }, { through: "2026-11-28" }),
    ).toMatchObject({
      range: { start: "2026-11-01", end: "2026-11-30" },
      whole: { start: "2026-11-01", end: "2026-11-28" },
      comparison: { start: "2026-10-01", end: "2026-10-28" },
      soFar: false,
    });
  });

  it("has no complete days to read apart where nothing is compared", () => {
    const filters = on("2026-12-09", { compare: "none" });
    expect(filters.comparison).toBeNull();
    expect(filters.whole).toBeUndefined();
  });

  it("compares a number over fewer days where its source is behind, and a block over its slowest number's", () => {
    const filters = on(
      "2026-12-09",
      { period: "month_to_date" },
      { through: "2026-12-08", late: { "web.visits": "2026-12-06" } },
    );
    expect(filtersFor(filters, ["shop.orders"]).whole?.end).toBe("2026-12-08");
    const late = filtersFor(filters, ["shop.orders", "web.visits"]);
    expect(late).toMatchObject({
      // The number itself is the page's period, as in every other block.
      range: { start: "2026-12-01", end: "2026-12-09" },
      whole: { start: "2026-12-01", end: "2026-12-06" },
      comparison: { start: "2026-11-01", end: "2026-11-06" },
      through: "2026-12-06",
    });
    // A figure inside the block keeps the block's day, so its parts add up.
    expect(filtersFor(late, ["shop.orders"]).whole).toEqual(late.whole);
    // A name every object has is no late metric.
    expect(filtersFor(filters, ["constructor"]).through).toBe("2026-12-08");
  });

  it("works a change out from the complete days, also where they hold nothing", () => {
    expect(changeBase({ value: 640 })).toBe(640);
    expect(changeBase({ value: 640, whole: 600 })).toBe(600);
    expect(changeBase({ value: 640, whole: null })).toBeNull();
  });
});

describe("a trend's ranges", () => {
  it("draws a month window that ends today and compares it a year earlier, to the last complete day", () => {
    expect(trendRanges({ grain: "month", window: 13 }, page())).toEqual({
      grain: "month",
      range: { start: "2025-12-01", end: "2026-12-05" },
      comparison: { start: "2024-12-01", end: "2025-12-04" },
    });
    expect(
      trendRanges(
        { grain: "month", window: 13 },
        page({ compare: "prior_year" }),
      ).comparison,
    ).toEqual({ start: "2024-12-01", end: "2025-12-04" });
  });

  it("starts a week window on the brand's first weekday", () => {
    expect(trendRanges({ grain: "week", window: 8 }, page())).toEqual({
      grain: "week",
      range: { start: "2026-10-12", end: "2026-12-05" },
      comparison: { start: "2026-08-17", end: "2026-10-09" },
    });
    expect(
      trendRanges({ grain: "week", window: 8 }, page({}, "sunday")).range,
    ).toEqual({ start: "2026-10-11", end: "2026-12-05" });
  });

  it("compares a week window with the same weeks a year earlier, so each week still starts on the brand's weekday", () => {
    expect(
      trendRanges({ grain: "week", window: 8 }, page({ compare: "prior_year" }))
        .comparison,
    ).toEqual({ start: "2025-10-13", end: "2025-12-05" });
  });

  it("draws a day window as the days that end on the period's last day", () => {
    expect(trendRanges({ grain: "day", window: 30 }, page())).toEqual({
      grain: "day",
      range: { start: "2026-11-06", end: "2026-12-05" },
      comparison: { start: "2026-10-07", end: "2026-11-04" },
    });
    expect(
      trendRanges({ grain: "day", window: 30 }, page({ compare: "prior_year" }))
        .comparison,
    ).toEqual({ start: "2025-11-06", end: "2025-12-04" });
  });

  it("ends the window where a past period ends", () => {
    expect(
      trendRanges({ grain: "month", window: 3 }, page({ period: "last_month" }))
        .range,
    ).toEqual({ start: "2026-09-01", end: "2026-11-30" });
  });

  it("compares a month trend without a window a year earlier under the previous period", () => {
    const month = { grain: "month", grain_switch: false };
    expect(trendRanges(month, page())).toEqual({
      grain: "month",
      range: { start: "2026-12-01", end: "2026-12-05" },
      comparison: { start: "2025-12-01", end: "2025-12-04" },
    });
  });

  it("compares a whole February with the whole February a year earlier", () => {
    const leap = pageFilters(
      SHELL,
      { period: "last_month" },
      { today: "2025-03-10", weekStarts: "monday" },
    );
    const month = { grain: "month", grain_switch: false };
    expect(trendRanges(month, leap).comparison).toEqual({
      start: "2024-02-01",
      end: "2024-02-29",
    });
  });

  it("reads a day or week trend without a window over the page's own ranges", () => {
    const filters = page({ period: "last_30_days" });
    expect(trendRanges({}, filters)).toEqual({
      grain: "day",
      range: filters.range,
      comparison: filters.comparison,
    });
    expect(trendRanges({ grain: "week" }, filters)).toEqual({
      grain: "week",
      range: filters.range,
      comparison: filters.comparison,
    });
  });

  it("reads the page's period when a window comes without a grain, which mb check refuses", () => {
    const filters = page();
    expect(trendRanges({ window: 13 }, filters)).toEqual({
      grain: "day",
      range: filters.range,
      comparison: filters.comparison,
    });
  });

  it("compares nothing when the page compares nothing", () => {
    expect(
      trendRanges({ grain: "month", window: 13 }, page({ compare: "none" }))
        .comparison,
    ).toBeNull();
  });

  it("names the comparison for what it shows", () => {
    expect(trendComparisonName("month", "prior_period")).toBe("Last year");
    expect(trendComparisonName("day", "prior_year")).toBe("Last year");
    expect(trendComparisonName("week", "prior_period")).toBe("Previous period");
  });
});

describe("a dimension filter's default", () => {
  const COUNTRY: ShellFilter = {
    name: "country",
    kind: "dimension",
    dimension: "customers.country",
    default: "DK",
  };
  const read = (
    search: FilterSearch = {},
    shown: string[] | undefined = ["country"],
    filter = COUNTRY,
  ) =>
    pageFilters([filter], search, {
      today: "2026-12-05",
      weekStarts: "monday",
      shown,
    });

  it("opens a page that lists the filter on it", () => {
    expect(read().dimensions).toEqual({ country: ["DK"] });
    expect(read().input.filters).toEqual([
      { field: "customers.country", operator: "is", values: ["DK"] },
    ]);
    expect(read({ country: ["SE"] }).dimensions).toEqual({ country: ["SE"] });
  });

  it("is cleared by a filter named with no value", () => {
    for (const country of ["", [], [""]]) {
      expect(read({ country }).dimensions).toEqual({ country: [] });
      expect(read({ country }).input.filters).toEqual([]);
    }
  });

  it("narrows no page that leaves the filter out or has not said what it lists", () => {
    expect(read({}, []).input.filters).toEqual([]);
    expect(
      pageFilters([COUNTRY], {}, { today: "2026-12-05", weekStarts: "monday" })
        .input.filters,
    ).toEqual([]);
  });

  it("reads a number or a truefalse default as the address would hold it, and null as none", () => {
    const values = (value: unknown) =>
      read({}, ["country"], { ...COUNTRY, default: value }).dimensions.country;
    expect(values(7)).toEqual(["7"]);
    expect(values(false)).toEqual(["false"]);
    expect(values(null)).toEqual([]);
    expect(values("")).toEqual([]);
  });
});

it("writes an entity's key as one segment of its page's path and reads it back", () => {
  const key = "AE:12/3 b$&";
  expect(entityPagePath("stores/[store]/usage", key)).toBe(
    "stores/AE:12%2F3 b$&/usage",
  );
  expect(segmentKey("AE:12%2F3 b$&")).toBe(key);
  // A key that holds an escape's own text stays apart from the key it spells.
  for (const each of ["A/B", "A%2FB", "A%252FB", "50%", "50%25"])
    expect(segmentKey(entityPagePath("[store]", each))).toBe(each);
  // An address written by hand may leave a lone percent sign as it is.
  expect(segmentKey("50% off")).toBe("50% off");
});

it("leaves a needed filter open until it has the values the page takes", () => {
  const customer: ShellFilter = {
    name: "customer",
    kind: "dimension",
    dimension: "orders.customer",
  };
  const open = (filter: ShellFilter, search: FilterSearch) =>
    openFilters([filter, { ...customer, name: "market" }], search).length > 0;
  const one: ShellFilter = { ...customer, needed: "one" };
  expect(open(one, {})).toBe(true);
  expect(open(one, { customer: [] })).toBe(true);
  expect(open(one, { customer: "" })).toBe(true);
  expect(open(one, { customer: "Acme" })).toBe(false);
  expect(open(one, { customer: ["Acme"] })).toBe(false);
  expect(open(one, { customer: ["Acme", "Globex"] })).toBe(true);
  const several: ShellFilter = { ...customer, needed: "several" };
  expect(open(several, {})).toBe(true);
  expect(open(several, { customer: ["Acme", "Globex"] })).toBe(false);
  // A default is a value, until the address clears it.
  expect(open({ ...one, default: "Acme" }, {})).toBe(false);
  expect(open({ ...one, default: "Acme" }, { customer: [] })).toBe(true);
  // A filter that is only listed or shown never holds the page back.
  expect(open(customer, {})).toBe(false);
  expect(open({ ...customer, show: "always" }, {})).toBe(false);
  // One value or none: only several hold the page back.
  const single: ShellFilter = { ...customer, pick: "one" };
  expect(open(single, {})).toBe(false);
  expect(open(single, { customer: "Acme" })).toBe(false);
  expect(open(single, { customer: ["Acme", "Globex"] })).toBe(true);
});

describe("a reader's step", () => {
  const MONTH = { period: "last_30_days" };
  it.each([
    // The month to Saturday 5 December 2026 is five days.
    [{}, {}, ["day"]],
    [{}, MONTH, ["day", "week"]],
    // The author's month stays, though it gives two points.
    [{ grain: "month" }, MONTH, ["day", "week", "month"]],
    [{}, { period: "last_year" }, ["week", "month", "quarter"]],
    // Thirteen months: 370 days is too many points, two years too few.
    [{ grain: "month", window: 13 }, {}, ["week", "month", "quarter"]],
    [{ grain: "month", window: 60 }, {}, ["month", "quarter", "year"]],
    // A metric kept by month offers no finer step.
    [
      { grain: "month", window: 13, finest_grain: "month" },
      {},
      ["month", "quarter"],
    ],
    // The author's own step stays, whatever the metric is kept at.
    [{ grain: "day", finest_grain: "week" }, MONTH, ["day", "week"]],
    [{ grain: "month", window: 13, grain_switch: false }, {}, ["month"]],
    [{ grain: "month", window: 13, draw: "own_chart" }, {}, ["month"]],
  ] as const)("offers %j under %j: %j", (inputs, search, steps) => {
    expect(trendSteps(inputs, page(search))).toEqual(steps);
  });

  it.each([
    // Three points or more: the author's step.
    [{ grain: "month" }, { period: "last_quarter" }, "month"],
    [{ grain: "week" }, MONTH, "week"],
    // Fewer: the finest step the trend offers.
    [{ grain: "month" }, MONTH, "day"],
    [{ grain: "month" }, { period: "last_7_days" }, "day"],
    [{ grain: "week" }, { period: "last_7_days" }, "day"],
    [{ grain: "month", finest_grain: "week" }, MONTH, "week"],
    // No step gives three, or no other step is offered.
    [{ grain: "month" }, { period: "yesterday" }, "month"],
    [{ grain: "month", finest_grain: "month" }, MONTH, "month"],
    [{ grain: "month", grain_switch: false }, MONTH, "month"],
    [{ grain: "month", draw: "own_chart" }, MONTH, "month"],
    // A window holds the points its author chose.
    [{ grain: "month", window: 2 }, { period: "last_7_days" }, "month"],
  ] as const)("opens %j under %j by %s", (inputs, search, step) => {
    expect(trendRanges(inputs, page(search)).grain).toBe(step);
  });

  it("compares as the page does where it opens on a finer step", () => {
    const applied = page({ period: "last_7_days" });
    const month = { grain: "month" };
    expect(trendRanges(month, applied)).toEqual({
      grain: "day",
      range: applied.range,
      comparison: applied.comparison,
    });
    // The author's step can still be chosen.
    expect(at("month", month, { period: "last_7_days" }).grain).toBe("month");
  });

  it("offers the first and last step of a year that starts in its first days", () => {
    const year = pageFilters(
      SHELL,
      { period: "year_to_date" },
      { today: "2026-03-01", weekStarts: "monday" },
    );
    expect(trendSteps({}, year)).toEqual(["day", "week", "month"]);
  });

  const at = (
    chosen: string,
    inputs: Record<string, unknown>,
    search: FilterSearch = {},
    weekStarts?: string,
  ) => trendRanges(withTrendGrain(inputs, chosen), page(search, weekStarts));

  it("keeps a window's days, from the start of the step that holds its first", () => {
    const window = { grain: "month", window: 13 };
    expect(at("week", window)).toEqual({
      grain: "week",
      range: { start: "2025-12-01", end: "2026-12-05" },
      comparison: { start: "2024-12-02", end: "2025-12-05" },
    });
    expect(at("week", window, {}, "sunday").range.start).toBe("2025-11-30");
    expect(at("quarter", window)).toEqual({
      grain: "quarter",
      range: { start: "2025-10-01", end: "2026-12-05" },
      comparison: { start: "2024-10-01", end: "2025-12-04" },
    });
  });

  it("keeps the page's period where the trend has no window", () => {
    expect(at("week", {}, MONTH).range).toEqual(page(MONTH).range);
  });

  it.each(["prior_period", "prior_year"])(
    "meets each week with one of as many days under %s",
    (compare) => {
      for (const today of ["2026-12-14", "2026-12-16", "2026-12-20"]) {
        const applied = pageFilters(
          SHELL,
          { period: "last_30_days", compare },
          { today, weekStarts: "monday" },
        );
        const { range, comparison } = trendRanges(
          withTrendGrain({}, "week"),
          applied,
        );
        const weekday = (day?: string) =>
          new Date(`${day ?? ""}T00:00:00Z`).getUTCDay();
        expect(weekday(comparison?.start)).toBe(weekday(range.start));
        // Today is not over, so the comparison has no day for it.
        expect(weekday(comparison?.end)).toBe(weekday(applied.through));
        expect((comparison?.end ?? "") < range.start).toBe(true);
      }
    },
  );

  it("compares a month trend with a year earlier at every step", () => {
    const quarter = { period: "last_quarter" };
    expect(at("day", { grain: "month" }, quarter).comparison).toEqual({
      start: "2025-07-01",
      end: "2025-09-30",
    });
    expect(trendComparisonName("day", "prior_period", "month")).toBe(
      "Last year",
    );
    expect(trendComparisonName("quarter", "prior_period", "day")).toBe(
      "Last year",
    );
    expect(trendComparisonName("week", "prior_period", "day")).toBe(
      "Previous period",
    );
  });

  it("moves a windowed trend's comparison back by its own length", () => {
    const { range, comparison } = at("day", { grain: "week", window: 8 });
    expect(range).toEqual({ start: "2026-10-12", end: "2026-12-05" });
    expect(comparison).toEqual({ start: "2026-08-18", end: "2026-10-10" });
  });

  it.each(["year", "hour", "", ["week", "day"]])(
    "draws the author's step when asked for %j",
    (chosen) => {
      const window = { grain: "month", window: 13 };
      expect(trendRanges(withTrendGrain(window, chosen), page())).toEqual(
        trendRanges(window, page()),
      );
    },
  );

  const monthly = (...names: string[]) => ({
    trend: {
      metrics: names.map((metric) => ({ dataset: "shop", metric })),
      grain: "month",
      window: 13,
    },
  });

  it("names a trend by its first metric, with a number from the second on", () => {
    const sections = [
      { blocks: [{ text: {} }, monthly("net_sales", "orders")] },
      { blocks: [monthly("orders"), monthly("net_sales"), monthly()] },
    ];
    const keys = trendGrainKeys(sections);
    expect(keys).toEqual({
      "0.1": "trend.net_sales.grain",
      "1.0": "trend.orders.grain",
      "1.1": "trend.net_sales.2.grain",
    });
    // Another section in front leaves every chart its name.
    expect(trendGrainKeys([{ blocks: [{ text: {} }] }, ...sections])).toEqual({
      "1.1": keys["0.1"],
      "2.0": keys["1.0"],
      "2.1": keys["1.1"],
    });
    // Turned round, the one trend of its metric keeps its name, and the two
    // of one metric swap theirs.
    expect(trendGrainKeys([...sections].reverse())).toEqual({
      "0.0": keys["1.0"],
      "0.1": keys["0.1"],
      "1.1": keys["1.1"],
    });
  });

  it("takes each trend's step by its name", () => {
    const sections = [
      { blocks: [{ text: {} }, monthly("net_sales")] },
      { blocks: [monthly("orders")] },
    ];
    const search = {
      // As `mb page export --filter` sends it.
      "trend.net_sales.grain": ["week"],
      "trend.orders.grain": "day",
      "trend.margin.grain": "week",
      period: "last_30_days",
    };
    const [sales, orders] = [monthly("net_sales"), monthly("orders")];
    expect(withTrendGrains(sections, search)).toEqual([
      {
        blocks: [
          { text: {} },
          { trend: { ...sales.trend, shown_grain: "week" } },
        ],
      },
      { blocks: [{ trend: { ...orders.trend, shown_grain: "day" } }] },
    ]);
    // Thirteen months by day is not offered, and no chart is named margin.
    expect(offeredTrendGrains(sections, search, page())).toEqual({
      "trend.net_sales.grain": "week",
    });
    expect(
      trendGrains({
        "trend.net_sales.2.grain": "week",
        "trend.0.1.view": "table",
        "trend.orders.grain": "hour",
        period: "week",
      }),
    ).toEqual({ "trend.net_sales.2.grain": "week" });
  });

  it("says which days a point holds, cut to those the line covers", () => {
    const range = { start: "2026-08-12", end: "2026-12-05" };
    const days = (step: string, grain: "week" | "month" | "quarter" | "year") =>
      pointDays(step, { grain, range });
    expect(days("2026-11-01", "month")).toEqual({
      start: "2026-11-01",
      end: "2026-11-30",
    });
    expect(days("2026-07-01T00:00:00.000Z", "quarter")).toEqual({
      start: "2026-08-12",
      end: "2026-09-30",
    });
    expect(days("2026-11-30", "week")).toEqual({
      start: "2026-11-30",
      end: "2026-12-05",
    });
    expect(days("2026-01-01", "year")).toEqual(range);
  });

  it("marks an unfinished quarter and year as still running", () => {
    const filters = {
      period: "year_to_date",
      range: { start: "2026-01-01", end: "2026-12-05" },
    } as const;
    expect(unfinishedStep("2026-10-01", "quarter", filters)).toBe("running");
    expect(unfinishedStep("2026-07-01", "quarter", filters)).toBeNull();
    expect(unfinishedStep("2026-01-01", "year", filters)).toBe("running");
  });
});

describe("a period that is over draws whole steps only", () => {
  // November 2026 starts on a Sunday and ends on a Monday: its first and last
  // weeks hold one day each.
  const november = (extra: FilterSearch = {}) =>
    pageFilters(
      SHELL,
      { period: "last_month", ...extra },
      { today: "2026-12-05", weekStarts: "monday" },
    );

  it("leaves out the week each end cuts, for a trend and a tile's sparkline alike", () => {
    const filters = november();
    expect(filters.range).toEqual({ start: "2026-11-01", end: "2026-11-30" });
    const drawn = { start: "2026-11-02", end: "2026-11-29" };
    expect(trendRanges({ grain: "week" }, filters).range).toEqual(drawn);
    expect(sparkRanges(filters).range).toEqual(drawn);
    expect(wholeSteps(filters.range, "week", filters)).toEqual(drawn);
  });

  it("compares as many whole weeks before them, so no week meets a part of one", () => {
    const filters = november();
    const before = { start: "2026-10-05", end: "2026-11-01" };
    expect(trendRanges({ grain: "week" }, filters).comparison).toEqual(before);
    expect(sparkRanges(filters).comparison).toEqual(before);
    expect(sparkRanges({ ...filters, comparison: null }).comparison).toBeNull();
  });

  it("ends the comparison with the last complete day where a source is behind, by week as by day", () => {
    const late = pageFilters(
      SHELL,
      { period: "last_month" },
      { today: "2026-12-05", through: "2026-11-20", weekStarts: "monday" },
    );
    const before = { start: "2026-10-05", end: "2026-10-23" };
    expect(trendRanges({ grain: "week" }, late).comparison).toEqual(before);
    expect(sparkRanges(late).comparison).toEqual(before);
    // Its last complete day is before the first whole week.
    expect(
      sparkRanges({ ...late, through: "2026-11-01" }).comparison,
    ).toBeNull();
  });

  it("compares the same whole weeks a year earlier", () => {
    const filters = november({ compare: "prior_year" });
    const yearBefore = { start: "2025-11-03", end: "2025-11-30" };
    expect(trendRanges({ grain: "week" }, filters).comparison).toEqual(
      yearBefore,
    );
    expect(sparkRanges(filters).comparison).toEqual(yearBefore);
  });

  it("keeps a window's steps, ending on the last whole one", () => {
    expect(trendRanges({ grain: "week", window: 6 }, november())).toEqual({
      grain: "week",
      range: { start: "2026-10-19", end: "2026-11-29" },
      comparison: { start: "2026-09-07", end: "2026-10-18" },
    });
  });

  it("ends a window on the last whole step where the period holds none", () => {
    // Wednesday 9 December: yesterday is a Tuesday, one day into its week.
    const filters = pageFilters(
      SHELL,
      { period: "yesterday" },
      { today: "2026-12-09", weekStarts: "monday" },
    );
    const ranges = trendRanges({ grain: "week", window: 13 }, filters);
    expect(ranges.range).toEqual({ start: "2026-09-07", end: "2026-12-06" });
    expect(coveredDays({ grain: "week", window: 13 }, filters, ranges)).toEqual(
      ranges.range,
    );
    expect(noteDays({ grain: "week", window: 13 }, filters, ranges)).toEqual({
      start: "2026-09-07",
      end: "2026-12-08",
    });
  });

  it("cuts a window to whole steps of the step a reader chose, then counts back", () => {
    const inputs = withTrendGrain({ grain: "month", window: 13 }, "quarter");
    // November ends inside the last quarter: the window ends with September.
    expect(trendRanges(inputs, november()).range).toEqual({
      start: "2025-07-01",
      end: "2026-09-30",
    });
  });

  it("says which days are held only where some are left out", () => {
    const filters = november();
    const weekly = trendRanges({ grain: "week" }, filters);
    expect(coveredDays({ grain: "week" }, filters, weekly)).toEqual(
      weekly.range,
    );
    expect(noteDays({ grain: "week" }, filters, weekly)).toEqual(filters.range);
    const daily = trendRanges({ grain: "day" }, filters);
    expect(coveredDays({ grain: "day" }, filters, daily)).toBeNull();
    const months = { grain: "month", window: 13 };
    expect(
      coveredDays(months, filters, trendRanges(months, filters)),
    ).toBeNull();
  });

  it("starts a month step on the first of the next month when the period starts inside one", () => {
    expect(
      wholeSteps({ start: "2026-02-15", end: "2026-11-20" }, "month", {
        period: "last_year",
        weekStarts: "monday",
      }),
    ).toEqual({ start: "2026-03-01", end: "2026-10-31" });
  });

  it("leaves a running period, a day step and a period with no whole step as they are", () => {
    const running = pageFilters(
      SHELL,
      { period: "month_to_date" },
      { today: "2026-12-09", weekStarts: "monday" },
    );
    expect(trendRanges({ grain: "week" }, running).range).toEqual(
      running.range,
    );
    expect(sparkRanges(running).range).toEqual(running.range);
    const filters = november();
    expect(wholeSteps(filters.range, "day", filters)).toEqual(filters.range);
    // Three days of a Monday-to-Sunday week hold no whole week.
    expect(
      wholeSteps({ start: "2026-11-03", end: "2026-11-05" }, "week", filters),
    ).toEqual({ start: "2026-11-03", end: "2026-11-05" });
  });
});

describe("unfinishedWords", () => {
  const range = { start: "2026-11-24", end: "2026-11-24" };

  it("says a running step runs to date and a cut one how much it holds", () => {
    const words = (period: "month_to_date" | "yesterday", step: string) =>
      unfinishedWords(step, "week", { period, range });
    expect(words("month_to_date", "2026-11-23")).toBe("to date");
    expect(words("yesterday", "2026-11-23")).toBe("(1 of 7 days)");
    expect(words("yesterday", "2026-11-09")).toBeNull();
    // The same with the last complete day: today is 25 November.
    const through = "2026-11-24";
    const said = (period: "last_month" | "yesterday", last: string) =>
      unfinishedWords("2026-11-23", "week", { period, range, through: last });
    expect(said("yesterday", through)).toBe("(1 of 7 days)");
    // A source that is behind: not even the day it holds is complete.
    expect(said("yesterday", "2026-11-22")).toBe("to date");
  });
});

describe("numbers set against a plan", () => {
  const SALES = "shop.net_sales";
  const PLAN = "shop.plan_net_sales";
  const GAP = "shop.plan_variance_of_net_sales";
  const BLOCK = [SALES, PLAN, GAP];
  const on = (
    today: string,
    period: string,
    days: { through?: string; late?: Record<string, string> } = {},
  ) =>
    pageFilters(
      SHELL,
      { period, compare: "prior_year" },
      { today, ...days, weekStarts: "monday" },
    );
  const month = { metrics: BLOCK, grain: "month", draw: "bullet" };

  it("knows a plan by the names the standard gives it, and only beside its metric", () => {
    expect(plannedMetrics([...BLOCK, "shop.orders"])).toEqual(BLOCK);
    expect(plannedMetrics([SALES, PLAN])).toEqual([SALES, PLAN]);
    expect(plannedMetrics([GAP])).toEqual([GAP]);
    // Nothing is compared with a plan that stands alone, and a name that only
    // starts like one is a metric of its own.
    expect(plannedMetrics([PLAN, "shop.plan_upgrades"])).toEqual([]);
    expect(plannedMetrics([SALES, "shop.plan_orders"])).toEqual([]);
  });

  it("holds the actual, its plan and the gap to the same complete days of a running month", () => {
    // 27 December: its plan is there since midnight, its sales are not loaded.
    const page = on("2026-12-27", "month_to_date", { through: "2026-12-26" });
    const block = filtersFor(page, BLOCK);
    expect(block).toMatchObject({
      range: { start: "2026-12-01", end: "2026-12-26" },
      asked: { start: "2026-12-01", end: "2026-12-27" },
      comparison: { start: "2025-12-01", end: "2025-12-26" },
    });
    // The number is that of the complete days, so its change needs no other.
    expect(block.whole).toBeUndefined();
    for (const metric of BLOCK)
      expect(filtersFor(block, [metric]).range).toEqual(block.range);
    // Each step of a chart is cut the same way, and only the last one is.
    const year = on("2026-12-27", "year_to_date", { through: "2026-12-26" });
    const chart = filtersFor(year, BLOCK);
    const ranges = trendRanges(month, chart);
    expect(ranges.range).toEqual({ start: "2026-01-01", end: "2026-12-26" });
    expect(coveredDays(month, chart, ranges)).toEqual(ranges.range);
    expect(unfinishedWords("2026-12-01", "month", chart)).toBe("to date");
    // A block without a plan keeps today, as before.
    expect(filtersFor(year, [SALES])).toBe(year);
  });

  it("reads a two-day gap in the loads as two days, not one", () => {
    const page = on("2026-12-27", "month_to_date", { through: "2026-12-25" });
    expect(filtersFor(page, BLOCK).range.end).toBe("2026-12-25");
  });

  it.each(["last_month", "last_quarter", "last_year"])(
    "changes nothing of %s once all of it is loaded",
    (period) => {
      const page = on("2027-01-01", period, { through: "2026-12-31" });
      expect(filtersFor(page, BLOCK)).toEqual(page);
      expect(trendRanges(month, filtersFor(page, BLOCK))).toEqual(
        trendRanges(month, page),
      );
    },
  );

  it("counts the last day of a month once it is over and loaded", () => {
    // On 31 December the month still runs: its last complete day is the 30th.
    expect(
      filtersFor(
        on("2026-12-31", "month_to_date", { through: "2026-12-30" }),
        BLOCK,
      ).range,
    ).toEqual({ start: "2026-12-01", end: "2026-12-30" });
    // The day after, the month is over. Until the 31st is loaded it is left out.
    const early = on("2027-01-01", "last_month", { through: "2026-12-30" });
    expect(filtersFor(early, BLOCK).range.end).toBe("2026-12-30");
    const loaded = on("2027-01-01", "last_month", { through: "2026-12-31" });
    expect(filtersFor(loaded, BLOCK).range).toEqual({
      start: "2026-12-01",
      end: "2026-12-31",
    });
  });

  it("keeps the last month of a quarter that is over, to the day it is loaded to", () => {
    const page = on("2027-01-01", "last_quarter", { through: "2026-12-30" });
    expect(trendRanges(month, filtersFor(page, BLOCK)).range).toEqual({
      start: "2026-10-01",
      end: "2026-12-30",
    });
  });

  it("goes by the sources of the actual: a plan is written ahead", () => {
    const page = on("2026-12-27", "month_to_date", {
      through: "2026-12-26",
      late: { [PLAN]: "2026-01-02", [GAP]: "2026-01-02" },
    });
    expect(filtersFor(page, BLOCK).range.end).toBe("2026-12-26");
    const behind = on("2026-12-27", "month_to_date", {
      through: "2026-12-26",
      late: { [SALES]: "2026-12-20", [GAP]: "2026-12-20" },
    });
    expect(filtersFor(behind, BLOCK).range.end).toBe("2026-12-20");
    // Also where the block shows the gap alone, or beside its plan.
    expect(filtersFor(behind, [GAP]).range.end).toBe("2026-12-20");
    expect(filtersFor(page, [GAP]).range.end).toBe("2026-12-26");
    expect(filtersFor(page, [GAP, PLAN]).range.end).toBe("2026-12-26");
  });

  it("keeps a month that is over whole where only the plan was loaded long ago", () => {
    const page = on("2026-12-27", "last_month", {
      through: "2026-12-26",
      late: { [PLAN]: "2026-11-01", [GAP]: "2026-11-01" },
    });
    for (const block of [[GAP], [GAP, PLAN], BLOCK]) {
      const own = filtersFor(page, block);
      expect(own.range).toEqual({ start: "2026-11-01", end: "2026-11-30" });
      expect(own.asked).toBeUndefined();
    }
  });

  it("takes the plan of a metric from its own dataset where that has one", () => {
    expect(
      plannedMetrics(["stores.orders", "web.orders", "web.plan_orders"]),
    ).toEqual(["web.orders", "web.plan_orders"]);
    expect(plannedMetrics(["web.orders", "budget.plan_orders"])).toEqual([
      "web.orders",
      "budget.plan_orders",
    ]);
  });

  it("sets all of the month before against its plan on a month's first day", () => {
    const first = on("2027-01-01", "month_to_date");
    const block = filtersFor(first, BLOCK);
    expect(block.range).toEqual({ start: "2026-12-01", end: "2026-12-31" });
    expect(block.asked).toBeUndefined();
    // Loaded to the 29th, the plan ends there too and the shown month stays.
    const late = filtersFor(
      on("2027-01-01", "month_to_date", { through: "2026-12-29" }),
      BLOCK,
    );
    expect(late).toMatchObject({
      range: { start: "2026-12-01", end: "2026-12-29" },
      asked: first.range,
      steppedBack: first.steppedBack,
    });
  });

  it("compares nothing in today, with no complete day", () => {
    const [period, today] = ["today", "2026-12-27"];
    const block = filtersFor(on(today, period), BLOCK);
    // An empty range: neither the plan nor the gap can count the day.
    expect(block.range.end < block.range.start).toBe(true);
    expect(block.soFar).toBe(true);
    const ranges = trendRanges(month, block);
    expect(ranges.range.end < ranges.range.start).toBe(true);
    expect(coveredDays(month, block, ranges)).toBeNull();
    // The metric's own tile still shows the day so far.
    const tiles = { ...on(today, period), planned: BLOCK };
    expect(filtersFor(tiles, [SALES]).range).toEqual({
      start: today,
      end: today,
    });
    expect(filtersFor(tiles, [GAP]).range).toEqual(block.range);
  });

  it("ends a chart of the last months on the last complete one where the period has just begun", () => {
    const block = filtersFor(on("2027-01-01", "year_to_date"), BLOCK);
    expect(trendRanges({ ...month, window: 12 }, block).range).toEqual({
      start: "2026-01-01",
      end: "2026-12-31",
    });
  });
});

it("reads a period, a comparison and a currency sent as a list of one, and says which names it reads", () => {
  const filters: ShellFilter[] = [
    { name: "period", kind: "period" },
    { name: "compare", kind: "compare" },
    { name: "currency", kind: "currency" },
    { name: "country", kind: "dimension", dimension: "customers.country" },
  ];
  const [period, compare, currency, country] = filters as [
    ShellFilter,
    ShellFilter,
    ShellFilter,
    ShellFilter,
  ];
  expect(
    pageFilters(
      filters,
      { period: ["last_month"], compare: ["prior_year"], currency: ["DKK"] },
      { today: "2026-12-29", weekStarts: "monday" },
    ),
  ).toMatchObject({
    period: "last_month",
    compare: "prior_year",
    currency: "DKK",
  });
  for (const value of ["last_month", ["last_month"], "", []])
    expect(readsFilter(period, value)).toBe(true);
  for (const value of ["last month", ["last_month", "today"], "prior_year"])
    expect(readsFilter(period, value)).toBe(false);
  expect(readsFilter(compare, "none")).toBe(true);
  expect(readsFilter(compare, "last_year")).toBe(false);
  // Only the data knows a dimension's values, and any text labels a page.
  expect(readsFilter(country, "Atlantis")).toBe(true);
  expect(readsFilter(currency, "anything")).toBe(true);
});
