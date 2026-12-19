import { DEFAULT_UI } from "../services/ui.js";
import { datasetAttributes } from "../../test/project-catalog.js";
import pg from "pg";
import { afterAll } from "vitest";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { createAuthorizer } from "../access/authorize.js";
import { createAuditLog } from "../audit/audit-log.js";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  BASE,
  build,
  from,
  migrator,
  pool,
  signIn,
} from "../../test/service-account.js";
import { logger } from "../../test/log-sink.js";
import { createApp } from "../app.js";
import { createNotifications, inboxAnswer } from "../services/alert-checks.js";
const built = build([]);
const authorizer = createAuthorizer(cerbosUrl());
const gitSha = "notifications-inbox-test";
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const notifications = createNotifications(pool, {
  ui: DEFAULT_UI,
  gitSha,
  authorizer,
  datasets: { names: () => [], attributes: () => Promise.resolve(null) },
  audit: createAuditLog(auditPool, pool),
});
const app = createApp({
  pool,
  auth: built.auth,
  logger,
  gitSha: "test",
  notifications,
});
async function publishCatalog() {
  const id = randomUUID();
  await migrator.query(
    "insert into catalog_sync(id,git_sha,status,finished_at) values($1,$2,'passed',clock_timestamp())",
    [id, gitSha],
  );
  return id;
}
afterAll(async () => {
  await migrator.query("delete from catalog_sync where git_sha=$1", [gitSha]);
  await auditPool.end();
});
it("requires credentials on every inbox route", async () => {
  expect((await from(app, "/api/v1/me/notifications")).status).toBe(401);
  expect((await from(app, "/api/v1/me/notifications/count")).status).toBe(401);
  expect(
    (await from(app, "/api/v1/me/notifications/read", { method: "POST" }))
      .status,
  ).toBe(401);
  expect(
    (
      await from(app, `/api/v1/me/notifications/${randomUUID()}/read`, {
        method: "POST",
      })
    ).status,
  ).toBe(401);
});
it("lists only the person's notifications and treats another person's id as missing", async () => {
  const cookie = await signIn(built, ["viewer"]);
  const other = await signIn(built, ["viewer"]);
  const session = await built.auth.api.getSession({
    headers: new Headers({ cookie: other }),
  });
  if (!session) throw new Error("Missing person");
  const id = randomUUID();
  await migrator.query(
    "insert into notification(id,recipient_user_id,rule,severity,metric,period,\"group\",withheld,link) values($1,$2,'test','warning','shop.sales','2026-11-16','{}',true,'/catalog/metrics/shop/sales')",
    [id, session.user.id],
  );
  const headers = { cookie, origin: BASE };
  const ownHeaders = { cookie: other, origin: BASE };
  const list = await from(app, "/api/v1/me/notifications?unread=true", {
    headers,
  });
  expect(await list.json()).toMatchObject({
    notifications: [],
    unread_count: 0,
  });
  expect(
    await (
      await from(app, "/api/v1/me/notifications/count", { headers })
    ).json(),
  ).toEqual({ unread_count: 0 });
  expect(
    await (
      await from(app, "/api/v1/me/notifications/count", { headers: ownHeaders })
    ).json(),
  ).toEqual({ unread_count: 1 });
  const read = (id: string, headers: Record<string, string>) =>
    from(app, `/api/v1/me/notifications/${id}/read`, {
      method: "POST",
      headers,
    });
  const hidden = await read(id, headers);
  const missing = await read(randomUUID(), headers);
  expect(hidden.status).toBe(404);
  expect(await hidden.json()).toEqual(await missing.json());
  expect((await read(id, ownHeaders)).status).toBe(200);
  expect(
    (
      await migrator.query(
        "select via,roles from audit_event where resource_kind='notification' and resource_id=$1 and action='read'",
        [id],
      )
    ).rows,
  ).toEqual([{ via: "browser", roles: ["viewer"] }]);
  expect(
    await (
      await from(app, "/api/v1/me/notifications?unread=true", {
        headers: ownHeaders,
      })
    ).json(),
  ).toMatchObject({ notifications: [], unread_count: 0 });
});

it("redacts saved numbers and group values when the dataset can no longer be queried", async () => {
  const cookie = await signIn(built, ["viewer"]);
  const session = await built.auth.api.getSession({
    headers: new Headers({ cookie }),
  });
  if (!session) throw new Error("Missing person");
  await migrator.query(`insert into catalog_node(id,kind,layer,name,dataset,datasets,attrs)
    values('dataset:inbox_private','dataset','semantic','inbox_private','inbox_private',array['inbox_private'],'{"semantic_source_digest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","row_scoped":false,"tags":["domain:finance"]}')`);
  await migrator.query(
    "insert into catalog_node(id,kind,layer,name,dataset,datasets) values('metric:inbox_private.inbox_private_sales','metric','semantic','inbox_private_sales','inbox_private','{inbox_private}')",
  );
  const restricted = createNotifications(pool, {
    ui: DEFAULT_UI,
    gitSha,
    authorizer,
    datasets: {
      names: () => ["inbox_private"],
      attributes: () => Promise.resolve(datasetAttributes(["domain:finance"])),
    },
    audit: createAuditLog(auditPool, pool),
  });
  const app = createApp({
    pool,
    auth: built.auth,
    logger,
    gitSha: "test",
    notifications: restricted,
  });
  const catalogSyncId = await publishCatalog();
  await migrator.query(
    "insert into notification(recipient_user_id,rule,severity,metric,period,\"group\",value,change,withheld,link,catalog_sync_id,semantic_source_digest) values($1,'private','warning','inbox_private.inbox_private_sales','2026-11-16','{\"country\":\"DK\"}',100.125,-0.25,false,'/catalog/metrics/inbox_private/inbox_private_sales',$2,repeat('a',64))",
    [session.user.id, catalogSyncId],
  );
  const result = await from(app, "/api/v1/me/notifications", {
    headers: { cookie, origin: BASE },
  });
  expect(await result.json()).toMatchObject({
    notifications: [
      {
        rule: "private",
        value: null,
        change: null,
        group: {},
        withheld: true,
        follow_up: null,
        follow_up_type: null,
      },
    ],
  });
});

it("preserves authorized stored detail only for the current catalog generation", async () => {
  const cookie = await signIn(built, ["admin"]);
  const otherCookie = await signIn(built, ["admin"]);
  const session = await built.auth.api.getSession({
    headers: new Headers({ cookie }),
  });
  const other = await built.auth.api.getSession({
    headers: new Headers({ cookie: otherCookie }),
  });
  if (!session || !other) throw new Error("Missing person");
  await migrator.query(`insert into catalog_node(id,kind,layer,name,dataset,datasets,attrs)
    values('dataset:inbox_permitted','dataset','semantic','inbox_permitted','inbox_permitted',array['inbox_permitted'],'{"semantic_source_digest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","row_scoped":false,"tags":[]}')`);
  await migrator.query(
    "insert into catalog_node(id,kind,layer,name,dataset,datasets) values('metric:inbox_permitted.inbox_permitted_sales','metric','semantic','inbox_permitted_sales','inbox_permitted','{inbox_permitted}')",
  );
  await migrator.query(
    `insert into record_type(name,attach,fields,edit,deployed_at)
      values('inbox_follow_up','{"metrics":"any","date":"point","narrow_by":[]}',
      '[{"name":"status","type":"choice","options":["open","done"],"required":true},{"name":"assignee","type":"person"}]',
      'role',clock_timestamp())`,
  );
  const followUp = randomUUID();
  await migrator.query(
    `insert into record(id,type,attach_metric,attach_from,created_by,created_by_kind)
      values($1,'inbox_follow_up','inbox_permitted_sales','2026-11-16','alerts','service_account')`,
    [followUp],
  );
  await migrator.query(
    `insert into record_version(record_id,version,fields,author)
      values($1,1,jsonb_build_object('status','open','assignee',$2::text),'alerts')`,
    [followUp, session.user.id],
  );
  const explain = {
    name: "explain_inbox",
    label: "Explain and close",
    entity: "inbox_permitted.date",
    fields: [
      {
        name: "text",
        type: "text" as const,
        min: 1,
        max: 280,
        required: true,
      },
    ],
    target: { records: "inbox_follow_up", explanation: "annotation" as const },
    roles: ["admin"],
  };
  const permitted = createNotifications(pool, {
    ui: DEFAULT_UI,
    gitSha,
    authorizer,
    datasets: {
      names: () => ["inbox_permitted"],
      attributes: () => Promise.resolve(datasetAttributes([])),
    },
    audit: createAuditLog(auditPool, pool),
    actions: [
      { ...explain, name: "denied_explanation", roles: ["viewer"] },
      explain,
    ],
  });
  const app = createApp({
    pool,
    auth: built.auth,
    logger,
    gitSha: "test",
    notifications: permitted,
  });
  const catalogSyncId = await publishCatalog();
  await migrator.query(
    `insert into notification(recipient_user_id,rule,severity,metric,period,"group",value,change,withheld,link,catalog_sync_id,follow_up,semantic_source_digest)
      select recipient,'permitted','warning','inbox_permitted.inbox_permitted_sales','2026-11-16','{"country":"DK"}',100.125,-0.25,false,'/catalog/metrics/inbox_permitted/inbox_permitted_sales',$2,$3,repeat('a',64)
      from unnest($1::text[]) as recipients(recipient)`,
    [[session.user.id, other.user.id], catalogSyncId, followUp],
  );
  const result = await from(app, "/api/v1/me/notifications", {
    headers: { cookie },
  });
  expect(await result.json()).toMatchObject({
    notifications: [
      {
        value: "100.125",
        change: "-0.25",
        group: { country: "DK" },
        withheld: false,
        follow_up_action: {
          name: explain.name,
          label: explain.label,
          min: 1,
          max: 280,
        },
      },
    ],
  });
  const otherResult = await from(app, "/api/v1/me/notifications", {
    headers: { cookie: otherCookie },
  });
  const otherInbox = inboxAnswer.parse(await otherResult.json());
  expect(otherInbox).toMatchObject({
    notifications: [{ follow_up: followUp, withheld: false }],
  });
  const otherFirst = otherInbox.notifications[0];
  expect(otherFirst?.kind).toBe("alert");
  expect(
    otherFirst?.kind === "alert" ? otherFirst.follow_up_action : null,
  ).toBeUndefined();
  await migrator.query(
    `update catalog_node set attrs=attrs||'{"row_scoped":true}'::jsonb where id='dataset:inbox_permitted'`,
  );
  const scoped = await from(app, "/api/v1/me/notifications", {
    headers: { cookie },
  });
  const inbox = inboxAnswer.parse(await scoped.json());
  expect(inbox.notifications).toHaveLength(1);
  expect(inbox.notifications[0]).toMatchObject({
    group: {},
    value: null,
    change: null,
    withheld: true,
    follow_up: null,
    follow_up_type: null,
  });
  const first = inbox.notifications[0];
  expect(first?.kind).toBe("alert");
  expect(
    first?.kind === "alert" ? first.follow_up_action : null,
  ).toBeUndefined();
  await migrator.query(
    `update catalog_node set attrs=attrs||'{"row_scoped":false}'::jsonb where id='dataset:inbox_permitted'`,
  );
  await publishCatalog();
  const replaced = await from(app, "/api/v1/me/notifications", {
    headers: { cookie },
  });
  expect(await replaced.json()).toMatchObject({
    notifications: [
      {
        link: "/catalog/metrics/inbox_permitted/inbox_permitted_sales",
        value: null,
        change: null,
        group: {},
        withheld: true,
        follow_up: null,
      },
    ],
  });
});
it("links an item to the project's template, or nowhere, while its section is off", async () => {
  const cookie = await signIn(built, ["viewer"]);
  const session = await built.auth.api.getSession({
    headers: new Headers({ cookie }),
  });
  if (!session) throw new Error("Missing person");
  await migrator.query(
    "insert into notification(recipient_user_id,rule,severity,metric,period,\"group\",withheld,link) values($1,'linked','warning','shop.sales','2026-11-16','{}',true,'/catalog/metrics/shop/sales')",
    [session.user.id],
  );
  const listed = async (links: Record<string, string | null>) => {
    const served = createApp({
      pool,
      auth: built.auth,
      logger,
      gitSha: "test",
      notifications: createNotifications(pool, {
        gitSha,
        authorizer,
        datasets: { names: () => [], attributes: () => Promise.resolve(null) },
        audit: createAuditLog(auditPool, pool),
        ui: { enabled: true, sections: { off: ["catalog"] }, links },
      }),
    });
    const response = await from(served, "/api/v1/me/notifications", {
      headers: { cookie },
    });
    expect(response.status).toBe(200);
    return inboxAnswer.parse(await response.json()).notifications;
  };
  const target = { kind: "metric", key: { dataset: "shop", name: "sales" } };
  expect(
    await listed({ metric: "https://bi.example.com/m/{dataset}/{name}" }),
  ).toMatchObject([
    { link: "https://bi.example.com/m/shop/sales", link_target: target },
  ]);
  expect(await listed({ metric: null })).toMatchObject([
    { link: null, link_target: target },
  ]);
  expect(
    await (
      await from(app, "/api/v1/me/notifications", { headers: { cookie } })
    ).json(),
  ).toMatchObject({
    notifications: [
      { link: "/catalog/metrics/shop/sales", link_target: target },
    ],
  });
});

it("refuses mark-read during impersonation", async () => {
  const admin = await signIn(built, ["admin"]);
  const targetCookie = await signIn(built, ["viewer"]);
  const target = await built.auth.api.getSession({
    headers: new Headers({ cookie: targetCookie }),
  });
  if (!target) throw new Error("Missing target");
  const started = await from(app, "/api/auth/impersonation/start", {
    method: "POST",
    headers: {
      cookie: admin,
      origin: BASE,
      "content-type": "application/json",
    },
    body: JSON.stringify({ person_id: target.user.id }),
  });
  expect(started.status).toBe(200);
  const cookie = started.headers
    .getSetCookie()
    .map((each) => each.split(";")[0])
    .join("; ");
  expect(
    (
      await from(app, `/api/v1/me/notifications/${randomUUID()}/read`, {
        method: "POST",
        headers: { cookie, origin: BASE },
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await from(app, "/api/v1/me/notifications/read", {
        method: "POST",
        headers: { cookie, origin: BASE },
      })
    ).status,
  ).toBe(403);
});

it("marks all and only the caller's unread notifications in one audited transaction", async () => {
  const cookie = await signIn(built, ["viewer"]);
  const otherCookie = await signIn(built, ["viewer"]);
  const session = await built.auth.api.getSession({
    headers: new Headers({ cookie }),
  });
  const other = await built.auth.api.getSession({
    headers: new Headers({ cookie: otherCookie }),
  });
  if (!session || !other) throw new Error("Missing inbox people");
  await migrator.query(
    "insert into notification(recipient_user_id,rule,severity,metric,period,\"group\",withheld,link) select id,rule,'warning','shop.sales','2026-11-16','{}',true,'/catalog/metrics/shop/sales' from unnest($1::text[]) as people(id) cross join unnest(array['bulk_one','bulk_two']) as rules(rule)",
    [[session.user.id, other.user.id]],
  );
  const response = await from(app, "/api/v1/me/notifications/read", {
    method: "POST",
    headers: { cookie, origin: BASE },
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ read: true });
  expect(
    (
      await pool.query(
        "select recipient_user_id, count(*)::int as count from notification where recipient_user_id=any($1) and read_at is null group by recipient_user_id",
        [[session.user.id, other.user.id]],
      )
    ).rows,
  ).toEqual([{ recipient_user_id: other.user.id, count: 2 }]);
  expect(
    (
      await pool.query(
        "select principal_id,roles,via,action,decision from audit_event where request_id=$1 and action='read_all'",
        [response.headers.get("x-request-id")],
      )
    ).rows,
  ).toEqual([
    {
      principal_id: session.user.id,
      roles: ["viewer"],
      via: "browser",
      action: "read_all",
      decision: "allow",
    },
  ]);
  await migrator.query(
    "create function refuse_bulk_read_audit() returns trigger language plpgsql as $$ begin if new.action='read_all' then raise exception 'audit unavailable'; end if; return new; end $$",
  );
  await migrator.query(
    "create trigger refuse_bulk_read_audit before insert on audit_event for each row execute function refuse_bulk_read_audit()",
  );
  try {
    const refused = await from(app, "/api/v1/me/notifications/read", {
      method: "POST",
      headers: { cookie: otherCookie, origin: BASE },
    });
    expect(refused.status).toBe(503);
    expect(
      (
        await pool.query(
          "select count(*)::int as count from notification where recipient_user_id=$1 and read_at is null",
          [other.user.id],
        )
      ).rows,
    ).toEqual([{ count: 2 }]);
  } finally {
    await migrator.query("drop trigger refuse_bulk_read_audit on audit_event");
    await migrator.query("drop function refuse_bulk_read_audit()");
  }
});

it.each(["/me/notifications", "/me/notifications/count"])(
  "audits %s against the caller and request before returning it",
  async (path) => {
    const cookie = await signIn(built, ["viewer"]);
    const session = await built.auth.api.getSession({
      headers: new Headers({ cookie }),
    });
    if (!session) throw new Error("Missing inbox person");
    const response = await from(app, `/api/v1${path}`, {
      headers: { cookie, origin: BASE },
    });
    expect(response.status).toBe(200);
    expect(
      (
        await pool.query(
          "select principal_id,resource_id,roles,via,decision from audit_event where request_id=$1 and resource_kind='notifications' and action='view'",
          [response.headers.get("x-request-id")],
        )
      ).rows,
    ).toEqual([
      {
        principal_id: session.user.id,
        resource_id: session.user.id,
        roles: ["viewer"],
        via: "browser",
        decision: "allow",
      },
    ]);
  },
);

it("withholds inbox counts when the audit write fails", async () => {
  const cookie = await signIn(built, ["viewer"]);
  await migrator.query(
    "create function refuse_inbox_count_audit() returns trigger language plpgsql as $$ begin if new.resource_kind='notifications' and new.action='view' then raise exception 'audit unavailable'; end if; return new; end $$",
  );
  await migrator.query(
    "create trigger refuse_inbox_count_audit before insert on audit_event for each row execute function refuse_inbox_count_audit()",
  );
  try {
    const response = await from(app, "/api/v1/me/notifications/count", {
      headers: { cookie, origin: BASE },
    });
    expect(response.status).toBe(503);
    expect(await response.json()).not.toHaveProperty("unread_count");
  } finally {
    await migrator.query(
      "drop trigger refuse_inbox_count_audit on audit_event",
    );
    await migrator.query("drop function refuse_inbox_count_audit()");
  }
});

it("routes each alert independently and exposes only inbox deliveries in inbox routes", async () => {
  const cookie = await signIn(built, ["viewer"]);
  const session = await built.auth.api.getSession({
    headers: new Headers({ cookie }),
  });
  if (!session) throw new Error("Missing person");
  const recipient = session.user.id;
  const rules = [
    "existing",
    "inherited",
    "email_only",
    "slack_only",
    "muted",
    "inbox_and_email",
    "unavailable",
  ];
  const { rows } = await migrator.query<{ id: string; rule: string }>(
    `insert into notification(recipient_user_id,rule,severity,metric,period,"group",withheld,link)
     select $1,rule,'warning','shop.sales',current_date,'{}',true,'/catalog/metrics/shop/sales'
     from unnest($2::text[]) as rules(rule) returning id,rule`,
    [recipient, rules],
  );
  const ids = new Map(rows.map(({ id, rule }) => [rule, id]));
  await migrator.query(
    `insert into notification_setting(user_id,channels,rule_channels)
     values($1,array['inbox'],'{"email_only":["email"],"slack_only":["slack"],"muted":[],"inbox_and_email":["inbox","email"],"unavailable":["slack"]}')`,
    [recipient],
  );
  for (const { id, rule } of rows.filter(({ rule }) => rule !== "existing"))
    await pool.query("select notification_queue($1,$2)", [
      id,
      rule === "unavailable" ? ["inbox", "email"] : ["inbox", "email", "slack"],
    ]);
  expect(
    (
      await migrator.query(
        `select n.rule,d.channel,d.status from notification n join notification_delivery d on n.id=d.notification_id
         where n.recipient_user_id=$1 order by n.rule,d.channel`,
        [recipient],
      )
    ).rows,
  ).toEqual([
    { rule: "email_only", channel: "email", status: "pending" },
    { rule: "inbox_and_email", channel: "email", status: "pending" },
    { rule: "inbox_and_email", channel: "inbox", status: "done" },
    { rule: "inherited", channel: "inbox", status: "done" },
    { rule: "slack_only", channel: "slack", status: "pending" },
  ]);
  const headers = { cookie, origin: BASE };
  const listing = inboxAnswer.parse(
    await (await from(app, "/api/v1/me/notifications", { headers })).json(),
  );
  expect(
    listing.notifications
      .map((notice) => (notice.kind === "alert" ? notice.rule : notice.kind))
      .sort(),
  ).toEqual(["existing", "inbox_and_email", "inherited"]);
  expect(listing.unread_count).toBe(3);
  // The messages claim exactly the rows on the page, once each.
  expect(listing.messages?.flatMap(({ ids }) => ids).sort()).toEqual(
    listing.notifications.map(({ id }) => id).sort(),
  );
  expect(listing.messages?.reduce((sum, { unread }) => sum + unread, 0)).toBe(
    3,
  );
  expect(
    await (
      await from(app, "/api/v1/me/notifications/count", { headers })
    ).json(),
  ).toEqual({ unread_count: 3 });
  const readPath = "/api/v1/me/notifications";
  const emailOnly = ids.get("email_only");
  if (!emailOnly) throw new Error("Missing email-only notification");
  expect(
    (
      await from(app, `${readPath}/${emailOnly}/read`, {
        headers,
        method: "POST",
      })
    ).status,
  ).toBe(404);
  expect(
    (await from(app, `${readPath}/read`, { headers, method: "POST" })).status,
  ).toBe(200);
  expect(
    (
      await migrator.query(
        "select rule from notification where recipient_user_id=$1 and read_at is not null order by rule",
        [recipient],
      )
    ).rows,
  ).toEqual([
    { rule: "existing" },
    { rule: "inbox_and_email" },
    { rule: "inherited" },
  ]);
});

it("keeps the rows of an alert apart once its metric or severity was edited within the period", async () => {
  const cookie = await signIn(built, ["viewer"]);
  const session = await built.auth.api.getSession({
    headers: new Headers({ cookie }),
  });
  if (!session) throw new Error("Missing person");
  const ids: string[] = [];
  for (const [n, [metric, severity]] of (
    [
      ["shop.sales", "warning"],
      ["shop.sales", "critical"],
      ["shop.orders", "warning"],
      ["shop.sales", "warning"],
    ] as const
  ).entries())
    ids[n] =
      (
        await migrator.query<{ id: string }>(
          `insert into notification(recipient_user_id,rule,severity,metric,period,"group",withheld,link,created_at)
           values($1,'edited',$2,$3,'2026-11-16',$4,false,'/catalog/metrics/shop/sales',timestamptz '2026-11-25 12:00:00+00' - $5 * interval '1 second') returning id`,
          [session.user.id, severity, metric, { n }, n],
        )
      ).rows[0]?.id ?? "";
  const answer = inboxAnswer.parse(
    await (
      await from(app, "/api/v1/me/notifications", {
        headers: { cookie, origin: BASE },
      })
    ).json(),
  );
  expect(answer.messages).toEqual(
    [[ids[0], ids[3]], [ids[1]], [ids[2]]].map((each) => ({
      rule: "edited",
      period: "2026-11-16",
      ids: each,
      unread: each.length,
    })),
  );
});

it("says which email or Slack message of an entry did not arrive, from the newest send, never for the person's own choice, and only to its reader", async () => {
  const reader = async () => {
    const cookie = await signIn(built, ["viewer"]);
    const session = await built.auth.api.getSession({
      headers: new Headers({ cookie }),
    });
    if (!session) throw new Error("Missing person");
    return { cookie, id: session.user.id };
  };
  const [one, other] = [await reader(), await reader()];
  const notice = async (user: string, rule: string, severity = "warning") =>
    (
      await migrator.query<{ id: string }>(
        `insert into notification(recipient_user_id,rule,severity,metric,period,"group",withheld,link)
         values($1,$2,$3,'shop.sales','2026-11-16','{}',false,'/catalog/metrics/shop/sales') returning id`,
        [user, rule, severity],
      )
    ).rows[0]?.id ?? "";
  const message = async (
    user: string,
    rule: string,
    channel: string,
    reasons: string[],
    severity = "warning",
    released = true,
  ) => {
    const id = (
      await migrator.query<{ id: string }>(
        `insert into alert_message(recipient_user_id,channel,rule,period) values($1,$2,$3,'2026-11-16') returning id`,
        [user, channel, rule],
      )
    ).rows[0]?.id;
    for (const [index, reason] of reasons.entries())
      await migrator.query(
        `insert into alert_message_event(message_id,sequence,recipient_user_id,channel,rule,kind,due_at,state,status,reason,attempted_at,released_at)
          select $1,$2,$3,$4,$5,'fired',now(),$6,case $7 when 'ok' then 'done' when 'cancelled' then 'cancelled' else 'failed' end,
            nullif($7,'cancelled'),case when $7<>'cancelled' then now() end,case when $8 and $7<>'cancelled' then now() end`,
        [
          id,
          index + 1,
          user,
          channel,
          rule,
          {
            metric: "shop.sales",
            severity,
            message_limit: { count: 3, per: "week", week_starts: "monday" },
          },
          reason,
          released,
        ],
      );
  };
  for (const rule of [
    "failed",
    "arrived_later",
    "muted",
    "turned_off",
    "critical_only",
    "not_checked",
    "waited",
    "withdrawn",
    "held_back",
    "held_then_told",
  ])
    await notice(one.id, rule);
  await message(one.id, "held_back", "slack", ["ok", "message_limit"]);
  await message(one.id, "held_then_told", "slack", ["message_limit", "ok"]);
  await message(one.id, "failed", "slack", ["ok", "slack_user_not_found"]);
  await message(one.id, "failed", "email", ["ok"]);
  await message(one.id, "arrived_later", "slack", ["network", "ok"]);
  await message(one.id, "muted", "slack", ["recipient_unavailable"]);
  await message(one.id, "turned_off", "slack", ["channel_disabled"]);
  await message(one.id, "critical_only", "slack", ["network"], "critical");
  await message(
    one.id,
    "not_checked",
    "slack",
    ["sender_failed"],
    "warning",
    false,
  );
  await message(one.id, "waited", "slack", ["network", "cancelled"]);
  await message(one.id, "withdrawn", "slack", ["ok", "cancelled"]);
  await migrator.query(
    "update alert_message set withdrawn_at=now() where recipient_user_id=$1 and rule='withdrawn'",
    [one.id],
  );
  // A digest failed for two values; after one of them a message arrived.
  const digest = async (rule: string) => {
    for (const country of ["DK", "SE"]) {
      const { rows } = await migrator.query<{ id: string }>(
        `insert into notification(recipient_user_id,rule,severity,metric,period,"group",withheld,link)
         values($1,$2,'warning','shop.sales','2026-11-16',$3,false,'/catalog/metrics/shop/sales') returning id`,
        [one.id, rule, { country }],
      );
      await migrator.query(
        `insert into notification_delivery(notification_id,channel,status,reason,due_at,batch_key,attempted_at)
          values($1,'email','failed','timeout',now(),'test',now()-interval '1 hour')
          on conflict (notification_id,channel) do update set status='failed',reason='timeout',attempted_at=now()-interval '1 hour'`,
        [rows[0]?.id],
      );
    }
  };
  await digest("digest");
  await digest("digest_then_message");
  await message(one.id, "digest_then_message", "email", ["ok"]);
  await notice(other.id, "failed");
  const undelivered = async (cookie: string) =>
    Object.fromEntries(
      (
        inboxAnswer.parse(
          await (
            await from(app, "/api/v1/me/notifications", {
              headers: { cookie, origin: BASE },
            })
          ).json(),
        ).messages ?? []
      ).flatMap((entry) =>
        entry.undelivered === undefined
          ? []
          : [
              [
                entry.rule,
                entry.undelivered.map(({ channel, reason, uncertain }) => [
                  channel,
                  reason,
                  uncertain,
                ]),
              ],
            ],
      ),
    ) as Record<string, unknown[][]>;
  expect(await undelivered(one.cookie)).toEqual({
    failed: [["slack", "slack_user_not_found", false]],
    not_checked: [["slack", "not_reviewed", false]],
    waited: [["slack", "expired", false]],
    digest: [["email", "timeout", true]],
    held_back: [["slack", "message_limit", false]],
  });
  // The reader's own limit held it back: the words name it, and no failure.
  expect(
    inboxAnswer
      .parse(
        await (
          await from(app, "/api/v1/me/notifications", {
            headers: { cookie: one.cookie, origin: BASE },
          })
        ).json(),
      )
      .messages?.find((entry) => entry.rule === "held_back")?.undelivered?.[0]
      ?.message,
  ).toBe("This alert reached its limit of 3 messages a week.");
  expect(await undelivered(other.cookie)).toEqual({});
});

it("groups the rows of one rule and period into one message per page, in order, and recounts unread", async () => {
  const cookie = await signIn(built, ["viewer"]);
  const session = await built.auth.api.getSession({
    headers: new Headers({ cookie }),
  });
  if (!session) throw new Error("Missing person");
  const recipient = session.user.id;
  const {
    rows: [question],
  } = await migrator.query<{ id: string }>(
    "insert into question(resource_kind,resource_key,title,asked_via,assignee_kind) values('metric','shop.sales','Why?','web','admins') returning id",
  );
  if (!question) throw new Error("Missing question");
  // Newest first: three rows of one rule and period, a row of another rule, a
  // question notice, a withheld row of the first rule, two more of the first
  // rule, then 47 rows of a filler rule so the page ends inside it.
  const alert = async (
    n: number,
    rule: string,
    period: string,
    group: object,
    withheld = false,
  ) =>
    (
      await migrator.query<{ id: string }>(
        `insert into notification(recipient_user_id,rule,severity,metric,period,"group",withheld,link,created_at)
         values($1,$2,'warning','shop.sales',$3,$4,$5,'/catalog/metrics/shop/sales',timestamptz '2026-11-25 12:00:00+00' - $6 * interval '1 second') returning id`,
        [recipient, rule, period, group, withheld, n],
      )
    ).rows[0]?.id ?? "";
  const ids: string[] = [];
  for (const [n, group] of [
    [0, { country: "DK" }],
    [1, { country: "SE" }],
    [2, { country: "NO" }],
  ] as const)
    ids[n] = await alert(n, "sales_down", "2026-11-16", group);
  ids[3] = await alert(3, "orders_down", "2026-11-16", {});
  ids[4] =
    (
      await migrator.query<{ id: string }>(
        `insert into notification(recipient_user_id,kind,rule,question_id,question_event,question_label,question_routed_to,"group",withheld,link,created_at)
       values($1,'question','question:asked',$2::uuid,'asked','Sales','the admins','{}',false,'/questions/'||$2::uuid::text,timestamptz '2026-11-25 12:00:00+00' - interval '4 seconds') returning id`,
        [recipient, question.id],
      )
    ).rows[0]?.id ?? "";
  ids[5] = await alert(5, "sales_down", "2026-11-16", {}, true);
  ids[6] = await alert(6, "sales_down", "2026-11-16", { country: "FI" });
  ids[7] = await alert(7, "sales_down", "2026-11-16", { country: "DE" });
  for (let n = 8; n < 55; n++)
    ids[n] = await alert(n, "filler", "2026-10-01", { n });
  const headers = { cookie, origin: BASE };
  const page = async (cursor?: string) =>
    inboxAnswer.parse(
      await (
        await from(
          app,
          `/api/v1/me/notifications${cursor === undefined ? "" : `?cursor=${cursor}`}`,
          { headers },
        )
      ).json(),
    );
  const claims = (answer: Awaited<ReturnType<typeof page>>) =>
    answer.messages?.map(({ rule, period, ids, unread }) => ({
      rule,
      period,
      ids,
      unread,
    }));
  const first = await page();
  expect(first.notifications.map(({ id }) => id)).toEqual(ids.slice(0, 50));
  expect(claims(first)).toEqual([
    {
      rule: "sales_down",
      period: "2026-11-16",
      ids: [ids[0], ids[1], ids[2], ids[5], ids[6], ids[7]],
      unread: 6,
    },
    { rule: "orders_down", period: "2026-11-16", ids: [ids[3]], unread: 1 },
    { rule: null, period: null, ids: [ids[4]], unread: 1 },
    {
      rule: "filler",
      period: "2026-10-01",
      ids: ids.slice(8, 50),
      unread: 42,
    },
  ]);
  // Marking one row read lowers only its message's unread count.
  expect(
    (
      await from(app, `/api/v1/me/notifications/${ids[1] ?? ""}/read`, {
        method: "POST",
        headers,
      })
    ).status,
  ).toBe(200);
  const marked = await page();
  expect(
    claims(marked)?.map(({ ids, unread }) => [ids.length, unread]),
  ).toEqual([
    [6, 5],
    [1, 1],
    [1, 1],
    [42, 42],
  ]);
  // The next page claims only its own rows, though the filler rule continues.
  expect(first.next_cursor).toBe(ids[49]);
  const second = await page(first.next_cursor ?? undefined);
  expect(second.notifications.map(({ id }) => id)).toEqual(ids.slice(50));
  expect(claims(second)).toEqual([
    {
      rule: "filler",
      period: "2026-10-01",
      ids: ids.slice(50),
      unread: 5,
    },
  ]);
  expect(second.next_cursor).toBeNull();
});

it("narrows by rule and period within the person's own notifications only", async () => {
  const own = await signIn(built, ["viewer"]);
  const other = await signIn(built, ["viewer"]);
  const userOf = async (cookie: string) => {
    const session = await built.auth.api.getSession({
      headers: new Headers({ cookie }),
    });
    if (!session) throw new Error("Missing person");
    return session.user.id;
  };
  const insert = async (user: string, rule: string, period: string) => {
    const id = randomUUID();
    await migrator.query(
      "insert into notification(id,recipient_user_id,rule,severity,metric,period,\"group\",withheld,link) values($1,$2,$3,'warning','shop.sales',$4,'{}',true,'/catalog/metrics/shop/sales')",
      [id, user, rule, period],
    );
    return id;
  };
  const ownId = await userOf(own);
  const wanted = await insert(ownId, "returns", "2026-11-16");
  const earlier = await insert(ownId, "returns", "2026-10-19");
  const another = await insert(ownId, "sales", "2026-11-16");
  await insert(await userOf(other), "returns", "2026-11-16");
  const ids = async (query: string) => {
    const response = await from(app, `/api/v1/me/notifications?${query}`, {
      headers: { cookie: own, origin: BASE },
    });
    expect(response.status, query).toBe(200);
    return inboxAnswer
      .parse(await response.json())
      .notifications.map(({ id }) => id)
      .sort();
  };
  expect(await ids("rule=returns&period=2026-11-16")).toEqual([wanted]);
  expect(await ids("rule=returns")).toEqual([wanted, earlier].sort());
  expect(await ids("period=2026-11-16")).toEqual([wanted, another].sort());
  for (const query of ["period=0000-01-01", "rule=%00"]) {
    const refused = await from(app, `/api/v1/me/notifications?${query}`, {
      headers: { cookie: own, origin: BASE },
    });
    expect(refused.status, query).toBe(400);
  }
});
