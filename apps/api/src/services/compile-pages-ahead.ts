import { randomUUID } from "node:crypto";
import type { Authorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import type pg from "pg";
import type { Logger } from "../log.js";
import {
  aheadOfMidnightAt,
  type AheadReport,
  type AheadRequest,
} from "./compile-ahead.js";
import { DAY_TURN_MS, nextUtcDayOf } from "./compiled-sql.js";
import { readRunsInForce } from "./lineage-flags.js";
import type { PageCatalog } from "../access/page-catalog.js";
import type { CatalogService } from "./catalog.js";
import { daysAhead, type DataDaysReader } from "./clock-days.js";
import { createPageRead } from "./page-read.js";
import { createPageService, type PageDeps } from "./pages.js";
import type { DatasetCatalog } from "./query.js";
import type { RateLimiter } from "./rate-limit.js";
import {
  createRailQueries,
  openPageBody,
  type RailQueries,
} from "./visit-queries.js";

// Compiles every page's default read before anyone reads it, so the first
// reader after a deploy, a catalog sync, a restart or 00:00 UTC finds each
// query's SQL kept and skips the api's own compile (docs/decisions/semantic.md, "Pages
// compiled ahead"). It plans each page as one reserved account with no
// roles, through page and catalog services of its own that decide with
// planningAuthorizer and write to planningAudit, and it compiles only: it
// runs no query, reads and keeps no answer, and keeps each SQL as a run
// keeps it (compile-ahead.ts). Every reader still is decided, audited and
// proves the kept SQL before anfra runs it.

/**
 * The account pages are planned as. Reserved: no project declares a service
 * account by this name (service_accounts.schema.json), and no credential
 * resolves to it.
 */
export const COMPILE_AHEAD_ACCOUNT = "compile_ahead";

/** The pages' planner: no roles, no attributes, so no row rule and no mask set. */
export function compileAheadPrincipal(): Principal {
  return {
    kind: "service_account",
    id: COMPILE_AHEAD_ACCOUNT,
    roles: [],
    attributes: {},
    via: "api",
    client_id: null,
  };
}

/** Whether a principal is exactly the pages' planner. */
export function isCompileAheadPrincipal(principal: Principal): boolean {
  return (
    principal.kind === "service_account" &&
    principal.id === COMPILE_AHEAD_ACCOUNT &&
    principal.via === "api" &&
    principal.client_id === null &&
    principal.roles.length === 0 &&
    Object.keys(principal.attributes).length === 0 &&
    principal.page_export === undefined &&
    principal.alert_test === undefined &&
    principal.impersonation === undefined &&
    principal.connection === undefined
  );
}

/** A planning service was asked about a principal other than the planner. */
export class NotThePlanner extends Error {
  constructor() {
    super("the planning services decide for the pages' planner alone");
    this.name = "NotThePlanner";
  }
}

/**
 * How the planner's own page and catalog services decide: every question
 * the planner asks is allowed, so a page is planned as its widest reader
 * would plan it, and no admin permission is held. Nothing the planner reads
 * leaves the api: it keeps compiled SQL of the definitions alone, which a
 * reader uses only under a key its own decided and audited request makes.
 * Any other principal is refused with a rejected NotThePlanner, so no
 * request can be decided here.
 */
export function planningAuthorizer(): Authorizer {
  // Refused as a rejected promise, as a decision that failed is.
  const only = <T>(principal: Principal, answer: () => T): Promise<T> =>
    isCompileAheadPrincipal(principal)
      ? Promise.resolve(answer())
      : Promise.reject(new NotThePlanner());
  return {
    hasAdminPermission: (principal) => only(principal, () => false),
    authorize: (principal, _action, resources) =>
      only(principal, () => resources.map(() => true)),
  };
}

/**
 * The audit log the planner's services write to. It keeps no row, so
 * planning never shows as a reader in usage; the pass records itself once
 * (recordPass). Any other principal is refused with a rejected NotThePlanner.
 */
export function planningAudit(): AuditLog {
  return {
    record: (event) =>
      isCompileAheadPrincipal(event.principal)
        ? Promise.resolve()
        : Promise.reject(new NotThePlanner()),
  };
}

/** What the pass reads of a page read: its plan's requests, never its run. */
export type PlanningRead = Pick<ReturnType<typeof createPageRead>, "start">;

/**
 * Which queries to plan: what opening a page sends (`visit`), what picking
 * another metric of a trend sends (`closed_trends`), or the first, then the
 * second.
 */
export type Planned = "visit" | "closed_trends" | "all";

/** Plans the queries as of now, or as of the given time. */
export type PlanPages = (
  at?: number,
  which?: Planned,
) => Promise<AheadRequest[]>;

/**
 * Every query a visit with no filter set sends, as a person's browser sends
 * it (visit-queries.ts): the rail's badges, then each page's default read,
 * planned and deferred, in page order. Asked for, the series of every trend
 * metric a page does not open on come last, behind every page's opening. A
 * page planning refuses is left to its first reader. Given a time, each page
 * is planned as of it: a page's periods end on its day, so the next day's
 * reads are new queries.
 */
export function plannedRequests(deps: {
  pageRead: PlanningRead;
  /** The page read as of another time, for the next day's reads. */
  pageReadAt?: (at: number) => PlanningRead;
  /** The rail's badges, where the project declares any. */
  railQueries?: RailQueries;
  pagePaths: () => readonly string[];
  /** Waits while readers wait for anfra, before each page. */
  idle?: () => Promise<void>;
  logger: Logger;
}): PlanPages {
  return async (at, which = "visit") => {
    let pageRead = deps.pageRead;
    if (at !== undefined) {
      if (deps.pageReadAt === undefined)
        throw new Error("planning as of another time needs pageReadAt");
      pageRead = deps.pageReadAt(at);
    }
    const principal = compileAheadPrincipal();
    const requests: AheadRequest[] = [];
    const closed: AheadRequest[] = [];
    let refused = 0;
    if (deps.railQueries !== undefined && which !== "closed_trends") {
      await deps.idle?.();
      try {
        const badges = await deps.railQueries(principal, randomUUID(), at);
        requests.push(
          ...badges.map(({ dataset, aql, input }) => ({ dataset, aql, input })),
        );
      } catch (error) {
        if (plannerRefused(error)) throw error;
        deps.logger.info("the rail's badges not planned ahead");
      }
    }
    for (const path of deps.pagePaths()) {
      await deps.idle?.();
      try {
        const started = await pageRead.start(
          principal,
          path,
          { ...openPageBody(), plan: true },
          randomUUID(),
          {
            interactive: true,
            ...(which !== "visit" && { closedTrends: true }),
          },
        );
        if (which !== "closed_trends") requests.push(...started.requests);
        if (which !== "visit") closed.push(...started.closedTrends);
      } catch (error) {
        if (plannerRefused(error)) throw error;
        refused += 1;
      }
    }
    if (refused > 0)
      deps.logger.info("pages not planned ahead", { pages: refused });
    return [...requests, ...closed];
  };
}

/**
 * Whether a refusal of someone other than the planner is in this error,
 * itself or as a cause: a service may wrap a failed decision, as the page
 * service's 503 does.
 */
function plannerRefused(error: unknown): boolean {
  for (let at = error, depth = 0; depth < 8; depth += 1) {
    if (at instanceof NotThePlanner) return true;
    if (!(at instanceof Error)) return false;
    at = at.cause;
  }
  return false;
}

/** The planner's run-free page read never sends a query. */
function noQuery(): Promise<never> {
  return Promise.reject(new Error("the pages' planner runs no query"));
}

/**
 * The pages' planner as the api builds it: catalog and page services of its
 * own over planningAuthorizer and planningAudit, and a page read whose query
 * service runs nothing. It takes no query service and no audit log, so none
 * can be wired in.
 */
export function createPagePlanner(deps: {
  pool: PageDeps["pool"];
  /** The served datasets. */
  catalog: DatasetCatalog;
  pages: PageCatalog;
  /** The catalog service over the authorizer and audit log it is given. */
  catalogFor(planning: {
    authorizer: Authorizer;
    audit: AuditLog;
  }): Pick<
    CatalogService,
    | "forPrincipal"
    | "catalogTree"
    | "pageMetricDescriptors"
    | "pageDescriptions"
    | "drawnMetrics"
    | "pageDataFreshness"
  >;
  weekStarts: string;
  days: DataDaysReader;
  limiter: RateLimiter;
  idle?: () => Promise<void>;
  logger: Logger;
}): PlanPages {
  const planning = { authorizer: planningAuthorizer(), audit: planningAudit() };
  const catalogService = deps.catalogFor(planning);
  const pageService = (days: DataDaysReader) =>
    createPageService({
      ...planning,
      pool: deps.pool,
      catalog: deps.catalog,
      pages: deps.pages,
      catalogService,
      days,
    });
  const pageRead = (days: DataDaysReader) =>
    createPageRead({
      pages: pageService(days),
      catalog: catalogService,
      queries: {
        weekStarts: deps.weekStarts,
        queryDataset: noQuery,
        queryPageDataset: noQuery,
      },
      datasets: deps.catalog,
      limiter: deps.limiter,
    });
  const railQueries = (days: DataDaysReader) =>
    createRailQueries({
      shell: deps.pages.shell,
      pages: pageService(days),
      catalog: catalogService,
      weekStarts: deps.weekStarts,
    });
  const now = railQueries(deps.days);
  // The coming day's reads are those once its load has passed: until then a
  // page ends on the day it ends on now.
  const ahead = (at: number) =>
    daysAhead(new Date(at).toISOString().slice(0, 10));
  return plannedRequests({
    pageRead: pageRead(deps.days),
    ...(now && {
      railQueries: (principal, requestId, at) =>
        ((at === undefined ? undefined : railQueries(ahead(at))) ?? now)(
          principal,
          requestId,
        ),
    }),
    pageReadAt: (at) => pageRead(ahead(at)),
    pagePaths: () => deps.pages.pages.map((page) => page.path),
    ...(deps.idle && { idle: deps.idle }),
    logger: deps.logger,
  });
}

/** What started a pass; `closed_trends` is the one that follows the boot's. */
export type PassTrigger =
  "boot" | "closed_trends" | "catalog" | "publish" | "midnight";

/** The pass's own audit row: one a pass, with what it compiled. */
export async function recordPass(
  audit: AuditLog,
  pass: {
    trigger: PassTrigger;
    planned: number;
    compiled: number;
    ms: number;
    /** A pass that stopped on an error before it compiled every query. */
    failed?: boolean;
  },
): Promise<void> {
  await audit.record({
    principal: compileAheadPrincipal(),
    requestId: randomUUID(),
    action: "compile_ahead",
    resource: { kind: "compiled_sql", id: `pages:${pass.trigger}` },
    decision: "allow",
    rows: pass.compiled,
    durationMs: Math.round(pass.ms),
    status: pass.failed === true ? "error" : "ok",
    ...(pass.failed === true && { error: "pages_not_compiled_ahead" }),
    reason: `${String(pass.compiled)} of ${String(pass.planned)} page queries compiled ahead`,
  });
}

/**
 * The audit row of one batch of held SQL compiled again after anfra ran it
 * (compiled-sql-store.ts, recheck): how many keys, and how many differed.
 * Never a key, an AQL or an input.
 */
export async function recordRecheck(
  audit: AuditLog,
  batch: { checked: number; changed: number; ms: number },
): Promise<void> {
  await audit.record({
    principal: compileAheadPrincipal(),
    requestId: randomUUID(),
    action: "compile_ahead",
    resource: { kind: "compiled_sql", id: "recheck" },
    decision: "allow",
    rows: batch.checked,
    durationMs: Math.round(batch.ms),
    status: "ok",
    reason: `${String(batch.changed)} of ${String(batch.checked)} held queries compiled to other SQL`,
  });
}

/**
 * What a pass follows: the runs in force, which a publish or rollback
 * changes, and the newest passed catalog sync, which a deploy's new
 * definitions arrive with.
 */
export async function passTrigger(
  pool: pg.Pool,
): Promise<{ runs: string; catalog: string }> {
  const [inForce, sync] = await Promise.all([
    readRunsInForce(pool),
    pool.query<{ git_sha: string; at: Date | null }>(
      `select git_sha, finished_at as at
         from catalog_sync
        where status = 'passed'
        order by finished_at desc nulls last, started_at desc
        limit 1`,
    ),
  ]);
  const [synced] = sync.rows;
  return {
    runs: inForce.stamp,
    catalog: JSON.stringify([
      synced?.git_sha ?? null,
      synced?.at?.toISOString() ?? null,
    ]),
  };
}

/** How often the pass looks for a new catalog sync or publish. */
export const COMPILE_PAGES_POLL_MS = 15_000;

/**
 * After boot: compiles what the boot's pass left, the trends' other metrics,
 * once, since the api waits for that pass before it serves. Then compiles the
 * pages' queries, those included, again whenever the newest
 * passed catalog sync or the runs in force change, and once before each
 * 00:00 UTC as the next day plans them, behind readers, and records each
 * pass. One pass at a time; a change during a pass is taken at the next
 * look.
 */
export function createCompilePagesAhead(deps: {
  /** The pages' reads, as of now or of the given time. */
  planned: (at?: number) => Promise<readonly AheadRequest[]>;
  /** The queries the boot's pass left out, compiled once at the start. */
  closedTrends?: () => Promise<readonly AheadRequest[]>;
  /** Compiles them, and ends early once `stop` says the api shuts down. */
  compile: (
    requests: readonly AheadRequest[],
    stop: () => boolean,
  ) => Promise<AheadReport>;
  /** Compiles the next day's reads (compilePlannedTomorrow). */
  compileTomorrow?: (
    requests: readonly AheadRequest[],
    stop: () => boolean,
  ) => Promise<AheadReport>;
  /** What a pass follows: the runs in force and the newest passed catalog sync. */
  trigger: () => Promise<{ runs: string; catalog: string } | undefined>;
  audit: AuditLog;
  logger: Logger;
  pollMs?: number;
  now?: () => number;
}) {
  const now = deps.now ?? Date.now;
  let last: { runs: string; catalog: string } | undefined;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  let stopped = false;
  // The UTC day whose reads the last midnight pass compiled.
  let tomorrowDone: string | undefined;

  async function pass(trigger: Exclude<PassTrigger, "boot">): Promise<void> {
    const started = now();
    let report: AheadReport | undefined;
    try {
      if (trigger === "midnight") {
        const compileTomorrow = deps.compileTomorrow;
        if (compileTomorrow === undefined)
          throw new Error("a midnight pass needs compileTomorrow");
        // Planned as just past the next midnight: each page's periods end
        // on the next day, as its first reader's will.
        const midnight = Date.parse(`${nextUtcDayOf(started)}T00:00:00.000Z`);
        report = await compileTomorrow(
          await deps.planned(midnight + DAY_TURN_MS),
          () => stopped,
        );
      } else
        report = await deps.compile(
          await (trigger === "closed_trends" && deps.closedTrends !== undefined
            ? deps.closedTrends()
            : deps.planned()),
          () => stopped,
        );
    } finally {
      // Recorded either way: a pass that stopped on an error says so.
      await recordPass(deps.audit, {
        trigger,
        planned: report?.asked ?? 0,
        compiled: report?.kept ?? 0,
        ms: now() - started,
        failed: report === undefined,
      });
    }
    deps.logger.info("pages compiled ahead", { trigger, ...report });
  }

  async function look(): Promise<void> {
    const found = await deps.trigger();
    if (found !== undefined) {
      const before = last;
      last = found;
      if (before === undefined) {
        if (deps.closedTrends !== undefined) await pass("closed_trends");
      } else {
        if (found.catalog !== before.catalog) {
          await pass("catalog");
          // The definitions changed: the next day's SQL is compiled again.
          tomorrowDone = undefined;
        } else if (found.runs !== before.runs) await pass("publish");
      }
    }
    // Inside the window before 00:00 UTC, once a day.
    const at = now();
    if (
      !stopped &&
      deps.compileTomorrow !== undefined &&
      aheadOfMidnightAt(at) === at &&
      tomorrowDone !== nextUtcDayOf(at)
    ) {
      tomorrowDone = nextUtcDayOf(at);
      await pass("midnight");
    }
  }

  return {
    /** Remembers what the boot pass compiled under, then looks every pollMs. */
    start(): void {
      stopped = false;
      const tick = () => {
        running = look()
          .catch((error: unknown) => {
            deps.logger.warn("pages not compiled ahead", {
              error: error instanceof Error ? error.name : "unknown",
            });
          })
          .finally(() => {
            running = undefined;
            if (!stopped)
              timer = setTimeout(
                tick,
                deps.pollMs ?? COMPILE_PAGES_POLL_MS,
              ).unref();
          });
      };
      tick();
    },
    async stop(): Promise<void> {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      await running;
    },
    /** One pass now, for tests. */
    pass,
  };
}
