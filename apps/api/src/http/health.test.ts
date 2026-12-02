import { UNCONFIGURED_MONITORING } from "../ops/monitoring-client.js";
import pg from "pg";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { z } from "zod";
import { getRequestListener } from "@hono/node-server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { accessWith } from "../../test/access.js";
import {
  startAnfraFixture,
  type AnfraFixture,
} from "../../test/anfra-fixture.js";
import { roleUrl, cerbosUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import { createApp } from "../app.js";
import { createAuth } from "../auth/auth.js";
import { createAuthorizer } from "../access/authorize.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createRateLimiter } from "../services/rate-limit.js";
import { createOpsRuntime } from "../services/ops-runtime.js";

// Both cases read one anfra. The engine failure case stops it, so it runs last.
let anfra: AnfraFixture;
beforeAll(async () => {
  anfra = await startAnfraFixture("rest");
}, 120_000);
afterAll(() => {
  anfra.close();
});

it("R6 open health requests read the database snapshot rather than a pool", async () => {
  const pool = new pg.Pool({ connectionString: roleUrl("api_rw") });
  const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
  const root = await mkdtemp(
    fileURLToPath(
      new URL("../../../../.metrics_book/state/health-demo-", import.meta.url),
    ),
  );
  let clockOffset = 0;
  const runtime = createOpsRuntime({
    weekStarts: "monday",
    externalCheckUrl: null,
    databaseUrl: roleUrl("api_rw"),
    anfraUrl: anfra.origin,
    projectRoot: root,
    gitSha: "a".repeat(40),
    monitoring: UNCONFIGURED_MONITORING,
    logger,
    authorizer: createAuthorizer(cerbosUrl()),
    audit: createAuditLog(auditPool, pool),
    limiter: createRateLimiter(pool),
    catalog: { names: () => [], attributes: () => Promise.resolve(null) },
    healthIntervalMs: 3_600_000,
    now: () => Date.now() + clockOffset,
  });
  const auth = createAuth({
    authorizer: createAuthorizer(cerbosUrl()),
    audit: createAuditLog(auditPool, pool),
    pool,
    deadlinePool: pool,
    rateLimitPool: pool,
    baseUrl: new URL("http://localhost:3000"),
    secret: "a-test-secret-of-at-least-32-characters",
    devSignIn: false,
    trustedProxies: [],
    logger,
    access: accessWith(),
    providers: {},
    anonymous: { version: 1, roles: ["viewer"] },
    readAnonymousDisk: () => Promise.resolve({ bavail: 500, blocks: 1000 }),
  });
  const app = createApp({
    pool,
    auth,
    logger,
    gitSha: "a".repeat(40),
    ...runtime.appDeps,
  });
  await app.authenticate.ready;
  await runtime.healthReady;
  const counted = vi.spyOn(pool, "query");
  try {
    for (let index = 0; index < 40; index++)
      expect((await app.request("/health")).status).toBe(200);
    expect(counted.mock.calls.length).toBe(0);
    const occupied = await Promise.all([
      runtime.readPool.connect(),
      runtime.readPool.connect(),
    ]);
    try {
      await runtime.refreshHealth();
      expect(await (await app.request("/health")).json()).toMatchObject({
        database: { ok: false },
      });
    } finally {
      for (const connection of occupied) connection.release();
    }
    await runtime.refreshHealth();
    expect((await app.request("/health")).status).toBe(200);
    clockOffset = 15_001;
    const stale = await app.request("/health");
    expect(stale.status).toBe(503);
    expect(await stale.json()).toMatchObject({ database: { ok: false } });
  } finally {
    counted.mockRestore();
    app.authenticate.close();
    auth.anonymousLimits?.close();
    await runtime.close();
    await Promise.all([
      pool.end(),
      auditPool.end(),
      rm(root, { recursive: true, force: true }),
    ]);
  }
});

it("public health projects engine failure without engine version", async () => {
  const pool = new pg.Pool({ connectionString: roleUrl("api_rw") });
  const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
  const unavailableUrl = new URL(roleUrl("api_rw"));
  unavailableUrl.port = "1";
  const unavailablePool = new pg.Pool({
    connectionString: unavailableUrl.href,
    connectionTimeoutMillis: 1000,
  });
  const root = await mkdtemp(
    fileURLToPath(
      new URL("../../../../.metrics_book/state/health-", import.meta.url),
    ),
  );
  let clockOffset = 0;
  const requests: string[] = [];
  const observed = channel("undici:request:create");
  const count = (message: unknown) => {
    const parsed = z
      .object({ request: z.object({ origin: z.string(), path: z.string() }) })
      .safeParse(message);
    if (parsed.success && parsed.data.request.origin === anfra.origin.origin)
      requests.push(parsed.data.request.path);
  };
  observed.subscribe(count);
  const runtime = createOpsRuntime({
    weekStarts: "monday",
    externalCheckUrl: null,
    databaseUrl: roleUrl("api_rw"),
    anfraUrl: anfra.origin,
    projectRoot: root,
    gitSha: "a".repeat(40),
    monitoring: UNCONFIGURED_MONITORING,
    logger,
    authorizer: createAuthorizer(cerbosUrl()),
    audit: createAuditLog(auditPool, pool),
    limiter: createRateLimiter(pool),
    catalog: { names: () => [], attributes: () => Promise.resolve(null) },
    healthIntervalMs: 3_600_000,
    now: () => Date.now() + clockOffset,
  });
  const listeners: ReturnType<typeof createServer>[] = [];
  try {
    const auth = createAuth({
      authorizer: createAuthorizer(cerbosUrl()),
      audit: createAuditLog(auditPool, pool),
      pool,
      deadlinePool: pool,
      rateLimitPool: pool,
      baseUrl: new URL("http://localhost:3000"),
      secret: "a-test-secret-of-at-least-32-characters",
      devSignIn: false,
      trustedProxies: [],
      logger,
      access: accessWith(),
      providers: {},
    });
    const deps = { pool, auth, logger, gitSha: "a".repeat(40) };
    const app = createApp({
      ...deps,
      engineHealth: runtime.appDeps.engineHealth,
    });
    expect(await runtime.appDeps.engineHealth()).toEqual({ ok: false });
    await runtime.healthReady;
    expect(requests).toEqual(["/api/core.status"]);
    const healthy = await app.request("/health");
    const version: unknown = expect.any(String);
    expect(healthy.status).toBe(200);
    expect(await healthy.json()).toEqual({
      ok: true,
      version,
      git_sha: deps.gitSha,
      database: { ok: true },
      anfra: { ok: true },
    });
    for (let index = 0; index < 200; index += 1) await app.request("/health");
    expect(requests).toEqual(["/api/core.status"]);
    clockOffset = 15_001;
    expect((await app.request("/health")).status).toBe(503);
    anfra.close();
    await runtime.refreshHealth();
    for (const unavailable of [app, createApp(deps)]) {
      const response = await unavailable.request("/health");
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        ok: false,
        version,
        git_sha: deps.gitSha,
        database: { ok: true },
        anfra: { ok: false },
      });
    }
    const compose = z
      .object({
        services: z.object({
          api: z.object({
            healthcheck: z.object({ test: z.array(z.string()) }),
          }),
        }),
      })
      .parse(
        parse(
          await readFile(
            new URL("../../../../stack/compose.yml", import.meta.url),
            "utf8",
          ),
        ),
      );
    const script = compose.services.api.healthcheck.test.at(-1);
    if (!script) throw new Error("API healthcheck is missing");
    const check = async (checked: ReturnType<typeof createApp>) => {
      const serve = getRequestListener(checked.fetch);
      const listener = createServer((request, response) => {
        void serve(request, response);
      });
      listeners.push(listener);
      await new Promise<void>((resolve) =>
        listener.listen(0, "127.0.0.1", resolve),
      );
      const address = listener.address();
      if (!address || typeof address === "string")
        throw new Error("No health port");
      const code = script.replace(
        "http://127.0.0.1:3000/health",
        `http://127.0.0.1:${String(address.port)}/health`,
      );
      return new Promise<number | null>((resolve, reject) => {
        const child = spawn(process.execPath, ["-e", code], {
          env: {},
          stdio: "ignore",
        });
        child.once("error", reject);
        child.once("close", resolve);
      });
    };
    expect(await check(app)).toBe(0);
    expect(
      await check(
        createApp({
          ...deps,
          pool: unavailablePool,
          engineHealth: runtime.appDeps.engineHealth,
        }),
      ),
    ).toBe(1);
  } finally {
    observed.unsubscribe(count);
    for (const listener of listeners) {
      listener.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        listener.close((error) => {
          if (error) reject(error);
          else resolve();
        }),
      );
    }
    await runtime.close();
    anfra.close();
    await Promise.all([
      pool.end(),
      auditPool.end(),
      unavailablePool.end(),
      rm(root, { recursive: true, force: true }),
    ]);
  }
}, 120_000);
