import { QueryClient } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import {
  badgeQuery,
  metricDefinition,
  optionsQuery,
  optionsSourceQuery,
  pageQuery,
  type Badge,
} from "./data";
import {
  noticeQuery,
  tileGroupQuery,
  tileQuery,
  trendQuery,
} from "./blocks/data";
import { pageFilters, rangeFilter } from "./filters";

import { customDataQuery } from "./blocks/custom/data";
import { trendData } from "./blocks/trend";
import { seriesAql } from "@metrics-book/charts/page-queries";

const COLUMNS = [
  { adhoc: true, name: "value", db_type: "DECIMAL", type: "number" },
];
const POINTS = [{ date: "2026-11-03", value: 42 }];
const BADGE: Badge = { dataset: "shop", metric: "orders" };
const FILTERS = pageFilters(
  [
    { name: "period", kind: "period", default: "month_to_date" },
    { name: "compare", kind: "compare", default: "prior_period" },
    { name: "country", kind: "dimension", dimension: "partners.country" },
  ],
  { country: "DK" },
  { today: "2026-11-24", through: "2026-11-24", weekStarts: "monday" },
);

const served = vi.hoisted(() => ({
  answer: undefined as ((request: Request) => Promise<Response>) | undefined,
}));
vi.mock("../api/client", async (importOriginal) => {
  type ClientModule = typeof import("../api/client");
  const original = await importOriginal<ClientModule>();
  return {
    ...original,
    api: original.createApi({
      baseUrl: "http://api.test",
      fetch: (request) => {
        if (served.answer === undefined) throw new Error("no answer set");
        return served.answer(request);
      },
    }),
  };
});

it.each([
  ["guides/how-the-shop-makes-money", "guides/how-the-shop-makes-money"],
  ["guides/100% complete #1?", "guides/100%25%20complete%20%231%3F"],
  ["guides/a%2Fb", "guides/a%252Fb"],
  ["guides/%2e%2e/details", "guides/%252e%252e/details"],
  ["guides/preview/details", "guides/preview/details"],
  ["overview", "overview"],
])(
  "reads renderer Page %s using the exact definition path",
  async (path, wirePath) => {
    const fetch = vi
      .fn<(request: Request) => Promise<Response>>()
      .mockResolvedValue(Response.json({ path }));
    served.answer = fetch;
    await expect(
      new QueryClient().query(pageQuery(path, "renderer")),
    ).resolves.toEqual({
      path,
    });
    const request = fetch.mock.calls[0]?.[0];
    expect(request?.method).toBe("GET");
    expect(request?.url).toBe(`http://api.test/api/v1/pages/${wirePath}`);
  },
);

it.each(["sales/../orders", "sales/preview"])(
  "rejects renderer Page %j before sending a definition request",
  async (path) => {
    const fetch = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValue(Response.json({ path }));
    served.answer = fetch;
    await expect(
      new QueryClient().query(pageQuery(path, "renderer")),
    ).rejects.toThrow("Invalid Page definition path.");
    expect(fetch).not.toHaveBeenCalled();
  },
);

it("keeps interactive Page reads distinct from the preview asset route", async () => {
  const path = "sales/preview";
  const fetch = vi
    .fn<(request: Request) => Promise<Response>>()
    .mockResolvedValue(Response.json({ path }));
  served.answer = fetch;
  await new QueryClient().query(pageQuery(path));
  expect(fetch.mock.calls[0]?.[0].url).toBe(
    "http://api.test/api/v1/pages/sales%2Fpreview",
  );
});

/** The api answers the metric's definition, then every query with one cell. */
function answer(date: string | null, countries = true) {
  const bodies: unknown[] = [];
  served.answer = async (request) => {
    if (new URL(request.url).pathname === "/api/v1/query") {
      const body: unknown = await request.json();
      bodies.push(body);
      // The comparison's points are dated in its own period.
      const sent = JSON.stringify(body);
      const date = sent.includes(`>= @${FILTERS.comparison?.start ?? "none"}`)
        ? sent.includes("month()")
          ? "2025-11-03"
          : "2026-10-06"
        : "2026-11-03";
      return Response.json({
        columns: [
          { adhoc: true, name: "value", db_type: "DECIMAL", type: "number" },
        ],
        result: JSON.stringify(body).includes("bucket:")
          ? { fields: ["bucket", "value"], records: [[date, "42"]] }
          : { fields: ["value"], records: [["42"]] },
      });
    }
    if (new URL(request.url).pathname.startsWith("/api/v1/datasets/"))
      return Response.json({
        dimensions: [],
        models: [
          { name: "orders", fields: [{ name: "channel" }] },
          ...(countries
            ? [{ name: "partners", fields: [{ name: "country" }] }]
            : []),
        ],
      });
    return Response.json({
      name: "orders",
      label: "Orders",
      format: "#,##0",
      tags: ["direction:lower_is_better"],
      values: { date },
    });
  };
  return bodies;
}

it("asks the query service for the metric over the current range and filters", async () => {
  const bodies = answer("orders.created_on");
  const value = await new QueryClient().query(badgeQuery(BADGE, FILTERS));
  expect(value).toBe(42);
  expect(bodies).toEqual([
    {
      dataset: "shop",
      aql: `explore { measures { value: orders } filters { orders.created_on >= @${FILTERS.range.start}, orders.created_on <= @${FILTERS.range.end} } }`,
      limit: 1000,
      page_size: 1000,
      input: FILTERS.input,
    },
  ]);
  expect(FILTERS.input.filters).toEqual([
    { field: "partners.country", operator: "is", values: ["DK"] },
  ]);
});

const ENTITY = {
  name: "partner",
  dimension: "partners.partner",
  value: "ecommerce",
};

it("reads a windowed month trend over its window against last year, in the text the page read plans", async () => {
  const bodies = answer("orders.created_on");
  const filters = pageFilters(
    [
      { name: "period", kind: "period", default: "month_to_date" },
      { name: "compare", kind: "compare", default: "prior_period" },
    ],
    {},
    { today: "2026-12-05", weekStarts: "monday" },
  );
  await new QueryClient().query(
    trendData(BADGE, {
      inputs: { metrics: [BADGE], grain: "month", window: 13 },
      filters,
      parameter: null,
      width: "full",
      theme: "light",
    }),
  );
  // The same ranges and text as the planner's windowed trend test
  // (apps/api/src/services/page-asks.test.ts).
  expect(bodies).toMatchObject([
    {
      aql: seriesAql(
        "orders",
        "orders.created_on",
        { start: "2025-12-01", end: "2026-12-05" },
        "month",
      ),
    },
    {
      aql: seriesAql(
        "orders",
        "orders.created_on",
        // Today is not over, so last year's line has no day for it.
        { start: "2024-12-01", end: "2025-12-04" },
        "month",
      ),
    },
  ]);
  expect(bodies).toHaveLength(2);
});

it.each(["tile", "trend", "notice"])(
  "queries %s through the service with the period, dimension and entity filters",
  async (kind) => {
    const bodies = answer("orders.created_on");
    const client = new QueryClient();
    // A week stands against the week 28 days back, a month against last year's.
    const before = kind === "tile" ? "2026-10-06" : "2025-11-03";
    if (kind === "tile") {
      expect(
        await client.query(tileQuery(BADGE, FILTERS, ENTITY, true)),
      ).toEqual({
        label: "Orders",
        format: "#,##0",
        direction: "lower",
        tags: ["direction:lower_is_better"],
        data: {
          current: { value: 42, columns: COLUMNS, rows: [["42"]] },
          comparison: { value: 42, columns: COLUMNS, rows: [["42"]] },
          spark: {
            points: POINTS,
            columns: COLUMNS,
            rows: [["2026-11-03", "42"]],
          },
        },
        value: 42,
        comparison: 42,
        spark: [{ date: "2026-11-03", value: 42 }],
        previousSpark: [{ date: before, value: 42 }],
        hero: false,
      });
    } else if (kind === "trend") {
      expect(
        await client.query(trendQuery(BADGE, FILTERS, ENTITY, "month", true)),
      ).toEqual({
        label: "Orders",
        format: "#,##0",
        direction: "lower",
        data: {
          current: {
            points: POINTS,
            columns: COLUMNS,
            rows: [["2026-11-03", "42"]],
          },
          previous: {
            points: [{ date: before, value: 42 }],
            columns: COLUMNS,
            rows: [[before, "42"]],
          },
        },
        current: [{ date: "2026-11-03", value: 42 }],
        previous: [{ date: before, value: 42 }],
      });
      expect(
        bodies.every((body) => JSON.stringify(body).includes("month()")),
      ).toBe(true);
    } else {
      expect(await client.query(noticeQuery(BADGE, FILTERS, ENTITY))).toEqual({
        format: "#,##0",
        value: 42,
        data: { value: 42, columns: COLUMNS, rows: [["42"]] },
      });
    }
    expect(bodies).toHaveLength(kind === "tile" ? 4 : kind === "trend" ? 2 : 1);
    if (kind === "tile") expect(JSON.stringify(bodies[2])).toContain("week()");
    for (const body of bodies)
      expect(body).toMatchObject({
        dataset: "shop",
        input: {
          filters: [
            ...FILTERS.input.filters,
            { field: ENTITY.dimension, operator: "is", values: [ENTITY.value] },
          ],
        },
      });
    expect(JSON.stringify(bodies[0])).toContain(
      `orders.created_on >= @${FILTERS.range.start}`,
    );
    if (kind !== "notice")
      expect(JSON.stringify(bodies[1])).toContain(
        `orders.created_on >= @${FILTERS.comparison?.start ?? "missing"}`,
      );
  },
);

it("combines only matching metric scopes and returns display-order partial results", async () => {
  type Body = { dataset: string; aql: string; input: unknown };
  const bodies: Body[] = [];
  const refs = [
    BADGE,
    { dataset: "staff", metric: "headcount" },
    { dataset: "shop", metric: "profit" },
    { dataset: "shop", metric: "shipment" },
    { dataset: "shop", metric: "dateless" },
    { dataset: "private", metric: "denied" },
  ];
  served.answer = async (request) => {
    const path = new URL(request.url).pathname;
    if (path === "/api/v1/query") {
      const payload: unknown = await request.json();
      const body = payload as Body;
      bodies.push(body);
      if (body.aql.includes("value_0: orders, value_1: profit"))
        return Response.json({
          result: { fields: ["value_1", "value_0"], records: [[null, "12"]] },
        });
      return Response.json({
        result: { fields: ["value"], records: [["7"]] },
      });
    }
    const name = path
      .slice(path.lastIndexOf("/") + 1)
      .split(".")
      .at(-1);
    if (name === "denied")
      return Response.json({ error: "not_found" }, { status: 404 });
    return Response.json({
      label: name,
      tags: [],
      format: null,
      values: {
        date:
          name === "dateless"
            ? null
            : name === "shipment"
              ? "orders.shipped_on"
              : "orders.created_on",
      },
    });
  };

  const cards = await new QueryClient().query(
    tileGroupQuery(refs, FILTERS, ENTITY, false, "person:viewer"),
  );
  expect(cards.map((card) => card.data?.value)).toEqual([
    12,
    7,
    null,
    7,
    null,
    undefined,
  ]);
  expect(cards[5]?.error).toMatchObject({ status: 404 });
  expect(bodies).toHaveLength(6);
  const grouped = bodies.filter((body) => body.aql.includes("value_0"));
  if (FILTERS.comparison === null)
    throw new Error("The test needs a comparison");
  const input = {
    ...FILTERS.input,
    filters: [
      ...FILTERS.input.filters,
      { field: ENTITY.dimension, operator: "is", values: [ENTITY.value] },
    ],
  };
  expect(grouped).toEqual(
    [FILTERS.range, FILTERS.comparison].map((range) => ({
      dataset: "shop",
      aql: `explore { measures { value_0: orders, value_1: profit } filters { ${rangeFilter("orders.created_on", range)} } }`,
      limit: 1000,
      page_size: 1000,
      input,
    })),
  );
  expect(bodies.some((body) => body.aql.includes("orders.shipped_on"))).toBe(
    true,
  );
  expect(bodies.some((body) => body.dataset === "staff")).toBe(true);
});

it("reads a limited figure beside the whole metric in one group, each with its own filter", async () => {
  const bodies: { aql: string }[] = [];
  served.answer = async (request) => {
    if (new URL(request.url).pathname !== "/api/v1/query")
      return Response.json({
        label: "Orders",
        tags: [],
        format: null,
        values: { date: "orders.created_on" },
      });
    const body = (await request.json()) as { aql: string };
    bodies.push(body);
    return Response.json(
      body.aql.includes("bucket")
        ? { columns: [], result: { fields: ["bucket", "value"], records: [] } }
        : {
            result: { fields: ["value_0", "value_1"], records: [["12", "5"]] },
          },
    );
  };
  const limited = {
    ...BADGE,
    heading: "Web orders",
    where: [{ field: "orders.channel", label: "Channel", values: ["web"] }],
  };
  const cards = await new QueryClient().query(
    tileGroupQuery([BADGE, limited], FILTERS, null, true, "person:viewer"),
  );
  expect(cards.map((card) => [card.data?.label, card.data?.value])).toEqual([
    ["Orders", 12],
    ["Web orders", 5],
  ]);
  const measure = "orders | where(orders.channel == 'web')";
  const grouped = bodies.filter(({ aql }) => aql.includes("value_0"));
  // The period and its comparison.
  expect(grouped).toHaveLength(2);
  for (const { aql } of grouped)
    expect(aql).toContain(`{ value_0: orders, value_1: ${measure} }`);
  // Each period's sparkline, of the whole metric and of the limited one.
  const series = bodies.filter(({ aql }) => aql.includes("bucket"));
  expect(series).toHaveLength(4);
  expect(
    series.filter(({ aql }) => aql.includes(`value: ${measure}`)),
  ).toHaveLength(2);
});

it.each([
  "measures_not_together",
  "measure_counts_two_ways",
  "unrelated_dimensions",
])("asks for each tile alone where the api refuses %s", async (code) => {
  const refuse = (message: string) =>
    Response.json({ error: code, message }, { status: 400 });
  served.answer = async (request) => {
    if (new URL(request.url).pathname !== "/api/v1/query")
      return Response.json({
        label: "Orders",
        tags: [],
        format: null,
        values: { date: "orders.created_on" },
      });
    const { aql } = (await request.json()) as { aql: string };
    // No query answers profit: its tile alone says so.
    if (aql.includes("value_0") || aql.includes("profit"))
      return refuse("Not together");
    return Response.json({
      columns: COLUMNS,
      result: { fields: ["value"], records: [["12"]] },
    });
  };
  const cards = await new QueryClient().query(
    tileGroupQuery(
      [BADGE, { dataset: "shop", metric: "profit" }],
      FILTERS,
      null,
      false,
      "person:viewer",
    ),
  );
  expect(cards[0]?.data?.value).toBe(12);
  expect(cards[1]?.error).toMatchObject({ kind: code });
});

it("uses permitted Page descriptors for native totals and trends without metric GETs", async () => {
  const requests: string[] = [];
  served.answer = async (request) => {
    const path = new URL(request.url).pathname;
    requests.push(path);
    if (path !== "/api/v1/query") throw new Error("Unexpected metric GET");
    const payload: unknown = await request.json();
    const { aql } = payload as { aql: string };
    expect(aql).toContain("orders.shipped_on");
    return Response.json({
      columns: [],
      result: aql.includes("bucket:")
        ? { fields: ["bucket", "value"], records: [["2026-11-03", "2"]] }
        : { fields: ["value_0", "value_1"], records: [["42", "17"]] },
    });
  };
  const projected = {
    label: "Visible orders",
    format: null,
    tags: [],
    values: { date: "orders.shipped_on" },
  };
  const filters = { ...FILTERS, comparison: null };
  const refs = [BADGE, { dataset: "shop", metric: "profit" }];
  const client = new QueryClient();
  const tiles = await client.query(
    tileGroupQuery(refs, filters, ENTITY, false, "person:viewer", [
      projected,
      projected,
    ]),
  );
  expect(tiles.map((tile) => tile.data?.value)).toEqual([42, 17]);
  const trend = await client.query(
    trendQuery(BADGE, filters, ENTITY, "week", false, {
      viewer: "person:viewer",
      metric: projected,
    }),
  );
  expect(trend.current).toEqual([{ date: "2026-11-03", value: 2 }]);
  expect(requests).toEqual(["/api/v1/query", "/api/v1/query"]);
});

it.each(["kpi_tiles", "trend", "notice"])(
  "rechecks custom %s metric definitions for each viewer",
  async (block) => {
    const client = new QueryClient();
    let current = "person:A";
    let definitions = 0;
    const dataQueries: string[] = [];
    served.answer = async (request) => {
      if (new URL(request.url).pathname !== "/api/v1/query") {
        definitions++;
        if (current === "person:B")
          return Response.json(
            { error: "not_found", message: "Unknown metric." },
            { status: 404 },
          );
        return Response.json({
          label: "Orders",
          tags: [],
          format: null,
          values: {
            date:
              current === "anonymous"
                ? "orders.public_on"
                : "orders.created_on",
          },
        });
      }
      const payload: unknown = await request.json();
      const { aql } = payload as { aql: string };
      dataQueries.push(aql);
      return Response.json({
        columns: [],
        result: aql.includes("bucket:")
          ? { fields: ["bucket", "value"], records: [["2026-11-03", "42"]] }
          : { fields: ["value"], records: [["42"]] },
      });
    };
    const props = {
      inputs:
        block === "notice"
          ? { block, metric: BADGE }
          : { block, metrics: [BADGE], annotations: false },
      filters: { ...FILTERS, comparison: null },
      parameter: null,
      width: "full",
      theme: "light",
    } as const;
    await client.query(customDataQuery(props, undefined, "person:A"));
    current = "person:B";
    await expect(
      client.query(customDataQuery(props, undefined, "person:B")),
    ).rejects.toMatchObject({ status: 404 });
    current = "anonymous";
    await client.query(customDataQuery(props, undefined, "anonymous"));
    expect(definitions).toBe(3);
    expect(dataQueries).toHaveLength(2);
    expect(dataQueries[0]).toContain("orders.created_on");
    expect(dataQueries[1]).toContain("orders.public_on");
  },
);

it("rechecks grouped tile definitions under the next viewer", async () => {
  const client = new QueryClient();
  const refs = [BADGE, { dataset: "shop", metric: "profit" }];
  const filters = { ...FILTERS, comparison: null };
  let viewer = "viewer";
  const posted: string[] = [];
  served.answer = async (request) => {
    const path = new URL(request.url).pathname;
    if (path === "/api/v1/query") {
      const payload: unknown = await request.json();
      const { aql } = payload as { aql: string };
      posted.push(aql);
      return Response.json(
        viewer === "viewer"
          ? {
              result: { fields: ["value_0", "value_1"], records: [["1", "2"]] },
            }
          : { result: { fields: ["value"], records: [["3"]] } },
      );
    }
    if (viewer === "next-person" && path.endsWith(".profit"))
      return Response.json(
        { error: "not_found", message: "Unknown metric." },
        { status: 404 },
      );
    return Response.json({
      label: viewer,
      tags: [],
      values: { date: "orders.created_on" },
    });
  };
  const previous = await client.query(
    tileGroupQuery(refs, filters, null, false, "person:viewer"),
  );
  expect(previous.map((card) => card.data?.value)).toEqual([1, 2]);
  viewer = "next-person";
  const next = await client.query(
    tileGroupQuery(refs, filters, null, false, "person:next-person"),
  );
  expect(next[0]?.data).toMatchObject({ label: "next-person", value: 3 });
  expect(next[1]?.data).toBeUndefined();
  expect(next[1]?.error).toMatchObject({ status: 404 });
  expect(posted).toHaveLength(2);
  expect(posted[1]).not.toContain("profit");
});

it.each([403, 429])(
  "handles a grouped %s without hiding allowed individual values or amplifying limits",
  async (status) => {
    const queries: string[] = [];
    served.answer = async (request) => {
      if (new URL(request.url).pathname !== "/api/v1/query")
        return Response.json({
          label: "Metric",
          tags: [],
          format: null,
          values: { date: "orders.created_on" },
        });
      const payload: unknown = await request.json();
      const { aql } = payload as { aql: string };
      queries.push(aql);
      if (aql.includes("value_0") || aql.includes("value: profit"))
        return Response.json(
          {
            error: status === 403 ? "forbidden" : "busy",
            message: "The query was refused.",
          },
          { status },
        );
      return Response.json({ result: { fields: ["value"], records: [["9"]] } });
    };
    const cards = await new QueryClient().query(
      tileGroupQuery(
        [BADGE, { dataset: "shop", metric: "profit" }],
        { ...FILTERS, comparison: null },
        null,
        false,
        "person:viewer",
      ),
    );
    if (status === 403) {
      expect(queries).toHaveLength(3);
      expect(cards[0]?.data?.value).toBe(9);
    } else {
      expect(queries).toHaveLength(1);
      expect(cards[0]?.error).toMatchObject({ status: 429 });
    }
    expect(cards[1]?.error).toMatchObject({ status });
  },
);

it("cancels an in-flight grouped tile read without falling back to singles", async () => {
  const started = Promise.withResolvers<AbortSignal>();
  let posts = 0;
  served.answer = async (request) => {
    if (new URL(request.url).pathname !== "/api/v1/query")
      return Response.json({ tags: [], values: { date: "orders.created_on" } });
    posts++;
    started.resolve(request.signal);
    return new Promise((_, reject) => {
      request.signal.addEventListener(
        "abort",
        () => {
          reject(new DOMException("Request aborted", "AbortError"));
        },
        { once: true },
      );
    });
  };

  const client = new QueryClient();
  const grouped = tileGroupQuery(
    [BADGE, { dataset: "shop", metric: "profit" }],
    { ...FILTERS, comparison: null },
    null,
    false,
    "person:viewer",
  );
  const rejected = expect(client.query(grouped)).rejects.toThrow();
  const signal = await started.promise;
  await client.cancelQueries({ queryKey: grouped.queryKey });
  await rejected;
  expect(signal.aborted).toBe(true);
  expect(posts).toBe(1);
});

it("asks nothing and shows no number when the badge's dataset lacks a filtered dimension", async () => {
  const bodies = answer("orders.created_on", false);
  expect(await new QueryClient().query(badgeQuery(BADGE, FILTERS))).toBeNull();
  expect(bodies).toEqual([]);
  // With no filter set the number is the whole metric's, as it says.
  expect(
    await new QueryClient().query(
      badgeQuery(BADGE, {
        ...FILTERS,
        input: { ...FILTERS.input, filters: [] },
      }),
    ),
  ).toBe(42);
});

it("shows no number for a metric with no date field rather than an all-time total under a range", async () => {
  const bodies = answer(null);
  const value = await new QueryClient().query(badgeQuery(BADGE, FILTERS));
  expect(value).toBeNull();
  expect(bodies).toEqual([]);
});

it.each(["tile", "notice"])(
  "leaves a dateless %s empty without querying an all-time total",
  async (kind) => {
    const bodies = answer(null);
    const client = new QueryClient();
    if (kind === "tile")
      expect(
        await client.query(tileQuery(BADGE, FILTERS, null, true)),
      ).toMatchObject({ value: null, comparison: null, spark: [] });
    else
      expect(
        await client.query(noticeQuery(BADGE, FILTERS, null)),
      ).toMatchObject({ value: null });
    expect(bodies).toEqual([]);
  },
);

it("refuses a dateless trend with the date configuration fix", async () => {
  const bodies = answer(null);
  await expect(
    new QueryClient().query(trendQuery(BADGE, FILTERS, null, "day", true)),
  ).rejects.toMatchObject({
    kind: "metric_values.unavailable",
    message:
      "Add datasets.shop.date in semantic/metric_values.yml to draw this trend.",
    detail: {
      suggestion: "Add datasets.shop.date in semantic/metric_values.yml",
    },
  });
  expect(bodies).toEqual([]);
});

it("offers the values of a model field the dataset does not list as a dimension", async () => {
  const bodies = answer(null);
  const client = new QueryClient();
  const source = await client.query(
    optionsSourceQuery("orders.channel", ["shop"]),
  );
  const list = await client.query(
    optionsQuery("orders.channel", source?.dataset),
  );
  expect(list.values).toEqual(["42"]);
  expect(JSON.stringify(bodies)).toContain(
    "dimensions { value: orders.channel }",
  );
});

it.each([
  ["true/false", "truefalse", [true, false, null], ["true", "false"], true],
  ["number", "number", ["4.50", "7"], ["4.50", "7"], true],
  // A filter may hold the day alone: nothing is proved.
  [
    "date",
    "datetime",
    ["2026-09-01T00:00:00Z"],
    ["2026-09-01T00:00:00Z"],
    false,
  ],
  ["no filter can hold", "text", ["Gym", { odd: 1 }], ["Gym"], false],
])(
  "lists %s cells as a filter holds them",
  async (_, type, cells: readonly unknown[], values, whole) => {
    served.answer = () =>
      Promise.resolve(
        Response.json({
          columns: [{ name: "value", semantic_type: type }],
          result: { fields: ["value"], records: cells.map((cell) => [cell]) },
        }),
      );
    const list = await new QueryClient().query(
      optionsQuery("venues.listed", "shop"),
    );
    expect(list).toMatchObject({ values, whole });
  },
);

it("sends at most two unsigned Page requests at once and drops canceled waiting reads", async () => {
  const release = Promise.withResolvers<undefined>();
  const requests: string[] = [];
  let active = 0;
  let peak = 0;
  served.answer = async (request) => {
    const path = new URL(request.url).pathname;
    if (path.startsWith("/api/v1/metrics/"))
      return Response.json({
        name: path.split(".").at(-1),
        label: "Orders",
        format: "#,##0",
        tags: [],
        values: { date: "orders.created_on" },
      });
    const body: unknown = await request.json();
    requests.push(JSON.stringify(body));
    active++;
    peak = Math.max(peak, active);
    await release.promise;
    active--;
    return Response.json({
      columns: COLUMNS,
      result: { fields: ["value"], records: [["42"]] },
    });
  };
  const client = new QueryClient();
  const refunds = { ...BADGE, metric: "refunds" };
  await metricDefinition(client, refunds);
  const waiting = tileQuery(refunds, FILTERS, null, false);
  const first = client.query(tileQuery(BADGE, FILTERS, null, false));
  try {
    await vi.waitFor(() => {
      expect(requests).toHaveLength(2);
    });
    const canceled = expect(client.query(waiting)).rejects.toThrow();
    await vi.waitFor(() => {
      expect(client.isFetching()).toBe(2);
    });
    await client.cancelQueries({ queryKey: waiting.queryKey });
    await canceled;
  } finally {
    release.resolve(undefined);
    await first;
  }
  expect(peak).toBe(2);
  expect(requests).toHaveLength(2);
  expect(requests.every((body) => body.includes("value: orders"))).toBe(true);
});

it("uses the bounded anonymous concurrency supplied by the API", async () => {
  const client = new QueryClient();
  client.setQueryData(["me"], { kind: "anonymous", page_read_concurrency: 4 });
  const release = Promise.withResolvers<undefined>();
  let requests = 0;
  let active = 0;
  let peak = 0;
  served.answer = async (request) => {
    if (request.method === "GET")
      return Response.json({
        name: "metric",
        label: "Metric",
        tags: [],
        values: { date: "orders.created_on" },
      });
    requests++;
    active++;
    peak = Math.max(peak, active);
    await release.promise;
    active--;
    return Response.json({
      columns: COLUMNS,
      result: { fields: ["value"], records: [["42"]] },
    });
  };
  const reads = Promise.all(
    ["one", "two", "three"].map((metric) =>
      client.query(tileQuery({ ...BADGE, metric }, FILTERS, null, false)),
    ),
  );
  try {
    await vi.waitFor(() => {
      expect(requests).toBe(4);
    });
  } finally {
    release.resolve(undefined);
    await reads;
  }
  expect(requests).toBe(6);
  expect(peak).toBe(4);
});
