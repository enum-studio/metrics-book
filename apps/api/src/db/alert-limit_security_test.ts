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
type Rule = {
  id: string;
  revision: string;
  name: string;
  limit: Limit;
  personal?: true;
};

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

/** An alert of the member's own. */
async function personalRule(limit: Limit): Promise<Rule> {
  const { rows } = await api.query<{ id: string; revision: string }>(
    `insert into personal_alert_rule(user_id,label,metric,condition,grain,severity,max_messages)
      values('member','Mine','sales.margin','{"below":38}','day','warning',$1) returning id,revision`,
    [limit && JSON.stringify(limit)],
  );
  if (!rows[0]) throw new Error("Missing rule");
  const name = `personal_${rows[0].id.replaceAll("-", "")}`;
  return { ...rows[0], name, limit, personal: true };
}
const setPersonalLimit = async (
  rule: Rule,
  limit: unknown,
  who = "member",
  {
    session = `${who}-session`,
    via = "cli",
  }: { session?: string | null; via?: string | null } = {},
) =>
  (
    await api.query<{ changed: boolean }>(
      "select alert_personal_limit($1,$4,$5,null,gen_random_uuid(),$2,$3::jsonb,'monday') as changed",
      [
        who,
        rule.id,
        limit === null ? null : JSON.stringify(limit),
        session,
        via,
      ],
    )
  ).rows[0]?.changed;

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
      `select alert_message_queue((select id from alert_check where $1 in (team_rule_id,personal_rule_id)),$2,$3,$4,$5,$6,$7) as result`,
      [
        rule.id,
        person,
        rule.name,
        period,
        inbox.rows.map(({ id }) => id),
        state(groups, rule.limit, {
          [rule.personal ? "personal_rule_id" : "team_rule_id"]: rule.id,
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

const queuedLimits = async (rule: Rule) =>
  (
    await owner.query<{ state: Record<string, unknown> }>(
      `select e.state from alert_message_event e join alert_message m on m.id=e.message_id
        where m.rule=$1 order by m.period`,
      [rule.name],
    )
  ).rows.map(({ state: queued }) => {
    expect(queued).not.toHaveProperty("week_starts");
    return queued.message_limit;
  });

it("gives a message the limit of its rule, whatever the call says", async () => {
  const rule = await teamRule({ count: 1, per: "day" });
  const said = [
    { message_limit: null },
    { message_limit: null, week_starts: "sunday" },
    { message_limit: { count: 100, per: "day", week_starts: "monday" } },
  ];
  for (const [index, state] of said.entries())
    await tell(rule, day(index + 1), { state });
  expect(await queuedLimits(rule)).toEqual(
    ["monday", "sunday", "monday"].map((week_starts) => ({
      count: 1,
      per: "day",
      week_starts,
    })),
  );
  expect(await sendAll()).toEqual(["member email last:day"]);

  const free = await teamRule();
  await tell(free, day(1), {
    state: { message_limit: stateLimit({ count: 1, per: "day" }) },
  });
  expect(await queuedLimits(free)).toEqual([null]);
  expect(await sendAll()).toEqual(["member email"]);

  // What does not fit is still refused.
  for (const state of [
    { message_limit: { count: 1, per: "day", week_starts: "someday" } },
    { message_limit: { count: 1, per: "day" } },
    { week_starts: "someday" },
    { week_starts: 1 },
  ])
    await expect(tell(rule, day(9), { state })).rejects.toMatchObject({
      code: "22023",
    });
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
    // Such as without a token: nothing was posted.
    "invalid",
  ].entries()) {
    await tell(rule, day(index + 1));
    expect(await sendAll(refused)).toEqual(["member email last:month"]);
  }
  const slack = { channels: ["slack"] };
  await tell(rule, day(11), slack);
  expect(await sendAll("slack_user_not_found")).toEqual([
    "member slack last:month",
  ]);
  for (const [first, options, unknown] of [
    [6, {}, "timeout"],
    [16, slack, "callback"],
  ] as const) {
    await tell(rule, day(first), options);
    expect(await sendAll(unknown)).toHaveLength(1);
    // Nobody knows that the last line arrived, so one more says it, and no more.
    await tell(rule, day(first + 1), options);
    expect(await sendAll()).toEqual([expect.stringContaining("last:month")]);
    await tell(rule, day(first + 2), options);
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

it("lets one message over the limit say so when none before it did, and never a second", async () => {
  // Limited only after three messages that said nothing of a limit.
  let rule = await teamRule(null);
  for (const number of [1, 2, 3]) await tell(rule, day(number));
  expect(await sendAll()).toHaveLength(3);
  rule = await relimit(rule, { count: 2, per: "month" });
  await tell(rule, day(4));
  expect(await sendAll()).toEqual(["member email last:month"]);
  await tell(rule, day(5));
  // A worse severity is held back too: the person was told of the limit.
  const { revision } = await applyTeam({
    kind: "update",
    id: rule.id,
    revision: rule.revision,
    severity: "critical",
  });
  rule = { ...rule, revision };
  expect(
    await tell(rule, day(6), { state: { severity: "critical" } }),
  ).toMatchObject({ kinds: ["email fired"] });
  expect(await sendAll()).toEqual([]);

  // "The last today" does not say that the month is used up.
  let widened = await teamRule({ count: 2, per: "day" });
  for (const number of [1, 2]) await tell(widened, day(number));
  expect(await sendAll()).toEqual(["member email", "member email last:day"]);
  widened = await relimit(widened, { count: 2, per: "month" });
  await tell(widened, day(3));
  expect(await sendAll()).toEqual(["member email last:month"]);
  await tell(widened, day(4));
  expect(await sendAll()).toEqual([]);

  // Raised after the extra one, so a message said nothing again, and then lowered.
  let moved = await teamRule(null);
  for (const number of [1, 2, 3]) await tell(moved, day(number));
  expect(await sendAll()).toHaveLength(3);
  for (const [number, count, sent] of [
    [4, 2, ["member email last:month"]],
    [5, 6, ["member email"]],
    [6, 3, ["member email last:month"]],
    [7, 3, []],
  ] as const) {
    if (moved.limit?.count !== count)
      moved = await relimit(moved, { count, per: "month" });
    await tell(moved, day(number));
    expect(await sendAll()).toEqual(sent);
  }

  // Without an answer to it either, still at most one over the limit.
  const unanswered = await teamRule({ count: 1, per: "month" });
  for (const number of [1, 2]) {
    await tell(unanswered, day(number));
    expect(await sendAll("timeout")).toEqual(["member email last:month"]);
  }
  for (const number of [3, 4]) {
    await tell(unanswered, day(number));
    expect(await sendAll()).toEqual([]);
  }
  expect(
    (
      await owner.query(
        `select e.last_line from alert_message_event e join alert_message m on m.id=e.message_id where m.rule=$1 order by m.period`,
        [unanswered.name],
      )
    ).rows,
  ).toEqual([
    { last_line: "within" },
    { last_line: "extra" },
    { last_line: null },
    { last_line: null },
  ]);

  // One over the limit that was surely refused told nobody, so the next may.
  const refused = await teamRule({ count: 1, per: "month" });
  for (const [number, result] of [
    [1, "timeout"],
    [2, "provider_refused"],
    [3, "ok"],
  ] as const) {
    await tell(refused, day(number));
    expect(await sendAll(result)).toEqual(["member email last:month"]);
  }
  await tell(refused, day(4));
  expect(await sendAll()).toEqual([]);
});

it("shows a held-back alert unread in the inbox of a person who left the inbox out", async () => {
  const rule = await personalRule({ count: 1, per: "month" });
  for (const number of [1, 2]) await tell(rule, day(number));
  // The inbox rows of a person who chose email alone.
  await owner.query("update notification set inbox_visible=false");
  expect(await sendAll()).toEqual(["member email last:month"]);
  expect(
    (
      await owner.query(
        `select period::text,inbox_visible as shown,read_at is null as unread
          from notification where rule=$1 order by period`,
        [rule.name],
      )
    ).rows,
  ).toEqual([
    { period: day(1), shown: false, unread: true },
    { period: day(2), shown: true, unread: true },
  ]);
});

it("shows in the inbox what a second email of the day would have said, because the last one said so", async () => {
  const limited = await personalRule({ count: 2, per: "day" });
  const unlimited = await personalRule(null);
  for (const rule of [limited, unlimited]) {
    // A person who chose email alone for this alert.
    await owner.query(
      "update notification_setting set rule_channels=rule_channels||jsonb_build_object($1::text,array['email']) where user_id='member'",
      [rule.name],
    );
    for (const groups of [["DK"], ["DK", "SE"], ["DK", "NO", "SE"]])
      await tell(rule, day(1), { groups }).then(() => sendAll());
  }
  const shown = async (rule: Rule) =>
    (
      await owner.query<{ country: string }>(
        `select "group"->>'country' as country from notification where rule=$1 and inbox_visible order by 1`,
        [rule.name],
      )
    ).rows.map(({ country }) => country);
  expect(await outcomes(limited)).toEqual([
    `email ${day(1)} done ok`,
    `email ${day(1)} done ok`,
  ]);
  expect(await shown(limited)).toEqual(["NO"]);
  expect(await shown(unlimited)).toEqual([]);
});

it("changes the limit of a person's own alert in place, with the messages that wait", async () => {
  let rule = await personalRule({ count: 1, per: "month" });
  const stored = async () =>
    (
      await owner.query<{ limit: Limit; revision: string; checks: unknown }>(
        `select r.max_messages as limit,r.revision,
            (select jsonb_agg(to_jsonb(c)) from alert_check c where c.personal_rule_id=r.id) as checks
          from personal_alert_rule r where r.id=$1`,
        [rule.id],
      )
    ).rows[0];
  const before = await stored();
  await tell(rule, day(1));
  await tell(rule, day(2));
  const raised: Limit = { count: 2, per: "month" };
  expect(await setPersonalLimit(rule, raised)).toBe(true);
  // No new revision, so nothing told is told again, and no check is asked for.
  expect(await stored()).toEqual({ ...before, limit: raised });
  expect(await sendAll()).toEqual(["member email", "member email last:month"]);
  // A check that read the old limit holds the new one all the same, and goes on.
  await tell(rule, day(9));
  expect((await queuedLimits(rule)).at(-1)).toEqual(stateLimit(raised));
  expect(await sendAll()).toEqual([]);
  // Each change is in the audit with its limit, in the same transaction.
  const audited = async () =>
    (
      await owner.query<Record<string, unknown>>(
        `select principal_id as who,session_id as session,via,action,resource_kind as kind,decision,"after"
          from audit_event where resource_id=$1 order by at`,
        [rule.id],
      )
    ).rows;
  expect(await audited()).toEqual([
    {
      who: "member",
      session: "member-session",
      via: "cli",
      action: "update",
      kind: "personal_alert",
      decision: "allow",
      after: { max_messages: raised },
    },
  ]);

  rule = { ...rule, limit: raised };
  await tell(rule, day(3));
  expect(await setPersonalLimit(rule, null)).toBe(true);
  expect(await sendAll()).toEqual(["member email"]);
  rule = { ...rule, limit: null };
  await tell(rule, day(4));
  const lowered: Limit = { count: 1, per: "month" };
  expect(await setPersonalLimit(rule, lowered)).toBe(true);
  expect(await sendAll()).toEqual(["member email last:month"]);
  rule = { ...rule, limit: lowered };
  await tell(rule, day(5));
  expect(await sendAll()).toEqual([]);

  // Only its owner's, and only within the bounds.
  const changes = (await audited()).length;
  expect(await setPersonalLimit(rule, null, "editor")).toBe(false);
  const team = await teamRule({ count: 1, per: "month" });
  expect(await setPersonalLimit(team, null)).toBe(false);
  for (const limit of BAD_LIMITS)
    await expect(setPersonalLimit(rule, limit)).rejects.toMatchObject({
      code: "23514",
      constraint: "personal_alert_rule_max_messages",
    });
  expect((await stored())?.limit).toEqual({ count: 1, per: "month" });
  expect(await audited()).toHaveLength(changes);
});

it("changes a person's limit for their own live session only", async () => {
  const rule = await personalRule(null);
  await owner.query(`insert into session(id,user_id,token,expires_at,updated_at,impersonated_by) values
    ('limit-seen','member','synthetic-limit-seen',now()+interval '10 minutes',now(),'admin'),
    ('limit-over','member','synthetic-limit-over',now()-interval '1 minute',now(),null)`);
  const limit: Limit = { count: 1, per: "day" };
  const refused = { code: "42501", constraint: "alert_limit_person" };
  const unchanged = async () => {
    expect(
      (
        await owner.query(
          `select r.max_messages,(select count(*)::int from audit_event where resource_id=$1::text) as audited
            from personal_alert_rule r where r.id=$1::uuid`,
          [rule.id],
        )
      ).rows,
    ).toEqual([{ max_messages: null, audited: 0 }]);
  };
  for (const as of [
    { session: "limit-seen" },
    { session: "limit-over" },
    { session: "editor-session" },
    { session: "unknown" },
    { session: null },
    { via: "mcp" },
    { via: null },
  ])
    await expect(
      setPersonalLimit(rule, limit, "member", as),
      JSON.stringify(as),
    ).rejects.toMatchObject(refused);
  await owner.query(
    `update "user" set banned=true,ban_reason='test' where id='member'`,
  );
  try {
    await expect(setPersonalLimit(rule, limit)).rejects.toMatchObject(refused);
  } finally {
    await owner.query(
      `update "user" set banned=false,ban_reason=null where id='member'`,
    );
  }
  await unchanged();
  // Control: the same change with the owner's own session.
  expect(await setPersonalLimit(rule, limit)).toBe(true);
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
  // What was sent without a limit counts once there is one again. The newest message
  // did not say that it was the last, so one more does.
  rule = await relimit(rule, { count: 4, per: "month" });
  await tell(rule, day(5));
  expect(await sendAll()).toEqual(["member email last:month"]);
  await tell(rule, day(6));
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

it.each(["email", "slack"])(
  "shows in the inbox what comes up while the last message is being sent by %s",
  async (channel) => {
    const limited = await personalRule({ count: 1, per: "month" });
    const unlimited = await personalRule(null);
    for (const rule of [limited, unlimited]) {
      // A person who chose this channel alone for this alert.
      await owner.query(
        "update notification_setting set rule_channels=rule_channels||jsonb_build_object($1::text,array[$2::text]) where user_id='member'",
        [rule.name, channel],
      );
      const channels = [channel];
      await tell(rule, day(1), { channels });
      const claim = await takeMessage();
      if (!claim) throw new Error("Missing claim");
      await tell(rule, day(1), { channels, groups: ["DK", "SE"] });
      await deliver(claim);
    }
    const shown = async (rule: Rule) =>
      (
        await owner.query<{ country: string }>(
          `select "group"->>'country' as country from notification where rule=$1 and inbox_visible order by 1`,
          [rule.name],
        )
      ).rows.map(({ country }) => country);
    expect(await shown(limited)).toEqual(["SE"]);
    expect(await shown(unlimited)).toEqual([]);
  },
);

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
  // Microseconds apart, in the order they were sent: the newest says what was told.
  const moved = (moment: string) =>
    owner.query(
      `update alert_channel_event e set attempted_at=${moment}+o.place*interval '1 microsecond',released_at=${moment}+o.place*interval '1 microsecond'
        from (select channel,rule,period,sequence,row_number() over (order by attempted_at) as place
          from alert_channel_event where attempted_at is not null) o
        where (e.channel,e.rule,e.period,e.sequence)=(o.channel,o.rule,o.period,o.sequence)`,
    );
  await moved(midnight);
  await queue("leadership", day(3));
  expect(await sendChannels()).toEqual([]);
  await moved(`${midnight}-interval '1 second'`);
  await queue("leadership", day(3));
  expect(await sendChannels()).toEqual(["leadership"]);
});

const channelEvents = async () =>
  (
    await owner.query<{ event: string }>(
      `select channel||' '||period||' '||status||' '||coalesce(reason,'-')||' '||tries||case when not_before is null then '' else ' waits' end as event
        from alert_channel_event order by channel,period,sequence`,
    )
  ).rows.map(({ event }) => event);
const reasonsToAdmins = async () =>
  (
    await owner.query<{ reason: string }>(
      `select "group"->>'reason' as reason from notification where kind='delivery' and recipient_user_id='admin' order by 1`,
    )
  ).rows.map(({ reason }) => reason);
const dueNow = () =>
  owner.query(
    "update alert_channel_event set not_before=now()-interval '1 second' where status='pending' and not_before is not null",
  );

it("says in a Slack channel that the limit is reached, and tells the admins when nobody knows it did", async () => {
  const check = await channelCheck();
  const queue = (number: number, limit: Limit, rule = "margin_low") =>
    api.query("select alert_channel_queue($1,'leadership',$2,$3,$4)", [
      check,
      rule,
      day(number),
      state(["DK"], limit),
    ]);
  const one: Limit = { count: 1, per: "month" };
  // A limit set below what was sent already.
  for (const number of [1, 2, 3]) await queue(number, null);
  expect(await sendChannels()).toHaveLength(3);
  await queue(4, one);
  expect(await sendChannels()).toEqual(["leadership last:month"]);
  await queue(5, one);
  expect(await sendChannels()).toEqual([]);
  expect(await reasonsToAdmins()).toEqual([]);

  // The channel was told of the day, not that the month is used up.
  for (const number of [1, 2])
    await queue(number, { count: 2, per: "day" }, "margin_flat");
  expect(await sendChannels()).toEqual(["leadership", "leadership last:day"]);
  const month: Limit = { count: 2, per: "month" };
  await queue(3, month, "margin_flat");
  expect(await sendChannels()).toEqual(["leadership last:month"]);
  await queue(4, month, "margin_flat");
  expect(await sendChannels()).toEqual([]);
  expect(await reasonsToAdmins()).toEqual([]);

  // Raised after the extra one, so a message said nothing again, and then lowered.
  for (const [number, count, sent] of [
    [5, 6, ["leadership"]],
    [6, 3, ["leadership last:month"]],
    [7, 3, []],
  ] as const) {
    await queue(number, { count, per: "month" }, "margin_flat");
    expect(await sendChannels()).toEqual(sent);
  }
  // Raised, and then nobody knows whether the next message arrived: it told of no limit.
  for (const [number, count, sent, result] of [
    [1, 2, ["leadership"], "ok"],
    [2, 2, ["leadership last:month"], "ok"],
    [3, 5, ["leadership"], "timeout"],
    [4, 3, ["leadership last:month"], "ok"],
    [5, 3, [], "ok"],
  ] as const) {
    await queue(number, { count, per: "month" }, "margin_wide");
    expect(await sendChannels(result)).toEqual(sent);
  }
  expect(await reasonsToAdmins()).toEqual(["timeout"]);
  await owner.query("delete from notification where recipient_user_id='admin'");

  // Two in a row without an answer: the third is held back, and an admin hears.
  for (const number of [1, 2]) {
    await queue(number, one, "margin_high");
    expect(await sendChannels("timeout")).toEqual(["leadership last:month"]);
  }
  expect(await reasonsToAdmins()).toEqual(["timeout"]);
  for (const number of [3, 4]) {
    await queue(number, one, "margin_high");
    expect(await sendChannels()).toEqual([]);
  }
  expect(await reasonsToAdmins()).toEqual(["message_limit", "timeout"]);
});

it("counts a message that is tried again only once it may have arrived", async () => {
  const check = await channelCheck();
  const limit: Limit = { count: 2, per: "month" };
  const queue = (channel: string, number: number) =>
    api.query("select alert_channel_queue($1,$2,'margin_low',$3,$4)", [
      check,
      channel,
      day(number),
      state(["DK"], limit),
    ]);
  await queue("leadership", 1);
  expect(await sendChannels("address")).toEqual(["leadership"]);
  expect(await channelEvents()).toEqual([
    "leadership 2026-11-01 pending - 1 waits",
  ]);
  // While it waits, others go out and the limit counts only them.
  await queue("sales_team", 1);
  await queue("leadership", 2);
  expect((await sendChannels()).toSorted()).toEqual([
    "leadership",
    "sales_team",
  ]);
  await dueNow();
  expect(await sendChannels("slack_busy")).toEqual(["leadership last:month"]);
  await queue("leadership", 3);
  expect(await sendChannels()).toEqual(["leadership last:month"]);
  // The one that waited is over the limit now: held back for good, not tried again.
  await dueNow();
  expect(await sendChannels()).toEqual([]);
  expect(await channelEvents()).toEqual([
    "leadership 2026-11-01 failed message_limit 2",
    "leadership 2026-11-02 done ok 0",
    "leadership 2026-11-03 done ok 0",
    "sales_team 2026-11-01 done ok 0",
  ]);
  expect(await reasonsToAdmins()).toEqual([]);

  // Its values stay untold, so a check after the window queues them again.
  await owner.query(
    "update alert_channel_event set attempted_at=now()-interval '40 days',released_at=now()-interval '40 days' where attempted_at is not null",
  );
  await queue("leadership", 1);
  expect(await sendChannels()).toEqual(["leadership"]);
});

it("has one list of the reasons after which a channel was surely told nothing", async () => {
  const { rows } = await owner.query<{ reason: string }>(
    `select reason from regexp_matches(pg_get_constraintdef((select oid from pg_constraint where conname='alert_channel_event_reason')),'''([a-z_]+)''::text','g') found(match),
      lateral (select match[1] as reason) r where public.alert_channel_unsent(reason) order by 1`,
  );
  expect(rows.map(({ reason }) => reason)).toEqual([
    "address",
    "channel_disabled",
    "invalid",
    "slack_busy",
    "slack_channel_archived",
    "slack_channel_missing",
    "slack_channel_not_member",
    "slack_channel_shared",
    "slack_channel_unchecked",
    "slack_channel_unlisted",
    "slack_refused",
    "slack_rights_missing",
    "slack_token_refused",
  ]);
  expect(
    (await owner.query("select public.alert_channel_unsent(null) as unsent"))
      .rows,
  ).toEqual([{ unsent: false }]);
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
            and proname in ('alert_max_messages_valid','alert_message_limit_valid','alert_limit_start','alert_channel_unsent','alert_personal_limit') order by 1`,
      )
    ).rows,
  ).toEqual([
    {
      name: "alert_channel_unsent",
      definer: false,
      config: ["search_path=pg_catalog, pg_temp"],
      roles: [],
      public: false,
    },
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
    {
      name: "alert_personal_limit",
      definer: true,
      config: ["search_path=pg_catalog, pg_temp"],
      roles: ["api_rw"],
      public: false,
    },
  ]);
});

/** Every function, constraint and column, with who may use it. */
const shape = async (client: pg.Client) =>
  (
    await client.query<{ item: string }>(
      `select 'function '||oid::regprocedure||' '||md5(pg_get_functiondef(oid))||' '||coalesce(proacl::text,'') as item
          from pg_proc where pronamespace='public'::regnamespace and prokind='f'
            and not exists (select from pg_depend d where d.objid=pg_proc.oid and d.deptype='e')
        union all select 'constraint '||conrelid::regclass||' '||conname||' '||pg_get_constraintdef(oid)
          from pg_constraint where connamespace='public'::regnamespace and conrelid<>0
        union all select 'column '||table_name||' '||column_name||' '||data_type||' '||is_nullable
          from information_schema.columns where table_schema='public'
        union all select 'grant '||table_name||' '||column_name||' '||grantee||' '||privilege_type
          from information_schema.column_privileges where table_schema='public'
        order by 1`,
    )
  ).rows.map(({ item }) => item);

it("goes back to the schema of 0149 with its down migration, and keeps what it can of the data", async () => {
  let before: string[] = [];
  await withMigrationDatabase(
    "alert_reset_shape",
    "0149_alert_reset",
    async ({ owner: migrating, migrateUp }) => {
      await migrateUp();
      before = await shape(migrating);
    },
  );
  expect(before.some((item) => item.includes("alert_channel_take()"))).toBe(
    true,
  );
  await withMigrationDatabase(
    "alert_message_limit",
    "0150_alert_message_limit",
    async ({ owner: migrating, migrateUp }) => {
      await migrateUp();
      const added = (await shape(migrating)).filter(
        (item) => !before.includes(item),
      );
      for (const name of [
        "max_messages",
        "last_line",
        "alert_channel_unsent",
        "alert_personal_limit",
        "'message_limit'",
      ])
        expect(added.some((item) => item.includes(name))).toBe(true);
      await migrating.query(
        `insert into "user"(id,name,email,provider) values('member','Member','member@example.com','google')`,
      );
      const held = JSON.stringify({
        metric: "sales.margin",
        message_limit: { count: 1, per: "day", week_starts: "monday" },
      });
      await migrating.query(
        `with message as (
            insert into alert_message(recipient_user_id,channel,rule,period,sequence,state)
              values('member','email','margin_low','2026-11-02',1,$1) returning id)
          insert into alert_message_event(message_id,sequence,recipient_user_id,channel,rule,kind,status,reason,due_at,state)
            select id,1,'member','email','margin_low','fired','failed','message_limit',now(),$1::jsonb from message`,
        [held],
      );
      await migrating.query(
        `insert into alert_channel_event(channel,rule,period,sequence,kind,status,reason,state)
          values('leadership','margin_low','2026-11-02',1,'fired','failed','message_limit',$1)`,
        [held],
      );
      await migrating.query(
        `insert into team_alert_change(rule_id,role,action,actor,"before","after")
          values(gen_random_uuid(),'finance','update','member','{"label":"A","max_messages":null}','{"label":"B","max_messages":{"count":1,"per":"day"}}')`,
      );
      const down = await readFile(
        "drizzle/down/0150_alert_message_limit.sql",
        "utf8",
      );
      for (const statement of down.split("--> statement-breakpoint"))
        if (statement.trim()) await migrating.query(statement);
      expect(await shape(migrating)).toEqual(before);
      expect(
        (
          await migrating.query(
            `select reason,state from alert_message_event
              union all select reason,state from alert_channel_event
              union all select null,state from alert_message order by 1 nulls last`,
          )
        ).rows,
      ).toEqual([
        { reason: "recipient_unavailable", state: { metric: "sales.margin" } },
        { reason: "superseded", state: { metric: "sales.margin" } },
        { reason: null, state: { metric: "sales.margin" } },
      ]);
      expect(
        (
          await migrating.query(
            `select "before" as was,"after" as is from team_alert_change`,
          )
        ).rows,
      ).toEqual([{ was: { label: "A" }, is: { label: "B" } }]);
    },
  );
});

it("goes back to the schema of 0150 with the down migration of 0151", async () => {
  let before: string[] = [];
  await withMigrationDatabase(
    "alert_limit_before_fixes",
    "0150_alert_message_limit",
    async ({ owner: migrating, migrateUp }) => {
      await migrateUp();
      before = await shape(migrating);
    },
  );
  await withMigrationDatabase(
    "alert_limit_fixes",
    "0151_alert_limit_fixes",
    async ({ owner: migrating, migrateUp }) => {
      await migrateUp();
      expect(await shape(migrating)).not.toEqual(before);
      const down = await readFile(
        "drizzle/down/0151_alert_limit_fixes.sql",
        "utf8",
      );
      for (const statement of down.split("--> statement-breakpoint"))
        if (statement.trim()) await migrating.query(statement);
      expect(await shape(migrating)).toEqual(before);
    },
  );
});
