import { describe, expect, it } from "vitest";
import {
  ANONYMOUS_TABLE_ROWS,
  columnsOf,
  figureRanges,
  readableAliases,
  readPlansTable,
  scalarAql,
  scalarsAql,
  scenarioQuery,
  segmentDimension,
  seriesAql,
  statementLabel,
  statementQuery,
  tableQuery,
  tableRecordKey,
  trendTabPlanned,
} from "./page-queries.js";

// Each text below is what apps/web built inline before the builders moved
// here. The browser and the api's page read now send these same strings, so
// a change here changes both, and this test says so.

const DATE = "dim_ecommerce_high_level__dates.calendar_date";
const RANGE = { start: "2026-10-01", end: "2026-10-31" };

describe("page block queries", () => {
  it("builds a tile's, notice's and guide figure's scalar as the web did", () => {
    expect(scalarAql("total_net_sales_excl_vat", DATE, RANGE)).toBe(
      "explore { measures { value: total_net_sales_excl_vat } filters { dim_ecommerce_high_level__dates.calendar_date >= @2026-10-01, dim_ecommerce_high_level__dates.calendar_date <= @2026-10-31 } }",
    );
  });

  it("builds a sparkline's and a trend's series as the web did", () => {
    expect(seriesAql("markdown_rate", DATE, RANGE, "week")).toBe(
      "explore { dimensions { bucket: dim_ecommerce_high_level__dates.calendar_date | week() } measures { value: markdown_rate } filters { dim_ecommerce_high_level__dates.calendar_date >= @2026-10-01, dim_ecommerce_high_level__dates.calendar_date <= @2026-10-31 } sorts { bucket asc } }",
    );
    expect(seriesAql("markdown_rate", DATE, RANGE, "month")).toContain(
      "bucket: dim_ecommerce_high_level__dates.calendar_date | month()",
    );
  });

  it("builds a tile group's scalars as the web did", () => {
    expect(scalarsAql(["a", "b"], DATE, RANGE)).toBe(
      "explore { measures { value_0: a, value_1: b } filters { dim_ecommerce_high_level__dates.calendar_date >= @2026-10-01, dim_ecommerce_high_level__dates.calendar_date <= @2026-10-31 } }",
    );
  });

  it("builds a statement's label query as the web did", () => {
    expect(statementQuery("orders.customer_name")).toEqual({
      aql: "explore { dimensions { entity_name: orders.customer_name } }",
      limit: 2,
      page_size: 2,
    });
    expect(statementLabel("orders.customer_name")).toBe(true);
    expect(statementLabel("orders.customer_name; drop")).toBe(false);
    expect(statementLabel(3)).toBe(false);
  });

  it("reads a guide figure over the guide period unless the page has a filter bar", () => {
    const page = { range: RANGE, comparison: null };
    expect(figureRanges(page, true, "2026-11-30")).toEqual(page);
    expect(figureRanges(page, false, "2026-11-30")).toEqual({
      range: { start: "2026-09-02", end: "2026-11-30" },
      comparison: { start: "2025-09-02", end: "2025-11-30" },
    });
  });
});

describe("trend tabs", () => {
  it("plans a trend's first tab, and every tab of a trend a script draws", () => {
    const trend = { metrics: ["a", "b", "c"] };
    expect([0, 1, 2].map((index) => trendTabPlanned(trend, index))).toEqual([
      true,
      false,
      false,
    ]);
    const drawn = { ...trend, draw: "step_chart" };
    expect([0, 1, 2].map((index) => trendTabPlanned(drawn, index))).toEqual([
      true,
      true,
      true,
    ]);
  });
});

describe("table queries", () => {
  const schema = {
    models: [
      {
        name: "dim_products_base__products",
        fields: [
          { name: "product", primary_key: true },
          { name: "product_title" },
        ],
      },
    ],
    dimensions: [],
  };
  const inputs = {
    rows: "dim_products_base__products.product",
    columns: [
      { dimension: "product_title" },
      { metric: "total_net_sales_excl_vat", dataset: "ecommerce_sales" },
      { metric: "average_markdown_depth", dataset: "ecommerce_sales" },
    ],
    link: "products/[product]",
  };

  it("reads the columns of a table block", () => {
    expect(columnsOf(inputs).map((column) => column.kind)).toEqual([
      "dimension",
      "dimension",
      "metric",
      "metric",
    ]);
  });

  it("builds a signed-in reader's table as the web did", () => {
    expect(
      tableQuery(inputs, schema, {
        entity: false,
        anonymous: false,
        date: DATE,
        range: RANGE,
      }),
    ).toMatchObject({
      aql: "explore { dimensions { product: dim_products_base__products.product, product_title: dim_products_base__products.product_title } measures { total_net_sales_excl_vat: total_net_sales_excl_vat, average_markdown_depth: average_markdown_depth } filters { dim_ecommerce_high_level__dates.calendar_date >= @2026-10-01, dim_ecommerce_high_level__dates.calendar_date <= @2026-10-31 } }",
      key: "dim_products_base__products.product",
      limit: 50_000,
      page_size: 1000,
    });
  });

  it("builds an anonymous reader's cut table, sorted to keep the same rows, as the web did", () => {
    expect(
      tableQuery(inputs, schema, {
        entity: false,
        anonymous: true,
        date: null,
        range: RANGE,
      }),
    ).toMatchObject({
      aql: "explore { dimensions { product: dim_products_base__products.product, product_title: dim_products_base__products.product_title } measures { total_net_sales_excl_vat: total_net_sales_excl_vat, average_markdown_depth: average_markdown_depth }  sorts { product desc, product_title asc } }",
      limit: ANONYMOUS_TABLE_ROWS + 1,
    });
  });

  it("declares a segment's ad hoc dimension first, as the web did", () => {
    const built = tableQuery(
      { rows: "orders.channel", segments: { "orders.country": {} } },
      { models: [], dimensions: [{ name: "orders.channel" }] },
      { entity: false, anonymous: false, date: null, range: RANGE },
    );
    expect(built?.aql).toBe(
      "dimension orders.page_segment_country = coalesce(orders.country, '');\nexplore { dimensions { channel: orders.channel, country: orders.page_segment_country }   }",
    );
  });

  it("finds a signed-in reader's record key for the rows' entity, and none for a visitor", () => {
    const types = [
      { entity: "orders.order", key: "orders.order_id" },
      { entity: inputs.rows, key: "dim_products_base__products.product_id" },
    ];
    expect(tableRecordKey(inputs, types, false)).toBe(
      "dim_products_base__products.product_id",
    );
    expect(tableRecordKey(inputs, types, true)).toBeUndefined();
    expect(tableRecordKey(inputs, undefined, false)).toBeUndefined();
  });

  it("leaves the page read a table only while its record key does not change the query", () => {
    const options = {
      entity: false,
      anonymous: false,
      date: DATE,
      range: RANGE,
    };
    expect(readPlansTable(inputs, schema, options)).toBe(true);
    expect(
      readPlansTable(inputs, schema, {
        ...options,
        recordKey: "dim_products_base__products.product",
      }),
    ).toBe(true);
    expect(
      readPlansTable(inputs, schema, {
        ...options,
        recordKey: "dim_products_base__products.product_id",
      }),
    ).toBe(false);
  });

  it("answers null for a dataset without the rows dimension", () => {
    expect(
      tableQuery({ rows: "other.thing" }, schema, {
        entity: false,
        anonymous: false,
        date: null,
        range: RANGE,
      }),
    ).toBeNull();
  });

  it("names columns by their last part, numbering clashes", () => {
    expect(readableAliases(["a.name", "b.name", "c.9x"])).toEqual([
      "name",
      "name_2",
      "column_3",
    ]);
    expect(segmentDimension("a.b", "x")).toEqual({
      reference: "a.page_segment_x",
      declaration: "dimension a.page_segment_x = coalesce(a.b, '');",
    });
  });

  it("caps a scenario series at the block's rows, and an anonymous reader's at a table's", () => {
    const series = {
      by: DATE,
      metrics: ["total_net_sales_excl_vat", "number_of_orders"],
      maxRows: 5_000,
    };
    const signedIn = scenarioQuery(series, DATE, RANGE, { anonymous: false });
    expect(signedIn).toEqual({
      aql: "explore { dimensions { scenario_by: dim_ecommerce_high_level__dates.calendar_date } measures { value_0: total_net_sales_excl_vat, value_1: number_of_orders } filters { dim_ecommerce_high_level__dates.calendar_date >= @2026-10-01, dim_ecommerce_high_level__dates.calendar_date <= @2026-10-31 } sorts { scenario_by asc } }",
      limit: 5_001,
      page_size: 1000,
    });
    expect(scenarioQuery(series, DATE, RANGE, { anonymous: true }).limit).toBe(
      ANONYMOUS_TABLE_ROWS + 1,
    );
    expect(
      scenarioQuery({ ...series, maxRows: 30 }, DATE, RANGE, {
        anonymous: true,
      }).limit,
    ).toBe(31);
  });
});
