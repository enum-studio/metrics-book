import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { afterEach, expect, it, vi } from "vitest";
import { act } from "react";
import { treeQuery } from "../api/catalog";
import { close, openAt } from "../pages/test-open";
import {
  definitionQuery,
  reportQuery,
  reportsQuery,
  type Report,
} from "../reports/data";
import { datasetQuery, type Dataset } from "./dataset/queries";

afterEach(() => {
  localStorage.clear();
  close();
});

const report = (path: string, label: string): Report => ({
  path,
  label,
  order: null,
  endorsed: false,
  og_image: null,
  description: `${label} description`,
  folder: { path: "products", label: "Products", order: 2 },
  metrics: ["shop.net_sales"],
  datasets: ["shop"],
  audience: ["viewer"],
  owner: "sample@example.test",
  link: "",
  answers: "",
});

it("lists the datasets with their model and metric counts, each linking to its page", async () => {
  await openAt("/catalog/datasets", (client) => {
    client.setQueryData(datasetQuery("shop").queryKey, {
      description:
        "Orders and customers. Each order joins its customer, its lines and the day it was placed.",
      models: [{}, {}, {}],
      metrics: [{}, {}],
    } as unknown as Dataset);
  });
  const row = document.querySelector("main tbody tr");
  expect(row?.textContent).toContain("Shop");
  expect(row?.textContent).toContain("3");
  expect(row?.textContent).toContain("2");
  // The first sentence only; the dataset's page says the rest.
  const covers = row?.querySelector(".line-clamp-2");
  expect(covers?.textContent).toBe("Orders and customers.");
  expect(covers?.getAttribute("title")).toContain("the day it was placed.");
  expect(row?.querySelector("a")?.getAttribute("href")).toBe(
    "/catalog/datasets/shop",
  );
});

it("lists the reports, each linking to its definition page", async () => {
  await openAt("/catalog/reports", (client) => {
    client.setQueryData(reportsQuery.queryKey, [
      report("products/margin.html", "Margin"),
    ]);
  });
  const link = document.querySelector("main [data-report] a");
  expect(link?.textContent).toBe("Margin");
  expect(link?.getAttribute("href")).toBe(
    "/catalog/reports/products/margin.html",
  );
});

it.each(["?tab=reads", "?tab=definition"])(
  "shows a report's file, metrics, open button and numbered source (%s)",
  async (tab) => {
    const path = "products/margin.html";
    await openAt(`/catalog/reports/${path}${tab}`, (client) => {
      client.setQueryData(reportQuery(path).queryKey, report(path, "Margin"));
      client.setQueryData(definitionQuery(path).queryKey, {
        path,
        html: "<h1>Margin</h1>\n<p>Body</p>",
        brand: { locale: DEFAULT_NUMBER_BRAND.locale, currency: "EUR" },
      });
      client.setQueryData(treeQuery.queryKey, {
        bridge: null,
        domains: [
          {
            name: null,
            metrics: [
              {
                dataset: "shop",
                name: "net_sales",
                label: "Net sales",
                tier: null,
              },
            ],
          },
        ],
        datasets: [],
        terms: [],
        truncated: false,
        catalog: { git_sha: "abc1234", synced_at: "2026-10-30T10:00:00Z" },
      });
    });
    const main = document.querySelector("main");
    expect(main?.textContent).not.toMatch(/schedule|sends/iu);
    const open = Array.from(main?.querySelectorAll("a") ?? []).find(
      (link) => link.textContent === "Open full screen",
    );
    expect(open?.getAttribute("href")).toBe("/reports/products/margin.html");
    if (tab === "?tab=reads") {
      expect(
        main?.querySelector('a[href="/catalog/metrics/shop/net_sales"]')
          ?.textContent,
      ).toBe("Net sales");
      return;
    }
    expect(main?.textContent).toContain("semantic/apps/products/margin.html");
    const lines = main?.querySelectorAll(".report-source .source-line");
    expect(Array.from(lines ?? [], (line) => line.textContent)).toEqual([
      "<h1>Margin</h1>",
      "<p>Body</p>",
    ]);
  },
);

it.each([
  ["?tab=fields", { tab: "fields" }],
  ["", {}],
])("reads the dataset tab from %s", async (query, expected) => {
  const { router } = await openAt(`/catalog/datasets/shop${query}`);
  expect(router.state.matches.at(-1)?.search).toEqual(expected);
});

it("groups the sidebar's resources, folds them away and marks the current one", async () => {
  await openAt("/catalog/terms");
  const nav = document.querySelector('nav[aria-label="Main"]');
  const toggle = nav?.querySelector("button");
  expect(toggle?.textContent).toBe("Resources");
  expect(toggle?.getAttribute("aria-expanded")).toBe("true");
  expect(nav?.querySelector('[aria-current="page"]')?.textContent).toBe(
    "Terms",
  );
  act(() => {
    toggle?.click();
  });
  expect(toggle?.getAttribute("aria-expanded")).toBe("false");
  expect(nav?.querySelectorAll("a")).toHaveLength(0);
  expect(localStorage.getItem("mb-page-rail:resources")).toBe("closed");
});

it.each([
  ["/catalog/lineage/dbt_model:orders", "/catalog/models"],
  ["/catalog/lineage/raw_table:raw.orders", "/catalog/data-sources"],
  ["/reports/products/margin", "/catalog/reports"],
])("marks the resource that holds %s", async (path, list) => {
  // The reports host folds the rail to icons, so the link is read by address.
  await openAt(path);
  expect(
    document
      .querySelector('nav[aria-label="Main"] [aria-current="page"]')
      ?.getAttribute("href"),
  ).toBe(list);
});

it("folds the resources for the session when storage fails", async () => {
  const fail = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("storage is full");
  });
  try {
    await openAt("/catalog/terms");
    const toggle = document.querySelector<HTMLButtonElement>(
      'nav[aria-label="Main"] button',
    );
    act(() => {
      toggle?.click();
    });
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    act(() => {
      toggle?.click();
    });
    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
  } finally {
    fail.mockRestore();
  }
});
