import { act } from "react";
import { afterEach, expect, it } from "vitest";
import { modelPagesQuery } from "../../api/catalog";
import { close, openAt } from "../../pages/test-open";
import { lineageQuery, nextTo, rootOnly } from "./queries";

afterEach(close);

const id = "dbt_model:fct_sales__invoices";
const state = {
  up: 1,
  down: 1,
  metrics: false,
  level: "models",
} as const;
const node = (over: object) => ({
  kind: "node" as const,
  node_kind: "dbt_model" as const,
  label: null,
  layer: "mart",
  depth: 0,
  from_template: false,
  table: null,
  ...over,
});
const root = node({
  id,
  name: "fct_sales__invoices",
  documentation:
    "One row per invoice.\n\n**Purpose:** What customers owe.\n\n**How it is worked out:** Invoiced less paid.\n\n**Leaves out:** Drafts.\n\n**Known limits:** None before 2021.",
  manifest: {
    access: "protected",
    contract_enforced: false,
    grain: "One row per invoice.",
    primary_key: ["invoice_id"],
  },
  datasets: [{ name: "sales", label: "Sales" }],
  columns: Array.from({ length: 10 }, (_, index) => ({
    id: `dbt_column:fct_sales__invoices.column_${String(index)}`,
    kind: "dbt_column" as const,
    name: index === 9 ? "invoice_id" : `column_${String(index)}`,
    data_type: "varchar",
  })),
});
const around = [
  node({
    id: "dbt_model:stg_sales__invoices",
    name: "stg_sales__invoices",
    layer: "staging",
  }),
  node({ id: "dbt_model:dim_sales__payers", name: "dim_sales__payers" }),
  node({
    id: "metric:sales.amount_owed",
    node_kind: "metric",
    name: "amount_owed",
    label: "Amount owed",
    dataset: "sales",
    layer: "semantic",
  }),
];

const open = () =>
  openAt("/catalog/lineage/" + id, (client) => {
    client.setQueryData(lineageQuery(id, rootOnly(state)).queryKey, {
      nodes: [root],
      edges: [],
      truncated: false,
      root,
    } as never);
    client.setQueryData(lineageQuery(id, nextTo(state)).queryKey, {
      nodes: [root, ...around],
      edges: [
        { parent_id: "dbt_model:stg_sales__invoices", child_id: id },
        { parent_id: id, child_id: "dbt_model:dim_sales__payers" },
        { parent_id: id, child_id: "metric:sales.amount_owed" },
      ],
      truncated: false,
      root,
    } as never);
    client.setQueryData(modelPagesQuery("fct_sales__invoices").queryKey, {
      pages: [{ path: "finance/debtors", title: "Debtors", kind: "dashboard" }],
    });
  });
const section = (name: string) =>
  document.querySelector(`main section[aria-label="${name}"]`)?.textContent;

it("answers what a row is, what it is for, where it comes from and who uses it", async () => {
  await open();
  expect(section("What one row is")).toContain("One row per invoice.");
  expect(section("What it is for")).toContain("What customers owe.");
  expect(section("Comes from")).toContain("1 staging model");
  expect(section("Used by")).toMatch(/1 page.*Debtors/u);
  expect(
    document.querySelector('main a[href="/pages/finance/debtors"]'),
  ).not.toBeNull();
  expect(section("Used by")).toMatch(/1 metric.*Amount owed/u);
  expect(section("Used by")).toMatch(/1 dataset.*Sales/u);
  expect(section("Used by")).toContain("1 mart");
  expect(section("How it is worked out")).toContain("Invoiced less paid.");
  expect(section("Keep in mind")).toMatch(/Drafts\..*None before 2021\./u);
  const page = document.querySelector("main")?.textContent ?? "";
  expect(page.split("One row per invoice")).toHaveLength(2);
});

it("lists the key first and the rest of the columns when asked", async () => {
  await open();
  const names = () =>
    Array.from(
      document.querySelectorAll('[aria-label="Model columns"] tr.data-row th'),
      (cell) => cell.textContent,
    );
  expect(names()).toHaveLength(8);
  expect(names()[0]).toBe("invoice_idKey");
  act(() => {
    Array.from(document.querySelectorAll<HTMLButtonElement>("main button"))
      .find((button) => button.textContent === "Show all 10 columns")
      ?.click();
  });
  expect(names()).toHaveLength(10);
});
