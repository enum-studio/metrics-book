import { QueryClient } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { api } from "../../../api/client";
import { treeQuery, type Tree } from "../../../api/catalog";
import { metricQuery, type Metric } from "../../../catalog/metric/queries";
import { ownersQuery } from "../../../catalog/metric/ownership";
import { meQuery } from "../../../shell/theme";
import { noteDays, pageFilters, trendRanges } from "../../filters";
import { historyQuery, recordsQuery } from "../records/data";
import { record } from "../records/fixtures";
import { customDataQuery } from "./data";
import { datasetQuery, type Dataset } from "../../../catalog/dataset/queries";
import { annotationsQuery, noticeQuery, tileQuery, trendQuery } from "../data";
import { trendData, trendNotesQuery } from "../trend";
import { mapQuery } from "../map/data";

const tree: Tree = {
  bridge: null,
  domains: [],
  datasets: [],
  terms: [],
  truncated: false,
  catalog: { git_sha: "abc1234", synced_at: "2026-11-25T00:00:00Z" },
};
const links = { anchors: [], truncated: false };
const metric: Metric = {
  id: "metric:shop.sales",
  name: "sales",
  label: "Sales",
  dataset: "shop",
  defined_in: "semantic/sales.aml",
  definition: "Sales after refunds.",
  when_to_use: "Compare demand.",
  formula: "sales",
  aql: "sales",
  summary: null,
  format: null,
  tags: ["owner:commercial"],
  built_from: links,
  used_by: links,
  mentions: links,
  mentioned_by: links,
  related_terms: [],
  reports: [],
  lineage_summary: { marts: [], root_columns: [], truncated: false },
  freshness: null,
  from_template: false,
  catalog: tree.catalog,
};
const props = {
  inputs: {},
  filters: pageFilters(
    [],
    {},
    { today: "2026-11-25", through: "2026-11-25", weekStarts: "monday" },
  ),
  parameter: { name: "partner", dimension: "partners.id", value: "a" },
  width: "half",
  theme: "light",
} as const;
function clientWithCatalog() {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  });
  client.setQueryData(treeQuery.queryKey, tree);
  client.setQueryData(metricQuery("shop", "sales").queryKey, metric);
  return client;
}

/** What a script is told of a day trend that compares nothing. */
const drawnOver = {
  grain: "day",
  range: props.filters.range,
  comparison: null,
};

it("does not share nested metric results across viewer changes", async () => {
  const client = clientWithCatalog();
  const ref = { dataset: "shop", metric: "sales" };
  const tile = (value: number) => ({
    label: "Sales",
    value,
    format: null,
    direction: null,
    comparison: null,
    spark: [],
    data: {
      current: { value, columns: [], rows: [[String(value)]] },
      comparison: null,
      spark: null,
    },
  });
  const trend = (value: number) => ({
    label: "Sales",
    format: null,
    direction: null,
    current: [{ date: "2026-11-25", value }],
    previous: [],
    data: {
      current: { points: [], columns: [], rows: [[String(value)]] },
      previous: null,
    },
  });
  const notice = (value: number) => ({
    format: null,
    value,
    data: { value, columns: [], rows: [[String(value)]] },
  });
  client.setQueryData(
    noticeQuery(ref, props.filters, props.parameter).queryKey,
    notice(11),
  );
  client.setQueryData(
    tileQuery(ref, props.filters, props.parameter, false).queryKey,
    tile(11),
  );
  client.setQueryData(
    trendQuery(ref, props.filters, props.parameter, "day", false).queryKey,
    trend(11),
  );
  for (const [viewer, value] of [
    ["person:A", 11],
    ["person:B", 22],
    ["anonymous", 33],
  ] as const) {
    client.setQueryData(
      tileQuery(ref, props.filters, props.parameter, false, { viewer })
        .queryKey,
      tile(value),
    );
    client.setQueryData(
      noticeQuery(ref, props.filters, props.parameter, { viewer }).queryKey,
      notice(value),
    );
    expect(
      await client.query(
        customDataQuery(
          {
            ...props,
            inputs: { block: "notice", metric: ref },
          },
          undefined,
          viewer,
        ),
      ),
    ).toEqual({ datasets: {}, data: [notice(value)] });
    client.setQueryData(
      trendQuery(ref, props.filters, props.parameter, "day", false, { viewer })
        .queryKey,
      trend(value),
    );
    expect(
      await client.query(
        customDataQuery(
          {
            ...props,
            inputs: { block: "kpi_tiles", metrics: [ref] },
          },
          undefined,
          viewer,
        ),
      ),
    ).toEqual({ datasets: {}, data: [tile(value)] });
    expect(
      await client.query(
        customDataQuery(
          {
            ...props,
            inputs: {
              block: "trend",
              metrics: [ref],
              grain: "day",
              compare: false,
              annotations: false,
            },
          },
          undefined,
          viewer,
        ),
      ),
    ).toEqual({ datasets: {}, data: [{ ...trend(value), ...drawnOver }] });
  }
  client.clear();
});

it("does not reuse an annotation cache when drawing the public trend", async () => {
  const client = clientWithCatalog();
  const metric = { dataset: "shop", metric: "sales" };
  const trend = {
    label: "Sales",
    format: null,
    direction: null,
    current: [{ date: "2026-11-25", value: 42 }],
    previous: [],
    data: { current: { points: [], columns: [], rows: [] }, previous: null },
  };
  const signedInNotes = [
    {
      id: "note",
      text: "Signed-in note",
      date: "2026-11-25",
      to: null,
      narrow: {},
    },
  ];
  // What the page keeps beside a note stays out of a script's data.
  const keptNotes = signedInNotes.map((note) => ({
    ...note,
    author: "person-1",
    author_name: "Sam Reyes",
    fields: { text: note.text },
  }));
  const chart = {
    ...props,
    inputs: { block: "trend", metrics: [metric], grain: "day", compare: false },
  };
  client.setQueryData(
    annotationsQuery(metric, props.filters, props.parameter).queryKey,
    keptNotes,
  );
  for (const [preview, viewer] of [
    [undefined, "person:viewer"],
    ["person", "preview:person"],
    ["service_account", "preview:service_account"],
  ] as const) {
    client.setQueryData(
      trendQuery(metric, props.filters, props.parameter, "day", false, {
        viewer,
      }).queryKey,
      trend,
    );
    client.setQueryData(
      trendNotesQuery(metric, props.filters, props.parameter, viewer).queryKey,
      keptNotes,
    );
    expect(await client.query(customDataQuery(chart, preview, viewer))).toEqual(
      {
        datasets: {},
        data: [{ ...trend, ...drawnOver, annotations: signedInNotes }],
      },
    );
  }
  client.setQueryData(
    trendQuery(metric, props.filters, props.parameter, "day", false, {
      viewer: "anonymous",
    }).queryKey,
    trend,
  );
  expect(
    await client.query(customDataQuery(chart, undefined, "anonymous")),
  ).toEqual({
    datasets: {},
    data: [{ ...trend, ...drawnOver }],
  });
  expect(client.getQueryState(meQuery.queryKey)).toBeUndefined();
  expect(
    client.getQueryState(
      trendNotesQuery(metric, props.filters, props.parameter, null).queryKey,
    ),
  ).toBeUndefined();
  client.clear();
});

// The page compares with the prior period, and a trend by month with a year
// earlier: a script that names its comparison from the page's filters is wrong.
it.each([
  ["month", "prior_period", "Last year", "2025-11-01"],
  ["month", "prior_year", "Last year", "2025-11-01"],
  ["day", "prior_period", "Previous period", "2026-10-01"],
  ["day", "prior_year", "Last year", "2025-11-01"],
] as const)(
  "tells a drawing what a %s trend compares with while the page compares %s",
  async (grain, compare, name, start) => {
    const client = clientWithCatalog();
    const ref = { dataset: "shop", metric: "sales" };
    const chart = {
      ...props,
      filters: pageFilters(
        [
          { name: "period", kind: "period", default: "month_to_date" },
          { name: "compare", kind: "compare", default: "prior_period" },
        ],
        { period: "month_to_date", compare },
        { today: "2026-11-25", weekStarts: "monday" },
      ),
      inputs: {
        block: "trend",
        draw: "own_chart",
        metrics: [ref],
        grain,
        annotations: false,
      },
    };
    const ranges = trendRanges(chart.inputs, chart.filters);
    client.setQueryData(
      trendData(ref, chart, ranges, { viewer: "anonymous" }).queryKey,
      {
        label: "Sales",
        format: null,
        direction: null,
        current: [{ date: "2026-11-01", value: 42 }],
        previous: [{ date: start, value: 40 }],
        data: {
          current: { points: [], columns: [], rows: [] },
          previous: null,
        },
      },
    );
    const answer = await client.query(
      customDataQuery(chart, undefined, "anonymous"),
    );
    expect(answer.data).toEqual([
      expect.objectContaining({
        grain,
        range: ranges.range,
        comparison: { ...ranges.comparison, name },
      }),
    ]);
    expect(ranges.comparison?.start).toBe(start);
    client.clear();
  },
);

it.each(["areas", "metrics", "naming", "glossary", "metric_list", "prose"])(
  "shares the catalog reader for %s without issuing a replacement query",
  async (block) => {
    const client = clientWithCatalog();
    const result = await client.query(
      customDataQuery({
        ...props,
        inputs: { block, text: "Read [[sales]]." },
        areas: [],
        hasNaming: true,
      }),
    );
    expect(result).toEqual({
      datasets: {},
      data: { tree, areas: [], hasNaming: true, text: "Read [[sales]]." },
    });
    client.clear();
  },
);

it("shares the metric and tree readers for an equation", async () => {
  const client = clientWithCatalog();
  expect(
    await client.query(
      customDataQuery({
        ...props,
        inputs: {
          block: "equation",
          metric: { dataset: "shop", metric: "sales" },
        },
      }),
    ),
  ).toEqual({ datasets: {}, data: { metric, tree } });
  client.clear();
});

it.each(["equation", "metric_card"])(
  "hands a %s script no address, wherever the metric names one",
  async (block) => {
    const client = clientWithCatalog();
    const note = (id: string, author_name: string) => ({
      id,
      version: 1,
      key: null,
      metric: "sales",
      from: "2026-11-01",
      to: null,
      narrow: {},
      fields: { text: "Campaign." },
      author: id,
      author_name,
      attach_grain: null,
      hidden: false,
      created_at: "2026-11-01T00:00:00.000Z",
      updated_at: "2026-11-01T00:00:00.000Z",
    });
    client.setQueryData(metricQuery("shop", "sales").queryKey, {
      ...metric,
      technical_owner: "alex@example.test",
      annotations: [note("a", "alex@example.test"), note("b", "Sam Reyes")],
    });
    client.setQueryData(ownersQuery("shop.sales").queryKey, {
      owner_team: "commercial",
      owner: {
        email: "alex@example.test",
        name: "alex@example.test",
        title: "Sales lead",
      },
      follower_count: 0,
      following: false,
      can_assign: false,
    });
    const answer = await client.query(
      customDataQuery(
        {
          ...props,
          inputs: { block, metric: { dataset: "shop", metric: "sales" } },
        },
        "person",
      ),
    );
    expect(JSON.stringify(answer)).not.toContain("@example.test");
    expect(answer).toMatchObject({
      data: {
        metric: {
          annotations: [{ author_name: null }, { author_name: "Sam Reyes" }],
        },
        ...(block === "metric_card" && {
          owners: { owner: { name: null, title: "Sales lead" } },
        }),
      },
    });
    client.clear();
  },
);

it.each([
  ["person", "shop", "shop.sales"],
  ["service_account", "shop", "shop.sales"],
  [
    "person",
    "template:shop@1.2/dataset:shop",
    "template:shop@1.2/metric:shop.sales",
  ],
] as const)(
  "reads metric card ownership for %s previews of %s without requesting a session",
  async (identity, dataset, name) => {
    const client = clientWithCatalog();
    client.setQueryData(metricQuery(dataset, "sales").queryKey, metric);
    const owners = {
      owner_team: "commercial",
      owner: { email: "alex@example.test", name: "Alex", title: "Sales lead" },
      follower_count: 2,
      following: false,
      can_assign: false,
    };
    const hasProjectOwner = identity === "person" && dataset === "shop";
    const get = vi.spyOn(api, "GET");
    if (hasProjectOwner)
      client.setQueryData(ownersQuery(name).queryKey, owners);
    try {
      expect(
        await client.query(
          customDataQuery(
            {
              ...props,
              inputs: {
                block: "metric_card",
                metric: { dataset, metric: "sales" },
              },
            },
            identity,
          ),
        ),
      ).toEqual({
        datasets: {},
        data: {
          metric,
          tree,
          // The script is told who by name and title, never by address.
          owners: hasProjectOwner
            ? { ...owners, owner: { name: "Alex", title: "Sales lead" } }
            : null,
        },
      });
      expect(client.getQueryState(meQuery.queryKey)).toBeUndefined();
      if (!hasProjectOwner)
        expect(
          client.getQueryState(ownersQuery(name).queryKey),
        ).toBeUndefined();
      expect(get).not.toHaveBeenCalled();
    } finally {
      get.mockRestore();
      client.clear();
    }
  },
);

it("shares current record and history readers for the same entity key", async () => {
  const client = clientWithCatalog();
  const current = { records: [record("note1", "2026-11-25", "Current")] };
  const history = { records: [record("note1", "2026-11-24", "Earlier")] };
  client.setQueryData(
    recordsQuery("note", ["a"], "person:viewer").queryKey,
    current,
  );
  client.setQueryData(
    historyQuery("note", "note1", "person:viewer").queryKey,
    history,
  );
  expect(
    await client.query(
      customDataQuery(
        {
          ...props,
          inputs: { block: "records", type: "note", history: true },
        },
        undefined,
        "person:viewer",
      ),
    ),
  ).toEqual({
    datasets: {},
    data: { ...current, history: { note1: history } },
  });
  client.clear();
});

it("retains the statement's size, entity and resolved dates without a data query", async () => {
  const client = new QueryClient();
  expect(
    await client.query(
      customDataQuery({
        ...props,
        inputs: { block: "statement", size: "letter" },
      }),
    ),
  ).toEqual({
    datasets: {},
    data: {
      size: "letter",
      title: "a",
      facts: [],
      range: props.filters.range,
    },
  });
  expect(
    client
      .getQueryCache()
      .getAll()
      .every((query) => query.state.status === "success"),
  ).toBe(true);
  client.clear();
});

const dataset: Dataset = {
  from_template: false,
  id: "dataset:shop",
  name: "shop",
  label: "Shop",
  description: "Sales",
  tags: [],
  dimensions: [],
  marts: [],
  truncated: false,
  catalog: tree.catalog,
  models: [],
  relationships: [],
  metrics: [
    {
      id: metric.id,
      name: metric.name,
      kind: "metric",
      summary: "Sales",
      aliases: [],
      from_template: false,
    },
  ],
};
const values = {
  breakdown: "all",
  breakdowns: {},
  compare: "none" as const,
  date: "orders.date",
  grain: "day" as const,
  matures_after_days: 0,
  period: "month_to_date",
  periods: [],
};

it("scopes custom queries to the union of the active and comparison periods using catalog dates", async () => {
  const client = clientWithCatalog();
  client.setQueryData(datasetQuery("shop").queryKey, dataset);
  client.setQueryData(metricQuery("shop", "sales").queryKey, {
    ...metric,
    values,
  });
  const filters = {
    ...props.filters,
    comparison: { start: "2025-11-01", end: "2025-11-25" },
  };
  const result = await client.query(
    customDataQuery({
      ...props,
      filters,
      inputs: { block: "custom", datasets: ["shop"] },
    }),
  );
  expect(result).toMatchObject({
    dateConditions: {
      shop: [
        {
          expr: "(orders.date >= @2026-11-01 and orders.date <= @2026-11-25) or (orders.date >= @2025-11-01 and orders.date <= @2025-11-25)",
        },
      ],
    },
  });
  client.clear();
});

it.each([
  { dimensions: [], condition: undefined },
  {
    dimensions: ["orders.date"],
    condition: "(orders.date >= @2026-11-01 and orders.date <= @2026-11-25)",
  },
  { dimensions: ["orders.date", "orders.refund_date"], condition: "conflict" },
])(
  "uses the complete dataset dates without reading metric details: $dimensions",
  async ({ dimensions, condition }) => {
    const client = new QueryClient({
      defaultOptions: { queries: { staleTime: Infinity, retry: false } },
    });
    client.setQueryData(datasetQuery("shop").queryKey, {
      ...dataset,
      period_dimensions: dimensions,
    });
    const read = client.query(
      customDataQuery({
        ...props,
        filters: { ...props.filters, comparison: null },
        inputs: { block: "custom", datasets: ["shop"] },
      }),
    );
    if (condition === "conflict")
      await expect(read).rejects.toThrow("conflicting period");
    else
      expect(await read).toMatchObject({
        dateConditions: {
          shop: condition === undefined ? [] : [{ expr: condition }],
        },
      });
    expect(
      client.getQueryCache().findAll({ queryKey: ["catalog", "metric"] }),
    ).toHaveLength(0);
    client.clear();
  },
);

it("adds no period to the queries of a drawing that sets its own days", async () => {
  const client = clientWithCatalog();
  client.setQueryData(datasetQuery("shop").queryKey, {
    ...dataset,
    period_dimensions: ["orders.date", "orders.refund_date"],
  });
  const result = await client.query(
    customDataQuery({
      ...props,
      inputs: { block: "custom", datasets: ["shop"], period: false },
    }),
  );
  expect(result).toMatchObject({ dateConditions: { shop: [] } });
  client.clear();
});

it.each(["truncated", "conflicting"])(
  "refuses %s custom dataset date metadata",
  async (reason) => {
    const client = clientWithCatalog();
    client.setQueryData(datasetQuery("shop").queryKey, {
      ...dataset,
      truncated: reason === "truncated",
      ...(reason === "truncated" && { period_dimensions: [] }),
      metrics: [
        ...dataset.metrics,
        ...dataset.metrics.map((entry) => ({ ...entry, name: "refunds" })),
      ],
    });
    client.setQueryData(metricQuery("shop", "sales").queryKey, {
      ...metric,
      values,
    });
    client.setQueryData(metricQuery("shop", "refunds").queryKey, {
      ...metric,
      values: { ...values, date: "orders.refund_date" },
    });
    await expect(
      client.query(
        customDataQuery({
          ...props,
          inputs: { block: "custom", datasets: ["shop"] },
        }),
      ),
    ).rejects.toThrow(
      reason === "truncated" ? "incomplete" : "conflicting period",
    );
    client.clear();
  },
);

it("gives a drawn map its first metric's points and, when it compares, the comparison's", async () => {
  const client = clientWithCatalog();
  const ref = { dataset: "shop", metric: "sales" };
  const viewer = "person:A" as const;
  const inputs = {
    block: "map",
    points: "stores.location_id",
    latitude: "stores.latitude",
    longitude: "stores.longitude",
    metrics: [ref, { dataset: "shop", metric: "orders" }],
    compare: true,
  };
  const answer = (value: number) => ({
    points: [
      {
        key: "a",
        label: "a",
        latitude: 1,
        longitude: 2,
        category: null,
        value,
      },
    ],
    missing: 0,
    capped: false,
    label: "Sales",
    format: null,
    direction: null,
    dated: true,
    amount: true,
    csv: null,
    data: { columns: [], rows: [] },
  });
  for (const [period, value] of [
    ["current", 10],
    ["comparison", 8],
  ] as const)
    client.setQueryData(
      mapQuery(ref, inputs, props.filters, props.parameter, period, {
        viewer,
      }).queryKey,
      answer(value),
    );
  expect(
    await client.query(
      customDataQuery({ ...props, inputs }, undefined, viewer),
    ),
  ).toEqual({ datasets: {}, data: [answer(10), answer(8)] });
});

it("asks a drawn trend's notes over the days an export pins for them", async () => {
  const client = clientWithCatalog();
  const metric = { dataset: "shop", metric: "sales" };
  const filters = pageFilters(
    [{ name: "period", kind: "period", default: "last_month" }],
    {},
    { today: "2026-12-05", weekStarts: "monday" },
  );
  const inputs = {
    block: "trend",
    metrics: [metric],
    grain: "week",
    compare: false,
    draw: "step_chart",
  };
  const drawn = trendRanges(inputs, filters);
  // November's whole weeks are drawn; its notes cover the month.
  expect(drawn.range).toEqual({ start: "2026-11-02", end: "2026-11-29" });
  const days = noteDays(inputs, filters, drawn);
  expect(days).toEqual({ start: "2026-11-01", end: "2026-11-30" });
  const trend = {
    label: "Sales",
    format: null,
    direction: null,
    current: [{ date: "2026-11-23", value: 42 }],
    previous: [],
    data: { current: { points: [], columns: [], rows: [] }, previous: null },
  };
  client.setQueryData(
    trendQuery(
      metric,
      { ...filters, range: drawn.range, comparison: drawn.comparison },
      props.parameter,
      "week",
      false,
      { viewer: "person:viewer" },
    ).queryKey,
    trend,
  );
  const note = {
    id: "note",
    text: "Late note",
    date: "2026-11-30",
    to: null,
    narrow: {},
  };
  // Only the pinned days are answered: another range would be read and refused.
  client.setQueryData(
    trendNotesQuery(metric, filters, props.parameter, "person:viewer", days)
      .queryKey,
    [{ ...note, author: "person-1", fields: { text: note.text } }],
  );
  expect(
    await client.query(
      customDataQuery(
        { ...props, filters, inputs },
        undefined,
        "person:viewer",
      ),
    ),
  ).toEqual({
    datasets: {},
    data: [
      {
        ...trend,
        grain: "week",
        range: drawn.range,
        comparison: null,
        annotations: [note],
      },
    ],
  });
  client.clear();
});
