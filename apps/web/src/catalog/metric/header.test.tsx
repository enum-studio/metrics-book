import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { meQuery } from "../../shell/theme";
import { ownersQuery } from "./ownership";
import { qualifiedMetricName } from "./identity";
import {
  createRootRoute,
  createRouter,
  createMemoryHistory,
  RouterProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { api } from "../../api/client";
import { MetricHeader } from "./header";
it.each(["named", "team", "anonymous", "library"])(
  "shares the header for %s",
  async (mode) => {
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
    const library = mode === "library";
    const dataset = library ? "template:shop@1.2/dataset:shop" : "shop";
    const get = vi.spyOn(api, "GET");
    const client = new QueryClient({
      defaultOptions: { queries: { staleTime: Infinity, retry: false } },
    });
    client.setQueryData(meQuery.queryKey, {
      kind: mode === "anonymous" ? "anonymous" : "person",
      id: "reader",
      email: "reader@example.com",
      name: "Reader",
      theme: "system",
      may_admin: library,
      access_version: "v1",
    });
    if (mode !== "anonymous" && !library)
      client.setQueryData(ownersQuery("shop.sales").queryKey, {
        owner_team: "commercial",
        owner:
          mode === "named"
            ? { email: "owner@example.com", name: "Alex", title: "Sales lead" }
            : null,
        follower_count: 3,
        following: false,
        can_assign: false,
        budget: {
          record_type: "budget",
          kind: "amount",
          scale: 2,
          owners_from: ["budget"],
          grains: ["month", "quarter", "year"],
          split_by: ["country"],
          can_set: false,
          owner_closed: false,
          waits_for_run: false,
        },
      });
    const router = createRouter({
      routeTree: createRootRoute({
        component: () => (
          <MetricHeader
            metric={{
              name: "sales",
              label: "Sales",
              tags: ["tier:driver", "owner:commercial", "budget:commercial"],
              from_template: true,
              demo_business_owner:
                mode === "anonymous" ? "Maya Chen" : undefined,
            }}
            dataset={dataset}
            active="values"
            search={{ grain: "month" }}
          />
        ),
      }),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    const container = document.createElement("div"),
      root = createRoot(container);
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
        container.querySelector('a[aria-current="page"]')?.textContent,
      ).toBe("Values");
      expect(container.textContent).toContain("From template");
      expect(container.textContent).toContain(
        mode === "named"
          ? "Commercial · Alex, Sales lead · 3 followers"
          : mode === "anonymous"
            ? "Business owner · Maya Chen"
            : "Commercial",
      );
      const alert = container.querySelector(
        'a[aria-label="Set up an alert for Sales"]',
      );
      if (library) {
        expect(alert).toBeNull();
      } else {
        expect(alert?.getAttribute("href")).toBe(
          "/settings/alerts?metric=shop.sales#draft-alert",
        );
      }
      if (mode !== "named") expect(container.textContent).not.toContain("Alex");
      if (mode === "anonymous" || library) {
        expect(get).not.toHaveBeenCalled();
        expect(container.querySelector("button")).toBeNull();
        expect(
          client.getQueryState(
            ownersQuery(qualifiedMetricName(dataset, "sales")).queryKey,
          ),
        ).toBeUndefined();
      }
      expect(
        container
          .querySelector('nav[aria-label="Breadcrumb"] a')
          ?.getAttribute("href"),
      ).toBe("/catalog");
      expect(
        container.querySelector('a[href$="values?grain=month"]'),
      ).not.toBeNull();
      const budget = container.querySelector(
        'a[href="/catalog/metrics/shop/sales/budget"]',
      );
      // Only a signed-in person's owners answer says the metric has a budget.
      if (library || mode === "anonymous") expect(budget).toBeNull();
      else expect(budget?.textContent).toBe("Targets");
      // A library metric has no score; a project metric's Quality tab is its overview with ?tab=quality.
      const quality = [
        ...container.querySelectorAll('nav[aria-label="Metric tabs"] a'),
      ].find((tab) => tab.textContent === "Quality");
      if (library) expect(quality).toBeUndefined();
      else
        expect(quality?.getAttribute("href")).toBe(
          "/catalog/metrics/shop/sales?tab=quality",
        );
    } finally {
      act(() => {
        root.unmount();
      });
      get.mockRestore();
      client.clear();
    }
  },
);

it.each([
  ["Sales", "Total net sales excl VAT"],
  [undefined, "Total net sales excl VAT"],
])(
  "titles the page with the short name %s and the full one under it",
  async (shortName, label) => {
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
    const client = new QueryClient({
      defaultOptions: { queries: { enabled: false, retry: false } },
    });
    const router = createRouter({
      routeTree: createRootRoute({
        component: () => (
          <MetricHeader
            metric={{
              name: "total_net_sales",
              label,
              tags: [],
              from_template: false,
              documentation: shortName ? { "Short name": shortName } : {},
            }}
            dataset="template:shop@1.2/dataset:shop"
            active="about"
          />
        ),
      }),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    const container = document.createElement("div"),
      root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={client}>
            <RouterProvider router={router} />
          </QueryClientProvider>,
        );
        await router.load();
      });
      const title = container.querySelector("h1");
      expect(title?.textContent).toBe(shortName ?? label);
      // Only a short name leaves the full one to be said, once.
      expect(container.textContent.split(label)).toHaveLength(2);
      expect(title?.nextElementSibling?.textContent === label).toBe(
        shortName !== undefined,
      );
    } finally {
      act(() => {
        root.unmount();
      });
      client.clear();
    }
  },
);
