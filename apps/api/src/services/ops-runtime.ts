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
import { deadlinedPool } from "./deadlined-pool.js";
import { createOpsAction } from "./ops-action.js";
import { createOpsBudgets } from "./ops-budgets.js";
import { createOpsHealth } from "./ops-health.js";
import { createOpsJobs } from "./ops-jobs.js";
import { createOpsQueries } from "./ops-queries.js";
import { createOpsWork } from "./ops-work.js";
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
  healthIntervalMs?: number;
  healthProbe?: () => Promise<{ ok: boolean }>;
  now?: () => number;
}) {
  const credentialPool = deadlinedPool(deps.databaseUrl);
  const readPool = deadlinedPool(deps.databaseUrl);
  const jobPool = deadlinedPool(deps.databaseUrl);
  const jobReadPool = deadlinedPool(deps.databaseUrl);
  const evidencePool = deadlinedPool(deps.databaseUrl);
  const pools = [credentialPool, readPool, jobPool, jobReadPool, evidencePool];
  // The query service's and the credential check's statements are the
  // request's db time (http/timing.ts).
  for (const pool of [credentialPool, evidencePool])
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
  let result: { databaseOk: boolean; at: number } | undefined;
  let lastHealthy: number | undefined;
  let engineUnhealthy = false;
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
      },
      async (reason: unknown) => {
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
        evidence: createQueryEvidence(evidencePool, deps.gitSha),
      }),
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(interval);
      await running;
      await Promise.all(pools.map((pool) => pool.end()));
    },
  };
}
