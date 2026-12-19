import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  createCliDatabase,
  superuserUrl,
  withMigrationDatabase,
} from "../../test/database.js";

// The limit of 0150: an alert sends at most so many emails and Slack messages
// a calendar day, week or month, counted for each person and channel and for
// each Slack channel. The claim counts, so no two checks can both pass it.
let isolated: Awaited<ReturnType<typeof createCliDatabase>>;
let owner: pg.Pool;
let api: pg.Pool;
let consumer: pg.Client;
const generation = randomUUID();
/** A day of the current month's periods: each is one first message. */
const day = (number: number) => `2026-11-${String(number).padStart(2, "0")}`;

type Limit = { count: number; per: "day" | "week" | "month" } | null;
type Rule = { id: string; revision: string; name: string; limit: Limit };

const applyTeam = async (change: object) => {
  const result = (
    await api.query<{
      result: { id: string; revision: string; max_messages: Limit };
    }>(
      "select team_alert_apply('editor','editor-session','browser',null,$1,$2) as result",
      [randomUUID(), JSON.stringify({ role: "finance", ...change })],
    )
  ).rows[0]?.result;
  if (!result) throw new Error("Missing rule");
  return result;
};
async function teamRule(limit?: Limit, grain = "day"): Promise<Rule> {
  const { id, revision } = await applyTeam({
    kind: "create",
    label: "Margin",
    metric: "sales.margin",
    when: { below: 38 },
    grain,
    severity: "warning",
    ...(limit !== undefined && { max_messages: limit }),
  });
  return {
    id,
    revision,
    name: `team_${id.replaceAll("-", "")}`,
    limit: limit ?? null,
  };
}
async function relimit(rule: Rule, limit: Limit): Promise<Rule> {
  const { revision } = await applyTeam({
    kind: "update",
    id: rule.id,
    revision: rule.revision,
    max_messages: limit,
  });
  return { ...rule, revision, limit };
}

const stateLimit = (limit: Limit) =>
  limit && { ...limit, week_starts: "monday" };
const state = (groups: string[], limit: Limit, extra: object = {}) => ({
  metric: "sales.margin",
  severity: "warning",
  format: "0.0",
  withheld: false,
  over_count: groups.length,
  over: groups.map((country) => ({
    group: { country },
    value: "30",
    change: null,
  })),
  unmasked_tags: [],
  catalog_sync_id: generation,
  semantic_source_digest: "a".repeat(64),
  personal_rule_id: null,
  team_rule_id: null,
  rule_revision: null,
  message_limit: stateLimit(limit),
  ...extra,
});

/** One check tells `person` about a period: the inbox rows, then the queue. */
async function tell(
  rule: Rule,
  period: string,
  options: {
    person?: string;
    groups?: string[];
    channels?: string[];
    state?: object;
  } = {},
) {
  const person = options.person ?? "member";
  const groups = options.groups ?? ["DK"];
  const inbox = await owner.query<{ id: string }>(
    `insert into notification(recipient_user_id,rule,severity,metric,period,"group",value,withheld,link)
      select $1,$2,'warning','sales.margin',$3,jsonb_build_object('country',country),30,false,'/catalog/metrics/sales/margin'
        from unnest($4::text[]) country on conflict do nothing returning id`,
    [person, rule.name, period, groups],
  );
  const queued = (
    await api.query<{
      result: { digest: boolean; events: { channel: string; kind: string }[] };
    }>(
      `select alert_message_queue((select id from alert_check where team_rule_id=$1),$2,$3,$4,$5,$6,$7) as result`,
      [
        rule.id,
        person,
        rule.name,
        period,
        inbox.rows.map(({ id }) => id),
        state(groups, rule.limit, {
          team_rule_id: rule.id,
          rule_revision: rule.revision,
          ...options.state,
        }),
        options.channels ?? ["email"],
      ],
    )
  ).rows[0]?.result;
  return {
    inbox: inbox.rowCount,
    digest: queued?.digest,
    kinds: queued?.events.map(({ channel, kind }) => `${channel} ${kind}`),
  };
}

type Claim = { handle: string; last?: string };
const PAYLOADS = {
  email: { subject: "Margin", text: "x", html: "<p>x</p>" },
  slack: { message: [], reply: null },
};
async function takeMessage(client: pg.Client = consumer) {
  return (
    await client.query<{ claim: Claim | null }>(
      "select public.alert_message_take() as claim",
    )
  ).rows[0]?.claim;
}
/** Approves, releases and ends one claim, and says who got what. */
async function deliver(claim: Claim, result = "ok") {
  const event = (
    await owner.query<{ person: string; channel: "email" | "slack" }>(
      `select m.recipient_user_id as person,e.channel from alert_message_event e
        join alert_message m on m.id=e.message_id where e.handle=$1`,
      [claim.handle],
    )
  ).rows[0];
  if (!event) throw new Error("Missing event");
  await api.query("select alert_message_approve($1,'send',$2)", [
    claim.handle,
    JSON.stringify(PAYLOADS[event.channel]),
  ]);
  await consumer.query("select public.alert_message_release($1)", [
    claim.handle,
  ]);
  await consumer.query("select public.alert_message_finish($1,$2,$3)", [
    claim.handle,
    result,
    JSON.stringify(
      event.channel === "email"
        ? { email_id: "email-1" }
        : { channel: "D0123ABCD", ts: "1766051234.000100", user: "U0MEMBER1" },
    ),
  ]);
  return `${event.person} ${event.channel}${claim.last ? ` last:${claim.last}` : ""}`;
}
/** Sends what is due, as the sender does. */
async function sendAll(result = "ok") {
  const sent: string[] = [];
  for (let claim = await takeMessage(); claim; claim = await takeMessage())
    sent.push(await deliver(claim, result));
  return sent;
}
const outcomes = async (rule: Rule) =>
  (
    await owner.query<{ outcome: string }>(
      `select e.channel||' '||m.period||' '||e.status||' '||coalesce(e.reason,'-') as outcome
        from alert_message_event e join alert_message m on m.id=e.message_id where m.rule=$1 order by e.channel,m.period,e.sequence`,
      [rule.name],
    )
  ).rows.map(({ outcome }) => outcome);
/** Moves what a rule sent so far back in time, as if it had been sent then. */
const sentAt = (rule: Rule, moment: string, values: unknown[] = []) =>
  owner.query(
    `update alert_message_event e set attempted_at=${moment},released_at=${moment}
      from alert_message m where m.id=e.message_id and m.rule=$1 and e.attempted_at is not null`,
    [rule.name, ...values],
  );

async function worker() {
  const superuser = new URL(superuserUrl());
  superuser.pathname = new URL(isolated.url("migrator")).pathname;
  const client = new pg.Client({ connectionString: superuser.href });
  await client.connect();
  await client.query("set role sync_grant_consumer");
  return client;
}

beforeAll(async () => {
  isolated = await createCliDatabase();
  owner = new pg.Pool({ connectionString: isolated.url("migrator") });
  api = new pg.Pool({ connectionString: isolated.url("api_rw") });
  consumer = await worker();
  await owner.query(`insert into "user"(id,name,email,provider,email_verified_at_sign_in)
    select name,initcap(name),name||'@example.com','dev',true
    from unnest(array['admin','editor','member']) name`);
  await owner.query(`insert into session(id,user_id,token,expires_at,updated_at)
    select id||'-session',id,'synthetic-'||id,now()+interval '1 day',now() from "user"`);
  await owner.query(`insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at) values
    ('admin@example.com','dev','{admin,finance}','test','admin',now()),
    ('editor@example.com','dev','{finance}','test','editor',now()),
    ('member@example.com','dev','{finance}','test','member',now())`);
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
    ('metric:sales.margin','metric','semantic','margin','sales','{sales}','{}')`);
  await owner.query(
    `insert into notification_setting(user_id,channels,timezone,digest,digest_hour)
      select id,array['inbox','email','slack'],'UTC','off',8 from "user"`,
  );
});
beforeEach(async () => {
  await owner.query("delete from alert_message");
  await owner.query("delete from alert_channel_event");
  await owner.query("delete from notification");
  await owner.query(
    "update notification_setting set timezone='UTC',digest='off'",
  );
});
afterAll(async () => {
  await consumer.end();
  await Promise.all([api.end(), owner.end()]);
  await isolated.close();
});

const BAD_LIMITS = [
  { count: 0, per: "day" },
  { count: 101, per: "day" },
  { count: 1.5, per: "day" },
  { count: "3", per: "day" },
  { count: null, per: "day" },
  { count: 3 },
  { count: 3, per: "hour" },
  { count: 3, per: null },
  { count: 3, per: "day", extra: true },
  3,
  [],
];

it("keeps the bounds of a limit in the database, for a person's and a team's alert", async () => {
  const personal = (limit: unknown) =>
    api.query(
      `insert into personal_alert_rule(user_id,label,metric,condition,grain,severity,max_messages)
        values('member','Mine','sales.margin','{"below":38}','day','warning',$1) returning max_messages as limit`,
      [JSON.stringify(limit)],
    );
  for (const limit of BAD_LIMITS) {
    await expect(personal(limit)).rejects.toMatchObject({
      code: "23514",
      constraint: "personal_alert_rule_max_messages",
    });
    await expect(teamRule(limit as never)).rejects.toMatchObject({
      code: "23514",
      constraint: "team_alert_rule_max_messages",
    });
  }
  for (const limit of [
    { count: 1, per: "day" },
    { count: 100, per: "month" },
  ] as const) {
    expect((await personal(limit)).rows).toEqual([{ limit }]);
    await teamRule(limit);
  }
  // Left out or null is no limit, and a stored one changes only with the rule.
  expect(
    (
      await owner.query(
        "select max_messages as limit from team_alert_rule where id=any($1::uuid[])",
        [[(await teamRule()).id, (await teamRule(null)).id]],
      )
    ).rows,
  ).toEqual([{ limit: null }, { limit: null }]);
  for (const table of ["team_alert_rule", "personal_alert_rule"])
    await expect(
      api.query(`update ${table} set max_messages=null`),
    ).rejects.toMatchObject({ code: "42501" });
});

it("refuses a message that names another limit than its rule", async () => {
  const rule = await teamRule({ count: 1, per: "day" });
  for (const limit of [
    null,
    { count: 100, per: "day", week_starts: "monday" },
    { count: 1, per: "day", week_starts: "someday" },
    { count: 1, per: "day" },
  ])
    await expect(
      tell(rule, day(1), { state: { message_limit: limit } }),
    ).rejects.toMatchObject({ code: "22023" });
  const free = await teamRule();
  await expect(
    tell(free, day(1), {
      state: { message_limit: stateLimit({ count: 1, per: "day" }) },
    }),
  ).rejects.toMatchObject({ code: "22023" });
});

it("sends a person as many messages as the limit allows, and says which is the last", async () => {
  const rule = await teamRule({ count: 2, per: "month" });
  for (const number of [1, 2, 3])
    expect(
      await tell(rule, day(number), { channels: ["email", "slack"] }),
    ).toMatchObject({ inbox: 1 });
  const sent = await sendAll();
  expect(sent.toSorted()).toEqual([
    "member email",
    "member email last:month",
    "member slack",
    "member slack last:month",
  ]);
  expect(await outcomes(rule)).toEqual([
    "email 2026-11-01 done ok",
    "email 2026-11-02 done ok",
    "email 2026-11-03 failed message_limit",
    "slack 2026-11-01 done ok",
    "slack 2026-11-02 done ok",
    "slack 2026-11-03 failed message_limit",
  ]);
  // A value added to a period already told is a reply, and counts as well.
  expect(await tell(rule, day(1), { groups: ["DK", "SE"] })).toMatchObject({
    inbox: 1,
    kinds: ["email changed"],
  });
  expect(await sendAll()).toEqual([]);
  // Nothing failed, so no admin hears of it.
  expect(
    (await owner.query("select from notification where kind<>'alert'"))
      .rowCount,
  ).toBe(0);
});

it("counts a reply in a thread as a message", async () => {
  const rule = await teamRule({ count: 2, per: "month" });
  const slack = { channels: ["slack"] };
  await tell(rule, day(1), slack);
  expect(await sendAll()).toEqual(["member slack"]);
  await tell(rule, day(1), { ...slack, groups: ["DK", "SE"] });
  expect(await sendAll()).toEqual(["member slack last:month"]);
  await tell(rule, day(2), slack);
  expect(await sendAll()).toEqual([]);
});

it("counts each person and each alert on its own", async () => {
  const rule = await teamRule({ count: 1, per: "month" });
  const other = await teamRule({ count: 1, per: "month" });
  await tell(rule, day(1));
  expect(await sendAll()).toEqual(["member email last:month"]);
  await tell(rule, day(2));
  await tell(rule, day(2), { person: "editor" });
  await tell(other, day(2));
  expect((await sendAll()).toSorted()).toEqual([
    "editor email last:month",
    "member email last:month",
  ]);
  expect(await outcomes(other)).toEqual(["email 2026-11-02 done ok"]);
});

it("sends everything without a limit", async () => {
  const rule = await teamRule(null);
  for (const number of [1, 2, 3, 4, 5]) await tell(rule, day(number));
  expect(await sendAll()).toEqual(Array(5).fill("member email"));
});

it("lets only one of two claims at once have the last message", async () => {
  const rule = await teamRule({ count: 1, per: "month" });
  const second = await worker();
  try {
    for (const number of [1, 2, 3]) await tell(rule, day(number));
    await consumer.query("begin");
    const first = await takeMessage();
    expect(first?.last).toBe("month");
    // The other claim cannot count past a claim it cannot see.
    expect(await takeMessage(second)).toBeNull();
    await consumer.query("commit");
    expect(
      await Promise.all([takeMessage(second), takeMessage(consumer)]),
    ).toEqual([null, null]);
    if (!first) throw new Error("Missing claim");
    await deliver(first);
    expect(await sendAll()).toEqual([]);
  } finally {
    await second.end();
  }
});

it("does not count a message that was surely refused, and counts one that may have arrived", async () => {
  const rule = await teamRule({ count: 1, per: "month" });
  for (const [index, refused] of [
    "address",
    "channel_disabled",
    "provider_refused",
  ].entries()) {
    await tell(rule, day(index + 1));
    expect(await sendAll(refused)).toEqual(["member email last:month"]);
  }
  const slack = { channels: ["slack"] };
  await tell(rule, day(11), slack);
  expect(await sendAll("slack_user_not_found")).toEqual([
    "member slack last:month",
  ]);
  for (const [first, options] of [
    [6, {}],
    [16, slack],
  ] as const) {
    await tell(rule, day(first), options);
    expect(await sendAll("timeout")).toHaveLength(1);
    await tell(rule, day(first + 1), options);
    expect(await sendAll()).toEqual([]);
  }

  // Slack refuses a reply once the thread's account is another one.
  const replies = await teamRule({ count: 2, per: "month" });
  await tell(replies, day(21), slack);
  expect(await sendAll()).toEqual(["member slack"]);
  await tell(replies, day(21), { ...slack, groups: ["DK", "SE"] });
  expect(await sendAll("slack_user_changed")).toEqual([
    "member slack last:month",
  ]);
  await tell(replies, day(22), slack);
  expect(await sendAll()).toEqual(["member slack last:month"]);
});

it("tells in a new window what the limit held back, and keeps one held event", async () => {
  const rule = await teamRule({ count: 1, per: "month" });
  await tell(rule, day(1));
  await sendAll();
  // Every check of the period asks again, and adds no event each time.
  for (let check = 0; check < 4; check++) {
    expect(await tell(rule, day(2))).toMatchObject({
      inbox: check === 0 ? 1 : 0,
      kinds: ["email fired"],
    });
    expect(await sendAll()).toEqual([]);
  }
  expect(await outcomes(rule)).toEqual([
    "email 2026-11-01 done ok",
    "email 2026-11-02 failed message_limit",
  ]);
  await sentAt(rule, "now()-interval '32 days'");
  expect(await tell(rule, day(2))).toMatchObject({
    inbox: 0,
    kinds: ["email fired"],
  });
  expect(await sendAll()).toEqual(["member email last:month"]);
  expect(await tell(rule, day(2))).toMatchObject({ kinds: [] });
});

it("starts a day, week and month in the person's own timezone", async () => {
  const start = async (
    per: string,
    zone: string,
    moment: string,
    weekStarts = "monday",
  ) =>
    (
      await owner.query<{ start: string }>(
        `select to_char(alert_limit_start($1,$2,$3) at time zone 'UTC','YYYY-MM-DD HH24:MI') as start`,
        [{ count: 1, per, week_starts: weekStarts }, zone, moment],
      )
    ).rows[0]?.start;
  // 03:30 UTC on Monday 2 November is still Sunday evening in New York.
  const moment = "2026-11-02T03:30:00Z";
  expect(await start("day", "UTC", moment)).toBe("2026-11-02 00:00");
  expect(await start("day", "America/New_York", moment)).toBe(
    "2026-11-01 04:00",
  );
  expect(await start("week", "UTC", moment)).toBe("2026-11-02 00:00");
  expect(await start("week", "America/New_York", moment)).toBe(
    "2026-10-26 04:00",
  );
  expect(await start("week", "UTC", moment, "sunday")).toBe("2026-11-01 00:00");
  expect(await start("month", "Asia/Tokyo", moment)).toBe("2026-10-31 15:00");

  // Midnight in Kiritimati is 10:00 UTC, never the start of a UTC day.
  const zone = "Pacific/Kiritimati";
  await owner.query(
    "update notification_setting set timezone=$1 where user_id='member'",
    [zone],
  );
  const rule = await teamRule({ count: 1, per: "day" });
  await tell(rule, day(1));
  expect(await sendAll()).toEqual(["member email last:day"]);
  const midnight = "date_trunc('day',now() at time zone $2) at time zone $2";
  await sentAt(rule, midnight, [zone]);
  await tell(rule, day(2));
  expect(await sendAll()).toEqual([]);
  await sentAt(rule, `${midnight}-interval '1 second'`, [zone]);
  await tell(rule, day(2));
  expect(await sendAll()).toEqual(["member email last:day"]);
});

it("applies a changed limit at once, and records it as any other edit", async () => {
  let rule = await teamRule({ count: 1, per: "month" });
  await tell(rule, day(1));
  await tell(rule, day(2));
  expect(await sendAll()).toEqual(["member email last:month"]);
  const before = rule.revision;
  rule = await relimit(rule, { count: 2, per: "month" });
  expect(rule.revision).not.toBe(before);
  await tell(rule, day(2));
  expect(await sendAll()).toEqual(["member email last:month"]);
  rule = await relimit(rule, null);
  for (const number of [3, 4]) await tell(rule, day(number));
  expect(await sendAll()).toEqual(["member email", "member email"]);
  // What was sent without a limit counts once there is one again.
  rule = await relimit(rule, { count: 4, per: "month" });
  await tell(rule, day(5));
  expect(await sendAll()).toEqual([]);
  expect(
    (
      await owner.query(
        `select action,before->'max_messages' as before,after->'max_messages' as after
          from team_alert_change where rule_id=$1 order by at,id`,
        [rule.id],
      )
    ).rows,
  ).toEqual([
    { action: "create", before: null, after: { count: 1, per: "month" } },
    {
      action: "update",
      before: { count: 1, per: "month" },
      after: { count: 2, per: "month" },
    },
    { action: "update", before: { count: 2, per: "month" }, after: null },
    { action: "update", before: null, after: { count: 4, per: "month" } },
  ]);
});

it("starts the count over with a reset, for messages of older periods too", async () => {
  const rule = await teamRule({ count: 2, per: "month" }, "month");
  const now = new Date();
  const month = (back: number) =>
    new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1))
      .toISOString()
      .slice(0, 10);
  for (const back of [4, 3, 2]) await tell(rule, month(back));
  expect(await sendAll()).toHaveLength(2);
  await owner.query(
    "update alert_check set status='passed',finished_at=now() where team_rule_id=$1",
    [rule.id],
  );
  await api.query(
    "select alert_rule_reset('editor','editor-session','browser',null,$1,'finance',$2,$3,$4)",
    [randomUUID(), rule.id, rule.revision, month(1)],
  );
  await tell(rule, month(2));
  await tell(rule, month(1));
  expect(await sendAll()).toEqual(["member email", "member email last:month"]);
});

it("lets a daily digest through whatever the limit, and counts none of it", async () => {
  const digest = (value: string) =>
    owner.query(
      "update notification_setting set digest=$1 where user_id='member'",
      [value],
    );
  const rule = await teamRule({ count: 1, per: "month" });
  await digest("daily");
  for (const number of [1, 2, 3])
    expect(await tell(rule, day(number))).toMatchObject({
      inbox: 1,
      digest: true,
      kinds: [],
    });
  await digest("off");
  await tell(rule, day(4));
  expect(await sendAll()).toEqual(["member email last:month"]);
  await tell(rule, day(5));
  expect(await sendAll()).toEqual([]);
  await digest("daily");
  expect(await tell(rule, day(6))).toMatchObject({ inbox: 1, digest: true });
});

async function channelCheck() {
  const run = randomUUID();
  await owner.query(
    "insert into run(id,job,trigger,git_sha,status) values($1,'chain','manual','test','passed')",
    [run],
  );
  const id = (
    await owner.query<{ id: string }>(
      "insert into alert_check(run_id,datasets) values($1,'{sales}') returning id",
      [run],
    )
  ).rows[0]?.id;
  if (!id) throw new Error("Missing check");
  return id;
}
async function takeChannel(client: pg.Client = consumer) {
  return (
    await client.query<{ claim: Claim | null }>(
      "select public.alert_channel_take() as claim",
    )
  ).rows[0]?.claim;
}
async function sendChannels(result = "ok") {
  const sent: string[] = [];
  for (let claim = await takeChannel(); claim; claim = await takeChannel()) {
    const channel = (
      await owner.query<{ channel: string }>(
        "select channel from alert_channel_event where handle=$1",
        [claim.handle],
      )
    ).rows[0]?.channel;
    await api.query("select alert_channel_approve($1,'send',$2)", [
      claim.handle,
      JSON.stringify({ message: [], reply: null }),
    ]);
    await consumer.query("select public.alert_channel_release($1)", [
      claim.handle,
    ]);
    await consumer.query("select public.alert_channel_finish($1,$2,$3)", [
      claim.handle,
      result,
      JSON.stringify(
        result === "ok"
          ? { channel: "C0123ABCD", ts: "1766051234.000100" }
          : {},
      ),
    ]);
    sent.push(`${channel ?? ""}${claim.last ? ` last:${claim.last}` : ""}`);
  }
  return sent;
}

it("limits each Slack channel on its own, in UTC, and tells no admin", async () => {
  const check = await channelCheck();
  const limit: Limit = { count: 2, per: "day" };
  const queue = async (
    channel: string,
    period: string,
    groups = ["DK"],
    rule = "margin_low",
  ) =>
    (
      await api.query<{ queued: boolean }>(
        "select alert_channel_queue($1,$2,$3,$4,$5) as queued",
        [check, channel, rule, period, state(groups, limit)],
      )
    ).rows[0]?.queued;
  // A refused post told no one, so it uses up nothing.
  await queue("leadership", day(1));
  expect(await sendChannels("slack_refused")).toEqual(["leadership"]);
  await owner.query("delete from notification");
  for (const number of [1, 2, 3]) await queue("leadership", day(number));
  await queue("sales_team", day(3));
  await queue("leadership", day(3), ["DK"], "margin_high");

  const second = await worker();
  try {
    await consumer.query("begin");
    expect(await takeChannel()).not.toBeNull();
    expect(await takeChannel(second)).toBeNull();
    await consumer.query("rollback");
  } finally {
    await second.end();
  }
  expect((await sendChannels()).toSorted()).toEqual([
    "leadership",
    "leadership",
    "leadership last:day",
    "sales_team",
  ]);
  // A reply is a message too.
  expect(await queue("leadership", day(1), ["DK", "SE"])).toBe(true);
  expect(await sendChannels()).toEqual([]);
  expect((await owner.query("select from notification")).rowCount).toBe(0);
  // The next check of the period asks again, and keeps one held event.
  for (let repeat = 0; repeat < 3; repeat++) {
    expect(await queue("leadership", day(3))).toBe(true);
    expect(await sendChannels()).toEqual([]);
  }
  expect(
    (
      await owner.query(
        `select period::text from alert_channel_event where reason='message_limit' order by 1`,
      )
    ).rows,
  ).toEqual([{ period: day(1) }, { period: day(3) }]);

  const midnight =
    "date_trunc('day',now() at time zone 'UTC') at time zone 'UTC'";
  const moved = (moment: string) =>
    owner.query(
      `update alert_channel_event set attempted_at=${moment},released_at=${moment} where attempted_at is not null`,
    );
  await moved(midnight);
  await queue("leadership", day(3));
  expect(await sendChannels()).toEqual([]);
  await moved(`${midnight}-interval '1 second'`);
  await queue("leadership", day(3));
  expect(await sendChannels()).toEqual(["leadership"]);
});

it("keeps the new functions from every role that does not need them", async () => {
  expect(
    (
      await owner.query(
        `select proname as name,prosecdef as definer,proconfig as config,
            array(select role from unnest(array['api_rw','audit_writer','backup_reader','jobs_rw','sync_grant_consumer','sync_result_writer']) role
              where has_function_privilege(role,oid,'EXECUTE')) as roles,
            has_function_privilege('public',oid,'EXECUTE') as public
          from pg_proc where pronamespace='public'::regnamespace
            and proname in ('alert_max_messages_valid','alert_message_limit_valid','alert_limit_start') order by 1`,
      )
    ).rows,
  ).toEqual([
    {
      name: "alert_limit_start",
      definer: false,
      config: ["search_path=pg_catalog, pg_temp"],
      roles: [],
      public: false,
    },
    {
      name: "alert_max_messages_valid",
      definer: false,
      config: ["search_path=pg_catalog"],
      roles: ["api_rw"],
      public: false,
    },
    {
      name: "alert_message_limit_valid",
      definer: false,
      config: ["search_path=pg_catalog, pg_temp"],
      roles: [],
      public: false,
    },
  ]);
});

it("goes back to the queue of 0149 with its down migration", async () => {
  await withMigrationDatabase(
    "alert_message_limit",
    "0150_alert_message_limit",
    async ({ owner: migrating, migrateUp }) => {
      const shape = async () =>
        (
          await migrating.query<{ shape: string }>(
            `select md5(string_agg(pg_get_functiondef(oid)||coalesce(proacl::text,''),'' order by oid::regprocedure::text)) as shape
              from pg_proc where pronamespace='public'::regnamespace and proname like '%alert%'`,
          )
        ).rows[0]?.shape;
      const columns = async () =>
        (
          await migrating.query(
            "select from information_schema.columns where table_schema='public' and column_name='max_messages'",
          )
        ).rowCount;
      const before = await shape();
      await migrateUp();
      expect(await columns()).toBe(2);
      expect(await shape()).not.toBe(before);
      const down = await readFile(
        "drizzle/down/0150_alert_message_limit.sql",
        "utf8",
      );
      for (const statement of down.split("--> statement-breakpoint"))
        if (statement.trim()) await migrating.query(statement);
      expect(await columns()).toBe(0);
      expect(await shape()).toBe(before);
    },
  );
});
