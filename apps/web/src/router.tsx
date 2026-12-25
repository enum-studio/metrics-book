import { useQuery, type QueryClient } from "@tanstack/react-query";
import {
  createRootRouteWithContext,
  createRoute,
  createRouter,
  lazyRouteComponent,
  Link,
  Outlet,
  redirect,
  useRouterState,
} from "@tanstack/react-router";
import { keepPlaces } from "./shell/left-place";
import { PageLayout, Shell, Sheet, WidePageLayout } from "./shell/shell";
import { goalsSearch } from "./goals/data";
import { budgetSearch } from "./catalog/metric/budget/search";
import {
  clearMorph,
  morphPending,
  reducedMotion,
  startMorph,
} from "./charts/morph";
import {
  accessSearch,
  auditSearch,
  peoplePageSearch,
  peopleSearch,
  usageReportSearch,
} from "./admin/url-state";
import { meQuery } from "./api/account";
import { treeQuery } from "./api/catalog";
import { ErrorState, Loading } from "./shell/states";
import { pageQuery, shellQuery } from "./pages/data";
import { markNavigation } from "./pages/page-timing";
import { brandQuery } from "./shell/brand";
import { pathOn, uiOf } from "./shell/ui";
import { frontScreen, reportsFront } from "./shell/front-screen";
import { SettingsPreviewOutlet } from "./settings/admin-preview";
import {
  alertRulesSearch,
  catalogSearch,
  curationSearch,
  dataSourceSearch,
  sourcesSearch,
  DATASET_TABS,
  datasetSearch,
  type DatasetState,
  type DatasetTab,
  lineageSearch,
  bookAreaSearch,
  listSearch,
  metricSearch,
  homeSearch,
  modelsSearch,
  pagesSearch,
  qualitySearch,
  questionsSearch,
  reportSearch,
  reverseEtlIndexSearch,
  reverseEtlSearch,
  savedPageSearch,
  searchSearch,
  sentSearch,
  secretsSearch,
  usageSearch,
  valuesSearch,
} from "./url-state";

/** The dataset page's tab, read by the page's tabs: absent means overview. */
const datasetTab = (value: unknown) =>
  DATASET_TABS.find((tab) => tab === value);
type DatasetRouteState = DatasetState & { tab?: DatasetTab };

/**
 * Every route of the spec's table (scripts/spec-routes.ts), declared here
 * and nowhere else. Each screen is the default export of a module in its
 * owner's folder (AGENTS.md), loaded when first opened, so one screen's
 * charts or graph never weigh on another.
 */
const rootRoute = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  component: Outlet,
  notFoundComponent: () => (
    <Shell>
      <NotFound />
    </Shell>
  ),
});

function NotFound() {
  return (
    <Sheet>
      <h1 className="page-title">Page not found</h1>
      <p className="page-note">
        Check the address for a typo, or start again from your home.
      </p>
      <Link to="/" className="mb-button mt-4">
        Go home
      </Link>
    </Sheet>
  );
}

/**
 * A screen of a section the project turned off is not found. The api already
 * refuses a direct load; in the app the check runs as the screen draws, so
 * navigation never waits for the shell and the answer follows it when it
 * arrives or changes. It judges the matches the outlet draws, neither the
 * location still loading nor the last one resolved, so an off screen never
 * draws on the way in or out.
 */
function ShellScreen() {
  const ui = uiOf(useQuery(shellQuery).data);
  const pathname = useRouterState({
    select: (state) =>
      state.matches.at(-1)?.pathname ?? state.location.pathname,
  });
  return pathOn(ui, pathname) ? (
    <Shell />
  ) : (
    <Shell>
      <NotFound />
    </Shell>
  );
}

const shellRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: "shell",
  component: ShellScreen,
});

/** The catalog's screens: the left navigation shows the catalog tree beside them. */
const treeRoute = createRoute({
  getParentRoute: () => shellRoute,
  id: "tree",
  loader: ({ context, preload, location }) => {
    // Skip hover, a catalog the project turned off, and leave any failure in
    // the cache for the catalog to show.
    const shell = context.queryClient.getQueryData(shellQuery.queryKey);
    if (
      preload ||
      (shell !== undefined && !pathOn(uiOf(shell), location.pathname))
    )
      return;
    void context.queryClient.query(treeQuery).catch(() => undefined);
  },
  component: PageLayout,
});

/** The home, search, settings and admin: no catalog tree. */
const notreeRoute = createRoute({
  getParentRoute: () => shellRoute,
  id: "notree",
  component: () => (
    <PageLayout>
      <SettingsPreviewOutlet />
    </PageLayout>
  ),
});

/** Pages use the full available width. */
const wideRoute = createRoute({
  getParentRoute: () => shellRoute,
  id: "wide",
  component: WidePageLayout,
});

const treeScreens = [
  createRoute({
    getParentRoute: () => treeRoute,
    path: "catalog",
    validateSearch: catalogSearch,
    component: frontScreen(
      "catalog",
      lazyRouteComponent(() => import("./catalog/home/page")),
    ),
  }),
  createRoute({
    getParentRoute: () => treeRoute,
    path: "catalog/metrics",
    validateSearch: listSearch,
    component: lazyRouteComponent(() => import("./catalog/metrics-list")),
  }),
  createRoute({
    getParentRoute: () => treeRoute,
    path: "catalog/metrics/$dataset/$metric",
    validateSearch: metricSearch,
    component: lazyRouteComponent(() => import("./catalog/metric/page")),
  }),
  createRoute({
    getParentRoute: () => treeRoute,
    path: "catalog/metrics/$dataset/$metric/values",
    validateSearch: valuesSearch,
    component: lazyRouteComponent(() => import("./catalog/values/page")),
  }),
  createRoute({
    getParentRoute: () => treeRoute,
    path: "catalog/metrics/$dataset/$metric/budget",
    validateSearch: budgetSearch,
    component: lazyRouteComponent(() => import("./catalog/metric/budget/page")),
  }),
  createRoute({
    getParentRoute: () => treeRoute,
    path: "catalog/datasets/$name",
    validateSearch: (
      search: Parameters<typeof datasetSearch>[0] & { tab?: unknown },
    ): DatasetRouteState => {
      const tab = datasetTab(search.tab);
      return { ...datasetSearch(search), ...(tab && { tab }) };
    },
    component: lazyRouteComponent(() => import("./catalog/dataset/page")),
  }),
  createRoute({
    getParentRoute: () => treeRoute,
    path: "catalog/pages",
    component: lazyRouteComponent(() => import("./catalog/pages-list")),
  }),
  createRoute({
    getParentRoute: () => treeRoute,
    path: "catalog/datasets",
    component: lazyRouteComponent(() => import("./catalog/datasets-list")),
  }),
  createRoute({
    getParentRoute: () => treeRoute,
    path: "catalog/reports/$",
    validateSearch: reportSearch,
    component: lazyRouteComponent(() => import("./catalog/reports/definition")),
  }),
  createRoute({
    getParentRoute: () => treeRoute,
    path: "catalog/lineage/$node",
    validateSearch: lineageSearch,
    component: lazyRouteComponent(() => import("./catalog/lineage/page")),
  }),
  createRoute({
    getParentRoute: () => treeRoute,
    path: "catalog/models",
    validateSearch: modelsSearch,
    component: lazyRouteComponent(() => import("./catalog/models/list")),
  }),
  createRoute({
    getParentRoute: () => treeRoute,
    path: "catalog/data-sources",
    validateSearch: sourcesSearch,
    component: lazyRouteComponent(
      () => import("./catalog/pipelines/data-sources"),
    ),
  }),
  createRoute({
    getParentRoute: () => treeRoute,
    path: "catalog/data-sources/$source",
    validateSearch: dataSourceSearch,
    component: lazyRouteComponent(
      () => import("./catalog/pipelines/source-detail"),
    ),
  }),
  createRoute({
    getParentRoute: () => treeRoute,
    path: "catalog/reverse-etl",
    validateSearch: reverseEtlIndexSearch,
    component: lazyRouteComponent(
      () => import("./catalog/pipelines/reverse-etl"),
    ),
  }),
  createRoute({
    getParentRoute: () => treeRoute,
    path: "catalog/reverse-etl/$sync",
    validateSearch: reverseEtlSearch,
    component: lazyRouteComponent(
      () => import("./catalog/pipelines/sync-detail"),
    ),
  }),
  createRoute({
    getParentRoute: () => treeRoute,
    path: "catalog/terms",
    validateSearch: listSearch,
    component: lazyRouteComponent(() => import("./catalog/terms/list")),
  }),
  createRoute({
    getParentRoute: () => treeRoute,
    path: "catalog/terms/$name",
    component: lazyRouteComponent(() => import("./catalog/terms/term")),
  }),
  createRoute({
    getParentRoute: () => treeRoute,
    path: "catalog/policy-tags",
    component: lazyRouteComponent(() => import("./catalog/policy-tags/list")),
  }),
  createRoute({
    getParentRoute: () => treeRoute,
    path: "catalog/policy-tags/$name",
    component: lazyRouteComponent(() => import("./catalog/policy-tags/tag")),
  }),
];

/** One report: the frame across the whole page, with no sheet around it. */
const reportRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: "reports/$",
  component: reportsFront(lazyRouteComponent(() => import("./reports/report"))),
});

/** One page of the project, as wide as the window, its filters in the URL. */
const pageRoute = createRoute({
  getParentRoute: () => wideRoute,
  path: "pages/$",
  validateSearch: pagesSearch,
  loader: ({ context: { queryClient }, params, cause, location }) => {
    if (
      cause !== "enter" ||
      queryClient.getDefaultOptions().queries?.enabled === false
    )
      return;
    const shell = queryClient.getQueryData(shellQuery.queryKey);
    if (shell !== undefined && !pathOn(uiOf(shell), location.pathname)) return;
    // Start the reads this screen uses while its component is downloading.
    void queryClient.query(brandQuery).catch(() => undefined);
    void queryClient.query(meQuery).catch(() => undefined);
    void queryClient.query(shellQuery).catch(() => undefined);
    void queryClient
      .query(pageQuery(params._splat ?? ""))
      .catch(() => undefined);
  },
  component: lazyRouteComponent(() => import("./pages/page")),
});

/**
 * An app on its own origin, in a frame. `$` is the path inside the app; the
 * screen reads it, and the query, as the address has them (apps/address.ts).
 */
const appRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: "apps/$app/$",
  component: lazyRouteComponent(() => import("./apps/page")),
});

const goalsRoute = createRoute({
  getParentRoute: () => wideRoute,
  path: "goals",
  validateSearch: goalsSearch,
  component: frontScreen(
    "goals",
    lazyRouteComponent(() => import("./goals/page")),
  ),
});
/**
 * Guides: its overview, then the Metrics Book, its overview and one
 * generated page per area. The guides themselves are pages, at `/pages/$`.
 */
const bookScreens = [
  createRoute({
    getParentRoute: () => wideRoute,
    path: "guides",
    component: lazyRouteComponent(() => import("./guides/overview")),
  }),
  createRoute({
    getParentRoute: () => wideRoute,
    path: "book",
    validateSearch: pagesSearch,
    component: lazyRouteComponent(() => import("./book/overview")),
  }),
  createRoute({
    getParentRoute: () => wideRoute,
    path: "book/areas/$area",
    validateSearch: bookAreaSearch,
    component: lazyRouteComponent(() => import("./book/area")),
  }),
];

const adminRoute = createRoute({
  getParentRoute: () => notreeRoute,
  id: "administration",
  component: Outlet,
});
const adminScreens = [
  createRoute({
    getParentRoute: () => adminRoute,
    path: "admin/curation",
    validateSearch: curationSearch,
    component: lazyRouteComponent(() => import("./admin/curation")),
  }),
  createRoute({
    getParentRoute: () => adminRoute,
    path: "admin/access",
    validateSearch: accessSearch,
    beforeLoad: ({ location }) => {
      if ("q" in location.search) {
        // Replace the current history entry when opening an older shared search.
        // eslint-disable-next-line @typescript-eslint/only-throw-error -- the router's own way to redirect
        throw redirect({
          to: "/admin/access",
          search: accessSearch(location.search),
          hash: location.hash,
          replace: true,
        });
      }
    },
    component: lazyRouteComponent(() => import("./admin/access-page")),
  }),
  createRoute({
    getParentRoute: () => adminRoute,
    // Where Access was before it had tabs; kept for the links people saved.
    path: "admin/people",
    beforeLoad: ({ location }) => {
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- the router's own way to redirect
      throw redirect({
        to: "/admin/access",
        search: peoplePageSearch(location.search),
        replace: true,
      });
    },
  }),
  createRoute({
    getParentRoute: () => adminRoute,
    path: "admin/service-accounts",
    component: lazyRouteComponent(() => import("./admin/service-accounts")),
  }),
  createRoute({
    getParentRoute: () => adminRoute,
    path: "admin/connections",
    validateSearch: peopleSearch,
    component: lazyRouteComponent(() => import("./admin/connections")),
  }),
  createRoute({
    getParentRoute: () => adminRoute,
    path: "admin/audit",
    validateSearch: auditSearch,
    component: lazyRouteComponent(() => import("./admin/audit")),
  }),
  createRoute({
    getParentRoute: () => adminRoute,
    path: "admin/ops",
    validateSearch: usageSearch,
    component: lazyRouteComponent(() => import("./admin/ops/page")),
  }),
  createRoute({
    getParentRoute: () => adminRoute,
    path: "admin/ai-spending",
    component: lazyRouteComponent(() => import("./settings/ai-spending")),
  }),
  createRoute({
    getParentRoute: () => adminRoute,
    path: "admin/usage",
    validateSearch: usageReportSearch,
    component: lazyRouteComponent(() => import("./admin/usage")),
  }),
  createRoute({
    getParentRoute: () => adminRoute,
    path: "admin/warehouse-resources",
    component: lazyRouteComponent(
      () => import("./settings/warehouse-resources"),
    ),
  }),
];

const notreeScreens = [
  /** The person's home, and the app's landing page. */
  createRoute({
    getParentRoute: () => notreeRoute,
    path: "/",
    validateSearch: homeSearch,
    component: frontScreen(
      "home",
      lazyRouteComponent(() => import("./home/page")),
    ),
  }),
  createRoute({
    getParentRoute: () => notreeRoute,
    path: "inbox",
    validateSearch: (search: Record<string, unknown>): { cursor?: string } => ({
      cursor: typeof search.cursor === "string" ? search.cursor : undefined,
    }),
    component: lazyRouteComponent(() => import("./inbox/page")),
  }),
  createRoute({
    getParentRoute: () => notreeRoute,
    path: "requests/$id",
    component: lazyRouteComponent(() => import("./requests/page")),
  }),
  createRoute({
    getParentRoute: () => notreeRoute,
    path: "sent",
    validateSearch: sentSearch,
    component: lazyRouteComponent(() => import("./sent/page")),
  }),
  createRoute({
    getParentRoute: () => notreeRoute,
    path: "questions",
    validateSearch: questionsSearch,
    component: frontScreen(
      "questions",
      lazyRouteComponent(() => import("./questions/page")),
    ),
  }),
  createRoute({
    getParentRoute: () => notreeRoute,
    path: "questions/$id",
    component: lazyRouteComponent(() => import("./questions/question")),
  }),
  createRoute({
    getParentRoute: () => notreeRoute,
    path: "saved",
    validateSearch: savedPageSearch,
    component: lazyRouteComponent(() => import("./saved/page")),
  }),
  createRoute({
    getParentRoute: () => notreeRoute,
    path: "search",
    validateSearch: searchSearch,
    component: lazyRouteComponent(() => import("./search/page")),
  }),
  createRoute({
    getParentRoute: () => notreeRoute,
    path: "settings",
    component: lazyRouteComponent(() => import("./settings")),
  }),
  createRoute({
    getParentRoute: () => notreeRoute,
    path: "settings/following",
    component: lazyRouteComponent(() => import("./settings/following")),
  }),
  createRoute({
    getParentRoute: () => notreeRoute,
    path: "settings/connections",
    component: lazyRouteComponent(() => import("./settings/connections")),
  }),
  createRoute({
    getParentRoute: () => notreeRoute,
    path: "settings/notifications",
    component: lazyRouteComponent(() => import("./settings/notifications")),
  }),
  createRoute({
    getParentRoute: () => notreeRoute,
    path: "settings/quality",
    validateSearch: qualitySearch,
    component: lazyRouteComponent(() => import("./catalog/quality/page")),
  }),
  createRoute({
    getParentRoute: () => notreeRoute,
    path: "settings/secrets",
    validateSearch: secretsSearch,
    component: lazyRouteComponent(() => import("./settings/secrets")),
  }),
  createRoute({
    getParentRoute: () => notreeRoute,
    path: "settings/alerts",
    validateSearch: alertRulesSearch,
    component: lazyRouteComponent(() => import("./settings/alert-rules")),
  }),
  adminRoute.addChildren(adminScreens),
];

export const routeTree = rootRoute.addChildren([
  shellRoute.addChildren([
    notreeRoute.addChildren(notreeScreens),
    wideRoute.addChildren([pageRoute, goalsRoute, ...bookScreens]),
    treeRoute.addChildren(treeScreens),
    reportRoute,
    appRoute,
  ]),
]);

export function createAppRouter(queryClient: QueryClient) {
  queryClient.setQueryDefaults(meQuery.queryKey, meQuery);
  const router = createRouter({
    routeTree,
    context: { queryClient },
    defaultPreload: "intent",
    // A screen's own data waits under TanStack Query; the router does not cache it again.
    defaultPreloadStaleTime: 0,
    defaultPendingComponent: () => <Loading what="the page" />,
    defaultErrorComponent: ({ error }) => <ErrorState error={error} />,
    defaultViewTransition: true,
  });
  router.startViewTransition = (update) => {
    const wanted =
      router.shouldViewTransition ?? router.options.defaultViewTransition;
    router.shouldViewTransition = undefined;
    // A filter or a tab changes only the search: the page stays, so nothing moves.
    const moved =
      router.latestLocation.pathname !==
      router.state.resolvedLocation?.pathname;
    if (
      wanted === false ||
      wanted === undefined ||
      !moved ||
      reducedMotion() ||
      typeof document.startViewTransition !== "function"
    ) {
      clearMorph();
      return update();
    }
    // Leaving a metric page morphs its header back into the tile it came from.
    if (!morphPending()) {
      const header = document.querySelector<HTMLElement>(
        "[data-metric-header]",
      );
      const key = header?.dataset.metricHeader;
      if (header && key !== undefined) startMorph(key, header);
    }
    const transition = document.startViewTransition(update);
    // A transition another navigation skips, or one a hidden tab aborts,
    // rejects ready: the page has still updated, so that is not an error.
    transition.ready.catch(() => undefined);
    void transition.finished.then(clearMorph, clearMorph);
    return transition.updateCallbackDone;
  };
  // Back opens a screen where the reader left it.
  keepPlaces(router);
  // A page load is measured from here once the first page is open (pages/page-timing.ts).
  router.subscribe("onBeforeNavigate", (event) => {
    if (event.fromLocation !== undefined) markNavigation();
  });
  return router;
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof createAppRouter>;
  }
}
