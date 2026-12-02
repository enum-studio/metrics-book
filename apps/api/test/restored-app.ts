import { cerbosUrl } from "./database.js";
import { createAuthorizer } from "../src/access/authorize.js";
/** Executed by the real backup round trip against its freshly restored server. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import pg from "pg";
import { z } from "zod";
import { createAuditLog } from "../src/audit/audit-log.js";
import { createAuth } from "../src/auth/auth.js";
import { checkOidcDiscovery } from "../src/auth/oidc-discovery.js";
import { migrateDatabase } from "../src/db/migrate.js";
import { ensureSigningKey } from "../src/http/signing-key.js";
import { createLogger } from "../src/log.js";
import { createApp } from "../src/app.js";
import { accessWith } from "./access.js";
import {
  startOidcProvider,
  CLIENT_ID,
  CLIENT_SECRET,
} from "./oidc-provider.js";

const connections = z
  .object({ api: z.string(), migrator: z.string(), audit: z.string() })
  .parse(JSON.parse(readFileSync(0, "utf8")));
await migrateDatabase(connections.migrator);
const logger = createLogger("error");
const owner = new pg.Pool({ connectionString: connections.migrator });
try {
  await owner.query(`insert into access_assignment(email,provider,roles,state,expires_at,created_by)
    values('backup@test.invalid','acme',array['viewer'],'pending',now()+interval '1 day','restored sign-in fixture')`);
} finally {
  await owner.end();
}
const pool = new pg.Pool({ connectionString: connections.api });
const auditPool = new pg.Pool({ connectionString: connections.audit });
const idp = await startOidcProvider();
try {
  const checked = await checkOidcDiscovery(idp.issuer, { loopbackHttp: true });
  const auth = createAuth({
    authorizer: createAuthorizer(cerbosUrl()),
    audit: createAuditLog(auditPool, pool),
    pool,
    deadlinePool: pool,
    rateLimitPool: pool,
    baseUrl: new URL("http://localhost:3000"),
    secret: "new-recovery-secret-at-least-32-characters",
    devSignIn: false,
    trustedProxies: [],
    logger,
    access: accessWith({ email: "backup@test.invalid", roles: ["viewer"] }),
    providers: {
      oidc: {
        id: "acme",
        issuer: idp.issuer,
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
        endpoints: {
          authorization: checked.authorizationEndpoint,
          token: checked.tokenEndpoint,
        },
      },
    },
  });
  assert.equal(
    (await pool.query<{ n: number }>("select count(*)::int as n from jwks"))
      .rows[0]?.n,
    1,
  );
  await ensureSigningKey(auth);
  assert.equal(
    (await pool.query<{ n: number }>("select count(*)::int as n from jwks"))
      .rows[0]?.n,
    1,
  );
  const app = createApp({
    pool,
    gitSha: "a".repeat(40),
    logger,
    auth,
  });
  assert.equal((await app.request("/api/auth/jwks")).status, 200);
  idp.signsIn({
    sub: "test",
    email: "backup@test.invalid",
    email_verified: true,
  });
  const started = await app.request("/sign-in", {
    method: "POST",
    headers: {
      origin: "http://localhost:3000",
      "content-type": "application/x-www-form-urlencoded",
    },
    body: "provider=acme",
  });
  assert.equal(started.status, 303);
  const authorizationUrl = started.headers.get("location");
  assert(authorizationUrl !== null);
  const authorized = await fetch(authorizationUrl, {
    redirect: "manual",
  });
  const callbackUrl = authorized.headers.get("location");
  assert(callbackUrl !== null);
  const callback = new URL(callbackUrl);
  const completed = await app.request(callback.pathname + callback.search, {
    headers: {
      cookie: started.headers
        .getSetCookie()
        .map((value) => value.split(";")[0])
        .join("; "),
    },
  });
  assert.equal(completed.headers.get("location"), "/");
  const { rows } = await pool.query(
    "select user_id, access_token, refresh_token, id_token from account where id='backup_account'",
  );
  assert.deepEqual(rows, [
    {
      user_id: "backup_user",
      access_token: null,
      refresh_token: null,
      id_token: null,
    },
  ]);
} finally {
  await pool.end();
  await auditPool.end();
  await idp.close();
}
