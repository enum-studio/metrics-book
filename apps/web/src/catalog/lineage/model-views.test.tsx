import {
  createMemoryHistory,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { close, openAt } from "../../pages/test-open";
import { routeTree } from "../../router";
import { sourcesQuery } from "../pipelines/queries";
import { FullPageLink } from "./inspect";
import { lineageQuery, nextTo, rootOnly } from "./queries";

const originalScrollTo = Object.getOwnPropertyDescriptor(
  Element.prototype,
  "scrollTo",
);

afterEach(() => {
  close();
  vi.unstubAllGlobals();
  if (originalScrollTo === undefined)
    Reflect.deleteProperty(Element.prototype, "scrollTo");
  else Object.defineProperty(Element.prototype, "scrollTo", originalScrollTo);
});
it.each([
  ["", "Overview", "One row per invoice"],
  // An older link to the columns opens the page that now holds them.
  ["columns", "Overview", "invoice_id"],
  ["sql", "SQL", "Invoice source"],
])("opens the model view from its URL (%s)", async (view, title, content) => {
  const id = "dbt_model:invoices";
  await openAt(
    "/catalog/lineage/" + id + (view ? "?view=" + view : ""),
    (client) => {
      client.setQueryData(["catalog", "model-sql", "invoices"], {
        name: "invoices",
        raw_code: "-- Invoice source",
        compiled_code: "select 1",
        git_sha: "abc",
      });
      const root = {
        kind: "node" as const,
        node_kind: "dbt_model" as const,
        id,
        name: "invoices",
        label: null,
        layer: "mart",
        depth: 0,
        from_template: false,
        table: null,
        documentation: "### Grain\nOne row per invoice",
        columns: [
          {
            id: "dbt_column:invoices.invoice_id",
            kind: "dbt_column" as const,
            name: "invoice_id",
            description: "Invoice identifier",
            data_type: "string",
          },
        ],
      };
      client.setQueryData(
        lineageQuery(
          id,
          rootOnly({ up: 1, down: 1, metrics: false, level: "models" }),
        ).queryKey,
        { nodes: [root], edges: [], truncated: false, root },
      );
    },
  );
  expect(
    document.querySelector('[aria-label="Model views"] [aria-current="page"]')
      ?.textContent,
  ).toBe(title);
  expect(document.querySelector("main")?.textContent).toContain(content);
  expect(Boolean(document.querySelector("main table"))).toBe(view !== "sql");
  expect(document.querySelector(".react-flow")).toBeNull();
});

// A model's own views read the node alone, under one shared key.
const inventory = rootOnly({
  up: 1,
  down: 1,
  metrics: false,
  level: "models",
});

it("shows how fresh and large a model is and copies its name", async () => {
  const id = "dbt_model:invoices";
  const written: string[] = [];
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: (text: string) => {
        written.push(text);
        return Promise.resolve();
      },
    },
  });
  await openAt("/catalog/lineage/" + id, (client) => {
    const root = {
      kind: "node" as const,
      node_kind: "dbt_model" as const,
      id,
      name: "invoices",
      label: null,
      layer: "mart",
      materialization: "table",
      depth: 0,
      from_template: false,
      table: null,
      data_freshness: {
        complete: true,
        inputs: [],
        transformed_at: "2026-11-24T04:00:00Z",
      },
    };
    client.setQueryData(lineageQuery(id, inventory).queryKey, {
      nodes: [root],
      edges: [],
      truncated: false,
      root,
    });
    client.setQueryData(["catalog", "model-profile", "invoices"], {
      pending: false,
      profile: {
        measured_at: "2026-11-24T04:05:00Z",
        row_count: 12345,
        sampled: false,
        columns: [],
      },
    });
  });
  const header = document.querySelector("main h1")?.nextElementSibling;
  expect(header?.textContent).toContain("Mart");
  expect(header?.textContent).toContain("invoices");
  const facts = document.querySelector('[aria-label="Right now"]');
  expect(facts?.textContent).toContain("Last built24 Nov, 04:00 UTC");
  expect(facts?.textContent).toContain("Rows12,345Counted 24 Nov 2026");
  expect(
    document.querySelector('[aria-label="Model manifest"]')?.textContent,
  ).toBe("Stored asTable");
  expect(document.querySelector(".resource-behind")).toBeNull();
  expect(
    document.querySelector(".lineage-full-page"),
    "a node on its own page has no link to itself",
  ).toBeNull();
  await act(async () => {
    document
      .querySelector<HTMLButtonElement>('[aria-label="Copy name"]')
      ?.click();
    await Promise.resolve();
  });
  expect(written).toEqual(["invoices"]);
  expect(document.querySelector(".command-notice")?.textContent).toBe(
    "Copied the name",
  );
});

it("warns on a raw table whose source failed its latest load", async () => {
  const id = "raw_table:raw_shop.orders";
  await openAt("/catalog/lineage/" + id + "?view=columns", (client) => {
    client.setQueryData(sourcesQuery.queryKey, {
      truncated: false,
      sources: [
        {
          id: "source:shop",
          name: "shop",
          label: "Shop",
          description: null,
          execution: {
            latest_status: "failed",
            last_success_at: "2026-11-22T05:00:00Z",
          },
          resources: [
            {
              id: "resource:shop.orders",
              name: "orders",
              label: null,
              description: null,
              tables: [{ id, name: "orders", label: null, description: null }],
            },
          ],
        },
      ],
    });
  });
  const banner = document.querySelector(".resource-behind");
  expect(banner?.textContent).toContain("The latest load failed.");
  expect(banner?.textContent).toContain("The latest load of Shop failed");
  expect(banner?.querySelector("a")?.getAttribute("href")).toContain(
    "view=lineage",
  );
});

it("links each kind of node to its own full page", () => {
  const instance = createRouter({
    routeTree,
    context: { queryClient: new QueryClient() },
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const base = {
    kind: "node" as const,
    label: null,
    layer: "mart",
    depth: 0,
    from_template: false,
    table: null,
  };
  const href = (node: object) =>
    /href="([^"]*)"/u.exec(
      renderToStaticMarkup(
        <RouterContextProvider router={instance}>
          <FullPageLink node={{ ...base, ...node } as never} />
        </RouterContextProvider>,
      ),
    )?.[1];
  expect(
    href({ node_kind: "dbt_model", id: "dbt_model:orders", name: "orders" }),
  ).toBe("/catalog/lineage/dbt_model%3Aorders");
  expect(
    href({ node_kind: "raw_table", id: "raw_table:raw.t", name: "t" }),
  ).toBe("/catalog/lineage/raw_table%3Araw.t");
  expect(
    href({
      node_kind: "metric",
      id: "metric:shop.revenue",
      name: "revenue",
      dataset: "shop",
    }),
  ).toBe("/catalog/metrics/shop/revenue");
  expect(href({ node_kind: "dataset", id: "dataset:shop", name: "shop" })).toBe(
    "/catalog/datasets/shop",
  );
  expect(
    href({ node_kind: "report", id: "report:sales/q3.html", name: "q3" }),
  ).toBe("/catalog/reports/sales/q3.html");
  expect(href({ node_kind: "term", id: "term:x", name: "x" })).toBeUndefined();
});

const node = (
  id: string,
  node_kind: "dbt_model" | "dataset" | "report",
  name: string,
) => ({
  kind: "node" as const,
  node_kind,
  id,
  name,
  label: null,
  layer: "mart",
  depth: 0,
  from_template: false,
  table: null,
});
const seedRoot =
  (key: string, root: ReturnType<typeof node>) => (client: QueryClient) => {
    // A dataset or report opens on its graph; a model on its documentation.
    const state =
      key.startsWith("dataset:") || key.startsWith("report:")
        ? { up: 1, down: 1, metrics: false, level: "models" as const }
        : inventory;
    client.setQueryData(lineageQuery(key, state).queryKey, {
      nodes: [root],
      edges: [],
      truncated: false,
      root,
    });
  };

it("hides the full-page link on the node's own page, even from a short address", async () => {
  await openAt(
    "/catalog/lineage/orders?view=sql",
    seedRoot("orders", node("dbt_model:orders", "dbt_model", "orders")),
  );
  expect(document.querySelector(".lineage-inspect")).not.toBeNull();
  expect(document.querySelector(".lineage-full-page")).toBeNull();
});

it("shows the full-page link for a dataset or report opened in the lineage route", async () => {
  // jsdom has no layout: the canvas needs these two to mount.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Object.defineProperty(Element.prototype, "scrollTo", {
    configurable: true,
    value: () => undefined,
  });
  await openAt(
    "/catalog/lineage/dataset:shop",
    seedRoot("dataset:shop", node("dataset:shop", "dataset", "shop")),
  );
  expect(
    document.querySelector(".lineage-full-page")?.getAttribute("href"),
  ).toBe("/catalog/datasets/shop");
  close();
  await openAt(
    "/catalog/lineage/report:q3",
    seedRoot("report:q3", node("report:q3", "report", "q3")),
  );
  expect(
    document.querySelector(".lineage-full-page")?.getAttribute("href"),
  ).toBe("/catalog/reports/q3");
});

it("reads only the node for a view that needs no more", async () => {
  const id = "dbt_model:invoices";
  const requests: string[] = [];
  vi.stubGlobal("fetch", (request: Request) => {
    requests.push(new URL(request.url).pathname);
    return Promise.resolve(new Response("{}", { status: 500 }));
  });
  const { client } = await openAt(
    "/catalog/lineage/" + id + "?view=tests",
    (client) => {
      client.setDefaultOptions({
        queries: { staleTime: Number.POSITIVE_INFINITY, retry: false },
      });
      seedRoot(id, node(id, "dbt_model", "invoices"))(client);
    },
  );
  vi.unstubAllGlobals();
  expect(
    requests.filter(
      (path) => path.includes("/lineage/") || path.includes("/profile"),
    ),
  ).toEqual([]);
  expect(
    client.getQueryCache().findAll({ queryKey: ["lineage"] }),
  ).toHaveLength(1);
});

it("reads a model, then its neighbours, and its graph only for Lineage", async () => {
  const id = "dbt_model:invoices";
  const { client } = await openAt("/catalog/lineage/" + id, (client) => {
    client.setDefaultOptions({
      queries: { staleTime: Number.POSITIVE_INFINITY, retry: false },
    });
    seedRoot(id, node(id, "dbt_model", "invoices"))(client);
  });
  const lineageKeys = () =>
    client
      .getQueryCache()
      .findAll({ queryKey: ["lineage"] })
      .map((query) => query.queryKey);
  // The header and every view but Lineage share the first answer; the
  // overview's "Comes from" and "Used by" are the second.
  const overview = [
    lineageQuery(id, inventory).queryKey,
    lineageQuery(id, nextTo(inventory)).queryKey,
  ];
  expect(lineageKeys()).toEqual(overview);
  const tab = document.querySelector<HTMLElement>(
    "nav[aria-label='Model views'] a[href*='view=lineage']",
  );
  expect(tab).not.toBeNull();
  act(() => {
    tab?.focus();
  });
  // Pointing at Lineage asks for the graph its default depths draw.
  expect(lineageKeys()).toEqual([
    ...overview,
    lineageQuery(id, { up: 1, down: 1, metrics: false, level: "models" })
      .queryKey,
  ]);
});
