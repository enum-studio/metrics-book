import { DEFAULT_UI } from "./ui.js";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  fixtureSemanticDigest,
  warmAnfraFixture,
} from "../../test/anfra-fixture.js";
import { alertFixture, NOW, RULE } from "../../test/alerts-fixture.js";
import {
  recordCatalogColumns,
  serveFlaggedRun,
  switchDuringQuery,
} from "../../test/lineage-flags.js";
import {
  authorizer,
  BASE,
  migrator,
  pool,
  signIn,
} from "../../test/service-account.js";
import { tagWithheld } from "../../test/assistant-ceiling.js";
import { startCerbosPolicy } from "../../test/cerbos-policy.js";
import { roleUrl } from "../../test/database.js";
import { datasetAttributes } from "../../test/project-catalog.js";
import { logger } from "../../test/log-sink.js";
import { grantTimes } from "../../test/grant-times.js";
import { type Authorizer, createAuthorizer } from "../access/authorize.js";
import type { CatalogAlertRule } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { createAlertChecks, createNotifications } from "./alert-checks.js";
import { createAlertService } from "./alerts.js";
import type { SemanticEngine } from "../semantic/engine.js";
import { maskingKey, tagPolicy } from "./masking.js";
import { createMetricOwners } from "./metric-owners.js";
import { previewCost } from "./alert-preview.js";
import { createQueryService, openReservedRead } from "./query.js";
import { unstoredQuery } from "./query-unstored.js";
import { createQueryResultStore } from "./query-results-store.js";
import { createRateLimiter } from "./rate-limit.js";
import { createRecordStore } from "./record-store.js";

// Spec decision 5, alerts and notifications, on real Postgres, Cerbos and
// anfra. A metric masked for the principal an alert is evaluated for is null,
// and the alert names the metric and its tag. Every recipient's values come
// from their own query, so a recipient who may not unmask the metric's tag is
// told with the value withheld, never with the value another recipient saw,
// and so is one whose breakdown the masking refuses. A stored notification
// keeps the tags it shows in the clear, and the inbox withholds it once one
// is masked for its reader; the admin alert test withholds a recipient's
// value from an admin who may not unmask it. No caller may name the alert
// source check.
const dataset = RULE.metric.dataset;
const orders = "fct_orders_base__orders";
const metricKey = `${RULE.metric.dataset}.${RULE.metric.metric}`;
const METRIC = `metric:${metricKey}`;
const CUSTOMER = `dbt_column:${orders}.customer_id`;
// The catalog lists the breakdown, as the sync does: a dimension it does not
// list takes every tag of its model.
const CHANNEL = `dimension:${orders}.channel`;
// The mart column behind it: the query proves masking on compiled SQL, so a
// tagged dimension is masked in a query only where its column is tagged too.
const CHANNEL_COLUMN = `dbt_column:${orders}.channel`;
const key = maskingKey("3c".repeat(32));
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
  ].map((policy) => [policy.tag, policy]),
);
// One rule without a breakdown, so a masked metric shows as one null value.
const total: CatalogAlertRule = {
  ...RULE,
  name: "masked_total",
  by: undefined,
  notify: ["owner", "followers"],
};

let fixture: Awaited<ReturnType<typeof alertFixture>>;
let engine: SemanticEngine;
const jobs = new pg.Pool({ connectionString: roleUrl("jobs_rw") });
const runs = new Set<string>();
const catalogSyncId = randomUUID();
beforeAll(async () => {
  fixture = await alertFixture();
  engine = (await warmAnfraFixture()).engine;
  await migrator.query(
    "update catalog_node set attrs=jsonb_set(attrs,'{row_scoped}','false'::jsonb) where id=$1",
    [`dataset:${dataset}`],
  );
  await migrator.query(
    "insert into catalog_sync(id,git_sha,status,finished_at) values($1,'test','passed',clock_timestamp())",
    [catalogSyncId],
  );
}, 180_000);
afterAll(async () => {
  await migrator.query("delete from catalog_sync where id=$1", [catalogSyncId]);
  await fixture.close();
  await jobs.end();
});
afterEach(async () => {
  await migrator.query(
    "update catalog_node set attrs = attrs - 'policy_tags' - 'policy_tags_own' where id = $1",
    [METRIC],
  );
  await migrator.query("delete from catalog_node where id = any($1::text[])", [
    [CUSTOMER, CHANNEL, CHANNEL_COLUMN],
  ]);
  await migrator.query("delete from metric_owner where metric_key=$1", [
    metricKey,
  ]);
  await migrator.query("delete from metric_follower where metric_key=$1", [
    metricKey,
  ]);
  await migrator.query("delete from run where id=any($1::uuid[])", [[...runs]]);
  runs.clear();
});

// The metric's own tag, which sits on no column it reads.
const tagMetric = () =>
  migrator.query(
    `update catalog_node set attrs = attrs || '{"policy_tags":["fin"],"policy_tags_own":["fin"]}'::jsonb where id = $1`,
    [METRIC],
  );

// `inner` is the engine the queries call, as a test wraps it.
function queryService(
  inner: SemanticEngine = engine,
  limiter = createRateLimiter(pool, { limit: 1000, windowSeconds: 86400 }),
  decider: Authorizer = authorizer,
) {
  return createQueryService({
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
    engine: inner,
    limiter,
    publicBaseUrl: new URL(BASE),
    maskingKey: key,
    tagPolicies: () => Promise.resolve(policies),
  });
}
function alerts(
  rules: readonly CatalogAlertRule[],
  inner?: SemanticEngine,
  queries = queryService(inner),
  decider: Authorizer = authorizer,
) {
  return createAlertService({
    pool,
    gitSha: "test",
    rules,
    datasets: fixture.datasets,
    now: () => NOW,
    audit: fixture.audit,
    authorizer: decider,
    queries,
    catalog: fixture.catalog,
  });
}
const caller = (roles: string[]): Principal => ({
  kind: "person",
  id: `alert-masking-${String(Math.random()).slice(2)}`,
  client_id: null,
  via: "api",
  roles,
  attributes: {},
});

describe("an alert evaluated for one principal", () => {
  it("evaluates a metric masked for them to null and names the metric and its tag", async () => {
    await tagMetric();
    const service = alerts([total]);
    const [masked] = await service.evaluate(caller(["viewer"]), [total.name]);
    expect(masked).toMatchObject({
      rule: total.name,
      masked_fields: [{ field: metricKey, tag: "fin" }],
    });
    expect(masked?.groups.length).toBeGreaterThan(0);
    for (const group of masked?.groups ?? [])
      expect(group).toMatchObject({
        value: null,
        change: null,
        triggered: false,
      });
    // Someone who may unmask the tag gets the real value, and no note.
    const [real] = await service.evaluate(caller(["viewer", "fin_reader"]), [
      total.name,
    ]);
    expect(real?.masked_fields).toBeUndefined();
    expect(real?.groups.some((group) => group.value !== null)).toBe(true);
  });

  it("still evaluates for them when a column it does not read is masked", async () => {
    // pii on a column the alert never reads: the source check and the value
    // are not masked, so the alert runs as it would without the tag.
    await migrator.query(
      `insert into catalog_node (id, kind, layer, name, attrs, datasets)
       values ($1, 'dbt_column', 'mart', 'customer_id', '{"policy_tags":["pii"]}'::jsonb, array[$2])`,
      [CUSTOMER, dataset],
    );
    await migrator.query(
      `insert into catalog_node (id, kind, layer, name, attrs, datasets)
       values ($1, 'dimension', 'semantic', 'channel', '{}'::jsonb, array[$2])`,
      [CHANNEL, dataset],
    );
    const service = alerts([RULE]);
    const [answer] = await service.evaluate(caller(["viewer"]), [RULE.name]);
    expect(answer?.masked_fields).toBeUndefined();
    expect(answer?.groups.some((group) => group.value !== null)).toBe(true);
  });

  it("gives no value from a column the served run's lineage step flags, to an admin either (security L6)", async () => {
    // A generation published before its catalog sync: only the lineage
    // step's table flags channel, which the alert breaks down by.
    const served = await serveFlaggedRun(migrator, {
      [`dbt_column:${orders}.channel`]: {
        fin: {
          code: "policy_tags.lineage_untagged",
          origin: "finance.ledger.channel",
          suggestion: "mb tags apply fin finance.ledger.channel --downstream",
        },
      },
    });
    runs.add(served.run);
    const service = alerts([RULE]);
    const outcome = await service.evaluate(caller(["admin"]), [RULE.name]).then(
      (answers) => answers,
      (error: unknown) => error,
    );
    expect(outcome).toMatchObject({
      code: "policy_tags.lineage_untagged",
      value: "fin",
    });
  });
});

// An alert preview reads its periods through one reserved allowance
// (openReservedRead): its whole cost is taken from the alert_preview bucket
// before any read, and each query is still decided by Cerbos, audited under
// the preview's request and masked as any other query.
describe("a preview's reserved read", () => {
  const PERIODS = 3;
  const cost = {
    tokens: previewCost(total.when, PERIODS),
    field: "periods",
    rule: "test",
    suggestion: "test",
  };
  const rates = async (principal: Principal) =>
    (
      await migrator.query<{ bucket: string; count: number }>(
        "select bucket, sum(count)::int as count from query_rate where principal_id=$1 group by bucket order by bucket",
        [principal.id],
      )
    ).rows;
  /** A person in their browser session, who draws on alert_preview. */
  const inBrowser = (roles: string[]): Principal => ({
    ...caller(roles),
    via: "browser",
    connection: { kind: "session", id: randomUUID() },
  });
  const preview = async (principal: Principal) => {
    const limiter = createRateLimiter(pool, {
      limit: 1000,
      windowSeconds: 86400,
    });
    const queries = queryService(engine, limiter);
    const read = await openReservedRead(limiter, principal, cost, queries);
    const requestId = randomUUID();
    const periods = await alerts([total], undefined, queries).evaluatePeriods(
      principal,
      total.name,
      PERIODS,
      undefined,
      NOW,
      { requestId, query: read },
    );
    return { periods, read, requestId };
  };

  it("pays its whole cost from alert_preview and nothing from query, and audits every query under the preview", async () => {
    const principal = inBrowser(["viewer"]);
    const { periods, requestId } = await preview(principal);
    expect(periods).toHaveLength(PERIODS);
    expect(
      periods.some((period) =>
        period.groups.some((group) => group.value !== null),
      ),
    ).toBe(true);
    expect(await rates(principal)).toEqual([
      { bucket: "alert_preview", count: cost.tokens },
    ]);
    const linked = await migrator.query<{ resource_id: string }>(
      "select resource_id from audit_event where request_id=$1 and action='link_query' and principal_id=$2",
      [requestId, principal.id],
    );
    expect(linked.rows).toHaveLength(cost.tokens);
    // Each linked query has its own Cerbos decision row, allowed, and no denial.
    const decided = await migrator.query<{
      request_id: string;
      decision: string;
    }>(
      "select request_id::text, decision from audit_event where action='query' and status='decided' and principal_id=$1 and request_id::text = any($2::text[])",
      [principal.id, linked.rows.map((row) => row.resource_id)],
    );
    expect(decided.rows.map((row) => row.decision)).toEqual(
      Array.from({ length: cost.tokens }, () => "allow"),
    );
  });

  it("shows a metric masked for the reader as no number in any period", async () => {
    await tagMetric();
    const { periods } = await preview(caller(["viewer"]));
    expect(periods).toHaveLength(PERIODS);
    for (const period of periods) {
      expect(period.masked_fields).toEqual([
        expect.objectContaining({ field: metricKey, tag: "fin" }),
      ]);
      for (const group of period.groups)
        expect(group).toMatchObject({ value: null, change: null });
    }
  });

  it("reserves a caller outside the browser from its own query bucket, never alert_preview", async () => {
    const principal = caller(["viewer"]);
    const { periods } = await preview(principal);
    expect(periods).toHaveLength(PERIODS);
    expect(await rates(principal)).toEqual([
      { bucket: "query", count: cost.tokens },
    ]);
  });

  it("charges another principal's query to that principal's own query bucket", async () => {
    const principal = inBrowser(["viewer"]);
    const { read } = await preview(principal);
    const other = caller(["viewer"]);
    await read(
      other,
      {
        dataset,
        aql: `explore { measures { n: count(${orders}.order_id) } }`,
        page_size: 10,
      },
      {},
    );
    expect(await rates(other)).toEqual([{ bucket: "query", count: 1 }]);
    expect(await rates(principal)).toEqual([
      { bucket: "alert_preview", count: cost.tokens },
    ]);
  });
});

describe("an alert whose runs in force change while anfra runs it (round 6 M1)", () => {
  for (const when of ["query", "batch"] as const)
    it(`gives no value, to an admin either, when a switch begins ${when === "query" ? "before anfra answers" : "while rows stream"}`, async () => {
      const served = await serveFlaggedRun(migrator);
      runs.add(served.run);
      const switching = switchDuringQuery(engine, migrator, {
        columns: { [`dbt_column:${orders}.channel`]: { tags: ["fin"] } },
        when,
      });
      try {
        const outcome = await alerts([RULE], switching.engine)
          .evaluate(caller(["admin"]), [RULE.name])
          .then(
            (answers) => answers,
            (error: unknown) => error,
          );
        expect(switching.runs).toHaveLength(1);
        expect(outcome).toMatchObject({
          status: 503,
          code: "unavailable",
          field: "run_id",
          value: served.run,
        });
      } finally {
        await switching.drop();
      }
    });
});

describe("the alert source check", () => {
  it("refuses a caller that names mb_source_, alias included, before anfra compiles it", async () => {
    // A masked tag the exemption would skip, were a caller to claim it.
    await tagMetric();
    const queries = queryService();
    const principal = caller(["viewer"]);
    const name = `mb_source_${"a".repeat(64)}`;
    const refused = (aql: string, sourceCheck?: string) =>
      queries
        .queryDataset(
          principal,
          { dataset, aql },
          sourceCheck === undefined ? {} : { sourceCheck },
        )
        .catch((error: unknown) => error);
    const expected = {
      status: 400,
      code: "reserved_source_check",
      field: "aql",
      value: name,
      suggestion: expect.stringContaining("mb_source_") as unknown,
    };
    // An alias over a count of rows, and the source check's own form.
    expect(
      await refused(
        `explore { measures { ${name}: count(${orders}.order_id) } }`,
      ),
    ).toMatchObject(expected);
    expect(
      await refused(
        `explore { measures { value: ${RULE.metric.metric}, source_check: ${name} } }`,
      ),
    ).toMatchObject(expected);
    // Only the alert service's exact name passes, and only for it.
    expect(
      await refused(
        `explore { measures { ${name}: count(${orders}.order_id) } }`,
        `mb_source_${"b".repeat(64)}`,
      ),
    ).toMatchObject(expected);
    const audited = await migrator.query<{ decision: string; status: string }>(
      "select decision, status from audit_event where principal_id = $1 and action = 'query' order by id",
      [principal.id],
    );
    // Each refusal follows the dataset decision, as every refusal after
    // authorization does.
    expect(audited.rows).toEqual(
      Array.from({ length: 3 }, () => [
        { decision: "allow", status: "decided" },
        { decision: "deny", status: "reserved_source_check" },
      ]).flat(),
    );
  });

  it("refuses the reserved prefix anywhere in a name, in any case and in input", async () => {
    const queries = queryService();
    const principal = caller(["viewer"]);
    const run = (aql: string, conditions: { expr: string }[] = []) =>
      queries
        .queryDataset(principal, {
          dataset,
          aql,
          input: { filters: [], conditions, sorts: [], dateDrills: [] },
        })
        .catch((error: unknown) => error);
    const count = (alias: string) =>
      `explore { measures { ${alias}: count(${orders}.order_id) } }`;
    // A name that only contains the prefix is refused too: the scan has no
    // left boundary, so a digit or an escaped control character before the
    // prefix cannot hide it.
    for (const alias of ["x_mb_source_y", `n1mb_source_${"e".repeat(16)}`])
      expect(await run(count(alias)), alias).toMatchObject({
        status: 400,
        code: "reserved_source_check",
        field: "aql",
      });
    // Upper case does not slip past the scan.
    expect(await run(count(`MB_SOURCE_${"A".repeat(16)}`))).toMatchObject({
      status: 400,
      code: "reserved_source_check",
      field: "aql",
    });
    // Neither does the name in query input, a condition for one.
    expect(
      await run(count("n"), [{ expr: `mb_source_${"d".repeat(16)} > 0` }]),
    ).toMatchObject({
      status: 400,
      code: "reserved_source_check",
      field: "input",
    });
    // A control character before the name is escaped by JSON (\n, \t), so
    // a letter sits before the prefix in the scanned text.
    for (const lead of ["\n", "\t", "\r", "\f", "\b"])
      expect(
        await run(count("n"), [
          { expr: `${lead}mb_source_${"d".repeat(16)} > 0` },
        ]),
        JSON.stringify(lead),
      ).toMatchObject({
        status: 400,
        code: "reserved_source_check",
        field: "input",
      });
  });

  it("gives no exemption to a caller's ad hoc measure whose alias is the source check", async () => {
    // pii on a column an ad hoc max reads: count_only refuses the aggregate.
    await migrator.query(
      `insert into catalog_node (id, kind, layer, name, attrs, datasets)
       values ($1, 'dbt_column', 'mart', 'customer_id', '{"policy_tags":["pii"]}'::jsonb, array[$2])`,
      [CUSTOMER, dataset],
    );
    await migrator.query(
      `insert into catalog_node (id, kind, layer, name, attrs, datasets)
       values ($1, 'dimension', 'semantic', 'channel', '{}'::jsonb, array[$2])`,
      [CHANNEL, dataset],
    );
    const queries = queryService();
    const name = `mb_source_${"c".repeat(64)}`;
    const attempt = (alias: string, sourceCheck?: string) =>
      queries
        .queryDataset(
          caller(["viewer"]),
          {
            dataset,
            aql: `explore { measures { ${alias}: max(${orders}.customer_id) } }`,
          },
          sourceCheck === undefined ? {} : { sourceCheck },
        )
        .catch((error: unknown) => error);
    // The same measure under a plain alias is refused by the masking.
    const control = await attempt("latest_customer");
    expect(control).toMatchObject({ status: 403 });
    // Naming the alert service's exact source check as its alias changes
    // nothing: an ad hoc measure is never the exempt constant.
    expect(await attempt(name, name)).toMatchObject({
      status: 403,
      code: (control as { code: string }).code,
    });
  });
});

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
  // The chain's policy_tag_lineage step records the run before its publish.
  await migrator.query(
    "insert into policy_tag_lineage(run_id,declares_tags,flagged) values($1,true,0)",
    [run],
  );
  // The run lists every column of its build.
  await recordCatalogColumns(migrator, run);
  await migrator.query(
    "insert into run_step(run_id,name,kind,started_at,wall_ms,status) values($1,'publish','publish',now(),0,'passed')",
    [run],
  );
  const result = await jobs.query<{ id: string }>(
    "select alert_check_enqueue($1,$2) as id",
    [run, [dataset]],
  );
  const id = result.rows[0]?.id;
  if (!id) throw new Error("Missing check");
  await migrator.query("update alert_check set requested_at=$2 where id=$1", [
    id,
    NOW,
  ]);
  return id;
}

const datasets = {
  names: () => [dataset],
  attributes: () => Promise.resolve(datasetAttributes(["domain:sales"])),
};
function checks(
  rules: readonly CatalogAlertRule[],
  decider: Authorizer = authorizer,
  service: ReturnType<typeof alerts> = alerts(rules),
  queries?: ReturnType<typeof queryService>,
) {
  return createAlertChecks({
    ...(queries && { queries }),
    ui: DEFAULT_UI,
    gitSha: "test",
    pool,
    listener: () => pool.connect(),
    rules,
    alerts: service,
    owners: createMetricOwners({
      pool,
      logger,
      authorizer: decider,
      baseUrl: new URL(BASE),
      catalog: datasets,
    }),
    datasets,
    authorizer: decider,
    audit: fixture.audit,
    records: createRecordStore(pool, decider, {
      actions: [],
      record_types: [],
    }),
    logger,
    now: () => NOW,
  });
}
const signedIn = (id: string, roles: string[]): Principal => ({
  kind: "person",
  id,
  roles,
  attributes: {},
  via: "browser",
  client_id: null,
  connection: { kind: "session", id: "s-1" },
});
async function notify(owner: string, follower?: string) {
  await migrator.query(
    "insert into metric_owner(metric_key,email,assigned_by) values($1,$2,'test')",
    [metricKey, owner],
  );
  if (follower !== undefined)
    await migrator.query(
      "insert into metric_follower(metric_key,user_id) values($1,$2)",
      [metricKey, follower],
    );
}
const stored = async (rule: string, recipient: string) =>
  (
    await pool.query<{
      value: string | null;
      change: string | null;
      group: unknown;
      withheld: boolean;
      unmasked_tags: string[];
    }>(
      'select value::text,change::text,"group",withheld,unmasked_tags from notification where rule=$1 and recipient_user_id=$2',
      [rule, recipient],
    )
  ).rows;

describe("a notification", () => {
  it("never carries a value to a recipient who may not unmask its metric", async () => {
    await tagMetric();
    const owner = await identity(["viewer", "fin_reader"]);
    const follower = await identity(["viewer"]);
    await migrator.query(
      "insert into metric_owner(metric_key,email,assigned_by) values($1,$2,'test')",
      [metricKey, owner.email],
    );
    await migrator.query(
      "insert into metric_follower(metric_key,user_id) values($1,$2)",
      [metricKey, follower.id],
    );
    const datasets = {
      names: () => [dataset],
      attributes: () => Promise.resolve(datasetAttributes(["domain:sales"])),
    };
    const checking = createAlertChecks({
      ui: DEFAULT_UI,
      gitSha: "test",
      pool,
      listener: () => pool.connect(),
      rules: [total],
      alerts: alerts([total]),
      owners: createMetricOwners({
        pool,
        logger,
        authorizer,
        baseUrl: new URL(BASE),
        catalog: datasets,
      }),
      datasets,
      authorizer,
      audit: fixture.audit,
      records: createRecordStore(pool, authorizer, {
        actions: [],
        record_types: [],
      }),
      logger,
      now: () => NOW,
    });
    try {
      await enqueue();
      await checking.drain();
      const notices = await pool.query<{
        recipient_user_id: string;
        value: string | null;
        change: string | null;
        group: unknown;
        withheld: boolean;
      }>(
        'select recipient_user_id,value::text,change::text,"group",withheld from notification where rule=$1',
        [total.name],
      );
      const of = (id: string) =>
        notices.rows.filter((row) => row.recipient_user_id === id);
      // The owner may unmask fin: the real value.
      expect(of(owner.id).length).toBeGreaterThan(0);
      for (const notice of of(owner.id))
        expect(notice).toMatchObject({ withheld: false });
      expect(of(owner.id).some((notice) => notice.value !== null)).toBe(true);
      // The follower may not: told, with nothing of the value.
      expect(of(follower.id)).toEqual([
        {
          recipient_user_id: follower.id,
          value: null,
          change: null,
          group: {},
          withheld: true,
        },
      ]);
      // The follower's own query saw fin masked, and was audited so.
      const masking = await migrator.query<{ after: unknown }>(
        "select after from audit_event where principal_id = $1 and action = 'query' and after is not null",
        [follower.id],
      );
      expect(masking.rows.length).toBeGreaterThan(0);
      for (const { after } of masking.rows)
        expect(after).toMatchObject({ masked: ["fin"] });
    } finally {
      await checking.stop();
    }
  });

  it("gives a team rule's masked member no notice at all, so threshold edits probe nothing", async () => {
    await tagMetric();
    const open = await identity(["viewer", "fin_reader", "team_alert_readers"]);
    await identity(["viewer", "team_alert_readers"]);
    const created = (
      await migrator.query<{ id: string }>(
        `insert into team_alert_rule(role,label,metric,condition,grain,severity,created_by,updated_by)
         values('team_alert_readers','Team sales',$1,'{"below":1000000000}','week','warning',$2,$2) returning id`,
        [metricKey, open.id],
      )
    ).rows[0];
    if (!created) throw new Error("Missing team rule");
    const checking = checks([]);
    try {
      await migrator.query(
        "update alert_check set requested_at=$2 where team_rule_id=$1",
        [created.id, NOW],
      );
      await checking.drain();
      const rows = (
        await pool.query<{ recipient_user_id: string; withheld: boolean }>(
          "select recipient_user_id,withheld from notification where team_rule_id=$1",
          [created.id],
        )
      ).rows;
      expect(rows).toEqual([{ recipient_user_id: open.id, withheld: false }]);
    } finally {
      await checking.stop();
      await migrator.query("delete from team_alert_rule where id=$1", [
        created.id,
      ]);
    }
  });

  it("withholds the value from a recipient whose breakdown the masking refuses", async () => {
    // pii on the breakdown, with a mask its type cannot take: it denies the
    // breakdown to anyone who may not unmask pii, so their query is refused.
    await migrator.query(
      `insert into catalog_node (id, kind, layer, name, attrs, datasets)
       values ($1, 'dimension', 'semantic', 'channel', '{"policy_tags":["pii"],"policy_tags_unfit":["pii"]}'::jsonb, array[$2])`,
      [CHANNEL, dataset],
    );
    const breakdown: CatalogAlertRule = {
      ...RULE,
      name: "masked_breakdown",
      notify: ["owner", "followers"],
    };
    const owner = await identity(["viewer", "pii_reader"]);
    const follower = await identity(["viewer"]);
    await notify(owner.email, follower.id);
    const checking = checks([breakdown]);
    try {
      await enqueue();
      await checking.drain();
      const owned = await stored(breakdown.name, owner.id);
      expect(owned.length).toBeGreaterThan(0);
      expect(owned.some((notice) => notice.value !== null)).toBe(true);
      for (const notice of owned)
        expect(notice).toMatchObject({
          withheld: false,
          unmasked_tags: ["pii"],
        });
      // Refused, the follower is told with nothing of the value or groups.
      expect(await stored(breakdown.name, follower.id)).toEqual([
        {
          value: null,
          change: null,
          group: {},
          withheld: true,
          unmasked_tags: [],
        },
      ]);
    } finally {
      await checking.stop();
    }
  });

  it("is withheld from the inbox once a tag it shows in the clear is masked for its reader", async () => {
    await tagMetric();
    const owner = await identity(["viewer", "fin_reader"]);
    await notify(owner.email);
    const checking = checks([total]);
    try {
      await enqueue();
      await checking.drain();
    } finally {
      await checking.stop();
    }
    // The notification keeps the tag its value shows in the clear.
    const kept = await stored(total.name, owner.id);
    expect(kept.length).toBeGreaterThan(0);
    for (const notice of kept)
      expect(notice).toMatchObject({ withheld: false, unmasked_tags: ["fin"] });
    const inbox = createNotifications(pool, {
      ui: DEFAULT_UI,
      authorizer,
      datasets,
      audit: fixture.audit,
      gitSha: "test",
    });
    const read = async (roles: string[]) =>
      (
        await inbox.list(
          signedIn(owner.id, roles),
          false,
          undefined,
          undefined,
          [metricKey],
        )
      ).notifications.flatMap((notice) =>
        notice.kind === "alert" && notice.rule === total.name ? [notice] : [],
      );
    // While the owner may unmask fin, the inbox shows the value.
    const open = await read(["viewer", "fin_reader"]);
    expect(open.length).toBeGreaterThan(0);
    expect(
      open.some((notice) => !notice.withheld && notice.value !== null),
    ).toBe(true);
    // The owner lost fin_reader: the same notifications, value withheld.
    const revoked = await read(["viewer"]);
    expect(revoked.length).toBe(open.length);
    for (const notice of revoked)
      expect(notice).toMatchObject({
        withheld: true,
        value: null,
        change: null,
        group: {},
      });
  });
});

describe("a filtered or broken-down personal or team rule", () => {
  // The channel, tagged pii with a mask its text takes: a reader who may not
  // unmask pii sees it hashed, and a filter on it is refused.
  const tagChannel = () =>
    migrator.query(
      `insert into catalog_node (id, kind, layer, name, attrs, datasets)
       values ($1, 'dimension', 'semantic', 'channel', '{"policy_tags":["pii"],"type":"text"}'::jsonb, array[$3]),
              ($2, 'dbt_column', 'mart', 'channel', '{"policy_tags":["pii"]}'::jsonb, array[$3])`,
      [CHANNEL, CHANNEL_COLUMN, dataset],
    );
  const channel = `${orders}.channel`;
  // Each test's own team, so no member of another test's team is told.
  const newTeam = () => `team_af_${String(Math.random()).slice(2, 10)}`;
  async function teamRule(
    team: string,
    by: string,
    filters: { field: string; values: string[] }[],
    breakdown: string | null = null,
  ) {
    const created = (
      await migrator.query<{ id: string }>(
        `insert into team_alert_rule(role,label,metric,condition,grain,severity,filters,breakdown,created_by,updated_by)
         values($5,'Team sales',$1,'{"below":1000000000}','week','warning',$3::jsonb,$4,$2,$2) returning id`,
        [metricKey, by, JSON.stringify(filters), breakdown, team],
      )
    ).rows[0];
    if (!created) throw new Error("Missing team rule");
    // Every rule's check reads the fixture's week, whichever drain runs it.
    await migrator.query(
      "update alert_check set requested_at=$2 where team_rule_id=$1",
      [created.id, NOW],
    );
    return created.id;
  }
  // Runs one rule's check: its notifications and the worker's failure count.
  async function runTeam(id: string, service?: ReturnType<typeof alerts>) {
    const checking = service ? checks([], authorizer, service) : checks([]);
    try {
      await checking.drain();
    } finally {
      await checking.stop();
    }
    const rows = (
      await pool.query<{
        recipient_user_id: string;
        withheld: boolean;
        value: string | null;
        group: Record<string, unknown>;
      }>(
        'select recipient_user_id,withheld,value::text,"group" from notification where team_rule_id=$1',
        [id],
      )
    ).rows;
    const failures = (
      await migrator.query<{ failures: number; status: string }>(
        "select failures,status from alert_check where team_rule_id=$1",
        [id],
      )
    ).rows;
    return { rows, failures };
  }
  const refusals = async (who: string) =>
    (
      await migrator.query<{ status: string | null }>(
        "select status from audit_event where principal_id=$1 and action='query' and via='alert_check'",
        [who],
      )
    ).rows.map((row) => row.status);
  const removeTeam = (id: string) =>
    migrator.query("delete from team_alert_rule where id=$1", [id]);

  it("tells only the unmasked member of a rule filtered on a pii field, whatever the filter matches", async () => {
    const team = newTeam();
    await tagChannel();
    const open = await identity(["viewer", "pii_reader", team]);
    const masked = await identity(["viewer", team]);
    const matching = await teamRule(team, open.id, [
      { field: channel, values: ["direct"] },
    ]);
    const nothing = await teamRule(team, open.id, [
      { field: channel, values: ["no_such_channel"] },
    ]);
    try {
      const hit = await runTeam(matching);
      expect(hit.rows).toEqual([
        expect.objectContaining({
          recipient_user_id: open.id,
          withheld: false,
        }),
      ]);
      expect(hit.rows[0]?.value).not.toBeNull();
      const miss = await runTeam(nothing);
      // The masked member's outcome cannot tell the two filters apart: no
      // row at all, and no failure counted, either way.
      for (const run of [hit, miss]) {
        expect(
          run.rows.filter((row) => row.recipient_user_id === masked.id),
        ).toEqual([]);
        expect(run.failures).toEqual([{ failures: 0, status: "passed" }]);
      }
      expect(miss.rows).toEqual([]);
      const statuses = await refusals(masked.id);
      expect(
        statuses.some((status) =>
          ["masked_field_filter", "masked_field_denied"].includes(status ?? ""),
        ),
      ).toBe(true);
      // Not one notification row of any kind reached the masked member.
      expect(
        (
          await pool.query(
            "select id from notification where recipient_user_id=$1",
            [masked.id],
          )
        ).rows,
      ).toEqual([]);
    } finally {
      await removeTeam(matching);
      await removeTeam(nothing);
    }
  });

  it("tells a personal rule's owner nothing once they may no longer unmask its filter field", async () => {
    await tagChannel();
    // The owner made the rule while they could unmask pii; they no longer
    // can, so the check runs under their present roles.
    const owner = await identity(["viewer"]);
    const outcome = async (values: string[]) => {
      const created = (
        await pool.query<{ id: string }>(
          `insert into personal_alert_rule(user_id,label,metric,condition,grain,severity,filters)
            values($1,'Mine',$2,'{"below":1000000000}','week','warning',$3::jsonb) returning id`,
          [owner.id, metricKey, JSON.stringify([{ field: channel, values }])],
        )
      ).rows[0];
      if (!created) throw new Error("Missing personal rule");
      const checking = checks([]);
      try {
        await migrator.query(
          "update alert_check set requested_at=$2 where personal_rule_id=$1",
          [created.id, NOW],
        );
        await checking.drain();
        return {
          rows: (
            await pool.query(
              "select id from notification where personal_rule_id=$1",
              [created.id],
            )
          ).rows,
          failures: (
            await migrator.query(
              "select failures,status from alert_check where personal_rule_id=$1",
              [created.id],
            )
          ).rows,
        };
      } finally {
        await checking.stop();
        await pool.query("delete from personal_alert_rule where id=$1", [
          created.id,
        ]);
      }
    };
    const hit = await outcome(["direct"]);
    const miss = await outcome(["no_such_channel"]);
    expect(hit).toEqual({
      rows: [],
      failures: [{ failures: 0, status: "passed" }],
    });
    expect(miss).toEqual(hit);
    const statuses = await refusals(owner.id);
    expect(
      statuses.some((status) =>
        ["masked_field_filter", "masked_field_denied"].includes(status ?? ""),
      ),
    ).toBe(true);
  });

  it("gives a member who may not read a filter field nothing, whatever the query answered", async () => {
    const team = newTeam();
    await tagChannel();
    const open = await identity(["viewer", "pii_reader", team]);
    const masked = await identity(["viewer", team]);
    // Every member's query answers as an unmasked reader's would, so only the
    // alert service's own check of the filter field is left to hold it back.
    const queries = queryService();
    const answered = createAlertService({
      pool,
      gitSha: "test",
      rules: [],
      datasets: fixture.datasets,
      now: () => NOW,
      audit: fixture.audit,
      authorizer,
      catalog: fixture.catalog,
      queries: {
        ...queries,
        queryPageDataset: (principal, input, options) =>
          unstoredQuery(queries)(
            {
              ...principal,
              roles: [...new Set([...principal.roles, "pii_reader"])],
            },
            input,
            options,
          ),
      },
    });
    const rule = await teamRule(team, open.id, [
      { field: channel, values: ["direct"] },
    ]);
    try {
      const run = await runTeam(rule, answered);
      expect(run.rows).toEqual([
        expect.objectContaining({
          recipient_user_id: open.id,
          withheld: false,
        }),
      ]);
      expect(run.rows[0]?.value).not.toBeNull();
      expect(run.rows.map((row) => row.recipient_user_id)).not.toContain(
        masked.id,
      );
      expect(run.failures).toEqual([{ failures: 0, status: "passed" }]);
    } finally {
      await removeTeam(rule);
    }
  });

  it("gives a member whose metric is masked the same outcome with or without a filter", async () => {
    const team = newTeam();
    // Holding back refusals on a filtered rule changes nothing for a metric
    // masked as a value: null, no notice, filtered or not.
    await tagMetric();
    const open = await identity(["viewer", "fin_reader", team]);
    const masked = await identity(["viewer", team]);
    const plain = await teamRule(team, open.id, []);
    const filtered = await teamRule(team, open.id, [
      { field: channel, values: ["direct"] },
    ]);
    try {
      for (const id of [plain, filtered]) {
        const run = await runTeam(id);
        expect(run.rows.map((row) => row.recipient_user_id)).toEqual([open.id]);
        expect(run.failures).toEqual([{ failures: 0, status: "passed" }]);
      }
      expect(
        (
          await pool.query(
            "select id from notification where recipient_user_id=$1",
            [masked.id],
          )
        ).rows,
      ).toEqual([]);
    } finally {
      await removeTeam(plain);
      await removeTeam(filtered);
    }
  });

  it("compiles `in [...]` inside explore filters on anfra and notifies once per breakdown value", async () => {
    const team = newTeam();
    const open = await identity(["viewer", team]);
    const filtered = await teamRule(team, open.id, [
      { field: channel, values: ["direct", "no_tracked_visit"] },
    ]);
    const broken = await teamRule(
      team,
      open.id,
      [{ field: channel, values: ["direct", "no_tracked_visit"] }],
      channel,
    );
    try {
      const one = await runTeam(filtered);
      expect(one.failures).toEqual([{ failures: 0, status: "passed" }]);
      expect(one.rows).toEqual([
        expect.objectContaining({ recipient_user_id: open.id, group: {} }),
      ]);
      const each = await runTeam(broken);
      expect(each.failures).toEqual([{ failures: 0, status: "passed" }]);
      expect(each.rows.map((row) => row.group[channel]).sort()).toEqual([
        "direct",
        "no_tracked_visit",
      ]);
      for (const row of each.rows)
        expect(row).toMatchObject({ recipient_user_id: open.id });
      // The two values' sum is the filtered rule's one value.
      const sum = each.rows.reduce(
        (total, row) => total + Number(row.value),
        0,
      );
      expect(sum).toBeCloseTo(Number(one.rows[0]?.value), 2);
    } finally {
      await removeTeam(filtered);
      await removeTeam(broken);
    }
  });
});

describe("a breakdown with more groups than one page", () => {
  // The real query, its answer for the breakdown replaced by `groups` values
  // as the query service pages them: 1000 a page, has_more past that.
  function paged(rules: readonly CatalogAlertRule[], groups: number) {
    const queries = queryService();
    const read = unstoredQuery(queries);
    const wide: typeof read = async (principal, input, options) => {
      const answer = await read(principal, input, options);
      if (!input.aql.includes("group_0")) return answer;
      const fields = answer.result.fields;
      const row = (index: number) =>
        fields.map((name) =>
          name === "group_0"
            ? `g_${String(index)}`
            : name === "value"
              ? "1"
              : name === "source_check"
                ? "1"
                : null,
        );
      return {
        ...answer,
        result: {
          ...answer.result,
          records: Array.from({ length: Math.min(groups, 1000) }, (_, i) =>
            row(i),
          ),
        },
        has_more: groups > 1000,
        next_cursor: null,
      };
    };
    return createAlertService({
      pool,
      gitSha: "test",
      rules,
      datasets: fixture.datasets,
      now: () => NOW,
      audit: fixture.audit,
      authorizer,
      queries: { ...queries, queryPageDataset: wide },
      catalog: fixture.catalog,
    });
  }
  const wide: CatalogAlertRule = {
    ...RULE,
    name: "wide_breakdown",
    when: { below: 1000000000 },
    notify: ["owner"],
  };
  const plain: CatalogAlertRule = {
    ...total,
    name: "plain_total",
    when: { below: 1000000000 },
    notify: ["owner"],
  };

  it("evaluates exactly 1000 groups and refuses 1001", async () => {
    const who = caller(["viewer"]);
    const [full] = await paged([wide], 1000).evaluate(who, [wide.name]);
    expect(full?.groups).toHaveLength(1000);
    await expect(
      paged([wide], 1001).evaluate(who, [wide.name]),
    ).rejects.toMatchObject({ status: 400, code: "invalid_query" });
  });

  it("delivers nothing for 1001 groups, counts one failure and still delivers the run's other rule", async () => {
    const owner = await identity(["viewer"]);
    await notify(owner.email);
    const rules = [wide, plain];
    const checking = checks(rules, authorizer, paged(rules, 1001));
    try {
      const id = await enqueue();
      await checking.drain();
      expect(await stored(wide.name, owner.id)).toEqual([]);
      expect((await stored(plain.name, owner.id)).length).toBe(1);
      expect(
        (
          await migrator.query(
            "select failures,status from alert_check where id=$1",
            [id],
          )
        ).rows,
      ).toEqual([{ failures: 1, status: "failed" }]);
    } finally {
      await checking.stop();
    }
  });
});

describe("the admin alert test", () => {
  it("withholds a recipient's value from an admin who holds test_alerts but may not unmask it", async () => {
    // A project policy lets alert_tester test alerts without unmasking fin.
    const project = startCerbosPolicy({
      "admin.yaml":
        "    - actions: [test_alerts]\n      effect: EFFECT_ALLOW\n      roles: [alert_tester]\n",
    });
    try {
      await tagMetric();
      const owner = await identity(["viewer", "fin_reader"]);
      const actor = await identity(["viewer"]);
      await notify(owner.email);
      const checking = checks([total], createAuthorizer(project.url));
      const preview = async (roles: string[]) =>
        (
          await checking.test(
            signedIn(actor.id, roles),
            randomUUID(),
            total.name,
            owner.email,
          )
        ).notifications;
      // An actor who may unmask fin sees the owner's value.
      const open = await preview(["viewer", "alert_tester", "fin_reader"]);
      expect(open.length).toBeGreaterThan(0);
      expect(
        open.some((notice) => !notice.withheld && notice.value !== null),
      ).toBe(true);
      // One who may not is told the notice exists, with nothing of the value.
      const masked = await preview(["viewer", "alert_tester"]);
      expect(masked.length).toBe(open.length);
      for (const notice of masked) {
        expect(notice).toMatchObject({
          withheld: true,
          value: null,
          change: null,
          group: {},
        });
        expect(notice).not.toHaveProperty("unmasked_tags");
      }
    } finally {
      project.close();
    }
  });
});

describe("an assistant under a ceiling that withholds a tag", () => {
  const person = (id: string, roles: string[]): Principal => ({
    ...signedIn(id, roles),
    connection: { kind: "session", id: "s-1" },
  });
  /** The same person through mb. */
  const theirs = (id: string, roles: string[]): Principal => ({
    ...signedIn(id, roles),
    via: "api",
    client_id: "mb-cli",
    connection: {
      kind: "oauth",
      id: "mb-cli",
      sessionId: "s-1",
      ...grantTimes(3_600_000),
    },
  });
  const testers =
    "    - actions: [test_alerts]\n      effect: EFFECT_ALLOW\n      roles: [alert_tester]\n";

  it.each([
    { ceiling: "shipped", rules: {}, taken: false },
    {
      ceiling: "narrowed",
      rules: { "assistant.yaml": tagWithheld("fin") },
      taken: true,
    },
  ])(
    "leaves out of the inbox, GET /alerts and the alert test what the $ceiling ceiling takes, and nothing more",
    async ({ rules, taken }) => {
      const project = startCerbosPolicy({ ...rules, "admin.yaml": testers });
      try {
        const decider = createAuthorizer(project.url);
        const queries = queryService(engine, undefined, decider);
        const service = alerts([total], engine, queries, decider);
        await tagMetric();
        const owner = await identity(["viewer", "fin_reader"]);
        const follower = await identity(["viewer"]);
        await notify(owner.email, follower.id);
        const checking = checks([total], decider, service, queries);
        await enqueue();
        await checking.drain();
        const inbox = createNotifications(pool, {
          ui: DEFAULT_UI,
          gitSha: "test",
          authorizer: decider,
          datasets,
          audit: fixture.audit,
          assistant: { pool, queries },
        });
        const read = async (who: Principal) => ({
          listed: (await inbox.list(who, false)).notifications.length,
          counted: (await inbox.count(who)).unread_count,
        });
        const unread = async (id: string) =>
          (
            await pool.query<{ count: number }>(
              "select count(*)::int as count from notification where recipient_user_id=$1 and read_at is null",
              [id],
            )
          ).rows[0]?.count;
        const roles = ["viewer", "fin_reader"];
        const mine = await read(person(owner.id, roles));
        expect(mine.listed).toBeGreaterThan(0);
        expect(mine.counted).toBeGreaterThan(0);
        expect(await read(theirs(owner.id, roles))).toEqual(
          taken ? { listed: 0, counted: 0 } : mine,
        );
        // What the person may not see either, their assistant reads as they do.
        const without = await read(person(follower.id, ["viewer"]));
        expect(without.listed).toBeGreaterThan(0);
        expect(await read(theirs(follower.id, ["viewer"]))).toEqual(without);

        const told = async (who: Principal) =>
          (await service.evaluate(who, [total.name])).length;
        expect(await told(person(owner.id, roles))).toBe(1);
        expect(await told(theirs(owner.id, roles))).toBe(taken ? 0 : 1);

        const tested = checking.test(
          theirs(owner.id, [...roles, "alert_tester"]),
          randomUUID(),
          total.name,
        );
        if (taken)
          await expect(tested).rejects.toMatchObject({ code: "not_found" });
        else await expect(tested).resolves.toBeDefined();

        const before = await unread(owner.id);
        const [first] = (await inbox.list(person(owner.id, roles), false))
          .notifications;
        if (taken)
          await expect(
            inbox.read(theirs(owner.id, roles), first?.id ?? "", randomUUID()),
          ).rejects.toMatchObject({ code: "not_found" });
        // One the inbox never shows cannot be marked, and must not fail the rest.
        await migrator.query(
          "insert into notification select (jsonb_populate_record(n,jsonb_build_object('id',gen_random_uuid(),'rule','by_email_only','metric','other.metric','unmasked_tags','[]'::jsonb,'inbox_visible',false))).* from notification n where n.id=$1",
          [first?.id],
        );
        await expect(
          inbox.readAll(theirs(owner.id, roles), randomUUID()),
        ).resolves.toEqual({ read: true });
        expect(await unread(owner.id)).toBe(taken ? (before ?? 0) + 1 : 1);
      } finally {
        project.close();
      }
    },
    180_000,
  );
});
