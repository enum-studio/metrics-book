import {
  tagWithheld,
  withheld as ceiling,
} from "../../test/assistant-ceiling.js";
import { startCerbosPolicy } from "../../test/cerbos-policy.js";
import { type Authorizer, createAuthorizer } from "../access/authorize.js";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import {
  BASE,
  build,
  pool,
  migrator,
  signIn,
} from "../../test/service-account.js";
import { roleUrl } from "../../test/database.js";
import { datasetAttributes } from "../../test/project-catalog.js";
import { logger } from "../../test/log-sink.js";
import { createApp } from "../app.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createCatalogService } from "./catalog.js";
import { createTeamAlerts, teamAlertShape } from "./team-alerts.js";
import { createAlertEditors } from "./alert-editors.js";
import { createPersonalAlerts } from "./personal-alerts.js";
import type { Principal } from "../access/principal.js";
import { createNotificationSettings } from "./notification-settings.js";
import type { MetricReading } from "./query-masking.js";
const policy = startCerbosPolicy({});
const authorizer = createAuthorizer(policy.url);
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const audit = createAuditLog(auditPool, pool);
const datasets = {
  names: () => ["team_sales"],
  attributes: () => Promise.resolve(datasetAttributes(["domain:sales"])),
};
const catalog = createCatalogService({
  commit: "test",
  pool,
  authorizer,
  audit,
  catalog: datasets,
  reports: { visibleReportIds: () => Promise.resolve([]) },
});
const deps = {
  pool,
  audit,
  catalog,
  gitSha: "test",
  datasets,
  authorizer,
  teams: ["finance", "partners"],
  weekStarts: "monday",
};
const service = createTeamAlerts(deps);
const editors = createAlertEditors({
  teams: deps.teams,
  pool,
  authorizer,
  baseUrl: new URL(BASE),
});
const built = build([]);
const app = createApp({
  pool,
  auth: built.auth,
  logger,
  gitSha: "test",
  teamAlerts: service,
  alertEditors: editors,
  personalAlerts: createPersonalAlerts({
    ...deps,
    available: ["inbox"],
    limiter: { reserve: () => Promise.resolve({ allowed: true }) },
  }),
});
const people: Record<string, { cookie: string; principal: Principal }> = {};
let id: string;
let revision: string;
const body = {
  label: "Sales low",
  metric: "team_sales.sales",
  when: { below: 100 },
  grain: "day",
  severity: "warning",
};
async function request(
  who: string,
  method: string,
  path: string,
  body?: object,
) {
  const user = people[who];
  if (!user) throw new Error("Missing fixture person");
  if (method === "DELETE" && body && "revision" in body) {
    path += `${path.includes("?") ? "&" : "?"}revision=${String(body.revision)}`;
    body = undefined;
  }
  return app.request(`/api/v1${path}`, {
    method,
    headers: {
      cookie: user.cookie,
      origin: BASE,
      "content-type": "application/json",
    },
    ...(body && { body: JSON.stringify(body) }),
  });
}
beforeAll(async () => {
  for (const [name, roles] of Object.entries({
    admin: ["admin", "finance"],
    editor: ["finance", "viewer"],
    member: ["finance"],
    outsider: ["viewer"],
  })) {
    const cookie = await signIn(built, roles);
    const session = await built.auth.api.getSession({
      headers: new Headers({ cookie }),
    });
    if (!session) throw new Error("Missing session");
    people[name] = {
      cookie,
      principal: {
        kind: "person",
        id: session.user.id,
        roles,
        attributes: {},
        via: "browser",
        client_id: null,
        connection: { kind: "session", id: session.session.id },
      },
    };
  }
  await migrator.query(
    "insert into catalog_sync(git_sha,status,finished_at) values('test','passed',now())",
  );
  await migrator.query(`insert into catalog_node(id,kind,layer,name,dataset,datasets,attrs) values
    ('dataset:team_sales','dataset','semantic','team_sales','team_sales','{team_sales}',jsonb_build_object('semantic_source_digest',repeat('a',64),'row_scoped',false,'tags',array['domain:sales'])),
    ('metric:team_sales.sales','metric','semantic','sales','team_sales','{team_sales}','{"values":{"date":"orders.date","periods":["28d"],"period":"28d","compare":"none","grain":"day","breakdowns":{},"breakdown":"none"}}')`);
  const response = await request("admin", "POST", "/curation/alert-editors", {
    role: "finance",
    revision: "0",
    people: [people.editor?.principal.id],
  });
  expect(response.status, await response.clone().text()).toBe(200);
});
afterAll(async () => {
  await auditPool.end();
  policy.close();
});
it("lets an editor create a team rule, and audits the admin's explicit editor grant", async () => {
  const response = await request(
    "editor",
    "POST",
    "/teams/finance/alerts",
    body,
  );
  expect(response.status, await response.clone().text()).toBe(200);
  const result = z
    .object({ applied: z.literal(true), alert: teamAlertShape })
    .parse(await response.json());
  id = result.alert.id;
  revision = result.alert.revision;
  expect(result.alert).toMatchObject({
    team: "finance",
    can_edit: true,
    recipient_count: 3,
    muted: false,
  });
  expect(
    (
      await pool.query(
        "select action from audit_event where action='access_alert_editors_set' and resource_id='finance'",
      )
    ).rowCount,
  ).toBe(1);
});
it("lists team alerts and editor names without changing the personal list", async () => {
  const response = await request("member", "GET", "/me/alerts");
  expect(response.status).toBe(200);
  const listed = z
    .object({
      alerts: z.array(z.unknown()),
      teams: z.array(z.object({ role: z.string(), can_edit: z.boolean() })),
      team_alerts: z.array(teamAlertShape),
    })
    .parse(await response.json());
  expect(listed.alerts).toEqual([]);
  expect(listed.teams.find((t) => t.role === "finance")).toEqual({
    role: "finance",
    can_edit: false,
  });
  expect(
    listed.team_alerts.map((a) => ({ id: a.id, can_edit: a.can_edit })),
  ).toEqual([{ id, can_edit: false }]);
  const outsider = await request("outsider", "GET", "/me/alerts");
  expect(await outsider.json()).toMatchObject({ team_alerts: [] });
});
it("refuses every editor write to non-editors, including admins, with a named editor suggestion", async () => {
  for (const who of ["member", "admin"])
    for (const [method, path, value] of [
      ["POST", "/teams/finance/alerts", body],
      ["PATCH", `/teams/finance/alerts/${id}`, { revision, enabled: false }],
      ["DELETE", `/teams/finance/alerts/${id}`, { revision }],
      ["POST", `/teams/finance/alerts/${id}/reset`, undefined],
    ] as const) {
      const response = await request(who, method, path, value);
      expect(response.status).toBe(403);
      const refusal = z
        .object({ error: z.string(), team: z.string(), suggestion: z.string() })
        .parse(await response.json());
      expect(refusal.error).toBe("alerts.not_team_editor");
      expect(refusal.team).toBe("finance");
      expect(refusal.suggestion).toContain("alert editors");
    }
});
it("makes hidden history, writes and mutes indistinguishable from missing", async () => {
  for (const [method, suffix, value] of [
    ["GET", "/history", undefined],
    ["PATCH", "", { revision, enabled: false }],
    ["DELETE", "", { revision }],
    ["POST", "/reset", undefined],
  ] as const) {
    const hidden = await request(
      "outsider",
      method,
      `/teams/finance/alerts/${id}${suffix}`,
      value,
    );
    const missing = await request(
      "outsider",
      method,
      `/teams/finance/alerts/${randomUUID()}${suffix}`,
      value,
    );
    expect(hidden.status).toBe(404);
    expect(await hidden.json()).toEqual(await missing.json());
  }
  const hidden = await request(
    "outsider",
    "PUT",
    `/me/team-alerts/${id}/mute`,
    { muted: true },
  );
  const missing = await request(
    "outsider",
    "PUT",
    `/me/team-alerts/${randomUUID()}/mute`,
    { muted: true },
  );
  expect(hidden.status).toBe(404);
  expect(await hidden.json()).toEqual(await missing.json());
});
it("mutes only the caller and validates dry runs without saving rule, mute or history", async () => {
  const before = (await pool.query("select count(*) from team_alert_change"))
    .rows;
  expect(
    (
      await request(
        "editor",
        "PATCH",
        `/teams/finance/alerts/${id}?dry_run=true`,
        { revision, label: "Preview" },
      )
    ).status,
  ).toBe(200);
  expect(
    (
      await request(
        "member",
        "PUT",
        `/me/team-alerts/${id}/mute?dry_run=true`,
        { muted: true },
      )
    ).status,
  ).toBe(200);
  expect(
    (await pool.query("select count(*) from team_alert_change")).rows,
  ).toEqual(before);
  expect((await pool.query("select * from team_alert_mute")).rowCount).toBe(0);
  expect(
    (
      await request("member", "PUT", `/me/team-alerts/${id}/mute`, {
        muted: true,
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await pool.query("select user_id from team_alert_mute where rule_id=$1", [
        id,
      ])
    ).rows,
  ).toEqual([{ user_id: people.member?.principal.id }]);
  expect(
    (
      await request("member", "PUT", `/me/team-alerts/${id}/mute`, {
        muted: false,
      })
    ).status,
  ).toBe(200);
});
it("says when a check of an alert last passed, its own or a data run's of its dataset since it exists, and when its own failed", async () => {
  const listed = async () =>
    z
      .object({ team_alerts: z.array(teamAlertShape) })
      .parse(await (await request("editor", "GET", "/me/alerts")).json())
      .team_alerts.find((alert) => alert.id === id);
  // Saved a moment ago and not checked yet.
  expect(await listed()).toMatchObject({
    last_checked_at: null,
    checking: true,
  });
  const own = new Date(Date.now() - 60_000).toISOString();
  await migrator.query(
    "update alert_check set status='passed',finished_at=$2,evaluated=1 where team_rule_id=$1",
    [id, own],
  );
  expect(await listed()).toMatchObject({
    last_checked_at: own,
    checking: false,
    check_failed: false,
  });
  const runs: string[] = [];
  const checkedByRun = async (
    dataset: string,
    at: string,
    status = "passed",
    { asked = at, evaluated = 1 } = {},
  ) => {
    const run = randomUUID();
    runs.push(run);
    await migrator.query(
      "insert into run(id,job,trigger,git_sha,status) values($1,'chain','manual','test','passed')",
      [run],
    );
    await migrator.query(
      "insert into alert_check(run_id,datasets,status,finished_at,requested_at,evaluated) values($1,array[$2],$4,$3,$5,$6)",
      [run, dataset, at, status, asked, evaluated],
    );
  };
  try {
    const later = new Date(Date.now() + 60_000).toISOString();
    await checkedByRun("another_dataset", later);
    // A run that ended before the alert was made said nothing about it.
    await migrator.query(
      "update alert_check set finished_at=null,status='pending' where team_rule_id=$1",
      [id],
    );
    await checkedByRun("team_sales", "2026-01-01T00:00:00.000Z");
    expect(await listed()).toMatchObject({
      last_checked_at: null,
      checking: true,
    });
    // One that was asked for before the last save may have read the older alert.
    await checkedByRun("team_sales", later, "passed", {
      asked: "2026-01-01T00:00:00.000Z",
    });
    // One that evaluated nobody looked at no number.
    await checkedByRun("team_sales", later, "passed", { evaluated: 0 });
    expect(await listed()).toMatchObject({ last_checked_at: null });
    // A run whose checks failed may have told no one.
    await checkedByRun("team_sales", later, "failed");
    expect(await listed()).toMatchObject({ last_checked_at: null });
    await migrator.query(
      "update alert_check set status='failed',finished_at=$2 where team_rule_id=$1",
      [id, own],
    );
    expect(await listed()).toMatchObject({
      last_checked_at: null,
      checking: false,
      check_failed: true,
      check_retries: false,
    });
    // One that waits for another try is not at work, and says that it failed.
    await migrator.query(
      "update alert_check set status='pending',finished_at=null,attempts=1,not_before=now()+interval '5 minutes' where team_rule_id=$1",
      [id],
    );
    expect(await listed()).toMatchObject({
      last_checked_at: null,
      checking: false,
      check_failed: true,
      check_retries: true,
    });
    // Its next try is due.
    await migrator.query(
      "update alert_check set not_before=now()-interval '1 second' where team_rule_id=$1",
      [id],
    );
    expect(await listed()).toMatchObject({
      checking: true,
      check_failed: false,
      check_retries: false,
    });
    await migrator.query(
      "update alert_check set status='failed',finished_at=$2,attempts=0,not_before=null where team_rule_id=$1",
      [id, own],
    );
    await checkedByRun("team_sales", later);
    // One asked for before the save that takes longer does not hide it.
    await checkedByRun(
      "team_sales",
      new Date(Date.now() + 120_000).toISOString(),
      "passed",
      { asked: "2026-01-01T00:00:00.000Z" },
    );
    expect(await listed()).toMatchObject({
      last_checked_at: later,
      check_failed: false,
    });
    // Its own check found nobody to evaluate it for: no run says otherwise.
    await migrator.query(
      "update alert_check set status='passed',evaluated=0 where team_rule_id=$1",
      [id],
    );
    expect(await listed()).toMatchObject({
      last_checked_at: null,
      checking: false,
      check_failed: false,
    });
    // As it was: the next test starts while its own check waits.
    await migrator.query(
      "update alert_check set status='pending',finished_at=null where team_rule_id=$1",
      [id],
    );
  } finally {
    await migrator.query("delete from run where id=any($1)", [runs]);
  }
});
it("resets a team alert for an editor only, with the reason in the audit, and changes nothing on a dry run", async () => {
  const path = `/teams/finance/alerts/${id}/reset`;
  const state = async () =>
    (
      await pool.query<{ reset: boolean; status: string; revision: string }>(
        `select r.reset_at is not null as reset,c.status,r.revision from team_alert_rule r
          join alert_check c on c.team_rule_id=r.id where r.id=$1`,
        [id],
      )
    ).rows[0];
  const pending = await request("editor", "POST", path);
  expect(pending.status).toBe(409);
  expect(await pending.json()).toMatchObject({ error: "alerts.being_checked" });
  await migrator.query(
    "update alert_check set status='passed',finished_at=now() where team_rule_id=$1",
    [id],
  );
  const dry = await request("editor", "POST", `${path}?dry_run=true`);
  expect(await dry.json()).toMatchObject({ applied: false, reset: false, id });
  expect(await state()).toEqual({ reset: false, status: "passed", revision });

  const foreign = await app.request(`/api/v1${path}`, {
    method: "POST",
    headers: {
      cookie: people.editor?.cookie ?? "",
      origin: "https://other.invalid",
    },
  });
  expect(foreign.status).toBe(403);
  const done = await request("editor", "POST", path);
  expect(done.status, await done.clone().text()).toBe(200);
  expect(await done.json()).toMatchObject({ applied: true, reset: true, id });
  expect(await state()).toEqual({ reset: true, status: "pending", revision });
  expect(
    (
      await pool.query(
        `select action,decision,reason from audit_event where resource_id=$1 and principal_id=$2
          and reason='reset' order by action,decision`,
        [id, people.editor?.principal.id],
      )
    ).rows,
  ).toEqual([
    { action: "team_alert_decision", decision: "allow", reason: "reset" },
    // The dry run decided too, and reset nothing.
    { action: "team_alert_decision", decision: "allow", reason: "reset" },
    { action: "team_alert_decision", decision: "deny", reason: "reset" },
    { action: "team_alert_reset", decision: "allow", reason: "reset" },
  ]);

  // Each reset tells the whole team, so the next one waits, in a dry run too.
  await migrator.query(
    "update alert_check set status='passed',finished_at=now() where team_rule_id=$1",
    [id],
  );
  for (const query of ["", "?dry_run=true"]) {
    const again = await request("editor", "POST", `${path}${query}`);
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({
      error: "alerts.reset_recently",
      field: "id",
      rule: expect.stringContaining("once in 10 minutes") as string,
      suggestion: expect.stringMatching(
        /^Reset it again in \d+ minutes?, from \d\d:\d\d UTC\.$/u,
      ) as string,
    });
  }

  // A project alert changes in git, whether or not one has this name.
  const project = await request(
    "editor",
    "POST",
    "/teams/finance/alerts/sales_drop/reset",
  );
  expect(project.status).toBe(409);
  expect(await project.json()).toMatchObject({
    error: "alerts.project_alert",
    field: "id",
  });
});
it("refuses a reset while a message of the alert is being sent, and says so", async () => {
  const made = z.object({ alert: teamAlertShape }).parse(
    await (
      await request("editor", "POST", "/teams/finance/alerts", {
        ...body,
        label: "Being sent",
      })
    ).json(),
  ).alert;
  const period = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  try {
    await migrator.query(
      "update alert_check set status='passed',finished_at=now() where team_rule_id=$1",
      [made.id],
    );
    const note = await migrator.query<{ id: string }>(
      `insert into notification(recipient_user_id,rule,severity,metric,period,"group",withheld,link)
        values($1,$2,'warning','team_sales.sales',$3,'{}',true,'/catalog/metrics/team_sales/sales') returning id`,
      [people.member?.principal.id, made.name, period],
    );
    await migrator.query(
      `insert into notification_delivery(notification_id,channel,status,due_at,batch_key,attempted_at)
        values($1,'email','sending',now(),'digest',now())`,
      [note.rows[0]?.id],
    );
    for (const query of ["", "?dry_run=true"]) {
      const response = await request(
        "editor",
        "POST",
        `/teams/finance/alerts/${made.id}/reset${query}`,
      );
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        error: "alerts.being_sent",
        field: "id",
        suggestion: "Wait a minute for the message to end, then reset it.",
      });
    }
    expect(
      (
        await pool.query("select id from notification where rule=$1", [
          made.name,
        ])
      ).rowCount,
    ).toBe(1);
  } finally {
    await migrator.query("delete from notification where rule=$1", [made.name]);
    await migrator.query("delete from team_alert_rule where id=$1", [made.id]);
  }
});
it("resets a weekly alert from the project's own first day of the week", async () => {
  const editor = people.editor?.principal;
  if (!editor) throw new Error("Missing editor");
  const made = z.object({ alert: teamAlertShape }).parse(
    await (
      await request("editor", "POST", "/teams/finance/alerts", {
        ...body,
        label: "Weekly sales",
        grain: "week",
      })
    ).json(),
  ).alert;
  await migrator.query(
    "update alert_check set status='passed',finished_at=now() where team_rule_id=$1",
    [made.id],
  );
  try {
    for (const [weekStarts, weekday] of [
      ["sunday", 0],
      ["saturday", 6],
      ["monday", 1],
    ] as const) {
      const { period } = await createTeamAlerts({ ...deps, weekStarts }).reset(
        editor,
        randomUUID(),
        "finance",
        made.id,
        true,
      );
      const start = new Date(period);
      expect(start.getUTCDay(), weekStarts).toBe(weekday);
      // The last complete week: it ended within the last seven days.
      const ended = (Date.now() - start.getTime()) / 86_400_000 - 7;
      expect(ended, weekStarts).toBeGreaterThanOrEqual(0);
      expect(ended, weekStarts).toBeLessThan(7.01);
    }
  } finally {
    await migrator.query("delete from team_alert_rule where id=$1", [made.id]);
  }
});
it("refuses a reset by an editor who may not query the metric", async () => {
  const denied: Authorizer = {
    ...authorizer,
    authorize: async (...args) =>
      args[1] === "query"
        ? args[2].map(() => false)
        : authorizer.authorize(...args),
  };
  const editor = people.editor?.principal;
  if (!editor) throw new Error("Missing editor");
  await migrator.query(
    "update alert_check set status='passed',finished_at=now() where team_rule_id=$1",
    [id],
  );
  await expect(
    createTeamAlerts({ ...deps, authorizer: denied }).reset(
      editor,
      randomUUID(),
      "finance",
      id,
    ),
  ).rejects.toMatchObject({ status: 404, code: "metric_not_found" });
  expect(
    (
      await pool.query("select status from alert_check where team_rule_id=$1", [
        id,
      ])
    ).rows,
  ).toEqual([{ status: "passed" }]);
});
it("refuses threshold probing by an editor who cannot query the metric", async () => {
  const member = people.member?.principal;
  if (!member) throw new Error("Missing member");
  await migrator.query(
    "insert into team_alert_editor(role,user_id,added_by) values('finance',$1,'test')",
    [member.id],
  );
  const before = (
    await pool.query("select * from alert_check where team_rule_id=$1", [id])
  ).rows;
  const response = await request(
    "member",
    "PATCH",
    `/teams/finance/alerts/${id}`,
    { revision, when: { below: 50 } },
  );
  expect(response.status).toBe(404);
  expect(await response.json()).toMatchObject({ error: "metric_not_found" });
  expect(
    (await pool.query("select * from alert_check where team_rule_id=$1", [id]))
      .rows,
  ).toEqual(before);
  await migrator.query(
    "delete from team_alert_editor where role='finance' and user_id=$1",
    [member.id],
  );
});
it("redacts metadata and history for members refused describe and permits MCP member reads and consented mutes", async () => {
  const member = people.member?.principal;
  if (!member) throw new Error("Missing member");
  const mcp = { ...member, via: "mcp" as const, scopes: ["metrics:read"] };
  const listed = await service.list(mcp, randomUUID());
  expect(listed.team_alerts.find((a) => a.id === id)).toMatchObject({
    withheld: true,
    label: null,
    metric: null,
    when: null,
    latest_change: {
      withheld: true,
      after: { label: null, metric: null, condition: null },
    },
  });
  const history = await service.history(mcp, randomUUID(), "finance", id);
  expect(history.history[0]).toMatchObject({
    withheld: true,
    after: { label: null, metric: null, condition: null },
  });
  expect(history.history[0]?.at).toMatch(/Z$/);
  await expect(service.mute(mcp, randomUUID(), id, true)).rejects.toMatchObject(
    { status: 403 },
  );
  expect(
    await service.mute(
      { ...mcp, scopes: ["metrics:read", "alerts:write"] },
      randomUUID(),
      id,
      true,
    ),
  ).toMatchObject({ muted: true });
  await service.mute(
    { ...mcp, scopes: ["metrics:read", "alerts:write"] },
    randomUUID(),
    id,
    false,
  );
});
it("tells the people around a team rule by the one naming rule", async () => {
  const member = people.member?.principal;
  const editor = people.editor?.principal;
  if (!member || !editor) throw new Error("Missing people");
  const mcp = { ...member, via: "mcp" as const, scopes: ["metrics:read"] };
  const rename = (name: string) =>
    migrator.query('update "user" set name=$2 where id=$1', [editor.id, name]);
  const before = await migrator.query<{ name: string; email: string }>(
    'select name,email from "user" where id=$1',
    [editor.id],
  );
  onTestFinished(async () => {
    await rename(before.rows[0]?.name ?? "");
  });
  const names = async (principal: Principal) => {
    const listed = await service.list(principal, randomUUID());
    const rule = listed.team_alerts.find((a) => a.id === id);
    const history = await service.history(
      principal,
      randomUUID(),
      "finance",
      id,
    );
    return [
      listed.teams
        .find((t) => t.role === "finance")
        ?.editors.find((e) => e.id === editor.id)?.name,
      rule?.created_by.name,
      rule?.latest_change?.actor.name,
      history.history.at(-1)?.actor.name,
    ];
  };
  await rename("Sam Reyes");
  const plain = ["Sam Reyes", "Sam Reyes", "Sam Reyes", "Sam Reyes"];
  expect(await names(member)).toEqual(plain);
  expect(await names(mcp)).toEqual(plain);
  const address = before.rows[0]?.email ?? "";
  await rename(address);
  expect(await names(member)).toEqual([address, address, address, address]);
  expect(await names(mcp)).toEqual([null, null, null, null]);
});
it("records one decision outcome for no-change and stale writes", async () => {
  const person = people.editor?.principal;
  if (!person) throw new Error("Missing editor");
  for (const [input, code] of [
    [{ revision, label: body.label }, "alerts.no_change"],
    [{ revision: randomUUID(), label: "Stale" }, "alerts.stale_revision"],
  ] as const) {
    const requestId = randomUUID();
    await expect(
      service.change(person, requestId, "finance", id, input, "update"),
    ).rejects.toMatchObject({ code });
    expect(
      (
        await pool.query(
          "select decision,reason from audit_event where request_id=$1 and action='team_alert_decision'",
          [requestId],
        )
      ).rows,
    ).toEqual([{ decision: "deny", reason: "update" }]);
  }
});
it("skips a denied team and records one list decision across all roles", async () => {
  const editor = people.editor?.principal;
  if (!editor) throw new Error("Missing editor");
  const requestId = randomUUID();
  await service.list(editor, requestId);
  expect(
    (
      await pool.query(
        "select decision from audit_event where request_id=$1 and action='team_alert_decision'",
        [requestId],
      )
    ).rows,
  ).toEqual([{ decision: "allow" }]);
  const denied = startCerbosPolicy({
    "team_alert.yaml": `
    - actions: [view]
      effect: EFFECT_DENY
      roles: ["*"]
      condition:
        match:
          expr: R.attr.team == "finance"
`,
  });
  try {
    const filtered = createTeamAlerts({
      ...deps,
      teams: ["finance", "viewer"],
      authorizer: createAuthorizer(denied.url),
    });
    const listed = await filtered.list(editor, randomUUID());
    expect(listed.team_alerts).toEqual([]);
    expect(listed.teams.map((team) => team.role)).toEqual(["viewer"]);
  } finally {
    denied.close();
  }
});
it("changes, pauses, resumes and deletes with explicit revisions and visible history", async () => {
  for (const changes of [
    {
      label: body.label,
      grain: body.grain,
      severity: body.severity,
      enabled: true,
      when: { below: 101 },
    },
    { label: "Updated" },
    { enabled: false },
    { enabled: true },
  ]) {
    const response = await request(
      "editor",
      "PATCH",
      `/teams/finance/alerts/${id}`,
      { revision, ...changes },
    );
    expect(response.status, await response.clone().text()).toBe(200);
    revision = z.object({ alert: teamAlertShape }).parse(await response.json())
      .alert.revision;
  }
  expect(
    (
      await request("editor", "PATCH", `/teams/finance/alerts/${id}`, {
        revision: randomUUID(),
        label: "Stale",
      })
    ).status,
  ).toBe(409);
  const history = await request(
    "member",
    "GET",
    `/teams/finance/alerts/${id}/history`,
  );
  expect(history.status).toBe(200);
  expect(
    z
      .object({ history: z.array(z.object({ action: z.string() })) })
      .parse(await history.json())
      .history.map((h) => h.action),
  ).toEqual(["resume", "pause", "update", "update", "create"]);
  expect(
    (
      await request("editor", "DELETE", `/teams/finance/alerts/${id}`, {
        revision,
      })
    ).status,
  ).toBe(200);
});
it("retains deleted history and refuses malformed team paths and unknown editor teams", async () => {
  const history = await request(
    "member",
    "GET",
    `/teams/finance/alerts/${id}/history`,
  );
  expect(history.status).toBe(200);
  const entries = z
    .object({
      history: z.array(
        z.object({
          action: z.string(),
          at: z.string(),
          before: z.unknown(),
          after: z.unknown(),
          withheld: z.boolean(),
        }),
      ),
    })
    .parse(await history.json()).history;
  expect(entries[0]).toMatchObject({
    action: "delete",
    before: { label: null, metric: null, condition: null },
    after: null,
    withheld: true,
  });
  expect(entries[0]?.at).toMatch(/Z$/);
  for (const role of ["Finance", "x".repeat(64)])
    expect(
      (await request("editor", "POST", `/teams/${role}/alerts`, body)).status,
    ).toBe(400);
  const unknownTeam = await request(
    "admin",
    "POST",
    "/curation/alert-editors",
    {
      role: "unknown_team",
      revision: "0",
      people: [],
    },
  );
  expect(unknownTeam.status).toBe(400);
  expect(await unknownTeam.json()).toMatchObject({
    error: "alert_editors.unknown_team",
  });
});
it("requires an admin and member editors, and checks the editor set revision", async () => {
  expect(
    (
      await request("member", "POST", "/curation/alert-editors", {
        role: "finance",
        revision: "1",
        people: [],
      })
    ).status,
  ).toBe(403);
  expect(
    (await request("member", "GET", "/curation/alert-editors")).status,
  ).toBe(403);
  expect(
    (await request("admin", "GET", "/curation/alert-editors")).status,
  ).toBe(200);
  expect(
    await (
      await request("admin", "POST", "/curation/alert-editors", {
        role: "finance",
        revision: "1",
        people: [people.outsider?.principal.id],
      })
    ).json(),
  ).toMatchObject({ error: "alert_editors.not_member" });
  expect(
    await (
      await request("admin", "POST", "/curation/alert-editors", {
        role: "finance",
        revision: "0",
        people: [],
      })
    ).json(),
  ).toMatchObject({ error: "access.stale_revision" });
  expect(
    (
      await request("admin", "POST", "/curation/alert-editors", {
        role: "finance",
        revision: "1",
        people: [people.editor?.principal.id, people.admin?.principal.id],
      })
    ).status,
  ).toBe(200);
  expect(
    (await request("admin", "POST", "/teams/finance/alerts", body)).status,
  ).toBe(200);
});
it("lets an editor's MCP connector change and mute once the session that approved it has ended, and not after a disconnect", async () => {
  const person = people.editor?.principal;
  if (person?.connection?.kind !== "session") throw new Error("Missing editor");
  const client = `connector-${randomUUID()}`;
  await migrator.query(
    `insert into oauth_client(id,client_id,name,redirect_uris,token_endpoint_auth_method,application_type,grant_types,scopes,disabled)
      values ($1,$1,'Claude','{https://claude.example.com/callback}','none','web','{authorization_code,refresh_token}','{metrics:read,alerts:write,offline_access}',false)`,
    [client],
  );
  await migrator.query(
    `insert into oauth_consent(id,client_id,user_id,scopes,created_at,updated_at)
      values ($1,$2,$3,'{metrics:read,alerts:write,offline_access}',now() at time zone 'UTC',now() at time zone 'UTC')`,
    [randomUUID(), client, person.id],
  );
  await migrator.query(
    `insert into oauth_refresh_token(id,token,client_id,user_id,expires_at,created_at,auth_time,scopes)
      values ($1,$1,$2,$3,(now() at time zone 'UTC')+interval '29 days',now() at time zone 'UTC',
        (now() at time zone 'UTC')-interval '2 days','{metrics:read,alerts:write,offline_access}')`,
    [randomUUID(), client, person.id],
  );
  // Signed out in the browser: the token Better Auth signs now names no session.
  const connector: Principal = {
    ...person,
    via: "mcp",
    client_id: client,
    scopes: ["metrics:read", "alerts:write"],
    connection: {
      kind: "oauth",
      id: client,
      sessionId: null,
      issuedAt: Date.now(),
      expiresAt: Date.now() + 3_600_000,
    },
  };
  const created = await service.change(
    connector,
    randomUUID(),
    "finance",
    null,
    { ...body, label: "From Claude" },
    "create",
  );
  expect(created).toMatchObject({ applied: true });
  const target = z.object({ alert: z.object({ id: z.uuid() }) }).parse(created)
    .alert.id;
  expect(await service.mute(connector, randomUUID(), target, true)).toEqual({
    applied: true,
    id: target,
    muted: true,
  });
  await migrator.query(
    "delete from oauth_consent where user_id=$1 and client_id=$2",
    [person.id, client],
  );
  await expect(
    service.mute(connector, randomUUID(), target, false),
  ).rejects.toMatchObject({ status: 403 });
});
it("rejects unsupported credentials and MCP without consent before a write", async () => {
  const person = people.editor?.principal;
  if (!person) throw new Error("Missing editor");
  for (const override of [
    { kind: "service_account" as const },
    { connection: { kind: "api_key" as const, id: "key" } },
    { via: "mcp" as const, scopes: [] },
    {
      page_export: {
        id: randomUUID(),
        catalog_datasets: [],
        query_datasets: [],
        row_scopes: {},
        alert_sources: {},
        record_sources: {},
        alert_rules: [],
        reference_date: "2026-11-30",
        conditions: [],
        format: "pdf",
        filters: [],
      },
    },
  ])
    await expect(
      service.change(
        { ...person, ...override },
        randomUUID(),
        "finance",
        null,
        body,
        "create",
      ),
    ).rejects.toMatchObject({ status: 403 });
  const admin = people.admin?.principal;
  if (
    admin?.connection?.kind !== "session" ||
    person.connection?.kind !== "session"
  )
    throw new Error("Missing sessions");
  await migrator.query(`insert into oauth_client(id,client_id,name,redirect_uris,token_endpoint_auth_method,application_type,grant_types,scopes,disabled)
    values('team-alert-cli','mb-cli','CLI','{}','none','native','{urn:ietf:params:oauth:grant-type:device_code}','{metrics:read,access:write}',false) on conflict(client_id) do nothing`);
  const cliAdmin: Principal = {
    ...admin,
    via: "api",
    client_id: "mb-cli",
    scopes: ["metrics:read", "access:write"],
    connection: {
      kind: "oauth",
      id: "mb-cli",
      sessionId: admin.connection.id,
      issuedAt: Date.now(),
      expiresAt: Date.now() + 3500000,
    },
  };
  expect(
    await editors.change(cliAdmin, randomUUID(), {
      role: "finance",
      revision: "2",
      people: [admin.id, person.id],
    }),
  ).toMatchObject({ applied: true, revision: "3" });
  await migrator.query(
    "update session set impersonated_by=$2,expires_at=created_at+interval '15 minutes' where id=$1",
    [person.connection.id, admin.id],
  );
  const context = (
    await migrator.query<{ id: string }>(
      "insert into access_impersonation(actor_person_id,target_person_id,actor_session_id,target_session_id,expires_at) values($1,$2,$3,$4,now()+interval '15 minutes') returning id",
      [admin.id, person.id, admin.connection.id, person.connection.id],
    )
  ).rows[0];
  if (!context) throw new Error("Missing impersonation");
  await expect(
    service.change(
      {
        ...person,
        impersonation: {
          id: context.id,
          actor_person_id: admin.id,
          actor_session_id: admin.connection.id,
          expires_at: new Date(Date.now() + 900000).toISOString(),
        },
      },
      randomUUID(),
      "finance",
      null,
      body,
      "create",
    ),
  ).rejects.toMatchObject({ status: 403 });
  const cli: Principal = {
    ...admin,
    via: "api",
    client_id: "mb-cli",
    scopes: ["metrics:read"],
    connection: {
      kind: "oauth",
      id: "mb-cli",
      sessionId: admin.connection.id,
      issuedAt: Date.now(),
      expiresAt: Date.now() + 3600000,
    },
  };
  await expect(
    editors.change(cli, randomUUID(), {
      role: "finance",
      revision: "2",
      people: [],
    }),
  ).rejects.toMatchObject({ code: "access.scope_required" });
});

it("gives alerts and editors to declared teams only, and lets what an access role has left be removed", async () => {
  const outsider = people.outsider?.principal;
  if (!outsider) throw new Error("Missing outsider");
  const asTeam = createAlertEditors({
    teams: ["viewer"],
    pool,
    authorizer,
    baseUrl: new URL(BASE),
  });
  const admin = people.admin?.principal;
  if (!admin) throw new Error("Missing admin");
  const set = (body: object, service = editors, request = randomUUID()) =>
    service.change(admin, request, { role: "viewer", ...body });
  const refused = async (body: object) => {
    const request = randomUUID();
    await expect(set(body, editors, request)).rejects.toMatchObject(unknown);
    const { rows } = await pool.query(
      "select decision,status from audit_event where request_id=$1",
      [request],
    );
    expect(rows).toEqual([{ decision: "deny", status: unknown.code }]);
  };
  const unknown = { status: 400, code: "alert_editors.unknown_team" };
  await refused({ revision: "0", people: [outsider.id] });
  const rows = async () =>
    (await editors.list(admin, randomUUID())).teams.map((team) => [
      team.role,
      team.declared,
    ]);
  expect(await rows()).toEqual([
    ["finance", true],
    ["partners", true],
  ]);
  const own = async () =>
    (await service.list(outsider, randomUUID())).teams.map(({ role }) => role);
  expect(await own()).toEqual([]);

  // As if the role had been a team before: it has editors and an alert, and
  // is listed last.
  const asTeamAlerts = createTeamAlerts({ ...deps, teams: ["viewer"] });
  await set({ revision: "0", people: [outsider.id] }, asTeam);
  const left = [
    ["finance", true],
    ["partners", true],
    ["viewer", false],
  ];
  expect(await rows()).toEqual(left);
  const created = await request(
    "outsider",
    "POST",
    "/teams/viewer/alerts",
    body,
  );
  expect(created.status).toBe(400);
  const refusal = await created.text();
  expect(JSON.parse(refusal)).toMatchObject({
    error: unknown.code,
    value: "viewer",
  });
  // An editor is no admin: the refusal names no team they are not in.
  expect(refusal).not.toMatch(/finance|partners/u);
  await asTeamAlerts.change(
    outsider,
    randomUUID(),
    "viewer",
    null,
    body,
    "create",
  );
  // With the alert left and its last editor gone, an editor can be appointed
  // again: nobody else can remove the alert.
  await set({ revision: "1", people: [] });
  expect(await rows()).toEqual(left);
  await set({ revision: "2", people: [outsider.id] });
  const { rows: alerts } = await pool.query<{ id: string; revision: string }>(
    "select id,revision from team_alert_rule where role='viewer'",
  );
  expect(alerts).toHaveLength(1);
  for (const alert of alerts)
    await service.change(
      outsider,
      randomUUID(),
      "viewer",
      alert.id,
      { revision: alert.revision },
      "delete",
    );
  // Without one, editors only go: nobody new, then the last one.
  const another = people.member?.principal;
  if (!another) throw new Error("Missing member");
  await refused({ revision: "3", people: [outsider.id, another.id] });
  await set({ revision: "3", people: [] });
  expect(await rows()).toEqual([
    ["finance", true],
    ["partners", true],
  ]);
});

// A rule filtered on a field tagged for a tag only `tapii_reader` unmasks, and
// broken down by a field with no tag. The filter value is unique, so its
// absence anywhere in a response, an audit row or history is checkable.
const SECRET = "c_secret_7";
const CUSTOMER = "team_m.customer";
const CHANNEL = "team_m.channel";
async function tagFields() {
  await migrator.query(
    `insert into catalog_node (id, kind, layer, name, description, attrs)
     values ('policy_tag:tapii', 'policy_tag', 'semantic', 'tapii', 'Identifies a person.',
       jsonb_build_object('name', 'tapii', 'description', 'Identifies a person.',
         'applies_when', 'At the source.', 'examples', '["email"]'::jsonb,
         'not_examples', '[]'::jsonb, 'owner', null, 'mask', 'sha256',
         'aggregates', 'allowed'))
     on conflict (id) do nothing`,
  );
  await migrator.query(
    `insert into catalog_node(id,kind,layer,name,dataset,datasets,attrs) values
      ('dimension:${CUSTOMER}','dimension','semantic','customer','team_sales','{team_sales}','{"type":"text","policy_tags":["tapii"]}'),
      ('dimension:${CHANNEL}','dimension','semantic','channel','team_sales','{team_sales}','{"type":"text"}')
     on conflict (id) do nothing`,
  );
  await migrator.query(
    `update catalog_node set attrs=jsonb_set(attrs,'{values,breakdowns}',$1::jsonb) where id='metric:team_sales.sales'`,
    [JSON.stringify({ customer: CUSTOMER, channel: CHANNEL })],
  );
}
async function person(roles: string[]): Promise<Principal> {
  const cookie = await signIn(built, roles);
  const session = await built.auth.api.getSession({
    headers: new Headers({ cookie }),
  });
  if (!session) throw new Error("Missing session");
  return {
    kind: "person",
    id: session.user.id,
    roles,
    attributes: {},
    via: "browser",
    client_id: null,
    connection: { kind: "session", id: session.session.id },
  };
}
/** The shipped policy, except that nobody may query a dataset. */
const describeOnly: Authorizer = {
  hasAdminPermission: (...args) => authorizer.hasAdminPermission(...args),
  authorize(who, action, resources, options) {
    if (
      action === "query" &&
      resources.some((resource) => resource.kind === "dataset")
    )
      return Promise.resolve(resources.map(() => false));
    return authorizer.authorize(who, action, resources, options);
  },
};
const filtered = {
  ...body,
  label: "Filtered sales",
  filters: [{ field: CUSTOMER, values: [SECRET] }],
  by: CHANNEL,
};
const withheldRule = {
  withheld: true,
  label: null,
  metric: null,
  when: null,
  filters: null,
  by: null,
};
function noSecret(value: unknown) {
  expect(JSON.stringify(value)).not.toContain(SECRET);
}
function alertOf(result: Awaited<ReturnType<typeof service.change>>) {
  if (!("alert" in result) || !result.alert) throw new Error("Missing alert");
  return result.alert;
}
const secretInAudit = async () =>
  (
    await migrator.query<{ count: number }>(
      "select count(*)::int as count from audit_event a where a::text like '%' || $1 || '%'",
      [SECRET],
    )
  ).rows[0]?.count;

it("refuses a filter field masked for the writer as a missing metric, writing one deny and no filter value", async () => {
  await tagFields();
  // Both editors of the team; only `open` may unmask tapii.
  const masked = await person(["finance", "viewer"]);
  const open = await person(["finance", "viewer", "tapii_reader"]);
  await migrator.query(
    "insert into team_alert_editor(role,user_id,added_by) values('finance',$1,'test'),('finance',$2,'test')",
    [open.id, masked.id],
  );
  const count = async () =>
    (
      await pool.query<{ rules: number; checks: number; changes: number }>(
        "select (select count(*)::int from team_alert_rule) as rules,(select count(*)::int from alert_check where team_rule_id is not null) as checks,(select count(*)::int from team_alert_change) as changes",
      )
    ).rows[0];
  const refusedFor = async (work: (request: string) => Promise<unknown>) => {
    const request = randomUUID();
    await expect(work(request)).rejects.toMatchObject({
      status: 404,
      code: "metric_not_found",
    });
    const { rows } = await pool.query(
      "select decision,status from audit_event where request_id=$1 and decision='deny'",
      [request],
    );
    expect(rows).toEqual([{ decision: "deny", status: "metric_not_found" }]);
  };
  const before = await count();
  await refusedFor((request) =>
    service.change(masked, request, "finance", null, filtered, "create"),
  );
  expect(await count()).toEqual(before);
  expect(await secretInAudit()).toBe(0);

  // The unmasked editor makes it; the masked editor may not change it.
  const made = alertOf(
    await service.change(
      open,
      randomUUID(),
      "finance",
      null,
      filtered,
      "create",
    ),
  );
  expect(made).toMatchObject({
    withheld: false,
    filters: filtered.filters,
    by: CHANNEL,
  });
  const stored = await count();
  await refusedFor((request) =>
    service.change(
      masked,
      request,
      "finance",
      made.id,
      { revision: made.revision, label: "Probe" },
      "update",
    ),
  );
  // Nor reset it: what the new check sends would answer what they may not ask.
  await migrator.query(
    "update alert_check set status='passed',finished_at=now() where team_rule_id=$1",
    [made.id],
  );
  for (const dryRun of [false, true])
    await refusedFor((request) =>
      service.reset(masked, request, "finance", made.id, dryRun),
    );
  expect(
    await service.reset(open, randomUUID(), "finance", made.id, true),
  ).toMatchObject({ applied: false, id: made.id });
  expect(await count()).toEqual(stored);
  expect(
    (
      await pool.query(
        "select revision,label,reset_at from team_alert_rule where id=$1",
        [made.id],
      )
    ).rows,
  ).toEqual([
    { revision: made.revision, label: filtered.label, reset_at: null },
  ]);
  expect(await secretInAudit()).toBe(0);
  await migrator.query("delete from team_alert_rule where id=$1", [made.id]);
  await migrator.query(
    "delete from team_alert_editor where role='finance' and user_id=any($1::text[])",
    [[open.id, masked.id]],
  );
});

it("withholds a filtered rule from a masked member and one who may not query, everywhere it is read", async () => {
  await tagFields();
  // Both editors of the team; only `open` may unmask tapii.
  const masked = await person(["finance", "viewer"]);
  const open = await person(["finance", "viewer", "tapii_reader"]);
  await migrator.query(
    "insert into team_alert_editor(role,user_id,added_by) values('finance',$1,'test'),('finance',$2,'test')",
    [open.id, masked.id],
  );
  const made = alertOf(
    await service.change(
      open,
      randomUUID(),
      "finance",
      null,
      filtered,
      "create",
    ),
  );
  const ruleId = made.id;
  const queryless = createTeamAlerts({ ...deps, authorizer: describeOnly });
  const settings = (decider: Authorizer) =>
    createNotificationSettings(pool, audit, ["inbox"], {
      rules: [],
      gitSha: "test",
      datasets,
      authorizer: decider,
      catalog,
    });
  try {
    // A published dimension can disappear, or cease to be a breakdown of
    // this metric, without removing the rule or its historical snapshots.
    for (const change of [
      "update catalog_node set attrs = attrs #- '{values,breakdowns,customer}' where id='metric:team_sales.sales'",
      "delete from catalog_node where id='dimension:" + CUSTOMER + "'",
    ]) {
      await migrator.query(change);
      try {
        const listed = await service.list(open, randomUUID());
        expect(
          listed.team_alerts.find((alert) => alert.id === ruleId),
        ).toMatchObject(withheldRule);
        noSecret(listed);
        noSecret(await service.history(open, randomUUID(), "finance", ruleId));
      } finally {
        await tagFields();
      }
    }
    for (const [who, teamAlerts, decider] of [
      [masked, service, authorizer],
      [open, queryless, describeOnly],
    ] as const) {
      const listed = await teamAlerts.list(who, randomUUID());
      const alert = listed.team_alerts.find((a) => a.id === ruleId);
      expect(alert).toMatchObject({
        ...withheldRule,
        latest_change: {
          withheld: true,
          before: null,
          after: {
            label: null,
            metric: null,
            condition: null,
            filters: null,
            by: null,
          },
        },
      });
      noSecret(listed);
      const history = await teamAlerts.history(
        who,
        randomUUID(),
        "finance",
        ruleId,
      );
      expect(history.history[0]).toMatchObject({
        withheld: true,
        after: {
          label: null,
          metric: null,
          condition: null,
          filters: null,
          by: null,
        },
      });
      noSecret(history);
      const own = await settings(decider).get(who, randomUUID());
      const rule = own.rules.find(
        (r) => r.name === `team_${ruleId.replaceAll("-", "")}`,
      );
      expect(rule).toMatchObject({
        withheld: true,
        label: null,
        metric: null,
        when: null,
      });
      noSecret(own);
    }
    // The unmasked editor who may query sees it all.
    const seen = (await service.list(open, randomUUID())).team_alerts.find(
      (a) => a.id === ruleId,
    );
    expect(seen).toMatchObject({
      withheld: false,
      filters: filtered.filters,
      by: CHANNEL,
    });

    // readOne: a masked editor may still pause it, and reads it withheld.
    const paused = alertOf(
      await service.change(
        masked,
        randomUUID(),
        "finance",
        ruleId,
        { revision: made.revision, enabled: false },
        "update",
      ),
    );
    expect(paused).toMatchObject({ ...withheldRule, enabled: false });
    noSecret(paused);

    // team_alert_apply keeps the filters on a label edit, and a filter-only
    // edit is an update with a new revision.
    const renamed = alertOf(
      await service.change(
        open,
        randomUUID(),
        "finance",
        ruleId,
        {
          revision: paused.revision,
          label: "Renamed",
          enabled: true,
          max_messages: { count: 5, per: "month" },
        },
        "update",
      ),
    );
    expect(renamed).toMatchObject({
      label: "Renamed",
      filters: filtered.filters,
      by: CHANNEL,
      max_messages: { count: 5, per: "month" },
    });
    expect(renamed.revision).not.toBe(paused.revision);
    const cleared = alertOf(
      await service.change(
        open,
        randomUUID(),
        "finance",
        ruleId,
        { revision: renamed.revision, filters: [] },
        "update",
      ),
    );
    // An edit that names no limit keeps it, and null removes it.
    expect(cleared).toMatchObject({
      filters: [],
      by: CHANNEL,
      max_messages: { count: 5, per: "month" },
    });
    expect(cleared.revision).not.toBe(renamed.revision);

    // The masked member's history: the edit that dropped the masked filter
    // redacts only the snapshot that held it.
    const history = await service.history(
      masked,
      randomUUID(),
      "finance",
      ruleId,
    );
    expect(history.history[0]).toMatchObject({
      action: "update",
      withheld: true,
      before: {
        label: null,
        metric: null,
        condition: null,
        filters: null,
        by: null,
      },
      after: {
        label: "Renamed",
        metric: body.metric,
        filters: [],
        by: CHANNEL,
      },
    });
    noSecret(history);
    // The rule itself is no longer withheld from them.
    expect(
      (await service.list(masked, randomUUID())).team_alerts.find(
        (a) => a.id === ruleId,
      ),
    ).toMatchObject({ withheld: false, label: "Renamed", filters: [] });

    // Clearing the breakdown is one more update.
    const flat = alertOf(
      await service.change(
        open,
        randomUUID(),
        "finance",
        ruleId,
        { revision: cleared.revision, by: null, max_messages: null },
        "update",
      ),
    );
    expect(flat).toMatchObject({ filters: [], by: null, max_messages: null });
    expect(flat.revision).not.toBe(cleared.revision);
    expect(await secretInAudit()).toBe(0);
  } finally {
    await migrator.query("delete from team_alert_rule where id=$1", [ruleId]);
    await migrator.query(
      "delete from team_alert_editor where role='finance' and user_id=any($1::text[])",
      [[open.id, masked.id]],
    );
  }
});

it("says nothing about the checks of an alert it withholds", async () => {
  await tagFields();
  const masked = await person(["finance", "viewer"]);
  const open = await person(["finance", "viewer", "tapii_reader"]);
  await migrator.query(
    "insert into team_alert_editor(role,user_id,added_by) values('finance',$1,'test')",
    [open.id],
  );
  const made = alertOf(
    await service.change(
      open,
      randomUUID(),
      "finance",
      null,
      filtered,
      "create",
    ),
  );
  const queryless = createTeamAlerts({ ...deps, authorizer: describeOnly });
  const at = new Date(Date.now() - 60_000).toISOString();
  try {
    for (const [status, seen] of [
      ["passed", { last_checked_at: at, check_failed: false }],
      ["failed", { last_checked_at: null, check_failed: true }],
    ] as const) {
      await migrator.query(
        "update alert_check set status=$2,finished_at=$3,evaluated=1 where team_rule_id=$1",
        [made.id, status, at],
      );
      const read = async (who: Principal, from: typeof service) =>
        (await from.list(who, randomUUID())).team_alerts.find(
          (alert) => alert.id === made.id,
        );
      expect(await read(open, service), status).toMatchObject({
        withheld: false,
        ...seen,
      });
      for (const [who, from] of [
        [masked, service],
        [open, queryless],
      ] as const)
        expect(await read(who, from), status).toMatchObject({
          ...withheldRule,
          last_checked_at: null,
          check_failed: null,
          check_retries: null,
        });
    }
  } finally {
    await migrator.query("delete from team_alert_rule where id=$1", [made.id]);
    await migrator.query(
      "delete from team_alert_editor where role='finance' and user_id=$1",
      [open.id],
    );
  }
});

/** The same person through mb, which the ceiling is asked about. */
const throughMb = (person: Principal): Principal => ({
  ...person,
  via: "api",
  client_id: "mb-cli",
  connection: {
    kind: "oauth",
    id: "mb-cli",
    sessionId:
      person.connection?.kind === "session" ? person.connection.id : "s-1",
    issuedAt: Date.now(),
    expiresAt: Date.now() + 3_600_000,
  },
});

/**
 * The fixture's editor, given the team's alerts again where a test above took them, and
 * signed in anew: one above turned their session into an administrator's view of them.
 */
async function financeEditor(): Promise<Principal> {
  const editor = people.editor?.principal;
  const admin = people.admin?.principal;
  if (!editor || !admin) throw new Error("Missing fixture person");
  const { teams } = await editors.list(admin, randomUUID());
  const finance = teams.find(({ role }) => role === "finance");
  if (!finance) throw new Error("Missing team");
  const held = finance.editors.map(({ id }) => id);
  if (!held.includes(editor.id))
    await editors.change(admin, randomUUID(), {
      role: "finance",
      revision: finance.revision,
      people: [...held, editor.id],
    });
  const id = randomUUID();
  await migrator.query(
    "insert into session(id,user_id,token,expires_at,updated_at) values($1,$2,$1,now()+interval '1 hour',now())",
    [id, editor.id],
  );
  return { ...editor, connection: { kind: "session", id } };
}

it("leaves an assistant out only what the ceiling takes from it, in every list of alerts", async () => {
  const editor = await financeEditor();
  const assistant = throughMb(editor);
  const lower = startCerbosPolicy({
    "assistant.yaml": ceiling(
      'R.attr.kind == "dataset" && R.attr.name == "team_sales"',
    ),
  });
  onTestFinished(() => {
    lower.close();
  });
  const narrowed = createAuthorizer(lower.url);
  const limiter = {
    reserve: () => Promise.resolve({ allowed: true as const }),
  };
  const lists = (by: Authorizer, names = deps.datasets) => {
    const with_ = { ...deps, authorizer: by, datasets: names };
    const team = createTeamAlerts(with_);
    const personal = createPersonalAlerts({
      ...with_,
      available: ["inbox"],
      limiter,
    });
    const settings = createNotificationSettings(pool, audit, ["inbox"], {
      rules: [],
      gitSha: "test",
      datasets: names,
      catalog,
      authorizer: by,
    });
    return {
      team,
      personal,
      read: async (who: Principal, id: string, own: string) => {
        const listed = await team.list(who, randomUUID());
        const history = await team.history(who, randomUUID(), "finance", id);
        const mine = await personal.list(who, randomUUID());
        const shown = await settings.get(who, randomUUID());
        const teamRule = `team_${id.replaceAll("-", "")}`;
        return {
          team: listed.team_alerts.filter((each) => each.id === id).length,
          history: history.history.length,
          personal: mine.alerts.filter((each) => each.id === own).length,
          settings: shown.rules.filter(
            ({ name }) =>
              name === teamRule ||
              name === `personal_${own.replaceAll("-", "")}`,
          ).length,
        };
      },
    };
  };
  const shipped = lists(authorizer);
  const made = await shipped.team.change(
    editor,
    randomUUID(),
    "finance",
    null,
    body,
    "create",
  );
  const rule = z.object({ alert: teamAlertShape }).parse(made).alert;
  const own = await shipped.personal.create(editor, randomUUID(), {
    label: "Mine",
    metric: "team_sales.sales",
    when: { below: 100 },
    grain: "day",
    severity: "warning",
  });
  onTestFinished(async () => {
    await migrator.query("delete from team_alert_rule where id=$1", [rule.id]);
    await migrator.query("delete from personal_alert_rule where id=$1", [
      own.id,
    ]);
  });
  const all = { team: 1, history: 1, personal: 1, settings: 2 };
  expect(await shipped.read(editor, rule.id, own.id)).toEqual(all);
  expect(await shipped.read(assistant, rule.id, own.id)).toEqual(all);
  const under = lists(narrowed);
  expect(await under.read(editor, rule.id, own.id)).toEqual(all);
  expect(await under.read(assistant, rule.id, own.id)).toEqual({
    team: 0,
    history: 0,
    personal: 0,
    settings: 0,
  });
  // A dataset that is gone is withheld from the person too: nothing is taken, so
  // their assistant reads the rule blanked, as they do. A pause needs the metric,
  // so both get the same refusal.
  const gone = {
    names: (): string[] => [],
    attributes: () => Promise.resolve(null),
  } as unknown as typeof datasets;
  for (const by of [authorizer, narrowed]) {
    const without = lists(by, gone).team;
    for (const who of [editor, assistant]) {
      const listed = await without.list(who, randomUUID());
      expect(
        listed.team_alerts.find((each) => each.id === rule.id),
      ).toMatchObject({ withheld: true, metric: null });
      expect(
        (await without.history(who, randomUUID(), "finance", rule.id)).history,
      ).toMatchObject([{ withheld: true }]);
      await expect(
        without.change(
          who,
          randomUUID(),
          "finance",
          rule.id,
          { revision: rule.revision, enabled: false },
          "update",
          true,
        ),
      ).rejects.toMatchObject({ status: 404, code: "metric_not_found" });
    }
  }
});

it("lets no assistant make, edit or reset an alert on a value the ceiling takes from it", async () => {
  const editor = await financeEditor();
  const assistant = throughMb(editor);
  // The person may see what carries the tag, and their assistant may not.
  const project = startCerbosPolicy({
    "assistant.yaml": tagWithheld("fin"),
    "policy_tag.yaml":
      "    - actions: [unmask]\n      effect: EFFECT_ALLOW\n      roles: [finance]\n",
  });
  const tag = (tags: string) =>
    migrator.query(
      "update catalog_node set attrs=attrs||jsonb_build_object('policy_tags',$1::jsonb,'policy_tags_own',$1::jsonb) where id='metric:team_sales.sales'",
      [tags],
    );
  onTestFinished(async () => {
    project.close();
    await tag("[]");
  });
  await tag('["fin"]');
  const with_ = {
    ...deps,
    authorizer: createAuthorizer(project.url),
    queries: {
      // As the query service says it: the value is only the person's.
      metricReading: (who: Principal) =>
        Promise.resolve({
          refusal: who.connection?.kind === "oauth" ? "masked" : null,
        } as unknown as MetricReading),
    },
  };
  const team = createTeamAlerts(with_);
  const personal = createPersonalAlerts({
    ...with_,
    available: ["inbox"],
    limiter: { reserve: () => Promise.resolve({ allowed: true as const }) },
  });
  const mine = {
    label: "Mine",
    metric: "team_sales.sales",
    when: { below: 100 },
    grain: "day",
    severity: "warning",
  } as const;
  const make = (who: Principal) =>
    team.change(who, randomUUID(), "finance", null, body, "create");
  const rule = z
    .object({ alert: teamAlertShape })
    .parse(await make(editor)).alert;
  const own = await personal.create(editor, randomUUID(), mine);
  onTestFinished(async () => {
    await migrator.query("delete from team_alert_rule where id=$1", [rule.id]);
    await migrator.query("delete from personal_alert_rule where id=$1", [
      own.id,
    ]);
  });
  // A new alert is checked at once, and it cannot be reset before that check ends.
  await migrator.query(
    "update alert_check set status='passed',finished_at=now() where team_rule_id=$1 or personal_rule_id=$2",
    [rule.id, own.id],
  );
  const refused = { code: "metric_not_found" };
  const edit = (who: Principal) =>
    team.change(
      who,
      randomUUID(),
      "finance",
      rule.id,
      { revision: rule.revision, when: { below: 200 } },
      "update",
      true,
    );
  const each: [string, (who: Principal) => Promise<unknown>][] = [
    ["team edit", edit],
    [
      "team reset",
      (who) => team.reset(who, randomUUID(), "finance", rule.id, true),
    ],
    [
      "personal reset",
      (who) => personal.reset(who, randomUUID(), own.id, true),
    ],
  ];
  for (const [name, ask] of each) {
    await expect(ask(assistant), name).rejects.toMatchObject(refused);
    await expect(ask(editor), name).resolves.toBeDefined();
  }
  await expect(make(assistant)).rejects.toMatchObject(refused);
  await expect(
    personal.create(assistant, randomUUID(), mine),
  ).rejects.toMatchObject(refused);
});
