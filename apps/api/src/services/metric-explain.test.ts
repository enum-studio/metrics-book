import { expect, it } from "vitest";
import type { MetricEdgeTerm, MetricEdges } from "./catalog.js";
import {
  driverSentence,
  explainBridge,
  explainDrivers,
  type ExplainReaders,
  readValue,
  splitChange,
} from "./metric-explain.js";
import { ServiceError } from "./service-error.js";
import type { Principal } from "../access/principal.js";
import { withinExport } from "./metric-explain.js";

const term = (
  metric: string,
  sign: 1 | -1 = 1,
  label: string | null = null,
): MetricEdgeTerm => ({
  visible: true,
  dataset: "shop",
  metric,
  label,
  date: "orders.date",
  sign,
});
const node = (
  metric: string,
  edges: MetricEdges["edges"] = [],
  label: string | null = null,
): MetricEdges => ({
  dataset: "shop",
  metric,
  label,
  date: "orders.date",
  edges,
});
const ranges = {
  current: { start: "2026-09-01", end: "2026-11-29" },
  comparison: { start: "2025-09-01", end: "2025-11-29" },
};

/** A profit tree: profit = before_marketing - marketing; before_marketing = gross_profit + shipping - returns; gross_profit = sales - cogs. */
function readers(
  values: Record<string, [string, string]>,
  hidden: string[] = [],
) {
  const show = (name: string, sign: 1 | -1 = 1): MetricEdgeTerm =>
    hidden.includes(name) ? { visible: false } : term(name, sign);
  const tree: Record<string, MetricEdges> = {
    profit: node("profit", [
      {
        operator: "sum",
        children: [show("before_marketing"), show("marketing", -1)],
      },
    ]),
    before_marketing: node("before_marketing", [
      {
        operator: "sum",
        children: [show("gross_profit"), show("shipping"), show("returns", -1)],
      },
    ]),
    gross_profit: node("gross_profit", [
      { operator: "sum", children: [show("sales"), show("cogs", -1)] },
    ]),
  };
  const reads: string[] = [];
  const bound: ExplainReaders = {
    edges: (ref) => {
      reads.push(`edges:${ref.metric}`);
      return Promise.resolve(tree[ref.metric] ?? node(ref.metric));
    },
    value: (ref, range) => {
      reads.push(`value:${ref.metric}:${range.start}`);
      const pair = values[ref.metric];
      return Promise.resolve(
        pair === undefined
          ? null
          : range.start === ranges.current.start
            ? pair[0]
            : pair[1],
      );
    },
    movesWith: () =>
      Promise.resolve([
        {
          metric: "sessions",
          dataset: "shop",
          label: "Sessions",
          importance: "high" as const,
          direction: "same way" as const,
          reason: "More visits, more orders.",
        },
      ]),
  };
  return { bound, reads, tree };
}

const profitValues: Record<string, [string, string]> = {
  sales: ["1000", "900"],
  cogs: ["400", "380"],
  gross_profit: ["600", "520"],
  shipping: ["50", "40"],
  returns: ["30", "20"],
  before_marketing: ["620", "540"],
  marketing: ["120", "100"],
  profit: ["500", "440"],
};

it("walks the first term of each sum depth first, so the deepest first term starts the bridge", async () => {
  const { bound, tree } = readers(profitValues);
  const root = tree.profit;
  if (root === undefined) throw new Error("missing tree");
  const answer = await explainBridge(bound, root, ranges);
  expect(
    answer.lines.map((line) =>
      line.visible ? [line.metric, line.kind, line.sign] : "hidden",
    ),
  ).toEqual([
    ["sales", "start", null],
    ["cogs", "step", -1],
    ["gross_profit", "subtotal", null],
    ["shipping", "step", 1],
    ["returns", "step", -1],
    ["before_marketing", "subtotal", null],
    ["marketing", "step", -1],
    ["profit", "subtotal", null],
  ]);
  const shares = answer.lines.map((line) => (line.visible ? line.share : 0));
  expect(shares).toEqual([1, 0.4, 0.6, 0.05, 0.03, 0.62, 0.12, 0.5]);
  const first = answer.lines[0];
  expect(first?.visible && first.comparison).toBe("900");
});

it("echoes the period it read and says nothing was left out", async () => {
  const { bound, tree } = readers(profitValues);
  const root = tree.profit;
  if (root === undefined) throw new Error("missing tree");
  const answer = await explainBridge(bound, root, ranges);
  expect(answer.period).toEqual({
    from: "2026-09-01",
    to: "2026-11-29",
    comparison_from: "2025-09-01",
    comparison_to: "2025-11-29",
  });
  expect(answer.truncated).toBe(false);
});

it("collapses a sum with a hidden term to one hidden line and its subtotal, at every level", async () => {
  // gross_profit hides cogs: its sales and its share would give cogs away.
  const nested = readers(profitValues, ["cogs"]);
  const root = nested.tree.profit;
  if (root === undefined) throw new Error("missing tree");
  const answer = await explainBridge(nested.bound, root, ranges);
  expect(
    answer.lines.map((line) =>
      line.visible ? [line.metric, line.kind] : "hidden",
    ),
  ).toEqual([
    "hidden",
    ["gross_profit", "subtotal"],
    ["shipping", "step"],
    ["returns", "step"],
    ["before_marketing", "subtotal"],
    ["marketing", "step"],
    ["profit", "subtotal"],
  ]);
  expect(JSON.stringify(answer)).not.toMatch(/cogs|"sales"/u);
  expect(nested.reads.some((read) => /cogs|:sales:/u.test(read))).toBe(false);
  // Shares are of the opening subtotal, which the caller may see.
  const opening = answer.lines[1];
  expect(opening?.visible && opening.share).toBe(1);

  // The asked metric's own sum hides marketing: only its line and one hidden line.
  const top = readers(profitValues, ["marketing"]);
  const profit = top.tree.profit;
  if (profit === undefined) throw new Error("missing tree");
  const collapsed = await explainBridge(top.bound, profit, ranges);
  expect(collapsed.lines).toEqual([
    { visible: false },
    {
      visible: true,
      dataset: "shop",
      metric: "profit",
      label: null,
      kind: "subtotal",
      sign: null,
      value: "500",
      comparison: "440",
      share: null,
    },
  ]);
  expect(top.reads).toEqual([
    "value:profit:2026-09-01",
    "value:profit:2025-09-01",
  ]);
});

it("opens a sum from its first positive term and draws a negative first term as a step", async () => {
  const { bound } = readers({ net: ["70", "60"], sales: ["100", "90"] });
  const root = node("net", [
    { operator: "sum", children: [term("refunds", -1), term("sales")] },
  ]);
  const answer = await explainBridge(bound, root, ranges);
  expect(
    answer.lines.map((line) => line.visible && [line.metric, line.sign]),
  ).toEqual([
    ["sales", null],
    ["refunds", -1],
    ["net", null],
  ]);
  const negative = node("net", [
    { operator: "sum", children: [term("refunds", -1), term("tax", -1)] },
  ]);
  await expect(explainBridge(bound, negative, ranges)).rejects.toMatchObject({
    code: "metric_tree.no_positive_term",
    status: 400,
  });
});

it("caps a wide sum at 40 lines, root included, and says it left lines out", async () => {
  const wide = node("total", [
    {
      operator: "sum",
      children: Array.from({ length: 60 }, (_, index) =>
        term(`part_${String(index)}`),
      ),
    },
  ]);
  const { bound } = readers({});
  const answer = await explainBridge(bound, wide, ranges);
  expect(answer.lines).toHaveLength(40);
  expect(answer.truncated).toBe(true);
  const last = answer.lines.at(-1);
  expect(last?.visible && [last.metric, last.kind]).toEqual([
    "total",
    "subtotal",
  ]);
});

it("caps a deep tree by the lines left at each level", async () => {
  // Each level has 9 steps and opens the next: 6 levels would need 66 lines.
  const level = (depth: number): MetricEdges =>
    node(`level_${String(depth)}`, [
      {
        operator: "sum",
        children: [
          term(`level_${String(depth + 1)}`),
          ...Array.from({ length: 9 }, (_, index) =>
            term(`step_${String(depth)}_${String(index)}`),
          ),
        ],
      },
    ]);
  const bound: ExplainReaders = {
    edges: (ref) =>
      Promise.resolve(level(Number(ref.metric.replace("level_", "")))),
    value: () => Promise.resolve("1"),
    movesWith: () => Promise.resolve([]),
  };
  const answer = await explainBridge(bound, level(0), ranges);
  expect(answer.lines.length).toBeLessThanOrEqual(40);
  expect(answer.truncated).toBe(true);
  expect(answer.lines.at(-1)).toMatchObject({ metric: "level_0" });
});

it("walks a cycle in the tree once", async () => {
  const { bound } = readers({});
  const loop: Record<string, MetricEdges> = {
    a: node("a", [{ operator: "sum", children: [term("b"), term("x", -1)] }]),
    b: node("b", [{ operator: "sum", children: [term("a"), term("y", -1)] }]),
  };
  const cyclic: ExplainReaders = {
    ...bound,
    edges: (ref) => Promise.resolve(loop[ref.metric] ?? node(ref.metric)),
  };
  const root = loop.a;
  if (root === undefined) throw new Error("missing tree");
  const answer = await explainBridge(cyclic, root, ranges);
  expect(answer.lines.map((line) => line.visible && line.metric)).toEqual([
    "a",
    "y",
    "b",
    "x",
    "a",
  ]);
});

it("refuses a bridge for a metric without a sum edge", async () => {
  const { bound } = readers(profitValues);
  await expect(
    explainBridge(bound, node("sales"), ranges),
  ).rejects.toMatchObject({ code: "metric_tree.no_sum_edge", status: 400 });
});

it("splits a product's change in proportion to the log of each term's ratio", () => {
  // 1.16 = 1.1104 * 1.0447: order value and orders.
  const points = splitChange({ current: "116", prior: "100" }, [
    { current: "55.52", prior: "50" },
    { current: "2.0894", prior: "2" },
  ]);
  // Fractions like the change: 0.16 in all.
  const [value, orders] = points;
  expect(value).toBeCloseTo(0.1129, 3);
  expect(orders).toBeCloseTo(0.0471, 3);
  expect((value ?? 0) + (orders ?? 0)).toBeCloseTo(0.16, 10);
});

it("has no split when a term is hidden, missing or not positive", () => {
  const parent = { current: "116", prior: "100" };
  const term = { current: "2", prior: "1" };
  expect(splitChange(parent, [term, null])).toEqual([null, null]);
  expect(splitChange(parent, [term, { current: "0", prior: "1" }])).toEqual([
    null,
    null,
  ]);
  expect(splitChange({ current: "1", prior: null }, [term])).toEqual([null]);
});

it("names the larger term first in the drivers sentence", () => {
  const sentence = driverSentence(
    { label: "Net sales before refunds", metric: "net_sales" },
    0.16,
    [
      {
        visible: true,
        dataset: "shop",
        metric: "number_of_orders",
        label: "Orders",
        current: "2.0894",
        prior: "2",
        points: 0.049,
      },
      {
        visible: true,
        dataset: "shop",
        metric: "average_order_value",
        label: "Order value",
        current: "55.52",
        prior: "50",
        points: 0.111,
      },
    ],
  );
  expect(sentence).toBe(
    "Net sales before refunds is up 16.0%. A higher order value explains 11.1 points and more orders 4.9.",
  );
  const driver = (
    metric: string,
    label: string,
    current: string,
    points: number,
  ) => ({
    visible: true as const,
    dataset: "shop",
    metric,
    label,
    current,
    prior: "100",
    points,
  });
  // Fewer orders offset part of a rise in order value.
  expect(
    driverSentence({ label: "Net sales", metric: "net_sales" }, 0.05, [
      driver("number_of_orders", "Number of orders", "90", -0.1),
      driver("average_order_value", "Average order value", "117", 0.15),
    ]),
  ).toBe(
    "Net sales is up 5.0%. A higher average order value explains 15.0 points and fewer orders offset 10.0.",
  );
  expect(
    driverSentence({ label: "Net sales", metric: "net_sales" }, -0.05, [
      driver("number_of_orders", "Orders", "120", 0.2),
      driver("average_order_value", "Order value", "79", -0.25),
    ]),
  ).toBe(
    "Net sales is down 5.0%. A lower order value explains 25.0 points and more orders offset 20.0.",
  );
  expect(
    driverSentence({ label: "Net sales", metric: "net_sales" }, -0.1, [
      driver("number_of_orders", "Orders", "80", -0.1),
    ]),
  ).toBe("Net sales is down 10.0%. Fewer orders explain 10.0 points.");
  // A short name is what the page calls the metric, so the sentence does too.
  expect(
    driverSentence(
      {
        label: "Total net sales excl VAT",
        short_name: "Sales",
        metric: "net_sales",
      },
      -0.1,
      [
        {
          ...driver("order_value", "Average order value", "80", -0.1),
          short_name: "Basket",
        },
      ],
    ),
  ).toBe("Sales is down 10.0%. A lower basket explains 10.0 points.");
  expect(driverSentence({ label: null, metric: "sales" }, -0.032, [])).toBe(
    "sales is down 3.2%.",
  );
  expect(driverSentence({ label: "Sales", metric: "sales" }, null, [])).toBe(
    null,
  );
});

it("answers drivers with each term's points, the sentence and the influences", async () => {
  const root = node(
    "net_sales",
    [
      {
        operator: "product",
        children: [
          term("orders", 1, "Orders"),
          term("order_value", 1, "Order value"),
        ],
      },
      {
        operator: "influences",
        children: [term("sessions", 1, "Sessions"), { visible: false }],
      },
    ],
    "Net sales",
  );
  const { bound, reads } = readers({
    net_sales: ["116", "100"],
    orders: ["2.0894", "2"],
    order_value: ["55.52", "50"],
    sessions: ["900", "800"],
  });
  const answer = await explainDrivers(bound, root, ranges);
  expect(answer.change).toBeCloseTo(0.16, 10);
  expect(answer.sentence).toBe(
    "Net sales is up 16.0%. A higher order value explains 11.3 points and a higher orders 4.7.",
  );
  const [orders, value] = answer.terms;
  expect(orders?.visible && orders.points).toBeCloseTo(0.0471, 3);
  expect(value?.visible && value.points).toBeCloseTo(0.1129, 3);
  expect(answer.period).toEqual({
    from: "2026-09-01",
    to: "2026-11-29",
    comparison_from: "2025-09-01",
    comparison_to: "2025-11-29",
  });
  expect(answer.terms.map((entry) => entry.visible && entry.metric)).toEqual([
    "orders",
    "order_value",
  ]);
  expect(answer.influences).toEqual([
    {
      visible: true,
      dataset: "shop",
      metric: "sessions",
      label: "Sessions",
      direction: "same way",
      reason: "More visits, more orders.",
      current: "900",
      prior: "800",
    },
    { visible: false },
  ]);
  expect(reads.filter((read) => read.startsWith("value:"))).toHaveLength(8);
});

it("says only the parent's change when a product term is hidden", async () => {
  const root = node(
    "net_sales",
    [
      {
        operator: "product",
        children: [term("orders", 1, "Orders"), { visible: false }],
      },
    ],
    "Net sales",
  );
  const { bound, reads } = readers({
    net_sales: ["116", "100"],
    orders: ["2.0894", "2"],
  });
  const answer = await explainDrivers(bound, root, ranges);
  expect(answer.sentence).toBe("Net sales is up 16.0%.");
  // No visible term either: the parent over it is the hidden one.
  expect(answer.terms).toEqual([{ visible: false }]);
  expect(JSON.stringify(answer)).not.toContain("orders");
  expect(reads).toEqual([
    "value:net_sales:2026-09-01",
    "value:net_sales:2025-09-01",
  ]);
});

it("writes no split and no sentence past the change for a zero prior", async () => {
  const root = node(
    "net_sales",
    [
      {
        operator: "product",
        children: [
          term("number_of_orders", 1, "Orders"),
          term("order_value", 1, "Order value"),
        ],
      },
    ],
    "Net sales",
  );
  const zeroParent = readers({
    net_sales: ["116", "0"],
    number_of_orders: ["2", "1"],
    order_value: ["58", "0"],
  });
  const none = await explainDrivers(zeroParent.bound, root, ranges);
  expect(none.change).toBeNull();
  expect(none.sentence).toBeNull();
  for (const entry of none.terms)
    expect(entry.visible && entry.points).toBeNull();
  const zeroTerm = readers({
    net_sales: ["116", "100"],
    number_of_orders: ["2", "0"],
    order_value: ["58", "50"],
  });
  const flat = await explainDrivers(zeroTerm.bound, root, ranges);
  expect(flat.sentence).toBe("Net sales is up 16.0%.");
});

it("refuses drivers for a metric without a product edge", async () => {
  const { bound } = readers({});
  const refused = await explainDrivers(bound, node("sales"), ranges).catch(
    (error: unknown) => error,
  );
  expect(refused).toBeInstanceOf(ServiceError);
  expect(refused).toMatchObject({ code: "metric_tree.no_product_edge" });
});

it("reads a bridge's and drivers' values in one batch, and a term the batch left out alone", async () => {
  const { bound, reads, tree } = readers(profitValues);
  const batches: string[][] = [];
  const batched: ExplainReaders = {
    ...bound,
    values: (refs) => {
      batches.push(refs.map((ref) => ref.metric));
      return Promise.resolve(
        new Map(
          refs
            // The batch leaves marketing out, as it would past its cap.
            .filter((ref) => ref.metric !== "marketing")
            .map((ref) => {
              const [value, comparison] = profitValues[ref.metric] ?? [];
              return [
                `${ref.dataset}.${ref.metric}`,
                { value: value ?? null, comparison: comparison ?? null },
              ];
            }),
        ),
      );
    },
  };
  const root = tree.profit;
  if (root === undefined) throw new Error("missing tree");
  const plain = await explainBridge(bound, root, ranges);
  reads.length = 0;
  const answer = await explainBridge(batched, root, ranges);
  // The same answer as one read per line.
  expect(answer).toEqual(plain);
  expect(batches).toEqual([
    [
      "sales",
      "cogs",
      "gross_profit",
      "shipping",
      "returns",
      "before_marketing",
      "marketing",
      "profit",
    ],
  ]);
  // Only the left-out term is read alone, for the range and its comparison.
  expect(reads.filter((read) => read.startsWith("value:"))).toEqual([
    `value:marketing:${ranges.current.start}`,
    `value:marketing:${ranges.comparison.start}`,
  ]);

  const product = node("orders_value", [
    { operator: "product", children: [term("orders"), term("order_value")] },
    { operator: "influences", children: [term("sessions")] },
  ]);
  batches.length = 0;
  reads.length = 0;
  await explainDrivers(batched, product, ranges);
  expect(batches).toEqual([
    ["orders_value", "orders", "order_value", "sessions"],
  ]);
  expect(reads.filter((read) => read.startsWith("value:"))).toEqual([]);
});

it("reads a value the query service masked as null, never its masked form", () => {
  const answer = {
    result: { fields: ["value"], records: [["87041.0275"]] },
  };
  expect(readValue(answer)).toBe("87041.0275");
  expect(
    readValue({ ...answer, masked_fields: [{ field: "value" }] }),
  ).toBeNull();
  // Another masked column leaves the value as it is.
  expect(readValue({ ...answer, masked_fields: [{ field: "other" }] })).toBe(
    "87041.0275",
  );
  expect(readValue({ result: { fields: ["value"], records: [] } })).toBeNull();
});

it("hides a term outside a page export's datasets, and no other reader's", () => {
  const person: Principal = {
    kind: "person",
    id: "reader",
    client_id: "cli",
    via: "api",
    roles: ["viewer"],
    attributes: {},
  };
  const far = { ...term("fees"), dataset: "cost" } as MetricEdgeTerm;
  const root = node("profit", [
    { operator: "sum", children: [term("sales"), far] },
  ]);
  const own = root.dataset;
  const scoped = (query_datasets: string[]) =>
    withinExport(
      {
        ...person,
        page_export: { query_datasets } as Principal["page_export"],
      },
      root,
    ).edges[0]?.children.map(({ visible }) => visible);
  expect(withinExport(person, root)).toBe(root);
  expect(scoped([own, "cost"])).toEqual([true, true]);
  expect(scoped([own])).toEqual([true, false]);
});
