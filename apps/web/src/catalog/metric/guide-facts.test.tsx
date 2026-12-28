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
import MetricAbout from "./page";
import { metricQuery, type Metric } from "./queries";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const stamp = { git_sha: "abc", synced_at: "2026-10-30T10:00:00Z" };
const base: Metric = {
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
async function show(data: Metric) {
  client = new QueryClient({
    defaultOptions: { queries: { enabled: false, retry: false } },
  });
  client.setQueryData(treeQuery.queryKey, catalog);
  client.setQueryData(metricQuery("shop", "net_sales").queryKey, data);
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
const foldOf = (title: string) =>
  document.querySelector(`details[data-fold="${title}"]`);
/** The two closed rows that hold these facts. */
const rows = () =>
  ["Name, owner and code", "Freshness and tests"]
    .map((title) => foldOf(title)?.textContent ?? "")
    .join(" ");

it("shows the budget owner, the tests and where the metric is explained", async () => {
  await show({
    ...base,
    budget_owner: "marketing",
    trust: {
      tests: {
        passing: 7,
        failing: 2,
        total: 9,
        last_run_at: "2026-11-27T09:00:00Z",
      },
    },
    explained_in: {
      guides: [{ path: "guides/sales.md", title: "How sales work" }],
      area: { name: "sales", label: "Sales" },
    },
  });
  expect(rows()).toContain("Budget owner");
  expect(rows()).toContain("Marketing");
  expect(rows()).toContain("7 of 9 passing");
  expect(rows()).toContain("2 failing");
  expect(rows()).toContain("Last run 27 Nov 2026");
  const links = [
    ...document.querySelectorAll(
      'details[data-fold="Name, owner and code"] a:not([href^="/catalog"])',
    ),
  ].map((link) => [link.textContent, link.getAttribute("href")]);
  expect(links).toEqual([
    ["How sales work", "/pages/guides/sales.md"],
    ["Sales", "/book/areas/sales"],
  ]);
});

it("words the absent budget owner, tests and guides", async () => {
  await show(base);
  expect(rows()).not.toContain("Budget owner");
  expect(rows()).not.toContain("Not set");
  expect(rows()).not.toContain("passing");
  expect(rows()).toContain("Not in a guide yet");
});

it("leaves the failing count out when every test passes", async () => {
  await show({
    ...base,
    trust: {
      tests: {
        passing: 3,
        failing: 0,
        total: 3,
        last_run_at: "2026-11-27T09:00:00Z",
      },
    },
  });
  expect(rows()).toContain("3 of 3 passing");
  expect(rows()).not.toContain("failing");
  expect(rows()).toContain("Last run 27 Nov 2026");
});

it("says there are no test results rather than 0 of 0 passing", async () => {
  await show({
    ...base,
    trust: { tests: { passing: 0, failing: 0, total: 0, last_run_at: null } },
  });
  expect(rows()).toContain("No test results yet");
  expect(rows()).not.toContain("0 of 0");
});

const child = (metric: string, label: string, sign: 1 | -1 = 1) => ({
  visible: true as const,
  dataset: "shop",
  metric,
  label,
  sign,
  date: null,
});
const section = (name: string) =>
  document.querySelector(`section[aria-label="${name}"]`);
const equation = () => section("How it adds up")?.querySelector("ul");

it("writes the equation from the tree edges, and keeps the written explanation under it", async () => {
  await show({
    ...base,
    tree_edges: [
      {
        operator: "sum",
        children: [child("orders", "Orders"), child("returns", "Returns", -1)],
      },
    ],
  });
  expect(equation()?.getAttribute("data-equation")).toBe("names");
  expect(
    [...(equation()?.querySelectorAll("li") ?? [])].map(
      (term) => term.textContent,
    ),
  ).toEqual(["Orders", "\u2212Returns", "= is Net sales"]);
  expect(
    [...(equation()?.querySelectorAll("a") ?? [])].map((link) =>
      link.getAttribute("href"),
    ),
  ).toEqual(["/catalog/metrics/shop/orders", "/catalog/metrics/shop/returns"]);
  expect(section("How it adds up")?.textContent).toContain(
    "Sales less refunds.",
  );
  expect(foldOf("Name, owner and code")?.querySelector("code")).not.toBeNull();
  expect(rows()).toContain("orders");
});

it("shows the parent alone, with no sibling link, when any child is not visible", async () => {
  await show({
    ...base,
    tree_edges: [
      {
        operator: "sum",
        children: [
          child("orders", "Orders"),
          { visible: false },
          child("returns", "Returns", -1),
        ],
      },
    ],
  });
  const tree = section("How it is counted")?.querySelector(
    '[aria-label="Formula from the tree"]',
  );
  expect(tree?.textContent).toBe(
    "Net sales is a sum of metrics not all visible to you",
  );
  expect(tree?.querySelector("a")).toBeNull();
  expect(section("How it adds up")).toBeNull();
  expect(section("How it is counted")?.textContent).not.toContain("Orders");
  expect(section("How it is counted")?.textContent).not.toContain("Returns");
});

it("collapses the api's own collapsed shape, one hidden child, to a sentence", async () => {
  await show({
    ...base,
    tree_edges: [{ operator: "product", children: [{ visible: false }] }],
  });
  const tree = section("How it is counted")?.querySelector(
    '[aria-label="Formula from the tree"]',
  );
  expect(tree?.textContent).toBe(
    "Net sales is a product of metrics not all visible to you",
  );
  expect(tree?.textContent).not.toContain("=");
});
