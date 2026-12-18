import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { createCliDatabase, superuserUrl } from "../../test/database.js";
import { withMigrationDatabase } from "../../test/migration-database.js";

// The channel queue of 0148: one message per Slack channel, project alert and
// period, written only through its definer functions. A channel that gets
// nothing is told to the admins, without a number.
let isolated: Awaited<ReturnType<typeof createCliDatabase>>;
let owner: pg.Pool;
let api: pg.Pool;
let consumer: pg.Client;
let check: string;
const generation = randomUUID();
const PERIOD = "2026-11-02";
const FUNCTIONS: [string, string[]][] = [
  ["alert_channel_notice(text,text,text,text)", []],
  ["alert_channel_refused(uuid,text,text,text,text)", ["api_rw"]],
  ["alert_channel_told(text,text,date,jsonb)", ["api_rw"]],
  ["alert_channel_queue(uuid,text,text,date,jsonb)", ["api_rw"]],
  ["alert_channel_approve(uuid,text,jsonb)", ["api_rw"]],
  ["alert_channel_take()", ["sync_grant_consumer"]],
  ["alert_channel_release(uuid)", ["sync_grant_consumer"]],
  ["alert_channel_finish(uuid,text,jsonb)", ["sync_grant_consumer"]],
];
const ROLES = [
  "api_rw",
  "audit_writer",
  "backup_reader",
  "jobs_rw",
  "sync_grant_consumer",
  "sync_result_writer",
];
const PAYLOAD = {
  message: [
    {
      type: "header",
      text: { type: "plain_text", text: "Margin", emoji: false },
    },
  ],
  reply: null,
};
const POSTED = { channel: "C0123ABCD", ts: "1766051234.000100" };

function state(countries: string[], extra: object = {}) {
  return {
    metric: "sales.margin",
    severity: "warning",
    format: "0.0",
    withheld: false,
    over_count: countries.length,
    over: countries.map((country) => ({
      group: { country },
      value: "987654.32",
      change: null,
    })),
    unmasked_tags: [],
    catalog_sync_id: generation,
    semantic_source_digest: "a".repeat(64),
    personal_rule_id: null,
    team_rule_id: null,
    rule_revision: null,
    ...extra,
  };
}
async function newCheck(datasets = ["sales"]) {
  const run = randomUUID();
  await owner.query(
    "insert into run(id,job,trigger,git_sha,status) values($1,'chain','manual','test','passed')",
    [run],
  );
  const { rows } = await owner.query<{ id: string }>(
    "insert into alert_check(run_id,datasets) values($1,$2) returning id",
    [run, datasets],
  );
  if (!rows[0]) throw new Error("Missing check");
  return rows[0].id;
}
const queue = async (
  countries: string[],
  extra: object = {},
  channel = "leadership",
) =>
  (
    await api.query<{ queued: boolean }>(
      "select alert_channel_queue($1,$2,'margin_low',$3,$4) as queued",
      [check, channel, PERIOD, state(countries, extra)],
    )
  ).rows[0]?.queued;
const take = async () =>
  (
    await consumer.query<{ claim: { handle: string } | null }>(
      "select public.alert_channel_take() as claim",
    )
  ).rows[0]?.claim?.handle;
const approve = (handle: string, decision = "send") =>
  api.query("select alert_channel_approve($1,$2,$3)", [
    handle,
    decision,
    decision === "send" ? JSON.stringify(PAYLOAD) : null,
  ]);
const release = async (handle: string) =>
  (
    await consumer.query<{ release: Record<string, unknown> | null }>(
      "select public.alert_channel_release($1) as release",
      [handle],
    )
  ).rows[0]?.release;
const finish = (handle: string, result: string, reference: object = {}) =>
  consumer.query("select public.alert_channel_finish($1,$2,$3)", [
    handle,
    result,
    JSON.stringify(reference),
  ]);
/** Takes, approves and releases the next event, then ends it as the lane would. */
async function send(result = "ok", reference: object = POSTED) {
  const handle = await take();
  if (!handle) throw new Error("Missing claim");
  await approve(handle);
  const released = await release(handle);
  await finish(handle, result, reference);
  return released;
}
const events = async () =>
  (
    await owner.query<Record<string, unknown>>(
      "select sequence,kind,status,reason,slack_ts is not null as thread from alert_channel_event order by channel,sequence",
    )
  ).rows;
const notices = async () =>
  (
    await owner.query<Record<string, unknown>>(
      `select recipient_user_id as to,rule,"group",value,change,link from notification where kind='delivery' order by "group"->>'reason',1`,
    )
  ).rows;
const notice = (reason: string, channel = "leadership") => ({
  to: "admin",
  rule: "delivery:margin_low",
  group: { alert: "margin_low", channel, reason },
  value: null,
  change: null,
  link: "/catalog/metrics/sales/margin",
});

beforeAll(async () => {
  isolated = await createCliDatabase();
  owner = new pg.Pool({ connectionString: isolated.url("migrator") });
  api = new pg.Pool({ connectionString: isolated.url("api_rw") });
  const superuser = new URL(superuserUrl());
  superuser.pathname = new URL(isolated.url("migrator")).pathname;
  consumer = new pg.Client({ connectionString: superuser.href });
  await consumer.connect();
  await consumer.query("set role sync_grant_consumer");
  await owner.query(`insert into "user"(id,name,email,provider,email_verified_at_sign_in,banned,ban_reason) values
    ('admin','Admin','admin@example.com','dev',true,false,null),('gone','Gone','gone@example.com','dev',true,true,'left'),
    ('member','Member','member@example.com','dev',true,false,null)`);
  await owner.query(`insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at) values
    ('admin@example.com','dev','{admin}','test','admin',now()),('gone@example.com','dev','{admin}','test','gone',now()),
    ('member@example.com','dev','{viewer}','test','member',now())`);
  await owner.query(
    "insert into catalog_sync(id,git_sha,status,finished_at) values($1,'test','passed',now())",
    [generation],
  );
  await owner.query(`insert into catalog_node(id,kind,layer,name,dataset,datasets,attrs) values
    ('dataset:sales','dataset','semantic','sales','sales','{sales}',jsonb_build_object('row_scoped',false,'semantic_source_digest',repeat('a',64))),
    ('metric:sales.margin','metric','semantic','margin','sales','{sales}','{}'),
    ('metric:sales.cost','metric','semantic','cost','sales','{sales}','{}')`);
});
beforeEach(async () => {
  await owner.query("delete from alert_channel_event");
  await owner.query("delete from notification");
  await owner.query(
    `update catalog_node set attrs=jsonb_set(attrs,'{row_scoped}','false') where id='dataset:sales'`,
  );
  check = await newCheck();
});
afterAll(async () => {
  await consumer.end();
  await Promise.all([api.end(), owner.end()]);
  await isolated.close();
});

it("lets no role write the table and each function run only for its role", async () => {
  const tables = await owner.query(
    `select role,privilege from unnest($1::text[]) role
      cross join unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) privilege
      where has_table_privilege(role,'public.alert_channel_event',privilege) order by role,privilege`,
    [ROLES],
  );
  expect(tables.rows).toEqual([
    { role: "api_rw", privilege: "SELECT" },
    { role: "backup_reader", privilege: "SELECT" },
  ]);
  for (const [signature, allowed] of FUNCTIONS) {
    const { rows } = await owner.query(
      `select array(select role from unnest($1::text[]) role where has_function_privilege(role,p.oid,'EXECUTE') order by role) as roles,
        prosecdef as definer,proconfig as config,has_function_privilege('public',oid,'EXECUTE') as public
        from pg_proc p where oid=('public.'||$2)::regprocedure`,
      [ROLES, signature],
    );
    expect(rows).toEqual([
      {
        roles: allowed,
        definer: true,
        config: ["search_path=pg_catalog, pg_temp"],
        public: false,
      },
    ]);
  }
});

it("sends one message per channel and period, and a later value in its thread", async () => {
  expect(await queue(["DK"])).toBe(true);
  expect(await queue(["DK"], {}, "sales_team")).toBe(true);
  // A later check before the send only refreshes what waits.
  expect(await queue(["DK", "SE"])).toBe(true);
  const first = await send();
  expect(first).toEqual({
    send: true,
    channel_name: "leadership",
    rule: "margin_low",
    kind: "fired",
    payload: PAYLOAD,
    link: `/settings/alerts?alert=margin_low&period=${PERIOD}`,
    metric_link: "/catalog/metrics/sales/margin",
    slack_thread: null,
  });
  await send();
  expect(await take()).toBeUndefined();
  // The same values, fewer of them, or another order say nothing new.
  for (const same of [["DK", "SE"], ["SE"], ["SE", "DK"]])
    expect(await queue(same)).toBe(false);
  expect(await queue(["DK", "SE", "NO"])).toBe(true);
  expect(await send()).toMatchObject({
    kind: "changed",
    slack_thread: POSTED,
  });
  expect(await events()).toEqual([
    { sequence: 1, kind: "fired", status: "done", reason: "ok", thread: true },
    {
      sequence: 2,
      kind: "changed",
      status: "done",
      reason: "ok",
      thread: false,
    },
    { sequence: 1, kind: "fired", status: "done", reason: "ok", thread: true },
  ]);
  expect(await notices()).toEqual([]);
});

it("adds nothing beside a message that is being sent, and says what is left at the next check", async () => {
  await queue(["DK"]);
  const handle = await take();
  if (!handle) throw new Error("Missing claim");
  expect(await queue(["DK", "SE"])).toBe(false);
  await approve(handle);
  await release(handle);
  await finish(handle, "ok", POSTED);
  expect(await queue(["DK", "SE"])).toBe(true);
  expect(await send()).toMatchObject({ kind: "changed", slack_thread: POSTED });
});

it("starts a new message for another severity, and for a name that now means another channel", async () => {
  await queue(["DK"]);
  await send();
  expect(await queue(["DK"], { severity: "critical" })).toBe(true);
  expect(await send()).toMatchObject({ kind: "fired", slack_thread: null });
  await queue(["DK", "SE"], { severity: "critical" });
  expect(await send("slack_channel_changed")).toMatchObject({
    kind: "changed",
  });
  // Nothing was sent, so the same event goes out as a first message at once.
  expect(await send()).toMatchObject({ kind: "fired", slack_thread: null });
  expect(await notices()).toEqual([]);
});

it("says a value again after a refusal that sent nothing, never after an uncertain send, and tells the admins once", async () => {
  for (let again = 0; again < 2; again++) {
    expect(await queue(["DK"])).toBe(true);
    await send("slack_channel_not_member");
  }
  expect(await notices()).toEqual([notice("slack_channel_not_member")]);
  expect(await queue(["DK"])).toBe(true);
  await send("timeout");
  expect(await queue(["DK"])).toBe(false);
  expect(await queue(["DK", "SE"])).toBe(true);
  expect(await send()).toMatchObject({ kind: "fired" });
  expect(await notices()).toEqual([
    notice("slack_channel_not_member"),
    notice("timeout"),
  ]);
  const stored = await owner.query(
    "select to_jsonb(n)::text as row from notification n",
  );
  expect(JSON.stringify(stored.rows)).not.toMatch(/987654|DK|SE/);
});

it("tells the admins a refusal of the policy, and only a reason it knows", async () => {
  const refuse = (why: string, metric = "sales.margin") =>
    api.query(
      "select alert_channel_refused($1,'leadership','margin_low',$2,$3)",
      [check, metric, why],
    );
  await refuse("policy_tag");
  await refuse("policy_tag");
  expect(await notices()).toEqual([notice("policy_tag")]);
  await expect(refuse("the number is 987654")).rejects.toMatchObject({
    code: "22023",
  });
  await expect(refuse("row_rule", "finance.margin")).rejects.toMatchObject({
    code: "42501",
  });
  await owner.query("update alert_check set status='passed',finished_at=now()");
  await expect(refuse("row_rule")).rejects.toMatchObject({ code: "42501" });
});

it("sends nothing the api refused, could not decide, or decided before access or the catalog changed, and tells the admins", async () => {
  const ended = async (
    reason: string,
    change: (claimed: string) => Promise<unknown>,
    told = true,
  ) => {
    await owner.query("delete from notification where kind='delivery'");
    expect(await queue(["DK"])).toBe(true);
    const handle = await take();
    if (!handle) throw new Error("Missing claim");
    expect(await release(handle)).toBeNull();
    await change(handle);
    expect(await release(handle)).toEqual({ send: false });
    expect((await events()).at(-1)).toMatchObject({ status: "failed", reason });
    expect(await notices()).toEqual(told ? [notice(reason)] : []);
  };
  await ended("no_longer_allowed", (claimed) => approve(claimed, "refused"));
  await ended("not_reviewed", (claimed) => approve(claimed, "failed"));
  await ended("not_reviewed", async (claimed) => {
    await approve(claimed);
    await owner.query("update access_state set revision=revision+1");
  });
  await ended("not_reviewed", async (claimed) => {
    await owner.query(
      "update alert_channel_event set attempted_at=now()-interval '11 seconds' where handle=$1",
      [claimed],
    );
    await approve(claimed);
  });
  await ended("superseded", (claimed) => approve(claimed, "nothing"), false);
  const newer = randomUUID();
  // No later check need follow a run's own catalog, so this is told too.
  await ended("not_reviewed", async (claimed) => {
    await approve(claimed);
    await owner.query(
      "insert into catalog_sync(id,git_sha,status,started_at,finished_at) values($1,'test','passed',now()+interval '1 hour',now()+interval '1 hour')",
      [newer],
    );
  });
  // An evaluation on the older catalog is not queued at all, and is told.
  await owner.query("delete from notification where kind='delivery'");
  expect(await queue(["DK"])).toBe(false);
  expect(await notices()).toEqual([notice("not_reviewed")]);
  await owner.query("delete from catalog_sync where id=$1", [newer]);
});

it.each([
  ["send", null],
  ["refused", PAYLOAD],
  ["later", null],
  [null, PAYLOAD],
])("refuses the decision %s with the payload %j", async (decision, payload) => {
  await queue(["DK"]);
  const handle = await take();
  await expect(
    api.query("select alert_channel_approve($1,$2,$3)", [
      handle,
      decision,
      payload === null ? null : JSON.stringify(payload),
    ]),
  ).rejects.toMatchObject({ code: "22023" });
});

it("says nothing about an overtaken check whose values the channel was told", async () => {
  await queue(["DK"]);
  await send();
  const newer = randomUUID();
  await owner.query(
    "insert into catalog_sync(id,git_sha,status,started_at,finished_at) values($1,'test','passed',now()+interval '1 hour',now()+interval '1 hour')",
    [newer],
  );
  expect(await queue(["DK"])).toBe(false);
  expect(await notices()).toEqual([]);
  expect(await queue(["DK", "SE"])).toBe(false);
  expect(await notices()).toEqual([notice("not_reviewed")]);
  await owner.query("delete from catalog_sync where id=$1", [newer]);
});

it("queues nothing for a dataset with a row rule", async () => {
  await owner.query(
    `update catalog_node set attrs=jsonb_set(attrs,'{row_scoped}','true') where id='dataset:sales'`,
  );
  expect(await queue(["DK"])).toBe(false);
  expect(await events()).toEqual([]);
});

it.each([
  ["a withheld state", { withheld: true }],
  ["a value behind a policy tag", { unmasked_tags: ["pii"] }],
  ["a team's alert", { team_rule_id: randomUUID() }],
  ["no value over the limit", { over: [], over_count: 0 }],
  ["a key it does not know", { email: "person@example.com" }],
])("refuses %s", async (_, extra) => {
  await expect(queue(["DK"], extra)).rejects.toMatchObject({ code: "22023" });
});

it("refuses a metric outside the check, a personal alert's name form and a reference to a direct message", async () => {
  await expect(
    queue(["DK"], { metric: "finance.margin" }),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(queue(["DK"], {}, "Not A Name")).rejects.toMatchObject({
    code: "23514",
  });
  await queue(["DK"]);
  await send("ok", { channel: "D0123ABCD", ts: POSTED.ts });
  expect(await events()).toEqual([
    { sequence: 1, kind: "fired", status: "done", reason: "ok", thread: false },
  ]);
});

it("ends a lost send without repeating it, and tells the admins", async () => {
  await queue(["DK"]);
  const handle = await take();
  if (!handle) throw new Error("Missing claim");
  await approve(handle);
  await release(handle);
  await owner.query(
    "update alert_channel_event set attempted_at=now()-interval '2 minutes'",
  );
  expect(await take()).toBeUndefined();
  expect(await queue(["DK"])).toBe(false);
  expect(await notices()).toEqual([notice("sender_failed")]);
  await finish(handle, "ok", POSTED);
  expect((await events())[0]).toMatchObject({ reason: "sender_failed" });
});

it("tells the admins that a message the api never released was not sent, and queues it again", async () => {
  for (const end of [
    (handle: string) => finish(handle, "sender_failed"),
    async () => {
      await owner.query(
        "update alert_channel_event set attempted_at=now()-interval '2 minutes' where status='sending'",
      );
      expect(await take()).toBeUndefined();
    },
  ]) {
    await owner.query("delete from notification where kind='delivery'");
    expect(await queue(["DK"])).toBe(true);
    const handle = await take();
    if (!handle) throw new Error("Missing claim");
    await end(handle);
    expect((await events()).at(-1)).toMatchObject({ reason: "not_reviewed" });
    expect(await notices()).toEqual([notice("not_reviewed")]);
  }
  expect(await queue(["DK"])).toBe(true);
});

it("waits for a send that is ending before it decides what the next message is", async () => {
  await queue(["DK"]);
  const handle = await take();
  if (!handle) throw new Error("Missing claim");
  await approve(handle);
  await release(handle);
  await consumer.query("begin");
  let later: Promise<boolean | undefined>;
  try {
    await finish(handle, "ok", POSTED);
    later = queue(["DK", "SE"]);
    await expect
      .poll(
        async () =>
          (
            await api.query(
              "select from pg_stat_activity where wait_event_type='Lock' and query like '%alert_channel_queue%' and datname=current_database()",
            )
          ).rowCount,
      )
      .toBe(1);
  } finally {
    await consumer.query("commit");
  }
  expect(await later).toBe(true);
  expect(await events()).toMatchObject([
    { kind: "fired", status: "done" },
    { kind: "changed", status: "pending" },
  ]);
});

it("goes back without a trace of a channel", async () => {
  await withMigrationDatabase(
    "alert_channel_messages",
    "0147_alert_channel_reader",
    async ({ owner: database, migrateUp }) => {
      const definition = async () =>
        (
          await database.query<{ body: string }>(
            "select pg_get_functiondef('public.delivery_reconcile(text,text)'::regprocedure) as body",
          )
        ).rows[0]?.body;
      const run = async (file: string) => {
        const script = await readFile(`drizzle/${file}`, "utf8");
        for (const one of script.split("--> statement-breakpoint"))
          if (one.trim()) await database.query(one);
      };
      await migrateUp();
      const before = await definition();
      await run("0148_alert_channel_messages.sql");
      expect(await definition()).not.toBe(before);
      await database.query(
        `insert into "user"(id,name,email,provider) values('p','Person','person@example.com','google')`,
      );
      await database.query(
        `insert into notification(recipient_user_id,kind,rule,metric,period,"group",withheld,link)
          values('p','delivery','delivery:a','sales.margin','2026-11-02','{"alert":"a","channel":"b","reason":"network"}',false,'/catalog/metrics/sales/margin')`,
      );
      await run("down/0148_alert_channel_messages.sql");
      expect(await definition()).toBe(before);
      const left = await database.query(
        `select (select count(*)::int from notification) as notices,
          (select count(*)::int from pg_proc where proname like 'alert\\_channel\\_%') as functions,
          to_regclass('public.alert_channel_event') as "table"`,
      );
      expect(left.rows).toEqual([{ notices: 0, functions: 0, table: null }]);
    },
  );
});
