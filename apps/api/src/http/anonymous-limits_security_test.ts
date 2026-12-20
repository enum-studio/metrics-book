import { eachRun } from "../../test/engine-runs.js";
import { mapTiles, storeTile, TILE_PATH } from "../../test/map-tiles.js";
import { DEFAULT_UI } from "../services/ui.js";
import { execFileSync } from "node:child_process";
import { resourcesFor } from "../auth/authenticate.js";
import { ensureSigningKey } from "./signing-key.js";
import { Server, createServer, request as proxyRequest } from "node:http";
import { createSemanticEngine } from "../semantic/engine.js";
import { MeasuredPool } from "../../test/measured-pool.js";
import { channel } from "node:diagnostics_channel";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { resolve, join, basename } from "node:path";
import { z } from "zod";
import { loadConfig } from "../config.js";
import { createQueryEmbedder } from "../embedding/embedder.js";
import { guardedFetch } from "./guarded-fetch.js";
import { connect, type Socket } from "node:net";
import { once } from "node:events";
import { serve } from "@hono/node-server";
import { HTTP_TIMEOUTS } from "../config.js";
import { ANONYMOUS_LIMITS } from "../config.js";
import {
  createAnonymousLimits,
  type AnonymousLimits,
} from "./anonymous-limits.js";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from "vitest";
import pg from "pg";
import { createApp } from "../app.js";
import {
  auth,
  pool,
  migrator,
  send as sendRequest,
  signIn,
} from "../../test/mcp-harness.js";
import { roleUrl, cerbosUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import { createLogger } from "../log.js";
import {
  warmAnfraFixture,
  type AnfraFixture,
} from "../../test/anfra-fixture.js";
import { seedCatalog, type Fixture } from "../../test/catalog-fixture.js";
import { createAuthorizer } from "../access/authorize.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createQueryService } from "../services/query.js";
import { createQueryResultStore } from "../services/query-results-store.js";
import { createRateLimiter } from "../services/rate-limit.js";
import { createPreferences } from "../services/preferences.js";
import { createCatalogService } from "../services/catalog.js";
import { createSearchService } from "../services/search.js";
import { apiKeyRuntime, digestOf, generateApiKey } from "../auth/api-keys.js";
import { createReportService } from "../services/reports.js";
import { createReportPreviews } from "../services/report-previews.js";
import { sessionCookieName } from "../auth/auth.js";
import {
  datasetAttributes,
  writeProjectCatalog,
} from "../../test/project-catalog.js";

const realTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const realPerformanceNow = performance.now.bind(performance);
const realAbortTimeout = AbortSignal.timeout.bind(AbortSignal);
let liveAnonymousDeadline = false;
let diskFreeRatio = 0.5;
let admissionClock = false;
let anonymousSignals: AbortSignal[] = [];
let deadlineValues: number[] = [];

async function giveUp<T>(
  work: Promise<T>,
  milliseconds: number,
  message: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = realTimeout(() => {
          reject(new Error(message));
        }, milliseconds);
      }),
    ]);
  } finally {
    realClearTimeout(timer);
  }
}
// Readiness must not advance the admission clock while the database is busy.
async function waitFor(work: () => unknown) {
  const state = { expired: false };
  const timer = realTimeout(() => {
    state.expired = true;
  }, 30_000);
  try {
    for (;;) {
      try {
        await work();
        return;
      } catch (error) {
        if (state.expired) throw error;
      }
      await new Promise<void>((resolve) => realTimeout(resolve, 10));
    }
  } finally {
    realClearTimeout(timer);
  }
}
beforeEach(() => {
  liveAnonymousDeadline = false;
  diskFreeRatio = 0.5;
  anonymousSignals = [];
  deadlineValues = [];
  admissionClock = false;
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout", "performance"],
  });
  const clockTimeout = globalThis.setTimeout;
  const clockClear = globalThis.clearTimeout;
  const clockNow = performance.now.bind(performance);
  const timers = new Set<ReturnType<typeof setTimeout>>();
  vi.spyOn(performance, "now").mockImplementation(() =>
    admissionClock ? clockNow() : realPerformanceNow(),
  );
  vi.spyOn(globalThis, "setTimeout").mockImplementation(
    (callback, milliseconds, ...args) => {
      if (!admissionClock || milliseconds !== 2000)
        return realTimeout(callback, milliseconds, ...args);
      const timer = clockTimeout(callback, milliseconds, ...args);
      timers.add(timer);
      return timer;
    },
  );
  vi.spyOn(globalThis, "clearTimeout").mockImplementation((timer) => {
    if (typeof timer === "object" && timers.has(timer)) {
      timers.delete(timer);
      clockClear(timer);
    } else realClearTimeout(timer);
  });
  vi.spyOn(AbortSignal, "timeout").mockImplementation((milliseconds) => {
    deadlineValues.push(milliseconds);
    if (milliseconds === 5000) {
      const signal = liveAnonymousDeadline
        ? realAbortTimeout(milliseconds)
        : new AbortController().signal;
      anonymousSignals.push(signal);
      return signal;
    }
    if (admissionClock && milliseconds === 2000) {
      const controller = new AbortController();
      setTimeout(() => {
        controller.abort(new DOMException("deadline", "TimeoutError"));
      }, milliseconds);
      return controller.signal;
    }
    return realAbortTimeout(milliseconds);
  });
});
it("keeps the credential attempt limit when ordinary demo browsing has a larger budget", async () => {
  const limits = testLimits({
    ...ANONYMOUS_LIMITS,
    requests: 360,
    queries: 180,
  });
  try {
    await limits.ready;
    for (let index = 0; index < ANONYMOUS_LIMITS.requests; index++)
      limits.credentialAttempt("192.0.2.1");
    expect(() => limits.credentialAttempt("192.0.2.1")).toThrow(
      expect.objectContaining({
        rule: expect.stringContaining(
          `At most ${String(ANONYMOUS_LIMITS.requests)} credential attempts per address`,
        ) as unknown,
      }),
    );
    for (let index = 0; index < 360; index++)
      limits.take("192.0.2.1", "requests");
    expect(() => {
      limits.take("192.0.2.1", "requests");
    }).toThrow();
    for (let index = 0; index < 180; index++)
      limits.take("192.0.2.1", "queries");
    expect(() => {
      limits.take("192.0.2.1", "queries");
    }).toThrow();
  } finally {
    limits.close();
  }
});

function testLimits(settings = ANONYMOUS_LIMITS) {
  expect(settings.minimumFreeRatio).toBe(0.15);
  return createAnonymousLimits(settings, () =>
    Promise.resolve({ bavail: diskFreeRatio * 1000, blocks: 1000 }),
  );
}

const outstanding = new Map<Parameters<typeof sendRequest>[3], number>();
function send(...args: Parameters<typeof sendRequest>) {
  const app = args[3];
  outstanding.set(app, pendingRequests(app) + 1);
  return Promise.resolve(sendRequest(...args)).finally(() => {
    outstanding.set(app, pendingRequests(app) - 1);
  });
}
function pendingRequests(app: Parameters<typeof sendRequest>[3]) {
  return outstanding.get(app) ?? 0;
}
async function blockedAudits(expected: number) {
  await waitFor(async () => {
    const waiting = await migrator.query(
      "select count(*)::int as count from pg_locks join pg_stat_activity using (pid) where usename='audit_writer' and relation='audit_event'::regclass and database=(select oid from pg_database where datname=current_database()) and not granted",
    );
    expect(waiting.rows).toEqual([{ count: expected }]);
  });
}

const data = new pg.Pool({ connectionString: roleUrl("api_rw") });
const auditPool = new pg.Pool({
  connectionString: roleUrl("audit_writer"),
});
const audit = createAuditLog(auditPool, pool);
const authorizer = createAuthorizer(cerbosUrl());
let anfra: AnfraFixture;
let fixture: Fixture;
let config: ReturnType<typeof loadConfig>;
const root = mkdtempSync(resolve("../../.metrics_book/state/demo-limits-"));
mkdirSync(join(root, "access"));
writeFileSync(join(root, "access/assignments.yml"), "[]");
// The old fixture write remains covered; production refuses this retired file.
rmSync(join(root, "access/assignments.yml"));
writeFileSync(join(root, "access/service_accounts.yml"), "[]");
writeFileSync(
  join(root, "access/anonymous.yml"),
  "version: 1\nroles: [viewer]\n",
);
writeProjectCatalog(root, {
  datasets: [
    {
      name: "ecommerce_sales",
      tags: ["domain:sales"],
      template: "ecommerce@1",
    },
  ],
});
const admissions: AnonymousLimits[] = [];
const apps: ReturnType<typeof createApp>[] = [];
let environment: Parameters<typeof loadConfig>[0];
afterEach(() => {
  for (const app of apps) app.authenticate.close();
  for (const limits of admissions) limits.close();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
beforeAll(async () => {
  auth.anonymous = { version: 1, roles: ["viewer"] };
  environment = {
    PROJECT_ROOT: root,
    ALLOW_ANONYMOUS_ACCESS: "1",
    DATABASE_URL: roleUrl("api_rw"),
    DATABASE_ALLOWED_HOSTS: new URL(roleUrl("api_rw")).hostname,
    PUBLIC_BASE_URL: auth.baseUrl.origin,
    GIT_SHA: "900d23db".repeat(5),
    LOG_LEVEL: "error",
    AUTH_SECRET: "0f".repeat(32),
    OPENAI_API_KEY: "test-only",
  };
  config = loadConfig(environment);
  fixture = await seedCatalog(migrator);
  anfra = await warmAnfraFixture();
  await ensureSigningKey(auth);
});
afterAll(async () => {
  anfra.close();
  for (const limits of admissions) limits.close();
  await fixture.remove();
  await migrator.query(
    "delete from query_result where principal_kind='anonymous'",
  );
  await migrator.query(
    "delete from audit_event where principal_kind='anonymous'",
  );
  await migrator.query(
    "delete from query_rate where principal_kind='anonymous'",
  );
  await Promise.all([data.end(), auditPool.end()]);
  rmSync(root, { recursive: true, force: true });
});
function start(
  settings = ANONYMOUS_LIMITS,
  engine = anfra.engine,
  apiKeys = apiKeyRuntime(pool),
  over: Partial<Parameters<typeof createApp>[0]> = {},
) {
  auth.anonymousLimits = testLimits(settings);
  admissions.push(auth.anonymousLimits);
  const common = {
    pool: fixture.pool,
    authorizer,
    audit,
    catalog: fixture.datasetCatalog,
  };
  const databaseReady = data.query("select 1").then(() => ({ ok: true }));
  const app = createApp({
    databaseHealth: () => databaseReady,
    pool: data,
    auth,
    logger,
    gitSha: "900d23db".repeat(5),
    engineHealth: () => Promise.resolve({ ok: true }),
    apiKeys,
    spa: {
      index: new TextEncoder().encode("<!doctype html><html>demo</html>"),
      assets: new Map([
        [
          "app-12345678.js",
          {
            body: new TextEncoder().encode("export {}"),
            type: "text/javascript",
          },
        ],
      ]),
    },
    preferences: createPreferences({ pool: data, authorizer, audit }),
    catalog: createCatalogService({
      commit: "0000000000000000000000000000000000000000",
      ...common,
      reports: createReportService({
        ui: DEFAULT_UI,
        ...common,
        reports: new Map(),
        projectRoot: root,
      }),
    }),
    search: createSearchService({
      ...common,
      pool: { ...fixture.pool, query: data.query.bind(data) },
      embedder:
        config.search === null
          ? null
          : createQueryEmbedder({ ...config.search, fetch: guardedFetch }),
      limiter: createRateLimiter(data),
      reports: { names: () => [], attributes: () => Promise.resolve(null) },
    }),
    queries: createQueryService({
      ui: DEFAULT_UI,
      pool: data,
      results: createQueryResultStore(data),
      authorizer,
      audit,
      limiter: createRateLimiter(data),
      engine: eachRun(engine, (run, ...args) => {
        if (args[0].kind === "anonymous") {
          expect(deadlineValues).toContain(5000);
          expect(anonymousSignals.length).toBeGreaterThan(0);
        }
        return run(...args);
      }),
      publicBaseUrl: auth.baseUrl,
      catalog: {
        names: () => ["ecommerce_sales"],
        attributes: (name) =>
          Promise.resolve(
            name === "ecommerce_sales"
              ? datasetAttributes(["domain:sales"])
              : null,
          ),
      },
    }),
    ...over,
  });
  apps.push(app);
  return app;
}
const query = {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: "{}",
};
const stringValue: unknown = expect.any(String);
const numberValue: unknown = expect.any(Number);
const narrowSuggestion: unknown = expect.stringMatching(
  /narrow|aggregate|fewer/i,
);
async function limited(response: Response, code = "demo_rate_limited") {
  expect(response.status).toBe(429);
  expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
  expect(await response.json()).toMatchObject({
    error: code,
    field: stringValue,
    value: numberValue,
    rule: stringValue,
    suggestion: stringValue,
  });
}
it("bounds all anonymous routes per address and leaves another address untouched", async () => {
  const app = start();
  for (let index = 0; index < 120; index++)
    expect((await send("/", {}, "192.0.2.1", app)).status).toBe(200);
  await limited(await send("/api/v1/me", {}, "192.0.2.1", app));
  expect((await send("/", {}, "192.0.2.2", app)).status).toBe(200);
});
it("bounds queries and CSV downloads independently of the request allowance", async () => {
  // Each query here is a request too; room above the query allowance shows
  // the query bound, not the request bound, refuses the next one.
  const app = start({
    ...ANONYMOUS_LIMITS,
    requests: ANONYMOUS_LIMITS.queries * 2,
  });
  for (let index = 0; index < ANONYMOUS_LIMITS.queries; index++)
    expect((await send("/api/v1/query", query, "192.0.2.3", app)).status).toBe(
      400,
    );
  await limited(await send("/api/v1/query", query, "192.0.2.3", app));
  for (let index = 0; index < 5; index++)
    expect(
      (await send("/api/v1/query-results/missing.csv", {}, "192.0.2.3", app))
        .status,
    ).toBe(404);
  await limited(
    await send("/api/v1/query-results/missing.csv", {}, "192.0.2.3", app),
  );
  expect((await send("/", {}, "192.0.2.3", app)).status).toBe(200);
});
it("groups IPv6 by /64 and cannot be moved by an untrusted forwarded header", async () => {
  const app = start();
  for (let index = 0; index < 120; index++)
    await send("/", {}, `2001:db8:1234:5678::${index.toString(16)}`, app);
  await limited(await send("/", {}, "2001:db8:1234:5678:ffff::1", app));
  expect((await send("/", {}, "2001:db8:1234:5679::1", app)).status).toBe(200);
  for (let index = 0; index < 120; index++)
    await app.request(
      "/",
      { headers: { "x-forwarded-for": `198.51.100.${String(index)}` } },
      { incoming: { socket: { remoteAddress: "203.0.113.1" } } },
    );
  await limited(
    await app.request(
      "/",
      { headers: { "x-forwarded-for": "192.0.2.9" } },
      { incoming: { socket: { remoteAddress: "203.0.113.1" } } },
    ),
  );
});
it("admits sixty queries per demo address without anonymous query_rate writes", async () => {
  // A configured allowance of 60 keeps this real-anfra proof at 120 queries;
  // the default allowance is bounded by the test above.
  const app = start({ ...ANONYMOUS_LIMITS, queries: 60 });
  const input = {
    ...query,
    body: JSON.stringify({
      dataset: "ecommerce_sales",
      aql: "explore { measures { total_net_sales_excl_vat } }",
    }),
  };
  for (const address of ["198.18.62.1", "198.18.62.2"]) {
    for (let index = 0; index < 60; index++) {
      const response = await send("/api/v1/query", input, address, app);
      expect(response.status, await response.clone().text()).toBe(200);
      await response.arrayBuffer();
    }
    await limited(await send("/api/v1/query", input, address, app));
  }
  expect(
    (
      await migrator.query(
        "select count(*)::int as count from query_rate where principal_kind='anonymous'",
      )
    ).rows,
  ).toEqual([{ count: 0 }]);
});
it("rejects malformed credentials without a database statement and blocks repeated failures before reads", async () => {
  // Credential attempts stay at ANONYMOUS_LIMITS.requests whatever the browsing
  // allowance, so the failure budget under test sits below that cap.
  const failures = ANONYMOUS_LIMITS.requests / 2;
  const app = start({ ...ANONYMOUS_LIMITS, failures });
  await app.authenticate.ready;
  const spy = vi.spyOn(pool, "query");
  try {
    const { rows } = await migrator.query<{ id: string }>(
      "select id from jwks where expires_at is null limit 1",
    );
    const kid = rows[0]?.id;
    if (kid === undefined) throw new Error("No published signing key");
    const resource = resourcesFor(auth.baseUrl).api;
    const now = Math.floor(Date.now() / 1000);
    const payload = Buffer.from(
      JSON.stringify({
        iss: `${auth.baseUrl.origin}/api/auth`,
        aud: resource.url,
        sub: "signature-sentinel",
        azp: "signature-sentinel",
        sid: "missing-session",
        scope: resource.scope,
        iat: now,
        exp: now + 60,
      }),
    ).toString("base64url");
    const signature = `${Buffer.from(JSON.stringify({ alg: "EdDSA", kid, typ: "at+jwt" })).toString("base64url")}.${payload}.${Buffer.alloc(64).toString("base64url")}`;
    for (const headers of [
      { authorization: `Bearer ${signature}` },
      { authorization: "Bearer mb_sk_bad" },
      { authorization: "Bearer junk" },
      { cookie: `${sessionCookieName(auth)}=bad.signature` },
    ]) {
      spy.mockClear();
      expect(
        (await send("/api/v1/me", { headers }, "192.0.2.10", app)).status,
      ).toBe(401);
      expect(spy).not.toHaveBeenCalled();
    }
    for (let index = 0; index < failures; index++)
      expect(
        (
          await send(
            "/api/v1/me",
            { headers: { authorization: "Bearer junk" } },
            "192.0.2.11",
            app,
          )
        ).status,
      ).toBe(401);
    spy.mockClear();
    await limited(
      await send(
        "/api/v1/me",
        { headers: { authorization: `Bearer mb_sk_${"a".repeat(43)}` } },
        "192.0.2.11",
        app,
      ),
      "demo_auth_limited",
    );
    expect(spy).not.toHaveBeenCalled();
    expect(
      (
        await send(
          "/api/v1/me",
          { headers: { authorization: "Bearer junk" } },
          "192.0.2.12",
          app,
        )
      ).status,
    ).toBe(401);
  } finally {
    spy.mockRestore();
  }
});
it("keeps a signed-in person outside an exhausted anonymous address allowance", async () => {
  const app = start();
  const { cookie } = await signIn();
  for (let index = 0; index < 120; index++)
    await send("/", {}, "192.0.2.20", app);
  expect(
    (await send("/api/v1/me", { headers: { cookie } }, "192.0.2.20", app))
      .status,
  ).toBe(200);
});
const ASSET = "/assets/app-12345678.js";
it("leaves the whole request allowance to screens after a cold visit's assets", async () => {
  const app = start();
  // A cold visit to a rich page loads 108 assets; more than the request
  // allowance shows none of them is charged to it.
  for (let index = 0; index < ANONYMOUS_LIMITS.requests + 30; index++)
    expect(
      (
        await send(
          ASSET,
          { method: index % 2 === 0 ? "GET" : "HEAD" },
          "203.0.113.30",
          app,
        )
      ).status,
    ).toBe(200);
  for (let index = 0; index < ANONYMOUS_LIMITS.requests; index++)
    expect((await send("/", {}, "203.0.113.30", app)).status).toBe(200);
  await limited(await send("/report-frame", {}, "203.0.113.30", app));
  expect((await send(ASSET, {}, "203.0.113.30", app)).status).toBe(200);
});
it("caps assets per address at their own allowance and leaves another address untouched", async () => {
  expect(ANONYMOUS_LIMITS.assets).toBe(1200);
  const app = start();
  for (let index = 0; index < ANONYMOUS_LIMITS.assets; index++)
    expect((await send(ASSET, {}, "203.0.113.31", app)).status).toBe(200);
  const refused = await send(ASSET, {}, "203.0.113.31", app);
  expect(refused.headers.get("cache-control") ?? "").not.toMatch(
    /public|immutable/,
  );
  const body: unknown = await refused.clone().json();
  expect(body).toMatchObject({
    value: ANONYMOUS_LIMITS.assets + 1,
    rule: expect.stringContaining(
      `At most ${String(ANONYMOUS_LIMITS.assets)} anonymous assets per address`,
    ) as unknown,
  });
  await limited(refused);
  const head = await send(ASSET, { method: "HEAD" }, "203.0.113.31", app);
  expect(head.status).toBe(429);
  expect(Number(head.headers.get("retry-after"))).toBeGreaterThan(0);
  expect((await send(ASSET, {}, "203.0.113.32", app)).status).toBe(200);
  expect((await send("/", {}, "203.0.113.31", app)).status).toBe(200);
});
it("charges every path that only looks like an asset to the request allowance", async () => {
  // One asset spends the whole asset allowance, so a look-alike charged to it
  // would be refused; instead it takes exactly one request.
  const app = start({ ...ANONYMOUS_LIMITS, assets: 1 });
  const lookAlikes: [string, RequestInit][] = [
    ["/assets/../api/v1/me", {}],
    ["/assets/..%2Fapi%2Fv1%2Fme", {}],
    ["/assets/%2e%2e/api/v1/me", {}],
    ["/assets/app-12345678.js%2F..%2Findex.html", {}],
    ["/assets/..app-12345678.js", {}],
    ["/assets/app..-12345678.js", {}],
    ["/assets/x.js/extra", {}],
    [`${ASSET}/extra`, {}],
    ["/assets//app-12345678.js", {}],
    ["/assets/app.js", {}],
    ["/assets/app-12345678.html", {}],
    ["/assets/app-12345678.JS", {}],
    [`${ASSET}/`, {}],
    [`${ASSET}%23x`, {}],
    ["/assets/x.js/extra", { method: "HEAD" }],
    ["/ASSETS/app-12345678.js", {}],
    ["/api/v1/assets/app-12345678.js", {}],
    ["/report-preview/assets/app-12345678.js", {}],
    ["/brand/logo-12345678.svg", {}],
    ["/report-frame", {}],
    [
      ASSET,
      {
        method: "PUT",
        body: "{}",
        headers: {
          "content-type": "application/json",
          origin: auth.baseUrl.origin,
        },
      },
    ],
    [
      ASSET,
      {
        method: "POST",
        body: "{}",
        headers: {
          "content-type": "application/json",
          origin: auth.baseUrl.origin,
        },
      },
    ],
  ];
  for (const [index, [path, init]] of lookAlikes.entries()) {
    const address = `198.51.100.${String(index + 100)}`;
    expect((await send(ASSET, {}, address, app)).status, path).toBe(200);
    await limited(await send(ASSET, {}, address, app));
    expect((await send(path, init, address, app)).status, path).not.toBe(429);
    for (let count = 1; count < ANONYMOUS_LIMITS.requests; count++)
      expect((await send("/", {}, address, app)).status, path).toBe(200);
    await limited(await send("/", {}, address, app));
  }
});
it("charges an asset request that carries no session cookie, whatever other cookie it sends", async () => {
  // Only the session cookie lets the asset route check its own session; an
  // unrelated cookie must not take the request out of the asset allowance.
  const app = start({ ...ANONYMOUS_LIMITS, assets: 1 });
  const headers = { cookie: "x=1" };
  expect((await send(ASSET, { headers }, "203.0.113.34", app)).status).toBe(
    200,
  );
  await limited(await send(ASSET, { headers }, "203.0.113.34", app));
  const head = await send(
    ASSET,
    { method: "HEAD", headers },
    "203.0.113.34",
    app,
  );
  expect(head.status).toBe(429);
  expect(Number(head.headers.get("retry-after"))).toBeGreaterThan(0);
  expect((await send(ASSET, { headers }, "203.0.113.35", app)).status).toBe(
    200,
  );
});
it("keeps a signed-in person's assets outside both anonymous allowances", async () => {
  const app = start({ ...ANONYMOUS_LIMITS, assets: 1 });
  const { cookie } = await signIn();
  expect((await send(ASSET, {}, "203.0.113.33", app)).status).toBe(200);
  await limited(await send(ASSET, {}, "203.0.113.33", app));
  for (let index = 0; index < ANONYMOUS_LIMITS.requests; index++)
    await send("/", {}, "203.0.113.33", app);
  await limited(await send("/", {}, "203.0.113.33", app));
  for (let index = 0; index < 3; index++)
    expect(
      (await send(ASSET, { headers: { cookie } }, "203.0.113.33", app)).status,
    ).toBe(200);
  expect(
    (await send("/api/v1/me", { headers: { cookie } }, "203.0.113.33", app))
      .status,
  ).toBe(200);
});
const withTiles = (settings = ANONYMOUS_LIMITS) =>
  start(settings, anfra.engine, apiKeyRuntime(pool), {
    mapTiles: mapTiles(data),
  });
it("charges map tiles to the asset allowance, and the index to the request allowance", async () => {
  await storeTile(migrator);
  const app = withTiles({ ...ANONYMOUS_LIMITS, requests: 3, assets: 5 });
  const address = "203.0.113.36";
  for (const method of ["GET", "HEAD", "GET", "HEAD"])
    expect((await send(TILE_PATH, { method }, address, app)).status).toBe(200);
  expect((await send(ASSET, {}, address, app)).status).toBe(200);
  await limited(await send(TILE_PATH, {}, address, app));
  for (let index = 0; index < 3; index++)
    expect((await send("/api/v1/map-tiles", {}, address, app)).status).toBe(
      200,
    );
  await limited(await send("/api/v1/map-tiles", {}, address, app));
  expect((await send(TILE_PATH, {}, "203.0.113.37", app)).status).toBe(200);
});
it("charges a path that only looks like a tile to the request allowance", async () => {
  await storeTile(migrator);
  const app = withTiles({ ...ANONYMOUS_LIMITS, requests: 1, assets: 1 });
  for (const [index, path] of [
    `${TILE_PATH}/extra`,
    `${TILE_PATH}.pbf`,
    TILE_PATH.replace("/10/", "/16/"),
    TILE_PATH.replace("/10/", "/010/"),
  ].entries()) {
    const address = `198.51.100.${String(index + 150)}`;
    expect((await send(path, {}, address, app)).status, path).not.toBe(200);
    await limited(await send("/", {}, address, app));
    expect((await send(TILE_PATH, {}, address, app)).status, path).toBe(200);
  }
});
it("answers a whole map view's tiles at once while data admission is full", async () => {
  await storeTile(migrator);
  const app = withTiles();
  const limits = auth.anonymousLimits;
  if (limits === null) throw new Error("No limits");
  const address = "203.0.113.38";
  const held = Promise.withResolvers<undefined>();
  const running = Array.from({ length: ANONYMOUS_LIMITS.concurrent }, (_, at) =>
    limits.run(
      `tiles${String(at)}`,
      false,
      new AbortController().signal,
      () => held.promise,
    ),
  );
  try {
    const answers = await Promise.all(
      Array.from({ length: 40 }, () => send(TILE_PATH, {}, address, app)),
    );
    expect(answers.map(({ status }) => status)).toEqual(
      Array.from({ length: 40 }, () => 200),
    );
  } finally {
    held.resolve(undefined);
    await Promise.all(running);
  }
});
it("holds one address to 32 map tiles it has not read, and leaves another its own", async () => {
  // More than the kernel takes for a client that reads nothing.
  const unread = new Uint8Array(32 * 1024 * 1024);
  let answered = 0;
  const app = start(ANONYMOUS_LIMITS, anfra.engine, apiKeyRuntime(pool), {
    mapTiles: {
      index: () => Promise.reject(new Error("Not asked for")),
      tile: () => {
        answered += 1;
        return Promise.resolve(unread);
      },
    },
  });
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  if (!(server instanceof Server)) throw new Error("Expected an HTTP/1 server");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No listener");
  const sockets: Socket[] = [];
  try {
    for (let index = 0; index < 33; index++) {
      const socket = connect(address.port, "127.0.0.1");
      socket.on("error", () => undefined);
      socket.pause();
      socket.write(
        `GET ${TILE_PATH} HTTP/1.1\r\nHost: localhost:3000\r\nX-Forwarded-For: 203.0.113.39\r\n\r\n`,
      );
      sockets.push(socket);
    }
    await waitFor(() => {
      expect(answered).toBe(32);
    });
    const refused = await send(TILE_PATH, {}, "203.0.113.39", app);
    expect(refused.status).toBe(503);
    expect(await refused.json()).toMatchObject({ error: "unavailable" });
    expect(answered).toBe(32);
    expect((await send(TILE_PATH, {}, "203.0.113.40", app)).status).toBe(200);
    for (const socket of sockets) socket.destroy();
    await waitFor(async () => {
      expect((await send(TILE_PATH, {}, "203.0.113.39", app)).status).toBe(200);
    });
  } finally {
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections();
    server.close();
  }
});
it("searches without an outbound request or a spend row", async () => {
  expect(() =>
    loadConfig({
      ...environment,
      MB_SEARCH_PROVIDER: "openai",
      MB_SEARCH_MODEL: "text-embedding-3-large",
    }),
  ).toThrow("forbids MB_SEARCH_PROVIDER");
  const app = start();
  expect(config.search).toBeNull();
  const observed = channel("undici:request:create");
  const outbound: string[] = [];
  const observe = (message: unknown) => {
    const event = z
      .object({ request: z.object({ origin: z.string() }) })
      .parse(message);
    if (event.request.origin !== cerbosUrl().origin)
      outbound.push(event.request.origin);
  };
  observed.subscribe(observe);
  const before = await migrator.query("select count(*) from embedding_usage");
  const response = await send(
    `/api/v1/search?q=${encodeURIComponent(fixture.ask.revenue)}&kinds=metric,term,dataset,dimension,column,model,report&limit=50`,
    {},
    "192.0.2.21",
    app,
  );
  observed.unsubscribe(observe);
  expect(response.status).toBe(200);
  const results = z
    .object({
      anchors: z.array(z.object({ id: z.string(), kind: z.string() })),
      mode: z.string(),
    })
    .parse(await response.json());
  expect(results.mode).toBe("words");
  expect(results.anchors).toContainEqual({
    id: fixture.id.netSales,
    kind: "metric",
  });
  expect(outbound).toEqual([]);
  expect(
    (await migrator.query("select count(*) from embedding_usage")).rows,
  ).toEqual(before.rows);
});
it("bounds admission ahead of pools and Cerbos while a signed-in person still answers", async () => {
  admissionClock = true;
  const app = start();
  const limits = auth.anonymousLimits;
  if (limits === null) throw new Error("No demo admission");
  const { cookie } = await signIn();
  const lock = await migrator.connect();
  await lock.query("begin");
  await lock.query("lock table audit_event in access exclusive mode");
  const lockedAt = performance.now();
  const input = {
    ...query,
    body: JSON.stringify({
      dataset: "ecommerce_sales",
      aql: "explore { measures { total_net_sales_excl_vat } }",
    }),
  };
  const held: (Response | Promise<Response>)[] = [];
  let completed: Response[] = [];
  let signed: Response | Promise<Response> | undefined;
  try {
    for (let index = 0; index < 4; index++)
      held.push(
        send("/api/v1/query", input, `198.51.100.${String(index + 1)}`, app),
      );
    await blockedAudits(4);
    await waitFor(async () => {
      const waiting = await migrator.query(
        "select count(*)::int as count from pg_locks join pg_stat_activity using (pid) where usename='audit_writer' and relation='audit_event'::regclass and database=(select oid from pg_database where datname=current_database()) and not granted",
      );
      expect(waiting.rows).toEqual([{ count: 4 }]);
    });
    console.info(
      "admission_initial_audits_ready_ms",
      performance.now() - lockedAt,
    );
    const auditing = vi.spyOn(auditPool, "query");
    const counted = vi.spyOn(data, "query");
    const waitingTimeout = vi.mocked(globalThis.setTimeout);
    waitingTimeout.mockClear();
    try {
      for (let index = 0; index < 20; index++) {
        held.push(
          send("/api/v1/query", input, `198.51.100.${String(index + 10)}`, app),
        );
        // Finish each buffered body before exercising the separate admission queue.
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      await waitFor(() => {
        expect(pendingRequests(app)).toBe(24);
      });
      expect(ANONYMOUS_LIMITS.waitMs).toBe(2000);
      expect(
        waitingTimeout.mock.calls.filter(
          ([, milliseconds]) => milliseconds === 2000,
        ),
      ).toHaveLength(20);
      let bodyRead = false;
      const body = new ReadableStream(
        {
          pull(controller) {
            bodyRead = true;
            controller.enqueue(new TextEncoder().encode("{}"));
            controller.close();
          },
        },
        { highWaterMark: 0 },
      );
      const overflow: RequestInit & { duplex: "half" } = {
        ...input,
        body,
        duplex: "half",
      };
      const refused = await send(
        "/api/v1/query",
        overflow,
        "198.51.100.99",
        app,
      );
      await limited(refused.clone(), "demo_busy");
      expect(await refused.json()).toEqual({
        error: "demo_busy",
        message: "The public demo is busy. Retry shortly.",
        field: "anonymous_requests",
        value: 20,
        rule: "Anonymous admission is full.",
        suggestion:
          "Wait 2 seconds for the window or capacity to recover; a signed-in caller from a clean address is outside demo limits.",
      });
      expect(
        waitingTimeout.mock.calls.filter(
          ([, milliseconds]) => milliseconds === 2000,
        ),
      ).toHaveLength(20);
      expect(bodyRead).toBe(false);
      expect(counted).not.toHaveBeenCalled();
      expect(auditing).not.toHaveBeenCalled();
      signed = send(
        "/api/v1/query",
        {
          ...input,
          headers: { ...input.headers, cookie, origin: auth.baseUrl.origin },
        },
        "198.51.100.99",
        app,
      );
      expect(
        (await send("/", { headers: { cookie } }, "198.51.100.99", app)).status,
      ).toBe(200);
      await vi.advanceTimersByTimeAsync(1999);
      expect(pendingRequests(app)).toBe(25);
      await vi.advanceTimersByTimeAsync(1);
      const expired = await Promise.all(
        held.slice(4).map((response) => Promise.resolve(response)),
      );
      expect(expired).toHaveLength(20);
      for (const response of expired) {
        await limited(response.clone(), "demo_busy");
        expect(await response.json()).toMatchObject({
          value: 2000,
          rule: "Anonymous admission waits at most 2000 ms.",
        });
      }
    } finally {
      counted.mockRestore();
      auditing.mockRestore();
    }
  } finally {
    console.info("admission_audit_lock_ms", performance.now() - lockedAt);
    await lock.query("rollback");
    lock.release();
    const all = await Promise.all(
      held.map((response) => Promise.resolve(response)),
    );
    completed = [...all.slice(0, 4), ...(signed ? [await signed] : [])];
  }
  for (const response of completed) {
    expect(response.status, await response.clone().text()).toBe(200);
    await response.arrayBuffer();
  }
  expect(pendingRequests(app)).toBe(0);
});
it("reads the configured full or roomy filesystem independently of root", async () => {
  const disks = z
    .record(z.string(), z.object({ bavail: z.number(), blocks: z.number() }))
    .parse(
      JSON.parse(
        execFileSync(
          "docker",
          [
            "run",
            "--rm",
            "--name",
            `mb-${basename(new URL("../../../../", import.meta.url).pathname)}-anonymous-disk`,
            "--network",
            "none",
            "--read-only",
            "--user",
            "65534:65534",
            "--cap-drop",
            "ALL",
            "--security-opt",
            "no-new-privileges:true",
            "--memory",
            "128m",
            "--cpus",
            "0.5",
            "--tmpfs",
            "/full:size=16k,uid=65534,gid=65534",
            "--tmpfs",
            "/roomy:size=16k,uid=65534,gid=65534",
            "node:24-slim@sha256:be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c",
            "node",
            "-e",
            "const fs=require('node:fs');fs.writeFileSync('/full/fill',Buffer.alloc(16384));console.log(JSON.stringify(Object.fromEntries(['/', '/full', '/roomy', '/proc'].map(p=>[p,fs.statfsSync(p)]))))",
          ],
          { encoding: "utf8" },
        ),
      ),
    );
  const root = disks["/"];
  if (!root) throw new Error("Missing root disk sample");
  for (const path of [undefined, "/full", "/roomy", "/proc"]) {
    const limits = createAnonymousLimits(
      undefined,
      (location) => {
        const disk = disks[location];
        if (!disk) throw new Error("Unexpected disk path");
        return Promise.resolve(disk);
      },
      path,
    );
    try {
      const work = limits.run(
        "192.0.2.30",
        true,
        new AbortController().signal,
        () => Promise.resolve("admitted"),
      );
      if (
        path === "/full" ||
        path === "/proc" ||
        (path === undefined && root.bavail / root.blocks < 0.15)
      )
        await expect(work).rejects.toMatchObject({ code: "demo_disk_low" });
      else expect(await work).toBe("admitted");
    } finally {
      limits.close();
    }
  }
});
it("holds a lowered disk floor and refuses below it", async () => {
  // MB_DEMO_MIN_FREE_DISK_PERCENT=8, as a demo on a large shared disk sets it.
  const settings = { ...ANONYMOUS_LIMITS, minimumFreeRatio: 0.08 };
  for (const [bavail, admitted] of [
    [100, true],
    [80, true],
    [79, false],
  ] as const) {
    const limits = createAnonymousLimits(settings, () =>
      Promise.resolve({ bavail, blocks: 1000 }),
    );
    try {
      await Promise.resolve();
      const work = limits.run(
        "192.0.2.31",
        true,
        new AbortController().signal,
        () => Promise.resolve("admitted"),
      );
      if (admitted) expect(await work).toBe("admitted");
      else
        await expect(work).rejects.toMatchObject({
          code: "demo_disk_low",
          value: 0.079,
          rule: "Free disk must be at least 8%.",
        });
    } finally {
      limits.close();
    }
  }
});
it.each("startup later zero negative above_one".split(" "))(
  "refuses invalid disk samples: %s",
  async (failure) => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const readDisk = vi.fn(() => Promise.resolve({ bavail: 1, blocks: 2 }));
    if (failure === "startup")
      readDisk.mockRejectedValueOnce(new Error("sample failed"));
    if (failure === "zero")
      readDisk.mockResolvedValueOnce({ bavail: 0, blocks: 0 });
    if (failure === "negative")
      readDisk.mockResolvedValueOnce({ bavail: -1, blocks: -2 });
    if (failure === "above_one")
      readDisk.mockResolvedValueOnce({ bavail: 3, blocks: 2 });
    const limits = createAnonymousLimits(undefined, readDisk);
    admissions.push(limits);
    const signal = new AbortController().signal;
    const attempt = () =>
      limits.run("disk", false, signal, () => Promise.resolve(true));
    if (failure === "later") {
      expect(await attempt()).toBe(true);
      readDisk.mockRejectedValueOnce(new Error("sample failed"));
      await vi.advanceTimersByTimeAsync(ANONYMOUS_LIMITS.diskIntervalMs);
    }
    await expect(attempt()).rejects.toMatchObject({
      code: "demo_disk_low",
      value: 0,
    });
  },
);
it.each([true, false])(
  "refuses stale and late disk samples (startup=%s)",
  async (startup) => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const readDisk = vi.fn(() => Promise.resolve({ bavail: 1, blocks: 2 }));
    let finish:
      ((disk: { bavail: number; blocks: number }) => void) | undefined;
    const hang = () =>
      new Promise<{ bavail: number; blocks: number }>((resolve) => {
        finish = resolve;
      });
    if (startup) readDisk.mockImplementationOnce(hang);
    const limits = createAnonymousLimits(undefined, readDisk);
    admissions.push(limits);
    const signal = new AbortController().signal;
    const attempt = () =>
      limits.run("disk", false, signal, () => Promise.resolve(true));
    if (!startup) {
      expect(await attempt()).toBe(true);
      readDisk.mockImplementationOnce(hang);
      await vi.advanceTimersByTimeAsync(ANONYMOUS_LIMITS.diskIntervalMs);
    }
    await vi.advanceTimersByTimeAsync(
      (startup ? 2 : 1) * ANONYMOUS_LIMITS.diskIntervalMs + 1,
    );
    expect(readDisk).toHaveBeenCalledTimes(startup ? 1 : 2);
    await expect(attempt()).rejects.toMatchObject({ code: "demo_disk_low" });
    if (!finish) throw new Error("Disk sample did not start");
    finish({ bavail: 1, blocks: 2 });
    await vi.advanceTimersByTimeAsync(0);
    await expect(attempt()).rejects.toMatchObject({ code: "demo_disk_low" });
    await vi.advanceTimersByTimeAsync(ANONYMOUS_LIMITS.diskIntervalMs);
    expect(await attempt()).toBe(true);
  },
);
it("recovers while requests overlap a fresh sample after expiry", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  let finish: ((disk: { bavail: number; blocks: number }) => void) | undefined;
  const readDisk = vi.fn(
    () =>
      new Promise<{ bavail: number; blocks: number }>((resolve) => {
        finish = resolve;
      }),
  );
  const limits = createAnonymousLimits(undefined, readDisk);
  admissions.push(limits);
  const attempt = () =>
    limits.run("disk", false, new AbortController().signal, () =>
      Promise.resolve(true),
    );
  await vi.advanceTimersByTimeAsync(2 * ANONYMOUS_LIMITS.diskIntervalMs + 1);
  await expect(attempt()).rejects.toMatchObject({ code: "demo_disk_low" });
  if (!finish) throw new Error("Disk sample did not start");
  finish({ bavail: 1, blocks: 2 });
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(ANONYMOUS_LIMITS.diskIntervalMs);
  await expect(attempt()).rejects.toMatchObject({ code: "demo_disk_low" });
  finish({ bavail: 1, blocks: 2 });
  await vi.advanceTimersByTimeAsync(0);
  expect(await attempt()).toBe(true);
});
it.each([NaN, Infinity, -Infinity])(
  "refuses non-finite disk sample %s",
  async (ratio) => {
    diskFreeRatio = ratio;
    const response = await send("/api/v1/query", query, "192.0.2.30", start());
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      error: "demo_disk_low",
      value: 0,
    });
  },
);
it("refuses anonymous queries on low disk, bounds maps, and retains signed-in access", async () => {
  diskFreeRatio = 0.1;
  const app = start({ ...ANONYMOUS_LIMITS, entries: 3 });
  const { cookie } = await signIn();
  const response = await send("/api/v1/query", query, "192.0.2.30", app);
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ error: "demo_disk_low" });
  for (let index = 0; index < 20; index++)
    await send("/", {}, `192.0.2.${String(index + 40)}`, app);
  // Only the final three address entries survive; the fourth newest was evicted.
  for (let index = 0; index < 120; index++)
    expect((await send("/", {}, "192.0.2.56", app)).status).toBe(200);
  await limited(await send("/", {}, "192.0.2.56", app));
  expect((await send("/api/v1/query", query, "192.0.2.30", app)).status).toBe(
    503,
  );
  expect((await send("/api/v1/query", query, "192.0.2.30", app)).status).toBe(
    503,
  );
  expect(
    (
      await send(
        "/api/v1/query",
        {
          ...query,
          headers: { ...query.headers, cookie, origin: auth.baseUrl.origin },
        },
        "192.0.2.30",
        app,
      )
    ).status,
  ).toBe(400);
});
it("stores anonymous results for one hour and evicts the oldest bytes without evicting a person", async () => {
  const store = createQueryResultStore(data);
  const owner = {
    kind: "anonymous" as const,
    id: "anonymous",
    roles: ["viewer"],
    attributes: {},
    via: "api" as const,
    client_id: null,
  };
  const person = {
    ...owner,
    kind: "person" as const,
    id: "demo-signed-storage",
  };
  const personal = await store.create(person, {
    dataset: "ecommerce_sales",
    aqlHash: "test",
    columns: [],
  });
  await personal.append([["personal"]]);
  const kept = await personal.finish("test");
  expect(
    (
      await migrator.query(
        "select extract(epoch from expires_at-created_at)::int as seconds from query_result where id=$1",
        [kept.id],
      )
    ).rows,
  ).toEqual([{ seconds: 86400 }]);
  const writer = await store.create(owner, {
    dataset: "ecommerce_sales",
    aqlHash: "test",
    columns: [{ name: "value", type: "string" }],
  });
  await writer.append([["sample"]]);
  const first = await writer.finish("test");
  const duration = await migrator.query(
    "select extract(epoch from expires_at-created_at)::int as seconds from query_result where id=$1",
    [first.id],
  );
  expect(duration.rows).toEqual([{ seconds: 3600 }]);
  await migrator.query("update query_result set bytes=$2 where id=$1", [
    first.id,
    64 * 1024 * 1024,
  ]);
  const next = await store.create(owner, {
    dataset: "ecommerce_sales",
    aqlHash: "test",
    columns: [],
  });
  await next.append([["next"]]);
  const second = await next.finish("test");
  expect(await store.page(first.id, owner, { pageSize: 100 })).toBeUndefined();
  expect(await store.page(second.id, owner, { pageSize: 100 })).toBeDefined();
  expect(await store.page(kept.id, person, { pageSize: 100 })).toBeDefined();
});
it("closes incomplete headers, incomplete requests and idle keep-alive sockets", async () => {
  const app = start();
  const server = serve({
    fetch: app.fetch,
    hostname: "127.0.0.1",
    port: 0,
    serverOptions: HTTP_TIMEOUTS,
  });
  if (!(server instanceof Server)) throw new Error("Expected an HTTP/1 server");
  await once(server, "listening");
  expect(server.headersTimeout).toBe(5000);
  expect(server.requestTimeout).toBe(10000);
  expect(server.keepAliveTimeout).toBe(1000);
  expect(HTTP_TIMEOUTS.connectionsCheckingInterval).toBe(1000);
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("No listener");
  try {
    const responses = await Promise.all(
      [
        "GET / HTTP/1.1\r\nHost: localhost\r\nX-Slow: ",
        "POST /api/v1/query HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 100000\r\n\r\n{",
        "GET / HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n",
      ].map(async (message) => {
        const socket = connect(address.port, "127.0.0.1");
        await once(socket, "connect");
        let response = "";
        socket.on("data", (chunk: Buffer) => {
          response += chunk.toString();
        });
        socket.resume();
        socket.write(message);
        await giveUp(
          once(socket, "close"),
          30_000,
          "Slow HTTP socket did not close",
        );
        return response.match(/^HTTP\/1\.1 (\d+)/)?.[1];
      }),
    );
    expect(responses).toEqual(["408", "408", "200"]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
  }
});
it("answers a real anonymous query and its bounded CSV", async () => {
  const app = start();
  const response = await send(
    "/api/v1/query",
    {
      ...query,
      body: JSON.stringify({
        dataset: "ecommerce_sales",
        aql: "explore { measures { total_net_sales_excl_vat } }",
      }),
    },
    "192.0.2.250",
    app,
  );
  expect(response.status, await response.clone().text()).toBe(200);
  const result: unknown = await response.json();
  if (
    typeof result !== "object" ||
    result === null ||
    !("csv_url" in result) ||
    typeof result.csv_url !== "string"
  )
    throw new Error("Missing CSV URL");
  const csv = await send(result.csv_url, {}, "192.0.2.250", app);
  expect(csv.status).toBe(200);
  const content = await csv.arrayBuffer();
  expect(content.byteLength).toBeLessThanOrEqual(1024 * 1024);
  expect(
    (
      await send(
        "/api/v1/query",
        { ...query, body: " ".repeat(1024 * 1024 + 1) },
        "192.0.2.250",
        app,
      )
    ).status,
  ).toBe(413);
});

it("measures real credential-pool queue waits", async () => {
  const measured = new MeasuredPool({
    connectionString: roleUrl("api_rw"),
    max: 1,
  });
  const first = await measured.connect();
  const pending = measured.query("select 1");
  expect(measured.waitingCount).toBe(1);
  first.release();
  await pending;
  expect(measured.observations.queued).toBe(1);
  expect(measured.observations.maxWaitMs).toBeGreaterThan(0);
  await measured.end();
});
it("cancels a slow anfra response at the anonymous five-second deadline", async () => {
  liveAnonymousDeadline = true;
  let calls = 0;
  const proxy = createServer((incoming, outgoing) => {
    const upstream = proxyRequest(
      new URL(incoming.url ?? "/", anfra.url),
      { method: incoming.method, headers: incoming.headers },
      (response) => {
        calls++;
        outgoing.on("close", () => {
          response.destroy();
        });
      },
    );
    upstream.on("error", (error) => outgoing.destroy(error));
    outgoing.on("close", () => upstream.destroy());
    incoming.pipe(upstream);
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const address = proxy.address();
  if (address === null || typeof address === "string")
    throw new Error("No proxy listener");
  try {
    const app = start(
      ANONYMOUS_LIMITS,
      createSemanticEngine({
        weekStarts: "monday",
        anfraUrl: new URL(`http://127.0.0.1:${String(address.port)}`),
        timeoutMs: 600_000,
      }),
    );
    const response = await send(
      "/api/v1/query",
      {
        ...query,
        body: JSON.stringify({
          dataset: "ecommerce_sales",
          aql: "explore { measures { total_net_sales_excl_vat } }",
        }),
      },
      "192.0.2.251",
      app,
    );
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("2");
    expect(await response.json()).toMatchObject({ error: "demo_busy" });
    expect(ANONYMOUS_LIMITS.deadlineMs).toBe(5_000);
    expect(deadlineValues).toContain(ANONYMOUS_LIMITS.deadlineMs);
    expect(anonymousSignals).toHaveLength(1);
    expect(anonymousSignals[0]?.aborted).toBe(true);
    expect(anonymousSignals[0]?.reason).toMatchObject({ name: "TimeoutError" });
    expect(calls).toBeGreaterThan(0);
  } finally {
    proxy.closeAllConnections();
    await new Promise<void>((resolve) =>
      proxy.close(() => {
        resolve();
      }),
    );
  }
});
it("refuses an anonymous CSV above 1 MiB before streaming it", async () => {
  const store = createQueryResultStore(data);
  const owner = {
    kind: "anonymous" as const,
    id: "anonymous",
    roles: ["viewer"],
    attributes: {},
    via: "api" as const,
    client_id: null,
  };
  const writer = await store.create(owner, {
    dataset: "ecommerce_sales",
    aqlHash: "test",
    columns: [{ name: "value", type: "string" }],
  });
  await writer.append([["sample"]]);
  const stored = await writer.finish("test");
  await migrator.query("update query_result set bytes=$2 where id=$1", [
    stored.id,
    1024 * 1024,
  ]);
  await expect(store.csv(stored.id, owner)).rejects.toMatchObject({
    code: "demo_result_too_large",
    field: "csv_bytes",
    value: numberValue,
  });
});
it("evicts the oldest limiter entry first", async () => {
  const app = start({ ...ANONYMOUS_LIMITS, entries: 3 });
  for (const address of ["192.0.2.201", "192.0.2.202", "192.0.2.203"])
    for (let index = 0; index < 120; index++) await send("/", {}, address, app);
  expect((await send("/", {}, "192.0.2.204", app)).status).toBe(200);
  await limited(await send("/", {}, "192.0.2.202", app));
  expect((await send("/", {}, "192.0.2.201", app)).status).toBe(200);
});
it("bounds the credential pool's waiting queue and returns an honest refusal", async () => {
  const measured = new MeasuredPool({
    connectionString: roleUrl("api_rw"),
    max: 1,
  });
  measured.maxWaiting = 1;
  const first = await measured.connect();
  const pending = measured.query("select 1");
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    timeout.reject(new Error("Queue overflow waited"));
  }, 500);
  try {
    await expect(
      Promise.race([measured.query("select 1"), timeout.promise]),
    ).rejects.toThrow("Database admission is full");
  } finally {
    clearTimeout(timer);
    first.release();
    await pending;
    await measured.end();
  }
});

it("counts public health probes and refuses junk CSV links without limiter rows", async () => {
  const app = start();
  for (let index = 0; index < 120; index++)
    await send("/", {}, "192.0.2.230", app);
  await limited(await send("/health", {}, "192.0.2.230", app));
  await app.authenticate.ready;
  const counted = vi.spyOn(pool, "query");
  try {
    expect(
      (await send("/api/v1/downloads/missing.csv", {}, "192.0.2.231", app))
        .status,
    ).toBe(404);
    expect(counted).not.toHaveBeenCalled();
  } finally {
    counted.mockRestore();
  }
});

it("does not impose a shared database quota on anonymous callers", async () => {
  const limiter = createRateLimiter(data, { limit: 1, windowSeconds: 60 });
  const admission = testLimits();
  admissions.push(admission);
  const address = "198.18.63.1";
  admission.take(address, "requests");
  const owner = {
    kind: "anonymous" as const,
    id: "anonymous",
    roles: ["viewer"],
    attributes: {},
    via: "api" as const,
    client_id: null,
  };
  const counted = vi.spyOn(data, "query");
  try {
    await admission.run(
      address,
      false,
      new AbortController().signal,
      async () => {
        expect(await limiter.take(owner)).toEqual({ allowed: true });
        expect(await limiter.take(owner)).toEqual({ allowed: true });
        expect(await limiter.peek(owner)).toEqual({ allowed: true });
        expect(counted).not.toHaveBeenCalled();
      },
    );
  } finally {
    counted.mockRestore();
  }
});

it("returns 503 when the demo credential pool cannot admit a lookup", async () => {
  const credential = new MeasuredPool({
    connectionString: roleUrl("api_rw"),
    max: 1,
  });
  credential.maxWaiting = 0;
  const held = await credential.connect();
  try {
    const app = start(
      ANONYMOUS_LIMITS,
      anfra.engine,
      apiKeyRuntime(credential),
    );
    const response = await send(
      "/api/v1/me",
      { headers: { authorization: `Bearer mb_sk_${"a".repeat(43)}` } },
      "192.0.2.240",
      app,
    );
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("5");
  } finally {
    held.release();
    await credential.end();
  }
});
it("refuses MCP batch fanout before it can multiply data admission", async () => {
  const app = start();
  const response = await send(
    "/api/mcp",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        host: "localhost:3000",
      },
      body: JSON.stringify(
        Array.from({ length: 5 }, (_, id) => ({
          jsonrpc: "2.0",
          id,
          method: "ping",
        })),
      ),
    },
    "192.0.2.245",
    app,
  );
  await limited(response, "demo_busy");
});

it("refuses a real anonymous result above 1 MiB with a measured refusal", async () => {
  const app = start();
  const response = await send(
    "/api/v1/query",
    {
      ...query,
      body: JSON.stringify({
        dataset: "ecommerce_sales",
        limit: 1000,
        aql:
          "dimension fct_orders_base__order_lines.payload = '" +
          "x".repeat(2048) +
          "'; explore { dimensions { fct_orders_base__order_lines.order_line_id, fct_orders_base__order_lines.payload } }",
      }),
    },
    "192.0.2.245",
    app,
  );
  expect(response.status).toBe(400);
  const body = z
    .looseObject({ value: z.number() })
    .parse(await response.json());
  expect(body).toMatchObject({
    error: "demo_result_too_large",
    value: numberValue,
    rule: stringValue,
    suggestion: narrowSuggestion,
  });
  expect(body.value).toBeGreaterThan(1024 * 1024);
});
it("lets twenty addresses each load twelve report charts without a shared query bucket", async () => {
  const app = start();
  for (let batch = 0; batch < 20; batch += 4) {
    await Promise.all(
      Array.from({ length: 4 }, async (_, offset) => {
        for (let chart = 0; chart < 12; chart++) {
          const response = await send(
            "/api/v1/query",
            {
              ...query,
              body: JSON.stringify({
                dataset: "ecommerce_sales",
                aql: "explore { measures { total_net_sales_excl_vat } }",
              }),
            },
            `198.51.100.${String(batch + offset + 1)}`,
            app,
          );
          expect(response.status, await response.clone().text()).toBe(200);
        }
      }),
    );
  }
});
it("caches anonymous shells and hashed assets publicly while closed responses stay private", async () => {
  const app = start();
  for (const [path, cache] of [
    ["/", "public, max-age=60"],
    ["/assets/app-12345678.js", "public, max-age=31536000, immutable"],
  ] as const) {
    const response = await send(path, {}, "192.0.2.247", app);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe(cache);
    expect(response.headers.get("set-cookie")).toBeNull();
  }
  auth.anonymous = null;
  try {
    const closed = start();
    const { cookie } = await signIn();
    for (const [path, cache] of [
      ["/", "no-store"],
      ["/assets/app-12345678.js", "private, max-age=31536000, immutable"],
    ] as const) {
      const response = await send(
        path,
        { headers: { cookie } },
        "192.0.2.247",
        closed,
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe(cache);
      expect(response.headers.get("set-cookie")).toBeNull();
    }
  } finally {
    auth.anonymous = { version: 1, roles: ["viewer"] };
  }
});
it("allows four anonymous slow CSV readers and releases them after thirty seconds without holding database leases", async () => {
  expect(ANONYMOUS_LIMITS.csvMs).toBe(30_000);
  const csvTimers = vi.mocked(globalThis.setTimeout);
  let expired = 0;
  csvTimers.mockImplementation((callback, milliseconds, ...args) => {
    if (milliseconds !== ANONYMOUS_LIMITS.csvMs)
      return realTimeout(callback, milliseconds, ...args);
    return realTimeout(() => {
      expired++;
      callback(...args);
    }, milliseconds);
  });
  const app = start();
  const result = await send(
    "/api/v1/query",
    {
      ...query,
      body: JSON.stringify({
        dataset: "ecommerce_sales",
        aql: "explore { measures { total_net_sales_excl_vat } }",
      }),
    },
    "192.0.2.248",
    app,
  );
  expect(result.status).toBe(200);
  const { csv_url } = z
    .object({ csv_url: z.string() })
    .parse(await result.json());
  const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
  csvTimers.mockClear();
  try {
    for (let index = 0; index < 4; index++) {
      const response = await send(
        csv_url,
        {},
        `198.51.100.${String(index + 100)}`,
        app,
      );
      expect(response.status).toBe(200);
      if (!response.body) throw new Error("No CSV stream");
      const reader = response.body.getReader();
      void reader.closed.catch(() => undefined);
      readers.push(reader);
      expect((await reader.read()).done).toBe(false);
    }
    expect(data.idleCount).toBe(data.totalCount);
    await limited(await send(csv_url, {}, "198.51.100.105", app), "demo_busy");
    const outcome = await giveUp(
      Promise.all(
        readers.map((reader) =>
          reader.closed.then(
            () => "closed",
            () => "closed",
          ),
        ),
      ).then(() => "closed"),
      120_000,
      "CSV readers did not close after their deadline",
    );
    expect(outcome).toBe("closed");
    expect(
      csvTimers.mock.calls.filter(
        ([, milliseconds]) => milliseconds === ANONYMOUS_LIMITS.csvMs,
      ),
    ).toHaveLength(4);
    expect(expired).toBe(4);
    const next = await send(csv_url, {}, "198.51.100.106", app);
    expect(next.status).toBe(200);
    await next.body?.cancel();
  } finally {
    await Promise.all(
      readers.map((reader) => reader.cancel().catch(() => undefined)),
    );
  }
}, 150_000);

it("sets aggressive autovacuum on result heaps and their TOAST relations", async () => {
  expect(
    (
      await migrator.query<{ autovacuum_naptime: string }>(
        "show autovacuum_naptime",
      )
    ).rows,
  ).toEqual([{ autovacuum_naptime: "15s" }]);
  const { rows } = await migrator.query<{ reloptions: string[] }>(
    "select reloptions from pg_class where oid in ('query_result'::regclass,'query_result_row'::regclass) or oid in (select reltoastrelid from pg_class where oid in ('query_result'::regclass,'query_result_row'::regclass))",
  );
  expect(rows).toHaveLength(4);
  for (const row of rows) {
    expect(row.reloptions).toEqual(
      expect.arrayContaining([
        "autovacuum_vacuum_scale_factor=0",
        "autovacuum_vacuum_threshold=0",
        "autovacuum_vacuum_cost_delay=0",
      ]),
    );
  }
});
it.each([429, 503])(
  "returns demo_busy for engine overload %i",
  async (status) => {
    const proxy = createServer((incoming, outgoing) => {
      const upstream = proxyRequest(
        new URL(incoming.url ?? "/", anfra.url),
        { method: incoming.method, headers: incoming.headers },
        (response) => {
          outgoing.writeHead(status, { "content-type": "application/json" });
          response.resume();
          outgoing.end(JSON.stringify({ error: { code: "fixture_busy" } }));
        },
      );
      upstream.on("error", (error) => outgoing.destroy(error));
      outgoing.on("close", () => upstream.destroy());
      incoming.pipe(upstream);
    });
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    const address = proxy.address();
    if (address === null || typeof address === "string")
      throw new Error("No proxy");
    try {
      const app = start(
        ANONYMOUS_LIMITS,
        createSemanticEngine({
          weekStarts: "monday",
          anfraUrl: new URL(`http://127.0.0.1:${String(address.port)}`),
          timeoutMs: 30000,
        }),
      );
      const response = await send(
        "/api/v1/query",
        {
          ...query,
          body: JSON.stringify({
            dataset: "ecommerce_sales",
            aql: "explore { measures { total_net_sales_excl_vat } }",
          }),
        },
        "192.0.2.249",
        app,
      );
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("2");
      expect(await response.json()).toMatchObject({ error: "demo_busy" });
    } finally {
      proxy.closeAllConnections();
      await new Promise<void>((resolve) =>
        proxy.close(() => {
          resolve();
        }),
      );
    }
  },
);

it("A1 health stays live with full anonymous admission and low disk", async () => {
  admissionClock = true;
  const app = start();
  const lock = await migrator.connect();
  const held: Promise<Response>[] = [];
  await lock.query("begin");
  await lock.query("lock table audit_event in access exclusive mode");
  try {
    for (let index = 0; index < 24; index++) {
      held.push(
        Promise.resolve(
          send(
            "/api/v1/query",
            {
              ...query,
              body: JSON.stringify({
                dataset: "ecommerce_sales",
                aql: "explore { measures { total_net_sales_excl_vat } }",
              }),
            },
            `198.18.30.${String(index + 1)}`,
            app,
          ),
        ),
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    await waitFor(() => {
      expect(pendingRequests(app)).toBe(24);
    });
    expect((await send("/health", {}, "198.18.31.1", app)).status).toBe(200);
  } finally {
    await lock.query("rollback");
    lock.release();
    await Promise.all(held);
  }
  diskFreeRatio = 0.1;
  const low = start();
  expect((await send("/health", {}, "198.18.31.2", low)).status).toBe(200);
});

it("E slow bodies leave data slots free and have a separate global ceiling", async () => {
  const app = start();
  const server = serve({
    fetch: app.fetch,
    hostname: "127.0.0.1",
    port: 0,
    serverOptions: HTTP_TIMEOUTS,
  });
  if (!(server instanceof Server)) throw new Error("Expected an HTTP/1 server");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No listener");
  const sockets: Socket[] = [];
  const replies: string[] = [];
  const faults: string[] = [];
  try {
    for (let index = 0; index < 20; index++) {
      const socket = connect(address.port, "127.0.0.1");
      socket.on("error", (error) => faults.push(error.message));
      socket.on("data", (data: Buffer) => replies.push(data.toString()));
      socket.write(
        `POST /api/v1/query HTTP/1.1\r\nHost: localhost:3000\r\nX-Forwarded-For: 198.18.32.${String(index + 1)}\r\nContent-Type: application/json\r\nContent-Length: 1000000\r\n\r\n{`,
      );
      sockets.push(socket);
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    const victim = await send(
      `/api/v1/datasets/${fixture.sales}`,
      {},
      "198.18.33.1",
      app,
    );
    expect(victim.status, await victim.clone().text()).toBe(200);
    const lock = await migrator.connect();
    await lock.query("begin");
    await lock.query("lock table audit_event in access exclusive mode");
    const admitted = Array.from({ length: 4 }, (_, index) =>
      send(
        `/api/v1/datasets/${fixture.sales}`,
        {},
        `198.18.33.${String(index + 2)}`,
        app,
      ),
    );
    try {
      await blockedAudits(4);
    } finally {
      await lock.query("rollback");
      lock.release();
    }
    for (const response of await Promise.all(admitted))
      expect(response.status).toBe(200);
    await waitFor(() => {
      expect(
        replies.filter((line) => line.includes("429 Too Many Requests")).length,
      ).toBe(4);
    });
    expect(faults).toEqual([]);
  } finally {
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections();
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
  }
});

it("H unknown download lookups occupy at most four auth connections", async () => {
  const app = start();
  const { cookie } = await signIn();
  const lock = await migrator.connect();
  await lock.query("begin");
  await lock.query("lock table query_result_link in access exclusive mode");
  const held = Array.from({ length: 40 }, (_, index) =>
    Promise.resolve(
      send(
        `/api/v1/downloads/mb_dl_${"a".repeat(43)}.csv`,
        {},
        `198.18.34.${String(index + 1)}`,
        app,
      ),
    ),
  );
  try {
    await waitFor(async () => {
      const locks = await migrator.query(
        "select count(*)::int as count from pg_locks where relation='query_result_link'::regclass and database=(select oid from pg_database where datname=current_database()) and not granted",
      );
      expect(locks.rows).toEqual([{ count: 4 }]);
    });
    expect(
      (await send("/api/v1/me", { headers: { cookie } }, "198.18.35.1", app))
        .status,
    ).toBe(200);
    expect(auth.deadlinePool.waitingCount).toBe(0);
  } finally {
    await lock.query("rollback");
    lock.release();
    await Promise.all(held);
  }
});

it("D3 an open instance refuses device issuance without writing rows", async () => {
  const app = start();
  const before = await migrator.query(
    "select count(*)::int as count from device_code",
  );
  const response = await send(
    "/api/auth/device/code",
    {
      method: "POST",
      headers: query.headers,
      body: JSON.stringify({
        client_id: "mb-cli",
        scope: "metrics:read offline_access",
        resource: "http://localhost:3000/api/v1",
      }),
    },
    "198.18.36.1",
    app,
  );
  expect(response.status).toBe(404);
  expect(
    (await migrator.query("select count(*)::int as count from device_code"))
      .rows,
  ).toEqual(before.rows);
});

it("C every credential-less path shares one address allowance", async () => {
  for (const path of [
    "/sign-in",
    "/api/v1/anything",
    "/.well-known/oauth-protected-resource/api/mcp",
    "/api/auth/jwks",
    "/device",
    "/api/v1/downloads/nothing.csv",
  ]) {
    const app = start();
    for (let index = 0; index < 120; index++)
      await send("/", {}, "198.18.37.1", app);
    await limited(await send(path, {}, "198.18.37.1", app));
    expect((await send("/", {}, "198.18.37.2", app)).status).toBe(200);
  }
});

it("N an exhausted address is refused before reading an off-door body", async () => {
  const app = start();
  for (let index = 0; index < 120; index++)
    await send("/", {}, "198.18.38.1", app);
  let read = false;
  const body = new ReadableStream(
    {
      pull(controller) {
        read = true;
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  const input: RequestInit & { duplex: "half" } = {
    method: "POST",
    body,
    duplex: "half",
  };
  await limited(await send("/api/v1/anything", input, "198.18.38.1", app));
  expect(read).toBe(false);
});

it("J demo preview refusals are audited under address and global caps", async () => {
  const memory = testLimits();
  admissions.push(memory);
  const previews = createReportPreviews({
    catalog: { names: () => [], attributes: () => Promise.resolve(null) },
    pool: data,
    reports: new Map(),
    authorizer,
    audit,
    logger,
    limiter: createRateLimiter(data),
    gitSha: "900d23db".repeat(5),
    anonymousLimits: memory.storage,
  });
  const app = start(ANONYMOUS_LIMITS, anfra.engine, apiKeyRuntime(pool), {
    reportPreviews: previews,
  });
  const rows = async () =>
    (
      await migrator.query<{ count: number }>(
        "select count(*)::int as count from audit_event where request_id=any($1::uuid[])",
        [ids],
      )
    ).rows;
  const ids: string[] = [];
  for (let index = 0; index < 65; index++) {
    const response = await send(
      "/api/v1/reports/x.html/preview?theme=bad",
      {},
      "198.18.39.1",
      app,
    );
    expect(response.status).toBe(400);
    ids.push(response.headers.get("x-request-id") ?? "");
  }
  expect(await rows()).toEqual([{ count: 60 }]);
  const junk = await send(
    "/api/v1/reports/x.html/preview?theme=light",
    { headers: { authorization: "Bearer mb_sk_bad" } },
    "198.18.39.2",
    app,
  );
  expect(junk.status).toBe(401);
  const requestId = junk.headers.get("x-request-id");
  expect(
    (
      await migrator.query(
        "select decision, status from audit_event where request_id=$1",
        [requestId],
      )
    ).rows,
  ).toEqual([{ decision: "deny", status: "unauthorized" }]);
  for (let index = 0; index < 300; index++) {
    const response = await send(
      "/api/v1/reports/x.html/preview?theme=bad",
      {},
      `198.19.${String(Math.floor(index / 200))}.${String((index % 200) + 1)}`,
      app,
    );
    ids.push(response.headers.get("x-request-id") ?? "");
  }
  // Five address refusals also consumed the earlier global allowance.
  expect(await rows()).toEqual([{ count: 294 }]);
});

it("counts an unavailable unknown-link lookup in the address failure window", async () => {
  const bounded = new pg.Pool({
    connectionString: roleUrl("api_rw"),
    statement_timeout: 30_000,
    lock_timeout: 500,
    query_timeout: 35_000,
  });
  const previous = auth.deadlinePool;
  auth.deadlinePool = bounded;
  const app = start({ ...ANONYMOUS_LIMITS, failures: 1 });
  const lock = await migrator.connect();
  try {
    await app.authenticate.ready;
    await lock.query("begin");
    await lock.query("lock table query_result_link in access exclusive mode");
    expect(
      (
        await send(
          `/api/v1/downloads/mb_dl_${"a".repeat(43)}.csv`,
          {},
          "198.18.39.1",
          app,
        )
      ).status,
    ).toBe(503);
    await limited(
      await send(
        "/api/v1/me",
        { headers: { authorization: `Bearer mb_sk_${"x".repeat(43)}` } },
        "198.18.39.1",
        app,
      ),
      "demo_auth_limited",
    );
    expect(
      (
        await send(
          "/api/v1/me",
          { headers: { authorization: `Bearer mb_sk_${"x".repeat(43)}` } },
          "198.18.39.2",
          app,
        )
      ).status,
    ).toBe(401);
  } finally {
    await lock.query("rollback");
    lock.release();
    auth.deadlinePool = previous;
    await bounded.end();
  }
});

it("delivers an anonymous MCP query with a ready result and no bearer credential", async () => {
  const app = start(undefined, anfra.engine, undefined, {
    reports: createReportService({
      ui: DEFAULT_UI,
      pool: fixture.pool,
      authorizer,
      audit,
      catalog: fixture.datasetCatalog,
      reports: new Map(),
      projectRoot: root,
    }),
  });
  const response = await send(
    "/api/mcp",
    {
      method: "POST",
      headers: {
        ...query.headers,
        accept: "application/json, text/event-stream",
        origin: auth.baseUrl.origin,
        host: auth.baseUrl.host,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "query",
          arguments: {
            dataset: "ecommerce_sales",
            aql: "explore { measures { total_net_sales_excl_vat } }",
          },
        },
      }),
    },
    "198.18.39.1",
    app,
  );
  expect(response.status).toBe(200);
  const rpc = z
    .object({
      result: z.object({
        structuredContent: z.object({
          result_id: z.uuid(),
          csv_url: z.string(),
          csv_status: z.string().optional(),
          result: z.object({ records: z.array(z.unknown()) }),
        }),
      }),
    })
    .parse(await response.json());
  const first = rpc.result.structuredContent;
  expect(first.result.records).toHaveLength(1);
  expect(first.csv_status).toBeUndefined();
  expect(new URL(first.csv_url).pathname).toBe(
    `/api/v1/query-results/${first.result_id}.csv`,
  );
  expect(
    (
      await data.query(
        "select publication_xid,(select count(*)::int from query_result_link where result_id=r.id) as links from query_result r where r.id=$1 and principal_kind='anonymous'",
        [first.result_id],
      )
    ).rows,
  ).toEqual([{ publication_xid: null, links: 0 }]);
});

it("R2 counts MCP's anonymous fallback despite a junk session cookie", async () => {
  const app = start();
  const input = {
    method: "POST",
    headers: {
      ...query.headers,
      accept: "application/json, text/event-stream",
      origin: auth.baseUrl.origin,
      host: auth.baseUrl.host,
      cookie: `${sessionCookieName(auth)}=junk`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  };
  for (let index = 0; index < 120; index++) {
    const response = await send("/api/mcp", input, "198.18.40.1", app);
    expect(response.status).toBe(200);
    await response.arrayBuffer();
  }
  await limited(await send("/api/mcp", input, "198.18.40.1", app));
  expect((await send("/api/mcp", input, "198.18.40.2", app)).status).toBe(200);
});

it("R3 one address holds only two body readers and leaves another address able to query", async () => {
  const app = start();
  const server = serve({
    fetch: app.fetch,
    hostname: "127.0.0.1",
    port: 0,
    serverOptions: HTTP_TIMEOUTS,
  });
  if (!(server instanceof Server)) throw new Error("Expected HTTP/1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No listener");
  const sockets: Socket[] = [];
  const replies: string[] = [];
  try {
    for (let index = 0; index < 16; index++) {
      const socket = connect(address.port, "127.0.0.1");
      socket.on("data", (data: Buffer) => replies.push(data.toString()));
      socket.write(
        "POST /api/v1/query HTTP/1.1\r\nHost: localhost:3000\r\nX-Forwarded-For: 198.18.41.1\r\nContent-Type: application/json\r\nContent-Length: 1000000\r\n\r\n{",
      );
      sockets.push(socket);
    }
    await waitFor(() => {
      expect(
        replies.filter((line) => line.includes("429 Too Many Requests")),
      ).toHaveLength(sockets.length - 2);
    });
    await waitFor(() => {
      expect(
        replies.filter((line) => line.includes("429 Too Many Requests")),
      ).toHaveLength(14);
    });
    const response = await send(
      "/api/v1/query",
      {
        ...query,
        body: JSON.stringify({
          dataset: "ecommerce_sales",
          aql: "explore { measures { total_net_sales_excl_vat } }",
        }),
      },
      "198.18.41.2",
      app,
    );
    expect(response.status, await response.clone().text()).toBe(200);
    await response.arrayBuffer();
  } finally {
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections();
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
    await waitFor(async () => {
      const resume = Promise.withResolvers<undefined>();
      let count = 0;
      const replay = Array.from({ length: 2 }, () => {
        const input: RequestInit & { duplex: "half" } = {
          ...query,
          body: new ReadableStream(
            {
              async pull(controller) {
                count++;
                await resume.promise;
                controller.enqueue(new TextEncoder().encode("{}"));
                controller.close();
              },
            },
            { highWaterMark: 0 },
          ),
          duplex: "half",
        };
        return send("/api/v1/query", input, "198.18.41.1", app);
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      resume.resolve(undefined);
      const responses = await Promise.all(replay);
      expect(count).toBe(2);
      for (const response of responses) expect(response.status).toBe(400);
    });
  }
});

it("R4 auth documents share admission while sign-in and authenticated auth calls still finish", async () => {
  admissionClock = true;
  const app = start();
  await app.authenticate.ready;
  const person = await signIn();
  const lock = await migrator.connect();
  await lock.query("begin");
  await lock.query("lock table jwks in access exclusive mode");
  const held = Array.from({ length: 32 }, (_, index) =>
    Promise.resolve(
      send("/api/auth/jwks", {}, `198.18.42.${String(index + 1)}`, app),
    ),
  );
  try {
    await waitFor(async () => {
      const waiting = await migrator.query(
        "select count(*)::int as count from pg_locks where relation='jwks'::regclass and database=(select oid from pg_database where datname=current_database()) and not granted",
      );
      expect(waiting.rows).toEqual([{ count: 4 }]);
    });
    expect(pendingRequests(app)).toBe(24);
    const response = await send(
      "/api/auth/list-sessions",
      { headers: { cookie: person.cookie } },
      "198.18.43.2",
      app,
    );
    expect(response.status).toBe(200);
    expect(pool.waitingCount).toBe(0);
  } finally {
    await lock.query("rollback");
    lock.release();
    await Promise.all(held);
  }
  const signed = await send(
    "/api/auth/dev/sign-in",
    { ...query, body: JSON.stringify({ email: person.email }) },
    "198.18.43.1",
    app,
  );
  expect(signed.status).toBe(200);
});

it("R8 unavailable plausible keys spend their address failures before another database read", async () => {
  const keys = new pg.Pool({
    connectionString: roleUrl("api_rw"),
    statement_timeout: 30_000,
    lock_timeout: 50,
    query_timeout: 35_000,
  });
  const app = start(
    { ...ANONYMOUS_LIMITS, failures: 2 },
    anfra.engine,
    apiKeyRuntime(keys),
  );
  await app.authenticate.ready;
  const lock = await migrator.connect();
  await lock.query("begin");
  await lock.query(
    "lock table service_account_api_key in access exclusive mode",
  );
  const counted = vi.spyOn(keys, "query");
  const input = {
    headers: { authorization: `Bearer mb_sk_${"x".repeat(43)}` },
  };
  try {
    for (let index = 0; index < 2; index++)
      expect(
        (
          await send(
            `/api/v1/datasets/${fixture.sales}`,
            input,
            "198.18.44.1",
            app,
          )
        ).status,
      ).toBe(503);
    expect(counted.mock.calls).toHaveLength(2);
    await limited(
      await send(
        `/api/v1/datasets/${fixture.sales}`,
        input,
        "198.18.44.1",
        app,
      ),
      "demo_auth_limited",
    );
    expect(counted.mock.calls).toHaveLength(2);
    expect(
      (
        await send(
          `/api/v1/datasets/${fixture.sales}`,
          input,
          "198.18.44.2",
          app,
        )
      ).status,
    ).toBe(503);
  } finally {
    counted.mockRestore();
    await lock.query("rollback");
    lock.release();
    await keys.end();
  }
});

it("R6b open health without its snapshot stays unhealthy without querying", async () => {
  start();
  const app = createApp({
    pool: data,
    auth,
    logger,
    gitSha: "900d23db".repeat(5),
    engineHealth: () => Promise.resolve({ ok: true }),
  });
  apps.push(app);
  const counted = vi.spyOn(data, "query");
  try {
    const response = await send("/health", {}, "198.18.45.1", app);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ database: { ok: false } });
    expect(counted.mock.calls.length).toBe(0);
  } finally {
    counted.mockRestore();
  }
});

async function reservedRefusal(
  response: Response,
  rule = "At most 20 requests wait.",
) {
  await limited(response.clone(), "demo_busy");
  expect(await response.json()).toMatchObject({ rule });
}

async function withReservedAdmission(
  work: (
    app: ReturnType<typeof createApp>,
    enqueue: (
      address: string,
      input?: RequestInit,
      path?: string,
    ) => Promise<Response>,
  ) => Promise<void>,
  over: Partial<Parameters<typeof createApp>[0]> = {},
  settings = ANONYMOUS_LIMITS,
) {
  admissionClock = true;
  const app = start(settings, anfra.engine, apiKeyRuntime(pool), over);
  const limits = auth.anonymousLimits;
  if (limits === null) throw new Error("No demo admission");
  const lock = await migrator.connect();
  const held: Promise<Response>[] = [];
  const enqueue = (
    address: string,
    input: RequestInit = {
      ...query,
      body: JSON.stringify({
        dataset: "ecommerce_sales",
        aql: "explore { measures { total_net_sales_excl_vat } }",
      }),
    },
    path = "/api/v1/query",
  ) => {
    const response = Promise.resolve(send(path, input, address, app));
    held.push(response);
    return response;
  };
  await lock.query("begin");
  await lock.query("lock table audit_event in access exclusive mode");
  try {
    for (let index = 0; index < 4; index++)
      void enqueue(
        `198.18.50.${String(index + 1)}`,
        { method: "GET" },
        `/api/v1/datasets/${fixture.sales}`,
      );
    await blockedAudits(4);
    await work(app, enqueue);
  } finally {
    await lock.query("rollback");
    lock.release();
    await Promise.all(held);
  }
  expect(pendingRequests(app)).toBe(0);
}

// Exercise the same admission object with controlled work and clocks, so a
// displaced or expired waiter cannot hide an extra admission behind DB latency.
async function withQueuedAdmission(
  work: (queue: {
    limits: AnonymousLimits;
    entered: string[];
    enqueue: (
      address: string,
      prior?: number,
      controller?: AbortController,
    ) => Promise<{
      controller: AbortController;
      settled: ReturnType<typeof vi.fn>;
      result: Promise<{ value: string } | { error: unknown }>;
    }>;
    release: () => Promise<void>;
  }) => Promise<void>,
) {
  admissionClock = true;
  const limits = testLimits();
  admissions.push(limits);
  const active = Promise.withResolvers<undefined>();
  const entered: string[] = [];
  const requests: Promise<unknown>[] = [];
  const controllers: AbortController[] = [];
  let running = 0;
  let peak = 0;
  const enqueue = async (
    address: string,
    prior = 0,
    controller = new AbortController(),
  ) => {
    controllers.push(controller);
    for (let index = 0; index <= prior; index++)
      limits.take(address, "requests");
    const settled = vi.fn();
    const result = limits
      .run(address, false, controller.signal, async () => {
        entered.push(address);
        peak = Math.max(peak, ++running);
        try {
          if (address.startsWith("active")) await active.promise;
          return address;
        } finally {
          running--;
        }
      })
      .then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      )
      .then((outcome) => {
        settled(outcome);
        return outcome;
      });
    requests.push(result);
    // run() first awaits readiness and then admission.
    await Promise.resolve();
    await Promise.resolve();
    return { controller, settled, result };
  };
  const release = async () => {
    active.resolve(undefined);
    await Promise.all(requests);
  };
  try {
    for (let index = 0; index < 4; index++)
      await enqueue(`active${String(index)}`);
    expect(entered).toHaveLength(4);
    await work({ limits, entered, enqueue, release });
  } finally {
    for (const controller of controllers) controller.abort();
    await release();
    expect(peak).toBe(4);
    expect(running).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  }
}

async function assertAdmissionSlots(limits: AnonymousLimits) {
  const finish = Promise.withResolvers<undefined>();
  const started = vi.fn();
  const held = Array.from({ length: 4 }, (_, index) =>
    limits.run(
      `slot${String(index)}`,
      false,
      new AbortController().signal,
      async () => {
        started();
        await finish.promise;
      },
    ),
  );
  const overflow = new AbortController();
  const excess = vi.fn();
  const fifth = limits
    .run("overflow", false, overflow.signal, () => {
      excess();
      return Promise.resolve();
    })
    .catch((error: unknown) => error);
  try {
    await waitFor(() => {
      expect(started).toHaveBeenCalledTimes(4);
    });
    expect(excess).not.toHaveBeenCalled();
    overflow.abort();
    expect(await fifth).toMatchObject({ status: 429, code: "demo_busy" });
  } finally {
    overflow.abort();
    finish.resolve(undefined);
    await Promise.all([...held, fifth]);
  }
}

it("refuses an already-aborted request with free capacity without invoking work or losing a slot", async () => {
  await withQueuedAdmission(async ({ limits, entered, enqueue, release }) => {
    await release();
    const controller = new AbortController();
    controller.abort();
    const canceled = await enqueue("canceled_free", 0, controller);
    expect(await canceled.result).toMatchObject({
      error: {
        status: 429,
        code: "demo_busy",
        rule: "The request ended while waiting.",
      },
    });
    expect(entered).toHaveLength(4);
    expect(canceled.settled).toHaveBeenCalledTimes(1);
    await assertAdmissionSlots(limits);
  });
});

it("returns a handed-off slot exactly once when canceled before its work continuation", async () => {
  await withQueuedAdmission(async ({ limits, entered, enqueue, release }) => {
    const controller = new AbortController();
    const remove = controller.signal.removeEventListener.bind(
      controller.signal,
    );
    const removed = vi
      .spyOn(controller.signal, "removeEventListener")
      .mockImplementation((...args) => {
        remove(...args);
        // admit() cleans up before resolving the waiting promise. Schedule the
        // abort after handoff but ahead of the run() continuation, with no timer.
        queueMicrotask(() => {
          controller.abort();
        });
      });
    const canceled = await enqueue("canceled_handoff", 0, controller);
    expect(canceled.settled).not.toHaveBeenCalled();
    await release();
    expect(removed).toHaveBeenCalledTimes(1);
    expect(await canceled.result).toMatchObject({
      error: {
        status: 429,
        code: "demo_busy",
        rule: "The request ended while waiting.",
      },
    });
    expect(entered).toHaveLength(4);
    expect(canceled.settled).toHaveBeenCalledTimes(1);
    await assertAdmissionSlots(limits);
  });
});

it("replaces only the newest busiest waiting priority request and settles it once", async () => {
  await withQueuedAdmission(async ({ limits, entered, enqueue, release }) => {
    for (let index = 0; index < 18; index++)
      await enqueue(`busy${String(index)}`, 3);
    const older = await enqueue("older", 9);
    const controller = new AbortController();
    const added = vi.spyOn(controller.signal, "addEventListener");
    const removed = vi.spyOn(controller.signal, "removeEventListener");
    const newest = await enqueue("newest", 9, controller);
    expect(vi.getTimerCount()).toBe(20);
    // The before-body capacity check cannot itself discard another request.
    limits.take("quiet", "requests");
    limits.checkCapacity("quiet");
    expect(newest.settled).not.toHaveBeenCalled();
    expect(removed).not.toHaveBeenCalled();
    const quiet = await enqueue("quiet");
    expect(await newest.result).toMatchObject({
      error: {
        status: 429,
        code: "demo_busy",
        retryAfter: 2,
        value: 20,
        rule: "At most 20 requests wait.",
      },
    });
    expect(older.settled).not.toHaveBeenCalled();
    expect(removed).toHaveBeenCalledExactlyOnceWith(
      "abort",
      added.mock.calls[0]?.[1],
    );
    expect(vi.getTimerCount()).toBe(20);
    controller.abort();
    await vi.advanceTimersByTimeAsync(1999);
    expect(newest.settled).toHaveBeenCalledTimes(1);
    expect(entered).toHaveLength(4);
    await release();
    expect(await quiet.result).toEqual({ value: "quiet" });
    expect(entered[4]).toBe("quiet");
    expect(entered).not.toContain("newest");
    expect(entered).toHaveLength(24);
    expect(newest.settled).toHaveBeenCalledTimes(1);
  });
});

it("ranks priority waiters by live counts while preserving equal-score and general FIFO", async () => {
  await withQueuedAdmission(async ({ limits, entered, enqueue, release }) => {
    await enqueue("busier");
    await enqueue("general_first", 20);
    await enqueue("equal_first", 1);
    await enqueue("equal_second", 1);
    await enqueue("general_second", 20);
    // Requests made after joining the queue also count when choosing next.
    for (let index = 0; index < 9; index++) limits.take("busier", "requests");
    await release();
    expect(entered.slice(4)).toEqual([
      "equal_first",
      "equal_second",
      "busier",
      "general_first",
      "general_second",
    ]);
  });
});

it("refuses equal, busy, duplicate and already-aborted replacements without disturbing waiters", async () => {
  await withQueuedAdmission(async ({ limits, entered, enqueue, release }) => {
    for (let index = 0; index < 20; index++)
      await enqueue(`waiting${String(index)}`, 3);
    const equal = await enqueue("equal", 3);
    const busy = await enqueue("busy", 20);
    const duplicate = await enqueue("waiting0");
    const controller = new AbortController();
    controller.abort();
    const aborted = await enqueue("aborted", 0, controller);
    for (const request of [equal, busy, duplicate, aborted])
      expect(await request.result).toMatchObject({
        error: { status: 429, code: "demo_busy" },
      });
    // A capacity check before a body does not promise replacement afterwards.
    limits.take("changed", "requests");
    limits.checkCapacity("changed");
    const changed = await enqueue("changed", 8);
    expect(await changed.result).toMatchObject({
      error: { status: 429, code: "demo_busy" },
    });
    expect(vi.getTimerCount()).toBe(20);
    await release();
    expect(entered.slice(4)).toEqual([
      ...Array.from(
        { length: 19 },
        (_, index) => `waiting${String(index + 1)}`,
      ),
      "waiting0",
    ]);
  });
});

it.each(["abort", "timeout"])(
  "cleans up a replacement on %s without extending existing waiting deadlines",
  async (ending) => {
    await withQueuedAdmission(async ({ entered, enqueue, release }) => {
      for (let index = 0; index < 20; index++)
        await enqueue(`waiting${String(index)}`, 3);
      await vi.advanceTimersByTimeAsync(1000);
      const controller = new AbortController();
      const added = vi.spyOn(controller.signal, "addEventListener");
      const removed = vi.spyOn(controller.signal, "removeEventListener");
      const quiet = await enqueue("quiet", 0, controller);
      await vi.advanceTimersByTimeAsync(1000);
      // Original requests still expire at their own two-second deadline.
      expect(vi.getTimerCount()).toBe(1);
      expect(quiet.settled).not.toHaveBeenCalled();
      if (ending === "abort") controller.abort();
      else {
        await vi.advanceTimersByTimeAsync(999);
        expect(quiet.settled).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(await quiet.result).toMatchObject({
        error: { status: 429, code: "demo_busy" },
      });
      expect(removed).toHaveBeenCalledExactlyOnceWith(
        "abort",
        added.mock.calls[0]?.[1],
      );
      expect(vi.getTimerCount()).toBe(0);
      expect(entered).toHaveLength(4);
      // No ghost waiter consumes the newly available capacity.
      const next = await enqueue("next");
      await release();
      expect(await next.result).toEqual({ value: "next" });
      expect(entered.slice(4)).toEqual(["next"]);
      expect(quiet.settled).toHaveBeenCalledTimes(1);
    });
  },
);

it("admits a quieter API caller when fresh busy addresses fill every waiting slot", async () => {
  let quiet: Promise<Response> | undefined;
  await withReservedAdmission(async (app, enqueue) => {
    const waiting: Promise<Response>[] = [];
    for (let index = 0; index < 20; index++) {
      const address = `198.18.59.${String(index + 1)}`;
      for (let count = 0; count < 3; count++)
        expect((await send("/", {}, address, app)).status).toBe(200);
      waiting.push(enqueue(address));
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    await waitFor(() => {
      expect(pendingRequests(app)).toBe(24);
    });
    quiet = enqueue("198.18.60.1");
    const displaced = waiting.at(-1);
    if (displaced === undefined) throw new Error("No busy waiter");
    await reservedRefusal(await displaced);
    await waitFor(() => {
      expect(pendingRequests(app)).toBe(24);
    });
    // No extra active request reaches audit while its table is held.
    await blockedAudits(4);
  });
  expect((await quiet)?.status).toBe(200);
});

it("reserves waiting slots for a quiet address while flood addresses fill general slots", async () => {
  let quiet: Promise<Response> | undefined;
  await withReservedAdmission(async (app, enqueue) => {
    for (let index = 0; index < 20; index++)
      expect((await send("/", {}, "198.18.51.1", app)).status).toBe(200);
    // Its twentieth request is still quiet; capacity checks must not count it again.
    for (let index = 0; index < 19; index++)
      expect((await send("/", {}, "198.18.51.2", app)).status).toBe(200);
    const refused: Response[] = [];
    for (let index = 0; index < 20; index++) {
      void enqueue("198.18.51.1").then((response) => refused.push(response));
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    await waitFor(() => {
      expect(refused).toHaveLength(4);
    });
    for (const response of refused)
      await reservedRefusal(response, "Anonymous admission is full.");
    expect(pendingRequests(app)).toBe(20);
    quiet = enqueue("198.18.51.2");
    await waitFor(() => {
      expect(pendingRequests(app)).toBe(21);
    });
  });
  const response = await quiet;
  if (response?.status !== 200)
    console.info("quiet_reservation_refusal", await response?.clone().json());
  expect((await quiet)?.status).toBe(200);
});

it("keeps a flood address out of the reserved slots after its minute window resets", async () => {
  let quiet: Promise<Response> | undefined;
  await withReservedAdmission(
    async (app, enqueue) => {
      for (let index = 0; index < 60; index++)
        expect((await send("/", {}, "198.18.57.1", app)).status).toBe(200);
      // A new window starts its fixed counter at zero; the last minute still counts.
      vi.setSystemTime(Date.now() + ANONYMOUS_LIMITS.windowMs);
      for (let index = 0; index < 20; index++)
        expect((await send("/", {}, "198.18.57.3", app)).status).toBe(200);
      const refused: Response[] = [];
      for (let index = 0; index < 20; index++) {
        void enqueue("198.18.57.3").then((response) => refused.push(response));
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      await waitFor(() => {
        expect(refused).toHaveLength(4);
      });
      expect(pendingRequests(app)).toBe(20);
      // Refused at once; the old code queued it, which this would report as a wait.
      const refusedNow = async () => {
        let answered: Response | undefined;
        void enqueue("198.18.57.1").then((response) => {
          answered = response;
        });
        await waitFor(() => {
          expect(answered).toBeDefined();
        });
        if (answered === undefined) throw new Error("No flood answer");
        await reservedRefusal(answered, "Anonymous admission is full.");
      };
      await refusedNow();
      // Half a window on, the previous minute still counts about 30 requests.
      vi.setSystemTime(Date.now() + ANONYMOUS_LIMITS.windowMs / 2);
      await refusedNow();
      quiet = enqueue("198.18.57.2");
      await waitFor(() => {
        expect(pendingRequests(app)).toBe(21);
      });
    },
    {},
    // The clock jumps 1.5 windows while the real disk sampler sleeps. A
    // sample stays fresh for two intervals, so a one-window interval keeps
    // the quiet waiter's disk check on the sample taken at start.
    { ...ANONYMOUS_LIMITS, diskIntervalMs: ANONYMOUS_LIMITS.windowMs },
  );
  expect((await quiet)?.status).toBe(200);
});

it("serves a quiet waiter first when it joins a queue below the reserved slots", async () => {
  const entered: string[] = [];
  const general = Array.from(
    { length: 8 },
    (_, index) => `missing_quiet_${String(index)}`,
  );
  const catalog = createCatalogService({
    commit: "0000000000000000000000000000000000000000",
    pool: fixture.pool,
    authorizer,
    audit,
    catalog: fixture.datasetCatalog,
    reports: createReportService({
      ui: DEFAULT_UI,
      pool: fixture.pool,
      authorizer,
      audit,
      catalog: fixture.datasetCatalog,
      reports: new Map(),
      projectRoot: root,
    }),
  });
  let quiet: Promise<Response> | undefined;
  const replies: Promise<Response>[] = [];
  await withReservedAdmission(
    async (app, enqueue) => {
      entered.length = 0;
      for (let index = 0; index < 20; index++)
        expect((await send("/", {}, "198.18.58.1", app)).status).toBe(200);
      for (const name of general) {
        replies.push(
          enqueue("198.18.58.1", { method: "GET" }, `/api/v1/datasets/${name}`),
        );
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      quiet = enqueue(
        "198.18.58.2",
        { method: "GET" },
        `/api/v1/datasets/${fixture.sales}`,
      );
      await waitFor(() => {
        expect(pendingRequests(app)).toBe(13);
      });
      expect(entered).toEqual([]);
    },
    {
      catalog: {
        ...catalog,
        getDataset(principal, input) {
          entered.push(input.name);
          return catalog.getDataset(principal, input);
        },
      },
    },
  );
  expect((await quiet)?.status).toBe(200);
  expect(entered).toEqual([fixture.sales, ...general]);
  for (const response of await Promise.all(replies))
    expect(response.status).toBe(404);
});

it("admits a reserved waiter ahead of sixteen general waiters and drains general waiters in order", async () => {
  const entered: string[] = [];
  const general = Array.from(
    { length: 16 },
    (_, index) => `missing_reservation_${String(index)}`,
  );
  const catalog = createCatalogService({
    commit: "0000000000000000000000000000000000000000",
    pool: fixture.pool,
    authorizer,
    audit,
    catalog: fixture.datasetCatalog,
    reports: createReportService({
      ui: DEFAULT_UI,
      pool: fixture.pool,
      authorizer,
      audit,
      catalog: fixture.datasetCatalog,
      reports: new Map(),
      projectRoot: root,
    }),
  });
  let quiet: Promise<Response> | undefined;
  const replies: Promise<Response>[] = [];
  await withReservedAdmission(
    async (app, enqueue) => {
      expect(entered).toEqual(Array.from({ length: 4 }, () => fixture.sales));
      entered.length = 0;
      for (let index = 0; index < 20; index++)
        expect((await send("/", {}, "198.18.56.1", app)).status).toBe(200);
      for (const name of general) {
        replies.push(
          enqueue("198.18.56.1", { method: "GET" }, `/api/v1/datasets/${name}`),
        );
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      quiet = enqueue(
        "198.18.56.2",
        { method: "GET" },
        `/api/v1/datasets/${fixture.sales}`,
      );
      await waitFor(() => {
        expect(pendingRequests(app)).toBe(21);
      });
      expect(entered).toEqual([]);
    },
    {
      catalog: {
        ...catalog,
        getDataset(principal, input) {
          entered.push(input.name);
          return catalog.getDataset(principal, input);
        },
      },
    },
  );
  expect((await quiet)?.status).toBe(200);
  expect(entered).toEqual([fixture.sales, ...general]);
  for (const response of await Promise.all(replies))
    expect(response.status).toBe(404);
});

it("refuses busy addresses the reserved slots before and after reading a body", async () => {
  await withReservedAdmission(async (app, enqueue) => {
    for (let index = 0; index < 20; index++)
      expect((await send("/", {}, "198.18.52.1", app)).status).toBe(200);
    const reading = Promise.withResolvers<undefined>();
    const resume = Promise.withResolvers<undefined>();
    const delayed: RequestInit & { duplex: "half" } = {
      ...query,
      body: new ReadableStream(
        {
          async pull(controller) {
            reading.resolve(undefined);
            await resume.promise;
            controller.enqueue(new TextEncoder().encode("{}"));
            controller.close();
          },
        },
        { highWaterMark: 0 },
      ),
      duplex: "half",
    };
    const pending = enqueue("198.18.52.1", delayed);
    try {
      await reading.promise;
      for (let index = 0; index < 16; index++) {
        void enqueue("198.18.52.1");
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      await waitFor(() => {
        expect(pendingRequests(app)).toBe(21);
      });
      let bodyRead = false;
      const overflow: RequestInit & { duplex: "half" } = {
        ...query,
        body: new ReadableStream(
          {
            pull(controller) {
              bodyRead = true;
              controller.enqueue(new TextEncoder().encode("{}"));
              controller.close();
            },
          },
          { highWaterMark: 0 },
        ),
        duplex: "half",
      };
      await reservedRefusal(
        await enqueue("198.18.52.1", overflow),
        "Anonymous admission is full.",
      );
      expect(bodyRead).toBe(false);
      resume.resolve(undefined);
      await reservedRefusal(await pending);
      expect(pendingRequests(app)).toBe(20);
    } finally {
      resume.resolve(undefined);
    }
  });
});

it("keeps reserved admission inside the total concurrency and waiting caps", async () => {
  await withReservedAdmission(async (app, enqueue) => {
    const reading = Promise.withResolvers<undefined>();
    const resume = Promise.withResolvers<undefined>();
    const delayed: RequestInit & { duplex: "half" } = {
      ...query,
      body: new ReadableStream(
        {
          async pull(controller) {
            reading.resolve(undefined);
            await resume.promise;
            controller.enqueue(new TextEncoder().encode("{}"));
            controller.close();
          },
        },
        { highWaterMark: 0 },
      ),
      duplex: "half",
    };
    const pending = enqueue("198.18.53.1", delayed);
    try {
      await reading.promise;
      for (let index = 0; index < 20; index++) {
        void enqueue(`198.18.54.${String(index + 1)}`);
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      await waitFor(() => {
        expect(pendingRequests(app)).toBe(25);
      });
      let bodyRead = false;
      const overflow: RequestInit & { duplex: "half" } = {
        ...query,
        body: new ReadableStream(
          {
            pull(controller) {
              bodyRead = true;
              controller.enqueue(new TextEncoder().encode("{}"));
              controller.close();
            },
          },
          { highWaterMark: 0 },
        ),
        duplex: "half",
      };
      await reservedRefusal(
        await enqueue("198.18.53.2", overflow),
        "Anonymous admission is full.",
      );
      expect(bodyRead).toBe(false);
      resume.resolve(undefined);
      await reservedRefusal(await pending);
      expect(pendingRequests(app)).toBe(24);
    } finally {
      resume.resolve(undefined);
    }
  });
});

it("lets one quiet address hold only one priority waiter and leaves another quiet address room", async () => {
  let second: Promise<Response> | undefined;
  const replies: Response[] = [];
  await withReservedAdmission(async (_app, enqueue) => {
    for (let index = 0; index < 20; index++) {
      void enqueue(
        "198.18.55.1",
        { method: "GET" },
        `/api/v1/datasets/${fixture.sales}`,
      ).then((response) => replies.push(response));
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    // Its first waiter is its one priority waiter, so the rest share the 16
    // general slots and the reserved slots stay for other addresses.
    await waitFor(() => {
      expect(replies).toHaveLength(4);
    });
    for (const response of replies)
      await reservedRefusal(response, "Anonymous admission is full.");
    second = enqueue(
      "198.18.55.2",
      { method: "GET" },
      `/api/v1/datasets/${fixture.sales}`,
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
  });
  expect((await second)?.status).toBe(200);
  expect(replies.filter((response) => response.status === 200)).toHaveLength(
    16,
  );
});

// Each read holds its slot until the test finishes it, so the order of
// admission is decided by the admission object alone.
function slotQueue(limits: AnonymousLimits) {
  const entered: string[] = [];
  const runs: {
    controller: AbortController;
    finish: () => void;
    result: Promise<{ value: string } | { error: unknown }>;
  }[] = [];
  const flush = () =>
    new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  const enqueue = async (address: string, prior = 0) => {
    for (let index = 0; index <= prior; index++)
      limits.take(address, "requests");
    const gate = Promise.withResolvers<undefined>();
    const controller = new AbortController();
    const result = limits
      .run(address, false, controller.signal, async () => {
        entered.push(address);
        await gate.promise;
        return address;
      })
      .then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
    const run = {
      controller,
      finish: () => {
        gate.resolve(undefined);
      },
      result,
    };
    runs.push(run);
    await flush();
    return run;
  };
  const finish = async (run: (typeof runs)[number]) => {
    run.finish();
    await run.result;
    await flush();
  };
  const settle = async () => {
    for (const run of runs) {
      run.controller.abort();
      run.finish();
    }
    await Promise.all(runs.map((run) => run.result));
  };
  return { entered, enqueue, finish, settle };
}
function refusal(work: () => void) {
  try {
    work();
  } catch (error) {
    return error;
  }
  return undefined;
}

it("holds one address to three of the four data slots and admits another address at once", async () => {
  expect(ANONYMOUS_LIMITS.slotsPerAddress).toBe(3);
  expect(ANONYMOUS_LIMITS.concurrent).toBe(4);
  admissionClock = true;
  const limits = testLimits();
  admissions.push(limits);
  const { entered, enqueue, finish, settle } = slotQueue(limits);
  try {
    // An ordinary page's three reads from one address all start at once.
    const flood = [
      await enqueue("flood", 30),
      await enqueue("flood"),
      await enqueue("flood"),
    ];
    expect(entered).toEqual(["flood", "flood", "flood"]);
    // A fourth waits although a slot is free, and expires at the deadline.
    const fourth = await enqueue("flood");
    expect(entered).toHaveLength(3);
    expect(vi.getTimerCount()).toBe(1);
    const visitor = await enqueue("visitor");
    expect(entered).toEqual(["flood", "flood", "flood", "visitor"]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await fourth.result).toMatchObject({
      error: {
        status: 429,
        code: "demo_busy",
        rule: "Anonymous admission waits at most 2000 ms.",
      },
    });
    expect(entered).toHaveLength(4);
    // With every slot taken, a slot another address frees skips the flood's
    // earlier waiter, and the flood's own freed slot goes to its waiter.
    const fifth = await enqueue("flood");
    const next = await enqueue("next_visitor");
    expect(entered).toHaveLength(4);
    await finish(visitor);
    expect(entered.slice(4)).toEqual(["next_visitor"]);
    const [first] = flood;
    if (first === undefined) throw new Error("No flood read");
    await finish(first);
    expect(entered.slice(4)).toEqual(["next_visitor", "flood"]);
    for (const run of [...flood, fifth, next]) await finish(run);
    expect(await fifth.result).toEqual({ value: "flood" });
    expect(vi.getTimerCount()).toBe(0);
    // Every slot and every address's share came back.
    await assertAdmissionSlots(limits);
    const again = [
      await enqueue("flood"),
      await enqueue("flood"),
      await enqueue("flood"),
    ];
    expect(entered.slice(-3)).toEqual(["flood", "flood", "flood"]);
    for (const run of again) await finish(run);
  } finally {
    await settle();
  }
});

it("refuses an address at its slot share once its waiting room is full while another address still enters", async () => {
  admissionClock = true;
  const limits = testLimits();
  admissions.push(limits);
  const { entered, enqueue, finish, settle } = slotQueue(limits);
  try {
    const flood = [
      await enqueue("flood", 30),
      await enqueue("flood"),
      await enqueue("flood"),
    ];
    // A busy address shares the 16 general waiting slots.
    for (let index = 0; index < 16; index++) await enqueue("flood");
    expect(entered).toHaveLength(3);
    expect(
      refusal(() => {
        limits.checkCapacity("flood");
      }),
    ).toMatchObject({
      status: 429,
      code: "demo_busy",
      rule: "Anonymous admission is full.",
    });
    const overflow = await enqueue("flood");
    expect(await overflow.result).toMatchObject({
      error: {
        status: 429,
        code: "demo_busy",
        rule: "At most 20 requests wait.",
      },
    });
    // The free fourth slot still admits another address at once.
    limits.checkCapacity("visitor");
    await enqueue("visitor");
    expect(entered).toEqual(["flood", "flood", "flood", "visitor"]);
    // A quiet address keeps its reserved waiting slot and is served first.
    limits.take("quiet", "requests");
    limits.checkCapacity("quiet");
    await enqueue("quiet");
    expect(entered).toHaveLength(4);
    const [first, second] = flood;
    if (first === undefined || second === undefined)
      throw new Error("No flood read");
    await finish(first);
    expect(entered.slice(4)).toEqual(["quiet"]);
    await finish(second);
    expect(entered.slice(4)).toEqual(["quiet", "flood"]);
  } finally {
    await settle();
  }
  expect(vi.getTimerCount()).toBe(0);
});

it("returns an address's share when its handed-off read throws, is canceled or misses the admission deadline", async () => {
  admissionClock = true;
  const limits = testLimits();
  admissions.push(limits);
  const { entered, enqueue, finish, settle } = slotQueue(limits);
  const capped = async (
    work: () => Promise<string>,
    controller = new AbortController(),
  ) => {
    limits.take("flood", "requests");
    const result = limits.run("flood", false, controller.signal, work).then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    return { result };
  };
  try {
    const flood = [
      await enqueue("flood", 30),
      await enqueue("flood"),
      await enqueue("flood"),
    ];
    const [first, second, third] = flood;
    if (first === undefined || second === undefined || third === undefined)
      throw new Error("No flood read");
    // Work that throws after the flood's own slot is handed over.
    const thrown = await capped(() => Promise.reject(new Error("work failed")));
    await finish(first);
    expect(await thrown.result).toMatchObject({
      error: { message: "work failed" },
    });
    // Each path starts with the flood at its full share again.
    const refilled = [await enqueue("flood")];
    // A cancellation between handoff and the work continuation.
    const controller = new AbortController();
    const remove = controller.signal.removeEventListener.bind(
      controller.signal,
    );
    vi.spyOn(controller.signal, "removeEventListener").mockImplementation(
      (...args) => {
        remove(...args);
        queueMicrotask(() => {
          controller.abort();
        });
      },
    );
    const canceled = await capped(() => Promise.resolve("ran"), controller);
    await finish(second);
    expect(await canceled.result).toMatchObject({
      error: {
        status: 429,
        code: "demo_busy",
        rule: "The request ended while waiting.",
      },
    });
    refilled.push(await enqueue("flood"));
    // A handoff that lands after the two-second admission deadline.
    const now = vi.spyOn(performance, "now");
    const clock = now.getMockImplementation();
    if (clock === undefined) throw new Error("No admission clock");
    const late = await capped(() => Promise.resolve("ran"));
    now.mockImplementation(() => clock() + ANONYMOUS_LIMITS.waitMs);
    try {
      await finish(third);
    } finally {
      now.mockImplementation(clock);
    }
    expect(await late.result).toMatchObject({
      error: {
        status: 429,
        code: "demo_busy",
        rule: "The admission deadline expired.",
      },
    });
    expect(entered).toEqual(Array.from({ length: 5 }, () => "flood"));
    expect(vi.getTimerCount()).toBe(0);
    for (const run of refilled) await finish(run);
    // Every slot came back: the flood holds exactly three again, another
    // address takes the fourth, and the flood's next read waits.
    const again = [
      await enqueue("flood"),
      await enqueue("flood"),
      await enqueue("flood"),
      await enqueue("visitor"),
    ];
    expect(entered.slice(5)).toEqual(["flood", "flood", "flood", "visitor"]);
    const waiting = await enqueue("flood");
    expect(entered).toHaveLength(9);
    for (const run of [...again, waiting]) await finish(run);
    expect(entered).toHaveLength(10);
  } finally {
    await settle();
  }
  expect(vi.getTimerCount()).toBe(0);
});

it.each([500, 200])(
  "reports unexpected engine response %i as an internal error with a request id",
  async (status) => {
    const proxy = createServer((incoming, outgoing) => {
      const upstream = proxyRequest(
        new URL(incoming.url ?? "/", anfra.url),
        { method: incoming.method, headers: incoming.headers },
        (response) => {
          if (incoming.url?.startsWith("/api/core.query")) {
            response.resume();
            outgoing.writeHead(status, { "content-type": "application/json" });
            outgoing.end(
              status === 200
                ? "{"
                : JSON.stringify({ error: { code: "fixture_bug" } }),
            );
          } else {
            outgoing.writeHead(response.statusCode ?? 502, response.headers);
            response.pipe(outgoing);
          }
        },
      );
      upstream.on("error", (error) => outgoing.destroy(error));
      incoming.pipe(upstream);
    });
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    const address = proxy.address();
    if (address === null || typeof address === "string")
      throw new Error("No proxy listener");
    const logged: string[] = [];
    try {
      const app = start(
        ANONYMOUS_LIMITS,
        createSemanticEngine({
          weekStarts: "monday",
          anfraUrl: new URL(`http://127.0.0.1:${String(address.port)}`),
          timeoutMs: 30000,
        }),
        apiKeyRuntime(pool),
        { logger: createLogger("error", (line) => logged.push(line)) },
      );
      const response = await send(
        "/api/v1/query",
        {
          ...query,
          body: JSON.stringify({
            dataset: "ecommerce_sales",
            aql: "explore { measures { total_net_sales_excl_vat } }",
          }),
        },
        "198.18.56.1",
        app,
      );
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "internal" });
      expect(logged.map((line): unknown => JSON.parse(line))).toContainEqual(
        expect.objectContaining({
          level: "error",
          request_id: response.headers.get("x-request-id"),
        }),
      );
    } finally {
      proxy.closeAllConnections();
      await new Promise<void>((resolve) =>
        proxy.close(() => {
          resolve();
        }),
      );
    }
  },
);

it("counts plausible junk credentials before another lookup at the address request allowance", async () => {
  const app = start({ ...ANONYMOUS_LIMITS, requests: 2 });
  await app.authenticate.ready;
  const counted = vi.spyOn(pool, "query");
  const input = {
    headers: { authorization: `Bearer mb_sk_${"z".repeat(43)}` },
  };
  try {
    for (let index = 0; index < 2; index++)
      expect((await send("/api/v1/me", input, "198.18.57.1", app)).status).toBe(
        401,
      );
    const before = counted.mock.calls.length;
    await limited(await send("/api/v1/me", input, "198.18.57.1", app));
    expect(counted.mock.calls.length).toBe(before);
    expect((await send("/api/v1/me", input, "198.18.57.2", app)).status).toBe(
      401,
    );
  } finally {
    counted.mockRestore();
  }
});

it("keeps real service-account keys on their own allowance after successful verification", async () => {
  const key = generateApiKey();
  const name = "demo_allowance_probe";
  const previous = auth.access.serviceAccounts;
  auth.access.serviceAccounts = new Map([
    ...previous,
    [
      name,
      {
        name,
        owner: "test",
        roles: ["viewer"],
        attributes: {},
        credential_kinds: ["api_key"],
        max_key_age_days: 30,
      },
    ],
  ]);
  let keyId: string | undefined;
  try {
    await migrator.query(
      "insert into service_account(name,api_keys_allowed) values($1,true)",
      [name],
    );
    const { rows } = await migrator.query<{ id: string }>(
      "insert into service_account_api_key(account,slot,key_digest,created_by,expires_at) values($1,1,$2,'test',now()+interval '1 day') returning id",
      [name, digestOf(key)],
    );
    keyId = rows[0]?.id;
    const runtime = apiKeyRuntime(pool);
    runtime.keyLimiter = createRateLimiter(pool, {
      limit: 2,
      windowSeconds: 60,
    });
    const app = start(
      { ...ANONYMOUS_LIMITS, requests: 1 },
      anfra.engine,
      runtime,
    );
    const input = { headers: { authorization: `Bearer ${key}` } };
    expect(
      (
        await send(
          `/api/v1/datasets/${fixture.sales}`,
          input,
          "198.18.58.1",
          app,
        )
      ).status,
    ).toBe(200);
    const gate = await migrator.connect();
    try {
      await gate.query("begin");
      await gate.query(
        "select pg_advisory_xact_lock(hashtext('metrics_book.query_result_caps'))",
      );
      const writer = await createQueryResultStore(data).create(
        {
          id: name,
          kind: "service_account",
          via: "mcp",
          client_id: null,
          roles: ["viewer"],
          attributes: {},
        },
        {
          dataset: "ecommerce_sales",
          columns: [],
          aqlHash: "a",
          firstPageSize: 1,
          allowHandoff: true,
        },
      );
      const result = await writer.finish("sql", { pool: data, pageSize: 1 });
      expect(result.pending).toBe(true);
      const observed = vi.spyOn(data, "query");
      const downloading = send(
        `/api/v1/query-results/${result.id}.csv`,
        input,
        "198.18.58.1",
        app,
      );
      await expect
        .poll(() =>
          observed.mock.calls.some(
            ([query]) =>
              typeof query === "string" && query.includes("as within_deadline"),
          ),
        )
        .toBe(true);
      await gate.query("rollback");
      const response = await downloading;
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("\r\n");
    } finally {
      await gate.query("rollback");
      gate.release();
    }
    const refused = await send(
      `/api/v1/datasets/${fixture.sales}`,
      input,
      "198.18.58.1",
      app,
    );
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({ error: "rate_limited" });
    const repeated = await send(
      `/api/v1/datasets/${fixture.sales}`,
      input,
      "198.18.58.1",
      app,
    );
    expect(repeated.status).toBe(429);
    expect(await repeated.json()).toMatchObject({ error: "rate_limited" });
  } finally {
    auth.access.serviceAccounts = previous;
    await migrator.query("delete from query_rate where principal_id=$1", [
      `api_key:${String(keyId)}`,
    ]);
    await migrator.query(
      "delete from audit_event where principal_kind='service_account' and principal_id=$1",
      [name],
    );
    await migrator.query(
      "delete from service_account_api_key where account=$1",
      [name],
    );
    await migrator.query("delete from service_account where name=$1", [name]);
  }
});

it("refuses an oversized CSV header even when the result has no rows", async () => {
  const store = createQueryResultStore(data);
  const owner = {
    kind: "anonymous" as const,
    id: "anonymous",
    roles: ["viewer"],
    attributes: {},
    via: "api" as const,
    client_id: null,
  };
  const writer = await store.create(owner, {
    dataset: "ecommerce_sales",
    aqlHash: "empty-header",
    columns: [{ name: "x".repeat(ANONYMOUS_LIMITS.csvBytes), type: "string" }],
  });
  const result = await writer.finish("test");
  expect(result.totalRows).toBe(0);
  await expect(store.csv(result.id, owner)).rejects.toMatchObject({
    code: "demo_result_too_large",
    field: "csv_bytes",
  });
});

it("bounds 121 unknown keys to 120 credential reads and refuses genuine keys after 120 failures until reset", async () => {
  const key = generateApiKey();
  const name = "demo_attempt_probe";
  const previous = auth.access.serviceAccounts;
  auth.access.serviceAccounts = new Map([
    ...previous,
    [
      name,
      {
        name,
        owner: "test",
        roles: ["viewer"],
        attributes: {},
        credential_kinds: ["api_key"],
        max_key_age_days: 30,
      },
    ],
  ]);
  let keyId: string | undefined;
  try {
    await migrator.query(
      "insert into service_account(name,api_keys_allowed) values($1,true)",
      [name],
    );
    const { rows } = await migrator.query<{ id: string }>(
      "insert into service_account_api_key(account,slot,key_digest,created_by,expires_at) values($1,1,$2,'test',now()+interval '1 day') returning id",
      [name, digestOf(key)],
    );
    keyId = rows[0]?.id;
    const app = start();
    await app.authenticate.ready;
    const path = `/api/v1/datasets/${fixture.sales}`;
    const address = "198.18.59.1";
    const input = { headers: { authorization: `Bearer ${key}` } };
    expect((await send(path, input, address, app)).status).toBe(200);
    const counted = vi.spyOn(pool, "query");
    try {
      for (let index = 0; index < 119; index++) {
        const unknown = `mb_sk_${index.toString(36).padStart(43, "z")}`;
        expect(
          (
            await send(
              path,
              { headers: { authorization: `Bearer ${unknown}` } },
              address,
              app,
            )
          ).status,
        ).toBe(401);
      }
      expect(counted.mock.calls).toHaveLength(119);
      expect((await send(path, input, address, app)).status).toBe(200);
      const verifiedCalls = counted.mock.calls.length;
      expect(
        (
          await send(
            path,
            {
              headers: {
                authorization: `Bearer mb_sk_${(119).toString(36).padStart(43, "z")}`,
              },
            },
            address,
            app,
          )
        ).status,
      ).toBe(401);
      expect(counted.mock.calls).toHaveLength(verifiedCalls + 1);
      await limited(
        await send(
          path,
          { headers: { authorization: `Bearer mb_sk_${"z".repeat(43)}` } },
          address,
          app,
        ),
      );
      await limited(await send(path, input, address, app));
      expect(counted.mock.calls).toHaveLength(verifiedCalls + 1);
      expect((await send(path, input, "198.18.59.2", app)).status).toBe(200);
      vi.setSystemTime(Date.now() + ANONYMOUS_LIMITS.windowMs - 1);
      await limited(await send(path, input, address, app));
      vi.setSystemTime(Date.now() + 1);
      expect((await send(path, input, address, app)).status).toBe(200);
    } finally {
      counted.mockRestore();
    }
  } finally {
    auth.access.serviceAccounts = previous;
    await migrator.query("delete from query_rate where principal_id=$1", [
      `api_key:${String(keyId)}`,
    ]);
    await migrator.query(
      "delete from audit_event where principal_kind='service_account' and principal_id=$1",
      [name],
    );
    await migrator.query(
      "delete from service_account_api_key where account=$1",
      [name],
    );
    await migrator.query("delete from service_account where name=$1", [name]);
  }
});

it("refunds repeated real sessions independently of an exhausted browsing allowance", async () => {
  const app = start({ ...ANONYMOUS_LIMITS, requests: 1 });
  const { cookie } = await signIn();
  const address = "198.18.60.1";
  expect((await send("/", {}, address, app)).status).toBe(200);
  await limited(await send("/", {}, address, app));
  for (let index = 0; index < 3; index++)
    expect(
      (await send("/api/v1/me", { headers: { cookie } }, address, app)).status,
    ).toBe(200);
  expect(
    (
      await send(
        "/api/v1/me",
        { headers: { authorization: "Bearer junk" } },
        address,
        app,
      )
    ).status,
  ).toBe(401);
  await limited(
    await send(
      "/api/v1/me",
      { headers: { authorization: "Bearer junk" } },
      address,
      app,
    ),
  );
});

it("groups credential attempts by trusted IPv6 /64 and ignores an untrusted forwarded address", async () => {
  const app = start({ ...ANONYMOUS_LIMITS, requests: 2 });
  const headers = { authorization: `Bearer mb_sk_${"q".repeat(43)}` };
  for (const address of ["2001:db8:1200:3400::1", "2001:db8:1200:3400::2"])
    expect((await send("/api/v1/me", { headers }, address, app)).status).toBe(
      401,
    );
  await limited(
    await send("/api/v1/me", { headers }, "2001:db8:1200:3400::3", app),
  );
  expect(
    (await send("/api/v1/me", { headers }, "2001:db8:1200:3401::1", app))
      .status,
  ).toBe(401);
  const incoming = { incoming: { socket: { remoteAddress: "203.0.113.120" } } };
  for (let index = 0; index < 2; index++)
    expect(
      (
        await app.request(
          "/api/v1/me",
          {
            headers: {
              ...headers,
              "x-forwarded-for": `192.0.2.${String(index + 1)}`,
            },
          },
          incoming,
        )
      ).status,
    ).toBe(401);
  await limited(
    await app.request(
      "/api/v1/me",
      { headers: { ...headers, "x-forwarded-for": "192.0.2.3" } },
      incoming,
    ),
  );
});

it("fails closed before credential reads if open-instance admission is missing", async () => {
  const app = start();
  await app.authenticate.ready;
  const original = auth.anonymousLimits;
  const counted = vi.spyOn(pool, "query");
  try {
    auth.anonymousLimits = null;
    const response = await send(
      "/api/v1/me",
      {
        headers: { authorization: `Bearer mb_sk_${"m".repeat(43)}` },
      },
      "198.18.61.1",
      app,
    );
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "internal" });
    expect(counted).not.toHaveBeenCalled();
  } finally {
    auth.anonymousLimits = original;
    counted.mockRestore();
  }
});
