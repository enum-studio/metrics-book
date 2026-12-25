import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import pg from "pg";
import { afterAll, expect, it } from "vitest";
import { roleUrl, superuserUrl } from "../../test/database.js";
import { deployedConnections } from "../access/connection-origins.js";
import { loadPageCatalog } from "../access/page-catalog.js";
import { deliveryDeclaration } from "../services/delivery-configuration.js";
import { deployProjectConfiguration } from "./migrate.js";

const admin = new pg.Pool({ connectionString: superuserUrl() });
afterAll(() => admin.end());
const DIGEST = "a".repeat(64);
const OPERATION = "b".repeat(64);

async function transaction(work: (client: pg.PoolClient) => Promise<void>) {
  const client = await admin.connect();
  try {
    await client.query("begin");
    await client.query("delete from delivery_configuration");
    // Every count below is of this test's own rows.
    await client.query("delete from alert_message");
    await client.query(
      `insert into delivery_configuration(project_name,digest,action_bindings,channels)
       values('delivery_test',$1,$2,array['inbox'])`,
      [DIGEST, [`kept/crm/create_task/${OPERATION}`]],
    );
    // Whoever the sends below are for: a send leaves only for a person who
    // still holds the roles it was queued with.
    await client.query(
      `insert into "user"(id,name,email,provider,email_verified_at_sign_in)
       values('test','Test','sends@example.com','oidc',true)`,
    );
    await client.query(
      `insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at)
       values('sends@example.com','oidc','{admin}','fixture','test',now())`,
    );
    await work(client);
  } finally {
    await client.query("rollback");
    client.release();
  }
}
async function enqueue(client: pg.PoolClient, action: string, caller = "test") {
  await client.query("set local role api_rw");
  const result = await client.query<{ id: string }>(
    `select public.action_send_enqueue($1,'crm','create_task','42','{}','person',$4,
       array['admin'],'browser',null,null,$2,'shop','[]',$3,'shop.order','shop.order_id',array['shop'],now(),'{}',null,$5,null,false,null) as id`,
    [action, randomUUID(), OPERATION, caller, randomUUID()],
  );
  await client.query("reset role");
  const id = result.rows[0]?.id;
  if (!id) throw new Error("missing action");
  return id;
}

it("binds send lookup to caller identity and hides rows queued before scope existed", async () => {
  await transaction(async (client) => {
    const send = await enqueue(client, "scoped");
    const legacy = await client.query<{ id: string }>(
      `select public.action_send_enqueue('legacy','crm','create_task','43','{}','person','test',
         array['admin'],'browser',null,null,$1,'shop','[]',$2) as id`,
      [randomUUID(), OPERATION],
    );
    await client.query("set local role api_rw");
    const binding = (id: string, caller: string, kind: string, admin = false) =>
      client.query("select * from public.action_send_scope($1,$2,$3,$4)", [
        id,
        caller,
        kind,
        admin,
      ]);
    const expected = [
      {
        action: "scoped",
        connection: "crm",
        operation: "create_task",
        operation_digest: OPERATION,
        action_entity: "shop.order",
        entity_key: "42",
        key_dimension: "shop.order_id",
        required_datasets: ["shop"],
      },
    ];
    expect((await binding(send, "test", "person")).rows).toEqual([
      { ...expected[0], fields: {}, own: true },
    ]);
    // Another person's administrator sees the binding, never what was typed.
    expect((await binding(send, "someone_else", "person", true)).rows).toEqual([
      { ...expected[0], fields: null, own: false },
    ]);
    expect((await binding(send, "someone_else", "person")).rows).toEqual([]);
    expect((await binding(send, "test", "service_account")).rows).toEqual([]);
    expect((await binding(randomUUID(), "test", "person")).rows).toEqual([]);
    const id = legacy.rows[0]?.id;
    if (!id) throw new Error("Missing legacy send");
    expect((await binding(id, "test", "person", true)).rows).toEqual([]);
    const { rows } = await client.query(
      `select has_column_privilege('action_send','fields','select') as fields,
        has_column_privilege('action_send','entity_key','select') as entity_key,
        has_function_privilege('public.action_send_enqueue(text,text,text,text,jsonb,text,text,text[],text,text,text,uuid,text,jsonb,text)','execute') as legacy_enqueue,
        has_function_privilege('public.action_send_enqueue(text,text,text,text,jsonb,text,text,text[],text,text,text,uuid,text,jsonb,text,text,text,text[])','execute') as unpressed_enqueue,
        has_function_privilege('public.action_send_enqueue(text,text,text,text,jsonb,text,text,text[],text,text,text,uuid,text,jsonb,text,text,text,text[],timestamptz,jsonb,text)','execute') as released_enqueue,
        has_function_privilege('public.action_send_enqueue(text,text,text,text,jsonb,text,text,text[],text,text,text,uuid,text,jsonb,text,text,text,text[],timestamptz,jsonb,text,uuid,integer)','execute') as unasked_enqueue,
        has_function_privilege('public.action_send_enqueue(text,text,text,text,jsonb,text,text,text[],text,text,text,uuid,text,jsonb,text,text,text,text[],timestamptz,jsonb,text,uuid,integer,boolean)','execute') as unitless_enqueue`,
    );
    expect(rows).toEqual([
      {
        fields: false,
        entity_key: false,
        legacy_enqueue: false,
        unpressed_enqueue: false,
        released_enqueue: false,
        unasked_enqueue: false,
        unitless_enqueue: false,
      },
    ]);
  });
});
async function reconcile(
  client: pg.PoolClient,
  project = "delivery_test",
  digest = DIGEST,
) {
  await client.query("set local role api_rw");
  const result = await client.query<{ count: number }>(
    "select public.delivery_reconcile($1,$2) as count",
    [project, digest],
  );
  await client.query("reset role");
  return result.rows[0]?.count;
}
async function take(client: pg.PoolClient, id: string) {
  const { rows } = await client.query<{ body_digest: string }>(
    "select body_digest from action_send where id=$1",
    [id],
  );
  await client.query("set local role sync_grant_consumer");
  const result = await client.query<{ id: string | null }>(
    "select (public.action_send_take($1,'crm','create_task',$2,$3)).id as id",
    [id, rows[0]?.body_digest, OPERATION],
  );
  await client.query("reset role");
  return result.rows[0]?.id;
}

it("rejects stale releases and other projects, then cancels a removed last action without reissuing grants", async () => {
  await transaction(async (client) => {
    const removed = await enqueue(client, "removed");
    const kept = await enqueue(client, "kept");
    expect(await reconcile(client, "another_project")).toBe(0);
    expect(await reconcile(client, "delivery_test", "c".repeat(64))).toBe(0);
    expect(await reconcile(client)).toBe(1);
    expect(await take(client, removed)).toBeNull();
    expect(
      (
        await client.query(
          "select status,reason from action_send where id=$1",
          [removed],
        )
      ).rows,
    ).toEqual([{ status: "failed", reason: "connection_changed" }]);
    expect(
      (
        await client.query(
          "select consumed_at from action_send_grant where send_id=$1",
          [removed],
        )
      ).rows,
    ).toEqual([{ consumed_at: null }]);
    expect(
      (await client.query("select status from action_send where id=$1", [kept]))
        .rows,
    ).toEqual([{ status: "pending" }]);
    await client.query(
      "update delivery_configuration set action_bindings='{}'",
    );
    expect(await reconcile(client)).toBe(1);
    expect(await take(client, kept)).toBeNull();
    expect(await reconcile(client)).toBe(0);
  });
});

it("ends one that waits when it is due or its time is over, and leaves the rest waiting", async () => {
  await transaction(async (client) => {
    const waiting = async (action: string, gone: number) => {
      const id = await enqueue(client, action);
      expect(await take(client, id)).toBe(id);
      await client.query("set local role sync_grant_consumer");
      await client.query(
        `select public.action_send_wait($1,5,600,3,'{"job":1}',0,0,false,'{"calls":[]}')`,
        [id],
      );
      await client.query("reset role");
      await client.query(
        `update action_send set requested_at=requested_at-d,started_at=started_at-d,wakes_at=wakes_at-d,
           waits_until=waits_until-d from (select make_interval(secs=>$2) as d) gone where id=$1`,
        [id, gone],
      );
      return id;
    };
    const ids = [
      await waiting("kept", 0),
      await waiting("kept", 30),
      await waiting("kept", 601),
      // Its action is gone. It ends at its next wake, as with a lane that runs.
      await waiting("removed", 0),
      await waiting("removed", 30),
    ];
    expect(await reconcile(client)).toBe(2);
    const { rows } = await client.query<{ id: string }>(
      "select id,status,reason from action_send",
    );
    const ends = new Map(rows.map(({ id, ...end }) => [id, end]));
    expect(ids.map((id) => ends.get(id))).toEqual([
      { status: "waiting", reason: null },
      { status: "waiting", reason: null },
      { status: "failed", reason: "wait_over" },
      { status: "waiting", reason: null },
      { status: "failed", reason: "connection_changed" },
    ]);
    // A lost run is counted from its wake, never from the first run.
    await client.query(
      `update action_send set status='sending',woken_at=clock_timestamp(),
         started_at=started_at-interval '5 minutes',requested_at=requested_at-interval '5 minutes' where id=$1`,
      [ids[1]],
    );
    expect(await reconcile(client)).toBe(0);
    await client.query(
      "update action_send set woken_at=clock_timestamp()-interval '61 seconds' where id=$1",
      [ids[1]],
    );
    expect(await reconcile(client)).toBe(1);
  });
});

it("deletes what was kept to continue with once a day is over or the action is another one", async () => {
  await transaction(async (client) => {
    const stopped = async (action: string, hours: number) => {
      const id = await enqueue(client, action);
      expect(await take(client, id)).toBe(id);
      await client.query("set local role sync_grant_consumer");
      await client.query(
        `select public.action_send_finish_kept($1,'{"job":1}',true,'{"calls":[{"status":201,"write":true}]}')`,
        [id],
      );
      await client.query("reset role");
      await client.query(
        `update action_send set requested_at=requested_at-d,started_at=started_at-d,finished_at=finished_at-d,
           continue_until=continue_until-d from (select make_interval(hours=>$2) as d) gone where id=$1`,
        [id, hours],
      );
      await client.query(
        `insert into action_send_row(send_id,columns) values($1,'{"shop.price":"1"}')`,
        [id],
      );
      return id;
    };
    const over = async (digest = DIGEST) => {
      await client.query("set local role api_rw");
      const { rows } = await client.query<{ gone: number }>(
        "select public.action_send_continue_over('delivery_test',$1) as gone",
        [digest],
      );
      await client.query("reset role");
      return rows[0]?.gone;
    };
    const left = async () =>
      (
        await client.query<{ send_id: string }>(
          "select send_id from action_send_wait join action_send_row using(send_id) order by send_id",
        )
      ).rows.map(({ send_id }) => send_id);
    const fresh = await stopped("kept", 23);
    await stopped("kept", 24);
    const removed = await stopped("removed", 0);
    // An api of another version says nothing of the actions, and time still counts.
    expect(await over("f".repeat(64))).toBe(1);
    expect(await left()).toEqual([fresh, removed].sort());
    expect(await over()).toBe(1);
    expect(await left()).toEqual([fresh]);
    // A change back brings nothing back.
    await client.query(
      "update delivery_configuration set action_bindings=action_bindings||$1::text[]",
      [[`removed/crm/create_task/${OPERATION}`]],
    );
    expect(await over()).toBe(0);
    const { rows } = await client.query(
      "select public.action_send_continue_problem($1,'test','person') as problem",
      [removed],
    );
    expect(rows).toEqual([{ problem: "nothing" }]);
  });
});

it("preserves fresh in-flight work and consumed grants while expiring old pending and abandoned sends", async () => {
  await transaction(async (client) => {
    const fresh = await enqueue(client, "removed");
    const stale = await enqueue(client, "removed");
    const expired = await enqueue(client, "kept");
    expect(await take(client, fresh)).toBe(fresh);
    await client.query(
      "update action_send set requested_at=clock_timestamp()-interval '3 minutes' where id=$1",
      [stale],
    );
    expect(await take(client, stale)).toBe(stale);
    await client.query(
      "update action_send set started_at=clock_timestamp()-interval '2 minutes' where id=$1",
      [stale],
    );
    await client.query(
      "update action_send_grant set issued_at=clock_timestamp()-interval '2 minutes',expires_at=clock_timestamp()-interval '1 minute' where send_id=$1",
      [expired],
    );
    const before = (
      await client.query(
        "select send_id,consumed_at from action_send_grant where send_id=any($1) order by send_id",
        [[fresh, stale]],
      )
    ).rows;
    expect(await reconcile(client)).toBe(2);
    expect(
      (
        await client.query(
          "select status,reason from action_send where id=$1",
          [fresh],
        )
      ).rows,
    ).toEqual([{ status: "sending", reason: null }]);
    expect(
      (
        await client.query(
          "select status,reason from action_send where id=$1",
          [stale],
        )
      ).rows,
    ).toEqual([{ status: "failed", reason: "sender_failed" }]);
    expect(
      (
        await client.query(
          "select status,reason from action_send where id=$1",
          [expired],
        )
      ).rows,
    ).toEqual([{ status: "failed", reason: "grant_expired" }]);
    expect(
      (
        await client.query(
          "select send_id,consumed_at from action_send_grant where send_id=any($1) order by send_id",
          [[fresh, stale]],
        )
      ).rows,
    ).toEqual(before);
    expect(await take(client, stale)).toBeNull();
    await client.query("set local role sync_grant_consumer");
    await client.query("select public.action_send_finish($1,'done',null)", [
      fresh,
    ]);
    await client.query("reset role");
    expect(
      (
        await client.query("select status from action_send where id=$1", [
          fresh,
        ])
      ).rows,
    ).toEqual([{ status: "done" }]);
  });
});

it("cancels disabled notification channels without a sender and preserves fresh attempts", async () => {
  await transaction(async (client) => {
    const person = randomUUID();
    await client.query(
      `insert into "user"(id,name,email,provider) values($1,'Delivery test',$2,'oidc')`,
      [person, `${person}@example.com`],
    );
    const { rows } = await client.query<{ id: string }>(
      `insert into notification(recipient_user_id,rule,severity,metric,period,"group",withheld,link)
       values($1,'test','warning','shop.sales','2026-11-01','{}',true,'/catalog/metrics/shop/sales') returning id`,
      [person],
    );
    const id = rows[0]?.id;
    await client.query(
      `insert into notification_delivery(notification_id,channel,due_at,batch_key,status,attempted_at)
      values($1,'email',now(),'test','pending',null),($1,'slack',now(),'test','sending',clock_timestamp())`,
      [id],
    );
    expect(await reconcile(client)).toBe(1);
    expect(
      (
        await client.query(
          "select channel,status,reason from notification_delivery where notification_id=$1 order by channel",
          [id],
        )
      ).rows,
    ).toEqual([
      { channel: "email", status: "failed", reason: "channel_disabled" },
      { channel: "slack", status: "sending", reason: null },
    ]);
    await client.query(
      "update notification_delivery set attempted_at=clock_timestamp()-interval '2 minutes' where notification_id=$1 and channel='slack'",
      [id],
    );
    expect(await reconcile(client)).toBe(1);
    expect(
      (
        await client.query(
          "select reason from notification_delivery where notification_id=$1 and channel='slack'",
          [id],
        )
      ).rows,
    ).toEqual([{ reason: "sender_failed" }]);
  });
});

it("ends alert messages on a disabled channel and abandoned sends, clears their text and expires old messages without a sender", async () => {
  await transaction(async (client) => {
    const person = randomUUID();
    await client.query(
      `insert into "user"(id,name,email,provider) values($1,'Delivery test',$2,'oidc')`,
      [person, `${person}@example.com`],
    );
    await client.query("update delivery_configuration set channels='{email}'");
    const message = async (rule: string, channel: string, ages = [0, 0]) =>
      (
        await client.query<{ id: string }>(
          `insert into alert_message(recipient_user_id,channel,rule,period,created_at)
            values($1,$2,$3,(now() at time zone 'UTC')::date-$4::int,now()-make_interval(days=>$5::int)) returning id`,
          [person, channel, rule, ...ages],
        )
      ).rows[0]?.id;
    const event = async (
      rule: string,
      channel: string,
      seconds: number | null,
    ) =>
      client.query(
        `insert into alert_message_event(message_id,sequence,recipient_user_id,channel,rule,kind,due_at,state,
            status,attempted_at,handle,outcome,payload,released_at)
          select $1,1,$2,$3,$4,'fired',now(),'{}',case when $5::int is null then 'pending' else 'sending' end,
            at,case when at is not null then gen_random_uuid() end,case when at is not null then 'send' end,
            case when at is not null then '{"subject":"s","text":"t","html":"h"}'::jsonb end,at
            from (select clock_timestamp()-make_interval(secs=>$5::int) as at) t`,
        [await message(rule, channel), person, channel, rule, seconds],
      );
    await event("off", "slack", null);
    await event("on", "email", null);
    await event("fresh", "email", 5);
    await event("abandoned", "email", 61);
    // Expired, the last day kept, and an old period whose message is new.
    await message("expired", "email", [91, 91]);
    await message("last_day", "email", [90, 91]);
    await message("new_for_old", "email", [400, 1]);
    expect(await reconcile(client, "another_project")).toBe(0);
    expect(await reconcile(client)).toBe(3);
    expect(
      (
        await client.query(
          `select rule,status,reason,payload is not null as payload from alert_message_event
            where recipient_user_id=$1 order by rule`,
          [person],
        )
      ).rows,
    ).toEqual([
      {
        rule: "abandoned",
        status: "failed",
        reason: "sender_failed",
        payload: false,
      },
      { rule: "fresh", status: "sending", reason: null, payload: true },
      {
        rule: "off",
        status: "failed",
        reason: "channel_disabled",
        payload: false,
      },
      { rule: "on", status: "pending", reason: null, payload: false },
    ]);
    expect(
      (
        await client.query<{ rule: string }>(
          "select rule from alert_message where recipient_user_id=$1 order by rule",
          [person],
        )
      ).rows.map(({ rule }) => rule),
    ).toEqual(["abandoned", "fresh", "last_day", "new_for_old", "off", "on"]);
    // A message goes with its events.
    await client.query(
      "update alert_message set period=period-91,created_at=created_at-interval '91 days' where recipient_user_id=$1 and rule='off'",
      [person],
    );
    expect(await reconcile(client)).toBe(1);
    expect(
      (
        await client.query(
          "select from alert_message_event where recipient_user_id=$1 and rule='off'",
          [person],
        )
      ).rowCount,
    ).toBe(0);
  });
});

it("ends channel messages of a Slack that is off and abandoned sends, and expires old ones", async () => {
  await transaction(async (client) => {
    const admin = randomUUID();
    await client.query(
      `insert into "user"(id,name,email,provider,email_verified_at_sign_in) values($1,'Delivery admin',$2,'dev',true)`,
      [admin, `${admin}@example.com`],
    );
    await client.query(
      "insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at) values($1,'dev','{admin}','test',$2,now())",
      [`${admin}@example.com`, admin],
    );
    const event = (rule: string, seconds: number | null, hours = 0, days = 0) =>
      client.query(
        `insert into alert_channel_event(channel,rule,period,sequence,kind,state,status,attempted_at,released_at,handle,created_at)
          select 'leadership',$1,(now() at time zone 'UTC')::date-$4::int,1,'fired','{"metric":"sales.margin"}',
            case when at is null then 'pending' else 'sending' end,at,case when $1<>'unreleased' then at end,
            case when at is not null then gen_random_uuid() end,now()-make_interval(days=>$4::int,hours=>$3::int)
            from (select clock_timestamp()-make_interval(secs=>$2::int) as at) t`,
        [rule, seconds, hours, days],
      );
    const left = async () =>
      (
        await client.query<Record<string, string | null>>(
          "select rule,status,reason from alert_channel_event order by rule",
        )
      ).rows;
    await client.query(
      "update delivery_configuration set channels='{email,slack}'",
    );
    await event("abandoned", 61);
    await event("old", null, 0, 91);
    await event("fresh", 5);
    await event("unreleased", 61);
    await event("waiting", null, 1);
    await event("waits_too_long", null, 49);
    await reconcile(client);
    const kept = [
      { rule: "abandoned", status: "failed", reason: "sender_failed" },
      { rule: "fresh", status: "sending", reason: null },
      { rule: "unreleased", status: "failed", reason: "not_reviewed" },
      { rule: "waiting", status: "pending", reason: null },
      { rule: "waits_too_long", status: "failed", reason: "expired" },
    ];
    expect(await left()).toEqual(kept);
    await client.query("update delivery_configuration set channels='{email}'");
    await reconcile(client);
    expect(await left()).toEqual(
      kept.map((each) =>
        each.rule === "waiting"
          ? { ...each, status: "failed", reason: "channel_disabled" }
          : each,
      ),
    );
    // Turning Slack off is a choice. The others are told to each admin.
    expect(
      (
        await client.query(
          `select "group"->>'alert' as alert,"group"->>'reason' as reason from notification where recipient_user_id=$1 order by 1`,
          [admin],
        )
      ).rows,
    ).toEqual([
      { alert: "abandoned", reason: "sender_failed" },
      { alert: "old", reason: "expired" },
      { alert: "unreleased", reason: "not_reviewed" },
      { alert: "waits_too_long", reason: "expired" },
    ]);
  });
});

it("lets a channel message that was lost before its release go again, and ends one lost after it", async () => {
  await transaction(async (client) => {
    const generation = randomUUID();
    await client.query(
      "insert into catalog_sync(id,git_sha,status,started_at,finished_at) values($1,'test','passed',now()+interval '1 day',now()+interval '1 day')",
      [generation],
    );
    await client.query(`insert into catalog_node(id,kind,layer,name,dataset,datasets,attrs) values
      ('dataset:lost_sends','dataset','semantic','lost_sends','lost_sends','{lost_sends}',jsonb_build_object('semantic_source_digest',repeat('a',64))),
      ('metric:lost_sends.margin','metric','semantic','margin','lost_sends','{lost_sends}','{}')`);
    await client.query(
      "update delivery_configuration set channels='{email,slack}'",
    );
    await client.query(
      `insert into alert_channel_event(channel,rule,period,sequence,kind,state,status,attempted_at,released_at,handle)
        select 'leadership',rule,current_date,1,'fired',jsonb_build_object('metric','lost_sends.margin',
            'catalog_sync_id',$1::text,'semantic_source_digest',repeat('a',64)),
          'sending',now()-interval '61 seconds',case when rule='released' then now()-interval '61 seconds' end,gen_random_uuid()
          from unnest(array['released','unreleased']) rule`,
      [generation],
    );
    await reconcile(client);
    const { rows } = await client.query(
      "select rule,status,reason,tries,not_before>now() as waits,handle from alert_channel_event order by rule",
    );
    expect(rows).toEqual([
      {
        rule: "released",
        status: "failed",
        reason: "sender_failed",
        tries: 0,
        waits: null,
        handle: expect.any(String) as string,
      },
      {
        rule: "unreleased",
        status: "pending",
        reason: null,
        tries: 1,
        waits: true,
        handle: null,
      },
    ]);
  });
});

it("bounds one pass to 100 actions and keeps the remaining rows pending for the next pass", async () => {
  await transaction(async (client) => {
    // One caller has at most 20 waiting, so these are of several.
    for (let index = 0; index < 101; index++)
      await enqueue(client, "removed", `caller_${String(index % 6)}`);
    expect(await reconcile(client)).toBe(100);
    expect(await reconcile(client)).toBe(1);
    expect(await reconcile(client)).toBe(0);
  });
});

/** Runs work on a database without a configuration, and puts back the one it had. */
async function undeployed(work: (client: pg.PoolClient) => Promise<void>) {
  const client = await admin.connect();
  const original = (await client.query("select * from delivery_configuration"))
    .rows;
  try {
    await client.query("delete from delivery_configuration");
    await work(client);
  } finally {
    await client.query("delete from delivery_configuration");
    await client.query(
      "insert into delivery_configuration select * from jsonb_populate_recordset(null::delivery_configuration,$1)",
      [JSON.stringify(original)],
    );
    client.release();
  }
}

it("deploys cancellation authority atomically and refuses a different project's identity", async () => {
  await undeployed(async (client) => {
    const configuration = {
      project: "delivery_test",
      digest: DIGEST,
      actions: [],
      channels: ["inbox"],
    };
    await deployProjectConfiguration(
      roleUrl("migrator"),
      { record_types: [] },
      configuration,
    );
    await expect(
      deployProjectConfiguration(
        roleUrl("migrator"),
        { record_types: [] },
        { ...configuration, project: "intruder", digest: "c".repeat(64) },
      ),
    ).rejects.toThrow("delivery.project_mismatch");
    expect(
      (
        await client.query(
          "select project_name,digest from delivery_configuration",
        )
      ).rows,
    ).toEqual([{ project_name: "delivery_test", digest: DIGEST }]);
  });
});

it("deploys the bindings of the origins that CONNECTION_ORIGINS gives, as the api binds a send", async () => {
  const api = resolve(import.meta.dirname, "../..");
  const state = resolve(api, "../../.metrics_book/state");
  mkdirSync(state, { recursive: true });
  const root = mkdtempSync(join(state, "migrate-origins-"));
  const action = {
    name: "create_task",
    label: "Create a task",
    entity: "shop.order",
    fields: [],
    roles: ["viewer"],
    target: { connection: "crm", operation: "create_task" },
  };
  const connection = {
    name: "crm",
    kind: "http",
    origin: "https://crm.example.com",
    secret_names: ["CONNECTION__CRM__TOKEN"],
    allow: [{ operation: "create_task", method: "POST", path: "/tasks" }],
  };
  try {
    writeFileSync(join(root, "stack.yml"), "name: delivery_test\n");
    mkdirSync(join(root, "catalog"));
    writeFileSync(
      join(root, "catalog/pages.json"),
      JSON.stringify({
        shell: { groups: [], filters: [], exports: ["present"], csv: true },
        pages: [],
        actions: [action],
        record_types: [],
        connections: [connection],
        alert_rules: [],
      }),
    );
    const files = loadPageCatalog(root);
    await undeployed(async (client) => {
      const deployed: string[][] = [];
      for (const origins of ["", "crm=https://crm.staging.example.com"]) {
        // The command itself, since it is what reads the variable.
        const run = spawnSync(
          process.execPath,
          ["--import", "tsx", "src/db/migrate.ts"],
          {
            cwd: api,
            encoding: "utf8",
            env: {
              PATH: process.env.PATH,
              MIGRATOR_DATABASE_URL: roleUrl("migrator"),
              DATABASE_ALLOWED_HOSTS: new URL(roleUrl("migrator")).hostname,
              PROJECT_ROOT: root,
              CONNECTION_ORIGINS: origins,
            },
          },
        );
        expect(run.status, run.stderr).toBe(0);
        const { rows } = await client.query<{ action_bindings: string[] }>(
          "select action_bindings from delivery_configuration",
        );
        const bound = rows[0]?.action_bindings ?? [];
        expect(bound).toEqual(
          deliveryDeclaration(
            "delivery_test",
            {
              actions: files.actions,
              connections: deployedConnections(files.connections, origins),
            },
            [],
          ).actions,
        );
        deployed.push(bound);
      }
      expect(deployed[0]).toHaveLength(1);
      expect(deployed[1]).not.toEqual(deployed[0]);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);
