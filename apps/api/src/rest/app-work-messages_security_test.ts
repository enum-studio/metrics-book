import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { roleUrl, superuserUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import {
  authorizer,
  BASE,
  body,
  build,
  type Built,
  from,
  migrator,
  pool,
  signIn,
  withApiKeys,
} from "../../test/service-account.js";
import type { ProjectApp } from "../access/page-catalog.js";
import type { AuditEvent } from "../audit/audit-log.js";
import { createApp } from "../app.js";
import { createAppHolders } from "../services/app-holders.js";
import {
  appPeopleLimiter,
  appWorkLimiter,
  appWorkPool,
  createAppWork,
  workVisibleTo,
} from "../services/app-work.js";
import { createNotifications } from "../services/alert-checks.js";
import { createApps } from "../services/apps.js";
import { createNotificationDelivery } from "../services/notification-delivery.js";
import { STATEMENT_DEADLINE_MS } from "../services/deadlined-pool.js";
import { createNotificationSettings } from "../services/notification-settings.js";
import { createRateLimiter } from "../services/rate-limit.js";
import { DEFAULT_UI } from "../services/ui.js";

// The email and Slack messages about a new piece of an app's work
// (docs/specs/2026-12-23-apps-and-their-contracts.md, D9), on real Postgres and
// Cerbos: who is told, that it is decided again when a message leaves, that what
// ended or left a person's sight is told in no way, and that the day's limit
// holds across end and set again.

const RULE = "work:purchasing/order_to_approve";
const consumer = new pg.Client({ connectionString: superuserUrl() });
const events: AuditEvent[] = [];
const audit = {
  record: (event: AuditEvent) => {
    events.push(event);
    return Promise.resolve();
  },
};
const datasets = {
  names: () => [],
  attributes: () => Promise.reject(new Error("No dataset here")),
};
let account: Awaited<ReturnType<typeof withApiKeys>>;
let key: string;
let purchasing: ProjectApp;
let built: Built;
/** Moves the clock of the kept list of holders. */
let ahead = 0;

type Person = { cookie: string; id: string };

function served(
  over: { messages?: number; total?: number; channels?: string[] } = {},
): Built {
  return build([account.declared], {}, logger, {
    apps: createApps({
      apps: [purchasing],
      authorizer,
      audit,
      pool,
      limiter: createRateLimiter(pool, { limit: 1000, windowSeconds: 60 }),
      sign: () => Promise.reject(new Error("No token is asked for here")),
    }),
    appWork: createAppWork({
      apps: [purchasing],
      authorizer,
      audit,
      pool,
      holders: createAppHolders({
        pool,
        authorizer,
        now: () => Date.now() + ahead,
      }),
      limiter: appWorkLimiter(pool, 6000),
      peopleLimiter: appPeopleLimiter(pool),
      channels: over.channels ?? ["inbox", "email", "slack"],
      ...(over.messages !== undefined && { messages: over.messages }),
      ...(over.total !== undefined && { messagesTotal: over.total }),
    }),
  });
}

async function person(
  roles: string[],
  channels: string[] | null = ["inbox", "email"],
  attributes: Record<string, string[]> = {},
): Promise<Person> {
  const cookie = await signIn(built, roles, attributes);
  const me = await body(
    await from(built.app, "/api/v1/me", { headers: { cookie } }),
  );
  const id = String(me.id);
  if (channels !== null)
    await migrator.query(
      "insert into notification_setting(user_id,channels) values($1,$2)",
      [id, channels],
    );
  return { cookie, id };
}

beforeAll(async () => {
  await consumer.connect();
  await consumer.query("set role sync_grant_consumer");
  account = await withApiKeys({ roles: ["viewer"] });
  purchasing = {
    name: "purchasing",
    label: "Purchasing",
    owner: "supply@example.com",
    contract: "trial-1",
    origin: "https://purchasing.example.com",
    service_account: account.declared.name,
    permissions: {
      see_orders: { label: "See orders", roles: ["viewer", "buyer"] },
      edit_orders: { label: "Change orders", roles: ["buyer"], writes: true },
      see_cost: { label: "See cost", roles: ["finance_lead"] },
    },
    attributes: ["markets"],
    screens: {
      orders: { label: "Orders", path: "/orders", permission: "see_orders" },
      costs: { label: "Costs", path: "/costs", permission: "see_cost" },
    },
    opens: {
      order: { path: "/orders/{key}", permission: "see_orders" },
      cost: { path: "/costs/{key}", permission: "see_cost" },
    },
    work: {
      order_to_approve: { label: "Orders to approve", screen: "orders" },
      cost_to_check: { label: "Costs to check", screen: "costs" },
    },
  };
  built = served();
  await built.sync();
  ({ key } = await account.make());
}, 240_000);
const emptied = async () => {
  await migrator.query("delete from app_work where app='purchasing'");
  await migrator.query(
    "delete from query_rate where bucket='app_work_message'",
  );
  // Nobody of an earlier test is told of a later one's work.
  await migrator.query("delete from notification_setting");
};
beforeEach(async () => {
  await emptied();
  events.length = 0;
  ahead += 61_000;
  built = served();
});
afterAll(async () => {
  await emptied();
  await consumer.end();
});

const PIECE = {
  for: { permission: "edit_orders" } as Record<string, unknown>,
  title: "PO-1042 to Example Supplier",
  open: { name: "order", key: "PO-1042" } as Record<string, unknown>,
};
const at = (id: string, kind: string) =>
  `/api/v1/apps/purchasing/work/${kind}/${encodeURIComponent(id)}`;
async function set(
  id: string,
  over: Record<string, unknown> = {},
  { target = built, kind = "order_to_approve" } = {},
) {
  const response = await from(target.app, at(id, kind), {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({ ...PIECE, ...over }),
  });
  expect(response.status, await response.text()).toBe(200);
}
async function end(id: string) {
  const response = await from(built.app, at(id, "order_to_approve"), {
    method: "DELETE",
    headers: { authorization: `Bearer ${key}` },
  });
  expect(response.status).toBe(200);
}
type Queued = {
  channel: string;
  status: string;
  reason: string | null;
  title: string;
};
/** What is queued for a person, in any state. */
const queued = async (who: Person) =>
  (
    await migrator.query<Queued>(
      `select d.channel,d.status,d.reason,w.title from notification n join app_work w on w.id=n.work_id
        join notification_delivery d on d.notification_id=n.id where n.recipient_user_id=$1 order by n.created_at,d.channel`,
      [who.id],
    )
  ).rows;
const pending = async (who: Person) =>
  (await queued(who)).filter(({ status }) => status === "pending").length;

const deliveries = () =>
  createNotificationDelivery({
    pool,
    gitSha: "app-work-messages",
    authorizer,
    datasets,
    audit,
    workVisibleTo: workVisibleTo({ apps: [purchasing], authorizer, pool }),
    onFailure: () => {
      throw new Error("unexpected timer");
    },
  });
type Release = {
  email: string;
  channel: string;
  count: number;
  items: Record<string, unknown>[];
};
const take = async () =>
  (
    await consumer.query<{ claim: { batch_id: string; count: number } | null }>(
      "select public.notification_delivery_take() as claim",
    )
  ).rows[0]?.claim ?? null;
/**
 * One turn of the lane, null when nothing was left to send. Then the release says so at
 * once: without an answer the lane would wait its eight seconds. `between` runs after the api decided, `before` before it does. */
async function deliver({
  before,
  between,
}: {
  before?: () => Promise<unknown>;
  between?: () => Promise<unknown>;
} = {}): Promise<Release | null> {
  const claim = await take();
  if (claim === null) return null;
  await before?.();
  await deliveries().review();
  await between?.();
  const { rows } = await consumer.query<{
    release: Release | { send: false } | null;
  }>("select public.notification_delivery_release($1) as release", [
    claim.batch_id,
  ]);
  await consumer.query("select public.notification_delivery_finish($1,'ok')", [
    claim.batch_id,
  ]);
  const release = rows[0]?.release;
  if (!release) throw new Error("The lane would have waited for this release");
  if (!("send" in release)) return release;
  expect(release).toEqual({ send: false });
  return null;
}
const loses = (who: Person) =>
  migrator.query(
    "update access_assignment set roles='{viewer}' where accepted_user_id=$1",
    [who.id],
  );

describe("a new piece of work", () => {
  it("is told once to each person it is for, on the channels they chose, with the way to it", async () => {
    const buyer = await person(["buyer"], ["inbox", "email", "slack"]);
    const viewer = await person(["viewer"]);
    await set("PO-1", { due: "2027-01-04" });
    expect(await pending(viewer)).toBe(0);
    expect((await queued(buyer)).map(({ channel }) => channel)).toEqual([
      "email",
      "slack",
    ]);
    const sent = [await deliver(), await deliver()];
    expect(sent.map((each) => each?.channel).sort()).toEqual([
      "email",
      "slack",
    ]);
    for (const each of sent) {
      expect(each?.count).toBe(1);
      expect(each?.items).toEqual([
        {
          kind: "work",
          label: "Purchasing: Orders to approve",
          title: PIECE.title,
          due: "2027-01-04",
          withheld: false,
          link: "/apps/purchasing/orders/PO-1042",
        },
      ]);
    }
    expect(await take()).toBeNull();
    // Both channels are one message of the day's limit.
    const { rows } = await migrator.query(
      "select principal_kind,principal_id,count from query_rate where bucket='app_work_message' order by 1",
    );
    expect(rows).toEqual([
      {
        principal_kind: "person",
        principal_id: `purchasing:${buyer.id}`,
        count: 1,
      },
      {
        principal_kind: "service_account",
        principal_id: "purchasing",
        count: 1,
      },
    ]);
    expect(
      events.filter(({ action }) => action === "notification_delivery_work"),
    ).toMatchObject([
      { decision: "allow", resource: { kind: "app_work" } },
      { decision: "allow", resource: { kind: "app_work" } },
    ]);
  });

  it("reaches nobody without email or Slack, nobody while the project has neither, and never the inbox", async () => {
    const inboxOnly = await person(["buyer"], ["inbox"]);
    const never = await person(["buyer"], null);
    const muted = await person(["buyer"]);
    await migrator.query(
      "update notification_setting set rule_channels=$2 where user_id=$1",
      [muted.id, JSON.stringify({ [RULE]: [] })],
    );
    const chose = await person(["buyer"], ["inbox"]);
    await migrator.query(
      "update notification_setting set rule_channels=$2 where user_id=$1",
      [chose.id, JSON.stringify({ [RULE]: ["inbox", "email"] })],
    );
    await set("PO-1");
    for (const who of [inboxOnly, never, muted])
      expect(await queued(who)).toEqual([]);
    expect((await queued(chose)).map(({ channel }) => channel)).toEqual([
      "email",
    ]);
    const { rows } = await migrator.query(
      "select distinct inbox_visible from notification where kind='work'",
    );
    expect(rows).toEqual([{ inbox_visible: false }]);
    const app = createApp({
      pool,
      auth: built.auth,
      logger,
      gitSha: "app-work-messages",
      notifications: createNotifications(pool, {
        ui: DEFAULT_UI,
        authorizer,
        datasets,
        audit,
        gitSha: "app-work-messages",
      }),
    });
    const inbox = await from(app, "/api/v1/me/notifications", {
      headers: { cookie: chose.cookie },
    });
    expect(inbox.status).toBe(200);
    expect(await body(inbox)).toMatchObject({
      notifications: [],
      unread_count: 0,
    });

    await set("PO-2", {}, { target: served({ channels: ["inbox"] }) });
    expect(await pending(chose)).toBe(1);
  });

  it("is told only to those it is for: the people named, matching values, and what they may open", async () => {
    const danish = await person(["buyer"], ["email"], { markets: ["DK"] });
    const swedish = await person(["buyer"], ["email"], { markets: ["SE"] });
    const none = await person(["buyer"], ["email"]);
    const count = () => Promise.all([danish, swedish, none].map(pending));
    await set("PO-1", {
      for: { permission: "edit_orders", where: { markets: ["DK", "NO"] } },
    });
    expect(await count()).toEqual([1, 0, 0]);
    await set("PO-2", { for: { people: [none.id, "nobody_has_this_id"] } });
    expect(await count()).toEqual([1, 0, 1]);
    // Named, but without the permission of what it opens, or of its screen.
    await set("PO-3", {
      for: { people: [swedish.id] },
      open: { name: "cost", key: "7" },
    });
    await set(
      "PO-4",
      { for: { people: [swedish.id] } },
      { kind: "cost_to_check" },
    );
    expect(await count()).toEqual([1, 0, 1]);
  });

  it("messages nobody again when it is updated, and what waits follows it to its new title and address", async () => {
    const buyer = await person(["buyer"], ["email"]);
    await set("PO-1");
    await set("PO-1", {
      title: "PO-1043 instead",
      open: { name: "order", key: "PO-1043" },
    });
    expect(await queued(buyer)).toHaveLength(1);
    expect((await deliver())?.items).toMatchObject([
      { title: "PO-1043 instead", link: "/apps/purchasing/orders/PO-1043" },
    ]);
    await set("PO-1");
    expect(await queued(buyer)).toHaveLength(1);
  });

  it("ends what waits for a person it is no longer for, and leaves the others theirs", async () => {
    const stays = await person(["buyer"], ["email"], { markets: ["DK"] });
    const leaves = await person(["buyer"], ["email"], { markets: ["SE"] });
    await set("PO-1");
    await set("PO-2");
    const forDanes = {
      for: { permission: "edit_orders", where: { markets: ["DK"] } },
    };
    await set("PO-1", forDanes);
    const ended = { status: "failed", reason: "recipient_unavailable" };
    expect(await queued(stays)).toMatchObject([
      { status: "pending" },
      { status: "pending" },
    ]);
    expect(await queued(leaves)).toMatchObject([ended, { status: "pending" }]);
    // Still for them, but it opens what neither may see.
    await set("PO-2", { open: { name: "cost", key: "7" } });
    expect(await queued(stays)).toMatchObject([{ status: "pending" }, ended]);
    expect(await pending(leaves)).toBe(0);
    // Theirs again: an update tells nobody.
    await set("PO-1");
    expect(await pending(leaves)).toBe(0);
  });

  it("is not set at all when it cannot be told, so the app can send it again", async () => {
    const buyer = await person(["buyer"], ["email"]);
    const failing = build([account.declared], {}, logger, {
      apps: createApps({
        apps: [purchasing],
        authorizer,
        audit,
        pool,
        limiter: createRateLimiter(pool),
        sign: () => Promise.reject(new Error("No token is asked for here")),
      }),
      appWork: createAppWork({
        apps: [purchasing],
        authorizer,
        audit,
        pool,
        holders: () => Promise.reject(new Error("Cerbos is away")),
        limiter: appWorkLimiter(pool, 6000),
        peopleLimiter: appPeopleLimiter(pool),
        channels: ["inbox", "email"],
      }),
    });
    const response = await from(failing.app, at("PO-1", "order_to_approve"), {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${key}`,
      },
      body: JSON.stringify(PIECE),
    });
    expect(response.status).toBe(503);
    await set("PO-1");
    expect(await pending(buyer)).toBe(1);
  });
});

describe("a message that waits", () => {
  // One test each: a sign-in writes every person's roles again, so a second person's
  // would give the first theirs back.
  it.each([
    ["before the lane takes it", "queued"],
    ["while it is decided", "before"],
    ["after it was decided", "between"],
  ] as const)("is not sent to someone who left %s", async (_, when) => {
    const leaver = await person(["buyer"], ["email"]);
    await set("PO-1");
    expect(await pending(leaver)).toBe(1);
    if (when === "queued") await loses(leaver);
    expect(
      await deliver({
        ...(when === "before" && { before: () => loses(leaver) }),
        ...(when === "between" && { between: () => loses(leaver) }),
      }),
    ).toBeNull();
    expect(await queued(leaver)).toMatchObject([
      { status: "failed", reason: "recipient_unavailable" },
    ]);
  });

  it("is not sent when its piece is pointed at others after the api decided", async () => {
    const first = await person(["buyer"], ["email"], { markets: ["DK"] });
    await set("PO-1");
    expect(
      await deliver({
        between: () =>
          set("PO-1", {
            for: { permission: "edit_orders", where: { markets: ["SE"] } },
            title: "For the Swedes now",
          }),
      }),
    ).toBeNull();
    expect(await queued(first)).toMatchObject([
      { status: "failed", reason: "recipient_unavailable" },
    ]);
  });

  it("is still sent when the app says the same piece again meanwhile", async () => {
    await person(["buyer"], ["email"]);
    await set("PO-1");
    expect((await deliver({ between: () => set("PO-1") }))?.items).toHaveLength(
      1,
    );
  });

  it("is claimed only after a change of its piece is committed", async () => {
    await person(["buyer"], ["email"]);
    await set("PO-1");
    const change = await migrator.connect();
    try {
      await change.query("begin");
      await change.query(
        "select from app_work where app='purchasing' and ended_at is null for update",
      );
      const claim = take();
      const first = await Promise.race([
        claim.then(() => "claimed"),
        new Promise((done) => setTimeout(done, 500, "waiting")),
      ]);
      expect(first).toBe("waiting");
      await change.query("commit");
      expect(await claim).not.toBeNull();
    } finally {
      // Destroyed, so a failure above leaves no transaction behind.
      change.release(true);
    }
  });

  it("is not sent to someone suspended", async () => {
    const buyer = await person(["buyer"], ["email"]);
    await set("PO-1");
    await migrator.query('update "user" set banned=true where id=$1', [
      buyer.id,
    ]);
    expect(await deliver()).toBeNull();
    // Nor is one queued for them.
    ahead += 61_000;
    await set("PO-2");
    expect(await queued(buyer)).toHaveLength(1);
  });

  it("is not sent for work that ended: before the lane takes it, while it is decided, and after", async () => {
    const buyer = await person(["buyer"], ["email"]);
    await set("PO-1");
    await end("PO-1");
    expect(await take()).toBeNull();
    await set("PO-2");
    expect(await deliver({ before: () => end("PO-2") })).toBeNull();
    await set("PO-3");
    expect(await deliver({ between: () => end("PO-3") })).toBeNull();
    expect(await queued(buyer)).toMatchObject(
      Array.from({ length: 3 }, () => ({
        status: "failed",
        reason: "recipient_unavailable",
      })),
    );
  });

  it("is not sent without the api's decision, nor on a channel turned off meanwhile", async () => {
    const buyer = await person(["buyer"], ["email"]);
    await set("PO-1");
    const claim = await take();
    const released = await consumer.query(
      "select public.notification_delivery_release($1) as release",
      [claim?.batch_id],
    );
    expect(released.rows).toEqual([{ release: null }]);
    await consumer.query(
      "select public.notification_delivery_finish($1,'sender_failed')",
      [claim?.batch_id],
    );
    await set("PO-2");
    await migrator.query(
      "update notification_setting set rule_channels=$2 where user_id=$1",
      [buyer.id, JSON.stringify({ [RULE]: [] })],
    );
    expect(await take()).toBeNull();
    expect((await queued(buyer)).map(({ reason }) => reason)).toEqual([
      "sender_failed",
      "channel_disabled",
    ]);
  });

  it("leaves a digest, line and count alike, when its piece ended or is not theirs, and past sixteen waits for the next", async () => {
    const buyer = await person(["buyer"], ["email"]);
    await migrator.query(
      "update notification_setting set digest='daily' where user_id=$1",
      [buyer.id],
    );
    for (let piece = 1; piece <= 18; piece += 1)
      await set(`PO-${String(piece)}`);
    await migrator.query(
      `update notification_delivery set due_at=clock_timestamp()-interval '1 minute' where status='pending'`,
    );
    let gone: string | undefined;
    const release = await deliver({
      between: async () => {
        // One the api allowed, which ends before the digest leaves.
        const { rows } = await migrator.query<{ key: string }>(
          `select w.key from notification_delivery d join notification n on n.id=d.notification_id
            join app_work w on w.id=n.work_id where d.status='sending' order by d.notification_id limit 1`,
        );
        gone = rows[0]?.key;
        await end(gone ?? "");
      },
    });
    expect(gone).toBeDefined();
    expect(release?.count).toBe(15);
    expect(release?.items).toHaveLength(15);
    expect(await pending(buyer)).toBe(2);
  });
});

it("leaves an alert its place in a digest, whatever work was queued before it", async () => {
  const buyer = await person(["buyer"], ["email"]);
  await migrator.query(
    "update notification_setting set digest='daily' where user_id=$1",
    [buyer.id],
  );
  for (let piece = 1; piece <= 17; piece += 1) await set(`PO-${String(piece)}`);
  // The last id of all, so by its id it would stand past the sixteen.
  const alert = "ffffffff-ffff-4fff-bfff-ffffffffffff";
  await migrator.query(
    `insert into notification(id,recipient_user_id,rule,severity,metric,period,"group",withheld,link)
      values($1,$2,'sales_down','warning','shop.sales',current_date,'{}',true,'/catalog/metrics/shop/sales')`,
    [alert, buyer.id],
  );
  await migrator.query(
    "insert into notification_delivery(notification_id,channel,due_at,batch_key) values($1,'email',now(),'alert')",
    [alert],
  );
  await migrator.query(
    "update notification_delivery set due_at=clock_timestamp()-interval '1 minute' where status='pending'",
  );
  const release = await deliver();
  expect(release?.count).toBe(16);
  expect(release?.items).toHaveLength(16);
  expect(release?.items[0]).toEqual({
    withheld: true,
    link: "/catalog/metrics/shop/sales",
  });
  expect(release?.items.slice(1).every(({ kind }) => kind === "work")).toBe(
    true,
  );
  expect(await pending(buyer)).toBe(2);
});

describe("the messages of a day", () => {
  it("are held to the app's own total too, over all its people, two sets at once included", async () => {
    const one = await person(["buyer"], ["email"]);
    const two = await person(["buyer"], ["email"]);
    const target = served({ total: 3 });
    const sent = async () =>
      (await queued(one)).length + (await queued(two)).length;
    await Promise.all(
      ["PO-1", "PO-2", "PO-3"].map((id) => set(id, {}, { target })),
    );
    expect(await sent()).toBe(3);
    await end("PO-1");
    await set("PO-1", {}, { target });
    expect(await sent()).toBe(3);
    // What is not sent takes nothing of a person's own count.
    const { rows } = await migrator.query<{ kind: string; count: number }>(
      `select principal_kind as kind,sum(count)::int as count from query_rate
        where bucket='app_work_message' group by 1 order by 1`,
    );
    expect(rows).toEqual([
      { kind: "person", count: 3 },
      { kind: "service_account", count: 3 },
    ]);
    // The work itself still waits for them.
    const mine = await body(
      await from(target.app, "/api/v1/me/work", {
        headers: { cookie: one.cookie },
      }),
    );
    expect(mine.counts).toEqual([
      { app: "purchasing", screen: "orders", count: 3 },
    ]);
    await migrator.query(
      "update query_rate set window_start=window_start-interval '1 day' where bucket='app_work_message'",
    );
    await set("PO-next", {}, { target });
    expect(await sent()).toBe(5);
  });

  it("are held to the limit for one person from one app, across end and set again", async () => {
    const buyer = await person(["buyer"], ["email"]);
    const other = await person(["buyer"], ["inbox"]);
    const target = served({ messages: 3 });
    for (let round = 0; round < 5; round += 1) {
      await set("PO-1", {}, { target });
      await end("PO-1");
    }
    expect(await queued(buyer)).toHaveLength(3);
    // The work itself still waits for them, and the count of another has not begun.
    await set("PO-2", {}, { target });
    expect(await queued(buyer)).toHaveLength(3);
    const mine = await body(
      await from(target.app, "/api/v1/me/work", {
        headers: { cookie: buyer.cookie },
      }),
    );
    expect(mine.counts).toEqual([
      { app: "purchasing", screen: "orders", count: 1 },
    ]);
    await migrator.query(
      "update notification_setting set channels='{email}' where user_id=$1",
      [other.id],
    );
    await set("PO-3", {}, { target });
    expect(await queued(buyer)).toHaveLength(3);
    expect(await queued(other)).toHaveLength(1);
  });

  it("are 20 unless the operator says otherwise, two sets at once included, and start again the next day", async () => {
    const buyer = await person(["buyer"], ["email"]);
    await Promise.all(
      Array.from({ length: 24 }, (_, piece) => set(`PO-${String(piece)}`)),
    );
    expect(await queued(buyer)).toHaveLength(20);
    await migrator.query(
      "update query_rate set window_start=window_start-interval '1 day' where bucket='app_work_message'",
    );
    await set("PO-next");
    expect(await queued(buyer)).toHaveLength(21);
  });
});

describe("the database", () => {
  it.only("measures where a thousand people's test spends its time", async () => {
    const own = appWorkPool(roleUrl("api_rw"));
    let last = performance.now();
    const took = (step: string) => {
      const now = performance.now();
      process.stdout.write(
        `MEASURE ${step}: ${String(Math.round(now - last))} ms\n`,
      );
      last = now;
    };
    const shown = async (query: string) => {
      const { rows } = await migrator.query(query);
      process.stdout.write(`MEASURE ${query}: ${JSON.stringify(rows)}\n`);
    };
    expect(own.options).toMatchObject({
      statement_timeout: STATEMENT_DEADLINE_MS,
    });
    await shown("select initialized from access_state");
    await migrator.query(
      `insert into "user"(id,name,email,provider,email_verified_at_sign_in,updated_at)
        select 'awm_'||i,'Person '||i,'awm_'||i||'@example.com','dev',true,now() from generate_series(1,1000) i`,
    );
    took("insert 1000 people");
    await migrator.query(
      "insert into notification_setting(user_id,channels) select 'awm_'||i,'{email,slack}' from generate_series(1,1000) i",
    );
    took("insert their settings");
    await set("PO-1", { for: { people: ["nobody_has_this_id"] } });
    took("set one piece of work");
    const tell = (address: string, extra = 0) =>
      own.query(
        `select app_work_tell(w,true,'Purchasing: Orders',$1,array(select 'awm_'||i from generate_series(1,1000+$2::int) i),
            '{inbox,email,slack}',20,2000,gen_random_uuid()) as told
          from app_work_set('purchasing','order_to_approve','PO-1',array['x'],null,'{}','t','order','PO-1',null,10) p(w,created)`,
        [address, extra],
      );
    try {
      await tell("/apps/purchasing/orders/PO-1");
      took("tell 1000 people");
    } catch (error) {
      took(`tell 1000 people failed with ${(error as Error).message}`);
    }
    await tell("/apps/purchasing", 1).catch(() => undefined);
    took("tell 1001, refused");
    await tell("/inbox").catch(() => undefined);
    took("tell an address outside the app, refused");
    await own.end();
    await shown(
      "select relname,n_live_tup from pg_stat_user_tables where n_live_tup>500 order by 2 desc",
    );
    const client = await migrator.connect();
    try {
      await client.query("begin");
      const { rows } = await client.query<{ "QUERY PLAN": string }>(
        `explain (analyze, costs off) delete from "user" where id like 'awm\\_%'`,
      );
      for (const row of rows)
        process.stdout.write(`MEASURE plan ${row["QUERY PLAN"]}\n`);
      took("delete 1000 people, before commit");
      await client.query("commit");
      took("commit, which runs the deferred checks");
    } finally {
      client.release();
    }
  }, 900_000);

  it("keeps a message about work out of the inbox and tied to its piece", async () => {
    const buyer = await person(["buyer"], ["email"]);
    await set("PO-1");
    await expect(
      migrator.query(
        "update notification set inbox_visible=true where recipient_user_id=$1",
        [buyer.id],
      ),
    ).rejects.toMatchObject({ constraint: "notification_kind" });
    await expect(
      migrator.query(
        "update notification set work_id=null where recipient_user_id=$1",
        [buyer.id],
      ),
    ).rejects.toMatchObject({ constraint: "notification_work" });
    await migrator.query("delete from app_work where app='purchasing'");
    expect(await queued(buyer)).toEqual([]);
  });
});

it("lets a person route each kind of work they may see, and names no other", async () => {
  const settings = createNotificationSettings(pool, audit, ["inbox", "email"], {
    rules: [],
    gitSha: "app-work-messages",
    datasets,
    authorizer,
    catalog: { getMetric: () => Promise.reject(new Error("No metric here")) },
    apps: [purchasing],
  });
  const app = createApp({
    pool,
    auth: built.auth,
    logger,
    gitSha: "app-work-messages",
    notificationSettings: settings,
  });
  const buyer = await person(["buyer"], null);
  const path = "/api/v1/me/notification-settings";
  const read = await body(
    await from(app, path, { headers: { cookie: buyer.cookie } }),
  );
  expect(read.work).toEqual([
    {
      name: RULE,
      app: "purchasing",
      app_label: "Purchasing",
      label: "Orders to approve",
    },
  ]);
  const choose = (name: string) =>
    from(app, path, {
      method: "PUT",
      headers: {
        cookie: buyer.cookie,
        origin: BASE,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        timezone: "UTC",
        quiet_start: null,
        quiet_end: null,
        digest: "off",
        digest_hour: 8,
        rule_channels: { [name]: ["email"] },
      }),
    });
  const saved = await choose(RULE);
  expect(saved.status).toBe(200);
  expect((await body(saved)).rule_channels).toEqual({ [RULE]: ["email"] });
  // One they may not see is refused as one that does not exist.
  const hidden = await choose("work:purchasing/cost_to_check");
  const missing = await choose("work:purchasing/nothing");
  expect(hidden.status).toBe(400);
  expect(await hidden.json()).toEqual(await missing.json());
  ahead += 61_000;
  await set("PO-1");
  expect((await queued(buyer)).map(({ channel }) => channel)).toEqual([
    "email",
  ]);
});

it("sends nothing about the work of an app that is paused before the message leaves", async () => {
  const buyer = await person(["buyer"]);
  await set("PO-1");
  expect(await pending(buyer)).toBe(1);
  try {
    expect(
      await deliver({
        before: () =>
          migrator.query(
            "insert into paused(name,paused_by) values('purchasing','operator')",
          ),
      }),
    ).toBeNull();
  } finally {
    await migrator.query("delete from paused where name='purchasing'");
  }
  // It was not sent and is not sent later; the piece itself still waits.
  expect(await pending(buyer)).toBe(0);
  expect(await take()).toBeNull();
  const { rows } = await migrator.query(
    "select ended_at from app_work where app='purchasing'",
  );
  expect(rows).toEqual([{ ended_at: null }]);
});
