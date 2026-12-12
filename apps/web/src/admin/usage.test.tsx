import type { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { ApiError } from "../api/client";
import { usageReportQuery, type UsageReport } from "../api/usage";
import { close, openAt } from "../pages/test-open";
import { meQuery } from "../shell/theme";
import { answerTime } from "./usage";

vi.mock("../charts/stacked-bars", () => ({
  StackedBars: ({ label }: { label: string }) => (
    <div role="img" aria-label={label} data-stacked-bars />
  ),
}));
afterEach(close);

const week = (start: string, web: number) => ({
  week_start: start,
  web,
  mcp: web / 2,
  api: 3,
  report: 1,
  sync: 0,
});
const REPORT: UsageReport = {
  range: "30d",
  history_since: "2026-09-01",
  computed_through: "2026-11-30T10:00:00.000Z",
  numbers: {
    people_reading: 31,
    people_with_access: 46,
    agents_active: 7,
    mcp_reads: 4200,
    searches_missed: 63,
    questions_open: 5,
    median_hours_to_answer: 33.6,
  },
  doors_weekly: [week("2026-11-16", 100), week("2026-11-23", 200)],
  quality_joined: false,
  read_a_lot_documented_little: [
    {
      kind: "metric",
      key: "shop.net_sales",
      label: "Net sales",
      reads: 1900,
      documentation_score: null,
    },
  ],
  not_read_90d: {
    total: 3,
    since: "2026-09-01",
    items: [
      {
        kind: "dataset",
        key: "shop",
        label: "Shop",
        owner_email: "owner@example.test",
        owner_team: null,
      },
      {
        kind: "metric",
        key: "shop.retired",
        label: "Retired",
        owner_email: null,
        owner_team: null,
      },
    ],
  },
  searches_missed: [
    {
      query: "churn",
      count: 23,
      last_day: "2026-11-03",
      doors: ["web"],
      suggestion: {
        kind: "metric",
        id: "metric:shop.retention",
        label: "Retention",
        text: "Add churn under Also called on Retention",
      },
    },
    {
      query: "stock cover",
      count: 1,
      last_day: "2026-11-29",
      doors: ["mcp"],
      suggestion: null,
    },
  ],
  agent_tools: {
    audit_filter: "via=mcp",
    tools: [
      { tool: "query", calls: 2140, refused: 18 },
      { tool: "search", calls: 1410, refused: 0 },
    ],
  },
  teams: [
    {
      team: "finance",
      label: "Finance",
      readers: 8,
      members: 9,
      share: 0.89,
      most_read_metric: "Net sales",
    },
    {
      team: "other",
      label: "Other",
      readers: 4,
      members: 0,
      share: null,
      most_read_metric: null,
    },
  ],
};

const admin = (client: QueryClient) => {
  client.setQueryData(meQuery.queryKey, {
    kind: "person",
    id: "admin",
    name: "Admin",
    email: "admin@example.test",
    may_admin: true,
    access_version: "v1",
    theme: "light",
  });
};
const text = () => document.body.textContent;
const open = (
  range: string,
  seed: (client: QueryClient, key: readonly unknown[]) => void,
) =>
  openAt(`/admin/usage${range}`, (client) => {
    admin(client);
    const wanted = range.includes("range=7d")
      ? "7d"
      : range.includes("range=90d")
        ? "90d"
        : "30d";
    seed(client, usageReportQuery(wanted).queryKey);
  });

it("shows the four numbers and every section the api returns", async () => {
  await open("", (client, key) => client.setQueryData(key, REPORT));
  expect(document.querySelector("h1")?.textContent).toBe("Usage");
  const tiles = document.querySelector("dl.kpi-tiles")?.textContent;
  expect(tiles).toContain("People who read something31of 46 with access");
  expect(tiles).toContain(
    "Agents and service accounts74,200 reads through MCP",
  );
  expect(tiles).toContain("Searches that found nothing632 different words");
  expect(tiles).toContain("Open questions5answered in 1.4 days, median");
  expect(document.querySelector("[data-stacked-bars]")).not.toBeNull();
  expect(document.querySelector("[data-mb-summary]")?.textContent).toMatch(
    /^Agents read .+ in the first week and .+ in the last\.$/u,
  );
  expect(document.querySelector("[data-legend] li")?.textContent).toContain(
    "In the app 200",
  );
  expect(text()).toContain("Read a lot, documented little");
  expect(text()).toContain("1,900 reads, score not measured yet");
  expect(
    document.querySelector('a[href="/catalog/metrics/shop/net_sales"]'),
  ).not.toBeNull();
  expect(text()).toContain("owner owner@example.test");
  expect(text()).toContain("no owner");
  expect(text()).toContain("Add churn under Also called on Retention");
  expect(text()).toContain("23 times · last 3 Nov");
  expect(text()).toContain(
    "No metric measures it yet. A new metric is a pull request",
  );
  expect(text()).toContain("Most read: Net sales");
  expect(text()).toContain("8 of 9");
});

it("links refused agent tools to the audit page filtered to refused MCP calls", async () => {
  await open("", (client, key) => client.setQueryData(key, REPORT));
  const links = [...document.querySelectorAll("a")].filter((link) =>
    link.textContent.includes("refused"),
  );
  expect(links).toHaveLength(1);
  const url = new URL(links[0]?.href ?? "");
  expect(url.pathname).toBe("/admin/audit");
  expect(Object.fromEntries(url.searchParams)).toEqual({
    via: "mcp",
    decision: "deny",
  });
});

it("keeps the range in the URL and marks the one shown", async () => {
  const { router } = await open("?range=7d", (client, key) => {
    client.setQueryData(key, { ...REPORT, range: "7d" });
  });
  const current = () =>
    [...document.querySelectorAll('nav[aria-label="Range"] a')]
      .filter((link) => link.getAttribute("aria-current") === "page")
      .map((link) => link.textContent);
  expect(current()).toEqual(["7 days"]);
  expect(router.state.location.search).toEqual({ range: "7d" });
  const ninety = [...document.querySelectorAll("nav a")].find(
    (link) => link.textContent === "90 days",
  );
  expect(ninety?.getAttribute("href")).toBe("/admin/usage?range=90d");
});

it("falls back to 30 days for a range the api does not know", async () => {
  const { router } = await open("?range=1y", (client, key) => {
    client.setQueryData(key, REPORT);
  });
  expect(router.state.location.search).toEqual({ range: "30d" });
});

it("says how to fill it when nothing was read", async () => {
  await open("", (client, key) => {
    client.setQueryData(key, {
      ...REPORT,
      numbers: { ...REPORT.numbers, people_reading: 0 },
      doors_weekly: [week("2026-11-23", 0)].map((row) => ({
        ...row,
        mcp: 0,
        api: 0,
        report: 0,
      })),
    });
  });
  expect(document.querySelector("[data-empty-state]")?.textContent).toContain(
    "No reads counted yet",
  );
  expect(document.querySelector("dl.kpi-tiles")).toBeNull();
});

it("shows each empty section in words", async () => {
  await open("", (client, key) => {
    client.setQueryData(key, {
      ...REPORT,
      read_a_lot_documented_little: [],
      not_read_90d: { total: 0, items: [] },
      searches_missed: [],
      agent_tools: { audit_filter: "via=mcp", tools: [] },
      teams: [],
    });
  });
  expect(text()).toContain("Nothing has been read yet in this range.");
  expect(text()).toContain("Everything was read in the last 90 days.");
  expect(text()).toContain("Every search found something.");
  expect(text()).toContain("No agent has called a tool in this range.");
  expect(text()).toContain("No team has three readers yet");
});

it("shows loading while the report is on its way", async () => {
  await open("", () => undefined);
  expect(document.querySelector("[data-loading]")?.textContent).toContain(
    "Loading the usage report",
  );
});

it("shows the api's refusal to someone who is not an admin", async () => {
  await open("", (client, key) => {
    client
      .getQueryCache()
      .build(client, { queryKey: key })
      .setState({
        status: "error",
        error: new ApiError(
          403,
          "forbidden",
          "Only an admin can read the usage report.",
          undefined,
          undefined,
          {
            field: null,
            value: null,
            rule: "read_audit",
            suggestion: "Ask an admin.",
          },
        ),
      });
  });
  const refusal = document.querySelector("[data-refusal]");
  expect(refusal?.textContent).toContain(
    "Only an admin can read the usage report.",
  );
  expect(refusal?.textContent).toContain("Ask an admin.");
});

it("shows an error with a retry for any other failure", async () => {
  await open("", (client, key) => {
    client
      .getQueryCache()
      .build(client, { queryKey: key })
      .setState({
        status: "error",
        error: new ApiError(503, "unavailable", "Usage is unavailable."),
      });
  });
  expect(document.querySelector('[role="alert"]')?.textContent).toContain(
    "Usage is unavailable.",
  );
  expect(document.querySelector("[data-refusal]")).toBeNull();
  expect(
    [...document.querySelectorAll("button")].some(
      (button) => button.textContent === "Try again",
    ),
  ).toBe(true);
});

it("reads the median wait as hours under a day and days after", () => {
  expect(answerTime(null)).toBe("no question answered yet");
  expect(answerTime(5)).toBe("answered in 5.0 hours, median");
  expect(answerTime(33.6)).toBe("answered in 1.4 days, median");
  act(() => undefined);
});
