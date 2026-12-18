import { describe, expect, it } from "vitest";
import {
  alertRulesSearch,
  dataSourceSearch,
  datasetSearch,
  otherPageSearch,
  pagesSearch,
  savedPageSearch,
  reportSearch,
  lineageSearch,
  MODEL_VIEWS,
  modelsSearch,
  reverseEtlIndexSearch,
  searchSearch,
  usageSearch,
  valuesSearch,
} from "./url-state";

/** What the router hands a validator: the address's values, with its marker for a search input. */
const fromAddress = (values: Record<string, unknown>) => ({
  ...values,
  __TSearchSchemaInput__: "TSearchSchemaInput" as const,
});

describe("the state each screen keeps in its URL", () => {
  it("keeps a known alert template and a catalog metric", () => {
    expect(
      alertRulesSearch(
        fromAddress({ metric: "shop.order_count", starter: "metric_drop" }),
      ),
    ).toEqual({ metric: "shop.order_count", starter: "metric_drop" });
    expect(
      alertRulesSearch(
        fromAddress({ metric: "shop/order_count", starter: "enabled" }),
      ),
    ).toEqual({});
  });
  it("keeps an alert by its rule name and the period it opens on", () => {
    expect(
      alertRulesSearch(
        fromAddress({
          alert: "personal_0d6f3a5200004000800000000000000a",
          period: "2026-11-02",
        }),
      ),
    ).toEqual({
      alert: "personal_0d6f3a5200004000800000000000000a",
      period: "2026-11-02",
    });
    // A period that is no calendar day is dropped; the alert still opens.
    for (const period of ["2026-02-30", "2026-11-2", "yesterday", 20261102])
      expect(
        alertRulesSearch(fromAddress({ alert: "net_sales_down", period })),
      ).toEqual({ alert: "net_sales_down" });
    // No period without an alert, and no name an alert cannot have.
    for (const values of [
      { period: "2026-11-02" },
      { alert: "Net Sales", period: "2026-11-02" },
      { alert: "x".repeat(201) },
      { alert: "../people" },
    ])
      expect(alertRulesSearch(fromAddress(values))).toEqual({});
  });
  it("keeps the lineage comparison node and discards empty or non-text values", () => {
    expect(
      lineageSearch(fromAddress({ compare: "dbt_model:orders" })),
    ).toHaveProperty("compare", "dbt_model:orders");
    for (const compare of [undefined, "", false, 42, {}])
      expect(lineageSearch(fromAddress({ compare }))).toHaveProperty(
        "compare",
        undefined,
      );
  });
  it("opens lineage one step each way, models only, until the URL says otherwise", () => {
    expect(lineageSearch(fromAddress({}))).toEqual({
      up: 1,
      down: 1,
      metrics: false,
      level: "models",
    });
    expect(
      lineageSearch(
        fromAddress({ up: 3, down: 0, metrics: true, level: "columns" }),
      ),
    ).toEqual({
      up: 3,
      down: 0,
      metrics: true,
      level: "columns",
    });
  });

  it("reads a depth past 5, a fraction or a level it does not know as the default", () => {
    expect(
      lineageSearch(fromAddress({ up: 9, down: 1.5, level: "tables" })),
    ).toMatchObject({
      up: 1,
      down: 1,
      level: "models",
    });
  });

  it("keeps view=tests between columns and sql and drops views it does not know", () => {
    expect(MODEL_VIEWS.slice(1, 4)).toEqual(["columns", "tests", "sql"]);
    expect(lineageSearch(fromAddress({ view: "tests" }))).toHaveProperty(
      "view",
      "tests",
    );
    expect(lineageSearch(fromAddress({ view: "results" }))).not.toHaveProperty(
      "view",
    );
  });

  it("keeps a search for digits as text", () => {
    expect(searchSearch(fromAddress({ q: 2026 }))).toEqual({ q: "2026" });
  });

  it("keeps the search type filter and clears unknown types", () => {
    for (const type of [
      "metric",
      "term",
      "dataset",
      "field",
      "model",
      "report",
    ])
      expect(searchSearch(fromAddress({ q: "sales", type }))).toEqual({
        q: "sales",
        type,
      });
    for (const type of [undefined, "all", "unknown", 1, ["metric"]])
      expect(searchSearch(fromAddress({ q: "sales", type }))).toEqual({
        q: "sales",
      });
  });

  it("leaves the Values controls to the metric's defaults unless the URL sets them", () => {
    expect(valuesSearch(fromAddress({}))).toEqual({
      period: undefined,
      grain: undefined,
      breakdown: undefined,
      member: undefined,
      compare: undefined,
    });
    expect(valuesSearch(fromAddress({ compare: false })).compare).toBe(false);
  });

  it("shows the last 24 hours of usage for a range Operations does not offer", () => {
    expect(usageSearch(fromAddress({ range: "1y" }))).toEqual({ range: "24h" });
  });
});

it("reads the selected dataset table from search, defaulting bad values", () => {
  expect(datasetSearch(fromAddress({}))).toEqual({});
  expect(datasetSearch(fromAddress({ table: "orders" }))).toEqual({
    table: "orders",
  });
  expect(datasetSearch(fromAddress({ model: "orders" }))).toEqual({
    table: "orders",
  });
  expect(
    datasetSearch(fromAddress({ table: "orders", model: "customers" })),
  ).toEqual({ table: "orders" });
  expect(datasetSearch(fromAddress({ table: { name: "orders" } }))).toEqual({});
  expect(datasetSearch(fromAddress({ table: "" }))).toEqual({});
});

it("reads a report's tab", () => {
  expect(reportSearch(fromAddress({ tab: "reads" }))).toEqual({
    tab: "reads",
  });
  expect(reportSearch(fromAddress({ tab: "definition" }))).toEqual({
    tab: "definition",
  });
  expect(reportSearch(fromAddress({ tab: "report" }))).toEqual({});
  expect(reportSearch(fromAddress({ tab: "schedule" }))).toEqual({});
});

it("leaves a chart's own choices on the page they were made on", () => {
  expect(
    otherPageSearch({
      period: "last_month",
      "trend.net_sales.grain": "week",
      "trend.0.1.view": "table",
      "table.orders.country.by": "orders.campaign",
      "table.0.1.search": "country",
      "table.0.1.sort": "cost",
    }),
  ).toEqual({ period: "last_month" });
});

describe("pagesSearch", () => {
  it("keeps text and lists of text under any key and drops the rest", () => {
    expect(
      pagesSearch({
        period: "last_month",
        year: 2026,
        country: ["DK", 7, ""],
        nothing: "",
        flag: true,
        nested: { a: 1 },
      }),
    ).toEqual({
      period: "last_month",
      year: "2026",
      country: ["DK", "7"],
      // A filter named with no value: its default was cleared.
      nothing: "",
    });
  });

  it("keeps the Saved page's folder, and reads all, empty or mistyped as the default", () => {
    expect(savedPageSearch(fromAddress({ folder: "pinned" }))).toEqual({
      folder: "pinned",
    });
    expect(savedPageSearch(fromAddress({ folder: "3f2a" }))).toEqual({
      folder: "3f2a",
    });
    for (const folder of ["all", "", undefined, true, ["a"]])
      expect(savedPageSearch(fromAddress({ folder }))).toEqual({});
  });
});

it("reads the dbt models folder, search and one health filter, and drops the rest", () => {
  expect(
    modelsSearch(
      fromAddress({ path: "/models/staging/", q: " orders ", only: "failing" }),
    ),
  ).toEqual({ path: "models/staging", q: "orders", only: "failing" });
  expect(
    modelsSearch(fromAddress({ path: "", q: "  ", only: "broken" })),
  ).toEqual({});
  expect(modelsSearch(fromAddress({ path: "x".repeat(513) }))).toEqual({});
});

describe("data sources and reverse ETL in the URL", () => {
  it("keeps a pipeline's tab, its older view key and the failed-only filter", () => {
    expect(
      dataSourceSearch(fromAddress({ tab: "history", only: "failed" })),
    ).toEqual({ tab: "history", only: "failed" });
    expect(dataSourceSearch(fromAddress({ view: "resources" }))).toEqual({
      view: "resources",
    });
    expect(
      dataSourceSearch(
        fromAddress({ tab: "overview", view: "logs", only: "passed" }),
      ),
    ).toEqual({});
  });

  it("groups syncs by destination only when the URL says so", () => {
    expect(reverseEtlIndexSearch(fromAddress({ by: "destination" }))).toEqual({
      by: "destination",
    });
    expect(reverseEtlIndexSearch(fromAddress({ by: "owner" }))).toEqual({});
  });
});
