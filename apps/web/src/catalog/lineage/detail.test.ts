import { expect, it } from "vitest";
import { stepColumns, type NodeColumns } from "./detail";
import type { LineageNode } from "./graph";

const node = (
  id: string,
  node_kind: LineageNode["node_kind"],
  extra: Partial<LineageNode> = {},
): LineageNode => ({
  kind: "node",
  id,
  name: id.slice(id.indexOf(":") + 1).replace(/^.*\./u, ""),
  label: null,
  node_kind,
  layer: "staging",
  depth: 0,
  from_template: false,
  table: null,
  ...extra,
});
const edge = (parent_id: string, child_id: string) => ({
  parent_id,
  child_id,
  edge_type: "pass_through",
  level: "column" as const,
});

const parent = node("dbt_model:stg_orders", "dbt_model");
const owned = { table: { id: parent.id, name: parent.name } };

it("groups the parent's columns a step reads, and never shows a child the answer left out", () => {
  const detail = {
    root: node("dbt_model:orders", "dbt_model"),
    nodes: [
      node("dbt_column:stg_orders.order_id", "dbt_column", owned),
      node("dbt_column:stg_orders.amount", "dbt_column", owned),
      node("dbt_column:orders.order_id", "dbt_column"),
      node("dbt_column:orders.net_amount", "dbt_column"),
      // Another table's column the same child reads: not this step's.
      node("dbt_column:stg_customers.customer_id", "dbt_column"),
    ],
    edges: [
      edge("dbt_column:stg_orders.order_id", "dbt_column:orders.order_id"),
      edge("dbt_column:stg_orders.amount", "dbt_column:orders.net_amount"),
      // A child this reader may not see: the API left its node out.
      edge("dbt_column:stg_orders.amount", "dbt_column:orders.secret_margin"),
      edge(
        "dbt_column:stg_customers.customer_id",
        "dbt_column:orders.customer_id",
      ),
    ],
  } satisfies NodeColumns;
  expect(stepColumns(detail, parent)).toEqual([
    { from: "amount", into: ["net_amount"] },
    { from: "order_id", into: ["order_id"] },
  ]);
  expect(JSON.stringify(stepColumns(detail, parent))).not.toContain("secret");
});
