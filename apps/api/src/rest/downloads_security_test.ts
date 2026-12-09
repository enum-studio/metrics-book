import { DEFAULT_UI } from "../services/ui.js";
import { datasetAttributes } from "../../test/project-catalog.js";
import { grantAccess } from "../../test/database-grants.js";
import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import { Hono } from "hono";
import { z } from "zod";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  BASE,
  build,
  signIn,
  newKey,
  enrolled,
  body,
  from,
  pool,
  migrator,
  authorizer,
} from "../../test/service-account.js";
import { roleUrl } from "../../test/database.js";
import { createApp } from "../app.js";
import { createAuthenticate, resourcesFor } from "../auth/authenticate.js";
import { authMessageRefusal } from "./validation.js";
import { createLogger } from "../log.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createSemanticEngine } from "../semantic/engine.js";
import { createQueryService } from "../services/query.js";
import { createQueryResultStore } from "../services/query-results-store.js";
import { createRateLimiter } from "../services/rate-limit.js";
import { createQueryResultLinks } from "../services/query-result-links.js";
import type { Connection, Principal } from "../access/principal.js";

const lines: string[] = [];
const logger = createLogger("info", (line) => lines.push(line));
const built = build([], {}, logger);
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const dataset = `download_${randomUUID().replaceAll("-", "")}`;
const link = z.object({ csv_url: z.string(), csv_expires_at: z.string() });
let app: ReturnType<typeof createApp>, cookie: string, id: string;
let queries: ReturnType<typeof createQueryService>;
let hidden = false;
beforeAll(async () => {
  cookie = await signIn(built, ["viewer"]);
  const session = await built.auth.api.getSession({
    headers: new Headers({ cookie }),
  });
  if (!session) throw new Error("Missing session");
  const owner: Principal = {
    kind: "person",
    id: session.user.id,
    roles: ["viewer"],
    attributes: {},
    via: "browser",
    client_id: null,
  };
  const store = createQueryResultStore(pool);
  const writer = await store.create(owner, {
    dataset,
    aqlHash: "a",
    columns: [],
  });
  id = (await writer.finish("s")).id;
  queries = createQueryService({
    ui: DEFAULT_UI,
    pool,
    results: store,
    authorizer,
    audit: createAuditLog(auditPool, pool),
    limiter: createRateLimiter(pool),
    catalog: {
      names: () => [dataset],
      attributes: () =>
        Promise.resolve(
          datasetAttributes(hidden ? ["domain:finance"] : ["domain:sales"]),
        ),
    },
    engine: createSemanticEngine({
      weekStarts: "monday",
      anfraUrl: new URL("http://127.0.0.1:1"),
      timeoutMs: 100,
    }),
    publicBaseUrl: new URL(BASE),
  });
  app = createApp({
    pool,
    auth: built.auth,
    logger,
    gitSha: "test",
    queries,
  });
});
afterAll(async () => {
  await migrator.query("delete from query_result where dataset=$1", [dataset]);
  await migrator.query(
    "delete from audit_event where dataset=$1 or resource_id=$2",
    [dataset, id],
  );
  await auditPool.end();
});
async function pageLink() {
  const response = await from(app, `/api/v1/query-results/${id}`, {
    headers: { cookie },
  });
  expect(response.status).toBe(200);
  return link.parse(await response.json());
}

async function fresh() {
  const session = await built.auth.api.getSession({
    headers: new Headers({ cookie }),
  });
  if (!session) throw new Error("Missing session");
  const minted = await createQueryResultLinks({ pool, auth: built.auth }).mint(
    id,
    {
      kind: "person",
      id: session.user.id,
      roles: ["viewer"],
      attributes: {},
      via: "browser",
      client_id: null,
    },
    { kind: "session", id: session.session.id },
  );
  return { csv_url: minted.url, csv_expires_at: minted.expiresAt };
}

it("mints a fresh link in every page response", async () => {
  const first = await pageLink(),
    second = await pageLink();
  expect(first.csv_url === second.csv_url).toBe(false);
});

it("retries without a bearer and audits the stored result", async () => {
  const first = await fresh();
  const token = first.csv_url.split("/").at(-1)?.slice(0, -4);
  if (!token) throw new Error("Missing link token");
  lines.length = 0;
  for (let retry = 0; retry < 2; retry++) {
    const response = await from(app, first.csv_url);
    const csv = await response.text();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "text/csv; charset=utf-8",
    );
    expect(response.headers.get("cache-control")).toBe("no-store");
    const disposition = response.headers.get("content-disposition") ?? "";
    expect(disposition).toContain('filename="query-result.csv"');
    expect(disposition.includes(token)).toBe(false);
    expect(csv).toBe("\r\n");
  }
  const audits = await migrator.query(
    "select via, action, decision, rows, bytes from audit_event where dataset=$1 and via='download_link' order by id",
    [dataset],
  );
  expect(audits.rows).toHaveLength(4);
  expect(audits.rows.at(-1)).toMatchObject({
    via: "download_link",
    action: "download_query_result",
    decision: "allow",
    rows: 0,
    bytes: "2",
  });
  const leaked = await migrator.query(
    "select count(*)::int as count from audit_event where row_to_json(audit_event)::text like $1",
    [`%${token}%`],
  );
  expect(leaked.rows).toEqual([{ count: 0 }]);
});

it("logs the literal redacted download path without its token", async () => {
  const minted = await fresh();
  const token = minted.csv_url.split("/").at(-1)?.slice(0, -4);
  if (!token) throw new Error("Missing link token");
  lines.length = 0;
  await (await from(app, minted.csv_url)).text();
  await migrator.query(
    "update query_result_link set revoked_at=now() where digest=$1",
    [createHash("sha256").update(token).digest()],
  );
  for (const [path, status] of [
    [minted.csv_url, 404],
    [minted.csv_url + "/extra", 401],
    [minted.csv_url + "?unknown=1", 400],
    [minted.csv_url + "?padding=" + "x".repeat(2048), 414],
  ] as const) {
    const response = await from(app, path);
    expect(response.status).toBe(status);
    expect((await response.text()).includes(token)).toBe(false);
  }
  expect(lines.filter((line) => line.includes('"msg":"request"'))).toHaveLength(
    5,
  );
  expect(
    lines.every((line) =>
      line.includes('"route":"/api/v1/downloads/[link].csv"'),
    ),
  ).toBe(true);
  expect(lines.some((line) => line.includes(token))).toBe(false);
});

it("hides unknown, revoked and expired links and prevents choosing another result", async () => {
  const freshLink = await fresh();
  const token = freshLink.csv_url.split("/").at(-1)?.slice(0, -4);
  if (!token) throw new Error("Missing link token");
  const unknown = await from(app, `/api/v1/downloads/unknown.csv`);
  expect(unknown.status).toBe(404);
  const missing = await unknown.text();
  for (const field of ["expired", "revoked"] as const) {
    const scoped = await fresh();
    const scopedToken = scoped.csv_url.split("/").at(-1)?.slice(0, -4);
    if (!scopedToken) throw new Error("Missing scoped token");
    await migrator.query(
      "update query_result_link set expires_at=case when $2 then now()-interval '1 second' else expires_at end, revoked_at=case when $2 then revoked_at else now() end where digest=$1",
      [createHash("sha256").update(scopedToken).digest(), field === "expired"],
    );
    const response = await from(app, scoped.csv_url);
    expect(response.status).toBe(404);
    expect(await response.text()).toBe(missing);
  }
  const other = await from(
    app,
    `/api/v1/downloads/${token}/${randomUUID()}.csv`,
  );
  expect(other.status).not.toBe(200);
  const query = await from(
    app,
    `${(await fresh()).csv_url}?result_id=${randomUUID()}`,
  );
  expect(query.status).toBe(400);
});

it("asks real Cerbos again before reading rows and uses the same missing response", async () => {
  const freshLink = await fresh();
  hidden = true;
  try {
    const response = await from(app, freshLink.csv_url);
    const missing = await from(app, "/api/v1/downloads/unknown.csv");
    expect(response.status).toBe(404);
    expect(await response.text()).toBe(await missing.text());
    const audit = await migrator.query(
      "select decision,status from audit_event where resource_id=$1 and via='download_link' order by id desc limit 1",
      [id],
    );
    expect(audit.rows).toEqual([{ decision: "deny", status: "not_found" }]);
  } finally {
    hidden = false;
  }
});

it("rate limits tokens and client addresses independently before lookup", async () => {
  const url = (await fresh()).csv_url;
  const token = url.split("/").at(-1)?.slice(0, -4);
  if (!token) throw new Error("Missing link token");
  const digest = createHash("sha256").update(token).digest("hex");
  for (const bucket of [
    `download_token:${digest}`,
    "download_address:10.11.12.13",
  ]) {
    await migrator.query(
      "insert into query_rate (principal_kind,principal_id,window_start,count) values ('service_account',$1,to_timestamp(floor(extract(epoch from now())/60)*60),120) on conflict (bucket,principal_kind,principal_id,window_start) do update set count=120",
      [bucket],
    );
    try {
      const response = await from(app, url, {}, "10.11.12.13");
      expect(response.status).toBe(429);
      expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
      const refusal = authMessageRefusal.parse(await response.json());
      expect(refusal.error).toBe("rate_limited");
      expect(refusal.message.length).toBeGreaterThan(0);
    } finally {
      await migrator.query("delete from query_rate where principal_id=$1", [
        bucket,
      ]);
    }
  }
});

it("fails a page answer completely when link storage fails and preserves its stored result", async () => {
  const before = await pool.query(
    "select count(*)::int as count from query_result_link where result_id=$1",
    [id],
  );
  await migrator.query(
    "revoke insert (connection) on query_result_link from api_rw",
  );
  try {
    const response = await from(app, `/api/v1/query-results/${id}`, {
      headers: { cookie },
    });
    expect(response.status).toBe(503);
    const body: unknown = await response.json();
    expect(body).toMatchObject({ error: "unavailable" });
    expect(body).not.toHaveProperty("csv_url");
    expect(body).not.toHaveProperty("csv_expires_at");
    expect(
      (
        await pool.query(
          "select count(*)::int as count from query_result_link where result_id=$1",
          [id],
        )
      ).rows,
    ).toEqual(before.rows);
    expect(
      (
        await migrator.query(
          "select status from audit_event where resource_id=$1 and action='read_query_result' order by id desc limit 1",
          [id],
        )
      ).rows,
    ).toEqual([{ status: "unavailable" }]);
  } finally {
    await migrator.query(
      "grant insert (connection) on query_result_link to api_rw",
    );
  }
  await pageLink();
});

it.each([
  ["api_key", "outside"],
  ["api_key", "unreadable"],
  ["api_key", "narrowed"],
  ["key_pair", "outside"],
  ["key_pair", "unreadable"],
  ["key_pair", "narrowed"],
] as const)(
  "hides a %s download with source address %s",
  async (kind, source) => {
    const account = `cidr_${randomUUID().replaceAll("-", "")}`;
    const declared = {
      name: account,
      owner: "test@example.com",
      roles: ["viewer"],
      attributes: {},
      credential_kinds: [kind],
      max_key_age_days: 90,
      source_cidrs: ["10.0.0.0/8"],
    };
    built.access.serviceAccounts.set(account, declared);
    let binding: Connection;
    if (kind === "api_key") {
      await migrator.query(
        "insert into service_account (name,api_keys_allowed) values ($1,true)",
        [account],
      );
      const inserted = await migrator.query<{ id: string }>(
        "insert into service_account_api_key (account,slot,key_digest,created_by,expires_at) values ($1,1,$2,'test',now()+interval '1 day') returning id",
        [account, "b".repeat(64)],
      );
      if (!inserted.rows[0]) throw new Error("Missing test key");
      binding = { kind, id: inserted.rows[0].id };
    } else {
      const pair = await newKey();
      await migrator.query(
        "insert into oauth_client (id,client_id,redirect_uris,grant_types,token_endpoint_auth_method,client_discovery_id) values ($1,$1,'{}','{client_credentials}','private_key_jwt','service_account')",
        [`sa:${account}`],
      );
      await migrator.query(
        "insert into service_account_key (client_id,kid,slot,public_jwk,created_by) values ($1,$2,1,$3,'test')",
        [`sa:${account}`, pair.kid, { ...pair.jwk, kid: pair.kid }],
      );
      const at = (await pool.query<{ at: Date }>("select now() as at")).rows[0];
      if (!at) throw new Error("Missing clock");
      binding = { kind, id: pair.kid, expiresAt: at.at.getTime() + 600000 };
    }
    const principal: Principal = {
      kind: "service_account",
      id: account,
      roles: ["viewer"],
      attributes: {},
      via: "api",
      client_id: null,
    };
    const writer = await createQueryResultStore(pool).create(principal, {
      dataset,
      aqlHash: "a",
      columns: [],
    });
    const resultId = (await writer.finish("s")).id;
    try {
      const minted = await createQueryResultLinks({
        pool,
        auth: built.auth,
      }).mint(resultId, principal, binding);
      const inside = await from(app, minted.url, {}, "10.1.2.3");
      await inside.text();
      expect(inside.status).toBe(200);
      const missing = await (
        await from(app, "/api/v1/downloads/missing.csv")
      ).text();
      if (source === "narrowed") declared.source_cidrs = ["10.2.0.0/16"];
      const refused =
        source === "unreadable"
          ? await app.request(minted.url)
          : await from(
              app,
              minted.url,
              {},
              source === "outside" ? "203.0.113.9" : "10.1.2.3",
            );
      const body = await refused.text();
      expect(refused.status).toBe(404);
      expect(body).toBe(missing);
    } finally {
      await migrator.query("delete from query_result where id=$1", [resultId]);
      await migrator.query("delete from oauth_client where client_id=$1", [
        `sa:${account}`,
      ]);
      await migrator.query(
        "delete from service_account_api_key where account=$1",
        [account],
      );
      await migrator.query("delete from service_account where name=$1", [
        account,
      ]);
      built.access.serviceAccounts.delete(account);
    }
  },
);

it("bounds anonymous counter rows and stops at the address limit", async () => {
  const address = "203.0.113.77";
  const principalId = `download_address:${address}`;
  await migrator.query("delete from query_rate where principal_id=$1", [
    principalId,
  ]);
  const known = (await fresh()).csv_url;
  const clocked = new pg.Pool({
    connectionString: roleUrl("api_rw"),
    max: 1,
  });
  try {
    // PostgreSQL fixes now() at transaction start, keeping every request in one
    // real rate window even when other suites use the host for over a minute.
    await clocked.query("begin");
    const fixedWindow = createApp({
      pool,
      auth: { ...built.auth, rateLimitPool: clocked },
      logger,
      gitSha: "test",
      queries,
    });
    const before = (
      await clocked.query<{ count: number }>(
        "select count(*)::int as count from query_rate",
      )
    ).rows[0]?.count;
    for (let n = 0; n < 125; n++) {
      const refused = await from(
        fixedWindow,
        `/api/v1/downloads/${randomUUID()}.csv`,
        {},
        address,
      );
      expect(refused.status).toBe(n < 120 ? 404 : 429);
      if (n >= 120) {
        expect(await refused.json()).toMatchObject({ error: "rate_limited" });
        expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
        expect(Number(refused.headers.get("retry-after"))).toBeLessThanOrEqual(
          60,
        );
      }
    }
    // Even a known digest must not create a token counter after address admission fails.
    expect((await from(fixedWindow, known, {}, address)).status).toBe(429);
    const after = (
      await clocked.query<{ count: number }>(
        "select count(*)::int as count from query_rate",
      )
    ).rows[0]?.count;
    expect(Number(after) - Number(before)).toBeLessThanOrEqual(1);
    const counters = await clocked.query<{ count: number }>(
      "select count from query_rate where principal_id=$1",
      [principalId],
    );
    expect(counters.rows).toEqual([{ count: 126 }]);
  } finally {
    await clocked.query("rollback");
    await clocked.end();
  }
});

it("keeps anonymous downloads out of the owner's page quota", async () => {
  const session = await built.auth.api.getSession({
    headers: new Headers({ cookie }),
  });
  if (!session) throw new Error("Missing session");
  await migrator.query(
    "delete from query_rate where principal_kind='person' and principal_id=$1",
    [session.user.id],
  );
  const url = (await fresh()).csv_url;
  for (let n = 0; n < 60; n++) {
    const response = await from(app, url);
    expect(response.status).toBe(200);
    await response.text();
  }
  await pageLink();
});

it("admits and resolves downloads without borrowing the main pool", async () => {
  const mainPool = new pg.Pool({ connectionString: roleUrl("api_rw"), max: 1 });
  const isolated = createApp({
    pool: mainPool,
    auth: { ...built.auth, deadlinePool: pool },
    queries,
    logger,
    gitSha: "test",
  });
  const held = await mainPool.connect();
  const pending = from(isolated, "/api/v1/downloads/unknown.csv");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const status = await Promise.race([
      pending.then((response) => response.status),
      new Promise<number>((resolve) => {
        timer = setTimeout(() => {
          resolve(0);
        }, 1000);
      }),
    ]);
    expect(status).toBe(404);
  } finally {
    clearTimeout(timer);
    held.release();
    await pending;
    await mainPool.end();
  }
});

it("isolates anonymous counts from token checks and keeps link lookups on the token pool", async () => {
  expect(built.auth.rateLimitPool === pool).toBe(true);
  const w = await enrolled();
  const issued = await body(await w.token());
  if (typeof issued.access_token !== "string")
    throw new Error("Missing test token");
  const counterPool = new pg.Pool({
    connectionString: roleUrl("api_rw"),
    max: 1,
    connectionTimeoutMillis: 100,
  });
  const tokenPool = new pg.Pool({
    connectionString: roleUrl("api_rw"),
    max: 1,
    connectionTimeoutMillis: 100,
  });
  await tokenPool.query("select 1");
  const auth = {
    ...w.built.auth,
    rateLimitPool: counterPool,
    deadlinePool: tokenPool,
  };
  const isolated = createApp({ pool, auth, queries, logger, gitSha: "test" });
  const authenticate = createAuthenticate(auth, null);
  const protectedRoute = new Hono();
  protectedRoute.get("/", async (c) =>
    c.json(await authenticate(c, resourcesFor(auth.baseUrl).api)),
  );
  try {
    const stalled = await counterPool.connect();
    try {
      const refused = await from(isolated, "/api/v1/downloads/missing.csv");
      const checked = await from(protectedRoute, "/", {
        headers: { authorization: `Bearer ${issued.access_token}` },
      });
      expect(checked.status).toBe(200);
      expect(refused.status).toBe(503);
    } finally {
      stalled.release();
    }
    const lookupStalled = await tokenPool.connect();
    try {
      expect(
        (await from(isolated, "/api/v1/downloads/missing.csv")).status,
      ).toBe(503);
    } finally {
      lookupStalled.release();
    }
  } finally {
    await Promise.all([counterPool.end(), tokenPool.end()]);
  }
});

it("groups anonymous IPv6 download addresses by /48", async () => {
  const prefix = randomUUID().slice(0, 4);
  const bucket = `download_address:2001:0db8:${prefix}::/48`;
  try {
    for (const suffix of ["1::1", "ffff::2"]) {
      const response = await from(
        app,
        "/api/v1/downloads/missing.csv",
        {},
        `2001:db8:${prefix}:${suffix}`,
      );
      expect(response.status).toBe(404);
    }
    const counted = await pool.query(
      "select principal_id,sum(count)::int as count from query_rate where principal_id like $1 group by principal_id",
      [`download_address:2001:0db8:${prefix}:%`],
    );
    expect(counted.rows).toEqual([{ principal_id: bucket, count: 2 }]);
  } finally {
    await migrator.query("delete from query_rate where principal_id like $1", [
      `download_address:2001:0db8:${prefix}:%`,
    ]);
  }
});

it.each(["counter", "lookup"] as const)(
  "answers unavailable when the download %s fails",
  async (dependency) => {
    const minted = await fresh();
    if (dependency === "counter")
      await migrator.query("revoke insert on query_rate from api_rw");
    else await migrator.query("revoke select on query_result_link from api_rw");
    try {
      const response = await from(app, minted.csv_url);
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ error: "unavailable" });
    } finally {
      if (dependency === "counter")
        await migrator.query("grant insert on query_rate to api_rw");
      else await migrator.query("grant select on query_result_link to api_rw");
    }
  },
);

it("refuses a removed person's live link before any result audit is written", async () => {
  const cookie = await signIn(built, ["viewer"]);
  const session = await built.auth.api.getSession({
    headers: new Headers({ cookie }),
  });
  if (!session) throw new Error("Missing test session");
  const index = built.access.assignments.findIndex(
    (rule) => rule.email === session.user.email,
  );
  const rule = built.access.assignments[index];
  if (!rule) throw new Error("Missing test rule");
  const principal: Principal = {
    kind: "person",
    id: session.user.id,
    roles: ["viewer"],
    attributes: {},
    via: "browser",
    client_id: null,
  };
  const writer = await createQueryResultStore(pool).create(principal, {
    dataset,
    aqlHash: "a",
    columns: [],
  });
  const resultId = (await writer.finish("s")).id;
  const minted = await createQueryResultLinks({ pool, auth: built.auth }).mint(
    resultId,
    principal,
    { kind: "session", id: session.session.id },
  );
  const allowed = await from(app, minted.url);
  await allowed.text();
  expect(allowed.status).toBe(200);
  const before = await pool.query(
    "select count(*)::int as count from audit_event where resource_id=$1",
    [resultId],
  );
  built.access.assignments.splice(index, 1);
  await grantAccess(built.access.assignments);
  try {
    const response = await from(app, minted.url);
    const missing = await from(app, "/api/v1/downloads/missing.csv");
    expect(response.status).toBe(404);
    expect(await response.text()).toBe(await missing.text());
    expect(
      (
        await pool.query(
          "select count(*)::int as count from audit_event where resource_id=$1",
          [resultId],
        )
      ).rows,
    ).toEqual(before.rows);
  } finally {
    built.access.assignments.splice(index, 0, rule);
    await grantAccess(built.access.assignments);
    await migrator.query("delete from query_result where id=$1", [resultId]);
  }
});
