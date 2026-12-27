import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { treeQuery, type Tree } from "../../api/catalog";
import { brandQuery, parseBrand } from "../../shell/brand";
import { DEFAULT_LOOK } from "../../shell/brand-look.fixture";
import { metricSearch, valuesSearch } from "../../url-state";
import MetricValues from "../values/page";
import MetricAbout from "./page";
import { metricQuery, type Metric } from "./queries";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const stamp = { git_sha: "abc", synced_at: "2026-10-30T10:00:00Z" };
const metric: Metric = {
  id: "metric:shop.net_sales",
  name: "net_sales",
  label: "Net sales",
  dataset: "shop",
  defined_in: null,
  definition: "A sale.",
  question: null,
  formula: "Sales less refunds.",
  aql: "orders",
  summary: null,
  format: null,
  tags: [],
  built_from: { anchors: [], truncated: false },
  used_by: { anchors: [], truncated: false },
  mentions: { anchors: [], truncated: false },
  mentioned_by: { anchors: [], truncated: false },
  related_terms: [],
  reports: [],
  lineage_summary: { marts: [], root_columns: [], truncated: false },
  freshness: null,
  from_template: false,
  catalog: stamp,
};
const catalog: Tree = {
  domains: [],
  bridge: { roots: [], edges: [] },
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

async function open(seed: (client: QueryClient) => void) {
  // Queries are off: whatever is not seeded stays loading, as on a slow API.
  client = new QueryClient({
    defaultOptions: {
      queries: { enabled: false, retry: false, staleTime: Infinity },
    },
  });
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
  seed(client);
  const rootRoute = createRootRoute();
  const shell = createRoute({ getParentRoute: () => rootRoute, id: "shell" });
  const tree = createRoute({ getParentRoute: () => shell, id: "tree" });
  const overview = createRoute({
    getParentRoute: () => tree,
    path: "catalog/metrics/$dataset/$metric",
    validateSearch: metricSearch,
    component: MetricAbout,
  });
  const values = createRoute({
    getParentRoute: () => tree,
    path: "catalog/metrics/$dataset/$metric/values",
    validateSearch: valuesSearch,
    component: MetricValues,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([
      shell.addChildren([tree.addChildren([overview, values])]),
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

const tab = (name: string) => {
  const link = [
    ...document.querySelectorAll<HTMLAnchorElement>(
      '[aria-label="Metric tabs"] a',
    ),
  ].find((each) => each.textContent === name);
  if (!link) throw new Error(`No ${name} tab`);
  return link;
};
async function click(name: string) {
  await act(async () => {
    tab(name).click();
    await new Promise((done) => setTimeout(done, 0));
  });
}
const headerStays = () => {
  expect(document.body.textContent).not.toContain("Loading the metric");
  expect(document.querySelector("h1")?.textContent).toBe("Net sales");
  expect(
    [...document.querySelectorAll('[aria-label="Metric tabs"] a')].map(
      (link) => link.textContent,
    ),
  ).toEqual(["Overview", "Values", "Quality"]);
};

it("keeps the header and tabs while Values and Quality load, once the metric is cached", async () => {
  await open((seeded) => {
    seeded.setQueryData(treeQuery.queryKey, catalog);
    seeded.setQueryData(metricQuery("shop", "net_sales").queryKey, metric);
  });
  headerStays();

  await click("Values");
  expect(
    document.querySelector('[aria-label="Metric tabs"] [aria-current="page"]')
      ?.textContent,
  ).toBe("Values");
  headerStays();
  expect(document.body.textContent).toContain("Loading metric values");

  await click("Quality");
  expect(
    document.querySelector('[aria-label="Metric tabs"] [aria-current="page"]')
      ?.textContent,
  ).toBe("Quality");
  headerStays();
  expect(document.body.textContent).toContain("Loading the quality score");
  // Which sections are written is said here, not on the Overview.
  expect(document.querySelector("[data-completeness]")?.textContent).toContain(
    "sections written",
  );

  await click("Overview");
  headerStays();
  expect(document.querySelector("[data-completeness]")).toBeNull();
});

it("keeps the header while the catalog tree is still loading", async () => {
  await open((seeded) => {
    seeded.setQueryData(metricQuery("shop", "net_sales").queryKey, metric);
  });
  headerStays();
  expect(document.body.textContent).toContain("Loading the sections");
  await click("Quality");
  headerStays();
});
