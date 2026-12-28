import { DEFAULT_UI } from "../services/ui.js";
import { startCerbosPolicy } from "../../test/cerbos-policy.js";
import { createAuthorizer } from "../access/authorize.js";
import { datasetAttributes } from "../../test/project-catalog.js";
import pg from "pg";
import { z } from "zod";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  BASE,
  build,
  from,
  migrator,
  pool,
  signIn,
  withApiKeys,
} from "../../test/service-account.js";
import { roleUrl } from "../../test/database.js";
import { decodeJwt } from "jose";
import {
  auth as mcpAuth,
  connect,
  json,
  MCP,
  mcp,
  register,
  send,
  signIn as mcpSignIn,
} from "../../test/mcp-harness.js";
import { logger } from "../../test/log-sink.js";
import { grantTimes } from "../../test/grant-times.js";
import { createApp } from "../app.js";
import { apiKeyRuntime } from "../auth/api-keys.js";
import type { CatalogAlertRule } from "../access/page-catalog.js";
import { createAuditLog } from "../audit/audit-log.js";
import { channelStates } from "../services/channel-states.js";
import { createNotificationSettings } from "../services/notification-settings.js";
import { createCatalogService } from "../services/catalog.js";
import { createPersonalAlerts } from "../services/personal-alerts.js";
import { createReportService } from "../services/reports.js";
const firstRule: CatalogAlertRule = {
  name: "notification_orders",
  metric: { dataset: "notification_visible", metric: "orders" },
  severity: "warning",
  grain: "day",
  when: { below: 3 },
  notify: ["viewer"],
};
const secondRule: CatalogAlertRule = {
  ...firstRule,
  name: "notification_returns",
  metric: { dataset: "notification_visible", metric: "returns" },
  grain: "week",
  when: { change: "+10%", against: "prior_year" },
};
const privateRule: CatalogAlertRule = {
  ...firstRule,
  name: "notification_private",
  metric: { dataset: "notification_visible", metric: "private" },
};
const gitSha = "notification-settings-test";
const datasets = {
  names: () => ["notification_visible", "notification_restricted"],
  attributes: (name: string) =>
    Promise.resolve(
      datasetAttributes(
        name.endsWith("_restricted") ? ["domain:finance"] : ["domain:sales"],
      ),
    ),
};
const policy = startCerbosPolicy({});
const authorizer = createAuthorizer(policy.url);
const built = build([]);
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const audit = createAuditLog(auditPool, pool);
const reports = createReportService({
  ui: DEFAULT_UI,
  pool,
  authorizer,
  audit,
  catalog: datasets,
  reports: new Map(),
  projectRoot: process.cwd(),
});
const catalog = createCatalogService({
  commit: "0000000000000000000000000000000000000000",
  pool,
  authorizer,
  audit,
  catalog: datasets,
  reports,
});
const settingsService = createNotificationSettings(
  pool,
  audit,
  ["inbox", "email"],
  {
    rules: [firstRule, secondRule, privateRule],
    gitSha,
    datasets,
    authorizer,
    catalog,
  },
);
/** The next look-up of an address is over the caller's allowance. */
let spent = false;
/** Who each look-up was counted for, and what it took. */
const reserved: unknown[][] = [];
const personal = createPersonalAlerts({
  pool,
  authorizer,
  limiter: {
    reserve: (principal, bucket, cost) => {
      reserved.push([principal.id, bucket, cost]);
      const refused = spent;
      spent = false;
      return Promise.resolve(
        refused ? { allowed: false, retryAfter: 7 } : { allowed: true },
      );
    },
  },
  gitSha,
  audit,
  datasets,
  available: ["inbox", "email"],
  weekStarts: "monday",
  catalog,
});
const app = createApp({
  pool,
  auth: built.auth,
  logger,
  gitSha,
  notificationSettings: settingsService,
  personalAlerts: personal,
});
beforeAll(async () => {
  await migrator.query(
    "insert into catalog_sync(git_sha,status,finished_at) values($1,'passed',clock_timestamp())",
    [gitSha],
  );
  await migrator.query(
    `insert into catalog_node(id,kind,layer,name,dataset,datasets,attrs)
       select 'dataset:'||p.name,'dataset','semantic',p.name,p.name,array[p.name],
       jsonb_build_object('semantic_source_digest',repeat('a',64),'row_scoped',false,'tags',p.tags)
       from (values ('notification_visible',array['domain:sales']),('notification_restricted',array['domain:finance'])) as p(name,tags)`,
  );
  await migrator.query(
    `insert into catalog_node(id,kind,layer,name,dataset,datasets)
       select 'metric:notification_visible.'||p.name,'metric','semantic',p.name,'notification_visible',p.datasets
       from (values ('orders',array['notification_visible']),('returns',array['notification_visible']),
       ('private',array['notification_visible','notification_restricted'])) as p(name,datasets)`,
  );
  await migrator.query(
    `update catalog_node set attrs=jsonb_build_object('values',$1::jsonb)
     where id='metric:notification_visible.orders'`,
    [
      JSON.stringify({
        date: "calendar_date",
        period: "28d",
        periods: ["28d"],
        compare: "none",
        grain: "day",
        breakdowns: {},
        breakdown: "none",
      }),
    ],
  );
});
afterAll(async () => {
  await migrator.query("delete from catalog_node where dataset = any($1)", [
    datasets.names(),
  ]);
  await migrator.query("delete from catalog_sync where git_sha=$1", [gitSha]);
  await auditPool.end();
  policy.close();
});
const path = "/api/v1/me/notification-settings";
const input = {
  channels: ["inbox", "email"],
  timezone: "Europe/Copenhagen",
  quiet_start: "22:00",
  quiet_end: "07:00",
  digest: "daily",
  digest_hour: 8,
};
it("requires a credential for reads and writes", async () => {
  expect((await from(app, path)).status).toBe(401);
  expect(
    (
      await from(app, path, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      })
    ).status,
  ).toBe(401);
});
it("reads and changes only the authenticated person's settings", async () => {
  const cookie = await signIn(built, ["viewer"]);
  const other = await signIn(built, ["viewer"]);
  const headers = { cookie, origin: BASE, "content-type": "application/json" };
  const session = await built.auth.api.getSession({
    headers: new Headers({ cookie }),
  });
  if (!session) throw new Error("Missing person");
  const principal = {
    kind: "person" as const,
    id: session.user.id,
    roles: ["viewer"],
    attributes: {},
    via: "api" as const,
    client_id: "mb-cli",
    // What an mb sign-in carries: an OAuth token of the mb-cli client.
    connection: {
      kind: "oauth" as const,
      id: "mb-cli",
      sessionId: session.session.id,
      ...grantTimes(3_600_000),
    },
  };
  expect(
    await settingsService.get(principal, crypto.randomUUID()),
  ).toMatchObject({ channels: ["inbox"] });
  await expect(
    settingsService.get(
      { ...principal, client_id: "another-app" },
      crypto.randomUUID(),
    ),
  ).rejects.toMatchObject({ status: 403 });
  // The client id alone is not mb: the token must be the mb-cli client's.
  await expect(
    settingsService.get(
      {
        ...principal,
        connection: { ...principal.connection, id: "another-app" },
      },
      crypto.randomUUID(),
    ),
  ).rejects.toMatchObject({ status: 403 });

  expect(
    (
      await from(app, path, {
        method: "PUT",
        headers,
        body: JSON.stringify(input),
      })
    ).status,
  ).toBe(200);
  expect(await (await from(app, path, { headers })).json()).toMatchObject(
    input,
  );
  expect(
    await (await from(app, path, { headers: { cookie: other } })).json(),
  ).toMatchObject({ channels: ["inbox"], timezone: "UTC", digest: "off" });
  expect(
    (await from(app, path + "?user_id=someone_else", { headers })).status,
  ).toBe(400);
  expect(
    (
      await from(app, path, {
        method: "PUT",
        headers,
        body: JSON.stringify({ ...input, user_id: "someone_else" }),
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await from(app, path, {
        method: "PUT",
        headers,
        body: JSON.stringify({ ...input, channels: ["slack"] }),
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await from(app, path, {
        method: "PUT",
        headers,
        body: JSON.stringify({ ...input, timezone: "missing_zone" }),
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await from(app, path, {
        method: "PUT",
        headers: { ...headers, origin: "https://attacker.example" },
        body: JSON.stringify(input),
      })
    ).status,
  ).toBe(403);
});
it("allows per-rule channel patches and masks choices for a rule with a denied source", async () => {
  const cookie = await signIn(built, ["viewer"]);
  const headers = { cookie, origin: BASE, "content-type": "application/json" };
  const get = () => from(app, path, { headers });
  const put = (update: Record<string, unknown>) =>
    from(app, path, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        timezone: "UTC",
        quiet_start: null,
        quiet_end: null,
        digest: "off",
        digest_hour: 8,
        ...update,
      }),
    });
  const session = await built.auth.api.getSession({
    headers: new Headers({ cookie }),
  });
  if (!session) throw new Error("Missing person");
  await migrator.query(
    "insert into notification_setting(user_id,channels,rule_channels) values($1,$2,$3)",
    [
      session.user.id,
      ["slack"],
      {
        [firstRule.name]: ["slack"],
        [privateRule.name]: ["email"],
      },
    ],
  );
  const settings = (await (await get()).json()) as { rules: unknown };
  expect(settings.rules).toEqual([
    {
      name: firstRule.name,
      file: `alerts/${firstRule.name}.yml`,
      metric: "notification_visible.orders",
      severity: "warning",
      grain: "day",
      when: { below: 3 },
      max_messages: null,
    },
    {
      name: secondRule.name,
      file: `alerts/${secondRule.name}.yml`,
      metric: "notification_visible.returns",
      severity: "warning",
      grain: "week",
      when: { change: "+10%", against: "prior_year" },
      max_messages: null,
    },
  ]);
  expect(settings).toMatchObject({
    channels: [],
    rule_channels: { [firstRule.name]: [] },
  });
  expect(
    await (
      await put({
        rule_channels: { [firstRule.name]: ["email"], [secondRule.name]: [] },
      })
    ).json(),
  ).toMatchObject({
    channels: [],
    rule_channels: { [firstRule.name]: ["email"], [secondRule.name]: [] },
  });
  const refused = await put({ rule_channels: { [privateRule.name]: [] } });
  const missing = await put({ rule_channels: { missing_rule: [] } });
  expect(refused.status).toBe(400);
  expect(missing.status).toBe(400);
  expect(await refused.json()).toEqual(await missing.json());
  expect(
    (await put({ rule_channels: { [firstRule.name]: ["slack"] } })).status,
  ).toBe(400);

  const stored = () =>
    migrator.query(
      "select channels,rule_channels from notification_setting where user_id=$1",
      [session.user.id],
    );
  expect((await stored()).rows).toEqual([
    {
      channels: ["slack"],
      rule_channels: {
        [firstRule.name]: ["email", "slack"],
        [secondRule.name]: [],
        [privateRule.name]: ["email"],
      },
    },
  ]);
  expect(
    await (
      await put({ channels: [], rule_channels: { [firstRule.name]: null } })
    ).json(),
  ).toMatchObject({ channels: [], rule_channels: { [secondRule.name]: [] } });
  expect((await stored()).rows).toEqual([
    {
      channels: [],
      rule_channels: {
        [secondRule.name]: [],
        [privateRule.name]: ["email"],
      },
    },
  ]);

  const concurrent = await Promise.all([
    put({ rule_channels: { [firstRule.name]: ["email"] } }),
    put({ rule_channels: { [secondRule.name]: ["inbox"] } }),
  ]);
  expect(concurrent.map(({ status }) => status)).toEqual([200, 200]);
  expect(await (await get()).json()).toMatchObject({
    rule_channels: {
      [firstRule.name]: ["email"],
      [secondRule.name]: ["inbox"],
    },
  });
});
it("defers overnight quiet hours in the person's zone and folds a daily digest", async () => {
  const cookie = await signIn(built, ["viewer"]);
  const session = await built.auth.api.getSession({
    headers: new Headers({ cookie }),
  });
  if (!session) throw new Error("Missing person");
  await from(app, path, {
    method: "PUT",
    headers: { cookie, origin: BASE, "content-type": "application/json" },
    body: JSON.stringify({ ...input, digest: "off" }),
  });
  const due = await migrator.query<{ due: Date }>(
    "select public.notification_due(s,'2026-11-25T22:00:00Z') as due from notification_setting s where user_id=$1",
    [session.user.id],
  );
  expect(due.rows[0]?.due.toISOString()).toBe("2026-11-26T06:00:00.000Z");
  await migrator.query(
    "update notification_setting set digest='daily',digest_hour=6 where user_id=$1",
    [session.user.id],
  );
  const digest = await migrator.query<{ due: Date }>(
    "select public.notification_due(s,'2026-11-25T12:00:00Z') as due from notification_setting s where user_id=$1",
    [session.user.id],
  );
  expect(digest.rows[0]?.due.toISOString()).toBe("2026-11-26T06:00:00.000Z");
  for (const rule of ["one", "two"]) {
    const inserted = await migrator.query<{ id: string }>(
      `insert into notification(recipient_user_id,rule,severity,metric,period,"group",withheld,link)
      values($1,$2,'warning','shop.sales','2026-11-01','{}',true,'/catalog/metrics/shop/sales') returning id`,
      [session.user.id, rule],
    );
    await migrator.query(
      "select public.notification_queue($1,array['email'])",
      [inserted.rows[0]?.id],
    );
  }
  const batches = await migrator.query<{ count: number; batches: number }>(
    `select count(*)::int as count,count(distinct batch_key)::int as batches from notification_delivery d join notification n on n.id=d.notification_id where n.recipient_user_id=$1 and d.channel='email'`,
    [session.user.id],
  );
  expect(batches.rows[0]).toEqual({ count: 2, batches: 1 });
});

it.each(["done", "failed", "sending"] as const)(
  "folds outage backlog and consumes the local daily slot after %s",
  async (status) => {
    const cookie = await signIn(built, ["viewer"]);
    const session = await built.auth.api.getSession({
      headers: new Headers({ cookie }),
    });
    if (!session) throw new Error("Missing person");
    const client = await migrator.connect();
    try {
      await client.query("begin");
      // The shared fixture has other people's pending notifications. Isolate
      // this transaction's due work without changing their committed state.
      await client.query(
        "update notification_delivery set due_at=clock_timestamp()+interval '1 year' where status='pending'",
      );
      await client.query(
        `insert into notification_setting(user_id,channels,timezone,digest,digest_hour)
         values($1,array['email'],'Pacific/Kiritimati','daily',8)`,
        [session.user.id],
      );
      const enqueue = async (rule: string, days: number) => {
        const inserted = await client.query<{ id: string }>(
          `insert into notification(recipient_user_id,rule,severity,metric,period,"group",withheld,link)
           values($1,$2,'warning','shop.sales','2026-11-01','{}',true,'/catalog/metrics/shop/sales') returning id`,
          [session.user.id, rule],
        );
        const id = inserted.rows[0]?.id;
        if (!id) throw new Error("Missing notification");
        await client.query(
          "select public.notification_queue($1,array['email'])",
          [id],
        );
        await client.query(
          `update notification_delivery set due_at=clock_timestamp()-make_interval(days=>$2),
           batch_key=((clock_timestamp() at time zone 'Pacific/Kiritimati')::date-$2)::text
           where notification_id=$1`,
          [id, days],
        );
        return id;
      };
      const backlog = [
        await enqueue("outage_one", 3),
        await enqueue("outage_two", 2),
        await enqueue("outage_three", 1),
      ];
      const future = await enqueue("future", -2);
      const take = async () =>
        (
          await client.query<{
            batch: { batch_id: string; count: number } | null;
          }>("select public.notification_delivery_take() as batch")
        ).rows[0]?.batch;
      const batch = await take();
      expect(batch?.batch_id).toBeTypeOf("string");
      expect(batch?.count).toBe(3);
      const claimed = await client.query<{ today: boolean; count: number }>(
        `select bool_and(batch_key=(attempted_at at time zone 'Pacific/Kiritimati')::date::text) as today,
         count(*)::int as count from notification_delivery where notification_id=any($1) and batch_id=$2 and status='sending'`,
        [backlog, batch?.batch_id],
      );
      expect(claimed.rows[0]).toEqual({ today: true, count: 3 });
      if (status !== "sending") {
        await client.query(
          "select public.notification_delivery_finish($1,$2)",
          [batch?.batch_id, status === "done" ? "ok" : "timeout"],
        );
      }
      const later = await enqueue("arrived_later", 1);
      expect(await take()).toBeNull();
      const deferred = await client.query<{
        tomorrow: boolean;
        hour: number;
        status: string;
      }>(
        `select (due_at at time zone s.timezone)::date=(clock_timestamp() at time zone s.timezone)::date+1 as tomorrow,
         extract(hour from due_at at time zone s.timezone)::int as hour,d.status
         from notification_delivery d cross join notification_setting s
         where d.notification_id=$1 and s.user_id=$2`,
        [later, session.user.id],
      );
      expect(deferred.rows[0]).toEqual({
        tomorrow: true,
        hour: 8,
        status: "pending",
      });
      // Advance the history to the previous local day, without a test-only clock
      // in the production function. The next day's slot must become available.
      await client.query(
        `update notification_delivery set attempted_at=attempted_at-interval '1 day'
         where notification_id=any($1)`,
        [backlog],
      );
      await client.query(
        "update notification_delivery set due_at=clock_timestamp()-interval '1 minute' where notification_id=$1",
        [later],
      );
      const next = await take();
      expect(next?.count).toBe(1);
      expect(
        (
          await client.query<{ batch_id: string }>(
            "select batch_id from notification_delivery where notification_id=$1",
            [later],
          )
        ).rows[0]?.batch_id,
      ).toBe(next?.batch_id);
      const untouched = await client.query<{ status: string }>(
        "select status from notification_delivery where notification_id=$1",
        [future],
      );
      expect(untouched.rows[0]?.status).toBe("pending");
    } finally {
      await client.query("rollback");
      client.release();
    }
  },
);

it("lists active recipients by name, with addresses only for a person who may read access", async () => {
  const admin = await signIn(built, ["admin"]);
  const owner = await signIn(built, ["viewer"]);
  const unnamed = await signIn(built, ["viewer"]);
  const hidden = await signIn(built, ["viewer"]);
  const session = (cookie: string) =>
    built.auth.api.getSession({ headers: new Headers({ cookie }) });
  const active = (await session(owner))?.user;
  const nameless = (await session(unnamed))?.user;
  const banned = (await session(hidden))?.user;
  if (!active || !nameless || !banned)
    throw new Error("Expected the test sign-ins to have a session");
  await migrator.query('update "user" set name=$2 where id=$1', [
    active.id,
    "Mia Holm",
  ]);
  // A sign-in without a name of its own stores its address as the name.
  await migrator.query('update "user" set name=email where id=$1', [
    nameless.id,
  ]);
  await migrator.query(
    'update "user" set banned=true,ban_reason=$2 where id=$1',
    [banned.id, "test suspension"],
  );
  const route = "/api/v1/me/alert-recipients";
  expect((await from(app, route)).status).toBe(401);
  /** Every page of the list, as this person reads it. */
  const listed = async (cookie: string) => {
    const people: Record<string, unknown>[] = [];
    let cursor: string | null = null;
    do {
      const reply = await from(
        app,
        cursor === null ? route : `${route}?cursor=${cursor}`,
        { headers: { cookie } },
      );
      expect(reply.status).toBe(200);
      const page = z
        .object({
          people: z.array(z.record(z.string(), z.unknown())),
          next_cursor: z.string().nullable(),
        })
        .parse(await reply.json());
      people.push(...page.people);
      cursor = page.next_cursor;
    } while (cursor !== null);
    return people;
  };
  const named = await listed(owner);
  expect(named).toContainEqual({ id: active.id, name: "Mia Holm" });
  expect(named).toContainEqual({ id: nameless.id, name: null });
  expect(JSON.stringify(named)).not.toContain("@");
  const addressed = await listed(admin);
  expect(addressed).toContainEqual({ id: active.id, email: active.email });
  expect(addressed).toContainEqual({ id: nameless.id, email: nameless.email });
  for (const people of [named, addressed])
    expect(people.map((person) => person.id)).not.toContain(banned.id);
});
it("finds one person by a whole address, tells no address back, and counts and audits the look-up", async () => {
  const owner = await signIn(built, ["viewer"]);
  const added: string[] = [];
  const personOf = async (cookie: string) => {
    const session = await built.auth.api.getSession({
      headers: new Headers({ cookie }),
    });
    if (!session) throw new Error("no session");
    return session.user;
  };
  /** A person with access; without a name of their own, their address is the name. */
  const person = async (name?: string) => {
    const cookie = await signIn(built, ["viewer"]);
    const me = await personOf(cookie);
    await migrator.query('update "user" set name=$2 where id=$1', [
      me.id,
      name ?? me.email,
    ]);
    added.push(me.email);
    return me;
  };
  const named = await person("Mia Holm");
  const nameless = await person();
  const banned = await person("Gone Away");
  await migrator.query(
    'update "user" set banned=true,ban_reason=$2 where id=$1',
    [banned.id, "test suspension"],
  );
  const route = "/api/v1/me/alert-recipients";
  const find = (body: unknown, headers: Record<string, string> = {}) =>
    from(app, route, {
      method: "POST",
      headers: {
        cookie: owner,
        origin: BASE,
        "content-type": "application/json",
        ...headers,
      },
      body: JSON.stringify(body),
    });
  const people = async (email: string) => {
    const reply = await find({ email });
    expect(reply.status).toBe(200);
    expect(reply.headers.get("cache-control")).toBe("no-store");
    const text = await reply.text();
    expect(text).not.toContain("@");
    return (JSON.parse(text) as { people: unknown[] }).people;
  };
  expect(await people(named.email.toUpperCase())).toEqual([
    { id: named.id, name: "Mia Holm" },
  ]);
  expect(await people(nameless.email)).toEqual([
    { id: nameless.id, name: null },
  ]);
  for (const nobody of [
    banned.email,
    "nobody@example.com",
    "%@example.com",
    nameless.email.slice(0, -1),
    nameless.email.slice(1),
  ])
    expect(await people(nobody), nobody).toEqual([]);

  spent = true;
  const refused = await find({ email: named.email });
  expect(refused.status).toBe(429);
  expect(await refused.text()).not.toContain(named.id);
  expect((await find({ email: named.email }, { cookie: "" })).status).toBe(401);
  expect(
    (await find({ email: named.email }, { origin: "https://other.invalid" }))
      .status,
  ).toBe(403);
  for (const body of [
    {},
    { email: "mia\u0000@example.com" },
    { email: "mia\ud800@example.com" },
  ])
    expect((await find(body)).status).toBe(400);

  const { id: asker } = await personOf(owner);
  // Each one that was looked up or refused as too many, and no other.
  expect(reserved.filter(([id]) => id === asker)).toEqual(
    Array.from({ length: 8 }, () => [asker, "query", 10]),
  );
  const { rows } = await migrator.query<Record<string, unknown>>(
    "select * from audit_event where principal_id=$1 and action='find_alert_recipient' order by at,id",
    [asker],
  );
  expect(rows.map((row) => [row.resource_id, row.decision])).toEqual([
    [named.id, "allow"],
    [nameless.id, "allow"],
    ...Array.from({ length: 5 }, () => ["nobody", "allow"]),
    [asker, "deny"],
  ]);
  for (const email of added) expect(JSON.stringify(rows)).not.toContain(email);
});
/** What a list says about an alert that was just saved. */
const unchecked = {
  last_checked_at: null,
  checking: true,
  check_failed: false,
  check_retries: false,
};
it("creates a personal alert for only the signed-in person and uses per-rule channels", async () => {
  const owner = await signIn(built, ["viewer"]);
  const other = await signIn(built, ["viewer"]);
  const route = "/api/v1/me/alerts";
  const rule = {
    label: "Orders watch",
    metric: "notification_visible.orders",
    when: { below: 10 },
    grain: "day",
    channels: ["email"],
    max_messages: { count: 3, per: "week" },
  };
  function post(cookie: string, body: object, origin = BASE) {
    return from(app, route, {
      method: "POST",
      headers: { cookie, origin, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }
  function remove(cookie: string, id: string) {
    return from(app, `${route}/${id}`, {
      method: "DELETE",
      headers: { cookie, origin: BASE },
    });
  }
  expect((await post(owner, rule, "https://other.invalid")).status).toBe(403);
  expect((await post(owner, { ...rule, notify: ["admin"] })).status).toBe(400);
  const unlimited = await post(owner, {
    ...rule,
    max_messages: { count: 101, per: "week" },
  });
  expect(unlimited.status).toBe(400);
  expect(JSON.stringify(await unlimited.json())).toContain("max_messages");
  const hidden = await post(owner, {
    ...rule,
    metric: "notification_visible.private",
  });
  const missing = await post(owner, {
    ...rule,
    metric: "notification_visible.missing",
  });
  expect(hidden.status).toBe(404);
  expect(await hidden.json()).toEqual(await missing.json());

  const created = await post(owner, rule);
  const body: unknown = await created.json();
  expect(created.status, JSON.stringify(body)).toBe(200);
  const { id, name } = z.object({ id: z.uuid(), name: z.string() }).parse(body);
  expect(body).toMatchObject({ ...rule, enabled: true, severity: "warning" });
  expect(
    await (await from(app, route, { headers: { cookie: owner } })).json(),
  ).toEqual({
    alerts: [{ ...z.looseObject({}).parse(body), ...unchecked }],
    teams: [],
    team_alerts: [],
  });
  expect(
    await (await from(app, route, { headers: { cookie: other } })).json(),
  ).toEqual({ alerts: [], teams: [], team_alerts: [] });
  const prefs: unknown = await (
    await from(app, path, { headers: { cookie: owner } })
  ).json();
  expect(prefs).toMatchObject({
    rule_channels: { [name]: ["email"] },
  });
  const { rules } = z
    .object({ rules: z.array(z.record(z.string(), z.unknown())) })
    .parse(prefs);
  expect(rules.find((entry) => entry.name === name)).toEqual({
    name,
    metric: rule.metric,
    when: rule.when,
    severity: "warning",
    grain: "day",
    label: rule.label,
    source: "personal",
    max_messages: rule.max_messages,
  });
  expect((await remove(other, id)).status).toBe(404);
  expect(await (await remove(owner, id)).json()).toEqual({ removed: true });
  expect(
    await (await from(app, route, { headers: { cookie: owner } })).json(),
  ).toEqual({ alerts: [], teams: [], team_alerts: [] });
  expect(
    await (await from(app, path, { headers: { cookie: owner } })).json(),
  ).toMatchObject({ rule_channels: {} });
});

it("resets a personal alert for its owner only, between its checks, and says so in the audit", async () => {
  const owner = await signIn(built, ["viewer"]);
  const other = await signIn(built, ["viewer"]);
  const route = "/api/v1/me/alerts";
  const headers = {
    cookie: owner,
    origin: BASE,
    "content-type": "application/json",
  };
  const created = await from(app, route, {
    method: "POST",
    headers,
    body: JSON.stringify({
      label: "Orders watch",
      metric: "notification_visible.orders",
      when: { below: 10 },
      grain: "month",
    }),
  });
  const { id } = z
    .object({ id: z.uuid() })
    .parse(JSON.parse(await created.text()));
  const reset = (cookie: string, target = id, origin = BASE) =>
    from(app, `${route}/${target}/reset`, {
      method: "POST",
      headers: { cookie, origin },
    });
  const state = async () =>
    (
      await pool.query<{ reset: boolean; status: string }>(
        `select r.reset_at is not null as reset,c.status from personal_alert_rule r
          join alert_check c on c.personal_rule_id=r.id where r.id=$1`,
        [id],
      )
    ).rows[0];
  const refused = async (response: Response, status: number, error: string) => {
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ error });
  };
  await refused(await reset(owner), 409, "alerts.being_checked");
  await migrator.query(
    "update alert_check set status='passed',finished_at='2026-12-01T08:12:00Z',evaluated=1 where personal_rule_id=$1",
    [id],
  );
  expect(
    await (await from(app, route, { headers: { cookie: owner } })).json(),
  ).toMatchObject({
    alerts: [
      { id, last_checked_at: "2026-12-01T08:12:00.000Z", checking: false },
    ],
  });
  // Another person's alert reads as one that does not exist.
  const hidden = await reset(other);
  expect(hidden.status).toBe(404);
  expect(await hidden.json()).toEqual(
    await (await reset(other, crypto.randomUUID())).json(),
  );
  expect((await reset(owner, id, "https://other.invalid")).status).toBe(403);
  await refused(await reset(owner, "sales_drop"), 409, "alerts.project_alert");
  expect(await state()).toEqual({ reset: false, status: "passed" });

  // A dry run asks the database the same, takes it back and says so.
  const dry = await from(app, `${route}/${id}/reset?dry_run=true`, {
    method: "POST",
    headers: { cookie: owner, origin: BASE },
  });
  expect(dry.status, await dry.clone().text()).toBe(200);
  expect(await dry.json()).toMatchObject({ applied: false, reset: false, id });
  expect(await state()).toEqual({ reset: false, status: "passed" });
  expect(
    (
      await pool.query(
        `select action,reason,"after" from audit_event where resource_id=$1 and action='reset' and decision='allow'`,
        [id],
      )
    ).rows,
  ).toEqual([{ action: "reset", reason: "dry_run", after: null }]);

  const done = await reset(owner);
  expect(done.status, await done.clone().text()).toBe(200);
  expect(await done.json()).toMatchObject({ applied: true, reset: true, id });
  expect(await state()).toEqual({ reset: true, status: "pending" });
  expect(
    (
      await pool.query(
        "select action,reason from audit_event where resource_id=$1 and reason='reset' and decision='allow'",
        [id],
      )
    ).rows,
  ).toEqual([{ action: "reset", reason: "reset" }]);

  await migrator.query(
    "update alert_check set status='passed',finished_at=now() where personal_rule_id=$1",
    [id],
  );
  await refused(await reset(owner), 409, "alerts.reset_recently");
  const listed = async () =>
    z
      .object({ alerts: z.array(z.looseObject({})) })
      .parse(
        await (await from(app, route, { headers: { cookie: owner } })).json(),
      ).alerts[0];
  // Out of tries. A failure lifts no limit: the tries took longer than it.
  await migrator.query(
    "update alert_check set status='failed',attempts=3 where personal_rule_id=$1",
    [id],
  );
  expect(await listed()).toMatchObject({
    id,
    last_checked_at: null,
    checking: false,
    check_failed: true,
    check_retries: false,
  });
  await refused(await reset(owner), 409, "alerts.reset_recently");
  // One that waits for another try is no check at work: a reset replaces it.
  await migrator.query(
    "update alert_check set status='pending',finished_at=null,attempts=1,not_before=now()+interval '5 minutes' where personal_rule_id=$1",
    [id],
  );
  expect(await listed()).toMatchObject({
    id,
    last_checked_at: null,
    checking: false,
    check_failed: true,
    check_retries: true,
  });
  await migrator.query(
    "update personal_alert_rule set reset_at=now()-interval '11 minutes' where id=$1",
    [id],
  );
  expect((await reset(owner)).status).toBe(200);
  expect(await listed()).toMatchObject({
    checking: true,
    check_failed: false,
    check_retries: false,
  });

  await pool.query("update personal_alert_rule set enabled=false where id=$1", [
    id,
  ]);
  for (const query of ["", "?dry_run=true"])
    await refused(
      await from(app, `${route}/${id}/reset${query}`, {
        method: "POST",
        headers: { cookie: owner, origin: BASE },
      }),
      409,
      "alerts.paused",
    );
});

it("changes only the limit of a person's own alert, in place, and says so in the audit", async () => {
  const owner = await signIn(built, ["viewer"]);
  const other = await signIn(built, ["viewer"]);
  const route = "/api/v1/me/alerts";
  const created = await from(app, route, {
    method: "POST",
    headers: {
      cookie: owner,
      origin: BASE,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      label: "Orders watch",
      metric: "notification_visible.orders",
      when: { below: 10 },
      grain: "month",
    }),
  });
  const { id } = z
    .object({ id: z.uuid() })
    .parse(JSON.parse(await created.text()));
  const limit = (
    cookie: string,
    body: object,
    { target = id, origin = BASE } = {},
  ) =>
    from(app, `${route}/${target}`, {
      method: "PATCH",
      headers: { cookie, origin, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const stored = async () =>
    (
      await pool.query<{ max_messages: unknown; kept: unknown }>(
        `select r.max_messages,jsonb_build_object('rule',to_jsonb(r)-'max_messages','check',to_jsonb(c)) as kept
          from personal_alert_rule r join alert_check c on c.personal_rule_id=r.id where r.id=$1`,
        [id],
      )
    ).rows[0];
  const before = await stored();
  expect(before?.max_messages).toBeNull();
  const week = { count: 3, per: "week" };

  for (const body of [
    {},
    { max_messages: { count: 0, per: "week" } },
    { max_messages: { count: 101, per: "week" } },
    { max_messages: week, label: "Another" },
    { max_messages: week, when: { below: 1 } },
  ])
    expect((await limit(owner, body)).status, JSON.stringify(body)).toBe(400);
  expect(
    (
      await limit(
        owner,
        { max_messages: week },
        { origin: "https://x.invalid" },
      )
    ).status,
  ).toBe(403);
  // Another person's alert answers as one that does not exist.
  const theirs = await limit(other, { max_messages: week });
  const missing = await limit(
    other,
    { max_messages: week },
    { target: crypto.randomUUID() },
  );
  expect(theirs.status).toBe(404);
  expect(await theirs.json()).toEqual(await missing.json());
  expect(await stored()).toEqual(before);

  for (const max_messages of [week, null, { count: 1, per: "day" }]) {
    const changed = await limit(owner, { max_messages });
    expect(changed.status, await changed.clone().text()).toBe(200);
    expect(await changed.json()).toEqual({ id, max_messages });
    // The rule's revision and its check are as they were: nothing starts over.
    expect(await stored()).toEqual({ ...before, max_messages });
  }
  expect(
    (
      await pool.query(
        "select decision,count(*)::int as times from audit_event where resource_id=$1 and action='update' group by 1 order by 1",
        [id],
      )
    ).rows,
  ).toEqual([
    { decision: "allow", times: 3 },
    { decision: "deny", times: 1 },
  ]);
});

it("refuses a reset or another limit of a personal alert, and a look-up of an address, by an impersonated session, a service account and an MCP token", async () => {
  const route = "/api/v1/me/alerts";
  const signedIn = await mcpSignIn(["viewer"]);
  const owner = (
    await migrator.query<{ id: string }>(
      'select id from "user" where email=$1',
      [signedIn.email],
    )
  ).rows[0]?.id;
  const rule = (
    await migrator.query<{ id: string }>(
      `insert into personal_alert_rule(user_id,label,metric,condition,grain,severity)
        values($1,'Orders watch','notification_visible.orders','{"below":10}','day','warning') returning id`,
      [owner],
    )
  ).rows[0]?.id;
  await migrator.query(
    "update alert_check set status='passed',finished_at=now() where personal_rule_id=$1",
    [rule],
  );
  const reset = (
    target: Parameters<typeof from>[0],
    headers: Record<string, string>,
    query = "",
  ) =>
    from(target, `${route}/${String(rule)}/reset${query}`, {
      method: "POST",
      headers,
    });

  // An admin who views the app as the owner reads only.
  const started = await from(built.app, "/api/auth/impersonation/start", {
    method: "POST",
    headers: {
      cookie: await signIn(built, ["admin"]),
      origin: BASE,
      "content-type": "application/json",
    },
    body: JSON.stringify({ person_id: owner }),
  });
  expect(started.status).toBe(200);
  const viewing = started.headers
    .getSetCookie()
    .map((each) => each.split(";")[0])
    .join("; ");

  const account = await withApiKeys({ roles: ["viewer"] });
  const { key } = await account.make();
  const accountApp = createApp({
    pool,
    logger,
    gitSha,
    auth: account.built.auth,
    apiKeys: apiKeyRuntime(pool),
    personalAlerts: personal,
  });

  const scope = "metrics:read offline_access alerts:write";
  const connector = await connect(scope, {
    signedIn,
    client: await register(scope),
  });
  const mcpApp = createApp({
    pool,
    logger,
    gitSha,
    auth: mcpAuth,
    personalAlerts: personal,
  });

  const limit = (
    target: Parameters<typeof from>[0],
    headers: Record<string, string>,
  ) =>
    from(target, `${route}/${String(rule)}`, {
      method: "PATCH",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ max_messages: { count: 1, per: "day" } }),
    });
  for (const [target, headers, status] of [
    [app, { cookie: viewing, origin: BASE }, 403],
    [accountApp, { authorization: `Bearer ${key}` }, 403],
    [mcpApp, { authorization: `Bearer ${connector.accessToken}` }, 401],
  ] as const) {
    expect((await limit(target, headers)).status).toBe(status);
    // Nor do they find who an address belongs to.
    const found = await from(target, "/api/v1/me/alert-recipients", {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ email: signedIn.email }),
    });
    expect(found.status).toBe(status);
    expect(await found.text()).not.toContain(String(owner));
  }
  for (const query of ["", "?dry_run=true"]) {
    expect(
      (await reset(app, { cookie: viewing, origin: BASE }, query)).status,
    ).toBe(403);
    const refused = await reset(
      accountApp,
      { authorization: `Bearer ${key}` },
      query,
    );
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: "forbidden" });
    // A connector's token is for MCP, which has no tool for a reset.
    expect(
      (
        await reset(
          mcpApp,
          { authorization: `Bearer ${connector.accessToken}` },
          query,
        )
      ).status,
    ).toBe(401);
  }
  expect(
    (
      await migrator.query(
        `select r.reset_at,r.max_messages,c.status from personal_alert_rule r join alert_check c on c.personal_rule_id=r.id where r.id=$1`,
        [rule],
      )
    ).rows,
  ).toEqual([{ reset_at: null, max_messages: null, status: "passed" }]);
  // Control: the same alert, asked for by the owner.
  expect(
    (
      await reset(
        mcpApp,
        { cookie: signedIn.cookie, origin: BASE },
        "?dry_run=true",
      )
    ).status,
  ).toBe(200);
});

it("requires explicit MCP consent to create and remove personal alerts", async () => {
  const unused = (): Promise<never> =>
    Promise.reject(new Error("Unrelated connector tool called"));
  const search = { search: unused, withReports: () => search };
  const connector = createApp({
    ...{ pool, logger, gitSha },
    auth: mcpAuth,
    personalAlerts: personal,
    catalog,
    search,
    reports,
    queries: {
      weekStarts: "monday",
      readQueryPage: unused,
      downloadQueryResult: unused,
      responseContext: () => ({}),
      describeDataset: unused,
      queryDataset: unused,
    },
  });
  const signedIn = await mcpSignIn(["viewer"]);
  const read = await connect(undefined, { signedIn, client: await register() });
  const scope = "metrics:read offline_access alerts:write";
  const scoped = await connect(scope, {
    signedIn,
    client: await register(scope),
  });
  expect(scoped.askedForConsent).toBe(true);
  expect(scoped.claims.scope).toBe(scope);
  async function call(token: string, name: string, args: object = {}) {
    const response = await mcp(token, {
      app: connector,
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      },
    });
    expect(response.status).toBe(200);
    return z
      .object({
        result: z.object({
          isError: z.boolean().optional(),
          structuredContent: z.record(z.string(), z.unknown()),
        }),
      })
      .parse(await response.json()).result;
  }
  const rule = {
    label: "Orders watch through MCP",
    metric: "notification_visible.orders",
    when: { above: 12 },
    grain: "day",
    max_messages: { count: 2, per: "day" },
  };
  expect(
    await call(read.accessToken, "create_personal_alert", rule),
  ).toMatchObject({
    isError: true,
    structuredContent: { code: "forbidden" },
  });
  // A caller without the write scope learns nothing about the input shape.
  for (const [tool, input] of [
    ["create_personal_alert", {}],
    ["create_personal_alert", { ...rule, when: "probe" }],
    ["remove_personal_alert", { id: "not-a-uuid" }],
  ] as const)
    expect(await call(read.accessToken, tool, input)).toMatchObject({
      isError: true,
      structuredContent: { code: "forbidden" },
    });
  const denied = await migrator.query<{ action: string; resource_id: string }>(
    "select action,resource_id from audit_event where resource_kind='personal_alert' and decision='deny' order by id desc limit 3",
  );
  expect(denied.rows.map((row) => [row.action, row.resource_id])).toEqual([
    ["remove", "not-a-uuid"],
    ["create", "notification_visible.orders"],
    ["create", "unvalidated"],
  ]);
  // An allowed caller still learns what was wrong with its input.
  expect(
    await call(scoped.accessToken, "create_personal_alert", {}),
  ).toMatchObject({
    isError: true,
    structuredContent: { code: "invalid_input" },
  });
  const created = await call(scoped.accessToken, "create_personal_alert", rule);
  expect(
    created.isError,
    JSON.stringify(created.structuredContent),
  ).toBeUndefined();
  expect(created.structuredContent).toMatchObject({
    ...rule,
    enabled: true,
    channels: null,
  });
  const { id } = z.object({ id: z.uuid() }).parse(created.structuredContent);
  expect(
    (await call(read.accessToken, "list_personal_alerts")).structuredContent,
  ).toEqual({
    alerts: [
      { ...z.looseObject({}).parse(created.structuredContent), ...unchecked },
    ],
  });
  // A connector is told people by id and name, never by address. A sign-in with
  // no name of its own has its address as one, so it gets null.
  const named = await migrator.query<{ id: string }>(
    `update "user" set name='Sam Reyes' where lower(email)=lower($1) returning id`,
    [signedIn.email],
  );
  const recipients = z
    .object({
      people: z.array(
        z.strictObject({ id: z.string(), name: z.string().nullable() }),
      ),
    })
    .parse(
      (await call(read.accessToken, "list_alert_recipients")).structuredContent,
    ).people;
  expect(recipients).toContainEqual({
    id: named.rows[0]?.id,
    name: "Sam Reyes",
  });
  expect(JSON.stringify(recipients)).not.toContain("@");
  expect(
    (
      await call(read.accessToken, "list_alert_recipients", {
        email: signedIn.email,
      })
    ).structuredContent,
  ).toEqual({
    people: [{ id: named.rows[0]?.id, name: "Sam Reyes" }],
    roles: ["viewer"],
    next_cursor: null,
  });
  expect(
    await call(read.accessToken, "list_alert_recipients", {
      email: signedIn.email,
      cursor: named.rows[0]?.id,
    }),
  ).toMatchObject({
    isError: true,
    structuredContent: { code: "invalid_input" },
  });
  expect(
    await call(read.accessToken, "remove_personal_alert", { id }),
  ).toMatchObject({
    isError: true,
    structuredContent: { code: "forbidden" },
  });
  expect(
    (await call(scoped.accessToken, "remove_personal_alert", { id }))
      .structuredContent,
  ).toEqual({ removed: true });
  // Signed out of the browser that connected it: the connector refreshes to
  // a token that names no session and keeps creating and removing alerts.
  await migrator.query("delete from session where id=$1", [scoped.claims.sid]);
  const refreshed = await send("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: scoped.client,
      refresh_token: scoped.refreshToken,
      resource: MCP,
    }).toString(),
  });
  expect(refreshed.status).toBe(200);
  const unbound = String((await json(refreshed)).access_token);
  expect(decodeJwt(unbound).sid).toBeNull();
  const kept = await call(unbound, "create_personal_alert", rule);
  expect(kept.isError, JSON.stringify(kept.structuredContent)).toBeUndefined();
  const keptId = z.object({ id: z.uuid() }).parse(kept.structuredContent).id;
  expect(
    (await call(unbound, "remove_personal_alert", { id: keptId }))
      .structuredContent,
  ).toEqual({ removed: true });
});

it("lists team channels and redacts the metric metadata a member cannot describe", async () => {
  const cookie = await signIn(built, ["viewer"]);
  const headers = { cookie, origin: BASE, "content-type": "application/json" };
  const row = await migrator.query<{ id: string }>(
    `insert into team_alert_rule(role,label,metric,condition,grain,severity,created_by,updated_by) values('viewer','Hidden threshold','notification_restricted.margin','{"below":1}','day','warning','test','test') returning id`,
  );
  const id = row.rows[0]?.id;
  if (!id) throw new Error("Missing team rule");
  const name = `team_${id.replaceAll("-", "")}`;
  try {
    const response = await from(app, path, { headers });
    expect(response.status).toBe(200);
    const rules = z
      .object({ rules: z.array(z.unknown()) })
      .parse(await response.json()).rules;
    expect(rules).toContainEqual({
      name,
      source: "team",
      team: "viewer",
      label: null,
      metric: null,
      when: null,
      max_messages: null,
      withheld: true,
      grain: "day",
      severity: "warning",
    });
    const changed = await from(app, path, {
      method: "PUT",
      headers,
      body: JSON.stringify({ ...input, rule_channels: { [name]: ["email"] } }),
    });
    expect(changed.status, await changed.clone().text()).toBe(200);
    expect(await changed.json()).toMatchObject({
      rule_channels: { [name]: ["email"] },
    });
  } finally {
    await migrator.query("delete from team_alert_rule where id=$1", [id]);
  }
});

it("takes a range on a personal alert and refuses a bad one without storing it", async () => {
  const owner = await signIn(built, ["viewer"]);
  const route = "/api/v1/me/alerts";
  const rule = {
    label: "Orders band",
    metric: "notification_visible.orders",
    grain: "day",
  };
  const post = (when: object) =>
    from(app, route, {
      method: "POST",
      headers: {
        cookie: owner,
        origin: BASE,
        "content-type": "application/json",
      },
      body: JSON.stringify({ ...rule, when }),
    });
  const list = async () =>
    z
      .object({ alerts: z.array(z.object({ when: z.unknown() })) })
      .parse(
        await (await from(app, route, { headers: { cookie: owner } })).json(),
      ).alerts;
  for (const when of [
    { above: 50, below: 100 },
    { above: 50, at_most: 50 },
    { above: 50, at_most: 10 },
    { below: 50, at_least: 50 },
    { below: 50, at_least: 90 },
    { at_most: 100 },
    { at_least: 1 },
    { below: 5, at_most: 100 },
    { above: 5, at_most: "100" },
    { above: 5, at_most: 100, extra: 1 },
  ]) {
    const response = await post(when);
    const body: unknown = await response.json();
    expect(response.status, JSON.stringify(when)).toBe(400);
    expect(body).toMatchObject({ error: "invalid_input" });
    // Nothing of the stored rule or another person's data comes back.
    expect(
      Object.keys(z.record(z.string(), z.unknown()).parse(body)).sort(),
    ).toEqual(["error", "field", "message", "rule", "suggestion", "value"]);
  }
  expect(await list()).toEqual([]);
  const both = await post({ above: 50, below: 100 });
  expect(JSON.stringify(await both.json())).toContain("at_most");

  for (const when of [
    { above: 50, at_most: 100 },
    { below: 100, at_least: 50 },
  ]) {
    const created = await post(when);
    expect(created.status, await created.clone().text()).toBe(200);
    expect(await created.json()).toMatchObject({ when });
  }
  // The list's order is not part of this.
  const stored = (await list()).map((entry) => entry.when);
  expect(stored).toHaveLength(2);
  expect(stored).toEqual(
    expect.arrayContaining([
      { above: 50, at_most: 100 },
      { below: 100, at_least: 50 },
    ]),
  );
});

it("refuses a malformed range in the database itself and keeps older forms", async () => {
  const insert = (condition: string) =>
    migrator.query(
      `insert into team_alert_rule(role,label,metric,condition,grain,severity,created_by,updated_by) values('viewer','Band','notification_visible.orders',$1::jsonb,'day','warning','test','test') returning id`,
      [condition],
    );
  for (const bad of [
    '{"above":50,"at_most":50}',
    '{"above":50,"at_most":10}',
    '{"above":50,"at_most":"100"}',
    '{"below":50,"at_least":50}',
    '{"below":50,"at_least":70}',
    '{"at_most":100}',
    '{"at_least":1}',
    '{"above":50,"below":100}',
    '{"above":50,"at_most":100,"x":1}',
    '{"below":5,"at_most":100}',
  ])
    await expect(insert(bad), bad).rejects.toMatchObject({
      code: "23514",
      constraint: "team_alert_rule_condition",
    });
  const ids: string[] = [];
  try {
    for (const good of [
      '{"above":50}',
      '{"below":50}',
      '{"above":50,"at_most":100}',
      '{"below":50,"at_least":10}',
      '{"above":-5.5,"at_most":-5.25}',
      '{"change":"-10%","against":"prior_period"}',
    ])
      ids.push(
        z.object({ id: z.uuid() }).parse((await insert(good)).rows[0]).id,
      );
  } finally {
    await migrator.query(
      "delete from team_alert_rule where id=any($1::uuid[])",
      [ids],
    );
  }
  expect(ids).toHaveLength(6);
});

describe("what became of an alert's Slack channels", () => {
  const named = (rule: CatalogAlertRule, ...channels: string[]) => ({
    ...rule,
    notify: ["viewer", ...channels.map((name) => `channel:${name}`)],
  });
  const rules = [
    named(firstRule, "leadership", "sales"),
    secondRule,
    named(privateRule, "leadership"),
  ];
  const serving = (available: string[]) =>
    createApp({
      pool,
      auth: built.auth,
      logger,
      gitSha,
      notificationSettings: createNotificationSettings(pool, audit, available, {
        rules,
        gitSha,
        datasets,
        authorizer,
        catalog,
      }),
    });
  const answered = z.object({
    rules: z.array(
      z.object({
        name: z.string(),
        slack_channels: z.array(z.record(z.string(), z.unknown())).optional(),
      }),
    ),
  });
  /** What a viewer reads, by alert, and the whole answer as text. */
  async function read(available = ["inbox", "slack"]) {
    const cookie = await signIn(built, ["viewer"]);
    const response = await from(serving(available), path, {
      headers: { cookie },
    });
    const text = await response.text();
    const { rules: shown } = answered.parse(JSON.parse(text));
    return {
      text,
      channels: Object.fromEntries(
        shown.map((rule) => [rule.name, rule.slack_channels]),
      ),
    };
  }
  const AT = "2026-11-16T06:00:00.000Z";
  const event = (
    rule: string,
    channel: string,
    sequence: number,
    status: string,
    reason: string | null,
    metric = "notification_visible.orders",
  ) =>
    migrator.query(
      `insert into alert_channel_event(channel,rule,period,sequence,kind,status,reason,tries,attempted_at,state,created_at)
        values($1,$2,'2026-11-15',$3::int,'fired',$4,$5,case when $4='pending' then 1 else 0 end,
          case when $4<>'pending' then $6::timestamptz end,
          jsonb_build_object('metric',$7::text,'over',jsonb_build_array(jsonb_build_object('group',jsonb_build_object('country','Secretland'),'value','987654'))),
          $6::timestamptz+make_interval(secs=>$3::int))`,
      [channel, rule, sequence, status, reason, AT, metric],
    );
  const refuse = (rule: string, channel: string, reason: string) =>
    migrator.query(
      "insert into alert_channel_refusal(rule,channel,reason,checked_at) values($1,$2,$3,$4)",
      [rule, channel, reason, AT],
    );
  afterEach(async () => {
    await migrator.query("delete from alert_channel_event");
    await migrator.query("delete from alert_channel_refusal");
  });

  it("tells who may read the alert the newest state per channel, in words and without a value or a group", async () => {
    await event(firstRule.name, "leadership", 1, "done", "ok");
    await event(
      firstRule.name,
      "leadership",
      2,
      "failed",
      "slack_token_refused",
    );
    await event(firstRule.name, "leadership", 3, "failed", "superseded");
    await event(firstRule.name, "sales", 1, "failed", "timeout");
    const { text, channels } = await read();
    expect(channels[firstRule.name]).toEqual([
      {
        channel: "leadership",
        state: "not_sent",
        message:
          "The message could not be posted. Your admin has been told why.",
        at: AT,
      },
      {
        channel: "sales",
        state: "not_confirmed",
        message:
          "Slack did not confirm the message, and it is not sent again. Look in the channel.",
        at: AT,
      },
    ]);
    expect(channels[secondRule.name]).toBeUndefined();
    expect(text).not.toMatch(/Secretland|987654|stack\.yml|mb secrets/u);
  });

  it("shows a refusal of the last check, a message that waits and one that was sent", async () => {
    await event(firstRule.name, "leadership", 1, "done", "ok");
    await event(firstRule.name, "sales", 1, "pending", null);
    expect((await read()).channels[firstRule.name]).toMatchObject([
      { channel: "leadership", state: "sent", message: null },
      {
        channel: "sales",
        state: "waiting",
        message: "The message could not be posted yet. It is tried again.",
      },
    ]);
    await refuse(firstRule.name, "leadership", "unavailable");
    await refuse(firstRule.name, "sales", "row_rule");
    expect((await read()).channels[firstRule.name]).toEqual([
      {
        channel: "leadership",
        state: "not_sent",
        message:
          "The numbers could not be read at the last check, so nobody knows whether this alert should have fired.",
        at: AT,
      },
      {
        channel: "sales",
        state: "not_sent",
        message:
          "Nothing is posted there, because not everyone in the channel may see these numbers.",
        at: AT,
      },
    ]);
  });

  it("says that the alert's own limit held a message back, as no failure", async () => {
    await event(firstRule.name, "leadership", 1, "failed", "message_limit");
    await event(firstRule.name, "sales", 1, "done", "ok");
    await migrator.query(
      `update alert_channel_event set state=state||'{"message_limit":{"count":3,"per":"week","week_starts":"monday"}}'`,
    );
    const { text, channels } = await read();
    expect(channels[firstRule.name]).toEqual([
      {
        channel: "leadership",
        state: "limited",
        message: "This alert reached its limit of 3 messages a week.",
        at: AT,
      },
      { channel: "sales", state: "sent", message: null, at: AT },
    ]);
    expect(text).not.toMatch(/Secretland|987654/u);
  });

  it("names no alert, channel or state of an alert the reader may not read, nor a message about another metric", async () => {
    await event(
      privateRule.name,
      "leadership",
      1,
      "failed",
      "timeout",
      "notification_visible.private",
    );
    await refuse(privateRule.name, "leadership", "dataset_closed");
    await event(
      firstRule.name,
      "leadership",
      1,
      "failed",
      "timeout",
      "notification_visible.private",
    );
    const { text, channels } = await read();
    expect(Object.keys(channels)).toEqual([firstRule.name, secondRule.name]);
    expect(channels[firstRule.name]).toBeUndefined();
    expect(text).not.toContain("notification_private");
    expect(text).not.toContain("leadership");
  });

  it("does not tell that a message exists where each reader sees their own rows", async () => {
    const [rule] = rules;
    if (!rule) throw new Error("Missing rule");
    await event(rule.name, "leadership", 1, "failed", "timeout");
    expect(
      await channelStates(pool, [{ rule, messages: false }], true),
    ).toEqual(new Map());
    await refuse(rule.name, "leadership", "row_rule");
    expect(
      (await channelStates(pool, [{ rule, messages: false }], true)).get(
        rule.name,
      ),
    ).toMatchObject([{ channel: "leadership", state: "not_sent" }]);
  });

  it("says that nothing is posted while Slack is turned off", async () => {
    await event(firstRule.name, "leadership", 1, "done", "ok");
    expect((await read(["inbox"])).channels[firstRule.name]).toMatchObject([
      { channel: "leadership", state: "not_sent", at: null },
      {
        channel: "sales",
        state: "not_sent",
        message:
          "Messages to Slack are turned off, so nothing is posted there.",
      },
    ]);
  });
});
