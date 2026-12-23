import { expect, it } from "vitest";
import { RESOURCE_SECTIONS, sectionOf } from "./section";

it.each([
  ["/", "Home"],
  ["/guides", "Guides"],
  ["/book", "Guides"],
  ["/pages/help/goals", "Guides"],
  ["/book/areas/sales", "Guides"],
  ["/catalog", "Catalog"],
  ["/catalog/metrics", "Metrics"],
  ["/catalog/metrics/shop/sales", "Metrics"],
  ["/catalog/datasets/shop", "Datasets"],
  ["/catalog/models", "dbt models"],
  ["/catalog/data-sources/shopify", "Data sources"],
  ["/catalog/reverse-etl/braze", "Reverse ETL"],
  ["/catalog/reports/finance/weekly.html", "Catalog"],
  ["/catalog/terms/net_sales", "Terms"],
  ["/catalog/policy-tags", "Policy tags"],
  ["/catalog/policy-tags/pii", "Policy tags"],
  ["/goals", "Goals"],
  ["/saved", "Your space"],
  ["/saved/folder-1", "Your space"],
  ["/questions", "Questions"],
  ["/questions/q-1", "Questions"],
  ["/inbox", "Alerts"],
  ["/sent", "Sent"],
  ["/search", "Search"],
  ["/settings", "Settings"],
  ["/settings/alerts", "Settings"],
  ["/admin/access", "Settings"],
])("names the section of %s as %s", (path, label) => {
  expect(sectionOf(path)?.label).toBe(label);
});

it("lists no Reports among the resources, and names no section for the reports tree", () => {
  expect(RESOURCE_SECTIONS.map(({ label }) => label)).not.toContain("Reports");
  expect(sectionOf("/reports/finance/weekly.html")).toBeUndefined();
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

it("names Guides for a project page the Guides tree or the book group lists", () => {
  const guides = new Set(["/pages/guides/how-the-shop-makes-money"]);
  expect(
    sectionOf("/pages/guides/how-the-shop-makes-money", undefined, guides)
      ?.label,
  ).toBe("Guides");
  expect(sectionOf("/pages/sales/overview", undefined, guides)).toBeUndefined();
});
