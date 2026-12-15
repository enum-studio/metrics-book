import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { shellQuery } from "../pages/data";
import { SHELL } from "../pages/test-open";
import { routeTree } from "../router";
import {
  definitionQuery,
  reportQuery,
  reportsQuery,
  type Report,
} from "../reports/data";
import { brandQuery, parseBrand } from "./brand";
import { meQuery } from "./theme";
import { DEFAULT_LOOK } from "./brand-look.fixture";
import { type Tree, treeQuery } from "../api/catalog";
import {
  sourcesQuery,
  syncsQuery,
  type Sources,
  type Syncs,
} from "../catalog/pipelines/queries";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
// The account row reads the system theme; jsdom has no matchMedia.
vi.stubGlobal("matchMedia", () => ({ matches: false }));

const TREE: Tree = {
  bridge: null,
  domains: [
    {
      name: "profit",
      metrics: [
        { name: "margin", label: "Margin", dataset: "shop", tier: "driver" },
      ],
    },
    {
      name: "sales",
      metrics: [
        { name: "net_sales", label: null, dataset: "shop", tier: "north_star" },
      ],
    },
  ],
  datasets: [{ id: "dataset:shop", name: "shop", label: "Shop" }],
  terms: [
    {
      id: "term:cohort",
      name: "cohort",
      label: null,
      kind: "term",
      aliases: [],
      type: null,
      summary: null,
      defined_in: "terms/cohort.md",
      model: null,
      diagrams: [],
    },
  ],
  truncated: false,
  catalog: { git_sha: "abc1234", synced_at: "2026-10-30T10:00:00Z" },
};

const SOURCES: Sources = {
  truncated: false,
  sources: [
    {
      id: "source:shop",
      label: "Commerce feed",
      name: "shop",
      description: null,
      resources: [
        {
          id: "resource:shop.orders",
          label: "Orders",
          name: "orders",
          description: null,
          tables: [
            {
              id: "raw_table:shop.orders",
              label: "Raw orders",
              name: "orders",
              description: null,
            },
          ],
        },
      ],
    },
  ],
};

const SYNCS: Syncs = {
  syncs: [
    {
      name: "inventory_snapshots",
      model: "model.shop.inventory",
      trigger: "manual",
      datasets: ["shop"],
      example: false,
      destination: "inventory",
      owner: "Operations",
      primary_key: ["sku"],
      mappings: [{ source: "sku", target: "item_id" }],
      history: [
        {
          request_id: "run-1",
          source_run_id: null,
          started_at: "2026-11-26T09:00:00Z",
          status: "passed",
          rows: 240,
          mode: "send",
        },
      ],
    },
  ],
};

const REPORT: Report = {
  path: "executive/flash.html",
  label: "Executive flash",
  description: "How the shop is doing.",
  audience: ["viewer"],
  owner: "data@example.com",
  endorsed: false,
  og_image: null,
  folder: { path: "executive", label: "Executive", order: 1 },
  datasets: [],
  metrics: [],
  link: "/reports/executive/flash.html",
  link_target: { kind: "report", key: { path: "executive/flash.html" } },
  answers: "How the shop is doing.",
};

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
  document.documentElement.removeAttribute("data-rail");
  vi.restoreAllMocks();
});

/** The real router at one address, with the tree and brand already answered. */
async function open(
  path: string,
  tree = TREE,
  brandPaths: Record<string, string> = {},
  seed?: (client: QueryClient) => void,
) {
  // Fresh for good: no test waits on a refetch it did not start.
  const queryClient = new QueryClient({
    defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY } },
  });
  // The router reads which sections are on before it opens a screen.
  queryClient.setQueryData(shellQuery.queryKey, { ...SHELL, groups: [] });
  queryClient.setQueryData(treeQuery.queryKey, structuredClone(tree));
  queryClient.setQueryData(
    brandQuery.queryKey,
    parseBrand({
      name: "Acme",
      paths: brandPaths,
      ...DEFAULT_NUMBER_BRAND,
      ...DEFAULT_LOOK,
    }),
  );
  queryClient.setQueryData(reportsQuery.queryKey, []);
  queryClient.setQueryData(reportQuery(REPORT.path).queryKey, REPORT);
  queryClient.setQueryData(definitionQuery(REPORT.path).queryKey, {
    path: REPORT.path,
    html: "<p>Sample report</p>",
    brand: DEFAULT_NUMBER_BRAND,
  });
  queryClient.setQueryData(["reports", REPORT.path, "datasets", []], {});
  seed?.(queryClient);
  const router = createRouter({
    routeTree,
    context: { queryClient },
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  const container = document.body.appendChild(document.createElement("div"));
  await act(async () => {
    root = createRoot(container);
    root.render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    await router.load();
  });
  return { router, queryClient };
}

const item = (label: string) => {
  const found = [
    ...document.querySelectorAll<HTMLElement>("[role=treeitem]"),
  ].find(
    (each) => (each.getAttribute("aria-label") ?? each.textContent) === label,
  );
  if (found === undefined) throw new Error(`no tree item ${label}`);
  return found;
};
const press = (key: string) => {
  act(() => {
    document.activeElement?.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true }),
    );
  });
};
const routeHasLayout = (
  router: Awaited<ReturnType<typeof open>>["router"],
  layout: string,
) =>
  router.state.matches.some((match) =>
    match.routeId.split("/").includes(layout),
  );

it.each([undefined, "light", "dark"])(
  "applies the palette's dark context only for a %s rail",
  async (rail) => {
    if (rail !== undefined) document.documentElement.dataset.rail = rail;
    await open("/catalog", TREE, {
      logo: "/brand/logo.svg",
      logo_dark: "/brand/logo-dark.svg",
      mark: "/brand/mark.svg",
      mark_dark: "/brand/mark-dark.svg",
    });
    const rails = [...document.querySelectorAll(".look-rail")];
    expect(rails.length).toBeGreaterThan(0);
    for (const element of rails)
      expect(element.classList.contains("dark")).toBe(rail === "dark");
    const images = [
      ...document.querySelectorAll<HTMLImageElement>(".look-rail img"),
    ];
    // The side column's logo, and the top bar's logo and mark (mark below 480 px).
    expect(images).toHaveLength(3);
    for (const image of images)
      expect(image.getAttribute("src")?.endsWith("-dark.svg")).toBe(
        rail === "dark",
      );
    await act(async () => {
      document.documentElement.dataset.rail =
        rail === "dark" ? "light" : "dark";
      await Promise.resolve();
    });
    for (const element of rails)
      expect(element.classList.contains("dark")).toBe(rail !== "dark");
    for (const image of images)
      expect(image.getAttribute("src")?.endsWith("-dark.svg")).toBe(
        rail !== "dark",
      );
  },
);

describe("the catalog tree", () => {
  it.each([
    ["/catalog/metrics/shop/net_sales/values", "Metrics"],
    ["/catalog/data-sources", "Data sources"],
    ["/catalog/reverse-etl", "Reverse ETL"],
  ])("marks the current workspace section on %s", async (path, current) => {
    await open(path);
    const main = document.querySelector('nav[aria-label="Main"]');
    if (!main) throw new Error("Workspace navigation missing");
    expect(
      Array.from(main.querySelectorAll("a"), (link) => link.textContent),
    ).toEqual([
      "Metrics",
      "Terms",
      // Guides holds the core's guides, so it shows in every project.
      "Guides",
      "Datasets",
      "dbt models",
      "Data sources",
      "Reverse ETL",
      "Policy tags",
      "Catalog",
    ]);
    expect(
      Array.from(
        main.querySelectorAll('[aria-current="page"]'),
        (link) => link.textContent,
      ),
    ).toEqual([current]);
    expect(document.querySelector("aside [role=tree]") !== null).toBe(
      current === "Metrics",
    );
  });

  it("navigates between load history and a bookmarked resource from the sidebar", async () => {
    const { router } = await open(
      "/catalog/data-sources/source%3Ashop#pipeline-resource:shop.orders",
      TREE,
      {},
      (client) => client.setQueryData(sourcesQuery.queryKey, SOURCES),
    );
    const nav = document.querySelector(
      'aside nav[aria-label="Data sources navigation"]',
    );
    expect(nav?.querySelector("summary")?.textContent).toBe("Commerce feed");
    expect(nav?.querySelector("details")?.open).toBe(true);
    expect(nav?.querySelector('[aria-current="page"]')?.textContent).toBe(
      "Orders",
    );
    expect(
      document.getElementById("pipeline-resource:shop.orders"),
    ).toHaveProperty("open", true);
    expect(document.querySelector("aside [role=tree]")).toBeNull();

    await act(async () => {
      nav
        ?.querySelector<HTMLAnchorElement>('a[href$="?view=history"]')
        ?.click();
      await router.load();
    });
    expect(router.state.location.search).toEqual({ view: "history" });
    expect(router.state.location.hash).toBe("");
    expect(nav?.querySelector('[aria-current="page"]')?.textContent).toBe(
      "Load history",
    );
    const resourceLink = nav?.querySelector<HTMLAnchorElement>(
      'a[href$="?view=resources#pipeline-resource:shop.orders"]',
    );
    expect(resourceLink?.textContent).toBe("Orders");
    await act(async () => {
      resourceLink?.click();
      await router.load();
    });
    expect(router.state.location.search).toEqual({ view: "resources" });
    expect(router.state.location.hash).toBe("pipeline-resource:shop.orders");
    expect(nav?.querySelector('[aria-current="page"]')?.textContent).toBe(
      "Orders",
    );
  });

  it.each([
    ["raw_table%3Ashop.orders?view=preview", "page"],
    ["raw_column%3Ashop.orders.order_id", "location"],
  ])("keeps the source rail active for %s", async (lineage, current) => {
    await open(`/catalog/lineage/${lineage}`, TREE, {}, (client) =>
      client.setQueryData(sourcesQuery.queryKey, SOURCES),
    );
    expect(
      document.querySelector('nav[aria-label="Main"] [aria-current="page"]')
        ?.textContent,
    ).toBe("Data sources");
    const nav = document.querySelector(
      'aside nav[aria-label="Data sources navigation"]',
    );
    expect(nav?.querySelector("details")?.open).toBe(true);
    expect(nav?.querySelector(`[aria-current="${current}"]`)?.textContent).toBe(
      "Raw orders",
    );
    expect(document.querySelector("aside [role=tree]")).toBeNull();
  });

  it("opens sync detail tabs from the sidebar and restores the tab on Back", async () => {
    const { router } = await open(
      "/catalog/reverse-etl/inventory_snapshots?view=history",
      TREE,
      {},
      (client) => client.setQueryData(syncsQuery.queryKey, SYNCS),
    );
    const menu = 'aside nav[aria-label="Reverse ETL navigation"]';
    expect(
      document.querySelector(`${menu} [aria-current="page"]`)?.textContent,
    ).toBe("Delivery history");
    expect(
      document.querySelector('main [aria-label="Delivery history"] table')
        ?.textContent,
    ).toContain("240");
    await act(async () => {
      document
        .querySelector<HTMLAnchorElement>(`${menu} a[href$="view=mapping"]`)
        ?.click();
      await router.load();
    });
    expect(router.state.location.search).toEqual({ view: "mapping" });
    expect(
      document.querySelector(`${menu} [aria-current="page"]`)?.textContent,
    ).toBe("Field mapping");
    expect(
      document.querySelector('main [aria-label="Field mapping"] table')
        ?.textContent,
    ).toContain("item_id");
    await act(async () => {
      router.history.back();
      await router.load();
    });
    expect(router.state.location.search).toEqual({ view: "history" });
    expect(
      document.querySelector(`${menu} [aria-current="page"]`)?.textContent,
    ).toBe("Delivery history");
  });

  it("opens the group of the current route's node and marks the node", async () => {
    await open("/catalog/metrics/shop/net_sales/values");
    expect(item("Sales").getAttribute("aria-expanded")).toBe("true");
    expect(item("Profit").getAttribute("aria-expanded")).toBe("false");
    expect(item("Net sales").getAttribute("aria-current")).toBe("page");
    expect(item("Net sales").tabIndex).toBe(0);
    expect(document.body.textContent).not.toContain("Margin");
  });

  it("moves with the arrow keys and opens and closes a group with Enter", async () => {
    await open("/catalog/metrics");
    act(() => {
      item("Profit").focus();
    });
    press("ArrowRight");
    expect(item("Profit").getAttribute("aria-expanded")).toBe("true");
    press("ArrowRight");
    expect(document.activeElement).toBe(item("Margin"));
    expect(item("Margin").getAttribute("href")).toBe(
      "/catalog/metrics/shop/margin",
    );
    press("ArrowDown");
    expect(document.activeElement).toBe(item("Sales"));
    press("ArrowUp");
    press("ArrowLeft");
    expect(document.activeElement).toBe(item("Profit"));
    press("Enter");
    expect(item("Profit").getAttribute("aria-expanded")).toBe("false");
    press("ArrowDown");
    expect(document.activeElement).toBe(item("Sales"));
  });

  it("follows a leaf's link with Enter", async () => {
    const { router } = await open("/catalog/metrics");
    act(() => {
      item("Profit").focus();
    });
    press("ArrowRight");
    press("ArrowRight");
    await act(async () => {
      press("Enter");
      await router.load();
    });
    expect(router.state.location.pathname).toBe("/catalog/metrics/shop/margin");
    expect(item("Margin").getAttribute("aria-current")).toBe("page");
  });

  it("nests a domain by its dots and opens every level above the current node", async () => {
    await open("/catalog/metrics/shop/discount_rate", {
      ...TREE,
      domains: [
        ...TREE.domains,
        {
          name: "sales.price.discounts",
          metrics: [
            { name: "discount_rate", label: null, dataset: "shop", tier: null },
          ],
        },
      ],
    });
    expect(item("Sales").getAttribute("aria-expanded")).toBe("true");
    expect(item("Price").getAttribute("aria-expanded")).toBe("true");
    expect(item("Discounts").getAttribute("aria-expanded")).toBe("true");
    expect(item("Discount rate").getAttribute("aria-current")).toBe("page");
    expect(item("Sales").querySelector("[data-row]")?.textContent).toBe(
      "Sales2",
    );
    expect(item("Discounts").contains(item("Discount rate"))).toBe(true);
    act(() => {
      item("Discount rate").focus();
    });
    press("ArrowLeft");
    expect(document.activeElement).toBe(item("Discounts"));
    press("ArrowLeft");
    expect(item("Discounts").getAttribute("aria-expanded")).toBe("false");
    press("ArrowLeft");
    expect(document.activeElement).toBe(item("Price"));
  });

  it("lists the metrics without a domain last, as Other", async () => {
    await open("/catalog/metrics/shop/orders", {
      ...TREE,
      domains: [
        ...TREE.domains,
        {
          name: null,
          metrics: [
            { name: "orders", label: null, dataset: "shop", tier: null },
          ],
        },
      ],
    });
    const labels = [...document.querySelectorAll("[role=tree] > li")].map(
      (group) => group.getAttribute("aria-label"),
    );
    expect(labels).toEqual(["Profit", "Sales", "Other"]);
    expect(item("Orders").getAttribute("aria-current")).toBe("page");
  });

  it.each([
    ["/catalog/metrics", treeQuery.queryKey],
    ["/reports", reportsQuery.queryKey],
  ])(
    "says in one quiet line that the list on %s cannot be read",
    async (path, key) => {
      vi.spyOn(globalThis, "fetch").mockImplementation(() =>
        Promise.resolve(
          Response.json(
            {
              error: {
                kind: "policy_tags.lineage_gap",
                message: "A raw refusal",
              },
            },
            { status: 403 },
          ),
        ),
      );
      await open(path, TREE, {}, (client) => {
        client.removeQueries({ queryKey: key, exact: true });
        client.removeQueries({ queryKey: meQuery.queryKey });
        client.setDefaultOptions({
          queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
        });
      });
      await vi.waitFor(() => {
        expect(
          document.querySelector("aside [data-panel-unavailable]")?.textContent,
        ).toBe("Not available right now");
      });
      expect(document.querySelector("aside [role=alert]")).toBeNull();
      expect(document.querySelector("aside")?.textContent).not.toContain(
        "A raw refusal",
      );
    },
  );

  it("keeps a loaded tree when a background refetch fails", async () => {
    const { queryClient } = await open("/catalog/metrics");
    await act(async () => {
      await expect(
        queryClient.query({
          ...treeQuery,
          queryFn: () => Promise.reject(new Error("api down")),
          retry: false,
          staleTime: 0,
        }),
      ).rejects.toThrow("api down");
      // TanStack Query tells its observers on a zero timeout; let that run.
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(queryClient.getQueryState(treeQuery.queryKey)?.status).toBe("error");
    expect(document.querySelector("aside [role=tree]")).not.toBeNull();
    expect(document.querySelector("aside [role=alert]")).toBeNull();
  });

  it.each([
    ["/catalog/metrics", "Metrics", ["Profit", "Sales"]],
    ["/catalog/datasets", "Datasets", ["Shop"]],
    ["/catalog/terms", "Terms", ["Customers", "Other"]],
  ])("lists only the open section on %s", async (path, label, rows) => {
    const terms = [
      ...TREE.terms,
      ...TREE.terms.map((term) => ({
        ...term,
        id: "term:churn",
        name: "churn",
        domain: "customers.retention",
      })),
    ];
    await open(path, { ...TREE, terms });
    const tree = document.querySelector("aside [role=tree]");
    expect(tree?.getAttribute("aria-label")).toBe(label);
    expect(
      Array.from(
        tree?.querySelectorAll("[role=treeitem]") ?? [],
        (each) => each.getAttribute("aria-label") ?? each.textContent,
      ),
    ).toEqual(rows);
    // The main list is the only place that links to the other sections.
    expect(document.querySelector("aside")?.textContent).not.toContain(
      "Reference",
    );
  });

  it("keeps a folder open on the way back from another section", async () => {
    const { router } = await open("/catalog/metrics", {
      ...TREE,
      terms: TREE.terms.map((term) => ({ ...term, domain: "sales" })),
    });
    act(() => {
      item("Sales").focus();
    });
    press("Enter");
    expect(item("Sales").getAttribute("aria-expanded")).toBe("true");

    await act(() => router.navigate({ to: "/catalog/terms" }));
    // The terms' folder of the same domain opens on its own.
    expect(item("Sales").getAttribute("aria-expanded")).toBe("false");
    await act(() => router.navigate({ to: "/catalog/metrics" }));
    expect(item("Sales").getAttribute("aria-expanded")).toBe("true");
  });

  it("says so when the catalog was cut short before the section's rows", async () => {
    await open("/catalog/terms", { ...TREE, terms: [], truncated: true });
    expect(
      document.querySelector('nav[aria-label="Terms navigation"]')?.textContent,
    ).toContain("Not everything is listed here.");
    expect(document.querySelector("aside [role=tree]")).toBeNull();
  });

  it("opens a term's folder on the term's page", async () => {
    await open("/catalog/terms/term:cohort", {
      ...TREE,
      terms: TREE.terms.map((term) => ({
        ...term,
        domain: "customers.retention",
      })),
    });
    expect(item("Customers").getAttribute("aria-expanded")).toBe("true");
    expect(item("Retention").getAttribute("aria-expanded")).toBe("true");
    expect(item("Cohort").getAttribute("aria-current")).toBe("page");
  });

  it("is shown in the sections it lists and nowhere else", async () => {
    // No term names a folder, so the terms stand alone.
    await open("/catalog/terms/term:cohort");
    expect(item("Cohort").getAttribute("aria-current")).toBe("page");
    expect(document.querySelector("aside [aria-expanded] [role=group]")).toBe(
      null,
    );
    for (const path of [
      "/catalog",
      "/admin/people",
      "/reports",
      "/reports/executive/flash.html",
      "/settings/connections",
    ]) {
      act(() => root?.unmount());
      await open(path);
      // The one tree there may be is the reports' own.
      expect(
        document.querySelector("aside [role=tree]:not([aria-label=Reports])"),
        path,
      ).toBeNull();
    }
  });

  it("removes the reports home and keeps individual reports at the whole width", async () => {
    const { router } = await open("/reports");
    expect(Object.hasOwn(router.routesByPath, "/reports")).toBe(false);
    expect(routeHasLayout(router, "tree")).toBe(false);

    act(() => root?.unmount());
    const { router: reportRouter } = await open(
      "/reports/executive/flash.html",
    );
    expect(document.querySelector("main h1")?.textContent).toBe(
      "Executive flash",
    );
    expect(
      document.querySelector('nav[aria-label="Breadcrumb"]'),
    ).not.toBeNull();
    expect(routeHasLayout(reportRouter, "tree")).toBe(false);
    expect(routeHasLayout(reportRouter, "notree")).toBe(false);
  });

  it("opens the reports navigation at a malformed report address", async () => {
    await open("/reports/100%");
    expect(document.querySelector("h1")?.textContent).toBe("Page not found");
    act(() => {
      document
        .querySelector<HTMLElement>('[aria-label="Expand the navigation"]')
        ?.click();
    });
    expect(document.querySelector('nav[aria-label="Reports"]')).not.toBeNull();
  });
});
