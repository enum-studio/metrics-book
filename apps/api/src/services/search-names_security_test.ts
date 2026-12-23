import { aqlLiteral } from "@metrics-book/charts/page-queries";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { alertFixture } from "../../test/alerts-fixture.js";
import {
  fixtureSemanticDigest,
  warmAnfraFixture,
} from "../../test/anfra-fixture.js";
import { eachRun } from "../../test/engine-runs.js";
import { STANDARD_LAYOUT } from "../../test/page-layouts.js";
import { writeProjectCatalog } from "../../test/project-catalog.js";
import {
  authorizer,
  BASE,
  migrator,
  pool,
} from "../../test/service-account.js";
import { serveFlaggedRun } from "../../test/lineage-flags.js";
import { seedTemplateGraph } from "../../test/template-catalog.js";
import { loadDatasetCatalog } from "../access/catalog.js";
import type { CatalogPage } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { type AuditLog, AuditUnavailable } from "../audit/audit-log.js";
import { ANONYMOUS_LIMITS } from "../config.js";
import { createAnonymousLimits } from "../http/anonymous-limits.js";
import type { SemanticEngine } from "../semantic/engine.js";
import { maskingKey } from "./masking.js";
import { type KeptAnswerStore, keptAnswerStore } from "./kept-answer-store.js";
import {
  createQueryResultStore,
  stageInlinePage,
} from "./query-results-store.js";
import { createQueryService, type QueryService } from "./query.js";
import { createRateLimiter } from "./rate-limit.js";
import type { RowRule } from "./row-scope.js";
import {
  type AnswerWarmUp,
  createAnswerWarmUp,
  observing,
} from "./answer-warm-up.js";
import { queryAnswerCache } from "./query-answers.js";
import { createLogger } from "../log.js";
import { LISTS_MAX } from "./search-names.js";
import { createSearchService } from "./search.js";
import { DEFAULT_UI } from "./ui.js";

// Search by name on real Postgres, Cerbos and anfra: a reader finds what they
// may open and whose name they may read, and anything else answers exactly as
// a name nobody has.
const SALES = "ecommerce_sales";
const PROFIT = "ecommerce_profit";
const PRODUCTS = "dim_products_base__products";

let fixture: Awaited<ReturnType<typeof alertFixture>>;
let datasets: ReturnType<typeof loadDatasetCatalog>;
let engine: SemanticEngine;
let seeded: string[] = [];
/** Two products of two brands, read from the sample data. */
let mine: Product;
let other: Product;
type Product = { key: string; name: string; brand: string };
const undo: (() => Promise<unknown>)[] = [];

const product = (rest: Partial<CatalogPage> = {}): CatalogPage => ({
  path: "products/[product]",
  title: "Product details",
  parent: null,
  subpages: [],
  tab: "Overview",
  subtitle: "",
  kind: "dashboard",
  layout_definition: STANDARD_LAYOUT,
  parameter: "product",
  dimension: `${PRODUCTS}.product`,
  entity_datasets: [SALES],
  entity_label: {
    dimension: `${PRODUCTS}.product_title`,
    dataset: SALES,
    datasets: [SALES],
  },
  filters: [],
  exports: [],
  csv: false,
  audience: "everyone",
  sections: [],
  ...rest,
});

function application(
  pages: CatalogPage[] = [product()],
  rowRules: (name: string) => readonly RowRule[] = () => [],
  audit: AuditLog = fixture.audit,
  keptAnswers?: KeptAnswerStore,
) {
  let runs = 0;
  const catalog = {
    ...datasets,
    semanticSourceDigest: fixtureSemanticDigest(),
    fixedCalendarSource: false,
    rowRules,
    rowJoins: () => [],
  };
  const limiter = createRateLimiter(pool, {
    limit: 1000,
    windowSeconds: 86400,
  });
  // As the api runs it: the warm-up learns from every read.
  const queryAnswers = queryAnswerCache();
  const asked = createQueryService({
    ui: DEFAULT_UI,
    pool,
    results: createQueryResultStore(pool),
    catalog,
    authorizer,
    audit,
    engine: eachRun(engine, (run, ...asked) => {
      runs += 1;
      return run(...asked);
    }),
    limiter,
    publicBaseUrl: new URL(BASE),
    maskingKey: maskingKey("0f".repeat(32)),
    queryAnswers,
    ...(keptAnswers && { keptAnswers }),
  });
  const warm: AnswerWarmUp = createAnswerWarmUp({
    pool,
    pageRead: { start: () => Promise.reject(new Error("no pages")) },
    queries: asked,
    queryAnswers,
    pagePaths: [],
    readerShapes: () => Promise.resolve([]),
    logger: createLogger("error"),
    pauseMs: 0,
  });
  const queries = observing(asked, () => warm);
  const service = createSearchService({
    pool,
    authorizer,
    catalog,
    reports: { names: () => [], attributes: () => Promise.resolve(null) },
    pages: {
      shell: { groups: [], filters: [], exports: [], csv: true },
      pages,
      record_types: [],
    },
    queries: () => queries,
    audit: fixture.audit,
    limiter,
    embedder: null,
  });
  return {
    queries,
    warm,
    runs: () => runs,
    find: (principal: Principal, query: string, signal?: AbortSignal) =>
      service.search(principal, { query, kinds: ["entity"] }, signal),
  };
}

let callers = 0;
const caller = (
  roles: string[],
  attributes: Principal["attributes"] = {},
  kind: "person" | "anonymous" = "person",
): Principal => ({
  kind,
  id:
    kind === "anonymous"
      ? kind
      : `names-${String(process.pid)}-${String(++callers)}`,
  client_id: null,
  via: "api",
  roles,
  attributes,
});
const ids = (answer: { anchors: { id: string }[] }) =>
  answer.anchors.map(({ id }) => id);
const queriesOf = async (principal: Principal) =>
  (
    await migrator.query<{
      resource_id: string;
      decision: string;
      status: string;
      rows: number | null;
    }>(
      "select resource_id, decision, status, rows from audit_event where principal_id = $1 and resource_kind = 'dataset' and action = 'query' order by id",
      [principal.id],
    )
  ).rows;

beforeAll(async () => {
  fixture = await alertFixture();
  const root = mkdtempSync(
    join(resolve("../../.metrics_book/state"), "search-names-"),
  );
  writeProjectCatalog(
    root,
    {
      datasets: [
        { name: SALES, tags: ["domain:sales"], template: null },
        { name: PROFIT, tags: ["domain:finance"], template: null },
      ],
    },
    ["finance"],
  );
  datasets = loadDatasetCatalog(root);
  rmSync(root, { recursive: true });
  engine = (await warmAnfraFixture()).engine;
  seeded = await seedTemplateGraph(migrator, fixtureSemanticDigest());
  const { result } = await application().queries.queryDataset(
    caller(["viewer"]),
    {
      dataset: SALES,
      aql: `explore { dimensions { key: ${PRODUCTS}.product, title: ${PRODUCTS}.product_title, brand: ${PRODUCTS}.brand } }`,
      limit: 1000,
    },
  );
  const products = result.records.map((record) => {
    const [key, name, brand] = record.map((cell) =>
      typeof cell === "string" ? cell : "",
    );
    return { key: key ?? "", name: name ?? "", brand: brand ?? "" };
  });
  const [first] = products;
  const second = products.find(
    ({ brand, name }) => brand !== first?.brand && name !== first?.name,
  );
  if (first === undefined || second === undefined)
    throw new Error("The sample data has no two products of two brands");
  [mine, other] = [first, second];
}, 180_000);
afterEach(async () => {
  for (const back of undo.splice(0).reverse()) await back();
});
afterAll(async () => {
  await migrator.query("delete from catalog_node where id = any($1::text[])", [
    seeded,
  ]);
  await fixture.close();
});

/** A tag as the catalog sync writes it: declared, and on the field. */
async function tag(field: string, mask: string) {
  await migrator.query(
    `insert into catalog_node (id, kind, layer, name, description, attrs, datasets)
     values ('policy_tag:pii', 'policy_tag', 'semantic', 'pii', 'A fixture tag.', $1::jsonb, '{}')`,
    [
      JSON.stringify({
        name: "pii",
        description: "A fixture tag.",
        applies_when: "",
        examples: [],
        mask,
        aggregates: mask === "deny" ? "deny" : "allowed",
      }),
    ],
  );
  undo.push(() =>
    migrator.query("delete from catalog_node where id = 'policy_tag:pii'"),
  );
  const { rowCount } = await migrator.query(
    `update catalog_node set attrs = attrs || '{"policy_tags":["pii"]}' where id = $1`,
    [`dimension:${field}`],
  );
  if (rowCount !== 1) throw new Error(`No catalog node of ${field}`);
  undo.push(() =>
    migrator.query(
      "update catalog_node set attrs = attrs - 'policy_tags' where id = $1",
      [`dimension:${field}`],
    ),
  );
}

it("finds a name at its page, audits each list, stores none and asks anfra once", async () => {
  const { find, runs } = application();
  const [one, two] = [caller(["viewer"]), caller(["viewer"])];
  const found = await find(one, mine.name.toUpperCase());
  expect(ids(found)).toContain(`entity:products/${mine.key}`);
  expect(found.anchors[0]).toMatchObject({ kind: "entity", name: mine.name });
  const read = runs();
  // Every letter, and another reader, are answered from what was read.
  for (const letters of ["a", "an", mine.name.slice(0, 4)])
    await find(two, letters);
  expect(runs()).toBe(read);
  // Two rows per list: that it was allowed, and how many names it gave.
  expect(await queriesOf(one)).toMatchObject([
    { resource_id: SALES, decision: "allow", status: "decided" },
    {
      resource_id: SALES,
      decision: "allow",
      status: "ok",
      rows: found.anchors.length,
    },
  ]);
  expect((await queriesOf(two)).map(({ status }) => status)).toEqual(
    Array(3).fill(["decided", "ok"]).flat(),
  );
  const { rows } = await migrator.query(
    "select 1 from query_result where principal_id = any($1::text[])",
    [[one.id, two.id]],
  );
  expect(rows).toEqual([]);
});

it.each([
  [
    "a page they may not open",
    product({ audience: ["finance_viewer"] }),
    [] as string[],
  ],
  [
    "a dataset they may not query",
    product({
      entity_datasets: [PROFIT],
      entity_label: {
        dimension: `${PRODUCTS}.product_title`,
        dataset: PROFIT,
        datasets: [PROFIT],
      },
    }),
    [],
  ],
  ["a page that stays out of search", product({ search: false }), []],
])(
  "answers a name on %s as one nobody has, and reads no list",
  async (_, page, read) => {
    const { find } = application([page]);
    const principal = caller(["viewer"]);
    const hidden = await find(principal, mine.name);
    expect(hidden).toEqual(await find(principal, "zzqx nobody"));
    expect(hidden.anchors).toEqual([]);
    expect(hidden.unsearched).toBeUndefined();
    expect(await queriesOf(principal)).toEqual(read);
  },
);

it("answers a name a row rule hides as one nobody has, by its name or its key", async () => {
  const rule: RowRule = {
    field: `${PRODUCTS}.brand`,
    attribute: "brands",
    table: `marts.${PRODUCTS}`,
    column: "brand",
  };
  const { find } = application([product()], (name) =>
    name === SALES ? [rule] : [],
  );
  await migrator.query(
    `update catalog_node set attrs = attrs || '{"row_scoped":true}' where id = $1`,
    [`dataset:${SALES}`],
  );
  undo.push(() =>
    migrator.query(
      `update catalog_node set attrs = attrs || '{"row_scoped":false}' where id = $1`,
      [`dataset:${SALES}`],
    ),
  );
  const scoped = caller(["viewer"], { brands: [mine.brand] });
  const nobody = await find(scoped, "zzqx nobody");
  expect(ids(await find(scoped, mine.name))).toContain(
    `entity:products/${mine.key}`,
  );
  expect(ids(await find(scoped, other.name))).not.toContain(
    `entity:products/${other.key}`,
  );
  expect(await find(scoped, other.key)).toEqual(nobody);
  // The names one reader's rule let through are no other reader's.
  const elsewhere = caller(["viewer"], { brands: [other.brand] });
  expect(await find(elsewhere, mine.key)).toEqual(nobody);
  expect(await find(caller(["viewer"]), mine.key)).toEqual(nobody);
});

it.each([
  ["name", "product_title", "constant"],
  ["name", "product_title", "deny"],
  ["key", "product", "sha256"],
])(
  "never finds by name where the %s carries a policy tag (%s, %s), whoever asks",
  async (_, field, mask) => {
    await tag(`${PRODUCTS}.${field}`, mask);
    const { find, queries } = application();
    // The tag's own reader sees the value in a query, and still finds nobody.
    const cleared = caller(["viewer", "pii_reader"]);
    // One product, found by its untagged field: a page of the list holds 100
    // products in no fixed order.
    const [seen, by, value] =
      field === "product"
        ? [mine.key, "product_title", mine.name]
        : [mine.name, "product", mine.key];
    const { result } = await queries.queryDataset(cleared, {
      dataset: SALES,
      aql: `explore { dimensions { it: ${PRODUCTS}.${field} } filters { ${PRODUCTS}.${by} == ${String(aqlLiteral(value))} } }`,
      limit: 100,
    });
    expect(result.records.flat()).toContain(seen);
    for (const principal of [cleared, caller(["viewer"])])
      for (const text of [mine.name, mine.key]) {
        const found = await find(principal, text);
        expect(found).toEqual(await find(principal, "zzqx nobody"));
        // Nor does the answer say that a list was held back.
        expect(found.unsearched).toBeUndefined();
      }
  },
);

const ORDERS = "fct_orders_base__orders";
/** A list longer than the longest answer handed over without storing it. */
const orders = () =>
  product({
    path: "orders/[order]",
    parameter: "order",
    dimension: `${ORDERS}.order_id`,
    entity_label: {
      dimension: `${ORDERS}.order_id`,
      dataset: SALES,
      datasets: [SALES],
    },
  });
/** An order of the sample, read as somebody else would. */
const anOrder = async (queries: Pick<QueryService, "queryDataset">) => {
  const all = await queries.queryDataset(caller(["viewer"]), {
    dataset: SALES,
    aql: `explore { dimensions { id: ${ORDERS}.order_id } }`,
    limit: 10_000,
  });
  // Fewer would be handed over unstored, and more are not searched at all.
  expect(all.total_rows).toBeGreaterThan(1000);
  expect(all.total_rows).toBeLessThan(10_000);
  const id = all.result.records[0]?.[0];
  if (typeof id !== "string") throw new Error("The sample data has no order");
  return id;
};
const storedOf = async (principal: string) =>
  (
    await migrator.query<{ id: string }>(
      "select id from query_result where principal_id like $1 order by id",
      [principal],
    )
  ).rows;

it("stores no list, neither a long one it searched nor when the warm-up reads again", async () => {
  const { find, queries, warm } = application([orders()]);
  const id = await anOrder(queries);
  const typing = caller(["viewer"]);
  const before = await storedOf("answer_warm_up_%");
  for (const letters of [id.slice(0, 1), id.slice(0, 2), id])
    expect((await find(typing, letters)).anchors.length).toBeGreaterThan(0);
  // What it reads again is what was asked twice, and a search is not.
  expect(await warm.pass()).toMatchObject({ repeats: 0 });
  expect(await storedOf("answer_warm_up_%")).toEqual(before);
  expect(await storedOf(typing.id)).toEqual([]);
});

it("stores no list where no more answers fit in memory, as many searches at once make it", async () => {
  // One api process holds eight answers unstored, whoever reads them.
  const held = Array.from({ length: 8 }, () => stageInlinePage(1, 1));
  try {
    const { find, queries } = application([orders()]);
    const id = await anOrder(queries);
    expect(stageInlinePage(1, 1)).toBeUndefined();
    const typing = caller(["viewer"]);
    expect((await find(typing, id)).anchors.length).toBeGreaterThan(0);
    expect(await storedOf(typing.id)).toEqual([]);
  } finally {
    for (const page of held) page?.take();
  }
});

it("keeps no list across a restart, where other answers are", async () => {
  await migrator.query("delete from kept_answer");
  undo.push(() => migrator.query("delete from kept_answer"));
  // Answers are kept for the run in force.
  const served = await serveFlaggedRun(migrator);
  undo.push(() => served.drop());
  const kept = keptAnswerStore({
    pool,
    compiler: () => Promise.resolve("anfra test; week 1"),
    maskingKey: maskingKey("0f".repeat(32)),
    logger: createLogger("error"),
  });
  const rows = async () =>
    (
      await migrator.query<{ key: string }>(
        "select key from kept_answer order by key",
      )
    ).rows;
  const { find, queries } = application(
    [product()],
    undefined,
    undefined,
    kept,
  );
  expect(ids(await find(caller(["viewer"]), mine.name))).toContain(
    `entity:products/${mine.key}`,
  );
  await kept.flush();
  expect(await rows()).toEqual([]);
  // The store is on: a query's own answer is kept.
  await queries.queryDataset(caller(["viewer"]), {
    dataset: SALES,
    aql: `explore { dimensions { brand: ${PRODUCTS}.brand } }`,
    limit: 100,
  });
  await kept.flush();
  expect((await rows()).length).toBeGreaterThan(0);
});

it("refuses the search where a list's own audit row cannot be written", async () => {
  // The search's own row still can: `find` writes that through the fixture's
  // log. A read's rows go alone or together, so both ways fail.
  const lost = vi.fn(() =>
    Promise.reject(new AuditUnavailable({ cause: new Error("down") })),
  );
  const { find } = application([product()], () => [], {
    ...fixture.audit,
    record: lost,
    recordAll: lost,
  });
  await expect(find(caller(["viewer"]), mine.name)).rejects.toMatchObject({
    status: 503,
  });
  expect(lost).toHaveBeenCalled();
});

/** As many lists as one search reads, each of its own field. */
const mostLists = () => {
  const orders = "fct_orders_base__orders";
  return [
    product(),
    ...[
      `${PRODUCTS}.product_title`,
      `${PRODUCTS}.product_category`,
      `${PRODUCTS}.brand`,
      "dim_orders_base__shipping_cities.shipping_city",
      `${orders}.order_id`,
      `${orders}.customer_id`,
      `${orders}.sales_channel`,
      `${orders}.customer_type`,
      `${orders}.delivery_status`,
    ].map((dimension, place) =>
      product({
        path: `list-${String(place)}/[entity]`,
        parameter: "entity",
        dimension,
        entity_label: { dimension, dataset: SALES, datasets: [SALES] },
      }),
    ),
  ];
};
/** The public demo's own limits, open. */
async function demo() {
  const limits = createAnonymousLimits(ANONYMOUS_LIMITS, () =>
    Promise.resolve({ bavail: 900, blocks: 1000 }),
  );
  undo.push(() => {
    limits.close();
    return Promise.resolve();
  });
  // The disk sample starts closed and opens on its first reading.
  await new Promise((resolve) => setTimeout(resolve, 10));
  return limits;
}

it("searches the most lists there are for a visitor of a public demo, inside its limits", async () => {
  const { find, runs } = application(mostLists());
  const visitor = caller(["viewer"], {}, "anonymous");
  const limits = await demo();
  const found = await limits.run(
    "192.0.2.1",
    false,
    new AbortController().signal,
    () => find(visitor, "a"),
  );
  expect(found.unsearched).toBeUndefined();
  expect(runs()).toBe(LISTS_MAX);
});

it("gives a visitor's slot back when they leave, and asks no more lists", async () => {
  const { find, runs } = application(mostLists());
  const visitor = caller(["viewer"], {}, "anonymous");
  const limits = await demo();
  const gone = new AbortController();
  const searching = limits.run("192.0.2.2", false, gone.signal, () =>
    find(visitor, "a", gone.signal),
  );
  await vi.waitFor(
    () => {
      expect(runs()).toBe(2);
    },
    { timeout: 10_000, interval: 1 },
  );
  gone.abort();
  // Nobody reads the answer, and no error stands in the api's log for it.
  expect((await searching).unsearched?.length).toBeGreaterThanOrEqual(
    LISTS_MAX - 2,
  );
  expect(runs()).toBe(2);
  const slots = Array.from({ length: ANONYMOUS_LIMITS.slotsPerAddress }, () =>
    limits.tryHold("192.0.2.2"),
  );
  expect(slots.every((free) => free !== undefined)).toBe(true);
});
