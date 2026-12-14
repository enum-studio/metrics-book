import { expect, it } from "vitest";
import type { ShowDataset, ShowField } from "../semantic/types.js";
import { metricSources } from "./query.js";

const field = (
  name: string,
  role: ShowField["role"],
  definition?: string,
): ShowField => ({
  fqn: name,
  name,
  role,
  type: "number",
  hidden: false,
  ...(definition !== undefined && { definition }),
});

const dataset = (net: string): ShowDataset => ({
  kind: "dataset",
  fqn: "sales",
  name: "sales",
  models: [
    {
      fqn: "orders",
      name: "orders",
      fields: [
        field("amount", "measure", "sum(amount_dkk)"),
        field("country", "dimension"),
      ],
    },
    {
      fqn: "returns",
      name: "returns",
      fields: [field("amount", "measure", "sum(amount_dkk)")],
    },
  ],
  metrics: [
    field("net", "metric", net),
    field("double_net", "metric", "net * 2"),
    field("by_country", "metric", "dimensionalize(net, orders.country)"),
  ],
});

// metricSources keeps what it reads from a definition beside it; the
// dimensions a call passes are the call's own and never stay behind.
it("follows a metric's definitions the same on every call", () => {
  const definition = dataset("orders.amount - returns.amount");
  const plain = {
    models: new Set(["orders", "returns"]),
    regrouped: false,
    overrides: false,
  };
  expect(metricSources(definition, "double_net")).toEqual(plain);
  expect(metricSources(definition, "by_country").regrouped).toBe(true);

  // A relationship field named like a metric stops the walk at it.
  const shadowed = new Map([["net", true]]);
  expect(metricSources(definition, "double_net", shadowed)).toEqual({
    models: new Set(),
    regrouped: true,
    overrides: false,
  });
  expect(metricSources(definition, "double_net")).toEqual(plain);

  // A dimension the relationships hold regroups a metric whose words name it.
  const country = new Map([["orders.country", true]]);
  const fromOrders = dataset("orders.amount + orders.country");
  expect(metricSources(fromOrders, "net", country).regrouped).toBe(true);
  expect(metricSources(fromOrders, "net", new Map()).regrouped).toBe(false);

  // Definitions shown again are read again.
  expect(metricSources(dataset("returns.amount"), "double_net")).toEqual({
    models: new Set(["returns"]),
    regrouped: false,
    overrides: false,
  });
});
