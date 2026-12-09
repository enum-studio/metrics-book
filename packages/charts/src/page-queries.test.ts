import { describe, expect, it } from "vitest";
import {
  ANONYMOUS_TABLE_ROWS,
  columnsOf,
  figureRanges,
  MAP_POINTS,
  mapDataset,
  mapMetricPlanned,
  mapQuery,
  mapViews,
  partNames,
  readableAliases,
  readPlansTable,
  scalarAql,
  scalarsAql,
  segmentDimension,
  seriesAql,
  statementLabel,
  statementQuery,
  tableDataset,
  tableDatasetOrder,
  tableHolds,
  tableLabel,
  tableQuery,
  tableRecordKey,
  trendTabPlanned,
  type TableSchema,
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
});

describe("a table's dataset and label", () => {
  const partners = {
    models: [
      {
        name: "partners",
        fields: [
          { name: "partner", primary_key: true },
          { name: "channel" },
          { name: "manager" },
        ],
      },
    ],
    dimensions: [],
    metrics: [{ name: "total_cost" }],
    truncated: false,
  };
  const table = {
    rows: "partners.partner",
    label: "partners.channel",
    columns: ["manager", { metric: "total_cost" }],
  };

  it("names the declared dataset, else the build's dataset of its first metric", () => {
    expect(tableDataset({ ...table, dataset: "costs" })).toBe("costs");
    expect(
      tableDataset({
        rows: "partners.partner",
        columns: [{ metric: "total_cost", dataset: "sales" }],
      }),
    ).toBe("sales");
    expect(tableDataset(table)).toBeUndefined();
  });

  it("holds a table only when the dataset has its rows, label, columns and filtered fields", () => {
    expect(tableHolds(table, partners)).toBe(true);
    expect(tableHolds(table, partners, ["partners.manager"])).toBe(true);
    expect(tableHolds(table, partners, ["partners.team"])).toBe(false);
    expect(tableHolds(table, { ...partners, metrics: [] })).toBe(false);
    // A cut metric list cannot prove a metric missing.
    expect(
      tableHolds(table, { ...partners, metrics: [], truncated: true }),
    ).toBe(true);
    expect(
      tableHolds({ ...table, label: "partners.trading_name" }, partners),
    ).toBe(false);
  });

  it("tries the first dataset holding everything first, skipping one whose schema fails", async () => {
    const rowsOnly = {
      ...partners,
      models: [
        {
          ...partners.models[0],
          fields: [{ name: "partner", primary_key: true }],
        },
      ],
    };
    const asked: string[] = [];
    const schemas: Record<string, TableSchema | Error> = {
      broken: Object.assign(new Error("refused"), { status: 403 }),
      rows: rowsOnly as TableSchema,
      full: partners,
      later: partners,
    };
    const schemaOf = (name: string) => {
      asked.push(name);
      const schema = schemas[name];
      return schema instanceof Error
        ? Promise.reject(schema)
        : Promise.resolve(schema as TableSchema);
    };
    expect(
      await tableDatasetOrder(
        table,
        ["broken", "rows", "full", "later"],
        schemaOf,
      ),
    ).toEqual(["full", "broken", "rows", "later"]);
    // It stops at the first dataset holding all, never reading `later`.
    expect(asked).toEqual(["broken", "rows", "full"]);
    expect(
      await tableDatasetOrder(table, ["rows", "broken"], schemaOf),
    ).toEqual(["rows", "broken"]);
  });

  it("passes over a 404 and throws any other schema error", async () => {
    const schemaOf = (name: string) =>
      name === "gone"
        ? Promise.reject(Object.assign(new Error("gone"), { status: 404 }))
        : name === "down"
          ? Promise.reject(Object.assign(new Error("down"), { status: 503 }))
          : Promise.resolve(partners as TableSchema);
    expect(await tableDatasetOrder(table, ["gone", "full"], schemaOf)).toEqual([
      "full",
      "gone",
    ]);
    await expect(
      tableDatasetOrder(table, ["down", "full"], schemaOf),
    ).rejects.toMatchObject({ status: 503 });
    await expect(
      tableDatasetOrder(table, ["plain"], () =>
        Promise.reject(new Error("no status")),
      ),
    ).rejects.toThrow("no status");
  });

  it("reads the label beside the key, and keeps a table without one as it was", () => {
    expect(tableLabel(table)).toBe("partners.channel");
    expect(tableLabel({ ...table, label: "name; drop" })).toBeUndefined();
    const options = {
      entity: false,
      anonymous: false,
      date: null,
      range: RANGE,
    };
    expect(tableQuery(table, partners, options)?.aql).toBe(
      "explore { dimensions { partner: partners.partner, manager: partners.manager, channel: partners.channel } measures { total_cost: total_cost }  }",
    );
    const { label: _label, ...plain } = table;
    expect(tableQuery(plain, partners, options)?.aql).toBe(
      "explore { dimensions { partner: partners.partner, manager: partners.manager } measures { total_cost: total_cost }  }",
    );
  });
});

describe("map queries", () => {
  const STORES = {
    points: "stores.location_id",
    latitude: "stores.latitude",
    longitude: "stores.longitude",
  };

  it("reads one row per point with its place and the metric over the range", () => {
    const built = mapQuery(
      { ...STORES, label: "stores.store_name", category: "stores.store_type" },
      "number_of_store_visits",
      { date: DATE, range: RANGE },
    );
    expect(built?.aql).toBe(
      `explore { dimensions { location_id: stores.location_id, latitude: stores.latitude, longitude: stores.longitude, store_name: stores.store_name, store_type: stores.store_type } measures { number_of_store_visits: number_of_store_visits } filters { ${DATE} >= @2026-10-01, ${DATE} <= @2026-10-31, stores.latitude is not null, stores.longitude is not null } sorts { number_of_store_visits desc nulls last, location_id asc } }`,
    );
    expect(built?.fields).toEqual({
      key: "location_id",
      latitude: "latitude",
      longitude: "longitude",
      label: "store_name",
      category: "store_type",
      value: "number_of_store_visits",
    });
    // One row past the cap tells a cut map from one that fits.
    expect(built?.limit).toBe(MAP_POINTS + 1);
  });

  it("reads without a period filter when the metric has no values date", () => {
    const built = mapQuery(STORES, "rating", { date: null, range: RANGE });
    expect(built?.aql).toBe(
      "explore { dimensions { location_id: stores.location_id, latitude: stores.latitude, longitude: stores.longitude } measures { rating: rating } filters { stores.latitude is not null, stores.longitude is not null } sorts { rating desc nulls last, location_id asc } }",
    );
    expect(built?.fields).toEqual({
      key: "location_id",
      latitude: "latitude",
      longitude: "longitude",
      value: "rating",
    });
  });

  it("reads an anonymous reader as many points as a table's rows, and one more to show the cut", () => {
    expect(
      mapQuery(STORES, "rating", { date: null, range: RANGE })?.limit,
    ).toBe(5001);
    expect(
      mapQuery(STORES, "rating", {
        date: null,
        range: RANGE,
        anonymous: true,
      })?.limit,
    ).toBe(ANONYMOUS_TABLE_ROWS + 1);
  });

  it("names a field that repeats another by a numbered fallback", () => {
    const built = mapQuery(
      { ...STORES, label: "stores.location_id" },
      "number_of_store_visits",
      { date: null, range: RANGE },
    );
    expect(built?.fields.label).toBe("location_id_2");
  });

  it("builds nothing without points, latitude and longitude", () => {
    expect(
      mapQuery({ points: "stores.location_id" }, "number_of_store_visits", {
        date: null,
        range: RANGE,
      }),
    ).toBeNull();
  });

  it("opens on its first view, points when it lists none it knows", () => {
    expect(mapViews({})).toEqual(["points"]);
    expect(mapViews({ views: ["clusters", "points", "clusters"] })).toEqual([
      "clusters",
      "points",
    ]);
    expect(mapViews({ views: ["globe"] })).toEqual(["points"]);
  });

  it("plans the first metric and reads its dataset or the map's", () => {
    expect([0, 1, 5].map(mapMetricPlanned)).toEqual([true, false, false]);
    expect(partNames.period(partNames.map(0), "comparison")).toBe(
      "map:0:comparison",
    );
    expect(mapDataset({}, { dataset: "stores" })).toBe("stores");
    expect(mapDataset({ dataset: "visits" }, { dataset: "stores" })).toBe(
      "visits",
    );
  });
});
