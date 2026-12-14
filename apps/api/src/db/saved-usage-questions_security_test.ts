import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { roleUrl, superuserUrl } from "../../test/database.js";
import { WARM_ACCOUNT_PREFIX } from "../semantic/query-admission.js";

// The schema layer of docs/specs/2026-11-30-saved-usage-questions-adoption.md:
// who may touch which table, the database's own refusals, the answer trigger
// and the usage rollup over audit_event.
const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
const jobs = new pg.Pool({ connectionString: roleUrl("jobs_rw") });
const superuser = new pg.Pool({ connectionString: superuserUrl(), max: 1 });

const suffix = randomUUID().replaceAll("-", "").slice(0, 10);
const alice = `alice_${suffix}`;
const bob = `bob_${suffix}`;
// The audit log keeps its preview actor, so this person is never deleted.
const previewer = `previewer_${suffix}`;
const PERSON = `insert into "user"(id,name,email,provider,email_verified_at_sign_in)
  values($1,'Usage person',$2,'oidc',true)`;

beforeAll(async () => {
  for (const id of [alice, bob, previewer])
    await migrator.query(PERSON, [id, `${id}@usage.example.com`]);
});

afterAll(async () => {
  try {
    await migrator.query(
      "delete from question where resource_key like $1 or asked_by = any($2)",
      [`%${suffix}%`, [alice, bob]],
    );
    await migrator.query(
      "delete from saved_item where user_id = any($1::text[])",
      [[alice, bob]],
    );
    await migrator.query('delete from "user" where id = any($1::text[])', [
      [alice, bob],
    ]);
  } finally {
    await Promise.all([migrator.end(), api.end(), jobs.end(), superuser.end()]);
  }
});

const refusal = (work: Promise<unknown>) =>
  work.then(
    () => null,
    (error: unknown) => error as { code?: string; constraint?: string },
  );

const PERSON_TABLES = [
  "pin",
  "saved_folder",
  "saved_item",
  "question",
  "answer",
] as const;
const ALL_TABLES = [
  ...PERSON_TABLES,
  "usage_read",
  "usage_day",
  "usage_rollup_state",
  "search_miss",
] as const;

it("gives the api counts only, the runner the rollup only, and backups every table", async () => {
  for (const table of ["usage_read", "usage_day"]) {
    expect(
      await refusal(
        api.query(`insert into ${table} select * from ${table} where false`),
      ),
      table,
    ).toMatchObject({ code: "42501" });
    expect(
      await refusal(api.query(`update ${table} set reads = 1 where false`)),
    ).toMatchObject({ code: "42501" });
    expect(
      await refusal(api.query(`delete from ${table} where false`)),
    ).toMatchObject({ code: "42501" });
    await api.query(`select count(*) from ${table}`);
  }
  for (const statement of [
    "select usage_rollup()",
    "select * from usage_rollup_state",
    "select last_audit_id from usage_rollup_state",
    "update usage_rollup_state set rolled_at = now() where false",
    "update question set status = 'verified' where false",
    "insert into question(resource_kind,resource_key,title,asked_via,assignee_kind,status) values('metric','a.b','t','web','admins','verified')",
    "update search_miss set day = day where false",
    "delete from search_miss where false",
    "update pin set user_id = user_id where false",
    "update saved_folder set user_id = user_id where false",
    "update answer set question_id = question_id where false",
  ])
    expect(await refusal(api.query(statement)), statement).toMatchObject({
      code: "42501",
    });
  // The api reads only when the rollup last ran, for computed_through.
  await api.query("select rolled_at from usage_rollup_state");
  for (const table of [...ALL_TABLES, "audit_event"])
    if (table !== "usage_rollup_state")
      expect(
        await refusal(jobs.query(`select 1 from ${table} limit 1`)),
        table,
      ).toMatchObject({ code: "42501" });
  expect(
    await refusal(jobs.query("select 1 from usage_rollup_state")),
  ).toMatchObject({ code: "42501" });
  expect(
    await refusal(
      jobs.query("update usage_rollup_state set last_audit_id = 0"),
    ),
  ).toMatchObject({ code: "42501" });
  const privileges = await migrator.query<{
    role: string;
    routine: boolean;
  }>(
    `select r.rolname as role,
      has_function_privilege(r.oid, 'public.usage_rollup(interval)', 'execute') as routine
    from pg_roles r where r.rolname in ('api_rw','jobs_rw','audit_writer','backup_reader') order by 1`,
  );
  expect(privileges.rows).toEqual([
    { role: "api_rw", routine: false },
    { role: "audit_writer", routine: false },
    { role: "backup_reader", routine: false },
    { role: "jobs_rw", routine: true },
  ]);
  const reader = await superuser.connect();
  try {
    await reader.query("set role backup_reader");
    for (const table of ALL_TABLES)
      await reader.query(`select count(*) from ${table}`);
  } finally {
    await reader.query("reset role");
    reader.release();
  }
});

it("caps pins at 50, keeps view pins to their owner's views and checks positions at commit", async () => {
  const pins = (count: number, offset = 0) =>
    api.query(
      `insert into pin(user_id,kind,target,position)
      select $1,'metric','ds_${suffix}.m'||i,i from generate_series($2::int,$2::int+$3::int-1) i`,
      [alice, offset, count],
    );
  await pins(50);
  expect(await refusal(pins(1, 50))).toMatchObject({ constraint: "pin_limit" });
  const client = await api.connect();
  try {
    await client.query("begin");
    await client.query(
      "update pin set position = 49 - position where user_id = $1",
      [alice],
    );
    await client.query("commit");
    await client.query("begin");
    await client.query(
      "update pin set position = 0 where user_id = $1 and target = $2",
      [alice, `ds_${suffix}.m1`],
    );
    expect(await refusal(client.query("commit"))).toMatchObject({
      constraint: "pin_position_key",
    });
  } finally {
    client.release();
  }
  await api.query("delete from pin where user_id = $1", [alice]);
  const view = (
    await api.query<{ id: string }>(
      "insert into saved_view(user_id,page_path,name,search_params) values($1,'p','v','{}') returning id",
      [bob],
    )
  ).rows[0]?.id;
  const viewPin = (user: string) =>
    api.query(
      "insert into pin(user_id,kind,target,position,saved_view_id) values($1,'view',$2,0,$3)",
      [user, view, view],
    );
  expect(await refusal(viewPin(alice))).toMatchObject({
    constraint: "pin_view_owner",
  });
  await viewPin(bob);
  for (const [kind, target, constraint] of [
    ["metric", "no_dot", "pin_target_check"],
    ["page", "../etc", "pin_target_check"],
    ["report", "x.pdf", "pin_target_check"],
    ["dataset", "has space", "pin_target_check"],
    ["term", "", "pin_target_check"],
    ["view", randomUUID(), "pin_view_check"],
    ["source", "has/slash", "pin_target_check"],
    ["sync", "s", "pin_kind_check"],
  ] as const)
    expect(
      await refusal(
        api.query(
          "insert into pin(user_id,kind,target,position) values($1,$2,$3,7)",
          [alice, kind, target],
        ),
      ),
      `${kind} ${target}`,
    ).toMatchObject({ constraint });
  await api.query("delete from saved_view where id = $1", [view]);
  expect(
    (await api.query("select 1 from pin where user_id = $1", [bob])).rowCount,
  ).toBe(0);
});

it("keeps folders three deep, acyclic, owned and at most 100, and items owned and at most 500", async () => {
  const folder = async (user: string, name: string, parent: string | null) =>
    (
      await api.query<{ id: string }>(
        "insert into saved_folder(user_id,parent_id,name) values($1,$2,$3) returning id",
        [user, parent, name],
      )
    ).rows[0]?.id as string;
  const one = await folder(alice, "One", null);
  const two = await folder(alice, "Two", one);
  const three = await folder(alice, "Three", two);
  expect(await refusal(folder(alice, "Four", three))).toMatchObject({
    constraint: "saved_folder_depth",
  });
  expect(await refusal(folder(alice, "One", null))).toMatchObject({
    constraint: "saved_folder_name_key",
  });
  await folder(alice, "One", one);
  const move = (id: string, parent: string | null) =>
    api.query("update saved_folder set parent_id = $2 where id = $1", [
      id,
      parent,
    ]);
  expect(await refusal(move(one, three))).toMatchObject({
    constraint: "saved_folder_cycle",
  });
  expect(await refusal(move(one, one))).toMatchObject({
    constraint: "saved_folder_cycle",
  });
  const side = await folder(alice, "Side", null);
  expect(await refusal(move(one, side))).toMatchObject({
    constraint: "saved_folder_depth",
  });
  await move(three, side);
  const theirs = await folder(bob, "Theirs", null);
  expect(await refusal(folder(alice, "Mine", theirs))).toMatchObject({
    constraint: "saved_folder_parent_owner",
  });
  expect(await refusal(move(side, theirs))).toMatchObject({
    constraint: "saved_folder_parent_owner",
  });
  expect(
    await refusal(api.query("delete from saved_folder where id = $1", [one])),
  ).toMatchObject({
    code: "23001",
  });
  const count = Number(
    (
      await api.query<{ count: string }>(
        "select count(*) from saved_folder where user_id = $1",
        [alice],
      )
    ).rows[0]?.count,
  );
  await api.query(
    "insert into saved_folder(user_id,name) select $1,'Bulk '||i from generate_series(1,$2::int) i",
    [alice, 100 - count],
  );
  expect(await refusal(folder(alice, "Over", null))).toMatchObject({
    constraint: "saved_folder_limit",
  });

  const item = (user: string, target: string, folderId: string | null) =>
    api.query(
      "insert into saved_item(user_id,kind,target,folder_id) values($1,'dataset',$2,$3)",
      [user, target, folderId],
    );
  expect(await refusal(item(alice, `a_${suffix}`, theirs))).toMatchObject({
    constraint: "saved_item_folder_owner",
  });
  await item(alice, `a_${suffix}`, three);
  expect(await refusal(item(alice, `a_${suffix}`, one))).toMatchObject({
    code: "23505",
  });
  expect(
    await refusal(
      api.query("update saved_item set folder_id = $2 where user_id = $1", [
        alice,
        theirs,
      ]),
    ),
  ).toMatchObject({ constraint: "saved_item_folder_owner" });
  expect(
    await refusal(api.query("delete from saved_folder where id = $1", [three])),
  ).toMatchObject({
    code: "23001",
  });
  await api.query(
    "insert into saved_item(user_id,kind,target) select $1,'metric','d.m'||i from generate_series(1,499) i",
    [alice],
  );
  expect(await refusal(item(alice, `b_${suffix}`, null))).toMatchObject({
    constraint: "saved_item_limit",
  });
  // Deleting a person takes their nested folders and filed items with them.
  const gone = `gone_${suffix}`;
  await migrator.query(PERSON, [gone, `${gone}@usage.example.com`]);
  const top = await folder(gone, "Top", null);
  const nested = await folder(gone, "Nested", top);
  await item(gone, `c_${suffix}`, nested);
  await migrator.query('delete from "user" where id = $1', [gone]);
  expect(
    (await api.query("select 1 from saved_folder where user_id = $1", [gone]))
      .rowCount,
  ).toBe(0);
});

it("rate limits questions and moves their status with the answers", async () => {
  const ask = (count: number) =>
    api.query(
      `insert into question(resource_kind,resource_key,title,asked_by,asked_via,assignee_kind)
      select 'metric','ds_${suffix}.m'||i,'Why '||i,$1,'web','admins' from generate_series(1,$2::int) i`,
      [bob, count],
    );
  await ask(50);
  expect(await refusal(ask(1))).toMatchObject({ constraint: "question_rate" });
  for (const [column, value, constraint] of [
    ["asked_client", "Claude", "question_asked_client_check"],
    ["assignee", "someone", "question_assignee_check"],
    ["title", " padded", "question_title_check"],
  ] as const)
    expect(
      await refusal(
        api.query(
          `insert into question(resource_kind,resource_key,title,asked_by,asked_via,assignee_kind,${column === "title" ? "asked_client" : column})
          values('metric','d.m',$1,$2,'web','admins',$3)`,
          column === "title"
            ? [value, alice, null]
            : ["Fine title", alice, value],
        ),
      ),
      column,
    ).toMatchObject({ constraint });
  const asked = (
    await api.query<{ id: string; status: string }>(
      `insert into question(resource_kind,resource_key,title,asked_by,asked_via,asked_client,assignee_kind,assignee)
      values('dataset',$1,'What is it?',$2,'mcp','Claude','person',$3) returning id, status`,
      [`ds_${suffix}`, alice, bob],
    )
  ).rows[0];
  expect(asked?.status).toBe("open");
  const status = async () =>
    (
      await api.query<{ status: string }>(
        "select status from question where id = $1",
        [asked?.id],
      )
    ).rows[0]?.status;
  const answer = async (body: string) =>
    (
      await api.query<{ id: string }>(
        "insert into answer(question_id,author,body) values($1,$2,$3) returning id",
        [asked?.id, bob, body],
      )
    ).rows[0]?.id as string;
  const first = await answer("Orders, net of refunds.");
  expect(await status()).toBe("answered");
  const second = await answer("See the definition.");
  const verify = (id: string) =>
    api.query(
      "update answer set verified_at = now(), verified_by = $2 where id = $1",
      [id, alice],
    );
  await verify(first);
  expect(await status()).toBe("verified");
  expect(await refusal(verify(second))).toMatchObject({
    constraint: "answer_verified_uidx",
  });
  await api.query(
    "update answer set verified_at = null, verified_by = null where id = $1",
    [first],
  );
  expect(await status()).toBe("answered");
  await api.query("delete from answer where question_id = $1", [asked?.id]);
  expect(await status()).toBe("open");
});

it("rolls allowed reads up into usage_read and usage_day, once, and purges past retention", async () => {
  const dataset = `ds_${suffix}`;
  const team = `ateam_${suffix}`;
  const other = `zteam_${suffix}`;
  const agent = `sa_${suffix}`;
  for (const role of [team, other])
    await migrator.query(
      "insert into team_home(role,updated_by) values($1,'usage test')",
      [role],
    );
  const at = "now() - interval '1 day'";
  const seedImpersonated = async (text: string, values: unknown[]) => {
    const client = await superuser.connect();
    try {
      await client.query("set session_replication_role = replica");
      return await client.query(text, values);
    } finally {
      await client.query("reset session_replication_role");
      client.release();
    }
  };
  const row = (fields: {
    kind?: string;
    principal?: string;
    via?: string;
    action: string;
    resourceKind: string;
    resourceId: string;
    decision?: string;
    status?: string;
    metrics?: string[];
    dataset?: string;
    when?: string;
    impersonated?: boolean;
    preview?: boolean;
  }) =>
    // An impersonated row is the access writer's alone; the test seeds it
    // with triggers off, as a superuser.
    (fields.impersonated ? seedImpersonated : migrator.query.bind(migrator))(
      `insert into audit_event(at,principal_kind,principal_id,roles,via,request_id,action,resource_kind,resource_id,decision,status,dataset,metrics,impersonation_id,preview_actor_id)
      values(${fields.when ?? at},$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [
        fields.kind ?? "person",
        fields.principal ?? alice,
        ["viewer", other, team],
        fields.via ?? "browser",
        randomUUID(),
        fields.action,
        fields.resourceKind,
        fields.resourceId,
        fields.decision ?? "allow",
        fields.status ?? "ok",
        fields.dataset ?? null,
        fields.metrics ?? null,
        fields.impersonated ? randomUUID() : null,
        fields.preview ? previewer : null,
      ],
    );
  const query = {
    action: "query",
    resourceKind: "dataset",
    resourceId: dataset,
    dataset,
    metrics: ["orders", "revenue"],
  };
  await row(query);
  await row(query);
  await row({ ...query, status: "decided", metrics: [] });
  await row({ ...query, decision: "deny", status: "forbidden" });
  await row({ ...query, impersonated: true });
  await row({ ...query, via: "alert_test", preview: true });
  await row({ ...query, via: "download_link" });
  await row({ ...query, when: "now() - interval '100 days'" });
  await row({
    via: "mcp",
    action: "describe",
    resourceKind: "catalog",
    resourceId: `metric:${dataset}.orders`,
  });
  await row({
    kind: "service_account",
    principal: agent,
    via: "api",
    action: "view",
    resourceKind: "page",
    resourceId: `page:sales_${suffix}/overview`,
  });
  await row({
    via: "cli",
    action: "view",
    resourceKind: "report",
    resourceId: `report:weekly_${suffix}.html`,
  });
  await row({
    action: "view",
    resourceKind: "model_sql",
    resourceId: `dbt_model:fct_${suffix}`,
  });
  // A report email: the delivery writes its allowed row for the metric's
  // dataset and names the metric, as notification-delivery.ts does.
  await row({
    via: "alert_check",
    action: "notification_delivery_query",
    resourceKind: "dataset",
    resourceId: dataset,
    dataset,
    metrics: ["revenue"],
  });
  await row({
    action: "view",
    resourceKind: "page",
    resourceId: "page:bad\u0001path",
  });

  const rollup = async () =>
    (
      await jobs.query<{ result: Record<string, unknown> }>(
        "select usage_rollup('0 seconds') as result",
      )
    ).rows[0]?.result;
  const first = await rollup();
  expect(Object.keys(first ?? {}).sort()).toEqual([
    "days_recomputed",
    "purged",
    "rows_read",
    "usage_read_upserted",
    "watermark",
  ]);
  expect(Number(first?.rows_read)).toBeGreaterThanOrEqual(14);
  const reads = async () =>
    (
      await migrator.query<Record<string, unknown>>(
        `select resource_kind, resource_key, principal_kind, principal_id, door, team, reads,
          day = ((now() - interval '1 day') at time zone 'UTC')::date as yesterday
        from usage_read where resource_key like $1 order by 1, 2, 3, 5`,
        [`%${suffix}%`],
      )
    ).rows;
  const expected = [
    ["dataset", dataset, "person", alice, "report", 1],
    ["dataset", dataset, "person", alice, "web", 2],
    ["metric", `${dataset}.orders`, "agent", `mcp:${alice}`, "mcp", 1],
    ["metric", `${dataset}.orders`, "person", alice, "web", 2],
    ["metric", `${dataset}.revenue`, "person", alice, "report", 1],
    ["metric", `${dataset}.revenue`, "person", alice, "web", 2],
    ["model", `fct_${suffix}`, "person", alice, "web", 1],
    ["page", `sales_${suffix}/overview`, "agent", agent, "api", 1],
    ["report", `weekly_${suffix}.html`, "person", alice, "api", 1],
  ].map(([kind, key, principalKind, principalId, door, count]) => ({
    resource_kind: kind,
    resource_key: key,
    principal_kind: principalKind,
    principal_id: principalId,
    door,
    team,
    reads: count,
    yesterday: true,
  }));
  expect(await reads()).toEqual(expected);
  const days = async () =>
    (
      await api.query<Record<string, unknown>>(
        `select resource_kind, resource_key, door, people, agents, reads
        from usage_day where resource_key like $1 order by 1, 2, 3`,
        [`%${suffix}%`],
      )
    ).rows;
  const before = await days();
  expect(before).toContainEqual({
    resource_kind: "metric",
    resource_key: `${dataset}.orders`,
    door: "mcp",
    people: 0,
    agents: 1,
    reads: 1,
  });
  expect(before).toContainEqual({
    resource_kind: "dataset",
    resource_key: dataset,
    door: "web",
    people: 1,
    agents: 0,
    reads: 2,
  });
  // The report email counts for its metric's dataset through door report.
  expect(before).toContainEqual({
    resource_kind: "dataset",
    resource_key: dataset,
    door: "report",
    people: 1,
    agents: 0,
    reads: 1,
  });
  expect(before).toHaveLength(9);

  // A second run reads nothing new; two at once count a new read once.
  expect(await rollup()).toMatchObject({
    rows_read: 0,
    usage_read_upserted: 0,
    days_recomputed: 0,
    watermark: first?.watermark,
  });
  expect(await reads()).toEqual(expected);
  await row({ ...query, principal: bob, metrics: [] });
  await Promise.all([rollup(), rollup()]);
  expect(await days()).toContainEqual({
    resource_kind: "dataset",
    resource_key: dataset,
    door: "web",
    people: 2,
    agents: 0,
    reads: 3,
  });

  await migrator.query(
    `insert into usage_read(day,resource_kind,resource_key,principal_kind,principal_id,door,reads)
      values(current_date - 95,'dataset',$1,'person',$2,'web',1)`,
    [`old_${suffix}`, alice],
  );
  await migrator.query(
    `insert into usage_day(day,resource_kind,resource_key,door,people,agents,reads)
      values(current_date - 405,'dataset',$1,'web',1,0,1), (current_date - 300,'dataset',$1,'web',1,0,1)`,
    [`old_${suffix}`],
  );
  await migrator.query(
    `insert into search_miss(day,query,door,count) values(current_date - 95,$1,'web',1), (current_date - 3,$1,'web',2)`,
    [`churn ${suffix}`],
  );
  const purged = await rollup();
  const counts = purged?.purged as Record<string, number> | undefined;
  expect(counts?.usage_read).toBeGreaterThanOrEqual(1);
  expect(counts?.usage_day).toBeGreaterThanOrEqual(1);
  expect(counts?.search_miss).toBeGreaterThanOrEqual(1);
  expect(
    (
      await migrator.query<{ t: string }>(
        `select 'read' as t, day from usage_read where resource_key = $1
        union all select 'day', day from usage_day where resource_key = $1
        union all select 'miss', day from search_miss where query = $2 order by 1`,
        [`old_${suffix}`, `churn ${suffix}`],
      )
    ).rows.map((kept) => kept.t),
  ).toEqual(["day", "miss"]);
  await migrator.query("delete from team_home where role = any($1)", [
    [team, other],
  ]);
});

it("counts one read for each visit a browser makes to a page, and every person who read it", async () => {
  const area = `visit_${suffix}`;
  const write = (fields: {
    page: string;
    action?: "view" | "record_visit";
    who?: string;
    via?: string;
    kind?: string;
    decision?: string;
    when?: string;
  }) => {
    const action = fields.action ?? "view";
    const decision = fields.decision ?? "allow";
    return migrator.query(
      `insert into audit_event(at,principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision,status)
        values(${fields.when ?? "now()"},$1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        fields.kind ?? "person",
        fields.who ?? alice,
        fields.via ?? "browser",
        randomUUID(),
        action,
        action === "view" ? "page" : "recent_visit",
        `page:${area}/${fields.page}`,
        decision,
        decision === "allow" ? "ok" : "forbidden",
      ],
    );
  };
  const visit = (page: string, who = alice, when?: string) =>
    write({ page, who, action: "record_visit", ...(when && { when }) });
  /** The rows the api writes as a page opens: definition, data, then the visit. */
  const click = async (page: string, who = alice) => {
    await write({ page, who });
    await write({ page, who });
    await visit(page, who);
  };
  const rollup = () => jobs.query("select usage_rollup('0 seconds')");
  const counted = async () =>
    Object.fromEntries(
      (
        await migrator.query<{ key: string; reads: number; people: number }>(
          `select resource_key as key, sum(reads)::integer as reads, sum(people)::integer as people
            from usage_day where resource_kind='page' and resource_key like $1 group by 1 order by 1`,
          [`${area}/%`],
        )
      ).rows.map(({ key, reads, people }) => [
        key.slice(area.length + 1),
        [reads, people],
      ]),
    );

  await click("click");
  await click("filtered");
  for (const page of ["filtered", "filtered", "filtered"])
    await write({ page });
  // Back within the fresh window: the tab asks for nothing but the visit.
  await click("back");
  await visit("back");
  await click("two_people");
  await click("two_people", bob);
  // Left before the app recorded the visit: the person still read it, once.
  await write({ page: "left" });
  await write({ page: "left" });
  // An entity page is viewed under its pattern and visited under its value.
  await write({ page: "customers/[id]" });
  await visit("customers/C-1");
  // The api door has no visits: each of its reads counts as it always did.
  await write({ page: "api", via: "api" });
  await write({ page: "api", via: "api" });
  await write({ page: "agent", via: "mcp" });
  // A visit to a page nobody let them into, or let them into long ago.
  await write({ page: "refused", decision: "deny" });
  await visit("refused");
  await write({ page: "theirs", who: bob });
  await visit("theirs");
  await write({ page: "old", when: "now() - interval '2 days'" });
  await visit("old");
  await visit("no-such-page");
  // The page of the very address goes before the entity page beside it, as the
  // api picks it, whichever was read last.
  await click("partners/new");
  await write({ page: "partners/[id]" });
  await visit("partners/P-1");
  await visit("partners/new");
  // A path is never read as a pattern: one that would not parse as one, one
  // that would match another page, and one that would not match itself.
  await write({ page: "sales (EU/[id]" });
  await visit("sales (EU/S+1");
  await write({ page: "v1.2/[id]" });
  await visit("v1x2/q");
  await visit("v1.2/a/b");
  await visit("v1.2/");
  await click("regions (EU)");
  // Read before midnight UTC and come back to after it: a reader on each day.
  const midnight = "date_trunc('day', now(), 'UTC')";
  await write({ page: "late", when: `${midnight} - interval '1 minute'` });
  await visit("late", alice, midnight);
  // Let in a little after the visit still counts; the next day's read does
  // not make them a reader on the day of the visit.
  await visit("soon", alice, `${midnight} - interval '4 minutes'`);
  await visit("soon", alice, `${midnight} - interval '3 minutes'`);
  await write({ page: "soon", when: `${midnight} - interval '1 minute'` });
  await visit("after", alice, `${midnight} - interval '10 minutes'`);
  await write({ page: "after", when: midnight });
  await rollup();
  const first = {
    after: [1, 1],
    agent: [1, 0],
    api: [2, 1],
    back: [2, 1],
    click: [1, 1],
    "customers/[id]": [1, 1],
    "partners/[id]": [1, 1],
    "partners/new": [2, 1],
    "regions (EU)": [1, 1],
    "sales (EU/[id]": [1, 1],
    "v1.2/[id]": [1, 1],
    filtered: [1, 1],
    late: [2, 2],
    left: [1, 1],
    old: [1, 1],
    soon: [2, 1],
    theirs: [1, 1],
    two_people: [2, 2],
  };
  expect(await counted()).toEqual(first);

  // A rollup between a page's rows and its visit still counts it once, and
  // so does a second rollup over the same rows.
  await visit("left");
  await rollup();
  await rollup();
  expect(await counted()).toEqual(first);
  await visit("click");
  await rollup();
  expect(await counted()).toEqual({ ...first, click: [2, 1] });
});

it("counts none of the api's own warm-up reads, and every read beside them", async () => {
  const area = `warm_${suffix}`;
  const read = async (who: string, kind = "service_account") => {
    for (const [action, resource, id] of [
      ["view", "page", `page:${area}/overview`],
      ["query", "dataset", `${area}_orders`],
    ])
      await migrator.query(
        `insert into audit_event(principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision,status,metrics)
          values($1,$2,'api',$3,$4,$5,$6,'allow','ok',$7)`,
        [
          kind,
          who,
          randomUUID(),
          action,
          resource,
          id,
          action === "query" ? ["net"] : null,
        ],
      );
  };
  const warm = `${WARM_ACCOUNT_PREFIX}${suffix}`;
  const counted = async () =>
    (
      await migrator.query<{
        kind: string;
        reads: number;
        people: number;
        agents: number;
      }>(
        `select resource_kind as kind, sum(reads)::integer as reads, sum(people)::integer as people, sum(agents)::integer as agents
          from usage_day where resource_key like $1 group by 1 order by 1`,
        [`${area}%`],
      )
    ).rows;
  await read(warm);
  await read(warm);
  await jobs.query("select usage_rollup('0 seconds')");
  expect(await counted()).toEqual([]);
  // A project's own account, one named beside the prefix, and a person who
  // happens to have such an id.
  await read(`agent_${suffix}`);
  await read(`answer_warm_upx_${suffix}`);
  await read(warm, "person");
  await read(warm);
  await jobs.query("select usage_rollup('0 seconds')");
  expect(await counted()).toEqual(
    ["dataset", "metric", "page"].map((kind) => ({
      kind,
      reads: 3,
      people: 1,
      agents: 2,
    })),
  );
  // Left out of the counts, never of the log.
  const { rowCount } = await migrator.query(
    "select 1 from audit_event where principal_kind='service_account' and principal_id=$1",
    [warm],
  );
  expect(rowCount).toBe(6);
});

it("finds a visit's page among a day of reads without reading them all for each visit", async () => {
  const who = `${alice}-many`;
  await migrator.query(
    `insert into audit_event(principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision,status)
      select 'person',$1,'browser',gen_random_uuid(),'view','page','page:many/'||(n % 20),'allow','ok' from generate_series(1,10000) n
      union all
      select 'person',$1,'browser',gen_random_uuid(),'record_visit','recent_visit','page:none/'||n,'allow','ok' from generate_series(1,500) n`,
    [who],
  );
  // Rows read, not time: one look at every read for each visit is 5 million.
  const client = await jobs.connect();
  try {
    await client.query("begin");
    await client.query("select usage_rollup('0 seconds')");
    const { rows } = await client.query<{ read: number }>(
      `select (seq_tup_read + coalesce(idx_tup_fetch, 0))::integer as read
        from pg_stat_xact_user_tables where relname = 'audit_event'`,
    );
    await client.query("commit");
    expect(rows[0]?.read).toBeGreaterThan(10_000);
    expect(rows[0]?.read).toBeLessThan(500_000);
  } finally {
    client.release();
  }
  const { rows } = await migrator.query<{ keys: number; reads: number }>(
    "select count(*)::integer as keys, sum(reads)::integer as reads from usage_read where principal_id=$1",
    [who],
  );
  expect(rows).toEqual([{ keys: 20, reads: 0 }]);
});

it("counts what the browser read ahead of a click only once the person opened the page", async () => {
  const area = `ahead_${suffix}`;
  const write = (
    page: string,
    action: "view" | "query" | "open_prefetch" | "record_visit",
    prefetch: string | null = null,
    who = alice,
  ) => {
    const data = action === "query";
    const kind = { query: "dataset", record_visit: "recent_visit" } as const;
    return migrator.query(
      `insert into audit_event(principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision,status,dataset,metrics,prefetch_id)
        values('person',$1,'browser',$2,$3,$4,$5,'allow','ok',$6,$7,$8)`,
      [
        who,
        randomUUID(),
        action,
        action === "query" || action === "record_visit" ? kind[action] : "page",
        data ? `${area}_${page}` : `page:${area}/${page}`,
        data ? `${area}_${page}` : null,
        data ? ["orders"] : null,
        prefetch,
      ],
    );
  };
  /** A hover's rows: the definition under one name, the data under another. */
  const hover = async (page: string) => {
    const read = randomUUID();
    await write(page, "view", randomUUID());
    await write(page, "view", read);
    await write(page, "query", read);
    return read;
  };
  const rollup = () => jobs.query("select usage_rollup('0 seconds')");
  /** Reads and people of each page and of its metric. */
  const counted = async () =>
    Object.fromEntries(
      (
        await migrator.query<{ key: string; reads: number; people: number }>(
          `select resource_key as key, sum(reads)::integer as reads, sum(people)::integer as people
            from usage_day where resource_kind in ('page','metric') and resource_key like $1 group by 1`,
          [`${area}%`],
        )
      ).rows.map(({ key, reads, people }) => [
        key.slice(area.length),
        [reads, people],
      ]),
    );
  const once = (page: string) => ({
    [`/${page}`]: [1, 1],
    [`_${page}.orders`]: [1, 1],
  });

  // Hovered and left: no read and no person.
  await hover("hovered");
  // Hovered, then opened before any rollup.
  const opened = await hover("opened");
  await write("opened", "open_prefetch", opened);
  await write("opened", "record_visit");
  // Opened while the read's rows were still being written.
  const early = randomUUID();
  await write("early", "view", early);
  await write("early", "open_prefetch", early);
  await write("early", "record_visit");
  await write("early", "query", early);
  // Clicked before its data was asked for: the page read for itself.
  await write("half", "view", randomUUID());
  await write("half", "view");
  await write("half", "query");
  await write("half", "record_visit");
  // A lost opening: the visit still counts, the figures it showed do not.
  await hover("lost");
  await write("lost", "record_visit");
  // Someone else saying so opens nothing.
  await write("theirs", "open_prefetch", await hover("theirs"), bob);
  const late = await hover("late");
  await rollup();
  const first = {
    ...once("opened"),
    ...once("early"),
    ...once("half"),
    "/lost": [1, 1],
  };
  expect(await counted()).toEqual(first);

  // Opened after a rollup had passed its rows: counted then, and only once.
  await write("late", "open_prefetch", late);
  await write("late", "record_visit");
  await rollup();
  await rollup();
  expect(await counted()).toEqual({ ...first, ...once("late") });

  // A second opening of one prefetch is refused by the database.
  expect(await refusal(write("late", "open_prefetch", late))).toMatchObject({
    code: "23505",
    constraint: "audit_event_open_prefetch_uidx",
  });
  expect(await refusal(write("late", "open_prefetch"))).toMatchObject({
    constraint: "audit_event_open_prefetch_check",
  });
});

it("matches the visits of many people before anything has analyzed their rows", async () => {
  // 5,000 people, 20 pages and 4 visits each: pairing every visit with every
  // page anyone read is 2 billion looks, and minutes past the limit below.
  const who = `${alice}-crowd-`;
  await migrator.query(
    `insert into audit_event(principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision,status)
      select 'person',$1||p,'browser',gen_random_uuid(),'view','page','page:crowd/'||n,'allow','ok'
        from generate_series(1,5000) p, generate_series(1,20) n
      union all
      select 'person',$1||p,'browser',gen_random_uuid(),'record_visit','recent_visit','page:crowd/'||n,'allow','ok'
        from generate_series(1,5000) p, generate_series(1,4) n`,
    [who],
  );
  const client = await jobs.connect();
  try {
    await client.query("begin");
    await client.query("set local statement_timeout = '60s'");
    await client.query("set local enable_nestloop = on");
    await client.query("select usage_rollup('0 seconds')");
    // The setting it changes for one step is put back.
    const { rows } = await client.query("show enable_nestloop");
    expect(rows).toEqual([{ enable_nestloop: "on" }]);
    await client.query("commit");
  } finally {
    client.release();
  }
  const { rows } = await migrator.query<{ keys: number; reads: number }>(
    "select count(*)::integer as keys, sum(reads)::integer as reads from usage_read where starts_with(principal_id,$1)",
    [who],
  );
  expect(rows).toEqual([{ keys: 100_000, reads: 20_000 }]);
});

it("refuses a search miss that is not normalized or is too long", async () => {
  for (const query of ["Churn", " churn", "two  spaces", "x".repeat(81), ""])
    expect(
      await refusal(
        api.query(
          "insert into search_miss(day,query,door,count) values(current_date,$1,'web',1)",
          [query],
        ),
      ),
      query,
    ).toMatchObject({ constraint: "search_miss_query_check" });
  await api.query(
    `insert into search_miss(day,query,door,count) values(current_date,$1,'mcp',1)
    on conflict (day,query,door) do update set count = search_miss.count + 1`,
    [`net ${suffix}`],
  );
  await api.query("select 1 from search_miss");
});

it("refuses bidi control characters in question titles and bodies and in answer bodies", async () => {
  const marks = ["‮", "⁦"];
  const ask = (title: string, body: string | null) =>
    api.query(
      `insert into question(resource_kind,resource_key,title,body,asked_by,asked_via,assignee_kind)
      values('metric',$1,$2,$3,$4,'web','admins')`,
      [`ds_${suffix}.bidi`, title, body, alice],
    );
  for (const mark of marks) {
    expect(
      await refusal(ask(`Why ${mark}gnp`, null)),
      `title ${JSON.stringify(mark)}`,
    ).toMatchObject({ constraint: "question_title_check" });
    expect(
      await refusal(ask("Fine title", `text ${mark}gnp`)),
      `body ${JSON.stringify(mark)}`,
    ).toMatchObject({ constraint: "question_body_check" });
  }
  const id = (
    await api.query<{ id: string }>(
      `insert into question(resource_kind,resource_key,title,asked_by,asked_via,assignee_kind)
      values('metric',$1,'Plain title',$2,'web','admins') returning id`,
      [`ds_${suffix}.bidi`, alice],
    )
  ).rows[0]?.id;
  for (const mark of marks)
    expect(
      await refusal(
        api.query(
          "insert into answer(question_id,author,body) values($1,$2,$3)",
          [id, bob, `reply ${mark}gnp`],
        ),
      ),
      `answer ${JSON.stringify(mark)}`,
    ).toMatchObject({ constraint: "answer_body_check" });
  // Ordinary text, accents included, still passes.
  await api.query(
    "insert into answer(question_id,author,body) values($1,$2,$3)",
    [id, bob, "Ordinary reply, with accents: café"],
  );
});
