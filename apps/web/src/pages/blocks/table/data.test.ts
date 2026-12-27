import type * as apiClient from "../../../api/client";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ANONYMOUS_TABLE_ROWS,
  maskedColumns,
  rowFilters,
  tableCsv,
  tableQuery,
  type TableAnswer,
} from "./data";
import { filtersOfBlock } from "@metrics-book/charts/drawn-refs";
import { pageFilters } from "../../filters";
import {
  pageReadQuery,
  partSource,
  type PageReadSnapshot,
} from "../../page-read";
import { readableAliases } from "./aql";

vi.mock("../../../api/client", async (original) => {
  const module = await original<typeof apiClient>();
  return {
    ...module,
    api: module.createApi({
      baseUrl: "http://api.test",
      fetch: (request) => fetch(request),
    }),
  };
});
afterEach(() => {
  vi.unstubAllGlobals();
});

it.each([undefined, "orders.channel"])(
  "draws a planned table from its authorized column mapping without describing its dataset, record key %s",
  async (recordKey) => {
    const paths: string[] = [];
    vi.stubGlobal("fetch", (request: Request) => {
      const path = new URL(request.url).pathname;
      paths.push(path);
      if (!path.endsWith("/read"))
        throw new Error(`Unexpected request: ${path}`);
      return new Response(
        [
          JSON.stringify({
            block: "0.0",
            part: "table",
            answer: {
              result_id: "table-result",
              columns: [{ name: "row", semantic_type: "text" }],
              result: { fields: ["row"], records: [["web"]] },
              next_cursor: null,
              table_layout: {
                dataset: "sales",
                key: "orders.channel",
                fields: [{ name: "orders.channel", alias: "row" }],
              },
            },
          }),
          JSON.stringify({ done: true, queries: 1 }),
        ].join("\n"),
        { headers: { "content-type": "application/x-ndjson" } },
      );
    });
    const client = new QueryClient();
    const viewer = "person:p-1";
    const options = pageReadQuery("sales/overview", {}, null, viewer);
    const filters = pageFilters(
      [],
      {},
      { today: "2026-11-24", weekStarts: "monday" },
    );
    // The first load, then a reload: a new read generation each time.
    for (let load = 0; load < 2; load++) {
      const { generation } = await client.query({ ...options, staleTime: 0 });
      const source = partSource(
        { read: { key: options.queryKey, generation }, block: "0.0" },
        "table",
      );
      const table = await client.query(
        tableQuery(
          { rows: "orders.channel", dataset: "sales" },
          filters,
          null,
          recordKey,
          viewer,
          undefined,
          source,
        ),
      );
      expect(table.rows).toEqual([{ "orders.channel": "web" }]);
      expect(table.key).toBe("orders.channel");
    }
    expect(paths).toEqual([
      "/api/v1/pages/sales%2Foverview/read",
      "/api/v1/pages/sales%2Foverview/read",
    ]);
  },
);

it("keeps a table's rows on a period's first day, with its plan's cells empty", async () => {
  const metrics = ["orders", "plan_orders", "plan_variance_of_orders"];
  vi.stubGlobal("fetch", () =>
    Promise.resolve(
      new Response(
        [
          // As the read plans it that day: the plan is in no query of the table.
          JSON.stringify({
            block: "0.0",
            part: "table",
            answer: {
              result_id: "table-result",
              columns: [
                { name: "row", semantic_type: "text" },
                { name: "orders", semantic_type: "number" },
              ],
              result: { fields: ["row", "orders"], records: [["web", 7]] },
              next_cursor: null,
              table_layout: {
                dataset: "sales",
                key: "orders.channel",
                fields: [
                  { name: "orders.channel", alias: "row" },
                  { name: "orders", alias: "orders" },
                ],
              },
            },
          }),
          JSON.stringify({ done: true, queries: 1 }),
        ].join("\n"),
        { headers: { "content-type": "application/x-ndjson" } },
      ),
    ),
  );
  const client = new QueryClient();
  const viewer = "person:p-1";
  const inputs = {
    rows: "orders.channel",
    dataset: "sales",
    columns: metrics.map((metric) => ({ metric, dataset: "sales" })),
  };
  const options = pageReadQuery("sales/overview", {}, null, viewer);
  const { generation } = await client.query({ ...options, staleTime: 0 });
  const table = await client.query(
    tableQuery(
      inputs,
      filtersOfBlock(
        "table",
        inputs,
        pageFilters(
          [{ name: "period", kind: "period", default: "month_to_date" }],
          {},
          { today: "2026-12-01", through: "2026-11-30", weekStarts: "monday" },
        ),
      ),
      null,
      undefined,
      viewer,
      Object.fromEntries(
        metrics.map((metric) => [
          `sales.${metric}`,
          {
            format: "#,##0",
            tags: [],
            values: { date: "orders.date" },
            label: metric,
          },
        ]),
      ),
      partSource(
        { read: { key: options.queryKey, generation }, block: "0.0" },
        "table",
      ),
    ),
  );
  expect(table.rows).toEqual([
    {
      "orders.channel": "web",
      orders: 7,
      plan_orders: null,
      plan_variance_of_orders: null,
    },
  ]);
  // Nothing is hidden from this reader, so no cell says so.
  expect(table.withheld).toBeUndefined();
});

it("reads its own query when the read leaves a keyed table out", async () => {
  const paths: string[] = [];
  const posts: unknown[] = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    paths.push(path);
    if (path.endsWith("/read"))
      return new Response(JSON.stringify({ done: true, queries: 0 }), {
        headers: { "content-type": "application/x-ndjson" },
      });
    if (path.includes("/datasets/"))
      return Response.json({
        models: [
          {
            name: "orders",
            fields: [{ name: "name" }, { name: "id", primary_key: true }],
          },
        ],
        dimensions: [],
        metrics: [],
      });
    posts.push(await request.json());
    return Response.json({
      result_id: "stored",
      columns: [],
      result: { fields: ["name", "number"], records: [["Name", "n-1"]] },
      next_cursor: null,
    });
  });
  const viewer = "person:p-1";
  const filters = pageFilters(
    [],
    {},
    { today: "2026-11-24", weekStarts: "monday" },
  );
  const inputs = {
    rows: "orders.name",
    dataset: "sales",
    link: "orders/[order]",
  };
  // Outside any page read, the table describes its dataset and reads its own.
  const alone = await new QueryClient().query(
    tableQuery(inputs, filters, null, "orders.number", viewer),
  );
  const client = new QueryClient();
  const options = pageReadQuery("sales/overview", {}, null, viewer);
  const { generation } = await client.query(options);
  const source = partSource(
    { read: { key: options.queryKey, generation }, block: "0.0" },
    "table",
  );
  paths.length = 0;
  const table = await client.query(
    tableQuery(
      inputs,
      filters,
      null,
      "orders.number",
      viewer,
      undefined,
      source,
    ),
  );
  expect(paths).toEqual(["/api/v1/datasets/sales", "/api/v1/query"]);
  expect(posts).toHaveLength(2);
  expect(posts[1]).toEqual(posts[0]);
  expect(JSON.stringify(posts[1])).toContain("orders.number");
  expect(table.rows).toEqual(alone.rows);
  expect(table.rows).toHaveLength(1);
  expect(table.key).toBe("orders.number");
});

it("shares the dataset descriptions for tables in one page read only", async () => {
  const datasets = ["sales", "stock", "orders", "returns"];
  const tables = Array.from({ length: 13 }, (_, index) => ({
    rows: "orders.channel",
    dataset: datasets[index % datasets.length],
  }));
  const described: string[] = [];
  let descriptions = Promise.withResolvers<undefined>();
  const firstDescription = Promise.withResolvers<AbortSignal>();
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path.endsWith("/read")) {
      const lines = tables.map((_, index) =>
        JSON.stringify({
          block: `0.${String(index)}`,
          part: "table",
          answer: {
            result_id: `table-${String(index)}`,
            columns: [],
            result: { fields: ["channel"], records: [[String(index)]] },
            next_cursor: null,
          },
        }),
      );
      lines.push(JSON.stringify({ done: true, queries: tables.length }));
      return new Response(lines.join("\n"), {
        headers: { "content-type": "application/x-ndjson" },
      });
    }
    if (!path.includes("/datasets/"))
      throw new Error(`Unexpected request path: ${path}`);
    described.push(path.slice(path.lastIndexOf("/") + 1));
    firstDescription.resolve(request.signal);
    await descriptions.promise;
    request.signal.throwIfAborted();
    return Response.json({
      models: [{ name: "orders", fields: [{ name: "channel" }] }],
      dimensions: [],
      metrics: [],
    });
  });
  const client = new QueryClient();
  const viewer = "person:p-1";
  const options = pageReadQuery("sales/overview", {}, null, viewer);
  const filters = pageFilters(
    [],
    {},
    { today: "2026-11-24", weekStarts: "monday" },
  );
  for (let reload = 0; reload < 2; reload++) {
    const { generation } = await client.query({ ...options, staleTime: 0 });
    const tableAt = (table: (typeof tables)[number], block: string) =>
      tableQuery(
        table,
        filters,
        null,
        undefined,
        viewer,
        undefined,
        partSource(
          { read: { key: options.queryKey, generation }, block },
          "table",
        ),
      );
    if (reload === 0) {
      const departing = tableAt(
        { rows: "orders.channel", dataset: "sales" },
        "0.departing",
      );
      const cancelled = expect(client.query(departing)).rejects.toThrow(
        "CancelledError",
      );
      const pending = client.query(
        tableAt({ rows: "orders.channel", dataset: "sales" }, "0.0"),
      );
      const requestSignal = await firstDescription.promise;
      await client.cancelQueries({ queryKey: departing.queryKey, exact: true });
      await cancelled;
      expect(requestSignal.aborted).toBe(false);
      descriptions.resolve(undefined);
      await expect(pending).resolves.toMatchObject({
        rows: [{ "orders.channel": "0" }],
      });
    } else descriptions.resolve(undefined);
    const answers = await Promise.all(
      tables.map((table, index) =>
        client.query(tableAt(table, `0.${String(index)}`)),
      ),
    );
    expect(answers.map(({ rows, key }) => ({ rows, key }))).toEqual(
      tables.map((_, index) => ({
        rows: [{ "orders.channel": String(index) }],
        key: "orders.channel",
      })),
    );
    expect(described).toEqual(datasets);
    described.length = 0;
    descriptions = Promise.withResolvers<undefined>();
  }
});

it("aborts the shared description when the last table leaves", async () => {
  const requested = Promise.withResolvers<AbortSignal>();
  const response = Promise.withResolvers<Response>();
  const fetchDataset = vi.fn((request: Request) => {
    requested.resolve(request.signal);
    return response.promise;
  });
  vi.stubGlobal("fetch", fetchDataset);
  const client = new QueryClient();
  const viewer = "person:p-1";
  const read = {
    key: pageReadQuery("sales/overview", {}, null, viewer).queryKey,
    generation: 1,
  };
  // The read ended without these keyed tables, so each describes its dataset.
  client.setQueryData<PageReadSnapshot>(read.key, {
    generation: 1,
    phase: "done",
    parts: new Map(),
    stop: null,
    queries: 0,
  });
  const filters = pageFilters(
    [],
    {},
    { today: "2026-11-24", weekStarts: "monday" },
  );
  const observe = (block: string) =>
    new QueryObserver(
      client,
      tableQuery(
        { rows: "orders.channel", dataset: "sales" },
        filters,
        null,
        "orders.id",
        viewer,
        undefined,
        partSource({ read, block }, "table"),
      ),
    ).subscribe(() => undefined);
  const leaveFirst = observe("0.0");
  const leaveLast = observe("0.1");
  try {
    const signal = await requested.promise;
    expect(fetchDataset).toHaveBeenCalledTimes(1);
    leaveFirst();
    expect(signal.aborted).toBe(false);
    leaveLast();
    expect(signal.aborted).toBe(true);
  } finally {
    leaveFirst();
    leaveLast();
    response.resolve(
      Response.json({ models: [], dimensions: [], metrics: [] }),
    );
  }
});

it.each([undefined, "orders.id"])(
  "queries the row and stable key with the range and entity filters, then reads the same stored result's next page with key %s",
  async (recordKey) => {
    const requests: Request[] = [];
    vi.stubGlobal("fetch", (request: Request) => {
      requests.push(request);
      const path = new URL(request.url).pathname;
      if (path.includes("/datasets/"))
        return Promise.resolve(
          Response.json({
            models: [
              {
                name: "orders",
                fields: [{ name: "name" }, { name: "id", primary_key: true }],
              },
            ],
            dimensions: [],
          }),
        );
      if (path.includes("/metrics/"))
        return Promise.resolve(
          Response.json({
            format: "€#,##0.00",
            values: { date: "orders.date" },
          }),
        );
      const nextPage = path.includes("query-results");
      return Promise.resolve(
        Response.json({
          result_id: "stored",
          columns: [],
          result: {
            fields: ["name", "id", "sales", "profit"],
            records: [["Name", nextPage ? "b" : "a", "20", "5"]],
          },
          next_cursor: nextPage ? null : "next",
        }),
      );
    });
    const client = new QueryClient();
    const filters = pageFilters(
      [],
      {},
      { today: "2026-11-24", weekStarts: "monday" },
    );
    const answer = await client.query(
      tableQuery(
        {
          rows: "orders.name",
          columns: [
            { metric: "sales", dataset: "shop" },
            { metric: "profit", dataset: "shop" },
          ],
        },
        filters,
        { name: "name", dimension: "orders.id", value: "a" },
        recordKey,
      ),
    );
    expect(answer.rows).toEqual([
      { "orders.name": "Name", "orders.id": "a", sales: "20", profit: "5" },
      { "orders.name": "Name", "orders.id": "b", sales: "20", profit: "5" },
    ]);
    expect(answer.csv).toBe("/api/v1/query-results/stored.csv");
    const body: unknown = await requests
      .find((request) => request.method === "POST")
      ?.json();
    expect(body).toMatchObject({
      dataset: "shop",
      aql: `explore { dimensions { name: orders.name, id: orders.id } measures { sales: sales, profit: profit } filters { orders.date >= @2026-11-01, orders.date <= @2026-11-24 } }`,
      input: { filters: [{ field: "orders.id", values: ["a"] }] },
    });
    expect(JSON.stringify(body)).toContain("id: orders.id");
    expect(JSON.stringify(body)).toContain(
      `orders.date >= @${filters.range.start}`,
    );
    expect(requests.at(-1)?.url).toContain("query-results/stored?cursor=next");
  },
);

it.each([false, true])(
  "sends the exact sales/overview Orders query with local controls active: %s",
  async (controls) => {
    const requests: Request[] = [];
    vi.stubGlobal("fetch", (request: Request) => {
      requests.push(request);
      const path = new URL(request.url).pathname;
      if (path.endsWith("/catalog/tree"))
        return Promise.resolve(
          Response.json({ datasets: [{ name: "ecommerce_sales" }] }),
        );
      if (path.includes("/datasets/"))
        return Promise.resolve(
          Response.json({
            models: [
              {
                name: "fct_orders_base__orders",
                fields: [
                  { name: "order_number" },
                  { name: "order_id", primary_key: true },
                  { name: "fulfillment_status" },
                ],
              },
            ],
            dimensions: [],
          }),
        );
      if (path.includes("/metrics/"))
        return Promise.resolve(
          Response.json({
            format: "€#,##0.00",
            values: { date: "dim_ecommerce_high_level__dates.calendar_date" },
          }),
        );
      return Promise.resolve(
        Response.json({
          result_id: "orders",
          columns: [],
          result: {
            fields: [
              "order_number",
              "fulfillment_status",
              "order_id",
              "total_net_sales_excl_vat",
            ],
            records: [[7423, "", "ord_0006423", "87.7954"]],
          },
          next_cursor: null,
        }),
      );
    });
    const prefix = "table.fct_orders_base__orders.order_number.";
    const filters = pageFilters(
      [],
      controls
        ? {
            [`${prefix}search`]: "ord_0000001",
            [`${prefix}segment`]: "fulfillment_status:fulfilled",
            [`${prefix}sort`]: "total_net_sales_excl_vat",
            [`${prefix}direction`]: "desc",
          }
        : {},
      { today: "2026-11-24", weekStarts: "monday" },
    );
    const client = new QueryClient();
    const answer = await client.query(
      tableQuery(
        {
          rows: "fct_orders_base__orders.order_number",
          columns: [
            "fulfillment_status",
            { metric: "total_net_sales_excl_vat", bar: true },
            { record: "order_note", show: "latest" },
          ],
          segments: {
            fulfillment_status: ["unfulfilled", "partial", "fulfilled"],
          },
          search: true,
          link: "sales/orders/[order_number]",
          actions: ["add_order_note"],
        },
        filters,
        null,
        "fct_orders_base__orders.order_id",
      ),
    );
    expect(answer.behind).toMatchObject({
      groups: [
        "fct_orders_base__orders.order_number",
        "fulfillment_status",
        "fct_orders_base__orders.order_id",
      ],
      blank: ["fulfillment_status"],
    });
    expect(answer.formats).toEqual({ total_net_sales_excl_vat: "€#,##0.00" });
    expect(answer.rows).toEqual([
      {
        "fct_orders_base__orders.order_number": 7423,
        fulfillment_status: "",
        "fct_orders_base__orders.order_id": "ord_0006423",
        total_net_sales_excl_vat: "87.7954",
      },
    ]);
    const posts = requests.filter((request) => request.method === "POST");
    expect(posts).toHaveLength(1);
    expect(await posts[0]?.json()).toEqual({
      dataset: "ecommerce_sales",
      aql: "dimension fct_orders_base__orders.page_segment_fulfillment_status = coalesce(fct_orders_base__orders.fulfillment_status, '');\nexplore { dimensions { order_number: fct_orders_base__orders.order_number, fulfillment_status: fct_orders_base__orders.page_segment_fulfillment_status, order_id: fct_orders_base__orders.order_id } measures { total_net_sales_excl_vat: total_net_sales_excl_vat } filters { dim_ecommerce_high_level__dates.calendar_date >= @2026-11-01, dim_ecommerce_high_level__dates.calendar_date <= @2026-11-24 } }",
      limit: 50_000,
      page_size: 1000,
      input: { filters: [], conditions: [], sorts: [], dateDrills: [] },
    });
  },
);

it("groups a read-only report by its declared dimension without adding individual order IDs", async () => {
  const requests: Request[] = [];
  vi.stubGlobal("fetch", (request: Request) => {
    requests.push(request);
    const path = new URL(request.url).pathname;
    if (path.includes("/datasets/"))
      return Promise.resolve(
        Response.json({
          models: [
            {
              name: "orders",
              fields: [{ name: "channel" }, { name: "id", primary_key: true }],
            },
          ],
          dimensions: [],
        }),
      );
    if (path.includes("/metrics/"))
      return Promise.resolve(Response.json({ format: "#,##0", values: null }));
    return Promise.resolve(
      Response.json({
        result_id: "grouped",
        columns: [],
        result: {
          fields: ["channel", "orders_count"],
          records: [["Retail", 42]],
        },
        next_cursor: null,
      }),
    );
  });
  const client = new QueryClient();
  const filters = pageFilters(
    [],
    {},
    { today: "2026-11-24", weekStarts: "monday" },
  );
  const answer = await client.query(
    tableQuery(
      {
        rows: "orders.channel",
        columns: [{ metric: "orders_count", dataset: "shop" }],
      },
      filters,
      null,
    ),
  );
  expect(answer.key).toBe("orders.channel");
  expect(answer.rows).toEqual([
    { "orders.channel": "Retail", orders_count: 42 },
  ]);
  const body: unknown = await requests
    .find((request) => request.method === "POST")
    ?.json();
  expect(body).toMatchObject({
    aql: "explore { dimensions { channel: orders.channel } measures { orders_count: orders_count }  }",
  });
});

it.each([
  ["anonymous", ANONYMOUS_TABLE_ROWS + 1, ANONYMOUS_TABLE_ROWS + 1, true],
  ["anonymous", ANONYMOUS_TABLE_ROWS + 1, ANONYMOUS_TABLE_ROWS, false],
  ["anonymous", ANONYMOUS_TABLE_ROWS + 1, 3, false],
  ["person:p-1", 50_000, ANONYMOUS_TABLE_ROWS + 1, false],
] as const)(
  "asks %s for at most %i rows and marks %i rows cut: %s",
  async (viewer, limit, count, capped) => {
    const requests: Request[] = [];
    vi.stubGlobal("fetch", (request: Request) => {
      requests.push(request);
      const path = new URL(request.url).pathname;
      if (path.endsWith("/catalog/tree"))
        return Promise.resolve(Response.json({ datasets: [{ name: "shop" }] }));
      if (path.includes("/datasets/"))
        return Promise.resolve(
          Response.json({
            models: [
              {
                name: "orders",
                fields: [{ name: "id", primary_key: true }],
              },
            ],
            dimensions: [],
          }),
        );
      return Promise.resolve(
        Response.json({
          result_id: "orders",
          columns: [],
          result: {
            fields: ["id"],
            records: Array.from({ length: count }, (_, index) => [index]),
          },
          next_cursor: null,
        }),
      );
    });
    const answer = await new QueryClient().query(
      tableQuery(
        { rows: "orders.id", columns: [] },
        pageFilters([], {}, { today: "2026-11-24", weekStarts: "monday" }),
        null,
        undefined,
        viewer,
      ),
    );
    const body = (await requests
      .find((request) => request.method === "POST")
      ?.json()) as { limit: number; aql: string };
    expect(body.limit).toBe(limit);
    expect(body.aql.includes("sorts { id desc }")).toBe(viewer === "anonymous");
    expect(answer.capped).toBe(capped);
    expect(answer.rows).toHaveLength(
      capped ? ANONYMOUS_TABLE_ROWS : Math.min(count, limit),
    );
    expect(answer.data.rows).toHaveLength(answer.rows.length);
  },
);

it("shows the first 2,000 comparison-only groups of a clipped anonymous table", async () => {
  const records = Array.from({ length: ANONYMOUS_TABLE_ROWS + 1 }, (_, i) => [
    String(i),
    50,
  ]);
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path.includes("/datasets/"))
      return Response.json({
        models: [
          { name: "shops", fields: [{ name: "id", primary_key: true }] },
        ],
        dimensions: [],
      });
    if (path.includes("/metrics/"))
      return Response.json({
        tags: ["unit:count", "rollup:sum"],
        format: "#,##0",
        values: { date: "days.day" },
      });
    const { aql } = (await request.json()) as { aql: string };
    return Response.json({
      result_id: "rows",
      columns: [
        { name: "id", semantic_type: "text" },
        { name: "volume", semantic_type: "number" },
      ],
      result: {
        fields: ["id", "volume"],
        records: aql.includes("2026-09-01") ? records : [],
      },
      next_cursor: null,
    });
  });
  const filters = pageFilters(
    [],
    {},
    { today: "2026-11-24", weekStarts: "monday" },
  );
  const answer = await new QueryClient().query(
    tableQuery(
      {
        dataset: "sales",
        rows: "shops.id",
        columns: [{ metric: "volume", dataset: "sales", change: "number" }],
      },
      {
        ...filters,
        range: { start: "2026-10-01", end: "2026-10-31" },
        comparison: { start: "2026-09-01", end: "2026-09-30" },
      },
      null,
      undefined,
      "anonymous",
    ),
  );
  expect(answer.capped).toBe(true);
  expect(answer.rows).toHaveLength(ANONYMOUS_TABLE_ROWS);
  expect(answer.rows[0]).toMatchObject({
    "shops.id": "0",
    volume: 0,
    "change:volume": -50,
  });
});

/** Answers the two datasets of a joined table, and records each query sent. */
function joinedDatasets(masked: object[] = [], refused?: object, status = 403) {
  const posts: {
    dataset: string;
    aql: string;
    input: { filters: { field: string; values: unknown[] }[] };
  }[] = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path.includes("/datasets/"))
      return Response.json({
        models: [
          { name: "shops", fields: [{ name: "id", primary_key: true }] },
        ],
        dimensions: [],
      });
    if (path.includes("/metrics/"))
      return Response.json({ format: "#,##0", values: { date: "dates.date" } });
    const body = (await request.json()) as (typeof posts)[number];
    posts.push(body);
    const metric = body.dataset === "sales" ? "net_sales" : "cost";
    const total = !body.aql.includes("dimensions");
    if (total && refused !== undefined && metric === "cost")
      return Response.json(refused, { status });
    const byShop =
      metric === "net_sales"
        ? [
            ["b", "20"],
            ["=a", "10"],
          ]
        : [
            ["=a", "4"],
            ["gone", "9"],
          ];
    return Response.json({
      result_id: body.dataset,
      columns: [
        ...(total ? [] : [{ name: "id", semantic_type: "text" }]),
        { name: metric, semantic_type: "number" },
      ],
      result: total
        ? { fields: [metric], records: [[metric === "cost" ? "13" : "30"]] }
        : { fields: ["id", metric], records: byShop },
      next_cursor: null,
      ...(masked.length > 0 && { masked_fields: masked }),
    });
  });
  return posts;
}
const joinedTable = (totals: boolean | "rows", inputs: object = {}) =>
  tableQuery(
    {
      ...inputs,
      rows: "shops.id",
      dataset: "sales",
      columns: [
        { metric: "net_sales", dataset: "sales" },
        { metric: "cost", dataset: "costs" },
      ],
      totals,
    },
    pageFilters([], {}, { today: "2026-11-24", weekStarts: "monday" }),
    null,
    undefined,
    "person:p-1",
  );

it("joins each other dataset's columns on the row key and reads one total per dataset", async () => {
  const posts = joinedDatasets();
  const answer = await new QueryClient().query(joinedTable(true));
  expect(
    posts.map(({ dataset, aql }) => [dataset, aql.includes("dimensions")]),
  ).toEqual(
    expect.arrayContaining([
      ["sales", true],
      ["costs", true],
      ["sales", false],
      ["costs", false],
    ]),
  );
  expect(posts).toHaveLength(4);
  for (const { aql } of posts)
    expect(aql).toContain("dates.date >= @2026-11-01");
  expect(answer.rows).toEqual([
    { "shops.id": "b", net_sales: "20", cost: null },
    { "shops.id": "=a", net_sales: "10", cost: "4" },
  ]);
  expect(answer.data.rows).toEqual([
    ["b", "20", null],
    ["=a", "10", "4"],
  ]);
  expect(answer.totals).toEqual({ net_sales: "30", cost: "13" });
  // The server holds no joined result, so the rows make the one file.
  expect(answer.csv).toBeNull();
  expect(tableCsv(answer)).toBe(
    "id,net_sales,cost\r\nb,20,\r\n'=a,10,4\r\nTotal,30,13\r\n",
  );
});

it.each([true, "rows"] as const)(
  "reads a table with period: false without dates, its totals over %s too",
  async (totals) => {
    const posts = joinedDatasets();
    await new QueryClient().query(joinedTable(totals, { period: false }));
    expect(posts).toHaveLength(4);
    for (const { aql } of posts) expect(aql).not.toMatch(/filters|dates/u);
  },
);

it("totals the shown rows by each dataset's query narrowed to their keys, once they are read", async () => {
  const posts = joinedDatasets();
  const answer = await new QueryClient().query(joinedTable("rows"));
  expect(posts).toHaveLength(4);
  // The two row queries go first: the totals need their keys.
  expect(posts.slice(0, 2).every(({ aql }) => aql.includes("dimensions"))).toBe(
    true,
  );
  const totals = posts.slice(2);
  expect(totals.map(({ dataset }) => dataset).sort()).toEqual([
    "costs",
    "sales",
  ]);
  for (const { aql, input } of totals) {
    expect(aql).not.toContain("dimensions");
    expect(aql).toContain("dates.date >= @2026-11-01");
    // The keys are data in the page's input, never AQL text.
    expect(aql).not.toContain("=a");
    expect(input.filters).toEqual([
      { field: "shops.id", operator: "is", values: ["b", "=a"] },
    ]);
  }
  expect(answer.totals).toEqual({ net_sales: "30", cost: "13" });
  expect(answer.totalsOf).toBe(2);
  expect(answer.totalsMissing).toBeUndefined();
  expect(tableCsv(answer)).toBe(
    "id,net_sales,cost\r\nb,20,\r\n'=a,10,4\r\nTotal of 2 rows,30,13\r\n",
  );
});

it("shows no total of the shown rows, and says why, when their key is masked", async () => {
  const posts = joinedDatasets([{ field: "id", tag: "pii", mask: "sha256" }]);
  const answer = await new QueryClient().query(joinedTable("rows"));
  expect(posts).toHaveLength(2);
  expect(answer.totals).toBeUndefined();
  expect(answer.totalsMissing).toContain("masked");
  expect(tableCsv(answer)).not.toContain("Total");
});

it("keeps the shown rows when the query of their total is refused, and says why", async () => {
  joinedDatasets([], {
    code: "row_rule_unprovable",
    message: "The row rule could not be proved.",
  });
  const answer = await new QueryClient().query(joinedTable("rows"));
  expect(answer.rows).toHaveLength(2);
  expect(answer.totals).toBeUndefined();
  expect(answer.totalsMissing).toBe(
    "No total of these rows: The row rule could not be proved.",
  );
  joinedDatasets([], {
    code: "policy_tags.lineage_untagged",
    message: "Field sales.net reaches a tag it does not declare.",
  });
  expect(
    (await new QueryClient().query(joinedTable("rows"))).totalsMissing,
  ).toBe(
    "No total of these rows: Locked until your data team confirms who may see this data.",
  );
  joinedDatasets([], { code: "unavailable", message: "Try again." }, 503);
  await expect(
    new QueryClient().query(joinedTable("rows")),
  ).rejects.toMatchObject({ status: 503 });
});

it("reads no total unless the table asks for one", async () => {
  const posts = joinedDatasets();
  const answer = await new QueryClient().query(joinedTable(false));
  expect(posts).toHaveLength(2);
  expect(answer.totals).toBeUndefined();
});

it("refuses to join rows on a key masked to a value they share", async () => {
  joinedDatasets([{ field: "id", tag: "pii", mask: "last4" }]);
  await expect(
    new QueryClient({ defaultOptions: { queries: { retry: false } } }).query(
      joinedTable(false),
    ),
  ).rejects.toThrow("mask");
});

it("reads an unnamed table from the first dataset holding its label, passing over one the reader may not see", async () => {
  const requests: Request[] = [];
  const fields = (extra: string[]) => ({
    models: [
      {
        name: "orders",
        fields: [
          { name: "id", primary_key: true },
          ...extra.map((name) => ({ name })),
        ],
      },
    ],
    dimensions: [],
  });
  vi.stubGlobal("fetch", (request: Request) => {
    requests.push(request);
    const path = new URL(request.url).pathname;
    if (path.endsWith("/catalog/tree"))
      return Promise.resolve(
        Response.json({
          datasets: [
            { name: "broken" },
            { name: "plain" },
            { name: "named" },
            { name: "later" },
          ],
        }),
      );
    if (path.endsWith("/datasets/broken"))
      return Promise.resolve(new Response("{}", { status: 403 }));
    if (path.endsWith("/datasets/plain"))
      return Promise.resolve(Response.json(fields([])));
    if (path.includes("/datasets/"))
      return Promise.resolve(Response.json(fields(["title"])));
    return Promise.resolve(
      Response.json({
        result_id: "orders",
        columns: [],
        result: { fields: ["id"], records: [] },
        next_cursor: null,
      }),
    );
  });
  await new QueryClient().query(
    tableQuery(
      { rows: "orders.id", label: "orders.title", columns: [] },
      pageFilters([], {}, { today: "2026-11-24", weekStarts: "monday" }),
      null,
      undefined,
      "person:p-1",
    ),
  );
  const paths = requests.map((request) => new URL(request.url).pathname);
  expect(paths.some((path) => path.endsWith("/datasets/later"))).toBe(false);
  const post = requests.find((request) => request.method === "POST");
  expect(((await post?.json()) as { dataset: string }).dataset).toBe("named");
});

it.each([
  [404, "is", true],
  [500, "is not", false],
  [503, "is not", false],
])(
  "an unnamed table's dataset answering %i %s passed over",
  async (status, _verb, passedOver) => {
    vi.stubGlobal("fetch", (request: Request) => {
      const path = new URL(request.url).pathname;
      if (path.endsWith("/catalog/tree"))
        return Promise.resolve(
          Response.json({ datasets: [{ name: "first" }, { name: "second" }] }),
        );
      if (path.endsWith("/datasets/first"))
        return Promise.resolve(new Response("{}", { status }));
      if (path.includes("/datasets/"))
        return Promise.resolve(
          Response.json({
            models: [
              { name: "orders", fields: [{ name: "id", primary_key: true }] },
            ],
            dimensions: [],
          }),
        );
      return Promise.resolve(
        Response.json({
          result_id: "orders",
          columns: [],
          result: { fields: ["id"], records: [] },
          next_cursor: null,
        }),
      );
    });
    const answer = new QueryClient().query(
      tableQuery(
        { rows: "orders.id", columns: [] },
        pageFilters([], {}, { today: "2026-11-24", weekStarts: "monday" }),
        null,
        undefined,
        "person:p-1",
      ),
    );
    if (passedOver) await expect(answer).resolves.toBeDefined();
    else await expect(answer).rejects.toMatchObject({ status });
  },
);

it("breaks ties on every other dimension when an anonymous table is cut", async () => {
  const requests: Request[] = [];
  vi.stubGlobal("fetch", (request: Request) => {
    requests.push(request);
    const path = new URL(request.url).pathname;
    if (path.endsWith("/catalog/tree"))
      return Promise.resolve(Response.json({ datasets: [{ name: "shop" }] }));
    if (path.includes("/datasets/"))
      return Promise.resolve(
        Response.json({
          models: [
            {
              name: "orders",
              fields: [{ name: "channel" }, { name: "id", primary_key: true }],
            },
          ],
          dimensions: [],
        }),
      );
    return Promise.resolve(
      Response.json({
        result_id: "orders",
        columns: [],
        result: { fields: ["channel", "id"], records: [] },
        next_cursor: null,
      }),
    );
  });
  await new QueryClient().query(
    tableQuery(
      {
        rows: "orders.channel",
        columns: ["orders.channel"],
        link: "orders/[channel]",
      },
      pageFilters([], {}, { today: "2026-11-24", weekStarts: "monday" }),
      null,
      undefined,
      "anonymous",
    ),
  );
  const body = (await requests
    .find((request) => request.method === "POST")
    ?.json()) as { aql: string };
  expect(body.aql).toContain("sorts { id desc, channel asc }");
});

it("runs an unsigned table's query and its pages inside the Page read allowance", async () => {
  const release = Promise.withResolvers<undefined>();
  let active = 0;
  let peak = 0;
  let queries = 0;
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path.includes("/datasets/"))
      return Response.json({
        models: [
          {
            name: "orders",
            fields: [
              { name: "name" },
              { name: "channel" },
              { name: "country" },
            ],
          },
        ],
        dimensions: [],
      });
    if (path.includes("/metrics/"))
      return Response.json({ format: "#,##0", values: {} });
    const page = path.includes("query-results");
    if (!page) {
      queries++;
      active++;
      peak = Math.max(peak, active);
      await release.promise;
    }
    // The stored page is read inside the same allowance as its query.
    if (page) active--;
    return Response.json({
      result_id: "stored",
      columns: [],
      result: { fields: ["d0", "m0"], records: [["Name", "1"]] },
      next_cursor: page ? null : "next",
    });
  });
  const client = new QueryClient();
  const filters = pageFilters(
    [],
    {},
    { today: "2026-11-24", weekStarts: "monday" },
  );
  const tables = Promise.all(
    ["orders.name", "orders.channel", "orders.country"].map((rows) =>
      client.query(
        tableQuery(
          { rows, columns: [{ metric: "sales", dataset: "shop" }] },
          filters,
          null,
          undefined,
          "anonymous",
        ),
      ),
    ),
  );
  try {
    await vi.waitFor(() => {
      expect(queries).toBe(2);
    });
    // A third table waits for a free read, not for another slot on the API.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(queries).toBe(2);
  } finally {
    release.resolve(undefined);
    await tables;
  }
  expect(queries).toBe(3);
  expect(peak).toBe(2);
});

it("names each output after its field and numbers a name used twice", () => {
  expect(
    readableAliases([
      "fct_orders_base__orders.order",
      "order",
      "Order Number",
      "total_net_sales_excl_vat",
    ]),
  ).toEqual(["order", "order_2", "column_3", "total_net_sales_excl_vat"]);
});

it("keeps two columns of one metric apart: one query, a cell, total and CSV heading each", async () => {
  const posts: { dataset: string; aql: string }[] = [];
  const read: string[] = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path.includes("/datasets/"))
      return Response.json({
        models: [
          { name: "shops", fields: [{ name: "id", primary_key: true }] },
        ],
        dimensions: [],
      });
    if (path.includes("/metrics/")) {
      read.push(path);
      return Response.json({ format: "#,##0", values: { date: "dates.date" } });
    }
    const body = (await request.json()) as (typeof posts)[number];
    posts.push(body);
    const total = !body.aql.includes("dimensions");
    const names = ["visits", "visits_coverage_no_terms"];
    return Response.json({
      result_id: "visits",
      columns: names.map((name) => ({ name, semantic_type: "number" })),
      result: total
        ? { fields: names, records: [["30", "4"]] }
        : { fields: ["id", ...names], records: [["a", "30", "4"]] },
      next_cursor: null,
    });
  });
  const measure = "visits | where(visits.coverage == 'no_terms')";
  const answer = await new QueryClient().query(
    tableQuery(
      {
        rows: "shops.id",
        dataset: "sales",
        columns: [
          { metric: "visits", dataset: "sales" },
          {
            metric: "visits",
            dataset: "sales",
            label: "Uncovered visits",
            where: [
              {
                field: "visits.coverage",
                label: "Coverage",
                values: ["no_terms"],
              },
            ],
          },
        ],
        totals: true,
      },
      pageFilters([], {}, { today: "2026-11-24", weekStarts: "monday" }),
      null,
      undefined,
      "person:p-1",
    ),
  );
  expect(posts).toHaveLength(2);
  for (const { aql } of posts)
    expect(aql).toContain(
      `measures { visits: visits, visits_coverage_no_terms: ${measure} }`,
    );
  // Its format and date come from the governed metric, never a name of its own.
  expect(new Set(read)).toEqual(new Set(["/api/v1/metrics/sales.visits"]));
  expect(answer.rows).toEqual([
    { "shops.id": "a", visits: "30", [measure]: "4" },
  ]);
  expect(answer.totals).toEqual({ visits: "30", [measure]: "4" });
  expect(answer.formats).toEqual({ visits: "#,##0", [measure]: "#,##0" });
  expect(tableCsv(answer)).toBe(
    "id,visits,visits_coverage_no_terms\r\na,30,4\r\nTotal,30,4\r\n",
  );
});

describe("the filters behind one table row", () => {
  const behind = {
    dataset: "shop",
    dates: {},
    groups: ["shop.product", "shop.status", "shop.owner"],
    blank: ["shop.status", "shop.owner"],
  };
  const row = (product: string | null, status: string, owner = "ann") => ({
    "shop.product": product,
    "shop.status": status,
    "shop.owner": owner,
  });
  const filtersOf = (
    rows: TableAnswer["rows"],
    rest: Partial<TableAnswer> = {},
    dataset?: string,
  ) =>
    rowFilters(
      rows[0] ?? {},
      {
        rows,
        key: "shop.product",
        capped: false,
        types: {},
        formats: {},
        csv: null,
        data: { columns: [], rows: [] },
        behind,
        ...rest,
      },
      dataset,
    );
  const is = (field: string, value: string) => ({
    field,
    operator: "is",
    values: [value],
  });

  it("are every dimension it was grouped by where its key repeats", () => {
    const every = [
      is("shop.product", "p1"),
      is("shop.status", "new"),
      is("shop.owner", "ann"),
    ];
    const rows = [row("p1", "new"), row("p1", "old")];
    expect(filtersOf(rows)).toEqual(every);
    // A cut table may have left the key's other rows out.
    expect(filtersOf([row("p1", "new")], { capped: true })).toEqual(every);
    // Another dataset's numbers are read by the key alone.
    expect(filtersOf(rows, {}, "stock")).toEqual([is("shop.product", "p1")]);
  });

  it("compare the keys once for all the cells of an answer", () => {
    let reads = 0;
    const rows = ["p1", "p2", "p3"].map((product) => {
      const read: TableAnswer["rows"][number] = row(null, "new");
      return Object.defineProperty(read, "shop.product", {
        get: () => {
          reads++;
          return product;
        },
      });
    });
    const answer: TableAnswer = {
      rows,
      key: "shop.product",
      capped: false,
      types: {},
      formats: {},
      csv: null,
      data: { columns: [], rows: [] },
      behind,
    };
    for (const each of rows)
      expect(rowFilters(each, answer, undefined)).toHaveLength(1);
    // Each key once to compare them, and once for its own filter.
    expect(reads).toBe(2 * rows.length);
  });

  it("are its key where no other row has it, an empty one included", () => {
    expect(filtersOf([row("p1", ""), row("p2", "")])).toEqual([
      is("shop.product", "p1"),
    ]);
    expect(filtersOf([row(null, "")])).toEqual([
      { field: "shop.product", operator: "is_null" },
    ]);
  });

  it("are none where one of them cannot be said exactly", () => {
    // Null and blank are one segment, which no one filter finds.
    expect(filtersOf([row("p1", ""), row("p1", "new")])).toBeNull();
    const rows = [row("p1", "new"), row("p1", "old")];
    expect(filtersOf(rows, { types: { "shop.owner": "datetime" } })).toBeNull();
    expect(filtersOf(rows, { behind: undefined })).toBeNull();
  });
});

it("says which columns stand short by their kind and largest number, and keeps every number whole in the CSV", async () => {
  const records = {
    // A decimal the warehouse writes as text, beside a small one.
    net_sales: ["9025535.40", "3286"],
    // An amount for each visit is read for its own digits, however large.
    cost_per_visit: ["12000", "14000"],
    contract_days: ["20000", "365"],
    // Under 10,000 throughout, so its larger total does not shorten it.
    orders: ["9870", null],
  };
  const tags: Record<string, string[]> = {
    net_sales: ["unit:money", "rollup:sum"],
    cost_per_visit: ["unit:money", "rollup:ratio"],
    contract_days: ["unit:duration", "rollup:sum"],
    orders: ["unit:count", "rollup:sum"],
  };
  const names = Object.keys(records) as (keyof typeof records)[];
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path.includes("/datasets/"))
      return Response.json({
        models: [
          { name: "shops", fields: [{ name: "id", primary_key: true }] },
        ],
        dimensions: [],
      });
    const metric = names.find((name) => path.includes(name));
    if (metric !== undefined)
      return Response.json({ tags: tags[metric], format: "#,##0" });
    const { aql } = (await request.json()) as { aql: string };
    const total = !aql.includes("dimensions");
    return Response.json({
      result_id: "rows",
      columns: [
        ...(total ? [] : [{ name: "id", semantic_type: "text" }]),
        ...names.map((name) => ({ name, semantic_type: "number" })),
      ],
      result: {
        fields: [...(total ? [] : ["id"]), ...names],
        records: total
          ? [["9028821.40", "12100", "20365", "19870"]]
          : ["a", "b"].map((id, row) => [
              id,
              ...names.map((name) => records[name][row] ?? null),
            ]),
      },
      next_cursor: null,
    });
  });
  const answer = await new QueryClient().query(
    tableQuery(
      {
        dataset: "sales",
        rows: "shops.id",
        columns: names.map((metric) => ({ metric, dataset: "sales" })),
        totals: true,
      },
      pageFilters([], {}, { today: "2026-11-24", weekStarts: "monday" }),
      null,
      undefined,
      "person:p-1",
    ),
  );
  expect(answer.short).toEqual(["net_sales"]);
  expect(tableCsv(answer)).toBe(
    [
      "id,net_sales,cost_per_visit,contract_days,orders",
      "a,9025535.40,12000,20000,9870",
      "b,3286,14000,365,",
      "Total,9028821.40,12100,20365,19870",
      "",
    ].join("\r\n"),
  );
});

it("heads a change in the CSV after the metric it belongs to, and names its last day where today is left out", () => {
  const answer = {
    rows: [
      { "orders.country": "Denmark", net_sales: 12, "change:net_sales": 0.2 },
      { "orders.country": "Malta", net_sales: 3, "change:net_sales": null },
    ],
    types: {
      "orders.country": null,
      net_sales: "number",
      "change:net_sales": "number",
    },
  };
  expect(tableCsv(answer)).toBe(
    "country,net_sales,net_sales_change\r\nDenmark,12,0.2\r\nMalta,3,\r\n",
  );
  expect(tableCsv(answer, undefined, "2026-12-22")).toBe(
    "country,net_sales,net_sales_change,complete_to\r\nDenmark,12,0.2,2026-12-22\r\nMalta,3,,2026-12-22\r\n",
  );
  const plain = { rows: [{ net_sales: 12 }], types: { net_sales: "number" } };
  expect(tableCsv(plain, undefined, "2026-12-22")).toBe("net_sales\r\n12\r\n");
});

describe("maskedColumns", () => {
  const declared = [
    { name: "shop.id" },
    { name: "sales" },
    { name: "shop.city" },
  ];
  const of = {
    declared,
    away: new Set<string>(),
    label: "shop.name",
    by: "shop.size",
    headingOf: ({ name }: { name: string }) => `Heading of ${name}`,
    partWords: "size",
  };

  it("names a masked label under the first column's heading, and a masked field of the parts under the parts' words", () => {
    expect(
      maskedColumns(["shop.city", "shop.name", "shop.size", "shop.city"], of),
    ).toEqual([
      { name: "shop.city", heading: "Heading of shop.city" },
      { name: "shop.name", heading: "Heading of shop.id" },
      { name: "shop.size", heading: "size" },
    ]);
  });

  it("names nothing it cannot place, nor a column the reader may not see", () => {
    expect(maskedColumns(["other.field"], of)).toEqual([]);
    expect(
      maskedColumns(["shop.city", "shop.name"], {
        ...of,
        away: new Set(["shop.city", "shop.id"]),
      }),
    ).toEqual([]);
    expect(maskedColumns(["shop.name"], { ...of, label: undefined })).toEqual(
      [],
    );
  });
});
