import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { ShowDataset } from "../semantic/types.js";
import {
  countOf,
  type Part,
  planRows,
  rowFacts,
  type RowPlan,
} from "./metric-rows-plan.js";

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
  latest_of_all:
    "sum(stock.units) | where(stock.day == max(stock.day)) | of_all(stock.day)",
  sales_of_two: "net_sales | of_all(orders.channel) | of_all(dates.day)",
  sales_of_model: "net_sales | of_all(orders.channel, orders)",
  sales_at_grain: "net_sales | of_all(orders.channel, keep_filters: true)",
  fixed: "100",
  last_year: "net_sales | relative_period(dates.day, interval(-1 year))",
  running: "running_total(net_sales, dates.day)",
  daily_average: "dates | group(dates.day) | select(s: net_sales) | avg(s)",
  flag: "case(when: net_sales > 10, then: 1, else: 0)",
  many: "sum(a.x) + sum(b.x) + sum(c.x) + sum(d.x) + sum(e.x) + sum(f.x) + sum(g.x) + sum(h.x) + sum(i.x)",
  odd: "some_new_function(net_sales)",
  unreadable: "net_sales ??? 3",
  loop: "loop + 1",
  minus_orders: "-count(orders.order_id)",
  cheapest_refund: "min(orders.shipping) * -1",
  average_in_cents: "avg(orders.shipping) * 100",
  orders_and_fees: "count(orders.order_id) + sum(orders.shipping)",
  bare_condition: "net_sales | where(lines.units > threshold)",
  beside_bare: "safe_divide(bare_condition, orders)",
  big_days: "net_sales | where(orders > 10)",
  since_latest: "net_sales | where(stock.day >= max(stock.day))",
  row_flag: "net_sales | where(case(when: lines.units > 1, then: true))",
  net_and_web:
    "net_sales + (sum(lines.refunds) | where(orders.channel == 'web'))",
  web_and_large:
    "web_sales + (sum(lines.refunds) | where(lines.units > 3, lines.units < 9))",
  recipient_sales:
    "net_sales | with_relationships(relationship(orders.buyer > customers.id, false), orders.recipient > customers.id)",
  recipients_and_web: "recipient_sales + web_sales",
  named_join: "net_sales | with_relationships('order_recipient')",
  joined_inside:
    "sum(orders, orders.shipping * (customers.rate | with_relationships(orders.recipient > customers.id)))",
  joined_in_a_field: "avg(orders.recipient_rate)",
  joined_in_a_condition:
    "net_sales | where((customers.rate | with_relationships(orders.recipient > customers.id)) > 1)",
  two_joins:
    "web_sales + (sum(lines.refunds) | with_relationships(relationship(lines.day > dates.day, true)))",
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
            {
              name: "recipient_rate",
              role: "dimension",
              definition:
                "customers.rate | with_relationships(orders.recipient > customers.id)",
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
    ["row_flag", "sum", "lines"],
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

  it.each([
    // Turned round, the rows are still the count's or the lowest's own.
    ["minus_orders", [{ how: "count", aql: "count(orders.order_id)" }]],
    ["cheapest_refund", [{ how: "lowest", aql: "min(orders.shipping)" }]],
  ])("reads %s from the rows of what it turns round", (metric, parts) => {
    expect(plan(metric)).toMatchObject({ kind: "parts", parts });
  });

  it("keeps a sum or an average that is only scaled, and what a count in it reads", () => {
    expect(whole("average_in_cents")).toMatchObject({ how: "average" });
    expect(whole("orders_and_fees")).toMatchObject({
      how: "sum",
      of: null,
      reads: ["orders.order_id", "orders.shipping"],
    });
  });

  it("has no list for a part whose condition it cannot place, and keeps the other", () => {
    expect(whole("bare_condition")).toMatchObject({ why: "not_modelled" });
    expect(plan("beside_bare")).toMatchObject({
      parts: [{ kind: "none", why: "not_modelled" }, { kind: "list" }],
    });
  });

  it("says which models it joins in its own way, and when it cannot tell", () => {
    const switches = (metric: string) => {
      const part = whole(metric);
      return part.kind === "list" ? part.switches : undefined;
    };
    const pair = ["orders", "customers"];
    expect(switches("web_sales")).toEqual([]);
    expect(switches("recipient_sales")).toEqual([pair, pair]);
    expect(switches("recipients_and_web")).toEqual([pair, pair]);
    expect(switches("named_join")).toBeNull();
    for (const inside of ["inside", "in_a_field", "in_a_condition"])
      expect(switches(`joined_${inside}`), inside).toEqual([pair]);
  });

  it("names each governed metric it read on the way", () => {
    expect(plan("average_order_value").metrics).toEqual([
      "average_order_value",
      "net_sales",
      "orders",
    ]);
    // One named in a condition too, and one that has no list.
    expect(plan("big_days").metrics).toEqual([
      "big_days",
      "net_sales",
      "orders",
    ]);
    expect(plan("beside_bare").metrics).toContain("bare_condition");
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

  it("knows which filters a number ignores, its own conditions among them", () => {
    expect(whole("web_sales_of_all")).toMatchObject({
      ignores: ["orders.channel"],
      conditions: ["orders.channel"],
    });
    expect(whole("latest_of_all")).toMatchObject({
      ignores: ["stock.day"],
      conditions: ["stock.day"],
    });
    expect(whole("sales_of_two")).toMatchObject({
      ignores: ["orders.channel", "dates.day"],
      conditions: [],
    });
    // A model takes filters on others with it, and keep_filters takes none.
    expect(whole("sales_of_model")).toMatchObject({ ignores: null });
    expect(whole("sales_at_grain")).toMatchObject({ ignores: [] });
    expect(whole("net_sales")).toMatchObject({ ignores: [] });
  });

  it("keeps the name of a metric that is no more than a fixed number", () => {
    expect(whole("fixed")).toMatchObject({ kind: "none", name: "fixed" });
  });

  it.each([
    ["share", "share_of_total"],
    ["last_year", "other_period"],
    ["running", "running_total"],
    ["daily_average", "nested_totals"],
    ["flag", "conditional"],
    // Each row would answer the total in the condition for itself.
    ["big_days", "conditional"],
    ["since_latest", "conditional"],
    ["many", "many_parts"],
    ["odd", "not_modelled"],
    ["unreadable", "not_modelled"],
    ["loop", "not_modelled"],
    ["missing", "not_modelled"],
  ])("has no list for %s: %s", (metric, why) => {
    expect(whole(metric)).toMatchObject({ kind: "none", why });
  });
});

describe("how many rows a list has", () => {
  const counted = (metric: string) => {
    const part = whole(metric);
    return part.kind === "list" ? countOf(part, "orders.order_id") : "no list";
  };
  it.each([
    ["net_sales", "count(orders.order_id)"],
    ["web_sales", "count(orders.order_id) | where(orders.channel == 'web')"],
    // An average lists no row without a value.
    [
      "shipping_average",
      "count(orders.order_id) | where(orders.shipping is not null)",
    ],
    // A count says it itself.
    ["orders", "orders"],
    ["customers", "customers"],
    // The filters of_all leaves out still pick the rows.
    [
      "web_sales_of_all",
      "count(orders.order_id) | where(orders.channel == 'web')",
    ],
    // One of the two sums adds every row.
    ["net_and_web", "count(orders.order_id)"],
    [
      "web_and_large",
      "count(orders.order_id) | where(((orders.channel == 'web')) or ((lines.units > 3) and (lines.units < 9)))",
    ],
  ])("is counted beside %s", (metric, aql) => {
    expect(counted(metric)).toBe(aql);
  });

  it("is not known where no one condition picks them", () => {
    expect(counted("two_joins")).toBeNull();
  });
});

describe("what a table's row menu may lead to", () => {
  const facts = (metric: string) => {
    const { own, listed } = rowFacts(DEFINITION, metric);
    return { own, listed };
  };
  it.each([
    "net_sales",
    "in_thousands",
    "customers",
    "average_order_value",
    "net_of_orders_and_lines",
    "shipping_median",
    "web_sales",
    "recipient_sales",
  ])("says one row's %s is the metric filtered to that row", (metric) => {
    expect(facts(metric)).toEqual({ own: true, listed: true });
  });

  it.each([
    ["share", false],
    ["running", false],
    ["last_year", false],
    ["daily_average", false],
    ["odd", false],
    ["missing", false],
    // It leaves a filter out, whatever the field; and a latest day is each row's own.
    ["web_sales_of_all", true],
    ["sales_at_grain", true],
    ["units_on_hand", true],
  ])("does not say so of %s", (metric, listed) => {
    expect(facts(metric)).toEqual({ own: false, listed });
  });

  // A rate kept back for few cases, rounded or held off a division by zero. The
  // rows panel lists none of them but the last, as before.
  const GUARDED: [string, (part: string) => string, boolean][] = [
    [
      "a case",
      (part) => `case(when: orders < 20, then: null, else: ${part})`,
      false,
    ],
    [
      "a condition",
      (part) =>
        `case(when: orders > 20 and not (${part} is null), then: orders)`,
      false,
    ],
    ["round", (part) => `round(${part}, 1)`, false],
    ["abs", (part) => `abs(${part})`, false],
    ["nullif", (part) => `orders / nullif(${part}, 0)`, true],
    ["a third argument", (part) => `safe_divide(${part}, orders, 0)`, false],
    [
      "one in another",
      (part) =>
        `round(case(when: orders < 20, then: null, else: safe_divide(${part}, orders)), 1) * 100`,
      false,
    ],
  ];
  const guard = (definition: string) => ({
    ...DEFINITION,
    metrics: [...(DEFINITION.metrics ?? []), { name: "guarded", definition }],
  });
  it.each(GUARDED)(
    "says so of numbers of the row's own in %s, and of no other in there",
    (_, round, listed) => {
      const read = (part: string) =>
        rowFacts(guard(round(part)) as ShowDataset, "guarded");
      for (const part of ["net_sales", "safe_divide(net_sales, orders)"])
        expect(read(part), part).toMatchObject({ own: true, listed });
      // The definitions it was read from are asked of the reader too.
      expect(read("average_order_value").metrics).toEqual(
        expect.arrayContaining(["guarded", "average_order_value", "orders"]),
      );
      for (const part of [
        "share",
        "running",
        "(net_sales | of_all(orders.channel))",
        "last_year",
        "units_on_hand",
        "odd",
        "orders.channel",
      ])
        expect(read(part).own, part).toBe(false);
    },
  );

  it.each([
    "sum(lines, case(when: share > 0.1, then: lines.net))",
    "sum(lines, lines.net * share)",
    "sum(lines, percent_of_total(lines.net))",
    "avg(orders, round(average_order_value, 1))",
  ])("does not say so of a total inside an aggregate: %s", (definition) => {
    expect(rowFacts(guard(definition) as ShowDataset, "guarded")).toMatchObject(
      { own: false },
    );
  });

  it("reads a metric once for a dataset's definitions, and again for new ones", () => {
    const shown = guard("round(net_sales, 1)") as ShowDataset;
    const first = rowFacts(shown, "guarded");
    expect(rowFacts(shown, "guarded")).toBe(first);
    expect(rowFacts(guard("running") as ShowDataset, "guarded")).toMatchObject({
      own: false,
    });
  });

  it("says so of a flag, and lists no rows of it", () => {
    expect(facts("flag")).toEqual({ own: true, listed: false });
  });

  it("does not say so of the sample shop's share of total net sales", () => {
    const shop = readFileSync(
      new URL(
        "../../../../examples/ecommerce/semantic/datasets/templates/ecommerce/ecommerce_sales.dataset.aml",
        import.meta.url,
      ),
      "utf8",
    );
    const name = "share_of_total_net_sales_excl_vat";
    const own = shop.slice(shop.indexOf(`metric ${name} {`));
    const definition = /definition: @aql (.*?) ;;/u.exec(own)?.[1] ?? "";
    expect(definition).toContain("total_net_sales_excl_vat");
    const shown = {
      kind: "dataset",
      name: "shop",
      models: [{ name: "lines", fields: [] }],
      metrics: [
        { name, definition },
        { name: "total_net_sales_excl_vat", definition: "sum(lines.net)" },
      ],
    } as unknown as ShowDataset;
    expect(rowFacts(shown, "total_net_sales_excl_vat").own).toBe(true);
    expect(rowFacts(shown, name)).toMatchObject({ own: false, listed: false });
  });
});
