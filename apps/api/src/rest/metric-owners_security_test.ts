import { datasetAttributes } from "../../test/project-catalog.js";
import { startCerbosPolicy } from "../../test/cerbos-policy.js";
import { createAdminPeople } from "../services/admin-people.js";
import {
  noAccessRoles,
  noAssistantRights,
} from "../../test/no-access-roles.js";
import { noActionRights } from "../../test/no-action-rights.js";
import { createAdminActions } from "../services/admin-action.js";
import { signInAudit } from "../../test/sign-in-audit.js";
import { z } from "zod";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  BASE,
  build,
  from,
  pool,
  migrator,
  signIn,
  enrolled,
} from "../../test/service-account.js";
import { cerbosUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import { budgetType } from "../../test/records.js";
import { createApp } from "../app.js";
import type { Principal } from "../access/principal.js";
import { createAuthorizer } from "../access/authorize.js";
import {
  createMetricOwnerReader,
  createMetricOwners,
} from "../services/metric-owners.js";

const metric = "owner_test.total_sales";
// A metric whose budget the finance team sets, keyed as the runner writes it.
const budgeted = "owner_test.budget_sales";
const authorizer = createAuthorizer(cerbosUrl());
const service = createMetricOwners({
  pool,
  logger,
  authorizer,
  baseUrl: new URL(BASE),
  catalog: {
    names: () => ["owner_test"],
    attributes: () => Promise.resolve(datasetAttributes(["domain:finance"])),
  },
  records: {
    actions: [
      {
        name: "set_budget",
        label: "Set target",
        entity: "orders.order",
        fields: [],
        target: { records: "budget" },
        roles: ["admin", "finance_budget_owner", "marketing_budget_owner"],
      },
    ],
    record_types: [
      budgetType([
        { metric: "total_sales", dataset: "owner_test" },
        { metric: "budget_sales", dataset: "owner_test" },
      ]),
    ],
  },
});
const built = build([]);
const adminPeople = createAdminPeople({
  accessRoles: noAccessRoles,
  assistantRights: noAssistantRights,
  actionRights: noActionRights,
  authorizer,
  pool,
  access: built.access,
  logger,
  audit: signInAudit,
  act: createAdminActions({
    baseUrl: new URL(BASE),
    authorizer,
    audit: signInAudit,
  }),
  metricOwners: service,
});
const app = createApp({
  pool,
  auth: built.auth,
  logger,
  gitSha: "test",
  metricOwners: service,
  adminPeople,
});
const send = (
  path: string,
  method = "GET",
  cookie?: string,
  body?: object,
  origin = BASE,
) =>
  from(app, `/api/v1${path}`, {
    method,
    headers: {
      ...(cookie ? { cookie } : {}),
      origin,
      "content-type": "application/json",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
beforeAll(async () => {
  await migrator.query(
    "insert into access_assignment(email,provider,roles,created_by,state,expires_at) values('person@example.com','dev','{finance_viewer}','test','pending',now()+interval '1 day')",
  );
  await migrator.query(
    "insert into catalog_node(id,kind,layer,name,dataset,datasets,attrs) values($1,'metric','semantic','total_sales','owner_test',array['owner_test'],'{\"tags\":[\"owner:finance\"]}')",
    [`metric:${metric}`],
  );
});
afterAll(async () => {
  await migrator.query("delete from metric_follower where metric_key=$1", [
    metric,
  ]);
  await migrator.query("delete from metric_owner where metric_key=$1", [
    metric,
  ]);
  await migrator.query("delete from catalog_node where id=$1", [
    `metric:${metric}`,
  ]);
});
it("requires credentials on every owner and follow route", async () => {
  for (const [path, method] of [
    [`/metrics/${metric}/owners`, "GET"],
    [`/metrics/${metric}/owner`, "PUT"],
    [`/metrics/${metric}/owner`, "DELETE"],
    ["/metrics/owners", "GET"],
    ["/admin/people/person@example.com/title", "PUT"],
    ["/me/follows", "GET"],
    [`/me/follows/${metric}`, "PUT"],
    [`/me/follows/${metric}`, "DELETE"],
  ])
    expect((await send(path ?? "", method)).status).toBe(401);
});
it("refuses non-admin assignment and cross-site writes", async () => {
  const viewer = await signIn(built, ["finance_viewer"]);
  expect(
    await (await send(`/metrics/${metric}/owners`, "GET", viewer)).json(),
  ).toMatchObject({ can_assign: false });
  expect(
    (
      await send(`/metrics/${metric}/owner`, "PUT", viewer, {
        email: "person@example.com",
      })
    ).status,
  ).toBe(403);
  const admin = await signIn(built, ["admin"]);
  expect(
    await (await send(`/metrics/${metric}/owners`, "GET", admin)).json(),
  ).toMatchObject({ can_assign: true });
  expect(
    (
      await send(
        `/metrics/${metric}/owner`,
        "PUT",
        admin,
        { email: "person@example.com" },
        "https://foreign.invalid",
      )
    ).status,
  ).toBe(403);
});
it("answers the budget block to a visible metric and a hidden one as missing", async () => {
  const viewer = await signIn(built, ["finance_viewer"]);
  expect(
    await (await send(`/metrics/${metric}/owners`, "GET", viewer)).json(),
  ).toMatchObject({
    budget: {
      record_type: "budget",
      grains: ["month", "quarter", "year"],
      split_by: [],
      can_set: false,
    },
  });
  // The metric carries no budget tag, so only admin may set its budget.
  const admin = await signIn(built, ["admin"]);
  expect(
    await (await send(`/metrics/${metric}/owners`, "GET", admin)).json(),
  ).toMatchObject({ budget: { can_set: true } });
  // How the last run went is told only to whoever may save a target.
  const { rows } = await migrator.query<{ id: string }>(
    "insert into run(job,trigger,git_sha,status) values('load','manual',repeat('a',40),'failed') returning id",
  );
  const failed = rows[0]?.id;
  await migrator.query(
    "insert into run_step(run_id,name,kind,status,started_at,wall_ms) values($1,'load_started','ops','passed',now(),0)",
    [failed],
  );
  try {
    for (const [cookie, waits] of [
      [viewer, false],
      [admin, true],
    ] as const)
      expect(
        await (await send(`/metrics/${metric}/owners`, "GET", cookie)).json(),
      ).toMatchObject({ budget: { waits_for_run: waits } });
  } finally {
    await migrator.query("delete from run where id=$1", [failed]);
  }
  const outsider = await signIn(built, ["viewer"]);
  const hidden = await send(`/metrics/${metric}/owners`, "GET", outsider);
  const missing = await send("/metrics/missing.metric/owners", "GET", outsider);
  expect(hidden.status).toBe(404);
  expect(await hidden.json()).toEqual(await missing.json());
});
it("lets a budget:<team> owner set the team's budget through the qualified key, and no other team's owner", async () => {
  await migrator.query(
    "insert into catalog_node(id,kind,layer,name,dataset,datasets,attrs) values($1,'metric','semantic','budget_sales','owner_test',array['owner_test'],'{\"tags\":[\"owner:finance\",\"budget:finance\"]}')",
    [`metric:${budgeted}`],
  );
  try {
    const block = async (roles: string[]) => {
      const response = await send(
        `/metrics/${budgeted}/owners`,
        "GET",
        await signIn(built, roles),
      );
      expect(response.status).toBe(200);
      return z
        .object({ budget: z.object({ can_set: z.boolean() }).nullable() })
        .parse(await response.json()).budget;
    };
    expect(await block(["finance_viewer", "finance_budget_owner"])).toEqual({
      can_set: true,
    });
    expect(await block(["finance_viewer", "marketing_budget_owner"])).toEqual({
      can_set: false,
    });
  } finally {
    await migrator.query("delete from catalog_node where id=$1", [
      `metric:${budgeted}`,
    ]);
  }
});
it("treats hidden follows as missing and cannot unfollow for another person", async () => {
  const first = await signIn(built, ["admin"]);
  const second = await signIn(built, ["admin"]);
  expect((await send(`/me/follows/${metric}`, "PUT", first)).status).toBe(200);
  expect((await send(`/me/follows/${metric}`, "DELETE", second)).status).toBe(
    200,
  );
  expect(
    await (await send(`/metrics/${metric}/owners`, "GET", first)).json(),
  ).toMatchObject({ following: true, follower_count: 1 });
  const viewer = await signIn(built, ["viewer"]);
  const hidden = await send(`/me/follows/${metric}`, "PUT", viewer);
  const missing = await send("/me/follows/missing.metric", "PUT", viewer);
  expect(hidden.status).toBe(404);
  expect(await hidden.json()).toEqual(await missing.json());
  expect(
    (
      await pool.query(
        "select count(*)::int as count from metric_follower where metric_key=$1",
        [metric],
      )
    ).rows,
  ).toEqual([{ count: 1 }]);
});
it("rolls back ownership when audit fails and denies direct runtime writes", async () => {
  const cookie = await signIn(built, ["admin"]);
  await migrator.query(
    "create function owner_audit_failure() returns trigger language plpgsql as $$ begin if new.action='access_metric_owner' then raise exception 'audit unavailable'; end if; return new; end $$",
  );
  await migrator.query(
    "create trigger owner_audit_failure before insert on audit_event for each row execute function owner_audit_failure()",
  );
  try {
    expect(
      (
        await send(`/metrics/${metric}/owner`, "PUT", cookie, {
          email: "person@example.com",
        })
      ).status,
    ).toBe(503);
    expect(
      (
        await pool.query("select * from metric_owner where metric_key=$1", [
          metric,
        ])
      ).rows,
    ).toEqual([]);
  } finally {
    await migrator.query("drop trigger owner_audit_failure on audit_event");
    await migrator.query("drop function owner_audit_failure()");
  }
  expect(
    (
      await send(`/metrics/${metric}/owner`, "PUT", cookie, {
        email: "Person@example.com",
      })
    ).status,
  ).toBe(200);
  for (const table of ["metric_owner", "metric_follower", "person_title"])
    expect(
      (
        await pool.query(
          "select has_table_privilege(current_user,$1,'INSERT') as insert,has_table_privilege(current_user,$1,'UPDATE') as update,has_table_privilege(current_user,$1,'DELETE') as delete",
          [table],
        )
      ).rows,
    ).toEqual([{ insert: false, update: false, delete: false }]);
});

it("refuses a real CLI read token at the API before changing ownership", async () => {
  const cookie = await signIn(built, ["admin"]);
  const post = (
    path: string,
    fields: Record<string, string>,
    approval = false,
  ) =>
    from(app, path, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...(approval ? { cookie, origin: BASE } : {}),
      },
      body: new URLSearchParams(fields).toString(),
    });
  const started = await post("/api/auth/device/code", {
    client_id: "mb-cli",
    resource: `${BASE}/api/v1`,
    scope: "metrics:read",
  });
  expect(started.status).toBe(200);
  const code = z
    .object({ device_code: z.string(), user_code: z.string() })
    .parse(await started.json());
  await post("/device", { user_code: code.user_code }, true);
  expect(
    (
      await post(
        "/device",
        { user_code: code.user_code, decision: "approve" },
        true,
      )
    ).status,
  ).toBe(200);
  const issued = await post("/api/auth/oauth2/token", {
    client_id: "mb-cli",
    resource: `${BASE}/api/v1`,
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    device_code: code.device_code,
  });
  expect(issued.status).toBe(200);
  const token = z
    .object({ access_token: z.string() })
    .parse(await issued.json());
  for (const [path, method] of [
    [`/metrics/${metric}/owner`, "DELETE"],
    ["/admin/people/person@example.com/title", "PUT"],
  ]) {
    const response = await from(app, `/api/v1${path ?? ""}`, {
      method,
      headers: {
        authorization: `Bearer ${token.access_token}`,
        "content-type": "application/json",
      },
      ...(method === "PUT" ? { body: JSON.stringify({ title: "Lead" }) } : {}),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: "access.scope_required",
      field: "scope",
      value: "metrics:read",
    });
  }
});

it("audits malformed owner JSON through the access transaction", async () => {
  const cookie = await signIn(built, ["admin"]);
  const session = await built.auth.api.getSession({
    headers: new Headers({ cookie }),
  });
  if (!session) throw new Error("Missing fixture session");
  const response = await from(app, `/api/v1/metrics/${metric}/owner`, {
    method: "PUT",
    headers: { cookie, origin: BASE, "content-type": "application/json" },
    body: "{",
  });
  expect(response.status).toBe(400);
  expect(
    (
      await pool.query(
        "select action,status from audit_event where principal_id=$1 and action='access_metric_owner_refusal'",
        [session.user.id],
      )
    ).rows,
  ).toEqual([
    { action: "access_metric_owner_refusal", status: "invalid_body" },
  ]);
});

async function identity(roles: string[]) {
  const cookie = await signIn(built, roles);
  const session = await built.auth.api.getSession({
    headers: new Headers({ cookie }),
  });
  if (!session) throw new Error("Missing fixture identity");
  return { cookie, ...session.user, session: session.session };
}

it("refuses an owner without current query permission", async () => {
  const admin = await identity(["admin"]);
  const target = await identity(["viewer"]);
  const response = await send(`/metrics/${metric}/owner`, "PUT", admin.cookie, {
    email: target.email,
  });
  expect(response.status).toBe(403);
  const suggestion: unknown = expect.any(String);
  expect(await response.json()).toMatchObject({
    error: "access.owner_cannot_query",
    field: "email",
    value: target.email,
    suggestion,
  });
  expect(
    (
      await pool.query(
        "select email from metric_owner where metric_key=$1 and email=$2",
        [metric, target.email],
      )
    ).rows,
  ).toEqual([]);
});

it("routes owner alerts to the current business owner after reassignment", async () => {
  const admin = await identity(["admin"]);
  const first = await identity(["finance_viewer"]);
  const next = await identity(["finance_viewer"]);
  for (const person of [first, next]) {
    expect(
      (
        await send(`/metrics/${metric}/owner`, "PUT", admin.cookie, {
          email: person.email,
        })
      ).status,
    ).toBe(200);
    expect(await service.recipients(metric, ["owner"], true)).toEqual([
      person.id,
    ]);
  }
  expect(
    (await send(`/metrics/${metric}/owner`, "DELETE", admin.cookie)).status,
  ).toBe(200);
  expect(await service.recipients(metric, ["owner"], true)).toEqual([]);
});

it("omits owners and followers who lost access from the recipient decision batch", async () => {
  const admin = await identity(["admin"]);
  const owner = await identity(["finance_viewer"]);
  const follower = await identity(["finance_viewer"]);
  expect(
    (
      await send(`/metrics/${metric}/owner`, "PUT", admin.cookie, {
        email: owner.email,
      })
    ).status,
  ).toBe(200);
  expect(
    (await send(`/me/follows/${metric}`, "PUT", follower.cookie)).status,
  ).toBe(200);
  expect(await service.recipients(metric, ["owner", "followers"])).toEqual(
    expect.arrayContaining([owner.id, follower.id]),
  );
  await migrator.query(
    "update access_assignment set roles='{viewer}',revision=revision+1 where accepted_user_id=any($1)",
    [[owner.id, follower.id]],
  );
  const questions: { id: string; count: number }[] = [];
  let active = 0;
  let peak = 0;
  const recipientsService = createMetricOwners({
    pool,
    logger,
    baseUrl: new URL(BASE),
    catalog: {
      names: () => ["owner_test"],
      attributes: () => Promise.resolve(datasetAttributes(["domain:finance"])),
    },
    authorizer: {
      ...authorizer,
      authorize: async (...args) => {
        questions.push({ id: args[0].id, count: args[2].length });
        active++;
        peak = Math.max(peak, active);
        try {
          return await authorizer.authorize(...args);
        } finally {
          active--;
        }
      },
    },
  });
  const recipients = await recipientsService.recipients(metric, [
    "owner",
    "followers",
  ]);
  expect(questions.filter((question) => question.id === owner.id)).toEqual([
    { id: owner.id, count: 1 },
  ]);
  expect(questions.filter((question) => question.id === follower.id)).toEqual([
    { id: follower.id, count: 1 },
  ]);
  expect(peak).toBe(1);
  expect(recipients).not.toContain(owner.id);
  expect(recipients).not.toContain(follower.id);
});

it("lets a person unfollow after access is lost without disclosing hidden existence", async () => {
  const person = await identity(["finance_viewer"]);
  expect(
    (await send(`/me/follows/${metric}`, "PUT", person.cookie)).status,
  ).toBe(200);
  await migrator.query(
    "update access_assignment set roles='{viewer}',revision=revision+1 where accepted_user_id=$1",
    [person.id],
  );
  expect(
    (await send(`/me/follows/${metric}`, "DELETE", person.cookie)).status,
  ).toBe(200);
  expect(
    (
      await pool.query(
        "select from metric_follower where user_id=$1 and metric_key=$2",
        [person.id, metric],
      )
    ).rows,
  ).toEqual([]);
  const hidden = await send(`/me/follows/${metric}`, "DELETE", person.cookie);
  const missing = await send(
    "/me/follows/missing.metric",
    "DELETE",
    person.cookie,
  );
  expect(hidden.status).toBe(200);
  const hideTarget = (value: unknown) =>
    z
      .object({
        applied: z.boolean(),
        affected_count: z.number(),
        changes: z.array(z.unknown()),
        diff: z.unknown(),
      })
      .parse(value);
  expect(hideTarget(await hidden.json())).toEqual(
    hideTarget(await missing.json()),
  );
});

it("lists only the person's own follows, and leaves out one whose metric they can no longer read", async () => {
  const first = await identity(["finance_viewer"]);
  const second = await identity(["finance_viewer"]);
  const list = async (who: { cookie: string }) => {
    const response = await send("/me/follows", "GET", who.cookie);
    expect(response.status).toBe(200);
    return z
      .object({ metrics: z.array(z.string()) })
      .parse(await response.json()).metrics;
  };
  try {
    expect(
      (await send(`/me/follows/${metric}`, "PUT", first.cookie)).status,
    ).toBe(200);
    expect(await list(first)).toEqual([metric]);
    // Another person who may read the metric does not see the follow.
    expect(await list(second)).toEqual([]);
    await migrator.query(
      "update access_assignment set roles='{viewer}',revision=revision+1 where accepted_user_id=$1",
      [first.id],
    );
    expect(await list(first)).toEqual([]);
    // The follow is kept, only left out, so it shows again if access returns.
    expect(
      (
        await pool.query(
          "select count(*)::int as count from metric_follower where user_id=$1 and metric_key=$2",
          [first.id, metric],
        )
      ).rows,
    ).toEqual([{ count: 1 }]);
  } finally {
    await migrator.query("delete from metric_follower where user_id=$1", [
      first.id,
    ]);
  }
});

it("does not change global access state for a personal follow and rate limits writes", async () => {
  const person = await identity(["admin"]);
  const before = await pool.query("select revision from access_state");
  expect(
    (await send(`/me/follows/${metric}`, "PUT", person.cookie)).status,
  ).toBe(200);
  expect((await pool.query("select revision from access_state")).rows).toEqual(
    before.rows,
  );
  await migrator.query(
    "insert into rate_limit(id,key,count,last_request) values(gen_random_uuid()::text,$1,60,(extract(epoch from now())*1000)::bigint) on conflict(key) do update set count=60,last_request=excluded.last_request",
    [`metric_follow:${person.id}`],
  );
  expect(
    (await send(`/me/follows/${metric}`, "DELETE", person.cookie)).status,
  ).toBe(429);
  expect(
    (
      await pool.query(
        "select from metric_follower where user_id=$1 and metric_key=$2",
        [person.id, metric],
      )
    ).rows,
  ).toHaveLength(1);
});

it("lists visible owners in pages with one owner audit event per page", async () => {
  const person = await identity(["finance_viewer"]);
  const extra = "owner_test.zz_sales";
  await migrator.query(
    "insert into catalog_node(id,kind,layer,name,dataset,datasets,attrs) values($1,'metric','semantic','zz_sales','owner_test','{owner_test}','{}')",
    [`metric:${extra}`],
  );
  try {
    const response = await send(
      "/metrics/owners?limit=1",
      "GET",
      person.cookie,
    );
    expect(response.status).toBe(200);
    const first = z
      .object({
        metrics: z.array(z.object({ metric: z.string() })),
        next_cursor: z.string(),
      })
      .parse(await response.json());
    expect(first.metrics).toEqual([{ metric }]);
    expect(
      await (
        await send(
          `/metrics/owners?limit=1&cursor=${first.next_cursor}`,
          "GET",
          person.cookie,
        )
      ).json(),
    ).toMatchObject({ metrics: [{ metric: extra }], next_cursor: null });
    expect(
      (
        await pool.query(
          "select action from audit_event where principal_id=$1 and action='access_metric_read'",
          [person.id],
        )
      ).rows,
    ).toEqual([
      { action: "access_metric_read" },
      { action: "access_metric_read" },
    ]);
  } finally {
    await migrator.query("delete from catalog_node where id=$1", [
      `metric:${extra}`,
    ]);
  }
  const hidden = await identity(["viewer"]);
  expect(
    await (await send("/metrics/owners", "GET", hidden.cookie)).json(),
  ).toEqual({ metrics: [], next_cursor: null });
});

it("clears folded email ownership and titles when the person is erased", async () => {
  const person = await identity(["finance_viewer"]);
  await migrator.query(
    "insert into metric_owner(metric_key,email,assigned_by) values('owner_test.erased',$1,'test')",
    [person.email],
  );
  await migrator.query(
    "insert into person_title(email,title,set_by) values($1,'Finance lead','test')",
    [person.email],
  );
  await migrator.query(
    "delete from access_assignment where accepted_user_id=$1",
    [person.id],
  );
  await migrator.query('delete from "user" where id=$1', [person.id]);
  expect(
    (
      await pool.query(
        "select from metric_owner where email=$1 union all select from person_title where email=$1",
        [person.email],
      )
    ).rows,
  ).toEqual([]);
});

it("makes hidden owner reads and assignments indistinguishable from missing metrics", async () => {
  const person = await identity(["viewer"]);
  for (const [suffix, method, body] of [
    ["owners", "GET", undefined],
    ["owner", "PUT", { email: person.email }],
  ] as const) {
    const hidden = await send(
      `/metrics/${metric}/${suffix}`,
      method,
      person.cookie,
      body,
    );
    const missing = await send(
      `/metrics/missing.metric/${suffix}`,
      method,
      person.cookie,
      body,
    );
    expect(hidden.status).toBe(404);
    expect(await hidden.json()).toEqual(await missing.json());
  }
});

it("refuses title changes by a non-admin and read-only CLI token", async () => {
  const person = await identity(["finance_viewer"]);
  const response = await send(
    `/admin/people/${person.email}/title`,
    "PUT",
    person.cookie,
    { title: "Finance lead" },
  );
  expect(response.status).toBe(403);
  expect(
    (
      await pool.query("select from person_title where email=$1", [
        person.email,
      ])
    ).rows,
  ).toEqual([]);
});

it("refuses owner, follow and title writes during impersonation", async () => {
  const admin = await identity(["admin"]);
  const person = await identity(["finance_viewer"]);
  const started = await from(app, "/api/auth/impersonation/start", {
    method: "POST",
    headers: {
      cookie: admin.cookie,
      origin: BASE,
      "content-type": "application/json",
    },
    body: JSON.stringify({ person_id: person.id }),
  });
  expect(started.status).toBe(200);
  const cookie = started.headers
    .getSetCookie()
    .map((each) => each.split(";")[0])
    .join("; ");
  for (const path of [
    `/metrics/${metric}/owner`,
    `/me/follows/${metric}`,
    `/admin/people/${person.email}/title`,
  ]) {
    const response = await send(path, "PUT", cookie, {
      email: person.email,
      title: "Lead",
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: "forbidden",
    });
  }
});

it("tells an impersonating admin who owns a metric by name, never by address", async () => {
  const admin = await identity(["admin"]);
  const person = await identity(["finance_viewer"]);
  const owner = await identity(["finance_viewer"]);
  await migrator.query(`update "user" set name='Sam Reyes' where id=$1`, [
    owner.id,
  ]);
  expect(
    (
      await send(`/metrics/${metric}/owner`, "PUT", admin.cookie, {
        email: owner.email,
      })
    ).status,
  ).toBe(200);
  // The list is the owner read an impersonated session is let through to: the
  // home page shows the person viewed what they own.
  async function readOwner(cookie: string) {
    const response = await send("/metrics/owners?limit=200", "GET", cookie);
    expect(response.status).toBe(200);
    const listed = z
      .object({
        metrics: z.array(
          z.object({
            metric: z.string(),
            owner: z
              .strictObject({
                email: z.string().optional(),
                name: z.string().nullable(),
                title: z.string().nullable(),
              })
              .nullable(),
          }),
        ),
      })
      .parse(await response.json()).metrics;
    return listed.find((each) => each.metric === metric)?.owner;
  }
  async function impersonate(as: { id: string }) {
    const by = await identity(["admin"]);
    const started = await from(app, "/api/auth/impersonation/start", {
      method: "POST",
      headers: {
        cookie: by.cookie,
        origin: BASE,
        "content-type": "application/json",
      },
      body: JSON.stringify({ person_id: as.id }),
    });
    expect(started.status).toBe(200);
    return started.headers
      .getSetCookie()
      .map((each) => each.split(";")[0])
      .join("; ");
  }
  expect(await readOwner(admin.cookie)).toMatchObject({ email: owner.email });
  const seen = await readOwner(await impersonate(person));
  expect(seen).toEqual({ name: "Sam Reyes", title: null });
  // Reading as the owner, the address is the reader's own.
  expect(await readOwner(await impersonate(owner))).toMatchObject({
    email: owner.email,
  });
});

it("refuses owner, follow and title writes by an admin service account", async () => {
  const account = await enrolled({ roles: ["admin"] });
  const issued = await account.token();
  expect(issued.status).toBe(200);
  const token = z
    .object({ access_token: z.string() })
    .parse(await issued.json());
  const targetApp = createApp({
    pool,
    auth: account.built.auth,
    logger,
    gitSha: "test",
    metricOwners: service,
    adminPeople,
  });
  for (const path of [
    `/metrics/${metric}/owner`,
    `/me/follows/${metric}`,
    "/admin/people/person@example.com/title",
  ]) {
    const response = await from(targetApp, `/api/v1${path}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${token.access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ email: "person@example.com", title: "Lead" }),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: "access.person_required",
    });
  }
});

it("lets a project policy grant its owning team's lead permission", async () => {
  const policy = startCerbosPolicy({
    "metric.yaml": `
    - actions: [assign_owner]
      effect: EFFECT_ALLOW
      roles: [finance_lead]
      condition:
        match:
          expr: R.attr.owner_team == "finance"
`,
  });
  try {
    const lead = await identity(["finance_lead", "finance_viewer"]);
    const target = await identity(["finance_viewer"]);
    const leadService = createMetricOwners({
      pool,
      logger,
      authorizer: createAuthorizer(policy.url),
      baseUrl: new URL(BASE),
      catalog: {
        names: () => ["owner_test"],
        attributes: () =>
          Promise.resolve(datasetAttributes(["domain:finance"])),
      },
    });
    const leadApp = createApp({
      pool,
      auth: built.auth,
      logger,
      gitSha: "test",
      metricOwners: leadService,
    });
    const response = await from(leadApp, `/api/v1/metrics/${metric}/owner`, {
      method: "PUT",
      headers: {
        cookie: lead.cookie,
        origin: BASE,
        "content-type": "application/json",
      },
      body: JSON.stringify({ email: target.email }),
    });
    expect(response.status).toBe(200);
    expect(
      (
        await pool.query("select email from metric_owner where metric_key=$1", [
          metric,
        ])
      ).rows,
    ).toEqual([{ email: target.email }]);
  } finally {
    policy.close();
  }
});

it("refuses invalid owner-list pagination with an actionable query refusal", async () => {
  const person = await identity(["admin"]);
  const response = await send("/metrics/owners?limit=0", "GET", person.cookie);
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({
    error: "invalid_body",
    field: "query",
    value: JSON.stringify({ limit: "0" }),
    suggestion: "Omit limit and cursor for the first page.",
  });
});

it("returns titles only through the authorized People list", async () => {
  const admin = await identity(["admin"]);
  const person = await identity(["finance_viewer"]);
  expect(
    (
      await send(`/admin/people/${person.email}/title`, "PUT", admin.cookie, {
        title: "Finance lead",
      })
    ).status,
  ).toBe(200);
  const listed = await send("/admin/people?limit=200", "GET", admin.cookie);
  expect(listed.status).toBe(200);
  const answer = z
    .object({
      people: z.array(
        z.object({ email: z.string(), title: z.string().nullable() }),
      ),
    })
    .parse(await listed.json());
  expect(
    answer.people.find((entry) => entry.email === person.email)?.title,
  ).toBe("Finance lead");
  expect((await send("/admin/people", "GET", person.cookie)).status).toBe(403);
});

it("names an owner by the one naming rule, on every channel", async () => {
  const admin = await identity(["admin"]);
  const owner = await identity(["finance_viewer"]);
  expect(
    (
      await send(`/metrics/${metric}/owner`, "PUT", admin.cookie, {
        email: owner.email,
      })
    ).status,
  ).toBe(200);
  const reader = createMetricOwnerReader({ pool });
  const browser: Principal = {
    kind: "person",
    id: admin.id,
    roles: ["admin"],
    attributes: {},
    via: "browser",
    client_id: null,
    connection: { kind: "session", id: admin.session.id },
  };
  const mcp: Principal = {
    ...browser,
    via: "mcp",
    client_id: "test-client",
    connection: undefined,
  };
  const ownerName = async (principal: Principal) =>
    (await reader.ownerOf(principal, metric, ["owner_test"]))?.name;
  const rename = (name: string) =>
    migrator.query('update "user" set name=$2 where id=$1', [owner.id, name]);
  await rename("Sam Reyes");
  expect(await ownerName(browser)).toBe("Sam Reyes");
  expect(await ownerName(mcp)).toBe("Sam Reyes");
  expect(await ownerName({ ...browser, via: "download_link" })).toBeNull();
  // A sign-in with no name of its own stores its address as the name.
  await rename(owner.email);
  expect(await ownerName(browser)).toBe(owner.email);
  expect(await ownerName(mcp)).toBeNull();
  expect(
    (await send(`/metrics/${metric}/owner`, "DELETE", admin.cookie)).status,
  ).toBe(200);
});
