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
// (docs/specs/2026-12-02-compile-each-query-once.md). It answers two facts
// about the pinned anfra before any cache is built:
//   (a) /core.query.compile gives byte for byte the SQL that /core.query
//       streams in its `compiled` event, for the same AQL and input, whatever
//       the page size;
//   (b) the compiled SQL holds no per-call value, such as today's date.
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
    aql: valuesAql({ ...view, shift: "-1 year" }),
  },
  {
    name: "the values view with a picked member",
    aql: valuesAql({
      ...view,
      shift: null,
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

test.each(CASES)(
  "(a) $name: compile gives the streamed and paged SQL byte for byte",
  async ({ aql, input }) => {
    const proved = (
      await engine.compile({ dataset: DATASET, aql, ...(input && { input }) })
    ).sql;
    // query.ts streams through queryRows, which sends no page_size and stops
    // reading at its limit; the JSON page sends page_size to anfra.
    const ran = {
      "stream, 1 row": await streamed(aql, input, 1),
      "stream, 1,000 rows": await streamed(aql, input, 1000),
      "page, 1 row": await paged(aql, input, 1),
      "page, 1,000 rows": await paged(aql, input, 1000),
    };
    for (const [path, sql] of Object.entries(ran))
      expect(sql, `${path} differs from /core.query.compile`).toBe(proved);
  },
  120_000,
);

/** Every calendar day from `days` before today to tomorrow, as YYYY-MM-DD. */
function recentDays(days: number) {
  const today = Date.UTC(
    new Date().getUTCFullYear(),
    new Date().getUTCMonth(),
    new Date().getUTCDate(),
  );
  return Array.from({ length: days + 2 }, (_, i) =>
    new Date(today + (1 - i) * 86_400_000).toISOString().slice(0, 10),
  );
}

test.each(CASES)(
  "(b) $name: compiles to the same SQL twice, with no recent date in it",
  async ({ aql, input }) => {
    const request = { dataset: DATASET, aql, ...(input && { input }) };
    const first = (await engine.compile(request)).sql;
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const second = (await engine.compile(request)).sql;
    expect(second, "a second compile differs from the first").toBe(first);
    for (const day of recentDays(400))
      expect(first, `the SQL holds ${day}`).not.toContain(day);
  },
  60_000,
);

test.each([
  ["last 7 days", "@(last 7 days)"],
  ["today", "@today"],
  ["this month", "@(this month)"],
])(
  "(b) a relative date filter, %s, compiles to the same SQL twice, with no recent date in it",
  async (_, literal) => {
    const aql = `explore {
  measures { ${METRIC} }
  filters { ${DATE} matches ${literal} }
}`;
    const first = (await engine.compile({ dataset: DATASET, aql })).sql;
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const second = (await engine.compile({ dataset: DATASET, aql })).sql;
    const stream = await streamed(aql, undefined, 1);
    expect(second, "a second compile differs from the first").toBe(first);
    expect(stream, "the streamed SQL differs from the compiled").toBe(first);
    for (const day of recentDays(400))
      expect(first, `the SQL holds ${day}`).not.toContain(day);
  },
  60_000,
);
