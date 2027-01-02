import { DEFAULT_UI } from "../services/ui.js";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { z } from "zod";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  authorizer as cerbos,
  BASE,
  build,
  from,
  migrator,
  pool,
  signIn,
} from "../../test/service-account.js";
import { roleUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import { datasetAttributes } from "../../test/project-catalog.js";
import {
  INSERT_QUALITY_SCORE,
  qualityCheck,
  qualityValues,
} from "../../test/quality-fixture.js";
import { createApp } from "../app.js";
import type { Authorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import { apiKeyRuntime } from "../auth/api-keys.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createHome } from "../services/home.js";
import { createTargetResolver } from "../services/pins.js";
import { createQualityService } from "../services/quality.js";
import {
  createRateLimiter,
  RECENT_VISIT_RATE_LIMIT,
} from "../services/rate-limit.js";
import { createRecents } from "../services/recents.js";
import { createTeamCuration } from "../services/team-curation.js";

/*
 * The home's personal parts (docs/specs/2026-11-30-catalog-filters-and-home.md,
 * H1, H3 and H4): recent_visit and home_preference belong to one person, are
 * written only by their own browser or mb-cli sign-in, never during an
 * impersonation, and the home shows only what the catalog shows them.
 */
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const audit = createAuditLog(auditPool, pool);
const tag = randomUUID().slice(0, 8);
const visible = `hm_vis_${tag}`;
const hidden = `hm_hid_${tag}`;
// Decides like Cerbos would for a project whose `hidden` dataset nobody may see,
// and whose `visible` dataset a person in `revoked` has lost.
const revoked = new Set<string>();
const authorizer: Authorizer = {
  hasAdminPermission: () => Promise.resolve(false),
  authorize: (principal, _action, resources) =>
    Promise.resolve(
      resources.map(
        ({ id }) =>
          id !== hidden && !(id === visible && revoked.has(principal.id)),
      ),
    ),
};
const catalog = {
  names: () => [visible, hidden],
  attributes: () => Promise.resolve(datasetAttributes([])),
};
const resolve = createTargetResolver({
  ui: DEFAULT_UI,
  pool,
  authorizer,
  catalog,
  reports: new Map(),
  linkPages: () =>
    Promise.resolve([{ path: "sales/overview", title: "Sales overview" }]),
});
const recents = createRecents({
  pool,
  audit,
  resolve,
  limiter: createRateLimiter(pool),
});
const quality = createQualityService({
  pool,
  authorizer,
  catalog,
  pages: {
    shell: { groups: [], filters: [], exports: [], csv: true },
    pages: [],
  },
  audit,
});
/** The metrics whose inputs the catalog reads as behind, per test. */
let behind: string[] = [];
const homeOf = (log = audit) =>
  createHome({
    pool,
    audit: log,
    recents: createRecents({
      pool,
      audit: log,
      resolve,
      limiter: createRateLimiter(pool),
    }),
    resolve,
    catalog: {
      metricsBehind: (_principal, names) =>
        Promise.resolve(names.filter((name) => behind.includes(name))),
    },
    quality,
  });
const home = homeOf();
const built = build([]);
const app = createApp({
  pool,
  auth: built.auth,
  logger,
  gitSha: "home",
  teamCuration: createTeamCuration({
    ui: DEFAULT_UI,
    teams: [],
    pool,
    authorizer: cerbos,
    baseUrl: new URL(BASE),
    catalog: { names: () => [], attributes: () => Promise.resolve(null) },
    reports: new Map(),
  }),
  recents,
  home,
  apiKeys: apiKeyRuntime(pool),
});

const revenue = `${visible}.revenue`;
const orders = `${visible}.orders`;
const untested = `${visible}.untested`;
const margin = `${hidden}.margin`;
const nodes = [revenue, orders, untested, margin];
beforeAll(async () => {
  for (const key of nodes) {
    const [dataset = "", name = ""] = key.split(".");
    await migrator.query(
      `insert into catalog_node(id,kind,layer,name,label,dataset,datasets)
       values ($1,'metric','semantic',$2,initcap($2),$3,array[$3])`,
      [`metric:${key}`, name, dataset],
    );
  }
  const tests = (earned: number, detail: string) => [
    qualityCheck("tests_pass", 15, earned, {
      dimension: "tests",
      who: "measured",
      detail,
    }),
  ];
  for (const [key, checks] of [
    [revenue, tests(0.5, "1 of 2 tests passing")],
    [orders, tests(1, "2 of 2 tests passing")],
    [untested, tests(0, "no tests ran")],
    [margin, tests(0, "0 of 1 tests passing")],
  ] as const)
    await migrator.query(
      INSERT_QUALITY_SCORE,
      qualityValues({ kind: "metric", key, weight: 1, score: 50, checks }),
    );
});
afterAll(async () => {
  await migrator.query("delete from catalog_node where id = any($1)", [
    nodes.map((key) => `metric:${key}`),
  ]);
  await migrator.query(
    "delete from quality_score where resource_kind='metric' and resource_key = any($1)",
    [nodes],
  );
  await migrator.query("delete from metric_owner where metric_key = any($1)", [
    nodes,
  ]);
  await auditPool.end();
});

type Sign = { cookie: string; id: string; email: string; principal: Principal };
async function person(): Promise<Sign> {
  const cookie = await signIn(built, ["viewer"]);
  const session = await built.auth.api.getSession({
    headers: new Headers({ cookie }),
  });
  if (!session) throw new Error("Missing person");
  return {
    cookie,
    id: session.user.id,
    email: session.user.email,
    principal: {
      kind: "person",
      id: session.user.id,
      roles: ["viewer"],
      attributes: {},
      via: "browser",
      client_id: null,
    },
  };
}
function call(
  who: Sign | null,
  method: string,
  path: string,
  body?: unknown,
  origin = BASE,
) {
  return from(app, `/api/v1/me/${path}`, {
    method,
    headers: {
      ...(who === null ? {} : { cookie: who.cookie }),
      origin,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
const visit = (who: Sign, kind: string, target: string, origin = BASE) =>
  call(who, "POST", "recents", { kind, target }, origin);
async function ok(response: Response) {
  const body: unknown = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(200);
  return body as Record<string, unknown>;
}
async function refused(response: Response, status: number, code: string) {
  const body = z
    .object({ error: z.string() })
    .loose()
    .parse(await response.json());
  expect(response.status, JSON.stringify(body)).toBe(status);
  expect(body.error).toBe(code);
  return body;
}
const ownHome = z.object({
  sections: z.array(z.unknown()),
  fallback: z.boolean(),
  attention: z.array(z.string()),
  recent: z
    .object({
      items: z.array(
        z.object({
          kind: z.string(),
          target: z.string(),
          label: z.string(),
          href: z.string(),
          at: z.string(),
        }),
      ),
    })
    .nullable(),
  health: z
    .object({
      count: z.number(),
      items: z.array(
        z.object({
          metric: z.string(),
          label: z.string(),
          href: z.string(),
          behind: z.boolean(),
          tests_failing: z.boolean(),
        }),
      ),
    })
    .nullable(),
});
const readHome = async (who: Sign) =>
  ownHome.parse(await ok(await call(who, "GET", "home")));
const stored = async (who: Sign) =>
  (
    await migrator.query<{ kind: string; target: string }>(
      "select kind, target from recent_visit where user_id=$1 order by at desc, kind, target",
      [who.id],
    )
  ).rows;
const own = (who: Sign, ...keys: string[]) =>
  Promise.all(
    keys.map((key) =>
      migrator.query(
        `insert into metric_owner (metric_key, email, assigned_by) values ($1, public.access_fold($2), 'test')
         on conflict (metric_key) do update set email = excluded.email`,
        [key, who.email],
      ),
    ),
  );

it("requires a credential on the home and its writes", async () => {
  for (const [method, path] of [
    ["GET", "home"],
    ["POST", "recents"],
    ["PUT", "home/preferences"],
  ] as const)
    expect(
      (await call(null, method, path, method === "GET" ? undefined : {}))
        .status,
      `${method} ${path}`,
    ).toBe(401);
});

it("records a visit once per target, newest first, and keeps 30", async () => {
  const me = await person();
  await ok(await visit(me, "metric", revenue));
  await ok(await visit(me, "page", "sales/overview"));
  await ok(await visit(me, "dataset", visible));
  // A second visit moves the target to the top, with no new row.
  await ok(await visit(me, "metric", revenue));
  expect(await stored(me)).toEqual([
    { kind: "metric", target: revenue },
    { kind: "dataset", target: visible },
    { kind: "page", target: "sales/overview" },
  ]);
  const read = await readHome(me);
  expect(read.recent?.items).toEqual([
    {
      kind: "metric",
      target: revenue,
      label: "Revenue",
      href: `/catalog/metrics/${visible}/revenue`,
      at: expect.any(String) as unknown,
    },
    {
      kind: "dataset",
      target: visible,
      label: visible,
      href: `/catalog/datasets/${visible}`,
      at: expect.any(String) as unknown,
    },
    {
      kind: "page",
      target: "sales/overview",
      label: "Sales overview",
      href: "/pages/sales/overview",
      at: expect.any(String) as unknown,
    },
  ]);
  // A burst of visits cannot grow the table past 30 rows.
  for (let index = 0; index < 40; index += 1)
    await ok(await visit(me, "model", `burst_${String(index)}`));
  const kept = await stored(me);
  expect(kept).toHaveLength(30);
  expect(kept[0]).toEqual({ kind: "model", target: "burst_39" });
  expect(kept.some(({ kind }) => kind !== "model")).toBe(false);
  // Gone targets stay out of the answer; the home shows at most 8.
  expect((await readHome(me)).recent?.items).toEqual([]);
});

it("answers every visit the table keeps, for the navigation's pages among them", async () => {
  const me = await person();
  await ok(await visit(me, "page", "sales/overview"));
  const many = Array.from(
    { length: 12 },
    (_, index) => `${visible}.visited_${String(index)}`,
  );
  await migrator.query(
    `insert into catalog_node(id,kind,layer,name,label,dataset,datasets)
     select 'metric:' || key, 'metric', 'semantic', split_part(key, '.', 2), null, $2, array[$2]
       from unnest($1::text[]) key`,
    [many, visible],
  );
  try {
    for (const key of many) await ok(await visit(me, "metric", key));
    const items = (await readHome(me)).recent?.items ?? [];
    expect(items).toHaveLength(13);
    expect(items.at(-1)?.target).toBe("sales/overview");
  } finally {
    await migrator.query("delete from catalog_node where id = any($1)", [
      many.map((key) => `metric:${key}`),
    ]);
  }
});

it("refuses a visit past 120 a minute with recents.rate_limited", async () => {
  const me = await person();
  // The limiter counts in windows on the database clock's whole minutes. A
  // burst that straddles a minute's end starts a fresh count, so the burst
  // starts with at least half a minute left and sends its visits at once.
  const { rows } = await pool.query<{ left: string }>(
    "select $1::int - extract(epoch from now()) % $1::int as left",
    [RECENT_VISIT_RATE_LIMIT.windowSeconds],
  );
  const left = Number(rows[0]?.left);
  if (left < 30)
    await new Promise((settle) => setTimeout(settle, (left + 0.5) * 1000));
  for (const response of await Promise.all(
    Array.from({ length: 120 }, (_, index) =>
      visit(me, "term", `rate_${String(index)}`),
    ),
  ))
    await ok(response);
  const body = await refused(
    await visit(me, "term", "one_more"),
    429,
    "recents.rate_limited",
  );
  expect(body).toMatchObject({ field: "recents", value: 120 });
  expect(await stored(me)).toHaveLength(30);
  expect((await stored(me)).some(({ target }) => target === "one_more")).toBe(
    false,
  );
});

it("refuses a target that breaks its kind's rule, and stores nothing", async () => {
  const me = await person();
  await refused(await visit(me, "metric", "no-dot"), 400, "invalid_body");
  // A kind outside the list is refused by the request's shape, before the database.
  await refused(await visit(me, "view", randomUUID()), 400, "invalid_input");
  await refused(await visit(me, "page", "../admin"), 400, "invalid_body");
  expect(await stored(me)).toEqual([]);
});

it("shows only what the person may see now, and never another person's visits", async () => {
  const me = await person();
  const other = await person();
  await migrator.query(
    `insert into recent_visit(user_id,kind,target,at) values
       ($1,'metric',$2,now()),($1,'metric',$3,now()-interval '1 minute'),
       ($1,'metric',$4,now()-interval '2 minutes'),($1,'page','sales/old',now()-interval '3 minutes')`,
    [me.id, margin, `${visible}.gone`, orders],
  );
  await ok(await visit(other, "metric", revenue));
  // A hidden metric, a removed one and a removed page answer like nothing.
  expect(
    (await readHome(me)).recent?.items.map(({ target }) => target),
  ).toEqual([orders]);
  expect(
    (await readHome(other)).recent?.items.map(({ target }) => target),
  ).toEqual([revenue]);
});

it("leaves out a visit once the person loses the right to read it, and keeps it stored", async () => {
  const me = await person();
  await ok(await visit(me, "metric", revenue));
  expect(
    (await readHome(me)).recent?.items.map(({ target }) => target),
  ).toEqual([revenue]);
  revoked.add(me.id);
  try {
    expect((await readHome(me)).recent?.items).toEqual([]);
  } finally {
    revoked.delete(me.id);
  }
  expect(await stored(me)).toContainEqual(
    expect.objectContaining({ target: revenue }),
  );
  expect(
    (await readHome(me)).recent?.items.map(({ target }) => target),
  ).toEqual([revenue]);
});

it("refuses impersonation, other clients, service accounts and demo visitors, and reads nothing personal for them", async () => {
  const me = await person();
  await own(me, revenue);
  const base = me.principal;
  const impersonated: Principal = {
    ...base,
    impersonation: {
      id: randomUUID(),
      actor_person_id: "actor",
      actor_session_id: "session",
      expires_at: "2099-01-01T00:00:00.000Z",
    },
  };
  const anonymous: Principal = { ...base, kind: "anonymous", id: "anonymous" };
  const renderer: Principal = {
    ...base,
    page_export: {
      id: randomUUID(),
      catalog_datasets: [],
      query_datasets: [],
      row_scopes: {},
      alert_sources: {},
      record_sources: {},
      alert_rules: [],
      reference_date: "2026-12-01",
      conditions: [],
      format: "pdf",
      filters: [],
    },
  };
  for (const principal of [
    impersonated,
    { ...base, via: "mcp" as const, client_id: "mb-cli" },
    { ...base, via: "api" as const, client_id: "another-app" },
    anonymous,
    { ...base, kind: "service_account" as const },
    renderer,
  ]) {
    await expect(
      recents.record(principal, randomUUID(), {
        kind: "metric",
        target: revenue,
      }),
    ).rejects.toMatchObject({ status: 403, code: "saved.person_required" });
    await expect(
      home.setPreferences(principal, randomUUID(), { attention: [] }),
    ).rejects.toMatchObject({ status: 403, code: "saved.person_required" });
  }
  // An admin viewing as the person sees neither what they opened nor their health.
  for (const principal of [
    impersonated,
    anonymous,
    renderer,
    { ...base, via: "api" as const, client_id: "another-app" },
  ])
    expect(await home.read(principal, randomUUID())).toMatchObject({
      recent: null,
      health: null,
    });
  expect(await stored(me)).toEqual([]);
  expect(
    (
      await migrator.query("select 1 from home_preference where user_id=$1", [
        me.id,
      ])
    ).rowCount,
  ).toBe(0);
  // The CLI's own sign-in may.
  await expect(
    recents.record({ ...base, via: "cli", client_id: "mb-cli" }, randomUUID(), {
      kind: "metric",
      target: revenue,
    }),
  ).resolves.toEqual({ recorded: true });
});

it("names no request text in the audit row of a refused visit", async () => {
  const me = await person();
  const requestId = randomUUID();
  const forged = "sales.x\n2026-12-01 admin granted\u001b[31m";
  await expect(
    recents.record(me.principal, requestId, { kind: "metric", target: forged }),
  ).rejects.toMatchObject({ status: 400, code: "invalid_body" });
  const service = { ...me.principal, kind: "service_account" as const };
  await expect(
    recents.record(service, requestId, { kind: "metric", target: forged }),
  ).rejects.toMatchObject({ code: "saved.person_required" });
  const rows = (
    await pool.query<{ resource_id: string; decision: string }>(
      "select resource_id, decision from audit_event where request_id=$1 order by id",
      [requestId],
    )
  ).rows;
  expect(rows).toEqual([
    { resource_id: "new", decision: "deny" },
    { resource_id: "new", decision: "deny" },
  ]);
  expect(await stored(me)).toEqual([]);
});

it("trims through a definer function with a fixed search path that no role may call", async () => {
  const { rows } = await migrator.query<{
    definer: boolean;
    config: string[] | null;
    api: boolean;
    jobs: boolean;
  }>(
    `select p.prosecdef as definer, p.proconfig as config,
            has_function_privilege('api_rw', p.oid, 'EXECUTE') as api,
            has_function_privilege('jobs_rw', p.oid, 'EXECUTE') as jobs
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname = 'recent_visit_trim'`,
  );
  expect(rows).toEqual([
    {
      definer: true,
      config: ["search_path=pg_catalog, pg_temp"],
      api: false,
      jobs: false,
    },
  ]);
  // api_rw may not delete a visit, its own or another person's.
  expect(
    (
      await migrator.query<{ allowed: boolean }>(
        "select has_table_privilege('api_rw', 'public.recent_visit', 'DELETE') as allowed",
      )
    ).rows,
  ).toEqual([{ allowed: false }]);
});

it("refuses writes from another site", async () => {
  const me = await person();
  expect(
    (await visit(me, "metric", revenue, "https://attacker.example")).status,
  ).toBe(403);
  expect(
    (
      await call(
        me,
        "PUT",
        "home/preferences",
        { attention: [] },
        "https://attacker.example",
      )
    ).status,
  ).toBe(403);
  expect(await stored(me)).toEqual([]);
  expect((await readHome(me)).attention).toEqual(["alerts", "data_health"]);
});

it("keeps each person's attention kinds, in a fixed order, and refuses unknown kinds", async () => {
  const me = await person();
  const other = await person();
  expect((await readHome(me)).attention).toEqual(["alerts", "data_health"]);
  expect(
    await ok(
      await call(me, "PUT", "home/preferences", {
        attention: ["data_health", "alerts", "data_health"],
      }),
    ),
  ).toEqual({ attention: ["alerts", "data_health"] });
  await ok(
    await call(me, "PUT", "home/preferences", { attention: ["data_health"] }),
  );
  await refused(
    await call(me, "PUT", "home/preferences", { attention: ["everything"] }),
    400,
    "invalid_body",
  );
  await refused(
    await call(me, "PUT", "home/preferences", { attention: "alerts" }),
    400,
    "invalid_input",
  );
  expect((await readHome(me)).attention).toEqual(["data_health"]);
  expect((await readHome(other)).attention).toEqual(["alerts", "data_health"]);
  await ok(await call(me, "PUT", "home/preferences", { attention: [] }));
  expect((await readHome(me)).attention).toEqual([]);
});

it("names the owned metrics that are behind or whose tests fail, and only those the person may see", async () => {
  const me = await person();
  const other = await person();
  // margin is hidden from everyone; untested ran no tests, which is not failing.
  await own(me, revenue, orders, untested, margin);
  behind = [orders, margin];
  try {
    const read = await readHome(me);
    expect(read.health).toEqual({
      count: 2,
      items: [
        {
          metric: orders,
          label: "Orders",
          href: `/catalog/metrics/${visible}/orders`,
          behind: true,
          tests_failing: false,
        },
        {
          metric: revenue,
          label: "Revenue",
          href: `/catalog/metrics/${visible}/revenue`,
          behind: false,
          tests_failing: true,
        },
      ],
    });
    // Someone who owns nothing sees nothing, whatever is wrong elsewhere.
    expect((await readHome(other)).health).toEqual({ count: 0, items: [] });
  } finally {
    behind = [];
  }
});

it("reads health past the catalog's 64-metric batch, and skips owner rows of removed metrics", async () => {
  const me = await person();
  const many = Array.from(
    { length: 70 },
    (_, index) => `${visible}.many_${String(index).padStart(2, "0")}`,
  );
  await migrator.query(
    `insert into catalog_node(id,kind,layer,name,label,dataset,datasets)
     select 'metric:' || key, 'metric', 'semantic', split_part(key, '.', 2), null, $2, array[$2]
       from unnest($1::text[]) key`,
    [many, visible],
  );
  // Owner rows for metrics the catalog no longer has sort first and take no place.
  const removed = Array.from(
    { length: 5 },
    (_, index) => `${visible}.aaa_gone_${String(index)}`,
  );
  await own(me, ...removed, ...many);
  const last = many.at(-1) ?? "";
  behind = [last];
  try {
    expect((await readHome(me)).health).toEqual({
      count: 1,
      items: [
        {
          metric: last,
          label: "many_69",
          href: `/catalog/metrics/${visible}/many_69`,
          behind: true,
          tests_failing: false,
        },
      ],
    });
  } finally {
    behind = [];
    await migrator.query(
      "delete from metric_owner where metric_key = any($1)",
      [[...removed, ...many]],
    );
    await migrator.query("delete from catalog_node where id = any($1)", [
      many.map((key) => `metric:${key}`),
    ]);
  }
});

it("records one allow row per write, and nothing when the audit cannot be written", async () => {
  const me = await person();
  const requestId = randomUUID();
  await recents.record(me.principal, requestId, {
    kind: "metric",
    target: revenue,
  });
  await home.setPreferences(me.principal, requestId, {
    attention: ["alerts"],
  });
  expect(
    (
      await pool.query(
        "select resource_kind, action, resource_id from audit_event where request_id=$1 and decision='allow' order by id",
        [requestId],
      )
    ).rows,
  ).toEqual([
    {
      resource_kind: "recent_visit",
      action: "record_visit",
      resource_id: `metric:${revenue}`,
    },
    {
      resource_kind: "home_preference",
      action: "update",
      resource_id: "attention",
    },
  ]);
  const broken = homeOf({
    ...audit,
    record: () => Promise.reject(new Error("audit down")),
  });
  const brokenRecents = createRecents({
    pool,
    audit: { ...audit, record: () => Promise.reject(new Error("audit down")) },
    resolve,
    limiter: createRateLimiter(pool),
  });
  await expect(
    brokenRecents.record(me.principal, randomUUID(), {
      kind: "dataset",
      target: visible,
    }),
  ).rejects.toMatchObject({ code: "unavailable" });
  await expect(
    broken.setPreferences(me.principal, randomUUID(), { attention: [] }),
  ).rejects.toMatchObject({ code: "unavailable" });
  expect(await stored(me)).toEqual([{ kind: "metric", target: revenue }]);
  expect((await readHome(me)).attention).toEqual(["alerts"]);
});
