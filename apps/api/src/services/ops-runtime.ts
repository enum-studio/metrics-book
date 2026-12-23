import type { QueryAnswerCache } from "./query-answers.js";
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
  type EngineProcessHealth,
  createSemanticEngine,
} from "../semantic/engine.js";
import { ANFRA_PROCESSES } from "../semantic/anfra-process-count.js";
import type { AheadAdmission } from "./compile-ahead.js";
import { deadlinedPool } from "./deadlined-pool.js";
import { createOpsAction } from "./ops-action.js";
import { createOpsBudgets } from "./ops-budgets.js";
import { createOpsChain } from "./ops-chain.js";
import { createOpsHealth, readCorePattern } from "./ops-health.js";
import { createOpsJobs } from "./ops-jobs.js";
import { createOpsQueries } from "./ops-queries.js";
import { createOpsWork } from "./ops-work.js";
import { warmPlanParser } from "../semantic/plan-syntax.js";
import { recordRecheck } from "./compile-pages-ahead.js";
import { compiledSqlCache } from "./compiled-sql.js";
import { sharedCompiledSql, type PlannedPages } from "./compiled-sql-store.js";
import { type KeptAnswerStore, keptAnswerStore } from "./kept-answer-store.js";
import { createQueryEvidence } from "./query-evidence.js";
import { createQueryService, type DatasetCatalog } from "./query.js";
import type { QueryResultStore } from "./query-results-store.js";
import type { RateLimiter } from "./rate-limit.js";
import type { Secrets } from "./secrets.js";
import type { AheadRequest } from "./compile-ahead.js";

/**
 * A query that anfra has not answered in this long is given up on. Postgres
 * ends one after the same time (READ_TIMEOUT_MS in the runner's postgres.py);
 * raise both together.
 */
export const ANFRA_TIMEOUT_MS = 30_000;
/** How long closing waits for kept answers still being written or dropped. */
const CLOSE_FLUSH_MS = 3_000;

export function createOpsRuntime(deps: {
  databaseUrl: string;
  anfraUrl: URL;
  weekStarts: string;
  projectRoot: string;
  gitSha: string;
  monitoring: MonitoringClient;
  externalCheckUrl: string | null;
  secrets?: Pick<Secrets, "counts">;
  logger: Logger;
  authorizer: Authorizer;
  audit: AuditLog;
  limiter: RateLimiter;
  catalog: DatasetCatalog;
  /** MB_APP_SERVER_READS_PER_MINUTE; its default without one (auth/api-keys.ts). */
  appServerReadsPerMinute?: number;
  /** MB_APP_WORK_PER_MINUTE; its default without one (auth/api-keys.ts). */
  appWorkPerMinute?: number;
  admitWarehouseQuery?: () => Promise<void>;
  /** Derived from AUTH_SECRET: without it no stored compiled SQL is read back. */
  maskingKey?: Buffer | undefined;
  /** Readers' anfra admission, which compiles ahead wait behind. */
  admission?: AheadAdmission;
  /** How many anfra processes should run; ANFRA_PROCESSES unless a test says. */
  anfraProcesses?: number;
  healthIntervalMs?: number;
  healthProbe?: () => Promise<{
    ok: boolean;
    instance?: string;
    processes?: EngineProcessHealth[];
  }>;
  now?: () => number;
  /** What the project declares that every publish sets off; a started run names how much. Nothing unless main.ts says. */
  publishSetsOff?: { alertRules: number; syncs: number };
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
      timeoutMs: ANFRA_TIMEOUT_MS,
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
    maskingKey: deps.maskingKey,
    rechecked: (batch) => recordRecheck(deps.audit, batch),
  });
  let result: { databaseOk: boolean; at: number } | undefined;
  let lastHealthy: number | undefined;
  let engineUnhealthy = false;
  // Each anfra process's instance id as last seen healthy, by address. A new
  // one is a restarted anfra, and an address first seen after the first
  // answer a process added: neither has loaded a dataset, so its datasets are
  // loaded again in the background, never on a reader's request.
  const anfraInstances = new Map<string, string>();
  // How many of the anfra processes that should run did not answer the last
  // check, for the alert: /health stays up while any answers. Counted from
  // how many should run, because Docker's DNS drops a stopped container, so
  // it is asked nothing. Nothing is known before the first check.
  const anfraExpected = deps.anfraProcesses ?? ANFRA_PROCESSES;
  let anfraDown: number | undefined;
  const countAnswered = (answered: number) => {
    const down = Math.max(0, anfraExpected - answered);
    if (anfraExpected > 1 && down !== (anfraDown ?? 0))
      deps.logger.warn("anfra processes not answering changed", {
        down,
        processes: anfraExpected,
      });
    anfraDown = down;
  };
  // anfra was down before its first healthy answer, so the boot warm-up's
  // probes failed and that answer's datasets are cold too.
  let downAtBoot = false;
  let running: Promise<void> | undefined;
  let closed = false;
  // What the query services keep of what anfra showed, read again whenever a
  // process is new: a deploy may have given it other definitions.
  const anfraReplaced: (() => void)[] = [];
  const definitionReads: (() => void)[] = [];
  const answerStores: KeptAnswerStore[] = [];
  const checkEngine = (retry = true): Promise<void> =>
    probe().then(
      async (answer) => {
        if (!answer.ok && retry) {
          await delay(250);
          return checkEngine(false);
        }
        engineUnhealthy = !answer.ok;
        if (answer.ok) lastHealthy = now();
        if (!answer.ok && anfraInstances.size === 0) downAtBoot = true;
        const processes = answer.processes ?? [
          { address: "", ok: answer.ok, instance: answer.instance },
        ];
        countAnswered(processes.filter((each) => each.ok).length);
        const first = anfraInstances.size === 0;
        for (const each of processes) {
          if (!each.ok || each.instance === undefined) continue;
          const seen = anfraInstances.get(each.address);
          const fresh =
            seen === undefined ? !first || downAtBoot : each.instance !== seen;
          if (fresh) {
            // What memory holds may be another compiler's SQL.
            if (!first) compiledSql.anfraRestarted();
            void compiledSql.reprobe(each.address || undefined);
            for (const replaced of anfraReplaced) replaced();
          }
          anfraInstances.set(each.address, each.instance);
        }
      },
      async (reason: unknown) => {
        // Not listening yet (refused or timed out) counts as down too.
        if (anfraInstances.size === 0) downAtBoot = true;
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
        // Refused and timed out too, the ways a stopped anfra fails: /health
        // waits out a moment of either, and the alert's two minutes do here.
        countAnswered(0);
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
    apiKeys: apiKeyRuntime(
      credentialPool,
      deps.appServerReadsPerMinute,
      deps.appWorkPerMinute,
    ),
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
        ...(deps.secrets && { secrets: deps.secrets }),
        corePattern: readCorePattern,
      }),
    },
    opsJobs: createOpsJobs({ ...common, pool: jobPool, readPool: jobReadPool }),
    opsChain: createOpsChain({
      act,
      authorizer: deps.authorizer,
      pool: jobPool,
      readPool: jobReadPool,
      declared: deps.publishSetsOff ?? { alertRules: 0, syncs: 0 },
    }),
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
    /** Nothing before the first check has ended. */
    anfraDown: () => anfraDown,
    queryService: (
      results: QueryResultStore,
      publicBaseUrl: URL,
      maskingKey: Buffer | undefined,
      ui: Ui,
      queryAnswers?: QueryAnswerCache,
    ) => {
      const keptAnswers = keptAnswerStore({
        pool: compilePool,
        compiler: compiledSql.compiler,
        maskingKey,
        logger: deps.logger,
      });
      answerStores.push(keptAnswers);
      const queries = createQueryService({
        ...(queryAnswers && { queryAnswers }),
        keptAnswers,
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
      });
      anfraReplaced.push(() => {
        queries.forgetDefinitions?.();
        // A read that fails leaves it to the next query, or the next notice.
        queries.warmDefinitions?.().catch(() => undefined);
      });
      definitionReads.push(() => queries.stopWarmingDefinitions?.());
      return queries;
    },
    /**
     * Before the api serves: loads the SQL parser every proof uses, then reads
     * back and compiles today's SQL.
     */
    async warmCompiledSql(planned?: PlannedPages) {
      await warmPlanParser().catch(() => undefined);
      const report = await compiledSql.warm(planned);
      // Then each day's SQL is compiled before 00:00 UTC.
      compiledSql.scheduleAhead();
      return report;
    },
    /** Compiles each request not kept yet, behind readers (compile-pages-ahead.ts). */
    compilePlanned: (requests: readonly AheadRequest[], stop?: () => boolean) =>
      compiledSql.compilePlanned(requests, stop),
    compilePlannedTomorrow: (
      requests: readonly AheadRequest[],
      stop?: () => boolean,
    ) => compiledSql.compilePlannedTomorrow(requests, stop),
    /** Up to `limit` served datasets, those readers used most recently first. */
    recentDatasets: (limit: number) =>
      compiledSql.recentDatasets(limit).catch(() => []),
    /** The compiled SQL the warm-up read back, the most recently used first, once. */
    takePreloadedSql: () => compiledSql.takePreloaded(),
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(interval);
      for (const stop of definitionReads) stop();
      await running;
      await compiledSql.close();
      // What closing it dropped is still queued on the same pool.
      await Promise.all(
        answerStores.map((store) => store.flush(CLOSE_FLUSH_MS)),
      );
      await Promise.all(pools.map((pool) => pool.end()));
    },
  };
}
