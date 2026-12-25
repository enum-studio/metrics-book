import { eachRun } from "../../test/engine-runs.js";
import { DEFAULT_UI } from "./ui.js";
import { randomUUID } from "node:crypto";
import type pg from "pg";
import {
  breakdownAql,
  figureAql,
  HOME_TILE_VIEW,
  scalarAql,
  seriesAql,
  tableColumnsQuery,
  tableTotalQuery,
} from "@metrics-book/charts/page-queries";
import {
  type TableBreakdown,
  tableBreakdownQueries,
  tablePartsWhole,
} from "@metrics-book/charts/table-breakdown";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
} from "vitest";
import { alertFixture } from "../../test/alerts-fixture.js";
import {
  catalogColumn,
  catalogModel,
  type ColumnTags,
  FIXTURE_COLUMNS,
  serveFlaggedRun,
  switchDuringQuery,
} from "../../test/lineage-flags.js";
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
import {
  CompiledColumnsChanged,
  type SemanticEngine,
} from "../semantic/engine.js";
import { RunnableSql } from "../semantic/runnable-sql.js";
import type { QueryTransforms } from "../semantic/query-input.js";
import {
  maskCell,
  maskingKey,
  MASKS,
  tagPolicy,
  type TagPolicy,
} from "./masking.js";
import {
  createQueryService,
  openPrepaidRead,
  wholeAnswersHeld,
} from "./query.js";
import { type AnswerFlights, answerFlights } from "./answer-flights.js";
import { auditRequestOf, ServiceError } from "./service-error.js";
import { answerApart, MeasuresApart } from "./apart-answer.js";
import { readRunsInForce, RUNS_IN_FORCE } from "./lineage-flags.js";
import { requestMasking } from "./query-masking.js";
import { narrowMasking } from "./narrow-masking.js";
import type { RowRule } from "./row-scope.js";
import { createQueryResultStore } from "./query-results-store.js";
import { type QueryAnswerCache, queryAnswerCache } from "./query-answers.js";
import { keptAnswerStore, type KeptAnswerStore } from "./kept-answer-store.js";
import { createRateLimiter } from "./rate-limit.js";
import {
  compiledSqlCache,
  type CompiledRecheck,
  type CompiledSql,
  type KeptSql,
} from "./compiled-sql.js";
import { sharedCompiledSql } from "./compiled-sql-store.js";
import { createLogger } from "../log.js";
import {
  type AnswerWarmUp,
  createAnswerWarmUp,
  observing,
  warmPrincipal,
} from "./answer-warm-up.js";
import {
  createMetricValuesService,
  type ValuesQueries,
} from "./metric-values.js";
import { createHomeReads } from "./visit-queries.js";

// Spec decisions 3, 4 and 6 on real Postgres, Cerbos and anfra: the caller
// who may not unmask `pii` gets keyed hashes in every batch, page and CSV,
// the reader and the admin get real values, the audit row says which, and a
// plan that uses the field where its mask does not hold requests no rows.
const dataset = "ecommerce_sales";
const orders = "fct_orders_base__orders";
const TAGGED = `dbt_column:${orders}.customer_id`;
// The catalog lists every dimension the tests read, as the sync does: a field
// the catalog does not list takes every tag of its model.
const DIMENSIONS = [
  "shipping_country_code",
  "customer_id",
  "order_id",
  "order_created_date",
  "order_created_timestamp",
  "order_total_incl_vat_eur",
].map((name) => `dimension:${orders}.${name}`);
const key = maskingKey("0f".repeat(32));
const pii = (attrs: Record<string, unknown>) =>
  tagPolicy(
    "pii",
    "Identifies or contacts a single person, alone or with other columns.",
    attrs,
  );
const sha256 = pii({ mask: "sha256", aggregates: "count_only" });

let fixture: Awaited<ReturnType<typeof alertFixture>>;
let engine: SemanticEngine;
beforeAll(async () => {
  fixture = await alertFixture();
  engine = (await warmAnfraFixture()).engine;
  await migrator.query(
    "update catalog_node set attrs=jsonb_set(attrs,'{row_scoped}','false'::jsonb) where id=$1",
    [`dataset:${dataset}`],
  );
  // The tag the catalog sync publishes on the mart column, after inheritance.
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
    [TAGGED, ...DIMENSIONS],
  ]);
  await fixture.close();
});

// `others` add fixture policies; `catalog` reads every policy from its
// policy_tag node, as production does.
function services(
  policy: TagPolicy = sha256,
  others: TagPolicy[] = [],
  catalog = false,
  // Fix 3h: compile this AQL in place of the caller's, as a reviewed
  // definition in git that calls a passthrough function would.
  compileAs?: string,
  // The engine the service calls, as a test wraps it (switchDuringQuery).
  inner: SemanticEngine = engine,
  // Kept answers. Off unless a case is about them, so every other case
  // counts what anfra runs for each request.
  queryAnswers: QueryAnswerCache = queryAnswerCache({ bytes: 0 }),
  // The reader's row rules, none unless a case is about them.
  rowRules: (dataset: string) => readonly RowRule[] = () => [],
  fixedCalendarSource = false,
  // Compiled SQL, kept in this "process" only unless a case shares it.
  compiledSql?: CompiledSql,
  // The clock the kept answers' UTC day is read from.
  now?: () => number,
  // Kept answers in Postgres, across a restart: none unless a case is about them.
  keptAnswers?: KeptAnswerStore,
  // The reads in flight that readers join; the service's own unless a case
  // watches them.
  flights?: AnswerFlights,
) {
  const asked = { rows: 0, compiles: 0 };
  const counted: SemanticEngine = {
    ...eachRun(inner, (run, principal, input, onBatch) => {
      asked.rows++;
      return run(principal, input, onBatch);
    }),
    compile: (input) => {
      asked.compiles++;
      return inner.compile(compileAs ? { ...input, aql: compileAs } : input);
    },
  };
  const queries = createQueryService({
    ui: DEFAULT_UI,
    pool,
    results: createQueryResultStore(pool),
    catalog: {
      ...fixture.datasets,
      semanticSourceDigest: fixtureSemanticDigest(),
      fixedCalendarSource,
      rowRules,
      rowJoins: () => [],
    },
    authorizer,
    audit: fixture.audit,
    engine: counted,
    limiter: createRateLimiter(pool, { limit: 1000, windowSeconds: 86400 }),
    publicBaseUrl: new URL(BASE),
    maskingKey: key,
    queryAnswers,
    ...(compiledSql && { compiledSql }),
    ...(now && { now }),
    ...(keptAnswers && { keptAnswers }),
    ...(flights && { answerFlights: flights }),
    ...(!catalog && {
      tagPolicies: () =>
        Promise.resolve(
          new Map([policy, ...others].map((each) => [each.tag, each])),
        ),
    }),
  });
  return { queries, asked };
}

const caller = (
  roles: string[],
  kind: Principal["kind"] = "person",
): Principal => ({
  kind,
  id: `masking-${kind}-${roles.join("-")}-${String(Math.random()).slice(2)}`,
  client_id: null,
  via: "api",
  roles,
  attributes: {},
});
const viewer = () => caller(["viewer"]);
const reader = () => caller(["viewer", "pii_reader"]);
const admin = () => caller(["admin"]);

const byCustomer = `explore { dimensions { c: ${orders}.customer_id } measures { n: count(${orders}.order_id) } }`;
const sorted = (records: readonly unknown[][]) =>
  records.map((row) => JSON.stringify(row)).sort();
const masking = async (requestId: string) =>
  (
    await migrator.query<{ after: unknown; status: string }>(
      "select after, status from audit_event where request_id = $1 and action = 'query' and after is not null",
      [requestId],
    )
  ).rows;

/**
 * Every row of one answer, across its pages, each page masked as the first:
 * a limit or one page would keep a different subset each run.
 */
async function everyRow(
  queries: ReturnType<typeof services>["queries"],
  principal: Principal,
  aql: string,
) {
  const first = await queries.queryDataset(principal, {
    dataset,
    aql,
    limit: 10_000,
    page_size: 1000,
  });
  const records = [...first.result.records];
  for (let cursor = first.next_cursor; cursor !== null;) {
    const next = await queries.readQueryPage(principal, first.result_id, {
      cursor,
      page_size: 1000,
    });
    expect(next.masked_fields).toEqual(first.masked_fields);
    records.push(...next.result.records);
    cursor = next.next_cursor;
  }
  expect(first.has_more).toBe(false);
  expect(records).toHaveLength(first.total_rows);
  return { first, records };
}

// Spec 2026-11-28 decision 5: a note's narrow is masked as a query masks its
// dimension, and a row rule on a masked column is refused on both paths.
describe("a note's narrow on a masked dimension", () => {
  const field = `${orders}.customer_id`;
  const DIMENSION = `dimension:${field}`;
  // The sync tags a dimension with what it reads (catalog/policy_tags.py).
  const tagged = async (run: () => Promise<void>) => {
    await migrator.query(
      `update catalog_node set attrs = '{"policy_tags":["pii"]}'::jsonb where id = $1`,
      [DIMENSION],
    );
    try {
      await run();
    } finally {
      await migrator.query(
        "update catalog_node set attrs = '{}'::jsonb where id = $1",
        [DIMENSION],
      );
    }
  };
  // A decision depends on the principal and the named fields, never on a
  // value, so each principal is decided once and every value is masked
  // through that one decision.
  const narrowerFor = async (principal: Principal) => {
    const masking = await narrowMasking(
      {
        db: pool,
        authorizer,
        policies: () => Promise.resolve(new Map([[sha256.tag, sha256]])),
        key,
      },
      principal,
      new Map([[field, [field]]]),
    );
    if (masking === null) throw new Error("Expected a masking decision");
    return (value: string | null) =>
      value === null ? null : masking.apply({ [field]: value }).narrow[field];
  };

  it("masks every value as the query shows it under the same key", async () => {
    await tagged(async () => {
      const { queries } = services();
      const real = await everyRow(queries, reader(), byCustomer);
      const masked = await everyRow(queries, viewer(), byCustomer);
      expect(real.records.length).toBeGreaterThan(10);
      const plain = await narrowerFor(viewer());
      const narrowed = real.records.map(([value, count]) => [
        plain(value as string | null),
        count,
      ]);
      // Every customer a note could name reads as the chart's value.
      expect(sorted(narrowed)).toEqual(sorted(masked.records));
      const [first] = real.records;
      const unmasked = await narrowerFor(reader());
      expect(unmasked(first?.[0] as string)).toBe(first?.[0]);
    });
  });

  it("masks a narrow on a dimension whose column only the served run tags, before the catalog sync, as a query on it is masked", async () => {
    const country = `${orders}.shipping_country_code`;
    const COUNTRY = `dbt_column:${country}`;
    const byCountry = `explore { dimensions { s: ${country} } measures { n: count(${orders}.order_id) } }`;
    const narrowed = async (principal: Principal, value: string) => {
      const decided = await narrowMasking(
        {
          db: pool,
          authorizer,
          policies: () => Promise.resolve(new Map([[sha256.tag, sha256]])),
          key,
        },
        principal,
        new Map([[country, [country]]]),
      );
      if (decided === null) throw new Error("Expected a masking decision");
      return decided.apply({ [country]: value });
    };
    // The dimension reads the column, as the sync records it; the column's
    // node carries no tag.
    const added = await migrator.query(
      `insert into catalog_node (id, kind, layer, name, attrs, datasets)
       values ($1, 'dbt_column', 'mart', 'shipping_country_code', '{}'::jsonb, array[$2])
       on conflict (id) do nothing returning id`,
      [COUNTRY, dataset],
    );
    await migrator.query(
      "insert into catalog_edge (child_id, parent_id, level, edge_type) values ($1, $2, 'column', 'reads')",
      [`dimension:${country}`, COUNTRY],
    );
    try {
      // Untagged everywhere: the narrow is shown as written.
      expect((await narrowed(viewer(), "DK")).narrow).toEqual({
        [country]: "DK",
      });
      const served = await serveFlaggedRun(
        migrator,
        {},
        { columns: { [COUNTRY]: { tags: ["pii"] } } },
      );
      try {
        const shown = await migrator.query(
          "select 1 from catalog_node where id = any($1::text[]) and attrs ? 'policy_tags'",
          [[COUNTRY, `dimension:${country}`]],
        );
        expect(shown.rows).toEqual([]);
        const { queries } = services();
        const real = await everyRow(queries, reader(), byCountry);
        const masked = await everyRow(queries, viewer(), byCountry);
        expect(masked.first.masked_fields).toEqual([
          expect.objectContaining({ field: "s", tag: "pii", mask: "sha256" }),
        ]);
        const plain = viewer();
        const rows = [];
        for (const [value, count] of real.records) {
          if (typeof value !== "string") {
            rows.push([value, count]);
            continue;
          }
          const each = await narrowed(plain, value);
          expect(each.masked_fields).toEqual([
            {
              field: `narrow.${country}`,
              tag: "pii",
              mask: "sha256",
              semantic_field: country,
            },
          ]);
          rows.push([each.narrow[country], count]);
        }
        expect(sorted(rows)).toEqual(sorted(masked.records));
        const [first] = real.records.filter(
          ([value]) => typeof value === "string",
        );
        expect(
          (await narrowed(reader(), first?.[0] as string)).narrow[country],
        ).toBe(first?.[0]);
      } finally {
        await served.drop();
      }
    } finally {
      await migrator.query(
        "delete from catalog_edge where parent_id = $1 and child_id = $2",
        [COUNTRY, `dimension:${country}`],
      );
      if (added.rows.length > 0)
        await migrator.query("delete from catalog_node where id = $1", [
          COUNTRY,
        ]);
    }
  });

  it("hashes no value the caller chooses: a literal over a tagged model is refused, one that reads none is itself (L2)", async () => {
    // Why a narrow on a key masked for its writer is refused (actions.ts):
    // a query gives no keyed hash of a chosen value, so a stored narrow
    // read back masked would be a dictionary oracle no query offers.
    await tagged(async () => {
      const chosen = "customer-guess-0001";
      const { queries } = services();
      // Refused once the answer's header names the aggregate, before any
      // row is kept.
      for (const aql of [
        `explore { measures { g: min(${orders}, '${chosen}') } }`,
        `explore { dimensions { k: ${orders}.shipping_country_code } measures { g: min(${orders}, '${chosen}') } }`,
      ])
        expect(
          await refusal(queries.queryDataset(viewer(), { dataset, aql })),
        ).toMatchObject({
          status: 403,
          code: "masked_field_use",
          value: "pii",
        });
      const free = await queries.queryDataset(viewer(), {
        dataset,
        aql: `explore { measures { g: '${chosen}' } }`,
      });
      expect(free.masked_fields).toBeUndefined();
      expect(free.result.records).toEqual([[chosen]]);
    });
  });

  it("refuses a query whose row rule filters on a masked column, as the narrow read refuses it, and applies it for a reader who may unmask", async () => {
    await tagged(async () => {
      // One real customer, read before the dataset is row scoped.
      const real = await everyRow(services().queries, reader(), byCustomer);
      const customer = real.records.find(([value]) => value !== null)?.[0];
      if (typeof customer !== "string") throw new Error("No customer");
      await migrator.query(
        "update catalog_node set attrs = attrs || jsonb_build_object('row_scoped', true, 'semantic_source_digest', $2::text) where id = $1",
        [`dataset:${dataset}`, fixtureSemanticDigest()],
      );
      try {
        const rule: RowRule = {
          field,
          attribute: "customers",
          table: `marts.${orders}`,
          column: "customer_id",
        };
        const { queries } = services(
          sha256,
          [],
          false,
          undefined,
          engine,
          undefined,
          (name) => (name === dataset ? [rule] : []),
        );
        const limited = (roles: string[], customers: string[]): Principal => ({
          ...caller(roles),
          attributes: { customers },
        });
        const aql = `explore { dimensions { k: ${orders}.shipping_country_code } measures { n: count(${orders}.order_id) } }`;
        for (const customers of [[customer], ["no-such-customer"]])
          expect(
            await refusal(
              queries.queryDataset(limited(["viewer"], customers), {
                dataset,
                aql,
              }),
            ),
          ).toMatchObject({
            status: 403,
            code: "masked_field_filter",
            value: "pii",
          });
        const allowed = await queries.queryDataset(
          limited(["viewer", "pii_reader"], [customer]),
          { dataset, aql },
        );
        expect(allowed.result.records.length).toBeGreaterThan(0);
      } finally {
        await migrator.query(
          "update catalog_node set attrs = attrs || '{\"row_scoped\":false}'::jsonb where id = $1",
          [`dataset:${dataset}`],
        );
      }
    });
  });
});

describe("a query answer", () => {
  it("gives a viewer keyed hashes and masked_fields, and the reader and admin real values", async () => {
    const { queries } = services();
    const real = await everyRow(queries, admin(), byCustomer);
    const unmasked = await everyRow(queries, reader(), byCustomer);
    const masked = await everyRow(queries, viewer(), byCustomer);
    expect(real.records.length).toBeGreaterThan(10);
    expect(real.first.masked_fields).toBeUndefined();
    expect(unmasked.first.masked_fields).toBeUndefined();
    expect(sorted(unmasked.records)).toEqual(sorted(real.records));
    expect(masked.first.masked_fields).toEqual([
      {
        field: "c",
        tag: "pii",
        mask: "sha256",
        semantic_field: `${orders}.customer_id`,
      },
    ]);
    expect(masked.first.columns[0]).toMatchObject({ semantic_type: "text" });
    expect(
      masked.records.every(
        ([value]) =>
          value === null ||
          (typeof value === "string" && /^h_[0-9a-f]{16}$/.test(value)),
      ),
    ).toBe(true);
    expect(sorted(masked.records)).toEqual(
      sorted(
        real.records.map(([value, count]) => [
          maskCell(value as string | null, sha256, "text", key),
          count,
        ]),
      ),
    );
  });

  // libpg-query cuts a name over 63 bytes and DuckDB keeps it whole: the
  // answer is masked under the name the caller wrote.
  it("masks a field named with more than 63 bytes", async () => {
    const long = `customer_of_the_order_as_the_shop_recorded_it_when_the_order_was_placed`;
    expect(Buffer.byteLength(long)).toBeGreaterThan(63);
    const aql = `explore { dimensions { ${long}: ${orders}.customer_id } measures { n: count(${orders}.order_id) } }`;
    const { queries } = services();
    const real = await everyRow(queries, reader(), aql);
    const masked = await everyRow(queries, viewer(), aql);
    expect(real.first.masked_fields).toBeUndefined();
    expect(masked.first.masked_fields).toEqual([
      {
        field: long,
        tag: "pii",
        mask: "sha256",
        semantic_field: `${orders}.customer_id`,
      },
    ]);
    expect(sorted(masked.records)).toEqual(
      sorted(
        real.records.map(([value, count]) => [
          maskCell(value as string | null, sha256, "text", key),
          count,
        ]),
      ),
    );
    // A count under count_only, as a metric of that length reads it.
    const counted = await everyRow(
      queries,
      viewer(),
      `explore { measures { ${long}: count(${orders}.customer_id) } }`,
    );
    expect(counted.first.masked_fields).toBeUndefined();
    expect(counted.records).toHaveLength(1);
  });

  // anfra 0.24.0 describes an unaliased model field as a model field
  // (adhoc false, modelId set, bare fieldName); 0.22.0 called it ad hoc.
  // Every other case aliases its fields, so these guard the bare form.
  it("masks an unaliased dimension", async () => {
    const { queries } = services();
    const aql = `explore { dimensions { ${orders}.customer_id } measures { n: count(${orders}.order_id) } }`;
    // Both answers whole: the query has no order, so the first pages of two
    // asks can hold different customers.
    const real = await everyRow(queries, reader(), aql);
    const masked = await everyRow(queries, viewer(), aql);
    expect(real.first.masked_fields).toBeUndefined();
    expect(masked.records.length).toBeGreaterThan(10);
    expect(masked.records).toHaveLength(real.records.length);
    expect(masked.first.masked_fields).toEqual([
      {
        field: `${orders}->customer_id`,
        tag: "pii",
        mask: "sha256",
        semantic_field: `${orders}.customer_id`,
      },
    ]);
    expect(sorted(masked.records)).toEqual(
      sorted(
        real.records.map(([value, count]) => [
          maskCell(value as string | null, sha256, "text", key),
          count,
        ]),
      ),
    );
  });

  it("holds a tagged unaliased model measure to its aggregates", async () => {
    await withNodes(
      [ordersModel({ total_order_value_incl_vat: ["fix3a_pay"] })],
      [],
      async () => {
        const pay = tagPolicy("fix3a_pay", "A person's pay.", {
          mask: "sha256",
          aggregates: "count_only",
        });
        const { queries } = services(sha256, [pay]);
        const aql = `explore { dimensions { k: ${orders}.shipping_country_code } measures { ${orders}.total_order_value_incl_vat } }`;
        expect(
          await refusal(queries.queryDataset(viewer(), { dataset, aql })),
        ).toMatchObject({ status: 403, value: "fix3a_pay" });
        const clear = await queries.queryDataset(admin(), { dataset, aql });
        expect(clear.masked_fields).toBeUndefined();
        expect(clear.result.records.length).toBeGreaterThan(0);
      },
    );
  });

  it("keeps a number a number under sha256_number", async () => {
    const { queries } = services(
      pii({ mask: "sha256_number", aggregates: "count_only" }),
    );
    const answer = await queries.queryDataset(viewer(), {
      dataset,
      aql: byCustomer,
    });
    expect(answer.columns[0]).toMatchObject({ semantic_type: "number" });
    expect(answer.masked_fields).toEqual([
      {
        field: "c",
        tag: "pii",
        mask: "sha256_number",
        semantic_field: `${orders}.customer_id`,
      },
    ]);
    for (const [value] of answer.result.records)
      if (value !== null) expect(value).toMatch(/^[1-9]\d{0,14}$/);
  });

  it("masks every page it stores and every CSV line it serves", async () => {
    const { queries } = services();
    const principal = viewer();
    const first = await queries.queryDataset(principal, {
      dataset,
      aql: byCustomer,
      limit: 5000,
      page_size: 7,
    });
    const seen = [...first.result.records];
    let cursor = first.next_cursor;
    while (cursor !== null) {
      const next = await queries.readQueryPage(principal, first.result_id, {
        cursor,
        page_size: 7,
      });
      expect(next.masked_fields).toEqual(first.masked_fields);
      seen.push(...next.result.records);
      cursor = next.next_cursor;
    }
    expect(seen).toHaveLength(first.total_rows);
    expect(seen.length).toBeGreaterThan(7);
    for (const [value] of seen)
      expect(
        value === null ||
          (typeof value === "string" && /^h_[0-9a-f]{16}$/.test(value)),
      ).toBe(true);
    const csv: string[] = [];
    for await (const chunk of await queries.downloadQueryResult(
      principal,
      first.result_id,
    ))
      csv.push(Buffer.from(chunk).toString("utf8"));
    const lines = csv.join("").trim().split("\r\n");
    expect(lines[0]).toBe("c,n");
    expect(lines).toHaveLength(first.total_rows + 1);
    for (const line of lines.slice(1))
      expect(line).toMatch(/^(h_[0-9a-f]{16})?,\d+$/);
  });

  it("masks every row of a browser's whole answer as the stored pages are, and records the whole answer in the audit", async () => {
    const { queries } = services();
    const browser: Principal = {
      ...viewer(),
      via: "browser",
      connection: { kind: "session", id: "masking-session" },
    };
    const request = { dataset, aql: byCustomer, limit: 5000, page_size: 7 };
    const whole = await queries.queryPageDataset?.(browser, request, {
      publishInBackground: true,
    });
    if (!whole?.result_id) throw new Error("Missing stored whole answer");
    expect(whole.next_cursor).toBeNull();
    expect(whole.result.records.length).toBe(whole.total_rows);
    expect(whole.result.records.length).toBeGreaterThan(7);
    expect(whole.masked_fields?.map((each) => each.tag)).toEqual(["pii"]);
    for (const [value] of whole.result.records)
      expect(
        value === null ||
          (typeof value === "string" && /^h_[0-9a-f]{16}$/.test(value)),
      ).toBe(true);
    // The stored result the CSV link reads holds the very rows sent.
    // Read in at least two pages, so the cursor is followed to the end.
    const pageSize = Math.min(1000, Math.ceil(whole.total_rows / 2));
    const stored = [];
    let pages = 0;
    for (let cursor: string | null | undefined; cursor !== null;) {
      const next = await queries.readQueryPage(browser, whole.result_id, {
        ...(cursor && { cursor }),
        page_size: pageSize,
      });
      expect(next.masked_fields).toEqual(whole.masked_fields);
      stored.push(...next.result.records);
      cursor = next.next_cursor;
      pages += 1;
    }
    expect(pages).toBeGreaterThan(1);
    expect(stored).toHaveLength(whole.total_rows);
    expect(stored).toEqual(whole.result.records);
    // A reader paged through the same query sees the same masked rows.
    const paged = await everyRow(queries, viewer(), byCustomer);
    expect(sorted(whole.result.records)).toEqual(sorted(paged.records));
    const audited = await migrator.query<{ rows: number; after: unknown }>(
      "select rows, after from audit_event where request_id = $1 and action = 'query' and status = 'ok'",
      [whole.request_id],
    );
    expect(audited.rows).toEqual([
      { rows: whole.total_rows, after: expect.anything() as unknown },
    ]);
    expect(wholeAnswersHeld()).toBe(0);
  });

  it("refuses a filter, a sort or a breakdown the mask does not hold before anfra streams any row", async () => {
    for (const [policy, aql, code] of [
      [
        sha256,
        `explore { dimensions { k: ${orders}.shipping_country_code } measures { n: count(${orders}.order_id) } filters { ${orders}.customer_id == 'c_1' } }`,
        "masked_field_filter",
      ],
      // A page figure limited by a value of the masked field, beside the whole
      // metric: refused as a filter on it.
      ...(["c_1", ["c_1", "c_2"]] as const).map(
        (values) =>
          [
            sha256,
            `explore { measures { whole: count(${orders}.order_id), part: ${figureAql({ metric: `count(${orders}.order_id)`, where: [{ field: `${orders}.customer_id`, label: "Customer", values: [values].flat() }] })} } }`,
            "masked_field_filter",
          ] as const,
      ),
      [
        sha256,
        `explore { dimensions { c: ${orders}.customer_id } sorts { c asc } }`,
        "masked_field_use",
      ],
      [
        pii({ mask: "last4", aggregates: "count_only" }),
        byCustomer,
        "masked_field_use",
      ],
      [
        pii({ mask: "deny", aggregates: "allowed" }),
        byCustomer,
        "masked_field_denied",
      ],
      [
        sha256,
        `explore { dimensions { k: ${orders}.shipping_country_code } measures { n: min(${orders}.customer_id) } }`,
        "masked_field_use",
      ],
    ] as const) {
      const { queries, asked } = services(policy);
      const refused: unknown = await queries
        .queryDataset(viewer(), { dataset, aql })
        .catch((error: unknown) => error);
      expect(refused).toMatchObject({
        status: 403,
        code,
        field: `${orders}.customer_id`,
        value: "pii",
      });
      expect(asked.rows).toBe(0);
    }
  });

  // The web app's filter lists (docs/specs/2026-12-18-filters-narrow-each-other.md):
  // one dimension, the other chosen filters as input filters.
  it("narrows a filter's list by attributes of its rows, and never by a masked field", async () => {
    const products = "dim_products_base__products";
    const lines = "fct_orders_base__order_lines";
    // Listed as the sync lists them: an unlisted field takes its model's tags.
    const listed = [
      `dimension:${lines}.product_id`,
      `dimension:${products}.product_id`,
      `dimension:${products}.product_category`,
    ];
    await migrator.query(
      `insert into catalog_node (id, kind, layer, name, attrs, datasets)
       select id, 'dimension', 'semantic', split_part(id, '.', 2), '{}'::jsonb, array[$2]
         from unnest($1::text[]) as id`,
      [listed, dataset],
    );
    onTestFinished(async () => {
      await migrator.query(
        "delete from catalog_node where id = any($1::text[])",
        [listed],
      );
    });
    const { queries, asked } = services();
    const list = (field: string, by: Record<string, string> = {}) => ({
      dataset,
      aql: `explore { dimensions { value: ${field} } sorts { value asc } }`,
      limit: 1000,
      page_size: 1000,
      input: {
        filters: Object.entries(by).map(([name, value]) => ({
          field: name,
          operator: "is",
          values: [value],
        })),
        conditions: [],
        sorts: [],
        dateDrills: [],
      },
    });
    const values = async (field: string, by?: Record<string, string>) =>
      (
        await queries.queryDataset(viewer(), list(field, by))
      ).result.records.map((row) => row[0] as string);
    const pairs = (
      await queries.queryDataset(viewer(), {
        dataset,
        aql: `explore { dimensions { c: ${products}.product_category, id: ${products}.product_id } }`,
        limit: 1000,
        page_size: 1000,
      })
    ).result.records as [string | null, number][];
    // From a child model, through a many-to-one join to its parent.
    const sold = (await values(`${lines}.product_id`)).map(String);
    // A category with a sold product.
    const category =
      pairs.find(
        ([each, id]) => each !== null && sold.includes(String(id)),
      )?.[0] ?? "";
    const held = new Set(
      pairs.filter(([each]) => each === category).map(([, id]) => String(id)),
    );
    const narrowed = (
      await values(`${lines}.product_id`, {
        [`${products}.product_category`]: category,
      })
    ).map(String);
    expect(narrowed.length).toBeGreaterThan(0);
    expect(narrowed.length).toBeLessThan(sold.length);
    expect(narrowed).toEqual(sold.filter((id) => held.has(id)));

    // A masked field cannot narrow: the values would tell its own.
    const before = asked.rows;
    const byCustomerId = list(`${orders}.shipping_country_code`, {
      [`${orders}.customer_id`]: "c_1",
    });
    await expect(
      queries.queryDataset(viewer(), byCustomerId),
    ).rejects.toMatchObject({
      status: 403,
      code: "masked_field_filter",
      field: `${orders}.customer_id`,
    });
    expect(asked.rows).toBe(before);
    expect(
      (await values(`${orders}.shipping_country_code`)).length,
    ).toBeGreaterThan(0);
    await expect(
      queries.queryDataset(reader(), byCustomerId),
    ).resolves.toBeDefined();
    // No kind of mask lets the field filter a list.
    for (const mask of MASKS) {
      const masked = services(
        pii({ mask, round_step: 10, aggregates: "count_only" }),
      );
      await expect(
        masked.queries.queryDataset(viewer(), byCustomerId),
        mask,
      ).rejects.toMatchObject({
        status: 403,
        code: expect.stringMatching(/^masked_field_(filter|denied)$/) as string,
        field: "fct_orders_base__orders.customer_id",
      });
      expect(masked.asked.rows, mask).toBe(0);
    }
  });
});

// A table's rows fold out into a finer dimension (`breakdown`). The browser
// sends the query the plan names through this same service, so an opened row is
// decided, masked and audited as any query is.
describe("the parts of a table's opened row", () => {
  const country = `${orders}.shipping_country_code`;
  const customer = `${orders}.customer_id`;
  const metric = "total_net_sales_excl_vat";
  const opened = (rows: string, by: string) => {
    const breakdown: TableBreakdown = { by, kind: "one" };
    const inputs = { rows, breakdown, columns: [{ metric, dataset }] };
    const [query] = tableBreakdownQueries(
      inputs,
      breakdown,
      { dataset, key: rows, date: `${orders}.order_created_date` },
      {
        anonymous: false,
        range: { start: "2026-07-01", end: "2026-07-31" },
        comparison: null,
      },
    );
    if (query === undefined) throw new Error("Expected a part query");
    const ask = async (
      principal: Principal,
      policy: TagPolicy = sha256,
      limit = query.limit,
    ) => {
      const { queries, asked } = services(policy);
      const answer = await queries
        .queryDataset(principal, {
          dataset,
          aql: query.aql,
          limit,
          page_size: 1000,
        })
        .catch((error: unknown) => {
          expect(asked.rows).toBe(0);
          throw error;
        });
      const records = [...answer.result.records];
      for (let cursor = answer.next_cursor; cursor !== null;) {
        const next = await queries.readQueryPage(principal, answer.result_id, {
          cursor,
          page_size: 1000,
        });
        records.push(...next.result.records);
        cursor = next.next_cursor;
      }
      const wholeOf = (read: readonly unknown[][]) =>
        tablePartsWhole(inputs, breakdown, rows, [
          { ...query, limit, rows: read, answer },
        ]);
      return {
        answer,
        records,
        whole: () => wholeOf(records),
        wholeWithoutOne: () => wholeOf(records.slice(1)),
      };
    };
    return { ask };
  };
  const last4 = pii({ mask: "last4", aggregates: "allowed" });
  const deny = pii({ mask: "deny", aggregates: "allowed" });
  const total = (rows: readonly unknown[][]) =>
    rows.reduce((sum, row) => sum + Number(row.at(-1)), 0);

  it.each([
    ["a masked part", country, customer, 1],
    ["a masked row", customer, country, 0],
  ] as const)(
    "shows %s as keyed hashes, one for each value, with the numbers kept",
    async (_, rows, by, at) => {
      const { ask } = opened(rows, by);
      const open = await ask(reader());
      const masked = await ask(viewer());
      const values = (records: readonly unknown[][]) =>
        records.map((row) => row[at]).filter((value) => value !== null);
      const hashes = values(masked.records);
      expect(hashes.length).toBeGreaterThan(1);
      expect(
        hashes.every(
          (value) =>
            typeof value === "string" && /^h_[0-9a-f]{16}$/.test(value),
        ),
      ).toBe(true);
      expect(new Set(hashes).size).toBe(new Set(values(open.records)).size);
      expect(total(masked.records)).toBeCloseTo(total(open.records), 4);
      expect(open.whole()).toBe(true);
      expect(masked.whole()).toBe(true);
      // A page short of the whole answer is never taken for it.
      expect(masked.wholeWithoutOne()).toBe(false);
    },
  );

  it.each([
    ["part", country, customer],
    ["row", customer, country],
  ] as const)(
    "refuses a %s whose mask would merge values, before any row is read",
    async (_, rows, by) => {
      const { ask } = opened(rows, by);
      for (const [policy, code] of [
        [last4, "masked_field_use"],
        [deny, "masked_field_denied"],
      ] as const)
        await expect(ask(viewer(), policy)).rejects.toMatchObject({
          status: 403,
          code,
          field: customer,
        });
    },
  );

  it("audits the read of every part once: decided before it, and what it masked after", async () => {
    const { answer } = await opened(country, customer).ask(viewer());
    const rows = await migrator.query<{ after: unknown; status: string }>(
      "select after, status from audit_event where request_id = $1 and action = 'query' order by id",
      [answer.request_id],
    );
    expect(rows.rows).toEqual([
      { after: null, status: "decided" },
      { after: { unmasked: [], masked: ["pii"] }, status: "ok" },
    ]);
  });

  it("shows no part of a read cut at its limit", async () => {
    const { ask } = opened(country, customer);
    const { answer, whole } = await ask(viewer(), sha256, 3);
    expect(answer.result.records).toHaveLength(3);
    expect(whole()).toBe(false);
  });
});

// P-C1: AQL's SQL passthrough emits DuckDB's COLUMNS('regex'), which reads
// the columns a constant matches. A prefix filter on it recovered a masked
// value one character at a time.
describe("a function that reads a column the plan does not name (P-C1)", () => {
  const C = `sql_text('COLUMNS', '^customer_id$')`;
  const probes = [
    `explore { dimensions { c: ${orders}.customer_id } measures { n: count(${orders}.order_id) } filters { sql_truefalse('starts_with', sql_text('concat', ${C}, ${orders}.shipping_country_code), 'c_1') } }`,
    `explore { dimensions { k: ${orders}.shipping_country_code } measures { n: count(${orders}.order_id) } filters { sql_truefalse('starts_with', ${C}, 'c_1') } }`,
  ];
  // Fix 3g: the first wall is the caller's AQL. anfra receives no compile
  // request, so no candidate exists for the plan checker to judge.
  it("is refused with masked_field_passthrough before anfra compiles", async () => {
    for (const aql of probes) {
      const { queries, asked } = services();
      expect(
        await refusal(queries.queryDataset(viewer(), { dataset, aql })),
      ).toMatchObject({
        status: 403,
        code: "masked_field_passthrough",
        field: "aql",
        value: "sql_truefalse",
        rule: expect.stringContaining("sql_*, agg_* or ai_*") as unknown,
        suggestion: expect.stringContaining("use AQL functions") as unknown,
      });
      expect(asked).toEqual({ rows: 0, compiles: 0 });
    }
  });
  // The api's log joins a refusal to its audit row by this id
  // (http/refusal-log.ts): a refusal before anfra and one inside it.
  it("marks each refusal with the request id of its own audit row", async () => {
    const { queries } = services();
    for (const [aql, status] of [
      [
        `explore { measures { n: count(${orders}.order_id) } } \ud800`,
        "invalid_query",
      ],
      [probes[0] ?? "", "masked_field_passthrough"],
    ] as const) {
      const caught: unknown = await queries
        .queryDataset(viewer(), { dataset, aql })
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(caught).toBeInstanceOf(ServiceError);
      const id = auditRequestOf(caught as ServiceError);
      expect(id).toMatch(/^[0-9a-f-]{36}$/u);
      const rows = (
        await pool.query<{ status: string }>(
          "select status from audit_event where request_id = $1 and status is not null",
          [id],
        )
      ).rows.map((row) => row.status);
      expect(rows).toContain(status);
    }
  });
  // The first wall reads caller AQL only. A reviewed definition in git may
  // call a passthrough function, so the caller's AQL names none and anfra
  // compiles the P-C1 plan: the second wall must refuse it, with the rule and
  // a suggestion. (A fixture definition would need a rebuilt semantic bundle;
  // this substitutes anfra's real compile of the probe at the engine.)
  it("refuses the compiled COLUMNS plan when caller AQL names no passthrough", async () => {
    const { queries, asked } = services(sha256, [], false, probes[1]);
    const refused = await refusal(
      queries.queryDataset(viewer(), { dataset, aql: byCustomer }),
    );
    expect(refused).toMatchObject({
      status: 403,
      code: "masked_field_use",
      rule: expect.any(String) as unknown,
      suggestion: expect.any(String) as unknown,
    });
    expect(asked.compiles).toBe(1);
    expect(asked.rows).toBe(0);
  });
  it("refuses each of the ten passthrough functions, in any case", async () => {
    for (const fn of [
      "Sql_Text",
      "SQL_NUMBER",
      "sql_Date",
      "Sql_DateTime",
      "sQl_TrueFalse",
      "Agg_Text",
      "AGG_NUMBER",
      "agg_Date",
      "Agg_DateTime",
      "aGg_TrueFalse",
    ]) {
      const { queries, asked } = services();
      const aql = `explore { dimensions { k: ${orders}.shipping_country_code } measures { n: count(${orders}.order_id) } filters { ${fn}('upper', ${orders}.shipping_country_code) == 'DK' } }`;
      expect(
        await refusal(queries.queryDataset(viewer(), { dataset, aql })),
        fn,
      ).toMatchObject({
        status: 403,
        code: "masked_field_passthrough",
        field: "aql",
        value: fn.toLowerCase(),
      });
      expect(asked).toEqual({ rows: 0, compiles: 0 });
    }
  });
  it("refuses one inside a query input filter or condition", async () => {
    const aql = `explore { dimensions { k: ${orders}.shipping_country_code } measures { n: count(${orders}.order_id) } }`;
    const empty = { filters: [], conditions: [], sorts: [], dateDrills: [] };
    const cases: [QueryTransforms, string, string][] = [
      [
        {
          ...empty,
          filters: [{ field: C, operator: "is", values: ["c_1"] }],
        },
        "input.filters[0].field",
        "sql_text",
      ],
      [
        {
          ...empty,
          filters: [
            {
              or: [
                { filters: [{ field: C, operator: "is", values: ["c_1"] }] },
              ],
            },
          ],
        },
        "input.filters[0].or[0].filters[0].field",
        "sql_text",
      ],
      [
        {
          ...empty,
          conditions: [{ expr: `sql_truefalse('starts_with', ${C}, 'c_1')` }],
        },
        "input.conditions[0].expr",
        "sql_truefalse",
      ],
    ];
    for (const [input, field, fn] of cases) {
      const { queries, asked } = services();
      expect(
        await refusal(queries.queryDataset(viewer(), { dataset, aql, input })),
        field,
      ).toMatchObject({
        status: 403,
        code: "masked_field_passthrough",
        field,
        value: fn,
      });
      expect(asked).toEqual({ rows: 0, compiles: 0 });
    }
  });
  it("passes a passthrough call while no tag is masked for the caller", async () => {
    const { queries } = services();
    for (const principal of [reader(), admin()]) {
      const answer = await queries.queryDataset(principal, {
        dataset,
        aql: `explore { dimensions { k: ${orders}.shipping_country_code } measures { n: count(${orders}.order_id) } filters { sql_text('lower', ${orders}.shipping_country_code) != '' } }`,
      });
      expect(answer.result.records.length).toBeGreaterThan(0);
      expect(answer.masked_fields).toBeUndefined();
    }
  });
});

describe("measures asked in queries of their own (apart-answer.ts)", () => {
  // The plan has no order and no customer, so beside two lists of orders one
  // query would leave its total out of some rows.
  const ask = (by: string) =>
    `explore { dimensions { k: ${orders}.${by} } measures { plan: plan_total_net_sales_excl_vat, net: total_net_sales_excl_vat, placed: number_of_orders } filters { dim_ecommerce_high_level__dates.calendar_date | month() == @2026-08-01 } }`;
  /** The page's own way to ask, and what the audit holds of it afterwards. */
  const read = async (principal: Principal, by: string) => {
    const { queries, asked } = services();
    const result = await answerApart(ask(by), (aql) =>
      queries.queryDataset(principal, { dataset, aql, page_size: 1000 }),
    ).catch((error: unknown) => error);
    const { rows } = await migrator.query<{ kind: string; status: string }>(
      "select principal_kind as kind, status from audit_event where principal_id = $1 and action = 'query' and status <> 'decided' order by at",
      [principal.id],
    );
    return { result, audited: rows, runs: asked.rows };
  };
  const rowsOf = (result: unknown) =>
    (result as Awaited<ReturnType<typeof answerApart>>).result.records;

  it.each([
    ["a person who sees the breakdown", reader, "customer_id"],
    ["a masked person, by a field no tag is on", viewer, "order_id"],
    [
      "the anonymous reader, by a field no tag is on",
      () => caller(["viewer"], "anonymous"),
      "order_id",
    ],
  ])("are joined for %s, each audited", async (_who, who, by) => {
    const principal = who();
    const { result, audited, runs } = await read(principal, by);
    const kind = principal.kind;
    // The query that is refused never runs, and each asked apart does once.
    expect(audited).toEqual([
      { kind, status: "measures_not_together" },
      { kind, status: "ok" },
      { kind, status: "ok" },
    ]);
    expect(runs).toBe(2);
    const rows = rowsOf(result);
    expect(rows.length).toBeGreaterThan(1);
    // The plan's one total is in every row.
    const [total] = new Set(rows.map((row) => row[1]));
    expect(total).not.toBeNull();
    expect(rows.every((row) => row[1] === total)).toBe(true);
  });

  it("are not joined by a breakdown that is masked, since two people can read the same", async () => {
    const { result, audited } = await read(viewer(), "customer_id");
    expect(result).toBeInstanceOf(MeasuresApart);
    expect(audited).toEqual([
      { kind: "person", status: "measures_not_together" },
      { kind: "person", status: "ok" },
      { kind: "person", status: "ok" },
    ]);
  });
});

describe("the audit row", () => {
  it("records what each caller saw masked and in the clear", async () => {
    const { queries } = services();
    for (const [principal, expected] of [
      [viewer(), { unmasked: [], masked: ["pii"] }],
      [
        caller(["viewer"], "service_account"),
        { unmasked: [], masked: ["pii"] },
      ],
      [reader(), { unmasked: ["pii"], masked: [] }],
      [admin(), { unmasked: ["pii"], masked: [] }],
    ] as const) {
      const answer = await queries.queryDataset(principal, {
        dataset,
        aql: byCustomer,
      });
      expect(await masking(answer.request_id)).toEqual([
        { after: expected, status: "ok" },
      ]);
    }
  });

  it("records the masking of a refused query too", async () => {
    const { queries } = services();
    const principal = viewer();
    await expect(
      queries.queryDataset(principal, {
        dataset,
        aql: `explore { dimensions { c: ${orders}.customer_id } sorts { c asc } }`,
      }),
    ).rejects.toMatchObject({ code: "masked_field_use" });
    const rows = await migrator.query<{ after: unknown; status: string }>(
      "select after, status from audit_event where principal_id = $1 and action = 'query' and after is not null",
      [principal.id],
    );
    expect(rows.rows).toEqual([
      { after: { unmasked: [], masked: ["pii"] }, status: "masked_field_use" },
    ]);
  });

  it("records empty lists for a query that touches no tagged column", async () => {
    const { queries } = services();
    const answer = await queries.queryDataset(viewer(), {
      dataset,
      aql: `explore { dimensions { k: ${orders}.shipping_country_code } }`,
    });
    expect(answer.masked_fields).toBeUndefined();
    expect(await masking(answer.request_id)).toEqual([
      { after: { unmasked: [], masked: [] }, status: "ok" },
    ]);
  });
});

// Catalog nodes one test adds or changes and then removes or restores, so the
// next test reads the catalog as the file's setup left it. Deleting a node
// deletes its edges.
async function withNodes(
  nodes: { id: string; kind: string; name: string; attrs: object }[],
  edges: [string, string][],
  run: () => Promise<void>,
) {
  const added: string[] = [];
  const changed: { id: string; attrs: unknown }[] = [];
  try {
    for (const node of nodes) {
      const before = await migrator.query<{ attrs: unknown }>(
        "select attrs from catalog_node where id = $1",
        [node.id],
      );
      const [existing] = before.rows;
      if (existing) {
        changed.push({ id: node.id, attrs: existing.attrs });
        await migrator.query(
          "update catalog_node set attrs = $2::jsonb where id = $1",
          [node.id, JSON.stringify(node.attrs)],
        );
        continue;
      }
      await migrator.query(
        `insert into catalog_node (id, kind, layer, name, description, attrs)
         values ($1, $2, 'semantic', $3, $4, $5::jsonb)`,
        [
          node.id,
          node.kind,
          node.name,
          node.kind === "policy_tag" ? "A fixture tag." : null,
          JSON.stringify(node.attrs),
        ],
      );
      added.push(node.id);
    }
    for (const [child, parent] of edges)
      await migrator.query(
        "insert into catalog_edge (child_id, parent_id, level, edge_type) values ($1, $2, 'column', 'reads')",
        [child, parent],
      );
    await run();
  } finally {
    await migrator.query(
      "delete from catalog_node where id = any($1::text[])",
      [added],
    );
    for (const { id, attrs } of changed)
      await migrator.query(
        "update catalog_node set attrs = $2::jsonb where id = $1",
        [id, JSON.stringify(attrs)],
      );
    await migrator.query(
      "delete from catalog_edge where child_id = any($1::text[])",
      [edges.map(([child]) => child)],
    );
  }
}
const tagNode = (name: string, mask: string, aggregates: string) => ({
  id: `policy_tag:${name}`,
  kind: "policy_tag",
  name,
  attrs: {
    name,
    description: "A fixture tag.",
    applies_when: "In this test.",
    examples: ["x"],
    not_examples: [],
    owner: null,
    mask,
    aggregates,
  },
});
const ordersModel = (
  measures: Record<string, string[]>,
  own?: Record<string, string[]>,
) => ({
  id: `model:${orders}`,
  kind: "model",
  name: orders,
  attrs: {
    measure_policy_tags: measures,
    ...(own && { measure_policy_tags_own: own }),
  },
});
const refusal = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: unknown) => error,
  );

describe("a measure's own tag (S3a-H4)", () => {
  const pay = (aggregates: "allowed" | "count_only") =>
    tagPolicy("fix3a_pay", "A person's pay.", { mask: "sha256", aggregates });
  const total = `${orders}.total_order_value_incl_vat`;
  const explore = (rest = "") =>
    `explore { dimensions { k: ${orders}.shipping_country_code } measures { n: ${total} } ${rest} }`;
  it("lets an allowed measure be shown, filtered and sorted", async () => {
    await withNodes(
      [ordersModel({ total_order_value_incl_vat: ["fix3a_pay"] })],
      [],
      async () => {
        const { queries } = services(sha256, [pay("allowed")]);
        // Its aggregate is allowed, so the measure itself is shown.
        const shown = await queries.queryDataset(viewer(), {
          dataset,
          aql: explore(),
        });
        expect(shown.result.records.length).toBeGreaterThan(0);
        // A maintainer's decision of 28 November: an `allowed` aggregate
        // runs on real values, so a filter or a sort on it shows only what
        // the answer shows. Fix 3c had refused both.
        await expect(
          queries.queryDataset(viewer(), {
            dataset,
            aql: explore("filters { n > 3 }"),
          }),
        ).resolves.toBeDefined();
        // A sort by an aggregate the tag allows shows only what the answer shows.
        await expect(
          queries.queryDataset(viewer(), {
            dataset,
            aql: explore("sorts { n desc }"),
          }),
        ).resolves.toBeDefined();
        // The caller who may unmask it filters freely.
        await expect(
          queries.queryDataset(admin(), {
            dataset,
            aql: explore("filters { n > 3 } sorts { n desc }"),
          }),
        ).resolves.toBeDefined();
      },
    );
  });
  it("refuses a filter or a sort on a count_only measure it shows", async () => {
    await withNodes(
      [ordersModel({ number_of_orders: ["fix3a_pay"] })],
      [],
      async () => {
        const { queries } = services(sha256, [pay("count_only")]);
        const counted = (rest = "") =>
          `explore { dimensions { k: ${orders}.shipping_country_code } measures { o: ${orders}.number_of_orders } ${rest} }`;
        await expect(
          queries.queryDataset(viewer(), { dataset, aql: counted() }),
        ).resolves.toBeDefined();
        for (const [rest, code] of [
          ["filters { o > 3 }", "masked_field_filter"],
          ["sorts { o desc }", "masked_field_use"],
        ] as const)
          expect(
            await refusal(
              queries.queryDataset(viewer(), { dataset, aql: counted(rest) }),
            ),
          ).toMatchObject({ status: 403, code, value: "fix3a_pay" });
      },
    );
  });
  it("answers the same whether or not a stored value would fail the query", async () => {
    const country = `${orders}.shipping_country_code`;
    const one = (z: string, code: string, define = "") =>
      `${define}explore { dimensions { k: ${country} } measures { z: ${z} } filters { ${country} == '${code}' } }`;
    const root = `sqrt(250000 - ${total})`;
    const big = "9".repeat(29);
    const summed = `${orders} | group(${orders}.order_id) | select(v: case(when: ${total} > 100, then: ${big}, else: 0)) | sum(v)`;
    const piped = (z: string, code: string) =>
      `${orders} | filter(${country} == '${code}') | group(${country}) | select(${country}, z: ${z})`;
    const past = (then: string) =>
      `case(when: ${total} > 250000, then: ${then})`;
    const tiny = past(`count(${orders}.order_id) > 0.${"0".repeat(36)}1`);
    for (const aggregates of ["count_only", "deny"] as const)
      await withNodes(
        [ordersModel({ total_order_value_incl_vat: ["fix3a_pay"] })],
        [],
        async () => {
          const { queries, asked } = services(sha256, [
            tagPolicy("fix3a_pay", "A person's pay.", {
              mask: "sha256",
              aggregates,
            }),
          ]);
          // Denmark's total is over it, so its root fails; the Netherlands' is not.
          for (const shape of [
            (code: string) => one(root, code),
            (code: string) => one("z", code, `metric z = ${root}; `),
            (code: string) => one(`ln(250000 - ${total})`, code),
            (code: string) => one(summed, code),
            (code: string) => `${one(root, code)} | select(k)`,
            // anfra describes no column of a pipeline before it runs.
            (code: string) => piped(tiny, code),
          ]) {
            const answers = [];
            for (const code of ["DK", "NL"])
              answers.push(
                await refusal(
                  queries.queryDataset(viewer(), { dataset, aql: shape(code) }),
                ),
              );
            for (const answer of answers)
              expect(answer, shape("DK")).toMatchObject({
                status: 403,
                code: "masked_field_use",
                value: "fix3a_pay",
              });
            expect(String(answers[0])).toBe(String(answers[1]));
          }
          // Without such an expression the output's own tag decides, and that
          // too before anfra runs the query.
          expect(
            await refusal(
              queries.queryDataset(viewer(), {
                dataset,
                aql: one(`case(when: ${total} > 3, then: 1)`, "DK"),
              }),
            ),
          ).toMatchObject({ status: 403, value: "fix3a_pay" });
          expect(asked.rows).toBe(0);
          expect(
            await refusal(
              queries.queryDataset(admin(), { dataset, aql: one(root, "DK") }),
            ),
          ).toMatchObject({ code: "engine_query_failed" });
          await expect(
            queries.queryDataset(admin(), { dataset, aql: one(root, "NL") }),
          ).resolves.toBeDefined();
        },
      );
  });
  it("shows no value of it through the columns of another statement", async () => {
    const country = `${orders}.shipping_country_code`;
    const open = `explore { dimensions { k: ${country} } measures { z: ${orders}.number_of_orders } }`;
    const steps = (z: string) =>
      `${orders} | group(${country}) | select(k: ${country}, z: ${z})`;
    for (const aggregates of ["count_only", "deny"] as const)
      await withNodes(
        [
          ordersModel({
            total_order_value_incl_vat: ["fix3a_pay"],
            number_of_orders: [],
          }),
        ],
        [],
        async () => {
          const { queries, asked } = services(sha256, [
            tagPolicy("fix3a_pay", "A person's pay.", {
              mask: "sha256",
              aggregates,
            }),
          ]);
          // anfra answers the last statement and describes the only explore.
          const quoted = (quote: string) =>
            `${open.slice(0, -2)} filters { ${country} != ${quote}x\\${quote} } }; ${steps(total)}\n// ${quote} } }`;
          for (const aql of [
            `${open}; ${steps(total)}`,
            `(${open}); ${steps(total)}`,
            // The first line's string ends at its last quote, for anfra.
            quoted("'"),
            quoted('"'),
            `metric h = ${total}; ${open}; ${steps("h")}`,
            `${open}; ${open.replace(`${orders}.number_of_orders`, total)}`,
          ]) {
            expect(
              await refusal(queries.queryDataset(viewer(), { dataset, aql })),
              aql,
            ).toMatchObject({ status: 403, value: "fix3a_pay" });
            await expect(
              queries.queryDataset(admin(), { dataset, aql }),
              aql,
            ).resolves.toBeDefined();
          }
          // Only the admin's own ran.
          expect(asked.rows).toBe(6);
        },
      );
  });
  it("reads no code in a filter's value", async () => {
    const day = `${orders}.order_created_date`;
    const country = `${orders}.shipping_country_code`;
    const { queries, asked } = services(sha256, []);
    for (const [field, value] of [
      // Refused before anfra (codeInValue).
      [country, `x', ${country} == "NL" } }\u2028// `],
      [country, "x\u2029"],
      [day, `today) or ${country} == 'NL' or ${day} matches @(today`],
      [day, `today) or ${country} == "a text long enough to wrap" // `],
      [
        day,
        `today) } }; ${orders} | select(${country}); function zz() { derive { (${orders}`,
      ],
      // anfra validates these itself.
      [`${orders}.order_total_incl_vat_eur`, `5 or ${country} == 'NL'`],
      [`${orders}.is_first_order`, `true or ${country} == 'NL'`],
    ] as const)
      expect(
        await refusal(
          queries.queryDataset(admin(), {
            dataset,
            aql: `explore { measures { n: ${orders}.number_of_orders } }`,
            input: {
              filters: [{ field, operator: "is", values: [value] }],
              conditions: [],
              sorts: [],
              dateDrills: [],
            },
          }),
        ),
        value,
      ).toMatchObject({ status: 400, code: "invalid_query" });
    expect(asked.rows).toBe(0);
  });
  it("shows a count its tag allows beside what the core writes around it", async () => {
    const counted = `${orders}.number_of_orders`;
    const country = `${orders}.shipping_country_code`;
    const part = `part: ${counted} * 100`;
    const beside = `explore { dimensions { c: ${country} } measures { n: ${counted}, s: ${total} } }`;
    const rows = `explore { measures { value: ${counted}, ${part} } }`;
    await withNodes(
      [
        ordersModel({
          number_of_orders: ["fix3a_pay"],
          total_order_value_incl_vat: [],
        }),
      ],
      [],
      async () => {
        const { queries } = services(sha256, [
          tagPolicy("fix3a_pay", "A person's pay.", {
            mask: "sha256",
            aggregates: "count_only",
          }),
        ]);
        const asked = (principal: Principal, aql: string, git?: string[]) =>
          queries.queryDataset(
            principal,
            { dataset, aql },
            git ? { fromGit: git } : {},
          );
        for (const [aql, git] of [
          [rows, [part]],
          // Read again, it may come from the kept answer.
          [beside, undefined],
          [beside, undefined],
        ] as const) {
          const shown = await asked(viewer(), aql, git && [...git]);
          const real = await asked(admin(), aql);
          expect(shown.result.records.length).toBeGreaterThan(0);
          expect([...shown.result.records].sort()).toEqual(
            [...real.result.records].sort(),
          );
        }
        // The same arithmetic in a caller's own text is refused.
        expect(await refusal(asked(viewer(), rows))).toMatchObject({
          status: 403,
          code: "masked_field_use",
          value: "fix3a_pay",
        });
      },
    );
  });
  it("refuses groups kept by a threshold on it, computed and left out", async () => {
    const first = `(count(${orders}.order_id) | where(${orders}.is_first_order == true))`;
    const country = `${orders}.shipping_country_code`;
    const past = `case(when: ${total} > 250000, then: ${first})`;
    const ratio = `${first} / nullif(case(when: ${total} > 250000, then: 1), 0)`;
    const kept = (step: string) =>
      `explore { dimensions { k: ${country} } measures { n: count(${orders}.order_id) } filters { ${country} in (${step}) } }`;
    for (const aggregates of ["count_only", "deny"] as const)
      await withNodes(
        [ordersModel({ total_order_value_incl_vat: ["fix3a_pay"] })],
        [],
        async () => {
          const { queries, asked } = services(sha256, [
            tagPolicy("fix3a_pay", "A person's pay.", {
              mask: "sha256",
              aggregates,
            }),
          ]);
          for (const z of [past, ratio]) {
            const step = `explore { dimensions { k: ${country} } measures { z: ${z} } } | select(k)`;
            const before = asked.rows;
            for (const aql of [step, kept(step)])
              expect(
                await refusal(queries.queryDataset(viewer(), { dataset, aql })),
                aql,
              ).toMatchObject({
                status: 403,
                code: "masked_field_filter",
                value: "fix3a_pay",
              });
            expect(asked.rows).toBe(before);
            // One of the four countries is under it: the groups tell which.
            const real = await queries.queryDataset(admin(), {
              dataset,
              aql: kept(step),
            });
            expect(real.result.records).toHaveLength(3);
          }
        },
      );
  });
  it("follows the tag's aggregates wherever the measure is computed", async () => {
    await withNodes(
      [ordersModel({ total_order_value_incl_vat: ["fix3a_pay"] })],
      [],
      async () => {
        const { queries } = services(sha256, [pay("count_only")]);
        for (const rest of ["", "sorts { n desc }", "filters { n > 3 }"])
          expect(
            await refusal(
              queries.queryDataset(viewer(), { dataset, aql: explore(rest) }),
            ),
          ).toMatchObject({ status: 403, value: "fix3a_pay" });
      },
    );
  });
});

// docs/decisions/budgets.md, "A target follows its metric's value": no column
// of the plan's mart carries the tag of the metric a target is set for, so a
// query of the targets is decided by that metric's own value.
describe("a metric that shows targets", () => {
  const SALES = "total_net_sales_excl_vat";
  const ORDERS = "number_of_orders";
  const metric = (name: string, tags: string[] = []) => ({
    id: `metric:${dataset}.${name}`,
    kind: "metric",
    name,
    attrs: { policy_tags: tags },
  });
  const cost = (aggregates: "deny" | "count_only" | "allowed") =>
    tagPolicy("cost", "What the company pays.", {
      mask: aggregates === "deny" ? null : "sha256",
      aggregates,
    });
  const nodes = (tagged: string) =>
    [SALES, ORDERS].flatMap((name) => [
      metric(name, name === tagged ? ["cost"] : []),
      metric(`plan_${name}`),
      metric(`plan_variance_of_${name}`),
      // The template library lists its own copy of a metric, which holds no
      // target and decides nothing.
      {
        ...metric(name),
        id: `template:ecommerce@1/metric:another_dataset.${name}`,
      },
    ]);
  const explore = (name: string) => `explore { measures { v: ${name} } }`;
  const costReader = () => caller(["viewer", "cost_reader"]);

  it("is refused wherever a query names it, and only where its metric is withheld", async () => {
    await withNodes(nodes(SALES), [], async () => {
      const { queries, asked } = services(sha256, [cost("deny")]);
      const before = { ...asked };
      for (const aql of [
        explore(`plan_${SALES}`),
        explore(`plan_variance_of_${SALES}`),
        `explore { measures { v: plan_${SALES} * 1 } }`,
        `explore { measures { n: ${ORDERS} } filters { plan_${SALES} > 100 } }`,
      ])
        expect(
          await refusal(queries.queryDataset(viewer(), { dataset, aql })),
          aql,
        ).toMatchObject({
          status: 403,
          code: "masked_field_use",
          value: "cost",
        });
      // Refused before anfra compiled or ran anything.
      expect(asked).toEqual(before);
      for (const principal of [costReader(), admin()])
        await expect(
          queries.queryDataset(principal, {
            dataset,
            aql: explore(`plan_${SALES}`),
          }),
        ).resolves.toBeDefined();
      await expect(
        queries.queryDataset(viewer(), {
          dataset,
          aql: explore(`plan_${ORDERS}`),
        }),
      ).resolves.toBeDefined();
    });
  });

  it("is refused when either metric its name may stand for is withheld", async () => {
    // plan_variance_of_<orders> is also the plan of a metric so named.
    const other = metric(`variance_of_${ORDERS}`);
    await withNodes([...nodes(ORDERS), other], [], async () => {
      const { queries } = services(sha256, [cost("deny")]);
      expect(
        await refusal(
          queries.queryDataset(viewer(), {
            dataset,
            aql: explore(`plan_variance_of_${ORDERS}`),
          }),
        ),
      ).toMatchObject({ status: 403, code: "masked_field_use" });
    });
  });

  it("is withheld on a page as the query refuses it", async () => {
    await withNodes(nodes(SALES), [], async () => {
      const { queries } = services(sha256, [cost("deny")]);
      const metrics = queries.metricWithholding?.(viewer());
      if (!metrics) throw new Error("Missing withheld metrics");
      const name = `plan_${SALES}`;
      const refused = await refusal(
        queries.queryDataset(viewer(), { dataset, aql: explore(name) }),
      );
      expect(await metrics.withheld(dataset, name)).toMatchObject({
        code: (refused as ServiceError).code,
        message: (refused as ServiceError).message,
      });
      expect(await metrics.withheld(dataset, `plan_${ORDERS}`)).toBeNull();
      expect(
        await queries.metricWithholding?.(costReader()).withheld(dataset, name),
      ).toBeNull();
    });
  });

  it("decides the value by the proof a query of it passes: a count is shown and a sum is not", async () => {
    const reading = (name: string, principal: Principal, policy: TagPolicy) =>
      services(sha256, [policy]).queries.metricReading?.(
        principal,
        dataset,
        name,
      );
    for (const [name, shown] of [
      [ORDERS, true],
      [SALES, false],
    ] as const)
      await withNodes(nodes(name), [], async () => {
        const policy = cost("count_only");
        const value = await refusal(
          services(sha256, [policy]).queries.queryDataset(viewer(), {
            dataset,
            aql: explore(name),
          }),
        );
        // The metric's own query is the judge this decision copies.
        expect(value === undefined, name).toBe(shown);
        const decided = await reading(name, viewer(), policy);
        expect(decided?.refusal === null, name).toBe(shown);
        expect(decided?.masking).toMatchObject({ masked: ["cost"] });
        expect((await reading(name, costReader(), policy))?.refusal).toBeNull();
        // Its targets follow, in a query as in a record.
        for (const prefix of ["plan_", "plan_variance_of_"]) {
          const target = await refusal(
            services(sha256, [policy]).queries.queryDataset(viewer(), {
              dataset,
              aql: explore(`${prefix}${name}`),
            }),
          );
          expect(target === undefined, `${prefix}${name}`).toBe(shown);
        }
      });
  });

  it("is refused where only the metric's SQL shows the masked column, as its own query is", async () => {
    // The catalog lists the metric without the tag of a column it sums, as a
    // join key or a definition newer than the last sync leaves it. It does not
    // list the plan metric either.
    const column = {
      id: "dbt_column:fct_orders_base__order_lines.net_sales_excl_vat_eur",
      kind: "dbt_column",
      name: "net_sales_excl_vat_eur",
      attrs: { policy_tags: ["cost"] },
    };
    await withNodes([column, metric(SALES), metric(ORDERS)], [], async () => {
      const { queries } = services(sha256, [cost("count_only")]);
      for (const name of [SALES, `plan_${SALES}`])
        expect(
          await refusal(
            queries.queryDataset(viewer(), { dataset, aql: explore(name) }),
          ),
          name,
        ).toMatchObject({ status: 403, code: "masked_field_use" });
      expect(
        (await queries.metricReading?.(viewer(), dataset, SALES))?.refusal,
      ).toMatchObject({ code: "masked_field_use", value: "cost" });
      expect(
        (await queries.metricReading?.(costReader(), dataset, SALES))?.refusal,
      ).toBeNull();
    });
  });

  it("is refused when anfra cannot compile the metric", async () => {
    await withNodes(nodes(SALES), [], async () => {
      const { queries } = services(
        sha256,
        [cost("count_only")],
        false,
        undefined,
        {
          ...engine,
          compile: () => Promise.reject(new Error("anfra is down")),
        },
      );
      expect(
        await refusal(
          queries.metricReading?.(viewer(), dataset, SALES) ??
            Promise.resolve(),
        ),
      ).toBeInstanceOf(Error);
    });
  });

  it("asks the tag again when a stored answer of it is read later", async () => {
    await withNodes(nodes(SALES), [], async () => {
      const { queries } = services(sha256, [cost("deny")]);
      // The fixture's catalog lists no date, so the split takes pii as well.
      const principal = caller(["viewer", "cost_reader", "pii_reader"]);
      const answer = await queries.queryDataset(principal, {
        dataset,
        aql: `explore { dimensions { d: dim_ecommerce_high_level__dates.calendar_date } measures { v: plan_${SALES} } }`,
        page_size: 1,
      });
      const next = { cursor: answer.next_cursor ?? "", page_size: 1 };
      await expect(
        queries.readQueryPage(principal, answer.result_id, next),
      ).resolves.toBeDefined();
      expect(
        await refusal(
          queries.readQueryPage(
            { ...principal, roles: ["viewer", "pii_reader"] },
            answer.result_id,
            next,
          ),
        ),
      ).toBeInstanceOf(ServiceError);
    });
  });
});

// R3a-H1: a measure's tag holds where the measure is not selected, and ad
// hoc or unlisted fields fail closed.
describe("a semantic tag decided before anfra runs the plan (R3a-H1)", () => {
  const pay = tagPolicy("fix3c_pay", "A person's pay.", {
    mask: "sha256",
    aggregates: "count_only",
  });
  const total = `${orders}.total_order_value_incl_vat`;
  it("refuses a filter on an unselected masked measure before anfra runs it", async () => {
    await withNodes(
      [ordersModel({ total_order_value_incl_vat: ["fix3c_pay"] })],
      [],
      async () => {
        const { queries, asked } = services(sha256, [pay]);
        const aql = `explore { dimensions { k: ${orders}.shipping_country_code } measures { n: count(${orders}.order_id) } filters { ${orders}.order_total_incl_vat_eur > ${total} } }`;
        expect(
          await refusal(queries.queryDataset(viewer(), { dataset, aql })),
        ).toMatchObject({
          status: 403,
          code: "masked_field_filter",
          value: "fix3c_pay",
        });
        expect(asked.rows).toBe(0);
        await expect(
          queries.queryDataset(admin(), { dataset, aql }),
        ).resolves.toBeDefined();
      },
    );
  });
  it("refuses the measure itself before it says which measures share a query", async () => {
    await withNodes(
      [ordersModel({ total_order_value_incl_vat: ["fix3c_pay"] })],
      [],
      async () => {
        const { queries, asked } = services(sha256, [pay]);
        // The plan has no order, so one query would lose its total.
        const aql = `explore { dimensions { k: ${orders}.order_id } measures { plan: plan_total_net_sales_excl_vat, net: total_net_sales_excl_vat, paid: ${total} } filters { ${orders}.order_created_date | month() == @2026-08-01 } }`;
        expect(
          await refusal(queries.queryDataset(viewer(), { dataset, aql })),
        ).toMatchObject({
          status: 403,
          code: "masked_field_use",
          value: "fix3c_pay",
        });
        expect(
          await refusal(queries.queryDataset(admin(), { dataset, aql })),
        ).toMatchObject({ status: 400, code: "measures_not_together" });
        expect(asked.rows).toBe(0);
      },
    );
  });
  it("refuses a rank ordered by a masked measure, as it refuses a sort", async () => {
    await withNodes(
      [ordersModel({ total_order_value_incl_vat: ["fix3c_pay"] })],
      [],
      async () => {
        const { queries, asked } = services(sha256, [pay]);
        const aql = `explore { dimensions { k: ${orders}.shipping_country_code } measures { r: rank(order: ${total} | desc()) } }`;
        expect(
          await refusal(queries.queryDataset(viewer(), { dataset, aql })),
        ).toMatchObject({
          status: 403,
          code: "masked_field_use",
          value: "fix3c_pay",
        });
        expect(asked.rows).toBe(0);
        await expect(
          queries.queryDataset(admin(), { dataset, aql }),
        ).resolves.toBeDefined();
      },
    );
  });
  it("refuses an ad hoc expression over a masked measure", async () => {
    await withNodes(
      [ordersModel({ total_order_value_incl_vat: ["fix3c_pay"] })],
      [],
      async () => {
        const { queries } = services(sha256, [pay]);
        expect(
          await refusal(
            queries.queryDataset(viewer(), {
              dataset,
              aql: `explore { dimensions { k: ${orders}.shipping_country_code } measures { n: ${total} * 1 } }`,
            }),
          ),
        ).toMatchObject({
          status: 403,
          code: "masked_field_use",
          value: "fix3c_pay",
        });
      },
    );
  });
  it("gives a measure its model's map leaves out every tag of its model", async () => {
    await withNodes([ordersModel({ number_of_orders: [] })], [], async () => {
      const { queries } = services();
      expect(
        await refusal(
          queries.queryDataset(viewer(), {
            dataset,
            aql: `explore { measures { t: ${total} } }`,
          }),
        ),
      ).toMatchObject({ status: 403, code: "masked_field_use", value: "pii" });
      // A measure the map lists untagged is not masked.
      await expect(
        queries.queryDataset(viewer(), {
          dataset,
          aql: `explore { measures { o: ${orders}.number_of_orders } }`,
        }),
      ).resolves.toBeDefined();
    });
  });
});

// A page's comparison reads `m0: metric | where(dates)`: the metric under
// those filters, so it carries the metric's tags and its conditions', never
// every tag of the fact behind it (filtered-metrics.ts).
describe("a metric limited by dates inside the query", () => {
  const metric = "total_gross_sales_excl_vat";
  const date = `${orders}.order_created_date`;
  const total = `sum(${orders}.order_total_incl_vat_eur)`;
  const range = (field = date) =>
    `${field} >= @2026-06-01, ${field} <= @2026-07-31`;
  const one = `m0: ${metric} | where(${range()})`;
  const explore = (measures: string) => `explore { measures { ${measures} } }`;
  const alone = `explore { measures { value: ${metric} } filters { ${range()} } }`;
  const metricNode = (attrs: object = {}) => ({
    id: `metric:${dataset}.${metric}`,
    kind: "metric",
    name: metric,
    attrs,
  });
  const dimensionNode = (attrs: object) => ({
    id: `dimension:${date}`,
    kind: "dimension",
    name: "order_created_date",
    attrs,
  });
  const ask = (
    aql: string,
    principal: Principal,
    queries = services().queries,
    input?: QueryTransforms,
  ) =>
    queries.queryDataset(principal, { dataset, aql, ...(input && { input }) });

  it("answers as the metric does under the same filters, split, beside the freshness probe, and for every reader", async () => {
    await withNodes([metricNode()], [], async () => {
      for (const principal of [viewer(), reader()]) {
        const own = (await ask(alone, principal)).result.records[0]?.[0];
        expect(Number(own)).toBeGreaterThan(0);
        const merged = await ask(
          explore(`through: max(${date}), ${one}`),
          principal,
        );
        expect(merged.result.records[0]?.[1]).toBe(own);
        expect(merged.masked_fields).toBeUndefined();
        const country = `dimensions { member: ${orders}.shipping_country_code }`;
        const split = await ask(
          `explore { ${country} measures { ${one} } filters { ${range()} } }`,
          principal,
        );
        const apart = await ask(
          `explore { ${country} measures { value: ${metric} } filters { ${range()} } }`,
          principal,
        );
        expect(apart.result.records.length).toBeGreaterThan(1);
        expect(sorted(split.result.records)).toEqual(
          sorted(apart.result.records),
        );
      }
    });
  });

  it.each([
    ["a chained where", explore(`${one} | where(${range()})`)],
    [
      "another condition",
      explore(
        `m0: ${metric} | where(${range()}, ${orders}.shipping_country_code is 'DK')`,
      ),
    ],
    ["a metric in the where", explore(`m0: ${metric} | where(${metric} > 3)`)],
    ["an expression", explore(`m0: ${metric} * 1 | where(${range()})`)],
    ["parentheses", explore(`m0: (${metric}) | where(${range()})`)],
    ["a comment", `${explore(one)} // x`],
    [
      "a model's measure",
      explore(`m0: ${orders}.total_order_value_incl_vat | where(${range()})`),
    ],
    ["an ad hoc sum", explore(`m0: ${total} | where(${range()})`)],
    ["an ad hoc sum beside it", explore(`${one}, n: ${total}`)],
    [
      "an ad hoc sum under the metric's name",
      explore(`${metric}: ${total}, m1: ${metric} | where(${range()})`),
    ],
    [
      "a name the query defines",
      `const ${metric} = ${total};\n${explore(one)}`,
    ],
    ["two explores", `${explore(one)};\n${explore(one)}`],
    [
      "a select",
      `${orders} | group(${orders}.shipping_country_code) | select(${one})`,
    ],
  ])("keeps every tag of the fact on %s", async (_, aql) => {
    await withNodes([metricNode()], [], async () => {
      const { queries, asked } = services();
      expect(await refusal(ask(aql, viewer(), queries))).toMatchObject({
        status: 403,
        code: "masked_field_use",
        value: "pii",
      });
      expect(asked.compiles).toBeGreaterThan(0);
      // The text is valid: only the mask refuses it.
      await expect(ask(aql, reader(), queries)).resolves.toBeDefined();
    });
  });

  it("never answers a text anfra could read two ways", async () => {
    await withNodes([metricNode()], [], async () => {
      for (const aql of [
        explore(`${one}, m0: ${total} | where(${range()})`),
        explore(`m0: ${total}, m1: m0 | where(${range()})`),
        `measure ${metric} = ${total};\n${explore(one)}`,
        `metric ${metric} = ${total};\n${explore(one)}`,
        `with ${metric} = ${total}\n${explore(one)}`,
        `${explore(one)}\n${explore(one)}`,
      ])
        expect(await refusal(ask(aql, viewer())), aql).toBeInstanceOf(
          ServiceError,
        );
    });
  });

  const none = { filters: [], conditions: [], sorts: [], dateDrills: [] };
  const inCountry = {
    field: `${orders}.shipping_country_code`,
    operator: "is",
    values: ["DK"],
  };
  const pinned = (from: string, to: string) =>
    `(${date} >= @${from} and ${date} <= @${to})`;

  it.each<[string, QueryTransforms]>([
    ["a page's filter", { ...none, filters: [inCountry] }],
    [
      "a filter of two values and the entity",
      {
        ...none,
        filters: [{ ...inCountry, values: ["DK", "SE"] }, inCountry],
      },
    ],
    [
      "an export's pinned periods beside a filter",
      {
        ...none,
        filters: [inCountry],
        conditions: [
          {
            expr: `${pinned("2026-07-01", "2026-07-31")} or ${pinned("2025-07-01", "2025-07-31")}`,
          },
        ],
      },
    ],
  ])("answers as the metric does beside %s", async (_, input) => {
    await withNodes([metricNode()], [], async () => {
      const { queries } = services();
      const whole = (await ask(alone, viewer(), queries)).result.records;
      for (const principal of [viewer(), reader()]) {
        const own = await ask(alone, principal, queries, input);
        expect(Number(own.result.records[0]?.[0])).toBeGreaterThan(0);
        // The input limits the number: it is not the metric's own total.
        expect(own.result.records).not.toEqual(whole);
        const filtered = await ask(explore(one), principal, queries, input);
        expect(filtered.result.records).toEqual(own.result.records);
        expect(filtered.masked_fields).toBeUndefined();
      }
    });
  });

  it.each<[string, Partial<QueryTransforms>, string?]>([
    ["is_not", { filters: [{ ...inCountry, operator: "is_not" }] }],
    [
      "is_null",
      { filters: [{ ...inCountry, operator: "is_null", values: [] }] },
    ],
    [
      "a filter with a modifier",
      {
        filters: [
          {
            field: date,
            operator: "is",
            values: ["2026-06-01"],
            modifier: "month",
          },
        ],
      },
    ],
    [
      "an aggregated filter",
      {
        filters: [
          {
            field: `${orders}.order_id`,
            operator: "greater_than",
            values: ["0"],
            aggregation: "count",
          },
        ],
      },
    ],
    [
      "another filter beside a plain one",
      {
        filters: [inCountry, { ...inCountry, operator: "is_null", values: [] }],
      },
    ],
    ["an or of groups", { filters: [{ or: [{ filters: [inCountry] }] }] }],
    [
      "a condition",
      { conditions: [{ expr: `${orders}.shipping_country_code is 'DK'` }] },
    ],
    ["a condition on the metric", { conditions: [{ expr: `${metric} > 3` }] }],
    [
      "a period with more after it",
      {
        conditions: [
          {
            expr: `${pinned("2026-06-01", "2026-07-31")} or ${inCountry.field} is 'DK'`,
          },
        ],
      },
    ],
    ["a sort", { sorts: [{ field: "m0", direction: "asc" }] }],
    [
      "a date drill",
      { dateDrills: [{ field: date, grain: "year" }] },
      `explore { dimensions { bucket: ${date} | month() } measures { ${one} } }`,
    ],
  ])("keeps every tag of the fact beside %s", async (_, input, aql) => {
    await withNodes([metricNode()], [], async () => {
      const { queries, asked } = services();
      const all = { ...none, ...input };
      expect(
        await refusal(ask(aql ?? explore(one), viewer(), queries, all)),
      ).toMatchObject({ status: 403, code: "masked_field_use", value: "pii" });
      expect(asked.compiles).toBeGreaterThan(0);
      // The input is valid: only the mask refuses it.
      await expect(
        ask(aql ?? explore(one), reader(), queries, all),
      ).resolves.toBeDefined();
    });
  });

  it("refuses a where on a masked field exactly as a filter on it", async () => {
    const customer = `${orders}.customer_id is '5'`;
    const masked = (field: string) => ({
      id: `dbt_column:${field}`,
      kind: "dbt_column",
      name: field.slice(field.indexOf(".") + 1),
      attrs: { policy_tags: ["pii"] },
    });
    await withNodes([metricNode()], [], async () => {
      for (const aql of [
        explore(`m0: ${metric} | where(${range()}, ${customer})`),
        `explore { measures { value: ${metric} } filters { ${range()}, ${customer} } }`,
      ])
        expect(await refusal(ask(aql, viewer())), aql).toMatchObject({
          status: 403,
          code: "masked_field_filter",
          field: `${orders}.customer_id`,
          value: "pii",
        });
    });
    // A structured filter on it, which the plan's proof sees as well.
    await withNodes([metricNode()], [], async () => {
      const { queries, asked } = services();
      const customers = [
        { field: `${orders}.customer_id`, operator: "is", values: ["5"] },
      ];
      const cases: [string, QueryTransforms["filters"]][] = [
        [explore(one), customers],
        [alone, customers],
        // Inside an or group too, beside a group that names no masked field.
        [alone, [{ or: [{ filters: customers }, { filters: [inCountry] }] }]],
      ];
      for (const [aql, filters] of cases)
        expect(
          await refusal(ask(aql, viewer(), queries, { ...none, filters })),
          aql,
        ).toMatchObject({
          status: 403,
          code: "masked_field_filter",
          field: `${orders}.customer_id`,
          value: "pii",
        });
      expect(asked.rows).toBe(0);
    });
    // The exact shape, over a date column that carries the tag.
    await withNodes([metricNode(), masked(date)], [], async () => {
      const { queries, asked } = services();
      for (const aql of [explore(one), alone])
        expect(await refusal(ask(aql, viewer(), queries)), aql).toMatchObject({
          status: 403,
          code: "masked_field_filter",
          field: date,
          value: "pii",
        });
      expect(asked.rows).toBe(0);
    });
  });

  it("gives a condition whose field it cannot vouch for every tag of its model", async () => {
    const own = { policy_tags: ["fix_day"] };
    const day = tagPolicy("fix_day", "A date.", {
      mask: "sha256",
      aggregates: "allowed",
    });
    // Its own tag sits on no column the catalog links, or does not fit and so
    // denies the dimension in any use.
    const unfit = { ...own, policy_tags_unfit: ["fix_day"] };
    for (const [attrs, code] of [
      [own, "masked_field_filter"],
      [unfit, "masked_field_denied"],
    ] as const)
      await withNodes([metricNode(), dimensionNode(attrs)], [], async () => {
        const { queries, asked } = services(sha256, [day]);
        for (const aql of [alone, explore(one)])
          expect(await refusal(ask(aql, viewer(), queries)), aql).toMatchObject(
            {
              status: 403,
              code,
              field: date,
              value: "fix_day",
            },
          );
        expect(asked.rows).toBe(0);
      });
    // A date dimension the catalog does not list.
    const unlisted = "dim_ecommerce_high_level__dates.calendar_date";
    const aql = explore(`m0: ${metric} | where(${range(unlisted)})`);
    // The same date in the query's own filters, beside a listed one.
    const beside = `explore { measures { ${one} } filters { ${range(unlisted)} } }`;
    await withNodes([metricNode()], [], async () => {
      for (const each of [aql, beside])
        expect(await refusal(ask(each, viewer())), each).toMatchObject({
          status: 403,
          code: "masked_field_use",
          value: "pii",
        });
    });
    const listed = {
      id: `dimension:${unlisted}`,
      kind: "dimension",
      name: "calendar_date",
      attrs: {},
    };
    await withNodes([metricNode(), listed], [], async () => {
      for (const each of [aql, beside])
        await expect(ask(each, viewer()), each).resolves.toBeDefined();
    });
    // A structured filter's field is held to the same.
    const channel = { field: `${orders}.channel`, operator: "is" };
    const input = { ...none, filters: [{ ...channel, values: ["Web"] }] };
    await withNodes([metricNode()], [], async () => {
      const { queries } = services();
      await expect(ask(alone, viewer(), queries, input)).resolves.toBeDefined();
      expect(
        await refusal(ask(explore(one), viewer(), queries, input)),
      ).toMatchObject({ status: 403, code: "masked_field_use", value: "pii" });
    });
  });

  it("refuses a metric that carries a masked tag, or that the catalog does not list, as its own query is refused", async () => {
    const pay = (aggregates: "allowed" | "count_only") =>
      tagPolicy("fix_pay", "Pay.", { mask: "sha256", aggregates });
    const tagged = { policy_tags: ["fix_pay"], policy_tags_own: ["fix_pay"] };
    for (const [nodes, policy, code, value] of [
      [[metricNode(tagged)], pay("count_only"), "masked_field_use", "fix_pay"],
      [
        [metricNode({ ...tagged, policy_tags_unfit: ["fix_pay"] })],
        pay("allowed"),
        "masked_field_denied",
        "fix_pay",
      ],
      [[], pay("allowed"), "masked_field_use", "pii"],
    ] as const)
      await withNodes([...nodes], [], async () => {
        const { queries } = services(sha256, [policy]);
        for (const aql of [explore(one), alone])
          expect(await refusal(ask(aql, viewer(), queries)), aql).toMatchObject(
            {
              status: 403,
              code,
              value,
            },
          );
      });
    // A tag that allows the sum leaves both answered.
    await withNodes([metricNode(tagged)], [], async () => {
      const { queries } = services(sha256, [pay("allowed")]);
      for (const aql of [explore(one), alone])
        await expect(ask(aql, viewer(), queries)).resolves.toBeDefined();
    });
  });
});

// A page figure reads `metric | where(field == 'value')`: the metric under
// that filter, so it carries the metric's tags and the field's, never every
// tag of the fact behind it (filtered-metrics.ts).
describe("a metric limited to values of a field", () => {
  const metric = "total_gross_sales_excl_vat";
  const date = `${orders}.order_created_date`;
  const country = `${orders}.shipping_country_code`;
  const customer = `${orders}.customer_id`;
  const products = "dim_products_base__products";
  const total = `sum(${orders}.order_total_incl_vat_eur)`;
  const period = { start: "2026-06-01", end: "2026-07-31" };
  const range = `${date} >= @2026-06-01, ${date} <= @2026-07-31`;
  const node = (id: string, attrs: object = {}) => ({
    id,
    kind: id.slice(0, id.indexOf(":")),
    name: id.slice(Math.max(id.lastIndexOf("."), id.indexOf(":")) + 1),
    attrs,
  });
  const metricNode = (attrs: object = {}) =>
    node(`metric:${dataset}.${metric}`, attrs);
  const figure = (field: string, ...values: string[]) => ({
    metric,
    where: [{ field, label: "", values }],
  });
  const danish = figureAql(figure(country, "DK"));
  const ask = (
    aql: string,
    principal: Principal,
    queries = services().queries,
  ) => queries.queryDataset(principal, { dataset, aql });
  const options = { anonymous: false, date, range: period };
  // The table page-markdown.ts writes, sorted by the limited column.
  const markdown = (measures: string, sort = "column_2") =>
    `explore { dimensions { column_0: ${country} } measures { ${measures} } filters { ${range} } sorts { ${sort} desc } }`;

  // Each text a page writes, and the same block of the whole metric under the
  // query's own filter on the field. The whole column beside a limited one is
  // the metric's own.
  const own = (aql: string) =>
    aql.replace("filters { ", `filters { ${country} == 'DK', `);
  it.each<[string, string, string]>([
    [
      "a tile",
      scalarAql(danish, date, period),
      own(scalarAql(metric, date, period)),
    ],
    [
      "a trend",
      seriesAql(danish, date, period, "week"),
      own(seriesAql(metric, date, period, "week")),
    ],
    [
      "a breakdown",
      breakdownAql(
        {
          dataset,
          date,
          by: country,
          tiles: [{ index: 0, ...figure(country, "DK", "SE") }],
        },
        period,
      ),
      breakdownAql(
        { dataset, date, by: country, tiles: [{ index: 0, metric }] },
        period,
      ).replace("filters { ", `filters { ${country} in ['DK', 'SE'], `),
    ],
    [
      "a table's columns",
      tableColumnsQuery(country, [danish], options).aql,
      own(tableColumnsQuery(country, [metric], options).aql),
    ],
    [
      "a cut table's columns",
      tableColumnsQuery(country, [danish], { ...options, anonymous: true }).aql,
      own(
        tableColumnsQuery(country, [metric], { ...options, anonymous: true })
          .aql,
      ),
    ],
    [
      "a Total row",
      tableTotalQuery([danish], options).aql,
      own(tableTotalQuery([metric], options).aql),
    ],
    [
      "a table in Markdown, sorted by the figure",
      markdown(`column_2: ${danish}`),
      own(markdown(`column_2: ${metric}`)),
    ],
  ])(
    "answers %s as the metric does under the same filter",
    async (_, aql, alone) => {
      await withNodes([metricNode()], [], async () => {
        for (const principal of [viewer(), reader()]) {
          const expected = await ask(alone, principal);
          expect(Number(expected.result.records[0]?.at(-1))).toBeGreaterThan(0);
          const limited = await ask(aql, principal);
          // Rows the filter leaves out stay beside a limited figure, empty.
          expect(
            sorted(limited.result.records.filter((row) => row.at(-1) !== null)),
          ).toEqual(sorted(expected.result.records));
          expect(limited.masked_fields).toBeUndefined();
        }
      });
    },
  );

  it("answers a limited figure beside the whole metric, in one period, two and a table", async () => {
    // A segment is an ad hoc dimension: it takes every tag of its own model.
    const segmented = [`model:${products}`, `dbt_model:${products}`] as const;
    const nodes = [metricNode(), ...segmented.map((id) => node(id))];
    await withNodes(nodes, [[...segmented]], async () => {
      const merged = (figure: string) =>
        `explore { measures { m0: ${metric} | where(${range}), m1: ${figure} | where(${range}) } filters { ${range} } }`;
      for (const aql of [
        merged(danish),
        tableTotalQuery([metric, danish], options).aql,
        tableColumnsQuery(country, [metric, danish], options).aql,
        markdown(`column_1: ${metric}, column_2: ${danish}`),
        `dimension ${products}.page_segment_c = coalesce(${products}.product_category, '');\nexplore { dimensions { c: ${products}.page_segment_c } measures { whole: ${metric}, part: ${danish} } filters { ${range} } }`,
      ]) {
        const masked = await ask(aql, viewer());
        const open = await ask(aql, reader());
        expect(sorted(masked.result.records)).toEqual(
          sorted(open.result.records),
        );
        const [whole, part] =
          masked.result.records
            .map((row) => row.slice(-2).map(Number))
            .sort((left, right) => (right[1] ?? 0) - (left[1] ?? 0))[0] ?? [];
        expect(part).toBeGreaterThan(0);
        expect(whole).toBeGreaterThanOrEqual(part ?? 0);
      }
    });
  });

  it("answers a limited figure under a page's filter and an export's pinned periods", async () => {
    const input: QueryTransforms = {
      filters: [{ field: country, operator: "is", values: ["DK", "SE"] }],
      conditions: [
        { expr: `(${date} >= @2026-07-01 and ${date} <= @2026-07-31)` },
      ],
      sorts: [],
      dateDrills: [],
    };
    await withNodes([metricNode()], [], async () => {
      const { queries } = services();
      const answer = async (principal: Principal, aql: string) =>
        (await queries.queryDataset(principal, { dataset, aql, input })).result
          .records;
      const aql = scalarAql(danish, date, period);
      const masked = await answer(viewer(), aql);
      expect(Number(masked[0]?.[0])).toBeGreaterThan(0);
      expect(masked).toEqual(await answer(reader(), aql));
      expect(masked).toEqual(
        await answer(viewer(), own(scalarAql(metric, date, period))),
      );
    });
  });

  it.each([
    [
      "an and",
      `value: ${metric} | where(${country} == 'DK' and ${country} == 'DK')`,
    ],
    ["is", `value: ${metric} | where(${country} is 'DK')`],
    ["a list of one", `value: ${metric} | where(${country} in ['DK'])`],
    ["two limits", `value: ${danish} | where(${country} == 'DK')`],
    [
      "a limit after the dates",
      `m0: ${metric} | where(${range}) | where(${country} == 'DK')`,
    ],
    ["an expression", `value: ${metric} * 1 | where(${country} == 'DK')`],
    ["parentheses", `value: (${danish})`],
    [
      "a model's measure",
      `value: ${orders}.total_order_value_incl_vat | where(${country} == 'DK')`,
    ],
    ["an ad hoc sum", `value: ${total} | where(${country} == 'DK')`],
    ["an ad hoc sum beside it", `value: ${danish}, n: ${total}`],
    [
      "an ad hoc sum under the metric's name",
      `${metric}: ${total}, value: ${danish}`,
    ],
    [
      "a metric under another's name",
      `${metric}: total_net_sales_excl_vat, value: ${danish}`,
    ],
  ])("keeps every tag of the fact on %s", async (_, measures) => {
    await withNodes([metricNode()], [], async () => {
      const { queries, asked } = services();
      const aql = `explore { measures { ${measures} } filters { ${range} } }`;
      expect(await refusal(ask(aql, viewer(), queries))).toMatchObject({
        status: 403,
        code: "masked_field_use",
        value: "pii",
      });
      expect(asked.compiles).toBeGreaterThan(0);
      // The text is valid: only the mask refuses it.
      await expect(ask(aql, reader(), queries)).resolves.toBeDefined();
    });
  });

  it("refuses a limit on the masked field in every block, as a filter on it", async () => {
    const limited = figureAql(figure(customer, "5", "6"));
    await withNodes([metricNode()], [], async () => {
      const { queries, asked } = services();
      for (const aql of [
        scalarAql(limited, date, period),
        `explore { measures { m0: ${metric} | where(${range}), m1: ${limited} | where(${range}) } filters { ${range} } }`,
        seriesAql(limited, date, period, "week"),
        tableColumnsQuery(country, [metric, limited], options).aql,
        tableTotalQuery([metric, limited], options).aql,
        markdown(`column_1: ${metric}, column_2: ${limited}`),
        scalarAql(metric, date, period).replace(
          "filters { ",
          `filters { ${customer} in ['5', '6'], `,
        ),
      ])
        expect(await refusal(ask(aql, viewer(), queries)), aql).toMatchObject({
          status: 403,
          code: "masked_field_filter",
          field: customer,
          value: "pii",
        });
      expect(asked.rows).toBe(0);
    });
  });

  it("gives a limit whose field it cannot vouch for every tag of its model", async () => {
    const page = (field: string) =>
      scalarAql(figureAql(figure(field, "direct")), date, period);
    // A dimension the catalog does not list, and one whose own tag sits on no
    // column it links.
    const channel = `${orders}.channel`;
    const unlisted = page(channel);
    const tag = tagPolicy("fix_channel", "A channel.", {
      mask: "sha256",
      aggregates: "allowed",
    });
    const own = node(`dimension:${channel}`, { policy_tags: ["fix_channel"] });
    await withNodes([metricNode()], [], async () => {
      const { queries } = services(sha256, [tag]);
      expect(await refusal(ask(unlisted, viewer(), queries))).toMatchObject({
        status: 403,
        code: "masked_field_use",
        value: "pii",
      });
    });
    await withNodes([metricNode(), own], [], async () => {
      const { queries, asked } = services(sha256, [tag]);
      expect(await refusal(ask(unlisted, viewer(), queries))).toMatchObject({
        status: 403,
        code: "masked_field_filter",
        field: channel,
        value: "fix_channel",
      });
      expect(asked.rows).toBe(0);
    });
    await withNodes(
      [metricNode(), node(`dimension:${channel}`)],
      [],
      async () => {
        await expect(ask(unlisted, viewer())).resolves.toBeDefined();
      },
    );
  });

  it("refuses a limited metric that carries a masked tag, sorted or not, as the metric is refused", async () => {
    const pay = tagPolicy("fix_pay", "Pay.", {
      mask: "sha256",
      aggregates: "count_only",
    });
    const tagged = { policy_tags: ["fix_pay"], policy_tags_own: ["fix_pay"] };
    await withNodes([metricNode(tagged)], [], async () => {
      const { queries } = services(sha256, [pay]);
      for (const block of [
        (measure: string) => scalarAql(measure, date, period),
        (measure: string) => markdown(`column_2: ${measure}`, "column_0"),
        (measure: string) => markdown(`column_2: ${measure}`),
      ]) {
        const alone = await refusal(ask(block(metric), viewer(), queries));
        expect(alone).toMatchObject({ status: 403, value: "fix_pay" });
        const limited = await refusal(ask(block(danish), viewer(), queries));
        expect(limited).toMatchObject({
          status: 403,
          code: (alone as ServiceError).code,
          value: "fix_pay",
        });
      }
    });
  });
});

// A metric's own tag sits on no column and no model, so a computed field
// takes it from the name the query writes.
describe("a computed field over a metric with its own tag", () => {
  const metric = "total_gross_sales_excl_vat";
  const plain = "number_of_orders";
  const country = `${orders}.shipping_country_code`;
  const date = `${orders}.order_created_date`;
  const range = `${date} >= @2026-06-01, ${date} <= @2026-07-31`;
  const explore = (measures: string, rest = "") =>
    `explore { dimensions { k: ${country} } measures { ${measures} } ${rest} }`;
  // The fact's own pii is allowed here, so only the metric's tag can refuse.
  const open = pii({ mask: "sha256", aggregates: "allowed" });
  const pay = (attrs: object = {}) =>
    tagPolicy("fix_own", "Pay.", {
      mask: "sha256",
      aggregates: "count_only",
      ...attrs,
    });
  const node = (name: string, tags: string[], more: object = {}) => ({
    id: `metric:${dataset}.${name}`,
    kind: "metric",
    name,
    attrs: { policy_tags: tags, policy_tags_own: tags, ...more },
  });
  // Every model the metric reads, as the sync lists them: a relation the
  // catalog cannot name would take every tag and hide what is tested.
  const lines = "fct_orders_base__order_lines";
  const model = (name: string) => ({
    id: `model:${name}`,
    kind: "model",
    name,
    attrs: { measure_policy_tags: {}, measure_policy_tags_own: {} },
  });
  const mart = (name: string) => ({
    id: `dbt_model:${name}`,
    kind: "dbt_model",
    name,
    attrs: {},
  });
  const edges = [orders, lines].map((name): [string, string] => [
    `model:${name}`,
    `dbt_model:${name}`,
  ]);
  const nodes = [
    ...[orders, lines].flatMap((name) => [model(name), mart(name)]),
    node(metric, ["fix_own"]),
    node(plain, []),
  ];
  const ask = (
    queries: ReturnType<typeof services>["queries"],
    principal: Principal,
    aql: string,
    input?: QueryTransforms,
  ) =>
    queries.queryDataset(principal, { dataset, aql, ...(input && { input }) });

  it.each([
    ["the metric itself", explore(`n: ${metric}`)],
    ["arithmetic", explore(`n: ${metric} * 1`)],
    ["a negative", explore(`n: 0 - ${metric}`)],
    ["parentheses", explore(`n: (${metric})`)],
    ["coalesce", explore(`n: coalesce(${metric}, 0)`)],
    ["a share", explore(`n: ${metric} / ${plain}`)],
    [
      "a chained where",
      explore(`n: ${metric} | where(${range}) | where(${country} is 'DK')`),
    ],
    ["of_all", explore(`n: ${metric} | of_all(${country})`)],
    [
      "a relative period",
      explore(`n: ${metric} | relative_period(${date}, interval(-1 month))`),
    ],
    ["a case", explore(`n: case(when: ${metric} > 3, then: 1, else: 0)`)],
    ["another metric's name", explore(`${plain}: ${metric} * 1`)],
    ["a constant", `const x = ${metric} * 1;\nexplore { measures { n: x } }`],
    [
      "a select",
      `${orders} | group(${country}) | select(${country}, n: ${metric} * 1)`,
    ],
    [
      "a select of the metric",
      `${orders} | group(${country}) | select(${country}, ${metric})`,
    ],
    [
      "a nested average",
      explore(`n: avg(${orders} | group(${date}) | select(v: ${metric}), v)`),
    ],
  ])("refuses %s", async (_, aql) => {
    await withNodes(nodes, edges, async () => {
      const { queries, asked } = services(open, [pay()]);
      expect(await refusal(ask(queries, reader(), aql))).toMatchObject({
        status: 403,
        value: "fix_own",
      });
      expect(asked.compiles).toBeGreaterThan(0);
      // The text is valid: only the mask refuses it.
      await expect(ask(queries, admin(), aql)).resolves.toBeDefined();
    });
  });

  // A median is no aggregate a masked plan names, so nothing but its call says
  // it is one. The reader sees the fact's own pii, so only the tag refuses.
  const ship = "median_time_to_ship_in_hours";
  const median = `${orders}.${ship}`;
  it.each([
    ["arithmetic", `${median} * 1`],
    [
      "an alias in a select",
      `unique(${country}) | select(k: ${country}, v: ${median})`,
    ],
    [
      "coalesce in a select",
      `${orders} | group(${country}) | select(${country}, v: coalesce(${median}, 0))`,
    ],
    [
      "a listed metric's name",
      `unique(${country}) | select(k: ${country}, ${plain}: ${median} * 1)`,
    ],
    [
      "a window",
      `unique(${country}) | select(k: ${country}, v: previous(${median}, order: ${country}))`,
    ],
  ])("refuses a median as %s", async (_, aql) => {
    // The plan shows no tag of a metric: the catalog holds it by name alone.
    const tagged = node(ship, ["fix_own"]);
    await withNodes([...nodes.slice(0, 4), tagged], edges, async () => {
      for (const attrs of [{}, { mask: "deny", aggregates: "deny" }]) {
        const { queries, asked } = services(open, [pay(attrs)]);
        expect(await refusal(ask(queries, reader(), aql))).toMatchObject({
          status: 403,
          value: "fix_own",
        });
        expect(asked.compiles).toBeGreaterThan(0);
        await expect(ask(queries, admin(), aql)).resolves.toBeDefined();
      }
    });
  });

  it("masks a plain breakdown under a metric's name as the field it is", async () => {
    const tagged = {
      id: `dimension:${country}`,
      kind: "dimension",
      name: "shipping_country_code",
      attrs: { policy_tags: ["fix_own"] },
    };
    await withNodes(
      [...nodes.slice(0, 4), node(plain, []), tagged],
      edges,
      async () => {
        const { queries } = services(open, [pay()]);
        const shown = await ask(
          queries,
          reader(),
          `${orders} | select(${plain}: ${country})`,
        );
        expect(shown.masked_fields).toMatchObject([{ tag: "fix_own" }]);
        for (const [value] of shown.result.records.slice(0, 5))
          expect(value).toMatch(/^h_[0-9a-f]{16}$/);
      },
    );
  });

  it("refuses a filter on a measure whose tag sits on a model the plan does not read", async () => {
    const measure = "number_of_delivered_orders";
    const tagged = {
      id: "model:fct_orders_base__returns",
      kind: "model",
      name: "fct_orders_base__returns",
      attrs: {
        measure_policy_tags: { [measure]: ["fix_own"] },
        measure_policy_tags_own: { [measure]: ["fix_own"] },
      },
    };
    await withNodes([...nodes.slice(0, 4), tagged], edges, async () => {
      const { queries } = services(open, [pay()]);
      const aql = explore(
        `n: ${plain}`,
        `filters { ${orders}.${measure} > 1 }`,
      );
      expect(await refusal(ask(queries, reader(), aql))).toMatchObject({
        status: 403,
        code: "masked_field_filter",
        value: "fix_own",
      });
      await expect(ask(queries, admin(), aql)).resolves.toBeDefined();
    });
  });

  it("reads a longer metric's name as its own", async () => {
    // Not plan_: that names the metric's targets, which follow its value.
    const longer = `net_${metric}`;
    await withNodes([...nodes, node(longer, [])], edges, async () => {
      const { queries } = services(open, [pay()]);
      const named = (name: string) =>
        explore(`${name}: sum(${orders}.order_total_incl_vat_eur) * 1`);
      await expect(
        ask(queries, reader(), named(longer)),
      ).resolves.toBeDefined();
      // A longer word the catalog does not list may hold the metric.
      expect(
        await refusal(ask(queries, reader(), named(`other_${metric}`))),
      ).toMatchObject({ status: 403, value: "fix_own" });
    });
  });

  it("refuses a metric the query defines over it, with a threshold or a root", async () => {
    await withNodes(nodes, edges, async () => {
      const { queries, asked } = services(open, [pay()]);
      for (const z of [
        `case(when: ${metric} > 1000, then: ${plain})`,
        `sqrt(1000 - ${metric})`,
      ])
        for (const measures of ["z", `z, n: ${plain}`])
          expect(
            await refusal(
              ask(queries, viewer(), `metric z = ${z}; ${explore(measures)}`),
            ),
            z,
          ).toMatchObject({
            status: 403,
            code: "masked_field_use",
            value: "fix_own",
          });
      expect(asked.rows).toBe(0);
    });
  });

  it("shows no value of it through the columns of another statement", async () => {
    await withNodes(nodes, edges, async () => {
      const { queries, asked } = services(open, [pay()]);
      const other = `explore { dimensions { k: ${country} } measures { z: ${plain} }`;
      const own = `${orders} | group(${country}) | select(k: ${country}, z: ${metric})`;
      for (const aql of [
        `${other} }; ${own}`,
        `${other} filters { ${country} != 'x\\' } }; ${own}\n// ' } }`,
      ]) {
        expect(await refusal(ask(queries, viewer(), aql)), aql).toMatchObject({
          status: 403,
          value: "fix_own",
        });
        await expect(ask(queries, admin(), aql), aql).resolves.toBeDefined();
      }
      expect(asked.rows).toBe(2);
    });
  });
  it("denies it where the tag's mask does not fit the metric", async () => {
    const unfit = node(metric, ["fix_own"], { policy_tags_unfit: ["fix_own"] });
    await withNodes([...nodes.slice(0, -2), unfit], edges, async () => {
      const { queries } = services(open, [pay({ aggregates: "allowed" })]);
      for (const measure of [metric, `${metric} * 1`])
        expect(
          await refusal(ask(queries, viewer(), explore(`n: ${measure}`))),
          measure,
        ).toMatchObject({
          status: 403,
          code: "masked_field_denied",
          value: "fix_own",
        });
    });
  });

  it("answers it where the tag allows the metric, and leaves a date's month beside it in the clear", async () => {
    await withNodes(nodes, edges, async () => {
      const { queries } = services(open, [pay({ aggregates: "allowed" })]);
      const aql = `explore { dimensions { bucket: ${date} | month() } measures { n: ${metric} * 1 } sorts { bucket asc } }`;
      const shown = await ask(queries, viewer(), aql);
      const real = await ask(queries, admin(), aql);
      expect(shown.result.records.length).toBeGreaterThan(1);
      expect(shown.result.records).toEqual(real.result.records);
      expect(shown.masked_fields).toBeUndefined();
    });
  });

  it("leaves every query that does not name the metric as it was", async () => {
    await withNodes(nodes, edges, async () => {
      const { queries } = services(open, [pay()]);
      const none = { filters: [], conditions: [], sorts: [], dateDrills: [] };
      // A filter's value is data: it names no metric.
      const input = {
        ...none,
        filters: [{ field: country, operator: "is_not", values: [metric] }],
      };
      for (const measure of [
        `${plain} * 1`,
        `sum(${orders}.order_total_incl_vat_eur)`,
      ])
        await expect(
          ask(queries, viewer(), explore(`n: ${measure}`), input),
          measure,
        ).resolves.toBeDefined();
    });
  });
});

// General M1: a measure's inherited tag sits on the column it reads, so
// it marks no aggregate; only its own tag does.
describe("a measure's inherited tag (general M1)", () => {
  const sortedCount = `explore { dimensions { k: ${orders}.shipping_country_code } measures { n: count(${orders}.order_id) } sorts { n desc } }`;
  it("leaves a sort on an unrelated count to pass", async () => {
    await withNodes(
      [
        ordersModel(
          { number_of_ordering_customers: ["pii"], number_of_orders: [] },
          { number_of_ordering_customers: [], number_of_orders: [] },
        ),
      ],
      [],
      async () => {
        const { queries } = services();
        await expect(
          queries.queryDataset(viewer(), { dataset, aql: sortedCount }),
        ).resolves.toBeDefined();
      },
    );
  });
  it("still marks every aggregate with a measure's own tag", async () => {
    await withNodes(
      [
        ordersModel(
          { number_of_ordering_customers: ["pii"] },
          { number_of_ordering_customers: ["pii"] },
        ),
      ],
      [],
      async () => {
        const { queries, asked } = services();
        expect(
          await refusal(
            queries.queryDataset(viewer(), { dataset, aql: sortedCount }),
          ),
        ).toMatchObject({
          status: 403,
          code: "masked_field_use",
          value: "pii",
        });
        expect(asked.rows).toBe(0);
      },
    );
  });
});

// General Medium of fix 3d: a tag the fallback gave a metric sits on no
// column, so the checker never sees it in the plan. Any aggregate may be the
// metric, so a sort or a filter on one is refused under count_only.
describe("a fallback metric's tags (fix 3e)", () => {
  const metric = (fallback: boolean) => ({
    id: `metric:${dataset}.total_net_sales_excl_vat`,
    kind: "metric",
    name: "total_net_sales_excl_vat",
    attrs: {
      policy_tags: ["pii"],
      policy_tags_own: [],
      ...(fallback && { policy_tags_fallback: true }),
    },
  });
  const counted = (rest: string) =>
    `explore { dimensions { k: ${orders}.shipping_country_code } measures { n: count(${orders}.order_id) } ${rest} }`;
  it("refuses a sort or a filter on an aggregate under count_only", async () => {
    await withNodes([metric(true)], [], async () => {
      const { queries, asked } = services();
      for (const [rest, code] of [
        ["sorts { n desc }", "masked_field_use"],
        ["filters { n > 3 }", "masked_field_filter"],
      ] as const)
        expect(
          await refusal(
            queries.queryDataset(viewer(), { dataset, aql: counted(rest) }),
          ),
          rest,
        ).toMatchObject({ status: 403, code, value: "pii" });
      expect(asked.rows).toBe(0);
    });
  });
  it("places the tag on the columns it reads without the fallback", async () => {
    await withNodes([metric(false)], [], async () => {
      const { queries } = services();
      for (const rest of ["sorts { n desc }", "filters { n > 3 }"])
        await expect(
          queries.queryDataset(viewer(), { dataset, aql: counted(rest) }),
          rest,
        ).resolves.toBeDefined();
    });
  });
});

describe("a tag whose mask does not fit its column (S3a-H5)", () => {
  it("denies the column before anfra streams any row", async () => {
    await migrator.query(
      `update catalog_node set attrs = attrs || '{"policy_tags_unfit":["pii"]}'::jsonb where id = $1`,
      [TAGGED],
    );
    try {
      const { queries, asked } = services(
        pii({ mask: "last4", aggregates: "allowed" }),
      );
      expect(
        await refusal(
          queries.queryDataset(viewer(), { dataset, aql: byCustomer }),
        ),
      ).toMatchObject({
        status: 403,
        code: "masked_field_denied",
        field: `${orders}.customer_id`,
        value: "pii",
      });
      expect(asked.rows).toBe(0);
      // A caller who may unmask the tag reads the real value.
      await expect(
        queries.queryDataset(reader(), { dataset, aql: byCustomer }),
      ).resolves.toBeDefined();
    } finally {
      await migrator.query(
        "update catalog_node set attrs = attrs - 'policy_tags_unfit' where id = $1",
        [TAGGED],
      );
    }
  });
});

describe("a column the served run's lineage step flags (policy tags safety net)", () => {
  // A project that skipped mb check: shipping_country_code derives from a pii
  // column and declares no tag, so the lineage step flags it before publish.
  const FLAGGED = `dbt_column:${orders}.shipping_country_code`;
  const byCountry = `explore { dimensions { s: ${orders}.shipping_country_code } measures { n: count(${orders}.order_id) } }`;
  const DETAIL = {
    pii: {
      code: "policy_tags.lineage_untagged",
      origin: "shop.customers.email",
      suggestion:
        "mb tags apply pii shop.customers.email --downstream; or declassify it.",
      relations: [orders],
    },
  };
  const denied = {
    status: 403,
    code: "policy_tags.lineage_untagged",
    value: "pii",
    suggestion:
      "mb tags apply pii shop.customers.email --downstream; or declassify it.",
  };
  // The reader sees the flagged column, its model and what it derives from.
  let upstream: Awaited<ReturnType<typeof catalogColumn>>;
  let column: Awaited<ReturnType<typeof catalogColumn>>;
  let model: Awaited<ReturnType<typeof catalogModel>>;
  beforeAll(async () => {
    model = await catalogModel(migrator, orders, [dataset]);
    upstream = await catalogColumn(migrator, "raw", "shop.customers.email", [
      dataset,
    ]);
    column = await catalogColumn(
      migrator,
      "dbt",
      `${orders}.shipping_country_code`,
      [dataset],
    );
  });
  afterAll(async () => {
    await upstream.drop();
    await column.drop();
    await model.drop();
  });

  const catalogNodes = async () =>
    (
      await migrator.query<{ n: number }>(
        "select count(*)::int as n from catalog_node where id = $1 and attrs ? 'policy_tags_lineage_untagged'",
        [FLAGGED],
      )
    ).rows;

  it("denies the column to every caller, admins included, before anfra streams a row, while the catalog has not copied the flag", async () => {
    // Published, catalog not yet run: only the lineage step's table names
    // the flag (the publish-to-catalog window).
    const served = await serveFlaggedRun(migrator, { [FLAGGED]: DETAIL });
    try {
      expect(await catalogNodes()).toEqual([{ n: 0 }]);
      for (const principal of [viewer(), reader(), admin()]) {
        const { queries, asked } = services();
        const refused = await refusal(
          queries.queryDataset(principal, { dataset, aql: byCountry }),
        );
        expect(refused).toMatchObject({
          ...denied,
          field: `${orders}.shipping_country_code`,
        });
        expect((refused as Error).message).toContain("shop.customers.email");
        expect(asked.rows).toBe(0);
      }
      // A query that does not read the column still answers.
      await expect(
        services().queries.queryDataset(admin(), { dataset, aql: byCustomer }),
      ).resolves.toBeDefined();
    } finally {
      await served.drop();
    }
  });

  it("names neither an upstream nor a flagged column the reader may not see, in a query's refusal and a stored answer's", async () => {
    const before = await serveFlaggedRun(migrator);
    const { queries } = services();
    const principal = viewer();
    const stored = await queries.queryDataset(principal, {
      dataset,
      aql: byCountry,
      page_size: 2,
    });
    const said = (error: unknown) => {
      expect(error).toBeInstanceOf(ServiceError);
      const { message, code, field, value, rule, suggestion } =
        error as ServiceError;
      expect({ code, value }).toEqual({ code: denied.code, value: "pii" });
      return {
        field,
        text: JSON.stringify([message, field, rule, suggestion]),
      };
    };
    const refusals = async () => [
      said(
        await refusal(
          services().queries.queryDataset(viewer(), {
            dataset,
            aql: byCountry,
          }),
        ),
      ),
      said(
        await refusal(queries.downloadQueryResult(principal, stored.result_id)),
      ),
    ];
    // The upstream sits in a dataset this reader may not describe.
    await upstream.show(["another_dataset"]);
    const flagged = await serveFlaggedRun(migrator, { [FLAGGED]: DETAIL });
    try {
      const [asked, read] = await refusals();
      expect(asked?.field).toBe(`${orders}.shipping_country_code`);
      expect(read?.field).toBe("result_id");
      for (const each of [asked, read])
        expect(each?.text).not.toContain("customers");
    } finally {
      await flagged.drop();
    }
    // A flag that counts by its column's name may sit on a model of any
    // dataset: that model is not named either.
    const elsewhere = await serveFlaggedRun(migrator, {
      "dbt_column:payroll_2026.shipping_country_code": {
        pii: {
          ...DETAIL.pii,
          suggestion:
            "mb tags apply pii payroll_2026.shipping_country_code --upstream",
        },
      },
    });
    try {
      const [asked, read] = await refusals();
      expect(asked?.field).toBe("aql");
      expect(read?.field).toBe("result_id");
      for (const each of [asked, read]) {
        expect(each?.text).not.toContain("payroll");
        expect(each?.text).not.toContain("customers");
      }
    } finally {
      await elsewhere.drop();
      await upstream.show([dataset]);
      await before.drop();
    }
  });

  it("answers a query on another model while a column of the same name is flagged", async () => {
    // 15 December 2026: one flagged model refused every query that read any
    // column of one of its names (locked-reads_security_test.ts).
    const other = "dbt_column:other_visits.shipping_country_code";
    const serve = (relation?: string, carried?: string) =>
      serveFlaggedRun(
        migrator,
        { [other]: { pii: { ...DETAIL.pii, ...(carried && { carried }) } } },
        {
          columns: {
            [other]: { tags: [], ...(relation && { relation }) },
            [FLAGGED]: { tags: [] },
          },
        },
      );
    // The refusals below name that column, which the reader sees.
    const visits = await catalogColumn(
      migrator,
      "dbt",
      "other_visits.shipping_country_code",
      [dataset],
    );
    onTestFinished(() => visits.drop());
    const served = await serve("other_visits", "down");
    try {
      for (const principal of [viewer(), admin()])
        await expect(
          services().queries.queryDataset(principal, {
            dataset,
            aql: byCountry,
          }),
        ).resolves.toBeDefined();
    } finally {
      await served.drop();
    }
    for (const uncertain of [
      // A run that names no relation may serve any model under any name.
      () => serve(undefined, "down"),
      // A flag not carried down may leave another model's column unflagged.
      () => serve("other_visits"),
    ]) {
      const run = await uncertain();
      try {
        expect(
          await refusal(
            services().queries.queryDataset(admin(), {
              dataset,
              aql: byCountry,
            }),
          ),
        ).toMatchObject(denied);
      } finally {
        await run.drop();
      }
    }
  });

  it("refuses a stored answer's pages and CSV once a column is flagged after it was stored", async () => {
    const before = await serveFlaggedRun(migrator);
    const { queries } = services();
    const principal = admin();
    const first = await queries.queryDataset(principal, {
      dataset,
      aql: byCountry,
      page_size: 2,
    });
    const served = await serveFlaggedRun(migrator, { [FLAGGED]: DETAIL });
    try {
      expect(
        await refusal(queries.downloadQueryResult(principal, first.result_id)),
      ).toMatchObject({ ...denied, field: "result_id" });
      if (first.next_cursor !== null)
        expect(
          await refusal(
            queries.readQueryPage(principal, first.result_id, {
              cursor: first.next_cursor,
              page_size: 2,
            }),
          ),
        ).toMatchObject({ ...denied, field: "result_id" });
    } finally {
      await served.drop();
      await before.drop();
    }
  });

  it("answers again once a run's lineage step flags nothing, as after the project declares the tag", async () => {
    const served = await serveFlaggedRun(migrator);
    try {
      await expect(
        services().queries.queryDataset(admin(), { dataset, aql: byCountry }),
      ).resolves.toBeDefined();
    } finally {
      await served.drop();
    }
  });

  it("refuses with catalog_unavailable when the served run has no lineage record and the project declares a tag", async () => {
    const tag = "policy_tag:fix4c_unrecorded";
    await migrator.query(
      `insert into catalog_node (id, kind, layer, name, attrs)
       values ($1, 'policy_tag', 'semantic', 'fix4c_unrecorded', $2::jsonb)
       on conflict (id) do nothing`,
      [
        tag,
        JSON.stringify({
          name: "fix4c_unrecorded",
          mask: "sha256",
          aggregates: "count_only",
          description: "A test tag.",
          applies_when: "Never.",
          examples: [],
        }),
      ],
    );
    const served = await serveFlaggedRun(migrator, {}, { recorded: false });
    try {
      for (const aql of [byCountry, byCustomer]) {
        const principal = admin();
        const { queries, asked } = services();
        const refused = await refusal(
          queries.queryDataset(principal, { dataset, aql }),
        );
        expect(refused).toMatchObject({
          status: 503,
          code: "unavailable",
          field: "run_id",
          value: served.run,
        });
        expect(asked.rows).toBe(0);
        expect(
          (
            await migrator.query<{ reason: string }>(
              "select reason from audit_event where principal_id = $1 and action = 'query' order by id desc limit 1",
              [principal.id],
            )
          ).rows,
        ).toEqual([{ reason: "catalog_unavailable" }]);
      }
    } finally {
      await served.drop();
      await migrator.query("delete from catalog_node where id = $1", [tag]);
    }
  });
});

describe("a column the served run declares before the catalog sync (wave 4c)", () => {
  // A new column with a declared pii tag: the lineage step recorded its tag
  // for the run before publish, and the catalog sync has not run yet.
  const COUNTRY = `dbt_column:${orders}.shipping_country_code`;
  const byCountry = `explore { dimensions { s: ${orders}.shipping_country_code } measures { n: count(${orders}.order_id) } }`;

  it("masks the column for a caller who may not unmask the tag while the catalog shows no tag", async () => {
    const shown = await migrator.query(
      "select 1 from catalog_node where id = $1 and attrs ? 'policy_tags'",
      [COUNTRY],
    );
    expect(shown.rows).toEqual([]);
    const served = await serveFlaggedRun(
      migrator,
      {},
      { columns: { [COUNTRY]: { tags: ["pii"] } } },
    );
    try {
      const { queries } = services();
      const masked = await queries.queryDataset(viewer(), {
        dataset,
        aql: byCountry,
      });
      expect(masked.masked_fields).toEqual([
        expect.objectContaining({ field: "s", tag: "pii", mask: "sha256" }),
      ]);
      expect(masked.result.records.length).toBeGreaterThan(0);
      expect(
        masked.result.records.every(
          ([value]) =>
            value === null ||
            (typeof value === "string" && /^h_[0-9a-f]{16}$/.test(value)),
        ),
      ).toBe(true);
      const real = await queries.queryDataset(reader(), {
        dataset,
        aql: byCountry,
      });
      expect(real.masked_fields).toBeUndefined();
    } finally {
      await served.drop();
    }
  });

  it("refuses a relation the served run did not record, for every caller, before anfra streams a row", async () => {
    const served = await serveFlaggedRun(
      migrator,
      {},
      {
        catalogColumns: false,
        columns: { "dbt_column:fix4c_other_mart.id": { tags: [] } },
      },
    );
    try {
      for (const principal of [viewer(), admin()]) {
        const { queries, asked } = services();
        const refused = await refusal(
          queries.queryDataset(principal, { dataset, aql: byCustomer }),
        );
        expect(refused).toMatchObject({
          status: 503,
          code: "unavailable",
          field: orders,
          value: served.run,
        });
        expect((refused as Error).message).toContain(orders);
        expect(asked.rows).toBe(0);
      }
    } finally {
      await served.drop();
    }
  });
});

describe("a mart served under its dbt alias", () => {
  // A model whose name is over a relation-name limit sets a dbt alias, and
  // publish serves the mart under it: AML's table_name and the compiled plan
  // read the alias, while the lineage record names the model and keeps the
  // relation beside each of its columns. Before the record kept it, every
  // query on such a mart was refused as unrecorded (9 December 2026).
  const MODEL = `${orders}_by_customer_and_order_line`;
  const COUNTRY = "shipping_country_code";
  const byCountry = `explore { dimensions { s: ${orders}.${COUNTRY} } measures { n: count(${orders}.order_id) } }`;

  /**
   * The orders mart's columns as the lineage step records an aliased model:
   * each named by `model`, served as `relation`, with the catalog's tags, and
   * the orders mart's own entries left out. `skip` leaves columns out.
   */
  async function aliasedColumns(
    model: string,
    relation: string,
    skip: string[] = [],
  ): Promise<{ omit: string[]; columns: Record<string, ColumnTags> }> {
    const prefix = `dbt_column:${orders}.`;
    const { rows } = await migrator.query<{ id: string; tags: string[] }>(
      "select id, coalesce(attrs->'policy_tags', '[]'::jsonb) as tags from catalog_node where kind = 'dbt_column' and starts_with(id, $1)",
      [prefix],
    );
    const tags = new Map(rows.map((row) => [row.id, row.tags]));
    const omit = [
      ...new Set([
        ...tags.keys(),
        ...FIXTURE_COLUMNS.filter((id) => id.startsWith(prefix)),
      ]),
    ];
    const columns: Record<string, ColumnTags> = {};
    for (const id of omit) {
      const column = id.slice(prefix.length);
      if (skip.includes(column)) continue;
      columns[`dbt_column:${model}.${column}`] = {
        tags: column === COUNTRY ? ["pii"] : (tags.get(id) ?? []),
        relation,
      };
    }
    return { omit, columns };
  }

  it("reads the mart through its model's record and masks the tags that record declares", async () => {
    const served = await serveFlaggedRun(
      migrator,
      {},
      await aliasedColumns(MODEL, orders),
    );
    try {
      const { queries } = services();
      const masked = await queries.queryDataset(viewer(), {
        dataset,
        aql: byCountry,
      });
      // Only the record tags the column: the catalog shows no tag on it.
      expect(masked.masked_fields).toEqual([
        expect.objectContaining({ field: "s", tag: "pii", mask: "sha256" }),
      ]);
      expect(masked.result.records.length).toBeGreaterThan(0);
      const real = await queries.queryDataset(reader(), {
        dataset,
        aql: byCountry,
      });
      expect(real.masked_fields).toBeUndefined();
      const answered = await queries.queryDataset(admin(), {
        dataset,
        aql: byCustomer,
      });
      expect(answered.result.records.length).toBeGreaterThan(0);
    } finally {
      await served.drop();
    }
  });

  it("refuses a column the model's record does not list, read through the alias", async () => {
    const served = await serveFlaggedRun(
      migrator,
      {},
      await aliasedColumns(MODEL, orders, ["customer_id"]),
    );
    try {
      for (const principal of [viewer(), admin()]) {
        const { queries, asked } = services();
        const refused = await refusal(
          queries.queryDataset(principal, { dataset, aql: byCustomer }),
        );
        expect(refused).toMatchObject({
          status: 503,
          code: "unavailable",
          field: `${MODEL}.customer_id`,
          value: served.run,
        });
        expect(asked.rows).toBe(0);
      }
    } finally {
      await served.drop();
    }
  });

  it("refuses the mart while a run in force recorded before relations were kept serves it under its own name", async () => {
    // A rollback to, or the first publish after, a run recorded before
    // migration 0119: that run's record keeps no relation, so its generation
    // may serve the relation as the model of that name.
    const served = await serveFlaggedRun(
      migrator,
      {},
      await aliasedColumns(MODEL, orders),
    );
    const before = await serveFlaggedRun(migrator, {}, { pending: true });
    try {
      for (const principal of [viewer(), admin()]) {
        const { queries, asked } = services();
        const refused = await refusal(
          queries.queryDataset(principal, { dataset, aql: byCustomer }),
        );
        expect(refused).toMatchObject({ status: 503, code: "unavailable" });
        expect((refused as Error).message).toContain(orders);
        expect(asked.rows).toBe(0);
      }
    } finally {
      await before.drop();
      await served.drop();
    }
  });

  it("refuses the mart while the runs in force serve it as different models", async () => {
    const served = await serveFlaggedRun(
      migrator,
      {},
      await aliasedColumns(MODEL, orders),
    );
    const pending = await serveFlaggedRun(
      migrator,
      {},
      {
        ...(await aliasedColumns(`${MODEL}_v2`, orders)),
        pending: true,
      },
    );
    try {
      for (const principal of [viewer(), admin()]) {
        const { queries, asked } = services();
        const refused = await refusal(
          queries.queryDataset(principal, { dataset, aql: byCustomer }),
        );
        expect(refused).toMatchObject({ status: 503, code: "unavailable" });
        expect((refused as Error).message).toContain(orders);
        expect(asked.rows).toBe(0);
      }
    } finally {
      await pending.drop();
      await served.drop();
    }
  });
});

describe("a publish whose switch lands before its record (wave 4c round 5)", () => {
  // The runner records a publish intent before the warehouse switches. Until
  // a passed publish step resolves it, anfra may serve the pending run while
  // the ledger still names the previous one.
  const COUNTRY = `dbt_column:${orders}.shipping_country_code`;
  const byCountry = `explore { dimensions { s: ${orders}.shipping_country_code } measures { n: count(${orders}.order_id) } }`;
  const hashed = (records: readonly unknown[][]) =>
    records.every(
      ([value]) =>
        value === null ||
        (typeof value === "string" && /^h_[0-9a-f]{16}$/.test(value)),
    );

  it("masks a column the pending run newly tags pii while the served run records it untagged", async () => {
    const served = await serveFlaggedRun(migrator);
    const pending = await serveFlaggedRun(
      migrator,
      {},
      { pending: true, columns: { [COUNTRY]: { tags: ["pii"] } } },
    );
    try {
      const { queries } = services();
      const masked = await queries.queryDataset(viewer(), {
        dataset,
        aql: byCountry,
      });
      expect(masked.masked_fields).toEqual([
        expect.objectContaining({ field: "s", tag: "pii", mask: "sha256" }),
      ]);
      expect(masked.result.records.length).toBeGreaterThan(0);
      expect(hashed(masked.result.records)).toBe(true);
    } finally {
      await pending.drop();
      await served.drop();
    }
  });

  it("keeps masking by the pending run after its publish record fails, until a later publish resolves it", async () => {
    const served = await serveFlaggedRun(migrator);
    // The switch landed and recording it failed: the intent stays, and no
    // passed publish step names the run.
    const failed = await serveFlaggedRun(
      migrator,
      {},
      { pending: true, columns: { [COUNTRY]: { tags: ["pii"] } } },
    );
    let later: Awaited<ReturnType<typeof serveFlaggedRun>> | undefined;
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const masked = await services().queries.queryDataset(viewer(), {
          dataset,
          aql: byCountry,
        });
        expect(masked.masked_fields).toEqual([
          expect.objectContaining({ field: "s", tag: "pii" }),
        ]);
        expect(hashed(masked.result.records)).toBe(true);
      }
      // A later publish resolves the failed one; only its record applies.
      later = await serveFlaggedRun(migrator);
      const resolved = await services().queries.queryDataset(viewer(), {
        dataset,
        aql: byCountry,
      });
      expect(resolved.masked_fields).toBeUndefined();
    } finally {
      await later?.drop();
      await failed.drop();
      await served.drop();
    }
  });

  it("refuses with catalog_unavailable while a pending run has no lineage record", async () => {
    const served = await serveFlaggedRun(migrator);
    const pending = await serveFlaggedRun(
      migrator,
      {},
      { pending: true, recorded: false },
    );
    try {
      for (const principal of [viewer(), admin()]) {
        const { queries, asked } = services();
        const refused = await refusal(
          queries.queryDataset(principal, { dataset, aql: byCountry }),
        );
        expect(refused).toMatchObject({
          status: 503,
          code: "unavailable",
          // Round 6 general L3: the refusal names the run with no record.
          field: "run_id",
          value: pending.run,
        });
        expect(asked.rows).toBe(0);
        expect(
          (
            await migrator.query<{ reason: string }>(
              "select reason from audit_event where principal_id = $1 and action = 'query' order by id desc limit 1",
              [principal.id],
            )
          ).rows,
        ).toEqual([{ reason: "catalog_unavailable" }]);
      }
    } finally {
      await pending.drop();
      await served.drop();
    }
  });

  // Round 6, general M1 and security M1: masking is read once, before anfra
  // runs the plan. A switch the runner begins after that read must refuse
  // the answer before any row leaves, so R2 is never served under R1's masks.
  for (const [when, resolved] of [
    ["query", false],
    ["query", true],
    ["batch", false],
    ["batch", true],
  ] as const)
    it(`refuses, retryably, an answer whose runs in force change while anfra runs it (${when}, ${resolved ? "switch recorded" : "intent pending"})`, async () => {
      const served = await serveFlaggedRun(migrator);
      const switching = switchDuringQuery(engine, migrator, {
        columns: { [COUNTRY]: { tags: ["pii"] } },
        resolved,
        when,
      });
      try {
        const { queries, asked } = services(
          sha256,
          [],
          false,
          undefined,
          switching.engine,
        );
        const principal = viewer();
        const refused = await refusal(
          queries.queryDataset(principal, { dataset, aql: byCountry }),
        );
        expect(refused).toMatchObject({
          status: 503,
          code: "unavailable",
          retryAfter: 5,
          field: "run_id",
          value: served.run,
        });
        expect((refused as { suggestion: string }).suggestion).toMatch(
          /^Retry/,
        );
        expect(asked.rows).toBe(1);
        expect(switching.runs).toHaveLength(1);
        // Nothing was kept, so no page or CSV of it can be served.
        expect(
          (
            await migrator.query(
              "select id from query_result where principal_id = $1",
              [principal.id],
            )
          ).rows,
        ).toEqual([]);
        // A retry reads the runs now in force and masks by the new run.
        const retried = await services().queries.queryDataset(viewer(), {
          dataset,
          aql: byCountry,
        });
        expect(retried.masked_fields).toEqual([
          expect.objectContaining({ field: "s", tag: "pii" }),
        ]);
        expect(hashed(retried.result.records)).toBe(true);
      } finally {
        await switching.drop();
        await served.drop();
      }
    });

  // A page or goals read's queries share their runs in force (13 December
  // 2026): a switch during the read must still refuse every answer the
  // shared masking does not cover, the straddling one and one that starts
  // on the read's stale runs alike.
  it("refuses, in a page read, every answer whose shared runs in force changed", async () => {
    const served = await serveFlaggedRun(migrator);
    const switching = switchDuringQuery(engine, migrator, {
      columns: { [COUNTRY]: { tags: ["pii"] } },
      when: "query",
    });
    try {
      const { queries } = services(
        sha256,
        [],
        false,
        undefined,
        switching.engine,
      );
      const principal = viewer();
      const prepaid = await openPrepaidRead(
        createRateLimiter(pool, { limit: 1000, windowSeconds: 86400 }),
        principal,
      );
      const again = `explore { dimensions { t: ${orders}.shipping_country_code } measures { m: count(${orders}.order_id) } }`;
      const answers = await Promise.allSettled(
        [byCountry, again].map((aql) =>
          queries.queryDataset(principal, { dataset, aql }, { prepaid }),
        ),
      );
      expect(switching.runs).toHaveLength(1);
      // The query anfra ran first straddles the switch and is refused. The
      // other is refused too, or, had it read the new runs, masks by them:
      // never served clear under the served run's masks.
      expect(answers.some(({ status }) => status === "rejected")).toBe(true);
      for (const answer of answers)
        if (answer.status === "rejected")
          expect(answer.reason).toMatchObject({
            status: 503,
            code: "unavailable",
            retryAfter: 5,
            field: "run_id",
            value: served.run,
          });
        else {
          expect(answer.value.masked_fields).toEqual([
            expect.objectContaining({ tag: "pii" }),
          ]);
          expect(hashed(answer.value.result.records)).toBe(true);
        }
      // A refused answer kept nothing.
      expect(
        (
          await migrator.query(
            "select count(*)::int as n from query_result where principal_id = $1",
            [principal.id],
          )
        ).rows[0],
      ).toEqual({
        n: answers.filter(({ status }) => status === "fulfilled").length,
      });
      // The next read masks by the run now in force.
      const retried = await services().queries.queryDataset(viewer(), {
        dataset,
        aql: byCountry,
      });
      expect(retried.masked_fields).toEqual([
        expect.objectContaining({ field: "s", tag: "pii" }),
      ]);
      expect(hashed(retried.result.records)).toBe(true);
    } finally {
      await switching.drop();
      await served.drop();
    }
  });

  it("checks an unqualified column against its own select, whatever alias the plan gives (round 6 general L1, security L2)", async () => {
    const served = await serveFlaggedRun(migrator, {}, { omit: [COUNTRY] });
    try {
      const masking = await requestMasking({
        db: pool,
        authorizer,
        policies: () => Promise.resolve(new Map([[sha256.tag, sha256]])),
        principal: admin(),
        dataset,
        key,
        record: () => undefined,
        unavailable: () => new Error("unavailable"),
      });
      if (masking === null) throw new Error("the catalog carries a tag");
      const column = "shipping_country_code";
      for (const sql of [
        `select ${column} as ${column} from ${orders}`,
        `with t as (select ${column} as ${column} from ${orders}) select ${column} from t`,
        `select ${column} from (select ${column} as ${column} from ${orders}) s`,
        // Another item's alias, and a scalar table function, hide nothing
        // (round 7 general L1).
        `select ${column} as x, 1 as ${column} from ${orders}`,
        `select 1 as ${column}, ${column} as x from ${orders}`,
        `select ${column} from ${orders}, generate_series(1, 2)`,
      ])
        await expect(masking.verify(sql)).rejects.toMatchObject({
          status: 503,
          code: "unavailable",
          field: `${orders}.${column}`,
          value: served.run,
        });
      // A recorded column, and an alias read as a bare ORDER BY item, pass.
      await masking.verify(
        `select lower(order_id) as e from ${orders} group by 1 order by e`,
      );
      // In GROUP BY both warehouses bind a base column first, which the
      // record may lack (L2-r10).
      await expect(
        masking.verify(
          `select lower(order_id) as e from ${orders} group by e order by e`,
        ),
      ).rejects.toMatchObject({ status: 503, field: `${orders}.e` });
      // An unqualified outer column of a correlated subquery binds first to
      // the subquery's own relation, which may hold a column its record
      // lacks: it is refused with a suggestion to qualify it (round 7
      // general L2, docs/decisions/masking_binding.md). Qualified, it is
      // refused too: the order lines may hold a column named like the
      // orders, which DuckDB reads the field from (masking binder F7).
      const lines = "fct_orders_base__order_lines";
      const correlated = await masking
        .verify(
          `select order_id from ${orders} where exists (select 1 from ${lines} l where l.order_id = order_number)`,
        )
        .catch((error: unknown) => error);
      expect(correlated).toMatchObject({
        status: 503,
        code: "unavailable",
        field: `${lines}.order_number`,
      });
      expect((correlated as { suggestion: string }).suggestion).toMatch(
        /^Qualify order_number /,
      );
      await expect(
        masking.verify(
          `select order_id from ${orders} where exists (select 1 from ${lines} l where l.order_id = ${orders}.order_number)`,
        ),
      ).rejects.toMatchObject({
        status: 503,
        code: "unavailable",
        field: `${lines}.${orders}`,
      });
      // An outer column neither select lists is still refused.
      await expect(
        masking.verify(
          `select order_id from ${orders} where exists (select 1 from ${lines} l where l.order_id = unlisted_anywhere)`,
        ),
      ).rejects.toMatchObject({ status: 503, code: "unavailable" });
      // An enclosing table function whose columns cannot be named accepts
      // nothing for a subquery: SQL would bind the name to the inner
      // relation first, so the check refuses it (merge security L1).
      await expect(
        masking.verify(
          `select order_id from ${orders}, json_each('{}') where exists (select 1 from ${lines} l where l.order_id = unlisted_anywhere)`,
        ),
      ).rejects.toMatchObject({
        status: 503,
        code: "unavailable",
        field: `${lines}.unlisted_anywhere`,
      });
    } finally {
      await served.drop();
    }
  });

  it("refuses an unrecorded base column beside a table function whose outputs cannot be named (round 8 security L1)", async () => {
    const served = await serveFlaggedRun(migrator, {}, { omit: [COUNTRY] });
    try {
      const masking = await requestMasking({
        db: pool,
        authorizer,
        policies: () => Promise.resolve(new Map([[sha256.tag, sha256]])),
        principal: admin(),
        dataset,
        key,
        record: () => undefined,
        unavailable: () => new Error("unavailable"),
      });
      if (masking === null) throw new Error("the catalog carries a tag");
      const column = "shipping_country_code";
      // SQL binds the name to the base relation, since json_each has no such
      // output; the lineage record does not list it, so the check refuses.
      for (const sql of [
        `select ${column} from ${orders}, json_each('{}')`,
        `select 1 from ${orders}, json_each('{}') where ${column} = 'DK'`,
        // DuckDB's json_each returns type, Postgres's does not.
        `select type from ${orders}, json_each('{}')`,
      ])
        await expect(masking.verify(sql)).rejects.toMatchObject({
          status: 503,
          code: "unavailable",
          value: served.run,
        });
      await expect(
        masking.verify(`select ${column} from ${orders}, json_each('{}')`),
      ).rejects.toMatchObject({ field: `${orders}.${column}` });
      // A table function whose outputs cannot be named is refused by name,
      // for every caller (masking binder F2).
      await expect(
        masking.verify(`select ${column} from ${orders}, json_tree('{}')`),
      ).rejects.toMatchObject({
        status: 400,
        code: "invalid_query",
        field: "json_tree",
      });
      // Unqualified, json_each's outputs are refused beside a base relation,
      // which may hold a column of the same name (masking binder round 2 H1).
      await expect(
        masking.verify(`select key, value from ${orders}, json_each('{}')`),
      ).rejects.toMatchObject({ status: 503, field: `${orders}.key` });
      // A listed column, and json_each's own outputs on both warehouses, pass.
      await masking.verify(
        `select o.order_id, j.key, j.value from ${orders} o, json_each('{}') j`,
      );
    } finally {
      await served.drop();
    }
  });

  it("refuses an unrecorded column an unnameable source in a nested, lateral or correlated select would accept (round 9 security L1)", async () => {
    const lines = "fct_orders_base__order_lines";
    const column = "shipping_country_code";
    // The record lists the column for the order lines, not for the orders,
    // so only the enclosing select may accept it.
    const served = await serveFlaggedRun(
      migrator,
      {},
      {
        omit: [COUNTRY],
        columns: { [`dbt_column:${lines}.${column}`]: { tags: [] } },
      },
    );
    try {
      const masking = await requestMasking({
        db: pool,
        authorizer,
        policies: () => Promise.resolve(new Map([[sha256.tag, sha256]])),
        principal: admin(),
        dataset,
        key,
        record: () => undefined,
        unavailable: () => new Error("unavailable"),
      });
      if (masking === null) throw new Error("the catalog carries a tag");
      // The inner select reads only a subquery whose output cannot be
      // named, so SQL binds the name to the orders in the enclosing select.
      for (const sql of [
        `select (select ${column} from (select order_id || 'x' from ${lines}) o) as x from ${orders}`,
        `select s.${column} as x from ${orders} c, lateral (select ${column} from (select order_id || 'x' from ${lines}) o) s`,
        `select 1 from ${orders} where exists (select 1 from (select order_id || 'x' from ${lines}) o where ${column} = 'DK')`,
      ])
        await expect(masking.verify(sql)).rejects.toMatchObject({
          status: 503,
          code: "unavailable",
          field: `${orders}.${column}`,
          value: served.run,
        });
      // A column the enclosing select lists passes qualified through named
      // outputs. Through the unnamed output, which may hold a column named
      // like the qualifier (masking binder F7), unqualified, or at the top,
      // the reference is refused naming that source
      // (docs/decisions/masking_binding.md).
      await masking.verify(
        `select (select ${orders}.order_number from (select order_id as k from ${lines}) o) as x from ${orders}`,
      );
      await expect(
        masking.verify(
          `select (select ${orders}.order_number from (select order_id || 'x' from ${lines}) o) as x from ${orders}`,
        ),
      ).rejects.toMatchObject({
        status: 503,
        code: "unavailable",
        field: `o.${orders}`,
      });
      for (const [sql, field] of [
        [
          `select (select order_number from (select order_id || 'x' from ${lines}) o) as x from ${orders}`,
          "o.order_number",
        ],
        [
          `select ${column} from (select order_id || 'x' from ${lines}) o`,
          `o.${column}`,
        ],
      ] as const)
        await expect(masking.verify(sql)).rejects.toMatchObject({
          status: 503,
          code: "unavailable",
          field,
          value: served.run,
        });
    } finally {
      await served.drop();
    }
  });

  it("binds every column reference as both warehouses do, reading the record as a lower bound (round 10 security, docs/decisions/masking_binding.md)", async () => {
    const lines = "fct_orders_base__order_lines";
    const column = "shipping_country_code";
    // The record lists the column for the order lines, not for the orders,
    // whose generation may hold it unrecorded.
    const served = await serveFlaggedRun(
      migrator,
      {},
      {
        omit: [COUNTRY],
        columns: { [`dbt_column:${lines}.${column}`]: { tags: [] } },
      },
    );
    try {
      const masking = await requestMasking({
        db: pool,
        authorizer,
        policies: () => Promise.resolve(new Map([[sha256.tag, sha256]])),
        principal: admin(),
        dataset,
        key,
        record: () => undefined,
        unavailable: () => new Error("unavailable"),
      });
      if (masking === null) throw new Error("the catalog carries a tag");
      const refused = async (sql: string, field: string) => {
        const error = await masking
          .verify(sql)
          .then(() => undefined)
          .catch((caught: unknown) => caught);
        expect(error, sql).toMatchObject({
          status: 503,
          code: "unavailable",
          field,
          value: served.run,
        });
        return (error as { suggestion: string }).suggestion;
      };
      // L1-r10: a named inner source passes the name on to the orders, in
      // every form; DuckDB 1.5.6 and Postgres 18.7 both bind it there.
      for (const sql of [
        `select (select ${column} from (select order_id as k from ${lines}) o) as x from ${orders}`,
        `select s.${column} as x from ${orders} c, lateral (select ${column} from (select order_id as k from ${lines}) o) s`,
        `select 1 as x from ${orders} where exists (select 1 from (select order_id as k from ${lines}) o where ${column} = 'DK')`,
        `with o as (select order_id as k from ${lines}) select (select ${column} from o) as x from ${orders}`,
        `select (select ${column}) as x from ${orders}`,
      ])
        expect(await refused(sql, `${orders}.${column}`)).toMatch(
          /^Qualify shipping_country_code /,
        );
      // L2-r10: an alias in WHERE, GROUP BY, HAVING or inside an ORDER BY
      // expression binds the base column.
      for (const sql of [
        `select 1 as ${column} from ${orders} where ${column} = 'DK'`,
        `select count(*) as ${column} from ${orders} group by ${column}`,
        `select 1 as ${column} from ${orders} having max(${column}) > 'A'`,
        `select order_id as ${column} from ${orders} order by ${column} || ''`,
      ])
        await refused(sql, `${orders}.${column}`);
      await masking.verify(
        `select order_id as ${column} from ${orders} order by ${column}`,
      );
      // L3-r10: a star in a CTE expands to the orders' recorded columns.
      await masking.verify(
        `with m as (select * from ${orders}) select order_id, (select count(order_id) from m) as n from m`,
      );
      // Info-r10: the innermost select that may hold the name binds it.
      await masking.verify(
        `select (select (select ${column}) from ${lines}) as x from ${orders}`,
      );
      await refused(
        `select (select (select order_number) from ${lines}) as x from ${orders}`,
        `${lines}.order_number`,
      );
      // Info-r10: an inner star may read a column the record lacks.
      for (const sql of [
        `select ${column} as x from (select * from ${orders}) o`,
        `select o.${column} as x from (select * from ${orders}) o`,
      ])
        await refused(sql, `${orders}.${column}`);
      // A star read by position, and a plan libpg-query cannot read.
      for (const sql of [
        `select (select * from ${orders} limit 1) as x`,
        `select x from (select * from ${orders}) s(a, x)`,
        `select order_id from ${lines} union all select * from ${orders}`,
      ])
        expect(await refused(sql, `${orders}.*`)).toMatch(/by position/);
      await refused(`from ${orders} select ${column}`, "aql");
    } finally {
      await served.drop();
    }
  });

  it("binds only a closed set of nodes, clauses and functions, and refuses the rest (masking binder security round 1, docs/decisions/masking_binding.md)", async () => {
    const lines = "fct_orders_base__order_lines";
    const column = "shipping_country_code";
    // As in round 10: the order lines list the column, the orders' record
    // lacks it, and their generation may hold it.
    const served = await serveFlaggedRun(
      migrator,
      {},
      {
        omit: [COUNTRY],
        columns: { [`dbt_column:${lines}.${column}`]: { tags: [] } },
      },
    );
    try {
      const masking = await requestMasking({
        db: pool,
        authorizer,
        policies: () => Promise.resolve(new Map([[sha256.tag, sha256]])),
        principal: admin(),
        dataset,
        key,
        record: () => undefined,
        unavailable: () => new Error("unavailable"),
      });
      if (masking === null) throw new Error("the catalog carries a tag");
      const refusalOf = (sql: string) =>
        masking
          .verify(sql)
          .then(() => undefined)
          .catch((caught: unknown) => caught);
      const unrecorded = {
        status: 503,
        code: "unavailable",
        value: served.run,
      };
      // F1: USING and NATURAL merge columns each warehouse names its own way.
      for (const sql of [
        `select ${column} as x from (select 'x' as ${column}) a full join ${orders} using (${column})`,
        `select ${column} as x from (select 'x' as ${column}) a right join ${orders} using (${column})`,
        `select ${column} as x from (select 'x' as ${column}) a natural full join ${orders}`,
        `select ${column} as x from ${lines} natural join ${orders}`,
      ]) {
        const error = await refusalOf(sql);
        expect(error, sql).toMatchObject({ ...unrecorded, field: "aql" });
        expect((error as { suggestion: string }).suggestion).toMatch(
          /^Send a plan without (join using|natural join)/,
        );
      }
      // F2: ON reads the join's inputs, a table function's arguments the
      // items before it; F3: a FROM subquery the items before it on DuckDB.
      for (const sql of [
        `select u as x from ${orders} c, unnest(array[${column}]) u, ${lines} d`,
        `select count(*) as n from ${lines} o, ${orders} c join ${orders} d on c.order_id = d.order_id and ${column} = 'DK'`,
        `select (select x.p from ${orders} c, (select ${column} as p) x limit 1) as y from ${lines}`,
        // DuckDB reads ON's unqualified name from the items before the join.
        `select (select count(*) from ${orders} s, (select 1 as k) a join (select 1 as j) b on a.k = b.j and ${column} = 'DK') as n from ${lines}`,
      ])
        expect(await refusalOf(sql), sql).toMatchObject({
          ...unrecorded,
          field: `${orders}.${column}`,
        });
      // F4: a function or operator off the closed list, for every caller.
      for (const [sql, field] of [
        [`select columns('${column}') from ${orders}`, "columns"],
        [`select columns(*) from ${orders}`, "columns"],
        [`select #3 as x from ${orders}`, "#"],
        [`select max(*) as x from ${orders}`, "max(*)"],
        [`select read_csv('/etc/passwd') as x from ${orders}`, "read_csv"],
      ] as const) {
        const error = await refusalOf(sql);
        expect(error, sql).toMatchObject({
          status: 400,
          code: "invalid_query",
          field,
          value: field,
        });
        expect((error as { suggestion: string }).suggestion).toMatch(
          /^Use AQL's typed functions/,
        );
      }
      // F6: a relation the record does not know, named like a CTE elsewhere.
      expect(
        await refusalOf(
          `select s.* from secret_relation s where exists (with secret_relation as (select 1 as a) select 1 from secret_relation)`,
        ),
      ).toMatchObject({ ...unrecorded, field: "secret_relation" });
      // F7: a qualifier resolving outward past a relation that may hold a
      // column of its name.
      expect(
        await refusalOf(
          `select (select max(o.${column}) from ${orders}) as x from ${lines} o`,
        ),
      ).toMatchObject({ ...unrecorded, field: `${orders}.o` });
      // anfra's shapes still pass: qualified columns, joins on ON, CTEs.
      await masking.verify(
        `with t as (select ${lines}.${column} as k, count(${lines}.order_id) as n from ${lines} group by 1) select t.k, t.n from t order by 1 limit 4`,
      );
    } finally {
      await served.drop();
    }
  });

  it("matches a star's answer header to the record by position (masking binder F5)", async () => {
    const served = await serveFlaggedRun(migrator, {}, { omit: [COUNTRY] });
    try {
      const masking = await requestMasking({
        db: pool,
        authorizer,
        policies: () => Promise.resolve(new Map([[sha256.tag, sha256]])),
        principal: admin(),
        dataset,
        key,
        record: () => undefined,
        unavailable: () => new Error("unavailable"),
      });
      if (masking === null) throw new Error("the catalog carries a tag");
      const prefix = `dbt_column:${orders}.`;
      const listed = (
        await migrator.query<{ node_id: string }>(
          "select node_id from policy_tag_lineage_column where run_id = $1 and node_id like $2 order by node_id",
          [served.run, `${prefix}%`],
        )
      ).rows.map(({ node_id }) => node_id.slice(prefix.length));
      const country = "shipping_country_code";
      expect(listed).not.toContain(country);
      const header = (names: readonly string[]) =>
        names.map((name) => ({
          name,
          fieldName: name,
          label: name,
          adhoc: true,
          isMeasure: false,
        }));
      const answer = async (sql: string, names: readonly string[]) => {
        await masking.verify(sql);
        return masking
          .header(header(names), [...names])
          .then(() => undefined)
          .catch((caught: unknown) => caught);
      };
      const unrecorded = {
        status: 503,
        code: "unavailable",
        value: served.run,
      };
      // The star expands to the unrecorded column too: one column more than
      // the record lists, whatever the plan names elsewhere.
      for (const sql of [
        `select * from ${orders} where exists (select 1 as ${country})`,
        `select o.* from ${orders} o where exists (select 1 from fct_orders_base__order_lines l where l.${country} = 'DK')`,
        `select * from ${orders}`,
      ])
        expect(await answer(sql, [...listed, country]), sql).toMatchObject({
          ...unrecorded,
          field: `${orders}.*`,
        });
      // As many columns as listed, one of them unrecorded.
      expect(
        await answer(`select * from ${orders}`, [...listed.slice(1), country]),
      ).toMatchObject({ ...unrecorded, field: `${orders}.${country}` });
      // A named output must stand at its own position.
      expect(
        await answer(`select order_id as k, * from ${orders}`, [
          ...listed,
          "k",
        ]),
      ).toMatchObject({ ...unrecorded });
      // Exactly the recorded columns pass the header check.
      const passed = await answer(`select * from ${orders}`, listed);
      expect(passed).not.toMatchObject({ code: "unavailable" });
    } finally {
      await served.drop();
    }
  });

  it("masks by the runs in force the caller read and confirms, without reading them again (round 7 general L5)", async () => {
    const served = await serveFlaggedRun(migrator, {}, { omit: [COUNTRY] });
    try {
      const statements: string[] = [];
      const db = {
        query: <R extends pg.QueryResultRow>(
          text: string,
          values?: unknown[],
        ) => {
          statements.push(text);
          return pool.query<R>(text, values);
        },
      };
      const context = {
        db,
        authorizer,
        policies: () => Promise.resolve(new Map([[sha256.tag, sha256]])),
        principal: admin(),
        dataset,
        key,
        record: () => undefined,
        unavailable: () => new Error("unavailable"),
      };
      const inForce = await readRunsInForce(pool);
      expect(inForce.runs).toEqual([served.run]);
      const masking = await requestMasking({
        ...context,
        runsInForce: inForce,
      });
      if (masking === null) throw new Error("the catalog carries a tag");
      // One snapshot: the masking never reads the runs in force itself.
      expect(statements).not.toContain(RUNS_IN_FORCE);
      // Its lineage is that of those runs: a column they did not record is
      // refused, naming the run.
      await expect(
        masking.verify(`select shipping_country_code from ${orders}`),
      ).rejects.toMatchObject({
        status: 503,
        field: `${orders}.shipping_country_code`,
        value: served.run,
      });
      // A run the caller read with no lineage record is refused by name,
      // though the warehouse's served run has one.
      const unrecorded = randomUUID();
      await expect(
        requestMasking({
          ...context,
          runsInForce: { runs: [unrecorded], stamp: "read" },
        }),
      ).rejects.toMatchObject({
        status: 503,
        field: "run_id",
        value: unrecorded,
      });
    } finally {
      await served.drop();
    }
  });

  it("refuses a column the runs in force did not record, in a relation they did", async () => {
    const served = await serveFlaggedRun(migrator, {}, { omit: [COUNTRY] });
    try {
      for (const principal of [viewer(), admin()]) {
        const { queries, asked } = services();
        const refused = await refusal(
          queries.queryDataset(principal, { dataset, aql: byCountry }),
        );
        expect(refused).toMatchObject({
          status: 503,
          code: "unavailable",
          field: `${orders}.shipping_country_code`,
          value: served.run,
        });
        expect(asked.rows).toBe(0);
      }
      // A column the run recorded in the same relation is still served.
      const { queries } = services();
      const answer = await queries.queryDataset(admin(), {
        dataset,
        aql: `explore { dimensions { o: ${orders}.order_id } measures { n: count(${orders}.order_id) } }`,
      });
      expect(answer.result.records.length).toBeGreaterThan(0);
    } finally {
      await served.drop();
    }
  });
});

describe("the catalog's own tag lookup (G3a-M5)", () => {
  const lines = "fct_orders_base__order_lines";
  const country = `${orders}.shipping_country_code`;
  it("reads policy_tag nodes, a dimension's own tag, measure tags and a missing measure's model", async () => {
    await withNodes(
      [
        tagNode("fix3a_region", "sha256", "count_only"),
        tagNode("fix3a_total", "sha256", "count_only"),
        tagNode("fix3a_orders", "sha256", "count_only"),
        tagNode("fix3a_lines", "sha256", "count_only"),
        tagNode("pii", "sha256", "count_only"),
        {
          id: `dimension:${country}`,
          kind: "dimension",
          name: "shipping_country_code",
          attrs: { policy_tags: ["fix3a_region"] },
        },
        {
          id: `dbt_column:${country}`,
          kind: "dbt_column",
          name: "shipping_country_code",
          attrs: {},
        },
        // A measure's tags: one from what it reads, one its own @tag gave it.
        ordersModel({
          total_order_value_incl_vat: ["fix3a_total"],
          number_of_orders: ["fix3a_orders"],
        }),
        // A model the catalog holds no node for: its mart's column tag.
        {
          id: `dbt_column:${lines}.variant_id`,
          kind: "dbt_column",
          name: "variant_id",
          attrs: { policy_tags: ["fix3a_lines"] },
        },
      ],
      [[`dimension:${country}`, `dbt_column:${country}`]],
      async () => {
        const { queries } = services(sha256, [], true);
        const principal = viewer();
        // The dimension's own tag masks it, with the policy its node publishes.
        const broken = await queries.queryDataset(principal, {
          dataset,
          aql: `explore { dimensions { k: ${country} } measures { n: ${orders}.number_of_orders } }`,
        });
        expect(broken.masked_fields).toEqual([
          {
            field: "k",
            tag: "fix3a_region",
            mask: "sha256",
            semantic_field: country,
          },
        ]);
        for (const [value] of broken.result.records)
          expect(
            value === null ||
              (typeof value === "string" && /^h_[0-9a-f]{16}$/.test(value)),
          ).toBe(true);
        // The measure's @tag allows count, which it is. Every tag of the
        // model the plan reads is decided before anfra runs it.
        expect(await masking(broken.request_id)).toEqual([
          {
            after: {
              unmasked: [],
              masked: ["fix3a_orders", "fix3a_region", "fix3a_total"],
            },
            status: "ok",
          },
        ]);
        // A summed measure under count_only is refused.
        expect(
          await refusal(
            queries.queryDataset(principal, {
              dataset,
              aql: `explore { measures { t: ${orders}.total_order_value_incl_vat } }`,
            }),
          ),
        ).toMatchObject({ code: "masked_field_use", value: "fix3a_total" });
        // A measure of a model without a node takes every tag of its mart.
        expect(
          await refusal(
            queries.queryDataset(principal, {
              dataset,
              aql: `explore { measures { g: ${lines}.total_gross_sales_excl_vat } }`,
            }),
          ),
        ).toMatchObject({ code: "masked_field_use", value: "fix3a_lines" });
      },
    );
  });
});

describe("the audit row of every caller (G3a-L6)", () => {
  const masked = { unmasked: [], masked: ["pii"] };
  it("records the masking of an anonymous query", async () => {
    const { queries } = services();
    const answer = await queries.queryDataset(
      { ...caller(["viewer"]), kind: "anonymous", id: "anonymous" },
      { dataset, aql: byCustomer },
    );
    expect(answer.masked_fields?.map((each) => each.tag)).toEqual(["pii"]);
    expect(await masking(answer.request_id)).toEqual([
      { after: masked, status: "ok" },
    ]);
  });
  it("records the masking of a page export's query", async () => {
    const requester = `exporter-${randomUUID().slice(0, 8)}`;
    await migrator.query(
      `insert into "user"(id,name,email,provider,email_verified_at_sign_in) values ($1,'Exporter',$1 || '@example.com','dev',true)`,
      [requester],
    );
    const exportId = (
      await migrator.query<{ id: string }>(
        `insert into page_export(page,format,filters,theme,requested_by,connection,datasets,required_filters)
         values ('sales','pdf','{}'::jsonb,'light',$1,'{}'::jsonb,array[$2],'[]'::jsonb) returning id`,
        [requester, dataset],
      )
    ).rows[0]?.id;
    const { queries } = services();
    const answer = await queries.queryDataset(
      {
        ...viewer(),
        id: requester,
        page_export: {
          id: String(exportId),
          catalog_datasets: [dataset],
          query_datasets: [dataset],
          row_scopes: { [dataset]: null },
          alert_sources: {},
          record_sources: {},
          alert_rules: [],
          reference_date: "2026-11-28",
          conditions: [],
          format: "pdf",
          filters: [],
        },
      },
      { dataset, aql: byCustomer },
    );
    expect(answer.masked_fields?.map((each) => each.tag)).toEqual(["pii"]);
    expect(await masking(answer.request_id)).toEqual([
      { after: masked, status: "ok" },
    ]);
  });
  it("records the masking of an impersonated query on its impersonation row", async () => {
    const suffix = randomUUID().slice(0, 8);
    const [actor, target] = [`admin-${suffix}`, `member-${suffix}`];
    await migrator.query(
      `insert into "user"(id,name,email,provider,email_verified_at_sign_in) values
        ($1,'Admin',$1 || '@example.com','dev',true),
        ($2,'Member',$2 || '@example.com','dev',true)`,
      [actor, target],
    );
    await migrator.query(
      `insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at) values
        ($1 || '@example.com','dev','{admin}','test',$1,now()),
        ($2 || '@example.com','dev','{viewer}','test',$2,now())`,
      [actor, target],
    );
    await migrator.query(
      `insert into session(id,user_id,token,expires_at,updated_at) values
        ($1,$1,$1,now()+interval '1 hour',now()),
        ($2,$2,$2,now()+interval '10 minutes',now())`,
      [actor, target],
    );
    const context = (
      await pool.query<{ id: string }>(
        "select impersonation_start($1,$2,$3) as id",
        [actor, target, randomUUID()],
      )
    ).rows[0]?.id;
    expect(context).toBeTruthy();
    const { queries } = services();
    const answer = await queries.queryDataset(
      {
        kind: "person",
        id: target,
        via: "browser",
        roles: ["viewer"],
        attributes: {},
        client_id: null,
        connection: { kind: "session", id: target },
        impersonation: {
          id: String(context),
          actor_person_id: actor,
          actor_session_id: actor,
          expires_at: "2099-01-01T00:00:00.000Z",
        },
      },
      { dataset, aql: byCustomer },
    );
    expect(answer.masked_fields?.map((each) => each.tag)).toEqual(["pii"]);
    const rows = await migrator.query<{
      after: unknown;
      actor_person_id: string;
      impersonation_id: string;
    }>(
      "select after, actor_person_id, impersonation_id from audit_event where request_id = $1 and action = 'query' and after is not null",
      [answer.request_id],
    );
    expect(rows.rows).toEqual([
      { after: masked, actor_person_id: actor, impersonation_id: context },
    ]);
  });
});

describe("the date grain a column answers", () => {
  // Without it a report's day pick stays an `is` filter, which the reading of
  // a limited metric (filtered-metrics.ts) takes; `matches` it does not.
  it("is left out of a date by day, and kept for a time by day", async () => {
    const { queries } = services(sha256, []);
    const grains = async (field: string, grain: string) =>
      (
        await queries.queryDataset(admin(), {
          dataset,
          aql: `explore { dimensions { d: ${orders}.${field} | ${grain}() } measures { n: count(${orders}.order_id) } }`,
        })
      ).columns.map((column) => column.transform?.grain);
    expect(await grains("order_created_date", "day")).toEqual([
      undefined,
      undefined,
    ]);
    expect(await grains("order_created_date", "week")).toEqual([
      "week",
      undefined,
    ]);
    expect(await grains("order_created_timestamp", "day")).toEqual([
      "day",
      undefined,
    ]);
  });
});

describe("a year-masked date in Explore (G3a-M2)", () => {
  const born = tagPolicy("fix3a_born", "A person's birth date.", {
    mask: "year",
    aggregates: "count_only",
  });
  const date = `${orders}.order_created_date`;
  const stamp = `${orders}.order_created_timestamp`;
  it("passes a year grain, masked to the year it already shows", async () => {
    await withNodes(
      [
        {
          id: `dbt_column:${date}`,
          kind: "dbt_column",
          name: "order_created_date",
          attrs: { policy_tags: ["fix3a_born"] },
        },
        {
          id: `dbt_column:${stamp}`,
          kind: "dbt_column",
          name: "order_created_timestamp",
          attrs: { policy_tags: ["fix3a_born"] },
        },
      ],
      [],
      async () => {
        const { queries } = services(sha256, [born]);
        for (const field of [date, stamp]) {
          const aql = `explore { dimensions { y: ${field} | year() } measures { n: count(${orders}.order_id) } }`;
          const real = await queries.queryDataset(admin(), { dataset, aql });
          const person = viewer();
          const masked = await queries.queryDataset(person, {
            dataset,
            aql,
          });
          expect(masked.masked_fields).toEqual([
            {
              field: "y",
              tag: "fix3a_born",
              mask: "year",
              semantic_field: field,
            },
          ]);
          // The grain is the caller's own, but no masked column carries one.
          expect(real.columns[0]?.transform).toEqual({
            kind: "date_trunc",
            grain: "year",
          });
          expect(masked.columns[0]).not.toHaveProperty("transform");
          const stored = await queries.readQueryPage(
            person,
            masked.result_id,
            {},
          );
          expect(stored.columns[0]).not.toHaveProperty("transform");
          expect(sorted(masked.result.records)).toEqual(
            sorted(
              real.result.records.map(([value, count]) => [
                typeof value === "string" ? value.slice(0, 4) : value,
                count,
              ]),
            ),
          );
        }
        // Without the grain, the breakdown would merge different dates.
        expect(
          await refusal(
            queries.queryDataset(viewer(), {
              dataset,
              aql: `explore { dimensions { d: ${date} } measures { n: count(${orders}.order_id) } }`,
            }),
          ),
        ).toMatchObject({
          code: "masked_field_use",
          value: "fix3a_born",
          suggestion: expect.stringContaining("year") as unknown,
        });
      },
    );
  });
});

// docs/specs/2026-12-02-compile-each-query-once.md: a governed query's SQL is
// compiled once and kept; every request still proves it before anfra runs it,
// and anfra must run the SQL that was proved.
describe("a governed query compiled once", () => {
  it("compiles a repeated query once, and proves and masks it for each reader", async () => {
    const { queries, asked } = services();
    const ask = (principal: Principal) =>
      queries.queryDataset(principal, { dataset, aql: byCustomer, limit: 20 });
    const first = await ask(viewer());
    const again = await ask(viewer());
    const clear = await ask(reader());
    expect(asked).toEqual({ rows: 3, compiles: 1 });
    for (const masked of [first, again]) {
      expect(masked.masked_fields).toEqual([
        expect.objectContaining({ field: "c", tag: "pii", mask: "sha256" }),
      ]);
      expect(
        masked.result.records.every(
          ([value]) =>
            value === null ||
            (typeof value === "string" && /^h_[0-9a-f]{16}$/.test(value)),
        ),
      ).toBe(true);
    }
    expect(clear.masked_fields).toBeUndefined();
    expect(
      clear.result.records.some(
        ([value]) => typeof value === "string" && !value.startsWith("h_"),
      ),
    ).toBe(true);
  });

  it("keeps no plan the proof refuses", async () => {
    const { queries, asked } = services(
      sha256,
      [],
      false,
      `explore { dimensions { k: ${orders}.shipping_country_code } measures { n: count(${orders}.order_id) } filters { sql_truefalse('starts_with', sql_text('COLUMNS', '^customer_id$'), 'c_1') } }`,
    );
    for (let i = 0; i < 2; i++)
      expect(
        await refusal(
          queries.queryDataset(viewer(), { dataset, aql: byCustomer }),
        ),
      ).toMatchObject({ status: 403, code: "masked_field_use" });
    expect(asked).toEqual({ rows: 0, compiles: 2 });
  });

  it("proves a kept plan again for each reader, and refuses it before anfra runs it", async () => {
    // A reviewed definition may filter on a tagged column: the caller's AQL
    // names none, and anfra compiles and runs the definition's plan.
    const definition = `explore { dimensions { k: ${orders}.shipping_country_code } measures { n: count(${orders}.order_id) } filters { ${orders}.customer_id != 'c_0' } }`;
    const defined: SemanticEngine = {
      ...engine,
      compile: (input) => engine.compile({ ...input, aql: definition }),
      queryRows: (principal, input, onBatch) =>
        engine.queryRows(principal, { ...input, aql: definition }, onBatch),
    };
    const { queries, asked } = services(sha256, [], false, undefined, defined);
    await queries.queryDataset(reader(), {
      dataset,
      aql: byCustomer,
      limit: 20,
    });
    expect(asked).toEqual({ rows: 1, compiles: 1 });
    // The viewer's ask is a hit: its own proof refuses the kept plan, and
    // anfra runs nothing.
    expect(
      await refusal(
        queries.queryDataset(viewer(), { dataset, aql: byCustomer }),
      ),
    ).toMatchObject({ status: 403, code: "masked_field_filter" });
    expect(asked).toEqual({ rows: 1, compiles: 1 });
  });

  it("answers as before, and keeps nothing, when anfra runs a fresh compile differently", async () => {
    const skewed: SemanticEngine = {
      ...engine,
      // anfra runs other AQL than was asked: only a run of AQL can.
      runCompiled: undefined,
      queryRows: (principal, input, onBatch) =>
        engine.queryRows(
          principal,
          { ...input, aql: input.aql.replace("n:", "m:") },
          onBatch,
        ),
    };
    const { queries, asked } = services(sha256, [], false, undefined, skewed);
    const ask = () =>
      queries.queryDataset(viewer(), { dataset, aql: byCustomer, limit: 20 });
    const first = await ask();
    expect(first.masked_fields).toEqual([
      expect.objectContaining({ field: "c", mask: "sha256" }),
    ]);
    await ask();
    expect(asked).toEqual({ rows: 2, compiles: 2 });
  });

  it("keeps a plan across a publish and proves it by the new run's record before anfra runs it", async () => {
    // A publish changes which generation the marts views read, not the SQL
    // anfra compiles over them, so the kept plan stays kept. Its proof is
    // this request's own, by the runs now in force.
    const FLAGGED = `dbt_column:${orders}.shipping_country_code`;
    const byCountry = `explore { dimensions { s: ${orders}.shipping_country_code } measures { n: count(${orders}.order_id) } }`;
    const DETAIL = {
      pii: {
        code: "policy_tags.lineage_untagged",
        origin: "shop.customers.email",
        suggestion: "mb tags apply pii shop.customers.email --downstream",
      },
    };
    const before = await serveFlaggedRun(migrator);
    try {
      const { queries, asked } = services();
      const ask = () =>
        queries.queryDataset(admin(), { dataset, aql: byCountry, limit: 20 });
      await ask();
      expect(asked).toEqual({ rows: 1, compiles: 1 });
      const flagged = await serveFlaggedRun(migrator, { [FLAGGED]: DETAIL });
      try {
        expect(await refusal(ask())).toMatchObject({
          status: 403,
          code: "policy_tags.lineage_untagged",
        });
        // The kept plan was proved and refused: anfra neither compiled nor ran.
        expect(asked).toEqual({ rows: 1, compiles: 1 });
      } finally {
        await flagged.drop();
      }
      await ask();
      expect(asked).toEqual({ rows: 2, compiles: 1 });
    } finally {
      await before.drop();
    }
  });

  it("proves the SQL anfra runs in the same request when it differs from the kept SQL, answers, and keeps nothing", async () => {
    // anfra compiles the run differently from the kept SQL, as a deploy, UTC
    // midnight or a dataset digest that missed an input would: here,
    // another alias. The reader gets an answer, not a retry.
    let skew = false;
    const skewed: SemanticEngine = {
      ...engine,
      // anfra runs other AQL than was asked: only a run of AQL can.
      runCompiled: undefined,
      queryRows: (principal, input, onBatch) =>
        engine.queryRows(
          principal,
          skew ? { ...input, aql: input.aql.replace("n:", "m:") } : input,
          onBatch,
        ),
    };
    const { queries, asked } = services(sha256, [], false, undefined, skewed);
    const ask = () =>
      queries.queryDataset(viewer(), { dataset, aql: byCustomer, limit: 20 });
    const first = await ask();
    expect(asked).toEqual({ rows: 1, compiles: 1 });
    skew = true;
    const changed = await ask();
    expect(asked).toEqual({ rows: 2, compiles: 1 });
    // Proved and masked for this reader as a fresh compile's run is.
    expect(changed.masked_fields).toEqual([
      expect.objectContaining({ field: "c", mask: "sha256" }),
    ]);
    // A limit with no sort lets anfra pick any 20 customers on each run:
    // each row is checked against every row the viewer may read, masked.
    expect(changed.result.records).toHaveLength(first.result.records.length);
    for (const [value] of changed.result.records)
      if (value !== null) expect(value).toMatch(/^h_[0-9a-f]{16}$/);
    // The kept SQL is gone, and the run's SQL was not kept in its place:
    // the next ask compiles again, and that compile is kept.
    skew = false;
    await ask();
    expect(asked).toEqual({ rows: 3, compiles: 2 });
    await ask();
    expect(asked).toEqual({ rows: 4, compiles: 2 });
    const every = new Set(
      (await everyRow(queries, viewer(), byCustomer)).records.map((row) =>
        JSON.stringify(row),
      ),
    );
    for (const row of [...first.result.records, ...changed.result.records])
      expect(every.has(JSON.stringify(row))).toBe(true);
  });

  it("refuses the SQL anfra runs before a row is read when it differs from the kept SQL and its proof refuses it", async () => {
    // The kept SQL passes the viewer's proof; the SQL anfra runs filters on
    // the masked customer, as a changed definition might.
    const definition = `explore { dimensions { k: ${orders}.shipping_country_code } measures { n: count(${orders}.order_id) } filters { ${orders}.customer_id != 'c_0' } }`;
    let skew = false;
    let batches = 0;
    const skewed: SemanticEngine = {
      ...engine,
      // anfra runs other AQL than was asked: only a run of AQL can.
      runCompiled: undefined,
      queryRows: (principal, input, onBatch) =>
        engine.queryRows(
          principal,
          skew ? { ...input, aql: definition } : input,
          (rows, signal) => {
            batches++;
            return onBatch(rows, signal);
          },
        ),
    };
    const { queries, asked } = services(sha256, [], false, undefined, skewed);
    const ask = () =>
      queries.queryDataset(viewer(), { dataset, aql: byCustomer, limit: 20 });
    await ask();
    expect(asked).toEqual({ rows: 1, compiles: 1 });
    const read = batches;
    skew = true;
    expect(await refusal(ask())).toMatchObject({
      status: 403,
      code: "masked_field_filter",
    });
    expect(batches).toBe(read);
    // The kept SQL was dropped all the same: the next ask compiles afresh.
    skew = false;
    await ask();
    expect(asked).toEqual({ rows: 3, compiles: 2 });
  });
});

// One api process's compiled SQL, kept in Postgres, read by another. Each
// reader proves it, and it runs only under the MAC the api stored it with.
describe("a governed query compiled by another api process", () => {
  const apiProcess = () =>
    sharedCompiledSql({
      memory: compiledSqlCache(),
      pool,
      engine,
      catalog: { semanticSourceDigest: fixtureSemanticDigest() },
      logger: createLogger("error", () => undefined),
      maskingKey: key,
    });
  const stored = async () =>
    (
      await migrator.query<{ sql: string }>(
        "select sql from compiled_sql where dataset = $1",
        [dataset],
      )
    ).rows;
  const settled = async (count: number) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await stored()).length === count) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`expected ${String(count)} stored compiles`);
  };
  const clear = () => migrator.query("delete from compiled_sql");
  const shared = (store: CompiledSql, inner: SemanticEngine = engine) =>
    services(
      sha256,
      [],
      false,
      undefined,
      inner,
      undefined,
      undefined,
      false,
      store,
    );

  it("proves a stored plan again for each reader of another process, and refuses it before anfra runs it", async () => {
    await clear();
    const definition = `explore { dimensions { k: ${orders}.shipping_country_code } measures { n: count(${orders}.order_id) } filters { ${orders}.customer_id != 'c_0' } }`;
    const defined: SemanticEngine = {
      ...engine,
      compile: (input) => engine.compile({ ...input, aql: definition }),
      queryRows: (principal, input, onBatch) =>
        engine.queryRows(principal, { ...input, aql: definition }, onBatch),
    };
    const first = shared(apiProcess(), defined);
    await first.queries.queryDataset(reader(), {
      dataset,
      aql: byCustomer,
      limit: 20,
    });
    await settled(1);
    const second = shared(apiProcess(), defined);
    expect(
      await refusal(
        second.queries.queryDataset(viewer(), { dataset, aql: byCustomer }),
      ),
    ).toMatchObject({ status: 403, code: "masked_field_filter" });
    expect(second.asked).toEqual({ rows: 0, compiles: 0 });
  });

  it("drops a stored plan changed in Postgres before it runs, and answers from the SQL anfra compiles, proved", async () => {
    await clear();
    const byCountry = `explore { dimensions { s: ${orders}.shipping_country_code } measures { n: count(${orders}.order_id) } }`;
    const ask = (queries: ReturnType<typeof services>["queries"]) =>
      queries.queryDataset(viewer(), { dataset, aql: byCountry, limit: 20 });
    const answer = await ask(shared(apiProcess()).queries);
    await settled(1);
    // Postgres is not trusted with what runs: a changed row never changes what runs.
    await migrator.query(
      "update compiled_sql set sql = '/* changed */ ' || sql where dataset = $1",
      [dataset],
    );
    const second = shared(apiProcess());
    // The changed row fails its MAC: it is dropped before it is proved or
    // run, and the request answers from a compile of its own.
    // Every country fits under the limit, in whatever order a run gives.
    const rows = (records: readonly unknown[][]) =>
      records.map((row) => JSON.stringify(row)).sort();
    expect(answer.result.records.length).toBeLessThan(20);
    const changed = await ask(second.queries);
    expect(rows(changed.result.records)).toEqual(rows(answer.result.records));
    expect(second.asked).toEqual({ rows: 1, compiles: 1 });
    await settled(1);
    const again = await ask(second.queries);
    expect(rows(again.result.records)).toEqual(rows(answer.result.records));
    expect(second.asked).toEqual({ rows: 2, compiles: 1 });
    expect((await stored())[0]?.sql.startsWith("/* changed */")).toBe(false);
  });

  it("stores no compile a row rule shaped, so no reader's values leave the process", async () => {
    await clear();
    await migrator.query(
      "update catalog_node set attrs = attrs || jsonb_build_object('row_scoped', true, 'semantic_source_digest', $2::text) where id = $1",
      [`dataset:${dataset}`, fixtureSemanticDigest()],
    );
    try {
      const rule: RowRule = {
        field: `${orders}.shipping_country_code`,
        attribute: "countries",
        table: `marts.${orders}`,
        column: "shipping_country_code",
      };
      const store = apiProcess();
      const { queries } = services(
        sha256,
        [],
        false,
        undefined,
        engine,
        undefined,
        (name) => (name === dataset ? [rule] : []),
        false,
        store,
      );
      const aql = `explore { dimensions { s: ${orders}.shipping_country_code } measures { n: count(${orders}.order_id) } }`;
      for (let i = 0; i < 2; i++)
        await queries.queryDataset(
          { ...viewer(), attributes: { countries: ["DK-only-reader"] } },
          { dataset, aql },
        );
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(await stored()).toEqual([]);
    } finally {
      await migrator.query(
        "update catalog_node set attrs = attrs || '{\"row_scoped\":false}'::jsonb where id = $1",
        [`dataset:${dataset}`],
      );
    }
  });
});

// AGENTS.md rule 4's exception end to end: the governed read sends anfra the
// SQL anfra compiled for it, after the same decision, proofs and audit, and
// answers, masks and audits exactly as a run of the AQL does.
describe("SQL anfra compiled, run without compiling it again", () => {
  const apiProcess = () =>
    sharedCompiledSql({
      memory: compiledSqlCache(),
      pool,
      engine,
      catalog: {
        semanticSourceDigest: fixtureSemanticDigest(),
        fixedCalendarSource: true,
      },
      logger: createLogger("error", () => undefined),
      maskingKey: key,
    });
  /** The engine, saying how each run was sent: as AQL, or as whose SQL. */
  const watched = (over: Partial<SemanticEngine> = {}) => {
    const ran: string[] = [];
    const inputs: (QueryTransforms | undefined)[] = [];
    const { runCompiled } = engine;
    if (runCompiled === undefined) throw new Error("runCompiled is missing");
    const inner: SemanticEngine = {
      ...engine,
      queryRows: (...args) => {
        ran.push("aql");
        return engine.queryRows(...args);
      },
      runCompiled: (...args) => {
        ran.push(`sql ${args[1].run.origin}`);
        inputs.push(args[1].input);
        return runCompiled(...args);
      },
      ...over,
    };
    return { inner, ran, inputs };
  };
  const serving = (
    inner: SemanticEngine,
    store?: CompiledSql,
    rules: (name: string) => readonly RowRule[] = () => [],
  ) =>
    services(
      sha256,
      [],
      false,
      undefined,
      inner,
      undefined,
      rules,
      true,
      store,
    );
  const settled = async (count: number) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const { rows } = await migrator.query("select 1 from compiled_sql");
      if (rows.length === count) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`expected ${String(count)} stored compiles`);
  };
  const auditRows = async (principal: Principal) =>
    (
      await migrator.query<Record<string, unknown>>(
        `select action, decision, status, dataset, metrics, aql_hash, sql_hash,
                rows, after
           from audit_event where principal_id = $1 order by id`,
        [principal.id],
      )
    ).rows;
  const sales = `explore { dimensions { c: ${orders}.customer_id } measures { v: total_net_sales_excl_vat } }`;
  const byCountry = `explore { dimensions { s: ${orders}.shipping_country_code } measures { n: count(${orders}.order_id) } }`;
  beforeEach(async () => {
    await migrator.query("delete from compiled_sql");
  });

  it.each([
    ["masked", viewer],
    ["clear", reader],
  ])(
    "answers, types, masks and audits a %s reader as a run of the AQL does",
    async (shown, who) => {
      const asSql = watched();
      const asAql = watched({ runCompiled: undefined });
      const [one, two] = [who(), who()];
      const left = await everyRow(serving(asSql.inner).queries, one, sales);
      const right = await everyRow(serving(asAql.inner).queries, two, sales);
      expect(asSql.ran).toEqual(["sql compiled"]);
      expect(asAql.ran).toEqual(["aql"]);
      expect(left.records.length).toBeGreaterThan(10);
      expect(sorted(left.records)).toEqual(sorted(right.records));
      expect(left.first.columns).toEqual(right.first.columns);
      expect(left.first.masked_fields).toEqual(right.first.masked_fields);
      expect(left.first.sql_hash).toBe(right.first.sql_hash);
      const hashed = left.records.filter(
        ([c]) => typeof c === "string" && /^h_[0-9a-f]{16}$/u.test(c),
      ).length;
      if (shown === "masked") expect(hashed).toBeGreaterThan(10);
      else expect(hashed).toBe(0);
      const audited = await auditRows(one);
      expect(audited).toEqual(await auditRows(two));
      // The header of a SQL run names no metric: the compile's columns do.
      expect(
        audited.some((row) =>
          (row.metrics as string[] | null)?.includes(
            "total_net_sales_excl_vat",
          ),
        ),
      ).toBe(true);
    },
  );

  it("runs another process's SQL after this reader's own proof, and compiles it again once afterwards", async () => {
    const first = watched();
    await serving(first.inner, apiProcess()).queries.queryDataset(reader(), {
      dataset,
      aql: byCustomer,
      limit: 20,
    });
    await settled(1);
    const second = watched();
    const store = apiProcess();
    const { queries, asked } = serving(second.inner, store);
    const rows = await everyRow(queries, viewer(), byCustomer);
    expect(second.ran).toEqual(["sql stored"]);
    expect(asked).toEqual({ rows: 1, compiles: 0 });
    expect(
      rows.records.every(
        ([c]) => c === null || (typeof c === "string" && c.startsWith("h_")),
      ),
    ).toBe(true);
    await store.settled();
    // A reader the plan is refused for is refused before anfra is asked.
    const filtered = `explore { dimensions { s: ${orders}.shipping_country_code } filters { ${orders}.customer_id == 'c_0' } }`;
    await queries.queryDataset(reader(), { dataset, aql: filtered, limit: 5 });
    const ran = second.ran.length;
    expect(
      await refusal(
        queries.queryDataset(viewer(), { dataset, aql: filtered, limit: 5 }),
      ),
    ).toMatchObject({ status: 403, code: "masked_field_filter" });
    expect(second.ran).toHaveLength(ran);
  });

  it("under row rules runs only SQL this process compiled, never a planted or stored one", async () => {
    await migrator.query(
      "update catalog_node set attrs = attrs || jsonb_build_object('row_scoped', true, 'semantic_source_digest', $2::text) where id = $1",
      [`dataset:${dataset}`, fixtureSemanticDigest()],
    );
    try {
      const rule: RowRule = {
        field: `${orders}.shipping_country_code`,
        attribute: "countries",
        table: `marts.${orders}`,
        column: "shipping_country_code",
      };
      const rules = (name: string) => (name === dataset ? [rule] : []);
      const scoped = (): Principal => ({
        ...viewer(),
        attributes: { countries: ["DK"] },
      });
      const ask = (
        queries: ReturnType<typeof services>["queries"],
        who = scoped(),
      ) => queries.queryDataset(who, { dataset, aql: byCountry, limit: 100 });
      const kept = new Map<string, KeptSql>();
      const own = watched();
      const answer = await ask(
        serving(
          own.inner,
          {
            get: (at) => kept.get(at),
            set: (at, sql) => void kept.set(at, sql),
            delete: (at) => void kept.delete(at),
            recheck: () => undefined,
          },
          rules,
        ).queries,
      );
      expect(own.ran).toEqual(["sql compiled"]);
      const [entry] = kept.values();
      if (entry?.run === undefined) throw new Error("expected a kept compile");
      expect([...new Set(answer.result.records.map(([s]) => s))]).toEqual([
        "DK",
      ]);
      // The same SQL as if it came from Postgres, after a restart or planted.
      const request = { dataset, aql: byCountry };
      let captured: Parameters<SemanticEngine["queryRows"]>[1] | undefined;
      const planted = watched({
        queryRows: (principal, input, onBatch) => {
          captured = input;
          planted.ran.push("aql");
          return engine.queryRows(principal, input, onBatch);
        },
      });
      const { run, sql } = entry;
      const stored = {
        sql,
        at: performance.now(),
        origin: "stored" as const,
        run: RunnableSql.fromStore(
          { ...request, input: own.inputs[0] },
          sql,
          run.columns,
        ),
      };
      const again = await ask(
        serving(
          planted.inner,
          {
            get: () => stored,
            set: () => undefined,
            delete: () => undefined,
            recheck: () => undefined,
          },
          rules,
        ).queries,
      );
      expect(planted.ran).toEqual(["aql"]);
      // It was the row rule alone that kept the SQL back.
      expect(
        captured !== undefined &&
          stored.run.compiledFor({ ...request, input: captured.input }),
      ).toBe(true);
      expect(sorted(again.result.records)).toEqual(
        sorted(answer.result.records),
      );
    } finally {
      await migrator.query(
        "update catalog_node set attrs = attrs || '{\"row_scoped\":false}'::jsonb where id = $1",
        [`dataset:${dataset}`],
      );
    }
  });

  it("runs a query with a limit: directive as AQL, with the rows AQL gives", async () => {
    const { inner, ran } = watched();
    const limited = await serving(inner).queries.queryDataset(reader(), {
      dataset,
      aql: `${byCustomer} limit: 3`,
    });
    expect(ran).toEqual(["aql"]);
    expect(limited.total_rows).toBe(3);
  });

  it("runs the AQL, for this key from now on, when the compile's columns are not the SQL's", async () => {
    const { inner, ran } = watched({
      compile: async (input) => {
        const { run, ...answer } = await engine.compile(input);
        if (run === undefined) throw new Error("expected columns");
        return {
          ...answer,
          run: RunnableSql.fromCompile(
            { dataset: input.dataset, aql: input.aql, input: input.input },
            answer.sql,
            run.columns.map((column) => ({ ...column, name: "renamed" })),
          ),
        };
      },
    });
    const { queries } = serving(inner);
    const ask = () =>
      queries.queryDataset(viewer(), { dataset, aql: byCountry, limit: 100 });
    const first = await ask();
    expect(first.result.fields).toEqual(["s", "n"]);
    await ask();
    expect(ran).toEqual(["aql", "aql"]);
  });

  it("runs the AQL, proved again, when anfra answers the SQL under other columns", async () => {
    let refused = 0;
    const { inner, ran } = watched({
      runCompiled: () => {
        refused += 1;
        return Promise.reject(new CompiledColumnsChanged());
      },
    });
    const { queries } = serving(inner);
    const ask = () => everyRow(queries, viewer(), byCustomer);
    const { records } = await ask();
    expect(records.length).toBeGreaterThan(10);
    expect(
      records.every(
        ([c]) => c === null || (typeof c === "string" && c.startsWith("h_")),
      ),
    ).toBe(true);
    await ask();
    expect(refused).toBe(1);
    expect(ran).toEqual(["aql", "aql"]);
  });

  it("runs SQL whose window moves with the clock as AQL", async () => {
    const { inner, ran } = watched();
    await serving(inner).queries.queryDataset(reader(), {
      dataset,
      aql: `explore { measures { n: count(${orders}.order_id) } filters { ${orders}.order_created_timestamp matches @(last 2 minutes) } }`,
    });
    expect(ran).toEqual(["aql"]);
  });

  it("runs a period's SQL only on the UTC day it was compiled for, and never near its turn", async () => {
    let at = Date.UTC(2026, 11, 11, 12);
    // The day can end between this request's compile and its run.
    let turns = false;
    const { inner, ran } = watched({
      compile: async (input) => {
        const answer = await engine.compile(input);
        if (turns) at = Date.UTC(2026, 11, 12, 0, 0, 1);
        return answer;
      },
    });
    const { queries } = services(
      sha256,
      [],
      false,
      undefined,
      inner,
      undefined,
      undefined,
      true,
      undefined,
      () => at,
    );
    const date = `${orders}.order_created_date`;
    const read = (filter: string) =>
      queries.queryDataset(reader(), {
        dataset,
        aql: `explore { measures { n: count(${orders}.order_id) } filters { ${filter} } }`,
      });
    // A period of days, and one no horizon reads, whose SQL is never kept.
    for (const filter of [
      `${date} matches @(last month)`,
      `${date} | month() == @2026-08-01`,
    ]) {
      ran.length = 0;
      turns = false;
      at = Date.UTC(2026, 11, 11, 12);
      await read(filter);
      at = Date.UTC(2026, 11, 11, 23, 59, 45);
      await read(filter);
      at = Date.UTC(2026, 11, 11, 13);
      turns = true;
      await read(`${filter}, ${date} >= @2020-01-01`);
      expect(ran, filter).toEqual(["sql compiled", "aql", "aql"]);
    }
  });

  it("runs held SQL as AQL when nothing would compile it again afterwards", async () => {
    const kept = new Map<string, KeptSql>();
    const store: CompiledSql = {
      get: (at) => kept.get(at),
      set: (at, sql) => void kept.set(at, sql),
      delete: (at) => void kept.delete(at),
    };
    const { inner, ran } = watched();
    const { queries } = serving(inner, store);
    const ask = () =>
      queries.queryDataset(reader(), { dataset, aql: byCountry, limit: 100 });
    await ask();
    await ask();
    expect(ran).toEqual(["sql compiled", "aql"]);
  });

  it("keeps an answer of held SQL across a restart only once anfra compiled the same SQL again", async () => {
    const served = await serveFlaggedRun(migrator);
    try {
      const first = watched();
      await serving(first.inner, apiProcess()).queries.queryDataset(reader(), {
        dataset,
        aql: byCustomer,
        limit: 100,
      });
      await settled(1);
      for (const same of [true, false]) {
        const persisted: (string | boolean | null)[][] = [];
        const deleted: string[] = [];
        const checks: CompiledRecheck[] = [];
        const store = apiProcess();
        const { queries, asked } = services(
          sha256,
          [],
          false,
          undefined,
          watched().inner,
          queryAnswerCache(),
          undefined,
          true,
          { ...store, recheck: (check) => void checks.push(check) },
          undefined,
          {
            enabled: true,
            header: () => Promise.resolve(undefined),
            rows: () => Promise.resolve(undefined),
            keep: (_at, _kept, _parts, rows) =>
              void persisted.push(...rows.flat()),
            delete: (at) => void deleted.push(at),
            flush: () => Promise.resolve(),
          },
        );
        const ask = () =>
          queries.queryDataset(viewer(), {
            dataset,
            aql: byCustomer,
            limit: 100,
          });
        await ask();
        expect(asked).toEqual({ rows: 1, compiles: 0 });
        expect(checks).toHaveLength(1);
        expect(persisted).toEqual([]);
        checks[0]?.settled?.(same);
        expect(deleted).toHaveLength(same ? 0 : 1);
        // Persisted late, and masked all the same: a masked reader gets these
        // rows as they are.
        expect(persisted.length > 10).toBe(same);
        expect(
          persisted.every(
            ([c]) =>
              c === null ||
              (typeof c === "string" && /^h_[0-9a-f]{16}$/u.test(c)),
          ),
        ).toBe(true);
        // Dropped from memory too: the next read runs.
        await ask();
        expect(asked.rows).toBe(same ? 1 : 2);
      }
    } finally {
      await served.drop();
    }
  });

  it("keeps no answer of a compile anfra restarted under while it ran", async () => {
    const served = await serveFlaggedRun(migrator);
    try {
      for (const stale of [false, true]) {
        const { inner, ran } = watched();
        const { queries, asked } = services(
          sha256,
          [],
          false,
          undefined,
          inner,
          queryAnswerCache(),
          undefined,
          true,
          { ...apiProcess(), stale: () => stale },
        );
        const ask = () =>
          queries.queryDataset(viewer(), {
            dataset,
            aql: byCustomer,
            limit: 100,
          });
        await ask();
        expect(ran).toEqual(["sql compiled"]);
        await ask();
        expect(asked.rows).toBe(stale ? 2 : 1);
        await migrator.query("delete from compiled_sql");
      }
    } finally {
      await served.drop();
    }
  });

  it("sends no caller's SQL, language or data source, wherever the caller puts it", async () => {
    const sent: string[] = [];
    const { inner } = watched({
      runCompiled: (principal, input, onBatch) => {
        sent.push(input.run.sql);
        if (engine.runCompiled === undefined) throw new Error("missing");
        return engine.runCompiled(principal, input, onBatch);
      },
    });
    const { queries } = serving(inner);
    const evil = `select customer_id as c from marts.${orders}`;
    for (const input of [
      { dataset, aql: evil },
      { dataset, aql: evil, lang: "sql", data_source: "serve" },
      { dataset, aql: `${byCountry}; ${evil}` },
      { dataset, aql: byCountry, input: { query: evil, lang: "sql" } },
    ])
      await refusal(
        queries.queryDataset(
          admin(),
          input as Parameters<typeof queries.queryDataset>[1],
        ),
      );
    expect(sent.filter((sql) => sql.includes(evil))).toEqual([]);
    expect(
      await refusal(queries.queryDataset(admin(), { dataset, aql: evil })),
    ).toBeInstanceOf(Error);
  });
});

describe("a query answer kept in memory", () => {
  it("recompiles and runs a rolling minute window on every read", async () => {
    const served = await serveFlaggedRun(migrator);
    try {
      const { queries, asked } = services(
        sha256,
        [],
        false,
        undefined,
        engine,
        queryAnswerCache(),
      );
      const reader = viewer();
      const query = {
        dataset,
        aql: `explore { measures { n: count(${orders}.order_id) } filters { ${orders}.order_created_timestamp matches @(last 2 minutes) } }`,
      };
      await queries.queryDataset(reader, query);
      await queries.queryDataset(reader, query);
      expect(asked).toEqual({ rows: 2, compiles: 2 });
    } finally {
      await served.drop();
    }
  });

  it("checks date-only compiled bounds before replaying a rolling date window", async () => {
    const served = await serveFlaggedRun(migrator);
    try {
      // A metric or structured input can hide the window from the caller's AQL.
      // anfra rounds a rolling minute window on a date field to date-only SQL.
      // Move the effective window without waiting for a real clock boundary.
      let day = "1900-01-01";
      const expanded = () =>
        `explore { measures { n: count(${orders}.order_id) } filters { ${orders}.order_created_date >= @${day} } }`;
      const defined: SemanticEngine = {
        ...engine,
        compile: (input) => engine.compile({ ...input, aql: expanded() }),
        queryRows: (principal, input, onBatch) =>
          engine.queryRows(principal, { ...input, aql: expanded() }, onBatch),
      };
      const { queries, asked } = answering(defined);
      const query = {
        dataset,
        aql: `explore { measures { n: count(${orders}.order_id) } }`,
      };
      const reader = viewer();
      const first = await queries.queryDataset(reader, query);
      expect(Number(first.result.records[0]?.[0])).toBeGreaterThan(0);
      expect(
        (await queries.queryDataset(reader, query)).result.records,
      ).toEqual(first.result.records);
      expect(asked).toEqual({ rows: 1, compiles: 2 });
      day = "2900-01-01";
      const moved = await queries.queryDataset(reader, query);
      expect(Number(moved.result.records[0]?.[0])).toBe(0);
      expect(asked).toEqual({ rows: 2, compiles: 3 });
    } finally {
      await served.drop();
    }
  });

  it("reuses fixed page dates without compiling, and checks a rolling date on the same catalog", async () => {
    const served = await serveFlaggedRun(migrator);
    try {
      const { queries, asked } = services(
        sha256,
        [],
        false,
        undefined,
        engine,
        queryAnswerCache(),
        undefined,
        true,
      );
      const reader = viewer();
      const date = `${orders}.order_created_date`;
      const read = (filter: string) =>
        queries.queryDataset(reader, {
          dataset,
          aql: `explore { measures { value: total_net_sales_excl_vat } filters { ${filter} } }`,
        });
      const range = `${date} >= @2026-08-01, ${date} <= @2026-08-31`;
      await read(range);
      await read(range);
      expect(asked).toEqual({ rows: 1, compiles: 1 });
      const rolling = `${date} matches @(last 595 minutes)`;
      await read(rolling);
      await read(rolling);
      // The lower bound can change across these two reads. In either case
      // the second read must compile today's effective date range again.
      expect(asked.compiles).toBe(3);
    } finally {
      await served.drop();
    }
  });

  it("replays a period of a day or coarser within its UTC day without compiling, and compiles a window of hours", async () => {
    const served = await serveFlaggedRun(migrator);
    try {
      let at = Date.UTC(2026, 11, 11, 12);
      const { queries, asked } = services(
        sha256,
        [],
        false,
        undefined,
        engine,
        queryAnswerCache(),
        undefined,
        true,
        undefined,
        () => at,
      );
      const reader = viewer();
      const date = `${orders}.order_created_date`;
      const read = (filter: string) =>
        queries.queryDataset(reader, {
          dataset,
          aql: `explore { measures { value: total_net_sales_excl_vat } filters { ${filter} } }`,
        });
      // anfra runs in UTC, and expands these to the same dates all day
      // (compile-once-probe.test.ts): the second read is the kept answer.
      for (const period of ["@(last month)", "@(last 30 days)"]) {
        const before = { ...asked };
        await read(`${date} matches ${period}`);
        await read(`${date} matches ${period}`);
        expect(asked, period).toEqual({
          rows: before.rows + 1,
          compiles: before.compiles + 1,
        });
      }
      // A window of hours, and a period this check does not classify,
      // compile again on every read.
      for (const filter of [
        `${date} matches @(last 2 hours)`,
        `${date} | month() == @2026-08-01`,
      ]) {
        const before = asked.compiles;
        await read(filter);
        await read(filter);
        expect(asked.compiles, filter).toBe(before + 2);
      }
      // A key from 23:59:59.999 UTC never serves at 00:00.
      at = Date.UTC(2026, 11, 11, 23, 59, 59, 999);
      const lastMonth = `${date} matches @(last month)`;
      await read(lastMonth);
      const late = { ...asked };
      await read(lastMonth);
      expect(asked).toEqual(late);
      at = Date.UTC(2026, 11, 12, 0, 0, 0, 0);
      await read(lastMonth);
      expect(asked.rows).toBe(late.rows + 1);
    } finally {
      await served.drop();
    }
  });

  it("proves a new UTC day's run of day-keyed SQL as a fresh compile, refuses it if the proof does, and keeps nothing", async () => {
    // SQL kept for one UTC day (a relative period) whose run anfra compiles
    // after midnight: the streamed SQL is proved before any row, as a fresh
    // compile's, never answered unproved and never kept under either day.
    const served = await serveFlaggedRun(migrator);
    try {
      let at = Date.UTC(2026, 11, 11, 12);
      let skew: ((aql: string) => string) | undefined;
      const midnight: SemanticEngine = {
        ...engine,
        // anfra runs other AQL than was asked: only a run of AQL can.
        runCompiled: undefined,
        queryRows: (principal, input, onBatch) => {
          if (skew === undefined)
            return engine.queryRows(principal, input, onBatch);
          // The day ends between the api's proof and anfra's compile.
          at = Date.UTC(2026, 11, 12, 0, 0, 1);
          return engine.queryRows(
            principal,
            { ...input, aql: skew(input.aql) },
            onBatch,
          );
        },
      };
      const { queries, asked } = services(
        sha256,
        [],
        false,
        undefined,
        midnight,
        undefined,
        undefined,
        true,
        undefined,
        () => at,
      );
      const date = `${orders}.order_created_date`;
      const aql = `explore { dimensions { c: ${orders}.customer_id } measures { n: total_net_sales_excl_vat } filters { ${date} matches @(last month) } }`;
      const ask = () =>
        queries.queryDataset(viewer(), { dataset, aql, limit: 20 });
      await ask();
      expect(asked).toEqual({ rows: 1, compiles: 1 });
      // A hit before midnight whose run anfra compiles on the next day into
      // a plan the masking proof refuses: refused, with no row.
      at = Date.UTC(2026, 11, 11, 23, 59);
      skew = (text) =>
        text.replace("filters {", `filters { ${orders}.customer_id != 'c_0',`);
      expect(await refusal(ask())).toMatchObject({
        status: 403,
        code: "masked_field_filter",
      });
      expect(asked).toEqual({ rows: 2, compiles: 1 });
      // Kept again on its day, then a run whose new day's plan proves: it
      // answers, masked, with no 503.
      at = Date.UTC(2026, 11, 11, 12);
      skew = undefined;
      await ask();
      expect(asked).toEqual({ rows: 3, compiles: 2 });
      at = Date.UTC(2026, 11, 11, 23, 59);
      skew = (text) => text.replace("n:", "m:");
      const answer = await ask();
      expect(answer.masked_fields).toEqual([
        expect.objectContaining({ field: "c", mask: "sha256" }),
      ]);
      expect(asked).toEqual({ rows: 4, compiles: 2 });
      // Nothing was kept under either day: both compile again.
      skew = undefined;
      at = Date.UTC(2026, 11, 12, 12);
      await ask();
      expect(asked).toEqual({ rows: 5, compiles: 3 });
      at = Date.UTC(2026, 11, 11, 23, 59);
      await ask();
      expect(asked).toEqual({ rows: 6, compiles: 4 });
    } finally {
      await served.drop();
    }
  });

  const answering = (inner: SemanticEngine = engine) =>
    services(sha256, [], false, undefined, inner, queryAnswerCache());
  const hashed = (records: readonly unknown[][]) =>
    records.length > 0 &&
    records.every(
      ([value]) =>
        value === null ||
        (typeof value === "string" && /^h_[0-9a-f]{16}$/.test(value)),
    );
  const clearValues = (records: readonly unknown[][]) =>
    records.some(
      ([value]) => typeof value === "string" && !value.startsWith("h_"),
    );
  const audited = async (principal: Principal) =>
    (
      await pool.query<{ status: string }>(
        "select status from audit_event where principal_id = $1 and action = 'query' order by id",
        [principal.id],
      )
    ).rows.map((row) => row.status);

  it("answers a repeated query without anfra, and decides, audits and masks every ask", async () => {
    const served = await serveFlaggedRun(migrator);
    try {
      const { queries, asked } = answering();
      const first = viewer();
      const second = viewer();
      const a = await queries.queryDataset(first, {
        dataset,
        aql: byCustomer,
        limit: 20,
      });
      const b = await queries.queryDataset(second, {
        dataset,
        aql: byCustomer,
        limit: 20,
      });
      expect(asked).toEqual({ rows: 1, compiles: 1 });
      expect(b.result.records).toEqual(a.result.records);
      expect(hashed(b.result.records)).toBe(true);
      expect(b.masked_fields).toEqual([
        expect.objectContaining({ field: "c", tag: "pii", mask: "sha256" }),
      ]);
      // Rule 5: the kept answer was decided and audited for the second
      // caller as a run would be.
      expect(await audited(first)).toEqual(["decided", "ok"]);
      expect(await audited(second)).toEqual(["decided", "ok"]);
      // A caller Cerbos refuses gets nothing from the kept answer.
      const nobody = caller([]);
      const refused = await refusal(
        queries.queryDataset(nobody, { dataset, aql: byCustomer, limit: 20 }),
      );
      expect(refused).toMatchObject({ status: 404 });
      const denied = await pool.query<{ decision: string }>(
        "select decision from audit_event where principal_id = $1 and action = 'query'",
        [nobody.id],
      );
      expect(denied.rows).toEqual([{ decision: "deny" }]);
      expect(asked).toEqual({ rows: 1, compiles: 1 });
    } finally {
      await served.drop();
    }
  });

  // A KPI tile's sparkline is a week grain: anfra casts the date column to
  // date beside EXTRACT(DOW) of it, which the replay plan check keeps.
  it("answers a repeated week grain query without anfra", async () => {
    const served = await serveFlaggedRun(migrator);
    try {
      const { queries, asked } = answering();
      const byWeek = `explore { dimensions { w: ${orders}.order_created_date | week() } measures { n: count(${orders}.order_id) } }`;
      const ask = () =>
        queries.queryDataset(viewer(), { dataset, aql: byWeek, limit: 20 });
      const first = await ask();
      const again = await ask();
      expect(asked.rows).toBe(1);
      expect(again.result.records).toEqual(first.result.records);
    } finally {
      await served.drop();
    }
  });

  // A reader that asks while anfra runs the same read for its shape, as a
  // reader just after a start does while the warm-up reads, waits for that
  // read instead of running its own.
  describe("asked while anfra runs it", () => {
    // The first read anfra runs waits for `release`, then answers or fails;
    // `admitted` false holds it before its lane admits it, as a warm read
    // queued behind live readers is held.
    const held = ({ fail = false, admitted = true } = {}) => {
      const entered = Promise.withResolvers<undefined>();
      const release = Promise.withResolvers<undefined>();
      let calls = 0;
      const inner = eachRun(engine, async (run, principal, input, onBatch) => {
        if (calls++ === 0) {
          if (admitted) input.onAdmitted?.();
          entered.resolve(undefined);
          await release.promise;
          if (fail) throw new Error("anfra stopped");
        }
        return run(principal, input, onBatch);
      });
      return { inner, entered, release };
    };
    // The service's flights, telling the case when a reader waits on one.
    const watched = () => {
      const flights = answerFlights();
      const joined = Promise.withResolvers<undefined>();
      const watching: AnswerFlights = {
        lead: (key) => flights.lead(key),
        running: (key) => {
          const flight = flights.running(key);
          if (flight !== undefined) joined.resolve(undefined);
          return flight;
        },
        get size() {
          return flights.size;
        },
      };
      return { flights: watching, joined };
    };
    const ask = (
      queries: ReturnType<typeof services>["queries"],
      principal: Principal,
      aql = byCustomer,
    ) => queries.queryDataset(principal, { dataset, aql, limit: 20 });
    const answeringWith = (inner: SemanticEngine, flights: AnswerFlights) =>
      services(
        sha256,
        [],
        false,
        undefined,
        inner,
        queryAnswerCache(),
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        flights,
      );

    it("joins it, then decides, audits and masks the answer it kept as its own", async () => {
      const served = await serveFlaggedRun(migrator);
      try {
        const { inner, entered, release } = held();
        const { flights, joined } = watched();
        const { queries, asked } = answeringWith(inner, flights);
        const lead = viewer();
        const follower = viewer();
        const first = ask(queries, lead);
        await entered.promise;
        const second = ask(queries, follower);
        await joined.promise;
        release.resolve(undefined);
        const [a, b] = await Promise.all([first, second]);
        // One run for both readers.
        expect(asked).toEqual({ rows: 1, compiles: 1 });
        expect(b.result.records).toEqual(a.result.records);
        expect(hashed(b.result.records)).toBe(true);
        expect(b.masked_fields).toEqual([
          expect.objectContaining({ field: "c", tag: "pii", mask: "sha256" }),
        ]);
        expect(await audited(lead)).toEqual(["decided", "ok"]);
        expect(await audited(follower)).toEqual(["decided", "ok"]);
        expect(flights.size).toBe(0);
      } finally {
        await served.drop();
      }
    });

    it("never waits for a read another person's browser made ahead of a click", async () => {
      const served = await serveFlaggedRun(migrator);
      try {
        const { inner, entered, release } = held();
        const { flights } = watched();
        const { queries, asked } = answeringWith(inner, flights);
        const ahead = ask(queries, {
          ...viewer(),
          prefetch: { id: randomUUID() },
        });
        await entered.promise;
        // It stops when that person's pointer leaves, so nobody depends on it.
        expect(flights.size).toBe(0);
        // Answered while the read ahead is still held: its own run.
        const own = await ask(queries, viewer());
        expect(asked.rows).toBe(2);
        expect(hashed(own.result.records)).toBe(true);
        release.resolve(undefined);
        expect(hashed((await ahead).result.records)).toBe(true);
      } finally {
        await served.drop();
      }
    });

    it("answers after another person's read ahead of a click under each reader's own masking", async () => {
      const served = await serveFlaggedRun(migrator);
      try {
        const ahead = (principal: Principal): Principal => ({
          ...principal,
          prefetch: { id: randomUUID() },
        });
        // The first person sees the tag; the next one does not.
        const less = answering();
        const clear = await ask(less.queries, ahead(reader()));
        expect(clearValues(clear.result.records)).toBe(true);
        const masked = await ask(less.queries, viewer());
        expect(less.asked.rows).toBe(2);
        expect(hashed(masked.result.records)).toBe(true);
        expect(clearValues(masked.result.records)).toBe(false);
        expect(masked.masked_fields).toEqual([
          expect.objectContaining({ field: "c", tag: "pii", mask: "sha256" }),
        ]);
        // The other way round, then a person with the first one's own view,
        // who is served its kept rows, masked for them.
        const more = answering();
        const first = await ask(more.queries, ahead(viewer()));
        expect(hashed(first.result.records)).toBe(true);
        const seen = await ask(more.queries, reader());
        expect(more.asked.rows).toBe(2);
        expect(clearValues(seen.result.records)).toBe(true);
        const same = viewer();
        const again = await ask(more.queries, same);
        expect(more.asked.rows).toBe(2);
        expect(again.result.records).toEqual(first.result.records);
        expect(hashed(again.result.records)).toBe(true);
        expect(await audited(same)).toEqual(["decided", "ok"]);
      } finally {
        await served.drop();
      }
    });

    it("joins the warm-up's read for its shape, and is served under its own decision and masking", async () => {
      const served = await serveFlaggedRun(migrator);
      try {
        const { inner, entered, release } = held();
        const { flights, joined } = watched();
        const { queries, asked } = answeringWith(inner, flights);
        const warm = warmPrincipal({ roles: ["viewer"], attributes: {} });
        const person = viewer();
        const first = ask(queries, warm);
        await entered.promise;
        const second = ask(queries, person);
        await joined.promise;
        release.resolve(undefined);
        const [, answer] = await Promise.all([first, second]);
        expect(asked.rows).toBe(1);
        expect(hashed(answer.result.records)).toBe(true);
        expect(await audited(person)).toEqual(["decided", "ok"]);
      } finally {
        await served.drop();
      }
    });

    it("never waits for a read its lane has not admitted yet", async () => {
      const served = await serveFlaggedRun(migrator);
      try {
        const { inner, entered, release } = held({ admitted: false });
        const { flights } = watched();
        const { queries, asked } = answeringWith(inner, flights);
        const first = ask(queries, viewer());
        await entered.promise;
        // Answered while the first read is still queued: its own run.
        const own = await ask(queries, viewer());
        expect(hashed(own.result.records)).toBe(true);
        expect(asked.rows).toBe(2);
        release.resolve(undefined);
        await first;
      } finally {
        await served.drop();
      }
    });

    it("never makes a reader of another shape wait for it", async () => {
      const served = await serveFlaggedRun(migrator);
      try {
        const { inner, entered, release } = held();
        const { flights } = watched();
        const { queries, asked } = answeringWith(inner, flights);
        const first = ask(queries, viewer());
        await entered.promise;
        // Answered while the viewer's read is still held: another shape,
        // another mask set, its own run, in the clear.
        const clear = await ask(queries, reader());
        expect(clearValues(clear.result.records)).toBe(true);
        expect(asked.rows).toBe(2);
        release.resolve(undefined);
        const masked = await first;
        expect(hashed(masked.result.records)).toBe(true);
        expect(flights.size).toBe(0);
      } finally {
        await served.drop();
      }
    });

    it("never waits for a read whose answer cannot be kept", async () => {
      const served = await serveFlaggedRun(migrator);
      try {
        const { inner, entered, release } = held();
        const { flights } = watched();
        const { queries, asked } = answeringWith(inner, flights);
        // A window of hours is never kept, so it leads no flight.
        const hours = `explore { measures { n: count(${orders}.order_id) } filters { ${orders}.order_created_timestamp matches @(last 2 minutes) } }`;
        const first = ask(queries, viewer(), hours);
        await entered.promise;
        await ask(queries, viewer(), hours);
        expect(asked.rows).toBe(2);
        release.resolve(undefined);
        await first;
        expect(flights.size).toBe(0);
      } finally {
        await served.drop();
      }
    });

    it("runs its own read when the read it joined fails", async () => {
      const served = await serveFlaggedRun(migrator);
      try {
        const { inner, entered, release } = held({ fail: true });
        const { flights, joined } = watched();
        const { queries, asked } = answeringWith(inner, flights);
        const first = ask(queries, viewer());
        await entered.promise;
        const second = ask(queries, viewer());
        await joined.promise;
        release.resolve(undefined);
        await expect(first).rejects.toThrow();
        const answer = await second;
        expect(hashed(answer.result.records)).toBe(true);
        expect(asked.rows).toBe(2);
        expect(flights.size).toBe(0);
      } finally {
        await served.drop();
      }
    });
  });

  it("never gives a masked reader the answer a clear reader filled", async () => {
    const served = await serveFlaggedRun(migrator);
    try {
      const { queries, asked } = answering();
      const clear = await queries.queryDataset(reader(), {
        dataset,
        aql: byCustomer,
        limit: 20,
      });
      expect(clearValues(clear.result.records)).toBe(true);
      const masked = await queries.queryDataset(viewer(), {
        dataset,
        aql: byCustomer,
        limit: 20,
      });
      // Another mask set: anfra runs it again, and the viewer's rows are
      // masked as on any run.
      expect(asked.rows).toBe(2);
      expect(hashed(masked.result.records)).toBe(true);
      expect(clearValues(masked.result.records)).toBe(false);
      expect(masked.masked_fields).toEqual([
        expect.objectContaining({ field: "c", tag: "pii", mask: "sha256" }),
      ]);
      // Each mask set keeps its own rows: a clear reader after a masked one
      // gets the clear reader's rows, in the clear, and a masked reader
      // after it gets masked rows, with no run for either.
      const again = await queries.queryDataset(reader(), {
        dataset,
        aql: byCustomer,
        limit: 20,
      });
      expect(clearValues(again.result.records)).toBe(true);
      expect(again.result.records).toEqual(clear.result.records);
      const maskedAgain = await queries.queryDataset(viewer(), {
        dataset,
        aql: byCustomer,
        limit: 20,
      });
      expect(asked.rows).toBe(2);
      expect(hashed(maskedAgain.result.records)).toBe(true);
      expect(clearValues(maskedAgain.result.records)).toBe(false);
      expect(maskedAgain.result.records).toEqual(masked.result.records);
    } finally {
      await served.drop();
    }
  });

  it("masks a kept answer for its reader even when the answer was filled under the same mask set", async () => {
    const served = await serveFlaggedRun(migrator);
    try {
      const { queries, asked } = answering();
      const ask = () =>
        queries.queryDataset(viewer(), {
          dataset,
          aql: byCustomer,
          limit: 20,
        });
      const first = await ask();
      const second = await ask();
      expect(asked.rows).toBe(1);
      // Rows are kept as anfra sent them; each reader's are masked on the
      // way out, with the same keyed hashes a run gives.
      expect(hashed(first.result.records)).toBe(true);
      expect(second.result.records).toEqual(first.result.records);
    } finally {
      await served.drop();
    }
  });

  it("proves a kept answer's plan for each reader, and refuses it before any row leaves", async () => {
    // A reviewed definition may filter on a tagged column: the caller's AQL
    // names none, and anfra compiles and runs the definition's plan.
    const definition = `explore { dimensions { k: ${orders}.shipping_country_code } measures { n: count(${orders}.order_id) } filters { ${orders}.customer_id != 'c_0' } }`;
    const defined: SemanticEngine = {
      ...engine,
      compile: (input) => engine.compile({ ...input, aql: definition }),
      queryRows: (principal, input, onBatch) =>
        engine.queryRows(principal, { ...input, aql: definition }, onBatch),
    };
    const served = await serveFlaggedRun(migrator);
    try {
      const { queries, asked } = answering(defined);
      const ask = (principal: Principal) =>
        queries.queryDataset(principal, {
          dataset,
          aql: byCustomer,
          limit: 20,
        });
      await ask(reader());
      // The same reader again is a hit: the kept answer serves.
      await ask(reader());
      expect(asked).toEqual({ rows: 1, compiles: 1 });
      // The viewer's own proof refuses the kept plan, and anfra runs nothing.
      expect(await refusal(ask(viewer()))).toMatchObject({
        status: 403,
        code: "masked_field_filter",
      });
      expect(asked).toEqual({ rows: 1, compiles: 1 });
    } finally {
      await served.drop();
    }
  });

  it("never gives a reader rows another reader's row rule selected", async () => {
    const served = await serveFlaggedRun(migrator);
    const byCountry = `explore { dimensions { s: ${orders}.shipping_country_code } measures { n: count(${orders}.order_id) } }`;
    // Two real countries, read before the dataset is row scoped.
    const every = await services().queries.queryDataset(reader(), {
      dataset,
      aql: byCountry,
      limit: 100,
    });
    const [one, two] = every.result.records
      .map(([country]) => country)
      .filter((country): country is string => typeof country === "string");
    if (one === undefined || two === undefined)
      throw new Error("Expected two countries");
    await migrator.query(
      "update catalog_node set attrs = attrs || jsonb_build_object('row_scoped', true, 'semantic_source_digest', $2::text) where id = $1",
      [`dataset:${dataset}`, fixtureSemanticDigest()],
    );
    try {
      const rule: RowRule = {
        field: `${orders}.shipping_country_code`,
        attribute: "countries",
        table: `marts.${orders}`,
        column: "shipping_country_code",
      };
      const { queries, asked } = services(
        sha256,
        [],
        false,
        undefined,
        engine,
        queryAnswerCache(),
        (name) => (name === dataset ? [rule] : []),
      );
      const scoped = (country: string): Principal => ({
        ...viewer(),
        attributes: { countries: [country] },
      });
      const ask = (country: string) =>
        queries.queryDataset(scoped(country), {
          dataset,
          aql: byCountry,
          limit: 100,
        });
      const countries = (records: readonly unknown[][]) =>
        [...new Set(records.map(([country]) => country))].sort();
      const first = await ask(one);
      expect(countries(first.result.records)).toEqual([one]);
      // The same AQL for another reader's rows: its own run, its own rows.
      const second = await ask(two);
      expect(countries(second.result.records)).toEqual([two]);
      expect(asked.rows).toBe(2);
      // Each reader's repeat is a hit on its own rows only.
      expect((await ask(one)).result.records).toEqual(first.result.records);
      expect((await ask(two)).result.records).toEqual(second.result.records);
      expect(asked.rows).toBe(2);
    } finally {
      await migrator.query(
        "update catalog_node set attrs = attrs || '{\"row_scoped\":false}'::jsonb where id = $1",
        [`dataset:${dataset}`],
      );
      await served.drop();
    }
  });

  it("warms a repeated read after a publish for its reader's shape alone, deciding and auditing every warm read", async () => {
    // Warm reads of earlier cases in this file are audited too: count this
    // case's own, every warm-up account's, from its start.
    const began = (
      await pool.query<{ id: string }>(
        "select coalesce(max(id), 0)::text as id from audit_event",
      )
    ).rows[0]?.id;
    const first = await serveFlaggedRun(migrator);
    let second: Awaited<ReturnType<typeof serveFlaggedRun>> | undefined;
    const byCountry = `explore { dimensions { s: ${orders}.shipping_country_code } measures { n: count(${orders}.order_id) } }`;
    const every = await services().queries.queryDataset(reader(), {
      dataset,
      aql: byCountry,
      limit: 100,
    });
    const [one, two] = every.result.records
      .map(([country]) => country)
      .filter((country): country is string => typeof country === "string");
    if (one === undefined || two === undefined)
      throw new Error("Expected two countries");
    await migrator.query(
      "update catalog_node set attrs = attrs || jsonb_build_object('row_scoped', true, 'semantic_source_digest', $2::text) where id = $1",
      [`dataset:${dataset}`, fixtureSemanticDigest()],
    );
    try {
      const rule: RowRule = {
        field: `${orders}.shipping_country_code`,
        attribute: "countries",
        table: `marts.${orders}`,
        column: "shipping_country_code",
      };
      const cache = queryAnswerCache();
      const { queries, asked } = services(
        sha256,
        [],
        false,
        undefined,
        engine,
        cache,
        (name) => (name === dataset ? [rule] : []),
      );
      const observed = observing(queries, () => warm);
      const warm: AnswerWarmUp = createAnswerWarmUp({
        pool,
        pageRead: { start: () => Promise.reject(new Error("no pages")) },
        queries,
        queryAnswers: cache,
        pagePaths: [],
        readerShapes: () => Promise.resolve([]),
        logger: createLogger("error"),
        pauseMs: 0,
      });
      const scoped = (country: string): Principal => ({
        ...viewer(),
        attributes: { countries: [country] },
      });
      const ask = (principal: Principal) =>
        observed.queryDataset(principal, {
          dataset,
          aql: byCountry,
          limit: 100,
        });
      const countries = (records: readonly unknown[][]) =>
        [...new Set(records.map(([country]) => country))].sort();
      // Asked twice, so the warm-up reads it again.
      const before = await ask(scoped(one));
      expect(countries(before.result.records)).toEqual([one]);
      await ask(scoped(one));
      expect(asked.rows).toBe(1);
      // A publish: the warm-up reads the remembered read again, as its shape.
      second = await serveFlaggedRun(migrator);
      const report = await warm.pass();
      expect(report).toMatchObject({ reads: 1, refused: 0, failed: 0 });
      expect(asked.rows).toBe(2);
      // Another person of the same shape reads without anfra, its own rows.
      const after = await ask(scoped(one));
      expect(asked.rows).toBe(2);
      expect(countries(after.result.records)).toEqual([one]);
      expect(hashed(after.result.records)).toBe(false);
      // Nothing changed and no new shape: the next look reads nothing.
      expect(await warm.pass()).toBeUndefined();
      // A person of another shape gets nothing the warm-up read: its own run.
      const other = await ask(scoped(two));
      expect(asked.rows).toBe(3);
      expect(countries(other.result.records)).toEqual([two]);
      // Every warm read was decided by Cerbos and audited as the warm-up's
      // own service account, before and after anfra (rule 5).
      const warmed = await pool.query<{
        principal_kind: string;
        decision: string;
        status: string;
      }>(
        "select principal_kind, decision, status from audit_event where principal_id like 'answer_warm_up_%' and action = 'query' and dataset = $1 and id > $2 order by id",
        [dataset, began],
      );
      expect(warmed.rows).toEqual([
        {
          principal_kind: "service_account",
          decision: "allow",
          status: "decided",
        },
        { principal_kind: "service_account", decision: "allow", status: "ok" },
      ]);
    } finally {
      await migrator.query(
        "update catalog_node set attrs = attrs || '{\"row_scoped\":false}'::jsonb where id = $1",
        [`dataset:${dataset}`],
      );
      await second?.drop();
      await first.drop();
    }
  });

  it("warms a home tile under a row rule one query at a time, found by its reader's shape alone", async () => {
    const began = (
      await pool.query<{ id: string }>(
        "select coalesce(max(id), 0)::text as id from audit_event",
      )
    ).rows[0]?.id;
    const run = await serveFlaggedRun(migrator);
    const every = await services().queries.queryDataset(reader(), {
      dataset,
      aql: `explore { dimensions { s: ${orders}.shipping_country_code } measures { n: count(${orders}.order_id) } }`,
      limit: 100,
    });
    const [one, two] = every.result.records
      .map(([country]) => country)
      .filter((country): country is string => typeof country === "string");
    if (one === undefined || two === undefined)
      throw new Error("Expected two countries");
    await migrator.query(
      "update catalog_node set attrs = attrs || jsonb_build_object('row_scoped', true, 'semantic_source_digest', $2::text) where id = $1",
      [`dataset:${dataset}`, fixtureSemanticDigest()],
    );
    try {
      const rule: RowRule = {
        field: `${orders}.shipping_country_code`,
        attribute: "countries",
        table: `marts.${orders}`,
        column: "shipping_country_code",
      };
      const cache = queryAnswerCache();
      const { queries, asked } = services(
        sha256,
        [],
        false,
        undefined,
        engine,
        cache,
        (name) => (name === dataset ? [rule] : []),
      );
      let running = 0;
      let most = 0;
      const counted: typeof queries = {
        ...queries,
        queryPageDataset: async (...args) => {
          most = Math.max(most, ++running);
          try {
            if (queries.queryPageDataset === undefined)
              throw new Error("no page queries");
            return await queries.queryPageDataset(...args);
          } finally {
            running--;
          }
        },
      };
      const metric = {
        name: "number_of_orders",
        dataset,
        tags: [],
        format: null,
        values: {
          matures_after_days: 0,
          date: `${orders}.order_created_date`,
          periods: ["12m"],
          period: "12m",
          grain: "month",
          compare: "last_year",
          breakdowns: {},
          breakdown: "none",
        },
      };
      const values = (over: ValuesQueries) =>
        createMetricValuesService({
          catalog: { getMetric: () => Promise.resolve(metric as never) },
          queries: over,
          publicBaseUrl: new URL("https://metrics.example.com"),
        });
      const homeReads = createHomeReads({
        shell: {},
        pages: {
          getShell: () =>
            Promise.resolve({
              home: { metrics: [{ dataset, metric: metric.name }] },
            } as never),
        },
        catalog: {
          catalogTree: () =>
            Promise.resolve({
              domains: [{ metrics: [{ ...metric, tier: null }] }],
            }),
        },
        queries: counted,
        values,
      });
      if (homeReads === undefined) throw new Error("no home reads");
      const scoped = (country: string) => ({
        roles: viewer().roles,
        attributes: { countries: [country] },
      });
      const warm = createAnswerWarmUp({
        pool,
        pageRead: { start: () => Promise.reject(new Error("no pages")) },
        queries,
        homeReads,
        queryAnswers: cache,
        pagePaths: [],
        readerShapes: () => Promise.resolve([scoped(one)]),
        logger: createLogger("error"),
        pauseMs: 0,
      });
      expect(await warm.pass()).toMatchObject({
        key_numbers: 1,
        refused: 0,
        failed: 0,
      });
      expect(most).toBe(1);
      const ran = asked.rows;
      expect(ran).toBeGreaterThan(1);
      const tile = (country: string) =>
        values(queries).read(
          { ...viewer(), ...scoped(country) },
          `${dataset}.${metric.name}`,
          HOME_TILE_VIEW,
        );
      // A person of that shape opens the home without one run at anfra.
      await tile(one);
      expect(asked.rows).toBe(ran);
      // A person of another shape finds nothing of it: every query is their own run.
      await tile(two);
      expect(asked.rows).toBe(2 * ran);
      // Each warm query was decided and audited as the warm-up's own account.
      const { rows } = await pool.query<{ kind: string; status: string }>(
        "select principal_kind as kind, status from audit_event where principal_id like 'answer_warm_up_%' and action = 'query' and dataset = $1 and id > $2",
        [dataset, began],
      );
      expect(rows.filter(({ status }) => status === "decided")).toHaveLength(
        ran,
      );
      expect(rows.filter(({ status }) => status === "ok")).toHaveLength(ran);
      expect(new Set(rows.map(({ kind }) => kind))).toEqual(
        new Set(["service_account"]),
      );
    } finally {
      await migrator.query(
        "update catalog_node set attrs = attrs || '{\"row_scoped\":false}'::jsonb where id = $1",
        [`dataset:${dataset}`],
      );
      await run.drop();
    }
  });

  it("serves no kept answer after a publish", async () => {
    const first = await serveFlaggedRun(migrator);
    let second: Awaited<ReturnType<typeof serveFlaggedRun>> | undefined;
    try {
      const { queries, asked } = answering();
      const ask = () =>
        queries.queryDataset(viewer(), {
          dataset,
          aql: byCustomer,
          limit: 20,
        });
      await ask();
      await ask();
      expect(asked.rows).toBe(1);
      second = await serveFlaggedRun(migrator);
      await ask();
      expect(asked.rows).toBe(2);
      await ask();
      expect(asked.rows).toBe(2);
    } finally {
      await second?.drop();
      await first.drop();
    }
  });

  it("keeps no answer while a publish is pending", async () => {
    const served = await serveFlaggedRun(migrator);
    const pending = await serveFlaggedRun(migrator, {}, { pending: true });
    try {
      const { queries, asked } = answering();
      const ask = () =>
        queries.queryDataset(viewer(), {
          dataset,
          aql: byCustomer,
          limit: 20,
        });
      await ask();
      await ask();
      expect(asked.rows).toBe(2);
    } finally {
      await pending.drop();
      await served.drop();
    }
  });

  it("keeps no answer of a run whose streamed SQL differed from the SQL proved for it", async () => {
    const served = await serveFlaggedRun(migrator);
    try {
      const skewed: SemanticEngine = {
        ...engine,
        // anfra runs other AQL than was asked: only a run of AQL can.
        runCompiled: undefined,
        queryRows: (principal, input, onBatch) =>
          engine.queryRows(
            principal,
            { ...input, aql: input.aql.replace("n:", "m:") },
            onBatch,
          ),
      };
      const { queries, asked } = answering(skewed);
      const ask = () =>
        queries.queryDataset(viewer(), {
          dataset,
          aql: byCustomer,
          limit: 20,
        });
      await ask();
      await ask();
      expect(asked).toEqual({ rows: 2, compiles: 2 });
    } finally {
      await served.drop();
    }
  });
});

// Kept answers in Postgres: the next api process, after a restart or a
// deploy, replays what one read while the same generation is served. Every
// ask is still decided, audited, proved and masked for its reader, and no
// tagged value is kept at rest in the clear.
describe("a query answer kept across a restart", () => {
  beforeEach(async () => {
    await migrator.query("delete from kept_answer");
  });
  const store = (maskKey: Buffer = key) =>
    keptAnswerStore({
      pool,
      compiler: () => Promise.resolve("anfra test; week 1"),
      maskingKey: maskKey,
      logger: createLogger("error", () => undefined),
    });
  // One api process: its own memory, the shared store.
  const apiProcess = (kept: KeptAnswerStore) =>
    services(
      sha256,
      [],
      false,
      undefined,
      engine,
      queryAnswerCache(),
      () => [],
      false,
      undefined,
      undefined,
      kept,
    );
  const ask = (
    queries: ReturnType<typeof apiProcess>["queries"],
    principal: Principal,
  ) => queries.queryDataset(principal, { dataset, aql: byCustomer, limit: 20 });
  const hashedOnce = (records: readonly unknown[][]) =>
    records.length > 0 &&
    records.every(
      ([value]) =>
        value === null ||
        (typeof value === "string" && /^h_[0-9a-f]{16}$/.test(value)),
    );
  const audited = async (principal: Principal) =>
    (
      await pool.query<{ status: string }>(
        "select status from audit_event where principal_id = $1 and action = 'query' order by id",
        [principal.id],
      )
    ).rows.map((row) => row.status);
  const restRows = async () =>
    (
      await migrator.query<{ body: unknown }>(
        "select body from kept_answer where kind = 'rows'",
      )
    ).rows.map((row) => JSON.stringify(row.body));

  it("answers the next process without anfra, decided, audited and masked once for its reader", async () => {
    const served = await serveFlaggedRun(migrator);
    try {
      const kept = store();
      const before = apiProcess(kept);
      const first = await ask(before.queries, viewer());
      await kept.flush();
      const after = apiProcess(store());
      const second = viewer();
      const again = await ask(after.queries, second);
      expect(after.asked.rows).toBe(0);
      expect(again.result.records).toEqual(first.result.records);
      // Masked once: a keyed hash of a keyed hash would differ.
      expect(hashedOnce(again.result.records)).toBe(true);
      expect(again.masked_fields).toEqual([
        expect.objectContaining({ field: "c", tag: "pii", mask: "sha256" }),
      ]);
      expect(await audited(second)).toEqual(["decided", "ok"]);
      // A caller Cerbos refuses gets nothing from it, and is audited.
      const nobody = caller([]);
      expect(await refusal(ask(after.queries, nobody))).toMatchObject({
        status: 404,
      });
      expect(after.asked.rows).toBe(0);
    } finally {
      await served.drop();
    }
  });

  it("keeps rows at rest only masked, and none for a reader who unmasks a tag", async () => {
    const served = await serveFlaggedRun(migrator);
    try {
      const kept = store();
      const { queries } = apiProcess(kept);
      const clear = await ask(queries, reader());
      await kept.flush();
      expect(await restRows()).toEqual([]);
      const masked = await ask(queries, viewer());
      await kept.flush();
      const rest = await restRows();
      expect(rest).toHaveLength(1);
      for (const [value] of clear.result.records)
        if (typeof value === "string") expect(rest[0]).not.toContain(value);
      for (const [value] of masked.result.records)
        if (typeof value === "string") expect(rest[0]).toContain(value);
      // The next process gives the clear reader no masked rows: anfra runs.
      const after = apiProcess(store());
      const clearAgain = await ask(after.queries, reader());
      expect(after.asked.rows).toBe(1);
      // A limit with no sort lets anfra pick any 20 customers on each run,
      // so the second answer is checked row by row against every real row:
      // each is a clear value, none a hash and none from the masked rows.
      const real = new Set(
        (await everyRow(after.queries, reader(), byCustomer)).records.map(
          (row) => JSON.stringify(row),
        ),
      );
      expect(clearAgain.result.records).toHaveLength(
        clear.result.records.length,
      );
      for (const row of clearAgain.result.records) {
        expect(real.has(JSON.stringify(row))).toBe(true);
        if (typeof row[0] === "string") expect(rest[0]).not.toContain(row[0]);
      }
      expect(hashedOnce(clearAgain.result.records)).toBe(false);
    } finally {
      await served.drop();
    }
  });

  it("serves no rows masked under another masking key", async () => {
    const served = await serveFlaggedRun(migrator);
    try {
      const kept = store();
      await ask(apiProcess(kept).queries, viewer());
      await kept.flush();
      const after = apiProcess(store(maskingKey("1e".repeat(32))));
      await ask(after.queries, viewer());
      expect(after.asked.rows).toBe(1);
    } finally {
      await served.drop();
    }
  });

  it("shares no rows between readers a row rule scopes differently, nor after a reassignment", async () => {
    const served = await serveFlaggedRun(migrator);
    const byCountry = `explore { dimensions { s: ${orders}.shipping_country_code } measures { n: count(${orders}.order_id) } }`;
    const askByCountry = (
      queries: ReturnType<typeof apiProcess>["queries"],
      principal: Principal,
    ) =>
      queries.queryDataset(principal, { dataset, aql: byCountry, limit: 100 });
    const countriesOf = (answer: { result: { records: unknown[][] } }) =>
      answer.result.records.map(([country]) => country);
    // Before any rule: an unscoped answer, kept at rest for this mask set.
    const kept = store();
    const every = await askByCountry(apiProcess(kept).queries, viewer());
    await kept.flush();
    expect(await restRows()).toHaveLength(1);
    const [one, two] = countriesOf(every).filter(
      (country): country is string => typeof country === "string",
    );
    if (one === undefined || two === undefined)
      throw new Error("Expected two countries");
    await migrator.query(
      "update catalog_node set attrs = attrs || jsonb_build_object('row_scoped', true, 'semantic_source_digest', $2::text) where id = $1",
      [`dataset:${dataset}`, fixtureSemanticDigest()],
    );
    try {
      const rule: RowRule = {
        field: `${orders}.shipping_country_code`,
        attribute: "countries",
        table: `marts.${orders}`,
        column: "shipping_country_code",
      };
      // Two api processes over the same store, each with its own memory.
      const scopedProcess = () =>
        services(
          sha256,
          [],
          false,
          undefined,
          engine,
          queryAnswerCache(),
          (name) => (name === dataset ? [rule] : []),
          false,
          undefined,
          undefined,
          kept,
        );
      const first = scopedProcess();
      const second = scopedProcess();
      // The same mask set (both viewers), different scopes.
      const ofOne: Principal = {
        ...viewer(),
        attributes: { countries: [one] },
      };
      const ofTwo: Principal = {
        ...viewer(),
        attributes: { countries: [two] },
      };
      expect(countriesOf(await askByCountry(first.queries, ofOne))).toEqual([
        one,
      ]);
      expect(countriesOf(await askByCountry(second.queries, ofTwo))).toEqual([
        two,
      ]);
      // Each scope ran anfra. Its key already differs from the unscoped
      // answer's, since the rule joins the input; the store gate is proved below.
      expect([first.asked.rows, second.asked.rows]).toEqual([1, 1]);
      // A reassigned person, mid-generation: the process that answered their
      // old scope from memory gives them only the new one.
      const reassigned: Principal = {
        ...ofOne,
        attributes: { countries: [two] },
      };
      expect(
        countriesOf(await askByCountry(first.queries, reassigned)),
      ).toEqual([two]);
      expect(countriesOf(await askByCountry(second.queries, ofOne))).toEqual([
        one,
      ]);
      await kept.flush();
      // The gate: scoped answers never go to rest, so only the unscoped one
      // is there.
      expect(await restRows()).toHaveLength(1);
      const headers = await migrator.query(
        "select 1 from kept_answer where kind = 'header'",
      );
      expect(headers.rowCount).toBe(1);
    } finally {
      await migrator.query(
        "update catalog_node set attrs = attrs || '{\"row_scoped\":false}'::jsonb where id = $1",
        [`dataset:${dataset}`],
      );
      await served.drop();
    }
  });
});

// Security review, 23 December 2026: a value the plan reads is masked by the
// column it comes from, whatever statement or name describes it.
describe("a masked column in a query of the caller's own", () => {
  const channel = `${orders}.channel`;
  const country = `${orders}.shipping_country_code`;
  const text = `${orders}.customer_id`;
  const number = `${orders}.order_total_incl_vat_eur`;
  const day = `${orders}.order_created_date`;
  /** Each query's last column is the masked field's, and may show only its mask. */
  const shapes = (field: string) => {
    const open = `explore { dimensions { z: ${channel} } }`;
    const pair = `explore { dimensions { p: ${channel}, z: ${country} } }`;
    const measured = `explore { dimensions { p: ${channel} } measures { z: ${orders}.number_of_orders } }`;
    const rows = (z: string) => `${orders} | select(z: ${z})`;
    const groups = (z: string) =>
      `${orders} | group(${channel}) | select(p: ${channel}, z: ${z})`;
    return [
      rows(field),
      `${open}; ${rows(field)}`,
      `(${open}); ${rows(field)}`,
      `${open.slice(0, -2)} filters { ${channel} != 'x\\' } }; ${rows(field)}\n// ' } }`,
      `${pair}; ${orders} | group(${channel}, ${field}) | select(p: ${channel}, z: ${field})`,
      `${open}; explore { dimensions { z: ${field} } }`,
      `dimension ${orders}.h = ${field}; ${open}; ${rows(`${orders}.h`)}`,
      `dimension ${orders}.h = ${field}; ${open}; explore { dimensions { z: ${orders}.h } }`,
      `dimension ${orders}.h = ${field}; explore { dimensions { z: ${orders}.h } }`,
      `${open}; ${rows(field === day ? `${field} | month()` : `coalesce(${field}, ${field === number ? "0" : "'x'"})`)}`,
      ...["min", "max"].flatMap((pick) => [
        groups(`${pick}(${field})`),
        `${measured}; ${groups(`${pick}(${field})`)}`,
        `metric h = ${pick}(${field}); ${measured}; ${groups("h")}`,
        `${measured}; explore { dimensions { p: ${channel} } measures { z: ${pick}(${field}) } }`,
      ]),
    ];
  };
  // An output that may hold more than one tag shows the hash of the other.
  const hash = /^h_[0-9a-f]{16}$/u;
  const plain = (cell: unknown) =>
    typeof cell === "string" ? cell : JSON.stringify(cell);
  const people = {
    viewer: () => viewer(),
    "the anonymous visitor": (): Principal => ({
      ...caller(["viewer"], "anonymous"),
      id: "anonymous",
    }),
    "a reader under a row rule": (): Principal => ({
      ...viewer(),
      attributes: { countries: ["DK"] },
    }),
  };
  it.each<[string, string, Record<string, unknown>, RegExp]>([
    ["sha256", text, {}, hash],
    ["null", text, {}, /^$/u],
    ["constant", text, {}, /^\(masked\)$/u],
    ["last4", text, {}, /^…/u],
    ["deny", text, { aggregates: "deny" }, /^$/u],
    ["sha256_number", number, {}, /^[1-9]\d{0,14}$/u],
    [
      "round",
      number,
      { round_step: 1000 },
      /^-?\d*000(?:\.0+)?$|^0(?:\.0+)?$/u,
    ],
    ["year", day, {}, /^\d{4}$/u],
  ])(
    "shows no real value under the mask %s",
    async (mask, field, more, masked) => {
      const own = tagPolicy("fix3a_plain", "A person's own.", {
        mask,
        aggregates: "count_only",
        ...more,
      });
      const [, name = ""] = field.split(".");
      const shown: string[] = [];
      let answers = 0;
      await withNodes(
        [
          ...(field === text
            ? []
            : [
                {
                  id: `dbt_column:${field}`,
                  kind: "dbt_column",
                  name,
                  attrs: { policy_tags: ["fix3a_plain"] },
                },
              ]),
          {
            id: `dimension:${channel}`,
            kind: "dimension",
            name: "channel",
            attrs: {},
          },
          {
            id: `dimension:${country}`,
            kind: "dimension",
            name: "shipping_country_code",
            attrs: {},
          },
          // Its measure is listed, or its description would be trusted for
          // nothing.
          {
            id: `model:${orders}`,
            kind: "model",
            name: orders,
            attrs: {
              measure_policy_tags: { number_of_orders: [] },
              measure_policy_tags_own: {},
            },
          },
          {
            id: `dbt_model:${orders}`,
            kind: "dbt_model",
            name: orders,
            attrs: {},
          },
        ],
        [[`model:${orders}`, `dbt_model:${orders}`]],
        async () => {
          // The text column carries `pii` in every case of this file.
          const policy =
            field === text ? { ...own, tag: "pii" } : { ...sha256 };
          const forms = ["round", "year", "sha256_number"].includes(mask)
            ? [masked, hash]
            : [masked];
          const values = new Set(
            (
              await services(policy, [own]).queries.queryDataset(admin(), {
                dataset,
                aql: `explore { dimensions { v: ${field} } }`,
              })
            ).result.records.map(([value]) => plain(value)),
          );
          for (const [who, person] of Object.entries(people)) {
            const ruled = who === "a reader under a row rule";
            const rule: RowRule = {
              field: country,
              attribute: "countries",
              table: `marts.${orders}`,
              column: "shipping_country_code",
            };
            const { queries } = services(
              policy,
              [own],
              false,
              undefined,
              engine,
              undefined,
              (id) => (ruled && id === dataset ? [rule] : []),
            );
            await migrator.query(
              "update catalog_node set attrs = attrs || jsonb_build_object('row_scoped', $2::boolean, 'semantic_source_digest', $3::text) where id = $1",
              [`dataset:${dataset}`, ruled, fixtureSemanticDigest()],
            );
            try {
              for (const aql of shapes(field)) {
                const answer = await queries
                  .queryDataset(person(), { dataset, aql, limit: 200 })
                  .catch((error: unknown) => {
                    if (error instanceof ServiceError) return undefined;
                    throw error;
                  });
                if (!answer) continue;
                answers += 1;
                const cells = answer.result.records
                  .map((row) => plain(row.at(-1)))
                  .filter((cell) => cell !== "null");
                // A mask's own form first, then the values themselves: a
                // number that is one by chance is not every number shown.
                const real =
                  cells.find(
                    (cell) => !forms.some((form) => form.test(cell)),
                  ) ??
                  (cells.length > 1 && cells.every((cell) => values.has(cell))
                    ? cells[0]
                    : undefined);
                if (real !== undefined) shown.push(`${who}: ${aql} => ${real}`);
              }
            } finally {
              await migrator.query(
                "update catalog_node set attrs = attrs || '{\"row_scoped\":false}'::jsonb where id = $1",
                [`dataset:${dataset}`],
              );
            }
          }
          // The shapes are ones anfra runs: whoever may see it gets the values.
          const { queries } = services(policy, [own]);
          for (const aql of shapes(field))
            await expect(
              queries.queryDataset(admin(), { dataset, aql, limit: 5 }),
              aql,
            ).resolves.toBeDefined();
        },
      );
      expect(shown).toEqual([]);
      if (mask !== "deny") expect(answers).toBeGreaterThan(0);
    },
    120_000,
  );
});
