import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { createRoot } from "react-dom/client";
import { treeQuery } from "../api/catalog";
import { ownHomeQuery } from "../api/curation";
import { shellQuery, type Shell } from "../pages/data";
import { routeTree } from "../router";
import { applyBrand, brandQuery } from "../shell/brand";
import { sampleBrand } from "../shell/sample-look.fixture";
import { meQuery } from "../shell/theme";
import { viewingQuery } from "../shell/viewing";
import "../styles.css";

/*
 * An app's screen drawn by the app's own router, with the frame, the bridge and
 * the reload of the real one. `?origin=` is where the app runs and `?at=` its
 * path. `?inset=normal` stands the page in its sheet, where the sample look has
 * none. app-page-browser.test.ts serves it.
 */
const ASKED = new URLSearchParams(location.search);
const AT = ASKED.get("at") ?? "/orders";

const SHELL: Shell = {
  days: { today: "2026-11-24", through: "2026-11-23" },
  guides: [],
  guide_jobs: [],
  groups: [
    {
      name: "Supply",
      pages: [
        {
          app: "purchasing",
          screen: "orders",
          label: "Purchase orders",
          icon: null,
          path: "/orders",
        },
      ],
    },
  ],
  apps: [
    {
      name: "purchasing",
      label: "Purchasing and suppliers",
      origin: ASKED.get("origin") ?? "",
      version: "v1",
      screens: [
        {
          name: "orders",
          label: "Purchase orders",
          icon: null,
          path: "/orders",
        },
      ],
      permissions: ["see_orders"],
      labels: { see_orders: "See orders" },
      actions: [],
      reads: [],
      metrics: [],
      records: [],
      pages: [],
      opens: {},
    },
  ],
  filters: [],
  exports: [],
  csv: true,
  ui: { enabled: true, sections: { off: [] }, links: {} },
};

const client = new QueryClient({
  defaultOptions: {
    queries: { staleTime: Number.POSITIVE_INFINITY, retry: false },
  },
});
client.setQueryData(shellQuery.queryKey, SHELL);
const brand = sampleBrand();
if (ASKED.get("inset") === "normal") {
  brand.components.page.inset = "normal";
  applyBrand(brand);
}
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
  datasets: [],
  terms: [],
  truncated: false,
  catalog: { git_sha: "abc1234", synced_at: "2026-10-30T10:00:00Z" },
});

const router = createRouter({
  routeTree,
  context: { queryClient: client },
  history: createMemoryHistory({ initialEntries: [`/apps/purchasing${AT}`] }),
});
const root = document.querySelector("#root");
if (root === null) throw new Error("No root");
createRoot(root).render(
  <QueryClientProvider client={client}>
    <RouterProvider router={router} />
  </QueryClientProvider>,
);
