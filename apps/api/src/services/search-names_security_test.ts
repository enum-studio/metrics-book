import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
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
import { seedTemplateGraph } from "../../test/template-catalog.js";
import { loadDatasetCatalog } from "../access/catalog.js";
import type { CatalogPage } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { SemanticEngine } from "../semantic/engine.js";
import { maskingKey } from "./masking.js";
import { createQueryResultStore } from "./query-results-store.js";
import { createQueryService } from "./query.js";
import { createRateLimiter } from "./rate-limit.js";
import type { RowRule } from "./row-scope.js";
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
  const queries = createQueryService({
    ui: DEFAULT_UI,
    pool,
    results: createQueryResultStore(pool),
    catalog,
    authorizer,
    audit: fixture.audit,
    engine: eachRun(engine, (run, ...asked) => {
      runs += 1;
      return run(...asked);
    }),
    limiter,
    publicBaseUrl: new URL(BASE),
    maskingKey: maskingKey("0f".repeat(32)),
  });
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
    runs: () => runs,
    find: (principal: Principal, query: string) =>
      service.search(principal, { query, kinds: ["entity"] }),
  };
}

let callers = 0;
const caller = (
  roles: string[],
  attributes: Principal["attributes"] = {},
): Principal => ({
  kind: "person",
  id: `names-${String(process.pid)}-${String(++callers)}`,
  client_id: null,
  via: "api",
  roles,
  attributes,
});
const ids = (answer: { anchors: { id: string }[] }) =>
  answer.anchors.map(({ id }) => id);
const queriesOf = async (principal: Principal) =>
  (
    await migrator.query<{ resource_id: string; decision: string }>(
      "select resource_id, decision from audit_event where principal_id = $1 and resource_kind = 'dataset' and action = 'query' order by id",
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
        aggregates: "allow",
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
  expect(await queriesOf(one)).toHaveLength(1);
  expect(await queriesOf(two)).toEqual(
    Array(3).fill({ resource_id: SALES, decision: "allow" }),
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
  ["name", "product_title", "redact"],
  ["name", "product_title", "deny"],
  ["key", "product", "sha256"],
])(
  "never finds by name where the %s carries a policy tag (%s, %s), whoever asks",
  async (_, field, mask) => {
    await tag(`${PRODUCTS}.${field}`, mask);
    const { find, queries } = application();
    // The tag's own reader sees the value in a query, and still finds nobody.
    const cleared = caller(["viewer", "pii_reader"]);
    const { result } = await queries.queryDataset(cleared, {
      dataset: SALES,
      aql: `explore { dimensions { it: ${PRODUCTS}.${field} } }`,
      limit: 1000,
    });
    expect(result.records.flat()).toContain(
      field === "product" ? mine.key : mine.name,
    );
    for (const principal of [cleared, caller(["viewer"])])
      for (const text of [mine.name, mine.key])
        expect(await find(principal, text)).toEqual(
          await find(principal, "zzqx nobody"),
        );
  },
);
