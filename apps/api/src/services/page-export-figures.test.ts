import { expect, it } from "vitest";
import type { Principal } from "../access/principal.js";
import type { MetricEdges, MetricEdgeTerm } from "./catalog.js";
import { guideFigureReads } from "./page-export-figures.js";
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
const catalog = {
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
    { filtered, today: "2026-12-22", allowed: new Set(allowed) },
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

it("pins the guide's period where the figure reads it", async () => {
  for (const kind of ["equation", "bridge", "drivers", "metric_card"])
    expect((await read(kind, "sales.net")).periods[0]?.ranges).toEqual(guide);
  // With a filter bar an equation follows the page; the explained figures do not.
  const filtered = { filtered: true };
  expect((await read("equation", "sales.net", filtered)).periods).toEqual([]);
  expect((await read("bridge", "sales.net", filtered)).periods).toHaveLength(1);
});
