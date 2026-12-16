import { describe, expect, it } from "vitest";
import type { ShowDataset } from "../semantic/types.js";
import { type Part, planRows, type RowPlan } from "./metric-rows-plan.js";
import { judge, sameNumber } from "./metric-rows-verdict.js";

// Rows behind a number, R1: one definition per row of the spec's table, as
// anfra shows them.
const METRICS: Record<string, string> = {
  net_sales: "sum(lines.net_sales)",
  gross_profit: "sum(lines, lines.net_sales - products.cost)",
  net_after_refunds: "net_sales - sum(lines.refunds)",
  in_thousands: "net_sales / 1000",
  orders: "count(orders.order_id)",
  distinct_orders: "count_distinct(orders.order_id)",
  customers: "count_distinct(orders.customer_id)",
  average_order_value: "safe_divide(net_sales, orders)",
  net_of_orders_and_lines: "sum(orders.shipping) + net_sales",
  shipping_average: "avg(orders.shipping)",
  shipping_median: "median(orders.shipping)",
  first_order: "min(orders.created)",
  units_on_hand: "sum(stock.units) | where(stock.day == max(stock.day))",
  web_sales: "net_sales | where(orders.channel == 'web')",
  web_orders: "orders.web_count",
  share: "safe_divide(net_sales, net_sales | of_all(orders.channel))",
  web_sales_of_all:
    "net_sales | where(orders.channel == 'web') | of_all(orders.channel)",
  last_year: "net_sales | relative_period(dates.day, interval(-1 year))",
  running: "running_total(net_sales, dates.day)",
  daily_average: "dates | group(dates.day) | select(s: net_sales) | avg(s)",
  flag: "case(when: net_sales > 10, then: 1, else: 0)",
  many: "sum(a.x) + sum(b.x) + sum(c.x) + sum(d.x) + sum(e.x) + sum(f.x) + sum(g.x) + sum(h.x) + sum(i.x)",
  odd: "some_new_function(net_sales)",
  unreadable: "net_sales ??? 3",
  loop: "loop + 1",
};
const models = "orders lines products stock dates a b c d e f g h i".split(" ");
const DEFINITION = {
  name: "shop",
  models: models.map((name) => ({
    name,
    fields:
      name === "orders"
        ? [
            {
              name: "web_count",
              role: "measure",
              definition:
                "count(orders.order_id) | where(orders.channel == 'web')",
            },
          ]
        : [],
  })),
  metrics: Object.entries(METRICS).map(([name, definition]) => ({
    name,
    definition,
  })),
} as unknown as ShowDataset;
const KEYS = new Map([
  ["orders", "order_id"],
  ["lines", "line_id"],
  ["stock", "stock_id"],
]);
const plan = (metric: string) => planRows(DEFINITION, metric, KEYS);
const whole = (metric: string): Part => {
  const read = plan(metric);
  if (read.kind !== "whole") throw new Error(`${metric} has parts`);
  return read.part;
};
const names = (read: RowPlan) =>
  read.kind === "parts" ? read.parts.map(({ name }) => name) : read.kind;

describe("which rows make up a metric", () => {
  it.each([
    ["net_sales", "sum", "lines"],
    ["gross_profit", "sum", "lines"],
    ["net_after_refunds", "sum", "lines"],
    ["in_thousands", "sum", "lines"],
    ["orders", "count", "orders"],
    // A distinct count of the key is the count it is.
    ["distinct_orders", "count", "orders"],
    ["shipping_average", "average", "orders"],
    ["shipping_median", "median", "orders"],
    ["first_order", "lowest", "orders"],
    ["web_sales", "sum", "lines"],
  ])("lists %s as a %s of %s", (metric, how, model) => {
    expect(whole(metric)).toMatchObject({
      kind: "list",
      how,
      model,
      counted: null,
      name: metric,
      aql: metric,
      number: metric,
    });
  });

  it("lists a distinct count by the thing it counts", () => {
    expect(whole("customers")).toMatchObject({
      how: "distinct",
      counted: "orders.customer_id",
    });
  });

  it("names every field a value or its condition reads", () => {
    expect(whole("gross_profit")).toMatchObject({
      reads: ["lines.net_sales", "products.cost"],
    });
    expect(whole("web_sales")).toMatchObject({
      reads: ["lines.net_sales", "orders.channel"],
    });
    expect(whole("web_orders")).toMatchObject({ reads: ["orders.channel"] });
  });

  it("holds a latest number to its day", () => {
    expect(whole("units_on_hand")).toMatchObject({
      pins: [{ field: "stock.day", aql: "max(stock.day)" }],
    });
  });

  it("gives a ratio, and a sum over two models, one list per part", () => {
    expect(names(plan("average_order_value"))).toEqual(["net_sales", "orders"]);
    expect(plan("net_of_orders_and_lines")).toMatchObject({
      kind: "parts",
      parts: [
        { aql: "sum(orders.shipping)", model: "orders", name: null },
        { name: "net_sales", model: "lines" },
      ],
    });
  });

  it("compares a number that ignores a filter with itself, not with its rows", () => {
    const part = whole("web_sales_of_all");
    expect(part).toMatchObject({ kind: "list", number: "web_sales_of_all" });
    expect(part.aql).not.toContain("of_all");
  });

  it.each([
    ["share", "share_of_total"],
    ["last_year", "other_period"],
    ["running", "running_total"],
    ["daily_average", "nested_totals"],
    ["flag", "conditional"],
    ["many", "many_parts"],
    ["odd", "not_modelled"],
    ["unreadable", "not_modelled"],
    ["loop", "not_modelled"],
    ["missing", "not_modelled"],
  ])("has no list for %s: %s", (metric, why) => {
    expect(whole(metric)).toMatchObject({ kind: "none", why });
  });
});

describe("whether the rows come to the number", () => {
  const tally = {
    rows: 3,
    keys: 3,
    sum: "60",
    average: "20",
    median: "10",
    lowest: "5",
    highest: "45",
  };
  const part = (how: Parameters<typeof judge>[0]["how"]) => ({
    how,
    aql: "x",
    number: "x",
  });

  it("says they add up only when they do", () => {
    expect(judge(part("sum"), "60", tally, false)).toEqual({
      status: "adds_up",
      reason: null,
    });
    expect(judge(part("sum"), "61", tally, false)).toMatchObject({
      status: "differs",
      reason: { code: "does_not_add_up" },
    });
  });

  it.each([
    ["average", "20"],
    ["median", "10"],
    ["lowest", "5"],
    ["highest", "45"],
  ] as const)("calls a checked %s what it is, not a sum", (how, value) => {
    expect(judge(part(how), value, tally, false).status).toBe("summary");
    expect(judge(part(how), "60", tally, false).status).toBe("differs");
  });

  it("never hides a join that repeats rows, not even past the cap", () => {
    for (const capped of [false, true])
      expect(
        judge(part("sum"), "60", { ...tally, rows: 4 }, capped),
      ).toMatchObject({ status: "differs", reason: { code: "rows_repeat" } });
    // Each row adds 2, so the sum agrees and the count of rows does not.
    expect(
      judge(part("count"), "6", { ...tally, sum: "6" }, false),
    ).toMatchObject({ status: "differs", reason: { code: "rows_repeat" } });
  });

  it("says a number covers more than its rows when it ignores filters", () => {
    expect(
      judge({ how: "sum", aql: "x", number: "y" }, "90", tally, false),
    ).toMatchObject({ reason: { code: "ignores_filters" } });
  });

  it("calls a list that stops at the cap a part of the number", () => {
    expect(judge(part("sum"), "900", tally, true)).toEqual({
      status: "capped",
      reason: null,
    });
  });

  it("forgives only what adding floating points loses", () => {
    expect(sameNumber("34680.03630000001", "34680.0363")).toBe(true);
    expect(sameNumber("34680.04", "34680.0363")).toBe(false);
    expect(sameNumber(null, "0")).toBe(true);
    expect(sameNumber("0.00001", "0")).toBe(false);
  });
});
