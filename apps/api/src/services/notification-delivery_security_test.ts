import { datasetAttributes } from "../../test/project-catalog.js";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { roleUrl, superuserUrl } from "../../test/database.js";
import {
  authorizer,
  build,
  migrator,
  pool,
  signIn,
} from "../../test/service-account.js";
import { createAuditLog } from "../audit/audit-log.js";
import { personalAlertId } from "./personal-alert-rows.js";
import { createNotificationDelivery } from "./notification-delivery.js";

const built = build([]);
const consumer = new pg.Client({ connectionString: superuserUrl() });
const writer = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const metric = "notify_private.sales";
const dataset = "notify_private";
const gitSha = "notification-delivery-test";
const link = "/catalog/metrics/notify_private/sales";
// The dataset's domain as the image baked it, which must match what the catalog
// published: the restricted finance domain until a test moves both to sales.
let baked = ["domain:finance"];
// The domain dataset of the policy tag test, in the open sales domain.
const masked = "notify_masked";
const deps = {
  pool,
  gitSha,
  authorizer,
  datasets: {
    names: () => [dataset, masked],
    attributes: (name: string) =>
      Promise.resolve(
        datasetAttributes(name === masked ? ["domain:sales"] : baked),
      ),
  },
  audit: createAuditLog(writer, pool),
  onFailure: () => {
    throw new Error("unexpected timer");
  },
};
async function publish(sha = gitSha) {
  await migrator.query(
    "insert into catalog_sync(git_sha,status,finished_at) values($1,'passed',clock_timestamp())",
    [sha],
  );
}
beforeAll(async () => {
  await publish();
  await migrator.query(
    `insert into catalog_node(id,kind,layer,name,dataset,datasets,attrs)
    values('dataset:'||$1,'dataset','semantic',$1,$1,array[$1],'{"semantic_source_digest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","row_scoped":false,"tags":["domain:finance"]}')`,
    [dataset],
  );
  await consumer.connect();
  await consumer.query("set role sync_grant_consumer");
  await migrator.query(
    "insert into catalog_node(id,kind,layer,name,dataset,datasets) values('metric:'||$1,'metric','semantic','sales',$2,array[$2])",
    [metric, dataset],
  );
});
afterAll(async () => {
  await migrator.query("delete from catalog_node where id='metric:'||$1", [
    metric,
  ]);
  await migrator.query("delete from catalog_sync where git_sha in ($1,$2)", [
    gitSha,
    "different-image",
  ]);
  await Promise.all([consumer.end(), writer.end()]);
});
async function person(roles: string[]) {
  const cookie = await signIn(built, roles);
  const session = await built.auth.api.getSession({
    headers: new Headers({ cookie }),
  });
  if (!session) throw new Error("Missing person");
  await migrator.query(
    "insert into notification_setting(user_id,channels,timezone,digest,digest_hour) values($1,array['email'],'UTC','daily',8)",
    [session.user.id],
  );
  return session.user;
}
async function queue(recipient: string, count = 1, days = 10, legacy = false) {
  await migrator.query(
    `with notes as (
    insert into notification(recipient_user_id,rule,severity,metric,period,"group",value,change,withheld,link,catalog_sync_id,semantic_source_digest)
    select $1,'alert_'||$2||'_'||i,'warning',$3,current_date,'{"region":"restricted group"}',1234,56,false,$4,
      case when not $7 then (select id from catalog_sync where status='passed' order by started_at desc,id desc limit 1) end,case when not $7 then repeat('a',64) end
    from generate_series(1,$5::int) i returning id
  ) insert into notification_delivery(notification_id,channel,due_at,batch_key)
    select id,'email',clock_timestamp()-make_interval(days=>$6),id::text from notes`,
    [recipient, randomUUID(), metric, link, count, days, legacy],
  );
}
async function take() {
  const row = (
    await consumer.query<{ claim: { batch_id: string; count: number } }>(
      "select public.notification_delivery_take() as claim",
    )
  ).rows[0];
  if (!row?.claim) throw new Error("Missing claim");
  expect(Object.keys(row.claim).sort()).toEqual(["batch_id", "count"]);
  return row.claim;
}
async function release(handle: string) {
  return (
    await consumer.query<{
      release: { email: string; items: unknown[]; count: number } | null;
    }>("select public.notification_delivery_release($1) as release", [handle])
  ).rows[0]?.release;
}
const finish = (handle: string, reason: string) =>
  consumer.query("select public.notification_delivery_finish($1,$2)", [
    handle,
    reason,
  ]);

it("rechecks a role revoked during deferral and releases only the link under a recorded denial", async () => {
  const user = await person(["admin"]);
  await queue(user.id);
  const first = await take();
  expect(await release(first.batch_id)).toBeNull();
  await createNotificationDelivery(deps).review();
  expect((await release(first.batch_id))?.items[0]).toMatchObject({
    value: "1234",
    change: "56",
    group: { region: "restricted group" },
  });
  expect(await release(first.batch_id)).toBeNull();
  await finish(first.batch_id, "ok");
  await migrator.query(
    "update notification_delivery set attempted_at=attempted_at-interval '2 days' where batch_id=$1",
    [first.batch_id],
  );
  await queue(user.id);
  await migrator.query(
    "update access_assignment set roles='{viewer}',revision=revision+1 where accepted_user_id=$1",
    [user.id],
  );
  const revoked = await take();
  await createNotificationDelivery(deps).review();
  expect((await release(revoked.batch_id))?.items).toEqual([
    { withheld: true, link },
  ]);
  expect(
    (
      await migrator.query(
        "select decision,dataset,principal_id from audit_event where request_id=$1 and action='notification_delivery_query'",
        [revoked.batch_id],
      )
    ).rows,
  ).toEqual([{ decision: "deny", dataset, principal_id: user.id }]);
  await finish(revoked.batch_id, "ok");
});

it("rechecks the policy tags a notification shows in the clear and withholds it once one is masked", async () => {
  // A dataset a domain role reads, so its reader need not be an admin, who
  // unmasks every tag.
  // Metric names are unique across the catalog: not the other fixture's sales.
  const maskedName = "masked_sales";
  const maskedMetric = `${masked}.${maskedName}`;
  const maskedLink = `/catalog/metrics/${masked}/${maskedName}`;
  await migrator.query(
    `insert into catalog_node(id,kind,layer,name,dataset,datasets,attrs)
    values('dataset:'||$1,'dataset','semantic',$1,$1,array[$1],'{"semantic_source_digest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","row_scoped":false,"tags":["domain:sales"]}')`,
    [masked],
  );
  await migrator.query(
    "insert into catalog_node(id,kind,layer,name,dataset,datasets) values('metric:'||$1,'metric','semantic',$3,$2,array[$2])",
    [maskedMetric, masked, maskedName],
  );
  const queueTagged = (recipient: string) =>
    migrator.query(
      `with notes as (
      insert into notification(recipient_user_id,rule,severity,metric,period,"group",value,change,withheld,link,catalog_sync_id,semantic_source_digest,unmasked_tags)
      select $1,'alert_'||$2,'warning',$3,current_date,'{"region":"north"}',1234,56,false,$4,
        (select id from catalog_sync where status='passed' order by started_at desc,id desc limit 1),repeat('a',64),'{fin}'
      returning id
    ) insert into notification_delivery(notification_id,channel,due_at,batch_key)
      select id,'email',clock_timestamp()-interval '10 days',id::text from notes`,
      [recipient, randomUUID(), maskedMetric, maskedLink],
    );
  try {
    const user = await person(["sales_viewer", "fin_reader"]);
    await queueTagged(user.id);
    const first = await take();
    await createNotificationDelivery(deps).review();
    // The recipient may unmask fin: the value is sent.
    expect((await release(first.batch_id))?.items[0]).toMatchObject({
      value: "1234",
      change: "56",
      group: { region: "north" },
    });
    await finish(first.batch_id, "ok");
    await migrator.query(
      "update notification_delivery set attempted_at=attempted_at-interval '2 days' where batch_id=$1",
      [first.batch_id],
    );
    // The recipient loses fin_reader but may still read the dataset.
    await queueTagged(user.id);
    await migrator.query(
      "update access_assignment set roles='{sales_viewer}',revision=revision+1 where accepted_user_id=$1",
      [user.id],
    );
    const revoked = await take();
    await createNotificationDelivery(deps).review();
    expect((await release(revoked.batch_id))?.items).toEqual([
      { withheld: true, link: maskedLink },
    ]);
    // The dataset was allowed; the tag decision withheld the value.
    expect(
      (
        await migrator.query(
          "select action,decision,after from audit_event where request_id=$1 and action in ('notification_delivery_query','notification_delivery_unmask') order by id",
          [revoked.batch_id],
        )
      ).rows,
    ).toEqual([
      { action: "notification_delivery_query", decision: "allow", after: null },
      {
        action: "notification_delivery_unmask",
        decision: "deny",
        after: { unmasked: [], masked: ["fin"] },
      },
    ]);
    await finish(revoked.batch_id, "ok");
  } finally {
    await migrator.query(
      "delete from catalog_node where id = any($1::text[])",
      [[`metric:${maskedMetric}`, `dataset:${masked}`]],
    );
  }
});

it.each(["policy", "audit"] as const)(
  "withholds the release on %s failure",
  async (failure) => {
    const user = await person(["admin"]);
    await queue(user.id);
    const claim = await take();
    const unavailable = () => Promise.reject(new Error("unavailable"));
    const service = createNotificationDelivery({
      ...deps,
      ...(failure === "policy"
        ? { authorizer: { ...authorizer, authorize: unavailable } }
        : { audit: { record: unavailable } }),
    });
    await expect(service.review()).rejects.toThrow();
    expect(await release(claim.batch_id)).toBeNull();
    if (failure === "policy") {
      expect(
        (
          await migrator.query(
            "select decision,status from audit_event where request_id=$1 and dataset=$2",
            [claim.batch_id, dataset],
          )
        ).rows,
      ).toEqual([{ decision: "deny", status: "unavailable" }]);
    }
    await finish(claim.batch_id, "sender_failed");
  },
);
it("bounds a 4096-item digest, validates its authority, and lets the next recipient finish independently", async () => {
  const first = await person(["admin"]),
    second = await person(["admin"]);
  await queue(first.id, 4096, 20);
  await queue(second.id);
  const big = await take(),
    other = await take();
  expect([big.count, other.count]).toEqual([4096, 1]);
  const ids = (
    await migrator.query<{ notification_id: string }>(
      "select notification_id from notification_delivery where batch_id=$1 order by notification_id limit 17",
      [big.batch_id],
    )
  ).rows.map((row) => row.notification_id);
  const foreign = (
    await migrator.query<{ notification_id: string }>(
      "select notification_id from notification_delivery where batch_id=$1",
      [other.batch_id],
    )
  ).rows[0]?.notification_id;
  for (const invalid of [ids, [ids[16]], [foreign], [ids[0], ids[0]], [null]]) {
    await expect(
      pool.query("select public.notification_delivery_approve($1,$2)", [
        big.batch_id,
        invalid,
      ]),
    ).rejects.toThrow("outside batch");
  }
  await expect(
    consumer.query("select public.notification_delivery_approve($1,$2)", [
      big.batch_id,
      [],
    ]),
  ).rejects.toThrow("permission denied");
  await expect(
    consumer.query("select allowed_ids from notification_delivery"),
  ).rejects.toThrow("permission denied");
  await createNotificationDelivery(deps).review();
  const released = await release(big.batch_id);
  expect(released?.items).toHaveLength(16);
  expect(released?.email).toBe(first.email);
  await finish(big.batch_id, "ok");
  expect(
    (
      await migrator.query(
        "select status,count(*)::int as count from notification_delivery where batch_id=$1 group by status",
        [big.batch_id],
      )
    ).rows,
  ).toEqual([{ status: "done", count: 4096 }]);
  expect(
    (
      await migrator.query(
        "select status from notification_delivery where batch_id=$1",
        [other.batch_id],
      )
    ).rows,
  ).toEqual([{ status: "sending" }]);
  await createNotificationDelivery(deps).review();
  expect((await release(other.batch_id))?.email).toBe(second.email);
  await finish(other.batch_id, "ok");
});

it.each(["expired", "banned", "revoked"] as const)(
  "refuses a previously approved release after the recipient or claim becomes %s",
  async (condition) => {
    const user = await person(["admin"]);
    await queue(user.id);
    const claim = await take();
    await createNotificationDelivery(deps).review();
    if (condition === "expired")
      await migrator.query(
        "update notification_delivery set attempted_at=attempted_at-interval '11 seconds' where batch_id=$1",
        [claim.batch_id],
      );
    else if (condition === "banned")
      await migrator.query(
        "update \"user\" set banned=true,ban_reason='synthetic test ban' where id=$1",
        [user.id],
      );
    else
      await migrator.query(
        "update access_assignment set roles='{viewer}',revision=revision+1 where accepted_user_id=$1",
        [user.id],
      );
    const result = await release(claim.batch_id);
    if (condition === "revoked")
      expect(result?.items).toEqual([{ withheld: true, link }]);
    else expect(result).toBeNull();
    await finish(claim.batch_id, "sender_failed");
  },
);

it("uses published restrictions even when the API catalog has the same SHA and broader tags", async () => {
  const user = await person(["viewer"]);
  await queue(user.id);
  const claim = await take();
  await createNotificationDelivery({
    ...deps,
    datasets: {
      names: () => [dataset],
      attributes: () => Promise.resolve(datasetAttributes(["domain:sales"])),
    },
  }).review();
  expect((await release(claim.batch_id))?.items).toEqual([
    { withheld: true, link },
  ]);
  await finish(claim.batch_id, "ok");
});

it("releases only the link when a dataset is row-scoped in the recipient API", async () => {
  const user = await person(["admin"]);
  await queue(user.id);
  const claim = await take();
  await createNotificationDelivery({
    ...deps,
    datasets: {
      ...deps.datasets,
      rowRules: () => [{ field: "partners.country", attribute: "countries" }],
    },
  }).review();
  expect((await release(claim.batch_id))?.items).toEqual([
    { withheld: true, link },
  ]);
  await finish(claim.batch_id, "ok");
});

it("withholds the old value after a same-image publication removes a restricted dependency", async () => {
  const user = await person(["viewer"]);
  await migrator.query(
    `update catalog_node set attrs='{"semantic_source_digest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","row_scoped":false,"tags":["domain:sales"]}' where id='dataset:'||$1`,
    [dataset],
  );
  // The image and the publication both put the dataset in sales from here on.
  baked = ["domain:sales"];
  await migrator.query(
    "update catalog_node set datasets=array[$1,'restricted_dependency'] where id='metric:'||$2",
    [dataset, metric],
  );
  await publish();
  await queue(user.id);
  await migrator.query(
    "update catalog_node set datasets=array[$1] where id='metric:'||$2",
    [dataset, metric],
  );
  await publish();
  await queue(user.id, 1, 10, true);
  await queue(user.id);

  const claim = await take();
  await createNotificationDelivery({
    ...deps,
    datasets: {
      names: () => [dataset, "restricted_dependency"],
      attributes: (name) =>
        Promise.resolve(
          datasetAttributes(
            name === dataset ? ["domain:sales"] : ["domain:finance"],
          ),
        ),
    },
  }).review();
  const result = await release(claim.batch_id);
  expect(result?.items).toHaveLength(3);
  expect(
    result?.items.filter(
      (item) =>
        typeof item === "object" &&
        item !== null &&
        "withheld" in item &&
        item.withheld,
    ),
  ).toEqual([
    { withheld: true, link },
    { withheld: true, link },
  ]);
  expect(result?.items).toContainEqual(
    expect.objectContaining({
      value: "1234",
      group: { region: "restricted group" },
    }),
  );
  await finish(claim.batch_id, "ok");
});

it.each(["generation", "semantic source", "row permissions"])(
  "rechecks %s in the release statement after detail is approved",
  async (change) => {
    const user = await person(["admin"]);
    await queue(user.id);
    const claim = await take();
    await createNotificationDelivery(deps).review();
    expect(
      (
        await migrator.query(
          "select cardinality(allowed_ids) as count from notification_delivery where batch_id=$1 and allowed_ids is not null",
          [claim.batch_id],
        )
      ).rows,
    ).toEqual([{ count: 1 }]);
    if (change === "generation") await publish();
    else
      await migrator.query(
        "update catalog_node set attrs=attrs||$2::jsonb where id='dataset:'||$1",
        [
          dataset,
          change === "row permissions"
            ? { row_scoped: true }
            : { semantic_source_digest: "f".repeat(64) },
        ],
      );
    try {
      expect((await release(claim.batch_id))?.items).toEqual([
        { withheld: true, link },
      ]);
      expect(await release(claim.batch_id)).toBeNull();
      await finish(claim.batch_id, "ok");
    } finally {
      await migrator.query(
        "update catalog_node set attrs=attrs||$2::jsonb where id='dataset:'||$1",
        [
          dataset,
          { row_scoped: false, semantic_source_digest: "a".repeat(64) },
        ],
      );
    }
  },
);

it("withholds detail even from a matching generation when the API image is stale", async () => {
  const user = await person(["admin"]);
  await publish("different-image");
  await queue(user.id);
  const claim = await take();
  await createNotificationDelivery(deps).review();
  expect((await release(claim.batch_id))?.items).toEqual([
    { withheld: true, link },
  ]);
  await finish(claim.batch_id, "ok");
});

it("cancels pending and claimed items for muted rules while releasing the rest of a digest", async () => {
  await publish();
  const user = await person(["admin"]);
  await queue(user.id, 3);
  const { rows } = await migrator.query<{ id: string; rule: string }>(
    `select n.id,n.rule from notification n join notification_delivery d on d.notification_id=n.id
     where n.recipient_user_id=$1 order by d.due_at,n.id`,
    [user.id],
  );
  const [mutedBeforeClaim, mutedAfterClaim, remaining] = rows;
  if (!mutedBeforeClaim || !remaining || !mutedAfterClaim)
    throw new Error("Missing notifications");
  await migrator.query(
    "update notification_setting set rule_channels=jsonb_build_object($2::text,'[]'::jsonb) where user_id=$1",
    [user.id, mutedBeforeClaim.rule],
  );
  const claim = await take();
  expect(claim.count).toBe(2);
  await createNotificationDelivery(deps).review();
  await migrator.query(
    "update notification_setting set rule_channels=rule_channels || jsonb_build_object($2::text,'[]'::jsonb) where user_id=$1",
    [user.id, mutedAfterClaim.rule],
  );
  expect(await release(claim.batch_id)).toMatchObject({
    count: 1,
    items: [expect.objectContaining({ rule: remaining.rule })],
  });
  expect(await release(claim.batch_id)).toBeNull();
  await finish(claim.batch_id, "ok");
  expect(
    (
      await migrator.query(
        `select n.rule,d.status,d.reason from notification_delivery d join notification n on n.id=d.notification_id
         where n.recipient_user_id=$1 order by d.due_at,n.id`,
        [user.id],
      )
    ).rows,
  ).toEqual([
    {
      rule: mutedBeforeClaim.rule,
      status: "failed",
      reason: "channel_disabled",
    },
    {
      rule: mutedAfterClaim.rule,
      status: "failed",
      reason: "channel_disabled",
    },
    { rule: remaining.rule, status: "done", reason: "ok" },
  ]);
});

it("does not replace a muted digest item with a notification outside the reviewed window", async () => {
  await publish();
  const user = await person(["admin"]);
  await queue(user.id, 17);
  const claim = await take();
  expect(claim.count).toBe(17);
  await createNotificationDelivery(deps).review();
  await migrator.query(
    `update notification_setting s set rule_channels=jsonb_build_object((
      select n.rule from notification_delivery d join notification n on n.id=d.notification_id
      where d.batch_id=$2 order by n.id limit 1
    ),'[]'::jsonb) where s.user_id=$1`,
    [user.id, claim.batch_id],
  );
  const released = await release(claim.batch_id);
  expect(released?.count).toBe(16);
  expect(released?.items).toHaveLength(15);
  await finish(claim.batch_id, "ok");
});

it("rejects malformed rule channel lists in PostgreSQL", async () => {
  const user = await person(["admin"]);
  const update = (ruleChannels: unknown) =>
    migrator.query(
      "update notification_setting set rule_channels=$2::jsonb where user_id=$1",
      [user.id, JSON.stringify(ruleChannels)],
    );
  for (const choice of [
    [null],
    [7],
    [false],
    [{ channel: "email" }],
    [["email"]],
    ["email", 7],
    ["unknown"],
    "email",
    null,
  ]) {
    await expect(update({ sample_rule: choice })).rejects.toMatchObject({
      code: "23514",
      constraint: "notification_setting_rule_channels",
    });
  }
  await expect(
    update({ muted: [], specific: ["email", "slack"] }),
  ).resolves.toMatchObject({ rowCount: 1 });
});

it("releases only a count when all reviewed digest items are muted and other events remain", async () => {
  await publish();
  const user = await person(["admin"]);
  await queue(user.id, 17);
  const claim = await take();
  expect(claim.count).toBe(17);
  await createNotificationDelivery(deps).review();
  await migrator.query(
    `update notification_setting s set rule_channels=(
      select jsonb_object_agg(reviewed.rule,'[]'::jsonb) from (
        select n.rule from notification_delivery d join notification n on n.id=d.notification_id
        where d.batch_id=$2 order by n.id limit 16
      ) reviewed
    ) where s.user_id=$1`,
    [user.id, claim.batch_id],
  );
  expect(await release(claim.batch_id)).toEqual({
    email: user.email,
    channel: "email",
    items: [],
    count: 1,
  });
  expect(await release(claim.batch_id)).toBeNull();
  await finish(claim.batch_id, "ok");
});

it.each([
  "deliver",
  "pause",
  "delete",
  "revoke",
  "republish",
  "change source",
] as const)(
  "applies current personal alert authority when asked to %s after a provider claim",
  async (operation) => {
    const user = await person(["admin"]);
    const created = (
      await pool.query<{ id: string; revision: string }>(
        `insert into personal_alert_rule(user_id,label,metric,condition,grain,severity)
          values($1,'Personal threshold',$2,'{"above":0}','week','warning') returning id,revision`,
        [user.id, metric],
      )
    ).rows[0];
    if (!created) throw new Error("Missing personal rule");
    const id = (
      await migrator.query<{ id: string }>(
        `with note as (
          insert into notification(recipient_user_id,rule,severity,metric,period,"group",value,withheld,link,
            catalog_sync_id,semantic_source_digest,personal_rule_id,personal_alert_label,personal_alert_revision)
          values($1,$2,'warning',$3,current_date,'{}',1234,false,$4,
            (select id from catalog_sync where status='passed' order by started_at desc,id desc limit 1),
            repeat('a',64),$5,'Personal threshold',$6)
          returning id
        ) insert into notification_delivery(notification_id,channel,due_at,batch_key)
          select id,'email',now()-interval '1 hour',id::text from note returning notification_id as id`,
        [
          user.id,
          personalAlertId(created.id),
          metric,
          link,
          created.id,
          created.revision,
        ],
      )
    ).rows[0]?.id;
    expect(id).toBeDefined();
    const claim = await take();
    try {
      if (operation === "revoke")
        await migrator.query(
          "update access_assignment set roles='{viewer}',revision=revision+1 where accepted_user_id=$1",
          [user.id],
        );
      await createNotificationDelivery(deps).review();
      if (operation === "pause")
        await pool.query(
          "update personal_alert_rule set enabled=false where id=$1 and user_id=$2",
          [created.id, user.id],
        );
      if (operation === "delete")
        await pool.query(
          "delete from personal_alert_rule where id=$1 and user_id=$2",
          [created.id, user.id],
        );
      if (operation === "republish" || operation === "change source") {
        expect(
          (
            await migrator.query(
              "select cardinality(allowed_ids) as count from notification_delivery where batch_id=$1 and allowed_ids is not null",
              [claim.batch_id],
            )
          ).rows,
        ).toEqual([{ count: 1 }]);
        if (operation === "republish") await publish();
        else
          await migrator.query(
            "update catalog_node set attrs=jsonb_set(attrs,'{semantic_source_digest}',to_jsonb(repeat('f',64))) where id='dataset:'||$1",
            [dataset],
          );
      }
      const released = await release(claim.batch_id);
      if (operation === "deliver")
        expect(released).toMatchObject({
          email: user.email,
          count: 1,
          items: [{ rule: "Personal threshold", value: "1234" }],
        });
      else expect(released).toEqual({ send: false });
      expect(await release(claim.batch_id)).toBeNull();
    } finally {
      if (operation === "change source")
        await migrator.query(
          "update catalog_node set attrs=jsonb_set(attrs,'{semantic_source_digest}',to_jsonb(repeat('a',64))) where id='dataset:'||$1",
          [dataset],
        );
      await finish(claim.batch_id, "ok");
      await pool.query(
        "delete from personal_alert_rule where id=$1 and user_id=$2",
        [created.id, user.id],
      );
    }
  },
);

it("defers a seventeenth live personal alert for fresh review on the next digest day", async () => {
  const user = await person(["admin"]);
  try {
    await pool.query(
      `insert into personal_alert_rule(user_id,label,metric,condition,grain,severity)
        select $1,'Personal threshold '||i,$2,'{"above":0}','week','warning'
        from generate_series(1,17) i`,
      [user.id, metric],
    );
    await migrator.query(
      `with notes as (
        insert into notification(recipient_user_id,rule,severity,metric,period,"group",value,withheld,link,
          catalog_sync_id,semantic_source_digest,personal_rule_id,personal_alert_label,personal_alert_revision)
        select p.user_id,'personal_'||replace(p.id::text,'-',''),p.severity,p.metric,current_date,'{}',1234,false,$2,
          (select id from catalog_sync where status='passed' order by started_at desc,id desc limit 1),
          repeat('a',64),p.id,p.label,p.revision from personal_alert_rule p where p.user_id=$1
        returning id
      ) insert into notification_delivery(notification_id,channel,due_at,batch_key)
        select id,'email',now()-interval '1 hour',id::text from notes`,
      [user.id, link],
    );
    const claim = await take();
    expect(claim.count).toBe(17);
    await createNotificationDelivery(deps).review();
    const first = await release(claim.batch_id);
    expect(first?.items).toHaveLength(16);
    expect(first?.count).toBe(16);
    await finish(claim.batch_id, "ok");
    const sameDay = await consumer.query(
      "select public.notification_delivery_take() as claim",
    );
    expect(sameDay.rows).toEqual([{ claim: null }]);
    const deferred = await pool.query(
      `select d.status,d.batch_id,d.due_at>now() as future from notification_delivery d
        join notification n on n.id=d.notification_id
        where n.recipient_user_id=$1 and d.status='pending'`,
      [user.id],
    );
    expect(deferred.rows).toEqual([
      { status: "pending", batch_id: null, future: true },
    ]);
    await migrator.query(
      `update notification_delivery d set
        attempted_at=case when status='done' then attempted_at-interval '1 day' end,
        due_at=now()-interval '1 hour'
        from notification n where d.notification_id=n.id and n.recipient_user_id=$1`,
      [user.id],
    );
    const next = await take();
    expect(next.count).toBe(1);
    await createNotificationDelivery(deps).review();
    const second = await release(next.batch_id);
    expect(second?.items).toHaveLength(1);
    expect(second?.count).toBe(1);
    await finish(next.batch_id, "ok");
  } finally {
    await pool.query("delete from personal_alert_rule where user_id=$1", [
      user.id,
    ]);
  }
});

it.each(["deliver", "mute", "pause", "change", "delete", "leave"] as const)(
  "rechecks a team alert after claim: %s",
  async (operation) => {
    const user = await person(["admin"]);
    await migrator.query(
      "insert into access_assignment(idp_group,provider,roles,created_by) values($1,'dev','{finance}','team delivery')",
      [user.id],
    );
    await migrator.query('update "user" set groups=$2 where id=$1', [
      user.id,
      [user.id],
    ]);
    const rule = (
      await migrator.query<{ id: string; revision: string }>(
        `insert into team_alert_rule(role,label,metric,condition,grain,severity,created_by,updated_by) values('finance','Team threshold',$1,'{"above":0}','week','warning',$2,$2) returning id,revision`,
        [metric, user.id],
      )
    ).rows[0];
    if (!rule) throw new Error("Missing team rule");
    await migrator.query(
      `with note as (
    insert into notification(recipient_user_id,rule,severity,metric,period,"group",value,withheld,link,catalog_sync_id,semantic_source_digest,team_rule_id,team_alert_label,team_alert_revision,team_role)
    values($1,'team_'||replace($2::text,'-',''),'warning',$3,current_date,'{}',1234,false,$4,
    (select id from catalog_sync where status='passed' order by started_at desc,id desc limit 1),repeat('a',64),$2::uuid,'Team threshold',$5,'finance') returning id)
    insert into notification_delivery(notification_id,channel,due_at,batch_key) select id,'email',now()-interval '1 hour',id::text from note`,
      [user.id, rule.id, metric, link, rule.revision],
    );
    const claim = await take();
    try {
      await createNotificationDelivery(deps).review();
      if (operation === "mute")
        await migrator.query(
          "insert into team_alert_mute(rule_id,user_id) values($1,$2)",
          [rule.id, user.id],
        );
      if (operation === "pause")
        await migrator.query(
          "update team_alert_rule set enabled=false where id=$1",
          [rule.id],
        );
      if (operation === "change")
        await migrator.query(
          "update team_alert_rule set condition=' {\"above\":1}' where id=$1",
          [rule.id],
        );
      if (operation === "delete")
        await migrator.query("delete from team_alert_rule where id=$1", [
          rule.id,
        ]);
      if (operation === "leave") {
        const before = (
          await migrator.query<{ revision: string }>(
            "select revision from access_state",
          )
        ).rows;
        await migrator.query(`update "user" set groups='{}' where id=$1`, [
          user.id,
        ]);
        // Identity writes normally advance the global fence. Hold it fixed in
        // this adversarial fixture so only the live membership recheck can refuse.
        await migrator.query("update access_state set revision=$1", [
          before[0]?.revision,
        ]);
        expect(
          (
            await migrator.query<{ revision: string }>(
              "select revision from access_state",
            )
          ).rows,
        ).toEqual(before);
      }
      const released = await release(claim.batch_id);
      if (operation === "deliver")
        expect(released).toMatchObject({
          count: 1,
          items: [{ rule: "Team threshold", value: "1234" }],
        });
      else expect(released).toEqual({ send: false });
    } finally {
      await finish(claim.batch_id, "ok");
      await migrator.query("delete from team_alert_rule where id=$1", [
        rule.id,
      ]);
    }
  },
);
