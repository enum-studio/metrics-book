import type { Ui } from "./ui.js";
import { timeEngine, timeMethods } from "../http/timing.js";
import { setTimeout as delay } from "node:timers/promises";
import type { Authorizer } from "../access/authorize.js";
import type { AuditLog } from "../audit/audit-log.js";
import { apiKeyRuntime } from "../auth/api-keys.js";
import type { Logger } from "../log.js";
import { loadOpsBudgets } from "../ops/load-budgets.js";
import type { MonitoringClient } from "../ops/monitoring-client.js";
import {
  createEngineHealthProbe,
  createSemanticEngine,
} from "../semantic/engine.js";
import type { AheadAdmission } from "./compile-ahead.js";
import { deadlinedPool } from "./deadlined-pool.js";
import { createOpsAction } from "./ops-action.js";
import { createOpsBudgets } from "./ops-budgets.js";
import { createOpsHealth } from "./ops-health.js";
import { createOpsJobs } from "./ops-jobs.js";
import { createOpsQueries } from "./ops-queries.js";
import { createOpsWork } from "./ops-work.js";
import { warmPlanParser } from "../semantic/plan-syntax.js";
import { compiledSqlCache } from "./compiled-sql.js";
import { sharedCompiledSql } from "./compiled-sql-store.js";
import { createQueryEvidence } from "./query-evidence.js";
import { createQueryService, type DatasetCatalog } from "./query.js";
import type { QueryResultStore } from "./query-results-store.js";
import type { RateLimiter } from "./rate-limit.js";

export function createOpsRuntime(deps: {
  databaseUrl: string;
  anfraUrl: URL;
  weekStarts: string;
  projectRoot: string;
  gitSha: string;
  monitoring: MonitoringClient;
  externalCheckUrl: string | null;
  logger: Logger;
  authorizer: Authorizer;
  audit: AuditLog;
  limiter: RateLimiter;
  catalog: DatasetCatalog;
  admitWarehouseQuery?: () => Promise<void>;
  /** Readers' anfra admission, which compiles ahead wait behind. */
  admission?: AheadAdmission;
  healthIntervalMs?: number;
  healthProbe?: () => Promise<{ ok: boolean; instance?: string }>;
  now?: () => number;
}) {
  const credentialPool = deadlinedPool(deps.databaseUrl);
  const readPool = deadlinedPool(deps.databaseUrl);
  const jobPool = deadlinedPool(deps.databaseUrl);
  const jobReadPool = deadlinedPool(deps.databaseUrl);
  const evidencePool = deadlinedPool(deps.databaseUrl);
  // Its own pool: a request's compiled SQL lookup never waits behind evidence.
  const compilePool = deadlinedPool(deps.databaseUrl);
  const pools = [
    credentialPool,
    readPool,
    jobPool,
    jobReadPool,
    evidencePool,
    compilePool,
  ];
  // The query service's, the credential check's and the compiled SQL
  // lookup's statements are the request's db time (http/timing.ts).
  for (const pool of [credentialPool, evidencePool, compilePool])
    timeMethods(pool, "db", ["query", "connect"]);
  for (const pool of pools) {
    if (pool !== credentialPool) pool.options.max = 2;
    pool.on("error", () => {
      deps.logger.error("operational connection failed");
    });
  }
  const act = createOpsAction(deps);
  const common = { ...deps, act, pool: readPool };
  const budgets = createOpsBudgets({
    ...common,
    budgets: loadOpsBudgets(deps.projectRoot),
  });
  // Each anfra call is a span of its request (http/timing.ts).
  const engine = timeEngine(
    createSemanticEngine({
      admitWarehouseQuery: deps.admitWarehouseQuery,
      anfraUrl: deps.anfraUrl,
      weekStarts: deps.weekStarts,
      timeoutMs: 30_000,
      logger: deps.logger,
    }),
  );
  const probe =
    deps.healthProbe ??
    createEngineHealthProbe({
      anfraUrl: deps.anfraUrl,
      weekStarts: deps.weekStarts,
      timeoutMs: 5_000,
      logger: deps.logger,
    });
  const now = deps.now ?? Date.now;
  const compiledSql = sharedCompiledSql({
    memory: compiledSqlCache(),
    pool: compilePool,
    engine,
    // Compiles ahead wait while readers' anfra queries wait.
    ...(deps.admission && { admission: deps.admission }),
    catalog: deps.catalog,
    logger: deps.logger,
  });
  let result: { databaseOk: boolean; at: number } | undefined;
  let lastHealthy: number | undefined;
  let engineUnhealthy = false;
  // anfra's instance id as last seen healthy. A new one is a restarted anfra
  // that has loaded no dataset, so its datasets are loaded again in the
  // background, never on a reader's request.
  let anfraInstance: string | undefined;
  // anfra was down before its first healthy answer, so the boot warm-up's
  // probes failed and that answer's datasets are cold too.
  let downAtBoot = false;
  let running: Promise<void> | undefined;
  let closed = false;
  const checkEngine = (retry = true): Promise<void> =>
    probe().then(
      async (answer) => {
        if (!answer.ok && retry) {
          await delay(250);
          return checkEngine(false);
        }
        engineUnhealthy = !answer.ok;
        if (answer.ok) lastHealthy = now();
        if (!answer.ok && anfraInstance === undefined) downAtBoot = true;
        if (answer.ok && answer.instance !== undefined) {
          if (
            anfraInstance === undefined
              ? downAtBoot
              : answer.instance !== anfraInstance
          )
            void compiledSql.reprobe();
          anfraInstance = answer.instance;
        }
      },
      async (reason: unknown) => {
        // Not listening yet (refused or timed out) counts as down too.
        if (anfraInstance === undefined) downAtBoot = true;
        const timedOut =
          reason instanceof Error &&
          (reason.name === "TimeoutError" ||
            (reason.cause instanceof Error &&
              reason.cause.name === "TimeoutError"));
        if (!retry || (!(reason instanceof TypeError) && !timedOut)) {
          if (retry) {
            await delay(250);
            return checkEngine(false);
          }
          engineUnhealthy = true;
        }
      },
    );
  const refreshHealth = (): Promise<void> => {
    if (closed) return Promise.resolve();
    if (running !== undefined) return running;
    const engineCheck = checkEngine();
    const databaseCheck = readPool.query("select 1").then(
      () => {
        result = { databaseOk: true, at: now() };
      },
      () => {
        result = { databaseOk: false, at: now() };
      },
    );
    running = Promise.all([engineCheck, databaseCheck])
      .then(() => undefined)
      .finally(() => {
        running = undefined;
      });
    return running;
  };
  const healthReady = refreshHealth();
  const interval = setInterval(() => {
    void refreshHealth();
  }, deps.healthIntervalMs ?? 5_000);
  interval.unref();
  const appDeps = {
    apiKeys: apiKeyRuntime(credentialPool),
    engineHealth: () =>
      Promise.resolve({
        ok:
          !engineUnhealthy &&
          lastHealthy !== undefined &&
          now() - lastHealthy <= 15_000,
      }),
    databaseHealth: () =>
      Promise.resolve({
        ok:
          result !== undefined &&
          now() - result.at <= 15_000 &&
          result.databaseOk,
      }),
    opsReads: {
      work: createOpsWork(common),
      queries: createOpsQueries(common),
      budgets,
      health: createOpsHealth({
        ...common,
        engine,
        budgets,
        monitoring: deps.monitoring,
        externalCheckUrl: deps.externalCheckUrl,
      }),
    },
    opsJobs: createOpsJobs({ ...common, pool: jobPool, readPool: jobReadPool }),
  };
  return {
    appDeps,
    act,
    credentialPool,
    readPool,
    jobReadPool,
    opsPools: [readPool, jobPool, jobReadPool, evidencePool],
    healthReady,
    refreshHealth,
    queryService: (
      results: QueryResultStore,
      publicBaseUrl: URL,
      maskingKey: Buffer | undefined,
      ui: Ui,
    ) =>
      createQueryService({
        ...(maskingKey && { maskingKey }),
        pool: evidencePool,
        logger: deps.logger,
        results,
        publicBaseUrl,
        ui,
        authorizer: deps.authorizer,
        audit: deps.audit,
        limiter: deps.limiter,
        catalog: deps.catalog,
        engine,
        compiledSql,
        evidence: createQueryEvidence(evidencePool, deps.gitSha),
      }),
    /**
     * Before the api serves: loads the SQL parser every proof uses, then reads
     * back and compiles today's SQL.
     */
    async warmCompiledSql() {
      await warmPlanParser().catch(() => undefined);
      const report = await compiledSql.warm();
      // Then each day's SQL is compiled before 00:00 UTC.
      compiledSql.scheduleAhead();
      return report;
    },
    /** Up to `limit` served datasets, those readers used most recently first. */
    recentDatasets: (limit: number) =>
      compiledSql.recentDatasets(limit).catch(() => []),
    /** The compiled SQL the warm-up read back, the most recently used first, once. */
    takePreloadedSql: () => compiledSql.takePreloaded(),
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(interval);
      await running;
      await compiledSql.close();
      await Promise.all(pools.map((pool) => pool.end()));
    },
  };
}
