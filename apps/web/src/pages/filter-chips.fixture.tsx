import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { createRoot } from "react-dom/client";
import { treeQuery } from "../api/catalog";
import { usageQuery } from "../api/usage";
import { ownHomeQuery } from "../api/curation";
import {
  resourceCountQuery,
  resourceQuestionsQuery,
  verifiedAnswersQuery,
} from "../questions/data";
import { routeTree } from "../router";
import { savedStateQuery } from "../saved/queries";
import { brandQuery } from "../shell/brand";
import { sampleBrand } from "../shell/sample-look.fixture";
import { meQuery } from "../shell/theme";
import { viewingQuery } from "../shell/viewing";
import { pageQuery, shellQuery, type Page, type Shell } from "./data";
import "../styles.css";
import { sealedTables } from "./sealed-tables.fixture";
import { STANDARD_LAYOUT } from "./test-layouts";
import { viewsQuery } from "./views";

/*
 * A page whose bar holds each kind of filter chip, with a class of a project on
 * every place that takes one and numbers that are late, drawn by the app's own
 * router from answers already in the cache. Each section's first block is one
 * nothing answers, so a sealed notice stands beside a neighbour with the same
 * class. `?styles=` gives the shell's answer a project stylesheet, and
 * `?row=grouped` puts the filters beside the title, in a row of boxes.
 * `?page=tables` holds tables and statements with a value withheld in place of
 * the two sections (sealed-tables.fixture.ts). `?full` fills the bar as a busy
 * page does: three of four dimensions chosen (`&chosen=` says how many), and who
 * read it. `&period=today` leaves it no complete day to compare.
 * filter-chips_browser_security_test.ts and filter-actions-browser.test.ts serve it.
 */
const ASKED = new URLSearchParams(location.search);
const TODAY = ASKED.get("today") ?? "2026-11-24";
const DAYS = {
  today: TODAY,
  through: new Date(Date.parse(TODAY) - 86_400_000).toISOString().slice(0, 10),
};
const FULL = ASKED.has("full");
const PATH = "sales/overview";
const styles = ASKED.get("styles");

const SHELL: Shell = {
  days: DAYS,
  guides: [],
  guide_jobs: [],
  groups: [
    {
      name: "Shop",
      pages: [
        {
          path: PATH,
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
    {
      name: "country",
      kind: "dimension",
      dimension: "shop.country",
    },
    { name: "channel", kind: "dimension", dimension: "shop.channel" },
    { name: "season", kind: "dimension", dimension: "shop.season" },
    ...(FULL
      ? [
          {
            name: "brand",
            kind: "dimension" as const,
            dimension: "shop.brand",
          },
        ]
      : []),
  ],
  exports: [],
  csv: true,
  ui: { enabled: true, sections: { off: [] }, links: {} },
  ...(styles !== null && {
    styles: {
      url: `/brand/project.css?v=${styles}`,
      digest: styles.repeat(4),
    },
  }),
};

const layout = structuredClone(STANDARD_LAYOUT);
for (const width of Object.values(layout.widths)) {
  width.settings.filters.class = ["quiet-filters"];
  if (ASKED.get("row") === "grouped")
    width.top = [
      {
        row: "heading",
        sticky: false,
        scroll: "wrap",
        class: [],
        start: ["title", "filters"],
        middle: [],
        end: ["freshness", "actions"],
      },
    ];
  for (const row of width.top) row.class = [...row.class, "toned"];
}
const TABLES = ASKED.get("page") === "tables" ? sealedTables(SHELL) : undefined;
const PAGE: Page = {
  days: DAYS,
  path: PATH,
  title: "Sales overview",
  family: null,
  subtitle: "What the shop sold.",
  kind: "dashboard",
  class: ["whole"],
  layout_definition: layout,
  filters: SHELL.filters.map(({ name }) => name),
  parameter: null,
  data_freshness: {
    complete: true,
    transformed_at: null,
    inputs: [
      {
        node_id: "dlt_source:shop.orders",
        label: "Orders",
        loaded_at: "2026-11-20T10:00:00Z",
        source_updated_at: "2026-11-20T09:30:00Z",
        behind: true,
      },
    ],
  },
  sections: ["Where we landed", "Why"].map(
    (title): Page["sections"][number] => ({
      title,
      class: ["summary-panel"],
      blocks: [
        // Nothing answers its read, so a sealed notice stands in its place.
        {
          trend: {
            metrics: [{ metric: "net_sales", dataset: "shop" }],
            width: "half",
            class: ["headline"],
          },
        },
        {
          prose: {
            text: "Orders rose in the north. ".repeat(40),
            width: "half",
            class: ["headline"],
          },
        },
      ],
    }),
  ),
  exports: ["present", "pdf"],
  csv: true,
  ...TABLES?.page,
};

const client = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: Number.POSITIVE_INFINITY,
      retry: false,
      enabled: TABLES === undefined,
    },
  },
});
TABLES?.seed(client);
client.setQueryData(shellQuery.queryKey, SHELL);
client.setQueryData(pageQuery(PATH).queryKey, PAGE);
client.setQueryData(brandQuery.queryKey, sampleBrand());
client.setQueryData(meQuery.queryKey, {
  kind: "person",
  id: "viewer",
  name: "Viewer",
  email: "viewer@example.com",
  may_admin: false,
  access_version: "v1",
  theme: ASKED.get("theme") === "dark" ? "dark" : "light",
});
client.setQueryData(viewingQuery.queryKey, null);
client.setQueryData(resourceCountQuery("page", PATH).queryKey, {
  open: 0,
  answered: 0,
  verified: 0,
});
client.setQueryData(resourceQuestionsQuery("page", PATH).queryKey, {
  questions: [],
  next_cursor: null,
});
client.setQueryData(verifiedAnswersQuery("page", PATH).queryKey, {
  answers: [],
});
client.setQueryData(viewsQuery(PATH).queryKey, { views: [] });
client.setQueryData(savedStateQuery("page", PATH).queryKey, {
  pinned: false,
  saved: false,
  folder_id: null,
});
client.setQueryData(ownHomeQuery.queryKey, {
  fallback: true,
  sections: [],
  next_cursor: null,
});
client.setQueryData(treeQuery.queryKey, {
  bridge: null,
  domains: [],
  datasets: [],
  terms: [],
  truncated: false,
  catalog: { git_sha: "abc1234", synced_at: "2026-10-30T10:00:00Z" },
});

if (FULL)
  client.setQueryData(usageQuery("page", PATH).queryKey, {
    people_30d: 3,
    agents_30d: 3,
    reads_30d: 12,
    unused_days: null,
    history_since: "2026-10-01",
    computed_through: null,
    last_read_day: null,
    how_counted: "Each person and agent once.",
    rank: 1,
    of: 4,
    weeks: [],
    doors: { web: 12, mcp: 0, api: 0, report: 0, sync: 0 },
    teams: [],
  });
const chosen = new URLSearchParams(
  Object.entries({
    country: "DK",
    channel: "web",
    ...(FULL && { season: "summer", brand: "north" }),
  }).slice(0, Number(ASKED.get("chosen") ?? 3)),
);
const period = ASKED.get("period");
if (period !== null) chosen.set("period", period);

const router = createRouter({
  routeTree,
  context: { queryClient: client },
  history: createMemoryHistory({
    initialEntries: [
      `/pages/${PATH}${TABLES === undefined ? `?${chosen.toString()}` : ""}`,
    ],
  }),
});
const root = document.querySelector("#root");
if (root === null) throw new Error("No root");
createRoot(root).render(
  <QueryClientProvider client={client}>
    <RouterProvider router={router} />
  </QueryClientProvider>,
);

/** The shell's answer after a deploy that changed the stylesheet, or took it away. */
Object.assign(window, {
  deploy: (next: string | null) => {
    client.setQueryData(shellQuery.queryKey, {
      ...SHELL,
      styles:
        next === null
          ? undefined
          : { url: `/brand/project.css?v=${next}`, digest: next.repeat(4) },
    });
  },
});
