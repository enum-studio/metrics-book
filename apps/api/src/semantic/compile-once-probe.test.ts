import { beforeAll, expect, test } from "vitest";
import type { Principal } from "../access/principal.js";
import {
  warmAnfraFixture,
  type AnfraFixture,
} from "../../test/anfra-fixture.js";
import { memberFilter, valuesAql } from "../services/metric-values-data.js";
import { ruledViewAql } from "../services/metric-values-ruled.js";
import type { SemanticEngine } from "./engine.js";
import type { QueryTransforms } from "./query-input.js";

// The probe for compiling each governed query once
// (docs/specs/2026-12-02-compile-each-query-once.md). It records what the
// pinned anfra does, as the cache's design depends on it:
//   (a) /core.query.compile gives byte for byte the SQL that /core.query
//       streams in its `compiled` event, for the same AQL and input, at any
//       read size. query.ts proves and runs governed queries this way. The
//       JSON page (`page_size`) is not the same SQL: anfra orders it by every
//       output column and adds a LIMIT, and nothing else differs.
//   (b) a query with fixed dates compiles to the same SQL every time. A
//       relative date compiles to that day's dates, in UTC as the API sends
//       no time zone: the same SQL for every call within one day.
//   (d) a value filtered on a text field is compared as text, whatever its
//       letters and digits. A time-like value compiles to the SQL of any
//       other value, with the value itself in place, and holds no date. The
//       api keeps such a query's SQL across days (compiled-sql.ts, fixedInput).
// It only reads, so it uses its Vitest worker's warm anfra.

const DATASET = "ecommerce_sales";
const DATE = "dim_ecommerce_high_level__dates.calendar_date";
const COUNTRY = "fct_orders_base__orders.shipping_country_code";
const METRIC = "total_net_sales_excl_vat";

const principal: Principal = {
  kind: "person",
  id: "user_1",
  roles: ["viewer"],
  attributes: {},
  via: "api",
  client_id: null,
};

/** A row rule's filter, as query.ts joins it into the input. */
const ruled = (values: string[]): QueryTransforms => ({
  filters: [{ field: COUNTRY, operator: "is", values }],
  conditions: [],
  sorts: [],
  dateDrills: [],
});

const view = {
  metric: METRIC,
  date: DATE,
  field: COUNTRY,
  grain: "month",
  start: "2026-08-01",
  end: "2026-09-30",
} as const;

const CASES: { name: string; aql: string; input?: QueryTransforms }[] = [
  {
    name: "a bare measure",
    aql: `explore { measures { ${METRIC} } }`,
  },
  {
    name: "a measure by month",
    aql: `explore {
  measures { ${METRIC} }
  dimensions { order_month: ${DATE} | month() }
}`,
  },
  {
    name: "a fixed date range under one row rule",
    aql: `explore {
  measures { ${METRIC} }
  dimensions { ${COUNTRY} }
  filters { ${DATE} matches @2026-08-01 - 2026-08-31 }
}`,
    input: ruled(["DK"]),
  },
  {
    name: "the values view with a comparison",
    aql: valuesAql({ ...view, shift: "-1 year", rowShift: "-1 year" }),
  },
  {
    name: "the values view with a picked member",
    aql: valuesAql({
      ...view,
      shift: null,
      rowShift: null,
      filter: memberFilter(COUNTRY, "DK"),
    }),
  },
  {
    name: "the ruled values view under two row rule values",
    aql: ruledViewAql(view),
    input: ruled(["DK", "SE"]),
  },
];

let engine: SemanticEngine;

beforeAll(async () => {
  const fixture: AnfraFixture = await warmAnfraFixture();
  engine = fixture.engine;
}, 300_000);

/** The SQL /core.query streams in its compiled event, read at `limit` rows. */
async function streamed(
  aql: string,
  input: QueryTransforms | undefined,
  limit: number,
) {
  const answer = await engine.queryRows(
    principal,
    {
      dataset: DATASET,
      aql,
      ...(input && { input }),
      limit,
      signal: AbortSignal.timeout(60_000),
      maxBytes: 64 * 1024 * 1024,
    },
    () => Promise.resolve(),
  );
  return answer.sql;
}

/** The SQL of /core.query's JSON page, which sends `page_size: limit`. */
async function paged(
  aql: string,
  input: QueryTransforms | undefined,
  limit: number,
) {
  const answer = await engine.query(principal, {
    dataset: DATASET,
    aql,
    ...(input && { input }),
    limit,
    answerMaxBytes: 64 * 1024 * 1024,
  });
  return answer.sql;
}

/**
 * The SQL without a trailing ORDER BY of output positions and a LIMIT: what
 * the JSON page adds to, or extends in, the compiled SQL.
 */
function withoutPaging(sql: string) {
  return sql
    .trimEnd()
    .replace(/\s+LIMIT \d+$/u, "")
    .replace(/\s+ORDER BY(?:\s+\d+ (?:ASC|DESC),?)+$/u, "");
}

test.each(CASES)(
  "(a) $name: compile gives the streamed SQL byte for byte, and the page differs only by its paging",
  async ({ aql, input }) => {
    const proved = (
      await engine.compile({ dataset: DATASET, aql, ...(input && { input }) })
    ).sql;
    // query.ts streams through queryRows, which sends no page_size and stops
    // reading at its limit.
    for (const limit of [1, 1000])
      expect(
        await streamed(aql, input, limit),
        `the stream read at ${String(limit)} rows differs from /core.query.compile`,
      ).toBe(proved);
    // The JSON page sends page_size to anfra.
    for (const limit of [1, 1000]) {
      const page = await paged(aql, input, limit);
      expect(page, `the page of ${String(limit)} rows`).not.toBe(proved);
      expect(page.trimEnd(), `the page of ${String(limit)} rows`).toMatch(
        /\sORDER BY(?:\s+\d+ (?:ASC|DESC),?)+\s+LIMIT \d+$/u,
      );
      expect(
        withoutPaging(page),
        `the page of ${String(limit)} rows without its paging`,
      ).toBe(withoutPaging(proved));
    }
  },
  120_000,
);

/** A UTC calendar day `offset` days from today, as YYYY-MM-DD. */
const utcDay = (offset = 0) =>
  new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

/** Every UTC calendar day from `days` before today to tomorrow. */
const recentDays = (days: number) =>
  Array.from({ length: days + 2 }, (_, i) => utcDay(1 - i));

test.each(CASES)(
  "(b) $name: compiles to the same SQL twice, and holds no date of the last month",
  async ({ aql, input }) => {
    const request = { dataset: DATASET, aql, ...(input && { input }) };
    const first = (await engine.compile(request)).sql;
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const second = (await engine.compile(request)).sql;
    expect(second, "a second compile differs from the first").toBe(first);
    // The shapes' own dates are of August and September 2026.
    for (const day of recentDays(31))
      expect(first, `the SQL holds ${day}`).not.toContain(day);
  },
  60_000,
);

test.each([
  ["last 7 days", "@(last 7 days)"],
  ["today", "@today"],
  ["this month", "@(this month)"],
  ["last month", "@(last month)"],
  ["last 30 days", "@(last 30 days)"],
])(
  "(b) a relative date filter, %s, compiles to the day's dates, the same for every call that day",
  async (_, literal) => {
    const aql = `explore {
  measures { ${METRIC} }
  filters { ${DATE} matches ${literal} }
}`;
    // Calls on both sides of UTC midnight compile different days: try again.
    for (let attempt = 1; ; attempt += 1) {
      const day = utcDay();
      const first = (await engine.compile({ dataset: DATASET, aql })).sql;
      await new Promise((resolve) => setTimeout(resolve, 1100));
      const second = (await engine.compile({ dataset: DATASET, aql })).sql;
      const stream = await streamed(aql, undefined, 1);
      if (utcDay() !== day && attempt === 1) continue;
      expect(second, "a second compile differs from the first").toBe(first);
      expect(stream, "the streamed SQL differs from the compiled").toBe(first);
      expect(
        recentDays(31).filter((recent) => first.includes(recent)),
        "the SQL holds no date of the last month",
      ).not.toEqual([]);
      return;
    }
  },
  60_000,
);

/** `day`'s midnight UTC plus `ms`, as the compile ahead sends it. */
const reference = (day: string, ms = 30_000) =>
  new Date(Date.parse(`${day}T00:00:00.000Z`) + ms).toISOString();

test.each([
  ["last 7 days", "@(last 7 days)", true],
  ["today", "@today", true],
  ["this week", "@(this week)", false],
  ["this month", "@(this month)", false],
  ["last month", "@(last month)", false],
  ["last 30 days", "@(last 30 days)", true],
  ["2 weeks ago", "@(2 weeks ago)", false],
  ["month to date", "@(month to date)", true],
])(
  "(c) a relative date filter, %s, compiled from a reference time is the SQL a compile at any time of that UTC day gives",
  async (_, literal, daily) => {
    const aql = `explore {
  measures { ${METRIC} }
  filters { ${DATE} matches ${literal} }
}`;
    // compile-ahead.ts compiles tomorrow's SQL from tomorrow 00:00:30 UTC
    // and keeps it only when today's start gives the SQL kept for now. This
    // proves that rule on the pinned anfra: within a UTC day the reference
    // time's time of day changes nothing in the SQL.
    const at = (day: string) =>
      Promise.all(
        [30_000, 12 * 3_600_000, 86_400_000 - 1].map(
          async (ms) =>
            (
              await engine.compile({
                dataset: DATASET,
                aql,
                referenceTime: reference(day, ms),
              })
            ).sql,
        ),
      );
    for (let attempt = 1; ; attempt += 1) {
      const day = utcDay();
      const now = (await engine.compile({ dataset: DATASET, aql })).sql;
      const stream = await streamed(aql, undefined, 1);
      const today = await at(day);
      const tomorrow = await at(utcDay(1));
      if (utcDay() !== day && attempt === 1) continue;
      expect(stream, "the streamed SQL differs from the compiled").toBe(now);
      for (const sql of today)
        expect(sql, "a reference time in today changes the SQL").toBe(now);
      for (const sql of tomorrow)
        expect(sql, "tomorrow's SQL changes within tomorrow").toBe(tomorrow[0]);
      // A period counted in days moves with the reference time's day.
      if (daily) expect(tomorrow[0]).not.toBe(now);
      return;
    }
  },
  60_000,
);

test.each([
  "DK",
  "2hours",
  "in 2 hrs",
  "now",
  "today",
  "last 7 days",
  "d0f1cd02-dfdc-5457-ae6f-0bba2ded9b50",
])(
  "(d) the value %j filtered on a text field is compared as text and moves no date",
  async (value) => {
    const aql = `explore {
  measures { ${METRIC} }
  dimensions { ${COUNTRY} }
  filters { ${DATE} >= @2026-08-01, ${DATE} <= @2026-08-31 }
}`;
    const sqlFor = async (each: string) =>
      (await engine.compile({ dataset: DATASET, aql, input: ruled([each]) }))
        .sql;
    const sql = await sqlFor(value);
    // The value stands in the SQL as the text it is, and the rest of the SQL
    // is the other values' SQL, so nothing the value says reaches a date. A
    // value of several words is written as a parenthesised literal,
    // `= ('in 2 hrs')`: still one string, so the brackets are not compared.
    const shape = (text: string, each: string) =>
      text.replaceAll(each, "<value>").replaceAll("('<value>')", "'<value>'");
    expect(sql).toContain(value);
    expect(shape(sql, value)).toBe(shape(await sqlFor("DK"), "DK"));
    for (const day of recentDays(31))
      expect(sql, `the SQL holds ${day}`).not.toContain(day);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect(await sqlFor(value), "a second compile differs").toBe(sql);
  },
  60_000,
);
