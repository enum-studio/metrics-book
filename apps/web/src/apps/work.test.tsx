import type { QueryClient } from "@tanstack/react-query";
import { afterEach, expect, it } from "vitest";
import { ApiError } from "../api/client";
import { shellQuery, type Shell } from "../pages/data";
import { close, openAt, SHELL } from "../pages/test-open";
import { meQuery } from "../shell/theme";
import { viewingQuery } from "../shell/viewing";
import type { ShellApp } from "./contract";
import { type OwnWork, WORK_EVERY_MS, workCounts, workQuery } from "./work";

afterEach(close);

const APP: ShellApp = {
  name: "purchasing",
  label: "Purchasing",
  origin: "https://purchasing.example.com",
  version: "v1",
  screens: [
    { name: "orders", label: "Purchase orders", icon: null, path: "/orders" },
    { name: "suppliers", label: "Suppliers", icon: null, path: "/suppliers" },
  ],
  permissions: ["see_orders"],
  labels: {},
  actions: [],
  reads: [],
  metrics: [],
  records: [],
  pages: [],
  opens: {},
};
const entry = (screen: string | null, label: string, path: string) => ({
  app: APP.name,
  screen,
  label,
  icon: null,
  path,
});
const SHELL_WITH_APP: Shell = {
  ...SHELL,
  groups: [
    ...SHELL.groups,
    {
      name: "Supply",
      pages: [
        entry(null, "Purchasing", "/"),
        entry("orders", "Purchase orders", "/orders"),
        entry("suppliers", "Suppliers", "/suppliers"),
      ],
    },
  ],
  apps: [APP],
};
const COUNTS: OwnWork["counts"] = [
  { app: "purchasing", screen: "orders", count: 3 },
  { app: "purchasing", screen: "receipts", count: 2 },
  { app: "purchasing_eu", screen: "orders", count: 9 },
];

const openRail = (seed: (client: QueryClient) => void) =>
  openAt("/pages/sales/overview", (client) => {
    client.setQueryData(shellQuery.queryKey, structuredClone(SHELL_WITH_APP));
    seed(client);
  });
const link = (path: string) =>
  document.querySelector(
    `aside[aria-label=Navigation] a[href='/apps/purchasing${path}']`,
  );

it("adds an app's screens up for its own entry and counts one screen for a screen's", () => {
  const counts = workCounts(
    ["app:purchasing", "app:purchasing/orders", "app:purchasing/suppliers"],
    COUNTS,
  );
  expect(counts).toEqual({
    "app:purchasing": {
      value: 5,
      short: "5",
      full: "5",
      says: "waiting for you",
    },
    "app:purchasing/orders": {
      value: 3,
      short: "3",
      full: "3",
      says: "waiting for you",
    },
  });
});

it("shortens a count past 99 and keeps the whole one", () => {
  expect(
    workCounts(["app:a"], [{ app: "a", screen: "s", count: 340 }])["app:a"],
  ).toMatchObject({ value: 340, short: "99+", full: "340" });
});

it("draws each entry's count beside it, with its words", async () => {
  await openRail((client) => {
    client.setQueryData(workQuery.queryKey, { items: [], counts: COUNTS });
  });
  expect(link("")?.querySelector("[data-badge]")?.textContent).toBe("5");
  expect(link("/orders")?.querySelector("[data-badge]")?.textContent).toBe("3");
  expect(link("/orders")?.textContent).toContain("waiting for you");
  expect(link("/suppliers")).not.toBeNull();
  expect(link("/suppliers")?.querySelector("[data-badge]")).toBeNull();
});

it("marks the entries when the counts can't be read, also over an old number", async () => {
  await openRail((client) => {
    client.setQueryData(workQuery.queryKey, { items: [], counts: COUNTS });
    client
      .getQueryCache()
      .find({ queryKey: workQuery.queryKey })
      ?.setState({
        status: "error",
        error: new ApiError(503, "unavailable", "Try again"),
      });
  });
  const orders = link("/orders");
  expect(orders?.querySelector("[data-badge]")).toBeNull();
  expect(
    orders?.querySelector("[data-badge-unavailable]")?.textContent,
  ).toContain("Number not available");
});

it.each([
  [
    "an administrator viewing as someone",
    (client: QueryClient) =>
      client.setQueryData(viewingQuery.queryKey, {
        actor: { id: "admin", name: "Admin", email: "admin@example.com" },
        target: { id: "viewer", name: "Viewer", email: "viewer@example.com" },
        remaining_seconds: 600,
      } as never),
  ],
  [
    "a visitor without an account",
    (client: QueryClient) =>
      client.setQueryData(meQuery.queryKey, {
        kind: "anonymous",
        theme: "light",
      } as never),
  ],
])("counts nothing for %s", async (_, as) => {
  await openRail((client) => {
    client.setQueryData(workQuery.queryKey, { items: [], counts: COUNTS });
    as(client);
  });
  expect(document.body.textContent).not.toContain("waiting for you");
});

it("is asked again by itself", () => {
  expect(workQuery.refetchInterval).toBe(WORK_EVERY_MS);
});
