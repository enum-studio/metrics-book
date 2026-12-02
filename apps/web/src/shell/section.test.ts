import { expect, it } from "vitest";
import { sectionOf } from "./section";

it.each([
  ["/", "Home"],
  ["/book", "Metrics Book"],
  ["/book/areas/sales", "Metrics Book"],
  ["/catalog", "Catalog"],
  ["/catalog/metrics/shop/sales", "Catalog"],
  ["/catalog/datasets/shop", "Datasets"],
  ["/catalog/models", "dbt models"],
  ["/catalog/data-sources/shopify", "Data sources"],
  ["/catalog/reverse-etl/braze", "Reverse ETL"],
  ["/catalog/reports/finance/weekly.html", "Reports"],
  ["/reports/finance/weekly.html", "Reports"],
  ["/catalog/terms/net_sales", "Terms"],
  ["/goals", "Goals"],
  ["/saved", "Saved"],
  ["/saved/folder-1", "Saved"],
  ["/questions", "Questions"],
  ["/questions/q-1", "Questions"],
  ["/inbox", "Alerts"],
  ["/search", "Search"],
  ["/settings", "Settings"],
  ["/settings/alerts", "Settings"],
  ["/admin/people", "Settings"],
])("names the section of %s as %s", (path, label) => {
  expect(sectionOf(path)?.label).toBe(label);
});

it("names the list a lineage node belongs to, and no section for a project page", () => {
  expect(sectionOf("/catalog/lineage/x", "source:shopify")?.label).toBe(
    "Data sources",
  );
  expect(sectionOf("/catalog/lineage/x", "dbt_model:fct_orders")?.label).toBe(
    "dbt models",
  );
  expect(sectionOf("/pages/sales/overview")).toBeUndefined();
});
