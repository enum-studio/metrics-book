import { eachRun } from "../../test/engine-runs.js";
import { DEFAULT_UI } from "./ui.js";
import { bakedProject, brandJson } from "../../test/brand.js";
import { DEFAULT_BRAND, loadBrand, type Brand } from "../brand/load.js";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  BOTTLE_ROLES,
  valuesOption,
  DEFAULT_NUMBER_BRAND,
} from "@metrics-book/charts";
import * as echarts from "echarts";
import { afterAll, beforeAll, beforeEach, afterEach, expect, it } from "vitest";
import {
  warmAnfraFixture,
  type AnfraFixture,
} from "../../test/anfra-fixture.js";
import {
  person,
  seedCatalog,
  type Fixture,
} from "../../test/catalog-fixture.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import {
  BASE,
  build,
  from,
  signIn,
  withApiKeys,
} from "../../test/service-account.js";
import { createAuthorizer, type Authorizer } from "../access/authorize.js";
import { loadDatasetCatalog } from "../access/catalog.js";
import { createApp } from "../app.js";
import { createAuditLog } from "../audit/audit-log.js";
import { apiKeyRuntime } from "../auth/api-keys.js";
import {
  createSemanticEngine,
  type SemanticEngine,
} from "../semantic/engine.js";
import { valuesAnswer } from "./metric-values-shapes.js";
import { createCatalogService } from "./catalog.js";
import { deadlinedPool } from "./deadlined-pool.js";
import {
  createMetricValuesService,
  renderValues,
  rolesFromPalette,
} from "./metric-values.js";
import { maskingKey, tagPolicy } from "./masking.js";
import { createQueryResultStore } from "./query-results-store.js";
import { createQueryService, ServiceError } from "./query.js";
import { createRateLimiter } from "./rate-limit.js";
import { createSearchService } from "./search.js";
import { createOpsRuntime } from "./ops-runtime.js";
import { UNCONFIGURED_MONITORING } from "../ops/monitoring-client.js";
import { writeProjectCatalog } from "../../test/project-catalog.js";

const SALES = "ecommerce_sales";
const PROFIT = "ecommerce_profit";
const SUM = `${SALES}.total_net_sales_excl_vat`;
const RATIO = `${SALES}.average_order_value_excl_vat`;
const RESTRICTED = `${PROFIT}.total_cost_of_goods_sold_excl_vat`;
const CHANNEL = "fct_orders_base__orders.channel";
const NOW = new Date("2026-10-20T12:00:00Z");
const MARKUP = `"><script>alert(1)</script><image href="file:///etc/passwd"/><a onload="alert(2)`;

const state = resolve("../../.metrics_book/state");
mkdirSync(state, { recursive: true });
const root = mkdtempSync(join(state, "values-"));
const api = deadlinedPool(roleUrl("api_rw"));
const auditPool = deadlinedPool(roleUrl("audit_writer"));
const migrator = deadlinedPool(roleUrl("migrator"));
const cerbos = createAuthorizer(cerbosUrl());
const audit = createAuditLog(auditPool, api);
const limiter = createRateLimiter(api, { limit: 1000, windowSeconds: 86400 });
let anfra: AnfraFixture;
let fixture: Fixture;
let headers: Record<string, Record<string, string>>;
let account: Awaited<ReturnType<typeof withApiKeys>>;
let datasets: ReturnType<typeof loadDatasetCatalog>;

const block = (breakdowns: Record<string, string>, breakdown = "none") => ({
  date: "dim_ecommerce_high_level__dates.calendar_date",
  // As the template: the dates dimension runs past the orders to the plan end.
  freshness_date: "fct_orders_base__orders.order_created_date",
  periods: ["28d", "12m"],
  period: "28d",
  compare: "last_year",
  grain: "auto",
  breakdowns,
  breakdown,
});

/**
 * One statement behind a savepoint. These ids are fixed, and a hook past its
 * timeout keeps running after remove() ended the transaction: a row written
 * outside it would stay in the test database and fail every later seed.
 */
async function seed(db: Fixture["db"]) {
  const node = (
    id: string,
    kind: string,
    attrs: object,
    dataset: string | null,
    datasets: string[],
  ) => ({
    id,
    kind,
    name: id.replace(/^.*\./, ""),
    attrs,
    dataset,
    datasets,
  });
  const offered = {
    channel: CHANNEL,
    customer: "fct_orders_base__orders.customer_key",
    in_hidden_model: "hidden_model.code",
    other_dataset: "profit_only.margin",
    missing: "fct_orders_base__orders.not_a_field",
  };
  const nodes = [
    node(
      `metric:${SUM}`,
      "metric",
      {
        tags: ["rollup:sum", "direction:higher_is_better"],
        values: block(offered, "customer"),
      },
      SALES,
      [SALES],
    ),
    node(
      `metric:${RATIO}`,
      "metric",
      {
        tags: ["rollup:ratio", "direction:higher_is_better"],
        values: block({ channel: CHANNEL }),
      },
      SALES,
      [SALES],
    ),
    node(
      `metric:${RESTRICTED}`,
      "metric",
      { tags: ["rollup:sum"], values: block({}) },
      PROFIT,
      [PROFIT],
    ),
    node(`dimension:${CHANNEL}`, "dimension", {}, null, [SALES]),
    node(
      "dimension:fct_orders_base__orders.customer_key",
      "dimension",
      { hidden: true },
      null,
      [SALES],
    ),
    node("model:hidden_model", "model", { hidden: true }, null, [SALES]),
    node("dimension:hidden_model.code", "dimension", {}, null, [SALES]),
    node("dimension:profit_only.margin", "dimension", {}, null, [PROFIT]),
  ];
  await db.query("savepoint values_seed");
  await db.query(
    `with seeded as (
       insert into catalog_node (id, kind, layer, name, attrs, dataset, datasets)
       select id, kind, 'semantic', name, attrs, dataset, datasets
         from jsonb_to_recordset($1::jsonb) as seeded(
           id text, kind text, name text, attrs jsonb, dataset text, datasets text[])
     )
     insert into catalog_edge (child_id, parent_id, level, edge_type)
     values ('dimension:hidden_model.code', 'model:hidden_model', 'column', 'contains')`,
    [JSON.stringify(nodes)],
  );
}

type Masking = Pick<
  Parameters<typeof createQueryService>[0],
  "maskingKey" | "tagPolicies"
>;

function governed({
  authorizer = cerbos,
  asked = [],
  weekStarts,
  masking = {},
}: {
  authorizer?: Authorizer;
  asked?: string[];
  weekStarts?: string;
  masking?: Masking;
} = {}) {
  const source =
    weekStarts === undefined
      ? anfra.engine
      : createSemanticEngine({
          anfraUrl: anfra.url,
          timeoutMs: 30000,
          weekStarts,
        });
  const engine: SemanticEngine = eachRun(
    source,
    (run, principal, input, onBatch) => {
      asked.push(input.aql);
      return run(principal, input, onBatch);
    },
  );
  const queries = createQueryService({
    ui: DEFAULT_UI,
    pool: api,
    results: createQueryResultStore(api),
    authorizer,
    audit,
    limiter,
    engine,
    catalog: datasets,
    publicBaseUrl: new URL(BASE),
    ...masking,
  });
  const catalog = createCatalogService({
    commit: "0000000000000000000000000000000000000000",
    pool: fixture.pool,
    authorizer,
    audit,
    catalog: datasets,
    reports: { visibleReportIds: () => Promise.resolve([]) },
  });
  return {
    queries,
    catalog,
    values: createMetricValuesService({
      catalog,
      queries,
      publicBaseUrl: new URL(BASE),
      now: () => NOW,
    }),
  };
}

function restApp(
  asked: string[] = [],
  brand: Brand = DEFAULT_BRAND,
  masking: Masking = {},
) {
  const { queries, catalog } = governed({
    asked,
    weekStarts: brand.weekStarts,
    masking,
  });
  const search = createSearchService({
    authorizer: cerbos,
    audit,
    catalog: datasets,
    pool: { ...fixture.pool, query: api.query.bind(api) },
    limiter,
    embedder: null,
    reports: { names: () => [], attributes: () => Promise.resolve(null) },
  });
  return createApp({
    pool: api,
    auth: account.built.auth,
    apiKeys: apiKeyRuntime(api),
    gitSha: "910b92c",
    logger,
    catalog,
    search,
    queries,
    brand,
  });
}

const get = (path: string, credential: Record<string, string> | undefined) =>
  from(restApp(), `/api/v1${path}`, { headers: credential });

async function wire(response: Response) {
  return {
    status: response.status,
    headers: [...response.headers]
      .filter(([name]) => name !== "x-request-id")
      .sort(([left], [right]) => left.localeCompare(right)),
    body: await response.text(),
  };
}

const auditOf = async (principalId: string) =>
  (
    await migrator.query<{
      action: string;
      decision: string;
      resource_kind: string;
      dataset: string | null;
      aql_hash: string | null;
      metrics: string[] | null;
      rows: number | null;
    }>(
      "select action, decision, resource_kind, dataset, aql_hash, metrics, rows from audit_event where principal_id = $1 order by id",
      [principalId],
    )
  ).rows;

const refusal = (work: Promise<unknown>) =>
  work.then(
    () => {
      throw new Error("expected a refusal");
    },
    (error: unknown) => {
      if (!(error instanceof ServiceError)) throw error;
      return error;
    },
  );

beforeAll(async () => {
  anfra = await warmAnfraFixture();
  account = await withApiKeys({ roles: ["viewer"] });
  const session = build([]);
  headers = {};
  for (const [name, roles] of Object.entries({
    viewer: ["viewer"],
    reader: ["viewer", "pii_reader"],
    admin: ["admin"],
    none: [],
  }))
    headers[name] = { cookie: await signIn(session, roles), origin: BASE };
  headers.service = { authorization: `Bearer ${(await account.make()).key}` };
  writeProjectCatalog(
    root,
    {
      datasets: [
        { name: SALES, tags: ["domain:sales"], template: null },
        {
          name: PROFIT,
          tags: ["domain:finance"],
          template: null,
        },
      ],
    },
    ["finance"],
  );
  datasets = loadDatasetCatalog(root);
}, 180_000);

beforeEach(async () => {
  fixture = await seedCatalog(migrator);
  await seed(fixture.db);
}, 60_000);

afterEach(() => fixture.remove());

afterAll(async () => {
  await Promise.all([api.end(), auditPool.end(), migrator.end()]);
  anfra.close();
  rmSync(root, { recursive: true, force: true });
});

it.each(["json", "csv", "svg", "png"])(
  "answers format=%s of a metric the role may not read byte for byte like a missing one",
  async (format) => {
    for (const role of ["viewer", "none"]) {
      const hidden = await get(
        `/metrics/${RESTRICTED}/values?format=${format}`,
        headers[role],
      );
      const missing = await get(
        `/metrics/missing/values?format=${format}`,
        headers[role],
      );
      expect(hidden.status).toBe(404);
      expect(await wire(hidden)).toEqual(await wire(missing));
    }
  },
);

it("reaches the same refusal for a role with no dataset whatever the parameters say", async () => {
  const hidden = await get(
    `/metrics/${RESTRICTED}/values?period=1y&breakdown=nope`,
    headers.viewer,
  );
  const missing = await get(
    "/metrics/missing/values?period=1y&breakdown=nope",
    headers.viewer,
  );
  expect(await wire(hidden)).toEqual(await wire(missing));
});

it("lets the role that holds the dataset read it", async () => {
  const response = await get(`/metrics/${RESTRICTED}/values`, headers.admin);
  expect(response.status).toBe(200);
  await response.text();
});

it("refuses without a credential before reading anything", async () => {
  const response = await get(`/metrics/${SUM}/values`, undefined);
  expect(response.status).toBe(401);
  expect(response.headers.get("cache-control")).toBe("no-store");
});

it.each(
  ["cross-site", "same-site"].flatMap((site) =>
    ["json", "csv", "svg", "png"].map((format) => ({ site, format })),
  ),
)(
  "refuses $site values GETs as $format with the session cookie before querying",
  async ({ site, format }) => {
    const asked: string[] = [];
    const app = restApp(asked);
    const response = await from(
      app,
      `/api/v1/metrics/${SUM}/values?format=${format}`,
      {
        headers: { ...headers.viewer, "sec-fetch-site": site },
      },
    );
    expect(response.status, format).toBe(403);
    expect(await response.json()).toEqual({
      error: "Values can only be read from this site's own page.",
    });
    expect(asked).toEqual([]);
  },
);

// The cross-site rule guards the session cookie, not a bearer token
// (docs/decisions/auth.md, "The cross-site rule guards the cookie"): another
// site's page cannot make a browser send a key it does not hold, and a
// declared app's page sends its own token with Sec-Fetch-Site cross-site or
// same-site. The key is decided by itself, as from a client sending neither.
it.each(
  ["cross-site", "same-site"].flatMap((site) =>
    ["json", "csv", "svg", "png"].map((format) => ({ site, format })),
  ),
)(
  "answers $site values GETs as $format with an API key, by the key alone",
  async ({ site, format }) => {
    const cookie = headers.viewer?.cookie;
    if (cookie === undefined) throw new Error("the viewer has no cookie");
    const before = await migrator.query<{ last: string }>(
      "select coalesce(max(id), 0)::text as last from audit_event",
    );
    const asked: string[] = [];
    const app = restApp(asked);
    const response = await from(
      app,
      `/api/v1/metrics/${SUM}/values?format=${format}`,
      {
        headers: {
          ...headers.service,
          // The viewer's cookie beside the key is never read.
          cookie,
          "sec-fetch-site": site,
          origin: "https://app.example.com",
        },
      },
    );
    expect(response.status, format).toBe(200);
    await response.arrayBuffer();
    expect(asked.length, format).toBeGreaterThan(0);
    // The key decided the read: every audit row it wrote names the key's
    // service account, none the viewer whose cookie rode beside it.
    const wrote = await migrator.query<{ principal_id: string }>(
      "select distinct principal_id from audit_event where id > $1::bigint",
      [before.rows[0]?.last ?? "0"],
    );
    expect(
      wrote.rows.map((row) => row.principal_id),
      format,
    ).toEqual([account.name]);
  },
);

it.each(
  ["cross-site", "same-site"].flatMap((site) =>
    ["Basic dmlld2VyOng=", "Bearer mb_sk_not_a_key", "Bearer"].map(
      (authorization) => ({ site, authorization }),
    ),
  ),
)(
  "refuses $site values GETs with the cookie beside Authorization '$authorization' as 401, before querying",
  async ({ site, authorization }) => {
    // Naming any Authorization skips the cookie rule, so the cookie beside
    // it must never be read: a bad or non-bearer one is refused outright.
    const asked: string[] = [];
    const app = restApp(asked);
    const response = await from(app, `/api/v1/metrics/${SUM}/values`, {
      headers: {
        ...headers.viewer,
        authorization,
        "sec-fetch-site": site,
      },
    });
    expect(response.status).toBe(401);
    await response.text();
    expect(asked).toEqual([]);
  },
);

it.each(["same-origin", "none"])(
  "allows values GETs with Sec-Fetch-Site %s",
  async (site) => {
    const response = await get(`/metrics/${SUM}/values?format=csv`, {
      ...headers.viewer,
      "sec-fetch-site": site,
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("start,series,value,partial");
  },
);

it("writes the query it ran to audit_event with the hash of the AQL it answers", async () => {
  const asked: string[] = [];
  const viewer = person(["viewer"], "values-security-");
  const answer = await governed({ asked }).values.read(viewer, SUM, {
    period: "28d",
    grain: "week",
  });
  expect(asked).toHaveLength(2);
  expect(asked[0]).toContain("through: max(");
  expect(asked[1]).toBe(answer.aql);
  const rows = await auditOf(viewer.id);
  const queried = rows.filter((row) => row.action === "query");
  // The decision, written before anfra, then what ran.
  expect(queried.map((row) => row.decision)).toEqual([
    "allow",
    "allow",
    "allow",
    "allow",
  ]);
  for (const [index, aql] of asked.entries()) {
    expect(queried[index * 2]).toMatchObject({
      dataset: SALES,
      aql_hash: null,
    });
    expect(queried[index * 2 + 1]).toMatchObject({
      resource_kind: "dataset",
      dataset: SALES,
      aql_hash: createHash("sha256").update(aql).digest("hex"),
    });
    expect(queried[index * 2 + 1]?.rows).toBeGreaterThan(0);
  }
  expect(queried[3]?.metrics).toContain("total_net_sales_excl_vat");
});

it("runs a measure masked for the caller only under the aggregates rule of its tag", async () => {
  // Net sales sums this mart column; the sync publishes its tag after inheritance.
  const column =
    "dbt_column:fct_orders_base__order_lines.net_sales_excl_vat_eur";
  // The sync lists the date dimension the values break down by, untagged: a
  // field the catalog does not list takes every tag of its model.
  const date = "dimension:dim_ecommerce_high_level__dates.calendar_date";
  await migrator.query(
    `insert into catalog_node (id, kind, layer, name, attrs, datasets)
     values ($1, 'dbt_column', 'mart', 'net_sales_excl_vat_eur', '{"policy_tags":["pii"]}'::jsonb, array[$2]),
            ($3, 'dimension', 'semantic', 'calendar_date', '{}'::jsonb, array[$2])`,
    [column, SALES, date],
  );
  try {
    const values = (
      aggregates: "count_only" | "allowed",
      credential: Record<string, string> | undefined,
    ) =>
      from(
        restApp([], DEFAULT_BRAND, {
          maskingKey: maskingKey("0f".repeat(32)),
          tagPolicies: () =>
            Promise.resolve(
              new Map([
                [
                  "pii",
                  tagPolicy("pii", "Identifies a person.", {
                    mask: "sha256",
                    aggregates,
                  }),
                ],
              ]),
            ),
        }),
        `/api/v1/metrics/${SUM}/values`,
        { headers: credential },
      );
    const refused = await values("count_only", headers.viewer);
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain("masked_field_use");
    expect((await values("allowed", headers.viewer)).status).toBe(200);
    expect((await values("count_only", headers.reader)).status).toBe(200);
  } finally {
    await migrator.query(
      "delete from catalog_node where id = any($1::text[])",
      [[column, date]],
    );
  }
});

it("denies a role without the dataset before anfra, and audits the denial", async () => {
  const asked: string[] = [];
  const viewer = person(["viewer"], "values-security-");
  const error = await refusal(
    governed({ asked }).values.read(viewer, RESTRICTED, {}),
  );
  expect(error).toMatchObject({ status: 404, code: "metric_not_found" });
  expect(asked).toEqual([]);
  const rows = await auditOf(viewer.id);
  expect(rows.map((row) => row.decision)).toEqual(["deny"]);
});

it("lets Cerbos refuse the query itself: describing a metric is not reading it", async () => {
  const describeOnly: Authorizer = {
    hasAdminPermission: createAuthorizer(cerbosUrl()).hasAdminPermission,
    authorize: (_principal, action, resources) =>
      Promise.resolve(resources.map(() => action !== "query")),
  };
  const asked: string[] = [];
  const viewer = person(["viewer"], "values-security-");
  const error = await refusal(
    governed({ authorizer: describeOnly, asked }).values.read(viewer, SUM, {}),
  );
  expect(error.status).toBe(404);
  expect(asked).toEqual([]);
  const rows = await auditOf(viewer.id);
  expect(rows.filter((row) => row.action === "query")).toMatchObject([
    { decision: "deny", dataset: SALES },
  ]);
});

it("offers no hidden field as a breakdown, in the metric or in its values", async () => {
  const shown = await get(`/metrics/${SUM}`, headers.viewer);
  const body = (await shown.json()) as {
    values: { breakdowns: Record<string, string>; breakdown: string };
  };
  // The default named a hidden field, so the page opens with none.
  expect(body.values.breakdowns).toEqual({ channel: CHANNEL });
  expect(body.values.breakdown).toBe("none");
  expect(JSON.stringify(body)).not.toContain("customer_key");

  for (const asked of [
    "customer",
    "in_hidden_model",
    "other_dataset",
    "missing",
  ]) {
    const response = await get(
      `/metrics/${SUM}/values?breakdown=${asked}`,
      headers.viewer,
    );
    expect(response.status).toBe(400);
    const refused = (await response.json()) as {
      error: string;
      rule: string;
      suggestion: string;
    };
    expect(refused.error).toBe("metric_values.not_offered");
    expect(refused.rule).toBe("Offered: none, channel.");
    expect(refused.suggestion).not.toMatch(/customer|hidden|other_dataset/);
  }
});

it("never lets a hidden field reach the query, and keeps the offered one working", async () => {
  const asked: string[] = [];
  const viewer = person(["viewer"], "values-security-");
  const { values } = governed({ asked });
  await refusal(values.read(viewer, SUM, { breakdown: "customer" }));
  expect(asked).toEqual([]);
  const answer = await values.read(viewer, SUM, {
    period: "28d",
    grain: "week",
    breakdown: "channel",
  });
  expect(asked).toHaveLength(2);
  for (const aql of asked) expect(aql).not.toContain("customer_key");
  expect(answer.breakdown?.rows.length).toBeGreaterThan(1);
});

it("gives an admin the breakdown only their own dataset reaches, and still no hidden one", async () => {
  const shown = await get(`/metrics/${SUM}`, headers.admin);
  const body = (await shown.json()) as {
    values: { breakdowns: Record<string, string> };
  };
  expect(body.values.breakdowns).toEqual({
    channel: CHANNEL,
    other_dataset: "profit_only.margin",
  });
});

const hostile = {
  metric: "sales.net",
  through: "2026-10-20",
  period: "28d",
  from: "2026-09-23",
  to: "2026-10-20",
  grain: "day" as const,
  compare: "none" as const,
  headline: { value: "1", comparison: null, change: null, verdict: null },
  series: [
    {
      name: "current",
      points: [{ start: "2026-10-19", value: "1", partial: false }],
    },
    {
      name: MARKUP,
      points: [{ start: "2026-10-19", value: "1", partial: false }],
    },
  ],
  breakdown: {
    field: MARKUP,
    members: [MARKUP],
    rows: [
      {
        member: MARKUP,
        value: "1",
        share: 1,
        comparison: null,
        change: null,
      },
    ],
  },
  aql: MARKUP,
  aql_exact: true,
  csv_url: MARKUP,
};

/** Text may hold a member's words, escaped; only ECharts' own elements and no handler or link are markup. */
function assertInert(svg: string) {
  const tags = [...svg.matchAll(/<([a-zA-Z]+)([^>]*)>/gu)];
  expect(tags.length).toBeGreaterThan(0);
  expect(
    tags
      .map((tag) => tag[1])
      .filter((name) => !ECHARTS_ELEMENTS.has(name ?? "")),
  ).toEqual([]);
  for (const [, , attributes] of tags)
    expect(attributes).not.toMatch(/\s(on[a-z]+|href|xlink:href|src)\s*=/iu);
  expect(svg).not.toContain(`"><script`);
}

const ECHARTS_ELEMENTS = new Set([
  "svg",
  "g",
  "path",
  "rect",
  "text",
  "style",
  "defs",
  "clipPath",
  "linearGradient",
  "stop",
  "circle",
  "polyline",
  "tspan",
]);

it("carries nothing from a member, field or link into format=svg", async () => {
  const { body } = await renderValues(
    hostile,
    "svg",
    rolesFromPalette(null),
    DEFAULT_NUMBER_BRAND,
  );
  const svg = body.toString();
  assertInert(svg);
  expect(svg).not.toContain("alert");
  expect(svg).not.toContain("passwd");
});

it("keeps a member's line inert when the shared option draws it on the server", () => {
  // Issue 21 draws one line per member with this option; the api's own picture does not.
  const chart = echarts.init(null, null, {
    renderer: "svg",
    ssr: true,
    width: 960,
    height: 480,
  });
  chart.setOption({
    ...valuesOption(hostile, BOTTLE_ROLES, {
      width: 960,
      height: 480,
      breakdownLines: true,
      brand: DEFAULT_NUMBER_BRAND,
    }),
    animation: false,
  });
  const svg = chart.renderToSVGString();
  chart.dispose();
  assertInert(svg);
});

it("takes only hex from a palette, whatever else the line holds", () => {
  const palette = Object.keys(BOTTLE_ROLES)
    .map((role) => `--mb-${role}: #123456"><script>alert(1)</script>;`)
    .join("\n");
  const roles = rolesFromPalette(palette);
  expect(new Set(Object.values(roles))).toEqual(new Set(["#123456"]));
});

it("sends a picture and a CSV that nothing runs on this origin", async () => {
  const svg = await get(`/metrics/${SUM}/values?format=svg`, headers.viewer);
  expect(svg.status).toBe(200);
  expect(svg.headers.get("content-type")).toBe("image/svg+xml; charset=utf-8");
  expect(svg.headers.get("x-content-type-options")).toBe("nosniff");
  expect(svg.headers.get("content-security-policy")).toContain("sandbox");
  assertInert(await svg.text());
  const csv = await get(`/metrics/${SUM}/values?format=csv`, headers.viewer);
  expect(csv.status).toBe(200);
  expect(csv.headers.get("content-disposition")).toBe("attachment");
  await csv.text();
});

it("answers a plain query of a ratio metric, whose DOUBLE column anfra names by width", async () => {
  const response = await from(restApp(), "/api/v1/query", {
    method: "POST",
    headers: { ...headers.viewer, "content-type": "application/json" },
    body: JSON.stringify({
      dataset: SALES,
      aql: "explore { measures { average_order_value_excl_vat } }",
    }),
  });
  expect(response.status).toBe(200);
  const answer = (await response.json()) as {
    columns: { db_type: string; arrow_type: { precision: unknown } }[];
    result: { records: string[][] };
  };
  expect(answer.columns[0]?.db_type).toBe("DOUBLE");
  expect(answer.columns[0]?.arrow_type.precision).toBe("DOUBLE");
  expect(Number(answer.result.records[0]?.[0])).toBeGreaterThan(0);
});

it.each([
  [RATIO, "average_order_value_excl_vat", "DOUBLE"],
  [SUM, "total_net_sales_excl_vat", "DECIMAL(38,4)"],
])(
  "carries %s through the query service to the answer unchanged, on real anfra",
  async (metric, measure, dbType) => {
    const viewer = person(["viewer"], "values-security-");
    const { values, queries } = governed();
    const answer = await values.read(viewer, metric, {
      period: "28d",
      grain: "week",
    });
    const page = await queries.queryDataset(viewer, {
      dataset: SALES,
      aql: answer.aql,
      limit: 1000,
      page_size: 1000,
    });
    expect(answer.aql).toContain(`value: ${measure}`);
    const column = page.columns.find((each) => each.name === "total_value");
    expect(column?.db_type).toBe(dbType);
    const at = page.result.fields.indexOf("total_value");
    const cell = page.result.records[0]?.[at];
    if (typeof cell !== "string") throw new Error("expected a number as text");
    // The digits anfra sent are the digits on the wire: no format, no rounding.
    expect(answer.headline.value).toBe(cell);
    expect(JSON.stringify(answer.headline)).toContain(`"value":"${cell}",`);
  },
);

it.each([
  ["da-DK", "DKK", "1.000\u00a0€"],
  ["en-GB", "EUR", "€1,000"],
])(
  "uses the baked %s brand in the chart export",
  async (locale, currency, label) => {
    await fixture.db.query(
      "update catalog_node set attrs = jsonb_set(attrs, '{format}', to_jsonb($1::text)) where id = $2",
      ["[$€]#,##0.00", `metric:${SUM}`],
    );
    const css = Object.entries(BOTTLE_ROLES)
      .map(([role, colour]) => `--mb-${role}: ${colour};`)
      .join("\n");
    const brand = loadBrand(
      bakedProject({ "palette.css": css }, brandJson({ locale, currency })),
    );
    const response = await from(
      restApp([], brand),
      `/api/v1/metrics/${SUM}/values?format=svg`,
      { headers: headers.viewer },
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(`>${label}</text>`);
  },
);

it("serves the baked Sunday week's real anfra points through the Values route", async () => {
  const css = Object.entries(BOTTLE_ROLES)
    .map(([role, color]) => `--mb-${role}: ${color};`)
    .join("\n");
  const project = bakedProject(
    { "palette.css": css },
    brandJson({ week_starts: "sunday" }),
  );
  try {
    const brand = loadBrand(project);
    const response = await from(
      restApp([], brand),
      `/api/v1/metrics/${SUM}/values?period=28d&grain=week&compare=none&breakdown=none&format=json`,
      { headers: headers.viewer },
    );
    expect(response.status).toBe(200);
    const answer = valuesAnswer.parse(await response.json());
    const engine = createSemanticEngine({
      anfraUrl: anfra.url,
      timeoutMs: 30000,
      weekStarts: brand.weekStarts,
    });
    const raw = await engine.query(person(["viewer"]), {
      dataset: SALES,
      aql: answer.aql,
      answerMaxBytes: 8 * 1024 * 1024,
    });
    const period = raw.result.fields.indexOf("period"),
      value = raw.result.fields.indexOf("value");
    const expected = raw.result.records
      .filter((row) => row[period] !== null)
      .map((row) => ({ start: row[period], value: row[value] }));
    expect(expected.length).toBeGreaterThan(0);
    expect(
      answer.series[0]?.points.map(({ start, value }) => ({ start, value })),
    ).toEqual(expected);
    expect(
      answer.series[0]?.points.every(
        (point) => new Date(point.start).getUTCDay() === 0,
      ),
    ).toBe(true);
    expect(answer.series[0]?.points.at(-1)?.partial).toBe(false);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

it("uses the runtime's Sunday buckets when the app has no brand", async () => {
  const runtime = createOpsRuntime({
    databaseUrl: roleUrl("api_rw"),
    anfraUrl: anfra.url,
    weekStarts: "sunday",
    projectRoot: root,
    gitSha: "a".repeat(40),
    monitoring: UNCONFIGURED_MONITORING,
    externalCheckUrl: null,
    logger,
    authorizer: cerbos,
    audit,
    limiter,
    catalog: datasets,
  });
  const queries = runtime.queryService(
    createQueryResultStore(api),
    new URL(BASE),
    undefined,
    DEFAULT_UI,
  );
  try {
    const app = createApp({
      ...runtime.appDeps,
      pool: api,
      auth: account.built.auth,
      logger,
      gitSha: "a".repeat(40),
      catalog: governed().catalog,
      queries,
    });
    const response = await from(
      app,
      `/api/v1/metrics/${SUM}/values?period=28d&grain=week&compare=none&breakdown=none&format=json`,
      { headers: headers.viewer },
    );
    expect(response.status).toBe(200);
    const points = valuesAnswer.parse(await response.json()).series[0]?.points;
    expect(points?.length).toBeGreaterThan(0);
    expect(
      points?.every(({ start }) => new Date(start).getUTCDay() === 0),
    ).toBe(true);
    expect(points?.some(({ value }) => value !== null)).toBe(true);
  } finally {
    await runtime.close();
  }
});
