import { pageFilters, type Range } from "@metrics-book/charts/page-filters";
import { readsCompleteDays } from "@metrics-book/charts/page-queries";
import { describe, expect, it } from "vitest";
import CASES from "./page-plan-cases.json" with { type: "json" };
import { pageAsks, type PageReadContext } from "./page-asks.js";
import { ServiceError } from "./service-error.js";
import {
  MAX_PAGE_QUERIES,
  MAX_SPLIT_QUERIES,
  type OwnAsk,
  partAnswer,
  periodScalarAql,
  planPage,
  type PageAsk,
  type ScalarAsk,
} from "./page-plan.js";

const date = "fct_orders_base__orders.order_created_date";
const current = { start: "2026-01-01", end: "2026-12-02" };
const prior = { start: "2025-01-01", end: "2025-12-02" };
const scalar = (
  block: string,
  priority: number,
  metric: string,
  range = current,
  more: Partial<ScalarAsk> = {},
): ScalarAsk => ({
  kind: "scalar",
  block,
  part: `${metric}:${range.start}`,
  priority,
  dataset: "ecommerce_sales",
  date,
  metric,
  range,
  input: undefined,
  ...more,
});
const series: OwnAsk = {
  kind: "own",
  block: "trend",
  part: "current",
  priority: 1,
  dataset: "ecommerce_sales",
  aql: `explore { dimensions { bucket: ${date} | month() } measures { value: total_net_sales_excl_vat } }`,
  input: undefined,
  limit: 1000,
  page_size: 1000,
};
const open = { ruled: () => false };
const trend = (
  part: string,
  range: { start: string; end: string },
  grain: "day" | "week" | "month" | "quarter" | "year" = "month",
  more: Partial<OwnAsk> = {},
): OwnAsk => ({
  kind: "own",
  block: "trend",
  part,
  priority: 1,
  dataset: "ecommerce_sales",
  aql: `explore { dimensions { bucket: ${date} | ${grain}() } measures { value: total_net_sales_excl_vat } filters { ${date} >= @${range.start}, ${date} <= @${range.end} } sorts { bucket asc } }`,
  series: { metric: "total_net_sales_excl_vat", date, range, grain },
  input: undefined,
  limit: 1000,
  page_size: 1000,
  ...more,
});

describe("planPage", () => {
  // Rent and sales by days they reach through different facts: anfra answers
  // the second wrong in one query (shared-lists.ts).
  const apart = (asks: readonly ScalarAsk[]) =>
    ["rent", "sales"].map((each) =>
      asks.filter(({ metric }) => metric.startsWith(each)),
    );

  it("keeps figures apart that anfra cannot answer in one query", () => {
    const asks = [
      scalar("a", 0, "rent"),
      scalar("b", 1, "sales"),
      scalar("b", 1, "sales", prior),
      scalar("c", 2, "rent_per_shop"),
    ];
    const plan = planPage(asks, { ...open, apart });
    expect(
      plan.map(({ parts }) => parts.map(({ part }) => part)),
    ).toStrictEqual([
      [`rent:${current.start}`, `rent_per_shop:${current.start}`],
      [`sales:${current.start}`, `sales:${prior.start}`],
    ]);
    expect(planPage(asks, open)).toHaveLength(1);
  });

  it("splits an export's waterfall the same way, each part under its grant", () => {
    const plan = planPage([scalar("a", 0, "rent"), scalar("a", 0, "sales")], {
      ...open,
      apart,
      waterfall: () => true,
    });
    expect(
      plan.map(({ exportWaterfall, aql }) => [exportWaterfall, aql]),
    ).toStrictEqual([
      [["rent"], periodScalarAql(["rent"], date, current)],
      [["sales"], periodScalarAql(["sales"], date, current)],
    ]);
  });

  it("holds the split plan to a bound of its own", () => {
    const asks = Array.from({ length: MAX_SPLIT_QUERIES + 1 }, (_, at) =>
      scalar("a", 0, `metric_${String(at)}`),
    );
    const each = (group: readonly ScalarAsk[]) => group.map((ask) => [ask]);
    expect(planPage(asks.slice(1), { ...open, apart: each })).toHaveLength(
      MAX_SPLIT_QUERIES,
    );
    expect(() => planPage(asks, { ...open, apart: each })).toThrow(
      ServiceError,
    );
  });

  it("does not count a running period's complete days toward the page's limit", () => {
    const table = (part: string): OwnAsk => ({
      kind: "own",
      block: "a",
      priority: 0,
      part,
      dataset: "sales",
      aql: part,
      input: undefined,
    });
    const asks = [
      table("table"),
      table("table_comparison:sales"),
      table("table_whole:sales"),
      table("table_total_whole:sales"),
    ];
    expect(planPage(asks, { ...open, maxQueries: 2 })).toHaveLength(4);
    expect(() => planPage(asks, { ...open, maxQueries: 1 })).toThrow(
      ServiceError,
    );
  });

  it("counts the page as it is when every source is on time", () => {
    const early = { start: prior.start, end: "2025-11-30" };
    const asked = (sales: Range) => [
      scalar("a", 0, "rent", prior),
      scalar("b", 1, "sales", sales),
    ];
    // Under a row rule each period is a query of its own.
    const options = { ruled: () => true, maxQueries: 1 };
    expect(() => planPage(asked(early), options)).toThrow(ServiceError);
    expect(
      planPage(asked(early), { ...options, onTime: asked(prior) }),
    ).toHaveLength(2);
    expect(() =>
      planPage(asked(prior), { ...options, onTime: asked(early) }),
    ).toThrow(ServiceError);
  });

  it("does not count the split toward the page's limit", () => {
    const asks = [scalar("a", 0, "rent"), scalar("b", 1, "sales")];
    expect(planPage(asks, { ...open, apart, maxQueries: 1 })).toHaveLength(2);
    // What the author wrote still counts.
    expect(() =>
      planPage([...asks, series], { ...open, apart, maxQueries: 1 }),
    ).toThrow(ServiceError);
  });

  it("runs a lone scalar as the exact query its block runs today", () => {
    const [query] = planPage([scalar("tiles", 0, "number_of_orders")], open);
    expect(query?.aql).toBe(
      `explore { measures { value: number_of_orders } filters { ${date} >= @2026-01-01, ${date} <= @2026-12-02 } }`,
    );
    expect(query?.parts).toEqual([
      expect.objectContaining({ block: "tiles", column: "value" }),
    ]);
  });

  it("merges a tile's period and comparison into filtered measures inside their span", () => {
    const plan = planPage(
      [
        scalar("tiles", 0, "number_of_orders"),
        scalar("tiles", 0, "number_of_orders", prior),
      ],
      open,
    );
    expect(plan).toHaveLength(1);
    expect(plan[0]?.aql).toBe(
      `explore { measures { m0: number_of_orders | where(${date} >= @2026-01-01, ${date} <= @2026-12-02), m1: number_of_orders | where(${date} >= @2025-01-01, ${date} <= @2025-12-02) } filters { ${date} >= @2025-01-01, ${date} <= @2026-12-02 } }`,
    );
    expect(plan[0]?.parts.map((part) => part.column)).toEqual(["m0", "m1"]);
  });

  it("merges scalars across blocks of one screen, and asks each metric and period once", () => {
    const plan = planPage(
      [
        scalar("tiles", 0, "number_of_orders"),
        scalar("notice", 2, "number_of_orders"),
        scalar("tiles", 0, "total_net_sales_excl_vat"),
      ],
      open,
    );
    expect(plan).toHaveLength(1);
    expect(plan[0]?.parts.map((part) => [part.block, part.column])).toEqual([
      ["tiles", "m0"],
      ["notice", "m0"],
      ["tiles", "m1"],
    ]);
  });

  it("never merges across datasets, date fields, filters or the first screen", () => {
    const filtered = {
      filters: [{ field: "channel", operator: "is", values: ["web"] }],
      conditions: [],
      sorts: [],
      dateDrills: [],
    };
    const plan = planPage(
      [
        scalar("a", 0, "number_of_orders"),
        scalar("b", 0, "number_of_sessions", current, {
          dataset: "ecommerce_site",
        }),
        scalar("c", 0, "number_of_orders", current, { date: "other.date" }),
        scalar("d", 0, "number_of_orders", current, { input: filtered }),
        scalar("e", 9, "number_of_orders"),
      ],
      open,
    );
    expect(plan).toHaveLength(5);
  });

  it("keeps a row-ruled dataset's periods in plain filtered selects", () => {
    const plan = planPage(
      [
        scalar("tiles", 0, "number_of_orders"),
        scalar("tiles", 0, "total_net_sales_excl_vat"),
        scalar("tiles", 0, "number_of_orders", prior),
      ],
      { ruled: () => true },
    );
    expect(plan).toHaveLength(2);
    for (const query of plan) expect(query.aql).not.toContain("where(");
    expect(plan[0]?.aql).toBe(
      `explore { measures { m0: number_of_orders, m1: total_net_sales_excl_vat } filters { ${date} >= @2026-01-01, ${date} <= @2026-12-02 } }`,
    );
  });

  it("runs every other ask as it is, and orders the plan top of the page first", () => {
    const plan = planPage(
      [
        { ...series, priority: 5 },
        scalar("tiles", 3, "number_of_orders"),
        { ...series, block: "table", priority: 1 },
      ],
      open,
    );
    expect(plan.map((query) => query.priority)).toEqual([1, 3, 5]);
    expect(plan[0]).toMatchObject({
      aql: series.aql,
      limit: 1000,
      page_size: 1000,
      parts: [{ block: "table", column: null }],
    });
  });

  it("merges a series' windows when no bucket holds dates of both", () => {
    const plan = planPage(
      [trend("current", current), trend("comparison", prior)],
      open,
    );
    expect(plan).toHaveLength(1);
    expect(plan[0]?.aql).toBe(
      `explore { dimensions { bucket: ${date} | month() } measures { m0: total_net_sales_excl_vat | where(${date} >= @2025-01-01, ${date} <= @2025-12-02), m1: total_net_sales_excl_vat | where(${date} >= @2026-01-01, ${date} <= @2026-12-02) } filters { (${date} >= @2025-01-01 and ${date} <= @2025-12-02) or (${date} >= @2026-01-01 and ${date} <= @2026-12-02) } sorts { bucket asc } }`,
    );
    expect(plan[0]).toMatchObject({ limit: 1000, page_size: 1000 });
    expect(plan[0]?.parts).toEqual([
      expect.objectContaining({
        part: "comparison",
        column: "m0",
        rows: { from: "2025-01-01", through: "2025-12-02" },
      }),
      expect.objectContaining({
        part: "current",
        column: "m1",
        rows: { from: "2026-01-01", through: "2026-12-02" },
      }),
    ]);
  });

  it.each([
    // Both windows start and end with their quarters, so no bucket holds both.
    ["quarter", "2025-12-31", "2026-01-01", 1],
    // The fourth quarter of 2025 holds days of both.
    ["quarter", "2025-11-30", "2025-12-01", 2],
    ["year", "2025-12-31", "2026-01-01", 1],
    ["year", "2025-06-30", "2025-07-01", 2],
  ] as const)(
    "by %s, reads a window to %s and one from %s in %i queries",
    (grain, end, start, queries) => {
      const plan = planPage(
        [
          trend("current", { start, end: "2026-12-02" }, grain),
          trend("comparison", { start: "2024-01-01", end }, grain),
        ],
        open,
      );
      expect(plan).toHaveLength(queries);
    },
  );

  it("keeps a series' windows apart when one bucket could hold dates of both", () => {
    // A week starting up to six days before 1 December holds 30 November.
    const december = { start: "2026-12-01", end: "2026-12-12" };
    const november = { start: "2026-11-19", end: "2026-11-30" };
    const weekly = planPage(
      [
        trend("current", december, "week"),
        trend("comparison", november, "week"),
      ],
      open,
    );
    expect(weekly.map((query) => query.aql)).toEqual([
      trend("current", december, "week").aql,
      trend("comparison", november, "week").aql,
    ]);
    expect(
      weekly.flatMap((query) => query.parts.map((part) => part.rows)),
    ).toEqual([undefined, undefined]);
    // A month bucket of December starts on 1 December, after the window.
    expect(
      planPage(
        [trend("current", december), trend("comparison", november)],
        open,
      ),
    ).toHaveLength(1);
  });

  it("merges overlapping windows when every bucket they share lies wholly inside both", () => {
    // A month trend of 13 months against a year earlier shares November 2025.
    const thirteen = { start: "2025-11-01", end: "2026-11-30" };
    const before = { start: "2024-11-01", end: "2025-11-30" };
    const plan = planPage(
      [trend("current", thirteen), trend("comparison", before)],
      open,
    );
    expect(plan).toHaveLength(1);
    expect(plan[0]?.parts.map((part) => [part.part, part.rows])).toEqual([
      ["comparison", { from: "2024-11-01", through: "2025-11-30" }],
      ["current", { from: "2025-11-01", through: "2026-11-30" }],
    ]);
    // Days are whole buckets, so any overlap is exact.
    expect(
      planPage(
        [
          trend("current", { start: "2026-10-01", end: "2026-11-09" }, "day"),
          trend(
            "comparison",
            { start: "2026-09-01", end: "2026-10-10" },
            "day",
          ),
        ],
        open,
      ),
    ).toHaveLength(1);
    // A window holding its other's shared month only in part stays apart:
    // that month's bucket could have rows in one window and none in the other.
    for (const [later, earlier] of [
      [
        { start: "2025-12-01", end: "2026-12-12" },
        { start: "2024-12-01", end: "2025-12-12" },
      ],
      [
        { start: "2025-11-15", end: "2026-11-30" },
        { start: "2024-11-01", end: "2025-11-30" },
      ],
    ] as const)
      expect(
        planPage([trend("current", later), trend("comparison", earlier)], open),
      ).toHaveLength(2);
    // A week's start is not known here, so overlapping weeks stay apart.
    expect(
      planPage(
        [
          trend("current", { start: "2026-10-05", end: "2026-11-29" }, "week"),
          trend(
            "comparison",
            { start: "2026-09-07", end: "2026-10-11" },
            "week",
          ),
        ],
        open,
      ),
    ).toHaveLength(2);
  });

  it("keeps a series' windows apart past the rows one page holds", () => {
    const days = (start: string, end: string) =>
      trend(start, { start, end }, "day", { limit: 600, page_size: 600 });
    expect(
      planPage(
        [days("2026-01-01", "2026-12-02"), days("2025-01-01", "2025-12-02")],
        open,
      ),
    ).toHaveLength(2);
    expect(
      planPage(
        [days("2026-10-01", "2026-10-31"), days("2025-10-01", "2025-10-31")],
        open,
      ),
    ).toHaveLength(1);
  });

  it("never merges a series on a row-ruled dataset, across blocks, or a deferred inspection", () => {
    const pair = [trend("current", current), trend("comparison", prior)];
    expect(planPage(pair, { ruled: () => true })).toHaveLength(2);
    expect(
      planPage(
        [
          trend("current", current),
          trend("comparison", prior, "month", { block: "other" }),
        ],
        open,
      ),
    ).toHaveLength(2);
    const inspected = planPage(
      [
        trend("spark", current, "week"),
        trend("previous_spark", prior, "week", { onKpiInspection: true }),
      ],
      { ...open, deferKpiComparisons: true },
    );
    expect(inspected).toHaveLength(1);
    expect(inspected[0]?.aql).toBe(trend("spark", current, "week").aql);
  });

  it("asks one window once, however many parts of the block read it", () => {
    const plan = planPage(
      [
        trend("current", current),
        trend("again", current),
        trend("comparison", prior),
      ],
      open,
    );
    expect(plan).toHaveLength(1);
    expect(plan[0]?.parts.map((part) => [part.part, part.column])).toEqual([
      ["comparison", "m0"],
      ["current", "m1"],
      ["again", "m1"],
    ]);
    expect(
      planPage([trend("current", current), trend("again", current)], open),
    ).toMatchObject([
      {
        aql: trend("current", current).aql,
        parts: [{ column: null }, { column: null }],
      },
    ]);
  });

  it("refuses a page that needs more queries than a read may run", () => {
    const asks = Array.from({ length: 3 }, (_, n) => ({
      ...series,
      block: `b${String(n)}`,
    }));
    expect(() => planPage(asks, { ...open, maxQueries: 2 })).toThrow(
      expect.objectContaining({
        status: 400,
        code: "page.too_many_queries",
        field: "blocks",
        value: 3,
      }),
    );
  });
});

describe("partAnswer", () => {
  const answer = {
    result: { fields: ["m0", "m1"], records: [["12", "h_0123456789abcdef"]] },
    columns: [
      { name: "m0", type: "number" },
      { name: "m1", type: "string" },
    ],
    masked_fields: [{ field: "m1", tag: "pii" }],
  };
  const part = (column: string | null) => ({
    block: "tiles",
    part: "p",
    priority: 0,
    column,
  });

  it("gives a merged scalar its own value column, as its block's query does", () => {
    expect(partAnswer(answer, part("m0"))).toMatchObject({
      result: { fields: ["value"], records: [["12"]] },
      columns: [{ name: "value", type: "number" }],
      masked_fields: undefined,
    });
  });

  it("keeps a masked column's masking, renamed with it", () => {
    expect(partAnswer(answer, part("m1"))).toMatchObject({
      result: { fields: ["value"], records: [["h_0123456789abcdef"]] },
      masked_fields: [{ field: "value", tag: "pii" }],
    });
  });

  it("passes a part's own answer through", () => {
    expect(partAnswer(answer, part(null))).toBe(answer);
  });

  it("gives each window of a merged series its own buckets, as its block's query does", () => {
    const merged = {
      result: {
        fields: ["bucket", "m0", "m1"],
        records: [
          ["2025-11-01T00:00:00Z", "10.5000", null],
          ["2025-12-01T00:00:00Z", "11.0000", null],
          ["2026-01-01T00:00:00Z", null, "h_0123"],
        ],
      },
      columns: [
        { name: "bucket", type: "date" },
        { name: "m0", type: "number" },
        { name: "m1", type: "number" },
      ],
      masked_fields: [{ field: "m1", tag: "pii" }],
      total_rows: 3,
      next_cursor: null,
    };
    const window = (column: string, from: string, through: string) => ({
      ...part(column),
      rows: { from, through },
    });
    expect(
      partAnswer(merged, window("m0", "2025-01-01", "2025-12-02")),
    ).toEqual({
      result: {
        fields: ["bucket", "value"],
        records: [
          ["2025-11-01T00:00:00Z", "10.5000"],
          ["2025-12-01T00:00:00Z", "11.0000"],
        ],
      },
      columns: [
        { name: "bucket", type: "date" },
        { name: "value", type: "number" },
      ],
      masked_fields: undefined,
      total_rows: 2,
      next_cursor: null,
    });
    expect(
      partAnswer(merged, window("m1", "2026-01-01", "2026-12-02")),
    ).toMatchObject({
      result: { records: [["2026-01-01T00:00:00Z", "h_0123"]] },
      masked_fields: [{ field: "value", tag: "pii" }],
      total_rows: 1,
    });
    // A bucket two overlapping windows share goes to each, with its own measure.
    expect(
      partAnswer(merged, window("m1", "2025-12-01", "2026-12-02")).result,
    ).toEqual({
      fields: ["bucket", "value"],
      records: [
        ["2025-12-01T00:00:00Z", null],
        ["2026-01-01T00:00:00Z", "h_0123"],
      ],
    });
    // An answer the plan cannot split refuses its parts, not the page read.
    let refused: unknown;
    try {
      partAnswer(
        { ...merged, total_rows: 4 },
        window("m0", "2025-01-01", "2025-12-02"),
      );
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(ServiceError);
    expect(refused).toMatchObject({
      code: "engine_query_failed",
      rule: "A merged series answers all its rows in one page.",
    });
  });
});

describe("the cases mb check counts alike", () => {
  // apps/cli/tests/pages/test_page_plan.py counts these same pages with
  // metrics_book.page_plan, so mb check refuses a page the read refuses.
  type PlanCase = {
    name: string;
    /** true compares with a prior year, a text names the comparison. */
    compare: boolean | "prior_period";
    /** The shell's default period, month_to_date when it names none. */
    period?: string;
    entity: boolean;
    /** The datasets with row rules. */
    ruled?: string[];
    header?: PageReadContext["header"];
    sections: PageReadContext["sections"];
    queries: number;
    move?: string[];
  };
  const dates: Record<string, string | null> = CASES.dates;
  const datasets: Record<string, string[]> = CASES.datasets;
  // JSON reads each block as a union of its shapes; a case is any page.
  const cases = CASES.cases as unknown as PlanCase[];
  for (const page of cases)
    it(page.name, async () => {
      const compare =
        page.compare === "prior_period"
          ? "prior_period"
          : page.compare
            ? "prior_year"
            : "none";
      const filters = pageFilters(
        [
          {
            name: "period",
            kind: "period",
            default: page.period ?? "month_to_date",
          },
          { name: "compare", kind: "compare", default: compare },
        ],
        {},
        { today: "2026-10-31", weekStarts: "monday" },
      );
      const { range, comparison, whole } = filters;
      const context: PageReadContext = {
        sections: page.sections,
        filters,
        figures: () => ({ range, comparison, whole }),
        parameter: page.entity
          ? { dimension: "orders.id", value: "o-1" }
          : null,
        ...(page.header !== undefined && { header: page.header }),
        anonymous: true,
      };
      const { asks } = await pageAsks(context, {
        date: (ref) =>
          Promise.resolve(dates[`${ref.dataset}.${ref.metric}`] ?? null),
        terms: () => Promise.resolve([]),
        datasets: () => Promise.resolve(Object.keys(datasets)),
        schema: (name) =>
          Promise.resolve({
            models: (datasets[name] ?? []).map((model) => ({
              name: model,
              fields: [
                { name: "id", primary_key: true },
                { name: "channel" },
                { name: "customer" },
              ],
            })),
            dimensions: [],
          }),
        metrics: () => Promise.resolve([]),
      });
      const ruled = (dataset: string) => page.ruled?.includes(dataset) ?? false;
      // What a running period adds is not the author's (`readsCompleteDays`).
      const authored = asks.filter(({ part }) => !readsCompleteDays(part));
      const planned = planPage(authored, { ruled, maxQueries: Infinity });
      expect(planned).toHaveLength(page.queries);
      // The browser's read leaves the tiles' comparison series for later. It is
      // refused where the whole page is, and never for waiting with them.
      const browser = (read: readonly PageAsk[]) =>
        planPage(read, { ruled, deferKpiComparisons: true });
      if (page.queries > MAX_PAGE_QUERIES)
        expect(() => browser(asks)).toThrow(
          expect.objectContaining({ value: page.queries }) as Error,
        );
      else {
        expect(browser(authored).length).toBeLessThanOrEqual(page.queries);
        expect(() => browser(asks)).not.toThrow();
      }
      if (page.move === undefined) return;
      let refusal: unknown;
      try {
        planPage(asks, { ruled });
      } catch (error) {
        refusal = error;
      }
      expect(refusal).toBeInstanceOf(ServiceError);
      expect(refusal).toMatchObject({
        code: "page.too_many_queries",
        value: page.queries,
        suggestion: `Move these blocks to a sub page: ${page.move.join(", ")}.`,
      });
    });
});
