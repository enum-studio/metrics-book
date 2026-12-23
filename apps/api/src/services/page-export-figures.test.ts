import { expect, it } from "vitest";
import type { Principal } from "../access/principal.js";
import type { MetricEdges, MetricEdgeTerm } from "./catalog.js";
import type { CatalogTreeWithDates } from "./catalog-tree.js";
import { guideFigureReads } from "./page-export-figures.js";
import type { PageAnswer } from "./pages.js";
import { notFound } from "./service-error.js";

const principal: Principal = {
  kind: "person",
  id: "reader",
  client_id: "cli",
  via: "api",
  roles: ["viewer"],
  attributes: {},
};
const term = (dataset: string, metric: string): MetricEdgeTerm => ({
  visible: true,
  dataset,
  metric,
  label: null,
  date: "orders.date",
  sign: 1,
});
const tree: Record<string, MetricEdges["edges"]> = {
  "sales.margin": [
    { operator: "sum", children: [term("sales", "net"), term("cost", "fees")] },
  ],
  "sales.net": [
    { operator: "sum", children: [term("sales", "gross"), term("tax", "vat")] },
    {
      operator: "product",
      children: [term("sales", "orders"), term("sales", "basket")],
    },
    {
      operator: "influences",
      children: [term("web", "visits"), { visible: false }],
    },
  ],
  "sales.secret": [
    { operator: "sum", children: [term("cost", "fees"), { visible: false }] },
  ],
};
const listed = (
  dataset: string,
  name: string,
  tier = "driver",
  tags: string[] = [],
) => ({ dataset, name, tier, tags });
const domains = [
  {
    name: "shop.orders",
    metrics: [
      listed("sales", "net", "north_star", ["importance:critical"]),
      listed("sales", "orders", "north_star", ["importance:high"]),
      listed("web", "visits"),
      listed("web", "raw", "driver", ["role:building_block"]),
      listed("sales", "plan_net"),
    ],
  },
  {
    name: "stock",
    metrics: [
      listed("stock", "on_hand", "north_star", ["importance:critical"]),
      listed("stock", "received"),
      listed("web", "stock_views"),
    ],
  },
] as unknown as CatalogTreeWithDates["domains"];
const catalog = {
  catalogTree: () =>
    Promise.resolve({
      domains,
      value_dates: {
        "sales.net": "orders.date",
        "sales.orders": "orders.date",
        "web.visits": "web.date",
        "web.stock_views": "web.date",
        "stock.on_hand": "stock.day",
        "stock.received": "stock.received_on",
      },
    }),
  metricEdges: (_: Principal, { name }: { name: string }) => {
    const [dataset = "", metric = ""] = name.split(".");
    if (dataset === "gone") return Promise.reject(notFound("metric_not_found"));
    return Promise.resolve({
      dataset,
      metric,
      label: null,
      date: "orders.date",
      edges: tree[name] ?? [],
    });
  },
};
const read = (
  kind: string,
  name: string,
  { filtered = false, allowed = ["sales", "cost", "tax", "web"] } = {},
) => {
  const [dataset = "", metric = ""] = name.split(".");
  return guideFigureReads(
    principal,
    catalog,
    [{ blocks: [{ [kind]: { metric: { dataset, metric } } }] }],
    { filtered, days: { today: "2026-12-23" }, allowed: new Set(allowed) },
  );
};
const names = (refs: { dataset: string; metric: string }[]) =>
  refs.map(({ dataset, metric }) => `${dataset}.${metric}`);
const guide = [
  { start: "2026-09-24", end: "2026-12-22" },
  { start: "2025-09-24", end: "2025-12-22" },
];

it("lists what each figure reads beyond the metric it names", async () => {
  const equation = await read("equation", "sales.margin");
  expect(names(equation.terms)).toEqual(["sales.net", "cost.fees"]);
  expect(equation.explained).toEqual([]);
  // A bridge opens its first term's own sum, so it reads deeper than an equation.
  const bridge = await read("bridge", "sales.margin");
  expect(names(bridge.terms)).toEqual([
    "sales.gross",
    "tax.vat",
    "sales.net",
    "cost.fees",
    "sales.margin",
  ]);
  expect(bridge.explained).toEqual(["sales.margin/bridge"]);
  const drivers = await read("drivers", "sales.net");
  expect(names(drivers.terms)).toEqual([
    "sales.orders",
    "sales.basket",
    "web.visits",
  ]);
  expect(drivers.explained).toEqual(["sales.net/drivers"]);
  expect(await read("kpi_tiles", "sales.margin")).toEqual({
    terms: [],
    periods: [],
    explained: [],
  });
});

it("leaves out a term the person may not query, and every term of a sum that hides one", async () => {
  const some = await read("bridge", "sales.margin", { allowed: ["sales"] });
  expect(names(some.terms)).toEqual([
    "sales.gross",
    "sales.net",
    "sales.margin",
  ]);
  expect((await read("equation", "sales.secret")).terms).toEqual([]);
  expect((await read("equation", "gone.metric")).terms).toEqual([]);
});

const list = (
  block: PageAnswer["sections"][number]["blocks"][number],
  { filtered = false, allowed = ["sales", "web", "stock"] } = {},
) =>
  guideFigureReads(principal, catalog, [{ blocks: [block] }], {
    filtered,
    days: { today: "2026-12-23" },
    allowed: new Set(allowed),
  });

it("reads what an areas and a metrics block draw", async () => {
  // A card draws its area's critical north stars; a list, all but the plans
  // and the building blocks.
  const areas = await list({ areas: {} });
  expect(names(areas.terms)).toEqual(["sales.net", "stock.on_hand"]);
  // Each figure ends on its own metric's last complete day.
  expect(areas.periods.map(({ ranges }) => ranges)).toEqual([guide, guide]);
  expect(names((await list({ areas: { areas: ["stock"] } })).terms)).toEqual([
    "stock.on_hand",
  ]);
  const shop = { metrics: { area: "shop" } };
  expect(names((await list(shop)).terms)).toEqual([
    "sales.net",
    "sales.orders",
    "web.visits",
  ]);
  expect(names((await list(shop, { allowed: ["web"] })).terms)).toEqual([
    "web.visits",
  ]);
  expect((await list(shop, { filtered: true })).periods).toEqual([]);
  // A script draws the names alone, so it reads no figure.
  expect((await list({ areas: { draw: "cards" } })).terms).toEqual([]);
});

it("refuses a list whose metrics of one dataset differ in date field", async () => {
  await expect(list({ metrics: { area: "stock" } })).rejects.toMatchObject({
    status: 400,
    code: "metric_values.not_offered",
    field: "metrics",
    value: "stock",
  });
  const some = { allowed: ["web"] };
  expect(
    names((await list({ metrics: { area: "stock" } }, some)).terms),
  ).toEqual(["web.stock_views"]);
});

it("pins the guide's period where the figure reads it", async () => {
  for (const kind of ["equation", "bridge", "drivers", "metric_card"])
    expect((await read(kind, "sales.net")).periods[0]?.ranges).toEqual(guide);
  // With a filter bar an equation follows the page; the explained figures do not.
  const filtered = { filtered: true };
  expect((await read("equation", "sales.net", filtered)).periods).toEqual([]);
  expect((await read("bridge", "sales.net", filtered)).periods).toHaveLength(1);
});
