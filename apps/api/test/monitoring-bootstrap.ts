import { idleEventLoop } from "./event-loop-delay.js";
import { mkdirSync, copyFileSync } from "node:fs";
import { join } from "node:path";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createConnections } from "../src/services/connections.js";
import { createAdminActions } from "../src/services/admin-action.js";
import { createInterface } from "node:readline";
import { spawnSync } from "node:child_process";
import { getRequestListener } from "@hono/node-server";
import pg from "pg";
import { z } from "zod";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createAuth } from "../src/auth/auth.js";
import { apiKeyRuntime } from "../src/auth/api-keys.js";
import { syncServiceAccounts } from "../src/auth/service-accounts.js";
import { createAuthorizer } from "../src/access/authorize.js";
import { createAuditLog } from "../src/audit/audit-log.js";
import { createServiceAccountKeys } from "../src/services/service-account-keys.js";
import { createOpsAction } from "../src/services/ops-action.js";
import { createOpsBudgets } from "../src/services/ops-budgets.js";
import { createOpsMetrics } from "../src/services/ops-metrics.js";
import { createRateLimiter } from "../src/services/rate-limit.js";
import { createLogger } from "../src/log.js";
import { cerbosUrl, startDatabase, createHarnessDatabase } from "./database.js";

const [projectArgument, port] = process.argv.slice(2);
if (!projectArgument || !port) throw new Error("project and port required");
const root = projectArgument;
// The API helper serializes compose startup across every harness in this checkout.
startDatabase();
const runId = process.env.MB_CLI_RUN_ID;
if (!runId) throw new Error("MB_CLI_RUN_ID required");
const worker = process.env.PYTEST_XDIST_WORKER ?? "main";
let database = await createHarnessDatabase(runId, worker);
const roleUrl = (role: Parameters<typeof database.url>[0]) =>
  database.url(role);
try {
  // Bind the checkout's port before anything else: when another process holds
  // it, the test gets a structured line at once and retries with a new folder.
  let handle = (_request: IncomingMessage, response: ServerResponse) => {
    response.statusCode = 503;
    response.end();
  };
  const server = createServer((request, response) => {
    handle(request, response);
  });
  await new Promise<void>((resolve, reject) => {
    const refused = (error: NodeJS.ErrnoException) => {
      console.log(JSON.stringify({ listen_error: error.code }));
      reject(error);
    };
    server.once("error", refused);
    server.listen(Number(port), "127.0.0.1", () => {
      server.off("error", refused);
      resolve();
    });
  });
  let pool = new pg.Pool({ connectionString: roleUrl("api_rw") });
  let auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
  let migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
  const base = `http://localhost:${port}`;
  const logger = createLogger("error", () => {});
  const authorizer = createAuthorizer(cerbosUrl());
  let audit = createAuditLog(auditPool, pool);
  const options = z.object({
    mode: z.string().default("test"),
    flag: z.string().default("1"),
    transport: z.string().default("normal"),
    foreign: z.string().default(""),
    action: z.string().default("configure"),
    executable: z.string().optional(),
  });
  let transport = "normal";
  let foreign = "";
  let attempts = 0;
  let previewAttempts = 0;
  let signIns = 0;
  async function build(mode: string, flag: string) {
    const runtimeRoot = join(root, "database-project");
    mkdirSync(join(runtimeRoot, "access"), { recursive: true });
    copyFileSync(
      join(root, "access/service_accounts.yml"),
      join(runtimeRoot, "access/service_accounts.yml"),
    );
    if (
      !(
        await migrator.query(
          "select 1 from access_assignment where email='dev@metrics-book.test' and provider='dev'",
        )
      ).rowCount
    )
      await migrator.query("select access_local_claim($1,$2,$3,$4)", [
        "dev@metrics-book.test",
        "dev",
        "monitoring fixture",
        "bootstrap",
      ]);
    const config = loadConfig({
      NODE_ENV: mode,
      ALLOW_DEV_SIGN_IN: flag,
      PUBLIC_BASE_URL: base,
      DATABASE_URL: roleUrl("api_rw"),
      DATABASE_ALLOWED_HOSTS: new URL(roleUrl("api_rw")).hostname,
      PROJECT_ROOT: runtimeRoot,
      AUTH_SECRET: "the-oauth-tests-keep-one-secret-so-their-jwks-key-decrypts",
      GIT_SHA: "a".repeat(40),
      LOG_LEVEL: "error",
      TRUSTED_PROXIES: "127.0.0.1",
    });
    const access = config.access;
    const auth = createAuth({
      authorizer: createAuthorizer(cerbosUrl()),
      audit: audit,
      pool,
      deadlinePool: pool,
      rateLimitPool: pool,
      baseUrl: new URL(base),
      secret: config.authSecret,
      devSignIn: config.devSignIn,
      trustedProxies: [],
      logger,
      access,
      providers: {},
    });
    await auth.$context;
    await syncServiceAccounts(pool, access, [
      `${base}/api/v1`,
      `${base}/api/mcp`,
    ]);
    const act = createOpsAction({
      authorizer,
      audit,
      limiter: createRateLimiter(pool, { limit: 1000, windowSeconds: 60 }),
    });
    return createApp({
      pool,
      auth,
      logger,
      gitSha: "a".repeat(40),
      apiKeys: apiKeyRuntime(pool),
      connections: createConnections({
        pool,
        access,
        act: createAdminActions({ baseUrl: new URL(base), authorizer, audit }),
      }),
      serviceAccountKeys: createServiceAccountKeys({
        baseUrl: new URL(base),
        pool,
        authorizer,
        audit,
        access,
      }),
      opsMetrics: createOpsMetrics({
        eventLoop: idleEventLoop,
        pool,
        act,
        access,
        budgets: createOpsBudgets({
          pool,
          act,
          budgets: { entries: [] },
          gitSha: "a".repeat(40),
        }),
      }),
    });
  }
  let app = await build("test", "1");
  handle = (request, response) => {
    const listener = getRequestListener(async (incoming) => {
      const path = new URL(incoming.url).pathname;
      if (path === "/api/auth/dev/sign-in") signIns++;
      if (incoming.method === "POST" && path.endsWith("/api-keys")) attempts++;
      if (incoming.method === "POST" && path.endsWith("/keys"))
        previewAttempts++;
      if (incoming.method === "POST" && path.endsWith("/keys")) {
        if (transport === "preview_plain_500")
          return new Response("synthetic-api-canary", { status: 500 });
        if (transport === "preview_array")
          return new Response('["synthetic-api-canary"]', { status: 500 });
        if (transport === "preview_not_ready")
          return Response.json({ error: "not_ready" }, { status: 503 });
      }
      const reply = await app.fetch(incoming);
      if (
        path === "/api/auth/sign-out" &&
        ["drop_signout", "error_body_drop_signout"].includes(transport)
      ) {
        request.socket.destroy();
        return new Response(null, { status: 503 });
      }
      if (
        path === "/api/auth/sign-out" &&
        ["signout", "error_body_signout"].includes(transport)
      )
        return new Response("controlled transport failure", { status: 503 });
      if (
        path === "/api/v1/ops/metrics" &&
        reply.status === 200 &&
        /^(post|metrics)\d+$/.test(transport)
      ) {
        return new Response("controlled transport failure", {
          status: Number(transport.replace(/^(post|metrics)/, "")),
        });
      }
      if (
        incoming.method === "POST" &&
        (path.endsWith("/api-keys") || path.endsWith("/keys")) &&
        reply.status === 201
      ) {
        if (transport === "slow")
          await new Promise((resolve) => setTimeout(resolve, 6500));
        if (transport === "nested")
          return new Response("[".repeat(1024 * 1024), { status: 201 });
        if (transport === "oversized") {
          const body = await reply.text();
          return new Response(
            body.slice(0, -1) +
              ',"padding":' +
              JSON.stringify("x".repeat(1024 * 1024)) +
              "}",
            { status: 201 },
          );
        }
        if (
          [
            "error_body",
            "error_body_signout",
            "error_body_drop_signout",
          ].includes(transport)
        )
          return new Response(await reply.text(), { status: 503 });
        if (transport === "close") {
          const body = await reply.text();
          return new Response(body, {
            status: 201,
            headers: {
              ...Object.fromEntries(reply.headers),
              connection: "close",
              "content-length": String(Buffer.byteLength(body)),
            },
          });
        }
        if (transport === "drop") {
          request.socket.destroy();
          return new Response(null, { status: 503 });
        }
        if (transport === "redirect")
          return new Response(null, {
            status: 307,
            headers: { location: foreign },
          });
      }
      return reply;
    });
    void listener(request, response);
  };
  console.log(JSON.stringify({ ready: true }));
  try {
    for await (const line of createInterface({ input: process.stdin })) {
      const command = options.parse(JSON.parse(line));
      if (command.action === "close") break;
      if (command.action === "bootstrap_access") {
        if (!command.executable) throw new Error("Python executable required");
        const result = spawnSync(
          command.executable,
          [
            "-m",
            "metrics_book",
            "access",
            "bootstrap",
            "--email",
            "dev@metrics-book.test",
            "--provider",
            "dev",
            "--if-needed",
            "--json",
          ],
          {
            cwd: root,
            env: {
              ...process.env,
              PROJECT_ROOT: root,
              NODE_ENV: "development",
              ALLOW_DEV_SIGN_IN: "1",
              MIGRATOR_DATABASE_URL: roleUrl("migrator"),
              DATABASE_ALLOWED_HOSTS: new URL(roleUrl("migrator")).hostname,
            },
          },
        );
        if (result.error || result.status !== 0)
          throw new Error("Real development access bootstrap failed");
        console.log(JSON.stringify({ bootstrapped: 1 }));
        continue;
      }
      if (command.action === "move") {
        await new Promise<void>((resolve, reject) =>
          server.close((error) => {
            if (error) reject(error);
            else resolve();
          }),
        );
        await new Promise<void>((resolve) =>
          server.listen(0, "0.0.0.0", resolve),
        );
        const address = server.address();
        if (!address || typeof address === "string")
          throw new Error("listener missing");
        console.log(JSON.stringify({ port: address.port }));
        continue;
      }
      if (command.action === "fresh_database") {
        await Promise.all([pool.end(), auditPool.end(), migrator.end()]);
        await database.close();
        database = await createHarnessDatabase(runId, worker);
        pool = new pg.Pool({ connectionString: roleUrl("api_rw") });
        auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
        migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
        audit = createAuditLog(auditPool, pool);
        app = await build("test", "1");
      }
      if (command.action === "preview_stats") {
        const keys = await migrator.query<{ count: string }>(
          "select count(*)::text as count from service_account_key where client_id=$1 and revoked_at is null",
          ["sa:report_preview"],
        );
        console.log(
          JSON.stringify({
            attempts: previewAttempts,
            count: Number(keys.rows[0]?.count),
          }),
        );
        continue;
      }
      if (command.action === "auth_stats") {
        console.log(JSON.stringify({ sign_ins: signIns }));
        continue;
      }
      if (command.action === "preview_age") {
        await migrator.query(
          "update service_account_key set created_at=now()-interval '91 days' where client_id=$1",
          ["sa:report_preview"],
        );
      }
      if (command.action === "session_stats") {
        const rows = await migrator.query<{ count: string }>(
          "select count(*)::text as count from session where expires_at > now()",
        );
        console.log(JSON.stringify({ sessions: Number(rows.rows[0]?.count) }));
        continue;
      }
      if (command.action === "configure") {
        transport = command.transport;
        foreign = command.foreign;
        app = await build(command.mode, command.flag);
      }
      if (["revoke", "preview_revoke"].includes(command.action)) {
        const signed = await app.request(`${base}/api/auth/dev/sign-in`, {
          method: "POST",
          headers: { origin: base, "content-type": "application/json" },
          body: JSON.stringify({ email: "dev@metrics-book.test" }),
        });
        const cookie = signed.headers.get("set-cookie")?.split(";")[0];
        if (!cookie) throw new Error("no synthetic session");
        const listed = await app.request(`${base}/api/v1/admin/connections`, {
          headers: { cookie, origin: base },
        });
        if (listed.status !== 200) throw new Error("metadata read failed");
        const keys = z
          .object({
            service_account_credentials: z.array(
              z.object({
                kind: z.string(),
                account: z.string(),
                id: z.string(),
              }),
            ),
          })
          .parse(await listed.json());
        for (const { id, account, kind } of keys.service_account_credentials) {
          const preview = command.action === "preview_revoke";
          if (
            account !== (preview ? "report_preview" : "monitoring") ||
            kind !== (preview ? "key_pair" : "api_key")
          )
            continue;
          const revoked = await app.request(
            `${base}/api/v1/admin/service-accounts/${account}/${preview ? "keys" : "api-keys"}/${id}`,
            {
              method: "DELETE",
              headers: { cookie, origin: base },
            },
          );
          if (revoked.status !== 200) throw new Error("revocation failed");
        }
        const ended = await app.request(`${base}/api/auth/sign-out`, {
          method: "POST",
          headers: { cookie, origin: base, "content-type": "application/json" },
          body: "{}",
        });
        if (ended.status !== 200) throw new Error("sign-out failed");
      }
      const keys = await migrator.query<{ count: string }>(
        "select count(*)::text as count from service_account_api_key where account=$1",
        ["monitoring"],
      );
      const scrapes = await migrator.query<{ count: string }>(
        "select count(*)::text as count from audit_event where resource_kind='ops' and resource_id='metrics' and decision='allow' and status='ok'",
      );
      console.log(
        JSON.stringify({
          attempts,
          count: Number(keys.rows[0]?.count),
          scrapes: Number(scrapes.rows[0]?.count),
        }),
      );
    }
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      }),
    );
    await Promise.all([pool.end(), auditPool.end(), migrator.end()]);
  }
} finally {
  await database.close();
}
