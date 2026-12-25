import { DEFAULT_UI, type Ui } from "../services/ui.js";
import type { PageCatalog } from "../access/page-catalog.js";
import { z } from "zod";
import { mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { warmAnfraFixture } from "../../test/anfra-fixture.js";
import { loadDatasetCatalog } from "../access/catalog.js";
import { createQueryService } from "../services/query.js";
import { createQueryResultStore } from "../services/query-results-store.js";
import { createRateLimiter } from "../services/rate-limit.js";
import pg from "pg";
import { randomUUID } from "node:crypto";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { createCliDatabase, cerbosUrl } from "../../test/database.js";
import { policiesBefore, START_LIMIT_MS } from "../../test/policies-before.js";
import { startPolicyCerbos } from "../../test/policy-cerbos.js";
import { logger } from "../../test/log-sink.js";
import { createAuthorizer } from "../access/authorize.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createApp } from "../app.js";
import { ANSWERED_FOR_HEADER } from "../access/reader-shape.js";
import { createPreferences } from "../services/preferences.js";
import { createSecrets } from "../services/secrets.js";
import { createAuth, sessionCookieName, type AuthDeps } from "./auth.js";
import { createLogger } from "../log.js";
import { loadSpa } from "../spa/spa.js";
import { mapTiles, storeTile, TILE_PATH } from "../../test/map-tiles.js";
import { loadAdminActions } from "./impersonation.js";
import { createAccessManagement } from "../services/access-management.js";
import { writeProjectCatalog } from "../../test/project-catalog.js";
import { seedCatalog } from "../../test/catalog-fixture.js";
import { createCatalogService } from "../services/catalog.js";
import type { createSearchService } from "../services/search.js";
import { STANDARD_LAYOUT } from "../../test/page-layouts.js";
import type { Principal } from "../access/principal.js";
import type { GoalsService } from "../services/goals.js";
import type { PageExports } from "../services/page-exports.js";
import type { PageRead } from "../services/page-read.js";
import { createPageService } from "../services/pages.js";
import { createApps } from "../services/apps.js";

let anfra: Awaited<ReturnType<typeof warmAnfraFixture>>;
let isolated: Awaited<ReturnType<typeof createCliDatabase>>;
let owner: pg.Pool;
let pool: pg.Pool;
let auditPool: pg.Pool;
let app: ReturnType<typeof createApp>;
let auth: ReturnType<typeof createAuth>;
let actor: string;
let target: string;
let actorCookie: string;
const origin = "http://localhost:3000";
const authorizer = createAuthorizer(cerbosUrl());
const anyString: unknown = expect.any(String);
function cookies(response: Response, prior = "") {
  const jar = new Map(
    prior
      .split("; ")
      .filter(Boolean)
      .map((pair) => {
        const at = pair.indexOf("=");
        return [pair.slice(0, at), pair.slice(at + 1)];
      }),
  );
  for (const cookie of response.headers.getSetCookie()) {
    const pair = cookie.split(";")[0];
    if (!pair) throw new Error("Missing cookie pair");
    const at = pair.indexOf("=");
    jar.set(pair.slice(0, at), pair.slice(at + 1));
  }
  return [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
}
const request = (
  path: string,
  cookie: string,
  method = "GET",
  body?: unknown,
) =>
  app.request(`${origin}${path}`, {
    method,
    headers: { cookie, origin, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const start = (person = target, cookie = actorCookie) =>
  request("/api/auth/impersonation/start", cookie, "POST", {
    person_id: person,
  });
async function enter() {
  const response = await start();
  expect(response.status).toBe(200);
  return cookies(response, actorCookie);
}
function buildAuth(overrides: Partial<AuthDeps> = {}) {
  const audit = createAuditLog(auditPool, pool);
  return createAuth({
    pool,
    deadlinePool: pool,
    rateLimitPool: pool,
    audit,
    logger,
    baseUrl: new URL(origin),
    secret: "x".repeat(48),
    devSignIn: true,
    trustedProxies: [],
    providers: {},
    access: { assignments: [], serviceAccounts: new Map(), apps: new Map() },
    authorizer,
    ...overrides,
  });
}
beforeAll(async () => {
  isolated = await createCliDatabase();
  owner = new pg.Pool({ connectionString: isolated.url("migrator") });
  pool = new pg.Pool({ connectionString: isolated.url("api_rw") });
  auditPool = new pg.Pool({ connectionString: isolated.url("audit_writer") });
  const audit = createAuditLog(auditPool, pool);
  auth = buildAuth();
  anfra = await warmAnfraFixture();
  const projectRoot = resolve("../../.metrics_book/state/impersonation-query");
  writeProjectCatalog(projectRoot, {
    datasets: [
      {
        name: "ecommerce_sales",
        tags: ["domain:sales"],
        template: "ecommerce@1",
      },
    ],
  });
  app = createApp({
    pool,
    auth,
    logger,
    gitSha: "test",
    queries: createQueryService({
      ui: DEFAULT_UI,
      pool,
      results: createQueryResultStore(pool),
      catalog: loadDatasetCatalog(projectRoot),
      authorizer,
      engine: anfra.engine,
      audit,
      limiter: createRateLimiter(pool),
      publicBaseUrl: new URL(origin),
    }),
    preferences: createPreferences({ pool, authorizer, audit }),
  });
}, 120000);
beforeEach(async () => {
  actor = randomUUID();
  target = randomUUID();
  for (const [id, role] of [
    [actor, "admin"],
    [target, "viewer"],
  ] as const) {
    await owner.query(
      "insert into \"user\"(id,name,email,provider,email_verified_at_sign_in) values($1,$1,$2,'dev',true)",
      [id, `${id}@example.com`],
    );
    await owner.query(
      "insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at) values($1,'dev',$2,'test',$3,now())",
      [`${id}@example.com`, [role], id],
    );
  }
  const signedIn = await request("/api/auth/dev/sign-in", "", "POST", {
    email: `${actor}@example.com`,
  });
  expect(signedIn.status).toBe(200);
  actorCookie = cookies(signedIn);
});
afterAll(async () => {
  await Promise.all([pool.end(), auditPool.end(), owner.end()]);
  await isolated.close();
  anfra.close();
});
afterEach(() => {
  rmSync(resolve("../../.metrics_book/state/impersonation-ended"), {
    recursive: true,
    force: true,
  });
});
it("creates a hard-limited adapter session and exposes only the target with both identities audited", async () => {
  const cookie = await enter();
  expect(
    (
      await owner.query(
        "select action from audit_event where principal_id=$1 and action='sign_in'",
        [`${target}@example.com`],
      )
    ).rows,
  ).toEqual([]);
  const context = await request("/api/auth/impersonation/context", cookie);
  expect(context.status).toBe(200);
  expect(await context.json()).toMatchObject({
    actor: { id: actor },
    target: { id: target },
  });
  const me = await request("/api/v1/me", cookie);
  expect(me.status).toBe(200);
  expect(await me.json()).toMatchObject({ id: target, may_admin: false });
  const { rows } = await owner.query<{
    id: string;
    started_at: Date;
    expires_at: Date;
    session_expiry: Date;
  }>(
    "select i.*,s.expires_at as session_expiry from access_impersonation i join session s on s.id=i.target_session_id where i.actor_person_id=$1",
    [actor],
  );
  expect(rows).toHaveLength(1);
  const contextRow = rows[0];
  if (!contextRow) throw new Error("Missing stored impersonation");
  expect(
    contextRow.expires_at.getTime() - contextRow.started_at.getTime(),
  ).toBeLessThanOrEqual(900000);
  expect(contextRow.session_expiry.getTime()).toBeLessThanOrEqual(
    contextRow.expires_at.getTime(),
  );
  const events = await owner.query(
    "select principal_id,actor_person_id,actor_session_id,impersonation_id from audit_event where principal_id=$1 and action='get_me'",
    [target],
  );
  expect(events.rows.length).toBeGreaterThan(0);
  expect(events.rows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        principal_id: target,
        actor_person_id: actor,
        impersonation_id: contextRow.id,
      }),
    ]),
  );
});
it("names on every answer whom it was read for: the person viewed as, then the admin again after Return", async () => {
  const readerOn = async (path: string, cookie: string) => {
    const response = await request(path, cookie);
    expect(response.status, path).toBe(200);
    return response.headers.get(ANSWERED_FOR_HEADER);
  };
  // A data answer: the numbers a tab would keep.
  const queryReader = async (cookie: string) => {
    const response = await request("/api/v1/query", cookie, "POST", {
      dataset: "ecommerce_sales",
      aql: "explore { measures { total_net_sales_excl_vat } }",
      limit: 1,
    });
    expect(response.status).toBe(200);
    return response.headers.get(ANSWERED_FOR_HEADER);
  };
  const profileOf = async (cookie: string) => {
    const body = (await (await request("/api/v1/me", cookie)).json()) as {
      kind: string;
      id: string;
      access_version: string;
    };
    // As the web app names the account it keeps answers for.
    return `${body.kind}:${body.id}:${body.access_version}`;
  };
  const admin = await profileOf(actorCookie);
  expect(admin).toMatch(new RegExp(`^person:${actor}:[0-9a-f]{16}$`));
  expect(await readerOn("/api/v1/me", actorCookie)).toBe(admin);
  expect(await queryReader(actorCookie)).toBe(admin);
  const cookie = await enter();
  const viewed = await profileOf(cookie);
  expect(viewed).toMatch(new RegExp(`^person:${target}:[0-9a-f]{16}$`));
  expect(viewed).not.toBe(admin);
  expect(await readerOn("/api/v1/me", cookie)).toBe(viewed);
  expect(await queryReader(cookie)).toBe(viewed);
  const stopped = await request(
    "/api/auth/impersonation/stop",
    cookie,
    "POST",
    {},
  );
  expect(stopped.status).toBe(200);
  expect(await readerOn("/api/v1/me", cookies(stopped, cookie))).toBe(admin);
});
describe("a policy that shows everyone the secrets", () => {
  const policies = policiesBefore({
    everything: {
      "secret.yaml": `
    - actions: [open, list, hint]
      effect: EFFECT_ALLOW
      roles: ["*"]
`,
    },
  });

  it("shows no secret while viewing as another person, under a policy that lets everyone see them", async () => {
    const projectRoot = resolve(
      "../../.metrics_book/state/impersonation-secrets",
    );
    const name = "SOURCES__SHOP__TOKEN";
    mkdirSync(resolve(projectRoot, "catalog"), { recursive: true });
    writeFileSync(
      resolve(projectRoot, "catalog/secrets.json"),
      JSON.stringify({
        secrets: [
          {
            position: 1,
            name,
            description: "Made up.",
            how_to_get: "",
            required: true,
            rotate_days: 90,
            containers: ["jobs"],
            held_by: "",
            hint_allowed: true,
            origin: "project",
            area: "pipelines",
            used_by: ["shop"],
          },
        ],
      }),
    );
    try {
      const decide = createAuthorizer(policies.url("everything"));
      const audit = createAuditLog(auditPool, pool);
      const secrets = createSecrets({
        pool,
        authorizer: decide,
        audit,
        projectRoot,
        gitSha: "a".repeat(40),
        baseUrl: new URL(origin),
      });
      const open = createApp({
        pool,
        auth,
        logger,
        gitSha: "test",
        secrets,
        preferences: createPreferences({ pool, authorizer: decide, audit }),
      });
      const read = (path: string, cookie: string) =>
        open.request(`${origin}${path}`, { headers: { cookie, origin } });
      const paths = ["/api/v1/admin/secrets", "/api/v1/admin/secrets/hints"];
      const mayOpen = async (cookie: string) => {
        const me = await read("/api/v1/me", cookie);
        expect(me.status).toBe(200);
        return ((await me.json()) as { may_open_secrets: boolean })
          .may_open_secrets;
      };
      expect(await mayOpen(actorCookie)).toBe(true);
      for (const path of paths) {
        const own = await read(path, actorCookie);
        expect(own.status, path).toBe(200);
        expect(await own.text()).toContain(name);
      }
      const viewed = await enter();
      expect(await mayOpen(viewed)).toBe(false);
      for (const path of paths) {
        const refused = await read(path, viewed);
        expect(refused.status, path).toBe(403);
        const text = await refused.text();
        expect(text).toContain("access.impersonation_read_only");
        expect(text).not.toContain(name);
      }
      // With no route in front of it the service refuses it too. The audit path of
      // someone viewing as another person takes no open_secrets row, so this is the
      // refusal of a read that cannot be recorded.
      const { rows } = await owner.query<{
        id: string;
        actor_person_id: string;
        actor_session_id: string;
        target_session_id: string;
      }>(
        "select id, actor_person_id, actor_session_id, target_session_id from access_impersonation where target_person_id = $1",
        [target],
      );
      const [context] = rows;
      if (context === undefined) throw new Error("No impersonation");
      const requestId = randomUUID();
      await expect(
        secrets.list(
          {
            kind: "person",
            id: target,
            roles: ["viewer"],
            attributes: {},
            via: "browser",
            client_id: null,
            connection: { kind: "session", id: context.target_session_id },
            impersonation: {
              id: context.id,
              actor_person_id: context.actor_person_id,
              actor_session_id: context.actor_session_id,
              expires_at: new Date(Date.now() + 60_000).toISOString(),
            },
          },
          requestId,
        ),
      ).rejects.toMatchObject({ status: 503, code: "unavailable" });
      const { rows: audited } = await owner.query(
        "select 1 from audit_event where request_id = $1",
        [requestId],
      );
      expect(audited).toEqual([]);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});
it("refuses nesting, self, missing, suspended, unassigned and policy-admin targets uniformly", async () => {
  expect((await start(actor)).status).toBe(404);
  const missing = await start("missing");
  const absent: unknown = await missing.json();
  await owner.query('update "user" set banned=true,ban_reason=$2 where id=$1', [
    target,
    "test suspension",
  ]);
  expect(await (await start()).json()).toEqual(absent);
  await owner.query(
    'update "user" set banned=false,ban_reason=null where id=$1',
    [target],
  );
  await owner.query(
    "update access_assignment set roles='{admin}' where accepted_user_id=$1",
    [target],
  );
  expect(await (await start()).json()).toEqual(absent);
  await owner.query(
    "update access_assignment set roles='{viewer}' where accepted_user_id=$1",
    [target],
  );
  const cookie = await enter();
  expect((await start(target, cookie)).status).toBe(403);
});
it("blocks target sessions, product writes and every token escape before Better Auth", async () => {
  const cookie = await enter();
  const operations = [
    ["GET", "/api/auth/list-sessions"],
    ["POST", "/api/auth/revoke-session"],
    ["POST", "/api/auth/revoke-sessions"],
    ["POST", "/api/auth/revoke-other-sessions"],
    ["POST", "/api/auth/oauth2/token"],
    ["GET", "/api/auth/oauth2/authorize"],
    ["POST", "/api/auth/device/code"],
    ["POST", "/consent"],
    ["POST", "/device"],
    ["POST", "/api/auth/dev/sign-in"],
    ["PUT", "/api/v1/me/preferences"],
    ["POST", "/api/v1/admin/access"],
    ["GET", "/api/v1/ops/jobs"],
    ["POST", "/api/v1/ops/chain"],
    // What the person sent is theirs to read, and nobody's who views as them.
    ["GET", "/api/v1/action-sends"],
    ["GET", "/api/v1/action-sends?everyone=true"],
  ];
  for (const [method, path] of operations) {
    if (!method || !path) throw new Error("Incomplete operation");
    const response = await request(
      path,
      cookie,
      method,
      method === "GET" ? undefined : {},
    );
    expect(response.status, path).toBe(403);
    expect(await response.json()).toMatchObject({
      code: "access.impersonation_read_only",
    });
  }
  expect(
    (
      await owner.query<{ count: number }>(
        "select count(*)::int as count from audit_event where principal_id=$1 and actor_person_id=$2 and decision='deny'",
        [target, actor],
      )
    ).rows[0]?.count,
  ).toBe(operations.length);
});
it("lets a view-as read the shell, refuses the home's writes and returns the admin to the home", async () => {
  const cookie = await enter();
  // The guard admits the shell read; this app mounts no pages, so the route answers 404.
  const shell = await request("/api/v1/shell", cookie);
  expect(shell.status).toBe(404);
  // And the answer cache's version, which the viewed tab checks.
  expect((await request("/api/v1/cache", cookie)).status).toBe(404);
  for (const [method, path] of [
    ["POST", "/api/v1/shell"],
    ["POST", "/api/v1/cache"],
    ["GET", "/api/v1/cache/x"],
    ["GET", "/api/v1/shell/x"],
    ["GET", "/api/v1/shellx"],
    ["POST", "/api/v1/me/recents"],
    ["PUT", "/api/v1/me/home/preferences"],
  ] as const) {
    const response = await request(
      path,
      cookie,
      method,
      method === "GET" ? undefined : {},
    );
    expect(response.status, `${method} ${path}`).toBe(403);
    expect(await response.json()).toMatchObject({
      code: "access.impersonation_read_only",
    });
  }
  expect(
    (
      await owner.query<{ resource_id: string; decision: string }>(
        `select resource_id, decision from audit_event
          where principal_id=$1 and actor_person_id=$2 and resource_id like '% /api/v1/shell'
          order by id`,
        [target, actor],
      )
    ).rows,
  ).toEqual([
    { resource_id: "GET /api/v1/shell", decision: "allow" },
    { resource_id: "POST /api/v1/shell", decision: "deny" },
    // A path below the shell is named by its area and stays refused.
    { resource_id: "GET /api/v1/shell", decision: "deny" },
  ]);
  expect(
    await (
      await request("/api/auth/impersonation/stop", cookie, "POST", {})
    ).json(),
  ).toEqual({ return_to: "/" });
});
/** An empty project catalog whose shell serves what `ui` says. */
const catalogServing = (ui: Ui): PageCatalog => ({
  shell: { groups: [], filters: [], exports: [], csv: false, ui },
  pages: [],
  actions: [],
  record_types: [],
  connections: [],
  alert_rules: [],
});
it("ends impersonation on the landing a sign-in uses when home is off", async () => {
  const stop = async (ui: Ui) => {
    const cookie = await enter();
    const gated = createApp({
      pool,
      auth,
      logger,
      gitSha: "test",
      pages: catalogServing(ui),
    });
    const response = await gated.request(
      `${origin}/api/auth/impersonation/stop`,
      {
        method: "POST",
        headers: { cookie, origin, "content-type": "application/json" },
        body: "{}",
      },
    );
    expect(response.status).toBe(200);
    // The actor's own session comes back with the answer.
    expect(response.headers.getSetCookie()).not.toEqual([]);
    return response.json();
  };
  const off = (...sections: Ui["sections"]["off"]): Ui => ({
    ...DEFAULT_UI,
    sections: { off: sections },
  });
  expect(await stop(off("home"))).toEqual({ return_to: "/catalog" });
  expect(await stop({ ...DEFAULT_UI, enabled: false })).toEqual({
    return_to: "/signed-in",
  });
});
it("ends once on the next authenticated request and Return survives an expired target cookie", async () => {
  const cookie = await enter();
  await owner.query(
    "update access_impersonation set started_at=now()-interval '16 minutes',expires_at=now()-interval '1 minute' where actor_person_id=$1",
    [actor],
  );
  await owner.query(
    "update session set expires_at=now()-interval '1 minute' where user_id=$1",
    [target],
  );
  expect((await request("/api/v1/me", cookie)).status).toBe(403);
  expect((await request("/api/v1/me", cookie)).status).toBe(403);
  const stopped = await request(
    "/api/auth/impersonation/stop",
    cookie,
    "POST",
    {},
  );
  expect(stopped.status).toBe(200);
  expect(
    await (await request("/api/v1/me", cookies(stopped, cookie))).json(),
  ).toMatchObject({ id: actor });
  expect(
    (
      await owner.query<{ count: number }>(
        "select count(*)::int as count from audit_event where actor_person_id=$1 and action='impersonation_end'",
        [actor],
      )
    ).rows[0]?.count,
  ).toBe(1);
});
it.each(["timeout", "ban", "role_change", "session_end"])(
  "keeps the shell and Return usable after %s without admitting data or writes",
  async (reason) => {
    const cookie = await enter();
    const folder = resolve("../../.metrics_book/state/impersonation-ended");
    mkdirSync(`${folder}/assets`, { recursive: true });
    const shell = "<html><body><div id='root'></div></body></html>";
    writeFileSync(`${folder}/index.html`, shell);
    writeFileSync(
      `${folder}/assets/index-a1b2c3d4.js`,
      "console.log('ready');",
    );
    const shellApp = createApp({
      pool,
      auth,
      logger,
      gitSha: "test",
      spa: loadSpa(folder),
    });
    if (reason === "timeout") {
      await owner.query(
        "update access_impersonation set started_at=now()-interval '16 minutes',expires_at=now()-interval '1 minute' where actor_person_id=$1",
        [actor],
      );
      await owner.query(
        "update session set expires_at=now()-interval '1 minute' where user_id=$1",
        [target],
      );
    } else if (reason === "ban") {
      await owner.query(
        'update "user" set banned=true,ban_reason=$2 where id=$1',
        [target, "test suspension"],
      );
    } else if (reason === "role_change") {
      await owner.query(
        "update access_assignment set roles='{admin}' where accepted_user_id=$1",
        [target],
      );
    } else {
      await owner.query("delete from session where user_id=$1", [target]);
    }
    for (const path of ["/", "/catalog", "/admin/people"]) {
      const response = await shellApp.request(`${origin}${path}`, {
        headers: { cookie },
      });
      expect(response.status, path).toBe(200);
      expect(await response.text()).toBe(shell);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    const asset = await shellApp.request(`${origin}/assets/index-a1b2c3d4.js`, {
      headers: { cookie },
    });
    expect(asset.status).toBe(200);
    expect(await asset.text()).toBe("console.log('ready');");
    const context = await request("/api/auth/impersonation/context", cookie);
    expect(context.status).toBe(200);
    expect(await context.json()).toEqual({
      ended: true,
      id: anyString,
    });
    for (const [method, path] of [
      ["GET", "/api/v1/me"],
      ["GET", "/api/v1/catalog/tree"],
      ["GET", "/api/v1/catalog/models/folders"],
      ["GET", "/api/v1/catalog/models"],
      ["GET", "/api/v1/catalog/models/fct_orders/pages"],
      ["GET", "/api/v1/search"],
      ["GET", "/api/v1/metrics/sales/values"],
      ["GET", "/api/v1/datasets/sales"],
      ["GET", "/api/v1/terms/sales"],
      ["GET", "/api/v1/lineage/sales"],
      ["GET", "/api/v1/reports"],
      ["GET", "/api/v1/reports/sales.html"],
      ["GET", "/report-frame"],
      ["GET", "/nav-frame"],
      ["GET", "/api/v1/query-results/missing.csv"],
      ["POST", "/api/v1/query"],
      ["POST", "/api/v1/metrics/sales/rows"],
      ["PUT", "/api/v1/me/preferences"],
      ["POST", "/api/auth/impersonation/start"],
      ["POST", "/"],
      ["POST", "/api/auth/impersonation/context"],
    ] as const) {
      const response = await request(
        path,
        cookie,
        method,
        method === "GET" ? undefined : {},
      );
      expect(response.status, `${method} ${path}`).toBe(403);
      expect(await response.json()).toMatchObject({
        code: "access.impersonation_read_only",
      });
    }
    const stopped = await request(
      "/api/auth/impersonation/stop",
      cookie,
      "POST",
      {},
    );
    expect(stopped.status).toBe(200);
    const returned = cookies(stopped, cookie);
    expect(
      await (await request("/api/auth/impersonation/context", returned)).json(),
    ).toBeNull();
    expect(await (await request("/api/v1/me", returned)).json()).toMatchObject({
      id: actor,
    });
  },
);
it("refuses a bearer header alongside an ended impersonation cookie on recovery routes", async () => {
  const cookie = await enter();
  await owner.query(
    "update access_impersonation set started_at=now()-interval '16 minutes',expires_at=now()-interval '1 minute' where actor_person_id=$1",
    [actor],
  );
  for (const path of ["/", "/api/auth/impersonation/context"]) {
    const response = await app.request(`${origin}${path}`, {
      headers: { cookie, authorization: "Bearer x" },
    });
    expect(response.status, path).toBe(403);
  }
});
it("refuses a bearer header on the impersonation context with or without a cookie", async () => {
  const cookie = await enter();
  for (const headers of [
    { cookie, authorization: "Bearer x" },
    { authorization: "Bearer x" },
  ]) {
    const response = await app.request(
      `${origin}/api/auth/impersonation/context`,
      { headers },
    );
    expect(response.status, Object.keys(headers).join()).toBe(403);
  }
});
it("ends immediately when either identity loses access or the target gains an admin permission", async () => {
  const cookie = await enter();
  await owner.query(
    "update access_assignment set roles='{admin}' where accepted_user_id=$1",
    [target],
  );
  expect((await request("/api/v1/me", cookie)).status).toBe(403);
  expect(
    (
      await owner.query(
        "select end_reason from access_impersonation where actor_person_id=$1",
        [actor],
      )
    ).rows,
  ).toEqual([{ end_reason: "access_revocation" }]);
});
it("never publishes cookies or a context if the transactional audit fails", async () => {
  await owner.query("revoke insert on audit_event from access_owner");
  try {
    const response = await start();
    expect(response.status).toBe(503);
    expect(response.headers.getSetCookie()).toEqual([]);
  } finally {
    await owner.query("grant insert on audit_event to access_owner");
  }
  expect(
    (
      await owner.query(
        "select id from access_impersonation where actor_person_id=$1",
        [actor],
      )
    ).rows,
  ).toEqual([]);
});
it("refuses non-browser start credentials and forged reserved events", async () => {
  const response = await app.request(`${origin}/api/auth/impersonation/start`, {
    method: "POST",
    headers: {
      authorization: "Bearer synthetic-invalid",
      origin,
      "content-type": "application/json",
    },
    body: JSON.stringify({ person_id: target }),
  });
  expect(response.status).toBe(403);
  await expect(
    pool.query("select impersonation_event($1,$2,$3)", [
      randomUUID(),
      randomUUID(),
      "{}",
    ]),
  ).rejects.toMatchObject({ code: "42501" });
});

it("serves query POST and authenticated CSV with target permissions and no bearer capability", async () => {
  const cookie = await enter();
  const result = await request("/api/v1/query", cookie, "POST", {
    dataset: "ecommerce_sales",
    aql: "explore { measures { total_net_sales_excl_vat } }",
    limit: 1,
  });
  expect(result.status).toBe(200);
  const answer = z
    .object({ result_id: z.string(), csv_url: z.string() })
    .parse(await result.json());
  expect(answer.csv_url).toBe(`/api/v1/query-results/${answer.result_id}.csv`);
  expect(
    (
      await owner.query(
        "select digest from query_result_link where result_id=$1",
        [answer.result_id],
      )
    ).rows,
  ).toEqual([]);
  const csv = await request(answer.csv_url, cookie);
  expect(csv.status).toBe(200);
  expect(await csv.text()).toContain("total_net_sales_excl_vat");
  const hidden = await request("/api/v1/query", cookie, "POST", {
    dataset: "missing",
    aql: "explore { measures { total_net_sales_excl_vat } }",
  });
  expect(hidden.status).toBe(404);
  // Its rows are not listed: the record has no place for the filters.
  for (const path of ["rows", "owner"]) {
    const closed = await request(
      `/api/v1/metrics/sales/${path}`,
      cookie,
      "POST",
      {},
    );
    expect(closed.status).toBe(403);
    expect(await closed.json()).toMatchObject({
      code: "access.impersonation_read_only",
    });
  }
  const readEvents = await owner.query<{
    actor_person_id: string;
    impersonation_id: string | null;
  }>(
    "select principal_id,actor_person_id,impersonation_id from audit_event where principal_id=$1 and action='query'",
    [target],
  );
  expect(readEvents.rows.length).toBeGreaterThan(1);
  expect(
    readEvents.rows.every(
      (row) => row.actor_person_id === actor && row.impersonation_id !== null,
    ),
  ).toBe(true);
  await request("/api/auth/impersonation/stop", cookie, "POST", {});
  expect((await request(answer.csv_url, cookie)).status).toBe(403);
});
it.each(["return", "expiry"])(
  "reads a page, its data and the goals as the person viewed, keeps the page's export, preview and read-ahead count closed, and reads none of them after %s",
  async (ending) => {
    const cookie = await enter();
    // Each service records whom the guard let through: #512 proves the page
    // read's own queries decided by Cerbos as that person and audited with both.
    const seen: { route: string; principal: Principal }[] = [];
    const pageApp = createApp({
      pool,
      auth,
      logger,
      gitSha: "test",
      pageService: {
        getPage: (principal: Principal, path: string) => {
          seen.push({ route: "get_page", principal });
          return Promise.resolve({ path });
        },
      } as unknown as ReturnType<typeof createPageService>,
      pageRead: {
        start: (principal: Principal, path: string) => {
          seen.push({ route: "read_page", principal });
          return Promise.resolve({ plan: { queries: [], refused: [], path } });
        },
      } as unknown as PageRead,
      goals: ((principal: Principal) => {
        seen.push({ route: "get_goals", principal });
        return Promise.resolve({ plans: [] });
      }) as unknown as GoalsService,
      openedPages: {
        record: (principal: Principal) => {
          seen.push({ route: "open_prefetched_page", principal });
          return Promise.resolve({ opened: true });
        },
      },
      pageExports: {
        export: (principal: Principal) => {
          seen.push({ route: "export_page", principal });
          return Promise.resolve({ format: "present" });
        },
      } as unknown as PageExports,
    });
    const send = (path: string, method = "GET", body?: unknown) =>
      pageApp.request(`${origin}${path}`, {
        method,
        headers: { cookie, origin, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const page = "/api/v1/pages/sales/overview";
    const reads = [
      [page, "GET", undefined],
      [`${page}/read`, "POST", { plan: true }],
      ["/api/v1/goals", "GET", undefined],
    ] as const;
    for (const [path, method, body] of reads)
      expect((await send(path, method, body)).status, path).toBe(200);
    expect(seen.map(({ route }) => route)).toEqual([
      "get_page",
      "read_page",
      "get_goals",
    ]);
    for (const { principal } of seen) {
      expect(principal.id).toBe(target);
      expect(principal.impersonation?.actor_person_id).toBe(actor);
    }
    const closed = [
      [`${page}/export`, "POST", { format: "present" }],
      [`${page}/preview`, "GET", undefined],
      // The router's trailing slash and an escaped letter both reach it.
      [`${page}/preview/`, "GET", undefined],
      [`${page}/previe%77`, "GET", undefined],
      [`${page}/opened`, "POST", { prefetch: randomUUID() }],
      [page, "POST", {}],
      [`${page}/read`, "PUT", {}],
      ["/api/v1/goals", "POST", {}],
      ["/api/v1/goals/2026", "GET", undefined],
    ] as const;
    for (const [path, method, body] of closed) {
      const response = await send(path, method, body);
      expect(response.status, `${method} ${path}`).toBe(403);
      expect(await response.json()).toMatchObject({
        code: "access.impersonation_read_only",
      });
    }
    expect(seen).toHaveLength(3);
    expect(
      (
        await owner.query<{ resource_id: string; decision: string }>(
          "select resource_id, decision from audit_event where principal_id=$1 and actor_person_id=$2 and action='browser_operation' order by id",
          [target, actor],
        )
      ).rows,
    ).toEqual([
      { resource_id: "GET /api/v1/pages", decision: "allow" },
      { resource_id: "POST /api/v1/pages", decision: "allow" },
      { resource_id: "GET /api/v1/goals", decision: "allow" },
      { resource_id: "POST /api/v1/pages", decision: "deny" },
      { resource_id: "GET /api/v1/pages", decision: "deny" },
      { resource_id: "GET /api/v1/pages", decision: "deny" },
      { resource_id: "GET /api/v1/pages", decision: "deny" },
      { resource_id: "POST /api/v1/pages", decision: "deny" },
      { resource_id: "POST /api/v1/pages", decision: "deny" },
      { resource_id: "PUT /api/v1/pages", decision: "deny" },
      { resource_id: "POST /api/v1/goals", decision: "deny" },
      { resource_id: "GET /api/v1/goals", decision: "deny" },
    ]);
    if (ending === "return")
      expect(
        (await request("/api/auth/impersonation/stop", cookie, "POST", {}))
          .status,
      ).toBe(200);
    else {
      await owner.query(
        "update access_impersonation set started_at=now()-interval '16 minutes',expires_at=now()-interval '1 minute' where actor_person_id=$1",
        [actor],
      );
      await owner.query(
        "update session set expires_at=now()-interval '1 minute' where user_id=$1",
        [target],
      );
    }
    for (const [path, method, body] of reads) {
      const response = await send(path, method, body);
      expect(response.status, `${ending}: ${method} ${path}`).toBe(403);
      expect(await response.json()).toMatchObject({
        code: "access.impersonation_read_only",
      });
    }
    expect(seen).toHaveLength(3);
  },
);
it("places no model and shows no build or test result to an admin viewing as a reader", async () => {
  const fixture = await seedCatalog(owner);
  try {
    const { db, id, prefix } = fixture;
    const root = `models/${prefix}`;
    for (const [model, path, unique] of [
      [id.stg, `${root}/staging/stg_orders.sql`, "stg"],
      [id.martSales, `${root}/marts/sales/fct_sales.sql`, "sales"],
    ] as const)
      await db.query(
        "update catalog_node set attrs = attrs || jsonb_build_object('path', $2::text, 'unique_id', $3::text) where id = $1",
        [model, path, `model.${prefix}.${unique}`],
      );
    const run = (
      await db.query<{ id: string }>(
        "insert into run (job, trigger, git_sha, started_at, status) values ('transform', 'manual', $1, '2100-01-01', 'passed') returning id",
        [fixture.gitSha],
      )
    ).rows[0]?.id;
    await db.query(
      `insert into run_step (run_id, name, kind, started_at, wall_ms, status)
       values ($1, 'dbt build', 'dbt_build', '2100-01-01T00:10:00Z', 1000, 'passed'),
              ($1, $2, 'dbt_model', '2100-01-01T00:01:00Z', 10, 'passed')`,
      [run, `model.${prefix}.sales`],
    );
    await db.query(
      "insert into catalog_dbt_test (id, model_id, column_name, test_name, kind, severity) values ($1, $2, null, 'not_null', 'generic', 'error')",
      [`test.${prefix}.sales_bad`, id.martSales],
    );
    await db.query(
      "insert into dbt_test_result (run_id, test_id, model_id, status, execution_ms) values ($1, $2, $3, 'fail', 5)",
      [run, `test.${prefix}.sales_bad`, id.martSales],
    );
    const metric = {
      dataset: fixture.sales,
      metric: id.netSales.slice(`metric:${fixture.sales}.`.length),
    };
    const page = (
      path: string,
      audience: PageCatalog["pages"][number]["audience"],
    ): PageCatalog["pages"][number] => ({
      path,
      title: path,
      parent: null,
      subpages: [],
      tab: path,
      subtitle: "",
      kind: "dashboard",
      layout_definition: STANDARD_LAYOUT,
      parameter: null,
      dimension: null,
      filters: [],
      exports: [],
      csv: false,
      audience,
      sections: [{ blocks: [{ kpi_tiles: { metrics: [metric] } }] }],
    });
    const catalogApp = createApp({
      pool,
      auth,
      logger,
      gitSha: "test",
      catalog: createCatalogService({
        commit: "0000000000000000000000000000000000000000",
        pool: fixture.pool,
        authorizer,
        catalog: fixture.datasetCatalog,
        // Impersonated reads are audited through the access path on this pool.
        audit: createAuditLog(auditPool, pool),
        pages: {
          shell: {
            groups: [{ name: "Book", pages: ["for_all", "for_admins"] }],
            filters: [],
            exports: [],
            csv: false,
          },
          pages: [page("for_all", "everyone"), page("for_admins", ["admin"])],
          actions: [],
          record_types: [],
          connections: [],
          alert_rules: [],
          areas: [],
        },
      }),
      // The catalog routes mount beside search; this case reads no search route.
      search: {} as ReturnType<typeof createSearchService>,
    });
    const read = async (path: string, cookie: string) => {
      const response = await catalogApp.request(`${origin}${path}`, {
        headers: { cookie, origin },
      });
      expect(response.status, path).toBe(200);
      return z
        .object({
          models: z.array(z.unknown()),
          project: z
            .object({
              model_count: z.number(),
              unplaced_count: z.number(),
              last_run_at: z.string().nullable(),
            })
            .optional(),
        })
        .parse(await response.json());
    };
    const folders = `/api/v1/catalog/models/folders?path=${encodeURIComponent(root)}`;
    const search = `/api/v1/catalog/models?q=${prefix}`;
    // The admin, as themself, sees the files and the build these reads hide.
    const own = await read(folders, actorCookie);
    expect(own.project?.model_count).toBeGreaterThan(0);
    expect(own.project?.last_run_at).not.toBeNull();
    const cookie = await enter();
    const viewing = await read(folders, cookie);
    expect(viewing.models).toEqual([]);
    expect(viewing.project).toMatchObject({
      model_count: 0,
      last_run_at: null,
    });
    expect(viewing.project?.unplaced_count).toBeGreaterThan(0);
    const listed = await read(search, cookie);
    expect(listed.models).toEqual([]);
    // The pages using a model are the viewed person's, never the admin's own.
    const pagesUsing = async (cookie: string) => {
      const name = id.martSales.slice("dbt_model:".length);
      const response = await catalogApp.request(
        `${origin}/api/v1/catalog/models/${name}/pages`,
        { headers: { cookie, origin } },
      );
      expect(response.status).toBe(200);
      return z
        .object({ pages: z.array(z.object({ path: z.string() })) })
        .parse(await response.json())
        .pages.map(({ path }) => path);
    };
    expect(await pagesUsing(actorCookie)).toEqual(["for_all", "for_admins"]);
    expect(await pagesUsing(cookie)).toEqual(["for_all"]);
    for (const body of [viewing, listed])
      expect(JSON.stringify(body)).not.toMatch(
        /fct_sales|stg_orders|sales_bad/u,
      );
  } finally {
    await fixture.remove();
  }
});
it("cannot bypass read-only by removing the original cookie, and sign-out audits the exit", async () => {
  const cookie = await enter();
  const targetOnly = cookie
    .split("; ")
    .filter((pair) => !pair.includes("admin_session="))
    .join("; ");
  expect((await request("/api/auth/list-sessions", targetOnly)).status).toBe(
    401,
  );
  const signedOut = await request("/api/auth/sign-out", cookie, "POST", {});
  expect(signedOut.status).toBe(200);
  expect((await request("/api/v1/me", cookies(signedOut, cookie))).status).toBe(
    401,
  );
  expect(
    (
      await owner.query(
        "select end_reason from access_impersonation where actor_person_id=$1",
        [actor],
      )
    ).rows,
  ).toEqual([{ end_reason: "sign_out" }]);
});
it.each([
  "actor_revoked",
  "actor_demoted",
  "target_suspended",
  "target_unassigned",
])(
  "ends for %s and permits Return when no original session remains",
  async (change) => {
    const cookie = await enter();
    if (change === "actor_revoked")
      await owner.query("delete from session where user_id=$1", [actor]);
    if (change === "actor_demoted")
      await owner.query(
        "update access_assignment set roles='{viewer}' where accepted_user_id=$1",
        [actor],
      );
    if (change === "target_suspended")
      await owner.query(
        'update "user" set banned=true,ban_reason=$2 where id=$1',
        [target, "test suspension"],
      );
    if (change === "target_unassigned")
      await owner.query(
        "update access_assignment set state='revoked',revoked_at=now() where accepted_user_id=$1",
        [target],
      );
    expect((await request("/api/v1/me", cookie)).status).toBe(403);
    const stopped = await request(
      "/api/auth/impersonation/stop",
      cookie,
      "POST",
      {},
    );
    expect(stopped.status).toBe(200);
    if (change === "actor_revoked")
      expect(await stopped.json()).toEqual({ return_to: "/sign-in" });
  },
);

const sessionRows = async () =>
  (
    await owner.query<Record<string, unknown>>(
      `select action, principal_id, session_id, resource_id from audit_event
       where action in ('sign_out', 'end_session') and principal_id = any($1)`,
      [[actor, target]],
    )
  ).rows;

it.each(["running", "over"])(
  "records the admin's own sign-out from a view that is %s, and none for the person viewed",
  async (view) => {
    const cookie = await enter();
    const own = await owner.query<{ id: string }>(
      "select id from session where user_id=$1",
      [actor],
    );
    if (view === "over")
      await owner.query(
        "update access_impersonation set started_at=now()-interval '16 minutes',expires_at=now()-interval '1 minute' where actor_person_id=$1",
        [actor],
      );
    expect(
      (await request("/api/auth/sign-out", cookie, "POST", {})).status,
    ).toBe(200);
    expect(await sessionRows()).toEqual([
      {
        action: "sign_out",
        principal_id: actor,
        session_id: own.rows[0]?.id,
        resource_id: own.rows[0]?.id,
      },
    ]);
  },
);

it("ends the view, and records no act of the person viewed, when the admin signs out without the original cookie", async () => {
  const cookie = await enter();
  const targetOnly = cookie
    .split("; ")
    .filter((pair) => !pair.includes("admin_session="))
    .join("; ");
  expect(
    (await request("/api/auth/sign-out", targetOnly, "POST", {})).status,
  ).toBe(200);
  expect(await sessionRows()).toEqual([]);
  expect(
    (
      await owner.query(
        "select end_reason from access_impersonation where actor_person_id=$1",
        [actor],
      )
    ).rows,
  ).toEqual([{ end_reason: "sign_out" }]);
});

it("ends a view under the api's own request id, never the caller's", async () => {
  const cookie = await enter();
  const chosen = randomUUID();
  const stopped = await app.request(`${origin}/api/auth/impersonation/stop`, {
    method: "POST",
    headers: {
      cookie,
      origin,
      "content-type": "application/json",
      "x-request-id": chosen,
    },
    body: "{}",
  });
  expect(stopped.status).toBe(200);
  const { rows } = await owner.query<{ request_id: string }>(
    "select request_id from audit_event where actor_person_id=$1 and action='impersonation_end'",
    [actor],
  );
  expect(rows).toEqual([{ request_id: stopped.headers.get("x-request-id") }]);
  expect(rows[0]?.request_id).not.toBe(chosen);
});

it("redacts denied download capabilities and leaves no server session after sign-out", async () => {
  const cookie = await enter();
  const token = `mb_dl_${randomUUID()}`;
  expect((await request(`/api/v1/downloads/${token}.csv`, cookie)).status).toBe(
    403,
  );
  expect(
    (
      await owner.query(
        "select resource_id from audit_event where principal_id=$1 and resource_id like $2",
        [target, `%${token}%`],
      )
    ).rows,
  ).toEqual([]);
  await owner.query(
    "update access_impersonation set started_at=now()-interval '16 minutes',expires_at=now()-interval '1 minute' where actor_person_id=$1",
    [actor],
  );
  expect((await request("/api/auth/sign-out", cookie, "POST", {})).status).toBe(
    200,
  );
  expect((await request("/api/v1/me", actorCookie)).status).toBe(401);
  expect(
    (
      await owner.query("select id from session where user_id=any($1)", [
        [actor, target],
      ])
    ).rows,
  ).toEqual([]);
});
it("records suspension's end event atomically and exactly once", async () => {
  const cookie = await enter();
  const session = await auth.api.getSession({
    headers: new Headers({ cookie: actorCookie }),
  });
  if (!session) throw new Error("Missing actor session");
  const requestId = randomUUID();
  await createAccessManagement({
    pool,
    authorizer,
    baseUrl: new URL(origin),
  }).change(
    {
      kind: "person",
      id: actor,
      roles: ["admin"],
      attributes: {},
      via: "browser",
      client_id: null,
      connection: { kind: "session", id: session.session.id },
    },
    requestId,
    { kind: "suspend", person_id: target, reason: "test" },
  );
  expect((await request("/api/v1/me", cookie)).status).toBe(403);
  expect(
    (
      await owner.query(
        "select request_id,reason from audit_event where actor_person_id=$1 and action='impersonation_end'",
        [actor],
      )
    ).rows,
  ).toEqual([{ request_id: requestId, reason: "access_revocation" }]);
});

describe("a custom admin role in the project's own policy", () => {
  const directory = resolve("../../.metrics_book/state/impersonation-custom");
  let policyCerbos: ReturnType<typeof startPolicyCerbos>;
  beforeAll(() => {
    mkdirSync(`${directory}/access/policies`, { recursive: true });
    writeFileSync(
      `${directory}/access/policies/admin.yaml`,
      `apiVersion: api.cerbos.dev/v1
resourcePolicy:
  resource: admin
  version: default
  rules:
    - actions: [impersonate]
      effect: EFFECT_ALLOW
      roles: [admin]
    - actions: [custom_review]
      effect: EFFECT_ALLOW
      roles: [custom_administrator]
      condition:
        match:
          expr: request.resource.id == 'audit_event'
`,
    );
    policyCerbos = startPolicyCerbos({
      policies: `${directory}/access/policies`,
      adminReload: true,
      cpus: 0.5,
    });
  }, START_LIMIT_MS);
  afterAll(() => {
    policyCerbos.close();
  });

  it("excludes a custom admin action even when its resource-dependent grant denies the access resource", async () => {
    const cerbos = createAuthorizer(policyCerbos.url);
    const person = {
      kind: "person" as const,
      id: target,
      roles: ["custom_administrator"],
      attributes: {},
      via: "browser" as const,
      client_id: null,
      // In a browser of their own, so no assistant's ceiling is asked for.
      connection: { kind: "session" as const, id: "custom-policy-session" },
    };
    for (let attempt = 0; ; attempt++) {
      try {
        await cerbos.authorize(person, "custom_review", [
          { kind: "admin", id: "access", attr: {} },
        ]);
        break;
      } catch (error) {
        if (attempt === 30) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    expect(
      await cerbos.authorize(person, "custom_review", [
        { kind: "admin", id: "access", attr: {} },
      ]),
    ).toEqual([false]);
    const customAuth = createAuth({
      pool,
      deadlinePool: pool,
      rateLimitPool: pool,
      audit: createAuditLog(auditPool, pool),
      logger,
      baseUrl: new URL(origin),
      secret: "x".repeat(48),
      devSignIn: true,
      trustedProxies: [],
      providers: {},
      access: { assignments: [], serviceAccounts: new Map(), apps: new Map() },
      authorizer: cerbos,
      adminActions: () => loadAdminActions(directory),
    });
    const customApp = createApp({
      pool,
      auth: customAuth,
      logger,
      gitSha: "test",
    });
    await owner.query(
      "update access_assignment set roles='{custom_administrator}' where accepted_user_id=$1",
      [target],
    );
    const response = await customApp.request(
      `${origin}/api/auth/impersonation/start`,
      {
        method: "POST",
        headers: {
          cookie: actorCookie,
          origin,
          "content-type": "application/json",
        },
        body: JSON.stringify({ person_id: target }),
      },
    );
    expect(response.status).toBe(404);
    await owner.query(
      "update access_assignment set roles='{viewer}' where accepted_user_id=$1",
      [target],
    );
    const entered = await customApp.request(
      `${origin}/api/auth/impersonation/start`,
      {
        method: "POST",
        headers: {
          cookie: actorCookie,
          origin,
          "content-type": "application/json",
        },
        body: JSON.stringify({ person_id: target }),
      },
    );
    expect(entered.status).toBe(200);
    const impersonated = cookies(entered, actorCookie);
    const policyFile = `${directory}/access/policies/admin.yaml`;
    writeFileSync(
      policyFile,
      readFileSync(policyFile, "utf8") +
        `    - actions: [later_review]
      effect: EFFECT_ALLOW
      roles: [viewer]
      condition:
        match:
          expr: request.resource.id == 'audit_event'
`,
    );
    // inotify events do not cross Docker Desktop's bind mounts, so a host
    // write never reaches Cerbos's file watcher: reload explicitly.
    await policyCerbos.reload();
    await vi.waitFor(
      async () => {
        expect(
          await cerbos.authorize(
            { ...person, roles: ["viewer"] },
            "later_review",
            [{ kind: "admin", id: "audit_event", attr: {} }],
          ),
        ).toEqual([true]);
      },
      { timeout: 10000, interval: 100 },
    );
    expect(
      (
        await customApp.request(`${origin}/api/v1/me`, {
          headers: { cookie: impersonated },
        })
      ).status,
    ).toBe(403);
    const ended = await customApp.request(
      `${origin}/api/auth/impersonation/context`,
      {
        headers: { cookie: impersonated },
      },
    );
    expect(await ended.json()).toEqual({ ended: true, id: anyString });
  });
});

const COOKIE_VARIANTS = [
  "space",
  "tab",
  "quoted",
  "case",
  "valid_first",
  "valid_last",
] as const;
it.each(COOKIE_VARIANTS)(
  "refuses unguarded target sessions on all control routes with %s cookies",
  async (variant) => {
    const cookie = await enter();
    const pair = cookie
      .split("; ")
      .find((value) => value.startsWith(`${sessionCookieName(auth)}=`));
    if (!pair) throw new Error("Missing target cookie");
    const name = sessionCookieName(auth);
    const value = pair.slice(name.length + 1);
    const variants = {
      space: `${name} =${value}`,
      tab: `${name}\t = \t${value}`,
      quoted: `${name} = "${value}"`,
      case: `${name.toUpperCase()} =${value}`,
      valid_first: `${name} =${value}; ${name}=invalid`,
      valid_last: `${name}=invalid; ${name} =${value}`,
    };
    for (const [method, path] of [
      ["GET", "/api/auth/list-sessions"],
      ["POST", "/api/auth/revoke-session"],
      ["POST", "/api/auth/revoke-sessions"],
      ["POST", "/api/auth/revoke-other-sessions"],
      ["POST", "/consent"],
      ["POST", "/device"],
    ] as const) {
      const response = await request(
        path,
        variants[variant],
        method,
        method === "GET"
          ? undefined
          : {
              user_code: "ABCD-EFGH",
              decision: "approve",
              token: "synthetic-real-session",
            },
      );
      if (response.status === 303)
        expect(response.headers.get("location")).toMatch(/^\/sign-in\?/);
      else expect([401, 403], `${variant} ${path}`).toContain(response.status);
    }
    expect(
      (await auth.api.getSession({
        headers: new Headers({ cookie: pair }),
      })) === null,
    ).toBe(true);
  },
);
it("retains both audit identities when the original cookie names are padded and quoted", async () => {
  const cookie = (await enter())
    .split("; ")
    .map((pair) => {
      const index = pair.indexOf("=");
      return `${pair.slice(0, index)} = "${pair.slice(index + 1)}"`;
    })
    .join("; ");
  const response = await request("/api/v1/me", cookie);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ id: target });
  expect(
    (
      await owner.query(
        "select actor_person_id from audit_event where principal_id=$1 and action='get_me'",
        [target],
      )
    ).rows,
  ).toEqual(expect.arrayContaining([{ actor_person_id: actor }]));
});
it.each(["stop", "sign-out"])(
  "keeps %s usable with anonymous access enabled",
  async (exit) => {
    const anonymousAuth = buildAuth({
      anonymous: { version: 1, roles: ["viewer"] },
    });
    const anonymousApp = createApp({
      pool,
      auth: anonymousAuth,
      logger,
      gitSha: "test",
    });
    await anonymousApp.authenticate.ready;
    try {
      const entered = await anonymousApp.request(
        `${origin}/api/auth/impersonation/start`,
        {
          method: "POST",
          headers: {
            cookie: actorCookie,
            origin,
            "content-type": "application/json",
          },
          body: JSON.stringify({ person_id: target }),
        },
      );
      expect(entered.status).toBe(200);
      const cookie = cookies(entered, actorCookie);
      const path =
        exit === "stop" ? "/api/auth/impersonation/stop" : "/api/auth/sign-out";
      const ended = await anonymousApp.request(`${origin}${path}`, {
        method: "POST",
        headers: { cookie, origin, "content-type": "application/json" },
        body: "{}",
      });
      expect(ended.status).toBe(200);
      expect(
        (
          await owner.query(
            "select end_reason from access_impersonation where actor_person_id=$1",
            [actor],
          )
        ).rows,
      ).toEqual([{ end_reason: exit === "stop" ? "return" : "sign_out" }]);
    } finally {
      anonymousApp.authenticate.close();
    }
  },
);
it("does no impersonation SQL for ordinary session or unrelated cookies", async () => {
  await owner.query("revoke select on access_impersonation from api_rw");
  try {
    expect((await request("/api/v1/me", actorCookie)).status).toBe(200);
    expect((await request("/sign-in", "theme=light")).status).toBe(200);
  } finally {
    await owner.query("grant select on access_impersonation to api_rw");
  }
});
it("does not take the access state lock for valid impersonated reads", async () => {
  const cookie = await enter();
  const bounded = new pg.Pool({
    connectionString: isolated.url("api_rw"),
    options: "-c statement_timeout=1000",
  });
  const readAuth = buildAuth({ pool: bounded, deadlinePool: bounded });
  const readApp = createApp({
    pool: bounded,
    auth: readAuth,
    logger,
    gitSha: "test",
    preferences: createPreferences({
      pool: bounded,
      authorizer,
      audit: createAuditLog(auditPool, bounded),
    }),
  });
  const lock = await owner.connect();
  try {
    await lock.query("begin");
    await lock.query("select lock_access_state()");
    expect(
      (await readApp.request(`${origin}/api/v1/me`, { headers: { cookie } }))
        .status,
    ).toBe(200);
  } finally {
    await lock.query("rollback");
    lock.release();
    await bounded.end();
  }
});
it("refuses a missing start cookie without looking up the string null", async () => {
  await owner.query("revoke select on session from api_rw");
  try {
    expect((await start(target, "")).status).toBe(401);
  } finally {
    await owner.query("grant select on session to api_rw");
  }
});
it("preserves the cause of a refused-start audit failure", async () => {
  await owner.query("revoke insert on audit_event from access_owner");
  try {
    await expect(
      auth.api.impersonationStart({
        headers: new Headers({ cookie: actorCookie, origin }),
        body: { person_id: actor },
      }),
    ).rejects.toMatchObject({
      status: "SERVICE_UNAVAILABLE",
      cause: { code: "42501" },
    });
  } finally {
    await owner.query("grant insert on audit_event to access_owner");
  }
});
it("logs unexpected start failures without returning database details", async () => {
  const lines: string[] = [];
  const failedApp = createApp({
    pool,
    auth: buildAuth({
      logger: createLogger("error", (line) => lines.push(line)),
    }),
    logger,
    gitSha: "test",
  });
  const control = await owner.connect();
  await control.query("begin");
  await control.query("set local role access_owner");
  await control.query(
    "revoke execute on function impersonation_start(text,text,uuid) from api_rw",
  );
  await control.query("commit");
  try {
    const response = await failedApp.request(
      `${origin}/api/auth/impersonation/start`,
      {
        method: "POST",
        headers: {
          cookie: actorCookie,
          origin,
          "content-type": "application/json",
        },
        body: JSON.stringify({ person_id: target }),
      },
    );
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("permission denied");
    expect(
      lines.map(
        (line) => z.object({ msg: z.string() }).parse(JSON.parse(line)).msg,
      ),
    ).toContain("Impersonation start failed");
  } finally {
    await control.query("begin");
    await control.query("set local role access_owner");
    await control.query(
      "grant execute on function impersonation_start(text,text,uuid) to api_rw",
    );
    await control.query("commit");
    control.release();
  }
});

it.each(["/api/auth/impersonation/stop", "/api/auth/sign-out"])(
  "bounds bodies before the anonymous-safe control exit %s",
  async (path) => {
    const cookie = await enter();
    const response = await app.request(`${origin}${path}`, {
      method: "POST",
      headers: { cookie, origin, "content-type": "application/json" },
      body: JSON.stringify({ padding: "x".repeat(1024 * 1024) }),
    });
    expect(response.status).toBe(413);
    expect(
      (
        await owner.query(
          "select ended_at from access_impersonation where actor_person_id=$1",
          [actor],
        )
      ).rows,
    ).toEqual([{ ended_at: null }]);
  },
);

it.each([false, true])(
  "serves protected static assets during impersonation without data admission with anonymous=%s",
  async (anonymous) => {
    const cookie = await enter();
    const folder = resolve("../../.metrics_book/state/impersonation-static");
    mkdirSync(`${folder}/assets`, { recursive: true });
    writeFileSync(`${folder}/index.html`, "<html></html>");
    writeFileSync(
      `${folder}/assets/index-a1b2c3d4.js`,
      "console.log('ready');",
    );
    writeFileSync(`${folder}/assets/index-a1b2c3d4.css`, "body { margin: 0; }");
    const staticAuth = anonymous
      ? buildAuth({ anonymous: { version: 1, roles: ["viewer"] } })
      : auth;
    const staticApp = createApp({
      pool,
      auth: staticAuth,
      logger,
      gitSha: "test",
      spa: loadSpa(folder),
    });
    await staticApp.authenticate.ready;
    await owner.query("revoke select on access_impersonation from api_rw");
    try {
      for (const extension of ["js", "css"]) {
        const response = await staticApp.request(
          `${origin}/assets/index-a1b2c3d4.${extension}`,
          { headers: { cookie } },
        );
        expect(response.status).toBe(200);
        expect((await response.text()).length).toBeGreaterThan(0);
      }
      if (anonymous) {
        const bearer = await staticApp.request(
          `${origin}/assets/index-a1b2c3d4.js`,
          { headers: { cookie, authorization: "" } },
        );
        expect(bearer.status).toBe(401);
      }
      expect(
        (await auth.api.getSession({ headers: new Headers({ cookie }) })) ===
          null,
      ).toBe(true);
    } finally {
      await owner.query("grant select on access_impersonation to api_rw");
      staticApp.authenticate.close();
    }
    expect(
      (
        await owner.query(
          "select id from audit_event where principal_id=$1 and action='browser_operation'",
          [target],
        )
      ).rows,
    ).toEqual([]);
  },
);
it("reads the street map during impersonation, recording the index and no tile", async () => {
  await storeTile(owner);
  const cookie = await enter();
  const mapApp = createApp({
    pool,
    auth,
    logger,
    gitSha: "test",
    mapTiles: mapTiles(pool),
  });
  const get = (path: string, headers: Record<string, string>, method = "GET") =>
    mapApp.request(`${origin}${path}`, {
      method,
      headers: { origin, ...headers },
    });
  const operations = async () =>
    (
      await owner.query<{ resource_id: string; decision: string }>(
        "select resource_id, decision from audit_event where principal_id=$1 and action='browser_operation' order by id",
        [target],
      )
    ).rows;
  expect((await get("/api/v1/map-tiles", { cookie })).status).toBe(200);
  const recorded = [
    { resource_id: "GET /api/v1/map-tiles", decision: "allow" },
  ];
  expect(await operations()).toEqual(recorded);
  expect((await get(TILE_PATH, { cookie })).status).toBe(200);
  expect(await operations()).toEqual(recorded);
  // A bearer token beside the cookie and a write stay refused and recorded.
  expect(
    (await get(TILE_PATH, { cookie, authorization: "Bearer junk" })).status,
  ).toBe(403);
  expect((await get(TILE_PATH, { cookie }, "POST")).status).toBe(403);
  expect(await operations()).toEqual([
    ...recorded,
    { resource_id: "GET /api/v1/map-tiles", decision: "deny" },
    { resource_id: "POST /api/v1/map-tiles", decision: "deny" },
  ]);
  // Ended, the cookie reads no tile.
  await owner.query("delete from session where user_id=$1", [target]);
  expect((await get(TILE_PATH, { cookie })).status).toBe(403);
});
it("audits unexpected policy loading failures with both identities", async () => {
  const cookie = await enter();
  const folder = resolve(
    "../../.metrics_book/state/impersonation-invalid-policy",
  );
  mkdirSync(`${folder}/access/policies`, { recursive: true });
  writeFileSync(`${folder}/access/policies/broken.yaml`, "resourcePolicy: [");
  const failedApp = createApp({
    pool,
    auth: buildAuth({ adminActions: () => loadAdminActions(folder) }),
    logger,
    gitSha: "test",
  });
  const response = await failedApp.request(`${origin}/api/v1/me`, {
    headers: { cookie },
  });
  expect(response.status).toBe(503);
  expect(
    (
      await owner.query(
        "select principal_id,actor_person_id,decision,status from audit_event where principal_id=$1 and action='browser_context'",
        [target],
      )
    ).rows,
  ).toEqual([
    {
      principal_id: target,
      actor_person_id: actor,
      decision: "deny",
      status: "error",
    },
  ]);
});
it("takes no view from cookies a sibling host planted ahead of the admin's own", async () => {
  const seenAs = async (cookie: string) => {
    const [me, context] = [
      await request("/api/v1/me", cookie),
      await request("/api/auth/impersonation/context", cookie),
    ];
    return {
      id: ((await me.json()) as { id?: string }).id,
      viewing: await context.json(),
    };
  };
  const viewing = await enter();
  expect((await seenAs(viewing)).id).toBe(target);
  // The view's cookies are real and signed; only their names are not ours.
  const planted = viewing
    .split("; ")
    .map((pair) => `\u00a0${pair}`)
    .join("; ");
  expect(planted).toContain("admin_session=");
  const own = await request("/api/auth/dev/sign-in", "", "POST", {
    email: `${actor}@example.com`,
  });
  expect(await seenAs(`${planted}; ${cookies(own)}`)).toEqual({
    id: actor,
    viewing: null,
  });
  expect((await request("/api/v1/me", planted)).status).toBe(401);
});
it("opens no app while viewing as someone: no token, no app in the shell and none in the page's policy", async () => {
  const purchasing = {
    name: "purchasing",
    label: "Purchasing",
    owner: "supply@example.com",
    contract: "trial-1",
    origin: "https://purchasing.example.com",
    permissions: { see_orders: { label: "See orders", roles: ["viewer"] } },
    screens: {
      orders: { label: "Orders", path: "/orders", permission: "see_orders" },
    },
  };
  const pages: PageCatalog = {
    shell: {
      groups: [{ name: "Supply", pages: [] }],
      filters: [],
      exports: [],
      csv: true,
    },
    placed_apps: [[{ app: "purchasing" }]],
    pages: [],
    actions: [],
    record_types: [],
    connections: [],
    alert_rules: [],
    apps: [purchasing],
  };
  const audit = createAuditLog(auditPool, pool);
  const withApps = createApp({
    pool,
    auth,
    logger,
    gitSha: "test",
    pages,
    spa: {
      index: new TextEncoder().encode("<!doctype html><html></html>"),
      assets: new Map(),
    },
    apps: createApps({
      apps: [purchasing],
      authorizer,
      audit,
      pool,
      sign: (body) => auth.api.signAppToken({ body }),
      limiter: { take: () => Promise.resolve({ allowed: true }) },
    }),
    pageService: createPageService({
      pages,
      pool,
      authorizer,
      catalog: { names: () => [], attributes: () => Promise.resolve(null) },
      catalogService: {} as Parameters<
        typeof createPageService
      >[0]["catalogService"],
      audit,
    }),
  });
  const seen = async (cookie: string, person: string) => {
    const send = (path: string, init: RequestInit = {}) =>
      withApps.request(`${origin}${path}`, {
        ...init,
        headers: { cookie, origin, "content-type": "application/json" },
      });
    const [page, shell, token] = [
      await send("/apps/purchasing/orders"),
      await send("/api/v1/shell"),
      await send("/api/v1/apps/purchasing/token", {
        method: "POST",
        body: JSON.stringify({
          person,
          origin: purchasing.origin,
          visit: randomUUID(),
        }),
      }),
    ];
    return {
      page: page.status,
      framed: page.headers
        .get("content-security-policy")
        ?.includes(purchasing.origin),
      shell: shell.status,
      shown: (await shell.text()).includes("purchasing"),
      token: token.status,
    };
  };
  // The person themselves has all three.
  const own = await request("/api/auth/dev/sign-in", "", "POST", {
    email: `${target}@example.com`,
  });
  expect(await seen(cookies(own), target)).toEqual({
    page: 200,
    framed: true,
    shell: 200,
    shown: true,
    token: 200,
  });
  const cookie = await enter();
  for (const person of [target, actor])
    expect(await seen(cookie, person)).toEqual({
      page: 200,
      framed: false,
      shell: 200,
      shown: false,
      token: 403,
    });
});
