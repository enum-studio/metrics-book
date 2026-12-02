import { Hono } from "hono";
import pg from "pg";
import { createGuardedFetch } from "../http/guarded-fetch.js";
import { decideSync } from "../db/sync-grants.js";
import { randomUUID } from "node:crypto";
import { roleUrl } from "../../test/database.js";
import { authorizer, pool, withApiKeys } from "../../test/service-account.js";
import { createAuthenticate, resourcesFor } from "../auth/authenticate.js";
import { apiKeyRuntime } from "../auth/api-keys.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createOpsAction } from "./ops-action.js";
import { createRateLimiter } from "./rate-limit.js";
import { verifyRoutes } from "../rest/verify.js";
import type { AppEnv } from "../app.js";
import { beforeAll, beforeEach, afterAll, expect, it } from "vitest";
import { reviewHost } from "../../test/sync-review-host.js";
import { syncDatabase } from "../../test/sync-database.js";
import {
  createSyncReviewVerifier,
  readSyncReview,
} from "./sync-review-verifier.js";
const database = syncDatabase();
let host: Awaited<ReturnType<typeof reviewHost>>;
beforeAll(async () => {
  await database.start();
  host = await reviewHost();
});
beforeEach(async () => {
  await database.reset();
  host.reset();
});
afterAll(async () => {
  await host.close();
  await database.stop();
});
function verifier() {
  return createSyncReviewVerifier({
    pool: database.api,
    deployment: host.deployment,
    token: "synthetic",
    transport: createGuardedFetch(host.fetchOptions),
  });
}
it("writes audited evidence only through the trusted verifier and reads it without mutations", async () => {
  await verifier().refresh();
  const before = await database.admin.query("select id from sync_verification");
  expect(await readSyncReview(database.api, host.deployment)).toMatchObject({
    enabled: true,
    verified: true,
    git_sha: host.deployment.git_sha,
  });
  expect(
    (await database.admin.query("select id from sync_verification")).rows,
  ).toEqual(before.rows);
  expect(
    (
      await database.admin.query(
        "select decision from audit_event where action='sync_verification' order by at desc limit 1",
      )
    ).rows,
  ).toEqual([{ decision: "allow" }]);
  expect(
    (
      await database.admin.query(
        "select extract(epoch from expires_at-verified_at)::int as seconds from sync_verification where is_current",
      )
    ).rows,
  ).toEqual([{ seconds: 300 }]);
});
it("invalidates current evidence and grants immediately on lost host permissions", async () => {
  const service = verifier();
  await service.refresh();
  const request = await database.request(
    "preview",
    host.deployment.definition_digest,
  );
  const grant = await decideSync(database.api, {
    ...database.decision(request.request_id),
    ...host.deployment,
  });
  expect(grant).not.toBeNull();
  host.replies.set("/branches/main/protection", { status: 403, body: {} });
  await service.refresh();
  expect((await readSyncReview(database.api, host.deployment)).verified).toBe(
    false,
  );
  expect(
    (
      await database.admin.query(
        "select id from sync_verification where is_current",
      )
    ).rows,
  ).toEqual([]);
  expect(
    (
      await database.admin.query(
        "select revoked_at is not null as revoked from sync_grant where id=$1",
        [grant],
      )
    ).rows,
  ).toEqual([{ revoked: true }]);
});
it("refuses expired evidence and wrong deployed SHA", async () => {
  await verifier().refresh();
  expect(
    (await readSyncReview(database.api, { ...host.deployment, host: "other" }))
      .verified,
  ).toBe(false);
  expect(
    (
      await readSyncReview(database.api, {
        ...host.deployment,
        git_sha: "f".repeat(40),
      })
    ).verified,
  ).toBe(false);
  await database.admin.query(
    "update sync_verification set verified_at=statement_timestamp()-interval '301 seconds',expires_at=statement_timestamp()-interval '1 second'",
  );
  expect((await readSyncReview(database.api, host.deployment)).verified).toBe(
    false,
  );
});

it("propagates database failures instead of reporting missing evidence", async () => {
  await database.admin.query(
    "alter table sync_verification rename to sync_verification_hidden",
  );
  try {
    await expect(
      readSyncReview(database.api, host.deployment),
    ).rejects.toThrow();
  } finally {
    await database.admin.query(
      "alter table sync_verification_hidden rename to sync_verification",
    );
  }
});

const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
afterAll(async () => auditPool.end());
it.each([
  ["ops_reader", 200],
  ["viewer", 403],
  ["no_permissions", 403],
])(
  "authenticates %s through real API keys and Cerbos",
  async (role, status) => {
    const identity = await withApiKeys({ roles: [role] });
    const { key } = await identity.make();
    const routes = new Hono<AppEnv>();
    routes.use(async (c, next) => {
      c.set("requestId", randomUUID());
      await next();
    });
    routes.route(
      "/api/v1/verify",
      verifyRoutes(
        createAuthenticate(identity.built.auth, apiKeyRuntime(pool)),
        resourcesFor(new URL("http://localhost:3000")).api,
        {
          act: createOpsAction({
            authorizer,
            audit: createAuditLog(auditPool, pool),
            limiter: createRateLimiter(pool),
          }),
          read: () => readSyncReview(database.api, host.deployment),
        },
      ),
    );
    const before = (
      await database.admin.query("select id from sync_verification")
    ).rows;
    const request = (suffix = "", credential = key) =>
      routes.request(`/api/v1/verify/review${suffix}`, {
        headers: { authorization: `Bearer ${credential}` },
      });
    expect((await request()).status).toBe(status);
    expect((await request("", "invalid")).status).toBe(401);
    const hidden = await request("?sync=hidden&project=hidden");
    const missing = await request("?sync=missing&project=missing");
    expect(hidden.status).toBe(missing.status);
    expect(await hidden.text()).toBe(await missing.text());
    expect(
      (await database.admin.query("select id from sync_verification")).rows,
    ).toEqual(before);
    expect(host.requests).toEqual([]);
  },
);
it("reuses git objects across refreshes of one verifier", async () => {
  const service = verifier();
  await service.refresh();
  host.requests.length = 0;
  await service.refresh();
  expect(host.requests.length).toBeGreaterThan(0);
  expect(
    host.requests.some((request) => /^\/(git|contents)\//.test(request.path)),
  ).toBe(false);
  expect((await readSyncReview(database.api, host.deployment)).verified).toBe(
    true,
  );
});
it("verifies on startup and coalesces concurrent refreshes", async () => {
  const service = verifier();
  const failures: unknown[] = [];
  try {
    await service.start((error) => {
      failures.push(error);
    });
    expect((await readSyncReview(database.api, host.deployment)).verified).toBe(
      true,
    );
    await Promise.all([service.refresh(), service.refresh()]);
    expect(
      (
        await database.admin.query(
          "select count(*)::int as count from sync_verification",
        )
      ).rows,
    ).toEqual([{ count: 2 }]);
  } finally {
    await service.stop();
  }
  expect(failures).toEqual([]);
});
