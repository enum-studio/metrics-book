import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { roleUrl, superuserUrl } from "../../test/database.js";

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

it("counts a page the browser read ahead only once the person opened it", async () => {
  const dataset = `ahead_${suffix}`;
  const write = async (
    fields: {
      action?: string;
      status?: string;
      who?: string;
      via?: string;
      prefetch?: string;
    },
    path: string,
  ) => {
    const data = fields.action === "query";
    await migrator.query(
      `insert into audit_event(principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision,status,dataset,metrics,prefetch_id)
        values('person',$1,$2,$3,$4,$5,$6,'allow',$7,$8,$9,$10)`,
      [
        fields.who ?? alice,
        fields.via ?? "browser",
        randomUUID(),
        fields.action ?? "view",
        data ? "dataset" : "page",
        data ? `${dataset}_${path}` : `page:${dataset}/${path}`,
        fields.status ?? "ok",
        data ? `${dataset}_${path}` : null,
        data ? ["orders"] : null,
        fields.prefetch ?? null,
      ],
    );
  };
  /** The rows a visit writes: the definition, then the data read's two. */
  const visit = async (path: string, ahead?: [string, string]) => {
    await write({ prefetch: ahead?.[0] }, path);
    await write({ status: "planned", prefetch: ahead?.[1] }, path);
    await write({ action: "query", prefetch: ahead?.[1] }, path);
  };
  const open = (path: string, prefetch: string, who = alice) =>
    write({ action: "open_prefetch", prefetch, who }, path);
  const rollup = () => jobs.query("select usage_rollup('0 seconds')");
  const reads = async () =>
    Object.fromEntries(
      (
        await migrator.query<{ key: string; reads: number }>(
          `select resource_key as key, sum(reads)::integer as reads from usage_read
            where resource_key like $1 and resource_kind in ('page','metric') group by 1`,
          [`${dataset}%`],
        )
      ).rows.map(({ key, reads }) => [key, reads]),
    );
  const pair = (): [string, string] => [randomUUID(), randomUUID()];
  const counted = (path: string, page: number, metric = page) => ({
    [`${dataset}/${path}`]: page,
    [`${dataset}_${path}.orders`]: metric,
  });

  // A plain click: its definition and its data are one visit.
  await visit("plain");
  // Hovered and left: nothing.
  await visit("hovered", pair());
  // Hovered, then opened, before any rollup.
  const opened = pair();
  await visit("opened", opened);
  for (const id of opened) await open("opened", id);
  // Opened while its rows were still being written: the order is the other way.
  const early = pair();
  for (const id of early) await open("early", id);
  await visit("early", early);
  // Only the definition was taken; the page then read for itself.
  const half = pair();
  await visit("half", half);
  await open("half", half[0]);
  await write({ status: "planned" }, "half");
  await write({ action: "query" }, "half");
  // Someone else saying so opens nothing.
  const theirs = pair();
  await visit("theirs", theirs);
  for (const id of theirs) await open("theirs", id, bob);
  const late = pair();
  await visit("late", late);
  await rollup();
  const first = {
    ...counted("plain", 1),
    ...counted("opened", 1),
    ...counted("early", 1),
    ...counted("half", 1),
  };
  expect(await reads()).toEqual(first);

  // Opened after a rollup had passed its rows: counted then, and only once.
  for (const id of late) await open("late", id);
  await rollup();
  await rollup();
  const all = { ...first, ...counted("late", 1) };
  expect(await reads()).toEqual(all);

  // A second opening of one prefetch is refused by the database.
  expect(await refusal(open("late", late[0]))).toMatchObject({
    code: "23505",
    constraint: "audit_event_open_prefetch_uidx",
  });
  expect(
    await refusal(write({ action: "open_prefetch" }, "late")),
  ).toMatchObject({ constraint: "audit_event_open_prefetch_check" });

  // A read planned outside a browser has no definition load: it still counts.
  await write({ via: "api", status: "planned" }, "plain");
  await rollup();
  expect(await reads()).toEqual({ ...all, ...counted("plain", 2, 1) });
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
