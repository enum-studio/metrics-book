import {
  breakdownAql,
  figureAql,
  scalarAql,
  segmentDimension,
  seriesAql,
  tableColumnsQuery,
} from "@metrics-book/charts/page-queries";
import { describe, expect, it } from "vitest";
import {
  COMPILED_SQL_ENTRIES,
  DAY_TURN_MS,
  compileDigest,
  compiledSqlCache,
  compiledHere,
  compiledSqlHorizon,
  compiledSqlDay,
  compiledSqlKey,
  fixedPageDates,
  hasIntradayBound,
  sqlKept,
  type CompiledSqlRequest,
  utcDayOf,
} from "./compiled-sql.js";
import { queryAnswerKey } from "./query-answers.js";

const filter = { field: "orders.country", operator: "is", values: ["DK"] };
const input = { filters: [filter], conditions: [], sorts: [], dateDrills: [] };
const request: CompiledSqlRequest = {
  dataset: "ecommerce_sales",
  aql: "explore { measures { total_net_sales_excl_vat } }",
  input,
  semanticSourceDigest: "a".repeat(64),
  runs: "served:run_1@2026-12-02T08:00:00Z",
  utcDay: "2026-12-02",
};

describe("compiledSqlKey", () => {
  it("changes with everything the SQL is compiled from", () => {
    const key = compiledSqlKey(request);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(compiledSqlKey({ ...request })).toBe(key);
    for (const changed of [
      { dataset: "ecommerce_profit" },
      { aql: `${request.aql} ` },
      { input: undefined },
      { input: { ...input, filters: [{ ...filter, values: ["SE"] }] } },
      { semanticSourceDigest: "b".repeat(64) },
      { semanticSourceDigest: null },
    ] satisfies Partial<CompiledSqlRequest>[])
      expect(compiledSqlKey({ ...request, ...changed })).not.toBe(key);
  });

  it("stays the same across a publish, which changes the rows and not the SQL", () => {
    const published: CompiledSqlRequest = {
      ...request,
      runs: "served:run_2@2026-12-02T09:00:00Z",
    };
    expect(compiledSqlKey(published)).toBe(compiledSqlKey(request));
  });

  it("stays the same across UTC days for SQL no day changes", () => {
    const tomorrow: CompiledSqlRequest = { ...request, utcDay: "2026-12-03" };
    expect(compiledSqlKey(tomorrow)).toBe(compiledSqlKey(request));
  });

  it("holds the day for SQL that holds through one UTC day only", () => {
    const today = compiledSqlKey(request, "2026-12-02");
    expect(today).not.toBe(compiledSqlKey(request));
    expect(compiledSqlKey(request, "2026-12-03")).not.toBe(today);
    expect(compiledSqlKey({ ...request }, "2026-12-02")).toBe(today);
  });

  it("is keyed by the dataset's own compile digest, else the whole source's, else nothing", () => {
    const own = "c".repeat(64);
    const whole = "a".repeat(64);
    const catalog = {
      semanticSourceDigest: whole,
      datasetDigest: (dataset: string) =>
        dataset === "ecommerce_sales" ? own : undefined,
    };
    expect(compileDigest(catalog, "ecommerce_sales")).toBe(own);
    expect(compileDigest(catalog, "ecommerce_site")).toBe(whole);
    expect(compileDigest({ semanticSourceDigest: whole }, "x")).toBe(whole);
    // Without the whole source's digest nothing is kept, own digest or not.
    expect(
      compileDigest({ datasetDigest: () => own }, "ecommerce_sales"),
    ).toBeUndefined();
  });

  it("reads the day in UTC", () => {
    expect(utcDayOf(Date.UTC(2026, 11, 2, 23, 59, 59))).toBe("2026-12-02");
    expect(utcDayOf(Date.UTC(2026, 11, 3, 0, 0, 0))).toBe("2026-12-03");
  });
});

it("recognizes absolute page filters and falls back on structured, rolling and computed dates", () => {
  const page =
    "explore { dimensions { bucket: orders.day | week() } measures { value: sales } filters { orders.day >= @2026-01-01, orders.day <= @2026-01-31 } sorts { bucket asc } }";
  expect(fixedPageDates(page, undefined)).toBe(true);
  // An alert's period: its end date is exclusive, and still a fixed date.
  const alert =
    "explore { dimensions { group_0: orders.country } measures { value: sales, source_check: mb_source_0a1b } filters { orders.day >= @2026-01-05, orders.day < @2026-01-12 } }";
  expect(fixedPageDates(alert, undefined)).toBe(true);
  // Each filter is checked on its own: an absolute date on any field, with
  // any comparison, is fixed whatever the other filters say.
  for (const fixed of [
    alert.replace("orders.day <", "orders.other_day <"),
    alert.replace("orders.day <", "orders.day >"),
  ])
    expect(fixedPageDates(fixed, undefined)).toBe(true);
  for (const other of [
    alert.replace("< @2026-01-12", "< @(last 2 hours)"),
    alert.replace("< @2026-01-12", "< orders.other_day"),
    page.replace("@2026-01-31", "current_date"),
    page.replace("@2026-01-31", "@(last 2 hours)"),
    page.replace("value: sales", "value: now()"),
    page.replace("sales", "today"),
    page.replace("week()", "future_calendar_function()"),
    // figureAql writes no such literal, so this measure is not one of its own.
    page.replace(
      "value: sales",
      "value: sales | where(orders.k == 'x\u2028y')",
    ),
    page.replace(
      "value: sales",
      "value: sales | where(orders.k == 'x\\\u2029')",
    ),
  ])
    expect(fixedPageDates(other, undefined)).toBe(false);
  expect(
    fixedPageDates(page, {
      filters: [],
      conditions: [{ expr: "orders.day matches @(last 595 minutes)" }],
      dateDrills: [],
      sorts: [],
    }),
  ).toBe(false);
});

it("recognizes a page's own filters and a reader's row rules, and no input that could name a period", () => {
  const page =
    "explore { dimensions { bucket: orders.day | week() } measures { value: sales } filters { orders.day >= @2026-01-01, orders.day <= @2026-01-31 } sorts { bucket asc } }";
  type Input = NonNullable<Parameters<typeof fixedPageDates>[1]>;
  const input = (over: Partial<Input>): Input => ({
    filters: [],
    conditions: [],
    dateDrills: [],
    sorts: [],
    ...over,
  });
  const is = (field: string, values: (string | boolean)[]) => ({
    field,
    operator: "is",
    values,
  });
  // A dimension filter from the filter bar and a row rule's values.
  for (const fixed of [
    input({
      filters: [
        is("partners.market", ["DK", "SE"]),
        is("orders.shipping_country_code", ["NO"]),
        is("partners.active", [true]),
        is("orders.day", ["2026-01-15"]),
      ],
    }),
    input({ sorts: [{ field: "partners.name", direction: "desc" }] }),
    input({ dateDrills: [{ field: "orders.day", grain: "month" }] }),
  ])
    expect(fixedPageDates(page, fixed)).toBe(true);
  for (const other of [
    input({ filters: [is("orders.day", ["today"])] }),
    input({ filters: [is("orders.day", ["last 7 days"])] }),
    input({ filters: [is("orders.day", ["@(last 2 hours)"])] }),
    input({ filters: [is("partners.name", ["Last Minute Deals"])] }),
    input({ filters: [is("orders.today", ["x"])] }),
    input({
      filters: [{ ...is("orders.day", ["2026-01-15"]), operator: "matches" }],
    }),
    input({
      filters: [{ ...is("orders.day", ["2026-01-15"]), modifier: "start" }],
    }),
    input({ filters: [is("now()", ["x"])] }),
    input({
      filters: [{ or: [{ filters: [is("partners.market", ["DK"])] }] }],
    }),
    input({ conditions: [{ expr: "partners.market = 'DK'" }] }),
    input({ dateDrills: [{ field: "orders.day", grain: "hour" }] }),
    input({ sorts: [{ field: "now()", direction: "asc" }] }),
  ])
    expect(fixedPageDates(page, other)).toBe(false);
  // A fixed input never makes a rolling AQL fixed.
  expect(
    fixedPageDates(
      page.replace("@2026-01-31", "@(last 2 hours)"),
      input({ filters: [is("partners.market", ["DK"])] }),
    ),
  ).toBe(false);
});

it("recognizes the planner's grouped KPI dates only when every measure has fixed bounds", () => {
  const range = "orders.day >= @2026-01-01, orders.day <= @2026-12-11";
  const measures = `m0: sales | where(${range}), m1: returns | where(${range})`;
  const page = `explore { measures { ${measures} } filters { ${range} } }`;
  expect(fixedPageDates(page, undefined)).toBe(true);
  const grouped = (count: number) =>
    page.replace(
      measures,
      Array.from(
        { length: count },
        (_, n) => `m${String(n)}: sales | where(${range})`,
      ).join(", "),
    );
  for (const count of [4, 5, 12])
    expect(fixedPageDates(grouped(count), undefined)).toBe(true);
  const wide = grouped(12);
  for (const other of [
    wide.replace("m11: sales | where(", "m11: sales | where(now(), "),
    wide.replace("m7: sales", "m7: today"),
    page.replace("m1: returns", "m1: today"),
    page.replace("returns | where(", "returns | where(now(), "),
    page.replace("m0: sales", "m0: sales + now()"),
    page.replace("<= @2026-12-11", "<= orders.other_day"),
    page.replace("<= @2026-12-11", "<= @(last 2 hours)"),
    page.replace("), m1", ") | last_hour(), m1"),
    page
      .replace("orders.day >=", "orders.today >=")
      .replace("orders.day <=", "orders.today <="),
    page.replace("filters {", "sorts { bucket asc } unexpected {"),
  ])
    expect(fixedPageDates(other, undefined)).toBe(false);
});

describe("a figure limited by where", () => {
  const range = { start: "2026-01-01", end: "2026-12-11" };
  const day = "orders.day";
  const dates = `${day} >= @2026-01-01, ${day} <= @2026-12-11`;
  type Values = (string | number | boolean)[];
  const figure = (values: Values, field = "orders.channel") =>
    figureAql({ metric: "sales", where: [{ field, label: "", values }] });
  const web = figure(["web"]);

  it("is recognized beside whole metrics in every shape a page sends", () => {
    for (const aql of [
      scalarAql(web, day, range),
      seriesAql(web, day, range, "week"),
      // page-plan's merged scalars and merged series.
      `explore { measures { m0: sales | where(${dates}), m1: ${web} | where(${dates}) } filters { ${dates} } }`,
      `explore { dimensions { bucket: ${day} | month() } measures { m0: ${web} | where(${dates}), m1: ${web} | where(${dates}) } filters { (${day} >= @2025-01-01 and ${day} <= @2025-12-11) or (${day} >= @2026-01-01 and ${day} <= @2026-12-11) } sorts { bucket asc } }`,
      breakdownAql(
        {
          dataset: "shop",
          date: day,
          by: "orders.country",
          tiles: [
            { index: 0, metric: "sales" },
            {
              index: 1,
              metric: "sales",
              where: [{ field: "orders.channel", label: "", values: ["web"] }],
            },
          ],
        },
        range,
      ),
      tableColumnsQuery("orders.country", ["sales", web], {
        anonymous: true,
        date: day,
        range,
      }).aql,
    ])
      for (const horizon of ["any_day", "one_day"] as const)
        expect(fixedPageDates(aql, undefined, horizon), aql).toBe(true);
  });

  it("is recognized with each kind of value figureAql writes", () => {
    for (const values of [
      ["web", "app", "store"],
      [true],
      [false, true],
      ["O'Brien & Sons, (Ltd) \\ | where(x == y)"],
      ["a $b", "two\nlines"],
      ["2026-01-15"],
      [""],
    ] satisfies Values[])
      expect(
        fixedPageDates(scalarAql(figure(values), day, range), undefined),
        figure(values),
      ).toBe(true);
    const both = figureAql({
      metric: "sales",
      where: [
        { field: "orders.channel", label: "", values: ["web", "app"] },
        { field: "orders.is_new", label: "", values: [true] },
      ],
    });
    expect(fixedPageDates(scalarAql(both, day, range), undefined)).toBe(true);
  });

  it("is refused when a text value could name a time, as a page filter's is", () => {
    for (const value of ["now", "in 2 hrs", "2hours", "15", "@now"])
      for (const values of [[value], ["web", value]])
        for (const horizon of ["any_day", "one_day"] as const)
          expect(
            fixedPageDates(
              scalarAql(figure(values, day), day, range),
              undefined,
              horizon,
            ),
            value,
          ).toBe(false);
    // A day's word moves from day to day, and holds through one.
    for (const value of ["today", "last month", "Monday"]) {
      const aql = scalarAql(figure([value], day), day, range);
      expect(fixedPageDates(aql, undefined)).toBe(false);
      expect(fixedPageDates(aql, undefined, "one_day")).toBe(true);
    }
    // What a number means on a date field is anfra's to say.
    for (const values of [[5], [-1.5, 20], ["web", 5]])
      for (const horizon of ["any_day", "one_day"] as const)
        expect(
          fixedPageDates(
            scalarAql(figure(values), day, range),
            undefined,
            horizon,
          ),
        ).toBe(false);
    // One moving figure is enough to refuse a merged query.
    const merged = `explore { measures { m0: ${web} | where(${dates}), m1: ${figure(["today"], day)} | where(${dates}) } filters { ${dates} } }`;
    expect(fixedPageDates(merged, undefined)).toBe(false);
  });

  it("is refused when its text is not exactly what figureAql writes", () => {
    const page = scalarAql(web, day, range);
    expect(page).toContain("sales | where(orders.channel == 'web')");
    for (const [from, to] of [
      ["== 'web'", '== "web"'],
      ["== 'web'", "!= 'web'"],
      ["== 'web'", "is 'web'"],
      ["== 'web'", "=='web'"],
      ["== 'web'", "== 'w\\eb'"],
      ["== 'web'", "== 'w$eb'"],
      ["== 'web'", "== 'w\neb'"],
      ["== 'web'", "== 'w\u001beb'"],
      ["== 'web'", "== 'w\\\u001beb'"],
      ["== 'web'", "== 'w{e}b'"],
      ["== 'web'", "== web"],
      ["== 'web'", "== @today"],
      ["== 'web'", "== now()"],
      ["== 'web'", "== 1.0"],
      ["== 'web'", "== 1e5"],
      ["== 'web'", "in ['web']"],
      ["== 'web'", "in ['web','app']"],
      ["== 'web'", "== 'web' or orders.day == 'web'"],
      ["== 'web'", "== 'web', orders.day matches @(last 2 hours)"],
      ["== 'web')", "== 'web') | where(orders.channel == 'app')"],
      ["== 'web')", "== 'web') | last_hour()"],
      ["== 'web')", "== 'web') + now()"],
      ["orders.channel", "channel"],
      ["orders.channel", "orders.today"],
      ["value: sales", "value: today"],
      ["value: sales", "value: count(orders.id)"],
      ["sales | where(", "sales |where("],
    ] as const) {
      const other = page.replace(from, () => to);
      expect(other).not.toBe(page);
      for (const horizon of ["any_day", "one_day"] as const)
        expect(fixedPageDates(other, undefined, horizon), other).toBe(false);
    }
    // Only as a measure: the same text anywhere else is refused.
    expect(
      fixedPageDates(
        `explore { dimensions { ${web} } measures { value: sales } }`,
        undefined,
      ),
    ).toBe(false);
  });
});

it("recognizes the planner's merged series windows only when every bound is a fixed date", () => {
  const window = (start: string, end: string) =>
    `orders.day >= @${start}, orders.day <= @${end}`;
  const series = `explore { dimensions { bucket: orders.day | month() } measures { m0: sales | where(${window("2025-01-01", "2025-12-11")}), m1: sales | where(${window("2026-01-01", "2026-12-11")}) } filters { (orders.day >= @2025-01-01 and orders.day <= @2025-12-11) or (orders.day >= @2026-01-01 and orders.day <= @2026-12-11) } sorts { bucket asc } }`;
  expect(fixedPageDates(series, undefined)).toBe(true);
  for (const other of [
    series.replace("<= @2026-12-11)", "<= @(last 2 hours))"),
    series.replace("<= @2026-12-11)", "<= @today)"),
    series.replace("<= @2026-12-11)", "<= orders.other_day)"),
    series.replace(
      "(orders.day >= @2026-01-01",
      "(orders.today >= @2026-01-01",
    ),
    series.replace(" or (", " or orders.day >= @2026-01-01 or ("),
    series.replace("@2026-12-11)", "@2026-12-11) or (now()"),
    series.replace(
      " and orders.day <= @2025-12-11",
      " and orders.day matches @(last 2 days)",
    ),
  ])
    expect(fixedPageDates(other, undefined)).toBe(false);
  // A window of a day period holds through one UTC day only.
  const daily = series.replace("<= @2026-12-11)", "matches @today)");
  expect(fixedPageDates(daily, undefined)).toBe(false);
  // Under a one day horizon a window may end today, and still never in hours.
  const ending = (bound: string) =>
    series.replaceAll("<= @2026-12-11)", `<= ${bound})`);
  expect(fixedPageDates(ending("@today"), undefined, "one_day")).toBe(true);
  expect(fixedPageDates(ending("@today"), undefined)).toBe(false);
  expect(fixedPageDates(ending("@(last 2 hours)"), undefined, "one_day")).toBe(
    false,
  );
});

it("holds a relative period of a day or coarser for one UTC day, and never a window of hours", () => {
  const page = (filters: string) =>
    `explore { dimensions { partner: partners.partner } measures { total_cost: total_cost } filters { ${filters} } sorts { total_cost desc nulls last } }`;
  const range = "partners.day >= @2026-11-01, partners.day <= @2026-11-30";
  // Absolute dates hold on every day.
  expect(fixedPageDates(page(range), undefined)).toBe(true);
  expect(
    fixedPageDates(page(`${range}, partners.region is not null`), undefined),
  ).toBe(true);
  for (const period of [
    "@(last month)",
    "@(last 30 days)",
    "@(this year)",
    "@(month to date)",
    "@yesterday",
    "@(2 weeks ago)",
  ]) {
    const relative = page(`partners.day matches ${period}`);
    // Through one UTC day only: the key that replays it holds the day.
    expect(fixedPageDates(relative, undefined, "one_day")).toBe(true);
    expect(fixedPageDates(relative, undefined)).toBe(false);
  }
  expect(
    fixedPageDates(
      page("partners.day >= @(last 30 days)"),
      undefined,
      "one_day",
    ),
  ).toBe(true);
  for (const other of [
    "partners.day matches @(last 2 hours)",
    "partners.day matches @(last 90 minutes)",
    "partners.day matches @now",
    "partners.day matches @(last 2 fortnights)",
    "partners.day matches @(the day before payday)",
    "partners.day >= now()",
    "partners.day matches @2026-11-01",
    "partners.region == 'DK'",
  ])
    expect(fixedPageDates(page(other), undefined, "one_day")).toBe(false);
});

it("recognizes no clause whose parentheses are unbalanced or may sit in a string", () => {
  for (const horizon of ["any_day", "one_day"] as const)
    for (const aql of [
      // The reviewer's: a string's parenthesis left the clause with no item.
      `explore { dimensions { fct.order_date } measures { n: count(fct.id) | where (fct.order_date matches @(last 2 hours)) | where (fct.note != ")") } }`,
      "explore { dimensions { fct.order_date ) } }",
      "explore { dimensions { fct.order_date } sorts { fct.order_date asc ( } }",
      "explore { measures { n: count(fct.id) } filters { fct.day >= @2026-01-01, fct.day <= @2026-01-31) } }",
      `explore { dimensions { fct.order_date } filters { fct.note == "(" } }`,
    ])
      expect(fixedPageDates(aql, undefined, horizon), aql).toBe(false);
});

it("refuses input values that could name a time, the reviewer's included", () => {
  const page =
    "explore { dimensions { partner: partners.partner } measures { total_cost: total_cost } }";
  const valued = (value: string) => ({
    filters: [{ field: "partners.day", operator: "is", values: [value] }],
    conditions: [],
    sorts: [],
    dateDrills: [],
  });
  for (const value of ["DK", "Acme Partners", "2026-01-15", "2026-01"])
    expect(fixedPageDates(page, valued(value))).toBe(true);
  for (const value of [
    "2hours",
    "last2hours",
    "in 2 hrs",
    "2 hrs",
    "30 mins",
    "in 30m",
    "-2h",
    "PT2H",
    "noon",
    "midnight",
    "tonight",
    "tmr",
    "now",
  ]) {
    expect(fixedPageDates(page, valued(value))).toBe(false);
    expect(fixedPageDates(page, valued(value), "one_day")).toBe(false);
  }
  // A number that is not a whole ISO date or month could count from now, by
  // days or by hours: unknown, so neither horizon holds it.
  for (const value of ["15", "12/31", "-1", "12:30", "2026"]) {
    expect(fixedPageDates(page, valued(value))).toBe(false);
    expect(fixedPageDates(page, valued(value), "one_day")).toBe(false);
  }
  // A calendar word holds through one UTC day, never across days.
  for (const value of ["ytd", "Q1", "Monday", "last month", "Jan"]) {
    expect(fixedPageDates(page, valued(value))).toBe(false);
    expect(fixedPageDates(page, valued(value), "one_day")).toBe(
      !/\d/u.test(value),
    );
  }
});

it("keys a relative period by its UTC day, and nothing near midnight", () => {
  const noon = Date.UTC(2026, 11, 12, 12);
  const oneDay = { anyDay: false, oneDay: true };
  expect(compiledSqlDay(oneDay, noon)).toBe("2026-12-12");
  // SQL that holds on every day, or fits neither horizon, has no day.
  expect(compiledSqlDay({ anyDay: true, oneDay: true }, noon)).toBeUndefined();
  expect(
    compiledSqlDay({ anyDay: false, oneDay: false }, noon),
  ).toBeUndefined();
  // anfra could compile the run after midnight: no day-keyed read or write.
  const midnight = Date.UTC(2026, 11, 13);
  expect(compiledSqlDay(oneDay, midnight - DAY_TURN_MS)).toBe("2026-12-12");
  expect(compiledSqlDay(oneDay, midnight - DAY_TURN_MS + 1)).toBeUndefined();
  expect(compiledSqlDay(oneDay, midnight)).toBe("2026-12-13");
  // A month's last day turns into the next month and year.
  expect(
    compiledSqlDay(oneDay, Date.UTC(2026, 11, 31, 23, 59, 45)),
  ).toBeUndefined();
});

it("never serves a key from 23:59 UTC at 00:00", () => {
  const request = {
    dataset: "partner_costs",
    aql: "explore { measures { total_cost } filters { partners.day matches @(last month) } }",
    input: undefined,
    semanticSourceDigest: "a".repeat(64),
    runs: "served:run_1@t1",
    limit: 100,
    maxBytes: 1024,
  };
  const before = utcDayOf(Date.UTC(2026, 11, 11, 23, 59, 59, 999));
  const after = utcDayOf(Date.UTC(2026, 11, 12, 0, 0, 0, 0));
  expect(before).toBe("2026-12-11");
  expect(after).toBe("2026-12-12");
  expect(queryAnswerKey({ ...request, utcDay: before })).not.toBe(
    queryAnswerKey({ ...request, utcDay: after }),
  );
});

describe("compiledSqlCache", () => {
  const held = (sql: string) => compiledHere({ sql });
  it("keeps SQL until its TTL, then forgets it", () => {
    let now = 0;
    const cache = compiledSqlCache({ ttlMs: 1000, now: () => now });
    cache.set("k", held("select 1"));
    now = 999;
    expect(cache.get("k")?.sql).toBe("select 1");
    now = 1000;
    expect(cache.get("k")).toBeUndefined();
    expect(cache.size).toBe(0);
    expect(cache.bytes).toBe(0);
  });

  it("drops the least recently used entry past its count", () => {
    const cache = compiledSqlCache({ entries: 2 });
    cache.set("a", held("select a"));
    cache.set("b", held("select b"));
    expect(cache.get("a")?.sql).toBe("select a");
    cache.set("c", held("select c"));
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")?.sql).toBe("select a");
    expect(cache.get("c")?.sql).toBe("select c");
    expect(cache.size).toBe(2);
  });

  it("keeps its SQL within its bytes, and never one SQL over an eighth of them", () => {
    const cache = compiledSqlCache({ bytes: 800 });
    cache.set("big", held("x".repeat(51)));
    expect(cache.get("big")).toBeUndefined();
    for (const name of ["a", "b", "c", "d", "e", "f", "g", "h", "i"])
      cache.set(name, held("x".repeat(50)));
    expect(cache.bytes).toBeLessThanOrEqual(800);
    expect(cache.size).toBe(8);
    expect(cache.get("a")).toBeUndefined();
    expect(cache.get("i")?.sql).toBe("x".repeat(50));
  });

  it("forgets a deleted or replaced entry's bytes", () => {
    const cache = compiledSqlCache();
    cache.set("k", held("select 1"));
    cache.set("k", held("select 22"));
    expect(cache.bytes).toBe("select 22".length * 2);
    cache.delete("k");
    expect(cache.get("k")).toBeUndefined();
    expect(cache.bytes).toBe(0);
    expect(COMPILED_SQL_ENTRIES).toBe(1000);
  });
});

it("recognizes a table's segment declarations and nothing else ahead of an explore", () => {
  const segment = segmentDimension("orders.channel", "channel");
  const table = `${segment.declaration}\nexplore { dimensions { channel: ${segment.reference}, country: orders.country } measures { net_sales: net_sales } filters { orders.day >= @2026-11-01, orders.day <= @2026-11-30 } sorts { channel asc } }`;
  const two = `${segmentDimension("orders.country", "country").declaration}\n${table}`;
  for (const aql of [table, two, table.replace("\nexplore", "\r\nexplore")]) {
    expect(fixedPageDates(aql, undefined)).toBe(true);
    expect(fixedPageDates(aql, undefined, "one_day")).toBe(true);
  }
  for (const other of [
    table.replace(
      "coalesce(orders.channel, '')",
      "coalesce(orders.channel, 'x')",
    ),
    table.replace("coalesce(orders.channel, '')", "coalesce(now(), '')"),
    table.replace("coalesce(orders.channel, '')", "coalesce(orders.today, '')"),
    table.replace("coalesce(orders.channel, '')", "orders.channel"),
    table.replace("orders.page_segment_channel =", "orders.channel_x ="),
    table.replace("');", "')"),
    table.replace(
      "\nexplore",
      "\ndimension orders.page_segment_x = current_date;\nexplore",
    ),
    table.replace("\nexplore", " explore"),
    table.replace("'');", "''); dimension orders.page_segment_y = now();"),
    table.replace("coalesce(orders.channel, '')", "coalesce(current_user, '')"),
    `measure m = count(orders.id);\n${table}`,
    segment.declaration,
  ]) {
    expect(fixedPageDates(other, undefined)).toBe(false);
    expect(fixedPageDates(other, undefined, "one_day")).toBe(false);
  }
});

it("says how long a query's SQL is kept from its AQL and the deployment's calendar", () => {
  const fixed = {
    semanticSourceDigest: "a".repeat(64),
    fixedCalendarSource: true,
  };
  const page = (filters: string) =>
    `explore { measures { value: sales } filters { ${filters} } }`;
  const absolute = page("orders.day >= @2026-01-01, orders.day <= @2026-01-31");
  const relative = page("orders.day matches @(last 30 days)");
  expect(sqlKept(fixed, absolute, undefined)).toBe("every_day");
  expect(sqlKept(fixed, relative, undefined)).toBe("utc_day");
  // Without calendar replay, dated SQL is kept only if it has no date bound.
  for (const catalog of [
    { semanticSourceDigest: "a".repeat(64) },
    { fixedCalendarSource: true },
  ]) {
    expect(sqlKept(catalog, absolute, undefined)).toBe("undated_only");
    expect(sqlKept(catalog, relative, undefined)).toBe("undated_only");
  }
});

it("finds an intraday bound wherever the plain pattern does", () => {
  const pattern = /\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}/u;
  const sql = `select "o"."day"::date as d from orders as o where o.id in (1001, 2026) and o.day >= date '2026-01-01'\n`;
  for (const bound of [
    "2026-01-01 10:00",
    "2026-01-01T10:00:00Z",
    "2026-01-01t23:59",
    "2026-01-01T1:00",
    "2026-01-01 10:0",
    "12:30",
    "x2026-01-01 10:00",
    "2026-01-01  10:00",
    "::2026-01-01 10:00::",
  ])
    for (const text of [
      bound,
      `${sql}${bound}`,
      `${sql.repeat(50)}${bound} ${sql}`,
    ]) {
      expect(hasIntradayBound(text), text).toBe(pattern.test(text));
    }
  expect(hasIntradayBound(sql.repeat(50))).toBe(false);
});

it("reads a query's horizon once and hands each caller its own copy", () => {
  const fixed = {
    semanticSourceDigest: "a".repeat(64),
    fixedCalendarSource: true,
  };
  const aql =
    "explore { measures { value: sales } filters { orders.day matches @(last 30 days) } }";
  const first = compiledSqlHorizon(fixed, aql, undefined);
  expect(first).toEqual({ anyDay: false, oneDay: true });
  first.oneDay = false;
  expect(compiledSqlHorizon(fixed, aql, undefined)).toEqual({
    anyDay: false,
    oneDay: true,
  });
  // The input is part of what is kept: a filter that moves each day is not fixed.
  const moving = {
    filters: [
      { field: "orders.day", operator: "is", values: ["@(last 2 hours)"] },
    ],
    conditions: [],
    sorts: [],
    dateDrills: [],
  };
  expect(compiledSqlHorizon(fixed, aql, moving)).toEqual({
    anyDay: false,
    oneDay: false,
  });
  expect(
    compiledSqlHorizon({ fixedCalendarSource: true }, aql, undefined),
  ).toEqual({
    anyDay: false,
    oneDay: false,
  });
});

describe("a value filtered on a field declared text", () => {
  const uuid = "d0f1cd02-dfdc-5457-ae6f-0bba2ded9b50";
  const aql =
    "explore { measures { m0: visits | where(dim_dates.day >= @2026-11-01, dim_dates.day <= @2026-11-30) } filters { dim_dates.day >= @2026-11-01, dim_dates.day <= @2026-11-30 } }";
  const on = (field: string, value: string) => ({
    filters: [{ field, operator: "is", values: [value] }],
    conditions: [],
    sorts: [],
    dateDrills: [],
  });
  const catalog = (digest = "a".repeat(64)) => ({
    semanticSourceDigest: digest,
    fixedCalendarSource: true,
    textField: (field: string) => field === "dim_partners.partner",
  });

  it("keeps a UUID entity key's SQL on every day", () => {
    expect(sqlKept(catalog(), aql, on("dim_partners.partner", uuid))).toBe(
      "every_day",
    );
    // Without the list, or on a field it does not name, the key is judged as
    // a value on a date field is: a digit beside a letter could be a time.
    // A catalog's list is part of its served source, so another list is
    // another digest: the horizon is read per digest.
    const before = {
      semanticSourceDigest: "d".repeat(64),
      fixedCalendarSource: true,
    };
    for (const [each, field] of [
      [before, "dim_partners.partner"],
      [catalog(), "dim_partners.other"],
    ] as const)
      expect(sqlKept(each, aql, on(field, uuid))).toBe("undated_only");
  });

  it("still refuses a time-like value on a date field, a text field elsewhere in the query changes nothing", () => {
    for (const value of ["2hours", "in 2 hrs", "now", "@(last 2 hours)"]) {
      expect(
        sqlKept(catalog(), aql, on("dim_dates.day", value)),
        value,
      ).not.toBe("every_day");
    }
    const both = {
      ...on("dim_partners.partner", uuid),
      filters: [
        ...on("dim_partners.partner", uuid).filters,
        ...on("dim_dates.day", "2hours").filters,
      ],
    };
    expect(sqlKept(catalog(), aql, both)).toBe("undated_only");
  });

  it("refuses a word the warehouse reads as the clock, beside no letter", () => {
    for (const value of [
      "now",
      " Today ",
      "TOMORROW",
      "yesterday",
      "today10:00",
      "_now",
      "gym now",
    ])
      expect(
        sqlKept(catalog(), aql, on("dim_partners.partner", value)),
        value,
      ).toBe("undated_only");
    // Beside a letter it is a name, not a clock word.
    for (const value of ["Nowhere Gym", "Sunnow", "Todays", "F45 Dubai"])
      expect(
        sqlKept(catalog(), aql, on("dim_partners.partner", value)),
        value,
      ).toBe("every_day");
  });

  it("refuses an @ value even on a text field", () => {
    expect(
      sqlKept(catalog(), aql, on("dim_partners.partner", "@(last 2 hours)")),
    ).toBe("undated_only");
  });

  it("judges one value sent as a condition as it judges the filter", () => {
    const as = (expr: string) => ({
      filters: [],
      conditions: [{ expr }],
      sorts: [],
      dateDrills: [],
    });
    const partner = "dim_partners.partner";
    for (const [expr, kept] of [
      [`${partner} == '${uuid}'`, "every_day"],
      [`${partner} == 'O\\'Brien'`, "every_day"],
      [`${partner} == 'today'`, "undated_only"],
      [`${partner} == '@(last 2 hours)'`, "undated_only"],
      // A caller's own condition is not read, whatever it says.
      [`${partner} != '${uuid}'`, "undated_only"],
      [`${partner} == 'a' or dim_dates.day == 'today'`, "undated_only"],
      ["dim_dates.day == 'today'", "undated_only"],
      ["dim_partners.other == 'a'", "undated_only"],
    ] as const)
      expect(sqlKept(catalog(), aql, as(expr)), expr).toBe(kept);
  });

  it("reads the list again when a publish changes it", () => {
    const first = catalog("b".repeat(64));
    const again = {
      semanticSourceDigest: "c".repeat(64),
      fixedCalendarSource: true,
      textField: () => false,
    };
    const input = on("dim_partners.partner", uuid);
    expect(compiledSqlHorizon(first, aql, input).anyDay).toBe(true);
    expect(compiledSqlHorizon(again, aql, input).anyDay).toBe(false);
    expect(compiledSqlHorizon(first, aql, input).anyDay).toBe(true);
  });

  it("never lets one key's SQL or a row rule's stand for another's", () => {
    const base = {
      dataset: "partner_costs",
      aql,
      semanticSourceDigest: "a".repeat(64),
    };
    const other = "e1a2b3c4-0000-4000-8000-000000000001";
    const keys = new Set(
      [
        on("dim_partners.partner", uuid),
        on("dim_partners.partner", other),
        // A row rule's values are part of the input the key hashes.
        {
          ...on("dim_partners.partner", uuid),
          filters: [
            ...on("dim_partners.partner", uuid).filters,
            { field: "dim_markets.market", operator: "is", values: ["AE"] },
          ],
        },
      ].map((input) => compiledSqlKey({ ...base, input })),
    );
    expect(keys.size).toBe(3);
  });
});
