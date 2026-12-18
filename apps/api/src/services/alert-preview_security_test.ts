import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  fixtureSemanticDigest,
  warmAnfraFixture,
} from "../../test/anfra-fixture.js";
import { alertFixture, NOW, RULE } from "../../test/alerts-fixture.js";
import { eachRun } from "../../test/engine-runs.js";
import {
  authorizer,
  BASE,
  migrator,
  pool,
} from "../../test/service-account.js";
import type { Authorizer } from "../access/authorize.js";
import type { CatalogAlertRule } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { SemanticEngine } from "../semantic/engine.js";
import {
  createAlertPreview,
  previewMessage,
  previewOf,
  type AlertPreviewInput,
} from "./alert-preview.js";
import { alertGroups, rankGroups } from "./alerts-arithmetic.js";
import type { EvaluatedAlertRule } from "./alert-rule.js";
import { createAlertService, type AlertService } from "./alerts.js";
import { maskingKey, tagPolicy } from "./masking.js";
import { createQueryService } from "./query.js";
import { createQueryResultStore } from "./query-results-store.js";
import { createRateLimiter } from "./rate-limit.js";
import { ServiceError } from "./service-error.js";
import { DEFAULT_UI } from "./ui.js";

// Spec 2026-12-16 (alerts for business users), step 3, on real Postgres,
// Cerbos and anfra. A preview is a data request: the caller's own query for
// each period, decided by Cerbos and audited. A caller who may not see the
// metric, or a filter or breakdown field, is refused as a rule that does not
// exist, before anything is read; one masked on the metric learns no value,
// count or firing; a filtered preview runs under the caller's row rules; a
// withheld team rule stays withheld; and every request leaves one
// `alert_preview` row in audit_event, allowed or denied.
const dataset = RULE.metric.dataset;
const metricKey = `${dataset}.${RULE.metric.metric}`;
const METRIC = `metric:${metricKey}`;
const CHANNEL_FIELD = "fct_orders_base__orders.channel";
const CHANNEL = `dimension:${CHANNEL_FIELD}`;
const ORDERS = `${dataset}.number_of_orders`;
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
const total: CatalogAlertRule = {
  ...RULE,
  name: "preview_total",
  by: undefined,
  when: { above: 0 },
};

let fixture: Awaited<ReturnType<typeof alertFixture>>;
let engine: SemanticEngine;
beforeAll(async () => {
  fixture = await alertFixture();
  engine = (await warmAnfraFixture()).engine;
}, 180_000);
afterAll(async () => {
  await fixture.close();
});
afterEach(async () => {
  await migrator.query(
    "update catalog_node set attrs = (attrs - 'policy_tags' - 'policy_tags_own') #- '{values,breakdowns,channel}' where id = $1",
    [METRIC],
  );
  await migrator.query("delete from catalog_node where id = any($1::text[])", [
    [CHANNEL, `metric:${ORDERS}`, "policy_tag:alert_preview_channel"],
  ]);
  await migrator.query(
    `update catalog_node set attrs=attrs||'{"row_scoped":false}'::jsonb where id=$1`,
    [`dataset:${dataset}`],
  );
});

const caller = (
  roles: string[],
  attributes: Record<string, string[]> = {},
): Principal => ({
  kind: "person",
  id: `alert-preview-${randomUUID()}`,
  client_id: "mb-cli",
  via: "cli",
  roles,
  attributes,
});

/** The masking query service the alerts-masking test uses, counting reads. */
function maskingAlerts(rules: readonly CatalogAlertRule[]) {
  const reads: string[] = [];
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
    authorizer,
    audit: fixture.audit,
    engine: eachRun(engine, (run, ...args) => {
      reads.push(args[1].aql);
      return run(...args);
    }),
    limiter: createRateLimiter(pool, { limit: 1000, windowSeconds: 86400 }),
    publicBaseUrl: new URL(BASE),
    maskingKey: maskingKey("3c".repeat(32)),
    tagPolicies: () => Promise.resolve(policies),
  });
  return {
    reads,
    service: createAlertService({
      pool,
      gitSha: "test",
      rules,
      datasets: fixture.datasets,
      now: () => NOW,
      audit: fixture.audit,
      authorizer,
      queries,
      catalog: fixture.catalog,
    }),
  };
}

function preview(
  alerts: AlertService,
  options: {
    authorizer?: Authorizer;
    personalAlerts?: unknown[];
    teamAlerts?: unknown[];
  } = {},
) {
  return createAlertPreview({
    ui: DEFAULT_UI,
    baseUrl: new URL(BASE),
    alerts,
    personal: {
      list: () =>
        Promise.resolve({ alerts: (options.personalAlerts ?? []) as never[] }),
    },
    teams: {
      list: () =>
        Promise.resolve({
          teams: [],
          team_alerts: (options.teamAlerts ?? []) as never[],
        }),
    },
    catalog: fixture.catalog,
    fields: { pool, authorizer: options.authorizer ?? authorizer },
    audit: fixture.audit,
  });
}

/** The one `alert_preview` audit row of a request. */
async function audited(requestId: string) {
  const { rows } = await pool.query<{ decision: string; resource_id: string }>(
    "select decision,resource_id from audit_event where request_id=$1 and resource_kind='alert_preview'",
    [requestId],
  );
  return rows;
}

const refusal = (work: Promise<unknown>) =>
  work.then(
    () => undefined,
    (error: unknown) => error,
  );

describe("who may not see the metric or a field learns nothing", () => {
  it("refuses a hidden project rule, a hidden draft and a missing rule alike, reads nothing and audits each", async () => {
    // A person with no role may describe and query nothing.
    const { service, reads } = maskingAlerts([total]);
    const shut = preview(service);
    const outsider = caller([]);
    const asks: AlertPreviewInput[] = [
      { rule: total.name, periods: 6 },
      {
        draft: {
          metric: metricKey,
          when: { above: 0 },
          grain: "week",
          severity: "warning",
        },
        periods: 6,
      },
      { rule: "no_such_rule", periods: 6 },
      // A Wednesday starts no week. Naming the grain would tell a hidden
      // rule from a missing one.
      { rule: total.name, periods: 6, period: "2026-09-30" },
      { rule: "no_such_rule", periods: 6, period: "2026-09-30" },
    ];
    const refusals = [];
    for (const input of asks) {
      const requestId = randomUUID();
      const error = await refusal(shut.preview(outsider, requestId, input));
      expect(error).toBeInstanceOf(ServiceError);
      refusals.push({
        status: (error as ServiceError).status,
        code: (error as ServiceError).code,
      });
      expect(await audited(requestId)).toMatchObject([{ decision: "deny" }]);
    }
    // One answer for all: the refusal tells no rule or metric apart.
    expect(refusals).toEqual(
      asks.map(() => ({ status: 404, code: "not_found" })),
    );
    expect(reads).toEqual([]);
  });

  it("decides a period after the source, for project, draft, personal and team previews", async () => {
    const { service, reads } = maskingAlerts([total]);
    const personalId = randomUUID();
    const teamId = randomUUID();
    const saved = {
      label: "Sales",
      metric: metricKey,
      when: { above: 0 },
      grain: "week",
      severity: "warning",
      filters: [],
      by: null,
    };
    const shown = preview(service, {
      personalAlerts: [
        {
          ...saved,
          id: personalId,
          name: `personal_${personalId.replaceAll("-", "")}`,
        },
      ],
      teamAlerts: [
        {
          ...saved,
          id: teamId,
          name: `team_${teamId.replaceAll("-", "")}`,
          withheld: false,
        },
      ],
    });
    const asks: AlertPreviewInput[] = [
      { rule: total.name, periods: 2 },
      {
        draft: {
          metric: metricKey,
          when: { above: 0 },
          grain: "week",
          severity: "warning",
        },
        periods: 2,
      },
      { personal: personalId, periods: 2 },
      { team: teamId, periods: 2 },
    ];
    for (const input of asks) {
      const kind = Object.keys(input)[0] ?? "";
      for (const period of ["2026-09-30", "2026-09-28"]) {
        const hidden = await refusal(
          shown.preview(caller([]), randomUUID(), { ...input, period }),
        );
        expect(hidden, `${kind} ${period}`).toMatchObject({
          status: 404,
          code: "not_found",
        });
      }
    }
    expect(reads).toEqual([]);
    const viewer = caller(["viewer"]);
    for (const input of asks) {
      const kind = Object.keys(input)[0] ?? "";
      for (const [period, use] of [
        ["2026-09-30", "2026-09-28"],
        ["2026-12-07", "2026-10-12"],
        ["0000-01-01", "2026-10-12"],
      ] as const) {
        const before = reads.length;
        const refused = await refusal(
          shown.preview(viewer, randomUUID(), { ...input, period }),
        );
        expect(refused, `${kind} ${period}`).toMatchObject({
          status: 400,
          code: "alerts.invalid_period",
          suggestion: `Use ${use}.`,
        });
        expect(reads).toHaveLength(before);
      }
      const answer = await shown.preview(viewer, randomUUID(), {
        ...input,
        period: "2026-09-28",
      });
      expect(answer.latest.start, kind).toBe("2026-09-28");
      expect(
        answer.periods.map((each) => each.start),
        kind,
      ).toEqual(["2026-09-21", "2026-09-28"]);
    }
  });

  it("checks every source before giving a draft's date or field hints", async () => {
    const { service, reads } = maskingAlerts([total]);
    await migrator.query(
      "update catalog_node set datasets=array_append(datasets,'ecommerce_profit') where id=$1",
      [METRIC],
    );
    try {
      const error = await refusal(
        preview(service).preview(caller(["viewer"]), randomUUID(), {
          draft: {
            metric: metricKey,
            when: { above: 0 },
            grain: "day",
            severity: "info",
            by: "unknown.field",
          },
          periods: 1,
        }),
      );
      expect(error).toMatchObject({ status: 404, code: "not_found" });
      expect(reads).toEqual([]);
    } finally {
      await migrator.query(
        "update catalog_node set datasets=array_remove(datasets,'ecommerce_profit') where id=$1",
        [METRIC],
      );
    }
  });

  it("refuses a draft whose breakdown field is masked for the caller, before any read", async () => {
    await migrator.query(
      `insert into catalog_node (id, kind, layer, name, attrs, datasets)
       values ($1, 'dimension', 'semantic', 'channel', '{"type":"text","policy_tags":["alert_preview_channel"]}'::jsonb, array[$2]),
         ('policy_tag:alert_preview_channel','policy_tag','semantic','alert_preview_channel','{"name":"alert_preview_channel","description":"A sales channel","applies_when":"At source","examples":[],"mask":"sha256","aggregates":"count_only"}'::jsonb,'{}')`,
      [CHANNEL, dataset],
    );
    await migrator.query(
      "update catalog_node set attrs=jsonb_set(attrs,'{values,breakdowns,channel}',to_jsonb($2::text)) where id=$1",
      [METRIC, CHANNEL_FIELD],
    );
    const { service, reads } = maskingAlerts([total]);
    const requestId = randomUUID();
    const error = await refusal(
      preview(service).preview(caller(["viewer"]), requestId, {
        draft: {
          metric: metricKey,
          when: { above: 0 },
          grain: "week",
          severity: "warning",
          by: CHANNEL_FIELD,
        },
        periods: 6,
      }),
    );
    expect(error).toMatchObject({ status: 404, code: "not_found" });
    expect(reads).toEqual([]);
    expect(await audited(requestId)).toMatchObject([{ decision: "deny" }]);
  });

  it("keeps a withheld team rule withheld", async () => {
    const { service, reads } = maskingAlerts([total]);
    const id = randomUUID();
    const requestId = randomUUID();
    const error = await refusal(
      preview(service, {
        teamAlerts: [
          {
            id,
            name: `team_${id.replaceAll("-", "")}`,
            withheld: true,
            label: null,
            metric: null,
            when: null,
            filters: null,
            by: null,
            grain: "week",
            severity: "warning",
          },
        ],
      }).preview(caller(["viewer"]), requestId, { team: id, periods: 6 }),
    );
    expect(error).toMatchObject({ status: 404, code: "not_found" });
    expect(reads).toEqual([]);
    expect(await audited(requestId)).toMatchObject([
      { decision: "deny", resource_id: id },
    ]);
  });

  it("tells a caller masked on the metric no value, count, firing or message", async () => {
    await migrator.query(
      `update catalog_node set attrs = attrs || '{"policy_tags":["fin"],"policy_tags_own":["fin"]}'::jsonb where id = $1`,
      [METRIC],
    );
    const { service } = maskingAlerts([total]);
    const service_ = preview(service);
    const requestId = randomUUID();
    const masked = await service_.preview(caller(["viewer"]), requestId, {
      rule: total.name,
      periods: 3,
    });
    expect(masked.masked).toBe(true);
    expect(masked.periods).toHaveLength(3);
    for (const period of masked.periods)
      expect(period).toMatchObject({
        value: null,
        compared: null,
        values: null,
        over: null,
        fired: null,
      });
    expect(masked.latest).toMatchObject({
      groups: [],
      groups_total: null,
      notification_items: null,
    });
    expect(masked.fired_periods).toBeNull();
    expect(masked.message).toBeNull();
    expect(JSON.stringify(masked)).not.toMatch(/"value":"[^"]/u);
    expect(await audited(requestId)).toMatchObject([
      { decision: "allow", resource_id: total.name },
    ]);
    // Who may unmask the tag sees the values, and when the rule fired.
    const clear = await service_.preview(
      caller(["viewer", "fin_reader"]),
      randomUUID(),
      { rule: total.name, periods: 3 },
    );
    expect(clear.masked).toBe(false);
    expect(clear.periods.some((period) => period.value !== null)).toBe(true);
    expect(clear.fired_periods).toBeGreaterThan(0);
    expect(clear.message).toContain(`${metricKey} | ${clear.latest.start}`);
  });
});

describe("a filtered preview runs under the caller's row rules", () => {
  it("answers the same filter by the rows each caller's row rule leaves them", async () => {
    // As alert-checks_security_test: a row rule on channel, and an order
    // count dated by the order's own date.
    await migrator.query(
      `insert into catalog_node (id,kind,layer,name,attrs,dataset,datasets)
      select 'metric:'||$1,kind,layer,'number_of_orders',jsonb_set(attrs,'{values,date}','"fct_orders_base__orders.order_created_date"'),dataset,datasets from catalog_node where id=$2`,
      [ORDERS, METRIC],
    );
    await migrator.query(
      `update catalog_node set attrs=attrs||'{"row_scoped":true}'::jsonb where id=$1`,
      [`dataset:${dataset}`],
    );
    const scoped = fixture.withAuthorizer(authorizer, [], undefined, {
      ...fixture.datasets,
      semanticSourceDigest: fixtureSemanticDigest(),
      rowRules: (name: string) =>
        name === dataset
          ? [
              {
                field: CHANNEL_FIELD,
                attribute: "channel",
                table: "marts.fct_orders_base__orders",
                column: "channel",
              },
            ]
          : [],
    });
    const rule: EvaluatedAlertRule = {
      name: "preview_filtered",
      metric: { dataset, metric: "number_of_orders" },
      when: { above: 0 },
      grain: "week",
      severity: "warning",
      notify: [],
      filters: [{ field: CHANNEL_FIELD, values: ["direct"] }],
    };
    const periods = (principal: Principal) =>
      scoped.service.evaluatePeriods(principal, rule, 3, undefined, NOW);
    const direct = await periods(caller(["admin"], { channel: ["direct"] }));
    expect(direct).toHaveLength(3);
    expect(
      direct.some((answer) => answer.groups.some((group) => group.triggered)),
    ).toBe(true);
    const rendered = previewOf(
      {
        kind: "draft",
        name: null,
        label: "Private trend",
        metric: ORDERS,
        when: rule.when,
        filters: [...(rule.filters ?? [])],
        by: null,
        grain: rule.grain,
        severity: rule.severity,
      },
      direct.filter((answer) => answer.groups.some((group) => group.triggered)),
    );
    expect(rendered.message).toBe("open Metrics Book to see it");
    expect(rendered.latest.notification_items).toBe(1);
    expect(rendered.periods.some((period) => period.value !== null)).toBe(true);
    // The same filter, for a caller whose row rule leaves another channel:
    // no period has a value, so none fires.
    const other = await periods(caller(["admin"], { channel: ["web"] }));
    expect(
      other.flatMap((answer) =>
        answer.groups.filter(
          (group) => group.triggered || (group.value ?? "0") !== "0",
        ),
      ),
    ).toEqual([]);
    // Each query carried the filter and ran under the row rule.
    expect(scoped.reads.some((aql) => aql.includes(CHANNEL_FIELD))).toBe(true);
  });
});

it("ranks both ends of an expected range using exact decimal distances", () => {
  const values = [
    "9007199254740992.02",
    "9007199254740991.98",
    "9007199254740992.03",
  ];
  const ranked = rankGroups(
    { outside: "expected" },
    values.map((value) => ({
      by: {},
      value,
      compared: null,
      change: null,
      triggered: true,
    })),
    { min: "9007199254740992.01", max: "9007199254740992.01" },
  );
  expect(ranked.map(({ value }) => value)).toEqual([
    values[1],
    values[2],
    values[0],
  ]);
});

it("counts current breakdown members with their comparisons, including a current null", () => {
  const when = { change: "+5%", against: "prior_period" } as const;
  const groups = alertGroups(
    when,
    [
      { by: { channel: "store" }, value: null },
      { by: { channel: "web" }, value: "11" },
    ],
    [
      { by: { channel: "retired" }, value: "15" },
      { by: { channel: "web" }, value: "10" },
    ],
    undefined,
    false,
    false,
  );
  expect(groups).toHaveLength(2);
  expect(
    groups.map(({ by, value, compared }) => [by.channel, value, compared]),
  ).toEqual([
    ["store", null, null],
    ["web", "11", "10"],
  ]);
});

it("shows one ranked item, counts all firings and withholds oversized examples", () => {
  const rule = {
    kind: "project" as const,
    name: "example",
    label: null,
    metric: metricKey,
    when: total.when,
    filters: [],
    by: CHANNEL_FIELD,
    grain: total.grain,
    severity: total.severity,
  };
  const first = {
    by: { channel: null },
    value: "3",
    compared: null,
    change: null,
    triggered: true,
  };
  const second = { ...first, by: { channel: "second" }, value: "2" };
  const answer = {
    rule: "example",
    metric: total.metric,
    when: total.when,
    severity: total.severity,
    format: null,
    period: { start: "2026-12-01", end: "2026-12-02" },
    groups: [second, first],
    rowScoped: false,
  };
  const clear = previewOf(rule, [answer]);
  expect(clear.latest.notification_items).toBe(2);
  expect(clear.message).toContain('Group: {"channel": null}');
  expect(clear.message).not.toContain("second");
  const scoped = previewOf(rule, [{ ...answer, rowScoped: true }]);
  expect(scoped.latest.notification_items).toBe(1);
  expect(scoped.message).toBe("open Metrics Book to see it");
  const quiet = previewOf(rule, [
    {
      ...answer,
      rowScoped: true,
      groups: [{ ...first, value: null, triggered: false }],
    },
  ]);
  expect(quiet.latest.notification_items).toBe(0);
  expect(quiet.message).toBeNull();
  expect(
    previewMessage(
      rule,
      answer.period,
      [{ ...first, by: { channel: "店".repeat(700) } }, second],
      false,
    ),
  ).toBe("open Metrics Book to see it");
});
