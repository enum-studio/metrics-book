import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createRootRoute,
  createRoute,
  createRouter,
  createMemoryHistory,
  RouterProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi, onTestFinished } from "vitest";
import type * as apiClient from "../../api/client";
import { ApiError } from "../../api/client";
import { treeQuery, type Tree } from "../../api/catalog";
import { meQuery } from "../../shell/theme";
import { ownersQuery } from "./ownership";
import { resourceQuestionsQuery } from "../../questions/data";
import MetricAbout, { formatName } from "./page";
import { metricQuery, operands, type Metric } from "./queries";

vi.mock("../../api/client", async (importOriginal) => {
  const client = await importOriginal<typeof apiClient>();
  return {
    ...client,
    api: client.createApi({
      baseUrl: "https://app.example.test",
      fetch: (request) => fetch(request),
    }),
  };
});

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const stamp = { git_sha: "abc", synced_at: "2026-10-30T10:00:00Z" };
const metric: Metric = {
  id: "metric:shop.net_sales",
  name: "net_sales",
  label: "Net sales",
  dataset: "shop",
  defined_in: "semantic/custom_sales.aml",
  definition: "A **sale**. See [[orders]] and another metric.",
  when_to_use: "- Each day",
  formula: "Sales less refunds.",
  aql: "safe_divide(orders, 2)",
  summary: null,
  format: "0.0",
  tags: ["tier:driver", "direction:higher_is_better", "rollup:ratio"],
  built_from: {
    anchors: [
      {
        id: "metric:shop.orders",
        name: "orders",
        label: "Orders",
        kind: "metric",
        summary: "",
        aliases: [],
        from_template: false,
      },
    ],
    truncated: true,
  },
  used_by: { anchors: [], truncated: false },
  mentions: { anchors: [], truncated: false },
  mentioned_by: { anchors: [], truncated: false },
  related_terms: [],
  reports: [
    {
      id: "report:executive/flash.html",
      name: "executive/flash.html",
      kind: "report",
      summary: "",
      aliases: [],
      from_template: false,
    },
  ],
  lineage_summary: {
    marts: [],
    root_columns: [
      {
        kind: "dbt_column",
        id: "dbt_column:orders.net_sales",
        name: "orders.net_sales",
        summary: "",
        aliases: [],
        from_template: false,
      },
    ],
    truncated: false,
  },
  freshness: null,
  from_template: false,
  catalog: stamp,
};
const catalog: Tree = {
  domains: [
    {
      name: "sales",
      metrics: [
        {
          dataset: "shop",
          name: "net_sales",
          label: "Net sales",
          tier: "driver",
        },
        { dataset: "shop", name: "orders", label: "Orders", tier: null },
      ],
    },
  ],
  bridge: {
    roots: ["net_sales"],
    edges: [
      {
        parent: "net_sales",
        operator: "sum",
        children: [{ metric: "orders", sign: -1 }],
      },
    ],
  },
  datasets: [{ id: "dataset:shop", name: "shop", label: "Shop" }],
  terms: [],
  truncated: false,
  catalog: stamp,
};
let root: Root | undefined;
let client: QueryClient;
afterEach(() => {
  act(() => root?.unmount());
  client.clear();
  document.body.replaceChildren();
});
async function show(
  data?: Metric,
  error?: ApiError,
  seed?: (client: QueryClient) => void,
) {
  client = new QueryClient({
    defaultOptions: {
      queries: { enabled: false, retry: false, staleTime: Infinity },
    },
  });
  seed?.(client);
  client.setQueryData(treeQuery.queryKey, catalog);
  const queryKey = metricQuery("shop", "net_sales").queryKey;
  if (data) client.setQueryData(queryKey, data);
  if (error)
    client
      .getQueryCache()
      .build(client, { queryKey })
      .setState({ status: "error", error });
  const rootRoute = createRootRoute();
  const shell = createRoute({ getParentRoute: () => rootRoute, id: "shell" });
  const tree = createRoute({ getParentRoute: () => shell, id: "tree" });
  const page = createRoute({
    getParentRoute: () => tree,
    path: "catalog/metrics/$dataset/$metric",
    component: MetricAbout,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([
      shell.addChildren([tree.addChildren([page])]),
    ]),
    history: createMemoryHistory({
      initialEntries: ["/catalog/metrics/shop/net_sales"],
    }),
  });
  await act(async () => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    await router.load();
  });
}
it("renders the read-only metric sheet with linked sections, formula, equations, reports and facts", async () => {
  await show(metric);
  expect(document.querySelector("h1")?.textContent).toBe("Net sales");
  expect(document.querySelector("strong")?.textContent).toBe("sale");
  expect(
    document.querySelector('[aria-label="Metric tabs"] a[aria-current="page"]')
      ?.textContent,
  ).toBe("Overview");
  const links = [...document.querySelectorAll("a")].map((link) =>
    link.getAttribute("href"),
  );
  expect(links).toContain("/catalog/metrics/shop/net_sales/values");
  expect(links).toContain("/catalog/metrics/shop/orders");
  expect(links).toContain("/reports/executive/flash.html");
  expect(document.body.textContent).not.toContain("Net sales = −Orders");
  expect(document.querySelector("[data-fraction]")).not.toBeNull();
  const formula = document.querySelector(
    'section[aria-label="How it is computed"]',
  );
  expect(formula?.querySelector("code")?.textContent).toBe(metric.aql);
  expect(
    formula?.querySelector('[aria-label="Copy AQL expression"]'),
  ).not.toBeNull();
  expect(formula?.textContent).not.toContain("AML source");
  expect(formula?.textContent).not.toContain("reviewed pull request");
  const details = document.querySelector('[data-side-fold="Details"]');
  expect(details?.textContent).toContain("AML source");
  expect(details?.textContent).toContain(
    "Definitions change in git through a reviewed pull request.",
  );
  expect(links).toContain(
    "/catalog/lineage/dbt_column%3Aorders.net_sales?up=3&down=0&level=columns",
  );
  expect(document.body.textContent).toContain("Higher is better");
  expect(document.body.textContent).toContain("Not published yet");
  expect(document.body.textContent).toContain("Not all are listed");
  expect(document.body.textContent).toContain(
    "mb query --dataset shop --aql 'explore { measures { net_sales } }'",
  );
  expect(document.querySelector('[aria-label="Copy query"]')).not.toBeNull();
  expect(document.body.textContent).toContain("semantic/custom_sales.aml");
  expect(document.body.textContent).toContain("another metric");
  expect(
    [...document.querySelectorAll("dt")].some(
      (row) => row.textContent === "Owner",
    ),
  ).toBe(false);
  expect(links.some((link) => link?.includes("another"))).toBe(false);
});

it("lays the definition out as a main column and a side column of facts", async () => {
  await show({
    ...metric,
    lineage_summary: {
      ...metric.lineage_summary,
      marts: [
        {
          kind: "dbt_model",
          id: "dbt_model:fct_orders",
          name: "fct_orders",
          summary: "",
          aliases: [],
          from_template: false,
        },
      ],
    },
  });
  const sections = [
    ...document.querySelectorAll(".block-stack > section[aria-label]"),
    ...document.querySelectorAll(".block-stack > .grid > section[aria-label]"),
  ].map((section) => section.getAttribute("aria-label"));
  expect(sections.sort()).toEqual(
    [
      "Caveats",
      "How it is computed",
      "Not the same as",
      "What it measures",
      "When to use",
    ].sort(),
  );
  const chain = [
    ...document.querySelectorAll('ol[aria-label="From dataset to source"] a'),
  ].map((link) => link.getAttribute("href"));
  expect(chain).toEqual([
    "/catalog/datasets/shop",
    "/catalog/lineage/dbt_model%3Afct_orders",
    "/catalog/lineage/dbt_column%3Aorders.net_sales?up=3&down=0&level=columns",
  ]);
  const side = document.querySelector('aside[aria-label="Details"]');
  const facts: Record<string, string> = {};
  for (const row of side?.querySelectorAll("dl > div") ?? [])
    facts[row.querySelector("dt")?.textContent ?? ""] =
      row.querySelector("dd")?.textContent ?? "";
  expect(facts).toMatchObject({
    "Business owner": "Not assigned",
    Format: "Number",
    "Adds up as": "Ratio",
    "Better when": "Higher is better",
    Dataset: "Shop",
  });
  expect(facts.Tags).toContain("tier:driver");
  expect(
    side?.querySelector('a[href="/catalog/datasets/shop"]')?.closest("dd")
      ?.previousElementSibling?.textContent,
  ).toBe("Dataset");
  const used = side?.querySelector('[data-side-fold="Used on"]');
  expect(
    used?.querySelector('a[href="/reports/executive/flash.html"]'),
  ).not.toBeNull();
});

it("names a format as a reader thinks of it, labels and status chips included", () => {
  expect(formatName(null)).toBeNull();
  expect(formatName("#,##0")).toBe("Number");
  expect(formatName("0.0%")).toBe("Percentage");
  expect(formatName("[$€]#,##0.00")).toBe("Currency");
  expect(formatName('[>=2]"At risk";[>=1]"Watch";"Healthy"')).toBe("Labels");
  expect(
    formatName('[>=2][status:worse]"At risk";[status:better]"Healthy"'),
  ).toBe("Status");
});

it("names a missing AML file and an empty Used on card", async () => {
  await show({ ...metric, defined_in: null, reports: [] });
  expect(
    document.querySelector('[data-side-fold="Details"]')?.textContent,
  ).toContain("AML sourceNot recorded");
  expect(
    document.querySelector('[data-side-fold="Used on"]')?.textContent,
  ).toContain("No reports use this metric.");
});

it("keeps an unsupported formula and its AQL on the metric page", async () => {
  const aql = "where(orders, channel == 'web')";
  await show({ ...metric, aql });
  expect(document.querySelector("h1")?.textContent).toBe("Net sales");
  expect(document.body.textContent).toContain("The formula cannot be typeset");
  expect(
    document.querySelector('section[aria-label="How it is computed"] code')
      ?.textContent,
  ).toBe(aql);
});
it("shows a loading state", async () => {
  await show();
  expect(document.querySelector("[data-loading]")?.textContent).toContain(
    "the metric",
  );
});
it("says Not written yet when the definition is empty", async () => {
  await show({ ...metric, definition: null });
  const heading = [...document.querySelectorAll("h2")].find(
    (each) => each.textContent === "What it measures",
  );
  expect(heading?.parentElement?.textContent).toContain("Not written yet");
});
it.each([403, 503])("shows the API's %i refusal", async (status) => {
  await show(undefined, new ApiError(status, "refused", "Metric unavailable"));
  expect(document.querySelector('[role="alert"]')?.textContent).toContain(
    "Metric unavailable",
  );
});
it("opens a hidden metric's page without the parts the api keeps to listed metrics", async () => {
  const refused = new ApiError(
    404,
    "metric_not_found",
    "No metric by that name",
  );
  // What the api answers the owners read, which is asked again as each part
  // that needs it is drawn.
  vi.stubGlobal("fetch", () =>
    Promise.resolve(
      Response.json(
        { error: "metric_not_found", message: "No metric by that name" },
        { status: 404 },
      ),
    ),
  );
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  await show(metric, undefined, (client) => {
    client.setQueryData(meQuery.queryKey, {
      kind: "person",
      id: "reader",
      email: "reader@example.com",
      name: "Reader",
      theme: "system",
      may_admin: false,
      access_version: "v1",
    });
    for (const queryKey of [
      ownersQuery("shop.net_sales").queryKey,
      resourceQuestionsQuery("metric", "shop.net_sales").queryKey,
    ])
      client
        .getQueryCache()
        .build(client, {
          queryKey,
        })
        .setState({ status: "error", error: refused });
  });
  await act(async () => {
    await vi.waitFor(() => {
      expect(client.isFetching()).toBe(0);
    });
  });
  expect(document.querySelector("h1")?.textContent).toBe("Net sales");
  expect(document.body.textContent).toContain("Each day");
  expect(
    [...document.querySelectorAll('[role="alert"]')].map((a) => a.textContent),
  ).toEqual([]);
  expect(document.body.textContent).not.toContain("No metric by that name");
  expect(document.querySelector("[data-questions-section]")).toBeNull();
  expect(document.body.textContent).not.toContain("Set up alert");
  expect(document.body.textContent).not.toContain("Business owner");
});

it("makes hidden and missing metrics indistinguishable", async () => {
  await show(undefined, new ApiError(404, "not_found", "No such metric"));
  expect(document.querySelector("h1")?.textContent).toBe("Metric not found");
  expect(document.querySelector('a[href="/catalog"]')).not.toBeNull();
  expect(document.body.textContent).not.toContain("net_sales");
});

it("names a metric AML hides by its label, without a link", async () => {
  const [anchor] = metric.built_from.anchors;
  if (anchor === undefined) throw new Error("The fixture has no anchor");
  await show({
    ...metric,
    definition: "Before [[write_offs]], [[orders]] and [[secret_margin]].",
    aql: "safe_divide(write_offs, 2)",
    mentions: {
      anchors: [
        {
          ...anchor,
          id: "metric:shop.write_offs",
          name: "write_offs",
          label: "Written off",
        },
      ],
      truncated: false,
    },
  });
  const text = document.body.textContent;
  expect(text).toContain("Before Written off, Orders and Secret margin.");
  expect(text).not.toContain("[[");
  expect(
    document.querySelector('[data-formula="typeset"]')?.textContent,
  ).toContain("Written off");
  expect(document.querySelector('a[href*="write_offs"]')).toBeNull();
});

it("never links another dataset's metric for a hidden one of its own", () => {
  const elsewhere = {
    dataset: "stock",
    name: "write_offs",
    label: "Stock written off",
    tier: null,
  };
  const tree: Tree = {
    ...catalog,
    domains: [...catalog.domains, { name: "stock", metrics: [elsewhere] }],
  };
  const [anchor] = metric.built_from.anchors;
  if (anchor === undefined) throw new Error("The fixture has no anchor");
  const own = {
    ...anchor,
    id: "metric:shop.write_offs",
    name: "write_offs",
    label: "Written off",
  };
  const named = { mentions: { anchors: [own], truncated: false } };
  expect(operands(tree, "shop", named)("write_offs")).toEqual({
    label: "Written off",
  });
  expect(operands(tree, "shop")("write_offs")?.target?.dataset).toBe("stock");
});

it("keeps library operands separate from project keys", () => {
  const library = {
    dataset: "template:shop@1/dataset:shop",
    name: "library_only",
    label: "Library only",
    tier: null,
  };
  const tree: Tree = {
    ...catalog,
    domains: [...catalog.domains, { name: "library", metrics: [library] }],
  };
  expect(operands(tree, "shop")("library_only")).toBeUndefined();
  expect(operands(tree, library.dataset)("orders")).toBeUndefined();
  expect(operands(tree, library.dataset)("library_only")?.label).toBe(
    "Library only",
  );
});

it("formats a published run as a readable UTC date", async () => {
  await show({
    ...metric,
    freshness: {
      run_id: "00000000-0000-4000-8000-000000000000",
      published_at: "2026-10-30T10:00:00Z",
    },
  });
  const facts = document.querySelector('[aria-label="Details"]')?.textContent;
  expect(facts).toContain("30 Oct 2026");
  expect(facts).toContain("UTC");
  expect(facts).not.toContain("2026-10-30T");
});

it("keeps the dbt rebuild, input load and source update dates distinct", async () => {
  await show({
    ...metric,
    data_freshness: {
      transformed_at: "2026-11-27T09:00:00Z",
      complete: false,
      inputs: [
        {
          node_id: "raw_table:shop.orders",
          label: "Orders input",
          loaded_at: "2026-11-26T08:00:00Z",
          source_updated_at: "2026-11-24T07:00:00Z",
        },
      ],
    },
  });
  const freshness = document.querySelector('[aria-label="Trust"] details');
  expect(freshness?.textContent).toContain(
    "Oldest contributing dbt rebuild27 Nov 2026",
  );
  expect(freshness?.textContent).toContain(
    "Oldest known input load26 Nov 2026",
  );
  expect(freshness?.textContent).toContain(
    "Oldest known source update24 Nov 2026",
  );
  expect(freshness?.textContent).toContain("only part of the upstream data");
  expect(
    freshness?.querySelector(
      'a[href="/catalog/lineage/raw_table%3Ashop.orders"]',
    )?.textContent,
  ).toBe("Orders input");
});

const fresh = (source: string) => ({
  transformed_at: "2026-11-30T15:54:00Z",
  complete: true,
  inputs: [
    {
      node_id: "raw_table:shop.orders",
      label: "Orders input",
      loaded_at: source,
      source_updated_at: source,
    },
  ],
});

it("puts freshness in the Trust group, folded, not above What it measures", async () => {
  const recent = new Date(Date.now() - 3_600_000).toISOString();
  await show({
    ...metric,
    freshness_target_hours: 36,
    data_freshness: fresh(recent),
  });
  expect(
    document.querySelector('[aria-label="Data freshness"]')?.closest("details"),
  ).not.toBeNull();
  const trust = document.querySelector('[aria-label="Trust"]');
  expect(trust?.textContent).toMatch(/Data through \d+ \w{3},? \d\d:\d\d/);
  expect(trust?.textContent).toContain("within the 36 h target");
  expect(trust?.querySelector("details")?.open).toBe(false);
  expect(trust?.textContent).not.toContain("Freshness target");
  expect(document.body.textContent).not.toContain("Data is late");
});

it("warns at the top only when the data is late", async () => {
  await show({
    ...metric,
    freshness_target_hours: 36,
    data_freshness: fresh("2026-11-28T09:00:00Z"),
  });
  const notice = [...document.querySelectorAll('[role="status"]')].find(
    (each) => each.textContent.startsWith("Data is late"),
  );
  if (!notice) throw new Error("no late notice");
  expect(notice.textContent).toMatch(
    /Data is late\. It runs through 28 Nov,? 09:00 UTC, past the 36-hour freshness target\./,
  );
  const measures = [...document.querySelectorAll("h2")].find(
    (h) => h.textContent === "What it measures",
  );
  expect(
    notice.compareDocumentPosition(measures as Node) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  const trust = document.querySelector('[aria-label="Trust"]');
  expect(trust?.textContent).toContain("past the 36 h target");
  expect(trust?.textContent).not.toContain("later than");
});

it("never claims within the target on partial evidence, and keeps the target as its own entry", async () => {
  const recent = new Date(Date.now() - 3_600_000).toISOString();
  await show({
    ...metric,
    freshness_target_hours: 36,
    data_freshness: { ...fresh(recent), complete: false },
  });
  const trust = document.querySelector('[aria-label="Trust"]');
  expect(trust?.textContent).toContain("Known data through");
  expect(trust?.textContent).not.toContain("within");
  expect(trust?.textContent).toContain("Freshness target");
  expect(document.body.textContent).not.toContain("Data is late");
});

it("keeps the known-late wording when a known load is past the target too", async () => {
  const old = new Date(Date.now() - 48 * 3_600_000).toISOString();
  const input = fresh(old).inputs[0] as ReturnType<typeof fresh>["inputs"][0];
  await show({
    ...metric,
    freshness_target_hours: 36,
    data_freshness: {
      ...fresh(old),
      inputs: [
        input,
        { ...input, node_id: "raw_table:shop.b", loaded_at: null },
      ],
    },
  });
  const trust = document.querySelector('[aria-label="Trust"]');
  expect(trust?.textContent).toContain("past the 36 h target");
  expect(trust?.textContent).not.toContain("load time is unknown");
  expect(document.body.textContent).toContain("Data is late");
  expect(document.body.textContent).not.toContain("Data may be late");
});

it("says an unknown load time is unknown, not past the target", async () => {
  const recent = new Date(Date.now() - 3_600_000).toISOString();
  const input = fresh(recent).inputs[0] as ReturnType<
    typeof fresh
  >["inputs"][0];
  await show({
    ...metric,
    freshness_target_hours: 36,
    data_freshness: {
      ...fresh(recent),
      inputs: [
        input,
        { ...input, node_id: "raw_table:shop.b", loaded_at: null },
      ],
    },
  });
  const trust = document.querySelector('[aria-label="Trust"]');
  expect(trust?.textContent).toContain("an input's load time is unknown");
  expect(trust?.textContent).not.toContain("past the 36 h target");
  expect(trust?.textContent).not.toContain("within");
  expect(document.body.textContent).toContain("Data may be late");
  expect(document.body.textContent).toContain(
    "An input has no recorded load time",
  );
  expect(document.body.textContent).not.toContain("Data is late");
});

it("counts an input whose source had no new rows from when it was checked", async () => {
  const hours = (n: number) =>
    new Date(Date.now() - n * 3_600_000).toISOString();
  const input = fresh(hours(1)).inputs[0] as ReturnType<
    typeof fresh
  >["inputs"][0];
  const quiet = { ...input, node_id: "raw_table:shop.b", loaded_at: null };
  const data_freshness = (checked_at: string) => ({
    ...fresh(hours(1)),
    inputs: [input, { ...quiet, source_updated_at: null, checked_at }],
  });
  await show({
    ...metric,
    freshness_target_hours: 36,
    data_freshness: data_freshness(hours(2)),
  });
  const trust = document.querySelector('[aria-label="Trust"]');
  expect(trust?.textContent).toContain(
    "loaded or checked within the 36 h target",
  );
  expect(trust?.textContent).toContain("Oldest input load or check");
  expect(trust?.textContent).toContain("No new rows. Checked");
  expect(document.body.textContent).not.toMatch(/Data (is|may be) late/u);
});

it("says data is late when a source was last checked before the target", async () => {
  const old = new Date(Date.now() - 48 * 3_600_000).toISOString();
  const input = fresh(old).inputs[0] as ReturnType<typeof fresh>["inputs"][0];
  await show({
    ...metric,
    freshness_target_hours: 36,
    data_freshness: {
      ...fresh(old),
      inputs: [
        {
          ...input,
          loaded_at: null,
          source_updated_at: null,
          checked_at: old,
        },
      ],
    },
  });
  expect(document.body.textContent).toContain("Data is late");
});

it("words the target clause as a load measure, not a source-update one", async () => {
  const hours = (n: number) =>
    new Date(Date.now() - n * 3_600_000).toISOString();
  const input = fresh(hours(1)).inputs[0] as ReturnType<
    typeof fresh
  >["inputs"][0];
  await show({
    ...metric,
    freshness_target_hours: 36,
    data_freshness: {
      ...fresh(hours(1)),
      inputs: [{ ...input, source_updated_at: hours(72), loaded_at: hours(1) }],
    },
  });
  const trust = document.querySelector('[aria-label="Trust"]');
  expect(trust?.textContent).toContain("loaded within the 36 h target");
  expect(document.body.textContent).not.toContain("Data is late");
});

it("keeps the model on breakdowns whose field labels collide", async () => {
  await show({
    ...metric,
    split_by: [
      "orders.channel",
      "sessions.channel",
      "orders.channel",
      "orders.country",
    ],
  });
  expect(sideText("Reading it")).toContain(
    "Channel (Orders), Channel (Sessions), Country",
  );
});

it("reads unavailable with no input times and shows the target as its own fact", async () => {
  await show({
    ...metric,
    freshness_target_hours: 36,
    data_freshness: {
      transformed_at: null,
      complete: true,
      inputs: [
        {
          node_id: "raw_table:shop.orders",
          label: "Orders input",
          loaded_at: null,
          source_updated_at: null,
        },
      ],
    },
  });
  const trust = document.querySelector('[aria-label="Trust"]');
  expect(trust?.textContent).toContain("Data freshness unavailable");
  expect(trust?.textContent).toContain("Freshness target");
});

it("makes no within or past claim without a target", async () => {
  const recent = new Date(Date.now() - 3_600_000).toISOString();
  await show({ ...metric, data_freshness: fresh(recent) });
  const trust = document.querySelector('[aria-label="Trust"]');
  expect(trust?.textContent).toContain("Data through");
  expect(trust?.textContent).not.toMatch(/within|past the/);
});

it("shows six split names, once each, and folds the rest", async () => {
  const names = Array.from({ length: 35 }, (_, i) => `dim_${String(i)}`);
  await show({
    ...metric,
    split_by: [...names, ...names.map((n) => n.toUpperCase())],
  });
  expect(sideText("Reading it")).toContain("and 29 more");
  const fold = document.querySelector<HTMLDetailsElement>(
    '[aria-label="Reading it"] details',
  );
  expect(fold?.open).toBe(false);
  expect(fold?.textContent).toContain("Dim 6");
  expect(fold?.textContent.match(/Dim 6/g)).toHaveLength(1);
});

it("names a breakdown by the author's name in the Values block, as the picker does", async () => {
  await show({
    ...metric,
    split_by: ["orders.channel", "sessions.channel", "orders.country"],
    values: {
      breakdown: "none",
      compare: "previous_period",
      date: null,
      grain: "month",
      matures_after_days: 0,
      period: "last_12_months",
      periods: ["last_12_months"],
      breakdowns: {
        order_channel: "orders.channel",
        channel_alias: "orders.channel",
        traffic_channel: "sessions.channel",
      },
    },
  });
  expect(sideText("Reading it")).toContain(
    "Split byOrder channel, Traffic channel, Country",
  );
});

it("names a model.field breakdown by its field alone", async () => {
  await show({
    ...metric,
    split_by: [
      "fct_orders_base__orders.channel",
      "fct_orders_base__orders.shipping_country_code",
    ],
  });
  expect(sideText("Reading it")).toContain(
    "Split byChannel, Shipping country code",
  );
  expect(sideText("Reading it")).not.toContain("fct_orders");
});

const written: Metric = {
  ...metric,
  tags: [...metric.tags, "importance:high"],
  demo_business_owner: "Ana Berg",
  documentation: {
    "Why it matters": "The shop lives on it.",
    "Not for": "Profit questions.",
    "Not the same as": "[[orders]] counts orders, not money.",
    Caveats: "Refunds land late.",
    Decisions: "Commercial sets the plan.",
    "When it moves": "Check refunds first.",
    "Read it by": "orders.country, orders.channel",
    "Also called": "Revenue, turnover",
  },
  moves_with: [
    {
      metric: "orders",
      dataset: "shop",
      label: "Orders",
      importance: "high",
      direction: "same way",
      reason: "more orders bring more sales",
    },
  ],
};
const SECTION_NAMES = [
  "When to use",
  "Not the same as",
  "Why it matters",
  "Not for",
  "Caveats",
  "Decisions",
  "When it moves",
  "Moves with",
];

it("shows Not written yet in every section the metric leaves out", async () => {
  await show(metric);
  for (const name of SECTION_NAMES.filter((each) => each !== "When to use")) {
    const section = document.querySelector(`section[aria-label="${name}"]`);
    expect(section?.textContent, name).toContain("Not written yet");
  }
  const line = document.querySelector("[data-completeness]");
  expect(line?.textContent).toContain("3 of 12 sections written");
  expect(line?.textContent).toContain("Why it matters");
});

it("writes every section, links Moves with, and counts all twelve", async () => {
  await show(written);
  for (const name of SECTION_NAMES) {
    const section = document.querySelector(`section[aria-label="${name}"]`);
    expect(section, name).not.toBeNull();
    expect(section?.textContent, name).not.toContain("Not written yet");
  }
  expect(
    document
      .querySelector('section[aria-label="Moves with"] a')
      ?.getAttribute("href"),
  ).toBe("/catalog/metrics/shop/orders");
  expect(document.querySelector("[data-completeness]")?.textContent).toContain(
    "12 of 12 sections written",
  );
  const side = document.querySelector('aside[aria-label="Details"]');
  expect(side?.textContent).toContain("Revenue, turnover");
  expect(side?.textContent).toContain("country, channel");
});

const fold = (title: string) =>
  document.querySelector(`details[data-fold="${title}"]`);
const preview = (title: string) =>
  fold(title)?.querySelector(".fold-preview")?.textContent;
const mart = (name: string) => ({
  kind: "dbt_model" as const,
  id: `dbt_model:${name}`,
  name,
  summary: "",
  aliases: [],
  from_template: false,
});
const move = (name: string, label: string, importance: "high" | "low") => ({
  metric: name,
  dataset: "shop",
  label,
  importance,
  direction: "same way" as const,
  reason: "they go together",
});

it("opens the sections that stop a wrong reading and folds the rest, closed on load", async () => {
  await show(written);
  const folded = [...document.querySelectorAll(".folds > details")];
  expect(folded.map((each) => each.getAttribute("data-fold"))).toEqual([
    "Why it matters",
    "Decisions it drives",
    "Moves with",
    "Built from",
    "Related metrics",
  ]);
  expect(folded.every((each) => !(each as HTMLDetailsElement).open)).toBe(true);
  for (const name of [
    "What it measures",
    "When to use",
    "Not the same as",
    "Caveats",
    "How it is computed",
  ]) {
    const section = document.querySelector(`section[aria-label="${name}"]`);
    expect(section, name).not.toBeNull();
    expect(section?.closest("details"), name).toBeNull();
  }
  for (const name of [
    "Why it matters",
    "Not for",
    "Decisions",
    "When it moves",
  ])
    expect(
      document
        .querySelector(`section[aria-label="${name}"]`)
        ?.closest("details"),
      name,
    ).not.toBeNull();
});

it("previews each fold in one line, written or not", async () => {
  await show({
    ...written,
    documentation: {
      ...written.documentation,
      "Why it matters": "The **shop** lives on it. A second sentence.",
    },
    lineage_summary: {
      ...written.lineage_summary,
      marts: [mart("fct_orders"), mart("int_orders"), mart("stg_orders")],
    },
  });
  expect(preview("Why it matters")).toBe("The shop lives on it.");
  expect(preview("Decisions it drives")).toBe("Commercial sets the plan.");
  expect(preview("Moves with")).toBe("Orders");
  expect(preview("Built from")).toBe("Shop dataset, fct_orders and 2 models");
  expect(fold("Moves with")?.querySelector(".tab-count")?.textContent).toBe(
    "1",
  );
});

it("previews an unwritten fold as Not written yet and says it inside", async () => {
  await show(metric);
  for (const title of ["Why it matters", "Decisions it drives", "Moves with"]) {
    expect(preview(title), title).toBe("Not written yet");
    expect(fold(title)?.textContent, title).toContain("Not written yet.");
  }
  expect(preview("Built from")).toBe("Shop dataset");
});

it("names the first two it moves with, then how many more", async () => {
  await show({
    ...written,
    moves_with: [
      move("a", "Orders", "high"),
      move("b", "Average order value", "high"),
      move("c", "Refunds", "low"),
      move("d", "Returns", "low"),
      move("e", "Visits", "low"),
    ],
  });
  expect(preview("Moves with")).toBe("Orders, Average order value and 3 more");
});

it("names both when it moves with two, and one alone", async () => {
  await show({
    ...written,
    moves_with: [move("a", "Orders", "high"), move("b", "Refunds", "low")],
  });
  expect(preview("Moves with")).toBe("Orders and Refunds");
});

it("orders the side column and closes Used on and Details", async () => {
  await show({
    ...written,
    tags: [...metric.tags, "importance:high"],
    trust: { tests: { passing: 1, failing: 0, total: 1, last_run_at: null } },
    budget_owner: "marketing",
  });
  const side = document.querySelector('aside[aria-label="Details"]');
  const order = [
    ...(side?.querySelectorAll(
      "[data-completeness], section[aria-label], [data-side-fold]",
    ) ?? []),
  ].map(
    (each) =>
      each.getAttribute("aria-label") ?? each.getAttribute("data-side-fold"),
  );
  expect(order).toEqual([
    "Documentation completeness",
    "Trust",
    "Owners",
    "Reading it",
    "Used on",
    "Details",
  ]);
  for (const title of ["Used on", "Details"])
    expect(
      side?.querySelector<HTMLDetailsElement>(
        `[data-side-fold="${title}"] details`,
      )?.open,
      title,
    ).toBe(false);
  const names = (title: string) =>
    [
      ...(side?.querySelectorAll(`section[aria-label="${title}"] dt`) ?? []),
    ].map((dt) => dt.textContent);
  expect(names("Trust")).toEqual([
    "Catalog published",
    "Data freshness",
    "Tests",
  ]);
  expect(names("Owners")).toEqual(["Business owner", "Budget owner"]);
  expect(names("Reading it")).toEqual([
    "Better when",
    "Format",
    "Adds up as",
    "Can also be read by",
  ]);
  expect(
    side?.querySelector('[data-side-fold="Used on"] summary')?.textContent,
  ).toContain("1 report");
  const details = [
    ...(side?.querySelectorAll('[data-side-fold="Details"] dt') ?? []),
  ].map((dt) => dt.textContent);
  expect(details).toEqual([
    "Name in code",
    "AML source",
    "Also called",
    "Dataset",
    "Tier",
    "Importance",
    "Tags",
    "Explained in",
  ]);
  const copy = side?.querySelector(
    '[data-side-fold="Details"] [aria-label="Copy name in code"]',
  );
  expect(copy).not.toBeNull();
  expect(copy?.previousElementSibling?.textContent).toBe("net_sales");
});

it("lists Can also be read by only when it is written", async () => {
  await show(metric);
  expect(
    document.querySelector('aside [aria-label="Reading it"]')?.textContent,
  ).not.toContain("Can also be read by");
});

it("tells Split by from Can also be read by when both are shown", async () => {
  await show({
    ...metric,
    split_by: ["orders.channel"],
    documentation: { "Read it by": "orders.country" },
  });
  const reading = sideText("Reading it");
  expect(reading).toContain("Split byChannel");
  expect(reading).toContain("Can also be read bycountry");
  expect(reading).not.toMatch(/(?<!Can also be )read it by/i);
});

it("says Not recorded yet in the Trust group when the metric has no data freshness", async () => {
  const base = { ...metric, freshness_target_hours: 36 };
  // The API may omit the field or send null.
  for (const detail of [base, { ...base, data_freshness: null } as never]) {
    document.body.replaceChildren();
    await show(detail);
    const trust = document.querySelector('[aria-label="Trust"]');
    expect(trust?.textContent).toContain("Data freshnessNot recorded yet");
    // The target keeps its own fact.
    expect(trust?.textContent).toContain("Freshness targetWithin 36 hours");
  }
});

it("says Data may be late, with no past or within claim, when every load time is unknown", async () => {
  const input = fresh("2026-11-28T09:00:00Z").inputs[0] as ReturnType<
    typeof fresh
  >["inputs"][0];
  await show({
    ...metric,
    freshness_target_hours: 36,
    data_freshness: {
      ...fresh("2026-11-28T09:00:00Z"),
      inputs: [
        { ...input, loaded_at: null },
        { ...input, node_id: "raw_table:shop.b", loaded_at: null },
      ],
    },
  });
  const trust = document.querySelector('[aria-label="Trust"]');
  expect(trust?.textContent).toContain("an input's load time is unknown");
  expect(trust?.textContent).not.toContain("past");
  expect(trust?.textContent).not.toContain("within");
  expect(document.body.textContent).toContain("Data may be late");
  expect(document.body.textContent).not.toContain("Data is late");
});

it("is not late when the only old input is frozen", async () => {
  const recent = new Date(Date.now() - 3_600_000).toISOString();
  const old = new Date(Date.now() - 480 * 3_600_000).toISOString();
  const input = fresh(recent).inputs[0] as ReturnType<
    typeof fresh
  >["inputs"][0];
  const frozen = {
    ...input,
    node_id: "raw_table:old.orders",
    loaded_at: old,
    frozen: true as const,
  };
  for (const inputs of [[input, frozen], [frozen]]) {
    document.body.replaceChildren();
    await show({
      ...metric,
      freshness_target_hours: 36,
      data_freshness: { ...fresh(recent), inputs },
    });
    expect(document.body.textContent).not.toContain("Data is late");
    expect(document.body.textContent).not.toContain("Data may be late");
    expect(document.body.textContent).toContain("Frozen, through");
    // Only a load that is really recent is said to be within the target.
    const text = document.body.textContent;
    expect(text.includes("loaded within the 36 h target")).toBe(
      inputs.length === 2,
    );
    expect(text.includes("every input is frozen")).toBe(inputs.length === 1);
  }
});

it("warns when no input and no source has any recorded time", async () => {
  const input = fresh("2026-11-28T09:00:00Z").inputs[0] as ReturnType<
    typeof fresh
  >["inputs"][0];
  await show({
    ...metric,
    freshness_target_hours: 36,
    data_freshness: {
      transformed_at: null,
      complete: false,
      inputs: [{ ...input, loaded_at: null, source_updated_at: null }],
    },
  });
  expect(document.body.textContent).toContain(
    "Data may be late. No input has a recorded load time.",
  );
});

it("says Unknown, not a dash, for an upstream input with no load or source update time", async () => {
  await show({
    ...metric,
    data_freshness: {
      transformed_at: null,
      complete: true,
      inputs: [
        {
          node_id: "raw_table:shop.orders",
          label: "Orders input",
          loaded_at: null,
          source_updated_at: null,
        },
      ],
    },
  });
  const list = document.querySelector('[aria-label="Trust"] details ul');
  expect(list?.textContent).toContain("Loaded Unknown");
  expect(list?.textContent).toContain("Source updated Unknown");
  expect(list?.textContent).not.toContain("\u2014");
});

it("says Data may be late for an incomplete trace with an unknown load", async () => {
  const input = fresh("2026-11-28T09:00:00Z").inputs[0] as ReturnType<
    typeof fresh
  >["inputs"][0];
  await show({
    ...metric,
    freshness_target_hours: 36,
    data_freshness: {
      ...fresh("2026-11-28T09:00:00Z"),
      complete: false,
      inputs: [{ ...input, loaded_at: null }],
    },
  });
  const trust = document.querySelector('[aria-label="Trust"]');
  expect(trust?.textContent).toContain("an input's load time is unknown");
  expect(trust?.textContent).not.toContain("past");
  expect(trust?.textContent).not.toContain("within");
  expect(document.body.textContent).toContain("Data may be late");
});

it("leaves out usage, followers and any Not documented row", async () => {
  await show(metric, undefined, (seeded) => {
    seeded.setQueryData(meQuery.queryKey, {
      kind: "person",
      id: "reader",
      email: "reader@example.com",
      name: "Reader",
      theme: "system",
      may_admin: false,
      access_version: "v1",
    });
    seeded.setQueryData(ownersQuery("shop.net_sales").queryKey, {
      owner_team: "commercial",
      owner: { email: "owner@example.com", name: "Alex", title: null },
      follower_count: 3,
      following: false,
      can_assign: false,
    });
  });
  expect(
    document.querySelector('aside[aria-label="Details"]')?.textContent,
  ).toContain("Alex");
  const aside = document
    .querySelector('aside[aria-label="Details"]')
    ?.cloneNode(true) as HTMLElement;
  aside.querySelector("[data-completeness]")?.remove();
  const text = aside.textContent;
  for (const gone of [
    "Usage",
    "last 30 days",
    "Followers",
    "follower",
    "Not documented",
    "Not specified",
    "Not set",
  ])
    expect(text, gone).not.toContain(gone);
});

it("names a metric without importance, owner, tier or direction in the panel", async () => {
  await show({ ...written, tags: [], demo_business_owner: undefined });
  const panel = document.querySelector("[data-completeness]")?.textContent;
  expect(panel).toContain(
    "Not set: Business owner, Importance, Tier, Better when.",
  );
  expect(panel).toContain("of 12 sections written");
});

it("names only Importance when the other side facts are set", async () => {
  await show({ ...written, tags: ["tier:driver", "direction:up"] });
  const panel = document.querySelector("[data-completeness]")?.textContent;
  expect(panel).toContain("Not set: Importance.");
  expect(panel).not.toContain("Not written yet: Importance");
});

it("shows a masking warning in the side column, outside the closed Details", async () => {
  await show({
    ...written,
    policy_tags: [],
    policy_tags_fallback: true,
    policy_tags_unfit: ["pii"],
  });
  const side = document.querySelector('aside[aria-label="Details"]');
  for (const note of ["fallback", "unfit"]) {
    const found = side?.querySelector(`[data-policy-tags-note="${note}"]`);
    expect(found, note).not.toBeNull();
    expect(found?.closest("details")).toBeNull();
  }
});

it("keeps the lineage out of the page until Built from opens, and keeps it mounted when closed", async () => {
  await show(written);
  const built = fold("Built from") as HTMLDetailsElement;
  expect(built.querySelector("[data-loading]")).toBeNull();
  const toggle = (open: boolean) => {
    act(() => {
      built.open = open;
      built.dispatchEvent(new Event("toggle"));
    });
  };
  toggle(true);
  expect(built.querySelector("[data-loading]")).not.toBeNull();
  toggle(false);
  expect(built.querySelector("[data-loading]")).not.toBeNull();
  // The embed draws the one "Open full lineage" link; the page adds none.
  expect(built.textContent).not.toContain("Open full lineage");
});

it("shows the masking warnings once when Details is open", async () => {
  await show({
    ...written,
    policy_tags: [{ name: "pii", description: null, masked: false }] as never,
    policy_tags_fallback: true,
    policy_tags_unfit: ["pii"],
  });
  const aside = document.querySelector('aside[aria-label="Details"]');
  const details = aside?.querySelector('[data-side-fold="Details"] details');
  if (details instanceof HTMLDetailsElement) details.open = true;
  for (const note of ["fallback", "unfit"])
    expect(
      aside?.querySelectorAll(`[data-policy-tags-note="${note}"]`),
      note,
    ).toHaveLength(1);
  expect(
    aside
      ?.querySelector('[data-policy-tag="pii"]')
      ?.getAttribute("data-policy-tag-unfit"),
  ).toBe("true");
});

it("reads Not visible to you for the formula and the AQL when the definition is hidden", async () => {
  await show({ ...written, definition_hidden: true });
  const panel = document.querySelector("[data-definition-hidden]");
  expect(panel?.querySelectorAll("[data-not-visible]")).toHaveLength(2);
  expect(panel?.textContent).toContain("Not visible to you");
  const page = document.body.textContent;
  expect(page).not.toContain("Sales less refunds.");
  expect(page).not.toContain("safe_divide(orders, 2)");
  expect(document.querySelector("[data-fraction]")).toBeNull();
  expect(
    document.querySelector('button[aria-label="Copy AQL expression"]'),
  ).toBeNull();
});

const anchor = (name: string) => ({
  id: `metric:shop.${name}`,
  name,
  label: name,
  kind: "metric" as const,
  summary: "",
  aliases: [],
  from_template: false,
});

it("previews Related metrics by the lists that have members", async () => {
  await show({
    ...written,
    built_from: { anchors: [], truncated: false },
    used_by: { anchors: [anchor("a"), anchor("b")], truncated: false },
    mentioned_by: { anchors: [anchor("c")], truncated: false },
  });
  expect(preview("Related metrics")).toBe("Used in 2, mentioned in 1");
  expect(fold("Related metrics")?.textContent).toContain("Mentioned in");
});

it("previews Related metrics as None when all three lists are empty", async () => {
  await show({ ...written, built_from: { anchors: [], truncated: false } });
  expect(preview("Related metrics")).toBe("None");
});

it("gives the folds a hidden heading above their own", async () => {
  await show(written);
  const heading = document.querySelector(".folds > h2");
  expect(heading?.textContent).toBe("More about this metric");
  expect(heading?.className).toContain("sr-only");
});

it("marks a cut-short Related metrics count with a plus", async () => {
  await show({
    ...written,
    built_from: { anchors: [], truncated: false },
    used_by: { anchors: [anchor("a"), anchor("b")], truncated: true },
    mentioned_by: { anchors: [], truncated: false },
  });
  expect(preview("Related metrics")).toBe("Used in 2+");
});

const sideText = (title: string) =>
  document.querySelector(`aside section[aria-label="${title}"]`)?.textContent ??
  "";

it("shows the guides A5 facts when the answer carries them", async () => {
  await show({
    ...metric,
    freshness_target_hours: 24,
    technical_owner: "Data platform",
    time_grain: "week",
    split_by: ["region", "sales_channel"],
    time_column: "orders.placed_at",
    used_on: { pages: 2, reports: 4 },
    changes: {
      count: 12,
      latest: { subject: "Exclude test orders", at: "2026-11-12T12:00:00Z" },
    },
  });
  expect(sideText("Trust")).toContain("Freshness targetWithin 24 hours");
  expect(sideText("Owners")).toContain("Technical ownerData platform");
  expect(sideText("Reading it")).toContain("Time grainWeek");
  expect(sideText("Reading it")).toContain("Split byRegion, Sales channel");
  expect(
    document.querySelector('[data-side-fold="Details"]')?.textContent,
  ).toContain("Time columnorders.placed_at");
  expect(
    document.querySelector('[data-side-fold="Used on"] summary')?.textContent,
  ).toContain("2 pages, 4 reports");
  expect(fold("Changes")?.querySelector("summary")?.textContent).toContain(
    "Exclude test orders, 12 Nov",
  );
  expect(
    fold("Changes")?.querySelector("[data-latest-change]")?.textContent,
  ).toContain("Exclude test orders");
  expect((fold("Changes") as HTMLDetailsElement).open).toBe(false);
  const order = [...document.querySelectorAll("[data-fold]")].map((each) =>
    each.getAttribute("data-fold"),
  );
  expect(order.at(-1)).toBe("Changes");
  expect(order.at(-2)).toBe("Related metrics");
});

it("leaves the guides A5 facts out when the answer lacks them", async () => {
  await show(metric);
  expect(document.body.textContent).not.toContain("Freshness target");
  expect(document.body.textContent).not.toContain("Technical owner");
  expect(document.body.textContent).not.toContain("Time grain");
  expect(document.body.textContent).not.toContain("Split by");
  expect(document.body.textContent).not.toContain("Time column");
  expect(fold("Changes")).toBeNull();
});

it("leaves a zero part of Used on out", async () => {
  await show({ ...metric, used_on: { pages: 0, reports: 3 } });
  const summary = document.querySelector(
    '[data-side-fold="Used on"] summary',
  )?.textContent;
  expect(summary).toContain("3 reports");
  expect(summary).not.toContain("page");
});

it("names the apps that read the metric, each with a link", async () => {
  await show({
    ...metric,
    used_on: {
      pages: 0,
      reports: 0,
      apps: [{ name: "purchasing", label: "Purchasing" }],
    },
  });
  const used = document.querySelector('[data-side-fold="Used on"]');
  expect(used?.querySelector("summary")?.textContent).toContain("1 app");
  expect(used?.querySelector('a[href^="/apps/purchasing"]')?.textContent).toBe(
    "Purchasing",
  );
});

it("says so when nothing uses the metric", async () => {
  await show({ ...metric, used_on: { pages: 0, reports: 0 } });
  expect(
    document.querySelector('[data-side-fold="Used on"] summary')?.textContent,
  ).toContain("Not on a page yet");
});

it("previews one change and a history with no newest entry", async () => {
  await show({
    ...metric,
    changes: {
      count: 1,
      latest: { subject: "Rename it", at: "2026-01-05T12:00:00Z" },
    },
  });
  expect(fold("Changes")?.querySelector("summary")?.textContent).toContain(
    "Rename it, 5 Jan",
  );
});

it("says the latest change is not recorded when only the count is known", async () => {
  await show({ ...metric, changes: { count: 3, latest: null } });
  expect(fold("Changes")?.querySelector("summary")?.textContent).toContain(
    "Latest change not recorded",
  );
  expect(fold("Changes")?.textContent).toContain(
    "3 changes, the latest not recorded.",
  );
  expect(fold("Changes")?.textContent).not.toContain("No changes recorded");
});

it("previews an empty history", async () => {
  await show({ ...metric, changes: { count: 0, latest: null } });
  expect(fold("Changes")?.querySelector("summary")?.textContent).toContain(
    "No changes yet",
  );
});

it("reads the metric detail without query parameters, since the route always sends trust", async () => {
  const urls: string[] = [];
  vi.stubGlobal("fetch", (input: Request) => {
    urls.push(input.url);
    return Promise.resolve(Response.json(metric));
  });
  try {
    await new QueryClient().query(metricQuery("shop", "net_sales"));
  } finally {
    vi.unstubAllGlobals();
  }
  expect(new URL(urls[0] ?? "", "http://x").search).toBe("");
});

it("names an unwritten Not for as When not to use in the completeness line", async () => {
  await show(metric);
  const panel = document.querySelector("[data-completeness]")?.textContent;
  expect(panel).toContain("When not to use");
  expect(panel).not.toMatch(/Not written yet:[^.]*Not for/);
});
