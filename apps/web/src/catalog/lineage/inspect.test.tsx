import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import type { LineageNode } from "./graph";
import { FullPageLink, hasFullPage } from "./inspect";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const node = (
  id: string,
  node_kind: LineageNode["node_kind"],
  extra: Partial<LineageNode> = {},
): LineageNode => ({
  kind: "node",
  id,
  name: id.slice(id.indexOf(":") + 1),
  label: null,
  node_kind,
  layer: "mart",
  depth: 0,
  from_template: false,
  table: null,
  ...extra,
});

it.each([
  [node("dbt_model:orders", "dbt_model"), undefined, true],
  [node("dbt_model:orders", "dbt_model"), "orders", false],
  [node("dbt_model:orders", "dbt_model"), "dbt_model:orders", false],
  [node("raw_table:shop.orders", "raw_table"), undefined, true],
  [node("metric:sales.net", "metric", { dataset: "sales" }), undefined, true],
  [node("metric:net", "metric"), undefined, false],
  [node("dataset:sales", "dataset"), undefined, true],
  [node("report:weekly", "report"), undefined, true],
  [node("dbt_column:orders.id", "dbt_column"), undefined, false],
])("knows whether %s has a full page other than %s", (entry, current, has) => {
  expect(hasFullPage(entry, current)).toBe(has);
});

it("names the way to the full page as the preview asks, filled when it is the preview's action", async () => {
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => (
        <>
          <FullPageLink node={node("dbt_model:orders", "dbt_model")} />
          <FullPageLink
            node={node("metric:sales.net", "metric", {
              dataset: "sales",
              name: "net",
            })}
            label="View full page"
            primary
          />
          <FullPageLink
            node={node("dbt_model:orders", "dbt_model")}
            current="orders"
          />
        </>
      ),
    }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(<RouterProvider router={router} />);
      await router.load();
    });
    expect(
      [...host.querySelectorAll("a")].map((a) => [
        a.textContent,
        decodeURIComponent(a.getAttribute("href") ?? ""),
        a.classList.contains("button-primary"),
      ]),
    ).toEqual([
      ["Open full page", "/catalog/lineage/dbt_model:orders", false],
      ["View full page", "/catalog/metrics/sales/net", true],
    ]);
  } finally {
    act(() => {
      root.unmount();
    });
    host.remove();
  }
});
