import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { ReactFlowProvider } from "@xyflow/react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { NodeCard } from "./card";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

it("shows a column node's policy tag chip and what the viewer gets instead", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const props = {
    id: "email",
    data: {
      root: false,
      vertical: false,
      node: {
        kind: "node",
        node_kind: "dbt_column",
        id: "email",
        name: "email",
        label: null,
        layer: "marts",
        depth: 0,
        from_template: false,
        table: { id: "dbt_model:customers", name: "customers" },
      },
      column: {
        policy_tags: [
          { name: "pii", description: null, masked: true, mask: "sha256" },
        ],
      },
    },
  } as unknown as Parameters<typeof NodeCard>[0];
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => (
        <ReactFlowProvider>
          <NodeCard {...props} />
        </ReactFlowProvider>
      ),
    }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    await router.load();
  });
  const chips = host.querySelector('.lineage-tags [aria-label="Policy tags"]');
  expect(chips?.textContent).toContain("pii");
  expect(chips?.textContent).toContain("hashed for you");
  act(() => {
    root.unmount();
  });
  host.remove();
});
