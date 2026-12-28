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
import { brandQuery, parseBrand } from "../../shell/brand";
import { DEFAULT_LOOK } from "../../shell/brand-look.fixture";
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

// The chart is drawn by ECharts, which has its own tests; this records what the
// page hands it.
vi.mock("./trend", () => ({
  default: (props: {
    name: string;
    fromZero: boolean;
    arriving?: { from: string; text: string };
    against?: { name: string };
  }) => (
    <div
      data-trend={props.name}
      data-from-zero={String(props.fromZero)}
      data-arriving={props.arriving && JSON.stringify(props.arriving)}
      data-against={props.against?.name}
    />
  ),
}));

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const stamp = { git_sha: "abc", synced_at: "2026-10-30T10:00:00Z" };
const metric: Metric = {
  id: "metric:shop.net_sales",
  name: "net_sales",
  label: "Net sales",
  dataset: "shop",
  defined_in: "semantic/custom_sales.aml",
  definition: "A **sale**. See [[orders]] and another metric.",
  question: "- Each day",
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
  search = "",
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
      initialEntries: [`/catalog/metrics/shop/net_sales${search}`],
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
const fold = (title: string) =>
  document.querySelector(`details[data-fold="${title}"]`);
const foldBody = (title: string) => fold(title)?.querySelector(".fold-body");
const preview = (title: string) =>
  fold(title)?.querySelector(".fold-preview")?.textContent;
const section = (name: string) =>
  document.querySelector(`section[aria-label="${name}"]`);
const trust = () => foldBody("Freshness and tests");
const about = () => foldBody("Name, owner and code");
const splitIt = () => foldBody("Split it by")?.textContent ?? "";
/** The sections a reader sees without opening anything, in the page's order. */
const openSections = () =>
  [...document.querySelectorAll("section[aria-label]")]
    .filter((each) => each.closest("details") === null)
    .map((each) => each.getAttribute("aria-label"));
const facts = (within: Element | null | undefined) =>
  Object.fromEntries(
    [...(within?.querySelectorAll("dl > div") ?? [])].map((row) => [
      row.querySelector("dt")?.textContent ?? "",
      row.querySelector("dd")?.textContent ?? "",
    ]),
  );
const completeness = () =>
  document.querySelector("[data-completeness]")?.textContent;
const showQuality = (data: Metric) =>
  show(data, undefined, undefined, "?tab=quality");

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
  const counted = section("How it is counted");
  expect(counted?.textContent).toContain("Sales less refunds.");
  const code = about();
  expect(code?.querySelector("[data-fraction]")).not.toBeNull();
  expect(
    code?.querySelector('[aria-label="Copy AQL expression"]'),
  ).not.toBeNull();
  expect(
    code?.querySelector('[aria-label="Copy name in code"]'),
  ).not.toBeNull();
  // No file path and no command: the page is for a reader.
  expect(document.body.textContent).not.toContain("AML source");
  expect(document.body.textContent).not.toContain("semantic/custom_sales.aml");
  expect(document.body.textContent).not.toContain("mb query");
  expect(document.querySelector('[aria-label="Copy query"]')).toBeNull();
  expect(document.querySelector("aside")).toBeNull();
  // A metric with no `values` block has no number to show.
  expect(section("The number now")).toBeNull();
  expect(
    document.querySelector(".metric-hero")?.hasAttribute("data-number"),
  ).toBe(false);
  expect(links).toContain(
    "/catalog/lineage/dbt_column%3Aorders.net_sales?up=3&down=0&level=columns",
  );
  expect(document.body.textContent).toContain("Higher is better");
  expect(document.body.textContent).toContain("Not published yet");
  expect(document.body.textContent).toContain("Not all are listed");
  expect(document.body.textContent).toContain("another metric");
  expect(
    [...document.querySelectorAll("dt")].some(
      (row) => row.textContent === "Owner",
    ),
  ).toBe(false);
  expect(links.some((link) => link?.includes("another"))).toBe(false);
});

it("lays the page out in the template's order, with the facts in closed rows", async () => {
  await show({
    ...written,
    lineage_summary: {
      ...written.lineage_summary,
      marts: [mart("fct_orders")],
    },
  });
  expect(openSections()).toEqual([
    "What it measures",
    "The question it answers",
    "What it helps decide",
    "How it is counted",
    "Watch out",
    "When it moves",
    "Use instead",
  ]);
  const chain = [
    ...document.querySelectorAll('ol[aria-label="From dataset to source"] a'),
  ].map((link) => link.getAttribute("href"));
  expect(chain).toEqual([
    "/catalog/datasets/shop",
    "/catalog/lineage/dbt_model%3Afct_orders",
    "/catalog/lineage/dbt_column%3Aorders.net_sales?up=3&down=0&level=columns",
  ]);
  expect(facts(about())).toMatchObject({
    "Full name": "Net sales",
    "Business owner": "Ana Berg (example)",
    Format: "Number",
    "Better when": "Higher is better",
    Dataset: "Shop",
  });
  expect(facts(about()).Tags).toContain("tier:driver");
  expect(facts(foldBody("Split it by"))["Adds up as"]).toBe("Ratio");
  expect(
    about()?.querySelector('a[href="/catalog/datasets/shop"]')?.closest("dd")
      ?.previousElementSibling?.textContent,
  ).toBe("Dataset");
  expect(
    foldBody("Used on")?.querySelector(
      'a[href="/reports/executive/flash.html"]',
    ),
  ).not.toBeNull();
});

it("keeps what was left out under how the number is counted", async () => {
  await show(written);
  expect(section("How it is counted")?.textContent).toContain(
    "Left out: VAT, shipping.",
  );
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

it("says so inside Used on when no report uses the metric", async () => {
  await show({ ...metric, reports: [] });
  expect(preview("Used on")).toBe("Not on a report yet");
  expect(foldBody("Used on")?.textContent).toContain(
    "Nothing shows this metric yet.",
  );
});

it("keeps an unsupported formula and its AQL on the metric page", async () => {
  const aql = "where(orders, channel == 'web')";
  await show({ ...metric, aql });
  expect(document.querySelector("h1")?.textContent).toBe("Net sales");
  expect(about()?.textContent).toContain("The formula cannot be typeset");
  expect(
    [...(about()?.querySelectorAll("code") ?? [])].map(
      (code) => code.textContent,
    ),
  ).toContain(aql);
});
it("shows a loading state", async () => {
  await show();
  expect(document.querySelector("[data-loading]")?.textContent).toContain(
    "the metric",
  );
});
it("says nobody has described a metric with no definition", async () => {
  await show({ ...metric, definition: null });
  expect(section("What it measures")?.textContent).toBe(
    "Nobody has described it yet.",
  );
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
    short: "Written off",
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
  const text = trust()?.textContent;
  expect(text).toContain("30 Oct 2026");
  expect(text).toContain("UTC");
  expect(text).not.toContain("2026-10-30T");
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
  const freshness = trust()?.querySelector("details");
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

it("puts freshness in a closed row, not above What it measures", async () => {
  const recent = new Date(Date.now() - 3_600_000).toISOString();
  await show({
    ...metric,
    freshness_target_hours: 36,
    data_freshness: fresh(recent),
  });
  expect(
    document.querySelector('[aria-label="Data freshness"]')?.closest("details"),
  ).not.toBeNull();
  const shown = trust();
  expect(shown?.textContent).toMatch(/Data through \d+ \w{3},? \d\d:\d\d/);
  expect(shown?.textContent).toContain("within the 36 h target");
  expect(shown?.querySelector("details")?.open).toBe(false);
  expect(shown?.textContent).not.toContain("Freshness target");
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
  const measures = section("What it measures");
  expect(
    notice.compareDocumentPosition(measures as Node) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  const shown = trust();
  expect(shown?.textContent).toContain("past the 36 h target");
  expect(shown?.textContent).not.toContain("later than");
});

it("never claims within the target on partial evidence, and keeps the target as its own entry", async () => {
  const recent = new Date(Date.now() - 3_600_000).toISOString();
  await show({
    ...metric,
    freshness_target_hours: 36,
    data_freshness: { ...fresh(recent), complete: false },
  });
  const shown = trust();
  expect(shown?.textContent).toContain("Known data through");
  expect(shown?.textContent).not.toContain("within");
  expect(shown?.textContent).toContain("Freshness target");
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
  const shown = trust();
  expect(shown?.textContent).toContain("past the 36 h target");
  expect(shown?.textContent).not.toContain("load time is unknown");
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
  const shown = trust();
  expect(shown?.textContent).toContain("an input's load time is unknown");
  expect(shown?.textContent).not.toContain("past the 36 h target");
  expect(shown?.textContent).not.toContain("within");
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
  const shown = trust();
  expect(shown?.textContent).toContain(
    "loaded or checked within the 36 h target",
  );
  expect(shown?.textContent).toContain("Oldest input load or check");
  expect(shown?.textContent).toContain("No new rows. Checked");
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
  const shown = trust();
  expect(shown?.textContent).toContain("loaded within the 36 h target");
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
  expect(splitIt()).toContain("Channel (Orders), Channel (Sessions), Country");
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
  const shown = trust();
  expect(shown?.textContent).toContain("Data freshness unavailable");
  expect(shown?.textContent).toContain("Freshness target");
});

it("makes no within or past claim without a target", async () => {
  const recent = new Date(Date.now() - 3_600_000).toISOString();
  await show({ ...metric, data_freshness: fresh(recent) });
  const shown = trust();
  expect(shown?.textContent).toContain("Data through");
  expect(shown?.textContent).not.toMatch(/within|past the/);
});

it("names three splits on the closed row and every one once inside", async () => {
  const names = Array.from({ length: 35 }, (_, i) => `dim_${String(i)}`);
  await show({
    ...metric,
    split_by: [...names, ...names.map((n) => n.toUpperCase())],
  });
  expect(preview("Split it by")).toBe("Dim 0, Dim 1, Dim 2 and 32 more");
  expect((fold("Split it by") as HTMLDetailsElement).open).toBe(false);
  expect(splitIt().match(/Dim 6/g)).toHaveLength(1);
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
  expect(splitIt()).toContain(
    "In the Values tabOrder channel, Traffic channel, Country",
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
  expect(splitIt()).toContain(
    "In the Values tabChannel, Shipping country code",
  );
  expect(splitIt()).not.toContain("fct_orders");
});

const written: Metric = {
  ...metric,
  tags: [...metric.tags, "importance:high"],
  demo_business_owner: "Ana Berg",
  documentation: {
    Decision: "Commercial sets the plan.",
    "Left out": "VAT, shipping.",
    "Watch out":
      "- Refunds land late. They follow for weeks.\n- Gift cards count.",
    "Use instead": "- [[orders]]: how many, not how much",
    "When it moves":
      "Check refunds first.\n- [[orders]]: same way, more orders bring more sales",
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
  use_instead: [
    {
      metric: "orders",
      dataset: "shop",
      label: "Orders",
      reason: "how many, not how much",
    },
  ],
};

it("leaves out every section the metric has not written", async () => {
  await show(metric);
  expect(openSections()).toEqual([
    "What it measures",
    "The question it answers",
    "How it is counted",
  ]);
  expect(document.body.textContent).not.toContain("Not written yet");
  expect(document.querySelector("[data-completeness]")).toBeNull();
});

it("writes each point of Watch out apart, the moves and the other numbers as links", async () => {
  await show(written);
  expect(
    [...(section("Watch out")?.querySelectorAll("li") ?? [])].map((li) =>
      li.textContent.trim(),
    ),
  ).toEqual(["Refunds land late. They follow for weeks.", "Gift cards count."]);
  expect(section("Watch out")?.querySelector("li strong")?.textContent).toBe(
    "Refunds land late.",
  );
  const moves = section("When it moves");
  expect(moves?.textContent).toContain("Check refunds first.");
  expect(moves?.querySelectorAll("li")).toHaveLength(1);
  expect(moves?.textContent).not.toContain("same way, more orders");
  expect(moves?.querySelector("li a")?.getAttribute("href")).toBe(
    "/catalog/metrics/shop/orders",
  );
  const instead = section("Use instead");
  expect(instead?.querySelector("h2")?.textContent).toBe(
    "Looking for another number?",
  );
  expect(instead?.querySelector("a")?.getAttribute("href")).toBe(
    "/catalog/metrics/shop/orders",
  );
  expect(instead?.textContent).toContain("How many, not how much");
  // Nothing to put beside it without a number of the metric's own.
  expect(instead?.querySelector(".look-numbers")?.textContent).toBe("");
});

it("counts the nine sections on the Quality tab", async () => {
  await showQuality(written);
  expect(completeness()).toContain("9 of 9 sections written");
});

it("names the unwritten sections on the Quality tab", async () => {
  await showQuality(metric);
  expect(completeness()).toContain("3 of 9 sections written");
  expect(completeness()).toContain(
    "Not written yet: Decision, Watch out, Use instead, When it moves, Also called, Read it by.",
  );
});

const mart = (name: string) => ({
  kind: "dbt_model" as const,
  id: `dbt_model:${name}`,
  name,
  summary: "",
  aliases: [],
  from_template: false,
});
const move = (name: string, importance: "high" | "low") => ({
  metric: name,
  dataset: "shop",
  label: name.toUpperCase(),
  importance,
  direction: "same way" as const,
  reason: "they go together",
});

it("keeps every row under the sections closed on load", async () => {
  await show({
    ...written,
    changes: { count: 0, latest: null },
  });
  const folded = [...document.querySelectorAll(".folds > details")];
  expect(folded.map((each) => each.getAttribute("data-fold"))).toEqual([
    "Split it by",
    "Used on",
    "Built from",
    "Related metrics",
    "Freshness and tests",
    "Name, owner and code",
    "Changes",
  ]);
  expect(folded.every((each) => !(each as HTMLDetailsElement).open)).toBe(true);
  expect(preview("Built from")).toBe("Shop dataset");
});

it("previews the models under Built from and who owns the metric", async () => {
  await show({
    ...written,
    tags: [...written.tags, "owner:commercial"],
    lineage_summary: {
      ...written.lineage_summary,
      marts: [mart("fct_orders"), mart("int_orders"), mart("stg_orders")],
    },
  });
  expect(preview("Built from")).toBe("Shop dataset, fct_orders and 2 models");
  expect(preview("Name, owner and code")).toBe(
    "Driver, Commercial, also called Revenue, turnover",
  );
});

it("lists the first five it moves with, most important first, and folds the rest", async () => {
  await show({
    ...written,
    moves_with: [
      move("g", "low"),
      move("a", "high"),
      move("b", "high"),
      move("c", "low"),
      move("d", "low"),
      move("e", "low"),
      move("f", "low"),
    ],
  });
  const lists = [...(section("When it moves")?.querySelectorAll("ul") ?? [])];
  expect(
    lists.map((list) =>
      [...list.querySelectorAll("li a")].map((link) => link.textContent),
    ),
  ).toEqual([
    ["A", "B", "C", "D", "E"],
    ["F", "G"],
  ]);
  const rest = section("When it moves")?.querySelector("details");
  expect(rest?.open).toBe(false);
  expect(rest?.querySelector("summary")?.textContent).toBe("2 more");
});

it("lists Can also be read by only when it is written", async () => {
  await show({ ...metric, split_by: ["orders.channel"] });
  expect(splitIt()).not.toContain("Can also be read by");
});

it("tells the Values tab's splits from Can also be read by", async () => {
  await show({
    ...metric,
    split_by: ["orders.channel"],
    documentation: { "Read it by": "orders.country" },
  });
  expect(splitIt()).toContain("In the Values tabChannel");
  expect(splitIt()).toContain("Can also be read bycountry");
});

it("says Not recorded yet under Freshness when the metric has no data freshness", async () => {
  const base = { ...metric, freshness_target_hours: 36 };
  // The API may omit the field or send null.
  for (const detail of [base, { ...base, data_freshness: null } as never]) {
    document.body.replaceChildren();
    await show(detail);
    const shown = trust();
    expect(shown?.textContent).toContain("Data freshnessNot recorded yet");
    // The target keeps its own fact.
    expect(shown?.textContent).toContain("Freshness targetWithin 36 hours");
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
  const shown = trust();
  expect(shown?.textContent).toContain("an input's load time is unknown");
  expect(shown?.textContent).not.toContain("past");
  expect(shown?.textContent).not.toContain("within");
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
  const list = trust()?.querySelector("details ul");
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
  const shown = trust();
  expect(shown?.textContent).toContain("an input's load time is unknown");
  expect(shown?.textContent).not.toContain("past");
  expect(shown?.textContent).not.toContain("within");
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
  expect(about()?.textContent).toContain("Alex");
  const text = about()?.textContent;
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

it("names a metric without importance, owner, tier or direction on the Quality tab", async () => {
  await showQuality({ ...written, tags: [], demo_business_owner: undefined });
  expect(completeness()).toContain(
    "Not set: Business owner, Importance, Tier, Better when.",
  );
  expect(completeness()).toContain("of 9 sections written");
});

it("names only Importance when the other side facts are set", async () => {
  await showQuality({ ...written, tags: ["tier:driver", "direction:up"] });
  expect(completeness()).toContain("Not set: Importance.");
  expect(completeness()).not.toContain("Not written yet: Importance");
});

it("shows a masking warning in plain sight, not in a closed row", async () => {
  await show({
    ...written,
    policy_tags: [],
    policy_tags_fallback: true,
    policy_tags_unfit: ["pii"],
  });
  for (const note of ["fallback", "unfit"]) {
    const shown = document.querySelector(`[data-policy-tags-note="${note}"]`);
    expect(shown, note).not.toBeNull();
    expect(shown?.closest("details"), note).toBeNull();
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

it("shows the masking warnings once", async () => {
  await show({
    ...written,
    policy_tags: [{ name: "pii", description: null, masked: false }] as never,
    policy_tags_fallback: true,
    policy_tags_unfit: ["pii"],
  });
  for (const note of ["fallback", "unfit"])
    expect(
      document.querySelectorAll(`[data-policy-tags-note="${note}"]`),
      note,
    ).toHaveLength(1);
  expect(
    about()
      ?.querySelector('[data-policy-tag="pii"]')
      ?.getAttribute("data-policy-tag-unfit"),
  ).toBe("true");
});

it("reads Not visible to you for the formula and the AQL when the definition is hidden", async () => {
  await show({
    ...written,
    definition_hidden: true,
    tree_edges: [
      {
        operator: "sum",
        children: [
          {
            visible: true,
            dataset: "shop",
            metric: "orders",
            label: "Orders",
            sign: 1,
            date: null,
          },
          {
            visible: true,
            dataset: "shop",
            metric: "secret_margin",
            label: "Secret margin",
            sign: -1,
            date: null,
          },
        ],
      },
    ],
  });
  const hidden = [...document.querySelectorAll("[data-definition-hidden]")];
  // Once where the number is counted, once where the AQL would be.
  expect(hidden).toHaveLength(2);
  for (const each of hidden) {
    expect(each.querySelector("[data-not-visible]")).not.toBeNull();
    expect(each.textContent).toContain("Not visible to you");
  }
  expect(section("How it is counted")?.querySelector("[data-equation]")).toBe(
    null,
  );
  const page = document.body.textContent;
  expect(page).not.toContain("Secret margin");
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

it("leaves Related metrics out when all three lists are empty", async () => {
  await show({ ...written, built_from: { anchors: [], truncated: false } });
  expect(fold("Related metrics")).toBeNull();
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
  expect(trust()?.textContent).toContain("Freshness targetWithin 24 hours");
  expect(about()?.textContent).toContain("Technical ownerData platform");
  expect(splitIt()).toContain("Time grainWeek");
  expect(splitIt()).toContain("In the Values tabRegion, Sales channel");
  expect(about()?.textContent).toContain("Time columnorders.placed_at");
  expect(preview("Used on")).toBe("2 pages, 4 reports");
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
  expect(order.at(-2)).toBe("Name, owner and code");
});

it("leaves the guides A5 facts out when the answer lacks them", async () => {
  await show(metric);
  expect(document.body.textContent).not.toContain("Freshness target");
  expect(document.body.textContent).not.toContain("Technical owner");
  expect(document.body.textContent).not.toContain("Time grain");
  expect(document.body.textContent).not.toContain("In the Values tab");
  // How it adds up is a tag of its own, and all that the row says here.
  expect(splitIt()).toBe("Adds up asRatio");
  expect(document.body.textContent).not.toContain("Time column");
  expect(fold("Changes")).toBeNull();
});

it("leaves a zero part of Used on out", async () => {
  await show({ ...metric, used_on: { pages: 0, reports: 3 } });
  const summary = preview("Used on");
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
  const used = fold("Used on");
  expect(preview("Used on")).toContain("1 app");
  expect(used?.querySelector('a[href^="/apps/purchasing"]')?.textContent).toBe(
    "Purchasing",
  );
});

it("says so when nothing uses the metric", async () => {
  await show({ ...metric, used_on: { pages: 0, reports: 0 } });
  expect(preview("Used on")).toBe("Not on a page yet");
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

const BLOCK = {
  breakdown: "none",
  breakdowns: {},
  compare: "previous_period" as const,
  date: "orders.ordered_at",
  grain: "month" as const,
  matures_after_days: 0,
  period: "last_12_months",
  periods: ["last_12_months"],
};
const answer = (value: string | null, more: Record<string, unknown> = {}) => ({
  through: "2026-12-26",
  period: "last_12_months",
  from: "2026-01-01",
  to: "2026-12-26",
  grain: "month",
  compare: "last_year",
  format: "#,##0",
  headline: {
    value,
    comparison: "700",
    change: 0.14,
    verdict: "better",
  },
  series: [{ name: "current", points: [] }],
  breakdown: null,
  aql: "explore {}",
  aql_exact: true,
  csv_url: "/csv",
  ...more,
});
/** Answers the values reads and records them; a number is a refusal. */
function serve(answers: Record<string, object | number>) {
  const reads: { name: string; view: Record<string, string> }[] = [];
  vi.stubGlobal("fetch", (input: Request) => {
    const url = new URL(input.url);
    const name = /\/metrics\/shop\.(\w+)\/values$/u.exec(url.pathname)?.[1];
    // Who is signed in and the like: not there, so nothing stays loading.
    if (name === undefined)
      return Promise.resolve(Response.json({}, { status: 404 }));
    reads.push({ name, view: Object.fromEntries(url.searchParams) });
    const found = answers[name] ?? 404;
    return Promise.resolve(
      typeof found === "number"
        ? Response.json(
            { code: "access.denied", message: "Refused." },
            { status: found },
          )
        : Response.json(found),
    );
  });
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  return reads;
}
const withBrand = (client: QueryClient) => {
  client.setQueryData(
    brandQuery.queryKey,
    parseBrand({
      name: "Metrics",
      paths: {},
      locale: "en-GB",
      currency: "EUR",
      ...DEFAULT_LOOK,
    }),
  );
};
async function showNumbers(data: Metric) {
  await show(data, undefined, withBrand);
}
const settled = (check: () => void) =>
  act(async () => {
    await vi.waitFor(() => {
      expect(client.isFetching()).toBe(0);
      check();
    });
  });
const numbered: Metric = {
  ...written,
  format: "#,##0",
  values: BLOCK,
  tree_edges: [
    {
      operator: "sum",
      children: [
        {
          visible: true,
          dataset: "shop",
          metric: "sales",
          label: "Sales",
          sign: 1,
          date: null,
        },
        {
          visible: true,
          dataset: "shop",
          metric: "refunds",
          label: "Refunds",
          sign: -1,
          date: null,
        },
      ],
    },
  ],
};
const equation = () => document.querySelector("[data-equation]");

it("opens with the number, its change, and the amounts it adds up from", async () => {
  const reads = serve({
    net_sales: answer("800"),
    sales: answer("1000"),
    // Read to an earlier day: its own amount is not the one the metric counted.
    refunds: answer("150", { to: "2026-12-10" }),
    orders: answer("1500"),
  });
  await showNumbers(numbered);
  await settled(() => {
    expect(equation()?.getAttribute("data-equation")).toBe("amounts");
    expect(section("Use instead")?.textContent).toContain("1,500");
    expect(document.querySelector("[data-trend]")).not.toBeNull();
  });
  const now = section("The number now");
  expect(now?.querySelector("[data-headline-value]")?.textContent).toBe("800");
  expect(now?.textContent).toContain("better");
  expect(now?.textContent).toContain("to 26 Dec, against last year");
  expect(equation()?.textContent).toContain("1,000");
  expect(equation()?.textContent).toContain("200");
  expect(equation()?.textContent).toContain("800");
  expect(equation()?.textContent).not.toContain("150");
  expect(section("How it adds up")).not.toBeNull();
  const trend = document.querySelector("[data-trend]");
  expect(JSON.parse(trend?.getAttribute("data-arriving") ?? "null")).toEqual({
    from: "2026-12-11",
    text: "Refunds can still change",
  });
  const same = {
    period: "last_12_months",
    grain: "month",
    breakdown: "none",
  };
  // The metric's own first, beside last year; the others over its period.
  expect(reads[0]).toEqual({
    name: "net_sales",
    view: { ...same, compare: "last_year" },
  });
  expect(reads.slice(1).sort((a, b) => a.name.localeCompare(b.name))).toEqual(
    ["orders", "refunds", "sales"].map((name) => ({
      name,
      view: { ...same, compare: "none" },
    })),
  );
});

it("names the terms alone when the reader is refused one of their numbers", async () => {
  serve({ net_sales: answer("800"), sales: answer("1000"), refunds: 403 });
  await showNumbers(numbered);
  await settled(() => {
    expect(document.querySelector("[data-trend]")).not.toBeNull();
  });
  expect(equation()?.getAttribute("data-equation")).toBe("names");
  expect(equation()?.textContent).toContain("Refunds");
  expect(equation()?.textContent).not.toContain("1,000");
});

it("asks for no term's number when one term is not visible, and never names it", async () => {
  const reads = serve({ net_sales: answer("800"), orders: answer("1500") });
  await showNumbers({
    ...numbered,
    tree_edges: [
      {
        operator: "sum",
        children: [
          {
            visible: true,
            dataset: "shop",
            metric: "sales",
            label: "Sales",
            sign: 1,
            date: null,
          },
          { visible: false },
        ],
      },
    ],
  });
  await settled(() => {
    expect(section("Use instead")?.textContent).toContain("1,500");
  });
  expect(equation()).toBeNull();
  expect(section("How it is counted")?.textContent).toContain(
    "Net sales is a sum of metrics not all visible to you",
  );
  expect(reads.map((read) => read.name).sort()).toEqual([
    "net_sales",
    "orders",
  ]);
  expect(
    document.querySelector("[data-trend]")?.hasAttribute("data-arriving"),
  ).toBe(false);
});

it("asks for no number where the metric has no date to read it by", async () => {
  const reads = serve({});
  await showNumbers({ ...numbered, values: { ...BLOCK, date: null } });
  expect(section("The number now")).toBeNull();
  expect(equation()?.getAttribute("data-equation")).toBe("names");
  expect(reads).toEqual([]);
});

it("says to which day a nearby metric reads when it is not the metric's own", async () => {
  serve({
    net_sales: answer("800"),
    sales: answer("1000"),
    refunds: answer("200"),
    orders: answer("1500", { to: "2026-12-12" }),
  });
  await showNumbers(numbered);
  await settled(() => {
    expect(section("Use instead")?.textContent).toContain("1,500to 12 Dec");
  });
});

it.each([
  ["the same days", "2026-12-26", "Orders"],
  ["fewer days", "2026-12-12", null],
])(
  "draws a plan gap's two lines when the plan's metric is read for %s: %s",
  async (_, to, against) => {
    const anchor = (name: string) => ({
      id: `metric:shop.${name}`,
      name,
      label: name,
      kind: "metric" as const,
      summary: "",
      aliases: [],
      from_template: false,
    });
    catalog.domains[0]?.metrics.push({
      dataset: "shop",
      name: "plan_orders",
      label: "Planned orders",
      tier: null,
    });
    onTestFinished(() => {
      catalog.domains[0]?.metrics.pop();
    });
    serve({
      plan_variance_of_orders: answer("-0.1"),
      orders: answer("900", { to }),
      plan_orders: answer("1000"),
    });
    await showNumbers({
      ...metric,
      name: "plan_variance_of_orders",
      values: BLOCK,
      built_from: {
        anchors: [anchor("orders"), anchor("plan_orders")],
        truncated: false,
      },
    });
    await settled(() => {
      expect(document.querySelector("[data-trend]")).not.toBeNull();
    });
    expect(
      document.querySelector("[data-trend]")?.getAttribute("data-against"),
    ).toBe(against);
  },
);

it("draws no empty box where nothing says how the metric is counted", async () => {
  await show({ ...metric, formula: null });
  expect(section("How it is counted")).toBeNull();
  expect(section("What it measures")).not.toBeNull();
});

it("says why the metric's own number is missing and keeps the page", async () => {
  serve({ net_sales: 403 });
  await showNumbers({ ...metric, values: BLOCK });
  await settled(() => {
    expect(section("The number now")?.textContent).not.toContain("Loading");
  });
  expect(section("The number now")?.textContent).toContain("Refused.");
  expect(section("What it measures")).not.toBeNull();
});
