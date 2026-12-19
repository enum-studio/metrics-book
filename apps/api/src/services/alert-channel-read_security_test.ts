import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import {
  fixtureSemanticDigest,
  warmAnfraFixture,
} from "../../test/anfra-fixture.js";
import { alertFixture, NOW, RULE } from "../../test/alerts-fixture.js";
import { startCerbosPolicy } from "../../test/cerbos-policy.js";
import { eachRun } from "../../test/engine-runs.js";
import { logger } from "../../test/log-sink.js";
import {
  authorizer,
  BASE,
  migrator,
  pool,
  signIn,
} from "../../test/service-account.js";
import { type Authorizer, createAuthorizer } from "../access/authorize.js";
import { channelReader } from "../access/channel-reader.js";
import type { CatalogAlertRule } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { SemanticEngine } from "../semantic/engine.js";
import { readForChannel } from "./alert-channel-read.js";
import { createAlertChecks } from "./alert-checks.js";
import { createAlertService, TooManyGroups } from "./alerts.js";
import { maskingKey, tagPolicy } from "./masking.js";
import { createMetricOwners } from "./metric-owners.js";
import { createQueryResultStore } from "./query-results-store.js";
import { createQueryService } from "./query.js";
import { createRateLimiter } from "./rate-limit.js";
import { createRecordStore } from "./record-store.js";
import { DEFAULT_UI } from "./ui.js";

// A Slack channel gets only what every viewer may see, otherwise nothing at
// all, on real Postgres, Cerbos and anfra. Who reads a channel is not known, so
// a number some viewer may not see is refused whole: never masked, never
// "open Metrics Book to see it", since that alone tells that a limit was
// passed. Only a policy tag is refused after a query, since the compiled query
// is what proves it.
const dataset = RULE.metric.dataset;
const METRIC = `metric:${dataset}.${RULE.metric.metric}`;
const orders = "fct_orders_base__orders";
const CHANNEL_DIMENSION = `dimension:${orders}.channel`;
const CHANNEL_COLUMN = `dbt_column:${orders}.channel`;
// The column the metric adds up.
const SALES_COLUMN =
  "dbt_column:fct_orders_base__order_lines.net_sales_excl_vat_eur";
const policies = new Map(
  [
    tagPolicy("fin", "Confidential figures.", {
      mask: "sha256_number",
      aggregates: "count_only",
    }),
    tagPolicy("pii", "Identifies a single person.", {
      mask: "sha256",
      aggregates: "count_only",
    }),
    tagPolicy("shared", "Only the total is for everyone.", {
      mask: "sha256_number",
      aggregates: "allowed",
    }),
  ].map((policy) => [policy.tag, policy]),
);
const rule: CatalogAlertRule = {
  ...RULE,
  name: "channel_sales",
  notify: ["owner", "channel:leadership"],
};
const total: CatalogAlertRule = {
  ...rule,
  name: "channel_total",
  by: undefined,
};
const closed: CatalogAlertRule = {
  ...total,
  name: "channel_restricted",
  metric: {
    dataset: "ecommerce_profit",
    metric: "total_cost_of_goods_sold_excl_vat",
  },
};

let fixture: Awaited<ReturnType<typeof alertFixture>>;
let engine: SemanticEngine;
let runs = 0;
beforeAll(async () => {
  fixture = await alertFixture();
  engine = eachRun((await warmAnfraFixture()).engine, (run, ...args) => {
    runs++;
    return run(...args);
  });
}, 180_000);
afterAll(() => fixture.close());
afterEach(async () => {
  runs = 0;
  await migrator.query(
    "update catalog_node set attrs = attrs - 'policy_tags' - 'policy_tags_own' where id = $1",
    [METRIC],
  );
  await migrator.query(
    "update catalog_node set attrs = jsonb_set(attrs,'{row_scoped}','false'::jsonb) where id = $1",
    [`dataset:${dataset}`],
  );
  await migrator.query(
    "update catalog_node set datasets = array[$2] where id = $1",
    [METRIC, dataset],
  );
  await migrator.query("delete from catalog_node where id = any($1::text[])", [
    [CHANNEL_DIMENSION, CHANNEL_COLUMN, SALES_COLUMN],
  ]);
  await migrator.query("delete from metric_owner where metric_key=$1", [
    `${dataset}.${RULE.metric.metric}`,
  ]);
});

const tagMetric = () =>
  migrator.query(
    `update catalog_node set attrs = attrs || '{"policy_tags":["fin"],"policy_tags_own":["fin"]}'::jsonb where id = $1`,
    [METRIC],
  );
function parts(decider: Authorizer = authorizer) {
  const queries = createQueryService({
    ui: DEFAULT_UI,
    pool,
    results: createQueryResultStore(pool),
    catalog: {
      ...fixture.datasets,
      semanticSourceDigest: fixtureSemanticDigest(),
      rowRules: () => [],
      rowJoins: () => [],
    },
    authorizer: decider,
    audit: fixture.audit,
    engine,
    limiter: createRateLimiter(pool, { limit: 1000, windowSeconds: 86400 }),
    publicBaseUrl: new URL(BASE),
    maskingKey: maskingKey("3c".repeat(32)),
    tagPolicies: () => Promise.resolve(policies),
  });
  return {
    pool,
    gitSha: "test",
    datasets: fixture.datasets,
    authorizer: decider,
    audit: fixture.audit,
    alerts: createAlertService({
      pool,
      gitSha: "test",
      rules: [rule, total, closed],
      datasets: fixture.datasets,
      now: () => NOW,
      audit: fixture.audit,
      authorizer: decider,
      queries,
      catalog: fixture.catalog,
    }),
  };
}
const read = (
  one: CatalogAlertRule,
  decider?: Authorizer,
  requestId = randomUUID(),
) => readForChannel(parts(decider), one, "leadership", requestId, NOW);
const audited = async (requestId: string) =>
  (
    await migrator.query<{
      principal_kind: string;
      principal_id: string;
      roles: string[];
      via: string;
      action: string;
    }>(
      "select distinct principal_kind,principal_id,roles,via,action from audit_event where client_id=$1 order by action",
      [requestId],
    )
  ).rows;

it("reads what every viewer may see, audited as the channel's own", async () => {
  const requestId = randomUUID();
  const answer = await read(rule, undefined, requestId);
  if (answer.refused !== null) throw new Error(answer.refused);
  expect(answer.answer.groups.some((group) => group.value !== null)).toBe(true);
  const rows = await audited(requestId);
  expect(rows.map((row) => row.action)).toContain("query");
  for (const row of rows)
    expect(row).toMatchObject({
      principal_kind: "channel",
      principal_id: "channel:leadership",
      roles: ["viewer"],
      via: "alert_check",
    });
});

it("gives nothing of a restricted domain, and runs no query for it", async () => {
  expect(await read(closed)).toEqual({ refused: "dataset_closed" });
  expect(runs).toBe(0);
});

it("gives nothing when only a second dataset of the metric is closed, and runs no query for it", async () => {
  expect((await read(total)).refused).toBeNull();
  await migrator.query(
    "update catalog_node set datasets = array[$2,$3] where id = $1",
    [METRIC, dataset, closed.metric.dataset],
  );
  runs = 0;
  expect(await read(total)).toEqual({ refused: "dataset_closed" });
  expect(runs).toBe(0);
});

it("says that an alert has too many groups, apart from a read that failed", async () => {
  const failing = (error: Error) =>
    readForChannel(
      {
        ...parts(),
        alerts: { evaluate: () => Promise.reject(error) },
      },
      rule,
      "leadership",
      randomUUID(),
      NOW,
    );
  expect(await failing(new TooManyGroups())).toEqual({
    refused: "too_many_groups",
  });
  await expect(failing(new Error("no answer"))).rejects.toThrow();
});

it("gives nothing of a dataset with a row rule, and runs no query for it", async () => {
  await migrator.query(
    "update catalog_node set attrs = jsonb_set(attrs,'{row_scoped}','true'::jsonb) where id = $1",
    [`dataset:${dataset}`],
  );
  expect(await read(total)).toEqual({ refused: "row_rule" });
  expect(runs).toBe(0);
});

it("gives nothing of a metric a policy tag masks, and the audit says why", async () => {
  await tagMetric();
  const requestId = randomUUID();
  expect(await read(total, undefined, requestId)).toEqual({
    refused: "policy_tag",
  });
  const { rows } = await migrator.query(
    "select decision,status,reason from audit_event where client_id=$1 and resource_kind='alert_check_channel'",
    [requestId],
  );
  expect(rows).toEqual([
    { decision: "deny", status: "policy_tag", reason: "policy_tag" },
  ]);
});

it("gives a total over a tagged column only where the tag shows totals to everyone", async () => {
  const tagColumn = (tag: string) =>
    migrator.query(
      `insert into catalog_node (id, kind, layer, name, attrs, datasets)
       values ($1, 'dbt_column', 'mart', 'net_sales_excl_vat_eur', jsonb_build_object('policy_tags',array[$2::text]), array[$3])
       on conflict (id) do update set attrs = excluded.attrs`,
      [SALES_COLUMN, tag, dataset],
    );
  await tagColumn("shared");
  expect((await read(total)).refused).toBeNull();
  await tagColumn("fin");
  expect(await read(total)).toEqual({ refused: "policy_tag" });
});

it("gives nothing of a breakdown a policy tag masks", async () => {
  for (const [id, kind, layer] of [
    [CHANNEL_DIMENSION, "dimension", "semantic"],
    [CHANNEL_COLUMN, "dbt_column", "mart"],
  ])
    await migrator.query(
      `insert into catalog_node (id, kind, layer, name, attrs, datasets)
       values ($1, $2, $3, 'channel', '{"policy_tags":["pii"]}'::jsonb, array[$4])`,
      [id, kind, layer, dataset],
    );
  expect(await read(rule)).toEqual({ refused: "policy_tag" });
});

it("gives nothing of a tagged metric a project lets every viewer unmask", async () => {
  await tagMetric();
  const project = startCerbosPolicy({
    "policy_tag.yaml":
      "\n    - actions: [unmask]\n      effect: EFFECT_ALLOW\n      roles: [viewer]\n",
  });
  try {
    expect(await read(total, createAuthorizer(project.url))).toEqual({
      refused: "policy_tag",
    });
  } finally {
    project.close();
  }
});

it("decides again at each read, so a policy changed after the check holds at the send", async () => {
  expect((await read(total)).refused).toBeNull();
  const stricter = startCerbosPolicy({
    "dataset.yaml": `
    - actions: [query]
      effect: EFFECT_DENY
      roles: ["*"]
      condition: { match: { expr: 'P.attr.principal_kind == "channel"' } }
`,
  });
  try {
    runs = 0;
    const decider = createAuthorizer(stricter.url);
    expect(await read(total, decider)).toEqual({ refused: "dataset_closed" });
    expect(runs).toBe(0);
    // The rule names the kind, so a person with the same role still reads.
    const [person] = await parts(decider).alerts.evaluate(
      { ...channelReader("x", randomUUID()), kind: "person", id: "a-viewer" },
      [total.name],
    );
    expect(person?.groups.some((group) => group.value !== null)).toBe(true);
  } finally {
    stricter.close();
  }
});

it("says in a dry run what each channel gets, and why one gets nothing, without the number", async () => {
  const session = await fixture.built.auth.api.getSession({
    headers: new Headers({ cookie: await signIn(fixture.built, ["admin"]) }),
  });
  if (!session) throw new Error("Missing person");
  const { user } = session;
  await migrator.query(
    "insert into metric_owner(metric_key,email,assigned_by) values($1,$2,'test')",
    [`${dataset}.${RULE.metric.metric}`, user.email],
  );
  const deps = parts();
  const checks = createAlertChecks({
    ...deps,
    ui: DEFAULT_UI,
    listener: () => pool.connect(),
    rules: [total],
    owners: createMetricOwners({
      pool,
      logger,
      authorizer,
      baseUrl: new URL(BASE),
      catalog: fixture.datasets,
    }),
    records: createRecordStore(pool, authorizer, {
      actions: [],
      record_types: [],
    }),
    logger,
    now: () => NOW,
  });
  const admin: Principal = {
    kind: "person",
    id: user.id,
    roles: ["admin"],
    attributes: {},
    via: "browser",
    client_id: null,
  };
  const open = await checks.test(admin, randomUUID(), total.name);
  expect(open.channels).toEqual([
    { channel: "leadership", would_send: true, refused: null },
  ]);
  // A channel is no recipient: nothing is addressed to it as a person or role.
  expect(
    open.notifications.filter((one) => one.recipient.startsWith("channel")),
  ).toEqual([]);
  await tagMetric();
  const refused = await checks.test(admin, randomUUID(), total.name);
  expect(refused.channels).toEqual([
    { channel: "leadership", would_send: false, refused: "policy_tag" },
  ]);
});
