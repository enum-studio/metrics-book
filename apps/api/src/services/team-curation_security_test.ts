import { DEFAULT_UI, type Ui } from "./ui.js";
import { datasetAttributes } from "../../test/project-catalog.js";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startCerbosPolicy } from "../../test/cerbos-policy.js";
import { createCliDatabase } from "../../test/database.js";
import { createAuthorizer } from "../access/authorize.js";
import type { Authorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import type { Report } from "../access/report-catalog.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createAdminActions } from "./admin-action.js";
import { createAuditRead } from "./audit-read.js";
import { createTeamCuration } from "./team-curation.js";
import { createTeamNumbers } from "./team-numbers.js";
import { ServiceError } from "./query.js";
import { createHiddenNumbers } from "./hidden-numbers.js";
import { curationRoutes } from "../rest/curation.js";
import type { Resource } from "../auth/authenticate.js";
import type { Home } from "./home.js";
import type { AppEnv } from "../app.js";
import { Hono } from "hono";
import { createPageService } from "./pages.js";
import type { PageCatalog } from "../access/page-catalog.js";
import { STANDARD_LAYOUT } from "../../test/page-layouts.js";
import { grantTimes } from "../../test/grant-times.js";

let isolated: Awaited<ReturnType<typeof createCliDatabase>>;
let owner: pg.Pool;
let pool: pg.Pool;
let service: ReturnType<typeof createTeamCuration>;
let deps: Parameters<typeof createTeamCuration>[0];
let authorizer: Authorizer;
const heldConnections: number[] = [];
const reports = new Map<string, Report>();
let cerbosPolicy: { url: URL; close(): void };
const actor: Principal = {
  kind: "person",
  id: "admin",
  roles: ["admin"],
  attributes: {},
  via: "browser",
  client_id: null,
  connection: { kind: "session", id: "admin-session" },
};
const member: Principal = {
  ...actor,
  id: "member",
  connection: { kind: "session", id: "member-session" },
};
const metric = { kind: "metric", target_name: "sales.total_sales" };
const edit = (role: string, revision = "0", items: object[] = [metric]) => ({
  kind: "replace",
  role,
  revision,
  heading: null,
  items,
});
/** The project's teams: each role these tests curate. */
const TEAMS = [
  "finance_viewer",
  "sales_viewer",
  "absent",
  "denied",
  "foreign",
  "rollback",
  "invalid_heading",
  "report_home",
  "refused_report",
  "ordered_area",
  "revoked",
  "revoked_session",
  "revoked_connection",
  "deleted_session",
  "new_home",
  "extra_field",
  "hidden_slots",
  "over_cap",
];
const apply = (body: unknown, principal = actor) =>
  service.change(principal, randomUUID(), body);
beforeAll(async () => {
  cerbosPolicy = startCerbosPolicy({
    "dataset.yaml": `
    - actions: [describe, query]
      effect: EFFECT_DENY
      roles: ["*"]
      condition:
        match:
          expr: R.attr.tags.exists(tag, tag == "curation_hidden")
`,
    "report.yaml": `
    - actions: [view]
      effect: EFFECT_DENY
      roles: ["*"]
      condition:
        match:
          expr: R.attr.owner == "curation_hidden"
`,
  });
  isolated = await createCliDatabase();
  owner = new pg.Pool({ connectionString: isolated.url("migrator") });
  pool = new pg.Pool({
    connectionString: isolated.url("api_rw"),
    max: 1,
    application_name: "curation-security",
  });
  await owner.query(`insert into "user"(id,name,email,provider,email_verified_at_sign_in) values
    ('admin','Admin','admin@example.com','dev',true),('member','Member','member@example.com','dev',true),('anchor','Anchor','anchor@example.com','dev',true)`);
  await owner.query(`insert into session(id,user_id,token,expires_at,updated_at) values
    ('admin-session','admin','synthetic-admin',now()+interval '1 day',now()),
    ('member-session','member','synthetic-member',now()+interval '1 day',now()),
    ('expired','member','synthetic-expired',now()-interval '1 day',now())`);
  await owner.query(`insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at) values
    ('admin@example.com','dev','{admin,sales_viewer}','test','admin',now()),
    ('member@example.com','dev','{sales_viewer,finance_viewer}','test','member',now()),('anchor@example.com','dev','{admin}','test','anchor',now())`);
  await owner.query(`insert into catalog_node(id,kind,layer,name,label,dataset,datasets,attrs) values
    ('metric:sales.total_sales','metric','semantic','total_sales','Sales','sales','{sales}','{"tags":["domain:sales.orders","tier:driver"]}'),
    ('metric:finance.total_cost','metric','semantic','total_cost','Secret','finance','{finance}','{"tags":["domain:sales.orders","tier:north_star"]}')`);
  const real = createAuthorizer(cerbosPolicy.url);
  authorizer = {
    ...real,
    authorize: async (...args) => {
      const answer = await real.authorize(...args);
      heldConnections.push(pool.totalCount - pool.idleCount);
      return answer;
    },
  };
  deps = {
    ui: DEFAULT_UI,
    teams: TEAMS,
    pool,
    authorizer,
    baseUrl: new URL("http://localhost:3000"),
    catalog: {
      names: () => ["sales", "finance"],
      attributes: (name) =>
        Promise.resolve(
          datasetAttributes(
            name === "finance"
              ? ["domain:finance", "curation_hidden"]
              : ["domain:sales"],
          ),
        ),
    },
    reports,
    linkPages: (person) =>
      Promise.resolve(
        person.id === "admin"
          ? [{ path: "sales/overview", title: "Sales overview" }]
          : [],
      ),
  };
  service = createTeamCuration(deps);
});
afterAll(async () => {
  await Promise.all([pool.end(), owner.end()]);
  await isolated.close();
  cerbosPolicy.close();
});

it("holds no connection during any Cerbos decision for curation reads", async () => {
  heldConnections.length = 0;
  await service.read(actor, randomUUID(), null, { manage: "true" });
  expect(heldConnections.length).toBeGreaterThan(1);
  expect(heldConnections.every((count) => count === 0)).toBe(true);
});

it("commits ordered homes with actor audit, revisions and repeatable clear", async () => {
  const requestId = randomUUID();
  const result = await service.change(actor, requestId, edit("sales_viewer"));
  expect(result).toMatchObject({
    applied: true,
    revision: "1",
    affected_count: 1,
  });
  expect(
    (
      await owner.query(
        "select actor_person_id,actor_session_id,via,action from audit_event where request_id=$1",
        [requestId],
      )
    ).rows,
  ).toEqual([
    {
      actor_person_id: "admin",
      actor_session_id: "admin-session",
      via: "web",
      action: "access_curation_replace",
    },
  ]);
  await expect(apply(edit("sales_viewer"))).rejects.toMatchObject({
    code: "access.stale_revision",
  });
  const clear = { kind: "clear", role: "sales_viewer", revision: "1" };
  expect(await apply(clear)).toMatchObject({
    revision: "2",
    affected_count: 1,
  });
  expect(await apply(clear)).toMatchObject({
    revision: "2",
    affected_count: 0,
  });
  await apply(edit("sales_viewer", "2"));
  await expect(apply(clear)).rejects.toMatchObject({
    code: "access.stale_revision",
  });
  expect(await apply({ ...clear, role: "absent" })).toMatchObject({
    revision: "0",
    affected_count: 0,
  });
});

it("filters before counts, resolves multiple roles in byte order and falls back after removal", async () => {
  await apply(
    edit("finance_viewer", "0", [{ kind: "area", target_name: "sales" }]),
  );
  const home = await service.read(member, randomUUID(), undefined, {});
  expect(home.sections.map((section) => section.role)).toEqual([
    "finance_viewer",
    "sales_viewer",
  ]);
  expect(home.sections[0]?.items[0]).toMatchObject({
    metric_count: 1,
    metrics: [{ target_name: "sales.total_sales" }],
  });
  expect(JSON.stringify(home)).not.toContain("Secret");
  await owner.query(
    "update catalog_node set label='Renamed label' where id='metric:sales.total_sales'",
  );
  expect(
    JSON.stringify(await service.read(member, randomUUID(), undefined, {})),
  ).toContain("Renamed label");
  await owner.query(
    "delete from catalog_node where id='metric:sales.total_sales'",
  );
  expect(await service.read(member, randomUUID(), undefined, {})).toMatchObject(
    { sections: [], fallback: true },
  );
  for (const role of ["sales_viewer", "missing", "admin"])
    await expect(
      service.read(member, randomUUID(), role, {}),
    ).rejects.toMatchObject({
      status: 404,
      code: "curation.target_unavailable",
      field: "target",
      value: null,
      rule: null,
      message:
        "No team, metric, area or report by that name is available to you.",
      suggestion:
        "Use a team role, dataset.metric, an area name or a report path available to you.",
    });
  await owner.query(`insert into catalog_node(id,kind,layer,name,label,dataset,datasets,attrs) values
    ('metric:sales.total_sales','metric','semantic','total_sales','Sales','sales','{sales}','{"tags":["domain:sales.orders","tier:driver"]}')`);
});

it("redacts unavailable slots, retains them by UUID and refuses foreign and missing UUIDs identically", async () => {
  await owner.query(
    `insert into team_home(role,revision,updated_by) values ('hidden_slots',1,'test')`,
  );
  await owner.query(`insert into team_home_item(home_role,position,kind,target_name) values
    ('hidden_slots',0,'metric','finance.total_cost'),('hidden_slots',1,'metric','missing.total_missing')`);
  // An admin with only sales metadata permission is still allowed to manage homes.
  await owner.query(
    "update access_assignment set roles='{admin,sales_viewer}' where email='admin@example.com'",
  );
  const snapshot = await service.read(actor, randomUUID(), "hidden_slots", {
    manage: "true",
  });
  const slots = snapshot.sections[0]?.items;
  expect(slots).toHaveLength(2);
  for (const slot of slots ?? [])
    expect(Object.keys(slot).sort()).toEqual([
      "id",
      "label",
      "position",
      "unavailable",
    ]);
  expect(slots?.map((slot) => slot.label)).toEqual([
    "Unavailable",
    "Unavailable",
  ]);
  await apply(
    edit(
      "hidden_slots",
      "1",
      (slots ?? []).map(({ id }) => ({ id })),
    ),
  );
  const refusal = async (target_name: string) => {
    try {
      await apply(edit("denied", "0", [{ kind: "metric", target_name }]));
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      const detail = error as Error & {
        status: number;
        code: string;
        field: string | null;
        value: unknown;
        rule: string | null;
        suggestion: string | null;
      };
      return {
        status: detail.status,
        code: detail.code,
        message: detail.message,
        field: detail.field,
        value: detail.value,
        rule: detail.rule,
        suggestion: detail.suggestion,
      };
    }
    throw new Error("The unavailable metric was accepted");
  };
  expect(await refusal("finance.total_cost")).toEqual(
    await refusal("missing.total_missing"),
  );
  for (const id of [slots?.[0]?.id, randomUUID()])
    await expect(apply(edit("foreign", "0", [{ id }]))).rejects.toMatchObject({
      code: "curation.item_replaced",
    });
});

it("rolls back mutation when its audit fails and refuses direct writes and forged reserved events", async () => {
  await owner.query("revoke insert on audit_event from access_owner");
  try {
    await expect(apply(edit("rollback"))).rejects.toMatchObject({
      status: 503,
    });
  } finally {
    await owner.query("grant insert on audit_event to access_owner");
  }
  expect(
    (await owner.query("select role from team_home where role='rollback'"))
      .rows,
  ).toEqual([]);
  await expect(pool.query("delete from team_home")).rejects.toMatchObject({
    code: "42501",
  });
  await expect(
    pool.query(
      "select curation_read('admin','fabricated','web',null,$1,'teams')",
      [randomUUID()],
    ),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    pool.query(
      "select curation_refusal('admin','member-session','web',null,$1,'forbidden','person','{admin}','teams')",
      [randomUUID()],
    ),
  ).rejects.toMatchObject({ code: "42501" });
  const audit = new pg.Pool({ connectionString: isolated.url("audit_writer") });
  try {
    for (const runtime of [pool, audit]) {
      await expect(
        runtime.query("set role access_owner"),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        runtime.query(
          `insert into audit_event(principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision)
        values('person','admin','web',$1,'access_curation_replace','access','sales_viewer','allow')`,
          [randomUUID()],
        ),
      ).rejects.toMatchObject({ code: "42501" });
    }
    expect(
      (
        await owner.query(
          "select r.rolname from pg_proc p join pg_roles r on r.oid=p.proowner where p.proname='curation_apply'",
        )
      ).rows,
    ).toEqual([{ rolname: "access_owner" }]);
    expect(
      (
        await owner.query(
          "select has_table_privilege('access_owner','team_home','DELETE') as home_delete,has_table_privilege('access_owner','team_home_item','UPDATE') as item_update",
        )
      ).rows,
    ).toEqual([{ home_delete: false, item_update: false }]);
  } finally {
    await audit.end();
  }
});

it("does not disclose omitted slots through positions or member pagination", async () => {
  await owner.query(`insert into team_home_item(home_role,position,kind,target_name) values
    ('sales_viewer',1,'metric','finance.total_cost'),('sales_viewer',2,'area','sales')`);
  const hidden = await service.read(member, randomUUID(), null, { limit: "1" });
  await owner.query(
    "delete from team_home_item where home_role='sales_viewer' and position=1",
  );
  expect(
    await service.read(member, randomUUID(), null, { limit: "1" }),
  ).toEqual(hidden);
  const detail = await service.read(member, randomUUID(), "sales_viewer", {});
  expect(detail.sections[0]?.items.map((item) => item.position)).toEqual([
    0, 1,
  ]);
  await owner.query(
    "delete from team_home_item where home_role='sales_viewer' and position=2",
  );
});

it("shows a team's home only to its members, though another person may see every item in it", async () => {
  // The member holds sales_viewer and finance_viewer, and may read this metric.
  await owner.query(
    `insert into team_home(role,revision,updated_by) values ('other_team',1,'test')`,
  );
  await owner.query(
    `insert into team_home_item(home_role,position,kind,target_name) values ('other_team',0,'metric','sales.total_sales')`,
  );
  try {
    const home = await service.read(member, randomUUID(), undefined, {});
    expect(home.sections.map((section) => section.role)).not.toContain(
      "other_team",
    );
    // Asked for by name, it answers like a team that does not exist.
    const refusal = async (role: string) => {
      try {
        await service.read(member, randomUUID(), role, {});
      } catch (error) {
        return error;
      }
      throw new Error(`read ${role}`);
    };
    expect(await refusal("other_team")).toEqual(await refusal("missing_team"));
    expect(await refusal("other_team")).toMatchObject({
      status: 404,
      code: "curation.target_unavailable",
    });
    // An admin manages every home, and reads as a member only their own.
    expect(
      (await service.read(actor, randomUUID(), undefined, {})).sections.map(
        (section) => section.role,
      ),
    ).not.toContain("other_team");
    expect(
      (
        await service.read(actor, randomUUID(), "other_team", {
          manage: "true",
        })
      ).sections.map((section) => section.role),
    ).toEqual(["other_team"]);
  } finally {
    await owner.query(
      "delete from team_home_item where home_role='other_team'",
    );
    await owner.query("delete from team_home where role='other_team'");
  }
});

it("enforces stored shape, uniqueness and the deferred 50-item cap in Postgres", async () => {
  for (const [role, heading] of [
    ["Bad", null],
    ["good", " "],
    ["good", "\u00a0"],
    ["good", "x".repeat(81)],
  ])
    await expect(
      owner.query(
        "insert into team_home(role,heading,updated_by) values($1,$2,'test')",
        [role, heading],
      ),
    ).rejects.toMatchObject({ code: "23514" });
  const client = await owner.connect();
  for (const [position, kind, name] of [
    [1, "area", "Sales"],
    [1, "metric", "unqualified"],
    [1, "report", "../sales.html"],
    [1, "report", "a\\b.html"],
    [1, "report", "a\nb.html"],
    [1, "report", "a\u0085b.html"],
    [-1, "metric", "sales.another_metric"],
    [1, "metric", ""],
  ])
    await expect(
      owner.query(
        "insert into team_home_item(home_role,position,kind,target_name) values('sales_viewer',$1,$2,$3)",
        [position, kind, name],
      ),
    ).rejects.toMatchObject({ code: "23514" });
  await expect(
    owner.query(
      "insert into team_home_item(home_role,position,kind,target_name) values('sales_viewer',1,'metric','sales.total_sales')",
    ),
  ).rejects.toMatchObject({ code: "23505" });
  try {
    await client.query("begin");
    await client.query(
      "insert into team_home(role,updated_by) values('cap','test')",
    );
    await client.query(`insert into team_home_item(home_role,position,kind,target_name)
      select 'cap',n,'metric','sales.metric_' || n from generate_series(0,49) n`);
    await client.query("set constraints all immediate");
    await client.query("set constraints all deferred");
    await client.query(
      "insert into team_home_item(home_role,position,kind,target_name) values('cap',50,'metric','sales.metric_50')",
    );
    await expect(client.query("commit")).rejects.toMatchObject({
      constraint: "team_home_item_cap_check",
    });
  } finally {
    await client.query("rollback");
    client.release();
  }
  await expect(
    apply({ ...edit("invalid_heading"), heading: "" }),
  ).rejects.toMatchObject({ code: "curation.invalid_home" });
  await owner.query(`insert into catalog_node(id,kind,layer,name,label,dataset,datasets,attrs)
    select 'metric:sales.metric_' || n,'metric','semantic','metric_' || n,'Metric','sales','{sales}',
      '{"tags":["domain:sales","tier:driver"]}' from generate_series(0,50) n`);
  await expect(
    apply(
      edit(
        "over_cap",
        "0",
        Array.from({ length: 51 }, (_, index) => ({
          kind: "metric",
          target_name: `sales.metric_${String(index)}`,
        })),
      ),
    ),
  ).rejects.toMatchObject({
    code: "curation.invalid_home",
    field: "items",
    value: 51,
  });
});

it("resolves report view permission and current labels without retaining removed paths in responses", async () => {
  const report: Report = {
    path: "sales.html",
    label: "Sales report",
    description: "",
    icon: null,
    tags: [],
    endorsed: false,
    og_image: null,
    audience: ["sales_viewer"],
    owner: "test",
    template: null,
    datasets: ["sales"],
    metrics: [],
  };
  reports.set(report.path, report);
  reports.set("hidden.html", {
    ...report,
    path: "hidden.html",
    owner: "curation_hidden",
  });
  const changed = await apply(
    edit("report_home", "0", [{ kind: "report", target_name: report.path }]),
  );
  expect(changed.diff.after.items[0]).toMatchObject({
    label: "Sales report",
    link: "/reports/sales.html",
  });
  reports.set(report.path, { ...report, label: "New label" });
  expect(
    (await service.read(actor, randomUUID(), "report_home", { manage: "true" }))
      .sections[0]?.items[0],
  ).toMatchObject({ label: "New label" });
  reports.delete(report.path);
  expect(
    (await service.read(actor, randomUUID(), "report_home", { manage: "true" }))
      .sections[0]?.items[0],
  ).toMatchObject({ label: "Unavailable", unavailable: true });
  for (const target_name of ["hidden.html", "missing.html"])
    await expect(
      apply(edit("refused_report", "0", [{ kind: "report", target_name }])),
    ).rejects.toMatchObject({ code: "curation.target_unavailable" });
});

it("redacts historic diffs when the audit reader cannot see their targets", async () => {
  const raw = await owner.query(
    "select \"after\" from audit_event where action='access_curation_replace' and resource_id='hidden_slots'",
  );
  expect(JSON.stringify(raw.rows)).toContain("finance.total_cost");
  const auditPool = new pg.Pool({
    connectionString: isolated.url("audit_writer"),
  });
  const redacted: unknown[][] = [];
  try {
    const audit = createAuditLog(auditPool, pool);
    const reader = createAuditRead({
      pool,
      act: createAdminActions({
        baseUrl: new URL("http://localhost:3000"),
        authorizer,
        audit,
      }),
      redactCuration: async (principal, values) => {
        redacted.push(values);
        return service.redact(principal, values);
      },
    });
    const result = await reader.read(
      actor,
      randomUUID(),
      new Map([["limit", ["200"]]]),
    );
    expect(JSON.stringify(result)).not.toContain("finance.total_cost");
    expect(JSON.stringify(result)).not.toContain("missing.total_missing");
    expect(JSON.stringify(result)).toContain("Unavailable");
    expect(redacted).toHaveLength(1);
    const request = randomUUID();
    await pool.query(
      "select curation_refusal('member',null,'web',null,$1,'forbidden','person','{admin}','teams')",
      [request],
    );
    const unproved = await reader.read(
      actor,
      randomUUID(),
      new Map([["limit", ["200"]]]),
    );
    expect(
      unproved.events.find((event) => event.request_id === request),
    ).toMatchObject({
      principal_label: "Unverified claim",
      reason: "unverified_principal",
    });
    expect(redacted).toHaveLength(2);
    expect(redacted[0]?.length).toBeGreaterThan(1);
  } finally {
    await auditPool.end();
  }
});

it("uses the catalog's direct-domain-first order for tied key metrics", async () => {
  await owner.query(`insert into catalog_node(id,kind,layer,name,label,dataset,datasets,attrs)
    select 'metric:sales.' || n,'metric','semantic',n,n,'sales','{sales}',jsonb_build_object('tags',array['domain:' || case when n='z_direct' then 'ordering' else 'ordering.child' end,'tier:driver'])
    from unnest(array['z_direct','a_child','b_child','c_child','d_child','e_child']) n`);
  const result = await apply(
    edit("ordered_area", "0", [{ kind: "area", target_name: "ordering" }]),
  );
  expect(result.diff.after.items[0]).toMatchObject({
    metric_count: 6,
    metrics: [
      { target_name: "sales.z_direct" },
      { target_name: "sales.a_child" },
      { target_name: "sales.b_child" },
      { target_name: "sales.c_child" },
      { target_name: "sales.d_child" },
    ],
  });
});

it("refuses stale roles, all non-person doors and read/ops grants before target lookup", async () => {
  await expect(apply(edit("denied"), member)).rejects.toMatchObject({
    status: 403,
  });
  for (const principal of [
    { ...actor, kind: "service_account" as const },
    { ...actor, kind: "anonymous" as const },
    { ...actor, via: "mcp" as const },
    { ...actor, connection: { kind: "api_key" as const, id: "key" } },
  ]) {
    await expect(apply(edit("denied"), principal)).rejects.toMatchObject({
      status: 403,
    });
    await expect(
      service.read(principal, randomUUID(), undefined, {}),
    ).rejects.toMatchObject({ status: 403 });
  }
  for (const scopes of [["metrics:read"], ["metrics:read", "ops:write"]]) {
    const principal: Principal = {
      ...actor,
      via: "api",
      client_id: "mb-cli",
      scopes,
      connection: {
        kind: "oauth",
        id: "mb-cli",
        sessionId: "admin-session",
        ...grantTimes(3600000),
      },
    };
    await expect(apply(edit("denied"), principal)).rejects.toMatchObject({
      code: "access.scope_required",
    });
  }
});

it("waits for revocation and rechecks current roles after the state lock", async () => {
  const blocker = await owner.connect();
  let pending: Promise<PromiseSettledResult<unknown>[]> | undefined;
  try {
    await blocker.query("begin");
    await blocker.query("select lock_access_state()");
    pending = Promise.allSettled([apply(edit("revoked"))]);
    await waitForLock(blocker);
    await blocker.query(
      "update access_assignment set roles='{sales_viewer}' where email='admin@example.com'",
    );
    await blocker.query("commit");
    expect(await pending).toMatchObject([
      { status: "rejected", reason: { status: 403 } },
    ]);
    expect(
      (await owner.query("select role from team_home where role='revoked'"))
        .rows,
    ).toEqual([]);
  } finally {
    await blocker.query("rollback");
    blocker.release();
    if (pending) await pending;
    await owner.query(
      "update access_assignment set roles='{admin,sales_viewer}' where email='admin@example.com'",
    );
  }
});

async function waitForLock(client: pg.PoolClient) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const result = await client.query<{ waiting: boolean }>(
      "select exists(select from pg_locks l join pg_stat_activity a on a.pid=l.pid where a.application_name='curation-security' and not l.granted) as waiting",
    );
    if (result.rows[0]?.waiting) return;
  }
  throw new Error("Curation did not wait on the database barrier");
}
it("refuses a session revocation that races the transactional live-session check", async () => {
  const blocker = await owner.connect();
  let pending: Promise<PromiseSettledResult<unknown>[]> | undefined;
  try {
    await blocker.query("begin");
    await blocker.query(
      "update session set expires_at=clock_timestamp() where id='admin-session'",
    );
    pending = Promise.allSettled([apply(edit("revoked_session"))]);
    await waitForLock(blocker);
    await blocker.query("commit");
    expect(await pending).toMatchObject([
      { status: "rejected", reason: { status: 403 } },
    ]);
    expect(
      (
        await owner.query(
          "select role from team_home where role='revoked_session'",
        )
      ).rows,
    ).toEqual([]);
  } finally {
    await blocker.query("rollback");
    blocker.release();
    if (pending) await pending;
    await owner.query(
      "update session set expires_at=created_at+interval '1 day' where id='admin-session'",
    );
  }
});

it("requires an explicit revision at the narrow database function too", async () => {
  const client = await pool.connect();
  try {
    await client.query("begin");
    await expect(
      client.query(
        "select curation_apply('admin','admin-session','web',null,$1,$2)",
        [
          randomUUID(),
          JSON.stringify({
            kind: "replace",
            role: "sales_viewer",
            heading: null,
            items: [],
            revision: null,
          }),
        ],
      ),
    ).rejects.toMatchObject({ constraint: "team_home_revision_check" });
  } finally {
    await client.query("rollback");
    client.release();
  }
});

it("rechecks a CLI connection revoked while the curation transaction waits", async () => {
  await owner.query(`insert into oauth_client(id,client_id,name,redirect_uris,token_endpoint_auth_method,application_type,grant_types,scopes,disabled)
    values('cli','mb-cli','CLI','{}','none','native','{urn:ietf:params:oauth:grant-type:device_code}','{metrics:read,access:write}',false)`);
  const now = Date.now();
  const cli: Principal = {
    ...actor,
    via: "api",
    client_id: "mb-cli",
    scopes: ["metrics:read", "access:write"],
    connection: {
      kind: "oauth",
      id: "mb-cli",
      sessionId: "admin-session",
      issuedAt: now,
      expiresAt: now + 3600000,
    },
  };
  const blocker = await owner.connect();
  let pending: Promise<PromiseSettledResult<unknown>[]> | undefined;
  try {
    await blocker.query("begin");
    await blocker.query("select id from \"user\" where id='admin' for update");
    pending = Promise.allSettled([apply(edit("revoked_connection"), cli)]);
    await waitForLock(blocker);
    await blocker.query(
      "insert into oauth_revocation(user_id,client_id,session_id) values('admin','mb-cli','admin-session')",
    );
    await blocker.query("commit");
    expect(await pending).toMatchObject([
      { status: "rejected", reason: { status: 403 } },
    ]);
    expect(
      (
        await owner.query(
          "select role from team_home where role='revoked_connection'",
        )
      ).rows,
    ).toEqual([]);
  } finally {
    await blocker.query("rollback");
    blocker.release();
    if (pending) await pending;
    await owner.query(
      "delete from oauth_revocation where user_id='admin' and client_id='mb-cli'",
    );
  }
});

it("audits a session deletion that wins the write race without inventing actor context", async () => {
  const blocker = await owner.connect();
  const requestId = randomUUID();
  let pending: Promise<PromiseSettledResult<unknown>[]> | undefined;
  try {
    await blocker.query("begin");
    await blocker.query("delete from session where id='admin-session'");
    pending = Promise.allSettled([
      service.change(actor, requestId, edit("deleted_session")),
    ]);
    await waitForLock(blocker);
    await blocker.query("commit");
    expect(await pending).toMatchObject([
      {
        status: "rejected",
        reason: { code: "access.person_required", status: 403 },
      },
    ]);
    expect(
      (
        await owner.query(
          "select principal_id,actor_person_id,actor_session_id,status from audit_event where request_id=$1",
          [requestId],
        )
      ).rows,
    ).toEqual([
      {
        principal_id: "admin",
        actor_person_id: null,
        actor_session_id: null,
        status: "access.person_required",
      },
    ]);
  } finally {
    await blocker.query("rollback");
    blocker.release();
    if (pending) await pending;
    await owner.query(
      "insert into session(id,user_id,token,expires_at,updated_at) values('admin-session','admin','synthetic-admin',now()+interval '1 day',now()) on conflict(id) do update set expires_at=excluded.expires_at",
    );
  }
});

it("reports the supplied revision in a stale-edit refusal", async () => {
  await expect(apply(edit("new_home", "1"))).rejects.toMatchObject({
    code: "access.stale_revision",
    field: "revision",
    value: "1",
  });
});

it.each([
  ["a top-level field", { ...edit("extra_field"), formula: "1+1" }],
  ["an item field", edit("extra_field", "0", [{ ...metric, formula: "1+1" }])],
])(
  "refuses a replace with %s as invalid_body, writes no row and audits the refusal",
  async (_name, body) => {
    const requestId = randomUUID();
    const count = () =>
      owner.query<{ homes: string; items: string }>(
        "select (select count(*) from team_home) as homes,(select count(*) from team_home_item) as items",
      );
    const before = (await count()).rows;
    await expect(service.change(actor, requestId, body)).rejects.toMatchObject({
      status: 400,
      code: "invalid_body",
    });
    expect((await count()).rows).toEqual(before);
    expect(
      (
        await owner.query(
          "select action,status from audit_event where request_id=$1",
          [requestId],
        )
      ).rows,
    ).toEqual([{ action: "access_curation_refusal", status: "invalid_body" }]);
  },
);

it.each(
  ["access_refusal", "curation_refusal"].flatMap((name) =>
    ["claims", "dangling", "ended", "expired", "actor", "live"].map((state) => [
      name,
      state,
    ]),
  ),
)(
  "%s distinguishes unproved claims from session-derived refusal evidence: %s",
  async (name, state) => {
    const statement =
      name === "access_refusal"
        ? "select access_refusal($1,$2,'web',null,$3,'forbidden',$4,'{forged}','teams')"
        : "select curation_refusal($1,$2,'web',null,$3,'forbidden',$4,'{forged}','teams')";
    if (state !== "claims") {
      const session = `evidence-${name}-${state}`;
      await owner.query(
        "insert into session(id,user_id,token,expires_at,updated_at,impersonated_by) values($1,'member',$1,now()+interval '15 minutes',now(),'admin'),($1||'_a','admin',$1||'_a',now()+interval '1 day',now(),null)",
        [session],
      );
      await owner.query(
        "insert into access_impersonation(actor_person_id,target_person_id,actor_session_id,target_session_id,expires_at) values('admin','member',$1||'_a',$1,now()+interval '15 minutes')",
        [session],
      );
      try {
        if (state === "actor")
          await owner.query("delete from session where id=$1||'_a'", [session]);
        if (state === "dangling")
          await owner.query("delete from session where id=$1", [session]);
        if (state === "ended")
          await owner.query(
            "update access_impersonation set ended_at=now(),end_reason='return' where target_session_id=$1",
            [session],
          );
        if (state === "expired")
          await owner.query(
            "update access_impersonation set started_at=now()-interval '20 minutes',expires_at=now()-interval '5 minutes' where target_session_id=$1",
            [session],
          );
        const request = randomUUID();
        await pool.query(statement, ["member", session, request, "person"]);
        if (state === "live") {
          const evidence = await owner.query<{
            impersonation_id: string | null;
          }>(
            "select actor_person_id,actor_session_id,impersonation_id,reason from audit_event where request_id=$1",
            [request],
          );
          expect(evidence.rows).toHaveLength(1);
          expect(evidence.rows[0]).toMatchObject({
            actor_person_id: "admin",
            actor_session_id: `${session}_a`,
            reason: null,
          });
          expect(evidence.rows[0]?.impersonation_id).not.toBeNull();
          return;
        }
        const evidence = await owner.query(
          "select roles,actor_person_id,actor_session_id,impersonation_id,session_id,reason from audit_event where request_id=$1",
          [request],
        );
        expect(evidence.rows.map(Object.values)).toEqual([
          [[], null, null, null, null, "unverified_principal"],
        ]);
      } finally {
        await owner.query(
          "delete from access_impersonation where target_session_id=$1",
          [session],
        );
        await owner.query("delete from session where id in($1,$1||'_a')", [
          session,
        ]);
      }
      return;
    }
    for (const session of [null, "missing", "expired", "member-session"]) {
      for (const kind of ["person", "service_account"]) {
        if (kind !== "person" && session !== null) continue;
        const request = randomUUID();
        await pool.query(statement, ["member", session, request, kind]);
        const proved = session === "member-session";
        const context = proved
          ? ["member", session, null]
          : [null, null, "unverified_principal"];
        const evidence = await owner.query(
          "select roles,actor_person_id,actor_session_id,reason from audit_event where request_id=$1",
          [request],
        );
        const roles = proved ? ["finance_viewer", "sales_viewer"] : [];
        expect(evidence.rows.map(Object.values)).toEqual([[roles, ...context]]);
      }
    }
    await expect(
      pool.query(statement, [
        "admin",
        "member-session",
        randomUUID(),
        "person",
      ]),
    ).rejects.toMatchObject({ code: "42501" });
  },
);

it("opens a curated Page for an authorized reader and hides its title and path from another team member", async () => {
  const existing = await service.read(actor, randomUUID(), "sales_viewer", {
    manage: "true",
  });
  const revision = existing.sections[0]?.revision ?? "0";
  const page = { kind: "page", target_name: "sales/overview" };
  const result = await apply(edit("sales_viewer", revision, [page]));
  expect(result.diff.after.items).toEqual([
    expect.objectContaining({
      ...page,
      label: "Sales overview",
      link: "/pages/sales/overview",
      link_target: { kind: "page", key: { path: "sales/overview" } },
    }),
  ]);
  // With the pages section off, the slot links to the project's template, or
  // to nothing when the project names none; the target stays.
  const slotLinks = async (ui: Ui) =>
    (
      await createTeamCuration({ ...deps, ui }).read(
        actor,
        randomUUID(),
        "sales_viewer",
        { manage: "true" },
      )
    ).sections[0]?.items.map((item) => [
      "link" in item ? item.link : undefined,
      "link_target" in item ? item.link_target : undefined,
    ]);
  const off = { ...DEFAULT_UI, sections: { off: ["pages" as const] } };
  expect(
    await slotLinks({
      ...off,
      links: { page: "https://app.example.com/p/{path}" },
    }),
  ).toEqual([
    [
      "https://app.example.com/p/sales/overview",
      { kind: "page", key: { path: "sales/overview" } },
    ],
  ]);
  expect(await slotLinks(off)).toEqual([
    [null, { kind: "page", key: { path: "sales/overview" } }],
  ]);
  const hidden = await service.read(member, randomUUID(), undefined, {});
  expect(JSON.stringify(hidden)).not.toContain("Sales overview");
  expect(JSON.stringify(hidden)).not.toContain("sales/overview");
  await expect(
    apply(
      edit("sales_viewer", result.revision, [
        { kind: "page", target_name: "../unknown" },
      ]),
    ),
  ).rejects.toMatchObject({ code: "curation.target_unavailable" });
});

it("refuses a curated sub page whose parent the curator may not view", async () => {
  const family = (path: string): PageCatalog["pages"] =>
    [
      { path, parent: null, subpages: [`${path}/tab`] },
      { path: `${path}/tab`, parent: path, subpages: [] },
    ].map((page) => ({
      ...page,
      title: `Title of ${page.path}`,
      subtitle: "",
      tab: page.path,
      kind: "dashboard" as const,
      layout_definition: STANDARD_LAYOUT,
      audience: "everyone" as const,
      parameter: null,
      dimension: null,
      filters: [],
      exports: [],
      csv: true,
      sections: [{ blocks: [{ prose: { text: "Family" } }] }],
    }));
  const policy = startCerbosPolicy({
    "page.yaml": `
    - actions: [view]
      effect: EFFECT_DENY
      roles: ["*"]
      condition:
        match:
          expr: R.attr.path == "sales/closed"
`,
  });
  const auditPool = new pg.Pool({
    connectionString: isolated.url("audit_writer"),
  });
  try {
    const catalog = {
      names: () => ["sales"],
      attributes: () => Promise.resolve(datasetAttributes(["domain:sales"])),
    };
    const pageService = createPageService({
      pool,
      pages: {
        shell: {
          groups: [{ name: "Sales", pages: ["sales/closed", "sales/open"] }],
          filters: [],
          exports: [],
          csv: true,
        },
        pages: [...family("sales/closed"), ...family("sales/open")],
        actions: [],
        record_types: [],
        connections: [],
        alert_rules: [],
      },
      authorizer: createAuthorizer(policy.url),
      catalog,
      catalogService: {
        catalogTree: () => Promise.reject(new Error("not read")),
        pageMetricDescriptors: () => Promise.reject(new Error("not read")),
        pageDescriptions: () => Promise.reject(new Error("not read")),
        drawnMetrics: () => Promise.reject(new Error("not read")),
        pageDataFreshness: () => Promise.reject(new Error("not read")),
      },
      audit: createAuditLog(auditPool, pool),
    });
    const curation = createTeamCuration({
      teams: TEAMS,
      ui: DEFAULT_UI,
      pool,
      authorizer,
      baseUrl: new URL("http://localhost:3000"),
      catalog,
      reports,
      linkPages: pageService.linkPages,
    });
    const current = await curation.read(actor, randomUUID(), "sales_viewer", {
      manage: "true",
    });
    const revision = current.sections[0]?.revision ?? "0";
    for (const target_name of ["sales/closed/tab", "sales/closed"])
      await expect(
        curation.change(
          actor,
          randomUUID(),
          edit("sales_viewer", revision, [{ kind: "page", target_name }]),
        ),
        target_name,
      ).rejects.toMatchObject({ code: "curation.target_unavailable" });
    const open = await curation.change(
      actor,
      randomUUID(),
      edit("sales_viewer", revision, [
        { kind: "page", target_name: "sales/open/tab" },
      ]),
    );
    expect(open.diff.after.items).toEqual([
      expect.objectContaining({
        target_name: "sales/open/tab",
        label: "Title of sales/open/tab",
      }),
    ]);
    expect(JSON.stringify(open)).not.toContain("sales/closed");
  } finally {
    await auditPool.end();
    policy.close();
  }
});

it("lists the declared teams in the project's order and refuses to curate any other role", async () => {
  await owner.query(
    "insert into team_home(role,heading,updated_by) values('viewer','Everyone','test'),('cleared',null,'test')",
  );
  const curation = createTeamCuration({
    ...deps,
    teams: ["zebra", "sales_viewer", "alpha"],
  });
  const list = async (query: object = {}) =>
    await curation.read(actor, randomUUID(), null, {
      manage: "true",
      ...query,
    });
  const all = (await list()).sections;
  // The project's order first, curated or not, then what is left of others.
  expect(all.slice(0, 3).map(({ role }) => role)).toEqual([
    "zebra",
    "sales_viewer",
    "alpha",
  ]);
  expect(all.slice(0, 3).every(({ declared }) => declared)).toBe(true);
  expect(all[0]).toMatchObject({ revision: "0", item_count: 0, heading: null });
  const left = all.slice(3);
  expect(left.map(({ role }) => role)).toEqual(
    left.map(({ role }) => role).toSorted(),
  );
  expect(left.some(({ declared }) => declared)).toBe(false);
  expect(left.map(({ role }) => role)).toContain("viewer");
  expect(left.map(({ role }) => role)).not.toContain("cleared");
  // One section a page walks the same list.
  const walked: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await list({ limit: "1", ...(cursor && { cursor }) });
    walked.push(...page.sections.map(({ role }) => role));
    cursor = page.next_cursor ?? undefined;
  } while (cursor !== undefined);
  expect(walked).toEqual(all.map(({ role }) => role));

  const requestId = randomUUID();
  await expect(
    curation.change(actor, requestId, edit("viewer", "1")),
  ).rejects.toMatchObject({
    status: 400,
    code: "curation.unknown_team",
    field: "role",
    value: "viewer",
    suggestion:
      "Use one of the project's teams: zebra, sales_viewer, alpha. Declare another as teams: [name] on a group in shell.yml.",
  });
  expect(
    (
      await owner.query(
        "select decision,status from audit_event where request_id=$1",
        [requestId],
      )
    ).rows,
  ).toEqual([{ decision: "deny", status: "curation.unknown_team" }]);
  // Nobody without the permission learns which roles are teams.
  await expect(
    curation.change(member, randomUUID(), edit("viewer", "1")),
  ).rejects.toMatchObject({ code: "access.admin_required" });
  await expect(
    curation.read(actor, randomUUID(), "never_saved", { manage: "true" }),
  ).rejects.toMatchObject({ code: "curation.unknown_team" });
  await expect(
    curation.read(member, randomUUID(), "never_saved", {}),
  ).rejects.toMatchObject({ code: "curation.target_unavailable" });

  // The home saved before can still be read and cleared, and is then gone.
  expect(
    (await curation.read(actor, randomUUID(), "viewer", { manage: "true" }))
      .sections[0],
  ).toMatchObject({ heading: "Everyone", declared: false });
  await curation.change(actor, randomUUID(), {
    kind: "clear",
    role: "viewer",
    revision: "1",
  });
  expect((await list()).sections.map(({ role }) => role)).not.toContain(
    "viewer",
  );
});

it("leads a member's home with the team's numbers they may see, at most eight", async () => {
  const names = Array.from({ length: 10 }, (_, at) => `m${String(at)}`);
  for (const name of names)
    await owner.query(
      `insert into catalog_node(id,kind,layer,name,label,dataset,datasets,attrs)
       values ($1,'metric','semantic',$2,$2,'sales','{sales}','{"tags":[]}')`,
      [`metric:sales.${name}`, name],
    );
  const before = await service.read(actor, randomUUID(), "sales_viewer", {
    manage: "true",
  });
  await apply(
    edit(
      "sales_viewer",
      before.sections[0]?.revision ?? "0",
      names.map((name) => ({ kind: "metric", target_name: `sales.${name}` })),
    ),
  );
  const recorded: string[] = [];
  const numbers = createTeamNumbers({
    pool: owner,
    teams: TEAMS,
    hidden: createHiddenNumbers({
      authorizer,
      catalog: deps.catalog,
      // As masking does: a tag withholds m1's number from the member alone.
      queries: () => ({
        metricWithholding: (principal) => ({
          withheld: (_dataset, name) =>
            Promise.resolve(
              principal.id === member.id && name === "m1"
                ? new ServiceError(403, "masked_field_use", "Withheld.")
                : null,
            ),
          record: (requestId) => {
            recorded.push(requestId);
            return Promise.resolve();
          },
          adopt: () => undefined,
        }),
      }),
    }),
  });
  const refs = (...kept: string[]) =>
    kept.map((name) => ({ dataset: "sales", metric: name }));
  const theirs = refs("m0", "m2", "m3", "m4", "m5", "m6", "m7", "m8");

  const routes = new Hono<AppEnv>();
  routes.use(async (c, next) => {
    c.set("requestId", randomUUID());
    await next();
  });
  routes.route(
    "/",
    curationRoutes(
      () => Promise.resolve(member),
      { via: "api" } as Resource,
      service,
      () => null,
      {
        lead: numbers.ofSections,
        read: () => Promise.resolve({}),
      } as unknown as Home,
    ),
  );
  const response = await routes.request("/me/home");
  const body = (await response.json()) as {
    sections: { role: string; key_numbers?: unknown }[];
  };
  expect(response.status, JSON.stringify(body)).toBe(200);
  expect(
    body.sections.find((home) => home.role === "sales_viewer")?.key_numbers,
  ).toEqual(theirs);
  expect(recorded.length).toBeGreaterThan(0);

  const team = { ...member, roles: ["sales_viewer"] };
  expect(await numbers.ofRoles(team, randomUUID())).toEqual([theirs]);
  expect(await numbers.ofRoles({ ...team, id: "other" }, randomUUID())).toEqual(
    [refs("m0", "m1", "m2", "m3", "m4", "m5", "m6", "m7")],
  );
  expect(
    await numbers.ofRoles({ ...team, roles: ["viewer"] }, randomUUID()),
  ).toEqual([]);
});
