/**
 * The route table of docs/specs/2026-10-30-phase-8-screens.md (Screens), in
 * TanStack Router's spelling: `$name` is a parameter, a bare `$` the rest of
 * the path. check:ui shoots every one of them and fails when the router and
 * this table differ, so a screen cannot go missing or go unshot quietly.
 */
/** Access pages are served by the api, outside the SPA router. */
const API_ROUTES = ["/sign-in", "/consent", "/device"];

export const SPEC_ROUTES: readonly string[] = [
  "/",
  "/goals",
  "/catalog",
  "/catalog/metrics",
  "/catalog/metrics/$dataset/$metric",
  "/catalog/metrics/$dataset/$metric/values",
  "/catalog/metrics/$dataset/$metric/budget",
  "/catalog/pages",
  "/catalog/datasets",
  "/catalog/datasets/$name",
  "/catalog/reports/$",
  "/catalog/lineage/$node",
  "/catalog/models",
  "/catalog/data-sources",
  "/catalog/data-sources/$source",
  "/catalog/reverse-etl",
  "/catalog/reverse-etl/$sync",
  "/catalog/terms",
  "/catalog/terms/$name",
  "/catalog/policy-tags",
  "/catalog/policy-tags/$name",
  "/search",
  "/inbox",
  "/requests/$id",
  "/sent",
  "/questions",
  "/questions/$id",
  "/saved",
  "/reports/$",
  "/apps/$app/$",
  "/pages/$",
  "/guides",
  "/book",
  "/book/areas/$area",
  "/settings",
  "/settings/connections",
  "/settings/notifications",
  "/settings/alerts",
  "/settings/following",
  "/settings/quality",
  "/settings/secrets",
  "/admin/access",
  "/admin/people",
  "/admin/curation",
  "/admin/service-accounts",
  "/admin/connections",
  "/admin/audit",
  "/admin/ops",
  "/admin/usage",
  "/admin/warehouse-resources",
  "/admin/ai-spending",
  ...API_ROUTES,
];

/**
 * What the stack check:ui runs cannot serve yet, by route: the one request
 * that may fail there, and the one status it may fail with. A failure may
 * excuse an empty state, or an error state if allowErrorState permits it.
 * Every other failed request or error state fails the run.
 */
export const CANNOT_LOAD: Readonly<
  Record<
    string,
    {
      path: string | RegExp;
      status: number;
      reason: string;
      allowErrorState: boolean;
    }
  >
> = {
  "/requests/$id": {
    path: "/api/v1/requests/00000000-0000-4000-8000-000000000000",
    status: 404,
    reason:
      "no assistant asks for anything in the seeded project, so the sample id is one nobody has",
    allowErrorState: true,
  },
  "/questions/$id": {
    path: "/api/v1/questions/00000000-0000-4000-8000-000000000000",
    status: 404,
    reason:
      "the seeded project holds no question, so the sample id is one nobody asked",
    allowErrorState: false,
  },
};

/** The routes where an empty state is right on the seeded example: it holds no row for them to list. */
export const MAY_BE_EMPTY: Readonly<Record<string, string>> = {
  "/catalog/reverse-etl": "the seeded project sends no outbound syncs",
  "/catalog/reverse-etl/$sync":
    "the seeded project has no outbound sync detail",
  "/sent": "the seeded project has sent nothing",
  "/questions": "the seeded project holds no question",
  "/saved": "the dev sign-in has saved nothing",
  "/settings/following": "the dev sign-in follows no metric",
  "/settings/connections": "the dev sign-in's person has connected no client",
  "/admin/service-accounts": "the seed issues no service account key",
  "/admin/connections": "the seed connects no client",
  "/settings/quality":
    "the seed runs no quality job, so the project has no score yet",
  "/admin/usage": "the seed runs no hourly usage rollup, so no read is counted",
  "/admin/ai-spending": "the seeded project does not turn Ask AI on",
};

/**
 * Old addresses that only send on: check:ui expects each to end where it says,
 * and shoots what is there.
 */
export const REDIRECTS: Readonly<Record<string, string>> = {
  "/admin/people": "/admin/access",
};

export function mayBeEmpty(route: string, excusedFailures: number): boolean {
  return route in MAY_BE_EMPTY || (excusedFailures > 0 && route in CANNOT_LOAD);
}

/** Quiet alerts are valid; an empty page or another empty block still fails. */
export function unexpectedEmptySelector(route: string): string {
  return route === "/pages/$"
    ? '[data-empty-state]:not([data-block="alerts"] [data-empty-state])'
    : "[data-empty-state]";
}

/** Whether CANNOT_LOAD lets this answer stand on this route. */
export function excused(route: string, url: string, status: number): boolean {
  const entry = CANNOT_LOAD[route];
  if (entry === undefined || status !== entry.status) return false;
  const { pathname } = new URL(url);
  return typeof entry.path === "string"
    ? pathname === entry.path
    : entry.path.test(pathname);
}

/** A route's screenshot file, before its width and scheme: a bare `$` reads "rest", so /reports/$ is not /reports. */
export function shotName(route: string): string {
  if (route === "/") return "home";
  return route
    .slice(1)
    .replace(/\/\$$/, "/rest")
    .replaceAll("$", "")
    .replaceAll("/", "_");
}

/** Where the router, the table, the lists and the file names disagree: empty when check:ui may shoot. */
export function routeTableProblems(
  declared: readonly string[],
  table: readonly string[] = SPEC_ROUTES,
  listed: readonly string[] = [
    ...Object.keys(CANNOT_LOAD),
    ...Object.keys(MAY_BE_EMPTY),
    ...Object.entries(REDIRECTS).flat(),
  ],
): string[] {
  const shot = new Map<string, string>();
  const problems: string[] = [];
  for (const route of table) {
    const name = shotName(route);
    const other = shot.get(name);
    if (other !== undefined)
      problems.push(`${other} and ${route} share the screenshot name ${name}`);
    shot.set(name, route);
    if (!declared.includes(route))
      problems.push(
        `src/router.tsx lacks ${route}, a route of the spec's table`,
      );
  }
  for (const route of declared)
    if (!table.includes(route))
      problems.push(
        `src/router.tsx declares ${route}, which check:ui would not shoot: add it to SPEC_ROUTES in scripts/spec-routes.ts`,
      );
  for (const route of listed)
    if (!table.includes(route))
      problems.push(
        `scripts/spec-routes.ts lists ${route} as allowed to fail, be empty or send on, but it is no route of SPEC_ROUTES`,
      );
  return problems;
}

/** The started router's own paths, plus the access pages served by the api. */
export function routePaths(router: unknown): string[] {
  if (typeof router !== "object" || router === null)
    throw new Error("src/router.tsx exports no router");
  const paths: unknown = Reflect.get(router, "routesByPath");
  if (typeof paths !== "object" || paths === null)
    throw new Error("The router has no routesByPath");
  return [...Object.keys(paths), ...API_ROUTES];
}
