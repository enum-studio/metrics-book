import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { alertFixture } from "../../test/alerts-fixture.js";
import {
  type AnfraFixture,
  startAnfraFixtureWithSemantics,
} from "../../test/anfra-fixture.js";
import { eachRun } from "../../test/engine-runs.js";
import { serveFlaggedRun } from "../../test/lineage-flags.js";
import {
  authorizer,
  BASE,
  migrator,
  pool,
} from "../../test/service-account.js";
import type { Principal } from "../access/principal.js";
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
const MEDIAN_EACH = `safe_divide(median(${SALES}), count_distinct(${CUSTOMER}))`;
/** A measure of the model, as the metric zz_days_each is one of the dataset. */
const MEASURE = "zz_days_per_customer";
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
  zz_customers_own: { aql: `count_distinct(${CUSTOMER})`, attrs: OWN },
  zz_days_each: { aql: DAYS_EACH, attrs: INHERITED },
  zz_sales_each: { aql: SALES_EACH, attrs: INHERITED },
  // The checker names no median: it is answered as the sum is.
  zz_median: { aql: `median(${SALES})` },
  zz_median_each: { aql: MEDIAN_EACH, attrs: INHERITED },
  // Shows nothing its two parts do not: how many customers a group has is
  // answered on its own, and so are its sales.
  zz_sales_of_two_or_more: {
    aql: `case(when: count_distinct(${CUSTOMER}) < 2, then: null, else: sum(${SALES}))`,
    attrs: INHERITED,
  },
  // Tagged by hand: the same text, and the tag is the metric's own too.
  zz_days_each_own: { aql: DAYS_EACH, attrs: OWN },
  zz_sales_each_own: { aql: SALES_EACH, attrs: OWN },
  zz_sales_own: { aql: `sum(${SALES})`, attrs: OWN },
  // These read only counts, which the tag allows anywhere: nothing but where
  // the tag is placed refuses them.
  // Its tags came from the fallback, so none is known to sit on a column.
  zz_days_each_fallback: {
    aql: DAYS_EACH,
    attrs: { ...INHERITED, policy_tags_fallback: true },
  },
  // The catalog does not say which tags are the metric's own.
  zz_days_each_unsaid: { aql: DAYS_EACH, attrs: { policy_tags: ["pii"] } },
  // The tag's mask does not fit the metric, which denies it.
  zz_days_each_unfit: {
    aql: DAYS_EACH,
    attrs: { ...INHERITED, policy_tags_unfit: ["pii"] },
  },
  // The catalog names a column the served metric no longer reads.
  zz_days_elsewhere: { aql: `count(${DAY})`, attrs: INHERITED },
  // The tagged column's own value, and what depends on one value of it.
  zz_first: { aql: `min(${CUSTOMER})`, type: "text", attrs: INHERITED },
  zz_last: { aql: `max(${CUSTOMER})`, type: "text", attrs: INHERITED },
  // One customer's total divided by how many there are: a step groups by them.
  zz_top_share: {
    aql: `safe_divide(${orders} | group(${CUSTOMER}) | select(s: sum(${SALES})) | max(s), count_distinct(${CUSTOMER}))`,
    attrs: INHERITED,
  },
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
        measure_policy_tags:
          name === orders ? { number_of_orders: [], [MEASURE]: ["pii"] } : {},
        measure_policy_tags_own: name === orders ? { [MEASURE]: [] } : {},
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
// A hash may be a group key, so a step of a definition may group by it.
const hashed = tagPolicy("pii", "Identifies a single person.", {
  mask: "sha256",
  aggregates: "count_only",
});
const denied = tagPolicy("pii", "Identifies a single person.", {
  mask: "null",
  aggregates: "deny",
});

let fixture: Awaited<ReturnType<typeof alertFixture>>;
let serving: AnfraFixture;
let served: Awaited<ReturnType<typeof serveFlaggedRun>>;
/** Serves a run that recorded every column and its relation, as the chain does. */
async function serveRun() {
  served = await serveFlaggedRun(migrator);
  await migrator.query(
    "update policy_tag_lineage_column set relation = split_part(substr(node_id, 12), '.', 1) where run_id = $1 and node_id like 'dbt_column:%'",
    [served.run],
  );
}

/** Writes `aml` before the last brace of a definition file. */
function append(root: string, name: string, aml: string) {
  const [file] = readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((each) => each.endsWith(name))
    .map((each) => join(root, each));
  const text = file && readFileSync(file, "utf8").trimEnd();
  if (!file || !text?.endsWith("}")) throw new Error(`${name} has no end`);
  writeFileSync(file, `${text.slice(0, -1)}\n${aml}\n}\n`);
}

beforeAll(async () => {
  fixture = await alertFixture();
  serving = await startAnfraFixtureWithSemantics((root) => {
    append(root, `${dataset}.dataset.aml`, DEFINITIONS);
    append(
      root,
      `${orders}.model.aml`,
      `  measure ${MEASURE} {
    label: '${MEASURE}'
    type: 'number'
    definition: @aql ${DAYS_EACH} ;;
  }`,
    );
  });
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
  await serveRun();
}, 240_000);
afterAll(async () => {
  try {
    await served.drop();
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
  tag: TagPolicy = policy,
): Promise<Outcome> {
  let ran = 0;
  const queries = service(tag, () => (ran += 1));
  try {
    const answer = await queries.queryDataset(person, {
      dataset,
      aql,
      limit: 500,
    });
    return { rows: answer.result.records, ran };
  } catch (error) {
    if (!(error instanceof ServiceError)) throw error;
    return { refused: error.code, ran };
  }
}
const service = (tag: TagPolicy, ran: () => void = () => undefined) =>
  createQueryService({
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
      ran();
      return run(principal, request, onBatch);
    }),
    limiter: createRateLimiter(pool, { limit: 1000, windowSeconds: 86400 }),
    publicBaseUrl: new URL(BASE),
    maskingKey: maskingKey("0f".repeat(32)),
    tagPolicies: () => Promise.resolve(new Map([[tag.tag, tag]])),
  });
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
  // As pages write it: another label is the caller's own measure.
  "as a tile": `explore { measures { m0: ${z} | where(${PERIOD}) } }`,
  "beside its parts": `explore { dimensions { p: ${COUNTRY} } measures { a: zz_days, b: zz_customers, z: ${z} } filters { ${PERIOD} } }`,
  "in one country": `explore { measures { z: ${z} } filters { ${COUNTRY} == 'DK' } }`,
  // One order is one person's: its parts show as much. Sorted, or each query
  // would answer with other orders on its first page.
  "by order": `explore { dimensions { p: ${orders}.order_id } measures { z: ${z} } sorts { p asc } }`,
});

describe("a metric that takes its tag from one of the columns it reads", () => {
  it.each([
    "zz_days_each",
    "zz_sales_each",
    "zz_median_each",
    "zz_sales_of_two_or_more",
    `${orders}.${MEASURE}`,
  ])(
    "answers %s with its real value, as it answers its parts",
    async (name) => {
      for (const [how, aql] of Object.entries(asked(name))) {
        // A tile takes a metric by its name, never a model's measure.
        if (how === "as a tile" && name.includes(".")) continue;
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
    ["zz_median_each", "zz_median"],
    ["zz_sales_of_two_or_more", "zz_sales"],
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
      let answered = 0;
      for (const [at, aql] of forms(ratio).entries()) {
        if ((await outcome(viewer(), aql)).refused !== undefined) continue;
        answered += 1;
        for (const each of parts)
          if ((await outcome(viewer(), each[at] ?? "")).refused !== undefined)
            wider.push(aql);
      }
      expect(wider).toEqual([]);
      expect(answered).toBeGreaterThanOrEqual(Object.keys(asked("z")).length);
    },
    120_000,
  );

  it("shows the targets of such a metric, and not those of a tagged one", async () => {
    const refusal = async (name: Name) => {
      const reading = await service(policy).metricReading?.(
        viewer(),
        dataset,
        name,
      );
      return reading?.refusal?.code ?? null;
    };
    expect(await refusal("zz_sales_each")).toBeNull();
    expect(await refusal("zz_sales_each_own")).toBe("masked_field_use");
    expect(await refusal("zz_first")).toBe("masked_field_use");
  });
});

describe("what the tag still refuses", () => {
  const refusedOf = async (
    forms: Iterable<string>,
    tag?: TagPolicy,
  ): Promise<string[]> => {
    const answered: string[] = [];
    for (const aql of forms) {
      const { refused, ran } = await outcome(viewer(), aql, tag);
      if (!refused?.startsWith("masked_field_") || ran > 0)
        answered.push(
          `${aql} => ${refused ?? "answered"}, ${String(ran)} runs`,
        );
      // Each is a query a reader of the tag gets an answer to.
      const real = await outcome(reader(), aql, tag);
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
    "zz_days_each_fallback",
    "zz_days_each_unsaid",
    "zz_days_elsewhere",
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

  // A column renamed since the sync, or read through a mart's alias, reads as
  // untagged there, so the tag stands for whatever the metric reads.
  it.each<[string, () => Promise<unknown>]>([
    ["recorded its columns", () => served.drop()],
    [
      "recorded its relations",
      () =>
        migrator.query(
          "update policy_tag_lineage_column set relation = null where run_id = $1",
          [served.run],
        ),
    ],
  ])(
    "such a metric in a period while no served run %s",
    async (_what, change) => {
      await change();
      try {
        const names = [
          "zz_days_each",
          "zz_sales_each",
          "zz_sales_of_two_or_more",
        ];
        expect(
          await refusedOf(
            names.flatMap((name) => {
              const forms = asked(name);
              return [forms["in a period"] ?? "", forms["as a tile"] ?? ""];
            }),
          ),
        ).toEqual([]);
      } finally {
        await served.drop();
        await serveRun();
      }
    },
    120_000,
  );

  it("a metric whose definition groups by the tagged column", async () => {
    const forms = Object.values(asked("zz_top_share"));
    expect(await refusedOf(forms, hashed)).toEqual([]);
    expect(await refusedOf(forms)).toEqual([]);
    // The hash changes nothing for one that only counts the column.
    for (const name of ["zz_days_each", "zz_sales_each"])
      expect(
        (await outcome(viewer(), asked(name)["in a period"] ?? "", hashed))
          .refused,
        name,
      ).toBeUndefined();
  }, 120_000);

  it("a metric beside one with the same tag of its own", async () => {
    const both = `explore { measures { z: zz_days_each, o: zz_customers_own } filters { ${PERIOD} } }`;
    expect(await refusedOf([both])).toEqual([]);
    const own = `explore { measures { o: zz_customers_own } }`;
    expect((await outcome(viewer(), own)).refused).toBeUndefined();
  });

  it("a metric its tag's mask does not fit", async () => {
    expect(
      await outcome(viewer(), asked("zz_days_each_unfit").alone ?? ""),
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
        // The metric's name on a value of the tagged column.
        ...["min", "max"].map(
          (pick) =>
            `${orders} | group(${COUNTRY}) | select(p: ${COUNTRY}, ${name}: ${pick}(${CUSTOMER}))`,
        ),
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
