import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { alertFixture, NOW, RULE } from "../../test/alerts-fixture.js";
import { policiesBefore } from "../../test/policies-before.js";
import { roleUrl, superuserUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import {
  authorizer,
  BASE,
  migrator,
  pool,
  signIn,
} from "../../test/service-account.js";
import { type Authorizer, createAuthorizer } from "../access/authorize.js";
import type { CatalogAlertRule } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { createAlertChecks, createNotifications } from "./alert-checks.js";
import { TooManyGroups } from "./alerts.js";
import { createMetricOwners } from "./metric-owners.js";
import { createNotificationDelivery } from "./notification-delivery.js";
import { createRecordStore } from "./record-store.js";
import { DEFAULT_UI } from "./ui.js";

// A project alert from the check to what the lane may post in a Slack channel,
// on real Postgres, Cerbos and anfra: the numbers every viewer may see, decided
// again at the send, or nothing at all and a word to the admins.
const open: CatalogAlertRule = {
  ...RULE,
  name: "channel_send",
  notify: ["channel:leadership"],
};
const closed: CatalogAlertRule = {
  ...open,
  name: "channel_send_closed",
  by: undefined,
  metric: {
    dataset: "ecommerce_profit",
    metric: "total_cost_of_goods_sold_excl_vat",
  },
};
const jobs = new pg.Pool({ connectionString: roleUrl("jobs_rw") });
const consumer = new pg.Client({ connectionString: superuserUrl() });
const runs: string[] = [];
let fixture: Awaited<ReturnType<typeof alertFixture>>;

beforeAll(async () => {
  fixture = await alertFixture();
  await consumer.connect();
  await consumer.query("set role sync_grant_consumer");
}, 180_000);
afterEach(async () => {
  await migrator.query("delete from alert_channel_event");
  await migrator.query("delete from alert_channel_refusal");
  await migrator.query("delete from notification where kind='delivery'");
  await migrator.query("delete from run where id=any($1::uuid[])", [runs]);
});
afterAll(async () => {
  await Promise.all([jobs.end(), consumer.end()]);
  await fixture.close();
});

type Alerts = Parameters<typeof createAlertChecks>[0]["alerts"];
async function enqueue(rule: CatalogAlertRule) {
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
      [run, [rule.metric.dataset]],
    )
  ).rows[0]?.id;
  if (!id) throw new Error("Missing check");
  await migrator.query("update alert_check set requested_at=$2 where id=$1", [
    id,
    NOW,
  ]);
  return id;
}
/** A worker of its own, as after a restart; `failing` stands in for its reads. */
function worker(
  rule: CatalogAlertRule,
  channels: readonly ("email" | "slack")[] = ["slack"],
  failing?: Alerts["evaluate"],
  db: typeof pool = pool,
) {
  const { service } = fixture.withAuthorizer(authorizer, [rule]);
  return createAlertChecks({
    ui: DEFAULT_UI,
    gitSha: "test",
    pool: db,
    listener: () => pool.connect(),
    rules: [rule],
    notificationChannels: channels,
    alerts: failing ? { evaluate: failing } : service,
    owners: createMetricOwners({
      pool,
      logger,
      authorizer,
      baseUrl: new URL(BASE),
      catalog: fixture.datasets,
    }),
    datasets: fixture.datasets,
    authorizer,
    audit: fixture.audit,
    records: createRecordStore(pool, authorizer, {
      actions: [],
      record_types: [],
    }),
    logger,
    now: () => NOW,
  });
}
const state = async (id: string) =>
  (
    await pool.query<Record<string, unknown>>(
      "select status,attempts,failures,round(extract(epoch from not_before-now())/60)::int as minutes from alert_check where id=$1",
      [id],
    )
  ).rows[0];
const waited = (id: string) =>
  migrator.query("update alert_check set not_before=now() where id=$1", [id]);
async function check(
  rule: CatalogAlertRule,
  channels?: readonly ("email" | "slack")[],
) {
  const id = await enqueue(rule);
  await worker(rule, channels).drain();
  expect(await state(id)).toMatchObject({ status: "passed", failures: 0 });
}
const claim = async () =>
  (
    await consumer.query<{ claim: { handle: string } | null }>(
      "select public.alert_channel_take() as claim",
    )
  ).rows[0]?.claim?.handle;
const release = async (handle: string) =>
  (
    await consumer.query<{ release: Record<string, unknown> | null }>(
      "select public.alert_channel_release($1) as release",
      [handle],
    )
  ).rows[0]?.release;
const review = (decider: Authorizer = authorizer) =>
  createNotificationDelivery({
    pool,
    gitSha: "test",
    authorizer: decider,
    datasets: fixture.datasets,
    audit: fixture.audit,
    onFailure: () => {
      throw new Error("unexpected timer");
    },
  }).review();
async function identity(roles: string[]): Promise<Principal> {
  const session = await fixture.built.auth.api.getSession({
    headers: new Headers({ cookie: await signIn(fixture.built, roles) }),
  });
  if (!session) throw new Error("Missing person");
  return {
    kind: "person",
    id: session.user.id,
    roles,
    attributes: {},
    via: "browser",
    client_id: null,
    connection: { kind: "session", id: session.session.id },
  };
}

it("posts the numbers a viewer may see, decided again at the send and audited as the channel", async () => {
  await check(open);
  const handle = await claim();
  if (!handle) throw new Error("Missing claim");
  expect(await release(handle)).toBeNull();
  await review();
  const released = await release(handle);
  expect(released).toMatchObject({
    send: true,
    channel_name: "leadership",
    kind: "fired",
    slack_thread: null,
    payload: { reply: null },
  });
  const texts = [...JSON.stringify(released).matchAll(/"text":"([^"]*)"/g)].map(
    ([, text]) => text,
  );
  expect(texts).toContain("Channel send");
  // Every value the check stored is in the message, as a number a reader knows.
  const { rows: stored } = await migrator.query<{ values: number }>(
    "select jsonb_array_length(state->'over') as values from alert_channel_event where handle=$1",
    [handle],
  );
  expect(stored[0]?.values).toBeGreaterThan(0);
  expect(
    texts.filter((text) => /^[^A-Za-z]*\d[\d.,\s]*[^A-Za-z]*$/.test(text ?? ""))
      .length,
  ).toBeGreaterThanOrEqual(Math.min(stored[0]?.values ?? 0, 20));
  const { rows } = await migrator.query(
    "select distinct principal_kind,principal_id,action,decision from audit_event where request_id=$1 order by action",
    [handle],
  );
  expect(rows).toEqual(
    ["describe", "query"].map((action) => ({
      principal_kind: "channel",
      principal_id: "channel:leadership",
      action: `notification_delivery_${action}`,
      decision: "allow",
    })),
  );
});

it("renders only what is new for a thread, and drops an event a newer catalog overtook and tells the admins", async () => {
  const admin = await identity(["admin"]);
  await check(open);
  const first = await claim();
  if (!first) throw new Error("Missing claim");
  await review();
  await release(first);
  await consumer.query(
    `select public.alert_channel_finish($1,'ok','{"channel":"C0123ABCD","ts":"1766051234.000100"}')`,
    [first],
  );
  // As if the message had shown one value less than the next check finds.
  await migrator.query(
    "update alert_channel_event set state=state||jsonb_build_object('over',(state->'over') - 0,'over_count',(state->>'over_count')::int - 1)",
  );
  await check(open);
  const second = await claim();
  if (!second) throw new Error("Missing claim");
  await review();
  expect(await release(second)).toMatchObject({
    kind: "changed",
    payload: { message: null },
    slack_thread: { channel: "C0123ABCD" },
  });
  await consumer.query(
    "select public.alert_channel_finish($1,'network','{}')",
    [second],
  );
  await migrator.query("delete from alert_channel_event");
  await migrator.query("delete from notification where kind='delivery'");
  await check(open);
  const third = await claim();
  if (!third) throw new Error("Missing claim");
  const overtaking = randomUUID();
  await migrator.query(
    "insert into catalog_sync(id,git_sha,status,started_at,finished_at) values($1,'test','passed',now()+interval '1 hour',now()+interval '1 hour')",
    [overtaking],
  );
  try {
    await review();
    expect(await release(third)).toEqual({ send: false });
  } finally {
    await migrator.query("delete from catalog_sync where id=$1", [overtaking]);
  }
  const { rows: told } = await migrator.query(
    `select "group"->>'reason' as reason from notification where kind='delivery' and recipient_user_id=$1`,
    [admin.id],
  );
  expect(told).toEqual([{ reason: "not_reviewed" }]);
});

it("queues nothing while Slack is off", async () => {
  await check(open, []);
  expect(await claim()).toBeUndefined();
});

describe("a policy that closed after the check", () => {
  const policies = policiesBefore({
    describe: {
      "dataset.yaml": `
    - actions: [describe]
      effect: EFFECT_DENY
      roles: ["*"]
      condition: { match: { expr: 'P.attr.principal_kind == "channel"' } }
`,
    },
    query: {
      "dataset.yaml": `
    - actions: [query]
      effect: EFFECT_DENY
      roles: ["*"]
      condition: { match: { expr: 'P.attr.principal_kind == "channel"' } }
`,
    },
  });

  it.each(["describe", "query"] as const)(
    "sends nothing when the policy closed %s after the check, and tells the admins",
    async (action) => {
      const admin = await identity(["admin"]);
      await check(open);
      const handle = await claim();
      if (!handle) throw new Error("Missing claim");
      await review(createAuthorizer(policies.url(action)));
      expect(await release(handle)).toEqual({ send: false });
      const { rows } = await migrator.query(
        `select "group" from notification where kind='delivery' and recipient_user_id=$1`,
        [admin.id],
      );
      expect(rows).toEqual([
        {
          group: {
            alert: open.name,
            channel: "leadership",
            reason: "no_longer_allowed",
          },
        },
      ]);
    },
  );
});

it("shows an admin why a channel got nothing, without a number, and only while they are an admin", async () => {
  const admin = await identity(["admin"]);
  await check(closed);
  expect(await claim()).toBeUndefined();
  const inbox = createNotifications(pool, {
    authorizer,
    datasets: fixture.datasets,
    audit: fixture.audit,
    gitSha: "test",
    ui: DEFAULT_UI,
  });
  const seen = await inbox.list(admin, false);
  const notice = seen.notifications.find((each) => each.kind === "delivery");
  expect(notice).toMatchObject({
    alert: closed.name,
    channel: "leadership",
    metric: `${closed.metric.dataset}.${closed.metric.metric}`,
    reason: "dataset_closed",
    uncertain: false,
    // The alert itself, where its channels' states are, not only its metric.
    link: `/settings/alerts?alert=${closed.name}`,
    link_target: { kind: "alert", key: { name: closed.name } },
    read_at: null,
  });
  expect(notice?.message).toContain("not open to everyone");
  expect(seen.unread_count).toBe(1);
  expect(await inbox.count(admin, randomUUID())).toEqual({ unread_count: 1 });
  const former = { ...admin, roles: ["viewer"] };
  const later = await inbox.list(former, false);
  expect(later.notifications).toEqual([]);
  expect(later.unread_count).toBe(0);
  expect(await inbox.count(former, randomUUID())).toEqual({ unread_count: 0 });
});

const reasons = async (admin: Principal) =>
  (
    await migrator.query<{ reason: string }>(
      `select "group"->>'reason' as reason from notification where kind='delivery' and recipient_user_id=$1`,
      [admin.id],
    )
  ).rows.map(({ reason }) => reason);
const kept = async () =>
  (
    await pool.query<Record<string, unknown>>(
      "select channel,rule,reason from alert_channel_refusal",
    )
  ).rows;

it("reads a channel's alert again after an outage, also after a restart, and then sends it", async () => {
  const admin = await identity(["admin"]);
  const id = await enqueue(open);
  let reads = 0;
  const down = worker(open, ["slack"], () => {
    reads++;
    return Promise.reject(new Error("The query engine is down"));
  });
  await down.drain();
  expect(await state(id)).toEqual({
    status: "pending",
    attempts: 1,
    failures: 0,
    minutes: 1,
  });
  // It waits: nothing is read again before its time, and nobody is told yet.
  await down.drain();
  expect(reads).toBe(1);
  expect(await reasons(admin)).toEqual([]);
  await waited(id);
  await worker(open).drain();
  expect(await state(id)).toMatchObject({
    status: "passed",
    failures: 0,
    minutes: null,
  });
  expect(await claim()).toBeDefined();
  expect(await reasons(admin)).toEqual([]);
  expect(await kept()).toEqual([]);
});

it("tells the admins when no try could read a channel's alert, and forgets it once one can", async () => {
  const admin = await identity(["admin"]);
  const id = await enqueue(open);
  const down = worker(open, ["slack"], () =>
    Promise.reject(new Error("The query engine is down")),
  );
  for (const [index, minutes] of [1, 5, 15].entries()) {
    await down.drain();
    expect(await state(id)).toMatchObject({
      status: "pending",
      attempts: index + 1,
      minutes,
    });
    expect(await reasons(admin)).toEqual([]);
    await waited(id);
  }
  await down.drain();
  expect(await state(id)).toMatchObject({
    status: "failed",
    attempts: 3,
    failures: 1,
    minutes: null,
  });
  expect(await reasons(admin)).toEqual(["unavailable"]);
  expect(await kept()).toEqual([
    { channel: "leadership", rule: open.name, reason: "unavailable" },
  ]);
  await check(open);
  expect(await kept()).toEqual([]);
});

it("still reads a channel's alert when the people of a check cannot be read", async () => {
  const id = await enqueue(open);
  const broken = new Proxy(pool, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]): unknown =>
        key === "query" && String(args[0]).startsWith("select id,email from")
          ? Promise.reject(new Error("The people could not be read"))
          : Reflect.apply(value, target, args);
    },
  });
  await worker(open, ["slack"], undefined, broken).drain();
  expect(await state(id)).toMatchObject({ status: "pending", attempts: 1 });
  expect(await claim()).toBeDefined();
});

it("tells the admins at once when an alert has too many groups", async () => {
  const admin = await identity(["admin"]);
  const id = await enqueue(open);
  await worker(open, ["slack"], () =>
    Promise.reject(new TooManyGroups()),
  ).drain();
  expect(await state(id)).toEqual({
    status: "failed",
    attempts: 0,
    failures: 1,
    minutes: null,
  });
  expect(await reasons(admin)).toEqual(["too_many_groups"]);
  expect(await kept()).toEqual([
    { channel: "leadership", rule: open.name, reason: "too_many_groups" },
  ]);
});

it("checks an alert that is due past more than twenty that wait for another try", async () => {
  for (let index = 0; index < 21; index++) {
    const waiting = await enqueue(open);
    await migrator.query(
      "update alert_check set requested_at=$2::timestamptz-interval '1 day',attempts=1,not_before=now()+interval '5 minutes' where id=$1",
      [waiting, NOW],
    );
  }
  await check(open);
});
