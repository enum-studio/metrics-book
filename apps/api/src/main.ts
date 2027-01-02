import { createRowsChoice } from "./services/metric-rows-choice.js";
import { createTeamAlerts } from "./services/team-alerts.js";
import { createAlertEditors } from "./services/alert-editors.js";
import {
  createWarehouseResources,
  resourceWarehouse,
} from "./services/warehouse-resources.js";
import { createModelSqlService } from "./services/model-sql.js";
import {
  createModelTestsService,
  modelTestIdKey,
} from "./services/model-tests.js";
import { loadReverseEtlCatalog } from "./services/pipeline-catalog.js";
import { projectSourceSettings } from "./access/project-source.js";
import { createMapTiles } from "./services/map-tiles.js";
import { createModelPreviews } from "./services/model-previews.js";
import { createModelProfiles } from "./services/model-profiles.js";
import { deliveryConfiguration } from "./db/delivery-configuration.js";
import { createNotificationDelivery } from "./services/notification-delivery.js";
import { createDeliveryReconciliation } from "./services/delivery-reconciliation.js";
import { createMyMetrics } from "./services/my-metrics.js";
import { createDataDays } from "./services/data-days.js";
import { createGoalsService } from "./services/goals.js";
import { createOpenedPages } from "./services/page-prefetch.js";
import { createPageRead } from "./services/page-read.js";
import {
  createCompilePagesAhead,
  createPagePlanner,
  passTrigger,
  recordPass,
} from "./services/compile-pages-ahead.js";
import { readersIdle } from "./services/compile-ahead.js";
import { ANFRA_QUERIES_IN_FLIGHT } from "./semantic/engine.js";
import { timeMethods, timeResults, timeService } from "./http/timing.js";
import { createMetricValuesService } from "./services/metric-values.js";
import { notificationChannels } from "./services/notification-channels.js";
import { createNotificationSettings } from "./services/notification-settings.js";
import {
  createAlertChecks,
  createNotifications,
} from "./services/alert-checks.js";
import {
  createMetricOwnerReader,
  createMetricOwners,
} from "./services/metric-owners.js";
import {
  catalogUi,
  declaredTeams,
  loadPageCatalog,
  type PageCatalog,
} from "./access/page-catalog.js";
import { loadDatabaseProjectAccess } from "./access/project-access.js";
import { createSyncRuntime } from "./sync/runtime.js";
import { loadAdminActions } from "./auth/impersonation.js";
import { createAccessManagement } from "./services/access-management.js";
import { join } from "node:path";
import { loadReportPreview } from "./spa/report-preview.js";
import { createAccessRoles } from "./services/access-roles.js";
import { pausableCount } from "./services/access-pauses.js";
import { createActionRights } from "./services/action-rights.js";
import { createAdminPeople, heldRoles } from "./services/admin-people.js";
import { monitoringEverRead } from "./services/ops-health.js";
import { createOpsUsage } from "./services/ops-usage.js";
import { createPreferences } from "./services/preferences.js";
import { createSecrets } from "./services/secrets.js";
import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { ANFRA_TIMEOUT_MS, createOpsRuntime } from "./services/ops-runtime.js";
import { createMonitoringClient } from "./ops/monitoring-client.js";
import { createAuth } from "./auth/auth.js";
import {
  checkOidcDiscovery,
  confirmBuiltProvider,
} from "./auth/oidc-discovery.js";
import { createAdminActions } from "./services/admin-action.js";
import { createAuditRead } from "./services/audit-read.js";
import { createTeamCuration } from "./services/team-curation.js";
import { createBookService } from "./services/book.js";
import { createConnections } from "./services/connections.js";
import { createServiceAccountKeys } from "./services/service-account-keys.js";
import { createAuthorizer } from "./access/authorize.js";
import { decisionStoreAge, policyReadsMore } from "./access/policy-reads.js";
import { assertRestrictedClosed } from "./access/restricted-probe.js";
import { loadDatasetCatalog } from "./access/catalog.js";
import { createAuditLog } from "./audit/audit-log.js";
import { type Brand, loadBrand } from "./brand/load.js";
import {
  ANONYMOUS_LIMITS,
  HTTP_TIMEOUTS,
  loadConfig,
  readAppOrigins,
  readConnectionOrigins,
  readAnfraUrl,
  readCerbosUrl,
  readDatabaseUrl,
  readSpaDir,
} from "./config.js";
import { oauthResources } from "./auth/oauth.js";
import { syncServiceAccounts } from "./auth/service-accounts.js";
import { syncDeclaredApps } from "./auth/declared-apps.js";
import { ensureSigningKey } from "./http/signing-key.js";
import { createLogger } from "./log.js";
import { secretReport, startSecretReport } from "./secrets/report.js";
import { loadDocs, type DocsSite } from "./spa/docs.js";
import { loadSpa, type Spa } from "./spa/spa.js";
import {
  databasePool,
  deadlinedPool,
  keepOpen,
} from "./services/deadlined-pool.js";
import { createStartPatience } from "./services/start-patience.js";
import { describeError } from "./auth/database-errors.js";
import {
  loadReportCatalog,
  type ReportCatalog,
} from "./access/report-catalog.js";
import { createQueryEmbedder } from "./embedding/embedder.js";
import { guardedFetch } from "./http/guarded-fetch.js";
import { createCatalogService } from "./services/catalog.js";
import { keepCatalogGraphWarm } from "./services/catalog-graph.js";
import {
  aheadOfListening,
  keepTagCatalogsWarm,
  warmPlanProofs,
} from "./services/masking-warm.js";
import { placementCacheCatalogs } from "./services/query-masking.js";
import { createSearchService } from "./services/search.js";
import { createAskLimits } from "./ask/limits.js";
import { createAskProvider } from "./ask/providers.js";
import { createPreparedAnswers } from "./ask/prepared.js";
import { createAsk } from "./ask/service.js";
import { readAskKey, readAskSettings } from "./ask/settings.js";
import { createAskView } from "./ask/view.js";
import {
  createResourceUsage,
  createUsageVisibility,
} from "./services/resource-usage.js";
import { createUsageReport } from "./services/usage-report.js";
import {
  createHomeReads,
  createRailQueries,
} from "./services/visit-queries.js";
import { databaseRateLimitStorage } from "./http/rate-limit-storage.js";
import { createAlertService } from "./services/alerts.js";
import { createAlertPreview } from "./services/alert-preview.js";
import { openReservedRead } from "./services/query.js";
import { createPersonalAlerts } from "./services/personal-alerts.js";
import { createPins, createTargetResolver } from "./services/pins.js";
import { createSavedPrune } from "./services/saved-prune.js";
import { createHome } from "./services/home.js";
import { createHiddenNumbers } from "./services/hidden-numbers.js";
import { createEntityLookup } from "./services/entity-lookup.js";
import { createTeamNumbers } from "./services/team-numbers.js";
import { createRecents } from "./services/recents.js";
import { createSaved } from "./services/saved.js";
import { createSavedViews } from "./services/saved-views.js";
import { createQualityService } from "./services/quality.js";
import { createQuestions } from "./services/questions.js";
import { createPageExports } from "./services/page-exports.js";
import { createPageMarkdown } from "./services/page-markdown.js";
import { deployedApps } from "./access/app-origins.js";
import { directApps } from "./access/declared-apps.js";
import { deployedConnections } from "./access/connection-origins.js";
import {
  appTokenLimiter,
  createApps,
  guestActionsOf,
  guestAppsOf,
  guestTokenLimiter,
  servedApps,
} from "./services/apps.js";
import { createAppHolders } from "./services/app-holders.js";
import {
  appPeopleLimiter,
  appWorkLimiter,
  appWorkPool,
  createAppWork,
  workVisibleTo,
} from "./services/app-work.js";
import {
  appReadCallLimiter,
  appReadLimiter,
  appServerReadLimiter,
  createAppReads,
} from "./services/app-reads.js";
import { appTokenVerifier } from "./auth/app-token.js";
import { publishedKeys, statedPerson } from "./auth/authenticate.js";
import { createPageService } from "./services/pages.js";
import { createRecordStore } from "./services/record-store.js";
import { createActionEffects } from "./services/action-effects.js";
import { createActionReleases } from "./services/action-release.js";
import { createActionService } from "./services/actions.js";
import { createAssistantCalls } from "./services/assistant-calls.js";
import {
  createAssistantChoices,
  forgetGoneApps,
} from "./services/assistant-choices.js";
import { createAssistantRequests } from "./services/assistant-requests.js";
import { createAssistantConnections } from "./services/assistant-connections.js";
import { createAssistantRights } from "./services/assistant-rights.js";
import { createAssistantAccess } from "./services/assistant-tools.js";
import {
  createRecordAdmission,
  createRecordService,
  recordReadLimiter,
} from "./services/records.js";
import { createReportService } from "./services/reports.js";
import { openPages } from "./services/visibility.js";
import {
  createReportPreviews,
  pagePreviewSource,
  createReportPreviewPool,
} from "./services/report-previews.js";
import { createQueryResultStore } from "./services/query-results-store.js";
import {
  assistantRequestLimiter,
  createRateLimiter,
  pageQuestionLimiter,
  QUERY_RATE_LIMIT,
} from "./services/rate-limit.js";
import { loadOpsBudgets } from "./ops/load-budgets.js";
import { createEventLoopDelayWindow } from "./ops/event-loop-delay.js";
import { createOpsBudgets } from "./services/ops-budgets.js";
import { maskingKey } from "./services/masking.js";
import { rowDigestKey } from "./services/action-row-shown.js";
import {
  createOpsMetrics,
  createOpsMetricsPool,
} from "./services/ops-metrics.js";
import {
  type AnswerWarmUp,
  createAnswerWarmUp,
  recentReaderShapes,
  observing,
} from "./services/answer-warm-up.js";
import { queryAnswerCache } from "./services/query-answers.js";
import {
  ANSWER_CACHE_BYTES,
  anfraAdmission,
  anfraOutOfMemory,
} from "./semantic/engine.js";

const config = loadConfig(process.env, loadDatabaseProjectAccess);
const logger = createLogger(config.logLevel);
if (config.anonymous !== null)
  logger.warn(
    "Anonymous public demo access is enabled; viewer configuration and nonempty catalog with shipped sample template labels checked",
  );

// A connection attempt to a database that has gone quiet gives up after two
// seconds, so /health answers 503 inside the health check's three-second timeout.
const pool = databasePool({
  connectionString: config.databaseUrl,
  connectionTimeoutMillis: 2_000,
  statement_timeout: 2_000,
  query_timeout: 2_100,
});
// A connection that drops (Postgres restarting, say) is reported on the
// pool; unhandled, it would end the process. The next query opens a new one.
pool.on("error", (error) => {
  logger.error("database connection failed", { error: String(error) });
});
// Statements no wrapped service covers are the request's db time.
timeMethods(pool, "db", ["query", "connect"]);

// Four connections bound stored writers and exports without occupying the auth pool.
const QUERY_RESULT_CONNECTIONS = 4;
const queryResultPool = databasePool({
  connectionString: config.databaseUrl,
  connectionTimeoutMillis: 2_000,
  max: QUERY_RESULT_CONNECTIONS,
  statement_timeout: ANFRA_TIMEOUT_MS,
  query_timeout: ANFRA_TIMEOUT_MS + 10_000,
});
queryResultPool.on("error", (error) => {
  logger.error("query result connection failed", { error: String(error) });
});
export const queryResults = timeResults(
  createQueryResultStore(queryResultPool, ANFRA_TIMEOUT_MS),
);

// The audit log has a pool and a role of its own: audit_writer may insert into
// audit_event and do nothing else. A request the api cannot record is one it
// must refuse, so it does not start without a reachable audit login.
const auditPool = deadlinedPool(
  readDatabaseUrl(process.env, "AUDIT_DATABASE_URL"),
);
auditPool.on("error", (error) => {
  logger.error("audit connection failed", { error: String(error) });
});
// The rate limit counts on a pool of its own, api_rw's like the main one, so a
// stalled count is cancelled after the deadline and the request is refused.
// The revocation check of every token, the connection service and the audit
// read use it too, for the same reason.
const limiterPool = deadlinedPool(config.databaseUrl);
if (config.anonymous !== null)
  limiterPool.maxWaiting = ANONYMOUS_LIMITS.credentialWaiting;
limiterPool.on("error", (error) => {
  logger.error("rate-limit connection failed", { error: String(error) });
});
timeMethods(limiterPool, "db", ["query", "connect"]);

// App work waits on a lock of its own, so it has connections of its own.
const workPool = appWorkPool(config.databaseUrl);
workPool.on("error", (error) => {
  logger.error("app work connection failed", { error: String(error) });
});
timeMethods(workPool, "db", ["query", "connect"]);

const previewPool = createReportPreviewPool(config.databaseUrl);
previewPool.on("error", (error) => {
  logger.error("preview connection failed", { error: String(error) });
});

// Better Auth counts every anonymous request on a pool of its own, so a flood
// of them queues behind nothing the token checks wait on and the other way
// round. The same helper, so a stalled count is cancelled after the deadline
// and answered 503.
const countPool = deadlinedPool(config.databaseUrl);
countPool.on("error", (error) => {
  logger.error("rate-limit count connection failed", {
    error: String(error),
  });
});

function refuseToStart(error: unknown): never {
  logger.error("the api will not start", describeError(error));
  process.exit(1);
}
// A slow database holds up the start and does not end it: each step below that may
// run twice is asked again, all of them within one time (start-patience.ts).
const patience = createStartPatience((step, error) => {
  logger.warn("the start waits for the database and asks again", {
    step,
    ...describeError(error),
  });
});
await patience
  .step("audit log", () => auditPool.query("select 1"))
  .catch(refuseToStart);
// Each query in flight writes audit rows, counts its rate and reads the app
// database, and the host sizing sets how many the api runs at once
// (ANFRA_QUERIES_IN_FLIGHT, from mb sizing's query slots). Those three pools
// keep that many connections open from now on, never more than a pool's
// maximum, so the first read after a start or a quiet spell does not wait for
// each to sign in. A failure here leaves the pools as they were: requests open
// what they need.
await Promise.all(
  [auditPool, limiterPool, pool].map((each) =>
    keepOpen(each, ANFRA_QUERIES_IN_FLIGHT),
  ),
).catch((error: unknown) => {
  logger.warn("database connections could not be opened ahead", {
    error: String(error),
  });
});

// The one service layer: every data request is decided by Cerbos and audited
// in it. The routes and tools Phase 5 adds are thin adapters over it. The
// catalog is read once, and a file that is missing or malformed stops the
// start, since no dataset could then be decided on.
let catalog: ReturnType<typeof loadDatasetCatalog>;
let reports: ReportCatalog;
let pages: PageCatalog;
try {
  catalog = loadDatasetCatalog(config.projectRoot);
  reports = loadReportCatalog(config.projectRoot);
  pages = loadPageCatalog(config.projectRoot);
  const apps = deployedApps(
    pages.apps ?? [],
    readAppOrigins(process.env),
    config.publicBaseUrl,
    config.access.apps.values(),
  );
  if (apps.length > 0) pages = { ...pages, apps };
  const connections = deployedConnections(
    pages.connections,
    readConnectionOrigins(process.env),
  );
  pages = { ...pages, connections };
} catch (error) {
  refuseToStart(error);
}
// What the web app serves, as mb build compiled it; every link follows it.
const ui = catalogUi(pages);
const teams = declaredTeams(pages);
// The brand mb build baked is read once too, and a file that is not what the
// build made stops the start rather than being served.
let brand: Brand;
try {
  brand = loadBrand(config.projectRoot);
} catch (error) {
  refuseToStart(error);
}
// The SPA apps/web built, from the folder SPA_DIR names, read once like the
// brand.
let spa: Spa;
try {
  spa = loadSpa(readSpaDir(process.env));
} catch (error) {
  refuseToStart(error);
}
let docs: DocsSite | null;
try {
  docs = await loadDocs(config.docsDir);
} catch (error) {
  refuseToStart(error);
}
const authorizer = timeMethods(
  createAuthorizer(readCerbosUrl(process.env), {
    // An answer is kept across requests only while the image's policies read
    // nothing but the question (access/policy-reads.ts).
    sharedMaxAgeMs: decisionStoreAge(config.projectRoot, logger),
    readsMore: policyReadsMore(
      config.projectRoot,
      pages.actions.map(({ policy }) => policy),
    ),
    directApps: directApps(config.access.apps),
  }),
  "cerbos",
  ["authorize", "hasAdminPermission", "decide"],
);
// Cerbos serves its own image's policies. One older than this api would open a
// restricted domain to viewer, so the start asks it first and stops unless a
// restricted dataset is denied to viewer and to the anonymous roles.
await patience
  .within((leftMs) =>
    assertRestrictedClosed(
      authorizer,
      config.anonymous === null ? null : config.anonymous.roles,
      () => {
        logger.warn(
          "Cerbos has not answered yet; the api asks again before it serves",
        );
      },
      leftMs,
    ),
  )
  .catch(refuseToStart);
const audit = timeMethods(createAuditLog(auditPool, limiterPool), "audit", [
  "record",
  "recordAll",
]);
const limiter = timeService(
  createRateLimiter(limiterPool, QUERY_RATE_LIMIT, {
    warmUncounted: true,
    alertPreviewMultiple: config.alertPreviewMultiple,
    onSweepError: (error) => {
      logger.error("old query rate windows could not be swept", {
        error: String(error),
      });
    },
  }),
  "rate_limit",
);
const pageQuestions = timeService(
  pageQuestionLimiter(limiterPool),
  "rate_limit",
);
const monitoring = createMonitoringClient(
  config.victoriaMetricsUrl,
  undefined,
  () => monitoringEverRead(pool),
);
const warehouse = resourceWarehouse(config.projectRoot);
const secrets = createSecrets({
  pool: limiterPool,
  authorizer,
  audit,
  projectRoot: config.projectRoot,
  gitSha: config.gitSha,
  baseUrl: config.publicBaseUrl,
});
const reverseEtl = loadReverseEtlCatalog(
  config.projectRoot,
  process.env.MB_SYNC_ENABLED === "1",
  config.anonymous === null ? [] : catalog.syncExamples,
);
const ops = createOpsRuntime({
  appServerReadsPerMinute: config.appServerReadsPerMinute,
  appWorkPerMinute: config.appWorkPerMinute,
  publishSetsOff: {
    alertRules: pages.alert_rules.length,
    syncs: reverseEtl.syncs.filter(
      (entry) => entry.trigger === "after_publish" && !entry.example,
    ).length,
  },
  maskingKey: maskingKey(config.authSecret),
  admission: anfraAdmission,
  databaseUrl: config.databaseUrl,
  anfraUrl: readAnfraUrl(process.env),
  weekStarts: brand.weekStarts,
  projectRoot: config.projectRoot,
  gitSha: config.gitSha,
  monitoring,
  externalCheckUrl: config.externalCheckUrl,
  secrets,
  authorizer,
  audit,
  limiter,
  pageQuestions,
  catalog,
  logger,
});
if (config.anonymous !== null)
  ops.credentialPool.maxWaiting = ANONYMOUS_LIMITS.credentialWaiting;
await ops.healthReady;
const budgets = loadOpsBudgets(config.projectRoot);
const opsAction = ops.act;
const metricsPool = createOpsMetricsPool(config.databaseUrl);
metricsPool.on("error", (error) => {
  logger.error("metrics connection failed", { error: String(error) });
});
const eventLoop = createEventLoopDelayWindow();
const opsMetrics = createOpsMetrics({
  anfraDown: ops.anfraDown,
  anfraOutOfMemory,
  eventLoop,
  warehouse,
  pool: metricsPool,
  act: opsAction,
  access: config.access,
  budgets: createOpsBudgets({
    pool: metricsPool,
    act: opsAction,
    budgets,
    gitSha: config.gitSha,
  }),
});
const services = {
  pool: config.anonymous === null ? limiterPool : pool,
  catalog,
  authorizer,
  audit,
};
const {
  source_repository: sourceRepository,
  publish_model_sql: publishModelSql,
  publish_compiled_model_sql: publishCompiledModelSql,
} = projectSourceSettings(config.projectRoot);
/**
 * The report, model test and catalog services over one authorizer and audit
 * log: the request path's, and the pages' planner's own
 * (compile-pages-ahead.ts).
 */
function catalogServices(base: typeof services) {
  const reportService = createReportService({
    ...base,
    reports,
    projectRoot: config.projectRoot,
    ui,
    actions: { declared: pages.actions, db: base.pool },
    openPages: openPages(base.authorizer, pages),
  });
  const modelTests = createModelTestsService({
    ...base,
    gitSha: config.gitSha,
    publicDemo: config.anonymous !== null,
    testIdKey: modelTestIdKey(config.authSecret),
    publishSql: {
      raw: publishModelSql === true,
      compiled: publishCompiledModelSql === true,
    },
  });
  const catalogService = createCatalogService({
    ...base,
    reports: reportService,
    modelTests,
    pages,
    commit: config.gitSha,
    ...(sourceRepository && {
      projectSource: { repository: sourceRepository, gitSha: config.gitSha },
    }),
    allowAnonymousModelPaths: config.anonymous !== null,
    reverseEtl,
    // Built below; a page asks for it when it is read.
    definitionOf: async (dataset, signal) =>
      queries.definitionOf?.(dataset, signal),
    heldRoles: heldRoles(limiterPool, config.access),
  });
  return { reportService, modelTests, catalogService };
}
const live = catalogServices(services);
const { reportService, modelTests } = live;
const catalogService = timeService(live.catalogService, "catalog");
// Ask AI in search: off unless stack.yml turns it on.
const askSettings = readAskSettings(
  config.projectRoot,
  config.anonymous !== null,
);
// Read here so that a key that is no header value stops the start.
const askKey =
  askSettings === null ? null : readAskKey(askSettings, process.env);
const askProvider =
  askSettings === null || askKey === null
    ? null
    : createAskProvider(askSettings, askKey);
const askView = createAskView({
  pool,
  authorizer,
  catalog,
  pages,
  // Built below; a question asks for it when it runs.
  queries: () => queries,
  logger,
});
const search = createSearchService({
  ...services,
  aiLimited: askSettings !== null,
  pages,
  // Built below; a search asks for it when it runs.
  queries: () => queries,
  limiter,
  logger,
  embedder:
    config.search === null
      ? null
      : createQueryEmbedder({ ...config.search, fetch: guardedFetch }),
  reports: {
    names: () => [...reports.keys()],
    attributes: (path) => {
      const report = reports.get(path);
      return Promise.resolve(
        report === undefined
          ? null
          : {
              audience: [...report.audience],
              owner: report.owner,
              datasets: [...report.datasets],
            },
      );
    },
  },
});
// Which home numbers a reader may not see. The query service decides it, and
// is built below.
const hiddenNumbers = createHiddenNumbers({
  authorizer,
  catalog,
  queries: () => queries,
});
const dataDays = createDataDays({
  pool: services.pool,
  timeZone: brand.timeZone,
});
const pageService = createPageService({
  ...services,
  days: dataDays,
  pages,
  catalogService,
  logger,
  hidden: hiddenNumbers,
  // An entity page for a key its reader does not see answers as a missing page.
  entities: createEntityLookup(() => queries, limiter),
});
const usageVisibility = createUsageVisibility({
  pool: limiterPool,
  authorizer,
  catalog,
  reports: reportService,
  pages,
});
// Kept answers, sized from the api's heap, and the warm-up that fills them
// before readers ask; every read teaches it the reader's shape.
const queryAnswers = queryAnswerCache({ bytes: ANSWER_CACHE_BYTES });
// Set once the page read exists; reads before that teach the warm-up nothing.
const warmUpRef: { current?: AnswerWarmUp } = {};
const queries = observing(
  ops.queryService(
    queryResults,
    config.publicBaseUrl,
    maskingKey(config.authSecret),
    ui,
    queryAnswers,
  ),
  () => warmUpRef.current,
);
/** What all guests of an open demo ask for: tokens, and apart from them presses. */
const guestLimiter = guestTokenLimiter(
  limiterPool,
  config.appGuestTokensPerMinute,
);
const actionService = createActionService({
  assistants: config.assistantsRunAtOnce
    ? "run_at_once"
    : { ask: (...asked) => assistantRequests.ask(...asked) },
  maskingKey: maskingKey(config.authSecret),
  digestKey: rowDigestKey(config.authSecret),
  queries,
  logger,
  recordTypes: pages.record_types,
  pool,
  actions: pages.actions,
  connections: pages.connections,
  apps: servedApps(pages),
  authorizer,
  catalog,
  audit,
  records: createRecordStore(pool, authorizer, pages),
  limiter,
  ...(config.anonymous !== null && { guests: guestLimiter }),
  appVersion: pageService.appVersion,
});
const assistantAccess = createAssistantAccess({
  authorizer,
  pages,
  decision: actionService.decision,
});
const assistantChoices = createAssistantChoices({
  pool: limiterPool,
  audit,
  access: assistantAccess,
});
// Presses go through the one action service, which hands what an assistant sends here.
const assistantRequests = createAssistantRequests({
  pool: limiterPool,
  audit,
  logger,
  authorizer,
  catalog,
  queries,
  pages,
  apps: servedApps(pages),
  access: assistantAccess,
  press: actionService.forRequest,
  status: actionService.status,
  history: (...asked) => recordService.history(...asked),
  digestKey: rowDigestKey(config.authSecret),
  baseUrl: config.publicBaseUrl,
  most: config.assistantRequests,
  calls: assistantRequestLimiter(limiterPool),
});
assistantRequests.start();
// Asks again before a send leaves, for the actions that need it. A send of an
// action that no longer does may still wait, so any action that sends starts it.
const actionReleases = createActionReleases({
  actions: pages.actions,
  connections: pages.connections,
  pool: limiterPool,
  listener: () => limiterPool.connect(),
  decision: actionService.decision,
  access: config.access,
  audit,
  logger,
  refuser: assistantRequests.refuser,
});
if (pages.actions.some(({ target }) => !("records" in target)))
  actionReleases.start();
const recordService = createRecordService({
  queries,
  store: createRecordStore(limiterPool, authorizer, pages),
  authorizer,
  catalog,
  recordTypes: pages.record_types,
  apps: servedApps(pages),
  pool: limiterPool,
  audit,
  maskingKey: maskingKey(config.authSecret),
});
const metricOwners = createMetricOwners({
  queries,
  logger,
  pool: limiterPool,
  authorizer,
  baseUrl: config.publicBaseUrl,
  catalog,
  records: pages,
});
const alertService = createAlertService({
  pool: limiterPool,
  gitSha: config.gitSha,
  rules: pages.alert_rules,
  datasets: catalog,
  authorizer,
  audit,
  queries,
  catalog: catalogService,
});
const deliveryReconciliation = createDeliveryReconciliation(
  limiterPool,
  deliveryConfiguration(config.projectRoot, pages),
  () => {
    logger.error("delivery reconciliation failed", {
      code: "delivery.reconcile_failed",
    });
  },
  createActionEffects({
    actions: pages.actions,
    connections: pages.connections,
    pool: limiterPool,
    logger,
  }),
);
await patience
  .step("delivery reconciliation", () => deliveryReconciliation.start())
  .catch(refuseToStart);
const enabledNotifications = notificationChannels(config.projectRoot);
const questions = createQuestions({
  teams,
  pool: limiterPool,
  audit,
  authorizer,
  catalog,
  reports,
  limiter,
  linkPages: pageService.linkPages,
  mayViewPage: pageService.mayViewPage,
  notificationChannels: enabledNotifications,
  ui,
});
const notificationDelivery = createNotificationDelivery({
  gitSha: config.gitSha,
  pool: limiterPool,
  datasets: catalog,
  authorizer,
  audit,
  questionsVisibleTo: questions.visibleTo,
  workVisibleTo: workVisibleTo({
    apps: servedApps(pages),
    authorizer,
    // Not app work's own pool: a burst there must not fail a message's decision,
    // which one digest shares with its alerts. The review asks one query at a time.
    pool: limiterPool,
  }),
  pages,
  brand,
  onFailure: () => {
    logger.error("notification authorization failed", {
      code: "notification.authority_failed",
    });
  },
});
if (enabledNotifications.some((channel) => channel !== "inbox"))
  notificationDelivery.start();
const alertChecks = createAlertChecks({
  ui,
  gitSha: config.gitSha,
  notificationChannels: enabledNotifications,
  pool: limiterPool,
  listener: () => limiterPool.connect(),
  rules: pages.alert_rules,
  alerts: alertService,
  owners: metricOwners,
  datasets: catalog,
  authorizer,
  audit,
  records: createRecordStore(limiterPool, authorizer, pages),
  logger,
  queries,
  weekStarts: queries.weekStarts,
});
await patience
  .step("alert checks", () => alertChecks.start())
  .catch(refuseToStart);
const teamCuration = createTeamCuration({
  teams,
  pool: limiterPool,
  authorizer,
  baseUrl: config.publicBaseUrl,
  catalog,
  reports,
  linkPages: pageService.linkPages,
  ui,
});

// Pins and saved items of what the project no longer has go once a catalog
// sync of this commit has passed; readers never show them before.
const savedPrune = createSavedPrune({
  pool: limiterPool,
  gitSha: config.gitSha,
  served: {
    datasets: () => catalog.names(),
    reports: () => [...reports.keys()],
    pages: () => pages.pages.map((page) => page.path),
  },
  logger,
});

const targetResolver = createTargetResolver({
  pool: limiterPool,
  authorizer,
  catalog,
  reports,
  linkPages: pageService.linkPages,
  ui,
});

// The OIDC issuer is checked once, with a deadline, and what is checked is
// what is used (oidc-discovery.ts, docs/decisions/auth.md).
const { oidc } = config.signInProviders;
const checked =
  oidc === undefined
    ? undefined
    : await checkOidcDiscovery(oidc.issuer, {
        loopbackHttp: config.developing,
      }).catch(refuseToStart);

const adminActions = () => loadAdminActions(config.projectRoot);
const auth = createAuth({
  authorizer,
  adminActions,
  audit,
  pool,
  deadlinePool: limiterPool,
  rateLimitPool: countPool,
  baseUrl: config.publicBaseUrl,
  secret: config.authSecret,
  anonymous: config.anonymous,
  guestApps: guestAppsOf(servedApps(pages)),
  guestActions: guestActionsOf(servedApps(pages), pages.actions),
  anonymousDiskPath: config.anonymousDiskPath,
  anonymousReadBudget: config.anonymousReadBudget,
  devSignIn: config.devSignIn,
  trustedProxies: config.trustedProxies,
  logger,
  access: config.access,
  providers: {
    ...config.signInProviders,
    ...(oidc &&
      checked && {
        oidc: {
          ...oidc,
          endpoints: {
            authorization: checked.authorizationEndpoint,
            token: checked.tokenEndpoint,
          },
        },
      }),
  },
});
if (oidc !== undefined && checked !== undefined)
  await confirmBuiltProvider(auth.$context, oidc.id, checked).catch(
    refuseToStart,
  );
if (config.devSignIn) logger.warn("the dev sign-in is open");
const { google, microsoft, order } = config.signInProviders;
if (order === undefined && (google ?? microsoft ?? oidc) !== undefined)
  logger.warn(
    "stack.yml declares no sign_in block, so every sign-in provider whose client is set is shown: declare sign_in.providers to choose them",
  );

// The signing key is made here, once, and not by the first visitor to the key
// set (src/http/signing-key.ts).
await patience
  .step("signing key", () => ensureSigningKey(auth))
  .catch(refuseToStart);

// The clients of the project's service accounts follow its declarations: made
// when new, and disabled when gone, before the first request.
await patience
  .step("service accounts", () =>
    syncServiceAccounts(
      pool,
      config.access,
      Object.values(oauthResources(config.publicBaseUrl)),
    ),
  )
  .catch(refuseToStart);
// The clients of the project's declared apps (access/apps.yml) follow it the
// same way: made or changed when declared, and removed with every consent and
// token when gone.
await patience
  .step("declared apps", () =>
    syncDeclaredApps(
      pool,
      config.access,
      oauthResources(config.publicBaseUrl).api,
    ),
  )
  .catch(refuseToStart);
// What a person let an assistant do in an app goes with the app.
// The log holds what no person did, and so no audit row says.
const goneChoices = await patience
  .step("assistant choices", () => forgetGoneApps(pool, pages))
  .catch(refuseToStart);
for (const [app, choices] of Object.entries(goneChoices))
  logger.info("assistant choices of a gone app deleted", { app, choices });

const act = createAdminActions({
  baseUrl: config.publicBaseUrl,
  authorizer,
  audit,
});
const sync = createSyncRuntime({
  projectRoot: config.projectRoot,
  gitSha: config.gitSha,
  databaseUrl: config.databaseUrl,
  environment: process.env,
  monitoring: config.victoriaMetricsUrl !== null,
  auth,
  authorizer,
  access: config.access,
  datasets: catalog,
  audit,
  act: opsAction,
  logger,
});
// An unverified review disables sync routes while unrelated API services start.
await sync
  .start((listen) => patience.step("sync requests", listen))
  .catch(refuseToStart);
const notifications = createNotifications(limiterPool, {
  gitSha: config.gitSha,
  actions: pages.actions,
  authorizer,
  datasets: catalog,
  audit,
  questionsVisibleTo: questions.visibleTo,
  ui,
  assistant: { pool: limiterPool, queries },
});
const myMetrics = createMyMetrics({
  pool: limiterPool,
  authorizer,
  datasets: catalog,
  audit,
  catalog: catalogService,
  values: createMetricValuesService({
    days: dataDays,
    catalog: catalogService,
    queries,
    publicBaseUrl: config.publicBaseUrl,
  }),
  notifications,
  alerts: alertService,
  records: recordService,
  pages,
  pageService,
});
const quality = createQualityService({ ...services, pages });
const recents = createRecents({
  pool: limiterPool,
  audit,
  resolve: targetResolver,
  limiter,
});
// One page read for the screen and for Markdown, so an agent's page shares
// the screen's plan, lanes and caches.
const pageRead = createPageRead({
  pages: pageService,
  catalog: catalogService,
  queries,
  datasets: catalog,
  alerts: alertService,
  limiter,
});
const openedPages = createOpenedPages({
  pool: limiterPool,
  audit,
  limiter,
  hurry: anfraAdmission.hurry,
});
// The pages' planner (compile-pages-ahead.ts): catalog and page services of
// its own, which decide for it alone and keep no audit row, and a page read
// that plans and runs nothing. It plans a page only while no reader waits,
// and stops waiting once the api shuts down.
let shuttingDown = false;
const plannedPages = createPagePlanner({
  days: dataDays,
  pool: services.pool,
  catalog,
  pages,
  catalogFor: (planning) =>
    catalogServices({ ...services, ...planning }).catalogService,
  weekStarts: queries.weekStarts,
  limiter,
  idle: () => readersIdle(anfraAdmission, () => shuttingDown),
  logger,
});
const railQueries = createRailQueries({
  shell: pages.shell,
  pages: pageService,
  catalog: catalogService,
  weekStarts: queries.weekStarts,
});
const teamNumbers = createTeamNumbers({
  pool: limiterPool,
  teams,
  hidden: hiddenNumbers,
});
const homeReads = createHomeReads({
  shell: pages.shell,
  teamNumbers: teamNumbers.ofRoles,
  pages: pageService,
  catalog: catalogService,
  queries,
  values: (queries) =>
    createMetricValuesService({
      days: dataDays,
      catalog: catalogService,
      queries,
      publicBaseUrl: config.publicBaseUrl,
    }),
});
const answerWarmUp = createAnswerWarmUp({
  pool: limiterPool,
  pageRead,
  queries,
  queryAnswers,
  ...(railQueries && { railQueries }),
  ...(homeReads && { homeReads }),
  pagePaths: pages.pages.map((page) => page.path),
  readerShapes: () =>
    recentReaderShapes(limiterPool, config.access.serviceAccounts),
  engineHealthy: async () => (await ops.appDeps.engineHealth()).ok,
  logger,
  admission: anfraAdmission,
});
warmUpRef.current = answerWarmUp;
const teamAlerts = createTeamAlerts({
  teams,
  weekStarts: queries.weekStarts,
  pool: limiterPool,
  audit,
  catalog: catalogService,
  gitSha: config.gitSha,
  datasets: catalog,
  authorizer,
  queries,
});
const personalAlerts = createPersonalAlerts({
  weekStarts: queries.weekStarts,
  pool: limiterPool,
  audit,
  catalog: catalogService,
  gitSha: config.gitSha,
  datasets: catalog,
  authorizer,
  limiter,
  available: enabledNotifications,
  queries,
});
// One set of the provider's public keys: sign-in's and the app reads'.
const signingKeys = publishedKeys(auth);
const accessRoles = createAccessRoles({
  pool: limiterPool,
  authorizer,
  datasets: catalog,
  pages,
  reports,
  access: config.access,
});
/** What a person who manages access can pause at once. */
const pausable = {
  roles: accessRoles.known,
  apps: pages.apps ?? [],
  connections: pages.connections,
  actions: pages.actions,
};
const accessManagement = createAccessManagement({
  pool: limiterPool,
  authorizer,
  baseUrl: config.publicBaseUrl,
  password: config.signInProviders.password === true,
  pausable,
});
const assistantConnections = createAssistantConnections({
  pool: limiterPool,
  access: assistantAccess,
  choices: assistantChoices,
  catalog: catalogService,
  pages,
  openPages: openPages(authorizer, pages),
  requests: assistantRequests,
  logger,
});
// An app's own page and its server read by it, and so do a person's assistants.
const appReads = createAppReads({
  days: dataDays,
  apps: servedApps(pages),
  authorizer,
  audit,
  catalog: catalogService,
  datasets: catalog,
  queries,
  pool: limiterPool,
  pages,
  brand,
  verify: appTokenVerifier(config.publicBaseUrl, signingKeys),
  person: (id) => statedPerson(limiterPool, id),
  limiter: appReadLimiter(limiterPool, config.appReadsPerMinute),
  calls: appReadCallLimiter(limiterPool, config.appReadsPerMinute),
  server: appServerReadLimiter(limiterPool, config.appServerReadsPerMinute),
  limits: { keys: config.appReadKeys, rows: config.appReadRows },
});
const app = createApp({
  signingKeys,
  days: dataDays,
  queryLimiter: limiter,
  rowsChoice: createRowsChoice({ pages, authorizer, datasets: catalog }),
  pageRead,
  openedPages,
  goals: createGoalsService({
    days: dataDays,
    pages,
    catalog: catalogService,
    datasets: catalog,
    authorizer,
    audit,
    queries,
    limiter,
    records: recordService,
    owners: createMetricOwnerReader({ pool: limiterPool }),
  }),
  alertChecks,
  notifications,
  myMetrics,
  alertService,
  pages,
  ...(pages.apps !== undefined && {
    apps: createApps({
      apps: servedApps(pages),
      filters: pages.shell.filters,
      authorizer,
      audit,
      pool: limiterPool,
      sign: (body) => auth.api.signAppToken({ body }),
      limiter: appTokenLimiter(limiterPool, config.appTokensPerMinute),
      ...(config.anonymous !== null && {
        guests: guestLimiter,
      }),
    }),
    appReads,
    appWork: createAppWork({
      apps: servedApps(pages),
      authorizer,
      audit,
      pool: workPool,
      holders: createAppHolders({ pool: workPool, authorizer }),
      limiter: appWorkLimiter(limiterPool, config.appWorkPerMinute),
      peopleLimiter: appPeopleLimiter(limiterPool),
      most: config.appOpenWork,
      channels: enabledNotifications,
      messages: config.appMessagesPerDay,
      messagesTotal: config.appMessagesPerDayTotal,
    }),
  }),
  syncReview: sync.review,
  syncRequests: sync.requests,
  pool,
  gitSha: config.gitSha,
  logger,
  auth,
  brand,
  spa,
  docs,
  pagePreview: loadReportPreview(
    join(readSpaDir(process.env), "page-preview"),
    "page-preview.html",
  ),
  reportPreview: loadReportPreview(join(readSpaDir(process.env), "preview")),
  queries,
  teamAlerts,
  alertEditors: createAlertEditors({
    teams,
    pool: limiterPool,
    authorizer,
    baseUrl: config.publicBaseUrl,
  }),
  personalAlerts,
  alertPreview: createAlertPreview({
    ui,
    baseUrl: config.publicBaseUrl,
    alerts: alertService,
    personal: personalAlerts,
    teams: teamAlerts,
    catalog: catalogService,
    fields: { pool: limiterPool, authorizer },
    audit,
    reserve: (principal, cost) =>
      openReservedRead(limiter, principal, cost, queries),
  }),
  savedViews: createSavedViews({
    pool: limiterPool,
    audit,
    assistants: { authorizer, openPages: openPages(authorizer, pages) },
  }),
  resourceUsage: createResourceUsage({
    teams,
    pool: limiterPool,
    audit,
    visibility: usageVisibility,
  }),
  usageReport: createUsageReport({
    teams,
    pool: limiterPool,
    act,
    audit,
    visibility: usageVisibility,
  }),
  questions,
  pins: createPins({
    pool: limiterPool,
    audit,
    resolve: targetResolver,
    hidden: hiddenNumbers,
  }),
  recents,
  home: createHome({
    pool: limiterPool,
    audit,
    recents,
    resolve: targetResolver,
    catalog: catalogService,
    quality,
    numbers: teamNumbers,
  }),
  saved: createSaved({
    pool: limiterPool,
    audit,
    resolve: targetResolver,
    pages: {
      linkPages: pageService.linkPages,
      definition: (path) => pages.pages.find((page) => page.path === path),
    },
    ui,
  }),
  warehouseResources: createWarehouseResources({
    warehouse,
    pool: limiterPool,
    authorizer,
    audit,
    baseUrl: config.publicBaseUrl,
  }),
  secrets,
  notificationSettings: createNotificationSettings(
    limiterPool,
    audit,
    enabledNotifications,
    {
      rules: pages.alert_rules,
      gitSha: config.gitSha,
      datasets: catalog,
      catalog: catalogService,
      authorizer,
      apps: servedApps(pages),
      queries,
    },
  ),
  preferences: createPreferences({
    pool: limiterPool,
    authorizer,
    audit,
    defaultTheme: brand.defaultMode,
    askInSearch: askSettings,
  }),
  ...(askSettings !== null && {
    askLimits: createAskLimits({
      pool: limiterPool,
      authorizer,
      audit,
      baseUrl: config.publicBaseUrl,
      provider: askKey === null ? null : askSettings.provider,
    }),
    ask: createAsk({
      pool,
      authorizer,
      audit,
      logger,
      pages,
      view: askView,
      settings: askSettings,
      provider: askProvider,
      days: dataDays,
      pageRead: (only) =>
        createPageRead({
          pages: only,
          catalog: catalogService,
          queries,
          datasets: catalog,
          limiter,
        }),
    }),
  }),
  ...(config.anonymous !== null && {
    askPrepared: createPreparedAnswers({ view: askView, audit, limiter }),
  }),
  modelSql: createModelSqlService({
    pool,
    datasets: catalog,
    authorizer,
    audit,
    gitSha: config.gitSha,
    privateEnabled: publishModelSql === true,
    privateCompiledEnabled: publishCompiledModelSql === true,
    publicDemo: config.anonymous !== null,
  }),
  modelTests,
  catalog: catalogService,
  quality,
  search,
  reports: reportService,
  pageService,
  mapTiles: createMapTiles({ pool }),
  modelPreviews: createModelPreviews({
    ...services,
    gitSha: config.gitSha,
    allowAnonymous: config.anonymous !== null,
    maskingKey: maskingKey(config.authSecret),
  }),
  modelProfiles: createModelProfiles({
    ...services,
    gitSha: config.gitSha,
    allowAnonymous: config.anonymous !== null,
  }),
  pageExports: createPageExports({
    gitSha: config.gitSha,
    alertRules: pages.alert_rules,
    metricCatalog: catalogService,
    pool,
    weekStarts: queries.weekStarts,
    datasets: catalog,
    pageService,
    authorizer,
    audit,
    ui,
    pageMarkdown: createPageMarkdown({
      queries,
      catalog: catalogService,
      records: recordService,
      alerts: alertService,
      ui,
      brand,
      pageRead,
      logger,
    }),
  }),
  recordService,
  recordAdmission: createRecordAdmission({
    limiter: recordReadLimiter(limiterPool, config.recordReadsPerMinute),
    audit,
    types: pages.record_types,
  }),
  pagePreviews: createReportPreviews(
    {
      ...services,
      pool: previewPool,
      reports,
      anonymousLimits:
        auth.anonymousLimits?.storage ??
        databaseRateLimitStorage(countPool, logger),
      logger,
      limiter,
      gitSha: config.gitSha,
    },
    pagePreviewSource(
      pages,
      config.access.serviceAccounts.get("report_preview")?.roles ?? [],
    ),
  ),
  actionService,
  reportPreviews: createReportPreviews({
    ...services,
    pool: previewPool,
    anonymousLimits:
      auth.anonymousLimits?.storage ??
      databaseRateLimitStorage(countPool, logger),
    reports,
    logger,
    limiter,
    gitSha: config.gitSha,
  }),

  opsMetrics,
  ...ops.appDeps,
  opsUsage: createOpsUsage({
    pool: metricsPool,
    act: opsAction,
    monitoring,
    budgets,
    health: ops.appDeps.opsReads.health,
  }),
  serviceAccountKeys: createServiceAccountKeys({
    baseUrl: config.publicBaseUrl,
    pool,
    authorizer,
    audit,
    access: config.access,
  }),
  connections: createConnections({
    pool: limiterPool,
    access: config.access,
    act,
    details: (connections) => assistantConnections.all(connections),
  }),
  teamCuration,
  book: createBookService({
    days: dataDays,
    pages,
    pageService,
    catalog: catalogService,
    queries,
    teamCuration,
    audit,
    logger,
  }),
  auditRead: createAuditRead({
    pool: limiterPool,
    act,
    redactCuration: teamCuration.redact,
  }),
  accessManagement,
  metricOwners,
  assistantChoices,
  assistantRequests,
  assistantCalls: createAssistantCalls({
    requests: assistantRequests,
    access: assistantAccess,
    pool: limiterPool,
    audit,
    logger,
    actions: actionService,
    reads: appReads,
    calls: appReadCallLimiter(limiterPool, config.appReadsPerMinute),
    most: config.assistantTools,
  }),
  adminPeople: createAdminPeople({
    assistants: assistantConnections,
    assistantRights: createAssistantRights({
      pool: limiterPool,
      access: assistantAccess,
      roles: accessRoles.known,
    }),
    accessRoles,
    actionRights: createActionRights({
      pool: limiterPool,
      authorizer,
      catalog,
      pages,
    }),
    authorizer,
    adminActions,
    pausable: pausableCount(pausable),
    metricOwners,
    pool: limiterPool,
    access: config.access,
    act,
    logger,
    audit,
  }),
});

// Every interface: inside a container the proxy reaches the api from outside.
await auth.anonymousLimits?.ready.catch(refuseToStart);
await app.authenticate.ready.catch(refuseToStart);
// Which roles give a sensitive permission of an app, for the database to guard and
// record by. Until it is read the last reading stands, so a failure does not stop the
// start: it is asked again, and every access change reads it for itself.
const readSensitive = (): Promise<void> =>
  accessManagement.readSensitive().catch((error: unknown) => {
    logger.warn("sensitive permissions not read", {
      reason: error instanceof Error ? error.message : String(error),
    });
    setTimeout(() => void readSensitive(), 30_000).unref();
  });
await readSensitive();
// Today's compiled SQL is read back, and what a new definition, anfra or
// day changed is compiled again across anfra's processes, for at most 20 s,
// so the first readers after a deploy do not each wait on anfra; the rest
// go on behind readers. Each next day's SQL is then compiled before 00:00
// UTC. Every page's default read is compiled first, so a page nobody read
// under this definition is compiled too, and the pass is audited once. It
// never refuses to start.
// The pass is recorded once it settles, even when that is after the api
// serves.
await ops.warmCompiledSql({
  requests: () => plannedPages(),
  settled: (pass) => {
    recordPass(audit, { trigger: "boot", ...pass }).catch((error: unknown) => {
      logger.warn("compile ahead not audited", {
        error: error instanceof Error ? error.name : "unknown",
      });
    });
  },
});
// Then the trends' other metrics, which the api does not wait for, and all of
// it again after each catalog sync or publish, behind readers.
const pagesAhead = createCompilePagesAhead({
  planned: (at) => plannedPages(at, "all"),
  closedTrends: () => plannedPages(undefined, "closed_trends"),
  compile: (requests, stop) => ops.compilePlanned(requests, stop),
  compileTomorrow: (requests, stop) =>
    ops.compilePlannedTomorrow(requests, stop),
  trigger: () => passTrigger(limiterPool),
  audit,
  logger,
});
// The catalog graph is read now and about 2 s after each catalog change,
// such as a catalog sync, so a person's request rarely reads it whole. A
// failure is logged at most once a minute, the keeper waits longer before
// each next check, and requests read the graph themselves meanwhile.
let graphFailureLogged = 0;
const graphKeeper = keepCatalogGraphWarm(pool, (error) => {
  if (Date.now() - graphFailureLogged < 60_000) return;
  graphFailureLogged = Date.now();
  logger.warn("the catalog graph could not be read ahead; requests read it", {
    error: String(error),
  });
});
await graphKeeper.ready;
// The tag catalogs masking reads are read now for every served dataset (up to
// what the cache keeps, those readers used most recently first), and again when a catalog sync or a publish notifies that
// they changed (migration 0129), so a reader's first query does not read one
// whole. Masking still decides every query; a failure is logged at most once
// a minute and readers read them.
let tagFailureLogged = 0;
// The keeper's one listening connection has a pool of its own, so it takes
// no slot from the requests'. Its LISTEN and UNLISTEN have the main pool's
// deadlines, so a stalled server cannot hold the keeper or shutdown.
const tagListenerPool = databasePool({
  connectionString: config.databaseUrl,
  max: 1,
  connectionTimeoutMillis: 2_000,
  statement_timeout: 2_000,
  query_timeout: 2_100,
});
tagListenerPool.on("error", (error) => {
  logger.error("tag catalog listener connection failed", {
    error: String(error),
  });
});
const servedDatasets = await ops.recentDatasets(
  placementCacheCatalogs(catalog.names().length),
);
// Every query waits for its dataset's definitions, which anfra shows. The
// keeper reads them again after a catalog sync, and the ops runtime after
// anfra restarts; a failure leaves them to the dataset's first query.
const definitionsWarm = queries.warmDefinitions?.(servedDatasets);
definitionsWarm?.catch(() => undefined);
const tagKeeper = keepTagCatalogsWarm(queries, servedDatasets, {
  listener: () => tagListenerPool.connect(),
  failed: (error) => {
    if (Date.now() - tagFailureLogged < 60_000) return;
    tagFailureLogged = Date.now();
    logger.warn("the tag catalogs could not be read ahead; readers read them", {
      error: String(error),
    });
  },
});
await tagKeeper.ready;
// Today's kept plans are parsed and proved, and the definitions read, before
// the first reader comes: beside one, the parsing holds up that reader's
// sign-in and Postgres calls. It costs about 0.4 s of start, 2 s at most.
const proofWarm = warmPlanProofs(ops.takePreloadedSql());
await aheadOfListening([proofWarm.done, Promise.resolve(definitionsWarm)]);
const server = serve(
  {
    fetch: app.fetch,
    port: config.port,
    hostname: "0.0.0.0",
    serverOptions: config.anonymous === null ? {} : HTTP_TIMEOUTS,
  },
  (info) => {
    logger.info("listening", { port: info.port, git_sha: config.gitSha });
  },
);
// Warms every page for every reader shape now, then again whenever a publish,
// a catalog sync or a new UTC day changes what the kept answers hold.
answerWarmUp.start();
pagesAhead.start();
savedPrune.start();
// Tells the app database which of this container's secrets are set. A failure
// is logged and tried again, and no request waits for it.
const secretReporter = startSecretReport(pool, logger, () =>
  secretReport(config.projectRoot, config.gitSha, process.env),
);

function shutDown(signal: NodeJS.Signals): void {
  logger.info("shutting down", { signal });
  shuttingDown = true;
  // Stops starting warm reads now; the one in flight ends with the requests.
  const warmUpStopped = answerWarmUp.stop();
  const pagesAheadStopped = pagesAhead.stop();
  auth.anonymousLimits?.close();
  app.authenticate.close();
  // Stops taking connections and waits for the requests in flight, then
  // closes the pool; with nothing left open, the process exits on its own.
  server.close((error) => {
    if (error) {
      logger.error("server did not close cleanly", { error: String(error) });
      process.exitCode = 1;
    }
    Promise.all([
      warmUpStopped,
      pagesAheadStopped,
      secretReporter.stop(),
      graphKeeper.stop(),
      tagKeeper.stop(),
      proofWarm.stop(),
      alertChecks.stop(),
      actionReleases.stop(),
      assistantRequests.stop(),
      savedPrune.stop(),
      deliveryReconciliation.stop(),
      notificationDelivery.stop(),
    ])
      .finally(() => {
        eventLoop.close();
        return Promise.all([
          pool.end(),
          tagListenerPool.end(),
          queryResultPool.end(),
          auditPool.end(),
          limiterPool.end(),
          workPool.end(),
          countPool.end(),
          previewPool.end(),
          metricsPool.end(),
          ops.close(),
          sync.close(),
        ]);
      })
      .then(
        () => {
          logger.info("stopped");
        },
        (poolError: unknown) => {
          logger.error("database pool did not close cleanly", {
            error: String(poolError),
          });
          process.exitCode = 1;
        },
      );
  });
}

process.once("SIGTERM", shutDown);
process.once("SIGINT", shutDown);
