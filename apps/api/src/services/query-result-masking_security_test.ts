import { DEFAULT_UI } from "./ui.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { alertFixture } from "../../test/alerts-fixture.js";
import {
  fixtureSemanticDigest,
  warmAnfraFixture,
} from "../../test/anfra-fixture.js";
import {
  authorizer,
  BASE,
  migrator,
  pool,
} from "../../test/service-account.js";
import type { Principal } from "../access/principal.js";
import type { SemanticEngine } from "../semantic/engine.js";
import { maskingKey, tagPolicy } from "./masking.js";
import { createQueryService } from "./query.js";
import { createQueryResultStore } from "./query-results-store.js";
import { createRateLimiter } from "./rate-limit.js";

// Spec decision 5, stored results and CSV links, on real Postgres, Cerbos and
// anfra: a stored answer keeps the tags it was decided with, and every page
// and CSV read decides them again for its reader. A tag the answer shows in
// the clear that is masked for the reader now refuses the read. Stored values
// are never masked again, so a reader with more rights still gets the masked
// values the answer was stored with.
const dataset = "ecommerce_sales";
const orders = "fct_orders_base__orders";
const TAGGED = `dbt_column:${orders}.customer_id`;
const COUNTRY = `dbt_column:${orders}.shipping_country_code`;
// A field and a column a sync adds without a tag.
const UNTAGGED = [
  `dimension:${orders}.untagged_note`,
  `dbt_column:${orders}.untagged_note`,
];
const DIMENSIONS = ["shipping_country_code", "customer_id", "order_id"].map(
  (name) => `dimension:${orders}.${name}`,
);
const key = maskingKey("1e".repeat(32));
const sha256 = tagPolicy(
  "pii",
  "Identifies or contacts a single person, alone or with other columns.",
  { mask: "sha256", aggregates: "count_only" },
);

let fixture: Awaited<ReturnType<typeof alertFixture>>;
let engine: SemanticEngine;
beforeAll(async () => {
  fixture = await alertFixture();
  engine = (await warmAnfraFixture()).engine;
  await migrator.query(
    "update catalog_node set attrs=jsonb_set(attrs,'{row_scoped}','false'::jsonb) where id=$1",
    [`dataset:${dataset}`],
  );
  await migrator.query(
    `insert into catalog_node (id, kind, layer, name, attrs, datasets)
     values ($1, 'dbt_column', 'mart', 'customer_id', '{"policy_tags":["pii"]}'::jsonb, array[$2])`,
    [TAGGED, dataset],
  );
  await migrator.query(
    `insert into catalog_node (id, kind, layer, name, attrs, datasets)
     select id, 'dimension', 'semantic', split_part(id, '.', 2), '{}'::jsonb, array[$2]
       from unnest($1::text[]) as id`,
    [DIMENSIONS, dataset],
  );
}, 180_000);
afterAll(async () => {
  await migrator.query("delete from catalog_node where id = any($1::text[])", [
    [TAGGED, COUNTRY, ...DIMENSIONS, ...UNTAGGED],
  ]);
  await fixture.close();
});

function services() {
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
    authorizer,
    audit: fixture.audit,
    engine,
    limiter: createRateLimiter(pool, { limit: 1000, windowSeconds: 86400 }),
    publicBaseUrl: new URL(BASE),
    maskingKey: key,
    tagPolicies: () => Promise.resolve(new Map([[sha256.tag, sha256]])),
  });
}

// One person, whose roles change between the query and the read.
const person = (id: string, roles: string[]): Principal => ({
  kind: "person",
  id,
  client_id: null,
  via: "api",
  roles,
  attributes: {},
});
const someone = () => `stored-masking-${String(Math.random()).slice(2)}`;
const byCustomer = `explore { dimensions { c: ${orders}.customer_id } measures { n: count(${orders}.order_id) } }`;
const byCountry = `explore { dimensions { k: ${orders}.shipping_country_code } measures { n: count(${orders}.order_id) } }`;
const hashed = (value: unknown) =>
  value === null ||
  (typeof value === "string" && /^h_[0-9a-f]{16}$/.test(value));
const refusal = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: unknown) => error,
  );
const csv = async (iterable: AsyncIterable<Uint8Array>) => {
  const chunks: string[] = [];
  for await (const chunk of iterable)
    chunks.push(Buffer.from(chunk).toString("utf8"));
  return chunks.join("");
};
const reads = async (id: string, action: string) =>
  (
    await migrator.query<{
      decision: string;
      status: string;
      reason: string | null;
      after: unknown;
    }>(
      "select decision, status, reason, after from audit_event where principal_id = $1 and action = $2 and resource_kind = 'query_result' order by id",
      [id, action],
    )
  ).rows;

describe("a stored answer", () => {
  it("keeps the masking decision it was stored with", async () => {
    const queries = services();
    const id = someone();
    const answer = await queries.queryDataset(
      person(id, ["viewer", "pii_reader"]),
      { dataset, aql: byCustomer },
    );
    const stored = await migrator.query<{
      masking: { unmasked: string[]; masked: string[]; catalog: string };
      columns: { name: string; unmasked_tags?: string[] }[];
    }>("select masking, columns from query_result where id = $1", [
      answer.result_id,
    ]);
    expect(stored.rows[0]?.masking).toMatchObject({
      unmasked: ["pii"],
      masked: [],
      catalog: expect.stringMatching(/^[a-f0-9]{64}$/) as unknown,
    });
    expect(
      stored.rows[0]?.columns.find((column) => column.name === "c"),
    ).toMatchObject({ unmasked_tags: ["pii"] });
  });

  it("refuses a page and a CSV when a tag it shows in the clear is masked for the reader now", async () => {
    const queries = services();
    const id = someone();
    const answer = await queries.queryDataset(
      person(id, ["viewer", "pii_reader"]),
      { dataset, aql: byCustomer, page_size: 2 },
    );
    expect(answer.masked_fields).toBeUndefined();
    expect(answer.next_cursor).not.toBeNull();
    // The person loses pii_reader before reading the rest.
    const now = person(id, ["viewer"]);
    const expected = {
      status: 403,
      code: "stored_result_masking_changed",
      field: "c",
      value: "pii",
      suggestion: expect.stringContaining("Run the query again") as unknown,
    };
    expect(
      await refusal(
        queries.readQueryPage(now, answer.result_id, {
          cursor: answer.next_cursor ?? undefined,
          page_size: 2,
        }),
      ),
    ).toMatchObject(expected);
    expect(
      await refusal(queries.downloadQueryResult(now, answer.result_id)),
    ).toMatchObject(expected);
    // Each refused read is audited with the reader's decision.
    for (const action of ["read_query_result", "download_query_result"])
      expect(await reads(id, action)).toEqual([
        {
          decision: "deny",
          status: "stored_result_masking_changed",
          reason: "stored_result_masking_changed",
          after: { unmasked: [], masked: ["pii"] },
        },
      ]);
    // The same reader with the tag back reads it again.
    const again = await queries.readQueryPage(
      person(id, ["viewer", "pii_reader"]),
      answer.result_id,
      { page_size: 2 },
    );
    expect(again.result.records.some(([value]) => !hashed(value))).toBe(true);
  });

  it("gives a reader with more rights the masked values it was stored with", async () => {
    const queries = services();
    const id = someone();
    const answer = await queries.queryDataset(person(id, ["viewer"]), {
      dataset,
      aql: byCustomer,
      limit: 5000,
    });
    expect(answer.masked_fields?.map((each) => each.tag)).toEqual(["pii"]);
    // The person gains pii_reader: the stored hashes stay hashes.
    const now = person(id, ["viewer", "pii_reader"]);
    const page = await queries.readQueryPage(now, answer.result_id, {
      page_size: 1000,
    });
    expect(page.masked_fields?.map((each) => each.tag)).toEqual(["pii"]);
    expect(page.result.records.length).toBeGreaterThan(0);
    for (const [value] of page.result.records) expect(hashed(value)).toBe(true);
    const lines = (
      await csv(await queries.downloadQueryResult(now, answer.result_id))
    )
      .trim()
      .split("\r\n");
    expect(lines[0]).toBe("c,n");
    for (const line of lines.slice(1))
      expect(line).toMatch(/^(h_[0-9a-f]{16})?,\d+$/);
    // The reads record that the reader saw pii masked and nothing in the clear.
    for (const action of ["read_query_result", "download_query_result"])
      expect(
        (await reads(id, action)).map(({ decision, after }) => ({
          decision,
          after,
        })),
      ).toEqual([
        { decision: "allow", after: { unmasked: [], masked: ["pii"] } },
      ]);
  });

  it("decides every tag again once the catalog's tags changed after it was stored", async () => {
    const queries = services();
    const id = someone();
    const answer = await queries.queryDataset(person(id, ["viewer"]), {
      dataset,
      aql: byCountry,
    });
    expect(answer.masked_fields).toBeUndefined();
    // A sync tags the country column the stored answer shows in the clear.
    await migrator.query(
      `insert into catalog_node (id, kind, layer, name, attrs, datasets)
       values ($1, 'dbt_column', 'mart', 'shipping_country_code', '{"policy_tags":["pii"]}'::jsonb, array[$2])`,
      [COUNTRY, dataset],
    );
    try {
      expect(
        await refusal(
          queries.readQueryPage(person(id, ["viewer"]), answer.result_id, {}),
        ),
      ).toMatchObject({
        status: 403,
        code: "stored_result_masking_changed",
        field: "result_id",
        value: "pii",
      });
      // Someone who may unmask the tag still reads it.
      const read = await queries.readQueryPage(
        person(id, ["viewer", "pii_reader"]),
        answer.result_id,
        {},
      );
      expect(read.result.records.length).toBeGreaterThan(0);
    } finally {
      await migrator.query("delete from catalog_node where id = $1", [COUNTRY]);
    }
  });

  it("decides every tag again once a tag's round step changed after it was stored", async () => {
    const node = "policy_tag:pii";
    const attrs = (step: number) =>
      JSON.stringify({
        name: "pii",
        description: "A fixture tag.",
        applies_when: "At the source.",
        examples: ["email"],
        mask: "round",
        aggregates: "allowed",
        round_step: step,
      });
    const prior = await migrator.query<{ attrs: unknown }>(
      "select attrs from catalog_node where id = $1",
      [node],
    );
    await migrator.query(
      `insert into catalog_node (id, kind, layer, name, description, attrs)
       values ($1, 'policy_tag', 'semantic', 'pii', 'A fixture tag.', $2::jsonb)
       on conflict (id) do update set attrs = excluded.attrs`,
      [node, attrs(10)],
    );
    try {
      const queries = services();
      const id = someone();
      const answer = await queries.queryDataset(person(id, ["viewer"]), {
        dataset,
        aql: byCustomer,
      });
      // Read under the step it was stored with: still read.
      await expect(
        queries.readQueryPage(person(id, ["viewer"]), answer.result_id, {}),
      ).resolves.toBeDefined();
      // Only the step changes: the values stored were rounded to the old one.
      await migrator.query(
        "update catalog_node set attrs = $2::jsonb where id = $1",
        [node, attrs(100)],
      );
      expect(
        await refusal(
          queries.readQueryPage(person(id, ["viewer"]), answer.result_id, {}),
        ),
      ).toMatchObject({
        status: 403,
        code: "stored_result_masking_changed",
        field: "result_id",
      });
    } finally {
      if (prior.rows[0])
        await migrator.query(
          "update catalog_node set attrs = $2::jsonb where id = $1",
          [node, JSON.stringify(prior.rows[0].attrs)],
        );
      else
        await migrator.query("delete from catalog_node where id = $1", [node]);
    }
  });

  it("is still read after a sync that adds only an untagged field and column", async () => {
    const queries = services();
    const id = someone();
    const answer = await queries.queryDataset(person(id, ["viewer"]), {
      dataset,
      aql: byCountry,
    });
    await migrator.query(
      `insert into catalog_node (id, kind, layer, name, attrs, datasets)
       values ($1, 'dimension', 'semantic', 'untagged_note', '{}'::jsonb, array[$3]),
              ($2, 'dbt_column', 'mart', 'untagged_note', '{"policy_tags":[]}'::jsonb, array[$3])`,
      [...UNTAGGED, dataset],
    );
    try {
      // pii stays masked for the reader, but no tag moved: the read passes.
      const read = await queries.readQueryPage(
        person(id, ["viewer"]),
        answer.result_id,
        {},
      );
      expect(read.result.records.length).toBeGreaterThan(0);
    } finally {
      await migrator.query(
        "delete from catalog_node where id = any($1::text[])",
        [UNTAGGED],
      );
    }
  });

  it("decides every tag again once a tag moved to another column", async () => {
    const queries = services();
    const id = someone();
    const answer = await queries.queryDataset(person(id, ["viewer"]), {
      dataset,
      aql: byCountry,
    });
    expect(answer.masked_fields).toBeUndefined();
    // A sync moves pii from the customer to the country column: the catalog
    // holds the same tags, placed differently.
    await migrator.query(
      `update catalog_node set attrs = '{"policy_tags":[]}'::jsonb where id = $1`,
      [TAGGED],
    );
    await migrator.query(
      `insert into catalog_node (id, kind, layer, name, attrs, datasets)
       values ($1, 'dbt_column', 'mart', 'shipping_country_code', '{"policy_tags":["pii"]}'::jsonb, array[$2])`,
      [COUNTRY, dataset],
    );
    try {
      expect(
        await refusal(
          queries.readQueryPage(person(id, ["viewer"]), answer.result_id, {}),
        ),
      ).toMatchObject({
        status: 403,
        code: "stored_result_masking_changed",
        field: "result_id",
        value: "pii",
      });
    } finally {
      await migrator.query("delete from catalog_node where id = $1", [COUNTRY]);
      await migrator.query(
        `update catalog_node set attrs = '{"policy_tags":["pii"]}'::jsonb where id = $1`,
        [TAGGED],
      );
    }
  });

  it("is refused when Cerbos cannot decide the tags, never read in the clear", async () => {
    const queries = services();
    const id = someone();
    const answer = await queries.queryDataset(
      person(id, ["viewer", "pii_reader"]),
      { dataset, aql: byCustomer },
    );
    const broken = createQueryService({
      ui: DEFAULT_UI,
      pool,
      results: createQueryResultStore(pool),
      catalog: {
        ...fixture.datasets,
        semanticSourceDigest: fixtureSemanticDigest(),
        rowRules: () => [],
        rowJoins: () => [],
      },
      authorizer: {
        ...authorizer,
        authorize: (principal, action, resources) =>
          resources.some((resource) => resource.kind === "policy_tag")
            ? Promise.reject(new Error("Cerbos is down"))
            : authorizer.authorize(principal, action, resources),
      },
      audit: fixture.audit,
      engine,
      limiter: createRateLimiter(pool, { limit: 1000, windowSeconds: 86400 }),
      publicBaseUrl: new URL(BASE),
      maskingKey: key,
      tagPolicies: () => Promise.resolve(new Map([[sha256.tag, sha256]])),
    });
    expect(
      await refusal(
        broken.readQueryPage(
          person(id, ["viewer", "pii_reader"]),
          answer.result_id,
          {},
        ),
      ),
    ).toMatchObject({ code: "unavailable" });
  });
});
