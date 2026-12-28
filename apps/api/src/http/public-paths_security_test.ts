import { DEFAULT_UI } from "../services/ui.js";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { z } from "zod";
import { cerbosUrl } from "../../test/database.js";
import { createAuthorizer } from "../access/authorize.js";
import { signInAudit } from "../../test/sign-in-audit.js";
import { createQueryResultStore } from "../services/query-results-store.js";
import { createPreferences } from "../services/preferences.js";
import { randomUUID } from "node:crypto";
import { type Env, Hono } from "hono";
import type { RouterRoute } from "hono/types";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { accessWith } from "../../test/access.js";
import { roleUrl } from "../../test/database.js";
import { createServiceAccountKeys } from "../services/service-account-keys.js";
import { createCatalogService } from "../services/catalog.js";
import { createSearchService } from "../services/search.js";
import { createPageService } from "../services/pages.js";
import { createReportService } from "../services/reports.js";
import { createQueryService } from "../services/query.js";
import { createSemanticEngine } from "../semantic/engine.js";
import { createRateLimiter } from "../services/rate-limit.js";
import { createApp } from "../app.js";
import { DEFAULT_BRAND } from "../brand/load.js";
import { createAuth, sessionCookieName } from "../auth/auth.js";
import { logger } from "../../test/log-sink.js";
import { isScreenPath, SPA_PATHS } from "../spa/spa.js";
import { createGate } from "./gate.js";
import { isPublic, PUBLIC_PATHS, PUBLIC_PREFIXES } from "./public-paths.js";

const pool = new pg.Pool({ connectionString: roleUrl("api_rw") });
afterAll(() => pool.end());

const auth = createAuth({
  authorizer: createAuthorizer(cerbosUrl()),
  audit: signInAudit,
  pool,
  deadlinePool: pool,
  rateLimitPool: pool,
  baseUrl: new URL("http://localhost:3000"),
  secret: "a-test-secret-of-at-least-32-characters",
  devSignIn: true,
  trustedProxies: [],
  logger,
  access: accessWith(),
  providers: {},
});
// The key routes are in the table too; their service is never reached, because
// the credential check comes first.
const unreachable = () => Promise.reject(new Error("not reached"));
const services = {
  commit: "0000000000000000000000000000000000000000",
  pool,
  authorizer: {
    hasAdminPermission: createAuthorizer(cerbosUrl()).hasAdminPermission,
    authorize: unreachable,
  },
  audit: { record: unreachable },
  catalog: { names: () => [], attributes: unreachable },
};
const deps = {
  pool,
  gitSha: "3b5aa24",
  logger,
  auth,
  preferences: createPreferences(services),
  notifications: {
    list: unreachable,
    read: unreachable,
    count: unreachable,
    readAll: unreachable,
  },
  alertChecks: {
    test: unreachable,
    drain: unreachable,
    start: unreachable,
    stop: unreachable,
  },
  connections: { list: unreachable, revoke: unreachable },
  auditRead: { read: unreachable },
  adminPeople: {
    title: unreachable,
    people: unreachable,
    accessRoles: unreachable,
    personAccess: unreachable,
    actionRights: unreachable,
    personActions: unreachable,
    roleAssistants: unreachable,
    personAssistants: unreachable,
    accessTest: unreachable,
    serviceAccounts: unreachable,
    policyTagPeople: unreachable,
    own: () => ({
      list: unreachable,
      revoke: unreachable,
      signOut: unreachable,
    }),
  },
  assistantRequests: {
    read: unreachable,
    mine: unreachable,
    approve: unreachable,
    decline: unreachable,
  },
  assistantChoices: {
    switches: unreachable,
    choices: unreachable,
    offered: unreachable,
    narrow: unreachable,
    end: unreachable,
    answer: unreachable,
    change: unreachable,
  },
  accessManagement: {
    change: unreachable,
    list: unreachable,
    passwordLink: unreachable,
    pauses: unreachable,
    setPaused: unreachable,
    preview: unreachable,
    readSensitive: unreachable,
  },
  myMetrics: unreachable,
  askPrepared: unreachable,
  goals: unreachable,
  metricOwners: {
    list: unreachable,
    read: unreachable,
    assign: unreachable,
    follow: unreachable,
    follows: unreachable,
    title: unreachable,
    recipients: unreachable,
  },
  teamCuration: { read: unreachable, change: unreachable, redact: unreachable },
  book: {
    isBookPath: () => false,
    read: unreachable,
    readArea: unreachable,
    markdown: unreachable,
  },
  recordService: {
    listByKeys: unreachable,
    listByAttachment: unreachable,
    find: unreachable,
    metricNotes: unreachable,
    history: unreachable,
  },
  actionService: {
    run: unreachable,
    limits: unreachable,
    status: unreachable,
    sent: unreachable,
    continueSend: unreachable,
  },
  apps: { token: unreachable, frameOrigins: unreachable, origins: [] },
  appReads: { read: unreachable, metrics: unreachable },
  appWork: {
    admit: unreachable,
    set: unreachable,
    end: unreachable,
    people: unreachable,
    mine: unreachable,
  },
  pagePreviews: {
    get: unreachable,
    recordRefusal: () => Promise.resolve(false),
  },
  reportPreviews: {
    get: unreachable,
    recordRefusal: () => Promise.resolve(false),
  },
  opsUsage: { get: unreachable },
  opsMetrics: { render: unreachable, observe: () => Promise.resolve() },
  opsReads: {
    work: { top: unreachable, run: unreachable, diff: unreachable },
    queries: { queries: unreachable },
    budgets: { check: unreachable, measure: unreachable },
    health: {
      doctor: unreachable,
      whoami: unreachable,
      disk: unreachable,
      latestDiskReport: unreachable,
    },
  },
  opsJobs: { current: unreachable, enqueue: unreachable, request: unreachable },
  opsChain: { status: unreachable, start: unreachable },
  syncRequests: {
    list: unreachable,
    status: unreachable,
    enqueue: unreachable,
  },
  syncReview: { act: unreachable, read: unreachable },
  catalog: createCatalogService(services),
  warehouseResources: {
    get: unreachable,
    set: unreachable,
    reset: unreachable,
  },
  secrets: { list: unreachable, hints: unreachable },
  notificationSettings: { get: unreachable, set: unreachable },
  savedViews: { list: unreachable, create: unreachable, remove: unreachable },
  resourceUsage: { one: unreachable, list: unreachable },
  usageReport: { read: unreachable },
  questions: {
    visibleTo: unreachable,
    list: unreachable,
    get: unreachable,
    verifiedOnMetric: unreachable,
    create: unreachable,
    ask: unreachable,
    edit: unreachable,
    remove: unreachable,
    answer: unreachable,
    editAnswer: unreachable,
    removeAnswer: unreachable,
    verify: unreachable,
    docs: unreachable,
    docsGaps: unreachable,
    answersOn: unreachable,
    summary: unreachable,
  },
  pins: {
    list: unreachable,
    add: unreachable,
    reorder: unreachable,
    remove: unreachable,
  },
  recents: { record: unreachable, list: unreachable },
  home: { read: unreachable, setPreferences: unreachable },
  saved: {
    read: unreachable,
    state: unreachable,
    createFolder: unreachable,
    updateFolder: unreachable,
    removeFolder: unreachable,
    restoreFolder: unreachable,
    saveItem: unreachable,
    addBlock: unreachable,
    updateItem: unreachable,
    removeItem: unreachable,
  },
  teamAlerts: {
    list: unreachable,
    history: unreachable,
    change: unreachable,
    mute: unreachable,
    reset: unreachable,
  },
  alertEditors: { list: unreachable, change: unreachable },
  alertPreview: { preview: unreachable },
  askLimits: { ownUse: unreachable, get: unreachable, set: unreachable },
  ask: { ask: unreachable, read: unreachable, rate: unreachable },
  personalAlerts: {
    admit: unreachable,
    recipients: unreachable,
    findRecipient: unreachable,
    list: unreachable,
    create: unreachable,
    setLimit: unreachable,
    remove: unreachable,
    reset: unreachable,
  },
  pageExports: { list: unreachable, export: unreachable, get: unreachable },
  modelSql: unreachable,
  modelTests: unreachable,
  quality: {
    overview: unreachable,
    failingTests: unreachable,
    resource: unreachable,
  },
  mapTiles: { index: unreachable, tile: unreachable },
  modelPreviews: { get: unreachable },
  modelProfiles: { get: unreachable, request: unreachable },
  search: createSearchService({
    ...services,
    reports: { names: () => [], attributes: unreachable },
    limiter: createRateLimiter(pool),
    embedder: null,
  }),
  reports: createReportService({
    ui: DEFAULT_UI,
    ...services,
    reports: new Map(),
    projectRoot: process.cwd(),
  }),
  alertService: { evaluate: unreachable },
  pageService: createPageService({
    ...services,
    catalogService: createCatalogService(services),
    pages: {
      shell: { groups: [], filters: [], exports: [], csv: false },
      pages: [],
      actions: [],
      record_types: [],
      connections: [],
      alert_rules: [],
    },
  }),
  queries: createQueryService({
    ui: DEFAULT_UI,
    results: createQueryResultStore(pool),
    ...services,
    engine: createSemanticEngine({
      weekStarts: "monday",
      anfraUrl: new URL("http://127.0.0.1:1"),
      timeoutMs: 100,
    }),
    limiter: createRateLimiter(pool),
    publicBaseUrl: auth.baseUrl,
  }),
  serviceAccountKeys: createServiceAccountKeys({
    baseUrl: auth.baseUrl,
    pool,
    authorizer: {
      hasAdminPermission: createAuthorizer(cerbosUrl()).hasAdminPermission,
      authorize: unreachable,
    },
    audit: { record: unreachable },
    access: accessWith(),
  }),
};
// The page read's route mounts only with its service. Nothing here reaches
// it: every request below has no credential, or a junk one the route's own
// credential check refuses, before the service is called.
const app = createApp({
  ...deps,
  pageRead: { start: unreachable },
  openedPages: { record: unreachable },
  queryLimiter: createRateLimiter(pool),
});
const FONT = "acme-400.woff2";
const FONT_PATH = `/brand/fonts/${FONT}`;
const brandedApp = createApp({
  ...deps,
  brand: {
    ...DEFAULT_BRAND,
    fontFiles: [FONT],
    files: new Map([
      [
        `fonts/${FONT}`,
        { body: new Uint8Array(new ArrayBuffer(4)), type: "font/woff2" },
      ],
    ]),
  },
});
const SESSION_COOKIE = sessionCookieName(auth);

/** A route's pattern as a path a client could send: each parameter or wildcard becomes a sample segment. */
function samplePath(pattern: string): string {
  return pattern
    .replace(/:download_token\{[^}]+\}/g, "sample.csv")
    .replace(/:path\{[^}]+\}/g, "folder/sample.html")
    .replace(/:[^/]+/g, "sample")
    .replace(/\*/g, "sample");
}

/** Middleware registered with use(): it answers no request itself. */
function isMiddleware(route: RouterRoute): boolean {
  return route.method === "ALL" && route.path === "/*";
}

const JUNK_CREDENTIALS: Record<string, Record<string, string>> = {
  // A cookie that names no origin is refused first (http_security_test.ts).
  "a junk cookie": {
    cookie: `${SESSION_COOKIE}=junk`,
    origin: "http://localhost:3000",
  },
  "a junk token": { authorization: "Bearer junk" },
};

/**
 * Every entry in the app's route table, middleware included, asked without a
 * credential. A route is guarded when it answers 401; it must be guarded
 * exactly when it is not public. A route registered ahead of the gate, or
 * outside it, answers something else and is reported. A route off the list is
 * then sent a junk cookie and a junk token, which pass the gate: it must
 * answer 401 itself, or it trusts the gate to check what the gate never does.
 */
async function misjudgedRoutes<E extends Env>(
  target: Hono<E>,
  fonts: ReadonlySet<string> = new Set(),
): Promise<string[]> {
  const misjudged: string[] = [];
  for (const route of target.routes) {
    const path = samplePath(route.path);
    const method = route.method === "ALL" ? "GET" : route.method;
    const response = await target.request(path, { method });
    // The render exchange passes the session gate and checks its own one-use grant.
    const needsCredential =
      !isPublic(path, fonts) || path === "/api/v1/page-export-render/exchange";
    if ((response.status === 401) !== needsCredential) {
      misjudged.push(
        `${route.method} ${route.path} answered ${String(response.status)}`,
      );
      continue;
    }
    if (!needsCredential || isMiddleware(route)) continue;
    for (const [junk, headers] of Object.entries(JUNK_CREDENTIALS)) {
      const probed = await target.request(path, { method, headers });
      if (probed.status !== 401)
        misjudged.push(
          `${route.method} ${route.path} answered ${String(probed.status)} to ${junk}`,
        );
    }
  }
  return misjudged;
}

/**
 * What Hono's own router matches for each probe under a public prefix,
 * middleware aside. The prefix is public only because Better Auth, mounted on
 * it, checks its own credentials, so every probe must reach that mount and
 * nothing else: a route that shadows or joins it, by any pattern, shows here.
 */
function matchedUnderPrefix<E extends Env>(
  target: Hono<E>,
  probes: readonly string[],
): string[] {
  return probes.flatMap((probe) =>
    ["GET", "POST"].map((method) => {
      const matched = target.router
        .match(method, probe)[0]
        .map(([[, route]]) => route)
        .filter((route) => !isMiddleware(route))
        .map((route) => `${route.method} ${route.path}`);
      return `${method} ${probe} -> ${matched.join(", ")}`;
    }),
  );
}

/** A probe no route names, and each path Better Auth serves. */
const PROBES = [
  `/api/auth/probe-${randomUUID()}`,
  ...Object.values(auth.api).flatMap((endpoint) =>
    typeof endpoint.path === "string"
      ? [samplePath(`/api/auth${endpoint.path}`)]
      : [],
  ),
];

/** Public paths no route answers: a list left behind after its route moved or went. */
function publicPathsWithoutRoute<E extends Env>(
  target: Hono<E>,
  publicPaths: readonly string[],
): string[] {
  const registered = new Set(
    target.routes
      .filter((route) => route.method !== "ALL")
      .map((route) => route.path),
  );
  return publicPaths.filter((path) => !registered.has(path));
}

describe("the public list matches the app's route table", () => {
  it("finds /health in the route table", () => {
    expect(app.routes.map((route) => route.path)).toContain("/health");
  });

  it("finds the key routes in the route table, and none of them public", () => {
    const keyRoutes = app.routes.filter(
      (route) =>
        route.path.startsWith("/api/v1/admin/service-accounts/") &&
        /\/(?:api-)?keys(?:\/|$)/.test(route.path),
    );
    expect(keyRoutes.map((route) => `${route.method} ${route.path}`)).toEqual([
      "POST /api/v1/admin/service-accounts/:name/keys",
      "DELETE /api/v1/admin/service-accounts/:name/keys/:kid",
      "POST /api/v1/admin/service-accounts/:name/api-keys",
      "DELETE /api/v1/admin/service-accounts/:name/api-keys/:id",
    ]);
    expect(keyRoutes.map((route) => isPublic(route.path))).toEqual([
      false,
      false,
      false,
      false,
    ]);
  });

  it("guards every route that is not public, and only those", async () => {
    expect(await misjudgedRoutes(app)).toEqual([]);
  });

  it("walks a branded app's font routes: public only through the font set built at start", async () => {
    expect(brandedApp.routes.some((route) => route.path === FONT_PATH)).toBe(
      true,
    );
    expect(isPublic(FONT_PATH)).toBe(false);
    expect(isPublic(FONT_PATH, new Set([FONT_PATH]))).toBe(true);
    expect(isPublic("/brand/fonts/other-400.woff2", new Set([FONT_PATH]))).toBe(
      false,
    );
    expect(await misjudgedRoutes(brandedApp, new Set([FONT_PATH]))).toEqual([]);
    expect(await misjudgedRoutes(brandedApp)).toEqual([
      `GET ${FONT_PATH} answered 200`,
    ]);
  });

  it("points every public path at a route that exists", () => {
    expect(publicPathsWithoutRoute(app, PUBLIC_PATHS)).toEqual([]);
  });

  it("registers exactly the docs GET and HEAD handlers under the public prefix", () => {
    expect(
      app.routes
        .filter(
          (route) => route.path === "/docs" || route.path.startsWith("/docs/"),
        )
        .map((route) => `${route.method} ${route.path}`),
    ).toEqual(["GET /docs", "HEAD /docs", "GET /docs/*", "HEAD /docs/*"]);
  });

  it("routes every path under the prefix to Better Auth's mount, and to nothing else", () => {
    const matched = matchedUnderPrefix(app, PROBES);
    expect(PROBES.length).toBeGreaterThan(20);
    expect(matched).toEqual(
      matched.map((line) => line.replace(/-> .*$/, "-> ALL /api/auth/*")),
    );
    expect(`${auth.options.basePath}/`).toBe(PUBLIC_PREFIXES[0]);
    expect(matchedUnderPrefix(app, ["/docs/", "/docs/guide/"])).toEqual([
      "GET /docs/ -> GET /docs/*",
      "POST /docs/ -> ",
      "GET /docs/guide/ -> GET /docs/*",
      "POST /docs/guide/ -> ",
    ]);
    expect(PUBLIC_PREFIXES).toHaveLength(2);
  });

  it("would catch a route that joins the mount by a pattern, and a mount moved elsewhere", () => {
    const shadowed = new Hono();
    shadowed.all("/api/auth/*", (c) => c.text("Better Auth"));
    shadowed.get("/api/:area/get-session", (c) => c.text("a route of our own"));
    const moved = new Hono();
    moved.all("/auth/*", (c) => c.text("Better Auth, mounted elsewhere"));
    const probe = ["/api/auth/get-session"];
    expect(matchedUnderPrefix(shadowed, probe)).toEqual([
      "GET /api/auth/get-session -> ALL /api/auth/*, GET /api/:area/get-session",
      "POST /api/auth/get-session -> ALL /api/auth/*",
    ]);
    expect(matchedUnderPrefix(moved, probe)).toEqual([
      "GET /api/auth/get-session -> ",
      "POST /api/auth/get-session -> ",
    ]);
  });

  it("would catch a route registered ahead of the gate, and a public path with no route", async () => {
    const leaky = new Hono();
    leaky.get("/leak", (c) => c.text("open"));
    leaky.use(createGate(SESSION_COOKIE));
    leaky.get("/health", (c) => c.text("ok"));
    leaky.get("/runs/:id", (c) => c.text("trusts the gate"));
    leaky.get("/checks", (c) => c.json({ error: "unauthorized" }, 401));
    expect(await misjudgedRoutes(leaky)).toEqual([
      "GET /leak answered 200",
      "GET /runs/:id answered 200 to a junk cookie",
      "GET /runs/:id answered 200 to a junk token",
    ]);
    expect(publicPathsWithoutRoute(leaky, ["/health", "/gone"])).toEqual([
      "/gone",
    ]);
  });
});

describe("the page routes a view as someone else may read", () => {
  it("are the definition and the preview: the only GET routes under /api/v1/pages/", () => {
    // The impersonation guard admits a GET or HEAD of any path under
    // /api/v1/pages/ but the preview's (auth/impersonation-guard.ts). A new
    // route there would be admitted unreviewed, so it fails here first: review
    // it in the guard, then list it.
    expect(
      [
        ...new Set(
          app.routes
            .filter(
              (route) =>
                !isMiddleware(route) &&
                ["GET", "HEAD", "ALL"].includes(route.method) &&
                route.path.startsWith("/api/v1/pages/"),
            )
            .map((route) => `${route.method} ${route.path}`),
        ),
      ].sort(),
    ).toEqual([
      "GET /api/v1/pages/:path{.+?}",
      "GET /api/v1/pages/:path{.+}/preview",
    ]);
  });
});

describe("the gate", () => {
  it("answers 401 to a path no route has, rather than saying whether it exists", async () => {
    for (const path of ["/", "/api/v1/runs", "/api/mcp", "/no-such-path"]) {
      const response = await app.request(path);
      expect(response.status, path).toBe(401);
      expect(await response.json()).toEqual({ error: "unauthorized" });
    }
  });
});

describe("the gate and a signed-out browser", () => {
  const BROWSER = "text/html,application/xhtml+xml,*/*;q=0.8";

  it("sends a browser to sign-in from a screen path only, and every other route still answers 401", async () => {
    const misjudged: string[] = [];
    for (const route of app.routes) {
      const path = samplePath(route.path);
      if (isPublic(path)) continue;
      for (const method of ["GET", "HEAD", "POST"]) {
        const response = await app.request(path, {
          method,
          headers: { accept: BROWSER },
        });
        const screen = method !== "POST" && isScreenPath(path, DEFAULT_UI);
        const expected = screen
          ? `302 /sign-in?return=${encodeURIComponent(path)}`
          : "401 null";
        const answered = `${String(response.status)} ${String(response.headers.get("location"))}`;
        if (answered !== expected)
          misjudged.push(`${method} ${route.path} answered ${answered}`);
      }
    }
    expect(misjudged).toEqual([]);
  });

  it("is not a public path: the screens stay off the list", () => {
    for (const path of SPA_PATHS)
      expect(isPublic(samplePath(path))).toBe(false);
  });

  it("redirects nothing a client that is no browser asks for, nor a request with a credential", async () => {
    const gated = new Hono();
    gated.use(createGate(SESSION_COOKIE, new Map(), () => true));
    gated.get("/*", (c) => c.text("reached"));
    for (const accept of [undefined, "application/json", "*/*"]) {
      const response = await gated.request("/catalog", {
        headers: accept === undefined ? {} : { accept },
      });
      expect(response.status, accept).toBe(401);
    }
    for (const credential of [
      { cookie: `${SESSION_COOKIE}=x` },
      { authorization: "Bearer x" },
    ]) {
      const response = await gated.request("/catalog", {
        headers: { accept: BROWSER, ...credential },
      });
      expect(await response.text()).toBe("reached");
    }
    const bare = new Hono();
    bare.use(createGate(SESSION_COOKIE));
    expect(
      (await bare.request("/catalog", { headers: { accept: BROWSER } })).status,
    ).toBe(401);
  });
});

describe("the gate and the connector's challenge", () => {
  const METADATA =
    'Bearer resource_metadata="http://localhost:3000/.well-known/oauth-protected-resource/api/mcp"';

  it("tells a client with no credential where to learn how to get one, at the connector only", async () => {
    const connector = await app.request("/api/mcp", { method: "POST" });
    expect(connector.status).toBe(401);
    expect(connector.headers.get("www-authenticate")).toBe(METADATA);
    for (const path of ["/api/v1/runs", "/api/mcp/", "/", "/api/mcp2"]) {
      const response = await app.request(path);
      expect(response.status, path).toBe(401);
      expect(response.headers.get("www-authenticate"), path).toBeNull();
    }
  });

  it("is a gate with no challenge unless it is given one", async () => {
    const bare = new Hono();
    bare.use(createGate(SESSION_COOKIE));
    expect(
      (await bare.request("/api/mcp")).headers.get("www-authenticate"),
    ).toBeNull();
  });
});

describe("the gate and a credential", () => {
  const ROUTELESS = "/api/v1/runs";

  it("lets through a request carrying the session cookie by its exact name, to a route that checks it", async () => {
    expect(SESSION_COOKIE).toBe("better-auth-3000.session_token");
    const response = await app.request(ROUTELESS, {
      headers: { cookie: `${SESSION_COOKIE}=anything` },
    });
    expect(response.status).toBe(404);
  });

  it("lets through a request carrying an Authorization header", async () => {
    const response = await app.request(ROUTELESS, {
      headers: { authorization: "Bearer anything" },
    });
    expect(response.status).toBe(404);
  });

  it.each([
    ["another cookie", { cookie: "theme=dark" }],
    ["a name that only contains it", { cookie: `x${SESSION_COOKIE}=1` }],
    ["a name that only starts like it", { cookie: `${SESSION_COOKIE}x=1` }],
    ["the https name on http", { cookie: `__Secure-${SESSION_COOKIE}=1` }],
    ["the session cookie empty", { cookie: `${SESSION_COOKIE}=` }],
    ["an empty Authorization header", { authorization: "" }],
  ])("turns away %s", async (_, headers) => {
    const response = await app.request(ROUTELESS, { headers });
    expect(response.status).toBe(401);
  });
});

describe("isPublic", () => {
  it("opens the core's stylesheet by its exact name, and no neighbour", () => {
    expect(isPublic("/brand/access.css")).toBe(true);
    for (const path of [
      "/brand/access.css/",
      "/brand/Access.css",
      "/brand/access.css.map",
      "/brand/sub/access.css",
      "/access.css",
    ])
      expect(isPublic(path), path).toBe(false);
  });

  it("opens exactly what the list and the prefix name", () => {
    expect(PUBLIC_PATHS).toEqual([
      "/health",
      "/docs",
      "/api/v1/downloads/:download_token{[^\\x2f]+\\.csv}",
      "/api/v1/page-export-render/exchange",
      "/.well-known/oauth-authorization-server/api/auth",
      "/.well-known/oauth-protected-resource/api/mcp",
      "/sign-in",
      "/set-password",
      "/device",
      // The brand's files, each by name and no folder as a whole.
      ...[
        "brand.json",
        "palette.css",
        "look.css",
        "app.css",
        "project.css",
        "favicon.svg",
        "favicon.ico",
        "apple-touch-icon.png",
        "icon-192.png",
        "icon-512.png",
        "icon-maskable-512.png",
        "social.png",
        // The sign-in photo and video, one name for each kind.
        "sign-in.jpg",
        "sign-in.png",
        "sign-in.webp",
        "sign-in.mp4",
        ...["logo", "logo-dark", "mark", "mark-dark"].flatMap((role) => [
          `${role}.svg`,
          `${role}.png`,
        ]),
        "access.css",
      ].map((name) => `/brand/${name}`),
      // The three favicons again at the root, and nothing else of the brand.
      "/favicon.ico",
      "/favicon.svg",
      "/apple-touch-icon.png",
    ]);
    expect(PUBLIC_PREFIXES).toEqual(["/api/auth/", "/docs/"]);
    expect(isPublic("/health")).toBe(true);
    expect(isPublic("/sign-in")).toBe(true);
    expect(isPublic("/sign-in/")).toBe(false);
    expect(isPublic("/set-password")).toBe(true);
    expect(isPublic("/set-password/")).toBe(false);
    expect(isPublic("/favicon.ico")).toBe(true);
    expect(isPublic("/favicon.ico/")).toBe(false);
    expect(isPublic("/logo.svg")).toBe(false);
    expect(isPublic("/brand.json")).toBe(false);
    expect(isPublic("/.well-known/oauth-authorization-server/api/auth")).toBe(
      true,
    );
    expect(isPublic("/api/auth/get-session")).toBe(true);
    expect(isPublic("/api/auth/dev/sign-in")).toBe(true);
  });

  it("does not open a path that merely starts or ends like the prefix", () => {
    for (const path of [
      "/docs-extra/",
      "/DOCS/",
      "/x/docs/",
      "/api/auth",
      "/api/authority/x",
      "/api/auth-admin/x",
      "/API/auth/x",
      "/api/v1/auth/x",
      "/x/api/auth/y",
      "api/auth/x",
    ]) {
      expect(isPublic(path), path).toBe(false);
    }
  });

  it("does not open a path that merely starts or ends like a public one", () => {
    for (const path of [
      "/health/",
      "/health/extra",
      "/healthz",
      "/Health",
      "/api/health",
      "/health/../runs",
      "/.well-known/oauth-authorization-server",
      "/.well-known/oauth-authorization-server/api/auth/",
      "/.well-known/oauth-authorization-server/api/authx",
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/",
      "/.well-known/oauth-protected-resource/api/v1",
      "/.well-known/oauth-protected-resource/api/mcp/",
      "/.well-known/openid-configuration",
      "/brand",
      "/brand/",
      "/brand/evil.html",
      "/brand/index.html",
      "/brand/mark.svg/",
      "/brand/Mark.svg",
      "/brand/mark.svg.map",
      "/brand/sub/mark.svg",
      "",
    ]) {
      expect(isPublic(path), path).toBe(false);
    }
  });
});

/**
 * Every /api/v1 route in the app's table. Each test below reads it on its own,
 * so a changed count or list fails its own test and never stops the walk.
 */
const restPaths = new Set(
  app.routes
    .filter((route) => route.path.startsWith("/api/v1/"))
    .map((route) => route.path),
);

/**
 * Every /api/v1 route, pinned. A route added or removed changes this list in
 * the same pull request, and a failure names the path that moved.
 */
const PINNED_REST_PATHS: readonly string[] = [
  "/api/v1/action-sends",
  "/api/v1/actions/:name",
  "/api/v1/actions/sends/:id",
  "/api/v1/actions/sends/:id/continue",
  "/api/v1/admin/access-test",
  "/api/v1/admin/access/assignments",
  "/api/v1/admin/access/changes",
  "/api/v1/admin/access/changes/preview",
  "/api/v1/admin/access/invitations",
  "/api/v1/admin/access/password-links",
  "/api/v1/admin/access/pauses",
  "/api/v1/admin/access/pauses/:kind/:name",
  "/api/v1/admin/access/actions",
  "/api/v1/admin/access/roles",
  "/api/v1/admin/people/:id/access",
  "/api/v1/admin/people/:id/actions",
  "/api/v1/admin/people/:id/assistants",
  "/api/v1/admin/assistants",
  "/api/v1/admin/audit",
  "/api/v1/admin/connections",
  "/api/v1/admin/connections/:id",
  "/api/v1/admin/people",
  "/api/v1/admin/people/:email/title",
  "/api/v1/admin/policy-tags/:tag/people",
  "/api/v1/admin/secrets",
  "/api/v1/admin/secrets/hints",
  "/api/v1/admin/service-accounts",
  "/api/v1/admin/service-accounts/:name/api-keys",
  "/api/v1/admin/service-accounts/:name/api-keys/:id",
  "/api/v1/admin/service-accounts/:name/keys",
  "/api/v1/admin/service-accounts/:name/keys/:kid",
  "/api/v1/admin/usage",
  "/api/v1/alerts",
  "/api/v1/alerts/:rule/test",
  "/api/v1/alerts/preview",
  "/api/v1/answers/:id",
  "/api/v1/answers/:id/verify",
  "/api/v1/apps/:name/metrics",
  "/api/v1/apps/:name/people",
  "/api/v1/apps/:name/reads/:read",
  "/api/v1/apps/:name/token",
  "/api/v1/apps/:name/work/:work/:key",
  "/api/v1/ask-in-search/:id/rating",
  "/api/v1/ask-in-search/ask",
  "/api/v1/ask-in-search/ask/read",
  "/api/v1/ask-in-search/limits",
  "/api/v1/ask-in-search/prepared",
  "/api/v1/ask-in-search/use",
  "/api/v1/book",
  "/api/v1/book/areas/:area",
  "/api/v1/brand.schema.json",
  "/api/v1/cache",
  "/api/v1/catalog/models",
  "/api/v1/catalog/models/:name/pages",
  "/api/v1/catalog/models/:name/preview",
  "/api/v1/catalog/models/:name/profile",
  "/api/v1/catalog/models/:name/sql",
  "/api/v1/catalog/models/:name/tests",
  "/api/v1/catalog/models/folders",
  "/api/v1/catalog/policy-tags",
  "/api/v1/catalog/policy-tags/:name",
  "/api/v1/catalog/raw-tables/:name/preview",
  "/api/v1/catalog/raw-tables/:name/profile",
  "/api/v1/catalog/sources",
  "/api/v1/catalog/syncs",
  "/api/v1/catalog/tree",
  "/api/v1/curation/alert-editors",
  "/api/v1/curation/changes",
  "/api/v1/curation/teams",
  "/api/v1/curation/teams/:role",
  "/api/v1/datasets/:name",
  "/api/v1/downloads/:download_token{[^\\x2f]+\\.csv}",
  "/api/v1/goals",
  "/api/v1/labels",
  "/api/v1/labels/:name",
  "/api/v1/lineage/:node",
  "/api/v1/map-tiles",
  "/api/v1/map-tiles/:version/:z/:x/:y",
  "/api/v1/me",
  "/api/v1/me/alert-recipients",
  "/api/v1/me/alerts",
  "/api/v1/me/alerts/:id",
  "/api/v1/me/alerts/:id/reset",
  "/api/v1/me/connections",
  "/api/v1/me/connections/:id",
  "/api/v1/me/connections/:id/apps/:app",
  "/api/v1/me/requests",
  "/api/v1/requests/:id",
  "/api/v1/requests/:id/approve",
  "/api/v1/requests/:id/decline",
  "/api/v1/me/follows",
  "/api/v1/me/follows/:metric",
  "/api/v1/me/home",
  "/api/v1/me/home/preferences",
  "/api/v1/me/metrics",
  "/api/v1/me/notification-settings",
  "/api/v1/me/notifications",
  "/api/v1/me/notifications/:id/read",
  "/api/v1/me/notifications/count",
  "/api/v1/me/notifications/read",
  "/api/v1/me/pins",
  "/api/v1/me/preferences",
  "/api/v1/me/recents",
  "/api/v1/me/saved",
  "/api/v1/me/saved/blocks",
  "/api/v1/me/saved/folders",
  "/api/v1/me/saved/folders/:id",
  "/api/v1/me/saved/folders/restore",
  "/api/v1/me/saved/items",
  "/api/v1/me/saved/state",
  "/api/v1/me/sign-out-everywhere",
  "/api/v1/me/team-alerts/:id/mute",
  "/api/v1/me/views",
  "/api/v1/me/views/:id",
  "/api/v1/me/work",
  "/api/v1/metrics/:dataset/:metric/bridge",
  "/api/v1/metrics/:dataset/:metric/drivers",
  "/api/v1/metrics/:name",
  "/api/v1/metrics/:name/owner",
  "/api/v1/metrics/:name/owners",
  "/api/v1/metrics/:name/rows",
  "/api/v1/metrics/:name/values",
  "/api/v1/metrics/owners",
  "/api/v1/openapi.json",
  "/api/v1/ops/chain",
  "/api/v1/ops/check",
  "/api/v1/ops/diff/:sha",
  "/api/v1/ops/disk/:request_id",
  "/api/v1/ops/doctor",
  "/api/v1/ops/jobs/:job",
  "/api/v1/ops/metrics",
  "/api/v1/ops/queries",
  "/api/v1/ops/requests/:id",
  "/api/v1/ops/rollback/current",
  "/api/v1/ops/runs/:id",
  "/api/v1/ops/top",
  "/api/v1/ops/usage",
  "/api/v1/ops/whoami",
  "/api/v1/page-export-render/exchange",
  "/api/v1/page-exports/:id",
  "/api/v1/pages/:path{.+?}",
  "/api/v1/pages/:path{.+}/export",
  "/api/v1/pages/:path{.+}/opened",
  "/api/v1/pages/:path{.+}/preview",
  "/api/v1/pages/:path{.+}/read",
  "/api/v1/quality",
  "/api/v1/quality/:kind/:key{.+}",
  "/api/v1/query",
  "/api/v1/query-results/:csv_id{[^\\x2f]+\\.csv}",
  "/api/v1/query-results/:id",
  "/api/v1/questions",
  "/api/v1/questions/:id",
  "/api/v1/questions/:id/answers",
  "/api/v1/questions/:id/docs",
  "/api/v1/questions/:id/docs/close",
  "/api/v1/questions/answers",
  "/api/v1/questions/docs",
  "/api/v1/questions/summary",
  "/api/v1/records/:type",
  "/api/v1/records/:type/:id/history",
  "/api/v1/records/:type/find",
  "/api/v1/reports",
  "/api/v1/reports/:path{.+\\.html}",
  "/api/v1/reports/:path{.+\\.html}/definition",
  "/api/v1/reports/:path{.+\\.html}/preview",
  "/api/v1/search",
  "/api/v1/settings/warehouse-resources",
  "/api/v1/shell",
  "/api/v1/sync",
  "/api/v1/sync/:name",
  "/api/v1/sync/:name/discard",
  "/api/v1/sync/:name/run",
  "/api/v1/teams/:role/alerts",
  "/api/v1/teams/:role/alerts/:id",
  "/api/v1/teams/:role/alerts/:id/history",
  "/api/v1/teams/:role/alerts/:id/reset",
  "/api/v1/terms/:name",
  "/api/v1/usage",
  "/api/v1/usage/:kind/:key{.+}",
  "/api/v1/verify/review",
];

describe("every REST endpoint", () => {
  const paths = restPaths;

  it("lists the same REST endpoints as openapi.json", () => {
    const schema = z
      .object({ paths: z.record(z.string(), z.unknown()) })
      .parse(
        JSON.parse(
          readFileSync(new URL("../../openapi.json", import.meta.url), "utf8"),
        ),
      );
    expect(
      [...paths]
        .map((path) =>
          path
            .replace(/:([a-z_]+)(?:\{[^}]+\})?/gi, "{$1}")
            .replace("{download_token}", "{token}.csv")
            .replace("{csv_id}", "{id}.csv"),
        )
        .sort(),
    ).toEqual(
      Object.keys(schema.paths)
        .filter((path) => path.startsWith("/api/v1/"))
        .sort(),
    );
  });

  it("pins every REST endpoint by path, and names any added or missing", () => {
    const pinned = new Set(PINNED_REST_PATHS);
    expect(pinned.size, "a path pinned twice").toBe(PINNED_REST_PATHS.length);
    expect({
      added: [...paths].filter((path) => !pinned.has(path)).sort(),
      missing: [...pinned].filter((path) => !paths.has(path)).sort(),
    }).toEqual({ added: [], missing: [] });
    // 136: /api/v1/cache, the answer cache's version (#221), joined the two
    // contract routes; pages_security_test.ts proves it refuses without a credential.
    // 137: /api/v1/me/saved/blocks, a block put in a person's space;
    // rest/space_security_test.ts proves it takes only a person's own sign-in.
    // 138: /api/v1/pages/*/opened, a page read ahead and then opened. The walk
    // above proves it refuses without a credential, and
    // rest/page-read_security_test.ts whose read it takes.
    // 141: the project's policy tags, /api/v1/catalog/policy-tags and one by
    // name, and /api/v1/admin/policy-tags/*/people, who sees a tag's real
    // values. The walk above proves each refuses without a credential;
    // services/policy-tag-catalog_security_test.ts and
    // services/admin-people_security_test.ts prove what each one shows.
    // 143: /api/v1/admin/secrets and its hints. The walk above proves they
    // refuse without a credential, and services/secrets_security_test.ts who
    // gets what of either.
    // 144 and 145: /api/v1/map-tiles and one of its tiles, the street map of the
    // places the pages name; rest/map-tiles_security_test.ts proves who reads them.
    // 146: /api/v1/admin/access/roles, the project's roles and what each opens.
    // The walk above proves it refuses without a credential, and
    // services/admin-people_security_test.ts that only an admin reads it.
    // 147: /api/v1/catalog/models/:name/pages, the pages that use a model. The
    // walk above proves it refuses without a credential, and
    // services/catalog-facts_security_test.ts which pages it names to whom.
    // 148: /api/v1/metrics/:name/rows, the rows behind a number. The walk above
    // proves it refuses without a credential, and
    // services/metric-rows_security_test.ts who may list which rows.
    // 149: /api/v1/admin/people/:id/access, what one person can do and which
    // role gives it. The walk above proves it refuses without a credential, and
    // services/admin-people_security_test.ts that only an admin reads it.
    // 150: /api/v1/records/:type/find, a declared record type listed by
    // filter. The walk above proves it refuses without a credential, and
    // rest/records_security_test.ts who may list which records.
    // 151: /api/v1/alerts/preview, an alert rule over its recent periods. The
    // walk above proves it refuses without a credential, and
    // rest/alert-preview_security_test.ts who may preview which rule.
    // 153: the two resets of an alert. The walk above proves they refuse
    // without a credential, and db/alert-reset_security_test.ts,
    // services/team-alerts_security_test.ts and
    // rest/notification-settings_security_test.ts who may reset which alert.
    // 154: /api/v1/ops/chain, the newest run of the whole chain and its start.
    // The walk above proves it refuses without a credential, and
    // ops/chain-routes_security_test.ts who may read it and who may start one.
    // 155: /api/v1/apps/:name/token, the signed statement an app's page gets of
    // the person in front of it. The walk above proves it refuses without a
    // credential, and rest/apps_security_test.ts who may have one for which app.
    // 156: /api/v1/apps/:name/reads/:read, the answer of a read an app declares.
    // The walk above proves it refuses without a credential, and
    // rest/app-reads_security_test.ts who is answered, with whose numbers.
    // 157: /api/v1/action-sends, the sends of actions: your own, and everyone's
    // for an administrator. The walk above proves it refuses without a
    // credential, and services/action-sent_security_test.ts who may read whose.
    // 159: /api/v1/admin/access/actions and /api/v1/admin/people/:id/actions, what
    // each role and one person may do with the project's actions. The walk above
    // proves they refuse without a credential, and
    // services/action-rights_security_test.ts that only an admin reads them.
    // 162: /api/v1/apps/:name/work/:work/:key, what an app says waits for its
    // people, /api/v1/apps/:name/people, who holds a permission in it, and
    // /api/v1/me/work, what waits for the person asking. The walk above proves
    // each refuses without a credential, and rest/app-work_security_test.ts which
    // account may call the first two and who sees what in the third.
    // 164: /api/v1/admin/access/pauses and one name of it, the apps and connections
    // a person can pause. The walk above proves they refuse without a credential,
    // and rest/pauses_security_test.ts who may read and who may change them.
    // 165: /api/v1/admin/access/changes/preview, what a change of access would open.
    // The walk above proves it refuses without a credential, and
    // services/access-sensitive_security_test.ts that only who may change access reads it.
    // 166: /api/v1/apps/:name/metrics, the words of the metrics of an app's
    // reads. The walk above proves it refuses without a credential, and
    // rest/app-reads_security_test.ts who is told of which metric.
    // 167: /api/v1/actions/sends/:id/continue, which lets a send that waits for a person
    // go on. The walk above proves it refuses without a credential, and
    // services/action-continue_security_test.ts who may continue which send.
    // 168: /api/v1/me/connections/:id/apps/:app, what a person lets one assistant do.
    // The walk above proves it refuses without a credential, and
    // services/assistant-choices_security_test.ts that only their own browser writes it.
    // 170: /api/v1/admin/assistants and /api/v1/admin/people/:id/assistants, what the
    // assistants of a role and of one person get. The walk above proves they refuse
    // without a credential, and rest/admin-people_security_test.ts that only an admin
    // reads them.
    // 174: /api/v1/me/requests and /api/v1/requests/:id with its approve and decline, what
    // a person's assistant asks of them. The walk above proves they refuse without a
    // credential, and services/assistant-requests_security_test.ts that only the person's
    // own browser session sees or answers one.
    // 176: the limits of Ask AI and your own use of it. The walk above proves
    // they refuse without a credential, and
    // rest/ask-in-search_security_test.ts who may read and change them.
    // 179: a question to Ask AI, the read of its new block and its rating. The
    // walk above proves they refuse without a credential, and
    // ask/ask_security_test.ts who may ask.
    // 180: the open demo's prepared questions. The walk above proves they refuse
    // without a credential, and auth/anonymous_security_test.ts that the open
    // demo's visitor may read them.
    expect(paths.size).toBe(180);
    for (const path of [
      "/api/v1/cache",
      "/api/v1/alerts",
      "/api/v1/alerts/:rule/test",
      "/api/v1/alerts/preview",
      "/api/v1/goals",
      "/api/v1/me/metrics",
      "/api/v1/me/alert-recipients",
      "/api/v1/me/alerts",
      "/api/v1/me/alerts/:id",
      "/api/v1/me/alerts/:id/reset",
      "/api/v1/me/views",
      "/api/v1/me/views/:id",
      "/api/v1/usage",
      "/api/v1/usage/:kind/:key{.+}",
      "/api/v1/admin/usage",
      "/api/v1/me/pins",
      "/api/v1/me/saved",
      "/api/v1/me/saved/state",
      "/api/v1/me/saved/folders",
      "/api/v1/me/saved/folders/restore",
      "/api/v1/me/saved/folders/:id",
      "/api/v1/me/saved/blocks",
      "/api/v1/me/saved/items",
      "/api/v1/questions",
      "/api/v1/questions/docs",
      "/api/v1/questions/summary",
      "/api/v1/questions/answers",
      "/api/v1/questions/:id",
      "/api/v1/questions/:id/answers",
      "/api/v1/questions/:id/docs",
      "/api/v1/questions/:id/docs/close",
      "/api/v1/answers/:id",
      "/api/v1/answers/:id/verify",
      "/api/v1/me/notifications",
      "/api/v1/me/notifications/count",
      "/api/v1/me/notifications/:id/read",
      "/api/v1/me/notifications/read",
      "/api/v1/records/:type",
      "/api/v1/records/:type/:id/history",
      "/api/v1/records/:type/find",
      "/api/v1/sync",
      "/api/v1/sync/:name",
      "/api/v1/sync/:name/run",
      "/api/v1/sync/:name/discard",
      "/api/v1/verify/review",
      "/api/v1/pages/:path{.+}/read",
      "/api/v1/pages/:path{.+}/opened",
      "/api/v1/actions/sends/:id/continue",
      "/api/v1/apps/:name/token",
      "/api/v1/apps/:name/reads/:read",
      "/api/v1/apps/:name/metrics",
      "/api/v1/apps/:name/work/:work/:key",
      "/api/v1/apps/:name/people",
      "/api/v1/me/work",
    ])
      expect(paths.has(path), path).toBe(true);
    expect(paths.has("/api/v1/me")).toBe(true);
    expect(paths.has("/api/v1/me/preferences")).toBe(true);
    expect(paths.has("/api/v1/catalog/tree")).toBe(true);
    expect(paths.has("/api/v1/metrics/:name/values")).toBe(true);
    expect(paths.has("/api/v1/metrics/:name/rows")).toBe(true);
    expect(paths.has("/api/v1/metrics/:dataset/:metric/bridge")).toBe(true);
    expect(paths.has("/api/v1/metrics/:dataset/:metric/drivers")).toBe(true);
    expect(paths.has("/api/v1/book")).toBe(true);
    expect(paths.has("/api/v1/book/areas/:area")).toBe(true);
    expect(paths.has("/api/v1/quality")).toBe(true);
    expect(paths.has("/api/v1/quality/:kind/:key{.+}")).toBe(true);

    for (const path of [
      "top",
      "runs/:id",
      "queries",
      "diff/:sha",
      "doctor",
      "whoami",
      "check",
      "disk/:request_id",
      "jobs/:job",
      "requests/:id",
      "rollback/current",
    ])
      expect(paths.has(`/api/v1/ops/${path}`), path).toBe(true);
    expect(paths.has("/api/v1/ops/metrics")).toBe(true);
    expect(paths.has("/api/v1/query-results/:id")).toBe(true);
    expect(paths.has("/api/v1/query-results/:csv_id{[^\\x2f]+\\.csv}")).toBe(
      true,
    );
  });

  it("walks every REST endpoint and opens only the token download and render exchange", () => {
    expect(paths.size).toBeGreaterThan(0);
    expect([...paths].filter((path) => isPublic(path))).toEqual([
      "/api/v1/downloads/:download_token{[^\\x2f]+\\.csv}",
      "/api/v1/page-export-render/exchange",
    ]);
  });
});

it("walks every route group mounted by app.ts", () => {
  const groups: Record<string, string | string[]> = {
    warehouseResourceRoutes: "/api/v1/settings/warehouse-resources",
    secretRoutes: "/api/v1/admin/secrets",
    notificationSettingsRoutes: "/api/v1/me/notification-settings",
    teamAlertRoutes: "/api/v1/teams/:role/alerts",
    alertEditorRoutes: "/api/v1/curation/alert-editors",
    personalAlertRoutes: "/api/v1/me/alerts",
    savedViewRoutes: "/api/v1/me/views",
    usageRoutes: "/api/v1/usage",
    usageReportRoutes: "/api/v1/admin/usage",
    pinRoutes: "/api/v1/me/pins",
    homeRoutes: "/api/v1/me/recents",
    savedRoutes: "/api/v1/me/saved",
    questionRoutes: "/api/v1/questions",
    pageExportRenderRoutes: "/api/v1/page-export-render/exchange",
    pageExportRoutes: "/api/v1/page-exports/:id",
    notificationRoutes: "/api/v1/me/notifications",
    syncRoutes: "/api/v1/sync",
    verifyRoutes: "/api/v1/verify/review",
    brandRoutes: "/brand/access.css",
    adminRoutes: "/api/v1/admin/service-accounts/:name/keys",
    connectionRoutes: "/api/v1/admin/connections",
    curationRoutes: "/api/v1/me/home",
    metricOwnersRoutes: "/api/v1/metrics/:name/owners",
    myMetricsRoutes: "/api/v1/me/metrics",
    goalsRoutes: "/api/v1/goals",
    accessManagementRoutes: "/api/v1/admin/access/changes",
    adminPeopleRoutes: "/api/v1/admin/people",
    assistantRequestRoutes: "/api/v1/requests/:id/approve",
    assistantChoiceRoutes: "/api/v1/me/connections/:id/apps/:app",
    meRoutes: "/api/v1/me",
    contractRoutes: "/api/v1/openapi.json",
    opsUsageRoutes: "/api/v1/ops/usage",
    metricsRoutes: "/api/v1/ops/metrics",
    opsReadRoutes: "/api/v1/ops/top",
    opsJobRoutes: "/api/v1/ops/jobs/:job",
    opsChainRoutes: "/api/v1/ops/chain",
    catalogRoutes: "/api/v1/catalog/tree",
    modelSqlRoutes: "/api/v1/catalog/models/:name/sql",
    modelTestsRoutes: "/api/v1/catalog/models/:name/tests",
    qualityRoutes: "/api/v1/quality/:kind/:key{.+}",
    mapTileRoutes: "/api/v1/map-tiles/:version/:z/:x/:y",
    modelPreviewRoutes: "/api/v1/catalog/models/:name/preview",
    modelProfileRoutes: "/api/v1/catalog/models/:name/profile",
    metricValuesRoutes: "/api/v1/metrics/:name/values",
    metricRowsRoutes: "/api/v1/metrics/:name/rows",
    metricExplainRoutes: "/api/v1/metrics/:dataset/:metric/bridge",
    bookRoutes: "/api/v1/book",
    queryRoutes: "/api/v1/query",
    queryResultRoutes: "/api/v1/query-results/:id",
    downloadRoutes: "/api/v1/downloads/:download_token{[^\\x2f]+\\.csv}",
    reportRoutes: "/api/v1/reports",
    alertRoutes: "/api/v1/alerts",
    alertPreviewRoutes: "/api/v1/alerts/preview",
    askInSearchRoutes: "/api/v1/ask-in-search/use",
    askPreparedRoutes: "/api/v1/ask-in-search/prepared",
    pageRoutes: "/api/v1/shell",
    recordRoutes: "/api/v1/records/:type",
    actionRoutes: "/api/v1/actions/:name",
    appRoutes: "/api/v1/apps/:name/token",
    reportPreviewRoutes: [
      "/api/v1/reports/:path{.+\\.html}/preview",
      "/api/v1/pages/:path{.+}/preview",
    ],
    docsRoute: "/docs",
    spaRoutes: "/",
    reportFrameRoutes: "/report-frame",
    navFrameRoutes: "/nav-frame",
    reportPreviewHostRoutes: "/report-preview",
  };
  const source = ts.createSourceFile(
    "app.ts",
    readFileSync(new URL("../app.ts", import.meta.url), "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const mounted: string[] = [];
  function visit(node: ts.Node) {
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(source) === "app.route"
    ) {
      const factory = node.arguments[1];
      if (!factory || !ts.isCallExpression(factory))
        throw new Error("Unrecognized route mount");
      mounted.push(factory.expression.getText(source));
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  expect(mounted.sort()).toEqual(
    Object.entries(groups)
      .flatMap(([name, paths]) =>
        (Array.isArray(paths) ? paths : [paths]).map(() => name),
      )
      .sort(),
  );
  for (const path of Object.values(groups).flat())
    expect(app.routes.map((route) => route.path)).toContain(path);
});

it("opens only one download token segment ending in .csv", () => {
  expect(isPublic("/api/v1/downloads/sample.csv")).toBe(true);
  for (const path of [
    "/api/v1/downloads/",
    "/api/v1/downloads/x",
    "/api/v1/downloads/x.csv/",
    "/api/v1/downloads/x/y.csv",
    "/api/v1/downloads/x.csv/extra",
  ])
    expect(isPublic(path), path).toBe(false);
});

it("registers each ops endpoint once with its credential and response handlers", () => {
  for (const [method, path, handlers] of [
    ["GET", "top", 3],
    ["GET", "runs/:id", 3],
    ["GET", "queries", 3],
    ["GET", "diff/:sha", 3],
    ["GET", "doctor", 3],
    ["GET", "whoami", 3],
    ["GET", "check", 3],
    ["GET", "disk/:request_id", 3],
    ["POST", "jobs/:job", 4],
    ["GET", "requests/:id", 4],
    ["GET", "rollback/current", 4],
    ["GET", "metrics", 4],
    ["GET", "usage", 5],
  ] as const) {
    const registrations = app.routes.filter(
      (route) =>
        route.method === method && route.path === `/api/v1/ops/${path}`,
    );
    expect(registrations, `${method} ${path}`).toHaveLength(handlers);
  }
});
