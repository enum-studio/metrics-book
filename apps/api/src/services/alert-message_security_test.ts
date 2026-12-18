import { randomUUID } from "node:crypto";
import { sentence } from "@metrics-book/charts";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { roleUrl, superuserUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import { datasetAttributes } from "../../test/project-catalog.js";
import {
  authorizer,
  BASE,
  build,
  migrator,
  pool,
  signIn,
} from "../../test/service-account.js";
import type { CatalogAlertRule } from "../access/page-catalog.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createAlertChecks } from "./alert-checks.js";
import type { AlertService } from "./alerts.js";
import { createMetricOwners } from "./metric-owners.js";
import { createNotificationDelivery } from "./notification-delivery.js";
import { createRecordStore } from "./record-store.js";
import { DEFAULT_UI } from "./ui.js";

// One message per person, alert, period and channel, from the check that
// queues it to the review that decides it afresh before anything is sent.
// Postgres, the queue's functions and Cerbos are real. Only the metric's
// values are given, so a test says what each check finds.
const built = build([]);
const jobs = new pg.Pool({ connectionString: roleUrl("jobs_rw") });
const writer = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const consumer = new pg.Client({ connectionString: superuserUrl() });
const audit = createAuditLog(writer, pool);
const gitSha = "alert-message-test";
const dataset = "message_sales";
const metric = `${dataset}.message_net_sales`;
const FIELD = "orders.region";
const PERIOD = "2026-11-01";
const CHANNELS = ["inbox", "email", "slack"];
const datasets = {
  names: () => [dataset],
  attributes: () => Promise.resolve(datasetAttributes(["domain:sales"])),
};
const runs: string[] = [];

type Answer = Awaited<ReturnType<AlertService["evaluate"]>>[number];
/** What the next check finds over the limit, and the tags it shows in the clear. */
let found: { regions: string[]; tags: string[] } = { regions: [], tags: [] };
const answerOf = (rule: CatalogAlertRule, shown?: Set<string>): Answer[] => {
  for (const tag of found.tags) shown?.add(tag);
  return [
    {
      rule: rule.name,
      when: rule.when,
      format: "0.0",
      severity: rule.severity,
      metric: rule.metric,
      period: { start: PERIOD, end: "2026-12-01" },
      groups: found.regions.map((region, index) => ({
        by: { [FIELD]: region },
        value: String(10.5 + index),
        compared: null,
        change: null,
        triggered: true,
      })),
    },
  ];
};

/** A project rule of its own, told to everyone who holds its role. */
function projectRule(role: string): CatalogAlertRule {
  return {
    name: `message_${role}`,
    metric: { dataset, metric: "message_net_sales" },
    when: { above: 1 },
    by: [FIELD],
    grain: "month",
    severity: "warning",
    notify: [role],
  };
}
const newRole = () => `team_${randomUUID().replaceAll("-", "").slice(0, 12)}`;

async function person(roles: string[], settings: { digest?: string } = {}) {
  const cookie = await signIn(built, roles);
  const session = await built.auth.api.getSession({
    headers: new Headers({ cookie }),
  });
  if (!session) throw new Error("Missing person");
  await migrator.query(
    "insert into notification_setting(user_id,channels,timezone,digest,digest_hour) values($1,$2,'UTC',$3,8)",
    [session.user.id, CHANNELS, settings.digest ?? "off"],
  );
  return session.user.id;
}
const setRoles = (user: string, roles: string[]) =>
  migrator.query(
    "update access_assignment set roles=$2,revision=revision+1 where accepted_user_id=$1",
    [user, roles],
  );
const publish = () =>
  migrator.query(
    "insert into catalog_sync(git_sha,status,finished_at) values($1,'passed',clock_timestamp())",
    [gitSha],
  );

/** One check after a publication that finds these regions over the limit. */
async function check(
  rules: CatalogAlertRule[],
  regions: string[],
  tags: string[] = [],
) {
  found = { regions, tags };
  const run = randomUUID();
  runs.push(run);
  await migrator.query(
    "insert into run(id,job,trigger,git_sha,status) values($1,'chain','manual','test','passed')",
    [run],
  );
  await migrator.query(
    "insert into run_step(run_id,name,kind,started_at,wall_ms,status) values($1,'publish','publish',now(),0,'passed')",
    [run],
  );
  const id = (
    await jobs.query<{ id: string }>(
      "select alert_check_enqueue($1,$2) as id",
      [run, [dataset]],
    )
  ).rows[0]?.id;
  const checks = createAlertChecks({
    ui: DEFAULT_UI,
    gitSha,
    pool,
    listener: () => pool.connect(),
    rules,
    notificationChannels: CHANNELS,
    alerts: {
      evaluate: (_principal, names, _asOf, _signal, _digest, shown) =>
        Promise.resolve(
          rules
            .filter(({ name }) => names.includes(name))
            .flatMap((rule) => answerOf(rule, shown)),
        ),
      evaluatePersonal: (_principal, _owner, rule, _asOf, _digest, shown) =>
        Promise.resolve(answerOf(rule, shown)),
    },
    owners: createMetricOwners({
      pool,
      logger,
      authorizer,
      baseUrl: new URL(BASE),
      catalog: datasets,
    }),
    datasets,
    authorizer,
    audit,
    records: createRecordStore(pool, authorizer, {
      actions: [],
      record_types: [],
    }),
    logger,
  });
  await checks.drain();
  expect(
    (
      await pool.query("select status,failures from alert_check where id=$1", [
        id,
      ])
    ).rows,
  ).toEqual([{ status: "passed", failures: 0 }]);
}

const deliveryDeps = {
  pool,
  gitSha,
  authorizer,
  datasets,
  audit,
  pages: {
    value_names: [
      { field: FIELD, datasets: [dataset], names: { dk: "Denmark" } },
    ],
  },
  brand: { locale: "da-DK", currency: "DKK" },
  onFailure: () => {
    throw new Error("unexpected timer");
  },
};
const review = () => createNotificationDelivery(deliveryDeps).review();

async function take() {
  return (
    await consumer.query<{ claim: { handle: string } | null }>(
      "select public.alert_message_take() as claim",
    )
  ).rows[0]?.claim?.handle;
}
async function claimed() {
  const handle = await take();
  if (!handle) throw new Error("Missing claim");
  return handle;
}
type Release = {
  send: boolean;
  channel?: string;
  kind?: string;
  outcome?: string;
  payload?: {
    message?: unknown;
    reply?: unknown;
    text?: string;
    html?: string;
  } | null;
};
async function release(handle: string) {
  return (
    await consumer.query<{ release: Release | null }>(
      "select public.alert_message_release($1) as release",
      [handle],
    )
  ).rows[0]?.release;
}
const finish = (handle: string, channel?: string, result = "ok") =>
  consumer.query("select public.alert_message_finish($1,$2,$3)", [
    handle,
    result,
    channel === "slack"
      ? { channel: "D0123ABCD", ts: "1766051234.000100", user: "U0MEMBER1" }
      : {},
  ]);
/** Claims, reviews, releases and finishes every due event, as the lane does. */
async function sendAll() {
  const sent: { handle: string; release: Release }[] = [];
  for (;;) {
    const handle = await take();
    if (!handle) return sent;
    expect(await release(handle)).toBeNull();
    await review();
    const released = await release(handle);
    if (!released) throw new Error("Missing release");
    sent.push({ handle, release: released });
    if (released.send) await finish(handle, released.channel);
  }
}
const on = (sent: Awaited<ReturnType<typeof sendAll>>, channel: string) => {
  const found = sent.filter((each) => each.release.channel === channel);
  if (found.length !== 1 || !found[0])
    throw new Error(
      `Expected one ${channel} event, got ${found.length.toString()}`,
    );
  return found[0];
};
/** The texts of Slack blocks, in order. */
const textsOf = (blocks: unknown) =>
  [...JSON.stringify(blocks).matchAll(/"text":("(?:[^"\\]|\\.)*")/g)].map(
    ([, text]) => JSON.parse(text ?? "null") as string,
  );

async function events(user: string) {
  return (
    await migrator.query<{
      channel: string;
      kind: string;
      status: string;
      reason: string | null;
      outcome: string | null;
      payload: boolean;
      withdrawn: boolean;
    }>(
      `select e.channel,e.kind,e.status,e.reason,e.outcome,e.payload is not null as payload,m.withdrawn_at is not null as withdrawn
        from alert_message_event e join alert_message m on m.id=e.message_id
        where e.recipient_user_id=$1 order by e.channel,e.sequence`,
      [user],
    )
  ).rows;
}
async function inbox(user: string) {
  return (
    await migrator.query<{
      channel: string;
      status: string;
      count: number;
      visible: boolean;
    }>(
      `select d.channel,d.status,count(*)::int as count,bool_and(n.inbox_visible) as visible
        from notification n join notification_delivery d on d.notification_id=n.id
        where n.recipient_user_id=$1 group by 1,2 order by 1,2`,
      [user],
    )
  ).rows;
}
async function audits(handle: string) {
  return (
    await migrator.query<{
      principal_id: string;
      action: string;
      decision: string;
      status: string;
    }>(
      "select principal_id,action,decision,status from audit_event where request_id=$1 order by id",
      [handle],
    )
  ).rows;
}

beforeAll(async () => {
  await publish();
  await migrator.query(
    `insert into catalog_node(id,kind,layer,name,dataset,datasets,attrs) values
      ('dataset:'||$1,'dataset','semantic',$1,$1,array[$1],jsonb_build_object('semantic_source_digest',repeat('a',64),'row_scoped',false,'tags',array['domain:sales'])),
      ('metric:'||$2,'metric','semantic','message_net_sales',$1,array[$1],'{}')`,
    [dataset, metric],
  );
  await consumer.connect();
  await consumer.query("set role sync_grant_consumer");
});
beforeEach(async () => {
  // Each test starts with nothing left to claim.
  await migrator.query(
    "update alert_message_event set status='cancelled' where status='pending'",
  );
  await migrator.query(
    "update alert_message_event set status='failed',reason='sender_failed',review_pending=false where status='sending'",
  );
});
afterAll(async () => {
  await migrator.query("delete from run where id=any($1::uuid[])", [runs]);
  await migrator.query("delete from catalog_node where id=any($1::text[])", [
    [`metric:${metric}`, `dataset:${dataset}`],
  ]);
  await migrator.query("delete from catalog_sync where git_sha=$1", [gitSha]);
  await Promise.all([consumer.end(), jobs.end(), writer.end()]);
});

it("sends one message per channel for three values, then only what a later check adds, each decided and audited afresh", async () => {
  const role = newRole();
  const rules = [projectRule(role)];
  const user = await person(["sales_viewer", role]);
  await check(rules, ["dk", "sweden", "norway"]);
  expect(await inbox(user)).toEqual([
    { channel: "inbox", status: "done", count: 3, visible: true },
  ]);
  const first = await sendAll();
  expect(first).toHaveLength(2);
  // Furthest past the limit first, named and formatted as the pages do.
  const values = ["Norway", "12,5", "Sweden", "11,5", "Denmark", "10,5"];
  const slack = on(first, "slack").release;
  expect(slack).toMatchObject({ kind: "fired", outcome: "send" });
  expect(textsOf(slack.payload?.message)).toEqual([
    sentence(`message_${role}`),
    "Message net sales",
    "1 Nov 2026",
    "3 over the limit (warning)",
    ...values,
  ]);
  expect(on(first, "email").release).toMatchObject({
    kind: "fired",
    outcome: "send",
  });
  expect(on(first, "email").release.payload?.text).toContain(
    "Norway: 12,5\nSweden: 11,5\nDenmark: 10,5",
  );
  const allowed = {
    principal_id: user,
    action: "notification_delivery_query",
    decision: "allow",
    status: "ok",
  };
  for (const { handle } of first)
    expect(await audits(handle)).toEqual([allowed]);

  // The same values, and fewer of them: nothing to send.
  await check(rules, ["dk", "sweden", "norway"]);
  await check(rules, ["dk"]);
  expect(await events(user)).toHaveLength(2);

  await check(rules, ["dk", "sweden", "norway", "finland"]);
  const changed = await sendAll();
  expect(changed).toHaveLength(2);
  const reply = on(changed, "slack").release;
  expect(reply).toMatchObject({ kind: "changed", outcome: "send" });
  expect(reply.payload?.message).toBeNull();
  expect(textsOf(reply.payload?.reply)).toEqual([
    "New over the limit",
    "Finland",
    "13,5",
  ]);
  expect(on(changed, "email").release.payload?.text).toContain(
    "Finland: 13,5\nNorway: 12,5\nSweden: 11,5\nDenmark: 10,5",
  );
  for (const { handle } of changed) {
    expect(first.map((each) => each.handle)).not.toContain(handle);
    expect(await audits(handle)).toEqual([allowed]);
  }
  expect(await inbox(user)).toEqual([
    { channel: "inbox", status: "done", count: 4, visible: true },
  ]);
  expect((await events(user)).map(({ status }) => status)).toEqual(
    Array.from({ length: 4 }, () => "done"),
  );
});

it("says only that a project alert fired, or nothing more, once its reader lost the dataset", async () => {
  const role = newRole();
  const rules = [projectRule(role)];
  // Signing a person in gives every earlier one their first roles again, so
  // both are here from the start, each with an alert of their own.
  const later = newRole();
  const before = await person(["sales_viewer", role]);
  const after = await person(["sales_viewer", later]);
  await check(rules, ["dk"]);
  await setRoles(before, ["finance_viewer", role]);
  const denied = {
    principal_id: before,
    action: "notification_delivery_query",
    decision: "deny",
    status: "forbidden",
  };
  const withheld = await sendAll();
  expect(withheld).toHaveLength(2);
  for (const { handle, release: released } of withheld) {
    expect(released).toMatchObject({ outcome: "withheld", payload: null });
    expect(await audits(handle)).toEqual([denied]);
  }
  expect((await events(before)).map(({ payload }) => payload)).toEqual([
    false,
    false,
  ]);

  // Once the dataset is theirs again, the values that message left out follow.
  await setRoles(before, ["sales_viewer", role]);
  await check(rules, ["dk"]);
  const shown = await sendAll();
  expect(shown).toHaveLength(2);
  for (const { release: released } of shown)
    expect(released).toMatchObject({ kind: "changed", outcome: "send" });
  expect(on(shown, "email").release.payload?.text).toContain("Denmark: 10,5");
  await check(rules, ["dk"]);
  expect(await sendAll()).toEqual([]);

  await check([projectRule(later)], ["dk"]);
  expect(await sendAll()).toHaveLength(2);
  await check([projectRule(later)], ["dk", "sweden"]);
  await setRoles(after, ["finance_viewer", later]);
  const refused = await sendAll();
  expect(refused).toHaveLength(2);
  for (const { handle, release: released } of refused) {
    expect(await audits(handle)).toEqual([{ ...denied, principal_id: after }]);
    expect(released).toEqual({ send: false });
  }
  expect(
    (await events(after)).filter(({ kind }) => kind === "changed"),
  ).toEqual(
    ["email", "slack"].map((channel) => ({
      channel,
      kind: "changed",
      status: "failed",
      reason: "no_longer_allowed",
      outcome: null,
      payload: false,
      withdrawn: true,
    })),
  );
});

it("gives no detail once a policy tag the values show is masked for the reader", async () => {
  const role = newRole();
  const rules = [projectRule(role)];
  const user = await person(["sales_viewer", "fin_reader", role]);
  await check(rules, ["dk"], ["fin"]);
  await setRoles(user, ["sales_viewer", role]);
  const sent = await sendAll();
  expect(sent).toHaveLength(2);
  for (const { handle, release: released } of sent) {
    expect(released).toMatchObject({ outcome: "withheld", payload: null });
    expect(await audits(handle)).toEqual([
      expect.objectContaining({
        action: "notification_delivery_query",
        decision: "allow",
      }),
      expect.objectContaining({
        action: "notification_delivery_unmask",
        decision: "deny",
      }),
    ]);
  }
});

it("tells a team member nothing who was refused, muted the alert or left the team", async () => {
  const role = newRole();
  const roles = ["sales_viewer", role];
  const member = await person(roles);
  const refused = await person(roles);
  const masked = await person([...roles, "fin_reader"]);
  const muted = await person(roles);
  const left = await person(roles);
  const leaves = await person(roles);
  const rule = (
    await migrator.query<{ id: string }>(
      `insert into team_alert_rule(role,label,metric,condition,grain,severity,breakdown,created_by,updated_by)
        values($1,'Team <sales>',$2,'{"above":1}','month','warning',$3,$4,$4) returning id`,
      [role, metric, FIELD, member],
    )
  ).rows[0]?.id;
  try {
    await migrator.query(
      "insert into team_alert_mute(rule_id,user_id) values($1,$2)",
      [rule, muted],
    );
    await setRoles(left, ["sales_viewer"]);
    await check([], ["dk"], ["fin"]);
    for (const user of [muted, left]) expect(await events(user)).toEqual([]);
    // The member's own values show no tag; the others' show one.
    await migrator.query(
      "update alert_message_event set state=jsonb_set(state,'{unmasked_tags}','[]') where recipient_user_id=$1",
      [member],
    );
    await setRoles(refused, ["finance_viewer", role]);
    await setRoles(masked, roles);
    await setRoles(leaves, ["sales_viewer"]);
    const sent = await sendAll();
    const told = sent.filter((each) => each.release.send);
    expect(told).toHaveLength(2);
    expect(textsOf(on(told, "slack").release.payload?.message)[0]).toBe(
      "Team <sales>",
    );
    expect(on(told, "email").release.payload?.html).toContain(
      "<strong>Team &lt;sales&gt;</strong>",
    );
    expect((await events(member)).map(({ status }) => status)).toEqual([
      "done",
      "done",
    ]);
    for (const [user, reason] of [
      [refused, "no_longer_allowed"],
      [masked, "no_longer_allowed"],
      [leaves, "recipient_unavailable"],
    ] as const)
      expect(await events(user)).toEqual(
        ["email", "slack"].map((channel) => ({
          channel,
          kind: "fired",
          status: "failed",
          reason,
          outcome: null,
          payload: false,
          withdrawn: false,
        })),
      );
  } finally {
    await migrator.query("delete from team_alert_rule where id=$1", [rule]);
  }
});

it("keeps a daily digest on the delivery queue, one row per value and channel", async () => {
  const role = newRole();
  const user = await person(["sales_viewer", role], { digest: "daily" });
  await check([projectRule(role)], ["dk", "sweden"]);
  expect(await events(user)).toEqual([]);
  expect(await inbox(user)).toEqual([
    { channel: "email", status: "pending", count: 2, visible: true },
    { channel: "inbox", status: "done", count: 2, visible: true },
    { channel: "slack", status: "pending", count: 2, visible: true },
  ]);
});

it("never approves an event it could not decide, and still sends the others", async () => {
  const role = newRole();
  const broken = await person(["sales_viewer", role]);
  const sound = await person(["sales_viewer", role]);
  await check([projectRule(role)], ["dk"]);
  const handles = [];
  for (let count = 0; count < 4; count++) handles.push(await claimed());
  await expect(
    createNotificationDelivery({
      ...deliveryDeps,
      authorizer: {
        ...authorizer,
        authorize: (principal, ...rest) =>
          principal.id === broken
            ? Promise.reject(new Error("unavailable"))
            : authorizer.authorize(principal, ...rest),
      },
    }).review(),
  ).rejects.toThrow("Notification dataset decision unavailable");
  const released = [];
  for (const handle of handles) released.push(await release(handle));
  expect(released.filter((each) => each?.send === true)).toHaveLength(2);
  expect(released.filter((each) => each?.send === false)).toHaveLength(2);
  expect((await events(sound)).map(({ outcome }) => outcome)).toEqual([
    "send",
    "send",
  ]);
  expect(await events(broken)).toEqual(
    ["email", "slack"].map((channel) => ({
      channel,
      kind: "fired",
      status: "failed",
      reason: "sender_failed",
      outcome: null,
      payload: false,
      withdrawn: false,
    })),
  );
  // Neither told anyone anything, so the next check sends it after all.
  for (const handle of handles)
    await finish(handle, undefined, "sender_failed");
  await check([projectRule(role)], ["dk"]);
  const later = await sendAll();
  expect(
    later.map(({ release: { kind, outcome } }) => [kind, outcome]),
  ).toEqual([
    ["fired", "send"],
    ["fired", "send"],
  ]);
  expect((await audits(on(later, "email").handle))[0]?.principal_id).toBe(
    broken,
  );
});

it("tells a team member nothing once they may not know of the metric", async () => {
  const role = newRole();
  const member = await person(["sales_viewer", role]);
  const rule = (
    await migrator.query<{ id: string }>(
      `insert into team_alert_rule(role,label,metric,condition,grain,severity,breakdown,created_by,updated_by)
        values($1,'Team sales',$2,'{"above":1}','month','warning',$3,$4,$4) returning id`,
      [role, metric, FIELD, member],
    )
  ).rows[0]?.id;
  try {
    await check([], ["dk"]);
    const handle = await claimed();
    await createNotificationDelivery({
      ...deliveryDeps,
      authorizer: {
        ...authorizer,
        authorize: (principal, action, resources, ...rest) =>
          action === "describe"
            ? Promise.resolve(resources.map(() => false))
            : authorizer.authorize(principal, action, resources, ...rest),
      },
    }).review();
    expect(await release(handle)).toEqual({ send: false });
    expect(await audits(handle)).toEqual([
      expect.objectContaining({
        action: "notification_delivery_query",
        decision: "allow",
      }),
      expect.objectContaining({
        action: "notification_delivery_describe",
        decision: "deny",
      }),
    ]);
  } finally {
    await migrator.query("delete from team_alert_rule where id=$1", [rule]);
  }
});

it("sends a change on the next check when a publication overtook it, without closing the message", async () => {
  const role = newRole();
  const rules = [projectRule(role)];
  const user = await person(["sales_viewer", role]);
  await migrator.query(
    "update notification_setting set channels=array['slack'] where user_id=$1",
    [user],
  );
  await check(rules, ["dk"]);
  await sendAll();
  await check(rules, ["dk", "sweden"]);
  await publish();
  const handle = await claimed();
  await review();
  expect(await release(handle)).toEqual({ send: false });
  expect((await events(user)).at(-1)).toMatchObject({
    kind: "changed",
    outcome: null,
    payload: false,
    withdrawn: false,
  });
  await check(rules, ["dk", "sweden"]);
  const sent = await sendAll();
  expect(textsOf(on(sent, "slack").release.payload?.reply)).toEqual([
    "New over the limit",
    "Sweden",
    "11,5",
  ]);
});
