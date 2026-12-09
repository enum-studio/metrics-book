import { describe, expect, it } from "vitest";
import {
  ANONYMOUS_TABLE_ROWS,
  partNames,
  scalarAql,
  seriesAql,
  scenarioQuery,
  statementQuery,
} from "@metrics-book/charts/page-queries";
import {
  pageAsks,
  type ListedMetric,
  type PageLookups,
  type PageReadContext,
} from "./page-asks.js";
import { ServiceError } from "./service-error.js";
import { pageFilters, trendRanges } from "@metrics-book/charts/page-filters";

const DATE = "dates.calendar_date";
const SALES = { dataset: "sales", metric: "net_sales" };
const ORDERS = { dataset: "sales", metric: "orders" };
const COST = { dataset: "profit", metric: "cost" };
const HIDDEN = { dataset: "secret", metric: "margin" };
const NODATE = { dataset: "stock", metric: "units" };
const range = { start: "2026-10-01", end: "2026-10-31" };
const comparison = { start: "2026-09-01", end: "2026-09-30" };
const figureRange = { start: "2026-08-01", end: "2026-10-29" };
const figureComparison = { start: "2025-08-01", end: "2025-10-29" };
const filter = { field: "sales.country", operator: "is", values: ["DK"] };

const listed = (
  ref: { dataset: string; metric: string },
  area: string,
  tags: string[],
  tier: string | null = "north_star",
): ListedMetric => ({ ...ref, area, tier, tags });

const lookups: PageLookups = {
  date: (ref) => {
    if (ref.dataset === HIDDEN.dataset)
      return Promise.reject(new ServiceError(403, "forbidden", "Hidden."));
    return Promise.resolve(ref.dataset === NODATE.dataset ? null : DATE);
  },
  terms: () => Promise.resolve([ORDERS, COST]),
  datasets: () => Promise.resolve(["profit", "sales"]),
  schema: (dataset) =>
    Promise.resolve(
      dataset === "sales"
        ? {
            models: [
              {
                name: "orders",
                fields: [
                  { name: "id", primary_key: true },
                  { name: "channel" },
                ],
              },
            ],
            dimensions: [],
          }
        : { models: [], dimensions: [] },
    ),
  metrics: () =>
    Promise.resolve([
      listed(SALES, "sales", ["importance:critical"]),
      listed(ORDERS, "sales", ["importance:high"]),
      listed(COST, "profit", ["importance:critical", "role:building_block"]),
    ]),
};

const context = (
  blocks: PageReadContext["sections"][number]["blocks"],
  overrides: Partial<PageReadContext> = {},
): PageReadContext => ({
  sections: [{ blocks }],
  filters: {
    range,
    comparison,
    compare: "prior_period",
    input: { filters: [filter], conditions: [], sorts: [], dateDrills: [] },
    weekStarts: "monday",
  },
  figures: { range: figureRange, comparison: figureComparison },
  parameter: null,
  anonymous: false,
  ...overrides,
});
const input = {
  filters: [filter],
  conditions: [],
  sorts: [],
  dateDrills: [],
};

describe("a page's blocks as asks", () => {
  it("asks a tile's period and comparison as scalars and its sparklines as their own series", async () => {
    const { asks } = await pageAsks(
      context([{ kpi_tiles: { metrics: [SALES], sparkline: true } }]),
      lookups,
    );
    expect(asks).toEqual([
      {
        kind: "scalar",
        block: "0.0",
        part: "tile:0:current",
        priority: 0,
        dataset: "sales",
        date: DATE,
        metric: "net_sales",
        range,
        input,
      },
      expect.objectContaining({ part: "tile:0:comparison", range: comparison }),
      {
        kind: "own",
        block: "0.0",
        part: "tile:0:spark",
        priority: 0,
        dataset: "sales",
        aql: seriesAql("net_sales", DATE, range, "week"),
        input,
        limit: 1000,
        page_size: 1000,
      },
      expect.objectContaining({
        part: "tile:0:previous_spark",
        aql: seriesAql("net_sales", DATE, comparison, "week"),
      }),
    ]);
  });

  it("asks a tile group's members as scalars, each its own part, and skips a metric without a date", async () => {
    const { asks } = await pageAsks(
      context([
        {
          kpi_tiles: { query_together: true, metrics: [SALES, NODATE, ORDERS] },
        },
      ]),
      lookups,
    );
    expect(asks.map((ask) => [ask.kind, ask.part])).toEqual([
      ["scalar", "tile:0:current"],
      ["scalar", "tile:0:comparison"],
      ["scalar", "tile:2:current"],
      ["scalar", "tile:2:comparison"],
    ]);
  });

  it("refuses the part of a metric the reader may not see and reads the rest", async () => {
    const { asks, refused } = await pageAsks(
      context([
        { kpi_tiles: { metrics: [HIDDEN] } },
        { notice: { metric: SALES, text: "{value}" } },
      ]),
      lookups,
    );
    expect(refused).toMatchObject([
      {
        block: "0.0",
        part: "tile:0:current",
        priority: 0,
        error: { code: "forbidden" },
      },
    ]);
    expect(asks).toMatchObject([
      {
        kind: "scalar",
        block: "0.1",
        part: "notice:current",
        priority: 1,
        range,
      },
    ]);
  });

  it("asks a trend's ranges as their own series at its grain, a month trend against last year, without a comparison when told", async () => {
    const { asks } = await pageAsks(
      context([
        { trend: { metrics: [SALES], grain: "month" } },
        { trend: { metrics: [ORDERS], compare: false } },
      ]),
      lookups,
    );
    expect(
      asks.map((ask) => [ask.block, ask.part, ask.kind === "own" && ask.aql]),
    ).toEqual([
      ["0.0", "trend:0:current", seriesAql("net_sales", DATE, range, "month")],
      [
        "0.0",
        "trend:0:comparison",
        seriesAql(
          "net_sales",
          DATE,
          { start: "2025-10-01", end: "2025-10-31" },
          "month",
        ),
      ],
      ["0.1", "trend:0:current", seriesAql("orders", DATE, range, "day")],
    ]);
  });

  it("refuses a trend over a metric without a date as the browser does", async () => {
    const { refused } = await pageAsks(
      context([{ trend: { metrics: [NODATE] } }]),
      lookups,
    );
    expect(refused).toMatchObject([
      { part: "trend:0:current", error: { code: "metric_values.not_offered" } },
    ]);
  });

  it("asks only the tab a trend opens on, since the chosen tab never reaches the read", async () => {
    const dates: string[] = [];
    const { asks, refused } = await pageAsks(
      context([{ trend: { metrics: [SALES, ORDERS, NODATE] } }]),
      {
        ...lookups,
        date: (ref) => {
          dates.push(ref.metric);
          return lookups.date(ref);
        },
      },
    );
    expect(asks.map((ask) => ask.part)).toEqual([
      "trend:0:current",
      "trend:0:comparison",
    ]);
    expect(refused).toEqual([]);
    // A tab the read does not plan is not even looked up.
    expect(dates).toEqual(["net_sales"]);
  });

  it("asks every tab of a trend a script draws, since the script gets every series", async () => {
    const { asks } = await pageAsks(
      context([
        { trend: { metrics: [SALES, ORDERS], compare: false, draw: "steps" } },
      ]),
      lookups,
    );
    expect(asks.map((ask) => ask.part)).toEqual([
      "trend:0:current",
      "trend:1:current",
    ]);
  });

  it("refuses only the tab of a metric without a date and still asks the trend's other tabs", async () => {
    const { asks, refused } = await pageAsks(
      context([
        { trend: { metrics: [SALES, NODATE, ORDERS], draw: "steps" } },
        { trend: { metrics: [NODATE, SALES] } },
      ]),
      lookups,
    );
    expect(refused).toMatchObject([
      {
        block: "0.0",
        part: "trend:1:current",
        error: { code: "metric_values.not_offered" },
      },
      {
        block: "0.1",
        part: "trend:0:current",
        error: { code: "metric_values.not_offered" },
      },
    ]);
    expect(asks.map((ask) => `${ask.block} ${ask.part}`)).toEqual([
      "0.0 trend:0:current",
      "0.0 trend:0:comparison",
      "0.0 trend:2:current",
      "0.0 trend:2:comparison",
    ]);
  });

  it("asks a table's own query on the dataset that holds its rows", async () => {
    const { asks } = await pageAsks(
      context(
        [
          {
            table: {
              rows: "orders.channel",
              columns: [{ metric: "net_sales", dataset: "sales" }],
            },
          },
        ],
        { anonymous: true },
      ),
      lookups,
    );
    expect(asks).toEqual([
      {
        kind: "own",
        block: "0.0",
        part: "table",
        priority: 0,
        dataset: "sales",
        aql: `explore { dimensions { channel: orders.channel } measures { net_sales: net_sales } filters { ${DATE} >= @2026-10-01, ${DATE} <= @2026-10-31 } sorts { channel desc } }`,
        input,
        limit: 2001,
        page_size: 1000,
      },
    ]);
  });

  it("asks nothing for a table whose record key changes its query, which the browser reads itself", async () => {
    const table = {
      table: {
        rows: "orders.id",
        columns: [{ metric: "net_sales", dataset: "sales" }],
      },
    };
    const recordTypes = [{ entity: "orders.id", key: "orders.order_ref" }];
    const keyed = await pageAsks(context([table], { recordTypes }), lookups);
    expect(keyed).toEqual({ asks: [], refused: [] });
    // A visitor has no record key, and a key equal to the rows' own changes nothing.
    expect(
      (
        await pageAsks(
          context([table], { recordTypes, anonymous: true }),
          lookups,
        )
      ).asks,
    ).toMatchObject([{ part: "table" }]);
    expect(
      (
        await pageAsks(
          context([table], {
            recordTypes: [{ entity: "orders.id", key: "orders.id" }],
          }),
          lookups,
        )
      ).asks,
    ).toMatchObject([{ part: "table" }]);
  });

  it("refuses a table whose rows no dataset holds", async () => {
    const { refused } = await pageAsks(
      context([{ table: { rows: "nowhere.thing" } }]),
      lookups,
    );
    expect(refused).toMatchObject([
      { part: "table", error: { code: "invalid_query" } },
    ]);
  });

  it("asks a statement's label on an entity page only, scoped to the entity", async () => {
    const statement = {
      statement: { label: "orders.customer", dataset: "sales" },
    };
    expect((await pageAsks(context([statement]), lookups)).asks).toEqual([]);
    const parameter = { dimension: "orders.id", value: "42" };
    const { asks } = await pageAsks(
      context([statement], { parameter }),
      lookups,
    );
    expect(asks).toEqual([
      {
        kind: "own",
        block: "0.0",
        part: "statement",
        priority: 0,
        dataset: "sales",
        ...statementQuery("orders.customer"),
        input: {
          ...input,
          filters: [
            filter,
            { field: "orders.id", operator: "is", values: ["42"] },
          ],
        },
      },
    ]);
    expect(
      (
        await pageAsks(
          context([{ statement: { label: "bad label", dataset: "sales" } }], {
            parameter,
          }),
          lookups,
        )
      ).refused,
    ).toMatchObject([{ part: "statement", error: { code: "invalid_query" } }]);
  });

  it("asks a scenario's series as its own query and its metric defaults as scalars", async () => {
    const scenario = {
      scenario: {
        series: {
          by: "orders.channel",
          dataset: "sales",
          metrics: [SALES, ORDERS],
          max_rows: 100,
        },
        inputs: [
          { name: "share", label: "Share", default: 0.5 },
          { name: "cost", label: "Cost", default: { metric: COST } },
          { name: "hidden", label: "Hidden", default: { metric: HIDDEN } },
          { name: "stock", label: "Stock", default: { metric: NODATE } },
        ],
        rows: { kept: "net_sales * share" },
        outputs: [{ name: "total", label: "Total", formula: "sum(kept)" }],
      },
    };
    const { asks, refused } = await pageAsks(context([scenario]), lookups);
    expect(asks).toEqual([
      {
        kind: "scalar",
        block: "0.0",
        part: "scenario_input:cost:current",
        priority: 0,
        dataset: "profit",
        date: DATE,
        metric: "cost",
        range,
        input,
      },
      {
        kind: "own",
        block: "0.0",
        part: "scenario",
        priority: 0,
        input,
        dataset: "sales",
        ...scenarioQuery(
          {
            by: "orders.channel",
            metrics: ["net_sales", "orders"],
            maxRows: 100,
          },
          DATE,
          range,
          { anonymous: false },
        ),
      },
    ]);
    expect(asks[1]).toMatchObject({ limit: 101, page_size: 1000 });
    expect(refused).toMatchObject([
      { part: "scenario_input:hidden:current", error: { status: 403 } },
    ]);
    const broken = {
      scenario: {
        ...scenario.scenario,
        rows: { kept: "sum(net_sales)" },
      },
    };
    expect((await pageAsks(context([broken]), lookups)).refused).toMatchObject([
      {
        part: "scenario",
        error: { code: "invalid_query", field: "rows.kept" },
      },
    ]);
    const heavy = {
      scenario: {
        ...scenario.scenario,
        series: { ...scenario.scenario.series, max_rows: 20_000 },
        max_steps: 10_000,
      },
    };
    expect((await pageAsks(context([heavy]), lookups)).refused).toMatchObject([
      {
        part: "scenario",
        error: {
          code: "invalid_query",
          field: "max_steps",
          value: 20_000 * 4,
          suggestion: expect.stringContaining(
            "series.max_rows to 2500",
          ) as unknown,
        },
      },
    ]);
  });

  it("caps an anonymous reader's scenario series at a table's anonymous rows", async () => {
    const { asks } = await pageAsks(
      context(
        [
          {
            scenario: {
              series: {
                by: "orders.channel",
                dataset: "sales",
                metrics: [SALES],
                max_rows: 20_000,
              },
              outputs: [
                { name: "total", label: "Total", formula: "sum(net_sales)" },
              ],
            },
          },
        ],
        { anonymous: true },
      ),
      lookups,
    );
    expect(asks).toMatchObject([
      { part: "scenario", limit: ANONYMOUS_TABLE_ROWS + 1 },
    ]);
  });

  it("asks an equation's terms and its sum as guide figures over the figure period", async () => {
    const { asks } = await pageAsks(
      context([{ equation: { metric: SALES } }]),
      lookups,
    );
    expect(
      asks.map((ask) => [ask.part, ask.kind === "scalar" && ask.range]),
    ).toEqual([
      ["figure:sales.orders:current", figureRange],
      ["figure:sales.orders:comparison", figureComparison],
      ["figure:profit.cost:current", figureRange],
      ["figure:profit.cost:comparison", figureComparison],
      ["figure:sales.net_sales:current", figureRange],
      ["figure:sales.net_sales:comparison", figureComparison],
    ]);
  });

  it("asks each area's critical north star metrics as guide figures, leaving building blocks out", async () => {
    const { asks } = await pageAsks(context([{ areas: {} }]), lookups);
    expect(asks.map((ask) => ask.part)).toEqual([
      "figure:sales.net_sales:current",
      "figure:sales.net_sales:comparison",
    ]);
    expect(
      (await pageAsks(context([{ areas: { areas: ["profit"] } }]), lookups))
        .asks,
    ).toEqual([]);
  });

  it("asks every metric of a metrics block's area as guide figures", async () => {
    const { asks } = await pageAsks(
      context([{ metrics: { area: "sales", show: 1 } }]),
      lookups,
    );
    expect(asks.map((ask) => ask.part)).toEqual([
      "figure:sales.net_sales:current",
      "figure:sales.net_sales:comparison",
      "figure:sales.orders:current",
      "figure:sales.orders:comparison",
    ]);
  });

  it("asks no figures for a guide block a script draws, since its script gets none", async () => {
    const { asks } = await pageAsks(
      context([
        { equation: { metric: SALES, draw: "sum" } },
        { areas: { draw: "map" } },
        { metrics: { area: "sales", draw: "list" } },
      ]),
      lookups,
    );
    expect(asks).toEqual([]);
  });

  it("asks nothing of blocks that read no query, and numbers blocks by their page position", async () => {
    const { asks } = await pageAsks(
      {
        ...context([]),
        sections: [
          {
            blocks: [
              { prose: { text: "Hi" } },
              { records: { type: "note" } },
              { alerts: { rules: ["a"] } },
              { bridge: { metric: SALES } },
              { drivers: { metric: SALES } },
              { custom: { code: "x" } },
              { glossary: {} },
              { naming: {} },
              { metric_list: {} },
              { metric_card: { metric: SALES } },
            ],
          },
          { blocks: [{ notice: { metric: SALES } }] },
        ],
      },
      lookups,
    );
    expect(asks).toEqual([
      expect.objectContaining({
        block: "1.0",
        priority: 10,
        part: "notice:current",
      }),
    ]);
  });

  it("asks a lone scalar in the exact text its block sends", async () => {
    const { asks } = await pageAsks(
      context([{ notice: { metric: SALES } }], {
        filters: {
          range,
          comparison: null,
          compare: "none",
          input,
          weekStarts: "monday",
        },
      }),
      lookups,
    );
    expect(asks).toHaveLength(1);
    const [ask] = asks;
    if (ask?.kind !== "scalar") throw new Error("Expected a scalar ask");
    expect(scalarAql(ask.metric, ask.date, ask.range)).toBe(
      scalarAql("net_sales", DATE, range),
    );
  });
});

describe("a windowed trend", () => {
  // The browser's trend block reads its series with `seriesAql` over
  // `trendRanges` (apps/web/src/pages/blocks/trend.tsx); the planner must ask
  // the exact same text, or the block waits for parts the read never sends.
  it("asks the window's series and last year's in the exact text the block sends", async () => {
    const filters = pageFilters(
      [
        { name: "period", kind: "period" },
        { name: "compare", kind: "compare" },
      ],
      {},
      { today: "2026-12-05", weekStarts: "monday" },
    );
    const inputs = { metrics: [SALES], grain: "month", window: 13 };
    const { asks } = await pageAsks(
      context([{ trend: inputs }], { filters }),
      lookups,
    );
    const trend = trendRanges(inputs, filters);
    expect(trend.range).toEqual({ start: "2025-12-01", end: "2026-12-05" });
    expect(trend.comparison).toEqual({
      start: "2024-12-01",
      end: "2025-12-05",
    });
    if (trend.comparison === null) throw new Error("Expected a comparison");
    expect(
      asks.map((ask) => [ask.part, ask.kind === "own" && ask.aql]),
    ).toEqual([
      ["trend:0:current", seriesAql("net_sales", DATE, trend.range, "month")],
      [
        "trend:0:comparison",
        seriesAql("net_sales", DATE, trend.comparison, "month"),
      ],
    ]);
  });
});

describe("the part names the browser asks for", () => {
  // The browser builds every part name it waits for with `partNames`. This
  // pins what the planner sends for a page of every block kind against those
  // names, so a rename on either side fails here instead of leaving a block
  // waiting at runtime.
  it("names every part of a page of every block kind as the browser asks for it", async () => {
    const parameter = { dimension: "orders.id", value: "42" };
    const { asks, refused } = await pageAsks(
      context(
        [
          { kpi_tiles: { metrics: [SALES], sparkline: true } },
          { trend: { metrics: [SALES, ORDERS] } },
          { notice: { metric: ORDERS } },
          {
            table: {
              rows: "orders.channel",
              columns: [{ metric: "net_sales", dataset: "sales" }],
            },
          },
          { statement: { label: "orders.customer", dataset: "sales" } },
          { equation: { metric: SALES } },
          { metrics: { area: "sales" } },
        ],
        { parameter },
      ),
      lookups,
    );
    const named = asks.map((ask) => `${ask.block} ${ask.part}`);
    const tile = partNames.tile(0);
    const trend = partNames.trend(0);
    const figure = (ref: { dataset: string; metric: string }) =>
      partNames.figure(ref);
    expect(named).toEqual([
      `0.0 ${partNames.period(tile, "current")}`,
      `0.0 ${partNames.period(tile, "comparison")}`,
      `0.0 ${partNames.period(tile, "spark")}`,
      `0.0 ${partNames.period(tile, "previous_spark")}`,
      `0.1 ${partNames.period(trend, "current")}`,
      `0.1 ${partNames.period(trend, "comparison")}`,
      `0.2 ${partNames.period(partNames.notice, "current")}`,
      `0.3 ${partNames.table}`,
      `0.4 ${partNames.statement}`,
      ...[ORDERS, COST, SALES].flatMap((ref) => [
        `0.5 ${partNames.period(figure(ref), "current")}`,
        `0.5 ${partNames.period(figure(ref), "comparison")}`,
      ]),
      ...[SALES, ORDERS].flatMap((ref) => [
        `0.6 ${partNames.period(figure(ref), "current")}`,
        `0.6 ${partNames.period(figure(ref), "comparison")}`,
      ]),
    ]);
    // The names themselves are the wire contract with the browser.
    expect(named).toEqual([
      "0.0 tile:0:current",
      "0.0 tile:0:comparison",
      "0.0 tile:0:spark",
      "0.0 tile:0:previous_spark",
      "0.1 trend:0:current",
      "0.1 trend:0:comparison",
      "0.2 notice:current",
      "0.3 table",
      "0.4 statement",
      "0.5 figure:sales.orders:current",
      "0.5 figure:sales.orders:comparison",
      "0.5 figure:profit.cost:current",
      "0.5 figure:profit.cost:comparison",
      "0.5 figure:sales.net_sales:current",
      "0.5 figure:sales.net_sales:comparison",
      "0.6 figure:sales.net_sales:current",
      "0.6 figure:sales.net_sales:comparison",
      "0.6 figure:sales.orders:current",
      "0.6 figure:sales.orders:comparison",
    ]);
    expect(refused).toEqual([]);
  });

  it("names a guide block's refused metric list for the block, which each of its figures takes", async () => {
    const { asks, refused } = await pageAsks(
      context([{ metrics: { area: "sales" } }, { areas: {} }]),
      {
        ...lookups,
        metrics: () =>
          Promise.reject(new ServiceError(403, "forbidden", "Hidden.")),
      },
    );
    expect(asks).toEqual([]);
    expect(refused.map((part) => `${part.block} ${part.part}`)).toEqual([
      `0.0 ${partNames.figures}`,
      `0.1 ${partNames.figures}`,
    ]);
    expect(partNames.figures).toBe("figures");
  });
});
