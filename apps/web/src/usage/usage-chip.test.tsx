import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ApiError } from "../api/client";
import { usageQuery, type ResourceUsage } from "../api/usage";
import { UsageChip, usageText } from "./usage-chip";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
});

const USED: ResourceUsage = {
  people_30d: 28,
  agents_30d: 4,
  reads_30d: 1240,
  rank: 3,
  of: 40,
  weeks: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 30],
  doors: { web: 900, mcp: 300, api: 40, report: 0, sync: 0 },
  teams: [
    { team: "finance", label: "Finance", people: 9 },
    { team: "other", label: "Other", people: 5 },
  ],
  last_read_day: "2026-11-30",
  unused_days: null,
  history_since: "2026-10-01",
  computed_through: "2026-11-30T10:00:00.000Z",
  how_counted: "Counted from the audit log. People are never named.",
};
const UNUSED: ResourceUsage = {
  ...USED,
  people_30d: 0,
  agents_30d: 0,
  reads_30d: 0,
  doors: { web: 0, mcp: 0, api: 0, report: 0, sync: 0 },
  teams: [],
  weeks: Array.from({ length: 13 }, () => 0),
  unused_days: 120,
};

async function show(
  seed: (client: QueryClient) => void,
  kind: "metric" | "term" = "metric",
) {
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  const client = new QueryClient({
    defaultOptions: { queries: { enabled: false } },
  });
  seed(client);
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => (
        <UsageChip kind={kind} target="shop.net_sales" label="Net sales" />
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
const key = usageQuery("metric", "shop.net_sales").queryKey;
const chip = () => document.querySelector<HTMLButtonElement>("button.u-chip");
const failed = (client: QueryClient, error: ApiError) => {
  client
    .getQueryCache()
    .build(client, { queryKey: key })
    .setState({ status: "error", error });
};

it("says who read it in the last 30 days", async () => {
  await show((client) => client.setQueryData(key, USED));
  expect(chip()?.textContent).toBe("Read by 28 people and 4 agents");
  expect(usageText({ ...USED, people_30d: 1, agents_30d: 0 })).toBe(
    "Read by 1 person",
  );
});

it("says how long an unread resource has sat", async () => {
  await show((client) => client.setQueryData(key, UNUSED));
  expect(chip()?.textContent).toBe("Not read in 120 days");
  expect(chip()?.getAttribute("data-usage")).toBe("unused");
});

it("names the history window when nothing was read, and shows nothing when no reads are counted yet", async () => {
  const never: ResourceUsage = {
    ...UNUSED,
    unused_days: null,
    last_read_day: null,
    history_since: "2026-11-28",
  };
  await show((client) => client.setQueryData(key, never));
  expect(chip()?.textContent).toBe("Not read since 28 Nov 2026");
  act(() => {
    chip()?.click();
  });
  expect(document.querySelector(".pop")?.textContent).toContain(
    "No one has read this since 28 Nov 2026.",
  );
  act(() => root?.unmount());
  document.body.replaceChildren();
  await show((client) =>
    client.setQueryData(key, { ...never, history_since: null }),
  );
  expect(document.querySelector(".u-chip")).toBeNull();
  expect(usageText({ ...never, history_since: null })).toBe("");
});

it("shows no chip when the api answers 404, while loading, or for a term", async () => {
  await show((client) => {
    failed(client, new ApiError(404, "node_not_found", "Not found."));
  });
  expect(document.querySelector(".u-chip")).toBeNull();
  act(() => root?.unmount());
  await show(() => undefined);
  expect(document.querySelector(".u-chip")).toBeNull();
  act(() => root?.unmount());
  await show((client) => client.setQueryData(key, USED), "term");
  expect(document.querySelector(".u-chip")).toBeNull();
});

it("says in words when the usage could not be read", async () => {
  await show((client) => {
    failed(client, new ApiError(503, "unavailable", "Usage is unavailable."));
  });
  expect(document.body.textContent).toContain("Usage unavailable");
  expect(chip()).toBeNull();
});

it("opens a popover with the numbers, weeks, doors, teams and the counting line, and closes on Escape", async () => {
  await show((client) => client.setQueryData(key, USED));
  const button = chip();
  act(() => {
    button?.click();
  });
  const pop = document.querySelector(".pop");
  expect(pop?.textContent).toContain("28people");
  expect(pop?.textContent).toContain("4agents");
  expect(pop?.textContent).toContain("1,240reads");
  expect(pop?.textContent).toContain("The 3rd most read of 40 metrics.");
  expect(pop?.querySelector("svg.u-bars")?.getAttribute("aria-label")).toBe(
    "Reads per week, last 13 weeks, from 1 to 30",
  );
  expect(
    [...(pop?.querySelectorAll(".u-doors li") ?? [])].map(
      (row) => row.textContent,
    ),
  ).toEqual(["In the app900", "Agents through MCP300", "API and mb40"]);
  expect(pop?.querySelector(".u-teams")?.textContent).toBe("Finance 9Other 5");
  expect(pop?.textContent).toContain(USED.how_counted);
  act(() => {
    pop?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
  });
  expect(document.querySelector(".pop")).toBeNull();
  expect(document.activeElement).toBe(button);
});

it("explains an unused resource in the popover and links to the report", async () => {
  await show((client) => client.setQueryData(key, UNUSED));
  act(() => {
    chip()?.click();
  });
  const pop = document.querySelector(".pop");
  expect(pop?.textContent).toContain("No one has read this in 120 days.");
  expect(pop?.querySelector("a")?.getAttribute("href")).toBe("/admin/usage");
});
