import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { createCliDatabase, superuserUrl } from "../../test/database.js";

// The alert message queue of 0144: one message per person, channel, rule and
// period, written only through its five definer functions.
let isolated: Awaited<ReturnType<typeof createCliDatabase>>;
let owner: pg.Pool;
let api: pg.Pool;
let consumer: pg.Client;
const generation = randomUUID();
const digest = "a".repeat(64);
const PERIOD = "2026-11-01";
const TABLES = ["alert_message", "alert_message_event"];
const FUNCTIONS: [string, string][] = [
  ["alert_message_queue(uuid,text,text,date,uuid[],jsonb,text[])", "api_rw"],
  ["alert_message_approve(uuid,text,jsonb)", "api_rw"],
  ["alert_message_take()", "sync_grant_consumer"],
  ["alert_message_release(uuid)", "sync_grant_consumer"],
  ["alert_message_finish(uuid,text,jsonb)", "sync_grant_consumer"],
];
const ROLES = [
  "api_rw",
  "audit_writer",
  "backup_reader",
  "jobs_rw",
  "sync_grant_consumer",
  "sync_result_writer",
];

type Rule = { id: string; revision: string; check: string; name: string };
type Group = Record<string, string | boolean | null>;

async function rule(): Promise<Rule> {
  const result = (
    await api.query<{ result: { id: string; revision: string } }>(
      "select team_alert_apply('editor','editor-session','browser',null,$1,$2) as result",
      [
        randomUUID(),
        JSON.stringify({
          role: "finance",
          kind: "create",
          label: "Margin",
          metric: "sales.margin",
          when: { below: 38 },
          grain: "month",
          severity: "warning",
        }),
      ],
    )
  ).rows[0]?.result;
  if (!result) throw new Error("Missing rule");
  return withCheck(result);
}
async function withCheck(result: {
  id: string;
  revision: string;
}): Promise<Rule> {
  const check = (
    await owner.query<{ id: string }>(
      "select id from alert_check where team_rule_id=$1",
      [result.id],
    )
  ).rows[0]?.id;
  if (!check) throw new Error("Missing check");
  return { ...result, check, name: `team_${result.id.replaceAll("-", "")}` };
}
/** The same rule as an editor saves it with another severity. */
async function edited(
  target: Rule,
  changes: { severity: string },
): Promise<Rule> {
  const result = (
    await api.query<{ result: { id: string; revision: string } }>(
      "select team_alert_apply('editor','editor-session','browser',null,$1,$2) as result",
      [
        randomUUID(),
        JSON.stringify({
          role: "finance",
          kind: "update",
          id: target.id,
          revision: target.revision,
          label: "Margin",
          metric: "sales.margin",
          when: { below: 38 },
          grain: "month",
          ...changes,
        }),
      ],
    )
  ).rows[0]?.result;
  if (!result) throw new Error("Missing rule");
  return withCheck(result);
}

function state(target: Rule, groups: Group[], extra: object = {}) {
  return {
    metric: "sales.margin",
    severity: "warning",
    format: "0.0",
    withheld: false,
    over_count: groups.length,
    over: groups.map((group, index) => ({
      group,
      value: String(30 - index),
      change: null,
    })),
    unmasked_tags: [],
    catalog_sync_id: generation,
    semantic_source_digest: digest,
    personal_rule_id: null,
    team_rule_id: target.id,
    rule_revision: target.revision,
    ...extra,
  };
}

type Queued = {
  digest: boolean;
  events: { channel: string; kind: string; sequence: number }[];
};
/** Queues as a check does: with the inbox rows that are new in this period. */
async function queue(
  target: Rule,
  groups: Group[],
  options: {
    extra?: { severity?: string; metric?: string } & Record<string, unknown>;
    enabled?: string[];
    period?: string;
    inbox?: boolean;
  } = {},
) {
  const rows = await owner.query<{ id: string }>(
    `insert into notification(recipient_user_id,rule,severity,metric,period,"group",value,withheld,link)
      select 'member',$1,$5,$6,$2,each,30,false,'/catalog/metrics/sales/margin'
        from jsonb_array_elements($3::jsonb) each where $4 on conflict do nothing returning id`,
    [
      target.name,
      options.period ?? PERIOD,
      JSON.stringify(groups),
      options.inbox ?? true,
      options.extra?.severity ?? "warning",
      options.extra?.metric ?? "sales.margin",
    ],
  );
  return (
    await api.query<{ result: Queued }>(
      "select alert_message_queue($1,'member',$2,$3,$4,$5,$6) as result",
      [
        target.check,
        target.name,
        options.period ?? PERIOD,
        rows.rows.map(({ id }) => id),
        state(target, groups, options.extra),
        options.enabled ?? ["email", "slack"],
      ],
    )
  ).rows[0]?.result;
}
const NOTHING: Queued = { digest: false, events: [] };

async function take() {
  return (
    await consumer.query<{ claim: { handle: string } | null }>(
      "select public.alert_message_take() as claim",
    )
  ).rows[0]?.claim;
}
async function claimed() {
  const claim = await take();
  if (!claim) throw new Error("Missing claim");
  return claim.handle;
}
async function release(handle: string) {
  return (
    await consumer.query<{ release: Record<string, unknown> | null }>(
      "select public.alert_message_release($1) as release",
      [handle],
    )
  ).rows[0]?.release;
}
const approve = (handle: string, outcome: string | null, payload?: object) =>
  api.query("select alert_message_approve($1,$2,$3)", [
    handle,
    outcome,
    payload === undefined ? null : JSON.stringify(payload),
  ]);
const finish = (handle: string, result: string, reference: object = {}) =>
  consumer.query("select public.alert_message_finish($1,$2,$3)", [
    handle,
    result,
    JSON.stringify(reference),
  ]);
const HEADER = {
  type: "header",
  text: { type: "plain_text", text: "Margin", emoji: false },
};
const SLACK_PAYLOAD = { message: [HEADER], reply: null };
const EMAIL_PAYLOAD = {
  subject: "Margin: November",
  text: "x",
  html: "<p>x</p>",
};

async function event(handle: string) {
  return (
    await owner.query<{
      channel: string;
      kind: string;
      status: string;
      reason: string | null;
      outcome: string | null;
      payload: boolean;
    }>(
      "select channel,kind,status,reason,outcome,payload is not null as payload from alert_message_event where handle=$1",
      [handle],
    )
  ).rows[0];
}

/** Claims, approves with a send and finishes ok every due event. */
async function sendAll() {
  for (;;) {
    const claim = await take();
    if (!claim) return;
    const slack = (await event(claim.handle))?.channel === "slack";
    await approve(claim.handle, "send", slack ? SLACK_PAYLOAD : EMAIL_PAYLOAD);
    expect(await release(claim.handle)).toMatchObject({ send: true });
    await finish(
      claim.handle,
      "ok",
      slack
        ? { channel: "D0123ABCD", ts: "1766051234.000100", user: "U0MEMBER1" }
        : { email_id: "email-1" },
    );
  }
}

beforeAll(async () => {
  isolated = await createCliDatabase();
  owner = new pg.Pool({ connectionString: isolated.url("migrator") });
  api = new pg.Pool({ connectionString: isolated.url("api_rw") });
  const superuser = new URL(superuserUrl());
  superuser.pathname = new URL(isolated.url("migrator")).pathname;
  consumer = new pg.Client({ connectionString: superuser.href });
  await consumer.connect();
  await consumer.query("set role sync_grant_consumer");
  await owner.query(`insert into "user"(id,name,email,provider,email_verified_at_sign_in) values
    ('admin','Admin','admin@example.com','dev',true),('editor','Editor','editor@example.com','dev',true),
    ('member','Member','member@example.com','dev',true)`);
  await owner.query(`insert into session(id,user_id,token,expires_at,updated_at)
    select id||'-session',id,'synthetic-'||id,now()+interval '1 day',now() from "user"`);
  await owner.query(`insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at) values
    ('admin@example.com','dev','{admin,finance}','test','admin',now()),
    ('editor@example.com','dev','{finance}','test','editor',now()),('member@example.com','dev','{finance}','test','member',now())`);
  await api.query(
    "select alert_editors_apply('admin','admin-session','web',null,$1,$2)",
    [
      randomUUID(),
      JSON.stringify({ role: "finance", revision: "0", people: ["editor"] }),
    ],
  );
  await owner.query(
    "insert into catalog_sync(id,git_sha,status,finished_at) values($1,'test','passed',now())",
    [generation],
  );
  await owner.query(`insert into catalog_node(id,kind,layer,name,dataset,datasets,attrs) values
    ('dataset:sales','dataset','semantic','sales','sales','{sales}',jsonb_build_object('row_scoped',false,'semantic_source_digest',repeat('a',64))),
    ('metric:sales.margin','metric','semantic','margin','sales','{sales}','{}'),
    ('metric:sales.cost','metric','semantic','cost','sales','{sales}','{}')`);
  await owner.query(
    "insert into notification_setting(user_id,channels,timezone,digest,digest_hour) values('member',array['inbox','email','slack'],'UTC','off',8)",
  );
});
beforeEach(async () => {
  // Each test starts with nothing left to claim.
  await owner.query(
    "update alert_message_event set status='cancelled' where status='pending'",
  );
  await owner.query(
    "update alert_message_event set status='failed',reason='sender_failed',review_pending=false,payload=null where status='sending'",
  );
  await owner.query(
    "update notification_setting set channels=array['inbox','email','slack'],quiet_start=null,quiet_end=null,digest='off',rule_channels='{}' where user_id='member'",
  );
  await owner.query(
    `update "user" set banned=false,ban_reason=null where id='member'`,
  );
});
afterAll(async () => {
  await consumer.end();
  await Promise.all([api.end(), owner.end()]);
  await isolated.close();
});

it("lets no role write either table and each function run only for its role", async () => {
  const tables = await owner.query(
    `select name,role,privilege from unnest($1::text[]) name cross join unnest($2::text[]) role
      cross join unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) privilege
      where has_table_privilege(role,'public.'||name,privilege) order by name,role,privilege`,
    [TABLES, ROLES],
  );
  expect(tables.rows).toEqual(
    TABLES.flatMap((name) => [
      { name, role: "api_rw", privilege: "SELECT" },
      { name, role: "backup_reader", privilege: "SELECT" },
    ]),
  );
  for (const [signature, allowed] of FUNCTIONS) {
    const granted = await owner.query<{ role: string }>(
      `select role from unnest($1::text[]) role
        where has_function_privilege(role,('public.'||$2)::regprocedure,'EXECUTE') order by role`,
      [ROLES, signature],
    );
    expect(granted.rows.map((row) => row.role)).toEqual([allowed]);
    const definer = await owner.query(
      `select prosecdef as secdef,proconfig as config,
        has_function_privilege('public',oid,'EXECUTE') as public
        from pg_proc where oid=('public.'||$1)::regprocedure`,
      [signature],
    );
    expect(definer.rows).toEqual([
      {
        secdef: true,
        config: ["search_path=pg_catalog, pg_temp"],
        public: false,
      },
    ]);
  }
  await expect(
    api.query(
      "insert into alert_message(recipient_user_id,channel,rule,period) values('member','email','x',current_date)",
    ),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    api.query("update alert_message_event set status='done'"),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    api.query("select public.alert_message_take()"),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    consumer.query("select public.alert_message_approve($1,null,null)", [
      randomUUID(),
    ]),
  ).rejects.toMatchObject({ code: "42501" });
});

const EVENT = `insert into alert_message_event(message_id,sequence,recipient_user_id,channel,rule,kind,status,reason,due_at,attempted_at,handle,outcome,state,payload,email_day)
  select id,$1,recipient_user_id,coalesce($2,channel),rule,$3,$4,$5,now(),$6,$7,$8,$9,$10,$11 from fixture`;
type EventRow = {
  sequence?: number;
  channel?: string;
  kind?: string;
  status?: string;
  reason?: string;
  attempted?: boolean;
  handle?: boolean;
  outcome?: string;
  state?: unknown;
  payload?: unknown;
  day?: boolean;
};
const eventValues = (row: EventRow) => [
  row.sequence ?? 1,
  row.channel ?? null,
  row.kind ?? "fired",
  row.status ?? "pending",
  row.reason ?? null,
  row.attempted ? new Date() : null,
  row.handle ? randomUUID() : null,
  row.outcome ?? null,
  JSON.stringify(row.state ?? {}),
  row.payload === undefined ? null : JSON.stringify(row.payload),
  row.day ? "2026-11-02" : null,
];
const SENDING = { status: "sending", attempted: true, handle: true };
const MESSAGE = `insert into alert_message(recipient_user_id,channel,rule,period,sequence,slack_channel,slack_ts,email_id,state,slack_user)
  values('member',$1,$2,current_date,$3,$4,$5,$6,$7,$8)`;
type MessageRow = {
  channel?: string;
  rule?: string;
  sequence?: number;
  slack?: [string | null, string | null, (string | null)?];
  email?: string;
  state?: unknown;
};
const messageValues = (row: MessageRow) => [
  row.channel ?? "slack",
  row.rule ?? "fixture",
  row.sequence ?? 0,
  row.slack?.[0] ?? null,
  row.slack?.[1] ?? null,
  row.email ?? null,
  row.state === undefined ? null : JSON.stringify(row.state),
  // The account of a whole reference, unless the case names another or none.
  row.slack?.[2] === undefined && row.slack?.[1] ? "U0MEMBER1" : row.slack?.[2],
];

it.each<[string, MessageRow]>([
  ["alert_message_channel", { channel: "sms" }],
  ["alert_message_rule", { rule: "" }],
  ["alert_message_rule", { rule: "r".repeat(201) }],
  ["alert_message_sequence", { sequence: -1 }],
  ["alert_message_slack_reference", { slack: ["D0123ABCD", null] }],
  [
    "alert_message_slack_reference",
    { channel: "email", slack: ["D0123ABCD", "1766051234.000100"] },
  ],
  [
    "alert_message_slack_reference",
    { slack: ["<!channel>", "1766051234.000100"] },
  ],
  ["alert_message_slack_reference", { slack: ["D0123ABCD", "1766051234"] }],
  [
    "alert_message_slack_reference",
    { slack: ["D0123ABCD", "1766051234.000100", null] },
  ],
  [
    "alert_message_slack_reference",
    { slack: ["D0123ABCD", "1766051234.000100", "D0123ABCD"] },
  ],
  ["alert_message_slack_reference", { slack: [null, null, "U0MEMBER1"] }],
  ["alert_message_email_reference", { email: "abc" }],
  ["alert_message_email_reference", { channel: "email", email: "a b" }],
  ["alert_message_state", { state: [] }],
  ["alert_message_state", { state: { text: "x".repeat(262144) } }],
])("refuses a message %s does not allow", async (constraint, row) => {
  await expect(owner.query(MESSAGE, messageValues(row))).rejects.toMatchObject({
    constraint,
  });
});

it.each<[string, EventRow]>([
  ["alert_message_event_sequence", { sequence: 0 }],
  ["alert_message_event_kind", { kind: "shout" }],
  ["alert_message_event_lifecycle", { status: "lost" }],
  [
    "alert_message_event_reason",
    { status: "failed", reason: "because", attempted: true },
  ],
  ["alert_message_event_lifecycle", { status: "sending", attempted: true }],
  ["alert_message_event_lifecycle", { status: "pending", handle: true }],
  ["alert_message_event_lifecycle", { status: "done", reason: "ok" }],
  ["alert_message_event_lifecycle", { status: "failed", reason: "ok" }],
  ["alert_message_event_lifecycle", { status: "cancelled", reason: "network" }],
  ["alert_message_event_outcome", { outcome: "maybe" }],
  ["alert_message_event_state", { state: [] }],
  [
    "alert_message_event_payload",
    { ...SENDING, payload: { message: [], reply: null } },
  ],
  // The rendered text goes when the event ends.
  ...(["done", "failed", "cancelled"] as const).map(
    (status): [string, EventRow] => [
      "alert_message_event_payload",
      {
        status,
        ...(status !== "cancelled" && {
          reason: status === "done" ? "ok" : "network",
        }),
        attempted: true,
        handle: true,
        outcome: "send",
        payload: { message: [], reply: null },
      },
    ],
  ),
  [
    "alert_message_event_payload",
    { ...SENDING, outcome: "withheld", payload: { message: [], reply: null } },
  ],
  [
    "alert_message_event_payload",
    {
      ...SENDING,
      outcome: "send",
      payload: { message: [], reply: null, url: "x" },
    },
  ],
  [
    "alert_message_event_payload",
    { ...SENDING, outcome: "send", payload: { message: "text", reply: null } },
  ],
  [
    "alert_message_event_payload",
    {
      ...SENDING,
      outcome: "send",
      payload: { subject: "s", text: "t", html: "h" },
    },
  ],
  [
    "alert_message_event_payload",
    {
      ...SENDING,
      outcome: "send",
      payload: { message: ["x".repeat(24000)], reply: null },
    },
  ],
  [
    "alert_message_event_payload",
    {
      ...SENDING,
      channel: "email",
      outcome: "send",
      payload: { subject: "s", text: "t", html: 1 },
    },
  ],
  ["alert_message_event_email_day", { channel: "email", kind: "changed" }],
  ["alert_message_event_email_day", { kind: "changed", day: true }],
  ["alert_message_event_message_fk", { channel: "email" }],
])("refuses an event %s does not allow", async (constraint, row) => {
  const client = await owner.connect();
  try {
    await client.query("begin");
    await client.query(
      `create temporary table fixture on commit drop as with made as (
        insert into alert_message(recipient_user_id,channel,rule,period)
          values('member','slack','fixture_'||gen_random_uuid(),current_date)
        returning id,recipient_user_id,channel,rule) select * from made`,
    );
    await expect(client.query(EVENT, eventValues(row))).rejects.toMatchObject({
      constraint,
    });
  } finally {
    await client.query("rollback");
    client.release();
  }
});

it("refuses a second changed email for the same person, rule and day", async () => {
  const client = await owner.connect();
  try {
    await client.query("begin");
    const made = await client.query<{ id: string }>(
      `insert into alert_message(recipient_user_id,channel,rule,period) values
        ('member','email','daily_once','2026-10-01'),('member','email','daily_once','2026-11-01') returning id`,
    );
    const insert = `insert into alert_message_event(message_id,sequence,recipient_user_id,channel,rule,kind,due_at,state,email_day)
      values($1,1,'member','email','daily_once','changed',now(),'{}',current_date)`;
    await client.query(insert, [made.rows[0]?.id]);
    await expect(
      client.query(insert, [made.rows[1]?.id]),
    ).rejects.toMatchObject({
      constraint: "alert_message_event_email_day_once",
    });
  } finally {
    await client.query("rollback");
    client.release();
  }
});

it("queues one first message per channel, then a change only for a new value", async () => {
  const target = await rule();
  expect(
    await queue(target, [{ region: "North" }, { region: "South" }]),
  ).toEqual({
    digest: false,
    events: [
      { channel: "email", kind: "fired", sequence: 1 },
      { channel: "slack", kind: "fired", sequence: 1 },
    ],
  });
  // A later check before the send updates the pending event's state only.
  const three = [{ region: "North" }, { region: "South" }, { region: "East" }];
  expect(await queue(target, three)).toEqual(NOTHING);
  expect(
    (
      await owner.query(
        "select jsonb_array_length(state->'over') as n from alert_message_event where rule=$1 order by channel",
        [target.name],
      )
    ).rows,
  ).toEqual([{ n: 3 }, { n: 3 }]);
  await sendAll();
  expect(
    (
      await owner.query(
        "select channel,sequence,slack_channel,slack_ts,email_id,jsonb_array_length(state->'over') as n from alert_message where rule=$1 order by channel",
        [target.name],
      )
    ).rows,
  ).toEqual([
    {
      channel: "email",
      sequence: 1,
      slack_channel: null,
      slack_ts: null,
      email_id: "email-1",
      n: 3,
    },
    {
      channel: "slack",
      sequence: 1,
      slack_channel: "D0123ABCD",
      slack_ts: "1766051234.000100",
      email_id: null,
      n: 3,
    },
  ]);
  // The same values again, or fewer: nothing.
  expect(await queue(target, three)).toEqual(NOTHING);
  expect(await queue(target, [{ region: "North" }])).toEqual(NOTHING);
  // A new value: one change on each channel; the email takes today's slot.
  expect(
    await queue(target, [{ region: "North" }, { region: "West" }]),
  ).toEqual({
    digest: false,
    events: [
      { channel: "email", kind: "changed", sequence: 2 },
      { channel: "slack", kind: "changed", sequence: 2 },
    ],
  });
  await sendAll();
  // Another new value the same day: a Slack reply, no second email.
  expect(
    await queue(target, [
      { region: "North" },
      { region: "West" },
      { region: "Middle" },
    ]),
  ).toEqual({
    digest: false,
    events: [{ channel: "slack", kind: "changed", sequence: 3 }],
  });
  const handle = await claimed();
  const reply = { message: null, reply: [HEADER] };
  await approve(handle, "send", reply);
  expect(await release(handle)).toEqual({
    send: true,
    channel: "slack",
    kind: "changed",
    outcome: "send",
    email: "member@example.com",
    link: `/settings/alerts?alert=${target.name}&period=${PERIOD}`,
    metric_link: "/catalog/metrics/sales/margin",
    payload: reply,
    slack_channel: "D0123ABCD",
    slack_ts: "1766051234.000100",
    slack_user: "U0MEMBER1",
  });
  await finish(handle, "ok");
});

/** A claimed and approved first event of a rule without a queue call behind it. */
async function approved(name: string, changes: object = {}) {
  const handle = randomUUID();
  await owner.query(
    `with message as (
      insert into alert_message(recipient_user_id,channel,rule,period)
        values('member','email',$1,'2026-03-09') returning *
    ) insert into alert_message_event(message_id,sequence,recipient_user_id,channel,rule,kind,status,due_at,attempted_at,handle,access_revision,outcome,payload,state)
      select id,1,recipient_user_id,channel,rule,'fired','sending',now(),clock_timestamp(),$2,
        (select revision from access_state where id),'send',$3,$4 from message`,
    [
      name,
      handle,
      JSON.stringify(EMAIL_PAYLOAD),
      JSON.stringify({
        ...state({ id: "", revision: "", check: "", name }, [{}]),
        team_rule_id: null,
        rule_revision: null,
        ...changes,
      }),
    ],
  );
  return handle;
}

it("percent-encodes a rule's name in the alert link whatever it holds", async () => {
  // A project rule names itself: no personal or team rule stands behind it.
  const handle = await approved("Aa0-._~ b&period=c#d%e+Å/€");
  await consumer.query("set datestyle to 'German, DMY'");
  try {
    expect(await release(handle)).toEqual({
      send: true,
      channel: "email",
      kind: "fired",
      outcome: "send",
      email: "member@example.com",
      link: "/settings/alerts?alert=Aa0-._~%20b%26period%3Dc%23d%25e%2B%C3%85%2F%E2%82%AC&period=2026-03-09",
      metric_link: "/catalog/metrics/sales/margin",
      payload: EMAIL_PAYLOAD,
      slack_channel: null,
      slack_ts: null,
      slack_user: null,
    });
  } finally {
    await consumer.query("reset datestyle");
  }
  await finish(handle, "ok");
});

it("counts as told what was released, whatever became of it, and nothing else", async () => {
  const target = await rule();
  const slack = { enabled: ["slack"] };
  const north = { region: "North" };
  const south = { region: "South" };
  const event = (kind: string, sequence: number) => ({
    digest: false,
    events: [{ channel: "slack", kind, sequence }],
  });
  // Nothing new in the inbox: the person heard of it another way.
  expect(await queue(target, [north], { ...slack, inbox: false })).toEqual(
    NOTHING,
  );
  // The api never approved the first message, so the next check sends it.
  expect(await queue(target, [north], slack)).toEqual(event("fired", 1));
  const unsent = await claimed();
  await approve(unsent, null);
  expect(await release(unsent)).toEqual({ send: false });
  expect(await queue(target, [north], slack)).toEqual(event("fired", 2));
  await sendAll();
  // A reply that may have arrived is not repeated. A new value still is sent.
  expect(await queue(target, [north, south], slack)).toEqual(
    event("changed", 3),
  );
  const uncertain = await claimed();
  await approve(uncertain, "send", { message: null, reply: [HEADER] });
  expect(await release(uncertain)).toMatchObject({ send: true });
  await finish(uncertain, "timeout");
  expect(await queue(target, [north, south], slack)).toEqual(NOTHING);
  const east = { region: "East" };
  expect(await queue(target, [north, east], slack)).toEqual(
    event("changed", 4),
  );
  await sendAll();
  // South comes back: it was told of already.
  expect(await queue(target, [north, east, south], slack)).toEqual(NOTHING);
  // More values than the state lists: another rank alone is no new value.
  const west = { region: "West" };
  const many = { ...slack, extra: { over_count: 600 } };
  expect(await queue(target, [west], { ...many, inbox: false })).toEqual(
    NOTHING,
  );
  expect(await queue(target, [west], many)).toEqual(event("changed", 5));
  await sendAll();
  const beyond = { region: "Far south" };
  expect(await queue(target, [beyond], { ...slack, inbox: false })).toEqual(
    NOTHING,
  );
});

it("undoes the inbox rows of a check that a newer catalog overtook", async () => {
  const target = await rule();
  const overtaken = { extra: { catalog_sync_id: randomUUID() } };
  await expect(
    queue(target, [{ region: "North" }], overtaken),
  ).rejects.toMatchObject({ code: "40001" });
  // Only the inbox reaches this person, so there is no message to retry.
  expect(
    await queue(target, [{ region: "South" }], {
      ...overtaken,
      enabled: ["inbox"],
    }),
  ).toEqual(NOTHING);
});

it("sends no value again that a digest carries, once the digest is off", async () => {
  const target = await rule();
  const slack = { enabled: ["slack"] };
  const two = [{ region: "North" }, { region: "South" }];
  await queue(target, two.slice(0, 1), slack);
  await sendAll();
  const digest = (value: string) =>
    owner.query(
      "update notification_setting set digest=$1 where user_id='member'",
      [value],
    );
  await digest("daily");
  expect(await queue(target, two, slack)).toEqual({ digest: true, events: [] });
  await digest("off");
  expect(await queue(target, two, slack)).toEqual(NOTHING);
  expect(await queue(target, [...two, { region: "East" }], slack)).toEqual({
    digest: false,
    events: [{ channel: "slack", kind: "changed", sequence: 2 }],
  });
});

it("stops queueing a first message once a digest told all that is left of it", async () => {
  const target = await rule();
  const slack = { enabled: ["slack"] };
  const north = { region: "North" };
  const digest = (value: string) =>
    owner.query(
      "update notification_setting set digest=$1 where user_id='member'",
      [value],
    );
  await digest("daily");
  await queue(target, [north], slack);
  await digest("off");
  expect(await queue(target, [north, { region: "South" }], slack)).toEqual({
    digest: false,
    events: [{ channel: "slack", kind: "fired", sequence: 1 }],
  });
  const handle = await claimed();
  await approve(handle, null);
  expect(await release(handle)).toEqual({ send: false });
  expect(await queue(target, [north], slack)).toEqual(NOTHING);
});

it("gives a day's one extra email to the day it is due, and back when it never left", async () => {
  const target = await rule();
  const email = { enabled: ["email"] };
  const changed = (sequence: number) => ({
    digest: false,
    events: [{ channel: "email", kind: "changed", sequence }],
  });
  await queue(target, [{ region: "North" }], email);
  await sendAll();
  // Quiet from an hour ago until tomorrow, two hours before this time.
  const quiet = () =>
    owner.query(
      `update notification_setting set quiet_start=to_char(clock_timestamp() at time zone 'UTC' - interval '1 hour','HH24:MI'),
        quiet_end=to_char(clock_timestamp() at time zone 'UTC' - interval '2 hours','HH24:MI') where user_id='member'`,
    );
  await quiet();
  const two = [{ region: "North" }, { region: "South" }];
  expect(await queue(target, two, email)).toEqual(changed(2));
  expect(
    (
      await owner.query(
        `select due_at>now() as later,email_day=(due_at at time zone 'UTC')::date as fits
          from alert_message_event where rule=$1 and sequence=2`,
        [target.name],
      )
    ).rows,
  ).toEqual([{ later: true, fits: true }]);
  expect(await take()).toBeNull();
  // Quiet hours turned off: what they held is due now.
  await owner.query(
    "update notification_setting set quiet_start=null,quiet_end=null where user_id='member'",
  );
  const unsent = await claimed();
  await approve(unsent, null);
  expect(await release(unsent)).toEqual({ send: false });
  await quiet();
  expect(await queue(target, two, email)).toEqual(changed(3));
  await owner.query(
    "update notification_setting set quiet_start=null,quiet_end=null where user_id='member'",
  );
  // It counted for tomorrow and left today, so today has had its one.
  await sendAll();
  expect(await queue(target, [...two, { region: "East" }], email)).toEqual(
    NOTHING,
  );
});

it("waits for the message before it locks an event, as a check does", async () => {
  const target = await rule();
  await queue(target, [{ region: "North" }], { enabled: ["email"] });
  const handle = await claimed();
  await approve(handle, "send", EMAIL_PAYLOAD);
  await release(handle);
  const holder = await owner.connect();
  try {
    await holder.query("begin");
    await holder.query("select from alert_message where rule=$1 for update", [
      target.name,
    ]);
    const finished = finish(handle, "ok");
    await expect
      .poll(
        async () =>
          (
            await holder.query(
              "select distinct pid from pg_locks where not granted and pg_backend_pid()=any(pg_blocking_pids(pid))",
            )
          ).rowCount,
        { timeout: 10_000 },
      )
      .toBe(1);
    // The waiting finish holds no lock a check could be waiting for in turn.
    await holder.query(
      "select from alert_message_event where handle=$1 for update nowait",
      [handle],
    );
    await holder.query("commit");
    await finished;
  } finally {
    await holder.query("rollback");
    holder.release();
  }
  expect(await event(handle)).toMatchObject({ status: "done" });
});

it("never queues a first message again for the same values after a failed send", async () => {
  const target = await rule();
  const email = { enabled: ["email"] };
  await queue(target, [{ region: "North" }], email);
  const handle = await claimed();
  await approve(handle, "send", EMAIL_PAYLOAD);
  await release(handle);
  await finish(handle, "network");
  expect(await queue(target, [{ region: "North" }], email)).toEqual(NOTHING);
  expect(
    await queue(target, [{ region: "North" }, { region: "South" }], email),
  ).toEqual({
    digest: false,
    events: [{ channel: "email", kind: "fired", sequence: 2 }],
  });
});

it("queues nothing for a muted, banned, revised, stale or digest recipient", async () => {
  const target = await rule();
  const mute = (on: boolean) =>
    api.query(
      "select team_alert_mute_apply('member','member-session','browser',null,$1,$2,$3)",
      [randomUUID(), target.id, on],
    );
  await mute(true);
  expect(await queue(target, [{ region: "North" }])).toEqual(NOTHING);
  await mute(false);
  expect(
    await queue(target, [{ region: "North" }], {
      extra: { rule_revision: randomUUID() },
    }),
  ).toEqual(NOTHING);
  expect(
    await queue(target, [{ region: "North" }], {
      extra: { catalog_sync_id: randomUUID() },
    }),
  ).toEqual(NOTHING);
  await owner.query(
    `update "user" set banned=true,ban_reason='Test' where id='member'`,
  );
  expect(await queue(target, [{ region: "North" }])).toEqual(NOTHING);
  await owner.query(
    `update "user" set banned=false,ban_reason=null where id='member'`,
  );
  await owner.query(
    "update notification_setting set digest='daily' where user_id='member'",
  );
  expect(await queue(target, [{ region: "North" }])).toEqual({
    digest: true,
    events: [],
  });
  expect(
    (
      await owner.query(
        "select count(*)::int as n from alert_message_event where rule=$1",
        [target.name],
      )
    ).rows,
  ).toEqual([{ n: 0 }]);
});

it("refuses a check that is not pending, and a state of another shape", async () => {
  const target = await rule();
  const call =
    "select alert_message_queue($1,'member',$2,$3,'{}',$4,'{email}')";
  await expect(
    api.query(call, [randomUUID(), target.name, PERIOD, state(target, [])]),
  ).rejects.toMatchObject({ code: "42501" });
  for (const bad of [
    { ...state(target, []), extra: 1 },
    { ...state(target, []), metric: "no-dot" },
    { ...state(target, [{ a: "b" }]), over_count: 0 },
    { ...state(target, []), unmasked_tags: ["b", "a"] },
    { ...state(target, [{ a: "b" }]), withheld: true },
    { ...state(target, []), rule_revision: null },
  ])
    await expect(
      api.query(call, [target.check, target.name, PERIOD, bad]),
    ).rejects.toMatchObject({ code: "22023" });
  await expect(
    api.query(call, [target.check, "someone_else", PERIOD, state(target, [])]),
  ).rejects.toMatchObject({ code: "22023" });
});

it("ends at take what can no longer be sent and keeps quiet hours", async () => {
  const target = await rule();
  await queue(target, [{ region: "North" }]);
  await owner.query(
    `update notification_setting set rule_channels=jsonb_build_object($1::text,'["inbox","email"]'::jsonb),
      quiet_start=to_char(clock_timestamp() at time zone 'UTC' - interval '1 hour','HH24:MI'),
      quiet_end=to_char(clock_timestamp() at time zone 'UTC' + interval '1 hour','HH24:MI') where user_id='member'`,
    [target.name],
  );
  expect(await take()).toBeNull();
  expect(
    (
      await owner.query(
        "select channel,status,reason,due_at>now() as later from alert_message_event where rule=$1 order by channel",
        [target.name],
      )
    ).rows,
  ).toEqual([
    { channel: "email", status: "pending", reason: null, later: true },
    {
      channel: "slack",
      status: "failed",
      reason: "channel_disabled",
      later: false,
    },
  ]);
  await api.query(
    "select team_alert_apply('editor','editor-session','browser',null,$1,$2)",
    [
      randomUUID(),
      JSON.stringify({
        role: "finance",
        kind: "pause",
        id: target.id,
        revision: target.revision,
      }),
    ],
  );
  await owner.query(
    "update notification_setting set quiet_start=null,quiet_end=null where user_id='member'",
  );
  await owner.query(
    "update alert_message_event set due_at=now() where rule=$1 and status='pending'",
    [target.name],
  );
  expect(await take()).toBeNull();
  expect(
    (
      await owner.query(
        "select status,reason from alert_message_event where rule=$1 and channel='email'",
        [target.name],
      )
    ).rows,
  ).toEqual([{ status: "failed", reason: "recipient_unavailable" }]);
});

it("ends at take an event of a person who left the team or was banned", async () => {
  const target = await rule();
  await queue(target, [{ region: "North" }], { enabled: ["email"] });
  await owner.query(
    `update "user" set banned=true,ban_reason='Test' where id='member'`,
  );
  expect(await take()).toBeNull();
  await owner.query(
    `update "user" set banned=false,ban_reason=null where id='member'`,
  );
  await queue(target, [{ region: "North" }], {
    enabled: ["email"],
    period: "2026-12-01",
  });
  await owner.query(
    "update access_assignment set roles='{viewer}',revision=revision+1 where accepted_user_id='member'",
  );
  try {
    expect(await take()).toBeNull();
  } finally {
    await owner.query(
      "update access_assignment set roles='{finance}',revision=revision+1 where accepted_user_id='member'",
    );
  }
  expect(
    (
      await owner.query(
        "select status,reason from alert_message_event where rule=$1 order by created_at",
        [target.name],
      )
    ).rows,
  ).toEqual([
    { status: "failed", reason: "recipient_unavailable" },
    { status: "failed", reason: "recipient_unavailable" },
  ]);
});

it("releases once, only after approval, and never past the window or a changed access revision", async () => {
  const target = await rule();
  const email = { enabled: ["email"] };
  await queue(target, [{ region: "North" }], email);
  const handle = await claimed();
  expect(await release(handle)).toBeNull();
  await expect(approve(handle, "send")).rejects.toMatchObject({
    code: "22023",
  });
  await expect(approve(handle, "refuse", EMAIL_PAYLOAD)).rejects.toMatchObject({
    code: "22023",
  });
  await expect(approve(handle, "maybe")).rejects.toMatchObject({
    code: "22023",
  });
  await approve(handle, "send", EMAIL_PAYLOAD);
  expect(await release(handle)).toMatchObject({
    send: true,
    outcome: "send",
    payload: EMAIL_PAYLOAD,
    slack_channel: null,
    slack_ts: null,
  });
  expect(await release(handle)).toEqual({ send: false });
  await expect(finish(handle, "recipient_unavailable")).rejects.toMatchObject({
    code: "22023",
  });
  // An email id that does not fit is dropped; the send still counts.
  await finish(handle, "ok", { email_id: "<script>" });
  expect(
    (
      await owner.query(
        "select email_id,sequence from alert_message where rule=$1",
        [target.name],
      )
    ).rows,
  ).toEqual([{ email_id: null, sequence: 1 }]);

  await queue(target, [{ region: "North" }], {
    ...email,
    period: "2026-12-01",
  });
  const changed = await claimed();
  await approve(changed, "send", EMAIL_PAYLOAD);
  await owner.query(
    "update alert_message_event set access_revision=access_revision-1 where handle=$1",
    [changed],
  );
  expect(await release(changed)).toEqual({ send: false });
  expect(await event(changed)).toMatchObject({
    status: "failed",
    reason: "no_longer_allowed",
  });

  await queue(target, [{ region: "North" }], {
    ...email,
    period: "2027-01-01",
  });
  const late = await claimed();
  await owner.query(
    "update alert_message_event set attempted_at=attempted_at-interval '11 seconds' where handle=$1",
    [late],
  );
  await approve(late, "send", EMAIL_PAYLOAD);
  expect(await event(late)).toMatchObject({
    status: "sending",
    outcome: null,
  });
  expect(await release(late)).toEqual({ send: false });
  expect(await event(late)).toMatchObject({
    status: "failed",
    reason: "sender_failed",
  });

  // A muted team alert ends the event at release, after approval.
  await queue(target, [{ region: "North" }], {
    ...email,
    period: "2027-02-01",
  });
  const muted = await claimed();
  await approve(muted, "send", EMAIL_PAYLOAD);
  await api.query(
    "select team_alert_mute_apply('member','member-session','browser',null,$1,$2,true)",
    [randomUUID(), target.id],
  );
  expect(await release(muted)).toEqual({ send: false });
  // Muting may also move the access revision; either way nothing is sent.
  expect(await event(muted)).toMatchObject({
    status: "failed",
    reason: expect.stringMatching(
      /^(recipient_unavailable|no_longer_allowed)$/,
    ) as string,
  });
});

it("says after a newer catalog only that a project alert fired, and nothing of a personal or team one", async () => {
  const target = await rule();
  const personal = (
    await owner.query<{ id: string; revision: string }>(
      `insert into personal_alert_rule(user_id,label,metric,condition,grain,severity)
        values('member','Mine','sales.margin','{"below":38}','month','warning') returning id,revision`,
    )
  ).rows[0];
  if (!personal) throw new Error("Missing personal rule");
  const owned = [
    [target.name, { team_rule_id: target.id, rule_revision: target.revision }],
    [
      `personal_${personal.id.replaceAll("-", "")}`,
      { personal_rule_id: personal.id, rule_revision: personal.revision },
    ],
  ] as const;
  const newer = randomUUID();
  const stale: [string, () => Promise<unknown>, () => Promise<unknown>][] = [
    [
      "generation",
      () =>
        owner.query(
          "insert into catalog_sync(id,git_sha,status,started_at,finished_at) values($1,'newer','passed',now()+interval '1 minute',now()+interval '1 minute')",
          [newer],
        ),
      () => owner.query("delete from catalog_sync where id=$1", [newer]),
    ],
    [
      "source",
      () =>
        owner.query(
          "update catalog_node set attrs=attrs||jsonb_build_object('semantic_source_digest',repeat('b',64)) where id='dataset:sales'",
        ),
      () =>
        owner.query(
          "update catalog_node set attrs=attrs||jsonb_build_object('semantic_source_digest',repeat('a',64)) where id='dataset:sales'",
        ),
    ],
  ];
  for (const [name, change, undo] of stale) {
    const project = await approved(`project_${name}`);
    const others = [];
    for (const [each, changes] of owned)
      others.push(await approved(each, changes));
    await change();
    try {
      // The metric's page only: the rule's name may say what it watches.
      expect(await release(project)).toMatchObject({
        send: true,
        outcome: "withheld",
        link: null,
        metric_link: "/catalog/metrics/sales/margin",
        payload: null,
      });
      for (const handle of others) {
        expect(await release(handle)).toEqual({ send: false });
        expect(await event(handle)).toMatchObject({
          status: "failed",
          reason: "recipient_unavailable",
        });
      }
    } finally {
      await undo();
    }
    await finish(project, "ok");
    await owner.query("delete from alert_message where rule=any($1::text[])", [
      owned.map(([each]) => each),
    ]);
  }
});

it("drops a Slack answer that does not fit and sends the next new value as a first message", async () => {
  const target = await rule();
  const slack = { enabled: ["slack"] };
  await queue(target, [{ region: "North" }], slack);
  const handle = await claimed();
  await approve(handle, "send", SLACK_PAYLOAD);
  await release(handle);
  await finish(handle, "ok", { channel: "<!channel>", ts: "1" });
  expect(
    (
      await owner.query(
        "select slack_channel,slack_ts,sequence from alert_message where rule=$1",
        [target.name],
      )
    ).rows,
  ).toEqual([{ slack_channel: null, slack_ts: null, sequence: 1 }]);
  expect(await queue(target, [{ region: "North" }], slack)).toEqual(NOTHING);
  expect(
    await queue(target, [{ region: "North" }, { region: "South" }], slack),
  ).toEqual({
    digest: false,
    events: [{ channel: "slack", kind: "fired", sequence: 2 }],
  });
});

it("refuses a change and closes the message for the rest of the period", async () => {
  const target = await rule();
  const email = { enabled: ["email"] };
  await queue(target, [{ region: "North" }], email);
  await sendAll();
  await queue(target, [{ region: "North" }, { region: "South" }], email);
  const handle = await claimed();
  await expect(approve(handle, "withheld")).rejects.toMatchObject({
    code: "22023",
  });
  await approve(handle, "refuse");
  expect(await release(handle)).toEqual({ send: false });
  expect(await event(handle)).toMatchObject({
    status: "failed",
    reason: "no_longer_allowed",
  });
  expect(
    (
      await owner.query(
        "select withdrawn_at is not null as withdrawn from alert_message where rule=$1",
        [target.name],
      )
    ).rows,
  ).toEqual([{ withdrawn: true }]);
  expect(
    await queue(
      target,
      [{ region: "North" }, { region: "South" }, { region: "East" }],
      email,
    ),
  ).toEqual(NOTHING);
});

const north = { region: "North" };
const south = { region: "South" };
const east = { region: "East" };
const west = { region: "West" };
const SLACK = { enabled: ["slack"] };
const slackEvent = (kind: string, sequence: number): Queued => ({
  digest: false,
  events: [{ channel: "slack", kind, sequence }],
});
/** Claims, approves, releases and finishes the one due event. */
async function sendOne(
  payload: object,
  reference: object = {},
  result = "ok",
  outcome = "send",
) {
  const handle = await claimed();
  await approve(handle, outcome, outcome === "send" ? payload : undefined);
  const released = await release(handle);
  expect(released).toMatchObject({ send: true });
  await finish(handle, result, reference);
  return { handle, released };
}
const REPLY_PAYLOAD = { message: null, reply: [HEADER] };

it("starts a new first message for another severity or metric, and replies only under its own", async () => {
  const warning = await rule();
  await queue(warning, [north], SLACK);
  await sendOne(SLACK_PAYLOAD, {
    channel: "D0123ABCD",
    ts: "1766051234.000100",
    user: "U0MEMBER1",
  });
  const critical = await edited(warning, { severity: "critical" });
  const severe = { ...SLACK, extra: { severity: "critical" } };
  // The inbox gets no row for a value it already lists, so nothing leaves either.
  expect(await queue(critical, [north], severe)).toEqual(NOTHING);
  expect(await queue(critical, [north, south], severe)).toEqual(
    slackEvent("fired", 2),
  );
  const first = await sendOne(SLACK_PAYLOAD, {
    channel: "D0123ABCD",
    ts: "1766059999.000200",
    user: "U0MEMBER1",
  });
  expect(first.released).toMatchObject({ kind: "fired", slack_thread: null });
  expect(await queue(critical, [north, south, east], severe)).toEqual(
    slackEvent("changed", 3),
  );
  expect((await sendOne(REPLY_PAYLOAD)).released).toMatchObject({
    kind: "changed",
    slack_thread: { ts: "1766059999.000200" },
  });
  // Another metric, whose first message comes back without a usable reference:
  // the next new value must not go under the thread of the metric before it.
  // Only a project alert's metric can change; here the rule stands in for one.
  const moved = (
    await owner.query<{ id: string; revision: string }>(
      "update team_alert_rule set metric='sales.cost' where id=$1 returning id,revision",
      [critical.id],
    )
  ).rows[0];
  if (!moved) throw new Error("Missing rule");
  const cost = await withCheck(moved);
  const costly = {
    ...SLACK,
    extra: { severity: "critical", metric: "sales.cost" },
  };
  expect(await queue(cost, [west], costly)).toEqual(slackEvent("fired", 4));
  await sendOne(SLACK_PAYLOAD);
  expect(await queue(cost, [west, { region: "Middle" }], costly)).toEqual(
    slackEvent("fired", 5),
  );
});

it("turns a waiting change into a first message when the severity changed", async () => {
  const warning = await rule();
  await queue(warning, [north]);
  await sendAll();
  await queue(warning, [north, south]);
  const critical = await edited(warning, { severity: "critical" });
  expect(
    await queue(critical, [north, south, east], {
      extra: { severity: "critical" },
    }),
  ).toEqual(NOTHING);
  expect(
    (
      await owner.query(
        "select channel,kind,email_day,state->>'severity' as severity from alert_message_event where rule=$1 and status='pending' order by channel",
        [critical.name],
      )
    ).rows,
  ).toEqual(
    ["email", "slack"].map((channel) => ({
      channel,
      kind: "fired",
      email_day: null,
      severity: "critical",
    })),
  );
});

it("sends a new severity's values on the next check when its first message met one being sent", async () => {
  const warning = await rule();
  await queue(warning, [north], SLACK);
  const handle = await claimed();
  await approve(handle, "send", SLACK_PAYLOAD);
  await release(handle);
  const critical = await edited(warning, { severity: "critical" });
  const severe = { ...SLACK, extra: { severity: "critical" } };
  expect(await queue(critical, [north, south], severe)).toEqual(NOTHING);
  await finish(handle, "ok", {
    channel: "D0123ABCD",
    ts: "1766051234.000100",
    user: "U0MEMBER1",
  });
  expect(await queue(critical, [north, south], severe)).toEqual(
    slackEvent("fired", 2),
  );
});

it.each([
  ["a later value", false],
  ["a value already waiting", true],
])(
  "lets a conversation go when the address finds another Slack account, so %s starts a new message",
  async (_, waiting) => {
    const target = await rule();
    const thread = async () =>
      (
        await owner.query<Record<string, string | null>>(
          "select slack_channel,slack_ts,slack_user from alert_message where rule=$1",
          [target.name],
        )
      ).rows[0];
    await queue(target, [north], SLACK);
    await sendAll();
    expect(await thread()).toEqual({
      slack_channel: "D0123ABCD",
      slack_ts: "1766051234.000100",
      slack_user: "U0MEMBER1",
    });
    await queue(target, [north, south], SLACK);
    const handle = await claimed();
    await approve(handle, "send", REPLY_PAYLOAD);
    expect(await release(handle)).toMatchObject({
      slack_thread: {
        channel: "D0123ABCD",
        ts: "1766051234.000100",
        user: "U0MEMBER1",
      },
    });
    if (waiting)
      expect(await queue(target, [north, south, east], SLACK)).toEqual(
        slackEvent("changed", 3),
      );
    await finish(handle, "slack_user_changed");
    expect(await event(handle)).toMatchObject({
      status: "failed",
      reason: "slack_user_changed",
      payload: false,
    });
    expect(await thread()).toEqual({
      slack_channel: null,
      slack_ts: null,
      slack_user: null,
    });
    expect(await queue(target, [north, south, east], SLACK)).toEqual(
      waiting ? NOTHING : slackEvent("fired", 3),
    );
    const { released } = await sendOne(SLACK_PAYLOAD, {
      channel: "D0999WXYZ",
      ts: "1766059999.000200",
      user: "U0MEMBER2",
    });
    expect(released).toMatchObject({ kind: "fired", slack_thread: null });
    expect(await thread()).toEqual({
      slack_channel: "D0999WXYZ",
      slack_ts: "1766059999.000200",
      slack_user: "U0MEMBER2",
    });
  },
);

it("takes a changed Slack account only for a reply", async () => {
  const target = await rule();
  await queue(target, [north], SLACK);
  const handle = await claimed();
  await approve(handle, "send", SLACK_PAYLOAD);
  await release(handle);
  await expect(finish(handle, "slack_user_changed")).rejects.toMatchObject({
    code: "22023",
  });
  // An account that does not fit is dropped with the conversation it names.
  await finish(handle, "ok", { channel: "D0123ABCD", ts: "1766051234.000100" });
  expect(
    (
      await owner.query("select slack_ts from alert_message where rule=$1", [
        target.name,
      ])
    ).rows,
  ).toEqual([{ slack_ts: null }]);
});

it("releases no change into a thread of another severity", async () => {
  const target = await rule();
  await queue(target, [north], SLACK);
  await sendAll();
  await queue(target, [north, south], SLACK);
  const handle = await claimed();
  await approve(handle, "send", REPLY_PAYLOAD);
  await owner.query(
    `update alert_message set state=state||'{"severity":"critical"}' where rule=$1`,
    [target.name],
  );
  expect(await release(handle)).toEqual({ send: false });
  expect(await event(handle)).toMatchObject({
    status: "failed",
    reason: "invalid",
    payload: false,
  });
});

it("still sends the values after a message that went out without them", async () => {
  const target = await rule();
  await queue(target, [north], SLACK);
  await sendOne(
    {},
    { channel: "D0123ABCD", ts: "1766051234.000100", user: "U0MEMBER1" },
    "ok",
    "withheld",
  );
  expect(await queue(target, [north], SLACK)).toEqual(slackEvent("changed", 2));
  await sendOne(REPLY_PAYLOAD);
  expect(await queue(target, [north], SLACK)).toEqual(NOTHING);
  // The same when that first message may not have arrived.
  const other = await rule();
  await queue(other, [north], SLACK);
  await sendOne({}, {}, "timeout", "withheld");
  expect(await queue(other, [north], SLACK)).toEqual(slackEvent("fired", 2));
});

it("refuses a success before release and keeps no rendered text once an event ended", async () => {
  const target = await rule();
  const email = (period: string) => ({ enabled: ["email"], period });
  await queue(target, [north], email("2026-11-01"));
  const early = await claimed();
  await approve(early, "send", EMAIL_PAYLOAD);
  await expect(finish(early, "ok")).rejects.toMatchObject({ code: "22023" });
  expect(await event(early)).toMatchObject({
    status: "sending",
    payload: true,
  });
  await finish(early, "sender_failed");
  expect(await event(early)).toMatchObject({
    status: "failed",
    payload: false,
  });
  await queue(target, [north], email("2026-12-01"));
  for (const result of ["ok", "timeout"]) {
    const { handle } = await sendOne(EMAIL_PAYLOAD, {}, result);
    expect(await event(handle)).toMatchObject({
      status: result === "ok" ? "done" : "failed",
      payload: false,
    });
    await queue(target, [north], email("2027-01-01"));
  }
});

it("ends a send whose worker died after release within a minute, and never repeats it", async () => {
  const target = await rule();
  await queue(target, [north], SLACK);
  const handle = await claimed();
  await approve(handle, "send", SLACK_PAYLOAD);
  expect(await release(handle)).toMatchObject({ send: true });
  const aged = (seconds: number) =>
    owner.query(
      "update alert_message_event set attempted_at=clock_timestamp()-make_interval(secs=>$2) where handle=$1",
      [handle, seconds],
    );
  await aged(50);
  expect(await take()).toBeNull();
  expect(await event(handle)).toMatchObject({ status: "sending" });
  await aged(61);
  expect(await take()).toBeNull();
  expect(await event(handle)).toMatchObject({
    status: "failed",
    reason: "sender_failed",
    payload: false,
  });
  // A late answer of that worker changes nothing, and the values count as told.
  await finish(handle, "ok", {
    channel: "D0123ABCD",
    ts: "1766051234.000100",
    user: "U0MEMBER1",
  });
  expect(await event(handle)).toMatchObject({ status: "failed" });
  expect(await queue(target, [north], SLACK)).toEqual(NOTHING);
});

it("cancels what waited more than 48 hours and still sends what waited less", async () => {
  const target = await rule();
  const periods = ["2026-11-01", "2026-12-01"];
  for (const period of periods)
    await queue(target, [north], { ...SLACK, period });
  for (const [period, hours] of [
    [periods[0], 49],
    [periods[1], 47],
  ] as const)
    await owner.query(
      `update alert_message_event e set created_at=clock_timestamp()-make_interval(hours=>$2::int)
        from alert_message m where m.id=e.message_id and m.rule=$1 and m.period=$3`,
      [target.name, hours, period],
    );
  await claimed();
  expect(await take()).toBeNull();
  expect(
    (
      await owner.query(
        `select e.status,e.reason from alert_message_event e join alert_message m on m.id=e.message_id
          where m.rule=$1 order by m.period`,
        [target.name],
      )
    ).rows,
  ).toEqual([
    { status: "cancelled", reason: null },
    { status: "sending", reason: null },
  ]);
});

it("gives two workers that claim at once different events, each once", async () => {
  const target = await rule();
  const months = Array.from(
    { length: 8 },
    (_, index) => `2027-0${String(index + 1)}-01`,
  );
  for (const period of months)
    await queue(target, [north], { ...SLACK, period });
  const superuser = new URL(superuserUrl());
  superuser.pathname = new URL(isolated.url("migrator")).pathname;
  const workers = [0, 1].map(
    () => new pg.Client({ connectionString: superuser.href }),
  );
  const claim = async (worker: pg.Client) =>
    (
      await worker.query<{ claim: { handle: string } | null }>(
        "select public.alert_message_take() as claim",
      )
    ).rows[0]?.claim?.handle;
  try {
    for (const worker of workers) {
      await worker.connect();
      await worker.query("set role sync_grant_consumer");
    }
    const [one, two] = workers;
    if (!one || !two) throw new Error("Missing worker");
    // While one claim is uncommitted, the other worker gets nothing.
    await one.query("begin");
    const held = await claim(one);
    expect(held).toBeDefined();
    expect(await claim(two)).toBeUndefined();
    await one.query("commit");
    const handles = [held];
    for (let round = 0; round < 100 && handles.length < months.length; round++)
      for (const handle of await Promise.all(workers.map(claim)))
        if (handle) handles.push(handle);
    expect(new Set(handles).size).toBe(months.length);
    expect(handles).toHaveLength(months.length);
    expect(await Promise.all(workers.map(claim))).toEqual([
      undefined,
      undefined,
    ]);
  } finally {
    await Promise.all(workers.map((worker) => worker.end()));
  }
});

it("takes the queue away again and leaves reconciliation working", async () => {
  const client = await owner.connect();
  try {
    await client.query("begin");
    await client.query(
      await readFile("drizzle/down/0144_alert_message.sql", "utf8"),
    );
    expect(
      (
        await client.query(
          `select to_regclass('public.alert_message') as message,
            public.delivery_reconcile(project_name,digest) as count,
            pg_get_functiondef('public.delivery_reconcile(text,text)'::regprocedure) ~ 'alert_message' as mentioned
            from (select 'none'::text as project_name,repeat('a',64) as digest) c`,
        )
      ).rows,
    ).toEqual([{ message: null, count: 0, mentioned: false }]);
  } finally {
    await client.query("rollback");
    client.release();
  }
});
