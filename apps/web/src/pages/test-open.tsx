import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, vi } from "vitest";
import { ownHomeQuery } from "../api/curation";
import { routeTree } from "../router";
import { brandQuery, parseBrand } from "../shell/brand";
import { DEFAULT_LOOK } from "../shell/brand-look.fixture";
import { meQuery } from "../shell/theme";
import { viewingQuery } from "../shell/viewing";
import { treeQuery } from "../api/catalog";
import {
  pageQuery,
  shellQuery,
  type Page,
  type Shell,
  type ShellPage,
} from "./data";
import type { FilterSearch } from "./filters";
import {
  pageReadQuery,
  startSnapshot,
  type PartSource,
  type Unapplied,
} from "./page-read";
import type { PageViewer } from "./viewer";
import { SHARED_CLEARED_KEY, SHARED_FILTERS_KEY } from "./shared-filters";
import { STANDARD_LAYOUT } from "./test-layouts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  // The filter values pages share, in this tab and as the last made: each test starts with none.
  localStorage.clear();
  sessionStorage.removeItem(SHARED_FILTERS_KEY);
  sessionStorage.removeItem(SHARED_CLEARED_KEY);
});

export const TODAY = "2026-11-24";
/** The days its answers name: yesterday is the last complete one. */
export const DAYS = { today: TODAY, through: "2026-11-23" };

/**
 * A day whose numbers are all in, so a change is of the number shown and a page
 * reads no complete days beside it. For a test that is not about a running day.
 */
export const OVER = { today: TODAY, through: TODAY };

/** The sample project: pages alone, no app. */
export const SHELL: Omit<Shell, "groups"> & {
  groups: (Omit<Shell["groups"][number], "pages"> & { pages: ShellPage[] })[];
} = {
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
          badge: { metric: "orders", dataset: "shop" },
          icon: null,
        },
        {
          path: "sales/[partner]",
          title: "Partner",
          kind: "dashboard",
          subpages: [],
          badge: null,
          icon: null,
        },
      ],
    },
    {
      name: "Guides",
      pages: [
        {
          path: "guides/how",
          title: "How it works",
          kind: "guide",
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
    { name: "country", kind: "dimension", dimension: "partners.country" },
    { name: "currency", kind: "currency", default: "EUR" },
  ],
  exports: [],
  csv: true,
  ui: { enabled: true, sections: { off: [] }, links: {} },
};

export const PAGE: Page = {
  days: DAYS,
  path: "sales/overview",
  title: "Sales overview",
  family: null,
  subtitle: "How the shop sells.",
  kind: "dashboard",
  layout_definition: STANDARD_LAYOUT,
  filters: ["period", "compare", "country"],
  parameter: null,
  sections: [{ title: "Trend", blocks: [] }, { blocks: [] }],
  exports: [],
  csv: true,
};

let root: Root | undefined;
/** The stored CSV a block's Download menu links to: opens the menu, reads the link and closes it. */
export function csvLink(within: ParentNode = document) {
  const trigger = within.querySelector<HTMLButtonElement>("[data-download]");
  act(() => {
    trigger?.click();
  });
  const href = document.querySelector("a[data-csv]")?.getAttribute("href");
  act(() => {
    trigger?.click();
  });
  return href ?? undefined;
}

/** The CSV a block's Download menu writes in the browser, as text. */
export async function csvWritten(within: ParentNode = document) {
  let file: Blob | undefined;
  const made = vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
    file = blob instanceof Blob ? blob : undefined;
    return "blob:test";
  });
  const freed = vi
    .spyOn(URL, "revokeObjectURL")
    .mockImplementation(() => undefined);
  const saved = vi
    .spyOn(HTMLAnchorElement.prototype, "click")
    .mockImplementation(() => undefined);
  act(() => {
    within.querySelector<HTMLButtonElement>("[data-download]")?.click();
  });
  act(() => {
    document.querySelector<HTMLButtonElement>("button[data-csv]")?.click();
  });
  for (const spy of [made, freed, saved]) spy.mockRestore();
  return file?.text();
}

export function close() {
  act(() => root?.unmount());
  document.body.replaceChildren();
  vi.useRealTimers();
}

/** The real router at one address with the shell, page, brand and person already answered; nothing fetches. */
export async function openAt(
  path: string,
  seed: (client: QueryClient) => void = () => undefined,
) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(`${TODAY}T12:00:00Z`));
  const client = new QueryClient({
    defaultOptions: {
      queries: { enabled: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  client.setQueryData(shellQuery.queryKey, structuredClone(SHELL));
  client.setQueryData(pageQuery(PAGE.path).queryKey, structuredClone(PAGE));
  client.setQueryData(
    brandQuery.queryKey,
    parseBrand({
      name: "Acme",
      paths: {},
      ...DEFAULT_NUMBER_BRAND,
      ...DEFAULT_LOOK,
    }),
  );
  client.setQueryData(meQuery.queryKey, {
    kind: "person",
    id: "viewer",
    name: "Viewer",
    email: "viewer@example.test",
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
  seed(client);
  const router = createRouter({
    routeTree,
    context: { queryClient: client },
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  await act(async () => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    await router.load();
  });
  return { router, client };
}

/**
 * Seeds the open page's read as finished, and returns where a block's parts
 * sit in it, for a test that seeds a block's data under its read key.
 */
export function seedRead(
  client: QueryClient,
  {
    filters = {},
    parameter = null,
    path = PAGE.path,
    viewer = "person:viewer",
    unapplied,
  }: {
    filters?: FilterSearch;
    parameter?: string | null;
    path?: string;
    /** Who reads: the account `openAt` signs in as, unless a test changes it. */
    viewer?: PageViewer | null;
    /** What the page's figures do not follow, as the read's done line says it. */
    unapplied?: readonly Unapplied[];
  } = {},
) {
  const key = pageReadQuery(path, filters, parameter, viewer).queryKey;
  const snapshot = {
    ...startSnapshot(),
    phase: "done" as const,
    queries: 0,
    ...(unapplied && { unapplied }),
  };
  client.setQueryData(key, snapshot);
  return (block: string, name: string): PartSource => ({
    read: { key, generation: snapshot.generation },
    block,
    name,
  });
}
