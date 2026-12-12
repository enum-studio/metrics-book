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
import { ApiError } from "../../api/client";
import { brandQuery } from "../../shell/brand";
import { meQuery } from "../../shell/theme";
import { pageFilters } from "../filters";
import { BLOCKS } from "./index";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

it.each(["kpi_tiles", "trend", "notice", "alerts"])(
  "shows a failed brand read inside %s",
  async (name) => {
    const client = new QueryClient({
      defaultOptions: { queries: { enabled: false } },
    });
    client.setQueryData(meQuery.queryKey, {
      kind: "person",
      id: "viewer",
      name: "Viewer",
      email: "viewer@example.test",
      may_admin: false,
      access_version: "v1",
      theme: "light",
    });
    await expect(
      client.query({
        ...brandQuery,
        retry: false,
        queryFn: () =>
          Promise.reject(
            new ApiError(500, "brand.failed", "The look could not load"),
          ),
      }),
    ).rejects.toThrow("The look could not load");
    const Block = BLOCKS[name];
    if (Block === undefined) throw new Error("No block component");
    const element = document.body.appendChild(document.createElement("div"));
    const root = createRoot(element);
    try {
      const page = (
        <QueryClientProvider client={client}>
          <Block
            inputs={{
              rules: ["sales_down"],
              metrics: [{ metric: "orders", dataset: "shop" }],
              metric: { metric: "orders", dataset: "shop" },
              text: "Orders: {value}",
              annotations: false,
            }}
            filters={pageFilters(
              [],
              {},
              { today: "2026-11-24", weekStarts: "monday" },
            )}
            parameter={null}
            width="full"
            theme="light"
          />
        </QueryClientProvider>
      );
      // The trend keeps its Chart or Table choice in the URL, so blocks render in a router.
      const router = createRouter({
        routeTree: createRootRoute({ component: () => page }),
        history: createMemoryHistory({ initialEntries: ["/"] }),
      });
      await act(async () => {
        root.render(<RouterProvider router={router} />);
        await router.load();
      });
      expect(element.querySelector("[role=alert]")?.textContent).toContain(
        "The look could not load",
      );
      expect(element.querySelector("[data-loading]")).toBeNull();
    } finally {
      act(() => {
        root.unmount();
      });
      element.remove();
      client.clear();
    }
  },
);
