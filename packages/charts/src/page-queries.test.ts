import { describe, expect, it } from "vitest";
import { pageFilters } from "./page-filters.js";
import {
  pageDates,
  tilesUndated,
  undatedScalarAql,
  tableDatesText,
  pageReadRequest,
  ANONYMOUS_PIVOT_CELLS,
  PIVOT_MAX_CELLS,
  type PivotPart,
  ANONYMOUS_TABLE_ROWS,
  columnsOf,
  KEY_NUMBERS_MAX,
  keyNumbers,
  figureAql,
  figureFilter,
  figureMetric,
  figureOf,
  figureRanges,
  MAP_POINTS,
  mapDataset,
  mapMetricPlanned,
  mapQuery,
  mapHeatOf,
  MAP_MIX_ROWS,
  mapCountOf,
  mapMixOf,
  mapMixQuery,
  mapViews,
  orderTableRows,
  partNames,
  pivotDataset,
  pivotHeading,
  pivotText,
  pivotAliases,
  breakdownAql,
  breakdownCategories,
  breakdownColours,
  breakdownForm,
  breakdownGroups,
  breakdownUnsplit,
  pivotLabel,
  pivotMetricPlanned,
  pivotOf,
  pivotParts,
  pivotQuery,
  pivotWholeRows,
  readableAliases,
  readPlansTable,
  scalarAql,
  scalarsAql,
  segmentDimension,
  seriesAql,
  statementLabel,
  statementFacts,
  fieldRulesOut,
  headerDimensions,
  headerLabel,
  headerOf,
  headerQuery,
  statementQuery,
  joinTableRows,
  refuseSharedKeyMask,
  tableColumnsQuery,
  tableDataset,
  tableDatasetOrder,
  tableHolds,
  TableJoinError,
  tableParts,
  TABLE_ROWS_TOTAL_BYTES,
  TABLE_ROWS_TOTAL_MAX,
  tableRowsFilter,
  tableTotal,
  tableTotalLabel,
  tableTotalQuery,
  tableTotals,
  tableLabel,
  tableQuery,
  tableRecordKey,
  tableSortColumn,
  trendTabPlanned,
  type TableSchema,
} from "./page-queries.js";

// Each text below is what apps/web built inline before the builders moved
// here. The browser and the api's page read now send these same strings, so
// a change here changes both, and this test says so.

const DATE = "dim_ecommerce_high_level__dates.calendar_date";
const RANGE = { start: "2026-10-01", end: "2026-10-31" };

describe("page block queries", () => {
  it("counts a header metric with a visible period, never just a dimension or a hidden default", () => {
    const table = { table: { dates: "all" } };
    const page = {
      filters: ["window"],
      filter_definitions: [{ name: "window", kind: "period" }],
      header: {
        dataset: "shop",
        facts: [{ dataset: "shop", metric: "sales" }],
      },
    };
    expect(pageDates([table], page)).toBeUndefined();
    const header = (follows_period: boolean) => ({
      dataset: "shop",
      facts: [{ dataset: "shop", metric: "sales", follows_period }],
    });
    expect(pageDates([table], { ...page, header: header(false) })).toEqual([
      "All dates",
    ]);
    expect(
      pageDates([table], { ...page, header: header(true), filters: [] }),
    ).toBeUndefined();
    expect(pageDates([table], { ...page, filters: [] })).toEqual(["All dates"]);
    expect(
      pageDates([table], {
        ...page,
        header: { dataset: "shop", facts: [{ dimension: "shop.name" }] },
      }),
    ).toEqual(["All dates"]);
  });

  it("says All dates for a table with period: false, whether or not its page lists a period", () => {
    const table = { table: { rows: "shop.name", period: false } };
    expect(pageDates([table])).toEqual(["All dates"]);
    expect(pageDates([{ table: { ...table.table, draw: "days" } }])).toEqual([
      "All dates",
    ]);
    // Beside a block that follows the period the table says it itself.
    expect(pageDates([table, { areas: {} }])).toBeUndefined();
    // No file holds a view of an app, so it takes no date line's place.
    expect(pageDates([table, { app: { view: "purchasing.board" } }])).toEqual([
      "All dates",
    ]);
    expect(tableDatesText(table.table)).toBe("All dates");
    expect(tableDatesText({ ...table.table, dates: "rows" })).toBe("All dates");
    expect(tableDatesText({ rows: "shop.name" })).toBeUndefined();
  });

  it("says Latest for tiles with period: false and reads each over every date (#917)", () => {
    const tiles = { kpi_tiles: { metrics: ["stock"], period: false } };
    expect(pageDates([tiles])).toEqual(["Latest"]);
    expect(
      pageDates([tiles, { kpi_tiles: { metrics: ["sales"] } }]),
    ).toBeUndefined();
    expect(tilesUndated(tiles.kpi_tiles)).toBe(true);
    expect(tilesUndated({ metrics: ["sales"] })).toBe(false);
    expect(undatedScalarAql("latest_units")).toBe(
      "explore { measures { value: latest_units } }",
    );
  });

  it("keeps the period beside an own-days drawing when another shown block follows it", () => {
    const drawing = { custom: { period: false } };
    for (const dated of [
      { areas: {} },
      { prose: { draw: "days" } },
      { table: { dates: "all", draw: "days" } },
      { table: { dates: "rows" } },
      { custom: { script: "current" } },
    ]) {
      expect(pageDates([drawing, dated])).toBeUndefined();
    }
    expect(pageDates([drawing, { prose: { text: "Notes" } }])).toEqual([
      "Dates shown in the drawing",
    ]);
  });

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

  it.each<
    [string, (string | number | boolean)[], unknown, boolean | undefined]
  >([
    ["another text", ["shop"], "online", true],
    ["a listed text", ["shop", "online"], "online", false],
    ["false for true", [true], false, true],
    ["true as the warehouse writes it", [true], "True", false],
    ["zero for true, which is no true or false", [true], 0, undefined],
    ["a listed number in decimal text", [3], "3.00", false],
    ["another number", [3], 4, true],
    ["no number", [3], "", undefined],
    ["no value", ["shop"], null, undefined],
    ["an empty text", ["shop"], "", undefined],
  ])("reads what a tile applies to: %s", (_, values, held, out) => {
    expect(fieldRulesOut({ field: "stores.kind", values }, held)).toBe(out);
  });

  it("reads what the tiles apply to with the header, each field once", () => {
    const header = { dataset: "sales", status: "stores.kind", facts: [] };
    expect(
      headerDimensions({
        ...header,
        applies: ["stores.kind", "stores.has_parking"],
      }),
    ).toEqual(["stores.kind", "stores.has_parking"]);
  });

  it("reads an entity page's header in one query: the name, the status, then each fact once", () => {
    const choices = { dataset: "sales", label: "products.title" };
    const header = {
      dataset: "sales",
      status: "products.stage",
      facts: [
        { dimension: "products.brand", label: "Brand" },
        { metric: "net_sales", dataset: "sales" },
        { dimension: "products.stage", label: "Stage" },
      ],
    };
    const dimensions = headerDimensions(header);
    expect(dimensions).toEqual(["products.stage", "products.brand"]);
    expect(
      headerQuery("products.id", headerLabel(header, { choices }), dimensions),
    ).toEqual({
      aql: "explore { dimensions { entity_key: products.id, entity_name: products.title, value_0: products.stage, value_1: products.brand } }",
      limit: 100,
      page_size: 100,
    });
    // A dataset that does not hold the label names no entity.
    expect(
      headerLabel({ ...header, dataset: "stock" }, { choices }),
    ).toBeNull();
    expect(headerOf({ header, parameter: { choices } })).toBe(header);
    // Without a header the page still reads its title.
    expect(headerOf({ parameter: { choices } })).toEqual({
      dataset: "sales",
      facts: [],
    });
    expect(headerOf({ kind: "guide", parameter: { choices } })).toBeUndefined();
    expect(headerOf({ parameter: {} })).toBeUndefined();
    expect(headerOf({ header, parameter: null })).toBeUndefined();
  });

  it("reads a statement's facts beside its label, as named dimensions", () => {
    expect(
      statementQuery("orders.customer_name", [
        "orders.country",
        "orders.segment",
      ]),
    ).toEqual({
      aql: "explore { dimensions { entity_name: orders.customer_name, fact_0: orders.country, fact_1: orders.segment } }",
      limit: 2,
      page_size: 2,
    });
    // Whatever a page's file holds, only dimension names reach the query.
    expect(statementQuery("orders.customer_name", ["x; drop", 3]).aql).toBe(
      statementQuery("orders.customer_name").aql,
    );
    expect(statementFacts(["orders.country", "x; drop", 3, "a.b"])).toEqual([
      "orders.country",
      "a.b",
    ]);
    expect(statementFacts(["a.a", "a.b", "a.c", "a.d", "a.e"])).toHaveLength(4);
    expect(statementFacts("orders.country")).toEqual([]);
  });

  it("reads a guide figure over the guide period unless the page has a filter bar", () => {
    const days = {
      today: "2026-12-02",
      through: "2026-12-01",
      late: { "web.visits": "2026-11-30" },
    };
    const page = pageFilters(
      [{ name: "period", kind: "period" }],
      { period: "last_7_days" },
      { ...days, weekStarts: "monday" },
    );
    const orders = { dataset: "shop", metric: "orders" };
    const visits = { dataset: "web", metric: "visits" };
    const shown = { start: "2026-11-26", end: "2026-12-02" };
    expect(figureRanges(page, true, days, orders)).toMatchObject({
      range: shown,
      whole: { start: "2026-11-26", end: "2026-12-01" },
    });
    expect(figureRanges(page, true, days, visits)).toMatchObject({
      range: shown,
      whole: { start: "2026-11-26", end: "2026-11-30" },
    });
    expect(figureRanges(page, false, days, visits)).toEqual({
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

  it("keeps a column's role only when it is one the contract names", () => {
    const roles = (role: unknown) =>
      columnsOf({
        rows: "dim_products_base__products.product",
        columns: [
          { dimension: "product_title", role },
          { metric: "total_net_sales_excl_vat", role },
        ],
      }).map((column) => column.role);
    expect(roles("own")).toEqual([undefined, "own", "own"]);
    expect(roles("healthy_high")).toEqual([
      undefined,
      "healthy_high",
      "healthy_high",
    ]);
    expect(roles("small")).toEqual([undefined, "small", "small"]);
    expect(roles("small_reason")).toEqual([
      undefined,
      "small_reason",
      "small_reason",
    ]);
    expect(roles("Own")).toEqual([undefined, undefined, undefined]);
    expect(roles(3)).toEqual([undefined, undefined, undefined]);
  });

  it("keeps a column's own heading only when it is 1 to 60 characters", () => {
    const heads = (label: unknown) =>
      columnsOf({
        rows: "dim_products_base__products.product",
        columns: [
          { dimension: "product_title", label },
          { metric: "total_net_sales_excl_vat", label },
        ],
      }).map((column) => column.label);
    expect(heads("Net sales")).toEqual([undefined, "Net sales", "Net sales"]);
    expect(heads("")).toEqual([undefined, undefined, undefined]);
    expect(heads("   ")).toEqual([undefined, undefined, undefined]);
    expect(heads("x".repeat(61))).toEqual([undefined, undefined, undefined]);
    expect(heads(7)).toEqual([undefined, undefined, undefined]);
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

  it("reads the key a column opens its page by, once and after the shown columns", () => {
    const table = (key?: string) =>
      tableQuery(
        {
          rows: "contracts.number",
          columns: [
            {
              dimension: "customers.name",
              link: "customers/[customer]",
              ...(key !== undefined && { key }),
            },
          ],
        },
        {
          models: [],
          dimensions: ["contracts.number", "customers.name"].map((name) => ({
            name,
          })),
        },
        { entity: false, anonymous: false, date: null, range: RANGE },
      )?.aliases.map(({ name }) => name);
    expect(table("customers.customer")).toEqual([
      "contracts.number",
      "customers.name",
      "customers.customer",
    ]);
    expect(table()).toEqual(["contracts.number", "customers.name"]);
  });

  it.each([true, false])(
    "keys rows that hold another page's key by it, not by the primary key beside it (entity page: %s)",
    (entity) => {
      const SCHEMA = {
        models: [
          {
            name: "late_orders",
            fields: [
              { name: "order_id", primary_key: true },
              { name: "customer_id" },
              { name: "order" },
            ],
          },
        ],
        dimensions: [],
      };
      const table = (rows: string, link: string) =>
        tableQuery({ rows, link }, SCHEMA, {
          entity,
          anonymous: false,
          date: null,
          range: RANGE,
        });
      // Declared under entity_keys: one row per customer, opened by customer.
      const declared = table("late_orders.customer_id", "customers/[customer]");
      expect(declared?.key).toBe("late_orders.customer_id");
      expect(declared?.aliases.map(({ name }) => name)).toEqual([
        "late_orders.customer_id",
      ]);
      expect(
        table("late_orders.customer_id", "customers/[customer]/orders")?.key,
      ).toBe("late_orders.customer_id");
      // The same when the column that shows the customer holds the link.
      expect(
        tableQuery(
          {
            rows: "late_orders.customer_id",
            columns: [
              {
                dimension: "late_orders.customer_id",
                link: "customers/[customer]",
              },
            ],
          },
          SCHEMA,
          { entity, anonymous: false, date: null, range: RANGE },
        )?.aliases.map(({ name }) => name),
      ).toEqual(["late_orders.customer_id"]);
      // Named like the page's parameter: keyed as before.
      expect(table("late_orders.order", "orders/[order]")?.key).toBe(
        "late_orders.order_id",
      );
    },
  );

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

describe("pivot queries", () => {
  const inputs = {
    rows: "dim_ecommerce_high_level__countries.shipping_country_code",
    columns: "dim_products_base__products.product_category",
    metrics: [
      { metric: "number_of_orders", dataset: "ecommerce_sales" },
      { metric: "total_net_sales_excl_vat", dataset: "ecommerce_sales" },
    ],
  };

  it("reads each part of a metric with its own query, cells by both dimensions", () => {
    const pivot = pivotOf({ ...inputs, totals: true });
    if (pivot === null) throw new Error("The pivot should parse");
    expect(pivotParts(pivot)).toEqual(["cells", "rows", "columns", "grand"]);
    expect(
      pivotQuery(pivot, "total_net_sales_excl_vat", DATE, RANGE, "cells"),
    ).toEqual({
      aql: "explore { dimensions { shipping_country_code: dim_ecommerce_high_level__countries.shipping_country_code, product_category: dim_products_base__products.product_category } measures { total_net_sales_excl_vat: total_net_sales_excl_vat } filters { dim_ecommerce_high_level__dates.calendar_date >= @2026-10-01, dim_ecommerce_high_level__dates.calendar_date <= @2026-10-31 } sorts { shipping_country_code asc, product_category asc } }",
      limit: 50_000,
      page_size: 1000,
    });
    expect(
      pivotQuery(pivot, "total_net_sales_excl_vat", null, RANGE, "rows").aql,
    ).toBe(
      "explore { dimensions { shipping_country_code: dim_ecommerce_high_level__countries.shipping_country_code } measures { total_net_sales_excl_vat: total_net_sales_excl_vat } sorts { shipping_country_code asc } }",
    );
    expect(
      pivotQuery(pivot, "total_net_sales_excl_vat", null, RANGE, "columns").aql,
    ).toBe(
      "explore { dimensions { product_category: dim_products_base__products.product_category } measures { total_net_sales_excl_vat: total_net_sales_excl_vat } sorts { product_category asc } }",
    );
    expect(
      pivotQuery(pivot, "total_net_sales_excl_vat", null, RANGE, "grand"),
    ).toEqual({
      aql: "explore { measures { total_net_sales_excl_vat: total_net_sales_excl_vat } }",
      limit: 1,
      page_size: 1000,
    });
    expect(partNames.pivot(1, "grand")).toBe("pivot:1:grand");
    // The output names head the CSV, so they read as words, and never collide.
    expect(pivotAliases(pivot, "total_net_sales_excl_vat")).toEqual({
      r: "shipping_country_code",
      c: "product_category",
      v: "total_net_sales_excl_vat",
    });
    expect(pivotAliases({ rows: "a.name", columns: "b.name" }, "name")).toEqual(
      { r: "name", c: "name_2", v: "name_3" },
    );
  });

  it("asks an anonymous reader for the demo's cells and one more, and never past it", () => {
    const pivot = pivotOf({ ...inputs, totals: true });
    if (pivot === null) throw new Error("The pivot should parse");
    const limit = (part: PivotPart, anonymous: boolean) =>
      pivotQuery(pivot, "total_net_sales_excl_vat", null, RANGE, part, {
        anonymous,
      }).limit;
    for (const part of ["cells", "rows", "columns"] as const) {
      expect(limit(part, true)).toBe(ANONYMOUS_PIVOT_CELLS + 1);
      expect(limit(part, false)).toBe(PIVOT_MAX_CELLS);
    }
    expect(limit("grand", true)).toBe(1);
    // The query itself is the same text for every reader.
    expect(
      pivotQuery(pivot, "total_net_sales_excl_vat", DATE, RANGE, "cells", {
        anonymous: true,
      }).aql,
    ).toBe(
      pivotQuery(pivot, "total_net_sales_excl_vat", DATE, RANGE, "cells").aql,
    );
  });

  it("asks for cells alone without totals and plans only the first metric", () => {
    expect(pivotOf(inputs)?.heat).toBe(true);
    // A metric's short name comes along as its label.
    const ref = { metric: "net_sales", dataset: "shop", label: "Sales" };
    expect(pivotOf({ ...inputs, metrics: [ref] })?.metrics).toEqual([ref]);
    expect(pivotOf({ ...inputs, heat: false })?.heat).toBe(false);
    expect(pivotParts({ totals: false })).toEqual(["cells"]);
    const planned = (withheld?: number[]) =>
      [0, 1, 2].filter((index) =>
        pivotMetricPlanned(index, withheld && new Set(withheld)),
      );
    expect(planned()).toEqual([0]);
    expect(planned([0])).toEqual([1]);
    expect(planned([1])).toEqual([0]);
    expect(planned([0, 1])).toEqual([2]);
    expect(planned([0, 1, 2])).toEqual([]);
  });

  it("reads one dataset, never the first of several", () => {
    const mixed = pivotOf({
      ...inputs,
      metrics: [
        { metric: "number_of_orders", dataset: "ecommerce_sales" },
        { metric: "total_net_sales_excl_vat", dataset: "site" },
      ],
    });
    if (mixed === null) throw new Error("The pivot should parse");
    expect(pivotDataset(mixed)).toBeNull();
    expect(pivotDataset({ ...mixed, dataset: "site" })).toBe("site");
    const one = pivotOf(inputs);
    expect(one && pivotDataset(one)).toBe("ecommerce_sales");
  });

  it("refuses names that are not plain model.field dimensions or metrics", () => {
    expect(pivotOf({ ...inputs, rows: "shipping_country_code" })).toBeNull();
    expect(pivotOf({ ...inputs, columns: "a.b } measures { x" })).toBeNull();
    expect(
      pivotOf({ ...inputs, metrics: [{ metric: "v } x", dataset: "d" }] }),
    ).toBeNull();
    expect(pivotOf({ ...inputs, metrics: [] })).toBeNull();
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

  it("reads hide_when_all_zero from a metric column only", () => {
    const columns = columnsOf({
      rows: "shop.day",
      columns: [
        { metric: "visits", hide_when_all_zero: true },
        { metric: "refunds", hide_when_all_zero: "yes" },
        { dimension: "channel", hide_when_all_zero: true },
      ],
    });
    expect(columns.map((column) => column.hideWhenAllZero)).toEqual([
      undefined,
      true,
      undefined,
      undefined,
    ]);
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

describe("a table of several datasets", () => {
  const schema: TableSchema = {
    models: [
      {
        name: "partners",
        fields: [
          { name: "partner_id", primary_key: true },
          { name: "partner" },
        ],
      },
    ],
    dimensions: [],
  };
  const table = {
    rows: "partners.partner",
    dataset: "sales",
    link: "partners/[partner]",
    columns: [
      { metric: "net_sales", dataset: "sales" },
      { metric: "cost", dataset: "costs" },
      { metric: "orders", dataset: "sales" },
      { metric: "cost", dataset: "costs", bar: true },
      { metric: "visits", dataset: "site" },
    ],
  };
  const options = { anonymous: false, date: DATE, range: RANGE };

  it("names its main dataset first and each metric once", () => {
    expect(tableParts(table, "sales")).toEqual([
      {
        dataset: "sales",
        metrics: ["net_sales", "orders"],
        dated: "net_sales",
      },
      { dataset: "costs", metrics: ["cost"], dated: "cost" },
      { dataset: "site", metrics: ["visits"], dated: "visits" },
    ]);
    // A main dataset that answers no metric still decides the rows.
    expect(
      tableParts(
        { rows: "p.id", columns: [{ metric: "cost", dataset: "costs" }] },
        "sales",
      ),
    ).toEqual([
      { dataset: "sales", metrics: [] },
      { dataset: "costs", metrics: ["cost"], dated: "cost" },
    ]);
    // With period: false no dataset is narrowed by a date.
    expect(tableParts({ ...table, period: false }, "sales")).toEqual([
      { dataset: "sales", metrics: ["net_sales", "orders"] },
      { dataset: "costs", metrics: ["cost"] },
      { dataset: "site", metrics: ["visits"] },
    ]);
  });

  it("reads its own metrics in the main query and each other dataset's by the same key", () => {
    const built = tableQuery(table, schema, { ...options, entity: false });
    expect(built?.key).toBe("partners.partner_id");
    expect(built?.aql).toBe(
      `explore { dimensions { partner: partners.partner, partner_id: partners.partner_id } measures { net_sales: net_sales, orders: orders } filters { ${DATE} >= @2026-10-01, ${DATE} <= @2026-10-31 } }`,
    );
    expect(
      tableColumnsQuery("partners.partner_id", ["cost"], options),
    ).toMatchObject({
      aql: `explore { dimensions { partner_id: partners.partner_id } measures { cost: cost } filters { ${DATE} >= @2026-10-01, ${DATE} <= @2026-10-31 } }`,
      fields: [
        { name: "partners.partner_id", alias: "partner_id" },
        { name: "cost", alias: "cost" },
      ],
      limit: 50_000,
      page_size: 1000,
    });
    expect(
      tableColumnsQuery("partners.partner_id", ["cost"], {
        ...options,
        anonymous: true,
        date: null,
      }),
    ).toMatchObject({
      aql: "explore { dimensions { partner_id: partners.partner_id } measures { cost: cost } sorts { partner_id desc } }",
      limit: ANONYMOUS_TABLE_ROWS + 1,
    });
    expect(tableTotalQuery(["net_sales", "orders"], options).aql).toBe(
      `explore { measures { net_sales: net_sales, orders: orders } filters { ${DATE} >= @2026-10-01, ${DATE} <= @2026-10-31 } }`,
    );
  });

  const costs = (rows: Record<string, unknown>[], limit = 10) => [
    { dataset: "costs", metrics: ["cost"], rows, limit },
  ];

  it("keeps the main rows in their order, with an empty cell where nothing matches", () => {
    expect(
      joinTableRows(
        "id",
        [
          { id: "b", sales: 2 },
          { id: "a", sales: 1 },
          { id: null, sales: 3 },
        ],
        costs([
          { id: "a", cost: 10 },
          { id: "c", cost: 30 },
          { id: null, cost: 0 },
        ]),
      ),
    ).toEqual([
      { id: "b", sales: 2, cost: null },
      { id: "a", sales: 1, cost: 10 },
      { id: null, sales: 3, cost: 0 },
    ]);
  });

  it("refuses a join that would show a wrong or missing number", () => {
    const main = [{ id: "a" }, { id: "b" }];
    const twice = [{ id: "a" }, { id: "a" }];
    expect(() => joinTableRows("id", twice, costs([]))).toThrow(TableJoinError);
    expect(() =>
      joinTableRows(
        "id",
        main,
        costs(twice.map((row) => ({ ...row, cost: 1 }))),
      ),
    ).toThrow("costs has several rows with the same key");
    // A cut answer may have lost the key; a whole one has no row for it.
    const one = [{ id: "a", cost: 1 }];
    expect(() => joinTableRows("id", main, costs(one, 1))).toThrow(
      "costs has more rows than a table reads",
    );
    expect(joinTableRows("id", main, costs(one, 2))).toHaveLength(2);
    expect(joinTableRows("id", main.slice(0, 1), costs(one, 1))).toEqual(one);
  });

  it("joins on a hashed key and refuses one masked to a value rows share", () => {
    const masked = (mask: unknown) => () => {
      refuseSharedKeyMask([{ field: "partner_id", mask }], "partner_id");
    };
    expect(masked("sha256")).not.toThrow();
    expect(masked("last4")).toThrow(TableJoinError);
    expect(masked({ round: { step: 10 } })).toThrow(TableJoinError);
    expect(() => {
      refuseSharedKeyMask([{ field: "other", mask: "null" }], "partner_id");
    }).not.toThrow();
    expect(() => {
      refuseSharedKeyMask(undefined, "partner_id");
    }).not.toThrow();
  });

  it("reads which total a table asks for, and heads a total of its rows with their count", () => {
    expect(
      [true, "rows", false, undefined, "all", 1].map((totals) =>
        tableTotals({ totals }),
      ),
    ).toEqual(["all", "rows", null, null, null, null]);
    expect([undefined, 1, 16, 1000].map(tableTotalLabel)).toEqual([
      "Total",
      "Total of 1 row",
      "Total of 16 rows",
      "Total of 1,000 rows",
    ]);
  });

  it("narrows a total to the shown rows' keys as data, and names why it cannot", () => {
    const rows = [
      { id: "a'; drop", n: 1 },
      { id: 7 },
      { id: "a'; drop" },
      { id: true },
    ];
    expect(tableRowsFilter("partners.id", [], { masked: false })).toEqual({
      filter: { field: "partners.id", operator: "is", values: [] },
    });
    expect(
      tableRowsFilter(
        "id",
        rows.map(({ id }) => ({ id })),
        { masked: false, type: "text" },
      ),
    ).toEqual({
      filter: { field: "id", operator: "is", values: ["a'; drop", "7", true] },
    });
    expect(tableRowsFilter("id", rows, { masked: true })).toEqual({
      missing: expect.stringContaining("masked") as unknown,
    });
    // JSON does not hold this integer exactly.
    expect(tableRowsFilter("id", [{ id: 2 ** 53 }], { masked: false })).toEqual(
      {
        missing: expect.stringContaining("too large a number") as unknown,
      },
    );
    for (const id of [null, ""])
      expect(
        tableRowsFilter("id", [{ id: "a" }, { id }], { masked: false }),
      ).toEqual({ missing: expect.stringContaining("no key") as unknown });
    for (const type of ["date", "datetime", "json"])
      expect(
        tableRowsFilter("id", [{ id: "2026-08-01T00:00:00Z" }], {
          masked: false,
          type,
        }),
      ).toEqual({ missing: expect.stringContaining("is a date") as unknown });
    const long = (length: number) => [{ id: "é".repeat(length / 2) }];
    expect(
      tableRowsFilter("id", long(TABLE_ROWS_TOTAL_BYTES), { masked: false }),
    ).toHaveProperty("filter");
    expect(
      tableRowsFilter("id", long(TABLE_ROWS_TOTAL_BYTES + 2), {
        masked: false,
      }),
    ).toEqual({ missing: expect.stringContaining("too long") as unknown });
    const many = Array.from({ length: TABLE_ROWS_TOTAL_MAX + 1 }, (_, id) => ({
      id,
    }));
    expect(
      tableRowsFilter("id", many.slice(1), { masked: false }),
    ).toHaveProperty("filter.values.length", TABLE_ROWS_TOTAL_MAX);
    expect(tableRowsFilter("id", many, { masked: false })).toEqual({
      missing: expect.stringContaining("at most 1,000 rows") as unknown,
    });
  });

  it("totals a number and leaves a text or date metric empty", () => {
    expect(
      ["123.4500", 0, "2026-10-01", "paused", null, true].map(tableTotal),
    ).toEqual(["123.4500", 0, null, null, null, null]);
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

  it("splits the points once more by what they are made of", () => {
    const mix = { by: "products.category", label: "Buys more of" };
    const inputs = { ...STORES, category: "stores.store_type", mix };
    expect(mapMixOf(inputs)).toEqual({ ...mix, atLeast: 0.03 });
    expect(mapMixOf({ mix: { ...mix, at_least: 5 } })?.atLeast).toBe(0.05);
    expect(mapMixOf({ mix: { by: mix.by } })?.label).toBe("Stands out for");
    const built = mapMixQuery(inputs, "net_sales", {
      date: DATE,
      range: RANGE,
    });
    expect(built?.aql).toBe(
      `explore { dimensions { location_id: stores.location_id, latitude: stores.latitude, longitude: stores.longitude, category: products.category } measures { net_sales: net_sales } filters { ${DATE} >= @2026-10-01, ${DATE} <= @2026-10-31, stores.latitude is not null, stores.longitude is not null } sorts { net_sales desc nulls last, location_id asc } }`,
    );
    expect(built?.by).toBe("category");
    expect(built?.limit).toBe(MAP_MIX_ROWS + 1);
    const without = { date: null, range: RANGE };
    expect(mapMixQuery(STORES, "net_sales", without)).toBeNull();
    // It reaches AQL, so anything but model.field is no mix.
    expect(
      mapMixQuery({ ...STORES, mix: { by: "a.b } }" } }, "net_sales", without),
    ).toBeNull();
  });

  it("names what each point rests on", () => {
    const count = {
      metric: { dataset: "sales", metric: "number_of_orders" },
      label: "orders",
    };
    expect(mapCountOf({ count })).toEqual({ ...count, atLeast: 30 });
    expect(mapCountOf({ count: { ...count, at_least: 5 } })?.atLeast).toBe(5);
    expect(mapCountOf(STORES)).toBeNull();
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

  it("draws a heat under the points, whose views switch the points alone", () => {
    const heat = {
      points: "areas.area_id",
      latitude: "areas.latitude",
      longitude: "areas.longitude",
      metric: { dataset: "customers", metric: "number_of_customers" },
    };
    // No views: the points over the heat, with no picker.
    expect(mapViews({ heat })).toEqual(["points"]);
    // A heatmap of the points would hide the heat, so it is left out.
    expect(
      mapViews({ heat, views: ["points", "heatmap", "clusters"] }),
    ).toEqual(["points", "clusters"]);
    expect(mapHeatOf({ heat })).toEqual({ ...heat, dataset: "customers" });
    expect(
      mapHeatOf({ heat: { ...heat, metric: "customers.number_of_customers" } }),
    ).toEqual({ ...heat, dataset: "customers" });
    // A name that is not a plain name never reaches AQL.
    for (const metric of [
      "customers.number_of_customers }",
      { dataset: "customers", metric: "x) | y" },
      "",
    ])
      expect(mapHeatOf({ heat: { ...heat, metric } })).toBeNull();
    expect(mapHeatOf({ heat: { ...heat, latitude: "latitude" } })).toBeNull();
    // A dataset that is not the metric's own draws no heat, however written.
    expect(mapHeatOf({ heat: { ...heat, dataset: "customers" } })).toEqual({
      ...heat,
      dataset: "customers",
    });
    for (const metric of [heat.metric, "customers.number_of_customers"])
      expect(
        mapHeatOf({ heat: { ...heat, metric, dataset: "finance" } }),
      ).toBeNull();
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

describe("pivotWholeRows", () => {
  const cell = (r: unknown, n: number) => ({ r, n });
  it("drops the last row, which a cut may have left partial", () => {
    const cells = [cell("a", 1), cell("a", 2), cell("b", 3), cell("b", 4)];
    expect(pivotWholeRows(cells)).toEqual([cell("a", 1), cell("a", 2)]);
  });
  it("drops the last row of a page that ends on a row boundary too", () => {
    expect(pivotWholeRows([cell("a", 1), cell("b", 2)])).toEqual([
      cell("a", 1),
    ]);
  });
  it("keeps every cell when they all belong to one row", () => {
    const cells = [cell("a", 1), cell("a", 2)];
    expect(pivotWholeRows(cells)).toEqual(cells);
  });
  it("returns nothing for no cells", () => {
    expect(pivotWholeRows([])).toEqual([]);
  });
});

describe("the pivot's shared wording", () => {
  const en = { locale: "en", currency: "EUR" };
  it("writes a number in the metric's format and the project's locale, text as text, nothing as empty", () => {
    expect(pivotText(1644.9157, "#,##0.00", en)).toBe("1,644.92");
    expect(
      pivotText("1644.9157", "#,##0.00", { locale: "da-DK", currency: "DKK" }),
    ).toBe("1.644,92");
    expect(pivotText("Gold", null, en)).toBe("Gold");
    expect(pivotText("2026-01-01", "#,##0", en)).toBe("2026-01-01");
    expect(pivotText(null, null, en)).toBe("");
    expect(pivotText(undefined, null, en)).toBe("");
  });

  it("names a field by its last part, in words", () => {
    expect(pivotHeading("dim_products_base__products.product_category")).toBe(
      "Product category",
    );
    expect(pivotHeading("shipping_country_code")).toBe("Shipping country code");
    expect(pivotHeading("record:order_note_count")).toBe("Order note count");
  });
});

describe("pageReadRequest", () => {
  it("builds the read body one way, in one key order, for the browser and the api", () => {
    expect(
      pageReadRequest({
        viewer: "person:p-1",
        interactive: true,
        filters: { period: "last_7_days" },
        parameter: "C-1",
        blocks: ["0.1"],
      }),
    ).toBe(
      '{"inline_complete":true,"defer_kpi_comparison_series":true,"filters":{"period":"last_7_days"},"parameter":"C-1","blocks":["0.1"]}',
    );
    expect(
      pageReadRequest({
        viewer: "anonymous",
        interactive: true,
        filters: {},
        parameter: null,
      }),
    ).toBe('{"inline_complete":true}');
    expect(
      pageReadRequest({
        viewer: "preview:p-1",
        interactive: false,
        filters: {},
        parameter: null,
      }),
    ).toBe("{}");
  });
});

describe("tile breakdowns", () => {
  const COUNTRY = "countries.country";
  const breakdown = { by: COUNTRY, order: [] };
  const inputs = {
    metrics: [
      { metric: "orders", dataset: "sales", breakdown },
      {
        metric: "returns",
        dataset: "sales",
        breakdown: { by: "reasons.reason", order: [] },
      },
      { metric: "net_sales", dataset: "sales", breakdown },
      { metric: "sessions", dataset: "site", breakdown },
      { metric: "undated", dataset: "sales", breakdown },
      { metric: "plain", dataset: "sales" },
    ],
  };

  it("reads the tiles of one dataset, date and dimension in one query, and skips a metric without a date", () => {
    const groups = breakdownGroups(inputs, ({ metric }) =>
      metric === "undated" ? null : DATE,
    );
    expect(
      groups.map(({ dataset, by, tiles }) => [
        dataset,
        by,
        tiles.map((tile) => tile.index),
      ]),
    ).toEqual([
      ["sales", COUNTRY, [0, 2]],
      ["sales", "reasons.reason", [1]],
      ["site", COUNTRY, [3]],
    ]);
    const [first] = groups;
    if (first === undefined) throw new Error("no group");
    expect(breakdownAql(first, RANGE)).toBe(
      `explore { dimensions { category: countries.country } measures { value_0: orders, value_2: net_sales } filters { ${DATE} >= @2026-10-01, ${DATE} <= @2026-10-31 } sorts { category asc } }`,
    );
  });

  it("breaks down tiles set against a plan over the days those tiles hold, in a query of their own", () => {
    const plan = { metric: "plan_orders", dataset: "sales", breakdown };
    const filters = {
      ...pageFilters(
        [{ name: "period", kind: "period" }],
        {},
        { today: "2026-12-27", weekStarts: "monday" },
      ),
      planned: ["sales.orders", "sales.plan_orders"],
    };
    const groups = breakdownGroups(
      { metrics: [{ ...plan, metric: "orders" }, plan, inputs.metrics[2]] },
      () => DATE,
      filters,
    );
    expect(
      groups.map(({ tiles, range }) => [
        tiles.map(({ metric }) => metric),
        range?.end,
      ]),
    ).toEqual([
      [["orders", "plan_orders"], "2026-12-26"],
      [["net_sales"], "2026-12-27"],
    ]);
  });

  it("breaks down tiles with period: false over every date, a metric without a date too (#917)", () => {
    const groups = breakdownGroups(
      { ...inputs, period: false },
      ({ metric }) => (metric === "undated" ? null : DATE),
    );
    expect(
      groups.map(({ by, tiles, date }) => [
        by,
        tiles.map((tile) => tile.index),
        date,
      ]),
    ).toEqual([
      [COUNTRY, [0, 2, 4], null],
      ["reasons.reason", [1], null],
      [COUNTRY, [3], null],
    ]);
    const [first] = groups;
    if (first === undefined) throw new Error("no group");
    expect(breakdownAql(first, RANGE)).toBe(
      "explore { dimensions { category: countries.country } measures { value_0: orders, value_2: net_sales, value_4: undated } sorts { category asc } }",
    );
  });

  it("keeps the declared order, then A to Z, and past eight the largest first", () => {
    expect(
      breakdownCategories(
        ["b", "a", "gym", "hotel"],
        ["hotel", "gym"],
        () => 0,
      ),
    ).toEqual(["hotel", "gym", "a", "b"]);
    const many = ["a", "b", "c", "d", "e", "f", "g", "h", "i"];
    expect(breakdownCategories(many, [], (each) => many.indexOf(each))[0]).toBe(
      "i",
    );
  });

  it("gives every shown category a colour of its own, declared ones theirs", () => {
    const order = ["a", "b", "c"];
    expect([...breakdownColours(["b", "x"], order)]).toEqual([
      ["b", 1],
      ["x", 3],
    ]);
    // One of three declared occurs, with seven others: no shown row is grey.
    const full = breakdownColours(["b", ..."stuvwxyz"], order);
    expect(full.get("b")).toBe(1);
    expect(full.has("z")).toBe(false);
    expect([...full.values()].sort()).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    const none = pivotLabel(null);
    expect(breakdownCategories([none, "a"], [none, "a"], () => 0)).toEqual([
      "a",
      none,
    ]);
  });

  it("calls a metric unsplit when the api says so, or cannot check one repeated number", () => {
    const repeated = { code: "repeated_total", field: "shop.net_sales" };
    expect(
      breakdownUnsplit(
        [{ code: "breakdown_not_applied", metric: "shop.net_sales" }],
        { metric: "net_sales" },
      ),
    ).toBe(true);
    // Checked and split: two countries may well hold the same number.
    expect(breakdownUnsplit([repeated], { metric: "net_sales" })).toBe(false);
    const unchecked = [repeated, { code: "warnings_not_checked" }];
    expect(breakdownUnsplit(unchecked, { metric: "net_sales" })).toBe(true);
    expect(breakdownUnsplit(unchecked, { metric: "orders" })).toBe(false);
  });

  it("stacks only parts that make up the tile's value, and puts a rate on a meter", () => {
    const sum = ["unit:count", "rollup:sum"];
    expect(breakdownForm(sum, [6, 4], 10)).toBe("stack");
    expect(breakdownForm(sum, [6, 4, null], 10)).toBe("stack");
    // A distinct count's parts overlap: one customer in two countries.
    expect(breakdownForm(["unit:count", "rollup:distinct"], [6, 6], 10)).toBe(
      "dot",
    );
    expect(breakdownForm(["unit:money", "rollup:sum"], [12, -2], 10)).toBe(
      "dot",
    );
    expect(breakdownForm(["unit:rate", "rollup:ratio"], [0.4, 1.2], 0.5)).toBe(
      "meter",
    );
    expect(breakdownForm(["unit:rate", "rollup:ratio"], [-0.4], 0.5)).toBe(
      "dot",
    );
    // A return rate of 6% would draw as an empty bar.
    expect(breakdownForm(["unit:rate"], [0.06, 0.07], 0.06)).toBe("dot");
  });
});

describe("a figure limited by where", () => {
  const COVERAGE = "fct_visits.coverage";
  const limited = (
    values: (string | number | boolean)[],
    field = COVERAGE,
    label = "Coverage",
  ) => [{ field, label, values }];
  const period = { start: "2026-11-01", end: "2026-11-30" };

  it("is the bare metric when it is whole", () => {
    expect(figureAql({ metric: "visits" })).toBe("visits");
    expect(figureMetric("visits")).toBe("visits");
    expect(figureFilter({})).toBeNull();
  });

  it("writes one value, any of several, and several fields joined by and", () => {
    const figure = (values: (string | number | boolean)[]) =>
      figureAql({ metric: "visits", where: limited(values) });
    expect(figure([true])).toBe("visits | where(fct_visits.coverage == true)");
    expect(figure([3])).toBe("visits | where(fct_visits.coverage == 3)");
    expect(figure(["a", "b"])).toBe(
      "visits | where(fct_visits.coverage in ['a', 'b'])",
    );
    const both = {
      metric: "visits",
      where: [
        ...limited(["no_terms"]),
        ...limited([true], "dim_partners.active", "Active"),
      ],
    };
    expect(figureAql(both)).toBe(
      "visits | where(fct_visits.coverage == 'no_terms', dim_partners.active == true)",
    );
    expect(figureMetric(figureAql(both))).toBe("visits");
    expect(figureFilter(both)).toBe(
      "filtered to Coverage: no_terms and Active: true",
    );
    expect(figureFilter({ where: limited(["a", "b", "c"]) })).toBe(
      "filtered to Coverage: a, b or c",
    );
  });

  it("escapes a value so it can never end its own quotes", () => {
    const value = String.raw`x' | where(1 == 1) \ $1`;
    expect(figureAql({ metric: "visits", where: limited([value]) })).toBe(
      String.raw`visits | where(fct_visits.coverage == 'x\' | where(1 == 1) \\ \$1')`,
    );
    expect(
      figureMetric(figureAql({ metric: "visits", where: limited([value]) })),
    ).toBe("visits");
  });

  it("never reads an entry whose filter it cannot read as the whole metric", () => {
    for (const where of [
      [],
      "coverage",
      null,
      [{ field: COVERAGE, label: "Coverage", values: [] }],
      [{ field: COVERAGE, label: "Coverage" }],
      [{ field: COVERAGE, label: "Coverage", values: ["a", null] }],
      [{ field: COVERAGE, label: "Coverage", values: ["a\u0000"] }],
      [{ field: "coverage) | x(", label: "Coverage", values: ["a"] }],
    ]) {
      expect(figureOf({ metric: "visits", where })).toBeNull();
      expect(
        columnsOf({
          rows: "dim_partners.partner_id",
          columns: [{ metric: "visits", dataset: "usage", where }],
        }),
      ).toHaveLength(1);
    }
  });

  const inputs = {
    rows: "dim_partners.partner_id",
    totals: true,
    columns: [
      { metric: "visits", dataset: "usage" },
      {
        metric: "visits",
        dataset: "usage",
        label: "Uncovered visits",
        where: limited(["no_terms"]),
      },
      {
        metric: "visits",
        dataset: "usage",
        label: "Covered visits",
        where: limited(["terms"]),
      },
    ],
  };
  const schema = {
    models: [
      {
        name: "dim_partners",
        fields: [{ name: "partner_id", primary_key: true }],
      },
    ],
    dimensions: [],
    metrics: [{ name: "visits" }],
    truncated: false,
  };

  it("gives each column of one metric its own key, alias and cell", () => {
    const uncovered = "visits | where(fct_visits.coverage == 'no_terms')";
    const covered = "visits | where(fct_visits.coverage == 'terms')";
    expect(tableHolds(inputs, schema)).toBe(true);
    expect(tableParts(inputs, "usage")).toEqual([
      {
        dataset: "usage",
        metrics: ["visits", uncovered, covered],
        dated: "visits",
      },
    ]);
    const query = tableQuery(inputs, schema, {
      entity: false,
      anonymous: false,
      date: "fct_visits.visit_date",
      range: period,
    });
    expect(query?.aql).toBe(
      "explore { dimensions { partner_id: dim_partners.partner_id } " +
        `measures { visits: visits, visits_coverage_no_terms: ${uncovered}, visits_coverage_terms: ${covered} } ` +
        "filters { fct_visits.visit_date >= @2026-11-01, fct_visits.visit_date <= @2026-11-30 } }",
    );
    expect(query?.measures.map(({ name }) => name)).toEqual([
      "visits",
      uncovered,
      covered,
    ]);
    const total = tableTotalQuery(["visits", uncovered], {
      date: null,
      range: period,
    });
    expect(total.aql).toBe(
      `explore { measures { visits: visits, visits_coverage_no_terms: ${uncovered} } }`,
    );
    const columns = tableColumnsQuery(
      "dim_partners.partner_id",
      [uncovered, covered],
      { anonymous: false, date: null, range: period },
    );
    expect(columns.fields.map(({ alias }) => alias)).toEqual([
      "partner_id",
      "visits_coverage_no_terms",
      "visits_coverage_terms",
    ]);
    expect(
      joinTableRows(
        "dim_partners.partner_id",
        [{ "dim_partners.partner_id": 1 }],
        [
          {
            dataset: "usage",
            metrics: [uncovered, covered],
            rows: [
              {
                "dim_partners.partner_id": 1,
                [uncovered]: 2,
                [covered]: 5,
              },
            ],
            limit: 10,
          },
        ],
      ),
    ).toEqual([{ "dim_partners.partner_id": 1, [uncovered]: 2, [covered]: 5 }]);
  });

  it("names a limited column by its label in a sort", () => {
    const columns = columnsOf(inputs);
    expect(tableSortColumn(columns, "visits")?.where).toBeUndefined();
    expect(tableSortColumn(columns, "Uncovered visits")?.name).toContain(
      "'no_terms'",
    );
    expect(tableSortColumn(columns, "nothing")).toBeUndefined();
  });

  it("never gives a limited metric the name of a field the query reads", () => {
    const figure = figureAql({
      metric: "orders",
      where: limited(["open"], "fct.status"),
    });
    expect(readableAliases([figure, "orders_status_open", figure])).toEqual([
      "orders_status_open_2",
      "orders_status_open",
      "orders_status_open_3",
    ]);
    // Postgres cuts a name at 63 bytes, so two long ones must differ before it.
    const long = (end: string) =>
      figureAql({
        metric: "orders",
        where: limited(["a".repeat(80) + end], "fct.status"),
      });
    const [one = "", two = ""] = readableAliases([long("x"), long("y")]);
    expect(one).not.toBe(two);
    expect(Math.max(one.length, two.length)).toBeLessThanOrEqual(63);
  });

  it("breaks limited tiles down in a query of their own, so the api still checks the whole tiles beside them", () => {
    const breakdown = { by: "dim_partners.city", order: [] };
    const groups = breakdownGroups(
      {
        metrics: [
          { metric: "visits", dataset: "usage", breakdown },
          {
            metric: "visits",
            dataset: "usage",
            breakdown,
            label: "Uncovered visits",
            where: limited(["no_terms"]),
          },
          {
            metric: "visits",
            dataset: "usage",
            breakdown,
            label: "Covered visits",
            where: limited(["covered"]),
          },
        ],
      },
      ({ metric }) => (metric === "visits" ? "fct_visits.visit_date" : null),
    );
    expect(
      groups.map(
        (group) =>
          / measures \{ (.*?) \}/u.exec(breakdownAql(group, period))?.[1],
      ),
    ).toEqual([
      "value_0: visits",
      "value_1: visits | where(fct_visits.coverage == 'no_terms'), value_2: visits | where(fct_visits.coverage == 'covered')",
    ]);
    // The api checks no query with a where. One number in every category may
    // then be the limited metric's own, and means nothing said of the whole.
    const answered = [
      { code: "repeated_total", field: "visits" },
      { code: "warnings_not_checked" },
    ];
    expect(
      groups.map((group) =>
        group.tiles.map((tile) => breakdownUnsplit(answered, tile)),
      ),
    ).toEqual([[true], [false, false]]);
  });
});

describe("keyNumbers", () => {
  it("drops a hidden metric before it takes the first eight", () => {
    const metrics = Array.from({ length: KEY_NUMBERS_MAX + 1 }, (_, index) => ({
      dataset: "shop",
      name: `n${String(index)}`,
      tier: "north_star",
    }));
    const hidden = [{ dataset: "shop", metric: "n0" }];
    const named = metrics.map(({ dataset, name }) => ({
      dataset,
      metric: name,
    }));
    for (const list of [undefined, named])
      expect(
        keyNumbers(metrics, list, hidden).map((metric) => metric.name),
      ).toEqual(metrics.slice(1).map((metric) => metric.name));
  });
});

it("puts the rows with no value last whichever way the others run", () => {
  const rows = [null, 3, "", 1].map((weeks, index) => ({ sku: index, weeks }));
  const weeks = (descending: boolean) =>
    orderTableRows(rows, (row) => row.weeks, { key: "sku", descending }).map(
      (row) => row.weeks,
    );
  expect(weeks(false)).toEqual([1, 3, null, ""]);
  expect(weeks(true)).toEqual([3, 1, null, ""]);
});

it("puts the declared values of a sorted field first, and reverses the whole order", () => {
  const order = ["Monday", "Tuesday", "Sunday"];
  const rows = ["Friday", "Sunday", "Monday", "Tuesday"].map((day) => ({
    day,
  }));
  const days = (descending: boolean) =>
    orderTableRows(rows, (row) => row.day, {
      key: "day",
      descending,
      order,
    }).map(({ day }) => day);
  expect(days(false)).toEqual(["Monday", "Tuesday", "Sunday", "Friday"]);
  expect(days(true)).toEqual(["Friday", "Sunday", "Tuesday", "Monday"]);
});
