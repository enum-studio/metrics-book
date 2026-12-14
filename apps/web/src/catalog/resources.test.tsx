import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { afterEach, expect, it, vi } from "vitest";
import { act } from "react";
import { treeQuery } from "../api/catalog";
import { close, openAt } from "../pages/test-open";
import { definitionQuery, reportQuery, type Report } from "../reports/data";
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
  link_target: { kind: "report", key: { path } },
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

const metric = (name: string, label: string, summary: string) => ({
  dataset: "shop",
  name,
  label,
  summary,
  tier: "driver",
});
const FOLDERS = {
  bridge: null,
  domains: [
    {
      name: "partners.cost",
      metrics: [metric("cost", "Partner cost", "What partners are paid.")],
    },
    {
      name: "partners.usage.visits",
      metrics: [metric("visits", "Visits", "Check-ins at a venue.")],
    },
    {
      name: "sales",
      metrics: [metric("orders", "Orders", "Orders placed.")],
    },
  ],
  datasets: [],
  terms: [
    {
      id: "term:churn",
      name: "churn",
      kind: "term" as const,
      label: "Churn",
      aliases: ["Attrition"],
      type: null,
      defined_in: null,
      summary: "Leaving.",
      model: null,
      diagrams: [],
    },
    {
      id: "term:lead",
      name: "lead",
      kind: "term" as const,
      label: "Lead",
      aliases: [],
      type: null,
      defined_in: null,
      summary: "A possible member.",
      model: null,
      diagrams: [],
    },
  ],
  truncated: false,
  catalog: { git_sha: "abc1234", synced_at: "2026-10-30T10:00:00Z" },
};
const rowTitles = () =>
  Array.from(
    document.querySelectorAll("main li.link-card a"),
    (link) => link.textContent,
  );

it.each([
  ["", ["Partner cost", "Visits", "Orders"], "3 metrics in 3 folders"],
  ["?area=partners", ["Partner cost", "Visits"], "2 of 3 metrics"],
  ["?area=partners.usage", ["Visits"], "1 of 3 metrics"],
  ["?q=usage%20check-ins", ["Visits"], "1 of 3 metrics"],
  ["?area=partners&q=placed", [], "0 of 3 metrics"],
])(
  "lists metrics by folder, narrowed by the address %s",
  async (query, titles, note) => {
    await openAt(`/catalog/metrics${query}`, (client) => {
      client.setQueryData(treeQuery.queryKey, FOLDERS);
    });
    expect(rowTitles()).toEqual(titles);
    expect(document.querySelector("main .page-note")?.textContent).toBe(note);
    expect(
      document.querySelector('nav[aria-label="Main"] [aria-current="page"]')
        ?.textContent,
    ).toBe("Metrics");
  },
);

it("boxes each folder's metrics under its own title, below its group's heading", async () => {
  await openAt("/catalog/metrics", (client) => {
    client.setQueryData(treeQuery.queryKey, FOLDERS);
  });
  expect(
    Array.from(
      document.querySelectorAll("main h2, main h3"),
      (heading) => `${heading.tagName} ${heading.textContent}`,
    ),
  ).toEqual([
    "H2 Partners1",
    "H3 Cost1",
    "H2 Partners / Usage1",
    "H3 Visits1",
    "H3 Sales1",
  ]);
});

it("offers the areas, and the open area's folders with their counts", async () => {
  await openAt("/catalog/metrics?area=partners.usage&q=visits", (client) => {
    client.setQueryData(treeQuery.queryKey, FOLDERS);
  });
  const choices = (label: string) =>
    Array.from(
      document.querySelectorAll(`nav[aria-label="${label}"] a`),
      (link) => [
        link.textContent,
        link.getAttribute("href"),
        link.getAttribute("aria-current"),
      ],
    );
  expect(choices("Area")).toEqual([
    ["All", "/catalog/metrics?q=visits", null],
    ["Partners2", "/catalog/metrics?area=partners&q=visits", "page"],
    ["Sales1", "/catalog/metrics?area=sales&q=visits", null],
  ]);
  expect(choices("Folders in Partners")).toEqual([
    ["All", "/catalog/metrics?area=partners&q=visits", null],
    ["Cost1", "/catalog/metrics?area=partners.cost&q=visits", null],
    ["Usage1", "/catalog/metrics?area=partners.usage&q=visits", "page"],
  ]);
});

it("narrows terms by another name and keeps what was typed in the address", async () => {
  const { router } = await openAt("/catalog/terms?q=attrition", (client) => {
    client.setQueryData(treeQuery.queryKey, FOLDERS);
  });
  expect(rowTitles()).toEqual(["Churn"]);
  const field = document.querySelector<HTMLInputElement>(
    'main input[type="search"]',
  );
  expect(field?.value).toBe("attrition");
  vi.useFakeTimers();
  try {
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set?.call(field, "possible");
      field?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(() => vi.advanceTimersByTimeAsync(200));
  } finally {
    vi.useRealTimers();
  }
  expect(router.state.location.search).toEqual({ q: "possible" });
  expect(rowTitles()).toEqual(["Lead"]);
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
