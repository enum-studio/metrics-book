import { statementLines } from "@metrics-book/charts/profit-and-loss";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { createRoot } from "react-dom/client";
import { treeQuery } from "../../api/catalog";
import { ownHomeQuery } from "../../api/curation";
import { routeTree } from "../../router";
import { brandQuery } from "../../shell/brand";
import { sampleBrand } from "../../shell/sample-look.fixture";
import { meQuery } from "../../shell/theme";
import { viewingQuery } from "../../shell/viewing";
import { pageQuery, shellQuery, type Page, type Shell } from "../data";
import { lastCompleteDay, pageFilters } from "../filters";
import { trendQuery } from "./data";
import { presentQuery } from "../present";
import { pivotPartQuery } from "./pivot/data";
import { statementQuery } from "./profit-and-loss/data";
import { tableQuery } from "./table/data";
import "../../styles.css";
import { STANDARD_LAYOUT } from "../test-layouts";

/*
 * A page of every block with a large view, in the widths a page gives them,
 * drawn by the app's own router from answers already in the cache. Only
 * large-view-browser.test.ts serves it.
 */
// A day inside a month, so the answers seeded here are those the page asks for.
const TODAY = "2026-11-20";
const DAYS = { today: TODAY, through: lastCompleteDay({ today: TODAY }) };
const VIEWER = "person:viewer";
const SHELL: Shell = {
  days: DAYS,
  guides: [],
  guide_jobs: [],
  groups: [
    {
      name: "Management",
      pages: [
        {
          path: "sales/overview",
          title: "Sales overview",
          kind: "dashboard",
          subpages: [],
          badge: null,
          icon: null,
        },
      ],
    },
  ],
  filters: [
    { name: "period", kind: "period", default: "month_to_date" },
    { name: "compare", kind: "compare", default: "prior_period" },
  ],
  exports: [],
  csv: true,
  ui: { enabled: true, sections: { off: [] }, links: {} },
};
const FILTERS = pageFilters(
  SHELL.filters,
  {},
  { today: TODAY, weekStarts: "monday" },
);
const SALES = { metric: "net_sales", dataset: "shop" };
const ORDERS = { metric: "orders", dataset: "shop" };
const EURO = "€#,##0";

// Blocks' inputs as the page answer carries them: JSON values.
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Inputs = { [key: string]: Json };

const trend = (metric: typeof SALES, width: string): { trend: Inputs } => ({
  trend: { metrics: [metric], grain: "week", annotations: false, width },
});
const COLUMNS: Json[] = [
  { metric: "sales", dataset: "shop", bar: true },
  { dimension: "shop.status" },
  { metric: "orders", dataset: "shop" },
  { metric: "average_order_value", dataset: "shop" },
  { metric: "return_rate", dataset: "shop" },
  { metric: "gross_margin", dataset: "shop" },
  { metric: "new_customers", dataset: "shop" },
];
const FIGURES: Inputs = {
  rows: "shop.name",
  columns: COLUMNS,
  totals: true,
  width: "half",
};
const TEXTS: Inputs = {
  rows: "shop.name",
  columns: [
    { dimension: "shop.about" },
    { metric: "sales", dataset: "shop" },
    { metric: "orders", dataset: "shop" },
    { metric: "return_rate", dataset: "shop" },
  ],
  width: "half",
};
const THIRD: Inputs = { ...FIGURES, width: "third" };
// More rows than a window holds, and more columns than its block.
const WIDE: Inputs = {
  ...FIGURES,
  columns: [
    ...COLUMNS,
    { dimension: "shop.opened" },
    { dimension: "shop.about" },
  ],
  width: "full",
};
const PIVOT: Inputs = {
  rows: "shop.name",
  columns: "dates.month",
  metrics: [SALES],
  width: "half",
};
const STATEMENT: Inputs = {
  lines: [
    { section: "Sales" },
    { metric: SALES, base: true },
    { metric: { metric: "cost_of_goods", dataset: "shop" }, sign: -1 },
    {
      label: "Fulfilment",
      sign: -1,
      lines: [
        { metric: { metric: "shipping", dataset: "shop" } },
        { metric: { metric: "packaging", dataset: "shop" } },
      ],
    },
    { metric: { metric: "gross_profit", dataset: "shop" }, total: true },
  ],
  width: "half",
};
const NAMES: Record<string, string> = {
  net_sales: "Net sales",
  cost_of_goods: "Cost of goods",
  shipping: "Shipping",
  packaging: "Packaging",
  gross_profit: "Gross profit",
};
const PAGE: Page = {
  days: DAYS,
  path: "sales/overview",
  title: "Sales overview",
  family: null,
  subtitle: "How the shops sell.",
  kind: "dashboard",
  layout_definition: STANDARD_LAYOUT,
  filters: ["period", "compare"],
  parameter: null,
  sections: [
    { title: "By week", blocks: [trend(SALES, "half"), trend(ORDERS, "half")] },
    { title: "Shops", blocks: [{ table: FIGURES }, { table: TEXTS }] },
    { title: "Every shop", blocks: [{ table: WIDE }] },
    {
      title: "Months",
      blocks: [{ pivot: PIVOT }, { profit_and_loss: STATEMENT }],
    },
    {
      title: "In a third",
      blocks: [trend(SALES, "third"), { table: THIRD }],
    },
  ],
  exports: ["present"],
  csv: true,
};

const SHOPS = [
  "Amber Lane",
  "Birch & Co",
  "Cedar Yard",
  "Dune Trading House",
  "Elm Street",
  "Fjord Supply",
].map((name, index) => ({
  "shop.name": name,
  "shop.id": String(index),
  "shop.opened": `2024-${String(index + 1).padStart(2, "0")}-15`,
  "shop.status": index % 3 === 0 ? "watch" : "healthy",
  "shop.about":
    "Outerwear and knitwear for cold coasts, long winters and short summers.",
  sales: 184200 - index * 23750,
  orders: 2410 - index * 311,
  average_order_value: 76.4 + index * 1.7,
  return_rate: 0.041 + index * 0.006,
  gross_margin: 0.48 - index * 0.013,
  new_customers: 640 - index * 72,
}));
const FORMATS = {
  sales: EURO,
  orders: "#,##0",
  average_order_value: "€#,##0.00",
  return_rate: "0.0%",
  gross_margin: "0.0%",
  new_customers: "#,##0",
};
const weeks = (from: string, scale: number) =>
  Array.from({ length: 13 }, (_, index) => ({
    date: new Date(Date.parse(from) + index * 7 * 86_400_000)
      .toISOString()
      .slice(0, 10),
    value: Math.round((41 + 9 * Math.sin(index / 2) + index) * scale),
  }));

function seed(client: QueryClient) {
  client.setQueryData(shellQuery.queryKey, SHELL);
  client.setQueryData(pageQuery(PAGE.path).queryKey, PAGE);
  client.setQueryData(presentQuery(PAGE, {}, "light").queryKey, {
    format: "present",
    page: PAGE.path,
  });
  client.setQueryData(brandQuery.queryKey, sampleBrand());
  client.setQueryData(meQuery.queryKey, {
    kind: "person",
    id: "viewer",
    name: "Viewer",
    email: "viewer@example.com",
    may_admin: false,
    access_version: "v1",
    theme: "light",
  });
  client.setQueryData(viewingQuery.queryKey, null);
  client.setQueryData(ownHomeQuery.queryKey, {
    fallback: true,
    sections: [],
    next_cursor: null,
  });
  client.setQueryData(treeQuery.queryKey, {
    bridge: null,
    domains: [],
    datasets: [{ id: "dataset:shop", name: "shop", label: null }],
    terms: [],
    truncated: false,
    catalog: { git_sha: "abc1234", synced_at: "2026-10-30T10:00:00Z" },
  });
  for (const [metric, label, format, scale] of [
    [SALES, "Net sales", EURO, 4300],
    [ORDERS, "Orders", "#,##0", 57],
  ] as const)
    client.setQueryData(
      trendQuery(metric, FILTERS, null, "week", true).queryKey,
      {
        data: {
          current: { points: [], columns: [], rows: [] },
          previous: null,
        },
        label,
        format,
        direction: "higher",
        current: weeks("2026-09-07", scale),
        previous: weeks("2026-06-08", scale * 0.94),
      },
    );
  for (const table of [FIGURES, TEXTS, WIDE, THIRD])
    client.setQueryData(
      tableQuery(table, FILTERS, null, undefined, VIEWER).queryKey,
      {
        rows:
          table === WIDE
            ? Array.from({ length: 48 }, (_, index) => ({
                ...SHOPS[index % SHOPS.length],
                "shop.id": String(index),
              }))
            : SHOPS,
        key: "shop.id",
        types: {},
        data: { columns: [], rows: [] },
        formats: FORMATS,
        csv: "/api/v1/query-results/result.csv",
        capped: false,
        ...(table === TEXTS
          ? {}
          : {
              totals: {
                sales: 748950,
                orders: 9795,
                average_order_value: 80.6,
                return_rate: 0.056,
                gross_margin: 0.447,
                new_customers: 2760,
              },
            }),
      },
    );
  client.setQueryData(
    pivotPartQuery(PIVOT, 0, "cells", FILTERS, null, VIEWER).queryKey,
    {
      cells: SHOPS.flatMap((shop, row) =>
        Array.from({ length: 12 }, (_, month) => ({
          r: shop["shop.name"],
          c: `2026-${String(month + 1).padStart(2, "0")}`,
          v: 9000 + row * 1400 + month * 620,
        })),
      ),
      partial: false,
      capped: false,
      truncated: false,
      short: false,
      limit: 5000,
      date: null,
      format: EURO,
      csv: "/api/v1/query-results/pivot.csv",
    },
  );
  const lines = statementLines(STATEMENT).map((line) => ({
    ...line,
    name: line.label ?? NAMES[line.ref?.metric ?? ""] ?? "",
    format: EURO,
    lowerIsBetter: false,
  }));
  const total = [null, 1_000_000, 600_000, null, 50_000, 30_000, 320_000];
  client.setQueryData(
    statementQuery(STATEMENT, FILTERS, null, undefined, VIEWER, undefined)
      .queryKey,
    {
      lines,
      withheld: [],
      grain: "month",
      steps: [7, 8, 9, 10, 11, 12].map(
        (month) => `2026-${String(month).padStart(2, "0")}-01`,
      ),
      current: total,
      comparison: total.map((value) => value && value * 0.93),
      cells: total.map((value) =>
        Array.from({ length: 6 }, (_, month) =>
          value === null ? null : (value / 21) * (month + 1),
        ),
      ),
    },
  );
}

const client = new QueryClient({
  defaultOptions: {
    queries: { enabled: false, staleTime: Number.POSITIVE_INFINITY },
  },
});
seed(client);
const router = createRouter({
  routeTree,
  context: { queryClient: client },
  history: createMemoryHistory({
    initialEntries: [`/pages/sales/overview${location.search}`],
  }),
});
const root = document.querySelector("#root");
if (root === null) throw new Error("No root");
createRoot(root).render(
  <QueryClientProvider client={client}>
    <RouterProvider router={router} />
  </QueryClientProvider>,
);
