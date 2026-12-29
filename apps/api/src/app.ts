import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { withDecisionScope } from "./access/decision-scope.js";
import { teamAlertRoutes } from "./rest/team-alerts.js";
import { alertEditorRoutes } from "./rest/alert-editors.js";
import type { TeamAlerts } from "./services/team-alerts.js";
import type { AlertEditors } from "./services/alert-editors.js";
import { warehouseResourceRoutes } from "./rest/warehouse-resources.js";
import { askInSearchRoutes } from "./rest/ask-in-search.js";
import { askPreparedRoutes } from "./rest/ask-prepared.js";
import type { AskLimits } from "./ask/limits.js";
import type { PreparedAnswers } from "./ask/prepared.js";
import type { Ask } from "./ask/service.js";
import type { WarehouseResources } from "./services/warehouse-resources.js";
import { secretRoutes } from "./rest/secrets.js";
import type { Secrets } from "./services/secrets.js";
import { modelSqlRoutes } from "./rest/model-sql.js";
import { modelTestsRoutes } from "./rest/model-tests.js";
import type { createModelSqlService } from "./services/model-sql.js";
import type { createModelTestsService } from "./services/model-tests.js";
import { notificationSettingsRoutes } from "./rest/notification-settings.js";
import { personalAlertRoutes } from "./rest/personal-alerts.js";
import { pinRoutes } from "./rest/pins.js";
import { homeRoutes } from "./rest/home.js";
import type { Home } from "./services/home.js";
import type { Recents } from "./services/recents.js";
import { savedRoutes } from "./rest/saved.js";
import { savedViewRoutes } from "./rest/saved-views.js";
import { questionRoutes } from "./rest/questions.js";
import type { Questions } from "./services/questions.js";
import type { Pins } from "./services/pins.js";
import type { Saved } from "./services/saved.js";
import type { SavedViews } from "./services/saved-views.js";
import { usageRoutes } from "./rest/usage.js";
import { usageReportRoutes } from "./rest/usage-report.js";
import type { ResourceUsageService } from "./services/resource-usage.js";
import type { UsageReportService } from "./services/usage-report.js";
import type { createPersonalAlerts } from "./services/personal-alerts.js";
import type { createNotificationSettings } from "./services/notification-settings.js";
import { myMetricsRoutes } from "./rest/my-metrics.js";
import { goalsRoutes } from "./rest/goals.js";
import type { GoalsService } from "./services/goals.js";
import type { OpenedPages } from "./services/page-prefetch.js";
import type { PageRead } from "./services/page-read.js";
import type { MyMetrics } from "./services/my-metrics.js";
import { notificationRoutes } from "./rest/notifications.js";
import type {
  createAlertChecks,
  createNotifications,
} from "./services/alert-checks.js";
import type { MetricOwners } from "./services/metric-owners.js";
import { metricOwnersRoutes } from "./rest/metric-owners.js";
import {
  catalogDigest,
  catalogUi,
  type PageCatalog,
} from "./access/page-catalog.js";
import { syncRoutes } from "./rest/sync.js";
import { verifyRoutes } from "./rest/verify.js";
import type { SyncRequests } from "./services/sync-requests.js";
import { docsRoute, type DocsSite } from "./spa/docs.js";
import { inStaticSessionLookup } from "./auth/impersonation-session.js";
import { impersonationGuard } from "./auth/impersonation-guard.js";
import { ANONYMOUS_LIMITS } from "./config.js";
import { demoRefusal } from "./http/anonymous-limits.js";
import { deleteCookie, getCookie } from "hono/cookie";
import { getCookies } from "better-auth/cookies";
import { anonymousPrincipal } from "./access/anonymous.js";
import {
  anonymousMayReach,
  isPageExportRequest,
  isMetricRowsRequest,
  isPageReadRequest,
} from "./access/anonymous.js";
import type { AccessManagement } from "./services/access-management.js";
import type { TeamCuration } from "./services/team-curation.js";
import { curationRoutes } from "./rest/curation.js";
import {
  accessManagementRoutes,
  adminPeopleRoutes,
} from "./rest/admin-people.js";
import type { AdminPeople } from "./services/admin-people.js";
import type { AssistantCalls } from "./services/assistant-calls.js";
import { assistantChoiceRoutes } from "./rest/assistant-choices.js";
import { assistantRequestRoutes } from "./rest/assistant-requests.js";
import type { AssistantRequests } from "./services/assistant-requests.js";
import {
  type AssistantChoices,
  readAnswer,
} from "./services/assistant-choices.js";
import { opsReadRoutes } from "./ops/read-routes.js";
import { opsUsageRoutes } from "./rest/ops-usage.js";
import type { OpsUsage } from "./services/ops-usage.js";
import { opsChainRoutes } from "./ops/chain-routes.js";
import { opsJobRoutes } from "./ops/job-routes.js";
import type { OpsWork } from "./services/ops-work.js";
import type { OpsQueries } from "./services/ops-queries.js";
import type { OpsBudgets } from "./services/ops-budgets.js";
import type { OpsHealth } from "./services/ops-health.js";
import type { OpsChain } from "./services/ops-chain.js";
import type { OpsJobs } from "./services/ops-jobs.js";
import { createQueryResultLinks } from "./services/query-result-links.js";
import { downloadRoutes } from "./rest/downloads.js";
import type { Principal } from "./access/principal.js";
import { ANSWERED_FOR_HEADER, readerOf } from "./access/reader-shape.js";
import { type Context, Hono } from "hono";
import { routePath } from "hono/route";
import { getIP } from "better-auth/api";
import { HTTPException } from "hono/http-exception";
import type { Pool } from "pg";
import { connectionRoutes } from "./admin/connections.js";
import { adminRoutes } from "./admin/routes.js";
import type { AuditRead } from "./services/audit-read.js";
import type { Connections } from "./services/connections.js";
import type { ServiceAccountKeys } from "./services/service-account-keys.js";
import { type Auth, sessionCookieName } from "./auth/auth.js";
import {
  challenge,
  createAuthenticate,
  type publishedKeys,
  resourcesFor,
  sessionPerson,
} from "./auth/authenticate.js";
import { createCredentialHold } from "./auth/credential-hold.js";
import { checkChanges } from "./services/change-marks.js";
import type { ApiKeyRuntime } from "./auth/api-keys.js";
import {
  clientAddress,
  failureBucket,
  peerHopHeaders,
} from "./auth/client-address.js";
import { answerFailedPage, connectionFailedPage } from "./auth/access-parts.js";
import { readConsentRequest } from "./auth/consent.js";
import { GUEST_PREFIX } from "./auth/app-token.js";
import { guestAddress, guestOf } from "./auth/guest.js";
import {
  CONSENT_PAGE_HEADERS,
  consentPage,
  type ConsentRequest,
} from "./auth/consent-page.js";
import { describeError } from "./auth/database-errors.js";
import {
  deviceAnsweredPage,
  deviceEntryPage,
  deviceReviewPage,
} from "./auth/device-page.js";
import { field, normalizeUserCode, RESTRICTED_SCOPES } from "./auth/oauth.js";
import { APPS_USE_SCOPE } from "./auth/requested-scope.js";
import { AUTH_BASE_PATH, servedAuthRoutes } from "./auth/routes.js";
import { uniformClientRefusal } from "./auth/service-accounts.js";
import {
  authorizeReturn,
  DEVICE_PAGE,
  SIGNED_IN_PAGE,
  signInLanding,
  inOrder,
  PASSWORD_OPTION,
  SIGN_IN_PAGE_HEADERS,
  refusalSentence,
  signInPage,
} from "./auth/sign-in-page.js";
import {
  LINK_UNUSABLE,
  linkEmail,
  PASSWORD_SET_PATH,
  PASSWORD_SIGN_IN_PATH,
  readLinkToken,
  WRONG_PASSWORD,
} from "./auth/password.js";
import {
  SET_PASSWORD_PAGE,
  SET_PASSWORD_PAGE_HEADERS,
  setPasswordPage,
} from "./auth/password-page.js";
import { type Brand, DEFAULT_BRAND } from "./brand/load.js";
import { pageBrand } from "./brand/page.js";
import { brandRoutes, publicFontPaths } from "./brand/routes.js";
import { bodyLimit } from "./http/body-limit.js";
import { MAX_URL_LENGTH } from "./http/url-limit.js";
import { createGate, asksForPage, signInRedirect } from "./http/gate.js";
import { originCheck } from "./http/origin-check.js";
import { clearOldCookies } from "./http/old-cookies.js";
import { plainCookieHeader } from "./http/cookie-header.js";
import { compression } from "./http/compression.js";
import { declaredAppCors, declaresOrigin } from "./http/cors.js";
import { GENERATION_HEADER, generationOf } from "./services/answer-version.js";
import { bearerCredential, isCrossSite } from "./http/same-origin.js";
import {
  AUTHORIZATION_SERVER_METADATA_PATH,
  MCP_PATH,
  WELL_KNOWN_PROTECTED_RESOURCE,
} from "./http/public-paths.js";
import { asRateLimited } from "./http/rate-limited.js";
import { requestLog } from "./http/request-log.js";
import { requestTiming, timed, timeEveryMiddleware } from "./http/timing.js";
import { securityHeaders } from "./http/security-headers.js";
import type { Logger } from "./log.js";
import { mcpEndpoint, refuseForeignOrigin } from "./mcp/endpoint.js";
import { protectedResourceMetadata } from "./mcp/metadata.js";
import { serverInfo } from "./mcp/server-info.js";
import {
  openPrepaidRead,
  ServiceError,
  type QueryService,
} from "./services/query.js";
import { meRoutes } from "./rest/me.js";
import { contractRoutes } from "./rest/contract.js";
import type { createPreferences } from "./services/preferences.js";
import { catalogRoutes } from "./rest/catalog.js";
import { qualityRoutes } from "./rest/quality.js";
import type { QualityService } from "./services/quality.js";
import { metricRowsRoutes } from "./rest/metric-rows.js";
import { metricValuesRoutes } from "./rest/metric-values.js";
import {
  createMetricValuesService,
  rolesFromPalette,
} from "./services/metric-values.js";
import { queryRoutes } from "./rest/query.js";
import { queryResultRoutes } from "./rest/query-results.js";
import { alertRoutes } from "./rest/alerts.js";
import { alertPreviewRoutes } from "./rest/alert-preview.js";
import type { AlertPreviewService } from "./services/alert-preview.js";
import type { createAlertService } from "./services/alerts.js";
import { createPageExportRender } from "./auth/page-export-render.js";
import {
  pageExportRoutes,
  pageExportRenderRoutes,
} from "./rest/page-exports.js";
import type { PageExports } from "./services/page-exports.js";
import { pageRoutes } from "./rest/pages.js";
import { actionRoutes } from "./rest/actions.js";
import type { ActionService } from "./services/actions.js";
import { recordRoutes } from "./rest/records.js";
import { appRoutes } from "./rest/apps.js";
import type { AppReads } from "./services/app-reads.js";
import type { AppWork } from "./services/app-work.js";
import { type Apps, ownBrowserSession } from "./services/apps.js";
import { reportRoutes } from "./rest/reports.js";
import { reportPreviewRoutes } from "./rest/report-previews.js";
import type { createReportPreviews } from "./services/report-previews.js";
import { answer } from "./admin/routes.js";
import {
  isAssetRequest,
  isScreenPath,
  NO_SPA,
  type Spa,
  spaRoutes,
} from "./spa/spa.js";
import type { CatalogService } from "./services/catalog.js";
import type { createSearchService } from "./services/search.js";
import type { createPageService } from "./services/pages.js";
import type { RecordAdmission, RecordService } from "./services/records.js";
import type { createReportService } from "./services/reports.js";
import { VERSION } from "./version.js";
import { signedInPage } from "./auth/signed-in-page.js";
import { reportFrameRoutes, reportFramePolicy } from "./spa/report-frame.js";
import { navFramePolicy, navFrameRoutes } from "./spa/nav-frame.js";
import { reportPreviewHostRoutes } from "./spa/report-preview.js";
import { metricsRoutes } from "./ops/metrics-routes.js";
import type { OpsMetrics } from "./services/ops-metrics.js";
import { mapTileRoutes } from "./rest/map-tiles.js";
import type { MapTiles } from "./services/map-tiles.js";
import { isMapTileRequest } from "./access/map-tile-path.js";
import { createTileAnswers } from "./http/anonymous-tiles.js";
import { modelPreviewRoutes } from "./rest/model-previews.js";
import { bookRoutes, metricExplainRoutes } from "./rest/book.js";
import type { BookService } from "./services/book.js";
import type { DataDaysReader } from "./services/clock-days.js";
import { createMetricExplain } from "./services/metric-explain.js";
import { createMetricRows } from "./services/metric-rows.js";
import type { RowsChoice } from "./services/metric-rows-choice.js";
import type { RateLimiter } from "./services/rate-limit.js";
import { modelProfileRoutes } from "./rest/model-profiles.js";
import type { createModelProfiles } from "./services/model-profiles.js";
import type { createModelPreviews } from "./services/model-previews.js";

export type AppDeps = {
  /** The query service's own limiter: the rows behind a number pay it once a click. */
  queryLimiter?: RateLimiter;
  /** The columns the project chose for a list of rows; main.ts builds it. */
  rowsChoice?: RowsChoice;
  myMetrics?: MyMetrics;
  goals?: GoalsService;
  pages?: PageCatalog;
  /** Read once at start from the folder mb build baked (brand/load.ts). Left out, the product's own name and no files. */
  brand?: Brand;
  /** Connected as api_rw, the api's only database role. */
  pool: Pool;
  gitSha: string;
  logger: Logger;
  /** createAuth's, on the same pool. */
  auth: Auth;
  /** The days a page's periods and changes follow; main.ts builds it. Without it, those of the clock in UTC. */
  days?: DataDaysReader;
  /** The service layer the /api/v1 and MCP adapters call; main.ts builds it. */
  queries?: QueryService;
  preferences?: ReturnType<typeof createPreferences>;
  warehouseResources?: WarehouseResources;
  /** Present only where the project turns Ask AI in search on. */
  askLimits?: AskLimits;
  /** Set together with askLimits. */
  ask?: Ask;
  /** Present only where the project is open without a sign-in. */
  askPrepared?: PreparedAnswers;
  /** What the containers report of their secrets; main.ts builds it. */
  secrets?: Pick<Secrets, "list" | "hints">;
  notificationSettings?: ReturnType<typeof createNotificationSettings>;
  teamAlerts?: TeamAlerts;
  alertEditors?: AlertEditors;
  personalAlerts?: ReturnType<typeof createPersonalAlerts>;
  /** Preview and trend of an alert rule (POST /api/v1/alerts/preview). */
  alertPreview?: AlertPreviewService;
  savedViews?: SavedViews;
  /** Reads of resources, counts only (GET /api/v1/usage); main.ts builds it. */
  resourceUsage?: ResourceUsageService;
  /** The admins' Usage report (GET /api/v1/admin/usage); main.ts builds it. */
  usageReport?: UsageReportService;
  questions?: Questions;
  pins?: Pins;
  /** What a person last opened, for the home's Recent; main.ts builds it. */
  recents?: Recents;
  /** The home's personal sections and preferences; main.ts builds it. */
  home?: Home;
  saved?: Saved;
  catalog?: CatalogService;
  modelSql?: ReturnType<typeof createModelSqlService>;
  modelTests?: ReturnType<typeof createModelTestsService>;
  /** Reads the quality score the runner wrote; main.ts builds it. */
  quality?: QualityService;
  mapTiles?: MapTiles;
  modelPreviews?: ReturnType<typeof createModelPreviews>;
  modelProfiles?: ReturnType<typeof createModelProfiles>;
  search?: ReturnType<typeof createSearchService>;
  reports?: ReturnType<typeof createReportService>;
  alertChecks?: ReturnType<typeof createAlertChecks>;
  notifications?: ReturnType<typeof createNotifications>;
  alertService?: Pick<ReturnType<typeof createAlertService>, "evaluate">;
  pageExports?: PageExports;
  pageService?: ReturnType<typeof createPageService>;
  /** POST /api/v1/pages/{path}/read: a page's data, planned and streamed. */
  pageRead?: PageRead;
  openedPages?: OpenedPages;
  recordService?: RecordService;
  /** Counts what a person's own browser reads of records; main.ts builds it. */
  recordAdmission?: RecordAdmission;
  actionService?: ActionService;
  /** The project's apps with a backend of their own; main.ts builds it when apps/ has one. */
  apps?: Apps;
  /** The reads an app's file declares; served with `apps`. */
  appReads?: AppReads;
  /** What waits for people in the apps, and who holds what in one; served with `apps`. */
  appWork?: AppWork;
  /** The provider's public keys, when the runtime reads them elsewhere too. */
  signingKeys?: ReturnType<typeof publishedKeys>;
  reportPreviews?: ReturnType<typeof createReportPreviews>;
  pagePreviews?: ReturnType<typeof createReportPreviews>;
  pagePreview?: Spa;
  previewResponseDeadlineMs?: number;
  /** Adds and revokes service account keys, behind /api/v1/admin; main.ts builds it. */
  serviceAccountKeys?: ServiceAccountKeys;
  /** Lists and revokes connections, behind /api/v1/admin; main.ts builds it. */
  connections?: Connections;
  adminPeople?: AdminPeople;
  /** What a person lets each connected assistant do; absent, the consent page asks nothing of it. */
  assistantChoices?: AssistantChoices;
  /** What assistants ask of people, and their answers. */
  assistantRequests?: Pick<
    AssistantRequests,
    "read" | "mine" | "approve" | "decline"
  >;
  /** The project's own tools for a person's assistant; absent, the connector has none. */
  assistantCalls?: AssistantCalls;
  accessManagement?: AccessManagement;
  metricOwners?: MetricOwners;
  teamCuration?: TeamCuration;
  /** The Metrics Book's overview and area pages (services/book.ts); main.ts builds it. */
  book?: BookService;
  /** Reads the audit log, behind /api/v1/admin; main.ts builds it. */
  auditRead?: AuditRead;
  /** Looks up and counts API keys on the pool with a deadline (main.ts). Left out, no API key is taken. */
  apiKeys?: ApiKeyRuntime;
  /** The built SPA, read once at start (spa/spa.ts). Left out, its screens answer 404. */
  spa?: Spa;
  docs?: DocsSite | null;
  reportPreview?: Spa;
  opsMetrics?: OpsMetrics;
  opsUsage?: OpsUsage;
  opsReads?: {
    work: OpsWork;
    queries: OpsQueries;
    budgets: OpsBudgets;
    health: OpsHealth;
  };
  opsJobs?: OpsJobs;
  opsChain?: OpsChain;
  syncRequests?: SyncRequests;
  syncReview?: Parameters<typeof verifyRoutes>[2];
  engineHealth?: () => Promise<{ ok: boolean }>;
  databaseHealth?: () => Promise<{ ok: boolean }>;
};

export type AppEnv = {
  Variables: {
    requestId: string;
    /** When the request came, before its credential was read. */
    arrivedAt: Date;
    principal: Principal;
    auditPrincipal: Principal;
    previewAudited: boolean;
    impersonationPrincipal?: Principal;
    /** Whom this request's answer was read for (access/reader-shape.ts). */
    answeredFor?: string;
    /** A refusal of 500 or more this request answered, which the request log explains. */
    refusal?: ServiceError;
  };
};

export { MAX_URL_LENGTH };
export const MAX_BODY_BYTES = 1024 * 1024;
const PREVIEW_REFUSALS: Partial<Record<number, string>> = {
  400: "invalid_input",
  401: "unauthorized",
  403: "forbidden",
  413: "invalid_input",
  414: "invalid_input",
  429: "rate_limited",
  500: "unavailable",
  503: "unavailable",
};

export function createApp(
  deps: AppDeps,
): Hono<AppEnv> & { authenticate: ReturnType<typeof createAuthenticate> } {
  const app = new Hono<AppEnv>();
  const resources = resourcesFor(
    deps.auth.baseUrl,
    deps.auth.anonymous === null,
  );
  const links = createQueryResultLinks({
    pool: deps.auth.deadlinePool,
    auth: deps.auth,
  });
  // A person's verified credential is held while nothing it was checked
  // against changes (auth/credential-hold.ts).
  const credentials = createAuthenticate(
    deps.auth,
    deps.apiKeys ?? null,
    createCredentialHold((earlier) =>
      checkChanges(deps.auth.deadlinePool, "auth", earlier),
    ),
    deps.signingKeys,
  );
  // Resolving a credential is the request's auth time (http/timing.ts).
  // Every answer names whom it was read for, the principal a route resolved.
  const authenticate = Object.assign(
    async (...input: Parameters<typeof credentials>) => {
      const principal = await timed("auth", () => credentials(...input));
      input[0].set("answeredFor", readerOf(principal));
      return principal;
    },
    { ready: credentials.ready, close: credentials.close },
  );
  const catalog =
    deps.reports === undefined
      ? deps.catalog
      : deps.catalog?.withReports(deps.reports);
  const search =
    deps.reports === undefined
      ? deps.search
      : deps.search?.withReports(deps.reports);
  const brand = deps.brand ?? DEFAULT_BRAND;
  const shown = pageBrand(brand, deps.auth.baseUrl);
  // What the project's web app serves (catalogUi is the one fallback).
  const ui = catalogUi(deps.pages);
  const isScreen = (path: string) => isScreenPath(path, ui);
  const signInHeaders = {
    ...SIGN_IN_PAGE_HEADERS,
    "Content-Security-Policy": shown.signInContentSecurityPolicy,
  };
  const consentHeaders = {
    ...CONSENT_PAGE_HEADERS,
    "Content-Security-Policy": shown.contentSecurityPolicy,
  };
  // The sign-in page's policy, and its form posts to this site alone: the
  // answer redirects to /sign-in. The sign-in and consent forms cannot take
  // form-action, since their answers redirect to a provider or to an OAuth
  // client's redirect URI, which browsers check against it.
  const setPasswordHeaders = {
    ...SET_PASSWORD_PAGE_HEADERS,
    "Content-Security-Policy": `${shown.signInContentSecurityPolicy}; form-action 'self'`,
  };
  // The options the sign-in page shows, the password form among them when
  // stack.yml declares it, in the declared order.
  const signInOptions = (context: Awaited<(typeof deps.auth)["$context"]>) =>
    inOrder(
      [
        ...context.socialProviders,
        ...(deps.auth.password ? [PASSWORD_OPTION] : []),
      ],
      deps.auth.signInOrder,
    );

  // Better Auth's 429 answers in the api's own words, with Retry-After.
  const authHandler = async (request: Request) =>
    asRateLimited(await deps.auth.handler(request));

  // Where each request's time goes, and a signed-in caller's Server-Timing
  // header (docs/decisions/request_timing.md). Outermost, so the total starts
  // at the first middleware, and each middleware added after it is timed.
  app.use(requestTiming((c) => routePath(c, -1)));
  timeEveryMiddleware(app);
  // Before anything reads a cookie: the checks here and Better Auth read the
  // header with two parsers, which must find the same cookies in it.
  app.use(plainCookieHeader(deps.auth.baseUrl));
  // Every text answer is compressed for a client that accepts it, around
  // every other middleware so each reads and writes the plain body
  // (http/compression.ts).
  app.use(compression());
  // The browser's headers first, so every answer carries them, a refusal or a
  // 404 too. The log next, so a request turned away is logged. Then the
  // limits, so no route, Better Auth included, reads a longer URL or body, and
  // the origin check, before a body from another site is read. The origin
  // check itself reads at most 16 KiB of a copy of a declared app's token or
  // revocation form, for its client_id (http/origin-check.ts). Static docs
  // precede the gate; public-paths_security_test.ts checks every route.
  // Each request asks Cerbos each question once (access/decision-scope.ts).
  app.use((_c, next) => withDecisionScope(next));
  app.use(
    securityHeaders(
      deps.docs?.contentSecurityPolicy,
      reportFramePolicy(deps.auth.baseUrl),
      deps.apps?.origins,
      navFramePolicy(deps.auth.baseUrl, deps.brand ?? DEFAULT_BRAND),
    ),
  );
  if (deps.auth.baseUrl.protocol === "https:") app.use(clearOldCookies());
  app.use(async (c, next) => {
    if (
      c.req.path.startsWith("/api/v1/") ||
      c.req.path === "/page-preview" ||
      c.req.path === "/kit-preview" ||
      c.req.path.startsWith("/page-preview/assets/") ||
      c.req.path === "/app-preview" ||
      c.req.path.startsWith("/app-preview/") ||
      c.req.path === "/report-preview" ||
      c.req.path === "/report-preview-frame" ||
      c.req.path.startsWith("/report-preview/assets/")
    )
      c.header("cache-control", "no-store");
    await next();
  });
  // Which api generation answered, on every /api/v1 answer, a refusal and a
  // page that does not exist included: a tab opened before a deploy learns of
  // the new generation from its next request, not from its next poll. Set
  // after the route, as the one below, so no answer escapes it.
  const generation = generationOf(
    deps.pages === undefined ? "" : catalogDigest(deps.pages),
  );
  app.use(async (c, next) => {
    await next();
    if (c.req.path.startsWith("/api/v1/"))
      c.header(GENERATION_HEADER, generation);
  });
  // Whom an /api/v1 answer was read for, once its route has resolved that: a
  // browser tab keeps answers for one reader only (access/reader-shape.ts).
  // On every path, as the middleware above: a path here would add a route.
  app.use(async (c, next) => {
    await next();
    const reader = c.var.answeredFor;
    if (reader !== undefined && c.req.path.startsWith("/api/v1/"))
      c.header(ANSWERED_FOR_HEADER, reader);
  });
  const observe = deps.opsMetrics?.observe;
  app.use(
    requestLog(
      deps.logger,
      observe === undefined
        ? undefined
        : async (request, response) => {
            const path = new URL(request.url).pathname;
            if (path.startsWith(`${AUTH_BASE_PATH}/`)) {
              const served = servedAuthRoutes(await deps.auth.$context);
              if (
                !served.has(
                  `${request.method} ${path.slice(AUTH_BASE_PATH.length)}`,
                )
              )
                return;
            }
            await observe(request, response);
          },
    ),
  );
  // CORS for the origins of the project's declared apps (access/apps.yml),
  // on /api/v1, the token and revocation endpoints and the authorization
  // server metadata only, for an app's own token or client_id, after the log
  // so a preflight is logged, and around every limit and check, so a refusal
  // carries it too and the app can read why. It decides once the route has
  // answered and reads no body itself: the origin check reads the client_id.
  const declaredApps = () => deps.auth.access.apps;
  app.use(declaredAppCors(declaredApps, sessionCookieName(deps.auth)));
  // Capture refusals made before the route, including the credential gate.
  const previews = deps.reportPreviews;
  for (const [previews, pattern] of [
    [deps.reportPreviews, /^\/api\/v1\/reports\/(.+\.html)\/preview$/u],
    [deps.pagePreviews, /^\/api\/v1\/pages\/(.+)\/preview$/u],
  ] as const) {
    if (previews !== undefined)
      app.use(async (c, next) => {
        c.res = await answer(c, async () => {
          const path = pattern.exec(c.req.path)?.[1];
          await next();
          const status = c.res.status;
          const refusal = PREVIEW_REFUSALS[status];
          if (
            path !== undefined &&
            refusal !== undefined &&
            ["GET", "HEAD"].includes(c.req.method) &&
            !c.get("previewAudited")
          ) {
            const variables: Partial<AppEnv["Variables"]> = c.var;
            const principal = variables.principal ?? variables.auditPrincipal;
            const verified =
              principal !== undefined && principal.kind !== "anonymous";
            const address = verified
              ? undefined
              : failureBucket(
                  clientAddress(c, (await deps.auth.$context).options),
                );
            await previews
              .recordRefusal(
                principal ??
                  (deps.auth.anonymous === null
                    ? undefined
                    : {
                        ...anonymousPrincipal(deps.auth.anonymous, "api"),
                        id: "unverified-preview",
                      }),
                path,
                c.get("requestId"),
                refusal,
                address,
              )
              .catch((error: unknown) => {
                if (
                  error instanceof ServiceError &&
                  error.retryAfter !== undefined
                )
                  c.header("Retry-After", String(error.retryAfter));
                throw error;
              });
          }
          return c.res;
        });
      });
  }
  app.use(async (c, next) => {
    if (c.req.url.length > MAX_URL_LENGTH)
      return c.json({ error: "uri_too_long" }, 414);
    return next();
  });
  app.use(
    originCheck(
      deps.auth.baseUrl.origin,
      sessionCookieName(deps.auth),
      declaredApps,
    ),
  );
  const body = bodyLimit(MAX_BODY_BYTES);
  app.use(impersonationGuard(deps.auth, body, ui));
  const anonymous = deps.auth.anonymous;
  if (anonymous !== null)
    app.use(async (c, next) => {
      // Static routes verify signed sessions themselves, including
      // impersonation. Any other cookie is no session, so its request is
      // charged like every anonymous one.
      if (
        inStaticSessionLookup() &&
        c.req.header("authorization") === undefined &&
        getCookie(c, sessionCookieName(deps.auth)) !== undefined
      )
        return next();
      c.res = await answer(c, async () => {
        await authenticate.ready;
        const hasCredential =
          c.req.header("authorization") !== undefined ||
          getCookie(c, sessionCookieName(deps.auth)) !== undefined;
        if (hasCredential) {
          const refund = deps.auth.anonymousLimits?.credentialAttempt(
            failureBucket(clientAddress(c, (await deps.auth.$context).options)),
          );
          if (refund === undefined)
            throw new Error("Anonymous access needs its admission limits");
          if (
            c.req.method === "POST" &&
            c.req.path === "/api/v1/page-export-render/exchange" &&
            /^Bearer mb_pg_/u.test(c.req.header("authorization") ?? "")
          ) {
            await next();
            if (c.res.status === 200) refund();
            return c.res;
          }
          const principal = await authenticate(
            c,
            c.req.path === MCP_PATH ? resources.mcp : resources.api,
          ).catch((error: unknown) => {
            const variables: Partial<AppEnv["Variables"]> = c.var;
            if (variables.auditPrincipal?.kind === "service_account") refund();
            if (error instanceof HTTPException && error.status === 401) {
              const redirect = isScreen(c.req.path) && asksForPage(c);
              const response = redirect
                ? signInRedirect(c)
                : error.getResponse();
              if (c.req.header("authorization") === undefined) {
                const cookie = getCookies(deps.auth.options).sessionToken;
                deleteCookie(c, cookie.name, cookie.attributes);
              }
              throw new HTTPException(redirect ? 302 : 401, {
                res: c.newResponse(response.body, response),
              });
            }
            throw error;
          });
          c.set("principal", principal);
          if (principal.kind !== "anonymous") refund();
        }
        if (!hasCredential || c.get("principal").kind === "anonymous") {
          const limits = deps.auth.anonymousLimits;
          if (limits === null)
            throw new Error("Anonymous access needs its admission limits");
          // The build's hashed files and the map's tiles have their own
          // allowance, so a rich page's assets leave the request allowance to
          // screens and data.
          limits.take(
            failureBucket(clientAddress(c, (await deps.auth.$context).options)),
            isAssetRequest(c.req.method, c.req.path) ||
              isMapTileRequest(c.req.method, c.req.path)
              ? "assets"
              : "requests",
          );
          if (
            !hasCredential &&
            anonymousMayReach(
              c.req.method,
              c.req.path,
              deps.auth.guestApps,
              deps.auth.guestActions,
            )
          )
            c.set("principal", anonymousPrincipal(anonymous, "api"));
        }
        await next();
        return c.res;
      });
    });
  app.use(MCP_PATH, refuseForeignOrigin(new URL(resources.mcp.url).origin));
  const tileAnswers = createTileAnswers();
  app.use(async (c, next) => {
    const variables: Partial<AppEnv["Variables"]> = c.var;
    const principal = variables.principal;
    if (
      anonymous === null ||
      (principal !== undefined && principal.kind !== "anonymous")
    )
      return body(c, next);
    return answer(c, async () => {
      const limits = deps.auth.anonymousLimits;
      if (limits === null)
        throw new Error("Anonymous access needs its admission limits");
      const address = failureBucket(
        clientAddress(c, (await deps.auth.$context).options),
      );
      // A map view's burst of tiles would fill the admission queue. Each is
      // one key read, held to two at once by its own service, and its answer
      // is held by tileAnswers until it has been sent.
      const tile =
        principal?.kind === "anonymous" &&
        isMapTileRequest(c.req.method, c.req.path);
      const data =
        (principal?.kind === "anonymous" &&
          c.req.path.startsWith("/api/") &&
          !tile) ||
        c.req.path.startsWith(`${AUTH_BASE_PATH}/`);
      const query =
        c.req.path === "/api/v1/query" ||
        isPageExportRequest(c.req.method, c.req.path) ||
        isPageReadRequest(c.req.method, c.req.path) ||
        isMetricRowsRequest(c.req.method, c.req.path) ||
        /^\/api\/v1\/metrics\/[^/]+\/values$/.test(c.req.path) ||
        /^\/api\/v1\/metrics\/[^/]+\/[^/]+\/(?:bridge|drivers)$/.test(
          c.req.path,
        );
      if (query) limits.take(address, "queries");
      if (data) limits.checkCapacity(address);
      if (data && c.req.path.endsWith(".csv")) limits.take(address, "csv");
      if (c.req.raw.body !== null)
        await limits.readBody(address, async () => {
          await body(c, async () => {});
        });
      const work = async () => {
        await next();
        return c.res;
      };
      if (tile) return tileAnswers.send(c.env, address, c.req.raw.signal, work);
      return data ? limits.run(address, query, c.req.raw.signal, work) : work();
    });
  });
  if (deps.auth.anonymous !== null)
    app.use(MCP_PATH, async (c, next) => {
      if (c.req.method === "POST" && c.get("principal").kind === "anonymous") {
        let batch: unknown;
        try {
          batch = await c.req.raw.clone().json();
        } catch (error) {
          if (error instanceof SyntaxError) return next();
          throw error;
        }
        if (Array.isArray(batch) && batch.length > ANONYMOUS_LIMITS.mcpBatch)
          return answer(c, () =>
            Promise.reject(
              demoRefusal(
                "demo_busy",
                batch.length,
                `Anonymous MCP batches have at most ${String(ANONYMOUS_LIMITS.mcpBatch)} items.`,
              ),
            ),
          );
      }
      return next();
    });
  app.use(async (c, next) => {
    if (/^Bearer mb_pr_/i.test(c.req.header("authorization") ?? ""))
      c.set("principal", await authenticate(c, resources.api));
    return next();
  });
  app.route("/", docsRoute(deps.docs ?? null));
  app.use(
    createGate(
      sessionCookieName(deps.auth),
      new Map([[MCP_PATH, challenge(resources.mcp)]]),
      isScreen,
      (method, path) =>
        deps.auth.anonymous !== null &&
        anonymousMayReach(
          method,
          path,
          deps.auth.guestApps,
          deps.auth.guestActions,
        ),
      publicFontPaths(brand),
    ),
  );

  // A client that meets the connector's 401 reads this to find the
  // authorization server (RFC 9728). The 401's challenge names this path.
  app.get(
    `${WELL_KNOWN_PROTECTED_RESOURCE}${MCP_PATH}`,
    protectedResourceMetadata(deps.auth.baseUrl, resources.mcp),
  );

  // The brand's files, public because the sign-in page shows them before a
  // session. Each path is named in public-paths.ts.
  const appOrigins: ReadonlySet<string> = new Set(deps.apps?.origins);
  app.route(
    "/",
    brandRoutes(
      brand,
      (origin) =>
        appOrigins.has(origin) || declaresOrigin(declaredApps(), origin),
    ),
  );

  const { queryLimiter } = deps;
  const metricRows =
    catalog !== undefined &&
    deps.queries !== undefined &&
    queryLimiter !== undefined
      ? createMetricRows({
          catalog,
          queries: deps.queries,
          links,
          ...(deps.rowsChoice && { choice: deps.rowsChoice }),
          openRead: (principal) =>
            openPrepaidRead(queryLimiter, principal, true),
        })
      : undefined;

  // Behind the gate, and checks its own credential: a Bearer access token.
  app.all(
    MCP_PATH,
    mcpEndpoint(
      authenticate,
      resources.mcp,
      catalog !== undefined &&
        search !== undefined &&
        deps.queries !== undefined &&
        deps.reports !== undefined
        ? {
            catalog,
            search,
            queries: deps.queries,
            links,
            reports: deps.reports,
            ...(metricRows && { metricRows }),
            pageExports: deps.pageExports,
            book: deps.book,
            myMetrics: deps.myMetrics,
            goals: deps.goals,
            personalAlerts: deps.personalAlerts,
            questions: deps.questions,
            syncRequests: deps.syncRequests,
            recordService: deps.recordService,
            assistantCalls: deps.assistantCalls,
            logger: deps.logger,
            info: serverInfo(brand, deps.auth.baseUrl),
          }
        : serverInfo(brand, deps.auth.baseUrl),
    ),
  );

  // Each route checks its own credential, a person's token or session, and the
  // service asks Cerbos for the admin action and writes the audit rows.
  const crossSite = (c: Context) =>
    cookieCrossSiteRefusal(c, "An admin request can only be made");
  if (deps.serviceAccountKeys !== undefined)
    app.route(
      "/api/v1/admin",
      adminRoutes(
        authenticate,
        resources.api,
        deps.serviceAccountKeys,
        crossSite,
      ),
    );
  app.route(
    "/api/v1/admin",
    connectionRoutes(
      authenticate,
      resources.api,
      { connections: deps.connections, audit: deps.auditRead },
      crossSite,
    ),
  );

  if (deps.metricOwners !== undefined)
    app.route(
      "/api/v1",
      metricOwnersRoutes(
        authenticate,
        resources.api,
        deps.metricOwners,
        crossSite,
      ),
    );
  if (deps.teamCuration !== undefined)
    app.route(
      "/api/v1",
      curationRoutes(
        authenticate,
        resources.api,
        deps.teamCuration,
        crossSite,
        deps.home,
      ),
    );
  if (deps.accessManagement !== undefined)
    app.route(
      "/api/v1",
      accessManagementRoutes(
        authenticate,
        resources.api,
        deps.accessManagement,
        crossSite,
      ),
    );

  if (deps.adminPeople !== undefined)
    app.route(
      "/api/v1",
      adminPeopleRoutes(
        authenticate,
        resources.api,
        deps.adminPeople,
        crossSite,
      ),
    );

  if (deps.assistantRequests !== undefined)
    app.route(
      "/api/v1",
      assistantRequestRoutes(
        authenticate,
        resources.api,
        deps.assistantRequests,
        crossSite,
      ),
    );
  if (deps.assistantChoices !== undefined)
    app.route(
      "/api/v1",
      assistantChoiceRoutes(
        authenticate,
        resources.api,
        deps.assistantChoices,
        crossSite,
      ),
    );
  if (deps.teamAlerts)
    app.route(
      "/api/v1",
      teamAlertRoutes(authenticate, resources.api, deps.teamAlerts, crossSite),
    );
  if (deps.alertEditors)
    app.route(
      "/api/v1",
      alertEditorRoutes(
        authenticate,
        resources.api,
        deps.alertEditors,
        crossSite,
      ),
    );
  if (deps.personalAlerts)
    app.route(
      "/api/v1",
      personalAlertRoutes(
        authenticate,
        resources.api,
        deps.personalAlerts,
        crossSite,
        deps.teamAlerts,
      ),
    );

  if (deps.resourceUsage !== undefined)
    app.route(
      "/api/v1",
      usageRoutes(authenticate, resources.api, deps.resourceUsage),
    );
  if (deps.usageReport !== undefined)
    app.route(
      "/api/v1/admin",
      usageReportRoutes(
        authenticate,
        resources.api,
        deps.usageReport,
        crossSite,
      ),
    );

  if (deps.savedViews)
    app.route(
      "/api/v1",
      savedViewRoutes(authenticate, resources.api, deps.savedViews, crossSite),
    );

  if (deps.questions)
    app.route(
      "/api/v1",
      questionRoutes(authenticate, resources.api, deps.questions, crossSite),
    );
  if (deps.pins)
    app.route(
      "/api/v1",
      pinRoutes(authenticate, resources.api, deps.pins, crossSite),
    );
  if (deps.recents && deps.home)
    app.route(
      "/api/v1",
      homeRoutes(
        authenticate,
        resources.api,
        deps.recents,
        deps.home,
        crossSite,
      ),
    );
  if (deps.saved)
    app.route(
      "/api/v1",
      savedRoutes(authenticate, resources.api, deps.saved, crossSite),
    );

  if (deps.warehouseResources)
    app.route(
      "/api/v1",
      warehouseResourceRoutes(
        authenticate,
        resources.api,
        deps.warehouseResources,
        crossSite,
      ),
    );
  if (deps.askLimits !== undefined && deps.ask !== undefined)
    app.route(
      "/api/v1",
      askInSearchRoutes(
        authenticate,
        resources.api,
        deps.askLimits,
        crossSite,
        deps.ask,
      ),
    );
  if (deps.askPrepared !== undefined)
    app.route(
      "/api/v1",
      askPreparedRoutes(authenticate, resources.api, deps.askPrepared),
    );
  if (deps.secrets)
    app.route(
      "/api/v1/admin",
      secretRoutes(authenticate, resources.api, deps.secrets, crossSite),
    );
  if (deps.notificationSettings)
    app.route(
      "/api/v1",
      notificationSettingsRoutes(
        authenticate,
        resources.api,
        deps.notificationSettings,
        crossSite,
      ),
    );

  app.route("/api/v1", contractRoutes(authenticate, resources.api));

  if (deps.preferences !== undefined)
    app.route(
      "/api/v1",
      meRoutes(
        authenticate,
        resources.api,
        deps.preferences,
        (c) =>
          cookieCrossSiteRefusal(c, "A preferences request can only be made"),
        deps.auth.anonymousLimits?.pageReads,
      ),
    );

  if (deps.opsUsage !== undefined)
    app.route(
      "/api/v1/ops",
      opsUsageRoutes(authenticate, resources.api, deps.opsUsage),
    );

  if (deps.opsMetrics !== undefined)
    app.route(
      "/api/v1/ops",
      metricsRoutes(authenticate, resources.api, deps.opsMetrics),
    );

  if (deps.opsReads !== undefined)
    app.route(
      "/api/v1/ops",
      opsReadRoutes(authenticate, resources.api, deps.opsReads),
    );
  if (deps.opsJobs !== undefined)
    app.route(
      "/api/v1/ops",
      opsJobRoutes(
        authenticate,
        resources.api,
        sessionCookieName(deps.auth),
        deps.opsJobs,
      ),
    );

  if (deps.opsChain !== undefined)
    app.route(
      "/api/v1/ops",
      opsChainRoutes(
        authenticate,
        resources.api,
        sessionCookieName(deps.auth),
        deps.opsChain,
      ),
    );

  if (deps.syncRequests !== undefined)
    app.route(
      "/api/v1/sync",
      syncRoutes(
        authenticate,
        resources.api,
        sessionCookieName(deps.auth),
        deps.syncRequests,
        async (c) => clientAddress(c, (await deps.auth.$context).options),
      ),
    );
  if (deps.syncReview !== undefined)
    app.route(
      "/api/v1/verify",
      verifyRoutes(authenticate, resources.api, deps.syncReview),
    );

  if (deps.modelSql)
    app.route(
      "/api/v1",
      modelSqlRoutes(authenticate, resources.api, deps.modelSql),
    );
  if (deps.modelTests)
    app.route(
      "/api/v1",
      modelTestsRoutes(authenticate, resources.api, deps.modelTests),
    );
  if (deps.quality)
    app.route(
      "/api/v1",
      qualityRoutes(authenticate, resources.api, deps.quality),
    );
  if (catalog !== undefined && search !== undefined)
    app.route(
      "/api/v1",
      catalogRoutes(
        authenticate,
        resources.api,
        catalog,
        search,
        deps.syncRequests,
        deps.recordService,
      ),
    );
  if (deps.myMetrics !== undefined)
    app.route(
      "/api/v1",
      myMetricsRoutes(authenticate, resources.api, deps.myMetrics),
    );
  if (deps.apps !== undefined)
    app.route(
      "/api/v1",
      appRoutes(
        authenticate,
        resources.api,
        deps.apps,
        deps.appReads,
        deps.appWork,
        crossSite,
        deps.auth,
      ),
    );
  if (deps.goals !== undefined)
    app.route("/api/v1", goalsRoutes(authenticate, resources.api, deps.goals));
  if (deps.mapTiles !== undefined)
    app.route(
      "/api/v1",
      mapTileRoutes(authenticate, resources.api, deps.mapTiles),
    );
  if (deps.modelPreviews !== undefined)
    app.route(
      "/api/v1",
      modelPreviewRoutes(authenticate, resources.api, deps.modelPreviews),
    );
  if (deps.modelProfiles !== undefined)
    app.route(
      "/api/v1",
      modelProfileRoutes(
        authenticate,
        resources.api,
        deps.modelProfiles,
        crossSite,
      ),
    );
  const palette = brand.files.get("palette.css") ?? null;
  if (catalog !== undefined && deps.queries !== undefined)
    app.route(
      "/api/v1",
      metricValuesRoutes(
        authenticate,
        resources.api,
        createMetricValuesService({
          ...(deps.days && { days: deps.days }),
          catalog,
          queries: deps.queries,
          publicBaseUrl: new URL(deps.auth.baseUrl),
          notes: deps.recordService,
        }),
        rolesFromPalette(palette && Buffer.from(palette.body).toString()),
        brand,
      ),
    );
  if (catalog !== undefined && deps.queries !== undefined)
    app.route(
      "/api/v1",
      metricExplainRoutes(
        authenticate,
        resources.api,
        createMetricExplain({
          ...(deps.days && { days: deps.days }),
          catalog,
          queries: deps.queries,
        }),
      ),
    );
  if (metricRows !== undefined)
    app.route(
      "/api/v1",
      metricRowsRoutes(authenticate, resources.api, metricRows),
    );
  if (deps.book !== undefined)
    app.route("/api/v1", bookRoutes(authenticate, resources.api, deps.book));
  if (deps.queries !== undefined)
    app.route(
      "/api/v1",
      queryRoutes(authenticate, resources.api, deps.queries, links),
    );
  if (deps.queries !== undefined)
    app.route(
      "/api/v1",
      queryResultRoutes(authenticate, resources.api, deps.queries, links),
    );
  if (deps.queries !== undefined)
    app.route(
      "/api/v1",
      downloadRoutes(deps.auth.rateLimitPool, deps.auth, links, deps.queries),
    );
  if (deps.reports !== undefined)
    app.route(
      "/api/v1",
      reportRoutes(authenticate, resources.api, deps.reports, brand),
    );
  if (deps.pagePreviews !== undefined)
    app.route(
      "/api/v1",
      reportPreviewRoutes(
        authenticate,
        resources.api,
        deps.pagePreviews,
        deps.previewResponseDeadlineMs,
        brand.modes,
        {
          path: "/pages/:path{.+}/preview",
          operationId: "get_page_preview",
          summary: "Get a PNG preview of a page",
          metadata: true,
        },
      ),
    );
  if (deps.notifications)
    app.route(
      "/api/v1",
      notificationRoutes(
        authenticate,
        resources.api,
        deps.notifications,
        crossSite,
      ),
    );
  if (deps.alertPreview !== undefined)
    app.route(
      "/api/v1",
      alertPreviewRoutes(
        authenticate,
        resources.api,
        deps.alertPreview,
        crossSite,
      ),
    );
  if (deps.alertService !== undefined)
    app.route(
      "/api/v1",
      alertRoutes(
        authenticate,
        resources.api,
        deps.alertService,
        deps.alertChecks,
        crossSite,
      ),
    );
  app.route(
    "/api/v1",
    pageExportRenderRoutes(createPageExportRender(deps.auth)),
  );
  if (deps.pageExports !== undefined)
    app.route(
      "/api/v1",
      pageExportRoutes(authenticate, resources.api, deps.pageExports),
    );
  if (deps.pageService !== undefined)
    app.route(
      "/api/v1",
      pageRoutes(
        authenticate,
        resources.api,
        deps.pageService,
        deps.pageRead,
        deps.logger,
        deps.openedPages,
        brand.styles,
      ),
    );
  if (deps.actionService !== undefined)
    app.route(
      "/api/v1",
      actionRoutes(
        authenticate,
        resources.api,
        deps.actionService,
        crossSite,
        async (c, principal) => {
          const { guestActions, guestAddressKey, guestKey } = deps.auth;
          const id =
            principal.kind === "anonymous" && guestActions.size > 0
              ? guestOf(guestKey, c.req.header("cookie"))
              : undefined;
          if (id === undefined) return principal;
          // The address the demo's own allowances count this request by.
          const address = failureBucket(
            clientAddress(c, (await deps.auth.$context).options),
          );
          return {
            ...principal,
            id: `${GUEST_PREFIX}${id}`,
            guest: {
              id,
              actions: guestActions,
              address: guestAddress(guestAddressKey, address),
            },
          };
        },
      ),
    );
  if (deps.recordService !== undefined)
    app.route(
      "/api/v1",
      recordRoutes(
        authenticate,
        resources.api,
        deps.recordService,
        deps.recordAdmission,
      ),
    );
  if (previews !== undefined)
    app.route(
      "/api/v1",
      reportPreviewRoutes(
        authenticate,
        resources.api,
        previews,
        deps.previewResponseDeadlineMs,
        brand.modes,
      ),
    );

  // The SPA's screens and assets, each behind a session it checks itself
  // (spa/spa.ts). Mounted whether or not a build is loaded, so the route
  // table the security tests walk is the one production has.
  app.route(
    "/",
    spaRoutes(
      deps.spa ?? NO_SPA,
      deps.auth,
      deps.logger,
      brand.modes,
      ui,
      // The app's own request for a page's definition, made for it: the
      // browser's headers and connection, through every middleware here,
      // and dropped with the browser's. It runs inside this request's
      // async contexts, so each guard it passes must decide it afresh, as
      // the impersonation guard and the decision memo do.
      async (c, path) => {
        const headers = new Headers(c.req.raw.headers);
        headers.set("accept", "application/json");
        // Read here as text and carried in the HTML, which is compressed on
        // its own way out (http/compression.ts).
        headers.set("accept-encoding", "identity");
        return await app.fetch(
          new Request(new URL(path, c.req.url), {
            headers,
            signal: c.req.raw.signal,
          }),
          c.env,
        );
      },
      // Decided for the same principal the API resolves, so a page seen as
      // someone else frames no app.
      deps.apps &&
        (async (c) =>
          (await deps.apps?.frameOrigins(
            await authenticate(c, resources.api),
          )) ?? []),
    ),
  );
  app.route("/", reportFrameRoutes(deps.auth, ui));
  app.route("/", navFrameRoutes(deps.auth, brand));
  app.route(
    "/",
    reportPreviewHostRoutes(
      authenticate,
      resources.api,
      deps.reportPreview ?? NO_SPA,
      reportFramePolicy(deps.auth.baseUrl),
      deps.pagePreview ?? NO_SPA,
      {
        spa: deps.spa ?? NO_SPA,
        navPolicy: navFramePolicy(deps.auth.baseUrl, brand),
      },
    ),
  );

  // Better Auth checks its own credentials on every route under its prefix,
  // which is why public-paths.ts opens exactly this mount. It is asked only
  // the routes routes.ts names, matched on the path as sent, which is the one
  // Better Auth routes by. Its providers are read each time: one whose
  // discovery failed at start joins once a sign-in retries it.
  app.all(`${AUTH_BASE_PATH}/*`, async (c) => {
    const served = servedAuthRoutes(await deps.auth.$context);
    const path = new URL(c.req.raw.url).pathname.slice(AUTH_BASE_PATH.length);
    if (
      (deps.auth.anonymous !== null &&
        ["/oauth2/register", "/device/code"].includes(path)) ||
      !served.has(`${c.req.method} ${path}`)
    )
      return c.json({ error: "not_found" }, 404);
    // A refused sign-in ends here: the sign-in page says it in its own words.
    const error = path === "/error" ? c.req.query("error") : undefined;
    if (error !== undefined) return toSignIn({ error });
    // The request is read again to see whether it was a client assertion.
    const sent = c.req.raw.clone();
    const answered = await authHandler(withPeerHop(c));
    return path === "/oauth2/token"
      ? uniformClientRefusal(sent, answered)
      : answered;
  });

  // RFC 8414 puts the issuer's path after the well-known name, so the
  // metadata Better Auth serves under its own prefix is also asked for here.
  app.get(AUTHORIZATION_SERVER_METADATA_PATH, (c) =>
    authHandler(withPeerHop(c)),
  );

  // A client's authorization request lands here when no one is signed in, with
  // the provider's signed query, which the form hands back at sign-in.
  app.get("/sign-in", async (c) => {
    const context = await deps.auth.$context;
    const error = c.req.query("error");
    const devSignIn = servedAuthRoutes(context).has("POST /dev/sign-in");
    // An accepted claim keeps its expires_at, which no longer ends anything.
    const devEmail = devSignIn
      ? (
          await deps.pool.query<{ email: string }>(
            `select email from access_assignment where provider='dev' and email='dev@metrics-book.test'
          and (state='active' or (state='pending' and expires_at>now()))
          order by created_at,id limit 1`,
          )
        ).rows[0]?.email
      : undefined;
    const oauthQuery = signedQueryOf(c.req.url);
    return c.html(
      signInPage(signInOptions(context), shown, {
        oauthQuery,
        queryVerified:
          oauthQuery !== "" &&
          (await verifyOAuthQueryParams(oauthQuery, context.secret)),
        returnTo: authorizeReturn(c.req.query("return"), ui),
        refusal: error === undefined ? "" : refusalSentence(error),
        // The page's own words; the query only chooses whether they show.
        ended: c.req.query("ended") === "1",
        notice:
          deps.auth.password && c.req.query("password_set") === "1"
            ? "Your password is set. Sign in with it."
            : "",
        devSignIn,
        devEmail,
        apps: declaredApps(),
      }),
      200,
      signInHeaders,
    );
  });

  // The page's form, as Better Auth's /sign-in/social with only a provider
  // and where to land, through its handler so its origin check and rate limit
  // apply. Its 200 carrying a Location becomes the redirect a form follows.
  app.post("/sign-in", async (c) => {
    const refusal = crossSiteRefusal(c, "A sign-in can only be started");
    if (refusal !== null) return refusal;
    const { provider, oauth_query, return_to, dev_email, email, password } =
      await c.req.parseBody();
    const signedQuery =
      typeof oauth_query === "string" && oauth_query !== ""
        ? oauth_query
        : undefined;
    // The dev form, only while the dev sign-in is open: Better Auth's rate
    // limiter writes a row for any path it is asked, open or not.
    if (typeof dev_email === "string") {
      if (!servedAuthRoutes(await deps.auth.$context).has("POST /dev/sign-in"))
        return c.json({ error: "not_found" }, 404);
      // With a client's signed query, the provider carries on with the
      // client's request once the session is set, as after a password.
      const signedIn = await authHandler(
        jsonRequest(
          c,
          `${AUTH_BASE_PATH}/dev/sign-in`,
          {
            email: dev_email,
            ...(signedQuery !== undefined && { oauth_query: signedQuery }),
          },
          { answerAsJson: true },
        ),
      );
      if (!signedIn.ok) return signedIn;
      const answer: unknown = await signedIn
        .clone()
        .json()
        .catch(() => undefined);
      return seeOther(
        continuedTo(answer) ?? signInLanding(return_to, ui),
        signedIn,
      );
    }
    // The password form, only while stack.yml declares password.
    if (typeof password === "string" || typeof email === "string") {
      if (!deps.auth.password) return c.json({ error: "not_found" }, 404);
      if (typeof password !== "string" || typeof email !== "string")
        return c.json({ error: "email and password are required" }, 400);
      const request = jsonRequest(
        c,
        `${AUTH_BASE_PATH}${PASSWORD_SIGN_IN_PATH}`,
        {
          email,
          password,
          ...(signedQuery !== undefined && { oauth_query: signedQuery }),
        },
        // The provider answers a client's authorization as JSON naming where
        // to go next, which becomes this form's redirect.
        { answerAsJson: true },
      );
      const answered = await authHandler(request);
      const answer: unknown = await answered
        .clone()
        .json()
        .catch(() => undefined);
      if (answered.ok)
        return seeOther(
          continuedTo(answer) ?? signInLanding(return_to, ui),
          answered,
        );
      const code = field(answer, "code");
      if (answered.status === 403 && code === "access_denied")
        return toSignIn({ error: "access_denied" });
      const headers = new Headers(signInHeaders);
      const retryAfter = answered.headers.get("retry-after");
      if (retryAfter !== null) headers.set("retry-after", retryAfter);
      const context = await deps.auth.$context;
      return c.html(
        signInPage(signInOptions(context), shown, {
          oauthQuery: signedQuery,
          queryVerified:
            signedQuery !== undefined &&
            (await verifyOAuthQueryParams(signedQuery, context.secret)),
          returnTo: authorizeReturn(return_to, ui),
          apps: declaredApps(),
          email,
          refusal:
            answered.status === 401
              ? WRONG_PASSWORD
              : answered.status === 429
                ? tooManyAttempts(retryAfter)
                : refusalSentence("password"),
        }),
        answered.status === 401 || answered.status === 429
          ? answered.status
          : 400,
        Object.fromEntries(headers),
      );
    }
    if (typeof provider !== "string")
      return c.json({ error: "provider is required" }, 400);
    const started = await authHandler(
      jsonRequest(c, `${AUTH_BASE_PATH}/sign-in/social`, {
        provider,
        callbackURL: signInLanding(return_to, ui),
        // Back from the provider, Better Auth finishes the client's request.
        ...(signedQuery !== undefined && { oauth_query: signedQuery }),
      }),
    );
    const location = started.headers.get("location");
    if (!started.ok || location === null) return started;
    return seeOther(location, started);
  });

  // Where an admin's one-time link lands (auth/password.ts), only while
  // stack.yml declares password. Showing the form spends nothing, so a chat
  // app that previews the link cannot use it up.
  app.get(SET_PASSWORD_PAGE, async (c) => {
    if (!deps.auth.password) return c.json({ error: "not_found" }, 404);
    const token = readLinkToken(c.req.query("token"));
    const email =
      token === null ? null : await linkEmail({ pool: deps.auth.pool }, token);
    return token === null || email === null
      ? c.html(
          setPasswordPage(shown, { unusable: LINK_UNUSABLE }),
          410,
          setPasswordHeaders,
        )
      : c.html(
          setPasswordPage(shown, { token, email }),
          200,
          setPasswordHeaders,
        );
  });

  // The new password, through Better Auth's handler so its origin check and
  // rate limit apply. Set, the person signs in with it.
  app.post(SET_PASSWORD_PAGE, async (c) => {
    if (!deps.auth.password) return c.json({ error: "not_found" }, 404);
    const refusal = crossSiteRefusal(c, "A password can only be set");
    if (refusal !== null) return refusal;
    const { token, password, confirm } = await c.req.parseBody();
    if (
      typeof token !== "string" ||
      typeof password !== "string" ||
      typeof confirm !== "string"
    )
      return c.json({ error: "token, password and confirm are required" }, 400);
    const answered = await authHandler(
      jsonRequest(c, `${AUTH_BASE_PATH}${PASSWORD_SET_PATH}`, {
        token,
        password,
        confirm,
      }),
    );
    // Set, with the known-device cookie the answer carries (auth/password.ts).
    if (answered.ok) {
      const done = seeOther("/sign-in?password_set=1", answered);
      done.headers.set("cache-control", "no-store");
      return done;
    }
    const answer: unknown = await answered
      .clone()
      .json()
      .catch(() => undefined);
    const code = field(answer, "code");
    const message = field(answer, "message");
    const live = readLinkToken(token);
    const email =
      live === null ? null : await linkEmail({ pool: deps.auth.pool }, live);
    const headers = new Headers(setPasswordHeaders);
    const retryAfter = answered.headers.get("retry-after");
    if (retryAfter !== null) headers.set("retry-after", retryAfter);
    // Only this api's own sentences are shown, never one a caller chose.
    const problem =
      answered.status === 429
        ? tooManyAttempts(retryAfter)
        : code === "password_refused" && typeof message === "string"
          ? message
          : undefined;
    return c.html(
      setPasswordPage(
        shown,
        live !== null && email !== null && problem !== undefined
          ? { token: live, email, problem }
          : {
              unusable:
                (code === "password_link_other_provider" ||
                  code === "access_denied") &&
                typeof message === "string"
                  ? message
                  : LINK_UNUSABLE,
            },
      ),
      answered.status === 429 ? 429 : 400,
      Object.fromEntries(headers),
    );
  });

  /** Whether a request may be given apps: one that asks for them, and is no app of this project. */
  const asksForApps = ({ client, scopes }: ConsentRequest) =>
    client.registeredBy !== "declared" && scopes.includes(APPS_USE_SCOPE);
  /** The person whose session the page is for, as every route of the api reads them. */
  const ownPerson = async (c: Context<AppEnv>, id: string) => {
    const principal = await authenticate(c, resources.api);
    if (principal.id === id && ownBrowserSession(principal)) return principal;
    throw new ServiceError(
      403,
      "forbidden",
      "Only your own signed-in browser session answers a connection request.",
    );
  };

  // The page a client's authorization request ends at, once a person is signed
  // in. Only the provider's own signed query is believed (consent.ts).
  app.get("/consent", async (c) => {
    const session = await deps.auth.api.getSession({
      headers: c.req.raw.headers,
    });
    if (session === null) return c.json({ error: "unauthorized" }, 401);
    const request = await readConsentRequest(
      deps.auth,
      session.user,
      signedQueryOf(c.req.url),
    );
    if (request === null) return c.json({ error: REQUEST_REFUSED }, 400);
    if (deps.assistantChoices === undefined || !asksForApps(request))
      return c.html(consentPage(request, shown), 200, consentHeaders);
    const choices = deps.assistantChoices;
    return answer(c, async () => {
      const apps = await choices.offered(
        await ownPerson(c, session.user.id),
        request.client.id,
      );
      return c.html(
        consentPage({ ...request, apps }, shown),
        200,
        consentHeaders,
      );
    });
  });

  // The person's answer, through the provider's handler so its session check,
  // origin check and signature check on the query apply. Allow or Deny, the
  // reply is a redirect to the client with a code or an error.
  app.post("/consent", async (c) => {
    const session = await deps.auth.api.getSession({
      headers: c.req.raw.headers,
    });
    if (session === null) return c.json({ error: "unauthorized" }, 401);
    const refusal = crossSiteRefusal(c, "A consent can only be given");
    if (refusal !== null) return refusal;
    // Every value of a field given twice, so that no second one goes unseen.
    const form = await c.req.parseBody({ all: true });
    const { decision, oauth_query } = form;
    if (
      typeof oauth_query !== "string" ||
      (decision !== "allow" && decision !== "deny")
    )
      return c.json({ error: "decision and oauth_query are required" }, 400);
    /**
     * `store` keeps what goes with the consent. The provider writes its consent before
     * the last things that can fail, one of them a lookup at the client's own host. So
     * `end` answers whatever comes back without a code, and a failed store. Of the refusals
     * before that write, 401, 403, 503 and what is thrown as ours are passed on.
     */
    const accept = async (after?: {
      /** Where the client is sent back to, from the provider's own signed query. */
      redirectUri: string;
      store: () => Promise<boolean>;
      end: () => Promise<Response>;
    }): Promise<Response> => {
      let answered: Response;
      try {
        answered = await authHandler(
          jsonRequest(c, `${AUTH_BASE_PATH}/oauth2/consent`, {
            accept: decision === "allow",
            oauth_query,
          }),
        );
      } catch (error) {
        // Our own refusals are thrown before the provider writes anything.
        if (after === undefined || error instanceof HTTPException) throw error;
        deps.logger.error("consent not answered", {
          request_id: c.get("requestId"),
          ...describeError(error),
        });
        return after.end();
      }
      if (answered.status === 503)
        return c.html(
          answerFailedPage(shown, decision === "allow"),
          503,
          consentHeaders,
        );
      const answer: unknown = await answered
        .clone()
        .json()
        .catch(() => null);
      const url =
        typeof answer === "object" && answer !== null && "url" in answer
          ? answer.url
          : undefined;
      if (!answered.ok || typeof url !== "string")
        return after === undefined ||
          answered.status === 401 ||
          answered.status === 403
          ? refusalFrom(c, answered, "The answer was not accepted.")
          : after.end();
      // It says some failures with a 200 and the address of an error page.
      if (
        after !== undefined &&
        (!carriesCode(url, after.redirectUri) || !(await after.store()))
      )
        return after.end();
      return new Response(null, {
        status: 303,
        headers: { location: url, "cache-control": "no-store" },
      });
    };
    const choices = deps.assistantChoices;
    if (decision === "allow" && choices !== undefined)
      return answer(c, async () => {
        const request = await readConsentRequest(
          deps.auth,
          session.user,
          oauth_query,
        );
        // Never on to the provider: it can take a query whose client could not be read
        // here, and would write a consent with none of these choices.
        if (request === null) return c.json({ error: REQUEST_REFUSED }, 400);
        const person = await ownPerson(c, session.user.id);
        const chosen = readAnswer(
          asksForApps(request)
            ? await choices.switches(person, request.client.id)
            : [],
          form,
        );
        const { id, registeredBy } = request.client;
        const requestId = c.get("requestId");
        const worked = (what: string, work: Promise<unknown>) =>
          work.then(
            () => true,
            (error: unknown) => {
              const cause = error instanceof ServiceError ? error.cause : null;
              deps.logger.error(what, {
                request_id: requestId,
                ...describeError(cause ?? error),
              });
              return false;
            },
          );
        // What the answer takes away goes first: where it cannot, nothing is approved.
        if (
          !(await worked(
            "choices for an assistant not narrowed",
            choices.narrow(person, requestId, id, chosen),
          ))
        )
          return c.html(answerFailedPage(shown, true), 503, consentHeaders);
        return accept({
          redirectUri: request.redirectUri,
          store: () =>
            worked(
              "choices for an assistant not stored",
              choices.answer(person, requestId, id, chosen),
            ),
          // The consent can stand by now, and the client would have its code on its next
          // try with no page. So it is ended, as the person's own disconnect ends it.
          end: async () => {
            const ended = await worked(
              "connection whose approval failed not ended",
              choices.end(person, requestId, id),
            );
            return c.html(
              connectionFailedPage(
                shown,
                registeredBy === "declared" ? "app" : "assistant",
                ended,
              ),
              503,
              consentHeaders,
            );
          },
        });
      });
    return accept();
  });

  // Where a sign-in ends when the project serves no screens (ui.enabled: false).
  // Not public: it reads the session itself and answers 401 without one.
  app.get(SIGNED_IN_PAGE, async (c) => {
    // As every screen route: a person marked removed is refused.
    const person = await sessionPerson(deps.auth, c.req.raw.headers);
    if (person === null) return c.json({ error: "unauthorized" }, 401);
    if (person === "removed") return c.json({ error: "forbidden" }, 403);
    return c.html(signedInPage(person, shown), 200, consentHeaders);
  });

  // Where a person types the code the CLI shows (RFC 8628). Public, because a
  // person without a session is sent to sign in and back here, with no code
  // in the address: each handler reads the session first.
  app.get(DEVICE_PAGE, async (c) => {
    const session = await deps.auth.api.getSession({
      headers: c.req.raw.headers,
    });
    if (session === null) return toSignIn({ return: DEVICE_PAGE });
    return c.html(deviceEntryPage(session.user, shown), 200, consentHeaders);
  });

  // The typed code, then the answer to it. Only this site's own page posts
  // here: a browser names the origin of every form it posts, so a missing one
  // is refused too. A code is claimed by the first person to type it
  // (Better Auth's GET /device, rate limited per address), and only that
  // person sees what it asks for or answers it. To anyone else, a claimed or
  // answered code reads exactly like a wrong one.
  app.post(DEVICE_PAGE, async (c) => {
    const session = await deps.auth.api.getSession({
      headers: c.req.raw.headers,
    });
    if (session === null) return toSignIn({ return: DEVICE_PAGE });
    const refusal = crossSiteRefusal(c, "A device can only be signed in");
    if (refusal !== null) return refusal;
    if (c.req.header("origin") !== deps.auth.baseUrl.origin)
      return c.json({ error: "Post the code from this site's own page." }, 403);
    const { user_code, decision } = await c.req.parseBody();
    if (typeof user_code !== "string")
      return c.json({ error: "user_code is required" }, 400);
    const userCode = normalizeUserCode(user_code);
    if (decision === "approve" || decision === "deny") {
      // Read before the answer: the waiting CLI may take the code right after.
      const { adapter } = await deps.auth.$context;
      const code = await adapter.findOne<{ scope: string | null }>({
        model: "deviceCode",
        where: [{ field: "userCode", value: userCode }],
      });
      const answered = await authHandler(
        jsonRequest(c, `${AUTH_BASE_PATH}/device/${decision}`, { userCode }),
      );
      if (answered.status === 503)
        return c.html(
          answerFailedPage(shown, decision === "approve"),
          503,
          consentHeaders,
        );
      if (!answered.ok)
        return refusalFrom(c, answered, "The answer was not accepted.");
      const forAnHour = (code?.scope ?? "")
        .split(" ")
        .some((scope) => RESTRICTED_SCOPES.includes(scope));
      return c.html(
        deviceAnsweredPage(decision, shown, { forAnHour }),
        200,
        consentHeaders,
      );
    }
    if (decision !== undefined)
      return c.json({ error: "decision is approve or deny" }, 400);
    const verified = await authHandler(
      new Request(
        new URL(
          `${AUTH_BASE_PATH}/device?${new URLSearchParams({ user_code: userCode }).toString()}`,
          c.req.url,
        ),
        { headers: peerHopHeaders(c) },
      ),
    );
    if (verified.status === 429) return verified;
    const request: unknown = verified.ok ? await verified.json() : undefined;
    const clientId = field(request, "client_id");
    const { adapter, options } = await deps.auth.$context;
    const asked = await adapter.findOne<{
      requestedFrom: string | null;
      createdAt: Date;
    }>({
      model: "deviceCode",
      where: [{ field: "userCode", value: userCode }],
    });
    if (
      typeof clientId !== "string" ||
      field(request, "status") !== "pending" ||
      asked === null
    )
      return c.json({ error: "This code is wrong or has expired." }, 400);
    const client = await adapter.findOne<{ name: string | null }>({
      model: "oauthClient",
      where: [{ field: "clientId", value: clientId }],
    });
    const scope = field(request, "scope");
    const resource = field(request, "resource");
    return c.html(
      deviceReviewPage(
        {
          person: session.user,
          client: { id: clientId, name: client?.name ?? clientId },
          scopes: typeof scope === "string" ? scope.split(" ") : [],
          resources: [resource].flat().map(String),
          userCode,
          requestedFrom: asked.requestedFrom,
          requestedAt: new Date(asked.createdAt),
          approvingFrom: getIP(peerHopHeaders(c), options),
        },
        shown,
      ),
      200,
      consentHeaders,
    );
  });

  app.get("/health", async (c) => {
    const [databaseResult, engine] = await Promise.allSettled([
      deps.auth.anonymous !== null
        ? (deps.databaseHealth?.() ?? Promise.resolve({ ok: false }))
        : deps.pool.query("select 1").then(() => ({ ok: true })),
      deps.engineHealth?.() ?? Promise.resolve({ ok: false }),
    ]);
    const anfra = {
      ok: engine.status === "fulfilled" && engine.value.ok,
    };
    const database = {
      ok: databaseResult.status === "fulfilled" && databaseResult.value.ok,
    };
    const ok = database.ok && anfra.ok;
    if (!ok)
      deps.logger.warn("health check failed", {
        request_id: c.get("requestId"),
        database_ok: database.ok,
        anfra_ok: anfra.ok,
      });
    return c.json(
      { ok, version: VERSION, git_sha: deps.gitSha, database, anfra },
      ok ? 200 : 503,
    );
  });

  // Replaces Hono's default handler only to log as JSON. An HTTPException
  // still answers with its own response, as under the default.
  app.onError((error, c) => {
    if (error instanceof HTTPException) return error.getResponse();
    deps.logger.error("unhandled error", {
      request_id: c.get("requestId"),
      ...describeError(error),
    });
    return c.json({ error: "internal" }, 500);
  });

  return Object.assign(app, { authenticate });
}

/** The request with the socket's peer appended to X-Forwarded-For (client-address.ts). */
function withPeerHop(c: Context): Request {
  return new Request(c.req.raw, { headers: peerHopHeaders(c) });
}

/** A person sent to the sign-in page: to come back to the bare device page, or told why they were refused. */
function toSignIn(query: { return: string } | { error: string }): Response {
  return new Response(null, {
    status: 303,
    headers: {
      location: `/sign-in?${new URLSearchParams(query).toString()}`,
      "cache-control": "no-store",
    },
  });
}

/** Better Auth's answer to a form as the redirect the form follows, with its cookies. */
function seeOther(location: string, answered: Response): Response {
  const headers = new Headers({ location });
  for (const cookie of answered.headers.getSetCookie())
    headers.append("set-cookie", cookie);
  return new Response(null, { status: 303, headers });
}

/**
 * A page on another site, or a sibling subdomain, could post a form for a
 * visitor and act as them. The rule is `isCrossSite` (http/same-origin.ts),
 * here without navigation; the global Origin guard checks a write's Origin.
 */
export function crossSiteRefusal(c: Context, what: string): Response | null {
  if (!isCrossSite(c)) return null;
  return c.json({ error: `${what} from this site's own page.` }, 403);
}

/**
 * The cross-site rule of a data route: crossSiteRefusal for a request the
 * session cookie may decide. One with a bearer credential never uses the
 * cookie (bearerCredential, http/same-origin.ts), so it passes from any site:
 * a declared app's page sends its own token from its own origin.
 */
export function cookieCrossSiteRefusal(
  c: Context,
  what: string,
): Response | null {
  return bearerCredential(c) ? null : crossSiteRefusal(c, what);
}

/** The words for a signed query that is expired, forged or of a client nobody can read. */
const REQUEST_REFUSED =
  "This request has expired, is not one this server made, or is from an app that could not be read. Start again from the app.";

/**
 * Whether the address an answer sends the client to is one of a yes. The client's own
 * redirect address may hold a parameter by either name, so only what the provider put
 * there counts: a code that is not the client's own, and no error beside the client's.
 */
function carriesCode(url: string, redirectUri: string): boolean {
  const given = URL.parse(url)?.searchParams;
  const own = URL.parse(redirectUri)?.searchParams;
  if (given === undefined || own === undefined) return false;
  const [code, ...more] = given.getAll("code");
  return (
    code !== undefined &&
    more.length === 0 &&
    !own.getAll("code").includes(code) &&
    JSON.stringify(given.getAll("error")) ===
      JSON.stringify(own.getAll("error"))
  );
}

/**
 * Why Better Auth refused a request, as far as the person needs to be told: no
 * session or not allowed. Too many is passed on as it came, with its
 * Retry-After.
 */
function refusalFrom(c: Context, answered: Response, error: string): Response {
  if (answered.status === 429) return answered;
  const status =
    answered.status === 401 || answered.status === 403 ? answered.status : 400;
  return c.json({ error }, status);
}

/**
 * The refusal for a slowed sign-in or set-password form, in the wait its
 * Retry-After names: a backoff reaches fifteen minutes, so "a minute" would
 * be wrong.
 */
function tooManyAttempts(retryAfter: string | null): string {
  const seconds = Number(retryAfter);
  if (!Number.isFinite(seconds) || seconds <= 0)
    return "Too many attempts. Wait a while and try again.";
  const minutes = Math.ceil(seconds / 60);
  return minutes <= 1
    ? "Too many attempts. Wait a minute and try again."
    : `Too many attempts. Wait ${String(minutes)} minutes and try again.`;
}

/**
 * Where the provider sends a person who has just signed in inside a client's
 * request: the consent page, or the client with its code. Undefined when the
 * sign-in carried no client's request.
 */
function continuedTo(answer: unknown): string | undefined {
  const url = field(answer, "url");
  return field(answer, "redirect") === true && typeof url === "string"
    ? url
    : undefined;
}

/** The query string of a request when it is the provider's signed one, else "". */
function signedQueryOf(url: string): string {
  const { search } = new URL(url);
  return new URLSearchParams(search).has("sig") ? search.slice(1) : "";
}

/**
 * A JSON POST to a Better Auth route, made for this request's client.
 * `answerAsJson` asks for the route's answer as JSON even though the browser
 * navigated: the OAuth provider redirects a navigation itself and names the
 * next address in JSON only for a request that is not one, so the browser's
 * Sec-Fetch-Mode goes and Accept says JSON.
 */
function jsonRequest(
  c: Context,
  path: string,
  body: object,
  { answerAsJson = false }: { answerAsJson?: boolean } = {},
): Request {
  const headers = peerHopHeaders(c);
  headers.delete("content-length");
  headers.set("content-type", "application/json");
  if (answerAsJson) {
    headers.delete("sec-fetch-mode");
    headers.set("accept", "application/json");
  }
  return new Request(new URL(path, c.req.url), {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}
