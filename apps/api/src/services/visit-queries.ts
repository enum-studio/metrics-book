import {
  HOME_TILE_VIEW,
  keyNumbers,
  pageReadRequest,
  railBadges,
  type RailBadge,
  railRequests,
} from "@metrics-book/charts/page-queries";
import type { PageCatalog } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type {
  createMetricValuesService,
  ValuesQueries,
} from "./metric-values.js";
import type { PageReadCatalog } from "./page-read.js";
import type { createPageService } from "./pages.js";
import type { QueryInput } from "./query.js";
import { DEFAULT_UI, served } from "./ui-core.js";
import type { TeamNumbers } from "./team-numbers.js";
import type { NumberRef } from "./hidden-numbers.js";

// What a person's browser asks when they open a page with its default
// filters, for whoever asks ahead of them: the warm-up (answer-warm-up.ts)
// and the compile ahead (compile-pages-ahead.ts). The browser builds the same
// requests from the same functions (@metrics-book/charts/page-queries), so an
// answer or SQL kept ahead is found under the reader's own key.

/** The body of a page's read as its open page sends it, with no filter set. */
export const openPageBody = (): Record<string, unknown> =>
  JSON.parse(
    pageReadRequest({
      // The id is not in the body: any person's body is the same text.
      viewer: "person:",
      interactive: true,
      filters: {},
      parameter: null,
    }),
  ) as Record<string, unknown>;

/** The queries the rail sends beside every page, as one reader sees the rail. */
export type RailQueries = (
  principal: Principal,
  requestId: string,
  /** As of this time, for the next day's reads; now without it. */
  at?: number,
) => Promise<QueryInput[]>;

/** The rail's queries, or undefined where no badge is declared or no pages are served. */
export function createRailQueries(deps: {
  /** The project's shell as declared, whoever reads it. */
  shell: Pick<PageCatalog["shell"], "groups" | "ui">;
  pages: Pick<ReturnType<typeof createPageService>, "getShell">;
  catalog: {
    forPrincipal(principal: Principal): Pick<PageReadCatalog, "getMetric">;
  };
  weekStarts: string;
}): RailQueries | undefined {
  const declared = deps.shell.groups.some(({ pages }) =>
    pages.some((entry) => typeof entry !== "string" && "badge" in entry),
  );
  if (!declared || !served(deps.shell.ui ?? DEFAULT_UI, "pages"))
    return undefined;
  return async (principal, requestId, at) => {
    const shell = await deps.pages.getShell(principal, requestId);
    const badges = railBadges(shell);
    if (badges.length === 0) return [];
    const catalog = deps.catalog.forPrincipal(principal);
    const dates = new Map<RailBadge, string | null>();
    // One at a time: each holds a database connection readers share, and a
    // project may declare any number of badges.
    for (const badge of badges)
      try {
        const metric = await catalog.getMetric(principal, {
          name: `${badge.dataset}.${badge.metric}`,
        });
        dates.set(badge, metric.values?.date ?? null);
      } catch (error) {
        // A metric this reader may not see: their rail asks nothing for it.
        const status = (error as { status?: number }).status;
        if (status === undefined || status >= 500 || status === 429)
          throw error;
      }
    return railRequests(shell, (badge) => dates.get(badge) ?? null, {
      today: new Date(at ?? Date.now()).toISOString().slice(0, 10),
      weekStarts: deps.weekStarts,
    });
  };
}

/**
 * The query service, one query at a time over every caller. A tile of a
 * metric under row rules sends up to eight queries together, more than the
 * anfra slots the warm-up leaves readers allow for (warmPacing), and unlike a
 * page's read it has no gate of its own.
 */
export function oneAtATime(queries: ValuesQueries): ValuesQueries {
  let last: Promise<unknown> = Promise.resolve();
  const turn = <T>(run: () => Promise<T>): Promise<T> => {
    const mine = last.then(run);
    last = mine.catch(() => undefined);
    return mine;
  };
  const queryPageDataset = queries.queryPageDataset;
  return {
    ...queries,
    queryDataset: (principal, input, options) =>
      turn(() => queries.queryDataset(principal, input, options)),
    ...(queryPageDataset && {
      queryPageDataset: (principal, input, options) =>
        turn(() => queryPageDataset(principal, input, options)),
    }),
  };
}

/** A home's list less the numbers hidden from this reader, as long as a home leads with. */
export function homeNumbers(
  list: readonly NumberRef[],
  hidden: readonly NumberRef[],
): NumberRef[] {
  return keyNumbers(
    list.map(({ dataset, metric }) => ({ dataset, name: metric, tier: null })),
    list,
    hidden,
  ).map(({ dataset, name }) => ({ dataset, metric: name }));
}

/** Each of one reader's home tiles as a read to run, top left first. */
export type HomeReads = (
  principal: Principal,
  requestId: string,
) => Promise<(() => Promise<unknown>)[]>;

/**
 * The home's key numbers, read through the metric values service as the
 * home's tiles read them. A tile's second query is written from its first
 * one's answer, the last day with data, so a tile is read, never planned. A
 * person's own pins are theirs, and are left to their first read. Undefined
 * where no home is served.
 */
export function createHomeReads(deps: {
  shell: Pick<PageCatalog["shell"], "ui">;
  pages: Pick<ReturnType<typeof createPageService>, "getShell">;
  catalog: {
    catalogTree(principal: Principal): Promise<{
      domains: readonly {
        metrics: readonly {
          dataset: string;
          name: string;
          tier: string | null;
        }[];
      }[];
    }>;
  };
  queries: ValuesQueries;
  /** The key numbers of the teams a reader's roles hold, beside the project's. */
  teamNumbers?: TeamNumbers["ofRoles"];
  /** The metric values service over the queries it is given: one at a time. */
  values(
    queries: ValuesQueries,
  ): Pick<ReturnType<typeof createMetricValuesService>, "read">;
}): HomeReads | undefined {
  if (!served(deps.shell.ui ?? DEFAULT_UI, "home")) return undefined;
  const values = deps.values(oneAtATime(deps.queries));
  return async (principal, requestId) => {
    const [shell, tree, teams] = await Promise.all([
      deps.pages.getShell(principal, requestId, { home: true }),
      deps.catalog.catalogTree(principal),
      deps.teamNumbers?.(principal, requestId) ?? [],
    ]);
    const visible = tree.domains.flatMap(({ metrics }) => metrics);
    // The project's list and each held team's, curated or from shell.yml: a
    // member's home shows one.
    const targets = new Set(
      [
        keyNumbers(visible, shell.home?.metrics, shell.home_hidden),
        ...teams.map((team) => keyNumbers(visible, team)),
        ...(shell.home_teams ?? [])
          .filter(({ team }) => principal.roles.includes(team))
          .map(({ metrics }) => keyNumbers(visible, metrics)),
      ].flatMap((list) =>
        list.map(({ dataset, name }) => `${dataset}.${name}`),
      ),
    );
    return [...targets].map(
      (target) => () =>
        values.read(
          principal,
          target,
          { compare: HOME_TILE_VIEW.compare },
          undefined,
          requestId,
        ),
    );
  };
}
