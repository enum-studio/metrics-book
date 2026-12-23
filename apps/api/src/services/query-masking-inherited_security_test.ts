import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { alertFixture } from "../../test/alerts-fixture.js";
import {
  type AnfraFixture,
  startAnfraFixtureWithDefinitions,
} from "../../test/anfra-fixture.js";
import { eachRun } from "../../test/engine-runs.js";
import {
  authorizer,
  BASE,
  migrator,
  pool,
} from "../../test/service-account.js";
import type { Principal } from "../access/principal.js";
import type { QueryTransforms } from "../semantic/query-input.js";
import { maskingKey, type TagPolicy, tagPolicy } from "./masking.js";
import { createQueryService } from "./query.js";
import { createQueryResultStore } from "./query-results-store.js";
import { createRateLimiter } from "./rate-limit.js";
import { ServiceError } from "./service-error.js";
import { DEFAULT_UI } from "./ui.js";

// A metric that reads a tagged column beside an untagged one takes the
// column's tag. The tag stays on the column that carries it: it says nothing
// of the other one, which the reader may use as in any other query.
const dataset = "ecommerce_sales";
const orders = "fct_orders_base__orders";
const DATE = "dim_ecommerce_high_level__dates.calendar_date";
const COUNTRY = `${orders}.shipping_country_code`;
/** The tagged column. */
const CUSTOMER = `${orders}.customer_id`;
const DAY = `${orders}.order_created_date`;
const SALES = `${orders}.order_total_incl_vat_eur`;

const DAYS_EACH = `safe_divide(count(${DAY}), count_distinct(${CUSTOMER}))`;
const SALES_EACH = `safe_divide(sum(${SALES}), count_distinct(${CUSTOMER}))`;
type Metric = {
  aql: string;
  type?: string;
  /** As the catalog sync writes them; none on a metric that reads no tag. */
  attrs?: Record<string, unknown>;
};
const INHERITED = { policy_tags: ["pii"], policy_tags_own: [] };
const OWN = { policy_tags: ["pii"], policy_tags_own: ["pii"] };
const METRICS = {
  zz_days: { aql: `count(${DAY})` },
  zz_sales: { aql: `sum(${SALES})` },
  zz_customers: { aql: `count_distinct(${CUSTOMER})`, attrs: INHERITED },
  zz_days_each: { aql: DAYS_EACH, attrs: INHERITED },
  zz_sales_each: { aql: SALES_EACH, attrs: INHERITED },
  // Tagged by hand: the same text, and the tag is the metric's own too.
  zz_days_each_own: { aql: DAYS_EACH, attrs: OWN },
  zz_sales_each_own: { aql: SALES_EACH, attrs: OWN },
  zz_sales_own: { aql: `sum(${SALES})`, attrs: OWN },
  // Its tags came from the fallback, so none is known to sit on a column.
  zz_sales_each_fallback: {
    aql: SALES_EACH,
    attrs: { ...INHERITED, policy_tags_fallback: true },
  },
  // The catalog does not say which tags are the metric's own.
  zz_sales_each_unsaid: { aql: SALES_EACH, attrs: { policy_tags: ["pii"] } },
  // The tag's mask does not fit the metric, which denies it.
  zz_sales_each_unfit: {
    aql: SALES_EACH,
    attrs: { ...INHERITED, policy_tags_unfit: ["pii"] },
  },
  // The catalog names a column the served metric no longer reads.
  zz_sales_elsewhere: { aql: `sum(${SALES})`, attrs: INHERITED },
  // The tagged column's own value, and what depends on one value of it.
  zz_first: { aql: `min(${CUSTOMER})`, type: "text", attrs: INHERITED },
  zz_last: { aql: `max(${CUSTOMER})`, type: "text", attrs: INHERITED },
  zz_sales_of_some: {
    aql: `safe_divide(sum(${SALES}) | where(${CUSTOMER} != 'x'), count_distinct(${CUSTOMER}))`,
    attrs: INHERITED,
  },
} satisfies Record<string, Metric>;
type Name = keyof typeof METRICS;
const DEFINITIONS = Object.entries(METRICS as Record<string, Metric>)
  .map(
    ([name, { aql, type }]) => `
  metric ${name} {
    label: '${name}'
    type: '${type ?? "number"}'
    definition: @aql ${aql} ;;
  }`,
  )
  .join("\n");

const added = [
  ...Object.entries(METRICS as Record<string, Metric>).map(
    ([name, { attrs }]) => ({
      id: `metric:${dataset}.${name}`,
      kind: "metric",
      name,
      attrs: attrs ?? {},
    }),
  ),
  ...["shipping_country_code", "order_id", "order_created_date"].map(
    (name) => ({
      id: `dimension:${orders}.${name}`,
      kind: "dimension",
      name,
      attrs: {},
    }),
  ),
  {
    id: `dimension:${DATE}`,
    kind: "dimension",
    name: "calendar_date",
    attrs: {},
  },
  ...[orders, "dim_ecommerce_high_level__dates"].flatMap((name) => [
    {
      id: `model:${name}`,
      kind: "model",
      name,
      // Listed, or its description would be trusted for nothing.
      attrs: {
        measure_policy_tags: name === orders ? { number_of_orders: [] } : {},
        measure_policy_tags_own: {},
      },
    },
    { id: `dbt_model:${name}`, kind: "dbt_model", name, attrs: {} },
  ]),
  {
    id: `dbt_column:${CUSTOMER}`,
    kind: "dbt_column",
    name: "customer_id",
    attrs: { policy_tags: ["pii"] },
  },
];
const models = [orders, "dim_ecommerce_high_level__dates"];

const policy = tagPolicy("pii", "Identifies a single person.", {
  mask: "null",
  aggregates: "count_only",
});
const denied = tagPolicy("pii", "Identifies a single person.", {
  mask: "null",
  aggregates: "deny",
});

let fixture: Awaited<ReturnType<typeof alertFixture>>;
let serving: AnfraFixture;

beforeAll(async () => {
  fixture = await alertFixture();
  serving = await startAnfraFixtureWithDefinitions(dataset, DEFINITIONS);
  await migrator.query(
    `insert into catalog_node (id, kind, layer, name, attrs, datasets)
     select id, kind, 'semantic', name, attrs, array[$2]
       from jsonb_to_recordset($1::jsonb) as t(id text, kind text, name text, attrs jsonb)`,
    [JSON.stringify(added), dataset],
  );
  await migrator.query(
    "insert into catalog_edge (child_id, parent_id, level, edge_type) select 'model:' || name, 'dbt_model:' || name, 'column', 'reads' from unnest($1::text[]) as name",
    [models],
  );
}, 240_000);
afterAll(async () => {
  try {
    await migrator.query(
      "delete from catalog_edge where child_id = any(select 'model:' || name from unnest($1::text[]) as name)",
      [models],
    );
    await migrator.query(
      "delete from catalog_node where id = any($1::text[])",
      [added.map(({ id }) => id)],
    );
    serving.close();
  } finally {
    await fixture.close();
  }
});

const caller = (roles: string[]): Principal => ({
  kind: "person",
  id: `inherited-${roles.join("-")}-${randomUUID()}`,
  client_id: null,
  via: "api",
  roles,
  attributes: {},
});
const viewer = () => caller(["viewer"]);
const reader = () => caller(["viewer", "pii_reader"]);

type Outcome = { rows?: unknown[][]; refused?: string; ran: number };
/** What a person gets, and how many plans anfra ran to answer it. */
async function outcome(
  person: Principal,
  aql: string,
  input?: QueryTransforms,
  tag: TagPolicy = policy,
): Promise<Outcome> {
  let ran = 0;
  const queries = createQueryService({
    ui: DEFAULT_UI,
    pool,
    results: createQueryResultStore(pool),
    catalog: {
      ...fixture.datasets,
      semanticSourceDigest: "d".repeat(64),
      rowRules: () => [],
      rowJoins: () => [],
    },
    authorizer,
    audit: fixture.audit,
    engine: eachRun(serving.engine, (run, principal, request, onBatch) => {
      ran += 1;
      return run(principal, request, onBatch);
    }),
    limiter: createRateLimiter(pool, { limit: 1000, windowSeconds: 86400 }),
    publicBaseUrl: new URL(BASE),
    maskingKey: maskingKey("0f".repeat(32)),
    tagPolicies: () => Promise.resolve(new Map([[tag.tag, tag]])),
  });
  try {
    const answer = await queries.queryDataset(person, {
      dataset,
      aql,
      limit: 500,
      ...(input && { input }),
    });
    return { rows: answer.result.records, ran };
  } catch (error) {
    if (!(error instanceof ServiceError)) throw error;
    return { refused: error.code, ran };
  }
}
const sorted = (rows: unknown[][] | undefined) =>
  rows?.map((row) => JSON.stringify(row)).sort();

// Every day the marts hold, so the calendar is joined on the order's day.
const PERIOD = `${DATE} >= @2000-01-01, ${DATE} <= @2100-12-31`;
/** The ways a page or a person asks for a metric. */
const asked = (z: string): Record<string, string> => ({
  alone: `explore { measures { z: ${z} } }`,
  "by country": `explore { dimensions { p: ${COUNTRY} } measures { z: ${z} } }`,
  "in a period": `explore { measures { z: ${z} } filters { ${PERIOD} } }`,
  "by month": `explore { dimensions { p: ${DATE} | month() } measures { z: ${z} } filters { ${PERIOD} } }`,
  "as a tile": `explore { measures { z: ${z} | where(${PERIOD}) } }`,
  "beside its parts": `explore { dimensions { p: ${COUNTRY} } measures { a: zz_days, b: zz_customers, z: ${z} } filters { ${PERIOD} } }`,
  "in one country": `explore { measures { z: ${z} } filters { ${COUNTRY} == 'DK' } }`,
  // One order is one person's: its parts show as much.
  "by order": `explore { dimensions { p: ${orders}.order_id } measures { z: ${z} } }`,
});

describe("a metric that takes its tag from one of the columns it reads", () => {
  it.each<Name>(["zz_days_each", "zz_sales_each"])(
    "answers %s with its real value, as it answers its parts",
    async (name) => {
      for (const [how, aql] of Object.entries(asked(name))) {
        const seen = await outcome(viewer(), aql);
        expect(seen.refused, how).toBeUndefined();
        expect(seen.rows?.length, how).toBeGreaterThan(0);
        const real = await outcome(reader(), aql);
        expect(sorted(seen.rows), how).toEqual(sorted(real.rows));
      }
    },
    120_000,
  );

  // Wherever the ratio is answered, both of its parts are, so whoever sees it
  // could divide them.
  it.each<[Name, Name]>([
    ["zz_days_each", "zz_days"],
    ["zz_sales_each", "zz_sales"],
  ])(
    "answers %s nowhere its parts are refused",
    async (ratio, part) => {
      const forms = (z: string) => [
        ...Object.values(asked(z)),
        `explore { dimensions { p: ${CUSTOMER} } measures { z: ${z} } }`,
        `explore { measures { z: ${z} } filters { ${CUSTOMER} == 'x' } }`,
        `explore { measures { z: ${z} | where(${CUSTOMER} == 'x') } }`,
        `${orders} | group(${COUNTRY}) | select(p: ${COUNTRY}, z: ${z})`,
        `${orders} | group(${CUSTOMER}) | select(z: ${z})`,
      ];
      const parts = [forms(part), forms("zz_customers")];
      const wider: string[] = [];
      for (const [at, aql] of forms(ratio).entries()) {
        if ((await outcome(viewer(), aql)).refused !== undefined) continue;
        for (const each of parts)
          if ((await outcome(viewer(), each[at] ?? "")).refused !== undefined)
            wider.push(aql);
      }
      expect(wider).toEqual([]);
    },
    120_000,
  );
});

describe("what the tag still refuses", () => {
  const refusedOf = async (
    forms: Iterable<string>,
    tag?: TagPolicy,
  ): Promise<string[]> => {
    const answered: string[] = [];
    for (const aql of forms) {
      const { refused, ran } = await outcome(viewer(), aql, undefined, tag);
      if (!refused?.startsWith("masked_field_") || ran > 0)
        answered.push(
          `${aql} => ${refused ?? "answered"}, ${String(ran)} runs`,
        );
      // Each is a query a reader of the tag gets an answer to.
      const real = await outcome(reader(), aql, undefined, tag);
      expect(real.refused, aql).toBeUndefined();
    }
    return answered;
  };

  it.each<Name>([
    // The metric's own tag, on whatever it reads.
    "zz_days_each_own",
    "zz_sales_each_own",
    "zz_sales_own",
    // A tag the catalog does not place on a column the plan reads.
    "zz_sales_each_fallback",
    "zz_sales_each_unsaid",
    "zz_sales_elsewhere",
    // The tagged column's own value, or a filter on it.
    "zz_first",
    "zz_last",
    "zz_sales_of_some",
  ])(
    "%s in a period",
    async (name) => {
      const forms = asked(name);
      expect(
        await refusedOf([forms["in a period"] ?? "", forms["as a tile"] ?? ""]),
      ).toEqual([]);
    },
    120_000,
  );

  it("a metric its tag's mask does not fit", async () => {
    expect(
      await outcome(viewer(), asked("zz_sales_each_unfit").alone ?? ""),
    ).toEqual({ refused: "masked_field_denied", ran: 0 });
  });

  it("every aggregate under a tag that allows none", async () => {
    expect(
      await refusedOf(
        ["zz_days_each", "zz_sales_each"].flatMap((name) =>
          Object.values(asked(name)),
        ),
        denied,
      ),
    ).toEqual([]);
  }, 120_000);

  it.each<Name>(["zz_days_each", "zz_sales_each"])(
    "the tagged column as a group, a filter or an order beside %s",
    async (z) => {
      const by = `dimensions { p: ${COUNTRY} } measures { z: ${z} }`;
      expect(
        await refusedOf([
          `explore { dimensions { p: ${CUSTOMER} } measures { z: ${z} } }`,
          `explore { dimensions { p: ${CUSTOMER}, d: ${DATE} } measures { z: ${z} } }`,
          `explore { ${by} filters { ${CUSTOMER} != 'x' } }`,
          `explore { measures { z: ${z} | where(${CUSTOMER} != 'x') } }`,
          // The number of customers decides these, as it does alone.
          `explore { ${by} sorts { z desc } }`,
          `explore { ${by} filters { ${z} > 1 } }`,
          `explore { dimensions { p: ${COUNTRY} } measures { z: rank(order: ${z} | desc()) } }`,
        ]),
      ).toEqual([]);
    },
    120_000,
  );

  // Such a query's outputs are its own, whatever their names are.
  it.each<Name>(["zz_days_each", "zz_sales_each"])(
    "%s in a query of the caller's own",
    async (name) => {
      const steps = (z: string) =>
        `${orders} | group(${COUNTRY}) | select(p: ${COUNTRY}, z: ${z})`;
      const open = `explore { dimensions { p: ${COUNTRY} } measures { z: ${orders}.number_of_orders } }`;
      const plain = asked("zz_sales")["by country"] ?? "";
      const shown: string[] = [];
      for (const aql of [
        steps(name),
        `${open}; ${steps(name)}`,
        `${open}; ${asked(name)["by country"] ?? ""}`,
        `${plain}; ${steps(name)}`,
        `metric h = ${name}; ${open}; ${steps("h")}`,
        // The tagged column's value under the name of an answered metric.
        ...["min", "max"].flatMap((pick) => [
          `${asked(name)["by country"] ?? ""}; ${steps(`${pick}(${CUSTOMER})`)}`,
          `metric ${name} = ${pick}(${CUSTOMER}); ${asked(name)["by country"] ?? ""}`,
        ]),
      ]) {
        const { rows, refused } = await outcome(viewer(), aql);
        if (refused === undefined)
          shown.push(`${aql} => ${JSON.stringify(rows?.[0])}`);
      }
      expect(shown).toEqual([]);
    },
    120_000,
  );
});
