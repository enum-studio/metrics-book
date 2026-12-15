import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createRootRoute,
  createRouter,
  createMemoryHistory,
  RouterProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ApiError } from "../../api/client";
import { treeQuery, type Tree } from "../../api/catalog";
import CatalogHome from "./page";
import { meQuery } from "../../shell/theme";
import { routeTree } from "../../router";
import { shellQuery } from "../../pages/data";
import { SHELL } from "../../pages/test-open";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const TREE: Tree = {
  bridge: null,
  domains: [
    {
      name: "profit",
      metrics: [
        {
          name: "profit",
          label: "Profit",
          dataset: "shop",
          tier: "north_star",
        },
      ],
    },
    {
      name: null,
      metrics: ["sales", "costs"].map((name) => ({
        name,
        label: null,
        dataset: "shop",
        tier: name === "sales" ? "driver" : null,
      })),
    },
  ],
  datasets: [],
  terms: [],
  truncated: false,
  catalog: { git_sha: "abc1234", synced_at: "2026-10-30T10:00:00Z" },
};
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
});

async function open(tree?: Tree, error?: ApiError, path = "/catalog") {
  const client = new QueryClient({
    defaultOptions: { queries: { enabled: false } },
  });
  if (tree !== undefined) client.setQueryData(treeQuery.queryKey, tree);
  if (error !== undefined)
    client
      .getQueryCache()
      .build(client, { queryKey: treeQuery.queryKey })
      .setState({ status: "error", error });
  const router = createRouter({
    routeTree: createRootRoute({ component: CatalogHome }),
    history: createMemoryHistory({ initialEntries: [path] }),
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
  return client;
}

it("starts the governed tree read on catalog navigation without waiting for it", async () => {
  const client = new QueryClient();
  const response = Promise.withResolvers<Tree>();
  const started = vi.spyOn(client, "query").mockReturnValue(response.promise);
  const router = createRouter({
    routeTree,
    context: { queryClient: client },
    defaultPreloadStaleTime: 0,
    history: createMemoryHistory({ initialEntries: ["/settings/connections"] }),
  });
  await router.load();
  await router.preloadRoute({ to: "/catalog" });
  expect(started).not.toHaveBeenCalled();

  const navigation = router.navigate({ to: "/catalog" });
  try {
    await vi.waitFor(() => {
      expect(started).toHaveBeenCalledExactlyOnceWith(treeQuery);
      expect(router.state.location.pathname).toBe("/catalog");
      expect(router.state.isLoading).toBe(false);
    });
  } finally {
    response.resolve(TREE);
    await navigation;
  }
});

it("reads no catalog tree when the project turned the catalog off", async () => {
  const client = new QueryClient();
  client.setQueryData(shellQuery.queryKey, {
    ...SHELL,
    ui: { enabled: true, sections: { off: ["catalog"] }, links: {} },
  });
  const started = vi
    .spyOn(client, "query")
    .mockReturnValue(Promise.withResolvers<Tree>().promise);
  const router = createRouter({
    routeTree,
    context: { queryClient: client },
    history: createMemoryHistory({ initialEntries: ["/settings/connections"] }),
  });
  await router.load();
  await router.navigate({ to: "/catalog" });
  expect(started).not.toHaveBeenCalledWith(treeQuery);
});

it("shows each area's key metrics first, with label fallbacks and the rarer tiers", async () => {
  const client = await open(TREE);
  const text = document.body.textContent;
  expect(text).toContain("3 metrics in 2 areas");
  expect(text).toContain("ProfitNorth star");
  expect(text).toContain("Other2 metrics");
  expect(text).not.toContain("Driver");
  expect(text).not.toContain("Diagnostic");
  expect(
    [...document.querySelectorAll("section ul a")].map((link) =>
      link.getAttribute("href"),
    ),
  ).toEqual([
    "/catalog/metrics/shop/profit",
    "/catalog/metrics/shop/sales",
    "/catalog/metrics/shop/costs",
  ]);
  expect(document.querySelector("h3 a")?.getAttribute("href")).toBe(
    "/catalog?area=profit",
  );
  // The catalog only: the tree, and the metric usage counts on the rows for a person; nothing of the person's own.
  expect(
    client
      .getQueryCache()
      .getAll()
      .map((query) => query.queryKey.join("/"))
      .sort(),
  ).toEqual(["catalog/tree", "me", "usage/list/metric"]);
});

it("leaves no empty list in a catalog area card without metrics", async () => {
  await open({ ...TREE, domains: [{ name: "empty", metrics: [] }] });
  expect(document.querySelector("section.panel ul")).toBeNull();
});

it("names an area's groups and lists them in full on the area's own page", async () => {
  const nested = {
    ...TREE,
    domains: [
      {
        name: "sales.orders",
        metrics: [
          { name: "orders", label: null, dataset: "shop", tier: null },
          { name: "aov", label: null, dataset: "shop", tier: "driver" },
        ],
      },
      {
        name: "sales.refunds",
        metrics: [
          { name: "refunds", label: null, dataset: "shop", tier: null },
        ],
      },
    ],
  };
  await open(nested);
  expect(
    [...document.querySelectorAll("h3")].map((title) => title.textContent),
  ).toEqual(["Sales3 metrics", "Pages", "dbt models"]);
  expect(
    document.querySelector(
      'section[aria-label="Reference"] a[href="/catalog/models"]',
    )?.textContent,
  ).toBe("dbt models");
  // The list of every team's pages opens from here, not from the sidebar.
  expect(
    document.querySelector(
      'section[aria-label="Reference"] a[href="/catalog/pages"]',
    )?.textContent,
  ).toBe("Pages");
  expect(document.body.textContent).toContain("Orders · Refunds");
  act(() => root?.unmount());
  await open(nested, undefined, "/catalog?area=sales");
  expect(
    document
      .querySelector('nav[aria-label="Breadcrumb"] a')
      ?.getAttribute("href"),
  ).toBe("/catalog");
  expect(document.querySelector("h1")?.textContent).toBe("Sales");
  expect(document.body.textContent).toContain("3 metrics in 2 groups");
  expect(
    [...document.querySelectorAll("h2")].map((title) => title.textContent),
  ).toEqual(["Orders2", "Refunds1"]);
  expect(
    [...document.querySelectorAll("section ul a")].map(
      (link) => link.textContent,
    ),
  ).toEqual(["AOV", "Orders", "Refunds"]);
});

it("says so when an area in the address does not exist", async () => {
  await open(TREE, undefined, "/catalog?area=nowhere");
  expect(document.querySelector("h1")?.textContent).toBe("Area not found");
});

it.each([
  ["an empty catalog", []],
  ["a project whose metrics the person cannot see", []],
])("explains %s", async (_, domains) => {
  await open({ ...TREE, domains });
  expect(document.querySelector("[data-empty-state]")?.textContent).toContain(
    "No metrics yet",
  );
  expect(document.body.textContent).toContain("Ask your admin about access");
  expect(document.body.textContent).toContain("through a pull request");
});

it("announces loading", async () => {
  await open();
  expect(document.querySelector('[role="status"]')?.textContent).toBe(
    "Loading the catalog",
  );
});

it.each([403, 503])("shows the api's refusal or error (%i)", async (status) => {
  await open(
    undefined,
    new ApiError(status, "refused", "The catalog is unavailable."),
  );
  expect(document.querySelector('[role="alert"]')?.textContent).toContain(
    "The catalog is unavailable.",
  );
});

it("announces a truncated catalog", async () => {
  await open({ ...TREE, truncated: true });
  expect(document.body.textContent).toContain("Use search to find the rest");
});

it("asks the demo's visitor's catalog for no usage counts, which only a person may read", async () => {
  const asked: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
    asked.push(
      new URL(input instanceof Request ? input.url : String(input)).pathname,
    );
    return Promise.resolve(Response.json({}, { status: 404 }));
  });
  try {
    const client = new QueryClient({
      defaultOptions: { queries: { staleTime: Infinity, retry: false } },
    });
    client.setQueryData(treeQuery.queryKey, TREE);
    client.setQueryData(meQuery.queryKey, {
      kind: "anonymous",
      id: "anonymous",
      email: "",
      name: "Public demo",
      may_admin: false,
      access_version: "v1",
      theme: "system",
    });
    const router = createRouter({
      routeTree: createRootRoute({ component: CatalogHome }),
      history: createMemoryHistory({ initialEntries: ["/catalog"] }),
    });
    await act(async () => {
      root = createRoot(
        document.body.appendChild(document.createElement("div")),
      );
      root.render(
        <QueryClientProvider client={client}>
          <RouterProvider router={router} />
        </QueryClientProvider>,
      );
      await router.load();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(document.querySelector("h1")?.textContent).toBe("Catalog");
    expect(asked).toEqual([]);
  } finally {
    vi.restoreAllMocks();
  }
});
