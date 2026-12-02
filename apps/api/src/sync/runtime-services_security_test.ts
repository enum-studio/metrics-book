import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { createSyncRuntime } from "./runtime.js";
import { createApp } from "../app.js";
import { reviewHost } from "../../test/sync-review-host.js";
import { syncDatabase } from "../../test/sync-database.js";
import { roleUrl } from "../../test/database.js";
import { ACCESS, DATASETS, entry, MANIFEST } from "../../test/sync-service.js";
import { build, withApiKeys } from "../../test/service-account.js";
import { apiKeyRuntime } from "../auth/api-keys.js";
import { logger } from "../../test/log-sink.js";
import { createGuardedFetch } from "../http/guarded-fetch.js";
import { createAuthorizer } from "../access/authorize.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createOpsAction } from "../services/ops-action.js";
import { createRateLimiter } from "../services/rate-limit.js";
import { startCerbosPolicy } from "../../test/cerbos-policy.js";

const database = syncDatabase();
const root = mkdtempSync(join(tmpdir(), "mb-sync-runtime-"));
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
let host: Awaited<ReturnType<typeof reviewHost>>;
let policy: ReturnType<typeof startCerbosPolicy>;
const active: ReturnType<typeof createSyncRuntime>[] = [];
beforeAll(async () => {
  await database.start();
  host = await reviewHost();
  policy = startCerbosPolicy({
    "sync.yaml": `
    - actions: [send]
      effect: EFFECT_ALLOW
      roles: [customers_exporter]
`,
  });
  mkdirSync(join(root, "catalog"));
});
beforeEach(async () => {
  await Promise.all(active.splice(0).map((runtime) => runtime.close()));
  await database.reset();
  host.reset();
  writeFileSync(
    join(root, "catalog/syncs.json"),
    JSON.stringify({
      git_sha: host.deployment.git_sha,
      definition_digest: host.deployment.definition_digest,
      syncs: [entry()],
    }),
  );
  writeFileSync(
    join(root, "catalog/sync-deployment.json"),
    JSON.stringify({
      ownership_digest: host.deployment.ownership_digest,
      sync_owners: ["@owner"],
    }),
  );
});
afterAll(async () => {
  await Promise.all(active.splice(0).map((runtime) => runtime.close()));
  await auditPool.end();
  await database.stop();
  await host.close();
  policy.close();
  rmSync(root, { recursive: true });
});
function runtime(
  overrides: Record<string, string | undefined> = {},
  monitoring = true,
) {
  const authorizer = createAuthorizer(policy.url);
  const audit = createAuditLog(auditPool, database.api);
  const result = createSyncRuntime({
    projectRoot: root,
    gitSha: host.deployment.git_sha,
    databaseUrl: roleUrl("api_rw"),
    monitoring,
    environment: {
      MB_SYNC_ENABLED: "1",
      GITHUB_REVIEW_TOKEN: "synthetic",
      SYNC_REPOSITORY: host.deployment.repository,
      SYNC_BRANCH: "main",
      SYNC_ACTIVATION_SHA: host.deployment.activation_sha,
      SYNC_DEFINITION_DIGEST: host.deployment.definition_digest,
      ...overrides,
    },
    auth: build([]).auth,
    authorizer,
    audit,
    access: ACCESS,
    datasets: DATASETS,
    act: createOpsAction({
      authorizer,
      audit,
      limiter: createRateLimiter(database.api),
    }),
    logger,
    reviewTransport: createGuardedFetch(host.fetchOptions),
  });
  active.push(result);
  return result;
}
it("requires review credentials, monitoring and an operator history anchor", () => {
  expect(() => runtime({ GITHUB_REVIEW_TOKEN: undefined })).toThrow(
    "GITHUB_REVIEW_TOKEN",
  );
  expect(() => runtime({}, false)).toThrow("monitoring");
  expect(() => runtime({ SYNC_ACTIVATION_SHA: undefined })).toThrow(
    "SYNC_ACTIVATION_SHA",
  );
});
it("keeps the API available but refuses sync routes without protected review", async () => {
  host.replies.set("/branches/main/protection", { status: 403, body: {} });
  const sync = runtime();
  await expect(sync.start()).resolves.toBeUndefined();
  const identity = await withApiKeys({ roles: ["ops_reader", "viewer"] });
  const { key } = await identity.make();
  const app = createApp({
    pool: database.api,
    auth: identity.built.auth,
    apiKeys: apiKeyRuntime(database.api),
    logger,
    gitSha: host.deployment.git_sha,
    syncReview: sync.review,
    syncRequests: sync.requests,
  });
  expect(await (await app.request("/health")).json()).toMatchObject({
    database: { ok: true },
  });
  const response = await app.request("/api/v1/sync", {
    headers: { authorization: `Bearer ${key}` },
  });
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({
    error: "sync.review_unverified",
    field: "sync_review",
    value: false,
    suggestion: "Verify the deployment review and restart the API.",
  });
  expect(await sync.review.read()).toMatchObject({
    enabled: true,
    verified: false,
  });
  expect(
    (await database.admin.query("select id from sync_grant")).rows,
  ).toEqual([]);
});
it("starts the verifier before granting scheduled metadata requests through Cerbos", async () => {
  const sync = runtime();
  expect(await sync.review.read()).toMatchObject({ verified: false });
  // Prepare the source before the consumer can claim its setup admission.
  const seed = await database.request(
    "read",
    host.deployment.definition_digest,
  );
  await database.admin.query(
    "update sync_authorization_request set completed_at=clock_timestamp()",
  );
  await database.jobs.query("update run set trigger='schedule' where id=$1", [
    seed.invocation_run_id,
  ]);
  await database.jobs.query(
    "insert into run_step(run_id,name,kind,started_at,wall_ms,status,detail) values($1,'dbt build','dbt_build',now(),0,'passed',$2)",
    [seed.source_run_id, { artifact_sha256: MANIFEST }],
  );
  await sync.start();
  expect(await sync.review.read()).toMatchObject({ verified: true });
  const request = await database.request(
    "read",
    host.deployment.definition_digest,
  );
  await expect
    .poll(
      async () =>
        (
          await database.admin.query(
            "select id from sync_grant where request_id=$1",
            [request.request_id],
          )
        ).rowCount,
    )
    .toBe(1);
  await sync.close();
  active.splice(active.indexOf(sync), 1);
});
