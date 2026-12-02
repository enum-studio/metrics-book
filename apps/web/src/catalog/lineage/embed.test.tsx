import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import LineageEmbed from "./embed";
import { UpstreamMetrics } from "./explorer";
import type { Graph, LineageNode } from "./graph";

it.each([
  ["orders", "models", false],
  ["metric:profit.margin", "columns", true],
  ["template:shop@1.2/metric:profit.margin", "columns", true],
] as const)(
  "uses the right lineage level and depth bounds for %s",
  async (node, level, metrics) => {
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
    const client = new QueryClient({
      defaultOptions: { queries: { enabled: false } },
    });
    const router = createRouter({
      routeTree: createRootRoute({
        component: () => <LineageEmbed node={node} depth={99} />,
      }),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={client}>
            <RouterProvider router={router} />
          </QueryClientProvider>,
        );
        await router.load();
      });
      expect(
        container.querySelector<HTMLSelectElement>(
          'select[aria-label="Upstream steps"]',
        )?.value,
      ).toBe("1");
      expect(container.querySelector("summary")?.textContent).toBe("Options");
      expect(
        client
          .getQueryCache()
          .findAll({ queryKey: ["lineage"] })
          .map((query) => query.queryKey),
      ).toEqual([
        ["lineage", node, expect.objectContaining({ level, metrics })],
      ]);
    } finally {
      act(() => {
        root.unmount();
      });
      client.clear();
      container.remove();
    }
  },
);

it("links each direct input metric and its dataset, even when the inputs live in different datasets", async () => {
  const metric = (dataset: string, name: string): LineageNode => ({
    kind: "node",
    node_kind: "metric",
    layer: "metric",
    id: `metric:${dataset}.${name}`,
    name,
    dataset,
    label: name,
    depth: 1,
    from_template: false,
    table: null,
  });
  const margin = metric("profit", "margin"),
    profit = metric("profit", "gross_profit"),
    sales = metric("sales", "net_sales"),
    cost = metric("profit", "cost");
  const graph: Graph = {
    nodes: [margin, profit, sales, cost],
    edges: [
      {
        child_id: margin.id,
        parent_id: profit.id,
        edge_type: "uses",
        level: "column",
      },
      {
        child_id: margin.id,
        parent_id: sales.id,
        edge_type: "uses",
        level: "column",
      },
      {
        child_id: profit.id,
        parent_id: cost.id,
        edge_type: "uses",
        level: "column",
      },
    ],
    truncated: false,
  };
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => <UpstreamMetrics graph={graph} root={margin.id} />,
    }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(<RouterProvider router={router} />);
      await router.load();
    });
    expect(
      [...container.querySelectorAll("li a")].map((a) =>
        a.getAttribute("href"),
      ),
    ).toEqual([
      "/catalog/metrics/profit/gross_profit",
      "/catalog/datasets/profit",
      "/catalog/metrics/sales/net_sales",
      "/catalog/datasets/sales",
    ]);
  } finally {
    act(() => {
      root.unmount();
    });
    container.remove();
  }
});
