import {
  QueryCache,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { createRoot } from "react-dom/client";
import { treeQuery } from "../api/catalog";
import { ownHomeQuery } from "../api/curation";
import { routeTree } from "../router";
import { applyBrand, brandQuery } from "../shell/brand";
import { sampleBrand } from "../shell/sample-look.fixture";
import { meQuery } from "../shell/theme";
import { viewingQuery } from "../shell/viewing";
import { pageQuery, shellQuery, type Page, type Shell } from "./data";
import { lastCompleteDay, pageFilters } from "./filters";
import { noticeQuery, tileQuery, trendQuery } from "./blocks/data";
import "../styles.css";
import { STANDARD_LAYOUT } from "./test-layouts";

/*
 * A page of the app's own blocks side by side, drawn by its own router from
 * answers already in the cache: tiles beside a chart, and a one-line notice
 * beside tiles, tiles with a heading beside a chart, and (with
 * `?case=unfolded`) tiles with their breakdowns open, one of them not split;
 * with `?case=mixed` one tile has no breakdown beside one that has; with
 * `?case=headings` third-width tiles with a 32-character heading and a hint,
 * which wraps in a narrow cell, beside a taller trend and as the tallest block of their row, and with `?case=dashboard`
 * one full-width row of tiles with a heading and a hint. `?layout=separate`
 * or `?layout=joined` sets the tiles' look; the sample shop's otherwise.
 * Only row-height-browser.test.ts serves it.
 */
const QUERY = new URLSearchParams(location.search);
const CASE = QUERY.get("case");
const UNFOLDED = CASE === "unfolded";
// The longest heading a block takes: 32 characters. In a third of a narrow
// screen it wraps to a second line.
const HEADING = "Sales, orders and returns by day";
// A day inside a month: on its first day the page shows the month before, whose
// chart draws whole weeks only and asks for other days than those seeded here.
const TODAY = "2026-11-20";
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
const TILES = [
  SALES,
  { metric: "orders", dataset: "shop" },
  { metric: "return_rate", dataset: "shop" },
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
  sections:
    CASE === "dashboard"
      ? [
          {
            title: "A full-width row of tiles with a heading and a hint",
            blocks: [
              {
                kpi_tiles: {
                  metrics: [TILES[0], TILES[1], TILES[2], TILES[3]],
                  title: HEADING,
                  hint: "How the shops sold.",
                  sparkline: true,
                },
              },
            ],
          },
        ]
      : CASE === "headings"
        ? [
            {
              title: "A heading beside a taller trend",
              blocks: [
                {
                  kpi_tiles: {
                    metrics: [TILES[0]],
                    title: HEADING,
                    hint: "How the shops sold.",
                    width: "third",
                    sparkline: true,
                  },
                },
                ...[0, 1].map(() => ({
                  trend: {
                    metrics: [SALES],
                    grain: "week",
                    annotations: false,
                    width: "third",
                    sparkline: true,
                  },
                })),
              ],
            },
            {
              title: "A heading as the tallest block",
              blocks: [
                {
                  kpi_tiles: {
                    metrics: [TILES[0], TILES[1], TILES[2]],
                    title: HEADING,
                    hint: "How the shops sold.",
                    width: "third",
                    sparkline: true,
                  },
                },
                ...[TILES[1], TILES[2]].map((metric) => ({
                  kpi_tiles: {
                    metrics: [metric],
                    width: "third",
                    sparkline: true,
                  },
                })),
              ],
            },
          ]
        : CASE === "mixed"
          ? [
              {
                title: "A tile with no breakdown beside one that has",
                blocks: [
                  {
                    kpi_tiles: {
                      metrics: [
                        TILES[0],
                        { ...TILES[1], breakdown: { by: "shop.channel" } },
                      ],
                      width: "half",
                      sparkline: true,
                    },
                  },
                  {
                    trend: {
                      metrics: [SALES],
                      grain: "week",
                      annotations: false,
                      width: "half",
                      sparkline: true,
                    },
                  },
                ],
              },
            ]
          : UNFOLDED
            ? [
                {
                  title: "Unfolded tiles beside a chart",
                  blocks: [
                    {
                      kpi_tiles: {
                        metrics: [TILES[0], TILES[1]].map((metric) => ({
                          ...metric,
                          breakdown: { by: "shop.channel" },
                        })),
                        width: "half",
                        sparkline: true,
                      },
                    },
                    {
                      trend: {
                        metrics: [SALES],
                        grain: "week",
                        annotations: false,
                        width: "half",
                        sparkline: true,
                      },
                    },
                  ],
                },
              ]
            : [
                {
                  title: "Tiles beside a chart",
                  blocks: [
                    {
                      kpi_tiles: {
                        metrics: [TILES[0], TILES[1]],
                        width: "half",
                        sparkline: true,
                      },
                    },
                    {
                      trend: {
                        metrics: [SALES],
                        grain: "week",
                        annotations: false,
                        width: "half",
                        sparkline: true,
                      },
                    },
                  ],
                },
                {
                  title: "A notice beside tiles",
                  blocks: [
                    {
                      notice: {
                        metric: TILES[4],
                        text: "{value} orders are late.",
                        width: "half",
                      },
                    },
                    {
                      kpi_tiles: {
                        metrics: [TILES[0], TILES[1], TILES[2], TILES[3]],
                        sparkline: true,
                        width: "half",
                      },
                    },
                  ],
                },
                {
                  title: "Tiles with a heading beside a chart",
                  blocks: [
                    {
                      kpi_tiles: {
                        metrics: [TILES[0], TILES[1]],
                        title: "Sales this period",
                        hint: "How the shops sold.",
                        width: "half",
                        sparkline: true,
                      },
                    },
                    {
                      trend: {
                        metrics: [SALES],
                        grain: "week",
                        annotations: false,
                        width: "half",
                        sparkline: true,
                      },
                    },
                  ],
                },
              ],
  exports: [],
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
  const look = sampleBrand();
  const layout = QUERY.get("layout");
  const brand =
    layout === "separate" || layout === "joined"
      ? {
          ...look,
          components: {
            ...look.components,
            kpi_tiles: {
              ...look.components.kpi_tiles,
              layout:
                layout === "joined" ? ("joined" as const) : ("cards" as const),
            },
          },
        }
      : look;
  applyBrand(brand);
  client.setQueryData(brandQuery.queryKey, brand);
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
    [TILES[0], "Net sales", "€#,##0", 4300],
    [TILES[1], "Orders", "#,##0", 57],
    [TILES[2], "Return rate", "0.0%", 0.001],
    [TILES[3], "Stock risk", STATUS, 1],
    [TILES[4], "Late orders", PART_STATUS, 1],
  ] as const)
    client.setQueryData(tileQuery(metric, FILTERS, null, true).queryKey, {
      label,
      format,
      direction: "higher",
      tags: [],
      value: 55 * scale,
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
  client.setQueryData(noticeQuery(TILES[4], FILTERS, null).queryKey, {
    format: "#,##0",
    value: 7,
    data: { current: { points: [], columns: [], rows: [] } },
  } as never);
  client.setQueryData(trendQuery(SALES, FILTERS, null, "week", true).queryKey, {
    data: { ...data, previous: null },
    label: "Net sales",
    format: "€#,##0",
    direction: "higher",
    current: weeks("2026-09-07", 4300),
    previous: weeks("2026-06-08", 4042),
  } as never);
}

// The breakdowns the query service would answer: the first tile is not split
// by the dimension (a line of words), the second has its parts (a list).
const BREAKDOWNS = new Map([
  [0, { splits: false, cut: false, values: new Map<string, number>() }],
  [
    1,
    {
      splits: true,
      cut: false,
      values: new Map([
        ["Web", 52],
        ["Stores", 31],
        ["App", 17],
      ]),
    },
  ],
]);
class SeededCache extends QueryCache {
  override build: QueryCache["build"] = (queryClient, options, state) => {
    const query = super.build(queryClient, options, state);
    if (
      query.state.data === undefined &&
      options.queryKey[0] === "pages" &&
      options.queryKey[1] === "breakdown"
    )
      query.setData(BREAKDOWNS as never);
    return query;
  };
}

const client = new QueryClient({
  queryCache: new SeededCache(),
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
