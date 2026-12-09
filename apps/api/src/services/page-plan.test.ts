import { describe, expect, it } from "vitest";
import CASES from "./page-plan-cases.json" with { type: "json" };
import { pageAsks, type PageReadContext } from "./page-asks.js";
import { ServiceError } from "./service-error.js";
import {
  type OwnAsk,
  partAnswer,
  planPage,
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

describe("planPage", () => {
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
});

describe("the cases mb check counts alike", () => {
  // apps/cli/tests/pages/test_page_plan.py counts these same pages with
  // metrics_book.page_plan, so mb check refuses a page the read refuses.
  type PlanCase = {
    name: string;
    compare: boolean;
    entity: boolean;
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
      const range = { start: "2026-10-01", end: "2026-10-31" };
      const comparison = page.compare
        ? { start: "2025-10-01", end: "2025-10-31" }
        : null;
      const context: PageReadContext = {
        sections: page.sections,
        filters: {
          range,
          comparison,
          compare: page.compare ? "prior_year" : "none",
          input: { filters: [], conditions: [], sorts: [], dateDrills: [] },
          weekStarts: "monday",
        },
        figures: { range, comparison },
        parameter: page.entity
          ? { dimension: "orders.id", value: "o-1" }
          : null,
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
      const planned = planPage(asks, { ...open, maxQueries: Infinity });
      expect(planned).toHaveLength(page.queries);
      if (page.move === undefined) return;
      let refusal: unknown;
      try {
        planPage(asks, open);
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
