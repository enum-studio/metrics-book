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
import { treeQuery, type Tree } from "../api/catalog";
import MetricsList from "./metrics-list";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const folder = (name: string | null, ...metrics: string[]) => ({
  name,
  metrics: metrics.map((metric) => ({
    name: metric,
    label: null,
    dataset: "shop",
    tier: "driver" as const,
  })),
});

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
});

async function show(domains: Tree["domains"]) {
  const client = new QueryClient({
    defaultOptions: { queries: { enabled: false, retry: false } },
  });
  client.setQueryData(treeQuery.queryKey, {
    bridge: null,
    domains,
    datasets: [],
    terms: [],
    truncated: false,
    catalog: { git_sha: "abc1234", synced_at: "2026-10-30T10:00:00Z" },
  } satisfies Tree);
  const rootRoute = createRootRoute();
  const shell = createRoute({ getParentRoute: () => rootRoute, id: "shell" });
  const tree = createRoute({ getParentRoute: () => shell, id: "tree" });
  const page = createRoute({
    getParentRoute: () => tree,
    path: "catalog/metrics",
    component: MetricsList,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([
      shell.addChildren([tree.addChildren([page])]),
    ]),
    history: createMemoryHistory({ initialEntries: ["/catalog/metrics"] }),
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

const texts = (within: ParentNode, selector: string) =>
  [...within.querySelectorAll(selector)].map((each) => each.textContent);

// The api lists the folders in order, and the metrics without one last.
it("puts a folder's own metrics under its heading and the unfiled ones last", async () => {
  await show([
    folder("profit", "gross_margin"),
    folder("sales", "net_sales"),
    folder("sales.orders", "number_of_orders"),
    folder(null, "page_views"),
  ]);

  // Each box is a section too, inside its group's.
  const sections = [...document.querySelectorAll("section")].filter(
    (section) => section.querySelector("section") !== null,
  );
  expect(
    sections.map((section) => [texts(section, "h2"), texts(section, "h3")]),
  ).toEqual([
    // A folder with no subfolders needs no heading over its one box.
    [[], ["Profit1"]],
    [["Sales2"], ["Sales1", "Orders1"]],
    [[], ["Other1"]],
  ]);
});
