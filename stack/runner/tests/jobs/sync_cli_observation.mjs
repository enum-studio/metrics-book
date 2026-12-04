// Join the existing image fixture to the authenticated status route and CLI.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import { createServer } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { getRequestListener } from "../../../../apps/api/node_modules/@hono/node-server/dist/index.mjs";
import { createApp } from "../../../../apps/api/src/app.ts";
import { createAuth } from "../../../../apps/api/src/auth/auth.ts";
import {
  apiKeyRuntime,
  generateApiKey,
  digestOf,
} from "../../../../apps/api/src/auth/api-keys.ts";
import { createAuthorizer } from "../../../../apps/api/src/access/authorize.ts";
import { createAuditLog } from "../../../../apps/api/src/audit/audit-log.ts";
import { createOpsAction } from "../../../../apps/api/src/services/ops-action.ts";
import { createRateLimiter } from "../../../../apps/api/src/services/rate-limit.ts";
import { createSyncRequests } from "../../../../apps/api/src/services/sync-requests.ts";
import { parseSyncCatalog } from "../../../../apps/api/src/services/sync-project.ts";
import { deadlinedPool } from "../../../../apps/api/src/services/deadlined-pool.ts";
import { createLogger } from "../../../../apps/api/src/log.ts";
import { startCerbosPolicy } from "../../../../apps/api/test/cerbos-policy.ts";
const require = createRequire(
  new URL("../../../../apps/api/package.json", import.meta.url),
);
const pg = require("pg");
const input = createInterface({ input: process.stdin });
const c = JSON.parse((await input[Symbol.asyncIterator]().next()).value);
input.close();
const exec = promisify(execFile);
const pool = deadlinedPool(c.api),
  auditPool = new pg.Pool({ connectionString: c.audit });
const policy = startCerbosPolicy({
  "dataset.yaml":
    "\n    - actions: [query]\n      effect: EFFECT_ALLOW\n      roles: [ops_reader]\n",
});
const authorizer = createAuthorizer(policy.url),
  audit = createAuditLog(auditPool, pool);
const logger = createLogger("error");
const account = {
  name: "host_observer_" + randomUUID().replaceAll("-", ""),
  owner: "test@example.com",
  roles: ["ops_reader", "viewer"],
  attributes: {},
  credential_kinds: ["api_key"],
  max_key_age_days: 90,
};
const access = {
  assignments: [],
  serviceAccounts: new Map([[account.name, account]]),
};
const catalog = parseSyncCatalog(
  JSON.parse(
    (
      await exec("docker", [
        "exec",
        c.container,
        "cat",
        "/project/catalog/syncs.json",
      ])
    ).stdout,
  ),
);
const auth = createAuth({
  pool,
  deadlinePool: pool,
  rateLimitPool: pool,
  authorizer,
  audit,
  baseUrl: new URL("http://localhost:3000"),
  secret: "synthetic-observer-test-auth-secret",
  devSignIn: false,
  trustedProxies: [],
  logger,
  access,
  providers: {},
});
const syncRequests = createSyncRequests({
  pool,
  authorizer,
  audit,
  access,
  catalog,
  datasets: {
    names: () => ["contacts"],
    // What the api image bakes for a dataset tagged with the declared domain sales.
    attributes: async () => ({
      tags: ["domain:sales"],
      template: null,
      domain: "sales",
      restricted: false,
      declared: true,
    }),
  },
  act: createOpsAction({ authorizer, audit, limiter: createRateLimiter(pool) }),
});
const app = createApp({
  pool,
  auth,
  logger,
  gitSha: catalog.git_sha,
  apiKeys: apiKeyRuntime(pool),
  syncRequests,
});
const listener = getRequestListener(app.fetch);
const server = createServer((request, response) => {
  void listener(request, response).catch(() => response.destroy());
});
try {
  const key = generateApiKey();
  await pool.query(
    "insert into service_account(name,api_keys_allowed) values($1,true)",
    [account.name],
  );
  await pool.query(
    "insert into service_account_api_key(account,slot,key_digest,created_by,expires_at) values($1,1,$2,'synthetic',now()+interval '1 hour')",
    [account.name, digestOf(key)],
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  // The temporary HOME must still reach the operator's Docker daemon.
  const dockerHost = (
    await exec("docker", [
      "context",
      "inspect",
      "--format={{.Endpoints.docker.Host}}",
    ])
  ).stdout.trim();
  const result = await exec(
    c.python,
    [
      "-c",
      "import json; from metrics_book.ops.sync import inspect; result=inspect('contacts',url=None); assert result.ok; print(json.dumps(result.details['data']))",
    ],
    {
      env: {
        PATH: process.env.PATH,
        HOME: c.home,
        DOCKER_HOST: dockerHost,
        XDG_CONFIG_HOME: c.home,
        MB_API_KEY: key,
        MB_URL: origin,
        MB_SYNC_API_ORIGIN: origin,
        MB_SYNC_JOBS_CONTAINER: c.container,
      },
      timeout: 15000,
    },
  );
  const observed = JSON.parse(result.stdout);
  assert.equal(observed.observed, true);
  assert.equal(observed.reason, null);
  assert.equal(observed.pending, false);
  assert.deepEqual(observed.local_packages, {
    extracted: 0,
    normalized: 0,
    completed: 0,
    bytes: 0,
  });
  assert.equal(observed.possible_ambiguity, false);
  assert.equal(observed.ambiguous, false);
  assert.deepEqual(
    (
      await pool.query(
        "select status from audit_event where action='read' and resource_id='sync_status' and decision='allow' order by status",
      )
    ).rows,
    [{ status: "decided" }, { status: "ok" }],
  );
  console.log(
    "API allow, audit, inspect, docker exec and observation schema passed",
  );
} finally {
  if (server.listening)
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  await pool.end();
  await auditPool.end();
  policy.close();
}
