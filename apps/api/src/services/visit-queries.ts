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
import type { createMetricValuesService } from "./metric-values.js";
import type { PageReadCatalog } from "./page-read.js";
import type { createPageService } from "./pages.js";
import type { QueryInput } from "./query.js";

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

/** The rail's queries, or undefined where no badge is declared or no web app served. */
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
  if (!declared || deps.shell.ui?.enabled === false) return undefined;
  return async (principal, requestId, at) => {
    const shell = await deps.pages.getShell(principal, requestId);
    const badges = railBadges(shell);
    if (badges.length === 0) return [];
    const catalog = deps.catalog.forPrincipal(principal);
    const dates = new Map<RailBadge, string | null>();
    await Promise.all(
      badges.map(async (badge) => {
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
      }),
    );
    return railRequests(shell, (badge) => dates.get(badge) ?? null, {
      today: new Date(at ?? Date.now()).toISOString().slice(0, 10),
      weekStarts: deps.weekStarts,
    });
  };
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
 * where no web app is served.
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
  values: Pick<ReturnType<typeof createMetricValuesService>, "read">;
}): HomeReads | undefined {
  if (deps.shell.ui?.enabled === false) return undefined;
  return async (principal, requestId) => {
    const [shell, tree] = await Promise.all([
      deps.pages.getShell(principal, requestId),
      deps.catalog.catalogTree(principal),
    ]);
    return keyNumbers(
      tree.domains.flatMap(({ metrics }) => metrics),
      shell.home?.metrics,
    ).map(
      ({ dataset, name }) =>
        () =>
          deps.values.read(
            principal,
            `${dataset}.${name}`,
            HOME_TILE_VIEW,
            undefined,
            requestId,
          ),
    );
  };
}
