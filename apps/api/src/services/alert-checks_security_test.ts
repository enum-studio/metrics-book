import { DEFAULT_UI } from "./ui.js";
import { datasetAttributes } from "../../test/project-catalog.js";
import { startCerbosPolicy } from "../../test/cerbos-policy.js";
import { deployRecordTypes } from "../db/migrate.js";
import type { CatalogRecordType } from "../access/page-catalog.js";
import { createApp } from "../app.js";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { fixtureSemanticDigest } from "../../test/anfra-fixture.js";
import { alertFixture, NOW, RULE } from "../../test/alerts-fixture.js";
import {
  BASE,
  from,
  migrator,
  pool,
  signIn,
} from "../../test/service-account.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import { type Authorizer, createAuthorizer } from "../access/authorize.js";
import { createAlertChecks, createNotifications } from "./alert-checks.js";
import { personalAlertId } from "./personal-alert-rows.js";
import { createMetricOwners } from "./metric-owners.js";
import { createRecordStore } from "./record-store.js";
import { createAuditLog } from "../audit/audit-log.js";

let fixture: Awaited<ReturnType<typeof alertFixture>>;
const jobs = new pg.Pool({ connectionString: roleUrl("jobs_rw") });
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const authorizer = createAuthorizer(cerbosUrl());
const rule = {
  ...RULE,
  notify: ["owner", "followers"],
  follow_up: { records: "metric_follow_up", assign: "owner" as const },
};
const recordTypes: CatalogRecordType[] = [
  {
    name: "metric_follow_up",
    attach: { metrics: "any", date: "point", narrow_by: [] },
    fields: [
      { name: "status", type: "choice", options: ["open", "done"] },
      { name: "assignee", type: "person" },
    ],
    edit: "role",
    roles: ["admin"],
  },
];
const datasets = {
  names: () => [RULE.metric.dataset],
  attributes: () => Promise.resolve(datasetAttributes(["domain:sales"])),
};
const audit = createAuditLog(auditPool, pool);
const owners = createMetricOwners({
  pool,
  logger,
  authorizer,
  baseUrl: new URL(BASE),
  catalog: datasets,
});
let worker: ReturnType<typeof createAlertChecks>;
const runs = new Set<string>();
const catalogSyncId = randomUUID();
async function identity(roles: string[]) {
  const cookie = await signIn(fixture.built, roles);
  const session = await fixture.built.auth.api.getSession({
    headers: new Headers({ cookie }),
  });
  if (!session) throw new Error("Missing person");
  return session.user;
}
async function enqueue() {
  const run = randomUUID();
  runs.add(run);
  await migrator.query(
    "insert into run(id,job,trigger,git_sha,status) values($1,'chain','manual','test','passed')",
    [run],
  );
  await migrator.query(
    "insert into run_step(run_id,name,kind,started_at,wall_ms,status) values($1,'publish','publish',now(),0,'passed')",
    [run],
  );
  const result = await jobs.query<{ id: string }>(
    "select alert_check_enqueue($1,$2) as id",
    [run, [RULE.metric.dataset]],
  );
  const id = result.rows[0]?.id;
  if (!id) throw new Error("Missing check");
  await migrator.query("update alert_check set requested_at=$2 where id=$1", [
    id,
    NOW,
  ]);
  return id;
}
/**
 * Drains a check until it ends, each time as if its wait were over, and
 * answers how many tries it took.
 */
async function settle(
  checking: Pick<ReturnType<typeof createAlertChecks>, "drain">,
  check: string,
): Promise<number> {
  for (let tries = 1; tries <= 5; tries++) {
    await checking.drain();
    const { rows } = await pool.query<{
      status: string;
      attempts: number;
      waits: boolean;
    }>(
      "select status,attempts,not_before>now() as waits from alert_check where id=$1",
      [check],
    );
    if (rows[0]?.status !== "pending") return tries;
    expect(rows[0]).toMatchObject({ attempts: tries, waits: true });
    await migrator.query(
      "update alert_check set not_before=now() where id=$1",
      [check],
    );
  }
  throw new Error("The check never ended");
}
beforeAll(async () => {
  fixture = await alertFixture();
  expect(
    (
      await pool.query("select id from catalog_node where id=$1", [
        `metric:${RULE.metric.dataset}.${RULE.metric.metric}`,
      ])
    ).rowCount,
  ).toBe(1);
  await deployRecordTypes(roleUrl("migrator"), recordTypes);
  await migrator.query(
    "insert into catalog_sync(id,git_sha,status,finished_at) values($1,'test','passed',clock_timestamp())",
    [catalogSyncId],
  );
  worker = createAlertChecks({
    ui: DEFAULT_UI,
    gitSha: "test",
    pool,
    listener: () => pool.connect(),
    rules: [rule],
    alerts: fixture.service,
    owners,
    datasets,
    authorizer,
    audit,
    records: createRecordStore(pool, authorizer, {
      actions: [],
      record_types: recordTypes,
    }),
    logger,
    now: () => NOW,
  });
}, 180_000);
afterAll(async () => {
  await worker.stop();
  await migrator.query("delete from catalog_sync where id=$1", [catalogSyncId]);
  await fixture.close();
  await jobs.end();
  await auditPool.end();
});

afterEach(async () => {
  await migrator.query("delete from metric_owner where metric_key=$1", [
    `${RULE.metric.dataset}.${RULE.metric.metric}`,
  ]);
  await migrator.query("delete from metric_follower where metric_key=$1", [
    `${RULE.metric.dataset}.${RULE.metric.metric}`,
  ]);
  await migrator.query(
    "delete from catalog_sync where run_id=any($1::uuid[])",
    [[...runs]],
  );
  await migrator.query("delete from run where id=any($1::uuid[])", [[...runs]]);
  runs.clear();
});

it("checks a data run's alerts once its catalog is written, or once the run has ended", async () => {
  const runner = await migrator.connect();
  const status = async (check: string) => {
    await worker.drain();
    const { rows } = await pool.query<{ status: string; run_id: string }>(
      "select status,run_id from alert_check where id=$1",
      [check],
    );
    if (!rows[0]) throw new Error("Missing check");
    return rows[0];
  };
  const checkOf = async (rule: string | undefined) =>
    (
      await pool.query<{ status: string; evaluated: number }>(
        "select status,evaluated from alert_check where personal_rule_id=$1",
        [rule],
      )
    ).rows;
  // The runner holds this lock for as long as it works on the run.
  const start = async (check: string) => {
    const { rows } = await migrator.query<{ run_id: string }>(
      "update run set status='running' from alert_check c where c.id=$1 and run.id=c.run_id returning run.id as run_id",
      [check],
    );
    const run = rows[0]?.run_id;
    if (!run) throw new Error("Missing run");
    await runner.query(
      "select pg_advisory_lock(hashtext('metrics_book.run'),hashtext($1))",
      [run],
    );
    return run;
  };
  const catalog = (run: string, result: string) =>
    migrator.query(
      "insert into catalog_sync(run_id,git_sha,status,started_at,finished_at) values($1,'test',$2,now()-interval '1 day',now())",
      [run, result],
    );
  try {
    const published = await enqueue();
    const run = await start(published);
    expect((await status(published)).status).toBe("pending");
    await catalog(run, "failed");
    expect((await status(published)).status).toBe("pending");
    // An alert saved meanwhile is checked at once.
    const owner = await identity(["admin"]);
    const { rows: saved } = await migrator.query<{ id: string }>(
      "insert into personal_alert_rule(user_id,label,metric,condition,grain,severity) values($1,'Saved meanwhile',$2,'{\"above\":1}','week','info') returning id",
      [owner.id, `${RULE.metric.dataset}.${RULE.metric.metric}`],
    );
    expect((await status(published)).status).toBe("pending");
    expect(
      (
        await pool.query(
          "select status from alert_check where personal_rule_id=$1",
          [saved[0]?.id],
        )
      ).rows,
    ).toEqual([{ status: "passed" }]);
    await migrator.query("delete from personal_alert_rule where user_id=$1", [
      owner.id,
    ]);
    await catalog(run, "skipped");
    expect((await status(published)).status).toBe("passed");

    const changed = await enqueue();
    const second = await start(changed);
    expect((await status(changed)).status).toBe("pending");
    await catalog(second, "passed");
    expect((await status(changed)).status).toBe("passed");

    const ended = await enqueue();
    await start(ended);
    expect((await status(ended)).status).toBe("pending");
    await migrator.query(
      "update run set status='failed' from alert_check c where c.id=$1 and run.id=c.run_id",
      [ended],
    );
    expect((await status(ended)).status).toBe("passed");

    // Its runner died: the row still says running, and nobody holds the lock.
    const left = await enqueue();
    await start(left);
    expect((await status(left)).status).toBe("pending");
    await runner.query("select pg_advisory_unlock_all()");
    expect((await status(left)).status).toBe("passed");

    // A deploy stopped the run: this version's catalog is still to come.
    const stopped = await enqueue();
    const resumer = await identity(["admin"]);
    const other = randomUUID();
    await migrator.query(
      "insert into catalog_sync(id,git_sha,status,started_at,finished_at) values($1,'another','passed',now()+interval '1 hour',now()+interval '1 hour')",
      [other],
    );
    let resumed: string | undefined;
    try {
      // An alert saved or resumed then waits too: it would find no metric and
      // pass without having looked at anything.
      resumed = (
        await migrator.query<{ id: string }>(
          "insert into personal_alert_rule(user_id,label,metric,condition,grain,severity) values($1,'Resumed after a deploy',$2,'{\"above\":1}','week','info') returning id",
          [resumer.id, `${RULE.metric.dataset}.${RULE.metric.metric}`],
        )
      ).rows[0]?.id;
      expect((await status(stopped)).status).toBe("pending");
      expect(await checkOf(resumed)).toEqual([
        { status: "pending", evaluated: 0 },
      ]);
    } finally {
      await migrator.query("delete from catalog_sync where id=$1", [other]);
    }
    expect((await status(stopped)).status).toBe("passed");
    expect(await checkOf(resumed)).toEqual([
      { status: "passed", evaluated: 1 },
    ]);
    await migrator.query("delete from personal_alert_rule where user_id=$1", [
      resumer.id,
    ]);
  } finally {
    await runner.query("select pg_advisory_unlock_all()");
    runner.release();
  }
});

it("notifies each active and authorized named person once across overlapping recipient selections", async () => {
  const owner = await identity(["admin"]);
  const named = await identity(["admin"]);
  const denied = await identity(["viewer"]);
  const suspended = await identity(["admin"]);
  await migrator.query(
    "update access_assignment set roles='{finance_viewer}',revision=revision+1 where accepted_user_id=$1",
    [denied.id],
  );
  await migrator.query(
    `update "user" set banned=true,ban_reason='Test suspension' where id=$1`,
    [suspended.id],
  );
  await migrator.query(
    "insert into metric_owner(metric_key,email,assigned_by) values($1,$2,'test')",
    [`${RULE.metric.dataset}.${RULE.metric.metric}`, owner.email],
  );
  const targeted = {
    ...RULE,
    name: "named_recipients",
    by: undefined,
    notify: [
      "owner",
      ...[owner, named, denied, suspended].map(({ id }) => `person:${id}`),
    ],
  };
  const { service } = fixture.withAuthorizer(authorizer, [targeted]);
  const checking = createAlertChecks({
    ui: DEFAULT_UI,
    gitSha: "test",
    pool,
    listener: () => pool.connect(),
    rules: [targeted],
    alerts: service,
    owners,
    datasets,
    authorizer,
    audit,
    records: createRecordStore(pool, authorizer, {
      actions: [],
      record_types: recordTypes,
    }),
    logger,
  });
  try {
    const id = await enqueue();
    await checking.drain();
    const notices = await pool.query<{
      recipient_user_id: string;
      withheld: boolean;
    }>("select recipient_user_id,withheld from notification where rule=$1", [
      targeted.name,
    ]);
    const expectedIds = [owner.id, named.id].sort();
    expect(
      notices.rows.map(({ recipient_user_id }) => recipient_user_id).sort(),
    ).toEqual(expectedIds);
    expect(notices.rows.every(({ withheld }) => !withheld)).toBe(true);
    const queries = await migrator.query<{ principal_id: string }>(
      "select distinct principal_id from audit_event where action='query' and via='alert_check' and client_id=$1",
      [id],
    );
    expect(queries.rows.map(({ principal_id }) => principal_id).sort()).toEqual(
      expectedIds,
    );
  } finally {
    await checking.stop();
  }
});

it("withholds group values and numbers without querying as a denied recipient, audits allowed reads and deduplicates reruns", async () => {
  const owner = await identity(["admin"]);
  const denied = await identity(["viewer"]);
  // A follower can lose permission after following. Keep that person's setting.
  await migrator.query(
    "update access_assignment set roles='{finance_viewer}',revision=revision+1 where accepted_user_id=$1",
    [denied.id],
  );
  const metric = `${RULE.metric.dataset}.${RULE.metric.metric}`;
  await migrator.query(
    "insert into metric_owner(metric_key,email,assigned_by) values($1,$2,'test')",
    [metric, owner.email],
  );
  await migrator.query(
    "insert into metric_follower(metric_key,user_id) values($1,$2)",
    [metric, denied.id],
  );
  const id = await enqueue();
  await worker.drain();
  const notifications = await pool.query(
    'select recipient_user_id,value,change,"group",withheld,follow_up,catalog_sync_id from notification where rule=$1 order by withheld',
    [RULE.name],
  );
  expect(notifications.rows.length).toBeGreaterThan(1);
  expect(notifications.rows[0]).toMatchObject({
    catalog_sync_id: catalogSyncId,
    withheld: false,
  });
  expect(notifications.rows.at(-1)).toMatchObject({
    recipient_user_id: denied.id,
    value: null,
    change: null,
    group: {},
    withheld: true,
    follow_up: null,
  });
  const anyString: unknown = expect.any(String);
  expect(notifications.rows[0]).toMatchObject({
    recipient_user_id: owner.id,
    withheld: false,
    follow_up: anyString,
  });
  const queries = await migrator.query(
    "select distinct principal_id,via,client_id from audit_event where action='query' and via='alert_check' and client_id=$1",
    [id],
  );
  expect(queries.rows).toEqual([
    { principal_id: owner.id, via: "alert_check", client_id: id },
  ]);
  const before = (await pool.query("select count(*) from alert_follow_up"))
    .rows;
  await migrator.query(
    "update alert_check set status='pending',finished_at=null where id=$1",
    [id],
  );
  await worker.drain();
  expect(
    (await pool.query("select id from notification where rule=$1", [RULE.name]))
      .rowCount,
  ).toBe(notifications.rowCount);
  expect(
    (await pool.query("select count(*) from alert_follow_up")).rows,
  ).toEqual(before);
  await migrator.query("delete from metric_owner where metric_key=$1", [
    metric,
  ]);
  await migrator.query("delete from metric_follower where metric_key=$1", [
    metric,
  ]);
  const fresh = await identity(["finance_viewer"]);
  await migrator.query(
    "insert into metric_follower(metric_key,user_id) values($1,$2)",
    [metric, fresh.id],
  );
  const reads = fixture.reads.length;
  const unqueryable = await enqueue();
  await worker.drain();
  expect(fixture.reads).toHaveLength(reads);
  expect(
    (
      await pool.query(
        "select id from notification where recipient_user_id=$1",
        [fresh.id],
      )
    ).rowCount,
  ).toBe(0);
  expect(
    (
      await pool.query(
        "select evaluated from alert_check where id=$1 and status='passed'",
        [unqueryable],
      )
    ).rows[0],
  ).toEqual({ evaluated: 0 });
  await migrator.query("delete from metric_follower where metric_key=$1", [
    metric,
  ]);
});
it("keeps queue and notification writes behind their lane's definers", async () => {
  await expect(
    pool.query(
      "insert into alert_check(run_id,datasets) values(gen_random_uuid(),'{}')",
    ),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    jobs.query("insert into notification default values"),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    jobs.query("insert into record default values"),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    pool.query("insert into notification default values"),
  ).rejects.toMatchObject({ code: "42501" });
});

it("requires admin permission for test, previews each recipient and writes only audit", async () => {
  const admin = await signIn(fixture.built, ["admin"]);
  const viewer = await signIn(fixture.built, ["viewer"]);
  const session = await fixture.built.auth.api.getSession({
    headers: new Headers({ cookie: admin }),
  });
  if (!session) throw new Error("Missing admin");
  const metric = `${RULE.metric.dataset}.${RULE.metric.metric}`;
  await migrator.query(
    "insert into metric_owner(metric_key,email,assigned_by) values($1,$2,'test')",
    [metric, session.user.email],
  );
  const app = createApp({
    pool,
    auth: fixture.built.auth,
    logger,
    gitSha: "test",
    alertService: fixture.service,
    alertChecks: worker,
  });
  const send = (cookie?: string) =>
    from(app, `/api/v1/alerts/${RULE.name}/test`, {
      method: "POST",
      headers: {
        ...(cookie ? { cookie } : {}),
        origin: BASE,
        "content-type": "application/json",
      },
      body: JSON.stringify({ dry_run: true, as: session.user.email }),
    });
  expect((await send()).status).toBe(401);
  expect((await send(viewer)).status).toBe(403);
  const before = (
    await pool.query(
      "select (select count(*) from notification) as notifications,(select count(*) from alert_follow_up) as follow_ups",
    )
  ).rows;
  const result = await send(admin);
  expect(result.status).toBe(200);
  const queryAudits = await migrator.query(
    "select distinct principal_id,roles,via,actor_person_id,preview_actor_id,request_id,decision from audit_event where action='query' and client_id=$1",
    [result.headers.get("x-request-id")],
  );
  expect(queryAudits.rows).toEqual([
    {
      principal_id: session.user.id,
      roles: ["admin"],
      via: "alert_test",
      actor_person_id: null,
      preview_actor_id: session.user.id,
      request_id: result.headers.get("x-request-id"),
      decision: "allow",
    },
  ]);
  const recipient: unknown = expect.objectContaining({
    recipient: session.user.id,
    email: session.user.email,
    withheld: false,
  });
  const notifications: unknown = expect.arrayContaining([recipient]);
  expect(await result.json()).toMatchObject({ notifications });
  // The same admin through another app is told who by id, never by address.
  // A service account cannot test a rule: its audit row would name it as the
  // preview actor, which must be a person.
  const told = await worker.test(
    {
      kind: "person",
      id: session.user.id,
      roles: ["admin"],
      attributes: {},
      via: "api",
      client_id: "another-app",
      connection: {
        kind: "oauth",
        id: "another-app",
        sessionId: null,
        issuedAt: 0,
        expiresAt: 0,
      },
    },
    randomUUID(),
    RULE.name,
  );
  expect(JSON.stringify(told)).toContain(session.user.id);
  expect(JSON.stringify(told)).not.toContain(session.user.email);
  expect(
    (
      await pool.query(
        "select (select count(*) from notification) as notifications,(select count(*) from alert_follow_up) as follow_ups",
      )
    ).rows,
  ).toEqual(before);
  await migrator.query("delete from metric_owner where metric_key=$1", [
    metric,
  ]);
});

it("rolls back a notification when its audit write fails", async () => {
  const user = await identity(["admin"]);
  const check = await enqueue();
  await migrator.query(
    "create function notification_audit_failure() returns trigger language plpgsql as $$ begin if new.resource_kind='notification' then raise exception 'audit unavailable'; end if; return new; end $$",
  );
  await migrator.query(
    "create trigger notification_audit_failure before insert on audit_event for each row execute function notification_audit_failure()",
  );
  try {
    await expect(
      pool.query("select notification_apply($1,$2,$3)", [
        check,
        user.id,
        JSON.stringify({
          rule: "audit_failure",
          severity: "warning",
          metric: `${RULE.metric.dataset}.${RULE.metric.metric}`,
          catalog_sync_id: catalogSyncId,
          semantic_source_digest: fixtureSemanticDigest(),
          period: "2026-11-16",
          group: {},
          value: null,
          change: null,
          withheld: true,
          link: "/catalog/metrics/shop/sales",
        }),
      ]),
    ).rejects.toMatchObject({ code: "P0001" });
    expect(
      (
        await pool.query(
          "select count(*) from notification where rule='audit_failure'",
        )
      ).rows,
    ).toEqual([{ count: "0" }]);
  } finally {
    await migrator.query(
      "drop trigger notification_audit_failure on audit_event",
    );
    await migrator.query("drop function notification_audit_failure()");
  }
});

it("delivers other recipients and later rules after quota and follow-up refusals, counting each failure", async () => {
  const limited = await identity(["admin"]);
  const allowed = await identity(["admin"]);
  const metric = `${RULE.metric.dataset}.${RULE.metric.metric}`;
  await migrator.query(
    "insert into metric_owner(metric_key,email,assigned_by) values($1,$2,'test')",
    [metric, limited.email],
  );
  await migrator.query(
    "insert into metric_follower(metric_key,user_id) values($1,$2)",
    [metric, allowed.id],
  );
  // Populate the actual limiter's database window. No wall clock bound is involved.
  await migrator.query(
    "insert into query_rate(principal_kind,principal_id,window_start,count,bucket) values('person',$1,to_timestamp(floor(extract(epoch from now()) / 86400) * 86400),10000,'query')",
    [limited.id],
  );
  if (!recordTypes[0]) throw new Error("Missing record type");
  await deployRecordTypes(roleUrl("migrator"), [
    ...recordTypes,
    { ...recordTypes[0], name: "refused_follow_up" },
  ]);
  const rules = [
    {
      ...rule,
      name: "refused_follow_up",
      follow_up: { records: "refused_follow_up", assign: "owner" as const },
    },
    { ...rule, name: "later_rule", follow_up: undefined },
  ];
  const runtime = fixture.withAuthorizer(authorizer, rules);
  const checking = createAlertChecks({
    ui: DEFAULT_UI,
    gitSha: "test",
    pool,
    listener: () => pool.connect(),
    rules,
    alerts: runtime.service,
    owners,
    datasets,
    authorizer,
    audit,
    records: createRecordStore(pool, authorizer, {
      actions: [],
      record_types: [
        ...recordTypes,
        { ...recordTypes[0], name: "refused_follow_up" },
      ],
    }),
    logger,
  });
  try {
    const id = await enqueue();
    expect(await settle(checking, id)).toBe(4);
    const result = await pool.query<{ rule: string; follow_up: string | null }>(
      "select rule,follow_up from notification where recipient_user_id=$1 and rule=any($2)",
      [allowed.id, rules.map((rule) => rule.name)],
    );
    expect(new Set(result.rows.map((row) => row.rule))).toEqual(
      new Set(rules.map((rule) => rule.name)),
    );
    expect(result.rows.every((row) => row.follow_up === null)).toBe(true);
    expect(
      (
        await pool.query(
          "select id from notification where recipient_user_id=$1",
          [limited.id],
        )
      ).rowCount,
    ).toBe(0);
    const count = (
      await pool.query<{ failures: number; evaluated: number; status: string }>(
        "select failures,evaluated,status from alert_check where id=$1",
        [id],
      )
    ).rows[0];
    expect(count?.status).toBe("failed");
    expect(count?.failures).toBeGreaterThanOrEqual(3);
    expect(count?.evaluated).toBe(4);
    expect(
      (
        await migrator.query(
          "select id from audit_event where principal_id='alerts' and decision='deny' and request_id=$1",
          [id],
        )
      ).rowCount,
    ).toBeGreaterThan(0);
  } finally {
    await checking.stop();
    await migrator.query("delete from query_rate where principal_id=$1", [
      limited.id,
    ]);
  }
});

it("refuses alert previews while impersonating", async () => {
  const admin = await signIn(fixture.built, ["admin"]);
  const target = await identity(["viewer"]);
  const app = createApp({
    pool,
    auth: fixture.built.auth,
    logger,
    gitSha: "test",
    alertService: fixture.service,
    alertChecks: worker,
  });
  const started = await from(app, "/api/auth/impersonation/start", {
    method: "POST",
    headers: {
      cookie: admin,
      origin: BASE,
      "content-type": "application/json",
    },
    body: JSON.stringify({ person_id: target.id }),
  });
  expect(started.status).toBe(200);
  const cookie = started.headers
    .getSetCookie()
    .map((each) => each.split(";")[0])
    .join("; ");
  const result = await from(app, `/api/v1/alerts/${RULE.name}/test`, {
    method: "POST",
    headers: { cookie, origin: BASE, "content-type": "application/json" },
    body: JSON.stringify({ dry_run: true }),
  });
  expect(result.status).toBe(403);
});

it("enforces withheld payloads and nonnegative, finished check counts in Postgres", async () => {
  const user = await identity(["viewer"]);
  await expect(
    migrator.query(
      `insert into notification(recipient_user_id,rule,severity,metric,period,"group",value,withheld,link) values($1,'bad_withheld','warning','shop.sales','2026-11-16','{}',1,true,'/catalog/metrics/shop/sales')`,
      [user.id],
    ),
  ).rejects.toMatchObject({
    code: "23514",
    constraint: "notification_withheld",
  });
  const id = await enqueue();
  await expect(
    migrator.query("update alert_check set evaluated=-1 where id=$1", [id]),
  ).rejects.toMatchObject({ code: "23514", constraint: "alert_check_counts" });
  await expect(
    migrator.query("update alert_check set status='passed' where id=$1", [id]),
  ).rejects.toMatchObject({
    code: "23514",
    constraint: "alert_check_finished",
  });
});

it("withholds recipient numbers from an admin denied query and records the recipient decision with the admin actor", async () => {
  const cookie = await signIn(fixture.built, ["admin"]);
  const caller = await fixture.built.auth.api.getSession({
    headers: new Headers({ cookie }),
  });
  if (!caller) throw new Error("Missing caller");
  const owner = await identity(["sales_viewer"]);
  await migrator.query(
    "insert into metric_owner(metric_key,email,assigned_by) values($1,$2,'test')",
    [`${RULE.metric.dataset}.${RULE.metric.metric}`, owner.email],
  );
  const cerbos = startCerbosPolicy({
    "dataset.yaml": `
    - actions: [query]
      effect: EFFECT_DENY
      roles: [admin]
      condition:
        match:
          expr: P.id == "${caller.user.id}"
`,
  });
  const guarded = createAuthorizer(cerbos.url);
  const runtime = fixture.withAuthorizer(guarded, [rule]);
  const checking = createAlertChecks({
    ui: DEFAULT_UI,
    gitSha: "test",
    pool,
    listener: () => pool.connect(),
    rules: [rule],
    alerts: runtime.service,
    owners,
    datasets,
    authorizer: guarded,
    audit,
    records: createRecordStore(pool, guarded, {
      actions: [],
      record_types: recordTypes,
    }),
    logger,
    now: () => NOW,
  });
  try {
    const app = createApp({
      pool,
      auth: fixture.built.auth,
      logger,
      gitSha: "test",
      alertService: runtime.service,
      alertChecks: checking,
    });
    const response = await from(app, `/api/v1/alerts/${RULE.name}/test`, {
      method: "POST",
      headers: { cookie, origin: BASE, "content-type": "application/json" },
      body: JSON.stringify({ dry_run: true, as: owner.email }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      failures: 0,
      notifications: [
        {
          recipient: owner.id,
          withheld: true,
          value: null,
          change: null,
          group: {},
          follow_up: null,
        },
      ],
    });
    const rows = await migrator.query(
      "select distinct principal_id,roles,via,actor_person_id,preview_actor_id,request_id,decision from audit_event where action='query' and client_id=$1",
      [response.headers.get("x-request-id")],
    );
    expect(
      (
        await pool.query("select count from query_rate where principal_id=$1", [
          owner.id,
        ])
      ).rows,
    ).toEqual([]);
    expect(
      (
        await pool.query<{ count: number }>(
          "select count from query_rate where principal_id=$1",
          [caller.user.id],
        )
      ).rows[0]?.count,
    ).toBeGreaterThan(0);
    expect(rows.rows).toEqual([
      {
        principal_id: owner.id,
        roles: ["sales_viewer"],
        via: "alert_test",
        actor_person_id: null,
        preview_actor_id: caller.user.id,
        request_id: response.headers.get("x-request-id"),
        decision: "allow",
      },
    ]);
  } finally {
    await checking.stop();
    cerbos.close();
  }
});

it("reports preview failures when the asking admin's query quota refuses evaluation", async () => {
  const cookie = await signIn(fixture.built, ["admin"]);
  const caller = await fixture.built.auth.api.getSession({
    headers: new Headers({ cookie }),
  });
  if (!caller) throw new Error("Missing caller");
  const owner = await identity(["admin"]);
  await migrator.query(
    "insert into metric_owner(metric_key,email,assigned_by) values($1,$2,'test')",
    [`${RULE.metric.dataset}.${RULE.metric.metric}`, owner.email],
  );
  await migrator.query(
    "insert into query_rate(principal_kind,principal_id,window_start,count,bucket) values('person',$1,to_timestamp(floor(extract(epoch from now())/86400)*86400),10000,'query')",
    [caller.user.id],
  );
  try {
    const app = createApp({
      pool,
      auth: fixture.built.auth,
      logger,
      gitSha: "test",
      alertService: fixture.service,
      alertChecks: worker,
    });
    const response = await from(app, `/api/v1/alerts/${RULE.name}/test`, {
      method: "POST",
      headers: { cookie, origin: BASE, "content-type": "application/json" },
      body: JSON.stringify({ dry_run: true }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      notifications: [],
      failures: 1,
      channels: [],
    });
    expect(
      (
        await pool.query("select count from query_rate where principal_id=$1", [
          owner.id,
        ])
      ).rows,
    ).toEqual([]);
  } finally {
    await migrator.query("delete from query_rate where principal_id=$1", [
      caller.user.id,
    ]);
  }
});

it("reserves the alerts service account name in Postgres", async () => {
  await expect(
    migrator.query(
      "insert into service_account(name,api_keys_allowed) values('alerts',false)",
    ),
  ).rejects.toMatchObject({
    code: "23514",
    constraint: "service_account_alerts_reserved",
  });
});

it("attaches follow-ups only to notifications inserted by that check and audits the attachment separately", async () => {
  const recipient = await identity(["admin"]);
  const first = await enqueue();
  const second = await enqueue();
  await expect(
    jobs.query("select notification_attach_follow_up($1,$2,$3)", [
      first,
      randomUUID(),
      randomUUID(),
    ]),
  ).rejects.toMatchObject({ code: "42501" });
  const notice = {
    catalog_sync_id: catalogSyncId,
    semantic_source_digest: fixtureSemanticDigest(),
    rule: "attachment",
    severity: "warning",
    metric: `${RULE.metric.dataset}.${RULE.metric.metric}`,
    period: "2026-10-12",
    group: {},
    value: "1",
    change: null,
    withheld: false,
    link: `/catalog/metrics/${RULE.metric.dataset}/${RULE.metric.metric}`,
    follow_up: null,
  };
  await expect(
    migrator.query(
      `insert into notification(recipient_user_id,rule,severity,metric,period,"group",value,withheld,link,catalog_sync_id)
    values($1,'old_writer','warning',$2,current_date,'{}',1,false,$3,$4)`,
      [recipient.id, notice.metric, notice.link, catalogSyncId],
    ),
  ).rejects.toMatchObject({ constraint: "notification_source_proof" });
  for (const proof of [undefined, "0".repeat(64)]) {
    expect(
      (
        await pool.query("select notification_apply($1,$2,$3) as id", [
          first,
          recipient.id,
          JSON.stringify({ ...notice, semantic_source_digest: proof }),
        ])
      ).rows,
    ).toEqual([{ id: null }]);
  }
  await migrator.query(
    "update catalog_node set attrs=jsonb_set(attrs,'{row_scoped}','true') where id=$1",
    [`dataset:${RULE.metric.dataset}`],
  );
  try {
    expect(
      (
        await pool.query("select notification_apply($1,$2,$3) as id", [
          first,
          recipient.id,
          JSON.stringify(notice),
        ])
      ).rows,
    ).toEqual([{ id: null }]);
  } finally {
    await migrator.query(
      "update catalog_node set attrs=jsonb_set(attrs,'{row_scoped}','false') where id=$1",
      [`dataset:${RULE.metric.dataset}`],
    );
  }
  const inserted = (
    await pool.query<{ id: string }>(
      "select notification_apply($1,$2,$3) as id",
      [first, recipient.id, JSON.stringify(notice)],
    )
  ).rows[0]?.id;
  expect(inserted).toBeTruthy();
  expect(
    (
      await pool.query("select notification_apply($1,$2,$3) as id", [
        second,
        recipient.id,
        JSON.stringify(notice),
      ])
    ).rows,
  ).toEqual([{ id: null }]);
  const followUp = await createRecordStore(pool, authorizer, {
    actions: [],
    record_types: recordTypes,
  }).openAlertFollowUp(
    first,
    notice.rule,
    notice.period,
    {},
    "metric_follow_up",
    RULE.metric.metric,
    recipient.id,
  );
  expect(
    (
      await pool.query(
        "select notification_attach_follow_up($1,$2,$3) as attached",
        [second, inserted, followUp],
      )
    ).rows,
  ).toEqual([{ attached: false }]);
  expect(
    (
      await pool.query(
        "select notification_attach_follow_up($1,$2,$3) as attached",
        [first, inserted, followUp],
      )
    ).rows,
  ).toEqual([{ attached: true }]);
  expect(
    (
      await migrator.query(
        "select action from audit_event where resource_kind='notification' and resource_id=$1 order by id",
        [inserted],
      )
    ).rows,
  ).toEqual([{ action: "notify" }, { action: "attach_follow_up" }]);
});

it("counts a refused follow-up attachment after delivering the notification", async () => {
  const owner = await identity(["admin"]);
  await migrator.query(
    "insert into metric_owner(metric_key,email,assigned_by) values($1,$2,'test')",
    [`${RULE.metric.dataset}.${RULE.metric.metric}`, owner.email],
  );
  await migrator.query(
    "create function refuse_notification_attachment() returns trigger language plpgsql as $$ begin return null; end $$",
  );
  await migrator.query(
    "create trigger refuse_notification_attachment before update of follow_up on notification for each row execute function refuse_notification_attachment()",
  );
  try {
    const check = await enqueue();
    await worker.drain();
    const notices = await pool.query<{ follow_up: string | null }>(
      "select follow_up from notification where recipient_user_id=$1",
      [owner.id],
    );
    expect(notices.rows.length).toBeGreaterThan(0);
    expect(notices.rows.every((row) => row.follow_up === null)).toBe(true);
    expect(
      (
        await pool.query(
          "select status,failures from alert_check where id=$1",
          [check],
        )
      ).rows,
    ).toEqual([{ status: "failed", failures: notices.rows.length }]);
    expect(
      (
        await pool.query(
          "select id from audit_event where request_id=$1 and action='attach_follow_up'",
          [check],
        )
      ).rows,
    ).toEqual([]);
  } finally {
    await migrator.query(
      "drop trigger refuse_notification_attachment on notification",
    );
    await migrator.query("drop function refuse_notification_attachment()");
  }
});

it("withholds alert preview details when catalog changes during the caller decision", async () => {
  const caller = await identity(["admin"]);
  const owner = await identity(["sales_viewer"]);
  const generation = randomUUID();
  await migrator.query(
    "insert into metric_owner(metric_key,email,assigned_by) values($1,$2,'test')",
    [`${RULE.metric.dataset}.${RULE.metric.metric}`, owner.email],
  );
  let changed = false;
  const changing: Authorizer = {
    hasAdminPermission: authorizer.hasAdminPermission,
    async authorize(principal, action, resources, options) {
      const decisions = await authorizer.authorize(
        principal,
        action,
        resources,
        options,
      );
      if (principal.id === caller.id && action === "query" && !changed) {
        changed = true;
        await migrator.query(
          "insert into catalog_sync(id,git_sha,status,finished_at) values($1,'test','passed',clock_timestamp())",
          [generation],
        );
      }
      return decisions;
    },
  };
  const checking = createAlertChecks({
    // The catalog is off: a tested notice links where the inbox would.
    ui: {
      ...DEFAULT_UI,
      sections: { off: ["catalog"] },
      links: { metric: "https://bi.example.com/m/{dataset}/{name}" },
    },
    gitSha: "test",
    pool,
    listener: () => pool.connect(),
    rules: [rule],
    alerts: fixture.service,
    owners,
    datasets,
    authorizer: changing,
    audit,
    records: createRecordStore(pool, changing, {
      actions: [],
      record_types: recordTypes,
    }),
    logger,
    now: () => NOW,
  });
  try {
    const response = await checking.test(
      {
        kind: "person",
        id: caller.id,
        roles: ["admin"],
        attributes: {},
        via: "browser",
        client_id: null,
      },
      randomUUID(),
      RULE.name,
      owner.email,
    );
    expect(changed).toBe(true);
    expect(response.notifications).toHaveLength(1);
    expect(response.notifications[0]).toMatchObject({
      withheld: true,
      value: null,
      change: null,
      group: {},
      link: `https://bi.example.com/m/${RULE.metric.dataset}/${RULE.metric.metric}`,
      link_target: {
        kind: "metric",
        key: { dataset: RULE.metric.dataset, name: RULE.metric.metric },
      },
    });
  } finally {
    await migrator.query("delete from catalog_sync where id=$1", [generation]);
  }
});

it("refuses the actual anfra calculation when the published source has different AML at the same git SHA", async () => {
  const owner = await identity(["admin"]);
  await migrator.query(
    "insert into metric_owner(metric_key,email,assigned_by) values($1,$2,'test')",
    [`${RULE.metric.dataset}.${RULE.metric.metric}`, owner.email],
  );
  const node = `dataset:${RULE.metric.dataset}`;
  await migrator.query(
    "update catalog_node set attrs=jsonb_set(attrs,'{semantic_source_digest}',to_jsonb($2::text)) where id=$1",
    [node, "f".repeat(64)],
  );
  try {
    const check = await enqueue();
    expect(await settle(worker, check)).toBe(4);
    expect(
      (
        await pool.query(
          "select failures,status from alert_check where id=$1",
          [check],
        )
      ).rows[0],
    ).toMatchObject({ status: "failed", failures: 1 });
    expect(
      (
        await pool.query(
          "select id from notification where recipient_user_id=$1",
          [owner.id],
        )
      ).rows,
    ).toEqual([]);
    expect(
      (
        await pool.query(
          "select id from audit_event where action='attach_follow_up' and request_id=$1",
          [check],
        )
      ).rows,
    ).toEqual([]);
  } finally {
    await migrator.query(
      "update catalog_node set attrs=jsonb_set(attrs,'{semantic_source_digest}',to_jsonb($2::text)) where id=$1",
      [node, fixtureSemanticDigest()],
    );
  }
});

it("requires the baked row rules to match published AML and stores only a link for scoped triggers", async () => {
  const owner = await identity(["admin"]);
  const denied = await identity(["finance_viewer"]);
  const scopedRule = {
    ...rule,
    metric: { ...rule.metric, metric: "number_of_orders" },
    when: { above: 0 },
    by: [],
  };
  const metric = `${rule.metric.dataset}.number_of_orders`;
  const primary = `${rule.metric.dataset}.${rule.metric.metric}`;
  const scopedCatalog = {
    ...fixture.datasets,
    semanticSourceDigest: fixtureSemanticDigest(),
    rowRules: (name: string) =>
      name === rule.metric.dataset
        ? [
            {
              field: "fct_orders_base__orders.channel",
              attribute: "channel",
              table: "marts.fct_orders_base__orders",
              column: "channel",
            },
          ]
        : [],
  };
  await migrator.query(
    "update access_assignment set attributes=$2::jsonb,revision=revision+1 where accepted_user_id=$1",
    [owner.id, { channel: ["direct"] }],
  );
  await migrator.query(
    `insert into catalog_node (id,kind,layer,name,attrs,dataset,datasets)
    select 'metric:'||$1,kind,layer,'number_of_orders',jsonb_set(attrs,'{values,date}','"fct_orders_base__orders.order_created_date"'),dataset,datasets from catalog_node where id='metric:'||$2`,
    [metric, primary],
  );
  const node = `dataset:${RULE.metric.dataset}`;
  await migrator.query(
    "insert into metric_owner(metric_key,email,assigned_by) values($1,$2,'test')",
    [metric, owner.email],
  );
  await migrator.query(
    "insert into metric_follower(metric_key,user_id) values($1,$2)",
    [metric, denied.id],
  );
  await migrator.query(
    `update catalog_node set attrs=attrs||'{"row_scoped":true}'::jsonb where id=$1`,
    [node],
  );
  try {
    const before = fixture.reads.length;
    const unproven = await enqueue();
    expect(await settle(worker, unproven)).toBe(4);
    expect(fixture.reads.length).toBe(before);
    expect(
      (
        await pool.query(
          "select failures,status from alert_check where id=$1",
          [unproven],
        )
      ).rows,
    ).toEqual([{ failures: 1, status: "failed" }]);
    const serving = fixture.withAuthorizer(
      authorizer,
      [scopedRule],
      undefined,
      scopedCatalog,
    );
    const direct = await serving.service.evaluate(
      {
        id: owner.id,
        kind: "person",
        roles: ["admin"],
        attributes: { channel: ["direct"] },
        client_id: null,
        via: "browser",
      },
      [scopedRule.name],
      NOW,
    );
    expect(direct[0]?.groups.some((answer) => answer.triggered)).toBe(true);
    const checking = createAlertChecks({
      ui: DEFAULT_UI,
      gitSha: "test",
      pool,
      listener: () => pool.connect(),
      rules: [scopedRule],
      alerts: serving.service,
      owners,
      datasets: scopedCatalog,
      authorizer,
      audit,
      records: createRecordStore(pool, authorizer, {
        actions: [],
        record_types: recordTypes,
      }),
      logger,
      now: () => NOW,
    });
    const check = await enqueue();
    await checking.drain();
    expect(
      (
        await pool.query(
          "select failures,status from alert_check where id=$1",
          [check],
        )
      ).rows,
    ).toEqual([{ failures: 0, status: "passed" }]);
    expect(
      (
        await pool.query(
          'select "group",value,change,withheld,follow_up from notification where recipient_user_id=$1 and metric=$2',
          [owner.id, metric],
        )
      ).rows,
    ).toEqual([
      { group: {}, value: null, change: null, withheld: true, follow_up: null },
    ]);
    expect(
      (
        await pool.query(
          "select id from notification where recipient_user_id=$1 and metric=$2",
          [denied.id, metric],
        )
      ).rows,
    ).toEqual([]);
    expect(
      (
        await pool.query(
          "select id from audit_event where action='attach_follow_up' and request_id=$1",
          [check],
        )
      ).rows,
    ).toEqual([]);
  } finally {
    await migrator.query("delete from metric_owner where metric_key=$1", [
      metric,
    ]);
    await migrator.query("delete from metric_follower where metric_key=$1", [
      metric,
    ]);
    await migrator.query("delete from catalog_node where id='metric:'||$1", [
      metric,
    ]);
    await migrator.query(
      `update catalog_node set attrs=attrs||'{"row_scoped":false}'::jsonb where id=$1`,
      [node],
    );
  }
});

it("never reads or signals a trigger for a primary dataset with a row-protected secondary source", async () => {
  const owner = await identity(["admin"]);
  const secondary = "ecommerce_profit";
  const primary = RULE.metric.dataset;
  const metric = `${primary}.${RULE.metric.metric}`;
  const scoped = {
    ...fixture.datasets,
    semanticSourceDigest: fixtureSemanticDigest(),
    rowRules: (name: string) =>
      name === secondary
        ? [{ field: "partners.country", attribute: "countries" }]
        : [],
  };
  await migrator.query(
    "insert into metric_owner(metric_key,email,assigned_by) values($1,$2,'test')",
    [metric, owner.email],
  );
  await migrator.query(
    "update catalog_node set attrs=jsonb_set(attrs,'{row_scoped}','true') where id='dataset:'||$1",
    [secondary],
  );
  await migrator.query(
    "update catalog_node set datasets=array[$1,$2] where id='metric:'||$3",
    [primary, secondary, metric],
  );
  try {
    const live = fixture.withAuthorizer(authorizer, [rule], undefined, scoped);
    const principal = {
      kind: "person" as const,
      id: owner.id,
      roles: ["admin"],
      attributes: { countries: ["DK"] },
      via: "browser" as const,
      client_id: null,
    };
    expect(await live.service.evaluate(principal, [rule.name], NOW)).toEqual(
      [],
    );
    const checks = createAlertChecks({
      ui: DEFAULT_UI,
      gitSha: "test",
      pool,
      listener: () => pool.connect(),
      rules: [rule],
      alerts: live.service,
      owners,
      datasets: scoped,
      authorizer,
      audit,
      records: createRecordStore(pool, authorizer, {
        actions: [],
        record_types: recordTypes,
      }),
      logger,
      now: () => NOW,
    });
    const preview = await checks.test(
      principal,
      randomUUID(),
      rule.name,
      owner.email,
    );
    expect(preview.notifications).toEqual([]);
    const check = await enqueue();
    const refused = await pool.query(
      "select notification_apply($1,$2,$3) as id",
      [
        check,
        owner.id,
        JSON.stringify({
          metric,
          rule: rule.name,
          severity: rule.severity,
          period: "2026-10-12",
          group: {},
          change: null,
          value: null,
          withheld: true,
          link: `/catalog/metrics/${primary}/${rule.metric.metric}`,
          row_scope_subject: owner.id,
          catalog_sync_id: catalogSyncId,
          semantic_source_digest: fixtureSemanticDigest(),
        }),
      ],
    );
    expect(refused.rows).toEqual([{ id: null }]);
    expect(await settle(checks, check)).toBe(4);
    expect(
      (
        await pool.query(
          "select evaluated,failures from alert_check where id=$1",
          [check],
        )
      ).rows,
    ).toEqual([{ evaluated: 0, failures: 1 }]);
    expect(
      (
        await pool.query(
          "select id from notification where metric=$1 and recipient_user_id=$2",
          [metric, owner.id],
        )
      ).rows,
    ).toEqual([]);
    expect(live.reads).toEqual([]);
    expect(
      (
        await pool.query(
          "select id from audit_event where client_id=$1 and action in ('query','attach_follow_up')",
          [check],
        )
      ).rows,
    ).toEqual([]);
  } finally {
    await migrator.query(
      "update catalog_node set datasets=array[$1] where id='metric:'||$2",
      [primary, metric],
    );
    await migrator.query(
      "update catalog_node set attrs=jsonb_set(attrs,'{row_scoped}','false') where id='dataset:'||$1",
      [secondary],
    );
  }
});

it("evaluates personal rules immediately as the creator and never delivers to a metric owner or follower", async () => {
  const creator = await identity(["admin"]);
  const other = await identity(["admin"]);
  const metric = `${RULE.metric.dataset}.${RULE.metric.metric}`;
  await migrator.query(
    "insert into metric_owner(metric_key,email,assigned_by) values($1,$2,'test')",
    [metric, other.email],
  );
  await migrator.query(
    "insert into metric_follower(metric_key,user_id) values($1,$2)",
    [metric, other.id],
  );
  const created = (
    await pool.query<{ id: string; revision: string }>(
      `insert into personal_alert_rule(user_id,label,metric,condition,grain,severity)
        values($1,'My alert',$2,'{"above":0}','week','warning') returning id,revision`,
      [creator.id, metric],
    )
  ).rows[0];
  if (!created) throw new Error("Missing personal rule");
  const check = (
    await migrator.query<{ id: string }>(
      `update alert_check set requested_at=$2 where personal_rule_id=$1
        and run_id is null and status='pending' returning id`,
      [created.id, NOW],
    )
  ).rows[0];
  if (!check) throw new Error("Missing initial personal evaluation");
  try {
    const fabricated = {
      personal_rule_id: created.id,
      personal_alert_revision: created.revision,
      rule: personalAlertId(created.id),
      metric,
      severity: "warning",
    };
    const foreign = await pool.query(
      "select notification_apply($1,$2,$3) as id",
      [check.id, other.id, JSON.stringify(fabricated)],
    );
    expect(foreign.rows).toEqual([{ id: null }]);
    await worker.drain();
    const notes = await pool.query(
      `select recipient_user_id,personal_alert_label,withheld,follow_up
      from notification where personal_rule_id=$1`,
      [created.id],
    );
    expect(notes.rows).toEqual([
      {
        recipient_user_id: creator.id,
        personal_alert_label: "My alert",
        withheld: false,
        follow_up: null,
      },
    ]);
    const caller = {
      kind: "person",
      id: creator.id,
      roles: ["admin"],
      attributes: {},
      via: "browser",
      client_id: null,
      connection: { kind: "session", id: "s-1" },
    } as const;
    const inbox = (access: typeof authorizer) =>
      createNotifications(pool, {
        ui: DEFAULT_UI,
        authorizer: access,
        datasets,
        audit,
        gitSha: "test",
      }).list({ ...caller, roles: ["admin"] }, false);
    expect((await inbox(authorizer)).notifications[0]).toMatchObject({
      withheld: false,
      label: "My alert",
    });
    const restricted = startCerbosPolicy({
      "dataset.yaml": `
    - actions: [describe]
      effect: EFFECT_DENY
      roles: [admin]
      condition:
        match:
          expr: P.id == "${creator.id}"
`,
    });
    try {
      expect(
        (await inbox(createAuthorizer(restricted.url))).notifications[0],
      ).toMatchObject({
        withheld: true,
        value: null,
        change: null,
        group: {},
      });
    } finally {
      restricted.close();
    }
    const reads = await migrator.query(
      "select distinct principal_id from audit_event where action='query' and via='alert_check' and client_id=$1",
      [check.id],
    );
    expect(reads.rows).toEqual([{ principal_id: creator.id }]);
    const told = async () =>
      (
        await pool.query<{ id: string }>(
          "select id from notification where personal_rule_id=$1",
          [created.id],
        )
      ).rows.map((note) => note.id);
    const first = await told();
    // Asked again without a reset, the same value tells no one.
    await migrator.query(
      "update alert_check set status='pending',finished_at=null,requested_at=$2 where personal_rule_id=$1",
      [created.id, NOW],
    );
    await worker.drain();
    expect(await told()).toEqual(first);
    const session = `reset-${randomUUID()}`;
    await migrator.query(
      "insert into session(id,user_id,token,expires_at,updated_at) values($1,$2,$1,now()+interval '1 hour',now())",
      [session, creator.id],
    );
    // The fixture's clock stands in an older week, which a reset today leaves
    // alone: its value moves to a period this one covers.
    const today = new Date().toISOString().slice(0, 10);
    await migrator.query("update notification set period=$2 where id=any($1)", [
      first,
      today,
    ]);
    await pool.query(
      "select alert_rule_reset($1,$2,'browser',null,$3,null,$4,$5,$6)",
      [creator.id, session, randomUUID(), created.id, created.revision, today],
    );
    expect(await told()).toEqual([]);
    await migrator.query(
      "update alert_check set requested_at=$2 where personal_rule_id=$1 and status='pending'",
      [created.id, NOW],
    );
    await worker.drain();
    const again = await told();
    expect(again).toHaveLength(1);
    expect(again).not.toEqual(first);
    await pool.query(
      "update personal_alert_rule set enabled=false where id=$1 and user_id=$2",
      [created.id, creator.id],
    );
    expect(
      (
        await pool.query(
          "select id from alert_check where personal_rule_id=$1",
          [created.id],
        )
      ).rows,
    ).toEqual([]);
  } finally {
    await pool.query(
      "delete from personal_alert_rule where id=$1 and user_id=$2",
      [created.id, creator.id],
    );
  }
});

it("does not evaluate a personal alert when its creator lacks current metric data permission", async () => {
  const creator = await identity(["finance_viewer"]);
  const created = (
    await pool.query<{ id: string }>(
      `insert into personal_alert_rule(user_id,label,metric,condition,grain,severity)
        values($1,'A denied rule',$2,'{"above":0}','week','warning') returning id`,
      [creator.id, `${RULE.metric.dataset}.${RULE.metric.metric}`],
    )
  ).rows[0];
  if (!created) throw new Error("Missing personal rule");
  try {
    const before = fixture.reads.length;
    await worker.drain();
    expect(fixture.reads).toHaveLength(before);
    expect(
      (
        await pool.query(
          "select id from notification where personal_rule_id=$1",
          [created.id],
        )
      ).rows,
    ).toEqual([]);
  } finally {
    await pool.query(
      "delete from personal_alert_rule where id=$1 and user_id=$2",
      [created.id, creator.id],
    );
  }
});

it("serializes a person's 32-rule cap and denies changing definition ownership", async () => {
  const creator = await identity(["admin"]);
  const other = await identity(["admin"]);
  const metric = `${RULE.metric.dataset}.${RULE.metric.metric}`;
  const add = (label: string) =>
    pool.query(
      `insert into personal_alert_rule(user_id,label,metric,condition,grain,severity,enabled)
       values($1,$2,$3,'{"above":0}','day','info',false)`,
      [creator.id, label, metric],
    );
  try {
    await pool.query(
      `insert into personal_alert_rule(user_id,label,metric,condition,grain,severity,enabled)
       select $1,'Draft '||i,$2,'{"above":0}','day','info',false from generate_series(1,31) i`,
      [creator.id, metric],
    );
    const results = await Promise.allSettled([add("Left"), add("Right")]);
    expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(
      1,
    );
    const refusal = results.find((result) => result.status === "rejected");
    expect(refusal).toMatchObject({
      reason: { code: "23514", constraint: "personal_alert_rule_limit" },
    });
    await expect(
      pool.query("update personal_alert_rule set user_id=$1 where user_id=$2", [
        other.id,
        creator.id,
      ]),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      jobs.query("select id from personal_alert_rule"),
    ).rejects.toMatchObject({ code: "42501" });
  } finally {
    await pool.query("delete from personal_alert_rule where user_id=$1", [
      creator.id,
    ]);
  }
});

it("evaluates a team rule per member, gives a denied member no notice and omits muted members", async () => {
  const policy = startCerbosPolicy({
    "dataset.yaml": `
    - actions: [query]
      effect: EFFECT_DENY
      roles: [team_denied]
`,
  });
  const allowed = await identity(["admin", "team_alert_readers"]);
  const denied = await identity(["team_denied", "team_alert_readers"]);
  const muted = await identity(["admin", "team_alert_readers"]);
  const created = (
    await migrator.query<{ id: string }>(
      `insert into team_alert_rule(role,label,metric,condition,grain,severity,created_by,updated_by)
    values('team_alert_readers','Team sales',$1,'{"below":1000000000}','week','warning',$2,$2) returning id`,
      [`${RULE.metric.dataset}.${RULE.metric.metric}`, allowed.id],
    )
  ).rows[0];
  if (!created) throw new Error("Missing team rule");
  try {
    await migrator.query(
      "insert into team_alert_mute(rule_id,user_id) values($1,$2)",
      [created.id, muted.id],
    );
    await migrator.query(
      "update alert_check set requested_at=$2 where team_rule_id=$1",
      [created.id, NOW],
    );
    const decider = createAuthorizer(policy.url);
    const teamWorker = createAlertChecks({
      ui: DEFAULT_UI,
      gitSha: "test",
      pool,
      listener: () => pool.connect(),
      rules: [],
      alerts: fixture.withAuthorizer(decider).service,
      owners,
      datasets,
      authorizer: decider,
      audit,
      records: createRecordStore(pool, decider, {
        actions: [],
        record_types: [],
      }),
      logger,
      now: () => NOW,
    });
    await teamWorker.drain();
    const rows = (
      await pool.query<{
        recipient_user_id: string;
        withheld: boolean;
        value: string | null;
      }>(
        "select recipient_user_id,withheld,value::text from notification where team_rule_id=$1 order by withheld",
        [created.id],
      )
    ).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.recipient_user_id).toBe(allowed.id);
    expect(rows[0]?.withheld).toBe(false);
    expect(rows.some((row) => row.recipient_user_id === denied.id)).toBe(false);
    const inbox = (access: ReturnType<typeof createAuthorizer>) =>
      createNotifications(pool, {
        ui: DEFAULT_UI,
        authorizer: access,
        datasets,
        audit,
        gitSha: "test",
      }).list(
        {
          kind: "person",
          id: allowed.id,
          roles: ["admin", "team_alert_readers"],
          attributes: {},
          via: "browser",
          client_id: null,
          connection: { kind: "session", id: "s-1" },
        },
        false,
      );
    expect((await inbox(decider)).notifications[0]).toMatchObject({
      withheld: false,
      label: "Team sales",
    });
    const noDescribe = startCerbosPolicy({
      "dataset.yaml": `
    - actions: [describe]
      effect: EFFECT_DENY
      roles: ["*"]
      condition:
        match:
          expr: P.id == "${allowed.id}"
`,
    });
    try {
      const [forced] = (await inbox(createAuthorizer(noDescribe.url)))
        .notifications;
      expect(forced).toMatchObject({ withheld: true, value: null });
      expect(forced).not.toHaveProperty("label");
    } finally {
      noDescribe.close();
    }
  } finally {
    await migrator.query("delete from team_alert_rule where id=$1", [
      created.id,
    ]);
    policy.close();
  }
});
