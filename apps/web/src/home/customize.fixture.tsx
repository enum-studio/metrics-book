import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { createRoot } from "react-dom/client";
import { treeQuery } from "../api/catalog";
import { ownHomeQuery } from "../api/curation";
import { followsQuery } from "../catalog/metric/ownership";
import {
  metricQuery,
  resolveView,
  type Metric,
  valuesQuery,
} from "../catalog/values/queries";
import { inboxCountQuery } from "../inbox/data";
import { shellQuery, type Shell } from "../pages/data";
import { personalCountQuery } from "../questions/data";
import { routeTree } from "../router";
import { pinsQuery } from "../saved/queries";
import { brandQuery } from "../shell/brand";
import { sampleBrand } from "../shell/sample-look.fixture";
import { meQuery } from "../shell/theme";
import { viewingQuery } from "../shell/viewing";
import { metricOwnershipQuery, questionsForMeQuery } from "./data";
import "../styles.css";

/*
 * A person's home with the project's key numbers, drawn by the app's own
 * router from answers already in the cache. Only customize-browser.test.ts
 * serves it.
 */
const METRICS = [
  ["sales", "net_sales", "Net sales", "€#,##0", 1_284_000],
  ["sales", "orders", "Orders", "#,##0", 18_420],
  [
    "sales",
    "average_order_value",
    "Average order value per returning customer excluding value added tax",
    "€#,##0.00",
    69.7,
  ],
  ["sales", "gross_margin", "Gross margin", "0.0%", 0.463],
  ["marketing", "new_customers", "New customers", "#,##0", 6_240],
  ["marketing", "marketing_spend", "Marketing spend", "€#,##0", 148_000],
  ["operations", "return_rate", "Return rate", "0.0%", 0.087],
  ["operations", "delivery_time", "Delivery time in days", "0.0", 2.4],
  ["operations", "stock_value", "Stock value", "€#,##0", 932_000],
  ["finance", "contribution_profit", "Contribution profit", "€#,##0", 402_000],
  ["finance", "cash_balance", "Cash balance", "€#,##0", 760_000],
  ["support", "open_tickets", "Open support tickets", "#,##0", 212],
  [
    "support",
    "answered_share",
    "Share of cancelled subscriptions with at least one answer in the latest quarter",
    "0.0%",
    0.41,
  ],
] as const;
const VALUES: NonNullable<Metric["values"]> = {
  matures_after_days: 0,
  date: "dates.calendar_date",
  periods: ["12m"],
  period: "12m",
  grain: "auto",
  compare: "last_year",
  breakdowns: {},
  breakdown: "none",
};
const SHELL: Shell = {
  days: { today: "2026-12-02", through: "2026-12-01" },
  guides: [],
  guide_jobs: [],
  groups: [],
  filters: [],
  exports: [],
  csv: true,
  ui: { enabled: true, sections: { off: [] }, links: {} },
  home: {
    metrics: METRICS.slice(0, 8).map(([, metric]) => ({
      dataset: "shop",
      metric,
    })),
  },
};

function seed(client: QueryClient) {
  client.setQueryData(shellQuery.queryKey, SHELL);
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
  client.setQueryData(pinsQuery.queryKey, { items: [], revision: "r0" });
  client.setQueryData(metricOwnershipQuery.queryKey, []);
  client.setQueryData(followsQuery.queryKey, { metrics: [] });
  client.setQueryData(questionsForMeQuery.queryKey, {
    questions: [],
    next_cursor: null,
  });
  client.setQueryData(personalCountQuery.queryKey, {
    for_me_open: 0,
    asked_by_me_open: 0,
  });
  client.setQueryData(inboxCountQuery().queryKey, { unread_count: 0 });
  client.setQueryData(ownHomeQuery.queryKey, {
    fallback: true,
    sections: [],
    next_cursor: null,
    recent: { items: [] },
    health: { count: 0, items: [] },
  });
  client.setQueryData(treeQuery.queryKey, {
    bridge: null,
    domains: [...new Set(METRICS.map(([area]) => area))].map((area) => ({
      name: area,
      metrics: METRICS.filter((each) => each[0] === area).map(
        ([, name, label]) => ({
          name,
          label,
          dataset: "shop",
          tier: null,
          summary: null,
        }),
      ),
    })),
    datasets: [],
    terms: [],
    truncated: false,
    catalog: { git_sha: "abc1234", synced_at: "2026-11-30T10:00:00Z" },
  });
  METRICS.forEach(([, name, label, format, value], place) => {
    const target = `shop.${name}`;
    client.setQueryData(metricQuery(target).queryKey, {
      name,
      label,
      dataset: "shop",
      tags: [],
      from_template: false,
      format,
      values: VALUES,
    });
    client.setQueryData(valuesQuery(target, resolveView(VALUES, {})).queryKey, {
      metric: target,
      through: "2026-11-30",
      period: "12m",
      from: "2025-12-01",
      to: "2026-11-30",
      grain: "month",
      compare: "last_year",
      headline: {
        value: String(value),
        comparison: String(value * 0.93),
        change: 0.075,
        verdict: "better",
      },
      series: [
        {
          name: "current",
          points: Array.from({ length: 12 }, (_, month) => ({
            start: new Date(Date.UTC(2025, 11 + month, 1))
              .toISOString()
              .slice(0, 10),
            value: String(value * (1 + Math.sin(month + place) / 9)),
            partial: false,
          })),
        },
      ],
      breakdown: null,
      aql: "explore {}",
      aql_exact: true,
      csv_url: "/csv",
    });
  });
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
  history: createMemoryHistory({ initialEntries: ["/"] }),
});
const root = document.querySelector("#root");
if (root === null) throw new Error("No root");
createRoot(root).render(
  <QueryClientProvider client={client}>
    <RouterProvider router={router} />
  </QueryClientProvider>,
);
