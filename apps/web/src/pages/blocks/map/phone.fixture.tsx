import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { createRoot } from "react-dom/client";
import { treeQuery } from "../../../api/catalog";
import { ownHomeQuery } from "../../../api/curation";
import { routeTree } from "../../../router";
import { brandQuery } from "../../../shell/brand";
import { sampleBrand } from "../../../shell/sample-look.fixture";
import { meQuery } from "../../../shell/theme";
import { viewingQuery } from "../../../shell/viewing";
import { pageQuery, shellQuery, type Page, type Shell } from "../../data";
import { lastCompleteDay, pageFilters } from "../../filters";
import { tileQuery, trendQuery } from "../data";
import { mapQuery } from "./data";
import { streetsQuery } from "./streets";
import "../../../styles.css";
import { FILL_LAYOUT, STANDARD_LAYOUT } from "../../test-layouts";

/*
 * A page with a street map, and the page each place opens,
 * drawn by the app's own router from answers already in the cache. With
 * `?fill` the map is the whole page. Only phone-browser.test.ts serves it.
 */
const FILL = new URLSearchParams(location.search).has("fill");
// A fixed day inside a month, so the running month always has complete days.
const TODAY = "2026-10-30";
const DAYS = { today: TODAY, through: lastCompleteDay({ today: TODAY }) };
const VISITS = { metric: "store_visits", dataset: "shop" };
const SALES = { metric: "net_sales", dataset: "shop" };
const SHELL: Shell = {
  days: DAYS,
  guides: [],
  guide_jobs: [],
  groups: [
    {
      name: "Stores",
      pages: [
        {
          path: "stores/map",
          title: "Store map",
          kind: "dashboard",
          subpages: [],
          badge: null,
          icon: null,
        },
        {
          path: "stores/[store]",
          title: "Store",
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
  exports: ["pdf", "pptx"],
  csv: true,
  ui: { enabled: true, sections: { off: [] }, links: {} },
};
const FILTERS = pageFilters(
  SHELL.filters,
  {},
  { today: TODAY, weekStarts: "monday" },
);
const MAP = {
  points: "stores.store_id",
  latitude: "stores.latitude",
  longitude: "stores.longitude",
  label: "stores.name",
  category: "stores.kind",
  metrics: [VISITS, SALES],
  link: "stores/[store]",
  compare: true,
  views: ["points", "heatmap", "clusters"],
  places: [
    {
      name: "Lisbon",
      bounds: { west: -9.23, south: 38.685, east: -9.07, north: 38.785 },
    },
  ],
};
const PAGE: Page = {
  days: DAYS,
  path: "stores/map",
  title: "Store map",
  family: null,
  subtitle: "Where members go, and how often.",
  kind: "dashboard",
  layout_definition: FILL ? FILL_LAYOUT : STANDARD_LAYOUT,
  ...(FILL && { layout: "fill" as const }),
  filters: ["period", "compare"],
  parameter: null,
  sections: [
    {
      blocks: [
        { map: MAP },
        ...(FILL ? [] : [{ prose: { text: "A note below the map." } }]),
      ],
    },
  ],
  exports: ["pdf", "pptx"],
  csv: true,
};
const weeks = (from: string, scale: number) =>
  Array.from({ length: 13 }, (_, index) => ({
    date: new Date(Date.parse(from) + index * 7 * 86_400_000)
      .toISOString()
      .slice(0, 10),
    value: (41 + 9 * Math.sin(index / 2) + index) * scale,
  }));
const KINDS = ["gym", "hotel", "cafe"];
const POINTS = Array.from({ length: 90 }, (_, index) => ({
  key: `store-${String(index)}`,
  label: index === 0 ? "Harbour" : `Store ${String(index)}`,
  longitude: -9.145 + 0.05 * Math.cos(index * 2.4) * Math.sqrt(index / 90),
  latitude: 38.735 + 0.035 * Math.sin(index * 2.4) * Math.sqrt(index / 90),
  category: KINDS[index % 3] ?? null,
  value: Math.round(5800 / (1 + index / 4)),
}));
const answer = (scale: number) => ({
  points: POINTS.map((point) => ({
    ...point,
    value: Math.round(point.value * scale),
  })),
  missing: 0,
  capped: false,
  label: "Number of store visits",
  format: "#,##0",
  direction: "higher" as const,
  dated: true,
  amount: true,
  csv: "/api/v1/query-results/map.csv",
  data: { columns: [], rows: [] },
});

function seed(client: QueryClient) {
  client.setQueryData(shellQuery.queryKey, SHELL);
  client.setQueryData(pageQuery(PAGE.path).queryKey, PAGE);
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
  client.setQueryData(streetsQuery.queryKey, {
    version: "none",
    areas: [],
    names: [],
    credits: [{ label: "Made-up streets", url: "https://example.com" }],
  });
  // The running month's complete days too: the map waits for them before it
  // shows a change.
  for (const [period, scale] of [
    ["current", 1],
    ["whole", 0.98],
    ["comparison", 0.93],
  ] as const)
    client.setQueryData(
      mapQuery(VISITS, MAP, FILTERS, null, period).queryKey,
      answer(scale),
    );
  const none = { value: null, points: [], columns: [], rows: [] };
  for (const { key, label } of POINTS) {
    const path = `stores/${key}`;
    const parameter = { dimension: "stores.store_id", value: key };
    client.setQueryData(pageQuery(path).queryKey, {
      ...PAGE,
      layout: undefined,
      path,
      title: label,
      parameter: { name: "store", ...parameter },
      sections: [
        {
          title: "At a glance",
          blocks: [{ kpi_tiles: { metrics: [VISITS, SALES, VISITS, SALES] } }],
        },
        {
          title: "By week",
          blocks: [
            { trend: { metrics: [VISITS], grain: "week", annotations: false } },
            { trend: { metrics: [SALES], grain: "week", annotations: false } },
          ],
        },
      ],
    });
    for (const [metric, name, format, scale] of [
      [VISITS, "Number of store visits", "#,##0", 9],
      [SALES, "Net sales", "€#,##0", 430],
    ] as const) {
      client.setQueryData(
        tileQuery(metric, FILTERS, { name: "store", ...parameter }, false)
          .queryKey,
        {
          label: name,
          format,
          direction: "higher",
          tags: [],
          value: 640 * scale,
          comparison: 602 * scale,
          spark: [],
          previousSpark: [],
          data: { current: none, comparison: null, spark: null },
        },
      );
      client.setQueryData(
        trendQuery(
          metric,
          FILTERS,
          { name: "store", ...parameter },
          "week",
          true,
        ).queryKey,
        {
          data: { current: none, previous: null },
          label: name,
          format,
          direction: "higher",
          current: weeks("2026-09-07", scale),
          previous: weeks("2026-06-08", scale * 0.94),
        },
      );
    }
  }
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
  history: createMemoryHistory({ initialEntries: ["/pages/stores/map"] }),
});
const root = document.querySelector("#root");
if (root === null) throw new Error("No root");
createRoot(root).render(
  <QueryClientProvider client={client}>
    <RouterProvider router={router} />
  </QueryClientProvider>,
);
