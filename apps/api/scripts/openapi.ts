import { VERSION } from "../src/version.js";
import { createAuthorizer } from "../src/access/authorize.js";
import { createAuditLog } from "../src/audit/audit-log.js";
import { writeFile, readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import pg from "pg";
import { generateSpecs } from "hono-openapi";
import { createApp, type AppDeps } from "../src/app.js";
import { createAuth, sessionCookieName } from "../src/auth/auth.js";
import { impersonationRouteSchemas } from "../src/auth/impersonation-openapi.js";
import { resourcesFor } from "../src/auth/authenticate.js";
import { derivedErrors } from "../src/rest/validation.js";
import { createLogger } from "../src/log.js";
import {
  finishOperations,
  oauth2Scheme,
  SECURITY_SCHEMES_DESCRIPTIONS,
  TAGS,
} from "../src/rest/openapi-contract.js";
import type { CatalogService } from "../src/services/catalog.js";
import { ServiceError } from "../src/services/query.js";
import type { SearchService } from "../src/services/search.js";

const output = resolve(import.meta.dirname, "../openapi.json");
const logger = createLogger("error", () => undefined);
const pool = new pg.Pool({
  connectionString: "postgresql://openapi:openapi@127.0.0.1:1/openapi",
});
const auth = createAuth({
  authorizer: createAuthorizer(new URL("http://127.0.0.1:1")),
  audit: createAuditLog(pool, pool),
  pool,
  deadlinePool: pool,
  rateLimitPool: pool,
  baseUrl: new URL("https://openapi.example.invalid"),
  secret: "openapi-generator-secret-value-only",
  devSignIn: false,
  trustedProxies: [],
  logger,
  access: {
    assignments: [
      {
        email: "openapi@example.invalid",
        provider: "openapi",
        roles: ["reader"],
      },
    ],
    serviceAccounts: new Map(),
    apps: new Map(),
  },
  providers: {},
});

const notCalled = (): Promise<never> =>
  Promise.reject(new Error("OpenAPI route registration stub was called"));

// The app wraps catalog and search with the report service; each stub hands
// itself back, so a wrapped stub answers as the stub does.
function catalogStub(call: () => Promise<never>): CatalogService {
  const catalog: CatalogService = {
    getMetric: call,
    metricEdges: call,
    pageMetricDescriptors: call,
    pageDescriptions: call,
    drawnMetrics: call,
    pageDataFreshness: call,
    metricsBehind: call,
    getDataset: call,
    tableSchema: call,
    rowSchema: call,
    definitionHidden: call,
    getTerm: call,
    listLabels: call,
    getLabel: call,
    listPolicyTags: call,
    getPolicyTag: call,
    traceLineage: call,
    catalogTree: call,
    modelPages: call,
    modelFolder: call,
    listModels: call,
    catalogSources: call,
    catalogSyncs: call,
    withReports: () => catalog,
    forPrincipal: () => catalog,
  };
  return catalog;
}

function searchStub(call: () => Promise<never>): SearchService {
  const search: SearchService = { search: call, withReports: () => search };
  return search;
}

function reportsStub(call: () => Promise<never>) {
  return {
    visibleReportIds: call,
    listReports: call,
    getReport: call,
    getDefinition: call,
  };
}

export const openApiApp = createApp({
  pool,
  gitSha: "openapi",
  logger,
  auth,
  queryLimiter: { take: notCalled, peek: notCalled },
  queries: {
    weekStarts: "monday",
    readQueryPage: notCalled,
    downloadQueryResult: notCalled,
    responseContext: () => ({}),
    describeDataset: notCalled,
    queryDataset: notCalled,
  },
  catalog: catalogStub(notCalled),
  modelSql: notCalled,
  modelTests: notCalled,
  quality: {
    overview: notCalled,
    failingTests: notCalled,
    resource: notCalled,
  },
  mapTiles: { index: notCalled, tile: notCalled },
  modelPreviews: { get: notCalled },
  modelProfiles: { get: notCalled, request: notCalled },
  search: searchStub(notCalled),
  reports: reportsStub(notCalled),
  alertService: { evaluate: notCalled },
  alertPreview: { preview: notCalled },
  alertChecks: {
    test: notCalled,
    drain: notCalled,
    start: notCalled,
    stop: notCalled,
  },
  warehouseResources: { get: notCalled, set: notCalled, reset: notCalled },
  askLimits: { ownUse: notCalled, get: notCalled, set: notCalled },
  ask: { ask: notCalled, read: notCalled, rate: notCalled },
  askPrepared: notCalled,
  secrets: { list: notCalled, hints: notCalled },
  notificationSettings: { get: notCalled, set: notCalled },
  savedViews: { list: notCalled, create: notCalled, remove: notCalled },
  resourceUsage: { one: notCalled, list: notCalled },
  usageReport: { read: notCalled },
  questions: {
    visibleTo: notCalled,
    list: notCalled,
    get: notCalled,
    verifiedOnMetric: notCalled,
    create: notCalled,
    ask: notCalled,
    edit: notCalled,
    remove: notCalled,
    answer: notCalled,
    editAnswer: notCalled,
    removeAnswer: notCalled,
    verify: notCalled,
    docs: notCalled,
    docsGaps: notCalled,
    answersOn: notCalled,
    summary: notCalled,
  },
  pins: {
    list: notCalled,
    add: notCalled,
    reorder: notCalled,
    remove: notCalled,
  },
  recents: { record: notCalled, list: notCalled },
  home: { read: notCalled, setPreferences: notCalled },
  saved: {
    read: notCalled,
    state: notCalled,
    createFolder: notCalled,
    updateFolder: notCalled,
    removeFolder: notCalled,
    restoreFolder: notCalled,
    saveItem: notCalled,
    addBlock: notCalled,
    updateItem: notCalled,
    removeItem: notCalled,
  },
  teamAlerts: {
    list: notCalled,
    history: notCalled,
    change: notCalled,
    mute: notCalled,
    reset: notCalled,
  },
  alertEditors: { list: notCalled, change: notCalled },
  personalAlerts: {
    admit: notCalled,
    recipients: notCalled,
    findRecipient: notCalled,
    list: notCalled,
    create: notCalled,
    setLimit: notCalled,
    remove: notCalled,
    reset: notCalled,
  },
  myMetrics: notCalled,
  goals: notCalled,
  notifications: {
    list: notCalled,
    read: notCalled,
    count: notCalled,
    readAll: notCalled,
  },
  pageExports: { list: notCalled, export: notCalled, get: notCalled },
  pageRead: { start: notCalled },
  openedPages: { record: notCalled },
  pageService: {
    resolvePage: notCalled,
    entityOf: () => null,
    purposeOf: () => null,
    appVersion: notCalled,
    neededFiltersOf: () => [],
    pickOneFiltersOf: () => [],
    allows: notCalled,
    mayViewPage: notCalled,
    linkPages: notCalled,
    getCache: notCalled,
    getShell: notCalled,
    getWebShell: notCalled,
    getPage: notCalled,
  },
  actionService: {
    run: notCalled,
    limits: notCalled,
    status: notCalled,
    sent: notCalled,
    continueSend: notCalled,
  },
  apps: {
    token: notCalled,
    frameOrigins: notCalled,
    origins: [],
  },
  appReads: { read: notCalled, metrics: notCalled },
  appWork: {
    admit: notCalled,
    set: notCalled,
    end: notCalled,
    people: notCalled,
    mine: notCalled,
  },

  recordService: {
    listByKeys: notCalled,
    listByAttachment: notCalled,
    find: notCalled,
    metricNotes: notCalled,
    history: notCalled,
  },
  pagePreviews: { get: notCalled, recordRefusal: notCalled },
  reportPreviews: {
    get: notCalled,
    recordRefusal: () => Promise.resolve(true),
  },
  serviceAccountKeys: {
    add: notCalled,
    revoke: notCalled,
    createApiKey: notCalled,
    revokeApiKey: notCalled,
  },
  connections: {
    list: notCalled,
    revoke: notCalled,
  },
  auditRead: { read: notCalled },
  accessManagement: {
    change: notCalled,
    list: notCalled,
    passwordLink: notCalled,
    pauses: notCalled,
    setPaused: notCalled,
    preview: notCalled,
    readSensitive: notCalled,
  },
  metricOwners: {
    list: notCalled,
    read: notCalled,
    assign: notCalled,
    follow: notCalled,
    follows: notCalled,
    title: notCalled,
    recipients: notCalled,
  },
  teamCuration: { change: notCalled, read: notCalled, redact: notCalled },
  book: {
    isBookPath: () => false,
    read: notCalled,
    readArea: notCalled,
    markdown: notCalled,
  },
  adminPeople: {
    title: notCalled,
    people: notCalled,
    accessRoles: notCalled,
    personAccess: notCalled,
    actionRights: notCalled,
    personActions: notCalled,
    roleAssistants: notCalled,
    personAssistants: notCalled,
    accessTest: notCalled,
    serviceAccounts: notCalled,
    policyTagPeople: notCalled,
    own: () => ({ list: notCalled, revoke: notCalled, signOut: notCalled }),
  },
  assistantRequests: {
    read: notCalled,
    mine: notCalled,
    approve: notCalled,
    decline: notCalled,
  },
  assistantChoices: {
    switches: notCalled,
    choices: notCalled,
    offered: notCalled,
    narrow: notCalled,
    answer: notCalled,
    end: notCalled,
    change: notCalled,
  },
  preferences: Object.assign(notCalled, {
    requireSession: () => Promise.resolve(),
  }),
  opsUsage: { get: notCalled },
  opsMetrics: { render: notCalled, observe: () => Promise.resolve() },
  opsReads: {
    work: { top: notCalled, run: notCalled, diff: notCalled },
    queries: { queries: notCalled },
    budgets: { check: notCalled, measure: notCalled },
    health: {
      doctor: notCalled,
      whoami: notCalled,
      disk: notCalled,
      latestDiskReport: notCalled,
    },
  },
  opsJobs: { current: notCalled, enqueue: notCalled, request: notCalled },
  opsChain: { status: notCalled, start: notCalled },
  syncRequests: { list: notCalled, status: notCalled, enqueue: notCalled },
  syncReview: { act: notCalled, read: notCalled },
} satisfies AppDeps);
openApiApp.route("/api/auth", impersonationRouteSchemas());

const invalidInput = (): Promise<never> =>
  Promise.reject(
    new ServiceError(
      400,
      "invalid_body",
      "The contract test sent invalid input.",
      undefined,
      { field: "body", rule: "Use the documented request shape." },
    ),
  );

// These stubs make the admin adapters answer the same full refusal as their
// service layer, so the test covers documented bodies without real services.
export const contractDependencies = {
  pool,
  gitSha: "openapi-contract",
  logger,
  auth,
  queryLimiter: { take: invalidInput, peek: invalidInput },
  queries: {
    weekStarts: "monday",
    readQueryPage: invalidInput,
    downloadQueryResult: invalidInput,
    responseContext: () => ({}),
    describeDataset: invalidInput,
    queryDataset: invalidInput,
  },
  catalog: catalogStub(invalidInput),
  modelSql: invalidInput,
  modelTests: invalidInput,
  quality: {
    overview: invalidInput,
    failingTests: invalidInput,
    resource: invalidInput,
  },
  mapTiles: { index: invalidInput, tile: invalidInput },
  modelPreviews: { get: invalidInput },
  modelProfiles: { get: invalidInput, request: invalidInput },
  search: searchStub(invalidInput),
  reports: reportsStub(invalidInput),
  alertService: { evaluate: invalidInput },
  alertPreview: { preview: invalidInput },
  alertChecks: {
    test: invalidInput,
    drain: invalidInput,
    start: invalidInput,
    stop: invalidInput,
  },
  warehouseResources: {
    get: invalidInput,
    set: invalidInput,
    reset: invalidInput,
  },
  secrets: { list: invalidInput, hints: invalidInput },
  notificationSettings: { get: invalidInput, set: invalidInput },
  savedViews: {
    list: invalidInput,
    create: invalidInput,
    remove: invalidInput,
  },
  resourceUsage: { one: invalidInput, list: invalidInput },
  usageReport: { read: invalidInput },
  questions: {
    visibleTo: invalidInput,
    list: invalidInput,
    get: invalidInput,
    verifiedOnMetric: invalidInput,
    create: invalidInput,
    ask: invalidInput,
    edit: invalidInput,
    remove: invalidInput,
    answer: invalidInput,
    editAnswer: invalidInput,
    removeAnswer: invalidInput,
    verify: invalidInput,
    docs: invalidInput,
    docsGaps: invalidInput,
    answersOn: invalidInput,
    summary: invalidInput,
  },
  pins: {
    list: invalidInput,
    add: invalidInput,
    reorder: invalidInput,
    remove: invalidInput,
  },
  recents: { record: invalidInput, list: invalidInput },
  home: { read: invalidInput, setPreferences: invalidInput },
  saved: {
    read: invalidInput,
    state: invalidInput,
    createFolder: invalidInput,
    updateFolder: invalidInput,
    removeFolder: invalidInput,
    restoreFolder: invalidInput,
    saveItem: invalidInput,
    addBlock: invalidInput,
    updateItem: invalidInput,
    removeItem: invalidInput,
  },
  teamAlerts: {
    list: notCalled,
    history: notCalled,
    change: notCalled,
    mute: notCalled,
    reset: notCalled,
  },
  alertEditors: { list: invalidInput, change: invalidInput },
  personalAlerts: {
    admit: invalidInput,
    recipients: invalidInput,
    findRecipient: invalidInput,
    list: invalidInput,
    create: invalidInput,
    setLimit: invalidInput,
    remove: invalidInput,
    reset: invalidInput,
  },
  myMetrics: invalidInput,
  goals: invalidInput,
  notifications: {
    list: invalidInput,
    read: invalidInput,
    count: invalidInput,
    readAll: invalidInput,
  },
  pageExports: { list: invalidInput, export: invalidInput, get: invalidInput },
  pageRead: { start: invalidInput },
  openedPages: { record: invalidInput },
  pageService: {
    resolvePage: invalidInput,
    entityOf: () => null,
    purposeOf: () => null,
    appVersion: notCalled,
    neededFiltersOf: () => [],
    pickOneFiltersOf: () => [],
    allows: invalidInput,
    mayViewPage: invalidInput,
    linkPages: invalidInput,
    getCache: invalidInput,
    getShell: invalidInput,
    getWebShell: invalidInput,
    getPage: invalidInput,
  },
  actionService: {
    run: invalidInput,
    limits: invalidInput,
    status: invalidInput,
    sent: invalidInput,
    continueSend: invalidInput,
  },
  apps: {
    token: invalidInput,
    frameOrigins: invalidInput,
    origins: [],
  },
  appReads: { read: invalidInput, metrics: invalidInput },
  appWork: {
    // Counted before what was sent is checked, which this contract tests.
    admit: () => Promise.resolve(),
    set: invalidInput,
    end: invalidInput,
    people: invalidInput,
    mine: invalidInput,
  },

  recordService: {
    listByKeys: invalidInput,
    listByAttachment: invalidInput,
    find: invalidInput,
    metricNotes: invalidInput,
    history: invalidInput,
  },
  pagePreviews: {
    get: invalidInput,
    recordRefusal: () => Promise.resolve(true),
  },
  reportPreviews: {
    get: invalidInput,
    recordRefusal: () => Promise.resolve(true),
  },
  serviceAccountKeys: {
    add: invalidInput,
    revoke: invalidInput,
    createApiKey: invalidInput,
    revokeApiKey: invalidInput,
  },
  connections: { list: invalidInput, revoke: invalidInput },
  auditRead: { read: invalidInput },
  accessManagement: {
    change: invalidInput,
    list: invalidInput,
    passwordLink: invalidInput,
    pauses: invalidInput,
    setPaused: invalidInput,
    preview: invalidInput,
    readSensitive: invalidInput,
  },
  metricOwners: {
    list: invalidInput,
    read: invalidInput,
    assign: invalidInput,
    follow: invalidInput,
    follows: invalidInput,
    title: invalidInput,
    recipients: invalidInput,
  },
  teamCuration: {
    change: invalidInput,
    read: invalidInput,
    redact: invalidInput,
  },
  book: {
    isBookPath: () => false,
    read: invalidInput,
    readArea: invalidInput,
    markdown: invalidInput,
  },
  adminPeople: {
    title: invalidInput,
    people: invalidInput,
    accessRoles: invalidInput,
    personAccess: invalidInput,
    actionRights: invalidInput,
    personActions: invalidInput,
    roleAssistants: invalidInput,
    personAssistants: invalidInput,
    accessTest: invalidInput,
    serviceAccounts: invalidInput,
    policyTagPeople: invalidInput,
    own: () => ({
      list: invalidInput,
      revoke: invalidInput,
      signOut: invalidInput,
    }),
  },
  assistantRequests: {
    read: invalidInput,
    mine: invalidInput,
    approve: invalidInput,
    decline: invalidInput,
  },
  assistantChoices: {
    switches: invalidInput,
    choices: invalidInput,
    offered: invalidInput,
    narrow: invalidInput,
    answer: invalidInput,
    end: invalidInput,
    change: invalidInput,
  },
  preferences: Object.assign(invalidInput, {
    requireSession: () => Promise.resolve(),
  }),
  opsUsage: { get: invalidInput },
  opsMetrics: { render: invalidInput, observe: () => Promise.resolve() },
  opsReads: {
    work: { top: invalidInput, run: invalidInput, diff: invalidInput },
    queries: { queries: invalidInput },
    budgets: { check: invalidInput, measure: invalidInput },
    health: {
      doctor: invalidInput,
      whoami: invalidInput,
      disk: invalidInput,
      latestDiskReport: invalidInput,
    },
  },
  syncRequests: {
    list: invalidInput,
    status: invalidInput,
    enqueue: invalidInput,
  },
  syncReview: { act: invalidInput, read: invalidInput },
  askLimits: { ownUse: invalidInput, get: invalidInput, set: invalidInput },
  ask: { ask: invalidInput, read: invalidInput, rate: invalidInput },
  askPrepared: invalidInput,
  opsChain: { status: invalidInput, start: invalidInput },
  opsJobs: {
    current: invalidInput,
    enqueue: invalidInput,
    request: invalidInput,
  },
} satisfies AppDeps;

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, item]) => [key, sorted(item)]),
  );
}

export async function generateOpenApiDocument() {
  const document = await generateSpecs(openApiApp, {
    documentation: {
      info: {
        title: "Metrics Book API",
        version: VERSION,
        description:
          "Read and query governed metrics, and use the web app's own data. Every operation names the credentials it accepts under security: an OAuth token from the authorization code flow, a bearer token for a service account, or the browser session. A refusal carries a stable error code, the field, the rule and a suggestion that would pass.",
      },
      tags: TAGS.map(({ name, description }) => ({ name, description })),
      components: {
        securitySchemes: {
          bearerAuth: {
            type: "http",
            scheme: "bearer",
            description: SECURITY_SCHEMES_DESCRIPTIONS.bearerAuth,
          },
          oauth2: oauth2Scheme(),
          cliToken: {
            type: "http",
            scheme: "bearer",
            description: SECURITY_SCHEMES_DESCRIPTIONS.cliToken,
          },
          sessionCookie: {
            type: "apiKey",
            in: "cookie",
            name: sessionCookieName(auth),
            description: SECURITY_SCHEMES_DESCRIPTIONS.sessionCookie,
          },
          renderTicket: {
            type: "http",
            scheme: "bearer",
            description: SECURITY_SCHEMES_DESCRIPTIONS.renderTicket,
          },
        },
      },
    },
    exclude: [/^(?!\/api\/v1\/|\/api\/auth\/impersonation\/).*/],
    // The contract routes end in .json, which the generator reads as static files.
    excludeStaticFile: false,
  });
  // Hono captures the suffix with the credential; the contract names the suffix separately.
  for (const [source, target, parameterName] of [
    ["/api/v1/query-results/{csv_id}", "/api/v1/query-results/{id}.csv", "id"],
    [
      "/api/v1/downloads/{download_token}",
      "/api/v1/downloads/{token}.csv",
      "token",
    ],
  ] as const) {
    const csvPath = document.paths[source];
    if (csvPath === undefined) continue;
    Reflect.deleteProperty(document.paths, source);
    document.paths[target] = csvPath;
    for (const parameter of csvPath.get?.parameters ?? [])
      if (!("$ref" in parameter) && parameter.in === "path")
        parameter.name = parameterName;
    const success = csvPath.get?.responses["200"];
    if (success && !("$ref" in success))
      delete success.content?.["application/json"];
  }
  // The impersonation routes keep their own error lists; the same rules prune them.
  for (const id of [
    "context_impersonation",
    "start_impersonation",
    "stop_impersonation",
  ])
    derivedErrors.set(id, []);
  finishOperations(document, resourcesFor(auth.baseUrl).api, {
    // These three are declared in src/auth/, which no route module of the contract owns.
    context_impersonation: {
      summary: "Read the impersonation state of this session",
    },
    start_impersonation: { summary: "Start viewing as another person" },
    stop_impersonation: { summary: "Stop viewing as another person" },
  });
  return sorted({ ...document, openapi: "3.1.0" }) as typeof document;
}

export async function serializeOpenApiDocument(): Promise<string> {
  const json = JSON.stringify(await generateOpenApiDocument(), null, 2);
  return execFileSync("prettier", ["--parser", "json"], {
    encoding: "utf8",
    input: json,
    // The document passed Node's 1 MiB default in November 2026.
    maxBuffer: 64 * 1024 * 1024,
  });
}

function difference(current: string, generated: string): string {
  const before = current.split("\n");
  const after = generated.split("\n");
  let start = 0;
  while (start < before.length && before[start] === after[start]) start += 1;
  let beforeEnd = before.length - 1;
  let afterEnd = after.length - 1;
  while (
    beforeEnd >= start &&
    afterEnd >= start &&
    before[beforeEnd] === after[afterEnd]
  ) {
    beforeEnd -= 1;
    afterEnd -= 1;
  }
  return [
    `--- ${output}`,
    "+++ generated",
    `@@ lines ${String(start + 1)}-${String(beforeEnd + 1)} @@`,
    ...before.slice(start, beforeEnd + 1).map((line) => `-${line}`),
    ...after.slice(start, afterEnd + 1).map((line) => `+${line}`),
  ].join("\n");
}

async function main() {
  const generated = await serializeOpenApiDocument();
  if (process.argv.includes("--check")) {
    const current = await readFile(output, "utf8").catch((error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT")
        return "";
      throw error;
    });
    if (current !== generated) {
      process.stderr.write(`${difference(current, generated)}\n`);
      process.exitCode = 1;
    }
    return;
  }
  await writeFile(output, generated);
}

if (process.argv[1] === new URL(import.meta.url).pathname) await main();
