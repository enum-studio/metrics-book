import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "../api/client";
import { usageQuery } from "../api/usage";
import { MetricHeader } from "../catalog/metric/header";
import { ownersQuery } from "../catalog/metric/ownership";
import { resourceCountQuery } from "../questions/data";
import { ResourceMeta } from "./resource-meta";
import { meQuery } from "./theme";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

const ME = {
  id: "reader",
  email: "reader@example.com",
  name: "Reader",
  theme: "system",
  may_admin: false,
  access_version: "v1",
} as const;

async function show(kind: "person" | "anonymous", withHeader: boolean) {
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  });
  client.setQueryData(meQuery.queryKey, { ...ME, kind });
  client.setQueryData(usageQuery("metric", "shop.sales").queryKey, {
    people_30d: 3,
    agents_30d: 0,
    reads_30d: 9,
    rank: 1,
    of: 4,
    weeks: [],
    doors: { web: 9, mcp: 0, api: 0, report: 0, sync: 0 },
    teams: [],
    last_read_day: "2026-11-30",
    unused_days: null,
    history_since: "2026-10-01",
    computed_through: "2026-11-30T10:00:00.000Z",
    how_counted: "Counted.",
  });
  client.setQueryData(resourceCountQuery("metric", "shop.sales").queryKey, {
    open: 2,
    answered: 0,
    verified: 0,
  });
  client.setQueryData(ownersQuery("shop.sales").queryKey, {
    owner_team: null,
    owner: null,
    follower_count: 0,
    following: false,
    can_assign: false,
  });
  const router = createRouter({
    routeTree: createRootRoute({
      component: () =>
        withHeader ? (
          <MetricHeader
            metric={{
              name: "sales",
              label: "Sales",
              tags: [],
              from_template: false,
            }}
            dataset="shop"
            active="about"
          />
        ) : (
          <ResourceMeta kind="metric" target="shop.sales" label="Sales" />
        ),
    }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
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

it("renders nothing and fetches nothing for a visitor who is not a person", async () => {
  const get = vi.spyOn(api, "GET");
  await show("anonymous", false);
  expect(document.querySelector("[data-resource-meta]")).toBeNull();
  expect(document.querySelector(".u-chip")).toBeNull();
  expect(get).not.toHaveBeenCalled();
});

it("puts the usage and questions chips on the metric's meta line and keeps the actions row to Save", async () => {
  vi.spyOn(api, "GET").mockResolvedValue({
    data: undefined,
    error: undefined,
    response: new Response(null),
  } as never);
  await show("person", true);
  const chips = [
    ...document.querySelectorAll(".u-chip, [data-questions-chip]"),
  ];
  expect(chips).toHaveLength(2);
  const actions = document.querySelector("[data-resource-meta]");
  expect(actions?.querySelector(".u-chip")).toBeNull();
  expect(actions?.querySelector("[data-questions-chip]")).toBeNull();
  // The action row may shrink and wrap, so no chip pushes the page wider than a phone.
  const row = actions?.parentElement;
  expect(row?.className).toContain("flex-wrap");
  expect(row?.className).toContain("max-w-full");
  expect(row?.className).not.toContain("shrink-0");
});

it("lets every header's meta row and chip wrap or shrink on a phone", () => {
  const css = (file: string) =>
    readFileSync(new URL(file, import.meta.url), "utf8");
  const savedCss = css("../saved/saved.css");
  const usageCss = css("../usage/usage.css");
  expect(savedCss).toMatch(/\.resource-meta\s*{[^}]*flex-wrap:\s*wrap/);
  // The Save popover's "Folder" heading is sentence case, not spaced capitals.
  expect(savedCss).not.toMatch(/\.sv-head\s*{[^}]*text-transform/);
  expect(usageCss).toMatch(/\.u-chip\s*{[^}]*max-inline-size:\s*100%/);
});
