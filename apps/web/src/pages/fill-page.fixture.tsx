import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { createRoot } from "react-dom/client";
import { treeQuery } from "../api/catalog";
import { ownHomeQuery } from "../api/curation";
import { usageQuery } from "../api/usage";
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
import script from "./fill-page.sample.js?raw";
import emitted from "./blocks/custom/look.fixture.json";
import { pageQuery, shellQuery, type Page, type Shell } from "./data";
import { entitiesQuery, entityQuery } from "./entity";
import { viewsQuery } from "./views";
import "../styles.css";
import { FILL_LAYOUT, STANDARD_LAYOUT } from "./test-layouts";

/*
 * A page whose block fills the window, drawn by the app's own router from
 * answers already in the cache. `?case=` picks the page: `box` is the same
 * block on an ordinary page, `tabs` a family, `needed` one that waits for a
 * filter, `bare` one with nothing to filter, `long` one with a long title and
 * an alert to set, `entity` one for a product, `gone` one whose block the
 * reader may not see, `classed` one with a class of its own, `word` one with a
 * single long word for a title, and `refused` one whose block cannot be drawn. `head` is an ordinary page for a
 * product with tabs and a header. `?views=` gives the reader that many saved
 * views, and `?set=` changes a filter and `?facts=` adds the header. fill-page-browser.test.ts
 * serves it.
 */
const ASKED = new URLSearchParams(location.search);
const CASE = ASKED.get("case") ?? "app";
const ENTITY = CASE === "entity" || CASE === "head";
const PATH = ENTITY ? "products/fjord-coat" : "products/explorer";
const PRODUCT = {
  name: "product",
  dimension: "shop.product",
  value: "fjord-coat",
  choices: { dataset: "shop", label: null },
};

const SHELL: Shell = {
  days: { today: "2026-11-24", through: "2026-11-23" },
  guides: [],
  guide_jobs: [],
  groups: [
    {
      name: "Shop",
      pages: ["Sales overview", "Products", "Customers", "Returns"].map(
        (title) => ({
          path:
            title === "Products" ? PATH : title.toLowerCase().replace(" ", "/"),
          title,
          kind: "dashboard",
          subpages: [],
          badge: null,
          icon: null,
        }),
      ),
    },
  ],
  filters: [
    { name: "period", kind: "period", default: "month_to_date" },
    { name: "compare", kind: "compare", default: "prior_period" },
    { name: "country", kind: "dimension", dimension: "shop.country" },
  ],
  exports: [],
  csv: true,
  ui: { enabled: true, sections: { off: [] }, links: {} },
};
const PAGE: Page = {
  days: { today: "2026-11-24", through: "2026-11-23" },
  path: PATH,
  title:
    CASE === "long"
      ? "Product performance by season"
      : CASE === "word"
        ? "Produktgruppenumsatzentwicklung"
        : "Products",
  family:
    CASE === "tabs" || CASE === "head"
      ? {
          title: "Products",
          tabs: ["Explorer", "Stock", "Returns", "Suppliers"].map((tab) => ({
            path: tab === "Explorer" ? PATH : `products/${tab.toLowerCase()}`,
            tab,
          })),
        }
      : null,
  subtitle:
    "Every product, what it sells and how often it comes back. Open one to see its year.",
  kind: "dashboard",
  layout_definition:
    CASE === "box" || CASE === "head" ? STANDARD_LAYOUT : FILL_LAYOUT,
  ...(CASE === "box" || CASE === "head" ? {} : { layout: "fill" }),
  ...(CASE === "classed" && { class: ["wide-page"] }),
  ...((CASE === "head" || ASKED.has("facts")) && {
    header: {
      dataset: "shop",
      status: "shop.season",
      ...(ASKED.has("image") && { image: "shop.photo" }),
      facts: [
        { dimension: "shop.brand" },
        { dimension: "shop.supplier_email", label: "Supplier" },
        { metric: "net_sales", dataset: "shop", label: "Net sales" },
      ],
    },
    list: { path: "products/overview", title: "All products" },
    metric_descriptors: {
      viewer: "person:viewer",
      items: {
        "shop.net_sales": {
          label: "Total net sales",
          format: "#,##0",
          tags: [],
          values: { date: "shop.day" },
        },
      },
    },
  }),
  ...(CASE === "box" && {
    data_freshness: {
      complete: true,
      transformed_at: null,
      inputs: [
        {
          node_id: "dlt_source:shop.orders",
          label: "Orders",
          loaded_at: "2026-11-24T10:00:00Z",
          source_updated_at: "2026-11-24T09:30:00Z",
          behind: false,
        },
      ],
    },
  }),
  filters: CASE === "bare" ? [] : ["period", "compare", "country"],
  ...(CASE === "needed" && {
    filter_definitions: SHELL.filters.map((filter) =>
      filter.name === "country"
        ? { ...filter, needed: "one", choices: { dataset: "shop" } }
        : filter,
    ),
  }),
  parameter: ENTITY ? PRODUCT : null,
  sections:
    CASE === "gone"
      ? []
      : [
          {
            blocks: [
              {
                custom: {
                  script: "products",
                  datasets: [],
                  height: 820,
                  ...(CASE === "long" && {
                    metrics: [{ metric: "net_sales", dataset: "shop" }],
                  }),
                  ...(CASE !== "refused" && {
                    code: { text: script, sha256: "0".repeat(64) },
                  }),
                },
              },
            ],
          },
        ],
  exports: CASE === "long" ? ["pdf"] : ["present", "pdf"],
  csv: true,
};

const client = new QueryClient({
  defaultOptions: {
    queries: { staleTime: Number.POSITIVE_INFINITY, retry: false },
  },
});
/** The look mb build would write for the palette the test page is served with. */
function kit() {
  const root = document.documentElement;
  const values = (dark: boolean) => {
    root.classList.toggle("dark", dark);
    const style = getComputedStyle(root);
    const tokens = Object.fromEntries(
      Object.keys(emitted.tokens.light)
        .map((name) => [name, style.getPropertyValue(name).trim()] as const)
        .filter(([, value]) => value !== ""),
    );
    root.classList.remove("dark");
    return tokens;
  };
  return { tokens: { light: values(false), dark: values(true) }, fonts: [] };
}

client.setQueryData(shellQuery.queryKey, SHELL);
client.setQueryData(pageQuery(PATH).queryKey, PAGE);
client.setQueryData(brandQuery.queryKey, sampleBrand({ kit: kit() }));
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
  open: 1,
  answered: 1,
  verified: 0,
});
client.setQueryData(resourceQuestionsQuery("page", PATH).queryKey, {
  questions: [],
  next_cursor: null,
});
client.setQueryData(verifiedAnswersQuery("page", PATH).queryKey, {
  answers: [],
});
client.setQueryData(entityQuery(PRODUCT, PRODUCT.value).queryKey, {
  entities: [{ key: PRODUCT.value, name: "Fjord coat, sand" }],
  cut: false,
  masked: false,
  by: [],
});
client.setQueryData(
  entitiesQuery({ ...PRODUCT, name: "country", dimension: "shop.country" })
    .queryKey,
  {
    entities: Array.from({ length: 50 }, (_, at) => ({
      key: `Country ${String(at + 1)}`,
      name: `Country ${String(at + 1)}`,
    })),
    cut: false,
    masked: false,
    by: [],
  },
);
client.setQueryData(viewsQuery(PATH).queryKey, {
  views: ["Last month", "Nordics this quarter", "Returns watch"]
    .slice(0, Number(ASKED.get("views") ?? 0))
    .map((name, at) => ({
      id: String(at),
      name,
      page_path: PATH,
      search_params: { period: at === 0 ? "last_month" : "quarter_to_date" },
      created_at: "2026-11-20T10:00:00Z",
      updated_at: "2026-11-20T10:00:00Z",
    })),
});
client.setQueryData(savedStateQuery("page", PATH).queryKey, {
  pinned: false,
  saved: false,
  folder_id: null,
});
client.setQueryData(usageQuery("page", PATH).queryKey, {
  agents_30d: 2,
  computed_through: "2026-12-14T10:00:00Z",
  doors: { api: 0, mcp: 2, report: 0, sync: 0, web: 31 },
  history_since: "2026-11-01",
  how_counted: "Each person and agent counts once.",
  last_read_day: "2026-12-14",
  of: 12,
  people_30d: 14,
  rank: 2,
  reads_30d: 33,
  teams: [],
  unused_days: null,
  weeks: [4, 9, 11, 9],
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

const router = createRouter({
  routeTree,
  context: { queryClient: client },
  history: createMemoryHistory({
    initialEntries: [
      `/pages/${PATH}${ASKED.has("set") ? "?period=year_to_date" : ""}`,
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
