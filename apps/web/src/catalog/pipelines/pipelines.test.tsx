import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "../../api/client";
import { close, openAt } from "../../pages/test-open";
import { savedStateQuery } from "../../saved/queries";
import {
  lineageQuery,
  sourcesQuery,
  syncsQuery,
  type Lineage,
  type Sources,
  type Syncs,
} from "./queries";

type Source = Sources["sources"][number];
type Schedule = NonNullable<Source["refresh_schedules"]>[number];

vi.mock("./period", async (original) => ({
  ...(await original<typeof import("./period")>()),
  readerZone: () => "Europe/Copenhagen",
}));

const failing: Source = {
  id: "source:sample",
  name: "sample",
  label: "Commerce feed",
  description: "Order data for the demo.",
  owner: "Commerce Analytics",
  history_visible: true,
  execution: {
    latest_status: "failed",
    last_success_at: "2026-11-24T04:59:00Z",
  },
  refresh_schedules: [
    {
      job: "chain",
      cron: "0 5 * * *",
      timezone: "UTC",
      upcoming: [],
      daily_minutes: [300],
      example: false,
    },
  ],
  recent_runs: [
    {
      run_id: "f0a7cf8e-6d0f-4f3c-9a51-1f7b8a1d1e01",
      started_at: "2026-11-24T10:58:00Z",
      status: "failed",
      duration_ms: 120000,
      resource_count: 2,
      loaded_rows: 12,
      steps: [
        {
          run_id: "f0a7cf8e-6d0f-4f3c-9a51-1f7b8a1d1e01",
          started_at: "2026-11-24T11:00:00Z",
          status: "failed",
          resource: "returns",
          rows: null,
        },
        {
          run_id: "f0a7cf8e-6d0f-4f3c-9a51-1f7b8a1d1e01",
          started_at: "2026-11-24T11:00:01Z",
          status: "passed",
          resource: "orders",
          rows: 12,
        },
      ],
    },
    {
      run_id: "0b5e3d34-3f6c-4b8a-8f3e-2d4a5b6c7d02",
      started_at: "2026-11-24T04:58:00Z",
      status: "passed",
      duration_ms: 64000,
      resource_count: 1,
      loaded_rows: 2340,
      steps: [],
    },
  ],
  resource_loads: [
    {
      resource: "orders",
      status: "passed",
      rows: 12,
      finished_at: "2026-11-24T11:00:00Z",
      last_received_at: "2026-11-24T11:00:00Z",
    },
  ],
  resources: [
    {
      id: "resource:sample.orders",
      name: "orders",
      label: null,
      description: "Orders and their nested line items.",
      write_disposition: "merge",
      tables: [
        {
          id: "raw_table:raw_sample.orders",
          name: "orders",
          label: null,
          description: null,
        },
        {
          id: "raw_table:raw_sample.orders__items",
          name: "orders__items",
          label: "Order items",
          description: null,
        },
      ],
    },
    {
      id: "resource:sample.returns",
      name: "returns",
      label: null,
      description: null,
      write_disposition: "replace",
      tables: [],
    },
  ],
};
const healthy: Source = {
  id: "source:rates",
  name: "rates",
  label: null,
  description: null,
  history_visible: true,
  execution: {
    latest_status: "passed",
    last_success_at: "2026-11-24T05:01:00Z",
  },
  schedule: "0 5 * * *",
  resources: [],
};
const sources: Sources = { truncated: true, sources: [failing, healthy] };

const syncs: Syncs = {
  syncs: [
    {
      name: "customer_marketing_preferences",
      model: "model.ecommerce_example.dim_customers_base__customers",
      trigger: "after_publish",
      datasets: ["ecommerce_customers"],
      example: true,
      destination: "braze",
      execution: {
        latest_status: "passed",
        last_success_at: "2026-11-26T07:34:32Z",
      },
    },
    {
      name: "risk_review",
      model: "model.ecommerce_example.fct_risk_review",
      trigger: "manual",
      datasets: ["ecommerce_risk"],
      example: false,
      destination: "salesforce",
      owner: "Risk team",
      primary_key: ["order_id"],
      mappings: [
        { source: "order_id", target: "Order__c" },
        { source: "email", target: "Email__c" },
      ],
      execution: {
        latest_status: "failed",
        last_success_at: "2026-11-24T04:59:00Z",
      },
      history: [
        {
          request_id: "c382e23b-ad26-413a-af23-f17efc1a0204",
          source_run_id: null,
          started_at: "2026-11-24T05:00:00Z",
          status: "failed",
          mode: "discard_preview",
          rows: null,
        },
        {
          request_id: "a1b2c3d4-ad26-413a-af23-f17efc1a0205",
          source_run_id: null,
          started_at: "2026-11-23T05:00:00Z",
          status: "passed",
          mode: "upsert",
          rows: 2339,
        },
      ],
    },
    {
      name: "weekly_finance",
      model: "model.ecommerce_example.contribution_weekly",
      trigger: "after_publish",
      datasets: [],
      example: false,
      destination: "braze",
    },
  ],
};

beforeEach(() => {
  vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
});
afterEach(() => {
  close();
  vi.restoreAllMocks();
});

const text = (selector: string) =>
  document.querySelector(selector)?.textContent ?? "";

function failWith(client: QueryClient, key: QueryKey, error: ApiError) {
  client.getQueryCache().build(client, { queryKey: key }).setState({
    status: "error",
    error,
  });
}

const screens = [
  {
    path: "/catalog/data-sources",
    key: sourcesQuery.queryKey,
    empty: { sources: [], truncated: false } satisfies Sources,
    loading: "Loading data sources",
    emptyTitle: "No data sources",
  },
  {
    path: "/catalog/data-sources/source%3Asample",
    key: sourcesQuery.queryKey,
    empty: { sources: [], truncated: false } satisfies Sources,
    loading: "Loading data source",
    emptyTitle: "Source unavailable",
  },
  {
    path: "/catalog/reverse-etl",
    key: syncsQuery.queryKey,
    empty: { syncs: [] } satisfies Syncs,
    loading: "Loading reverse ETL syncs",
    emptyTitle: "No reverse ETL syncs",
  },
  {
    path: "/catalog/reverse-etl/risk_review",
    key: syncsQuery.queryKey,
    empty: { syncs: [] } satisfies Syncs,
    loading: "Loading sync",
    // A sync the project does not have is named in the page's own heading.
    emptyTitle: "Sync not found",
    emptyHeading: "main h1",
  },
] as const;

for (const screen of screens) {
  it(`shows loading for ${screen.path}`, async () => {
    await openAt(screen.path);
    expect(text("main [data-loading]")).toBe(screen.loading);
  });

  it(`shows the empty state for ${screen.path}`, async () => {
    await openAt(screen.path, (client) =>
      client.setQueryData(screen.key, screen.empty),
    );
    const heading =
      "emptyHeading" in screen
        ? screen.emptyHeading
        : "main [data-empty-state] h2";
    expect(text(heading)).toBe(screen.emptyTitle);
  });

  it(`shows request failures for ${screen.path}`, async () => {
    await openAt(screen.path, (client) => {
      failWith(
        client,
        screen.key,
        new ApiError(503, "busy", "Try again soon."),
      );
    });
    expect(text('main [role="alert"]')).toContain("Try again soon.");
  });

  it(`shows denied access for ${screen.path}`, async () => {
    await openAt(screen.path, (client) => {
      failWith(
        client,
        screen.key,
        new ApiError(403, "forbidden", "Access denied."),
      );
    });
    expect(text("main [data-refusal]")).toContain("Access denied.");
  });
}

const seedSources = (client: QueryClient) =>
  client.setQueryData(sourcesQuery.queryKey, structuredClone(sources));
const seedSyncs = (client: QueryClient) =>
  client.setQueryData(syncsQuery.queryKey, structuredClone(syncs));

it("leads the data sources with the one that needs attention, then every source on the timeline", async () => {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-24T12:00:00Z"));
  await openAt("/catalog/data-sources", (client) =>
    client.setQueryData(sourcesQuery.queryKey, {
      truncated: true,
      sources: [healthy, failing],
    }),
  );
  const status = text('main section[aria-label="Status"]');
  expect(text('main section[aria-label="Status"] h2')).toBe(
    "Commerce feed needs attention",
  );
  // Not the other source's good load, beside one that failed.
  expect(status).not.toContain("Last load");
  expect(status).toContain("Next load tomorrow 06:00, in 17 h");
  const rows = [
    ...document.querySelectorAll('main section[aria-label="Sources"] li'),
  ];
  // The one that failed comes first, and its name opens the failed load.
  expect(rows.map((row) => row.querySelector("a")?.textContent)).toEqual([
    "Commerce feed",
    "Rates",
  ]);
  expect(rows[0]?.querySelector("a")?.getAttribute("href")).toBe(
    "/catalog/data-sources/source%3Asample?tab=history&only=failed",
  );
  expect(rows[0]?.textContent).toContain(
    "Failed 11:58In Returns. Holds data from 05:59",
  );
  expect(rows[0]?.textContent).toContain("2 tables");
  expect(rows[1]?.querySelector("a")?.getAttribute("href")).toBe(
    "/catalog/data-sources/source%3Arates",
  );
  expect(rows[1]?.textContent).toContain("06:01");
  // Each time is planned from the schedule when the answer lists no runs.
  expect(
    rows[0]?.querySelectorAll("[data-source-track] .source-mark-planned"),
  ).toHaveLength(1);
  expect(text("main")).toContain("Some visible sources or tables are omitted.");
  // Where pipelines live is for agents (AGENTS block); the list carries no note for them.
  expect(text("main")).not.toContain("Pipelines are defined in git");
});

it("names the source a schedule loads, unless it loads every one", async () => {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-24T12:00:00Z"));
  const nightly: Schedule = {
    job: "chain",
    cron: "0 5 * * *",
    timezone: "UTC",
    upcoming: [],
    daily_minutes: [300],
    example: false,
    summary: "Every day at 05:00 UTC",
  };
  const midday: Schedule = {
    ...nightly,
    job: "load",
    cron: "0 13 * * *",
    daily_minutes: [780],
    summary: "Every day at 13:00 UTC",
  };
  const open = (
    rates: Source["refresh_schedules"],
    other: Source["refresh_schedules"] = [nightly],
  ) =>
    openAt("/catalog/data-sources", (client) =>
      client.setQueryData(sourcesQuery.queryKey, {
        truncated: false,
        sources: [
          { ...healthy, refresh_schedules: rates },
          { ...failing, refresh_schedules: other },
        ],
      }),
    );
  await open([nightly, midday]);
  let status = text('main section[aria-label="Status"]');
  expect(status).toContain("Next load of Rates 14:00, in 60 min");
  expect(status).toContain("Every day at 13:00 UTC, Rates only");
  expect(status).not.toContain("Every day at 05:00 UTC, ");
  close();
  await open([nightly]);
  status = text('main section[aria-label="Status"]');
  expect(status).toContain("Next load tomorrow 06:00, in 17 h");
  expect(status).not.toContain("only");
  close();
  // Two schedules at one time that load every source between them.
  await open([midday], [{ ...midday, cron: "0 13 * * 1-5" }]);
  expect(text('main section[aria-label="Status"]')).toContain(
    "Next load 14:00, in 60 min",
  );
});

it("says the data is up to date when every source is on time, and nothing more when none has loaded", async () => {
  const onTime: Source = {
    ...healthy,
    freshness: {
      state: "fresh",
      last_success_at: "2026-11-24T05:01:00Z",
      age_seconds: 1,
      expected_after: "2026-11-24T05:00:00Z",
      grace_seconds: 900,
      failed_run_id: null,
      failed_at: null,
      loading_since: null,
    },
  };
  const seed =
    (source: Source, models: Sources["models"] = null) =>
    (client: QueryClient) =>
      client.setQueryData(sourcesQuery.queryKey, {
        truncated: false,
        sources: [source],
        models,
      });
  const current = {
    state: "current" as const,
    broke_at: null,
    run_id: null,
    started_at: null,
  };
  await openAt("/catalog/data-sources", seed(onTime, current));
  expect(text('main section[aria-label="Status"] h2')).toBe(
    "All sources are up to date",
  );
  close();
  // Nothing has been built from the loads yet: that is all it may say.
  await openAt("/catalog/data-sources", seed(onTime));
  expect(text('main section[aria-label="Status"] h2')).toBe(
    "All sources loaded on time",
  );
  close();
  await openAt(
    "/catalog/data-sources",
    seed({ ...healthy, execution: undefined, refresh_schedules: [] }),
  );
  const status = text('main section[aria-label="Status"]');
  expect(status).toContain("Nothing has loaded yet");
  expect(status.match(/Nothing is scheduled/gu)).toHaveLength(1);
});

it("counts a source that never loaded and a copy neither late nor on time, and says what each is", async () => {
  const freshness = {
    state: "fresh" as const,
    last_success_at: "2026-11-24T05:01:00Z",
    age_seconds: 1,
    expected_after: "2026-11-24T05:00:00Z",
    grace_seconds: 900,
    failed_run_id: null,
    failed_at: null,
    loading_since: null,
  };
  const never: Source = {
    ...healthy,
    id: "source:wallet",
    name: "wallet",
    label: "Card payments",
    description: "Payments from the card service.",
    resources: [],
    execution: {
      latest_status: "passed",
      last_success_at: "2026-11-24T05:01:00Z",
    },
    freshness: {
      ...freshness,
      state: "never",
      last_success_at: null,
      expected_after: null,
    },
  };
  const copy: Source = {
    ...healthy,
    id: "source:old_shop",
    name: "old_shop",
    label: "Old shop",
    one_time_copy: { copied_on: "2024-06-30" },
    freshness: { ...freshness, state: "copy" },
  };
  const seed = (client: QueryClient) =>
    client.setQueryData(sourcesQuery.queryKey, {
      truncated: false,
      sources: [{ ...healthy, freshness }, copy, never],
      models: {
        state: "current",
        broke_at: null,
        run_id: null,
        started_at: null,
      },
    });
  await openAt("/catalog/data-sources", seed);
  expect(text('main section[aria-label="Status"] h2')).toBe(
    "1 source is up to date",
  );
  const panel = text('main section[aria-label="Sources"]');
  expect(panel).toContain("One-time copy30 Jun 2024");
  expect(panel).toContain("Not loaded yet");
  close();

  // Its own screen offers nothing another screen would refuse.
  await openAt("/catalog/data-sources/source%3Awallet", seed);
  expect(text("main h1")).toBe("Card payments");
  expect(text("main")).toContain("Payments from the card service.");
  expect(text("main")).toContain("Not loaded yet");
  // Its loads pass each night: no word of the page may call that a good load.
  expect(text("main")).not.toContain("Succeeded");
  expect(document.querySelector("#source-feeds")).toBeNull();
  expect(document.querySelector("[data-resource-meta]")).toBeNull();
  close();

  await openAt("/catalog/data-sources/source%3Aold_shop", seed);
  expect(text("main")).toContain("One-time copy, 30 Jun 2024");
  for (const nightly of ["Next run", "Latest load", "Succeeded"])
    expect(text("main")).not.toContain(nightly);
});

it("opens a failed pipeline on a plain notice and four numbers", async () => {
  await openAt("/catalog/data-sources/source%3Asample", seedSources);
  expect(text("main h1")).toBe("Commerce feed");
  expect(
    text('main nav[aria-label="Source views"] [aria-current="page"]'),
  ).toBe("Overview");
  const overview = document.querySelector(
    'main section[aria-label="Overview"]',
  );
  expect(overview?.querySelector('[role="note"]')?.textContent).toContain(
    "The latest load failed. The load at 24 Nov 2026, 11:58 CET failed in Returns.",
  );
  const numbers = [...(overview?.querySelectorAll(".pipeline-stats dt") ?? [])];
  expect(numbers.map((term) => term.textContent)).toEqual([
    "Latest load",
    "Last good load",
    "Next run",
    "Rows in the latest load",
  ]);
  expect(text(".pipeline-stats")).toContain("12across 2 resources");
  expect(text(".pipeline-stats")).toContain("Daily");
  expect(
    overview?.querySelector('section[aria-label="Refresh schedules"]')
      ?.textContent,
  ).toContain("LoadTransformPublish");
  expect(
    overview?.querySelector('table[aria-label="Resource activity"]')
      ?.textContent,
  ).toContain("Orders2 raw tables");
  expect(text("main")).toContain("What it feeds");
  expect(text("main")).toContain("Commerce Analytics");
});

it("lists what a pipeline feeds from its lineage", async () => {
  await openAt("/catalog/data-sources/source%3Asample", (client) => {
    seedSources(client);
    client.setQueryData(lineageQuery("source:sample", "table").queryKey, {
      nodes: [
        {
          kind: "node",
          id: "raw_table:raw_sample.orders",
          node_kind: "raw_table",
          name: "orders",
          label: null,
          depth: 2,
        },
        {
          kind: "node",
          id: "dataset:sales",
          node_kind: "dataset",
          name: "sales",
          label: null,
          depth: 4,
        },
        {
          kind: "node",
          id: "dbt_model:stg_orders",
          node_kind: "dbt_model",
          name: "stg_orders",
          label: null,
          depth: 3,
        },
      ],
      edges: [],
    } as unknown as Lineage);
  });
  const feeds = document.querySelector(
    'section[aria-labelledby="source-feeds"] ol',
  );
  expect(
    [...(feeds?.querySelectorAll("a") ?? [])].map((link) =>
      link.getAttribute("href"),
    ),
  ).toEqual([
    "/catalog/lineage/dbt_model%3Astg_orders",
    "/catalog/datasets/sales",
  ]);
});

it("groups raw tables under their resource and keeps the older view links", async () => {
  const { router } = await openAt(
    "/catalog/data-sources/source%3Asample?view=resources#pipeline-resource:sample.orders",
    seedSources,
  );
  expect(
    text('main nav[aria-label="Source views"] [aria-current="page"]'),
  ).toBe("Resources2");
  const orders = document.getElementById("pipeline-resource:sample.orders");
  expect(orders).toHaveProperty("open", true);
  expect(orders?.querySelector("summary")?.textContent).toContain(
    "Writes by merge · 12 rows in the latest load",
  );
  expect(
    orders?.querySelector('a[title="orders__items"]')?.getAttribute("href"),
  ).toBe("/catalog/lineage/raw_table%3Araw_sample.orders__items");
  expect(
    orders
      ?.querySelector('a[aria-label="Preview Order items"]')
      ?.getAttribute("href"),
  ).toContain("?view=preview");
  expect(
    document.getElementById("pipeline-resource:sample.returns")?.textContent,
  ).toContain("No raw tables are visible for this resource.");

  await act(async () => {
    [
      ...document.querySelectorAll<HTMLAnchorElement>(
        'main nav[aria-label="Source views"] a',
      ),
    ]
      .find((link) => link.textContent === "Load history")
      ?.click();
    await router.load();
  });
  expect(router.state.location.search).toEqual({ tab: "history" });
  expect(
    text('main nav[aria-label="Source views"] [aria-current="page"]'),
  ).toBe("Load history");
});

it("filters load history to failed runs and explains each without a secret value", async () => {
  const { router } = await openAt(
    "/catalog/data-sources/source%3Asample?tab=history",
    seedSources,
  );
  const history = () =>
    document.querySelector('main section[aria-label="Load history"]');
  expect(
    history()?.querySelectorAll('ol[aria-label="Recent source loads"] > li'),
  ).toHaveLength(2);
  expect(text('nav[aria-label="Which runs"] [aria-current="page"]')).toBe(
    "All runs",
  );
  await act(async () => {
    [
      ...document.querySelectorAll<HTMLAnchorElement>(
        'nav[aria-label="Which runs"] a',
      ),
    ]
      .find((link) => link.textContent === "Failed only")
      ?.click();
    await router.load();
  });
  expect(router.state.location.search).toEqual({
    tab: "history",
    only: "failed",
  });
  const runs = history()?.querySelectorAll(
    'ol[aria-label="Recent source loads"] > li',
  );
  expect(runs).toHaveLength(1);
  const failed = runs?.[0]?.querySelector("details");
  expect(failed?.textContent).toContain(
    "What happened. The load stopped in Returns.",
  );
  expect(failed?.textContent).toContain("What to do.");
  expect(failed?.textContent).toContain("sets a new one");
  expect(failed?.textContent).not.toContain("mb ");
  expect(
    failed?.querySelector('table[aria-label="Resource steps"]'),
  ).not.toBeNull();
});

it("says so when no run failed among the recent loads", async () => {
  await openAt(
    "/catalog/data-sources/source%3Arates?tab=history&only=failed",
    (client) =>
      client.setQueryData(sourcesQuery.queryKey, {
        truncated: false,
        sources: [
          {
            ...healthy,
            recent_runs: failing.recent_runs?.slice(1),
          },
        ],
      }),
  );
  expect(text('main section[aria-label="Load history"]')).toContain(
    "No failed run among the last 1 load.",
  );
});

it("groups syncs by state with Needs attention first, or by destination", async () => {
  const { router } = await openAt("/catalog/reverse-etl", seedSyncs);
  const groups = () =>
    [...document.querySelectorAll("main section[aria-label]")].map((section) =>
      section.getAttribute("aria-label"),
    );
  expect(groups()).toEqual([
    "Needs attention",
    "Delivering",
    "Not delivered yet",
  ]);
  expect(text("main")).toContain("3 syncs to 2 destinations");
  expect(text("main")).toContain("1 failed");
  const failed = document.querySelector(
    'main section[aria-label="Needs attention"] article',
  );
  expect(failed?.querySelector("h3 a")?.getAttribute("href")).toBe(
    "/catalog/reverse-etl/risk_review",
  );
  expect(failed?.textContent).toContain(
    "SendsRisk review from Ecommerce risk dataset",
  );
  expect(failed?.textContent).toContain("ToSalesforce");
  expect(failed?.textContent).toContain("WhenManual");
  expect(failed?.textContent).toContain("Last deliveryFailed, 24 Nov 2026");
  const example = document.querySelector(
    'main section[aria-label="Delivering"] article',
  );
  expect(example?.textContent).toContain("Read-only demo example");
  expect(example?.textContent).toContain("After the source table refreshes");
  expect(
    example
      ?.querySelector(
        'a[title="model.ecommerce_example.dim_customers_base__customers"]',
      )
      ?.getAttribute("href"),
  ).toBe("/catalog/lineage/dbt_model%3Adim_customers_base__customers");
  expect(text("main")).toContain(
    "A new sync is a file in syncs/ and a pull request.",
  );

  await act(async () => {
    [
      ...document.querySelectorAll<HTMLAnchorElement>(
        'nav[aria-label="Group syncs by"] a',
      ),
    ]
      .find((link) => link.textContent === "By destination")
      ?.click();
    await router.load();
  });
  expect(router.state.location.search).toEqual({ by: "destination" });
  expect(groups()).toEqual(["Braze", "Salesforce"]);
  expect(
    document.querySelectorAll('main section[aria-label="Braze"] article'),
  ).toHaveLength(2);
});

it("explains a refused sync, its mapping with tags, its deliveries and how it is kept safe", async () => {
  await openAt("/catalog/reverse-etl/risk_review", (client) => {
    seedSyncs(client);
    client.setQueryData(
      lineageQuery("dbt_model:fct_risk_review", "column").queryKey,
      {
        nodes: [
          {
            kind: "node",
            id: "dbt_model:fct_risk_review",
            node_kind: "dbt_model",
            name: "fct_risk_review",
            columns: [
              {
                id: "dbt_column:fct_risk_review.email",
                kind: "dbt_column",
                name: "email",
                policy_tags: [
                  { name: "pii", masked: false, description: "Personal data." },
                ],
              },
            ],
          },
        ],
        edges: [],
      } as unknown as Lineage,
    );
  });
  expect(text("main h1")).toBe("Risk review");
  const notice = text('main [role="note"]');
  expect(notice).toContain(
    "The latest request failed, so Salesforce did not get this run's rows.",
  );
  expect(notice).toContain("Risk team, the sync's code owner");
  expect(notice).toContain("can see why it was refused");
  expect(
    [...document.querySelectorAll("main .pipeline-stats dt")].map(
      (term) => term.textContent,
    ),
  ).toEqual([
    "Latest request",
    "Last good delivery",
    "Rows in the latest delivery",
    "Destination",
  ]);
  const mapping = document.querySelector(
    'main section[aria-label="Field mapping"] table',
  );
  const rows = mapping?.querySelectorAll("tbody tr");
  expect(rows?.[0]?.textContent).toContain("order_idOrder__cKey");
  expect(rows?.[1]?.textContent).toContain("email");
  expect(rows?.[1]?.querySelector('[data-policy-tag="pii"]')).not.toBeNull();
  expect(rows?.[1]?.textContent).toContain("As is");
  const deliveries = text('main section[aria-label="Delivery history"] table');
  expect(deliveries).toContain("Discard preview");
  expect(deliveries).toContain("2,339");
  expect(deliveries).toContain("Ask the sync's code owner why");
  const safe = text('section[aria-labelledby="sync-kept-safe"]');
  expect(safe).toContain(
    "Cerbos decides it before any row is read, and the audit log records it.",
  );
  expect(safe).toContain(
    "one published generation of the fct_risk_review mart",
  );
  expect(safe).toContain("isolated jobs lane");
  expect(safe).toContain("A change is a pull request.");
});

it("keeps a sync without failures free of a notice and says when history is hidden", async () => {
  await openAt("/catalog/reverse-etl/weekly_finance?view=history", seedSyncs);
  expect(document.querySelector('main [role="note"]')).toBeNull();
  expect(text('main section[aria-label="Delivery history"]')).toContain(
    "Delivery history is unavailable with your current access.",
  );
  expect(text('main section[aria-label="Field mapping"]')).toContain(
    "No field mapping available",
  );
});

it("names a sync the project does not have in a visible heading", async () => {
  await openAt("/catalog/reverse-etl/no_such_sync", (cache) => {
    cache.setQueryData(syncsQuery.queryKey, { syncs: [] } satisfies Syncs);
  });
  expect(document.querySelector("h1")?.textContent).toBe("Sync not found");
  expect(
    document.querySelector('a.mb-button[href="/catalog/reverse-etl"]')
      ?.textContent,
  ).toBe("Open reverse ETL");
});

it("saves a data source by its name, not by its catalog id", async () => {
  await openAt("/catalog/data-sources/source%3Asample", (cache) => {
    cache.setQueryData(sourcesQuery.queryKey, sources);
    cache.setQueryData(savedStateQuery("source", "sample").queryKey, {
      pinned: true,
      saved: false,
      folder_id: null,
    });
  });
  expect(
    document.querySelector("[data-resource-meta='source'] button")?.textContent,
  ).toBe("Pinned");
});
