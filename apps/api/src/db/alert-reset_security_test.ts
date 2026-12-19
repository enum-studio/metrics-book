import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  createCliDatabase,
  superuserUrl,
  withMigrationDatabase,
} from "../../test/database.js";

// The reset of 0149: one personal or team alert starts over for its current
// period. These run on the real current period, as the function bounds it.
let isolated: Awaited<ReturnType<typeof createCliDatabase>>;
let owner: pg.Pool;
let api: pg.Pool;
let consumer: pg.Client;
const generation = randomUUID();
const month = (back: number) => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1))
    .toISOString()
    .slice(0, 10);
};
const CURRENT = month(1);
const OLDER = month(2);
const SIGNATURE =
  "alert_rule_reset(text,text,text,text,uuid,text,uuid,uuid,date)";

type Rule = { id: string; revision: string; name: string; team: boolean };

async function teamRule(grain = "month", role = "finance"): Promise<Rule> {
  const result = (
    await api.query<{ result: { id: string; revision: string } }>(
      "select team_alert_apply('editor','editor-session','browser',null,$1,$2) as result",
      [
        randomUUID(),
        JSON.stringify({
          role,
          kind: "create",
          label: "Margin",
          metric: "sales.margin",
          when: { below: 38 },
          grain,
          severity: "warning",
        }),
      ],
    )
  ).rows[0]?.result;
  if (!result) throw new Error("Missing rule");
  return {
    ...result,
    name: `team_${result.id.replaceAll("-", "")}`,
    team: true,
  };
}
async function personalRule(grain = "month"): Promise<Rule> {
  const row = (
    await api.query<{ id: string; revision: string }>(
      `insert into personal_alert_rule(user_id,label,metric,condition,grain,severity)
        values('member','Mine','sales.margin','{"below":38}',$1,'warning') returning id,revision`,
      [grain],
    )
  ).rows[0];
  if (!row) throw new Error("Missing rule");
  return {
    ...row,
    name: `personal_${row.id.replaceAll("-", "")}`,
    team: false,
  };
}
const ownCheck = async (rule: Rule) =>
  (
    await owner.query<{ id: string; status: string }>(
      "select id,status from alert_check where team_rule_id=$1 or personal_rule_id=$1",
      [rule.id],
    )
  ).rows[0];
const checked = (rule: Rule, status = "passed") =>
  owner.query(
    "update alert_check set status=$2,finished_at=now() where team_rule_id=$1 or personal_rule_id=$1",
    [rule.id, status],
  );
const tableOf = (rule: Rule) =>
  rule.team ? "team_alert_rule" : "personal_alert_rule";
/** Changes a stored rule as an edit does, and returns it at its new revision. */
async function edited(rule: Rule, change: string): Promise<Rule> {
  await owner.query(`update ${tableOf(rule)} set ${change} where id=$1`, [
    rule.id,
  ]);
  const { rows } = await owner.query<{ revision: string }>(
    `select revision from ${tableOf(rule)} where id=$1`,
    [rule.id],
  );
  if (!rows[0]) throw new Error("Missing rule");
  return { ...rule, revision: rows[0].revision };
}
/** The day `days` from today, in UTC as the function counts. */
const fromToday = (days: number) =>
  new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

type Caller = {
  person?: string;
  session?: string;
  channel?: string;
  request?: string | null;
  team?: string | null;
  revision?: string;
  since?: string;
};
const reset = (
  rule: Rule,
  as: Caller = {},
  client: Pick<pg.Pool, "query"> = api,
) => {
  const person = as.person ?? (rule.team ? "editor" : "member");
  return client.query<{ result: { id: string; period: string } }>(
    "select alert_rule_reset($1,$2,$3,null,$4,$5,$6,$7,$8) as result",
    [
      person,
      as.session ?? `${person}-session`,
      as.channel ?? "browser",
      as.request === undefined ? randomUUID() : as.request,
      as.team === undefined ? (rule.team ? "finance" : null) : as.team,
      rule.id,
      as.revision ?? rule.revision,
      as.since ?? CURRENT,
    ],
  );
};

type Queued = {
  digest: boolean;
  events: { channel: string; kind: string; sequence: number }[];
};
/** Tells `person` about one value as a check does: the inbox row, then the queue. */
async function tell(rule: Rule, person = "member", period = CURRENT) {
  const inbox = await owner.query<{ id: string }>(
    `insert into notification(recipient_user_id,rule,severity,metric,period,"group",value,withheld,link)
      values($1,$2,'warning','sales.margin',$3,'{}',30,false,'/catalog/metrics/sales/margin')
      on conflict do nothing returning id`,
    [person, rule.name, period],
  );
  const queued = (
    await api.query<{ result: Queued }>(
      "select alert_message_queue($1,$2,$3,$4,$5,$6,$7) as result",
      [
        (await ownCheck(rule))?.id,
        person,
        rule.name,
        period,
        inbox.rows.map(({ id }) => id),
        {
          metric: "sales.margin",
          severity: "warning",
          format: "0.0",
          withheld: false,
          over_count: 1,
          over: [{ group: {}, value: "30", change: null }],
          unmasked_tags: [],
          catalog_sync_id: generation,
          semantic_source_digest: "a".repeat(64),
          personal_rule_id: rule.team ? null : rule.id,
          team_rule_id: rule.team ? rule.id : null,
          rule_revision: rule.revision,
        },
        ["email"],
      ],
    )
  ).rows[0]?.result;
  return { inbox: inbox.rowCount, events: queued?.events ?? [] };
}
const FIRST = { channel: "email", kind: "fired", sequence: 1 };

async function take(client: pg.Client = consumer) {
  return (
    await client.query<{ claim: { handle: string } | null }>(
      "select public.alert_message_take() as claim",
    )
  ).rows[0]?.claim?.handle;
}
/** Sends what is due, as the sender does, and returns how many went out. */
async function sendAll() {
  let sent = 0;
  for (let handle = await take(); handle; handle = await take()) {
    await api.query("select alert_message_approve($1,'send',$2)", [
      handle,
      JSON.stringify({ subject: "Margin", text: "x", html: "<p>x</p>" }),
    ]);
    const released = await consumer.query<{ send: boolean }>(
      "select (public.alert_message_release($1)->>'send')::boolean as send",
      [handle],
    );
    if (released.rows[0]?.send) sent++;
    await consumer.query("select public.alert_message_finish($1,'ok',$2)", [
      handle,
      JSON.stringify({ email_id: "email-1" }),
    ]);
  }
  return sent;
}
/** Resets and takes it back, as a dry run does. */
async function tryReset(rule: Rule, as: Caller = {}) {
  const client = await api.connect();
  try {
    await client.query("begin");
    return (await reset(rule, as, client)).rows[0]?.result;
  } finally {
    await client.query("rollback");
    client.release();
  }
}
/** Whose rows of one period an alert still has, in the inbox and the queue. */
const rowsOf = async (rule: Rule, period = CURRENT) =>
  (
    await owner.query<{ kind: string; person: string }>(
      `select 'inbox' as kind,recipient_user_id as person from notification where rule=$1 and period=$2
        union all select 'message',recipient_user_id from alert_message where rule=$1 and period=$2
        order by 1,2`,
      [rule.name, period],
    )
  ).rows.map(({ kind, person }) => `${kind} ${person}`);
/** Everything a reset may touch, for a comparison before and after. */
const snapshot = async (rules?: string[]) =>
  (
    await owner.query<Record<string, unknown>>(
      `select
        (select coalesce(jsonb_agg(to_jsonb(n) order by n.id),'[]') from notification n where $1::text[] is null or n.rule=any($1)) notes,
        (select coalesce(jsonb_agg(to_jsonb(m) order by m.id),'[]') from alert_message m where $1::text[] is null or m.rule=any($1)) messages,
        (select coalesce(jsonb_agg(to_jsonb(e) order by e.message_id,e.channel,e.sequence),'[]') from alert_message_event e join alert_message m on m.id=e.message_id
          where $1::text[] is null or m.rule=any($1)) events,
        (select coalesce(jsonb_agg(to_jsonb(c) order by c.id),'[]') from alert_check c where $1::text[] is null
          or 'team_'||replace(c.team_rule_id::text,'-','')=any($1) or 'personal_'||replace(c.personal_rule_id::text,'-','')=any($1)) checks,
        (select coalesce(jsonb_agg(to_jsonb(r) order by r.id),'[]') from team_alert_rule r where $1::text[] is null
          or 'team_'||replace(r.id::text,'-','')=any($1)) team_rules,
        (select coalesce(jsonb_agg(to_jsonb(r) order by r.id),'[]') from personal_alert_rule r where $1::text[] is null
          or 'personal_'||replace(r.id::text,'-','')=any($1)) personal_rules`,
      [rules ?? null],
    )
  ).rows;

beforeAll(async () => {
  isolated = await createCliDatabase();
  owner = new pg.Pool({ connectionString: isolated.url("migrator") });
  api = new pg.Pool({ connectionString: isolated.url("api_rw") });
  consumer = await worker();
  await owner.query(`insert into "user"(id,name,email,provider,email_verified_at_sign_in)
    select name,initcap(name),name||'@example.com','dev',true
    from unnest(array['admin','editor','former','leaver','member','mover','outsider']) name`);
  await owner.query(`insert into session(id,user_id,token,expires_at,updated_at)
    select id||'-session',id,'synthetic-'||id,now()+interval '1 day',now() from "user"`);
  await owner.query(`insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at) values
    ('admin@example.com','dev','{admin,finance}','test','admin',now()),
    ('editor@example.com','dev','{finance,partners}','test','editor',now()),
    ('former@example.com','dev','{finance}','test','former',now()),
    ('leaver@example.com','dev','{finance}','test','leaver',now()),
    ('mover@example.com','dev','{finance}','test','mover',now()),
    ('member@example.com','dev','{finance}','test','member',now()),
    ('outsider@example.com','dev','{viewer}','test','outsider',now())`);
  for (const role of ["finance", "partners"])
    await api.query(
      "select alert_editors_apply('admin','admin-session','web',null,$1,$2)",
      [
        randomUUID(),
        JSON.stringify({
          role,
          revision: "0",
          people:
            role === "finance"
              ? ["editor", "former", "leaver", "mover"]
              : ["editor"],
        }),
      ],
    );
  await owner.query(
    "insert into catalog_sync(id,git_sha,status,finished_at) values($1,'test','passed',now())",
    [generation],
  );
  await owner.query(`insert into catalog_node(id,kind,layer,name,dataset,datasets,attrs) values
    ('dataset:sales','dataset','semantic','sales','sales','{sales}',jsonb_build_object('row_scoped',false,'semantic_source_digest',repeat('a',64))),
    ('metric:sales.margin','metric','semantic','margin','sales','{sales}','{}')`);
  await owner.query(
    `insert into notification_setting(user_id,channels,timezone,digest,digest_hour)
      select id,array['inbox','email'],'UTC','off',8 from "user"`,
  );
});
async function worker() {
  const superuser = new URL(superuserUrl());
  superuser.pathname = new URL(isolated.url("migrator")).pathname;
  const client = new pg.Client({ connectionString: superuser.href });
  await client.connect();
  await client.query("set role sync_grant_consumer");
  return client;
}
beforeEach(async () => {
  await owner.query(
    "update alert_message_event set status='cancelled' where status='pending'",
  );
  await owner.query(
    "update alert_message_event set status='failed',reason='sender_failed',review_pending=false,payload=null where status='sending'",
  );
});
afterAll(async () => {
  await consumer.end();
  await Promise.all([api.end(), owner.end()]);
  await isolated.close();
});

it("runs only for the api and leaves the column to the function", async () => {
  expect(
    (
      await owner.query(
        `select role from unnest(array['api_rw','audit_writer','backup_reader','jobs_rw','sync_grant_consumer','sync_result_writer']) role
          where has_function_privilege(role,('public.'||$1)::regprocedure,'EXECUTE')`,
        [SIGNATURE],
      )
    ).rows,
  ).toEqual([{ role: "api_rw" }]);
  expect(
    (
      await owner.query(
        `select prosecdef as definer,proconfig as config,has_function_privilege('public',oid,'EXECUTE') as public
          from pg_proc where oid=('public.'||$1)::regprocedure`,
        [SIGNATURE],
      )
    ).rows,
  ).toEqual([
    {
      definer: true,
      config: ["search_path=pg_catalog, pg_temp"],
      public: false,
    },
  ]);
  const rule = await teamRule();
  for (const table of ["team_alert_rule", "personal_alert_rule"])
    await expect(
      api.query(`update ${table} set reset_at=now() where id=$1`, [rule.id]),
    ).rejects.toMatchObject({ code: "42501" });
});

it.each(["team", "personal"])(
  "tells the same value of a %s alert once more, and only once",
  async (kind) => {
    const rule = await (kind === "team" ? teamRule() : personalRule());
    expect(await tell(rule)).toEqual({ inbox: 1, events: [FIRST] });
    expect(await sendAll()).toBe(1);
    expect(await tell(rule)).toEqual({ inbox: 0, events: [] });
    await checked(rule);
    const before = await ownCheck(rule);

    expect((await reset(rule)).rows[0]?.result).toEqual({
      id: rule.id,
      period: CURRENT,
    });

    const after = await ownCheck(rule);
    expect(after?.status).toBe("pending");
    // A check that was read before the reset no longer exists, so it tells no one.
    expect(after?.id).not.toBe(before?.id);
    expect(await tell(rule)).toEqual({ inbox: 1, events: [FIRST] });
    expect(await sendAll()).toBe(1);
    expect(await tell(rule)).toEqual({ inbox: 0, events: [] });
    expect(await sendAll()).toBe(0);
  },
);

it("touches no other alert, no person's other alerts and no older period", async () => {
  const [rule, sibling, mine] = [
    await teamRule(),
    await teamRule(),
    await personalRule(),
  ];
  for (const person of ["member", "editor"])
    for (const period of [OLDER, CURRENT]) await tell(rule, person, period);
  await tell(sibling);
  await tell(mine);
  for (const each of [rule, sibling, mine]) await checked(each);
  const others = await snapshot([sibling.name, mine.name]);
  const older = (table: string) =>
    owner.query<Record<string, unknown>>(
      `select * from ${table} where rule=$1 and period=$2 order by id`,
      [rule.name, OLDER],
    );
  const kept = await Promise.all([
    older("notification"),
    older("alert_message"),
  ]);
  expect(kept.map((each) => each.rowCount)).toEqual([2, 2]);

  await reset(rule);

  expect(await snapshot([sibling.name, mine.name])).toEqual(others);
  const left = await Promise.all([
    older("notification"),
    older("alert_message"),
  ]);
  expect(left.map((each) => each.rows)).toEqual(kept.map((each) => each.rows));
  for (const table of ["notification", "alert_message"])
    expect(
      (
        await owner.query(
          `select id from ${table} where rule=$1 and period>=$2`,
          [rule.name, CURRENT],
        )
      ).rows,
    ).toEqual([]);
  // A reset edits nothing, so the revision and the team's history stay.
  expect(
    (
      await owner.query(
        `select r.revision,r.reset_at is not null as reset,count(c.*)::int as changes from team_alert_rule r
          join team_alert_change c on c.rule_id=r.id where r.id=$1 group by r.id`,
        [rule.id],
      )
    ).rows,
  ).toEqual([{ revision: rule.revision, reset: true, changes: 1 }]);
});

it("writes who reset which alert with the reset, and rolls the reset back without it", async () => {
  for (const rule of [await teamRule(), await personalRule()]) {
    await tell(rule);
    await checked(rule);
    const before = await snapshot();
    await expect(reset(rule, { request: null })).rejects.toMatchObject({
      code: "23502",
      column: "request_id",
    });
    expect(await snapshot()).toEqual(before);

    const request = randomUUID();
    await reset(rule, { request, channel: "cli" });
    expect(
      (
        await owner.query(
          `select principal_id,via,session_id,action,resource_kind,resource_id,decision,reason,"after"
            from audit_event where request_id=$1 order by action`,
          [request],
        )
      ).rows,
    ).toEqual(
      (rule.team ? ["team_alert_decision", "team_alert_reset"] : ["reset"]).map(
        (action) => ({
          principal_id: rule.team ? "editor" : "member",
          via: "cli",
          session_id: rule.team ? "editor-session" : "member-session",
          action,
          resource_kind: rule.team ? "team_alert" : "personal_alert",
          resource_id: rule.id,
          decision: "allow",
          reason: "reset",
          after: {
            since: CURRENT,
            notifications: 1,
            messages: 1,
            ...(rule.team && { role: "finance" }),
          },
        }),
      ),
    );
  }
});

it("refuses everyone but the owner or a team's editor, and changes nothing", async () => {
  const [team, mine] = [await teamRule(), await personalRule()];
  for (const rule of [team, mine]) {
    await tell(rule);
    await checked(rule);
  }
  await owner.query(`insert into session(id,user_id,token,expires_at,updated_at,impersonated_by) values
    ('editor-seen','editor','synthetic-editor-seen',now()+interval '10 minutes',now(),'admin'),
    ('member-seen','member','synthetic-member-seen',now()+interval '10 minutes',now(),'admin'),
    ('editor-over','editor','synthetic-editor-over',now()-interval '1 minute',now(),null)`);
  const person = { code: "42501", constraint: "alert_reset_person" };
  const missing = { code: "P0002" };
  const before = await snapshot();
  for (const [rule, as, refusal] of [
    [team, { person: "member" }, "team_alert_editor_required"],
    [team, { person: "admin" }, "team_alert_editor_required"],
    [team, { person: "outsider" }, "team_alert_member_required"],
    [team, { team: "partners" }, missing],
    // A team's alert is not the editor's own, and nobody's own is a team's.
    [team, { team: null }, missing],
    [mine, { person: "editor", team: "finance" }, missing],
    [mine, { person: "editor" }, missing],
    [mine, { person: "admin" }, missing],
    [team, { session: "editor-seen" }, person],
    [mine, { session: "member-seen" }, person],
    [team, { session: "editor-over" }, person],
    [team, { session: "member-session" }, person],
    [mine, { channel: "mcp" }, person],
  ] as [Rule, Caller, string | object][])
    await expect(reset(rule, as), JSON.stringify(as)).rejects.toMatchObject(
      typeof refusal === "string"
        ? { code: "42501", constraint: refusal }
        : refusal,
    );
  // A ban holds at once, for an editor and for an owner.
  await owner.query(
    `update "user" set banned=true,ban_reason='test' where id in ('leaver','member')`,
  );
  try {
    await expect(reset(team, { person: "leaver" })).rejects.toMatchObject(
      person,
    );
    await expect(reset(mine)).rejects.toMatchObject(person);
  } finally {
    await owner.query(
      `update "user" set banned=false,ban_reason=null where id='member'`,
    );
  }
  expect(await snapshot()).toEqual(before);
});

it("refuses a paused or changed alert, one being checked, and a period that is not its own", async () => {
  for (const rule of [await teamRule(), await personalRule()]) {
    await tell(rule);
    // Saving asked for a check, which has not ended yet.
    await expect(reset(rule)).rejects.toMatchObject({
      constraint: "alert_reset_checking",
    });
    await checked(rule);
    const before = await snapshot();
    await expect(reset(rule, { revision: randomUUID() })).rejects.toMatchObject(
      { constraint: "alert_reset_revision" },
    );
    for (const since of [month(4), month(-1)])
      await expect(reset(rule, { since })).rejects.toMatchObject({
        code: "22023",
      });
    expect(await snapshot()).toEqual(before);
    const paused = await edited(rule, "enabled=false");
    await expect(reset(paused)).rejects.toMatchObject({
      constraint: "alert_reset_paused",
    });
  }
});

it("replaces a check that waits for another try with one that starts now, but not one at work", async () => {
  for (const rule of [await teamRule(), await personalRule()]) {
    const waits = (not_before: string) =>
      owner.query(
        `update alert_check set status='pending',attempts=2,not_before=${not_before} where team_rule_id=$1 or personal_rule_id=$1`,
        [rule.id],
      );
    // Its next try is due, so it may be running.
    await waits("now()");
    await expect(reset(rule)).rejects.toMatchObject({
      constraint: "alert_reset_checking",
    });
    await waits("now()+interval '15 minutes'");
    const before = await ownCheck(rule);
    expect((await reset(rule)).rows[0]?.result).toMatchObject({ id: rule.id });
    const { rows } = await owner.query(
      "select id<>$2 as new,status,attempts,not_before from alert_check where team_rule_id=$1 or personal_rule_id=$1",
      [rule.id, before?.id],
    );
    expect(rows).toEqual([
      { new: true, status: "pending", attempts: 0, not_before: null },
    ]);
    // Asked again, it is the new check that stands in the way.
    await expect(reset(rule)).rejects.toMatchObject({
      constraint: "alert_reset_checking",
    });
  }
});

it("takes a day's or a week's period back to its last complete one and a day of slack", async () => {
  for (const [grain, back] of [
    ["day", 2],
    ["week", 14],
  ] as const)
    for (const rule of [await teamRule(grain), await personalRule(grain)]) {
      await checked(rule);
      for (const days of [-back, 0]) {
        const since = fromToday(days);
        expect(await tryReset(rule, { since }), `${grain} ${since}`).toEqual({
          id: rule.id,
          period: since,
        });
      }
      for (const days of [-back - 1, 1])
        await expect(
          tryReset(rule, { since: fromToday(days) }),
          `${grain} ${String(days)}`,
        ).rejects.toMatchObject({ code: "22023" });
    }
});

it("leaves a daily alert's other days alone once it is monthly", async () => {
  const days = (first: string, count: number) =>
    Array.from({ length: count }, (_, index) =>
      new Date(Date.parse(first) + index * 86_400_000)
        .toISOString()
        .slice(0, 10),
    );
  // Every day of two months, as a daily alert tells them.
  const periods = [...days(CURRENT, 28), ...days(month(0), 28)];
  for (const daily of [await teamRule("day"), await personalRule("day")]) {
    for (const person of ["member", "editor"]) {
      await owner.query(
        `insert into notification(recipient_user_id,rule,severity,metric,period,"group",value,withheld,link)
          select $1,$2,'warning','sales.margin',period,'{}',30,false,'/catalog/metrics/sales/margin' from unnest($3::date[]) period`,
        [person, daily.name, periods],
      );
      await owner.query(
        `insert into alert_message(recipient_user_id,channel,rule,period)
          select $1,'email',$2,period from unnest($3::date[]) period`,
        [person, daily.name, periods],
      );
    }
    const monthly = await edited(daily, "grain='month'");
    await checked(monthly);
    const request = randomUUID();
    await reset(monthly, { request });
    for (const table of ["notification", "alert_message"])
      expect(
        (
          await owner.query<{ period: string; people: number }>(
            `select period::text,count(*)::int as people from ${table} where rule=$1 group by period order by period`,
            [daily.name],
          )
        ).rows,
        table,
      ).toEqual(
        periods
          .filter((period) => period !== CURRENT && period !== month(0))
          .map((period) => ({ period, people: 2 })),
      );
    expect(
      (
        await owner.query<{ after: object }>(
          `select distinct "after" from audit_event where request_id=$1`,
          [request],
        )
      ).rows,
    ).toEqual([
      {
        after: {
          since: CURRENT,
          notifications: 4,
          messages: 4,
          ...(daily.team && { role: "finance" }),
        },
      },
    ]);
  }
});

it("covers the next period, for a check that ran past midnight before the reset did", async () => {
  const rule = await teamRule("day");
  const [before, since, next] = [-2, -1, 0].map(fromToday) as [
    string,
    string,
    string,
  ];
  for (const period of [before, since, next])
    await tell(rule, "member", period);
  await checked(rule);
  await reset(rule, { since });
  expect(await rowsOf(rule, before)).toEqual([
    "inbox member",
    "message member",
  ]);
  expect(await rowsOf(rule, since)).toEqual([]);
  expect(await rowsOf(rule, next)).toEqual([]);
});

it("keeps what a member who muted the alert was told, and waits for no message of theirs", async () => {
  const rule = await teamRule();
  await tell(rule, "member");
  // Theirs is being sent while they mute the alert.
  expect(await take()).toBeDefined();
  await tell(rule, "editor");
  await api.query(
    "select team_alert_mute_apply('member','member-session','browser',null,$1,$2,true)",
    [randomUUID(), rule.id],
  );
  await checked(rule);
  const request = randomUUID();
  await reset(rule, { request });
  expect(await rowsOf(rule)).toEqual(["inbox member", "message member"]);
  expect(
    (
      await owner.query(
        `select "after"->'notifications' as notifications,"after"->'messages' as messages from audit_event
          where request_id=$1 and action='team_alert_reset'`,
        [request],
      )
    ).rows,
  ).toEqual([{ notifications: 1, messages: 1 }]);
  expect(await tell(rule, "editor")).toEqual({ inbox: 1, events: [FIRST] });
});

it("takes one reset in 10 minutes, also after the alert's own check failed", async () => {
  for (const rule of [await teamRule(), await personalRule()]) {
    await checked(rule);
    await reset(rule);
    await tell(rule);
    await checked(rule);
    const before = await snapshot([rule.name]);
    const refusal: unknown = await reset(rule).catch((cause: unknown) => cause);
    expect(refusal).toMatchObject({
      code: "23514",
      constraint: "alert_reset_recent",
    });
    // It says when the next one works.
    const wait =
      Date.parse(String((refusal as { detail?: string }).detail)) - Date.now();
    expect(wait).toBeGreaterThan(8 * 60_000);
    expect(wait).toBeLessThanOrEqual(10 * 60_000 + 5_000);
    expect(await snapshot([rule.name])).toEqual(before);

    // A failed check is tried again by itself, so it lifts no limit.
    await checked(rule, "failed");
    await expect(tryReset(rule)).rejects.toMatchObject({
      constraint: "alert_reset_recent",
    });
    await checked(rule);
    await owner.query(
      `update ${tableOf(rule)} set reset_at=now()-interval '9 minutes' where id=$1`,
      [rule.id],
    );
    await expect(reset(rule)).rejects.toMatchObject({
      constraint: "alert_reset_recent",
    });
    await owner.query(
      `update ${tableOf(rule)} set reset_at=now()-interval '10 minutes' where id=$1`,
      [rule.id],
    );
    expect((await reset(rule)).rows[0]?.result).toMatchObject({ id: rule.id });
  }
});

it("refuses an editor who was removed from the editors, and one who left the team", async () => {
  const rule = await teamRule();
  await tell(rule);
  await checked(rule);
  for (const person of ["former", "mover"])
    expect(await tryReset(rule, { person })).toMatchObject({ id: rule.id });
  const before = await snapshot([rule.name]);
  const set = async () =>
    (
      await owner.query<{ revision: string; people: string[] }>(
        `select s.revision::text,array(select e.user_id from team_alert_editor e where e.role=s.role order by 1) as people
          from team_alert_editor_set s where s.role='finance'`,
      )
    ).rows[0];
  const current = await set();
  await api.query(
    "select alert_editors_apply('admin','admin-session','web',null,$1,$2)",
    [
      randomUUID(),
      JSON.stringify({
        role: "finance",
        revision: current?.revision,
        people: current?.people.filter((person) => person !== "former"),
      }),
    ],
  );
  await expect(reset(rule, { person: "former" })).rejects.toMatchObject({
    code: "42501",
    constraint: "team_alert_editor_required",
  });
  await owner.query(
    "update access_assignment set roles='{viewer}' where accepted_user_id='mover'",
  );
  expect((await set())?.people).not.toContain("mover");
  await expect(reset(rule, { person: "mover" })).rejects.toMatchObject({
    code: "42501",
    constraint: "team_alert_member_required",
  });
  // A row left behind gives no right to someone outside the team.
  await owner.query(
    "insert into team_alert_editor(role,user_id,added_by) values('finance','mover','test')",
  );
  await expect(reset(rule, { person: "mover" })).rejects.toMatchObject({
    code: "42501",
    constraint: "team_alert_member_required",
  });
  await owner.query("delete from team_alert_editor where user_id='mover'");
  expect(await snapshot([rule.name])).toEqual(before);
});

it("puts one new entry in a daily digest in place of the one that waited", async () => {
  await owner.query(
    "update notification_setting set digest='daily' where user_id='member'",
  );
  try {
    const rule = await personalRule();
    const waiting = async () =>
      (
        await owner.query<{ id: string; status: string; later: boolean }>(
          `select n.id,d.status,d.due_at>now() as later from notification_delivery d
            join notification n on n.id=d.notification_id where n.rule=$1 and d.channel='email'`,
          [rule.name],
        )
      ).rows;
    expect(await tell(rule)).toEqual({ inbox: 1, events: [] });
    const [first, ...rest] = await waiting();
    expect(rest).toEqual([]);
    expect(first).toMatchObject({ status: "pending", later: true });
    await checked(rule);
    await reset(rule);
    expect(await waiting()).toEqual([]);
    expect(await tell(rule)).toEqual({ inbox: 1, events: [] });
    const again = await waiting();
    expect(again).toMatchObject([{ status: "pending", later: true }]);
    expect(again[0]?.id).not.toBe(first?.id);
    expect(await take()).toBeUndefined();
  } finally {
    await owner.query(
      "update notification_setting set digest='off' where user_id='member'",
    );
  }
});

it("drops a message that quiet hours hold back, and holds the new one back too", async () => {
  await owner.query(
    `update notification_setting set quiet_start=to_char((now() at time zone 'UTC')-interval '1 hour','HH24:MI'),
      quiet_end=to_char((now() at time zone 'UTC')+interval '2 hours','HH24:MI') where user_id='member'`,
  );
  try {
    const rule = await personalRule();
    const held = async () =>
      (
        await owner.query<{ status: string; later: boolean }>(
          "select status,due_at>now()+interval '1 hour' as later from alert_message_event where rule=$1",
          [rule.name],
        )
      ).rows;
    expect(await tell(rule)).toEqual({ inbox: 1, events: [FIRST] });
    expect(await held()).toEqual([{ status: "pending", later: true }]);
    await checked(rule);
    await reset(rule);
    expect(await held()).toEqual([]);
    expect(await tell(rule)).toEqual({ inbox: 1, events: [FIRST] });
    expect(await held()).toEqual([{ status: "pending", later: true }]);
    // A reset sends nothing into the quiet hours.
    expect(await take()).toBeUndefined();
  } finally {
    await owner.query(
      "update notification_setting set quiet_start=null,quiet_end=null where user_id='member'",
    );
  }
});

it("refuses while a message is being sent, on either queue, and resets once it ended", async () => {
  const rule = await teamRule();
  await tell(rule);
  await checked(rule);
  const handle = await take();
  expect(handle).toBeDefined();
  const sending = { constraint: "alert_reset_sending" };
  await expect(reset(rule)).rejects.toMatchObject(sending);
  // Another alert is not held up by it.
  const other = await teamRule();
  await checked(other);
  await reset(other);
  await api.query("select alert_message_approve($1,'send',$2)", [
    handle,
    JSON.stringify({ subject: "Margin", text: "x", html: "<p>x</p>" }),
  ]);
  await consumer.query("select public.alert_message_release($1)", [handle]);
  await expect(reset(rule)).rejects.toMatchObject(sending);
  await consumer.query("select public.alert_message_finish($1,'ok',$2)", [
    handle,
    JSON.stringify({ email_id: "email-1" }),
  ]);
  const note = (
    await owner.query<{ id: string }>(
      "select id from notification where rule=$1",
      [rule.name],
    )
  ).rows[0]?.id;
  await owner.query(
    `insert into notification_delivery(notification_id,channel,status,due_at,batch_key,attempted_at)
      values($1,'email','sending',now(),'digest',now())`,
    [note],
  );
  await expect(reset(rule)).rejects.toMatchObject(sending);
  await owner.query(
    "update notification_delivery set status='done',reason='ok' where notification_id=$1",
    [note],
  );
  await reset(rule);
  expect(await tell(rule)).toEqual({ inbox: 1, events: [FIRST] });
});

it("lets no claim begin between its look at the messages and its end", async () => {
  const rule = await teamRule();
  await tell(rule);
  await checked(rule);
  const second = await worker();
  const held = await api.connect();
  try {
    // The claim comes first and is not committed: the reset waits, then refuses.
    await second.query("begin");
    expect(await take(second)).toBeDefined();
    const late = expect(reset(rule)).rejects.toMatchObject({
      constraint: "alert_reset_sending",
    });
    await expect
      .poll(
        async () =>
          (
            await api.query(
              "select from pg_stat_activity where wait_event='advisory' and query like '%alert_rule_reset%' and datname=current_database()",
            )
          ).rowCount,
      )
      .toBe(1);
    await second.query("commit");
    await late;
    await owner.query(
      "update alert_message_event set status='pending',handle=null,attempted_at=null,review_pending=false where status='sending'",
    );
    // The reset comes first: no claim begins until it ended, and then nothing is left.
    await held.query("begin");
    await held.query(
      "select alert_rule_reset('editor','editor-session','browser',null,$1,'finance',$2,$3,$4)",
      [randomUUID(), rule.id, rule.revision, CURRENT],
    );
    expect(await take()).toBeUndefined();
    await held.query("commit");
    expect(await take()).toBeUndefined();
  } finally {
    await held.query("rollback");
    held.release();
    await second.end();
  }
});

it("goes back without a trace of a reset", async () => {
  await withMigrationDatabase(
    "alert_reset",
    "0149_alert_reset",
    async ({ owner: migrating, migrateUp }) => {
      await migrateUp();
      const left = () =>
        migrating.query(
          `select table_name as name from information_schema.columns where table_schema='public' and column_name='reset_at'
            and table_name in ('personal_alert_rule','team_alert_rule')
            union all select proname from pg_proc where proname='alert_rule_reset' order by 1`,
        );
      expect((await left()).rows).toEqual([
        { name: "alert_rule_reset" },
        { name: "personal_alert_rule" },
        { name: "team_alert_rule" },
      ]);
      const down = await readFile("drizzle/down/0149_alert_reset.sql", "utf8");
      for (const statement of down.split("--> statement-breakpoint"))
        if (statement.trim()) await migrating.query(statement);
      expect((await left()).rows).toEqual([]);
    },
  );
});
