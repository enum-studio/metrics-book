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
import { presentQuery } from "../present";
import { pivotPartQuery } from "./pivot/data";
import { tableQuery } from "./table/data";
import "../../styles.css";
import { STANDARD_LAYOUT } from "../test-layouts";

/*
 * A page with a table whose metrics show their change and whose rows open a
 * page of their own, and a cohort pivot over months, drawn by the app's own router from answers already in the cache.
 * Only table-header-browser.test.ts serves it.
 */
// A fixed day inside a month, so the change headings name the same last day.
const TODAY = "2026-10-30";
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

// Blocks' inputs as the page answer carries them: JSON values.
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Inputs = { [key: string]: Json };

const SALES = { metric: "sales", dataset: "shop" };
const TABLE: Inputs = {
  rows: "shop.channel",
  columns: [
    { ...SALES, change: "percent" },
    { metric: "orders", dataset: "shop", change: "number" },
    { metric: "average_order_value", dataset: "shop" },
  ],
  totals: true,
  width: "full",
  link: "sales/[channel]",
};
const PIVOT: Inputs = {
  rows: "dates.cohort_month",
  columns: "dates.months_since",
  metrics: [{ metric: "retention", dataset: "shop" }],
  width: "full",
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
    { title: "Channels", blocks: [{ table: TABLE }] },
    { title: "Cohorts", blocks: [{ pivot: PIVOT }] },
  ],
  exports: [],
  csv: true,
};
const CHANNELS = [
  ["Direct", 78401, 0.227, 182],
  ["Paid search", 40475, -0.402, -170],
  ["Email", 34829, 0.277, -102],
  ["Organic search", 30595, 0.096, -48],
  ["Paid social", 19839, -0.057, 29],
];
const MONTHS = ["2026-01-01", "2026-02-01", "2026-03-01", "2026-04-01"];
const FORMATS = {
  sales: "€#,##0.00",
  orders: "#,##0",
  average_order_value: "€#,##0.00",
};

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
  client.setQueryData(
    tableQuery(TABLE, FILTERS, null, undefined, VIEWER).queryKey,
    {
      rows: CHANNELS.map(([name, sales, change, orders]) => ({
        "shop.channel": name,
        sales,
        "change:sales": change,
        orders: Math.round(Number(sales) / 150),
        "change:orders": orders,
        average_order_value: 140 + Number(sales) / 4000,
      })),
      key: "shop.channel",
      types: {},
      data: { columns: [], rows: [] },
      formats: FORMATS,
      short: ["sales"],
      csv: "/api/v1/query-results/result.csv",
      capped: false,
      totals: {
        sales: 281560.03,
        "change:sales": -0.224,
        orders: 2088,
        "change:orders": -687,
        average_order_value: 144.59,
      },
    },
  );
  client.setQueryData(
    pivotPartQuery(PIVOT, 0, "cells", FILTERS, null, VIEWER).queryKey,
    {
      cells: MONTHS.flatMap((month, row) =>
        Array.from({ length: 4 - row }, (_, column) => ({
          r: month,
          c: `Month ${String(column)}`,
          v: 1 - column * 0.18 - row * 0.02,
        })),
      ),
      partial: false,
      capped: false,
      truncated: false,
      short: false,
      limit: 5000,
      date: null,
      format: "0.0%",
      csv: "/api/v1/query-results/pivot.csv",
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
