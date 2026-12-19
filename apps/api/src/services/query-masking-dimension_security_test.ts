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
import type { SemanticEngine } from "../semantic/engine.js";
import type { QueryTransforms } from "../semantic/query-input.js";
import { maskingKey, tagPolicy } from "./masking.js";
import { namesDimension } from "./query-masking.js";
import { createQueryResultStore } from "./query-results-store.js";
import { createQueryService } from "./query.js";
import { createRateLimiter } from "./rate-limit.js";
import { ServiceError } from "./service-error.js";
import { DEFAULT_UI } from "./ui.js";

// A tagged dimension whose tag sits on no column: a dataset declares it over
// an untagged column, so the catalog sync writes its tags on the dimension
// node and no `reads` edge. A caller masked for the tag may see it only as
// its mask shows it, and may not use it to test which values exist.
const dataset = "ecommerce_sales";
const orders = "fct_orders_base__orders";
const FIELD = `${orders}.zz_channel_key`;
// The same, with no expression around the column, so its mask can be applied.
const PLAIN = `${orders}.zz_channel_plain`;
// Declares no tag: the catalog sync gives it the tag of the one it names.
const THROUGH = `${orders}.zz_channel_through`;
// Reads no column, so no plan can be checked for its tag.
const CONSTANT = `${orders}.zz_channel_constant`;
// Its tag's mask does not fit it, so the tag denies it.
const UNFIT = `${orders}.zz_channel_unfit`;
// The catalog still lists it, and anfra no longer serves it.
const GONE = `${orders}.zz_channel_gone`;
// It has the model, and its file declares no such dimension.
const OTHER = "ecommerce_profit";
const DEFINITIONS = `
  @tag('policy:pii')
  dimension zz_channel_key {
    model: ${orders}
    label: 'ZZ channel key'
    type: 'text'
    definition: @aql lower(${orders}.channel) ;;
  }
  @tag('policy:pii')
  dimension zz_channel_plain {
    model: ${orders}
    label: 'ZZ channel plain'
    type: 'text'
    definition: @aql ${orders}.channel ;;
  }
  dimension zz_channel_through {
    model: ${orders}
    label: 'ZZ channel through'
    type: 'text'
    definition: @aql ${orders}.zz_channel_key ;;
  }
  @tag('policy:pii')
  dimension zz_channel_constant {
    model: ${orders}
    label: 'ZZ channel constant'
    type: 'text'
    definition: @aql 'shop' ;;
  }
  @tag('policy:pii')
  dimension zz_channel_unfit {
    model: ${orders}
    label: 'ZZ channel unfit'
    type: 'text'
    definition: @aql ${orders}.channel ;;
  }
`;
const policy = tagPolicy("pii", "Identifies a single person.", {
  mask: "sha256",
  aggregates: "count_only",
});
const LISTED = ["channel", "order_id", "shipping_country_code"].map(
  (name) => `dimension:${orders}.${name}`,
);
const DATES = "dim_ecommerce_high_level__dates";
const COUNTRY = `${orders}.shipping_country_code`;
const TAGGED = [FIELD, PLAIN, THROUGH, CONSTANT, UNFIT, GONE].map(
  (field) => `dimension:${field}`,
);

let fixture: Awaited<ReturnType<typeof alertFixture>>;
let serving: AnfraFixture;
/** One value the dimension holds, as a caller would guess it. */
let real: string;

beforeAll(async () => {
  fixture = await alertFixture();
  serving = await startAnfraFixtureWithDefinitions(dataset, DEFINITIONS);
  // The rows a catalog sync writes: the dimension's own tag, no reads edge,
  // and no tag on the column it reads.
  await migrator.query(
    `insert into catalog_node (id, kind, layer, name, attrs, datasets)
     select id, 'dimension', 'semantic', split_part(id, '.', 2), '{}'::jsonb, array[$2]
       from unnest($1::text[]) as id`,
    [LISTED, dataset],
  );
  await migrator.query(
    `insert into catalog_node (id, kind, layer, name, attrs, datasets)
     select id, 'dimension', 'semantic', split_part(id, '.', 2),
       '{"policy_tags":["pii"],"type":"text","defined_in_dataset":true,"declared_in":["ecommerce_sales"]}'::jsonb,
       array[$2, $3]
       from unnest($1::text[]) as id`,
    [TAGGED, dataset, OTHER],
  );
  await migrator.query(
    `update catalog_node
        set attrs = attrs || '{"policy_tags":[],"policy_tags_unfit":["pii"]}'::jsonb
      where id = $1`,
    [`dimension:${UNFIT}`],
  );
  const [value] = (
    await ask(reader(), `explore { dimensions { c: ${FIELD} } }`)
  ).answer.result.records.flat();
  real = value as string;
}, 240_000);
afterAll(async () => {
  try {
    await migrator.query(
      "delete from catalog_node where id = any($1::text[])",
      [[...LISTED, ...TAGGED]],
    );
    serving.close();
  } finally {
    await fixture.close();
  }
});

const caller = (roles: string[]): Principal => ({
  kind: "person",
  id: `dimension-${roles.join("-")}-${randomUUID()}`,
  client_id: null,
  via: "api",
  roles,
  attributes: {},
});
const viewer = () => caller(["viewer"]);
const reader = () => caller(["viewer", "pii_reader"]);

/** A query service over this test's anfra, counting what it compiles and runs. */
function service() {
  const asked = { rows: 0, probes: 0 };
  const counted: SemanticEngine = {
    ...serving.engine,
    compile: (request) => {
      if (/^explore \{ dimensions \{ value: \S+ \} \}$/.test(request.aql))
        asked.probes += 1;
      return serving.engine.compile(request);
    },
  };
  const engine: SemanticEngine = eachRun(
    counted,
    (run, principal, request, onBatch) => {
      asked.rows += 1;
      return run(principal, request, onBatch);
    },
  );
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
    engine,
    limiter: createRateLimiter(pool, { limit: 1000, windowSeconds: 86400 }),
    publicBaseUrl: new URL(BASE),
    maskingKey: maskingKey("0f".repeat(32)),
    tagPolicies: () => Promise.resolve(new Map([[policy.tag, policy]])),
  });
  return { queries, asked };
}

async function ask(principal: Principal, aql: string, input?: QueryTransforms) {
  const { queries, asked } = service();
  const answer = await queries.queryDataset(principal, {
    dataset,
    aql,
    ...(input && { input }),
  });
  return { answer, asked };
}

/** What a viewer gets, and how many plans anfra ran to answer it. */
async function outcome(aql: string, input?: QueryTransforms) {
  const { queries, asked } = service();
  const got = await queries
    .queryDataset(viewer(), { dataset, aql, ...(input && { input }) })
    .then(
      (answer) => ({ rows: answer.result.records }),
      (error: unknown) => ({
        refused: error instanceof ServiceError ? error.code : String(error),
      }),
    );
  return { ...got, ran: asked.rows };
}

const count = `n: count(${orders}.order_id)`;

describe("a tagged dimension whose tag sits on no column", () => {
  // Each shape answers whether a guessed value exists, so each is refused for
  // the real value and for one that does not exist alike.
  it.each<[string, (value: string) => [string, QueryTransforms?]]>([
    [
      "a filter beside a count",
      (value) => [
        `explore { measures { ${count} } filters { ${FIELD} == '${value}' } }`,
      ],
    ],
    [
      "a filter on the rows of another field",
      (value) => [
        `explore { dimensions { s: ${COUNTRY} } filters { ${FIELD} == '${value}' } }`,
      ],
    ],
    [
      "a measure's own where",
      (value) => [
        `explore { measures { n: count(${orders}.order_id) | where(${FIELD} == '${value}') } }`,
      ],
    ],
    [
      "a dimension the query makes of it",
      (value) => [
        `dimension ${orders}.q = ${FIELD};\nexplore { measures { ${count} } filters { ${orders}.q == '${value}' } }`,
      ],
    ],
    [
      "a filter on a dimension made of it",
      (value) => [
        `explore { measures { ${count} } filters { ${THROUGH} == '${value}' } }`,
      ],
    ],
    [
      "a filter of the structured input",
      (value) => [
        `explore { measures { ${count} } }`,
        {
          filters: [{ field: FIELD, operator: "is", values: [value] }],
          conditions: [],
          sorts: [],
          dateDrills: [],
        },
      ],
    ],
  ])("refuses %s", async (_shape, query) => {
    for (const value of [real, "no-such-value"])
      expect(await outcome(...query(value))).toEqual({
        refused: "masked_field_filter",
        ran: 0,
      });
  });

  // A function's parameter may take the name of another model, so the text
  // names the dimension on a model that does not have it.
  it("holds it through a function the query declares", async () => {
    const through = (field: string) =>
      `function pick(${DATES}: model) = ${DATES}.${field};\n`;
    for (const value of [real, "no-such-value"])
      expect(
        await outcome(
          `${through("zz_channel_key")}explore { measures { ${count} } filters { pick(${orders}) == '${value}' } }`,
        ),
      ).toEqual({ refused: "masked_field_filter", ran: 0 });
    const selected = await outcome(
      `${through("zz_channel_plain")}explore { dimensions { c: pick(${orders}) } }`,
    );
    expect(selected).toEqual({
      rows: expect.arrayContaining([
        [expect.stringMatching(/^h_[0-9a-f]{16}$/)],
      ]) as unknown,
      ran: 1,
    });
    expect(JSON.stringify(selected)).not.toContain(real);
  });

  // The selected expression is refused before its filter is checked.
  it.each(["present", "absent"] as const)(
    "refuses the selected expression when also filtered on a %s value",
    async (example) => {
      const value = example === "present" ? real : "no-such-value";
      const aql = `explore { dimensions { c: ${FIELD} } measures { ${count} } filters { ${FIELD} == '${value}' } }`;
      expect(await outcome(aql)).toEqual({
        refused: "masked_field_use",
        ran: 0,
      });
    },
  );

  // As over a tagged column: a mask cannot be applied inside lower().
  it("refuses to select or count an expression over the hidden value", async () => {
    for (const aql of [
      `explore { dimensions { c: ${FIELD} } measures { ${count} } }`,
      `explore { measures { n: count_distinct(${FIELD}) } }`,
    ])
      expect(await outcome(aql)).toEqual({
        refused: "masked_field_use",
        ran: 0,
      });
  });

  it("shows a plain one as its mask does when it is selected", async () => {
    const { answer } = await ask(
      viewer(),
      `explore { dimensions { c: ${PLAIN} } measures { ${count} } }`,
    );
    expect(answer.masked_fields).toEqual([
      expect.objectContaining({ field: "c", tag: "pii", mask: "sha256" }),
    ]);
    expect(answer.result.records.length).toBeGreaterThan(0);
    for (const [value] of answer.result.records)
      expect(value).toMatch(/^h_[0-9a-f]{16}$/);
  });

  it("counts a plain one, as its tag's aggregates allow", async () => {
    const { answer } = await ask(
      viewer(),
      `explore { measures { n: count_distinct(${PLAIN}) } }`,
    );
    expect(Number(answer.result.records[0]?.[0])).toBeGreaterThan(0);
  });

  it("lets a reader who may unmask filter on it", async () => {
    const { answer } = await ask(
      reader(),
      `explore { measures { ${count} } filters { ${FIELD} == '${real}' } }`,
    );
    expect(Number(answer.result.records[0]?.[0])).toBeGreaterThan(0);
  });

  it("leaves a dataset that does not declare it alone", async () => {
    const { queries } = service();
    const answer = await queries.queryDataset(
      caller(["viewer", "finance_viewer"]),
      {
        dataset: OTHER,
        aql: `explore { dimensions { zz_channel_key: ${orders}.channel } }`,
      },
    );
    expect(answer.masked_fields).toBeUndefined();
  });

  it("refuses a sort on it", async () => {
    expect(
      await outcome(`explore { dimensions { c: ${FIELD} } }`, {
        filters: [],
        conditions: [],
        sorts: [{ field: "c", direction: "asc" }],
        dateDrills: [],
      }),
    ).toEqual({ refused: "masked_field_use", ran: 0 });
  });

  it("refuses one that reads no column the api can tell", async () => {
    expect(
      await outcome(
        `explore { measures { ${count} } filters { ${CONSTANT} == 'shop' } }`,
      ),
    ).toEqual({ refused: "masked_field_filter", ran: 0 });
  });

  it("denies one whose tag's mask does not fit, however it is named", async () => {
    for (const aql of [
      `explore { dimensions { c: ${UNFIT} } }`,
      `dimension ${orders}.q = ${UNFIT};\nexplore { dimensions { c: ${orders}.q } }`,
      `explore { measures { n: count(${UNFIT}) } }`,
    ])
      expect(await outcome(aql)).toEqual({
        refused: "masked_field_denied",
        ran: 0,
      });
  });

  // The caller's own AQL is what anfra refuses; a query it accepts is refused
  // all the same, as the api could not look up what the name stands for.
  it("answers a name anfra no longer serves with the query's own error", async () => {
    expect(await outcome(`explore { dimensions { c: ${GONE} } }`)).toEqual({
      refused: "invalid_query",
      ran: 0,
    });
    expect(
      await outcome(
        `explore { measures { ${count} } filters { ${COUNTRY} == 'zz_channel_gone' } }`,
      ),
    ).toEqual({ refused: "masked_field_filter", ran: 0 });
  });

  it("is no field of a dataset that does not declare it", async () => {
    const { queries, asked } = service();
    await expect(
      queries.queryDataset(caller(["viewer", "finance_viewer"]), {
        dataset: OTHER,
        aql: `explore { dimensions { c: ${FIELD} } }`,
      }),
    ).rejects.toMatchObject({ code: "invalid_query" });
    expect(asked.rows).toBe(0);
  });

  // A relation the catalog cannot name takes tags by column name. Placing the
  // dimension's tags on it must not make its other columns clear.
  it("keeps the tags by name of the relation it reads", async () => {
    const id = "dbt_column:zz_other_mart.shipping_country_code";
    await migrator.query(
      `insert into catalog_node (id, kind, layer, name, attrs, datasets)
       values ($1, 'dbt_column', 'mart', 'shipping_country_code', '{"policy_tags":["pii"]}'::jsonb, '{}')`,
      [id],
    );
    try {
      expect(
        await outcome(
          `explore { dimensions { c: ${PLAIN} } filters { ${COUNTRY} == 'DK' } }`,
        ),
      ).toEqual({ refused: "masked_field_filter", ran: 0 });
      // A tag whose mask does not fit that column denies it by name too.
      await migrator.query(
        `update catalog_node set attrs = attrs || '{"policy_tags_unfit":["pii"]}'::jsonb where id = $1`,
        [id],
      );
      expect(
        await outcome(`explore { dimensions { c: ${PLAIN}, s: ${COUNTRY} } }`),
      ).toEqual({ refused: "masked_field_denied", ran: 0 });
    } finally {
      await migrator.query("delete from catalog_node where id = $1", [id]);
    }
  });

  it("compiles it once for every query that names it, and for no other", async () => {
    const { queries, asked } = service();
    const run = (principal: Principal, aql: string) =>
      queries.queryDataset(principal, { dataset, aql });
    const plain = `explore { dimensions { c: ${PLAIN} } measures { ${count} } }`;
    await run(reader(), plain);
    await run(viewer(), `explore { measures { ${count} } }`);
    // The same word as an output's label is not the dimension.
    await run(
      viewer(),
      `explore { dimensions { zz_channel_key: ${orders}.channel } filters { ${orders}.channel == '${real}' } }`,
    );
    expect(asked.probes).toBe(0);
    await run(viewer(), plain);
    await run(viewer(), plain);
    await run(viewer(), `explore { measures { n: count_distinct(${PLAIN}) } }`);
    expect(asked.probes).toBe(1);
    // Another anfra process may serve another definition of it.
    queries.forgetDefinitions?.();
    await run(viewer(), plain);
    expect(asked.probes).toBe(2);
  });

  it("leaves a filter on another field alone", async () => {
    const { answer } = await ask(
      viewer(),
      `explore { measures { ${count} } filters { ${orders}.channel == '${real}' } }`,
    );
    expect(answer.masked_fields).toBeUndefined();
  });
});

describe("whether a query's text names a dimension", () => {
  const said = (text: string) =>
    namesDimension(text, "key", new Set(["key", "long_key"]));

  it.each([
    "explore { dimensions { c: orders.key } }",
    "explore { dimensions { orders.key } }",
    "orders . key",
    "other.key",
    "function pick(other: model) = other.key;",
    "orders./* c */key",
    'orders."key"',
    "{ key: orders.channel } filters { key == 'x' }",
    "explore { dimensions { orders.key: 1 } }",
    "f(key: 1)",
    "{ key::text }",
    "where(key is 'x')",
    "notkey_key",
    "notkey",
    "key",
  ])("counts %s", (text) => {
    expect(said(text)).toBe(true);
  });

  it.each([
    "orders.long_key",
    "explore { dimensions { key: orders.channel } }",
    "explore { dimensions { a: orders.a, key : orders.channel } }",
    "orders.keys",
  ])("leaves %s", (text) => {
    expect(said(text)).toBe(false);
  });
});
