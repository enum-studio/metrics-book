import { expect, it } from "vitest";
import { datasetAnswer } from "./catalog-shapes.js";
import { datasetFields, datasetOutline } from "./dataset-outline.js";

const item = { aliases: [], labels: [], from_template: false };
const answer = datasetAnswer.parse({
  id: "dataset:sales",
  name: "sales",
  label: "Sales",
  description: "Orders and their value.",
  tags: [],
  models: [
    {
      ...item,
      kind: "model",
      id: "model:orders",
      name: "orders",
      summary: "One row per order.",
      label: null,
      fields: [
        {
          name: "order_id",
          type: "text",
          label: "Order",
          hidden: false,
          primary_key: true,
        },
        {
          name: "channel",
          type: "text",
          label: "Channel",
          hidden: false,
          primary_key: false,
          policy_tags: [{ name: "internal", description: null, masked: false }],
          masked: false,
        },
      ],
    },
  ],
  relationships: [
    {
      from: { model: "orders", field: "customer_id" },
      to: { model: "customers", field: "customer_id" },
      cardinality: "many_to_one",
      active: false,
      direction: "one_way",
    },
  ],
  dimensions: [
    {
      ...item,
      kind: "dimension",
      from_template: true,
      id: "dimension:orders.order_id",
      name: "order_id",
      summary: "The order.",
    },
    {
      ...item,
      kind: "dimension",
      id: "dimension:orders.channel",
      name: "channel",
      summary: "Where it was sold.",
      aliases: ["sales channel"],
      details: "Empty means a phone order.",
    },
  ],
  metrics: [
    {
      ...item,
      kind: "metric",
      id: "metric:sales.net_sales",
      name: "net_sales",
      summary: "Sales after refunds.",
      from_template: true,
      use_instead: "- [[gross_sales]]: sales with refunds left in",
    },
  ],
  marts: [],
  truncated: false,
  from_template: false,
  catalog: { git_sha: "a1", synced_at: "2026-12-16T08:00:00.000Z" },
});

it("lists each metric and field once, with what tells them apart", () => {
  const outline = datasetOutline(answer);

  expect(outline.metrics).toEqual([
    {
      name: "net_sales",
      summary: "Sales after refunds.",
      use_instead: "- [[gross_sales]]: sales with refunds left in",
      from_template: true,
    },
  ]);
  expect(outline.models).toEqual([
    {
      name: "orders",
      summary: "One row per order.",
      fields: [
        {
          name: "order_id",
          type: "text",
          label: "Order",
          summary: "The order.",
          primary_key: true,
          from_template: true,
        },
        {
          name: "channel",
          type: "text",
          summary: "Where it was sold.",
          aliases: ["sales channel"],
          policy_tags: [{ name: "internal", description: null, masked: false }],
          masked: false,
          more: true,
        },
      ],
    },
  ]);
  // An inactive join has to say so: false is never left out of one.
  expect(outline.relationships).toEqual(answer.relationships);
  expect(JSON.stringify(outline)).not.toContain("phone order");
});

it("gives the whole text of the fields picked, by name or id", () => {
  const read = datasetFields(answer, [
    "orders.channel",
    "dimension:orders.channel",
    "orders.gone",
  ]);

  expect(read.fields).toHaveLength(1);
  expect(read.fields[0]).toMatchObject({
    id: "dimension:orders.channel",
    name: "orders.channel",
    label: "Channel",
    summary: "Where it was sold.",
    details: "Empty means a phone order.",
  });
  expect(read.not_found).toEqual(["orders.gone"]);
});
