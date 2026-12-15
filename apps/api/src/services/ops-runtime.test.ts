import { UNCONFIGURED_MONITORING } from "../ops/monitoring-client.js";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished, vi } from "vitest";
import { roleUrl, cerbosUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import { createAuthorizer } from "../access/authorize.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createQueryResultStore } from "./query-results-store.js";
import { createRateLimiter } from "./rate-limit.js";
import { DEFAULT_UI } from "./ui.js";
import { deadlinedPool } from "./deadlined-pool.js";
import { createOpsRuntime } from "./ops-runtime.js";

// The checkout's state folder: one under apps/api would enter the api image's
// build context and make every core build during this test miss its cache.
const STATE = fileURLToPath(
  new URL("../../../../.metrics_book/state/", import.meta.url),
);

it("main constructs credentials and queries only through the shared runtime", async () => {
  const main = await readFile(new URL("../main.ts", import.meta.url), "utf8");
  expect(main).toMatch(/\bcreateOpsRuntime\s*\(/);
  expect(main).not.toMatch(/\bapiKeyRuntime\s*\(/);
  expect(main).not.toMatch(/\bcreateQueryService\s*\(/);
  expect(main).not.toMatch(/\bapiKeys\b/);
  expect(main).not.toContain("auth/api-keys");
});

it("the shared runtime bounds a non-overlapping health poll to five seconds and stops it", async () => {
  const server = createServer();
  let requests = 0;
  server.on("request", () => {
    requests += 1;
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No test port");
  await mkdir(STATE, { recursive: true });
  const root = await mkdtemp(join(STATE, "health-"));
  const auditPool = deadlinedPool(roleUrl("audit_writer"));
  const limiterPool = deadlinedPool(roleUrl("api_rw"));
  // The probe still asks for five seconds; the silent server holds it for
  // 300 ms, long enough for several 50 ms ticks to find it running.
  const real = AbortSignal.timeout.bind(AbortSignal);
  const timeout = vi
    .spyOn(AbortSignal, "timeout")
    .mockImplementation((ms) => real(ms === 5000 ? 300 : ms));
  onTestFinished(() => {
    timeout.mockRestore();
  });
  const runtime = createOpsRuntime({
    weekStarts: "monday",
    externalCheckUrl: null,
    databaseUrl: roleUrl("api_rw"),
    anfraUrl: new URL(`http://127.0.0.1:${String(address.port)}`),
    projectRoot: root,
    gitSha: "a".repeat(40),
    monitoring: UNCONFIGURED_MONITORING,
    logger,
    authorizer: createAuthorizer(cerbosUrl()),
    audit: createAuditLog(auditPool, limiterPool),
    limiter: createRateLimiter(limiterPool),
    catalog: { names: () => [], attributes: () => Promise.resolve(null) },
    healthIntervalMs: 50,
  });
  try {
    expect(await runtime.appDeps.engineHealth()).toEqual({ ok: false });
    await runtime.healthReady;
    expect(timeout).toHaveBeenCalledWith(5000);
    expect(requests).toBe(1);
    await runtime.close();
    const before = requests;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(requests).toBe(before);
  } finally {
    server.closeAllConnections();
    await runtime.close();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      }),
    );
    await Promise.all([
      auditPool.end(),
      limiterPool.end(),
      rm(root, { recursive: true, force: true }),
    ]);
  }
});

it("closing a CLI stack removes only its own query evidence", async () => {
  const { startCliStack, credentialState } =
    await import("../../test/cli/cli-stack.js");
  const { z } = await import("zod");
  const { randomUUID } = await import("node:crypto");
  const stack = await startCliStack({ queries: true });
  const api = deadlinedPool(roleUrl("api_rw"));
  const cleanup = deadlinedPool(roleUrl("jobs_rw"));
  const unrelated = randomUUID();
  let requestId: string | null = null;
  try {
    await api.query(
      "insert into query_execution(request_id,sql,git_sha) values($1,'select 1',$2)",
      [unrelated, "a".repeat(40)],
    );
    const identity = await stack.deviceIdentity("viewer");
    const credentials = z
      .object({
        logins: z.record(z.string(), z.object({ access_token: z.string() })),
      })
      .parse(await credentialState(identity));
    const login = credentials.logins[stack.baseUrl];
    if (!login) throw new Error("Fixture login is missing");
    const response = await fetch(`${stack.baseUrl}/api/v1/query`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${login.access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        dataset: stack.querySales,
        aql: "explore { measures { total_net_sales_excl_vat } }",
        limit: 1,
      }),
    });
    expect(response.status).toBe(200);
    await response.arrayBuffer();
    requestId = z
      .object({ request_id: z.string() })
      .parse(
        (await stack.auditRows()).find(
          (row) => row.action === "query" && row.status === "ok",
        ),
      ).request_id;
    expect(
      (
        await api.query(
          "select count(*)::int as count from query_execution where request_id=$1",
          [requestId],
        )
      ).rows,
    ).toEqual([{ count: 1 }]);
    await stack.close();
    expect(
      (
        await api.query(
          "select count(*)::int as count from query_execution where request_id=$1",
          [requestId],
        )
      ).rows,
    ).toEqual([{ count: 0 }]);
    expect(
      (
        await api.query(
          "select count(*)::int as count from query_execution where request_id=$1",
          [unrelated],
        )
      ).rows,
    ).toEqual([{ count: 1 }]);
  } finally {
    await stack.close();
    await cleanup.query(
      "delete from query_execution where request_id=any($1::uuid[])",
      [[unrelated, ...(requestId ? [requestId] : [])]],
    );
    await Promise.all([api.end(), cleanup.end()]);
  }
});

it.each(["timeout", "transport", "wrapped_timeout"])(
  "keeps a fresh healthy answer after a %s failure, expires and recovers",
  async (failure) => {
    await mkdir(STATE, { recursive: true });
    const root = await mkdtemp(join(STATE, "health-cache-"));
    const auditPool = deadlinedPool(roleUrl("audit_writer"));
    const limiterPool = deadlinedPool(roleUrl("api_rw"));
    let clock = 0;
    let finishProbe: (() => void) | undefined;
    let releaseDatabase: (() => void) | undefined;
    let answer: () => Promise<{ ok: boolean }> = () =>
      Promise.resolve({ ok: true });
    const runtime = createOpsRuntime({
      weekStarts: "monday",
      externalCheckUrl: null,
      databaseUrl: roleUrl("api_rw"),
      anfraUrl: new URL("http://127.0.0.1:9"),
      projectRoot: root,
      gitSha: "a".repeat(40),
      monitoring: UNCONFIGURED_MONITORING,
      logger,
      authorizer: createAuthorizer(cerbosUrl()),
      audit: createAuditLog(auditPool, limiterPool),
      limiter: createRateLimiter(limiterPool),
      catalog: { names: () => [], attributes: () => Promise.resolve(null) },
      healthIntervalMs: 3_600_000,
      now: () => clock,
      healthProbe: () => answer(),
    });
    try {
      await runtime.healthReady;
      expect(await runtime.appDeps.engineHealth()).toEqual({ ok: true });
      for (const state of ["degraded", "error"]) {
        let calls = 0;
        answer = () => {
          calls += 1;
          if (calls > 1) return Promise.resolve({ ok: true });
          return state === "error"
            ? Promise.reject(new Error("Invalid status answer"))
            : Promise.resolve({ ok: false });
        };
        clock = 1;
        await runtime.refreshHealth();
        expect(calls).toBe(2);
        expect(await runtime.appDeps.engineHealth()).toEqual({ ok: true });
        answer = () => Promise.resolve({ ok: false });
        await runtime.refreshHealth();
        expect(await runtime.appDeps.engineHealth()).toEqual({ ok: false });
        answer = () => Promise.resolve({ ok: true });
        clock = 0;
        await runtime.refreshHealth();
      }
      let confirmations = 0;
      answer = () =>
        ++confirmations === 1
          ? Promise.resolve({ ok: false })
          : Promise.reject(
              failure === "transport"
                ? new TypeError("Transport failed")
                : new DOMException("Timed out", "TimeoutError"),
            );
      await runtime.refreshHealth();
      expect(await runtime.appDeps.engineHealth()).toEqual({ ok: false });
      answer = () => Promise.resolve({ ok: true });
      await runtime.refreshHealth();
      answer = () =>
        Promise.reject(
          failure === "timeout"
            ? new DOMException("Timed out", "TimeoutError")
            : failure === "wrapped_timeout"
              ? new Error("Probe timed out", {
                  cause: new DOMException("Timed out", "TimeoutError"),
                })
              : new TypeError("Transport failed"),
        );
      clock = 15_000;
      await runtime.refreshHealth();
      expect(await runtime.appDeps.engineHealth()).toEqual({ ok: true });
      clock = 15_001;
      expect(await runtime.appDeps.engineHealth()).toEqual({ ok: false });
      answer = () => Promise.resolve({ ok: true });
      await runtime.refreshHealth();
      expect(await runtime.appDeps.engineHealth()).toEqual({ ok: true });
      answer = () => Promise.resolve({ ok: false });
      await runtime.refreshHealth();
      expect(await runtime.appDeps.engineHealth()).toEqual({ ok: false });
      answer = () => Promise.reject(new TypeError("Transport failed"));
      await runtime.refreshHealth();
      expect(await runtime.appDeps.engineHealth()).toEqual({ ok: false });
      answer = () => Promise.resolve({ ok: true });
      await runtime.refreshHealth();
      expect(await runtime.appDeps.engineHealth()).toEqual({ ok: true });
      answer = () => Promise.reject(new Error("Invalid status answer"));
      await runtime.refreshHealth();
      expect(await runtime.appDeps.engineHealth()).toEqual({ ok: false });
      answer = () => Promise.resolve({ ok: true });
      await runtime.refreshHealth();
      const occupied = await Promise.all([
        runtime.readPool.connect(),
        runtime.readPool.connect(),
      ]);
      const secondProbe = Promise.withResolvers<undefined>();
      let probes = 0;
      answer = () => {
        if (++probes === 2) secondProbe.resolve(undefined);
        return Promise.resolve({ ok: false });
      };
      const waitingDatabase = runtime.refreshHealth();
      try {
        await secondProbe.promise;
        await Promise.resolve();
        expect(await runtime.appDeps.engineHealth()).toEqual({ ok: false });
      } finally {
        for (const connection of occupied) connection.release();
        await waitingDatabase;
      }
      const held = await Promise.all([
        runtime.readPool.connect(),
        runtime.readPool.connect(),
      ]);
      answer = () => Promise.resolve({ ok: true });
      const delayedDatabase = runtime.refreshHealth();
      await Promise.resolve();
      clock += 15_001;
      for (const connection of held) connection.release();
      await delayedDatabase;
      expect(await runtime.appDeps.engineHealth()).toEqual({ ok: false });
      await runtime.refreshHealth();
      expect(await runtime.appDeps.engineHealth()).toEqual({ ok: true });
      const databaseHold = await runtime.readPool.connect();
      releaseDatabase = () => {
        databaseHold.release();
      };
      const pending = Promise.withResolvers<{ ok: boolean }>();
      finishProbe = () => {
        pending.resolve({ ok: false });
      };
      let calls = 0;
      answer = () => {
        calls += 1;
        return pending.promise;
      };
      const refresh = runtime.refreshHealth();
      expect(runtime.refreshHealth()).toBe(refresh);
      expect(await runtime.appDeps.engineHealth()).toEqual({ ok: true });
      expect(calls).toBe(1);
      await runtime.readPool.query("select 1");
      expect(await runtime.appDeps.databaseHealth()).toEqual({ ok: true });
      clock += 15_001;
      expect(await runtime.appDeps.databaseHealth()).toEqual({ ok: false });
      expect(await runtime.appDeps.engineHealth()).toEqual({ ok: false });
      pending.resolve({ ok: true });
      await refresh;
      expect(await runtime.appDeps.engineHealth()).toEqual({ ok: true });
      expect(await runtime.appDeps.databaseHealth()).toEqual({ ok: false });
    } finally {
      releaseDatabase?.();
      finishProbe?.();
      await runtime.close();
      await Promise.all([
        auditPool.end(),
        limiterPool.end(),
        rm(root, { recursive: true, force: true }),
      ]);
    }
  },
);

it("loads anfra's datasets again in the background when anfra restarts or comes up after the api, never on an unhealthy answer", async () => {
  const shown: string[] = [];
  let showHangs = false;
  const compiled: string[] = [];
  const anfra = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString()));
    request.on("end", () => {
      if (request.url?.includes("compile")) compiled.push(body);
      if (request.url?.includes("show")) {
        shown.push(body);
        if (showHangs) return;
      }
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ sql: "select 1" }));
    });
  });
  await new Promise<void>((resolve) => anfra.listen(0, "127.0.0.1", resolve));
  const address = anfra.address();
  if (!address || typeof address === "string") throw new Error("No test port");
  await mkdir(STATE, { recursive: true });
  const root = await mkdtemp(join(STATE, "restart-"));
  const auditPool = deadlinedPool(roleUrl("audit_writer"));
  const limiterPool = deadlinedPool(roleUrl("api_rw"));
  // anfra is not listening yet when the api starts: the call is refused.
  let answer: { ok: boolean; instance?: string } | Error = new TypeError(
    "fetch failed",
  );
  const runtime = createOpsRuntime({
    weekStarts: "monday",
    externalCheckUrl: null,
    databaseUrl: roleUrl("api_rw"),
    anfraUrl: new URL(`http://127.0.0.1:${String(address.port)}`),
    projectRoot: root,
    gitSha: "a".repeat(40),
    monitoring: UNCONFIGURED_MONITORING,
    logger,
    authorizer: createAuthorizer(cerbosUrl()),
    audit: createAuditLog(auditPool, limiterPool),
    limiter: createRateLimiter(limiterPool),
    catalog: {
      names: () => ["restart_probe_dataset"],
      attributes: () => Promise.resolve(null),
    },
    healthIntervalMs: 3_600_000,
    healthProbe: () =>
      answer instanceof Error
        ? Promise.reject(answer)
        : Promise.resolve(answer),
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 200));
  try {
    await runtime.healthReady;
    answer = { ok: true, instance: "a" };
    await runtime.refreshHealth();
    await vi.waitFor(() => {
      expect(compiled).toHaveLength(1);
    });
    expect(compiled[0]).toContain("restart_probe_dataset");
    await runtime.refreshHealth();
    // What anfra shows of a dataset is asked again of a new process only.
    const queries = runtime.queryService(
      createQueryResultStore(limiterPool),
      new URL("http://localhost"),
      undefined,
      DEFAULT_UI,
    );
    await queries.warmDefinitions?.(["restart_probe_dataset"]);
    expect(shown).toHaveLength(1);
    answer = { ok: false, instance: "b" };
    await runtime.refreshHealth();
    await settle();
    expect(compiled).toHaveLength(1);
    answer = { ok: true, instance: "b" };
    await runtime.refreshHealth();
    await vi.waitFor(() => {
      expect(compiled).toHaveLength(2);
      expect(shown).toHaveLength(2);
    });
    await runtime.refreshHealth();
    await settle();
    expect(compiled).toHaveLength(2);
    expect(shown).toHaveLength(2);
    // Closing ends a read ahead that anfra does not answer.
    showHangs = true;
    queries.forgetDefinitions?.();
    const ahead = queries.warmDefinitions?.(["restart_probe_dataset"]);
    await vi.waitFor(() => {
      expect(shown).toHaveLength(3);
    });
    await runtime.close();
    expect(
      await Promise.race([
        ahead,
        settle()
          .then(settle)
          .then(() => "still reading"),
      ]),
    ).toBe(0);
  } finally {
    anfra.closeAllConnections();
    await runtime.close();
    await new Promise<void>((resolve) =>
      anfra.close(() => {
        resolve();
      }),
    );
    await Promise.all([
      auditPool.end(),
      limiterPool.end(),
      rm(root, { recursive: true, force: true }),
    ]);
  }
});

it("counts the anfra processes that should run and do not answer, one Docker no longer names included", async () => {
  await mkdir(STATE, { recursive: true });
  const root = await mkdtemp(join(STATE, "processes-"));
  const auditPool = deadlinedPool(roleUrl("audit_writer"));
  const limiterPool = deadlinedPool(roleUrl("api_rw"));
  const up = (address: string) => ({ address, ok: true, instance: address });
  let end: (state: { ok: boolean }) => void = () => undefined;
  const unanswered = new Promise<{ ok: boolean }>((resolve) => {
    end = resolve;
  });
  let answer: () => ReturnType<
    NonNullable<Parameters<typeof createOpsRuntime>[0]["healthProbe"]>
  > = () => unanswered;
  const start = () =>
    createOpsRuntime({
      weekStarts: "monday",
      externalCheckUrl: null,
      databaseUrl: roleUrl("api_rw"),
      anfraUrl: new URL("http://127.0.0.1:1"),
      projectRoot: root,
      gitSha: "a".repeat(40),
      monitoring: UNCONFIGURED_MONITORING,
      logger,
      authorizer: createAuthorizer(cerbosUrl()),
      audit: createAuditLog(auditPool, limiterPool),
      limiter: createRateLimiter(limiterPool),
      catalog: { names: () => [], attributes: () => Promise.resolve(null) },
      anfraProcesses: 3,
      healthIntervalMs: 3_600_000,
      healthProbe: () => answer(),
    });
  const unknown = start();
  expect(unknown.anfraDown()).toBeUndefined();
  answer = () =>
    Promise.resolve({ ok: true, processes: [up("a"), up("b"), up("c")] });
  const runtime = start();
  try {
    await runtime.healthReady;
    expect(runtime.anfraDown()).toBe(0);
    // Docker names it and it does not answer; /health stays up.
    answer = () =>
      Promise.resolve({
        ok: true,
        processes: [up("a"), up("b"), { address: "c", ok: false }],
      });
    await runtime.refreshHealth();
    expect(runtime.anfraDown()).toBe(1);
    expect(await runtime.appDeps.engineHealth()).toEqual({ ok: true });
    // Docker's DNS no longer names two of them: the probe asks one address.
    answer = () => Promise.resolve({ ok: true, instance: "a" });
    await runtime.refreshHealth();
    expect(runtime.anfraDown()).toBe(2);
    // None answers, each way that happens, straight from all up: the last
    // count must not stand as a healthy zero.
    for (const failure of [
      new TypeError("fetch failed"),
      new DOMException("timed out", "TimeoutError"),
      new Error("anfra", { cause: new DOMException("", "TimeoutError") }),
      new Error("Invalid status answer"),
    ]) {
      answer = () =>
        Promise.resolve({ ok: true, processes: [up("a"), up("b"), up("c")] });
      await runtime.refreshHealth();
      expect(runtime.anfraDown()).toBe(0);
      answer = () => Promise.reject(failure);
      await runtime.refreshHealth();
      expect(runtime.anfraDown(), failure.message).toBe(3);
    }
    // More may answer than should run while a deploy replaces them.
    answer = () =>
      Promise.resolve({
        ok: true,
        processes: [up("a"), up("b"), up("c"), up("d")],
      });
    await runtime.refreshHealth();
    expect(runtime.anfraDown()).toBe(0);
  } finally {
    // Closing waits for the check still running.
    end({ ok: true });
    await Promise.all([runtime.close(), unknown.close()]);
    await Promise.all([
      auditPool.end(),
      limiterPool.end(),
      rm(root, { recursive: true, force: true }),
    ]);
  }
});
