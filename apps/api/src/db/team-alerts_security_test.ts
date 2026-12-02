import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createCliDatabase } from "../../test/database.js";

let isolated: Awaited<ReturnType<typeof createCliDatabase>>;
let owner: pg.Pool;
let pool: pg.Pool;
const change = (body: object, person = "editor") =>
  pool.query<{ result: { id: string; revision: string } }>(
    "select team_alert_apply($1,$2,'browser',null,$3,$4) as result",
    [
      person,
      `${person}-session`,
      randomUUID(),
      JSON.stringify({ role: "finance", ...body }),
    ],
  );
const create = () =>
  change({
    kind: "create",
    label: "Margin",
    metric: "sales.margin",
    when: { below: 38 },
    grain: "month",
    severity: "warning",
  });
beforeAll(async () => {
  isolated = await createCliDatabase();
  owner = new pg.Pool({ connectionString: isolated.url("migrator") });
  pool = new pg.Pool({ connectionString: isolated.url("api_rw") });
  await owner.query(`insert into "user"(id,name,email,provider,email_verified_at_sign_in) values
    ('admin','Admin','admin@example.com','dev',true),('editor','Editor','editor@example.com','dev',true),('member','Member','member@example.com','dev',true)`);
  await owner.query(`insert into session(id,user_id,token,expires_at,updated_at)
    select id||'-session',id,'synthetic-'||id,now()+interval '1 day',now() from "user"`);
  await owner.query(`insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at) values
    ('admin@example.com','dev','{admin,finance}','test','admin',now()),
    ('editor@example.com','dev','{finance}','test','editor',now()),('member@example.com','dev','{finance}','test','member',now())`);
  await pool.query(
    "select alert_editors_apply('admin','admin-session','web',null,$1,$2)",
    [
      randomUUID(),
      JSON.stringify({ role: "finance", revision: "0", people: ["editor"] }),
    ],
  );
});
afterAll(async () => {
  await Promise.all([pool.end(), owner.end()]);
  await isolated.close();
});
it("grants only reads on every team alert table", async () => {
  const result =
    await owner.query(`select name,role,privilege from unnest(array['team_alert_rule','team_alert_change','team_alert_mute','team_alert_editor','team_alert_editor_set']) name
    cross join unnest(array['api_rw','jobs_rw','audit_writer','sync_grant_consumer']) role
    cross join unnest(array['SELECT','INSERT','UPDATE','DELETE']) privilege
    where has_table_privilege(role,name,privilege) order by name`);
  expect(result.rows).toEqual(
    [
      "team_alert_change",
      "team_alert_editor",
      "team_alert_editor_set",
      "team_alert_mute",
      "team_alert_rule",
    ].map((name) => ({ name, role: "api_rw", privilege: "SELECT" })),
  );
  await expect(
    pool.query("insert into audit_event default values"),
  ).rejects.toMatchObject({ code: "42501" });
});
it("writes revisions, history and transactional audit for every action", async () => {
  const first = (await create()).rows[0]?.result;
  expect(first).toBeDefined();
  if (!first) throw new Error("Missing rule");
  let revision = first.revision;
  for (const kind of ["update", "pause", "resume", "delete"]) {
    const next = (
      await change({ kind, id: first.id, revision, label: "New margin" })
    ).rows[0]?.result;
    if (next) revision = next.revision;
  }
  expect(
    (
      await owner.query<{ action: string }>(
        "select action from team_alert_change where rule_id=$1 order by id",
        [first.id],
      )
    ).rows.map((row) => row.action),
  ).toEqual(["create", "update", "pause", "resume", "delete"]);
  expect(
    (
      await owner.query<{ action: string }>(
        "select action from audit_event where resource_kind='team_alert' and resource_id=$1 and action<>'team_alert_decision' order by id",
        [first.id],
      )
    ).rows.map((row) => row.action),
  ).toEqual([
    "team_alert_create",
    "team_alert_update",
    "team_alert_pause",
    "team_alert_resume",
    "team_alert_delete",
  ]);
  // One allow decision per applied change commits in the same transaction.
  expect(
    (
      await owner.query(
        "select count(*)::int as n from audit_event where action='team_alert_decision' and decision='allow' and resource_id=$1",
        [first.id],
      )
    ).rows[0],
  ).toEqual({ n: 4 });
  // Each decision row names the attempted action, not only its outcome.
  expect(
    (
      await owner.query<{ reason: string | null }>(
        "select reason from audit_event where action='team_alert_decision' and decision='allow' and resource_id=$1 order by id",
        [first.id],
      )
    ).rows.map((row) => row.reason),
  ).toEqual(["update", "pause", "resume", "delete"]);
});
it("records the derived action when an update only pauses the rule", async () => {
  const first = (await create()).rows[0]?.result;
  if (!first) throw new Error("Missing rule");
  await change({
    kind: "update",
    id: first.id,
    revision: first.revision,
    enabled: false,
  });
  const rows = async (sql: string) =>
    (await owner.query<{ value: string | null }>(sql, [first.id])).rows.map(
      (row) => row.value,
    );
  expect(
    await rows(
      "select action as value from team_alert_change where rule_id=$1 order by id",
    ),
  ).toEqual(["create", "pause"]);
  expect(
    await rows(
      "select reason as value from audit_event where action='team_alert_decision' and decision='allow' and resource_id=$1 order by id",
    ),
  ).toEqual(["pause"]);
});
it("refuses members and admins who are not editors, and stale revisions", async () => {
  for (const person of ["member", "admin"])
    await expect(change({ kind: "create" }, person)).rejects.toMatchObject({
      constraint: "team_alert_editor_required",
    });
  const rule = (await create()).rows[0]?.result;
  await expect(
    change({ kind: "pause", id: rule?.id, revision: randomUUID() }),
  ).rejects.toMatchObject({ constraint: "team_alert_rule_revision" });
});
it("rolls back the rule and history when audit fails", async () => {
  const before = (await owner.query("select count(*) from team_alert_rule"))
    .rows;
  await expect(
    pool.query(
      "select team_alert_apply('editor','editor-session','browser',null,null,$1)",
      [
        JSON.stringify({
          role: "finance",
          kind: "create",
          label: "Rollback",
          metric: "sales.margin",
          when: { below: 1 },
          grain: "day",
          severity: "info",
        }),
      ],
    ),
  ).rejects.toMatchObject({ code: "23502", column: "request_id" });
  expect(
    (await owner.query("select count(*) from team_alert_rule")).rows,
  ).toEqual(before);
  expect(
    (
      await owner.query(
        "select count(*)::int as count from team_alert_change where after->>'label'='Rollback'",
      )
    ).rows,
  ).toEqual([{ count: 0 }]);
});
it("caps a team at 32 rules in the database", async () => {
  const client = await owner.connect();
  try {
    await client.query("begin");
    await client.query(
      "insert into team_alert_editor_set(role,updated_by) values('cap','admin')",
    );
    await client.query(`insert into team_alert_rule(role,label,metric,condition,grain,severity,created_by,updated_by)
      select 'cap','Cap','sales.margin','{"below":1}','day','warning','editor','editor' from generate_series(1,32)`);
    await expect(
      client.query(`insert into team_alert_rule(role,label,metric,condition,grain,severity,created_by,updated_by)
      values('cap','Overflow','sales.margin','{"below":1}','day','warning','editor','editor')`),
    ).rejects.toMatchObject({ constraint: "team_alert_rule_limit" });
  } finally {
    await client.query("rollback");
    client.release();
  }
});
it("rechecks mute and membership when materializing a notification", async () => {
  const rule = (await create()).rows[0]?.result;
  if (!rule) throw new Error("Missing rule");
  const check = (
    await owner.query<{ id: string }>(
      "select id from alert_check where team_rule_id=$1",
      [rule.id],
    )
  ).rows[0]?.id;
  const generation = randomUUID();
  await owner.query(
    "insert into catalog_sync(id,git_sha,status,finished_at) values($1,'test','passed',now())",
    [generation],
  );
  await owner.query(`insert into catalog_node(id,kind,layer,name,dataset,datasets,attrs) values
    ('dataset:sales','dataset','semantic','sales','sales','{sales}',jsonb_build_object('row_scoped',false,'semantic_source_digest',repeat('a',64))),
    ('metric:sales.margin','metric','semantic','margin','sales','{sales}','{}')`);
  const item = {
    rule: `team_${rule.id.replaceAll("-", "")}`,
    team_rule_id: rule.id,
    team_alert_revision: rule.revision,
    metric: "sales.margin",
    severity: "warning",
    period: "2026-11-01",
    group: {},
    value: 1,
    withheld: false,
    link: "/catalog/metrics/sales/margin",
    catalog_sync_id: generation,
    semantic_source_digest: "a".repeat(64),
  };
  await pool.query(
    "select team_alert_mute_apply('member','member-session','browser',null,$1,$2,true)",
    [randomUUID(), rule.id],
  );
  expect(
    (
      await pool.query<{ id: string | null }>(
        "select notification_apply($1,'member',$2) as id",
        [check, item],
      )
    ).rows,
  ).toEqual([{ id: null }]);
  await pool.query(
    "select team_alert_mute_apply('member','member-session','browser',null,$1,$2,false)",
    [randomUUID(), rule.id],
  );
  expect(
    (
      await pool.query<{ id: string | null }>(
        "select notification_apply($1,'member',$2) as id",
        [check, item],
      )
    ).rows[0]?.id,
  ).toBeTypeOf("string");
  expect(
    (
      await pool.query<{ id: string | null }>(
        "select notification_apply($1,'member',$2) as id",
        [check, { ...item, team_alert_revision: randomUUID() }],
      )
    ).rows,
  ).toEqual([{ id: null }]);
});
it("cleans up identity-derived editors permanently and records a system actor", async () => {
  await owner.query(
    `insert into "user"(id,name,email,provider,email_verified_at_sign_in,groups) values('identity-editor','Identity','identity@example.com','dev',true,'{finance}')`,
  );
  await owner.query(
    `insert into access_assignment(idp_group,provider,roles,created_by) values('finance','dev','{finance}','test')`,
  );
  await owner.query(
    `insert into team_alert_editor(role,user_id,added_by) values('finance','identity-editor','admin')`,
  );
  await owner.query(`update "user" set groups='{}' where id='identity-editor'`);
  expect(
    (
      await owner.query(
        "select * from team_alert_editor where user_id='identity-editor'",
      )
    ).rowCount,
  ).toBe(0);
  await owner.query(
    `update "user" set groups='{finance}' where id='identity-editor'`,
  );
  expect(
    (
      await owner.query(
        "select * from team_alert_editor where user_id='identity-editor'",
      )
    ).rowCount,
  ).toBe(0);
  await owner.query(
    `insert into team_alert_editor(role,user_id,added_by) values('finance','identity-editor','admin')`,
  );
  await owner.query(
    `update "user" set banned=true,ban_reason='fixture ban' where id='identity-editor'`,
  );
  expect(
    (
      await owner.query(
        "select * from team_alert_editor where user_id='identity-editor'",
      )
    ).rowCount,
  ).toBe(0);
  expect(
    (
      await owner.query(
        "select principal_kind,principal_id from audit_event where action='access_alert_editors_remove' and before->>'user_id'='identity-editor'",
      )
    ).rows,
  ).toEqual([
    { principal_kind: "system", principal_id: "team_alert_editor_cleanup" },
    { principal_kind: "system", principal_id: "team_alert_editor_cleanup" },
  ]);
});
it("refuses a system principal through the definer refusal functions", async () => {
  await expect(
    pool.query(
      "select curation_refusal('forged',null,'api',null,$1,'forbidden','system','{admin}','teams')",
      [randomUUID()],
    ),
  ).rejects.toMatchObject({ code: "42501" });
});
it.each(["audit_writer", "api_rw"] as const)(
  "refuses forged team mutation evidence from %s",
  async (role) => {
    const writer = new pg.Pool({
      connectionString: isolated.url(role),
    });
    try {
      await expect(
        writer.query(
          `insert into audit_event(principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision) values('person','editor','browser',$1,'team_alert_create','team_alert','forged','allow')`,
          [randomUUID()],
        ),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await writer.end();
    }
  },
);
it("refuses an unchanged mutation and derives full-form update history", async () => {
  const rule = (await create()).rows[0]?.result;
  if (!rule) throw new Error("Missing rule");
  await expect(
    change({
      kind: "update",
      id: rule.id,
      revision: rule.revision,
      label: "Margin",
      enabled: true,
    }),
  ).rejects.toMatchObject({ constraint: "team_alert_no_change" });
  await change({
    kind: "resume",
    id: rule.id,
    revision: rule.revision,
    label: "Margin",
    enabled: true,
    when: { below: 39 },
  });
  expect(
    (
      await owner.query(
        "select action from team_alert_change where rule_id=$1 order by id desc limit 1",
        [rule.id],
      )
    ).rows,
  ).toEqual([{ action: "update" }]);
});
it("rolls back team checks and disables pending delivery before removing team columns", async () => {
  const client = await owner.connect();
  try {
    await client.query("begin");
    await client.query(
      `insert into notification_delivery(notification_id,channel,due_at,batch_key) select id,'email',now(),'team-down' from notification where team_rule_id is not null on conflict do nothing`,
    );
    expect(
      (
        await client.query(
          "select id from alert_check where team_rule_id is not null",
        )
      ).rowCount,
    ).toBeGreaterThan(0);
    expect(
      (
        await client.query(
          "select notification_id from notification_delivery where batch_key='team-down'",
        )
      ).rowCount,
    ).toBeGreaterThan(0);
    await client.query(
      await readFile("drizzle/down/0103_team_alerts.sql", "utf8"),
    );
    expect(
      (
        await client.query(
          "select d.status,n.inbox_visible from notification_delivery d join notification n on n.id=d.notification_id where d.batch_key='team-down'",
        )
      ).rows,
    ).toEqual([{ status: "failed", inbox_visible: false }]);
    expect(
      (
        await client.query(
          "select * from alert_check where run_id is null and personal_rule_id is null",
        )
      ).rowCount,
    ).toBe(0);
  } finally {
    await client.query("rollback");
    client.release();
  }
});
it("removes editors on leaving and refuses a stale editor row", async () => {
  await owner.query(
    "update access_assignment set roles='{other}' where accepted_user_id='editor'",
  );
  expect(
    (
      await owner.query(
        "select * from team_alert_editor where user_id='editor'",
      )
    ).rowCount,
  ).toBe(0);
  await owner.query(
    "insert into team_alert_editor(role,user_id,added_by) values('finance','editor','test')",
  );
  await expect(create()).rejects.toMatchObject({
    constraint: "team_alert_member_required",
  });
});
