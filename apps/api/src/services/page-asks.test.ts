import { planPage } from "./page-plan.js";
import { describe, expect, it } from "vitest";
import {
  mapHeatQuery,
  mapQuery,
  partNames,
  scalarAql,
  seriesAql,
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
    period: "month_to_date",
    range,
    comparison,
    compare: "prior_period",
    input: { filters: [filter], conditions: [], sorts: [], dateDrills: [] },
    weekStarts: "monday",
  },
  figures: () => ({ range: figureRange, comparison: figureComparison }),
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
        series: { metric: "net_sales", date: DATE, range, grain: "week" },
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

  it("ends a late metric's change on its own day, in its tile and in a table that shows its change", async () => {
    const filters = {
      period: "month_to_date",
      compare: "prior_period",
      range: { start: "2026-10-01", end: "2026-10-09" },
      whole: { start: "2026-10-01", end: "2026-10-08" },
      comparison: { start: "2026-09-01", end: "2026-09-08" },
      input,
      weekStarts: "monday",
      through: "2026-10-08",
      days: {
        today: "2026-10-09",
        through: "2026-10-08",
        late: { [`${ORDERS.dataset}.${ORDERS.metric}`]: "2026-10-05" },
      },
    } as const;
    const { asks } = await pageAsks(
      context(
        [
          { kpi_tiles: { metrics: [SALES, ORDERS] } },
          {
            table: {
              rows: "orders.channel",
              dataset: "sales",
              columns: [SALES, { ...ORDERS, change: "percent" }],
            },
          },
        ],
        { filters },
      ),
      lookups,
    );
    const range = (part: string) =>
      asks.flatMap((ask) =>
        ask.kind === "scalar" && ask.part === part ? [ask.range] : [],
      );
    expect(range("tile:0:whole")).toEqual([filters.whole]);
    expect(range("tile:0:comparison")).toEqual([filters.comparison]);
    // The number itself keeps the page's period.
    expect(range("tile:1:current")).toEqual([filters.range]);
    expect(range("tile:1:whole")).toEqual([
      { start: "2026-10-01", end: "2026-10-05" },
    ]);
    expect(range("tile:1:comparison")).toEqual([
      { start: "2026-09-01", end: "2026-09-05" },
    ]);
    const whole = asks.find(({ part }) => part.startsWith("table_whole:"));
    expect(whole).toMatchObject({
      aql: expect.stringMatching(
        />= @2026-10-01, \S+ <= @2026-10-05 /u,
      ) as string,
    });
  });

  it("asks the complete days beside a period that is still running, for everything that shows a change", async () => {
    const running = {
      period: "month_to_date",
      compare: "prior_period",
      range: { start: "2026-10-01", end: "2026-10-09" },
      whole: { start: "2026-10-01", end: "2026-10-08" },
      comparison: { start: "2026-09-01", end: "2026-09-08" },
      input,
      weekStarts: "monday",
    } as const;
    const { asks } = await pageAsks(
      context(
        [
          { kpi_tiles: { metrics: [SALES] } },
          { notice: { metric: SALES, text: "{value}" } },
          { profit_and_loss: { lines: [{ metric: SALES }] } },
          {
            table: {
              rows: "orders.channel",
              dataset: "sales",
              totals: true,
              columns: [{ ...SALES, change: "percent" }, ORDERS],
            },
          },
        ],
        { filters: running },
      ),
      lookups,
    );
    const over = (part: string) =>
      asks.flatMap<unknown>((ask) =>
        ask.part !== part
          ? []
          : ask.kind === "scalar"
            ? [ask.range]
            : [ask.aql],
      );
    expect(over("tile:0:current")).toEqual([running.range]);
    expect(over("tile:0:whole")).toEqual([running.whole]);
    expect(over("tile:0:comparison")).toEqual([running.comparison]);
    expect(over("notice:current")).toEqual([running.range]);
    expect(over("profit_and_loss:0:whole")).toEqual([running.whole]);
    for (const part of ["table_whole:sales", "table_total_whole:sales"])
      expect(over(part)).toEqual([
        expect.stringMatching(/>= @2026-10-01, \S+ <= @2026-10-08 /u),
      ]);
    // The tile's third value costs no query. A table's does, so that it stays
    // the metric itself to the masking check and the kept compiled queries.
    const planned = planPage(asks, { ruled: () => false });
    const queryOf = (part: string) =>
      planned.find(({ parts }) => parts.some((each) => each.part === part));
    expect(queryOf("tile:0:whole")).toBe(queryOf("tile:0:comparison"));
    for (const { aql, parts } of planned.filter(({ parts }) =>
      parts.some(({ part }) => part.startsWith("table")),
    )) {
      expect(parts).toHaveLength(1);
      expect(aql).not.toContain("where(");
    }
  });

  it("asks a sparkline of a period that is over for the weeks it holds whole", async () => {
    // November 2026 starts on a Sunday and ends on a Monday.
    const november = { start: "2026-11-01", end: "2026-11-30" };
    const october = { start: "2026-10-01", end: "2026-10-31" };
    const { asks } = await pageAsks(
      context([{ kpi_tiles: { metrics: [SALES], sparkline: true } }], {
        filters: {
          period: "last_month",
          range: november,
          comparison: october,
          compare: "prior_period",
          input,
          weekStarts: "monday",
        },
      }),
      lookups,
    );
    const ask = (part: string) => asks.find((each) => each.part === part);
    // The tile's number is the whole month; its weekly line, whole weeks.
    expect(ask("tile:0:current")).toMatchObject({ range: november });
    expect(ask("tile:0:spark")).toMatchObject({
      series: {
        range: { start: "2026-11-02", end: "2026-11-29" },
        grain: "week",
      },
    });
    expect(ask("tile:0:previous_spark")).toMatchObject({
      series: { range: { start: "2026-10-05", end: "2026-11-01" } },
    });
  });

  it("defers only built-in tile comparison series and still counts them towards the page limit", async () => {
    const { asks } = await pageAsks(
      context([
        { kpi_tiles: { metrics: [SALES, ORDERS], sparkline: true } },
        {
          kpi_tiles: { metrics: [SALES], sparkline: true, draw: "custom_tile" },
        },
        { trend: { metrics: [SALES] } },
      ]),
      lookups,
    );
    const options = { ruled: () => false };
    const all = planPage(asks, options);
    const deferred = { ...options, deferKpiComparisons: true };
    const initial = planPage(asks, deferred);
    expect(initial).toEqual(
      all.filter(
        ({ parts }) =>
          !parts.some(
            ({ block, part }) =>
              block === "0.0" && part.endsWith(":previous_spark"),
          ),
      ),
    );
    expect(all.length - initial.length).toBe(2);
    expect(() =>
      planPage(asks, { ...deferred, maxQueries: all.length - 1 }),
    ).toThrow(/more queries/);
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
        // One month by month opens by day, unless no other step is offered.
        { trend: { metrics: [SALES], grain: "month", grain_switch: false } },
        { trend: { metrics: [ORDERS], compare: false } },
        { trend: { metrics: [SALES], grain: "month", compare: false } },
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
      ["0.2", "trend:0:current", seriesAql("net_sales", DATE, range, "day")],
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

  it("requires stored results for every CSV part of script-drawn blocks", async () => {
    const table = { dataset: "sales", rows: "orders.channel" };
    const map = {
      points: "stores.id",
      latitude: "stores.lat",
      longitude: "stores.lon",
      metrics: [SALES],
      compare: true,
    };
    const pivot = {
      rows: "orders.country",
      columns: "orders.channel",
      metrics: [SALES],
      totals: true,
    };
    const { asks, refused } = await pageAsks(
      context([
        { table: { ...table, draw: "table" } },
        { map: { ...map, draw: "map" } },
        { pivot: { ...pivot, draw: "pivot" } },
        { table },
        { map },
        { pivot },
      ]),
      lookups,
    );
    expect(refused).toEqual([]);
    const plan = planPage(asks, { ruled: () => false });
    expect(
      plan
        .filter((query) => query.requiresStoredResult)
        .flatMap((query) => query.parts.map((part) => [part.block, part.part])),
    ).toEqual([
      ["0.0", "table"],
      ["0.1", "map:0:current"],
      ["0.1", "map:0:comparison"],
      ["0.2", "pivot:0:cells"],
      ["0.2", "pivot:0:rows"],
      ["0.2", "pivot:0:columns"],
      ["0.2", "pivot:0:grand"],
    ]);
    expect(plan).toHaveLength(14);
  });

  it("names what a table asks when a row is opened, outside the read and its limit", async () => {
    const table = {
      rows: "orders.channel",
      breakdown: { by: "orders.device", kind: "one" },
      columns: [{ ...SALES, change: "percent" }, ORDERS],
    };
    const opened = await pageAsks(context([{ table }]), lookups);
    const closed = await pageAsks(
      context([{ table: { ...table, breakdown: undefined } }]),
      lookups,
    );
    expect(opened.asks).toEqual(closed.asks);
    expect(closed.opens).toEqual([]);
    expect(opened.opens).toEqual([
      expect.objectContaining({
        block: "0.0",
        part: "table_breakdown",
        dataset: "sales",
        aql: expect.stringContaining("orders.device") as unknown,
        input,
      }),
      expect.objectContaining({ part: "table_breakdown_comparison" }),
    ]);
    expect(opened.opens[1]?.aql).toContain("@2026-09-01");
    expect(opened.opens[1]?.aql).not.toContain("orders: orders");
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
        tableLayout: {
          dataset: "sales",
          key: "orders.channel",
          fields: [
            { name: "orders.channel", alias: "channel" },
            { name: "net_sales", alias: "net_sales" },
          ],
        },
      },
    ]);
  });

  it("reads a table with period: false without dates: its rows, other datasets, totals and opened rows", async () => {
    const table = {
      dataset: "sales",
      rows: "orders.channel",
      columns: [SALES, COST],
      totals: true,
      breakdown: { by: "orders.device", kind: "one" },
    };
    const read = async (inputs: object) => {
      const { asks, opens } = await pageAsks(
        context([{ table: { ...table, ...inputs } }]),
        lookups,
      );
      return [...asks, ...opens].map((ask) => ("aql" in ask ? ask.aql : ""));
    };
    const dated = await read({});
    const whole = await read({ period: false });
    expect(dated.length).toBeGreaterThan(4);
    expect(dated.every((aql) => aql.includes("@2026-10-01"))).toBe(true);
    expect(whole).toHaveLength(dated.length);
    expect(whole.join()).not.toMatch(/filters|@2026/u);
  });

  describe("a table of several datasets", () => {
    const table = {
      rows: "orders.channel",
      dataset: "sales",
      totals: true,
      columns: [SALES, COST, ORDERS],
    };

    it("asks its rows, each other dataset's columns by the same key and one total per dataset", async () => {
      const { asks, refused } = await pageAsks(context([{ table }]), lookups);
      const filters = `filters { ${DATE} >= @2026-10-01, ${DATE} <= @2026-10-31 }`;
      expect(refused).toEqual([]);
      expect(
        asks.map((ask) => [
          ask.part,
          ask.dataset,
          ask.kind === "own" ? ask.aql : null,
        ]),
      ).toEqual([
        [
          "table",
          "sales",
          `explore { dimensions { channel: orders.channel } measures { net_sales: net_sales, orders: orders } ${filters} }`,
        ],
        [
          "table:profit",
          "profit",
          `explore { dimensions { channel: orders.channel } measures { cost: cost } ${filters} }`,
        ],
        [
          "table_total:sales",
          "sales",
          `explore { measures { net_sales: net_sales, orders: orders } ${filters} }`,
        ],
        [
          "table_total:profit",
          "profit",
          `explore { measures { cost: cost } ${filters} }`,
        ],
      ]);
      // Every query carries the page's filters, and only the rows a layout.
      for (const ask of asks) expect(ask).toMatchObject({ input });
      expect(asks.map((ask) => "tableLayout" in ask)).toEqual([
        true,
        false,
        false,
        false,
      ]);
      expect(planPage(asks, { ruled: () => false })).toHaveLength(4);
    });

    it("refuses the whole table when the reader may not see one of its datasets", async () => {
      const { asks, refused } = await pageAsks(
        context([{ table: { ...table, columns: [SALES, HIDDEN] } }]),
        lookups,
      );
      expect(asks).toEqual([]);
      expect(refused).toEqual([
        expect.objectContaining({ block: "0.0", part: "table" }),
      ]);
    });

    it("plans none of its queries when a record key changes them", async () => {
      const { asks } = await pageAsks(
        context([{ table }], {
          recordTypes: [{ entity: "orders.channel", key: "orders.id" }],
        }),
        lookups,
      );
      expect(asks).toEqual([]);
    });
  });

  it("reads each table dataset once per page plan and keeps every table's query", async () => {
    const datasets = ["sales", "stock", "orders", "returns"];
    const tables = Array.from({ length: 13 }, (_, index) => ({
      table: {
        rows: "orders.channel",
        dataset: datasets[index % datasets.length],
      },
    }));
    const described: string[] = [];
    const lookup: PageLookups = {
      ...lookups,
      schema: (dataset) => {
        described.push(dataset);
        return lookups.schema("sales");
      },
    };

    for (let plan = 0; plan < 2; plan++) {
      const { asks, refused } = await pageAsks(context(tables), lookup);
      expect(refused).toEqual([]);
      expect(
        asks.map(({ block, dataset, kind }) => ({ block, dataset, kind })),
      ).toEqual(
        tables.map(({ table }, index) => ({
          block: `0.${String(index)}`,
          dataset: table.dataset,
          kind: "own",
        })),
      );
      for (const ask of asks)
        expect(ask).toMatchObject({
          aql: "explore { dimensions { channel: orders.channel }   }",
          input,
          page_size: 1000,
          limit: 50_000,
        });
    }

    expect(described).toEqual([...datasets, ...datasets]);
  });

  it("plans only the requested blocks on bounded lanes and preserves their page priorities", async () => {
    const datasets = [
      "skip",
      "sales",
      "stock",
      "orders",
      "returns",
      "shipping",
      "fees",
    ];
    const tables = datasets.map((dataset) => ({
      table: { rows: "orders.channel", dataset },
    }));
    const selected = datasets
      .slice(1)
      .map((_, index) => `0.${String(index + 1)}`);
    const started: string[] = [];
    let active = 0;
    let peak = 0;
    const { asks } = await pageAsks(
      context(tables),
      {
        ...lookups,
        schema: async (dataset) => {
          started.push(dataset);
          peak = Math.max(peak, ++active);
          const schema = await lookups.schema("sales");
          active--;
          return schema;
        },
      },
      new Set(selected),
    );
    expect(started).toEqual(datasets.slice(1));
    expect(peak).toBe(4);
    expect(asks.map(({ block, priority }) => [block, priority])).toEqual(
      selected.map((block, index) => [block, index + 1]),
    );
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
    expect(keyed).toEqual({ asks: [], refused: [], closed: [], opens: [] });
    // An opened row asks by the record key too, so its parts find the row.
    const folded = {
      table: {
        ...table.table,
        breakdown: { by: "orders.channel", kind: "one" },
      },
    };
    const { opens } = await pageAsks(
      context([folded], { recordTypes }),
      lookups,
    );
    expect(opens[0]?.aql).toContain("orders.order_ref");
    expect(opens[0]?.aql).not.toContain("orders.id");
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

  it("reads a table from the dataset that holds its columns and filtered fields, or the one it names", async () => {
    const orders = {
      name: "orders",
      fields: [{ name: "id", primary_key: true }, { name: "channel" }],
    };
    // Both datasets hold the rows; only sales holds the page's filtered field.
    const both: PageLookups = {
      ...lookups,
      schema: (dataset) =>
        Promise.resolve({
          models:
            dataset === "sales"
              ? [orders, { name: "sales", fields: [{ name: "country" }] }]
              : [orders],
          dimensions: [],
        }),
    };
    const table = { rows: "orders.channel" };
    const datasetOf = async (inputs: Record<string, unknown>) =>
      (await pageAsks(context([{ table: inputs }]), both)).asks.map(
        (ask) => ask.dataset,
      );
    expect(await datasetOf(table)).toEqual(["sales"]);
    expect(await datasetOf({ ...table, dataset: "profit" })).toEqual([
      "profit",
    ]);
  });

  it("passes over a dataset whose schema cannot be read, and stops at the first that holds everything", async () => {
    const orders = {
      name: "orders",
      fields: [{ name: "id", primary_key: true }, { name: "channel" }],
    };
    const asked: string[] = [];
    const lookup: PageLookups = {
      ...lookups,
      datasets: () => Promise.resolve(["broken", "profit", "sales", "later"]),
      schema: (dataset) => {
        asked.push(dataset);
        if (dataset === "broken")
          return Promise.reject(new ServiceError(403, "forbidden", "Hidden."));
        return Promise.resolve({
          models:
            dataset === "profit"
              ? [orders]
              : [orders, { name: "sales", fields: [{ name: "country" }] }],
          dimensions: [],
        });
      },
    };
    const { asks, refused } = await pageAsks(
      context([{ table: { rows: "orders.channel" } }]),
      lookup,
    );
    expect(refused).toEqual([]);
    expect(asks.map((ask) => ask.dataset)).toEqual(["sales"]);
    expect(asked).not.toContain("later");
  });

  it("rethrows a schema error that is not a refusal to read", async () => {
    const lookup: PageLookups = {
      ...lookups,
      datasets: () => Promise.resolve(["down", "sales"]),
      schema: (dataset) =>
        dataset === "down"
          ? Promise.reject(new ServiceError(503, "unavailable", "Down."))
          : lookups.schema(dataset),
    };
    const { asks, refused } = await pageAsks(
      context([{ table: { rows: "orders.channel" } }]),
      lookup,
    );
    // The real error is reported, not "not in an available dataset".
    expect(asks).toEqual([]);
    expect(refused).toMatchObject([
      { part: "table", error: { status: 503, code: "unavailable" } },
    ]);
  });

  it("reports a 403 from a table's named dataset instead of passing it over", async () => {
    const lookup: PageLookups = {
      ...lookups,
      datasets: () => Promise.resolve(["secret", "sales"]),
      schema: (dataset) =>
        dataset === "secret"
          ? Promise.reject(new ServiceError(403, "forbidden", "Hidden."))
          : lookups.schema(dataset),
    };
    const { asks, refused } = await pageAsks(
      context([{ table: { rows: "orders.channel", dataset: "secret" } }]),
      lookup,
    );
    expect(asks).toEqual([]);
    expect(refused).toMatchObject([
      { part: "table", error: { status: 403, code: "forbidden" } },
    ]);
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

  describe("a map", () => {
    const STORES = {
      points: "stores.location_id",
      latitude: "stores.latitude",
      longitude: "stores.longitude",
      label: "stores.store_name",
    };

    it("asks its first metric's points over the period and the comparison when it compares", async () => {
      const { asks } = await pageAsks(
        context([
          { map: { ...STORES, metrics: [SALES, ORDERS], compare: true } },
        ]),
        lookups,
      );
      const built = (over: typeof range) =>
        mapQuery(STORES, "net_sales", { date: DATE, range: over });
      expect(asks).toEqual([
        {
          kind: "own",
          block: "0.0",
          part: "map:0:current",
          priority: 0,
          dataset: "sales",
          aql: built(range)?.aql,
          input,
          limit: built(range)?.limit,
          page_size: built(range)?.page_size,
        },
        expect.objectContaining({
          part: "map:0:comparison",
          aql: built(comparison)?.aql,
        }),
      ]);
    });

    it("reads an anonymous reader as many points as a table gives, one more to show the cut", async () => {
      const inputs = { ...STORES, metrics: [SALES] };
      const { asks } = await pageAsks(
        context([{ map: inputs }], { anonymous: true }),
        lookups,
      );
      expect(asks).toMatchObject([
        {
          part: "map:0:current",
          limit: 2001,
          aql: mapQuery(inputs, "net_sales", {
            date: DATE,
            range,
            anonymous: true,
          })?.aql,
        },
      ]);
    });

    it("asks no comparison unless the map compares, and reads the map's own dataset", async () => {
      const { asks } = await pageAsks(
        context([
          { map: { ...STORES, metrics: [SALES], dataset: "store_sales" } },
        ]),
        lookups,
      );
      expect(asks.map((ask) => [ask.part, ask.dataset])).toEqual([
        ["map:0:current", "store_sales"],
      ]);
    });

    it("reads a metric without a date over no period and with no comparison", async () => {
      const { asks } = await pageAsks(
        context([{ map: { ...STORES, metrics: [NODATE], compare: true } }]),
        lookups,
      );
      expect(asks).toMatchObject([
        {
          part: "map:0:current",
          aql: mapQuery(STORES, "units", { date: null, range })?.aql,
        },
      ]);
    });

    it("refuses only the map's part when the reader may not see its metric", async () => {
      const { asks, refused } = await pageAsks(
        context([
          { map: { ...STORES, metrics: [HIDDEN] } },
          { notice: { metric: SALES } },
        ]),
        lookups,
      );
      expect(refused).toMatchObject([
        { block: "0.0", part: "map:0:current", error: { code: "forbidden" } },
      ]);
      expect(asks.map((ask) => ask.part)).toEqual(["notice:current"]);
    });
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
        entityRead: true,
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

  it("reads an entity page's header before its blocks: its dimensions in one query, and each metric for the period", async () => {
    const parameter = {
      dimension: "orders.id",
      value: "42",
      choices: { dataset: "sales", label: "orders.customer" },
    };
    const blocks = [{ kpi_tiles: { metrics: [ORDERS] } }];
    const header = {
      dataset: "sales",
      status: "orders.segment",
      facts: [
        { dimension: "orders.country", label: "Country" },
        { ...SALES, label: "Sales" },
      ],
    };
    const scoped = {
      ...input,
      filters: [filter, { field: "orders.id", operator: "is", values: ["42"] }],
    };
    const { asks } = await pageAsks(
      context(blocks, { parameter, header }),
      lookups,
    );
    expect(
      asks.map(({ block, part, priority }) => [block, part, priority]),
    ).toEqual([
      ["header", "entity", 0],
      ["header", partNames.period(partNames.figure(SALES), "current"), 0],
      ["0.0", "tile:0:current", 1],
      ["0.0", "tile:0:comparison", 1],
    ]);
    expect(asks[0]).toMatchObject({
      dataset: "sales",
      aql: "explore { dimensions { entity_key: orders.id, entity_name: orders.customer, value_0: orders.segment, value_1: orders.country } }",
      // The entity's own facts: the page's country filter does not narrow them.
      input: { ...scoped, filters: scoped.filters.slice(1) },
    });
    expect(asks[1]).toMatchObject({
      metric: "net_sales",
      range,
      input: scoped,
    });
    // A gap to a plan ends on the last complete day here as in a tile.
    const gap = { dataset: "sales", metric: "plan_variance_of_net_sales" };
    const planned = await pageAsks(
      context(blocks, {
        parameter,
        header: { dataset: "sales", facts: [SALES, gap] },
        filters: pageFilters(
          [{ name: "period", kind: "period", default: "month_to_date" }],
          {},
          { today: "2026-12-27", through: "2026-12-26", weekStarts: "monday" },
        ),
      }),
      lookups,
    );
    expect(
      planned.asks.flatMap((ask) =>
        ask.block === "header" && ask.kind === "scalar" ? [ask.range] : [],
      ),
    ).toEqual([
      { start: "2026-12-01", end: "2026-12-26" },
      { start: "2026-12-01", end: "2026-12-26" },
    ]);
    // Its picture is the page's last read, by the entity alone.
    const pictured = await pageAsks(
      context(blocks, {
        parameter,
        header: { ...header, image: "photos.photo" },
      }),
      lookups,
    );
    expect(pictured.asks.filter(({ part }) => part !== "image")).toEqual(asks);
    expect(pictured.asks.find(({ part }) => part === "image")).toMatchObject({
      block: "header",
      priority: 2,
      dataset: "sales",
      aql: "explore { dimensions { entity_key: orders.id, value_0: photos.photo } }",
      limit: 2,
      input: { ...scoped, filters: scoped.filters.slice(1) },
      entityRead: true,
    });
    // An export's queries all carry its filters.
    const exported = await pageAsks(
      context(blocks, { parameter, header, exported: true }),
      lookups,
    );
    expect(exported.asks[0]).toMatchObject({ input: scoped });
    // With no header of its own, an entity page still reads the name it opens with.
    const named = await pageAsks(context(blocks, { parameter }), lookups);
    expect(named.asks[0]).toMatchObject({
      block: "header",
      aql: "explore { dimensions { entity_key: orders.id, entity_name: orders.customer } }",
    });
    // A Markdown read must not fall back to an unscoped label-only query.
    const markdown = await pageAsks(
      context(blocks, { parameter, skipHeader: true }),
      lookups,
    );
    expect(markdown.asks.map(({ block }) => block)).toEqual(["0.0", "0.0"]);
    // No entity, nothing to say of it.
    const plain = await pageAsks(context(blocks, { header }), lookups);
    expect(plain.asks.map(({ block }) => block)).toEqual(["0.0", "0.0"]);
  });

  it("reads a statement's facts in the label's own query, on the same filters", async () => {
    const parameter = { dimension: "orders.id", value: "42" };
    const { asks } = await pageAsks(
      context(
        [
          {
            statement: {
              label: "orders.customer",
              dataset: "sales",
              // Only entity dimensions of the `model.field` form, four at most.
              facts: [
                "orders.country",
                "bad fact; drop",
                "orders.segment",
                "orders.a",
                "orders.b",
                "orders.c",
              ],
            },
          },
        ],
        { parameter },
      ),
      lookups,
    );
    expect(asks).toHaveLength(1);
    expect(asks[0]).toMatchObject({
      part: "statement",
      ...statementQuery("orders.customer", [
        "orders.country",
        "orders.segment",
        "orders.a",
        "orders.b",
      ]),
      input: {
        filters: [
          filter,
          { field: "orders.id", operator: "is", values: ["42"] },
        ],
      },
    });
  });

  it("hands a block's lane to the next block while a slow lookup holds only its own", async () => {
    const datasets = ["sales", "stock", "orders", "returns", "shipping"];
    const tables = datasets.map((dataset) => ({
      table: { rows: "orders.channel", dataset },
    }));
    const started: string[] = [];
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let active = 0;
    let peak = 0;
    const planned = pageAsks(context(tables), {
      ...lookups,
      schema: async (dataset) => {
        started.push(dataset);
        peak = Math.max(peak, ++active);
        if (dataset === "sales") await held;
        const schema = await lookups.schema("sales");
        active--;
        return schema;
      },
    });
    await new Promise((resolve) => setImmediate(resolve));
    // The first block's lookup has not answered, yet every later block has
    // started on the three other lanes.
    expect(started).toEqual(datasets);
    release();
    const { asks } = await planned;
    expect(peak).toBe(4);
    expect(asks.map(({ block, priority }) => [block, priority])).toEqual(
      datasets.map((_, index) => [`0.${String(index)}`, index]),
    );
  });

  it("holds a page to four catalog lookups at once, in the order they were asked", async () => {
    const datasets = ["sales", "stock", "orders"];
    const tables = datasets.map((dataset) => ({
      table: { rows: "orders.channel", dataset },
    }));
    const started: string[] = [];
    const releases: (() => void)[] = [];
    const hold = () =>
      new Promise<void>((resolve) => {
        releases.push(resolve);
      });
    const planned = pageAsks(
      context([...tables, { equation: { metric: SALES } }]),
      {
        ...lookups,
        schema: async (dataset) => {
          started.push(dataset);
          await hold();
          return lookups.schema("sales");
        },
        date: async (ref) => {
          started.push(`${ref.dataset}.${ref.metric}`);
          await hold();
          return lookups.date(ref);
        },
      },
    );
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    await settle();
    // Three schemas and the equation's first term hold every place; its
    // other terms wait their turn though the equation asked for all three.
    expect(started).toEqual([...datasets, "sales.orders"]);
    releases.shift()?.();
    await settle();
    expect(started).toEqual([...datasets, "sales.orders", "profit.cost"]);
    while (releases.length > 0) {
      releases.shift()?.();
      await settle();
    }
    const { asks } = await planned;
    expect(started).toEqual([
      ...datasets,
      "sales.orders",
      "profit.cost",
      "sales.net_sales",
    ]);
    expect(asks.map(({ block }) => block)).toEqual([
      ...datasets.map((_, index) => `0.${String(index)}`),
      ...Array.from({ length: 6 }, () => "0.3"),
    ]);
  });

  it("starts an equation's date lookups together and asks its figures in order", async () => {
    const started: string[] = [];
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const planned = pageAsks(context([{ equation: { metric: SALES } }]), {
      ...lookups,
      date: async (ref) => {
        started.push(`${ref.dataset}.${ref.metric}`);
        await held;
        return lookups.date(ref);
      },
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(started).toEqual(["sales.orders", "profit.cost", "sales.net_sales"]);
    release();
    const { asks } = await planned;
    expect(asks.map((ask) => ask.part)).toEqual([
      "figure:sales.orders:current",
      "figure:sales.orders:comparison",
      "figure:profit.cost:current",
      "figure:profit.cost:comparison",
      "figure:sales.net_sales:current",
      "figure:sales.net_sales:comparison",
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
          period: "month_to_date",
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

describe("a metric withheld from the reader", () => {
  // A name no field or part shares, so the plan's text can be searched for it.
  const PAID = { dataset: "sales", metric: "supplier_cost" };
  const refusal = new ServiceError(
    403,
    "masked_field_use",
    "The field is masked for you.",
    undefined,
    { field: PAID.metric, value: "cost", rule: "No aggregate." },
  );
  const held: PageLookups = {
    ...lookups,
    withheld: (ref) =>
      Promise.resolve(ref.metric === PAID.metric ? refusal : null),
  };
  /** The plan, checked: the withheld metric is in no query of it. */
  const plan = async (
    block: PageReadContext["sections"][number]["blocks"][number],
  ) => {
    const planned = await pageAsks(context([block]), held);
    for (const ask of planned.asks) {
      // The layout names the column for the browser; no query does.
      const sent = { ...ask, tableLayout: undefined };
      expect(JSON.stringify(sent)).not.toContain(PAID.metric);
    }
    for (const part of planned.refused)
      expect(part).toMatchObject({ withheld: true, error: refusal });
    return {
      asked: planned.asks.map(({ part }) => part),
      refused: planned.refused.map(({ part }) => part),
      asks: planned.asks,
    };
  };

  it("refuses a tile alone, first or not, and asks the tiles after it", async () => {
    const { asked, refused } = await plan({
      kpi_tiles: { metrics: [PAID, SALES, COST], sparkline: true },
    });
    expect(refused).toEqual(["tile:0:current"]);
    expect(asked.filter((part) => part.endsWith(":current"))).toEqual([
      "tile:1:current",
      "tile:2:current",
    ]);
    expect(asked).toHaveLength(8);
  });

  it("refuses a trend's tab, a notice and a guide figure alone", async () => {
    expect(
      await plan({ trend: { metrics: [PAID, SALES], draw: "lines" } }),
    ).toMatchObject({
      refused: ["trend:0:current"],
      asked: ["trend:1:current", "trend:1:comparison"],
    });
    expect(
      await plan({ notice: { metric: PAID, text: "{value}" } }),
    ).toMatchObject({ refused: ["notice:current"], asked: [] });
    const current = (ref: typeof SALES) =>
      partNames.period(partNames.figure(ref), "current");
    const equation = await pageAsks(
      context([{ equation: { metric: SALES } }]),
      { ...held, terms: () => Promise.resolve([PAID, COST]) },
    );
    expect(equation.refused).toMatchObject([
      { part: current(PAID), withheld: true },
    ]);
    expect(
      equation.asks
        .map(({ part }) => part)
        .filter((part) => part.endsWith(":current")),
    ).toEqual([current(COST), current(SALES)]);
  });

  it("refuses a statement's line alone and leaves it out of the columns", async () => {
    const { asked, refused, asks } = await plan({
      profit_and_loss: {
        lines: [
          { metric: SALES },
          { metric: PAID, sign: -1 },
          { metric: SALES, label: "Again" },
        ],
      },
    });
    expect(refused).toEqual(["profit_and_loss:1:current"]);
    expect(asked).toContain("profit_and_loss:0:current");
    expect(asked).toContain("profit_and_loss:2:current");
    const columns = asks.find(({ part }) => part.includes(":columns:"));
    // Values are named by place among the lines asked: 0 and 2.
    expect(columns).toMatchObject({
      aql: expect.stringContaining(
        "value_0: net_sales, value_1: net_sales",
      ) as unknown,
    });
  });

  it("leaves a column out of what an opened row asks, and asks nothing when it is the only one", async () => {
    const opens = async (columns: object[]) =>
      (
        await pageAsks(
          context([
            {
              table: {
                rows: "orders.channel",
                breakdown: { by: "orders.device", kind: "one" },
                columns,
              },
            },
          ]),
          held,
        )
      ).opens;
    const asked = await opens([
      { ...PAID, change: "percent" },
      { ...SALES, change: "percent" },
    ]);
    expect(asked.map(({ part }) => part)).toEqual([
      "table_breakdown",
      "table_breakdown_comparison",
    ]);
    for (const { aql } of asked) expect(aql).toContain(SALES.metric);
    expect(JSON.stringify(asked)).not.toContain(PAID.metric);
    expect(await opens([PAID])).toEqual([]);
  });

  it("leaves a table's column out of every query and names it in the layout", async () => {
    const { asked, refused, asks } = await plan({
      table: {
        rows: "orders.channel",
        // No dataset: the rows stay on the withheld first metric's.
        columns: [PAID, SALES, COST],
        sort: PAID.metric,
        totals: true,
      },
    });
    expect(refused).toEqual([]);
    expect(asked).toEqual([
      "table",
      "table:profit",
      "table_total:sales",
      "table_total:profit",
    ]);
    expect(asks[0]).toMatchObject({
      dataset: "sales",
      tableLayout: {
        dataset: "sales",
        withheld: [
          {
            dataset: "sales",
            name: PAID.metric,
            error: { status: 403, code: "masked_field_use", value: "cost" },
          },
        ],
      },
    });
  });

  it("dates a dataset's other columns and total by its first metric, withheld or not", async () => {
    const table = context([
      {
        table: {
          rows: "orders.channel",
          dataset: "sales",
          columns: [PAID, SALES],
          totals: true,
        },
      },
    ]);
    const date: PageLookups["date"] = (ref) =>
      Promise.resolve(ref.metric === PAID.metric ? "dates.paid" : DATE);
    const dates = async (by: PageLookups) =>
      (await pageAsks(table, by)).asks.map(
        (ask) => ask.kind === "own" && ask.aql.includes("dates.paid >= @"),
      );
    expect(await dates({ ...lookups, date })).toEqual([true, true]);
    expect(await dates({ ...held, date })).toEqual([true, true]);
  });

  it("withholds one dataset's metric and keeps the other's of the same name", async () => {
    const other = { dataset: "profit", metric: PAID.metric };
    const { asks } = await pageAsks(
      context([
        {
          table: {
            rows: "orders.channel",
            dataset: "sales",
            columns: [SALES, PAID, other],
          },
        },
      ]),
      {
        ...lookups,
        withheld: (ref) =>
          Promise.resolve(
            ref.dataset === "sales" && ref.metric === PAID.metric
              ? refusal
              : null,
          ),
      },
    );
    expect(
      asks.map((ask) => [
        ask.dataset,
        ask.kind === "own" && ask.aql.includes(PAID.metric),
      ]),
    ).toEqual([
      ["sales", false],
      ["profit", true],
    ]);
  });

  it("still reads a table's rows when every metric is withheld, and drops a dataset that answered nothing else", async () => {
    const rows = await plan({
      table: { rows: "orders.channel", dataset: "sales", columns: [PAID] },
    });
    expect(rows.asked).toEqual(["table"]);
    // The rows stay within the page's period.
    expect(rows.asks[0]).toMatchObject({
      aql: expect.stringContaining(`${DATE} >= @${range.start}`) as unknown,
    });
    const open = await pageAsks(
      context([
        {
          table: {
            rows: "orders.channel",
            dataset: "sales",
            columns: [SALES, COST],
            totals: true,
          },
        },
      ]),
      {
        ...lookups,
        withheld: (ref) =>
          Promise.resolve(ref.metric === COST.metric ? refusal : null),
      },
    );
    expect(open.asks.map(({ part }) => part)).toEqual([
      "table",
      "table_total:sales",
    ]);
  });

  it("opens a pivot on the first metric not withheld, and refuses it when every one is", async () => {
    const pivot = {
      rows: "orders.channel",
      columns: "orders.id",
      totals: true,
    };
    expect(
      await plan({ pivot: { ...pivot, metrics: [PAID, SALES] } }),
    ).toMatchObject({
      asked: ["cells", "rows", "columns", "grand"].map(
        (part) => `pivot:1:${part}`,
      ),
      refused: ["cells", "rows", "columns", "grand"].map(
        (part) => `pivot:0:${part}`,
      ),
    });
    expect(
      await plan({ pivot: { ...pivot, totals: false, metrics: [PAID] } }),
    ).toMatchObject({ asked: [], refused: ["pivot:0:cells"] });
  });

  it("plans a page as before for a reader no metric is withheld from", async () => {
    const page = context([
      { kpi_tiles: { metrics: [PAID, SALES], sparkline: true } },
      { trend: { metrics: [PAID, SALES] } },
      {
        table: {
          rows: "orders.channel",
          columns: [PAID, COST],
          totals: true,
        },
      },
      { profit_and_loss: { lines: [{ metric: SALES }, { metric: PAID }] } },
    ]);
    const open = { ...lookups, withheld: () => Promise.resolve(null) };
    expect(await pageAsks(page, open)).toEqual(await pageAsks(page, lookups));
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
      // Today is not over, so last year's line has no day for it.
      end: "2025-12-04",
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

describe("a block set against its plan", () => {
  const [ACTUAL, PLAN, GAP] = [
    "net_sales",
    "plan_net_sales",
    "plan_variance_of_net_sales",
  ].map((metric) => ({ dataset: "sales", metric })) as [
    typeof SALES,
    typeof SALES,
    typeof SALES,
  ];
  const filtersOn = (period: string, today: string, through: string) =>
    pageFilters(
      [
        { name: "period", kind: "period", default: period },
        { name: "compare", kind: "compare", default: "none" },
      ],
      {},
      { today, through, weekStarts: "monday" },
    );
  const asked = async (
    filters: ReturnType<typeof pageFilters>,
    metrics = [ACTUAL, PLAN, GAP],
  ) => {
    const { asks } = await pageAsks(
      context(
        [
          { trend: { metrics, grain: "month", draw: "bullet" } },
          { kpi_tiles: { metrics } },
          {
            table: {
              rows: "orders.channel",
              dataset: "sales",
              columns: metrics,
              totals: true,
            },
          },
        ],
        { filters },
      ),
      lookups,
    );
    return asks;
  };
  /** The dates each query is limited to. */
  const daysOf = (asks: Awaited<ReturnType<typeof asked>>) =>
    new Set(
      asks.map((ask) =>
        ask.kind === "scalar"
          ? `${ask.range.start} ${ask.range.end}`
          : (ask.aql.match(/@\d{4}-\d{2}-\d{2}/gu) ?? [])
              .join(" ")
              .replaceAll("@", ""),
      ),
    );

  it("asks the actual, the plan and the gap for the same complete days of a running month", async () => {
    const running = await asked(
      filtersOn("month_to_date", "2026-12-27", "2026-12-26"),
    );
    expect(daysOf(running)).toEqual(new Set(["2026-12-01 2026-12-26"]));
  });

  it("asks a closed month exactly what it asked before", async () => {
    const closed = await asked(
      filtersOn("last_month", "2026-12-27", "2026-12-26"),
    );
    expect(daysOf(closed)).toEqual(new Set(["2026-11-01 2026-11-30"]));
  });

  it("asks a table's actuals of the day so far where no day is complete, and its plan not at all", async () => {
    const asks = await asked(filtersOn("today", "2026-12-01", "2026-11-30"));
    const table = asks.filter(({ part }) => part.startsWith("table"));
    expect(table.length).toBeGreaterThan(1);
    expect(daysOf(table)).toEqual(new Set(["2026-12-01 2026-12-01"]));
    for (const ask of table)
      expect(JSON.stringify(ask)).not.toContain("plan_net_sales");
    expect(JSON.stringify(table)).not.toContain("plan_variance");
    expect(JSON.stringify(table)).toContain("net_sales");
  });

  it("asks for all of November on 1 December, as last month does", async () => {
    const days = { today: "2026-12-01", through: "2026-11-30" };
    const first = filtersOn("month_to_date", days.today, days.through);
    expect(daysOf(await asked(first))).toEqual(
      new Set(["2026-11-01 2026-11-30"]),
    );
    expect(await asked(first)).toEqual(
      await asked(filtersOn("last_month", days.today, days.through)),
    );
  });

  it("asks a day alone that is the last of its month only once it is loaded", async () => {
    const last = (today: string, period: string, through: string) =>
      asked(filtersOn(period, today, through)).then(daysOf);
    expect(await last("2026-12-31", "month_to_date", "2026-12-30")).toEqual(
      new Set(["2026-12-01 2026-12-30"]),
    );
    expect(await last("2027-01-01", "last_month", "2026-12-31")).toEqual(
      new Set(["2026-12-01 2026-12-31"]),
    );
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
          {
            map: {
              points: "orders.store",
              latitude: "orders.latitude",
              longitude: "orders.longitude",
              metrics: [SALES, ORDERS],
              compare: true,
            },
          },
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
      `0.7 ${partNames.period(partNames.map(0), "current")}`,
      `0.7 ${partNames.period(partNames.map(0), "comparison")}`,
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
      "0.7 map:0:current",
      "0.7 map:0:comparison",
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

describe("a pivot", () => {
  const pivot = {
    rows: "orders.country",
    columns: "orders.channel",
    metrics: [SALES, ORDERS],
  };
  const period = `filters { ${DATE} >= @2026-10-01, ${DATE} <= @2026-10-31 }`;

  it("asks only the metric it opens on, cells by both dimensions, under the page filters", async () => {
    const { asks, refused } = await pageAsks(
      context([{ pivot: { ...pivot, dataset: "sales" } }]),
      lookups,
    );
    expect(refused).toEqual([]);
    expect(asks).toEqual([
      {
        kind: "own",
        block: "0.0",
        part: partNames.pivot(0, "cells"),
        priority: 0,
        dataset: "sales",
        aql: `explore { dimensions { country: orders.country, channel: orders.channel } measures { net_sales: net_sales } ${period} sorts { country asc, channel asc } }`,
        input,
        limit: 50_000,
        page_size: 1000,
      },
    ]);
    // The name is the wire contract with the browser.
    expect(asks[0]?.part).toBe("pivot:0:cells");
  });

  it("asks an anonymous reader for the demo's cells and one more, so the public demo cuts", async () => {
    const { asks } = await pageAsks(
      context([{ pivot: { ...pivot, dataset: "sales", totals: true } }], {
        anonymous: true,
      }),
      lookups,
    );
    expect(
      asks.map((ask) => [ask.part, ask.kind === "own" ? ask.limit : null]),
    ).toEqual([
      ["pivot:0:cells", 2_001],
      ["pivot:0:rows", 2_001],
      ["pivot:0:columns", 2_001],
      ["pivot:0:grand", 1],
    ]);
  });

  it("asks each total as a query of its own, never a sum of cells", async () => {
    const { asks } = await pageAsks(
      context([{ pivot: { ...pivot, totals: true } }]),
      lookups,
    );
    expect(
      asks.map((ask) => `${ask.part} ${ask.kind === "own" ? ask.aql : ""}`),
    ).toEqual([
      `pivot:0:cells explore { dimensions { country: orders.country, channel: orders.channel } measures { net_sales: net_sales } ${period} sorts { country asc, channel asc } }`,
      `pivot:0:rows explore { dimensions { country: orders.country } measures { net_sales: net_sales } ${period} sorts { country asc } }`,
      `pivot:0:columns explore { dimensions { channel: orders.channel } measures { net_sales: net_sales } ${period} sorts { channel asc } }`,
      `pivot:0:grand explore { measures { net_sales: net_sales } ${period} }`,
    ]);
  });

  it("refuses a pivot whose metrics name several datasets and which names none", async () => {
    const { asks, refused } = await pageAsks(
      context([{ pivot: { ...pivot, metrics: [SALES, COST] } }]),
      lookups,
    );
    expect(asks).toEqual([]);
    expect(refused).toMatchObject([
      {
        part: "pivot:0:cells",
        error: { code: "invalid_query", field: "dataset" },
      },
    ]);
  });

  it("refuses every part of a pivot it cannot ask, totals included", async () => {
    const { asks, refused } = await pageAsks(
      context([{ pivot: { ...pivot, totals: true, metrics: [SALES, COST] } }]),
      lookups,
    );
    expect(asks).toEqual([]);
    expect(refused.map((entry) => entry.part)).toEqual([
      "pivot:0:cells",
      "pivot:0:rows",
      "pivot:0:columns",
      "pivot:0:grand",
    ]);
  });

  it("refuses the pivot's part when the reader may not see its metric", async () => {
    const { refused } = await pageAsks(
      context([{ pivot: { ...pivot, metrics: [HIDDEN] } }]),
      lookups,
    );
    expect(refused).toMatchObject([
      { part: "pivot:0:cells", error: { code: "forbidden" } },
    ]);
  });
});

describe("a figure limited by where", () => {
  const limited = {
    ...ORDERS,
    label: "Web orders",
    where: [{ field: "orders.channel", label: "Channel", values: ["web"] }],
  };
  const measure = "orders | where(orders.channel == 'web')";
  const dates = `${DATE} >= @2026-10-01, ${DATE} <= @2026-10-31`;

  it("reads beside the whole metric in the one query they share", async () => {
    const { asks, refused } = await pageAsks(
      context([
        { kpi_tiles: { metrics: [ORDERS, limited], sparkline: true } },
        { trend: { metrics: [limited], grain: "day" } },
      ]),
      lookups,
    );
    expect(refused).toEqual([]);
    const plain = await pageAsks(
      context([
        { kpi_tiles: { metrics: [ORDERS, SALES], sparkline: true } },
        { trend: { metrics: [SALES], grain: "day" } },
      ]),
      lookups,
    );
    const plan = planPage(asks, { ruled: () => false });
    expect(plan).toHaveLength(
      planPage(plain.asks, { ruled: () => false }).length,
    );
    const scalars = plan.find((query) =>
      query.parts.some(({ part }) => part === "tile:1:current"),
    );
    expect(scalars?.parts.map(({ part }) => part)).toContain("tile:0:current");
    // Each measure keeps its own filter: the whole metric has none.
    expect(scalars?.aql).toContain(`: ${measure} | where(${dates})`);
    expect(scalars?.aql).toContain(`: orders | where(${dates})`);
    // Every other part of the two figures is limited the same way.
    for (const ask of asks) {
      const text = ask.kind === "scalar" ? ask.metric : ask.aql;
      const whole = ask.part.startsWith("tile:0:");
      expect(text.includes("orders.channel == 'web'"), ask.part).toBe(!whole);
    }
    // Under row rules the periods stay apart, and the filters with them.
    const ruled = planPage(asks, { ruled: () => true });
    expect(
      ruled.find((query) =>
        query.parts.some(({ part }) => part === "tile:1:current"),
      )?.aql,
    ).toContain(`: ${measure}`);
  });

  it("gives a table's column its own name, filter and total, and dates it by its metric", async () => {
    const asked: string[] = [];
    const { asks } = await pageAsks(
      context([
        {
          table: {
            rows: "orders.channel",
            dataset: "sales",
            totals: true,
            columns: [limited, ORDERS],
          },
        },
      ]),
      {
        ...lookups,
        date: (ref) => {
          asked.push(ref.metric);
          return lookups.date(ref);
        },
      },
    );
    expect(asked).toEqual(["orders"]);
    const measures = `measures { orders_channel_web: ${measure}, orders: orders } filters { ${dates} }`;
    expect(asks.map((ask) => ask.kind === "own" && ask.aql)).toEqual([
      `explore { dimensions { channel: orders.channel } ${measures} }`,
      `explore { ${measures} }`,
    ]);
    expect(asks[0]).toMatchObject({
      tableLayout: {
        fields: [
          { name: "orders.channel", alias: "channel" },
          { name: measure, alias: "orders_channel_web" },
          { name: "orders", alias: "orders" },
        ],
      },
    });
  });
});

it("plans waterfall balances and filtered movements under the page and entity filters", async () => {
  const where = [
    { field: "sales.channel", label: "Channel", values: ["retail"] },
  ];
  const waterfall = {
    count: SALES,
    steps: [
      { label: "Retail orders", terms: [{ ...ORDERS, where }] },
      { terms: [COST] },
    ],
  };
  const { asks, refused } = await pageAsks(
    context([{ waterfall }], {
      parameter: { dimension: "stores.id", value: "42" },
    }),
    {
      ...lookups,
      withheld: (ref) =>
        Promise.resolve(
          ref.metric === COST.metric
            ? new ServiceError(403, "forbidden", "Withheld")
            : null,
        ),
    },
  );
  expect(asks).toHaveLength(6);
  expect(
    asks.every(
      (ask) => ask.kind === "scalar" && ask.input?.filters.length === 2,
    ),
  ).toBe(true);
  expect(asks).toContainEqual(
    expect.objectContaining({
      metric: SALES.metric,
      range: { start: "2026-09-30", end: "2026-09-30" },
    }),
  );
  expect(
    asks.some(
      (ask) =>
        ask.kind === "scalar" &&
        ask.metric.includes("sales.channel") &&
        ask.metric.includes("retail"),
    ),
  ).toBe(true);
  expect(refused).toHaveLength(2);
  expect(refused.every((part) => part.withheld === true)).toBe(true);
});

describe("a map's heat layer", () => {
  const map = {
    points: "stores.id",
    latitude: "stores.lat",
    longitude: "stores.lon",
    metrics: [SALES],
    compare: true,
  };
  const heat = {
    points: "areas.id",
    latitude: "areas.lat",
    longitude: "areas.lon",
    label: "areas.name",
    metric: COST,
    dataset: "profit",
  };

  it("asks the heat as one more query of its own dataset, over the period alone", async () => {
    const { asks, refused } = await pageAsks(
      context([{ map: { ...map, heat } }]),
      lookups,
    );
    expect(refused).toEqual([]);
    const built = mapHeatQuery(
      { ...heat, metric: COST },
      { date: DATE, range, anonymous: false },
    );
    expect(asks.map(({ part }) => part)).toEqual([
      "map:0:current",
      "map:0:comparison",
      "map_heat:current",
    ]);
    expect(asks[2]).toEqual({
      kind: "own",
      block: "0.0",
      part: "map_heat:current",
      priority: 0,
      dataset: "profit",
      aql: built?.aql,
      limit: built?.limit,
      page_size: built?.page_size,
      input,
    });
    // The heat's query reads the same shape as the points': its places, the
    // label and the metric, heaviest first, one row past the cap.
    expect(built?.aql).toContain("areas.lat is not null");
    expect(built?.aql).toContain("measures { cost: cost }");
    expect(built?.limit).toBe(5_001);
    expect(planPage(asks, { ruled: () => false })).toHaveLength(3);
  });

  it("caps an anonymous reader's heat at a table's rows, as the points", async () => {
    const { asks } = await pageAsks(
      context([{ map: { ...map, heat } }], { anonymous: true }),
      lookups,
    );
    const limits = Object.fromEntries(
      asks.map((ask) => [ask.part, ask.kind === "own" ? ask.limit : null]),
    );
    expect(limits).toEqual({
      "map:0:current": 2_001,
      "map:0:comparison": 2_001,
      "map_heat:current": 2_001,
    });
  });

  it("reads a heat whose metric has no date without a period", async () => {
    const { asks } = await pageAsks(
      context([
        {
          map: { ...map, heat: { ...heat, metric: NODATE, dataset: "stock" } },
        },
      ]),
      lookups,
    );
    const ask = asks.find(({ part }) => part === "map_heat:current");
    expect(ask?.kind === "own" && ask.aql).not.toContain(DATE);
  });

  it("refuses the heat alone when the reader may not see its metric, and the points still read", async () => {
    const { asks, refused } = await pageAsks(
      context([
        {
          map: { ...map, heat: { ...heat, metric: HIDDEN, dataset: "secret" } },
        },
      ]),
      lookups,
    );
    expect(asks.map(({ part }) => part)).toEqual([
      "map:0:current",
      "map:0:comparison",
    ]);
    expect(refused).toMatchObject([
      { block: "0.0", part: "map_heat:current", error: { status: 403 } },
    ]);
    expect(JSON.stringify(asks)).not.toContain("secret");
  });

  it("refuses a withheld heat metric alone, and asks nothing of it", async () => {
    const refusal = new ServiceError(
      403,
      "masked_field_use",
      "The field is masked for you.",
    );
    const { asks, refused } = await pageAsks(
      context([{ map: { ...map, heat } }]),
      {
        ...lookups,
        withheld: (ref) =>
          Promise.resolve(ref.metric === COST.metric ? refusal : null),
      },
    );
    expect(JSON.stringify(asks)).not.toContain("cost");
    expect(refused).toMatchObject([
      { part: "map_heat:current", error: refusal, withheld: true },
    ]);
  });

  it("plans no heat for a map a script draws, nor for a map without one", async () => {
    const { asks } = await pageAsks(
      context([{ map: { ...map, heat, draw: "map" } }, { map }]),
      lookups,
    );
    expect(asks.map(({ part }) => part)).not.toContain("map_heat:current");
  });
});
