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
import { breakdownRead } from "./breakdown/data";
import { tileQuery, trendQuery } from "./data";
import { metricRefs } from "./types";
import "../../styles.css";
import { STANDARD_LAYOUT } from "../test-layouts";

/*
 * Tiles that draw their weeks, with a weekly chart under them that the tiles
 * follow. Drawn by the app's own router from answers already in the cache.
 * Only tiles-hover-browser.test.ts serves it.
 */
/**
 * With #long, the first tile is a north star with a value of many digits, and
 * a change is the pill: the figure, the percent and the day it runs to.
 */
const LONG = location.hash === "#long";
// Fixed there, so its period has complete days to compare on any date.
// Days inside a month, so the answers seeded here are those the page asks for.
const TODAY = LONG ? "2026-11-24" : "2026-11-20";
const DAYS = { today: TODAY, through: lastCompleteDay({ today: TODAY }) };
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
// Its number opens a page, beside a tile that is one link.
const ORDERS = {
  metric: "orders",
  dataset: "shop",
  link: {
    page: "sales/orders",
    title: "Orders list",
    filters: { period: [], compare: [] },
  },
};
// Its number opens a page too, and it unfolds into its parts.
const RETURNS = {
  metric: "return_rate",
  dataset: "shop",
  breakdown: { by: "orders.channel", order: ["app", "web"] },
  link: { ...ORDERS.link, title: "Returns list" },
};
const TILES = [
  SALES,
  ORDERS,
  RETURNS,
  { metric: "stock_risk", dataset: "shop" },
  { metric: "late_orders", dataset: "shop" },
] as const;
const STATUS =
  '[>=60][status:worse]"At risk";[>=50][status:warning]"Watch";[status:better]"Healthy"';
// Its value has a status and the value it is compared with has none.
const PART_STATUS = '[>=54][status:warning]"Watch";0.0';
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
    // Each tile in a row of its own, so none hides another's change of height.
    ...TILES.map((metric, index) => ({
      title: `Tile ${String(index + 1)}`,
      blocks: [{ kpi_tiles: { metrics: [metric], sparkline: true } }],
    })),
    {
      title: "By week",
      blocks: [
        { trend: { metrics: [SALES], grain: "week", annotations: false } },
      ],
    },
  ],
  // Png, so each block offers its picture; the picture-width test reads it.
  exports: ["png"],
  csv: true,
};
const weeks = (from: string, scale: number) =>
  Array.from({ length: 13 }, (_, index) => ({
    date: new Date(Date.parse(from) + index * 7 * 86_400_000)
      .toISOString()
      .slice(0, 10),
    value: (41 + 9 * Math.sin(index / 2) + index) * scale,
  }));

function seed(client: QueryClient) {
  client.setQueryData(shellQuery.queryKey, SHELL);
  client.setQueryData(pageQuery(PAGE.path).queryKey, PAGE);
  const brand = sampleBrand();
  client.setQueryData(
    brandQuery.queryKey,
    LONG
      ? {
          ...brand,
          components: {
            ...brand.components,
            kpi_tiles: { ...brand.components.kpi_tiles, change: "pill" },
          },
        }
      : brand,
  );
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
  const data = { current: { points: [], columns: [], rows: [] } };
  for (const [metric, label, format, scale] of [
    [TILES[0], "Net sales", LONG ? "[$DKK] #,##0" : "€#,##0", 4300],
    [TILES[1], "Orders", "#,##0", 57],
    [TILES[2], "Return rate", "0.0%", 0.001],
    [TILES[3], "Stock risk", STATUS, 1],
    [TILES[4], "Late orders", PART_STATUS, 1],
  ] as const) {
    // A tile's number is read by its metric and link, whatever it unfolds into.
    const [ref] = metricRefs([metric]);
    if (ref === undefined) throw new Error("No metric");
    client.setQueryData(tileQuery(ref, FILTERS, null, true).queryKey, {
      label,
      format,
      direction: "higher",
      tags: [],
      ...(LONG && metric === TILES[0] ? { hero: true } : {}),
      value: LONG && metric === TILES[0] ? 12_345_678 : 55 * scale,
      comparison: 52 * scale,
      // The status has a week without a value.
      spark: weeks("2026-09-07", scale).map((week, index) =>
        metric === TILES[3] && index === 7 ? { ...week, value: null } : week,
      ),
      // The weeks before are read once someone points at one: the third
      // and the fourth tile's are still on their way.
      previousSpark:
        metric === TILES[2] || metric === TILES[3]
          ? []
          : weeks("2026-06-08", scale * 0.94),
      data: { ...data, comparison: null, spark: null },
    } as never);
  }
  client.setQueryData(
    breakdownRead(
      { metrics: [RETURNS], sparkline: true },
      { dataset: "shop", by: RETURNS.breakdown.by },
      FILTERS,
      null,
      "person:viewer",
    ).queryKey,
    new Map([
      [
        0,
        {
          values: new Map([
            ["app", 0.04],
            ["web", 0.07],
          ]),
          splits: true,
          cut: false,
        },
      ],
    ]),
  );
  client.setQueryData(trendQuery(SALES, FILTERS, null, "week", true).queryKey, {
    data: { ...data, previous: null },
    label: "Net sales",
    format: "€#,##0",
    direction: "higher",
    current: weeks("2026-09-07", 4300),
    previous: weeks("2026-06-08", 4042),
  } as never);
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
