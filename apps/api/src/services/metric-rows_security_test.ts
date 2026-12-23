import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { alertFixture } from "../../test/alerts-fixture.js";
import {
  type AnfraFixture,
  fixtureSemanticDigest,
  startAnfraFixtureWithSemantics,
  warmAnfraFixture,
} from "../../test/anfra-fixture.js";
import { eachRun } from "../../test/engine-runs.js";
import { authorizer, migrator, pool } from "../../test/service-account.js";
import { BASE } from "../../test/service-account.js";
import { writeProjectCatalog } from "../../test/project-catalog.js";
import { seedTemplateGraph } from "../../test/template-catalog.js";
import { loadDatasetCatalog } from "../access/catalog.js";
import type { Principal } from "../access/principal.js";
import { type AuditLog, AuditUnavailable } from "../audit/audit-log.js";
import type { SemanticEngine } from "../semantic/engine.js";
import { createCatalogService } from "./catalog.js";
import { maskingKey } from "./masking.js";
import type { PageCatalog } from "../access/page-catalog.js";
import { createMetricRows } from "./metric-rows.js";
import { createRowsChoice } from "./metric-rows-choice.js";
import { rowsInput } from "./metric-rows-shapes.js";
import { createQueryResultStore } from "./query-results-store.js";
import { createQueryService, openPrepaidRead } from "./query.js";
import { createRateLimiter } from "./rate-limit.js";
import type { RowRule } from "./row-scope.js";
import { ServiceError } from "./service-error.js";
import { DEFAULT_UI } from "./ui.js";

// Rows behind a number, R2 and R5, on real Postgres, Cerbos and anfra: a list
// is the reader's own query, it adds up to the number, and it tells nobody
// what a masked value is.
const dataset = "ecommerce_sales";
const ORDERS = "fct_orders_base__orders";
const LINES = "fct_orders_base__order_lines";
const PRODUCTS = "dim_products_base__products";
const DAY = "dim_ecommerce_high_level__dates.calendar_date";
const NET_SALES = `${dataset}.total_net_sales_excl_vat`;
const REFUNDS = `${dataset}.total_refunds_excl_vat`;
const ORDER_COUNT = `${dataset}.number_of_orders`;
const CUSTOMER_COUNT = "ecommerce_customers.number_of_ordering_customers";
const CITY = "dim_orders_base__shipping_cities.shipping_city";
const COHORTS = "fct_ecommerce_high_level__cohort_months";
/** A dataset dimension written as a measure | dimensionalize(the cohort). */
const COHORT_TOTAL = "cohort_net_sales_in_month_zero_excl_vat_eur";
const AUGUST = { from: "2026-08-01", to: "2026-08-31" };

let fixture: Awaited<ReturnType<typeof alertFixture>>;
let datasets: ReturnType<typeof loadDatasetCatalog>;
let engine: SemanticEngine;
let seeded: string[] = [];
beforeAll(async () => {
  fixture = await alertFixture();
  const root = mkdtempSync(
    join(resolve("../../.metrics_book/state"), "metric-rows-"),
  );
  writeProjectCatalog(
    root,
    {
      datasets: [
        [dataset, "sales"],
        ["ecommerce_profit", "finance"],
        ["ecommerce_customers", "customers"],
        ["ecommerce_inventory", "inventory"],
        ["ecommerce_operations", "operations"],
      ].map(([name = "", domain = ""]) => ({
        name,
        tags: [`domain:${domain}`],
        template: null,
      })),
    },
    ["finance"],
  );
  datasets = loadDatasetCatalog(root);
  rmSync(root, { recursive: true });
  engine = (await warmAnfraFixture()).engine;
  seeded = await seedTemplateGraph(migrator, fixtureSemanticDigest());
}, 180_000);
afterAll(async () => {
  await migrator.query("delete from catalog_node where id = any($1::text[])", [
    seeded,
  ]);
  await fixture.close();
});

// Each case tags what it is about and leaves the catalog as it found it.
const undo: (() => Promise<unknown>)[] = [];
beforeEach(() => {
  undo.length = 0;
});
afterEach(async () => {
  for (const back of undo.reverse()) await back();
});
async function patch(id: string, attrs: object) {
  const { rows } = await migrator.query<{ attrs: object }>(
    "select attrs from catalog_node where id = $1",
    [id],
  );
  const [before] = rows;
  if (before === undefined) throw new Error(`No catalog node ${id}`);
  await migrator.query(
    "update catalog_node set attrs = attrs || $2::jsonb where id = $1",
    [id, JSON.stringify(attrs)],
  );
  undo.push(() =>
    migrator.query("update catalog_node set attrs = $2::jsonb where id = $1", [
      id,
      JSON.stringify(before.attrs),
    ]),
  );
}
/** A tag as the catalog sync writes it: declared, on the column, on its field. */
async function tag(
  field: string,
  policy: { mask: string; aggregates: string },
  name = "pii",
) {
  const column = `dbt_column:${field}`;
  const [, short = ""] = field.split(".");
  for (const [id, kind, named, attrs] of [
    [
      `policy_tag:${name}`,
      "policy_tag",
      name,
      {
        name,
        description: "A fixture tag.",
        applies_when: "",
        examples: [],
        ...policy,
      },
    ],
    [column, "dbt_column", short, { policy_tags: [name] }],
  ] as const) {
    const { rows } = await migrator.query(
      `insert into catalog_node (id, kind, layer, name, description, attrs, datasets)
       values ($1, $2, $3, $4, 'A fixture tag.', $5::jsonb, $6::text[])
       on conflict (id) do nothing returning id`,
      [
        id,
        kind,
        kind === "policy_tag" ? "semantic" : "mart",
        named,
        JSON.stringify(attrs),
        // A tag is the project's, of no dataset.
        kind === "policy_tag" ? [] : [dataset],
      ],
    );
    if (rows.length === 0) await patch(id, attrs);
    else
      undo.push(() =>
        migrator.query("delete from catalog_node where id = $1", [id]),
      );
  }
  await patch(`dimension:${field}`, { policy_tags: [name] });
  // The edge says the dimension's tag sits on that column.
  await migrator.query(
    "insert into catalog_edge (child_id, parent_id, level, edge_type) values ($1, $2, 'column', 'reads') on conflict do nothing",
    [`dimension:${field}`, column],
  );
  undo.push(() =>
    migrator.query(
      "delete from catalog_edge where child_id = $1 and parent_id = $2",
      [`dimension:${field}`, column],
    ),
  );
}

function service(
  rowRules: (name: string) => readonly RowRule[] = () => [],
  audit: AuditLog = fixture.audit,
  /** A hidden dimension this project shows, which anfra's answer then lists. */
  shown?: { model: string; name: string },
  {
    chosen,
    chosenFor,
    pages = [],
    joined = (rows) => rows,
  }: {
    /** The columns metric_values.yml names for a model's rows. */
    chosen?: Record<string, string[]>;
    /** Those it names for one metric's own lists. */
    chosenFor?: Record<string, Record<string, string[]>>;
    /** The project's entity pages. */
    pages?: { path: string; key: string; label: string; audience: unknown }[];
    /**
     * What the warehouse answers a list that takes an order's own column. The
     * sample data has no row whose id finds nothing, nor one that finds two.
     */
    joined?: <T>(rows: T[]) => T[];
  } = {},
) {
  const asked: string[] = [];
  const counted = eachRun(engine, (run, principal, input, onBatch) => {
    asked.push(input.aql);
    const changed = input.aql.includes(`: ${ORDERS}.order_number`);
    return run(principal, input, (rows, ...rest) =>
      onBatch(changed ? joined(rows) : rows, ...rest),
    );
  });
  const serving = {
    ...datasets,
    semanticSourceDigest: fixtureSemanticDigest(),
    fixedCalendarSource: false,
    rowRules,
    // As the build writes them from the dataset's relationships.
    rowJoins: () =>
      [
        [
          ORDERS,
          "order_created_date",
          "dim_ecommerce_high_level__dates",
          "calendar_date",
        ],
        [LINES, "order_id", ORDERS, "order_id"],
        [LINES, "product_id", PRODUCTS, "product_id"],
      ].map(([from = "", from_column = "", to = "", to_column = ""]) => ({
        from_table: `marts.${from}`,
        from_column,
        to_table: `marts.${to}`,
        to_column,
      })),
  };
  const limiter = createRateLimiter(pool, {
    limit: 1000,
    windowSeconds: 86400,
  });
  const queries = createQueryService({
    ui: DEFAULT_UI,
    pool,
    results: createQueryResultStore(pool),
    catalog: serving,
    authorizer,
    audit,
    engine: counted,
    limiter,
    publicBaseUrl: new URL(BASE),
    maskingKey: maskingKey("0f".repeat(32)),
  });
  const rows = createMetricRows({
    catalog: createCatalogService({
      commit: "0000000000000000000000000000000000000000",
      pool,
      authorizer,
      audit: fixture.audit,
      catalog: serving,
      reports: { visibleReportIds: () => Promise.resolve([]) },
    }),
    queries: {
      queryDataset: (...sent) => queries.queryDataset(...sent),
      definitionOf: async (name, signal) => {
        const definition = await queries.definitionOf?.(name, signal);
        return (
          definition && {
            ...definition,
            models: definition.models?.map((model) =>
              model.name === shown?.model
                ? {
                    ...model,
                    fields: [
                      ...model.fields.filter(({ name }) => name !== shown.name),
                      {
                        fqn: `${model.fqn}.${shown.name}`,
                        name: shown.name,
                        role: "dimension" as const,
                        type: "number",
                        hidden: false,
                      },
                    ],
                  }
                : model,
            ),
          }
        );
      },
    },
    links: {
      mint: () => Promise.resolve({ url: "/csv", expiresAt: "2026-12-17" }),
    },
    choice: createRowsChoice({
      pages: {
        ...(chosen && { rows: chosen }),
        ...(chosenFor && { metric_rows: chosenFor }),
        pages: pages.map(({ path, key, label, audience }) => ({
          path,
          parent: null,
          audience,
          dimension: key,
          entity_label: { dimension: label, dataset: null, datasets: [] },
        })),
        shell: { groups: [] },
      } as unknown as PageCatalog,
      authorizer,
      datasets: serving,
    }),
    openRead: (principal) => openPrepaidRead(limiter, principal, true),
  });
  return {
    asked,
    queries,
    read: (principal: Principal, name: string, input: object = AUGUST) =>
      rows.read(principal, name, rowsInput.parse(input)),
  };
}

let callers = 0;
const caller = (
  roles: string[],
  kind: Principal["kind"] = "person",
  attributes: Principal["attributes"] = {},
): Principal => ({
  kind,
  id: kind === "anonymous" ? kind : `rows-${kind}-${String(++callers)}`,
  client_id: null,
  via: "api",
  roles,
  attributes,
});
const viewer = () => caller(["viewer"]);
const reader = () => caller(["viewer", "pii_reader"]);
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
const auditOf = async (principal: Principal) =>
  (
    await migrator.query<{
      metrics: string[] | null;
      after: { rows_behind?: Record<string, unknown> } | null;
    }>(
      "select metrics, after from audit_event where principal_id = $1 and action = 'query' order by id",
      [principal.id],
    )
  ).rows;

describe("a list adds up to its number, or says it does not", () => {
  it.each([
    [NET_SALES, "sum"],
    [ORDER_COUNT, "count"],
    [CUSTOMER_COUNT, "distinct"],
  ])("lists %s as a checked %s", async (metric, how) => {
    const answer = await service().read(viewer(), metric);
    expect(answer).toMatchObject({
      status: "adds_up",
      reason: null,
      part: { how },
    });
    expect(answer.rows?.listed).toBeGreaterThan(10);
    expect(Number(answer.rows?.sum)).toBeCloseTo(Number(answer.value), 4);
  });

  it("lists a ratio by one of its parts, each against its own value", async () => {
    const name = `${dataset}.average_order_value_excl_vat`;
    const { read } = service();
    const first = await read(viewer(), name);
    expect(first.parts.map(({ listed }) => listed)).toEqual([true, true]);
    expect(first).toMatchObject({ status: "adds_up", part: { how: "sum" } });
    const orders = await read(viewer(), name, {
      ...AUGUST,
      part: "number_of_orders",
    });
    expect(orders).toMatchObject({ status: "adds_up", part: { how: "count" } });
    expect(orders.value).toBe(first.value);
    expect(Number(first.part.value) / Number(orders.part.value)).toBeCloseTo(
      Number(first.value),
      4,
    );
  });

  it("calls the rows of a median what they are, and adds nothing up", async () => {
    expect(
      await service().read(
        viewer(),
        "ecommerce_operations.median_time_to_ship_in_hours",
      ),
    ).toMatchObject({
      status: "summary",
      reason: null,
      part: { how: "median" },
      rows: { sum: null, share: null },
    });
  });

  it("holds a latest number to its day", async () => {
    const answer = await service().read(
      viewer(),
      "ecommerce_inventory.latest_number_of_units_on_hand",
    );
    expect(answer).toMatchObject({
      status: "adds_up",
      held_to: {
        field: "fct_ecommerce_high_level__variant_days.calendar_date",
      },
    });
    expect(answer.held_to?.value).toContain(AUGUST.to);
  });

  it("gives the same rows as the reader's own query of them", async () => {
    const { read, queries } = service();
    const principal = viewer();
    const answer = await read(principal, NET_SALES);
    const own = await queries.queryDataset(principal, {
      dataset,
      aql: answer.rows?.aql ?? "",
      limit: 50_000,
      page_size: 100,
    });
    // Their query returns every row, and the answer accounts for each of them.
    expect(own.total_rows).toBe(answer.rows?.total);
    expect(own.total_rows).toBe(
      (answer.rows?.listed ?? 0) + (answer.rows?.left_out ?? 0),
    );
  });

  it("leaves out the rows that add nothing to a sum, and says how many", async () => {
    const { read, queries } = service();
    const principal = viewer();
    const days = { from: "2026-08-01", to: "2026-08-03", page_size: 1000 };
    const { rows, ...answer } = await read(principal, REFUNDS, days);
    expect(answer).toMatchObject({ status: "adds_up", reason: null });
    const own = await queries.queryDataset(principal, {
      dataset,
      aql: rows?.aql ?? "",
      limit: 50_000,
      page_size: 1000,
    });
    expect([own.next_cursor, rows?.next_cursor]).toEqual([null, null]);
    const at = own.result.fields.indexOf(
      rows?.columns.find(({ role }) => role === "value")?.name ?? "",
    );
    const all = own.result.records.length;
    const adding = own.result.records.filter(
      (record) => Number(record[at] ?? 0) !== 0,
    ).length;
    expect(adding).toBeGreaterThan(0);
    expect(adding).toBeLessThan(all);
    expect(rows).toMatchObject({
      total: all,
      listed: adding,
      left_out: all - adding,
    });
    expect(rows?.records).toHaveLength(adding);
    // The CSV and every page are read from what is stored.
    const { rows: stored } = await migrator.query(
      "select total_rows from query_result where id = $1",
      [rows?.result_id],
    );
    expect(stored).toEqual([{ total_rows: adding }]);
  });

  it("keeps rows that cancel out, since neither is 0 itself", async () => {
    const chosen = { [LINES]: [`${ORDERS}.order_number`] };
    const plain = await service(undefined, undefined, undefined, {
      chosen,
    }).read(viewer(), REFUNDS);
    const { read } = service(undefined, undefined, undefined, {
      chosen,
      // Two rows of 0 come as 5 and -5, whose sum is the same.
      joined: (rows) => {
        let turned = 0;
        return rows.map((row) => {
          const cells = [...(row as unknown as (string | null)[])];
          if (turned === 2 || Number(cells.at(-1) ?? 1) !== 0) return row;
          cells[cells.length - 1] = ["5", "-5"][turned++] ?? null;
          return cells as unknown as typeof row;
        });
      },
    });
    const answer = await read(viewer(), REFUNDS);
    expect(answer).toMatchObject({
      status: "adds_up",
      value: plain.value,
      rows: {
        total: plain.rows?.total,
        listed: (plain.rows?.listed ?? 0) + 2,
        left_out: (plain.rows?.left_out ?? 0) - 2,
      },
    });
  });

  it("never says rows add up when a join repeats them", async () => {
    // The order lines' key, declared in the catalog as the field that says
    // which order a line is on: many lines share one, as a repeating join's.
    await patch(`dimension:${LINES}.order_line_id`, { primary_key: false });
    await patch(`dimension:${LINES}.sales_channel`, { primary_key: true });
    const answer = await service().read(viewer(), NET_SALES);
    expect(answer).toMatchObject({
      status: "differs",
      reason: { code: "rows_repeat" },
    });
  });
});

describe("a list is the reader's own query", () => {
  it("answers a metric they may not read as one that does not exist", async () => {
    const { read, asked } = service();
    const restricted = await refusal(
      read(
        viewer(),
        "ecommerce_profit.total_cost_of_goods_sold_excl_vat",
        AUGUST,
      ),
    );
    const missing = await refusal(read(viewer(), "ecommerce_profit.missing"));
    expect([restricted.status, restricted.code]).toEqual([
      missing.status,
      missing.code,
    ]);
    expect(restricted.status).toBe(404);
    expect(asked).toEqual([]);
  });

  it("covers the demo's visitor and a service account in the same way", async () => {
    for (const kind of ["anonymous", "service_account"] as const) {
      const allowed = service();
      expect(
        await allowed.read(caller(["viewer"], kind), ORDER_COUNT),
      ).toMatchObject({ status: "adds_up" });
      const refused = service();
      for (const [roles, metric] of [
        [[], ORDER_COUNT],
        [["viewer"], "ecommerce_profit.total_cost_of_goods_sold_excl_vat"],
      ] as const)
        expect(
          (await refusal(refused.read(caller([...roles], kind), metric)))
            .status,
        ).toBe(404);
      expect(refused.asked).toEqual([]);
    }
  });

  it("gives no list where the definition is withheld", async () => {
    // A metric of sales built on a model only finance sees.
    await migrator.query(
      "update catalog_node set datasets = '{ecommerce_profit}' where id = $1",
      [`model:${LINES}`],
    );
    undo.push(() =>
      migrator.query("update catalog_node set datasets = $2 where id = $1", [
        `model:${LINES}`,
        ["ecommerce_profit", dataset],
      ]),
    );
    const { read, asked } = service();
    // The second names two metrics they may see, one of them built on it.
    for (const name of [
      "total_net_sales_excl_vat",
      "average_order_value_excl_vat",
    ])
      expect(await read(viewer(), `${dataset}.${name}`)).toMatchObject({
        status: "none",
        value: null,
        rows: null,
        parts: [{ name, listed: false }],
        reason: { code: "definition_hidden" },
      });
    expect(asked).toEqual([]);
  });

  it("answers nothing where its audit row cannot be written", async () => {
    const { read, asked } = service(() => [], {
      record: () =>
        Promise.reject(new AuditUnavailable({ cause: new Error("down") })),
    });
    expect((await refusal(read(viewer(), NET_SALES))).status).toBe(503);
    expect(asked).toEqual([]);
  });

  it("lists a hidden measure's rows only as the reader can query them", async () => {
    // `hidden` is a display flag (docs/decisions/semantic.md): the value per
    // row is one the reader can ask for by name.
    const { read, queries } = service();
    const principal = viewer();
    const answer = await read(principal, NET_SALES);
    expect(answer.status).toBe("adds_up");
    const key = answer.rows?.columns.find(({ role }) => role === "key");
    const own = await queries.queryDataset(principal, {
      dataset,
      aql: `explore { dimensions { k: ${key?.field ?? ""} } measures { v: total_net_sales_excl_vat } filters { ${DAY} >= @2026-08-01, ${DAY} <= @2026-08-31 } }`,
      limit: 50_000,
      page_size: 1,
    });
    expect(own.total_rows).toBeGreaterThanOrEqual(answer.rows?.listed ?? 1e9);
    // A tag is what closes it, on a hidden field too: the same question, and
    // neither the query nor the list gives the value.
    const field = `${LINES}.net_sales_excl_vat_eur`;
    await tag(field, { mask: "null", aggregates: "count_only" });
    const closed = service();
    expect(
      (
        await refusal(
          closed.queries.queryDataset(principal, {
            dataset,
            aql: "explore { measures { v: total_net_sales_excl_vat } }",
          }),
        )
      ).status,
    ).toBe(403);
    expect(await closed.read(principal, NET_SALES)).toMatchObject({
      status: "none",
      rows: null,
      reason: { code: "masked_value", tag: { name: "pii" } },
    });
  });

  it("lists only the rows a row rule leaves, and their number", async () => {
    await patch(`dataset:${dataset}`, {
      row_scoped: true,
      semantic_source_digest: fixtureSemanticDigest(),
    });
    const rule: RowRule = {
      field: `${ORDERS}.shipping_country_code`,
      attribute: "countries",
      table: `marts.${ORDERS}`,
      column: "shipping_country_code",
    };
    const { read } = service((name) => (name === dataset ? [rule] : []));
    const limited = (countries: string[]) =>
      caller(["viewer"], "person", { countries });
    // No calendar row can be tied to the rule, so no query under one joins it.
    expect(await read(limited(["DK"]), ORDER_COUNT)).toMatchObject({
      status: "none",
      rows: null,
      reason: { code: "row_rules" },
    });
    // A project with row rules dates its metrics by the row's own date.
    const { rows: nodes } = await migrator.query<{ values: object | null }>(
      "select attrs->'values' as values from catalog_node where id = $1",
      [`metric:${ORDER_COUNT}`],
    );
    await patch(`metric:${ORDER_COUNT}`, {
      values: { ...nodes[0]?.values, date: `${ORDERS}.order_created_date` },
    });
    const danish = await read(limited(["DK"]), ORDER_COUNT, {
      ...AUGUST,
      page_size: 1000,
    });
    const at = danish.rows?.columns.findIndex(
      ({ field }) => field === rule.field,
    );
    expect(danish).toMatchObject({ status: "adds_up", reason: null });
    expect(
      new Set(danish.rows?.records.map((record) => record[at ?? -1])),
    ).toEqual(new Set(["DK"]));
    expect(Number(danish.value)).toBeGreaterThan(0);
    expect(danish.rows?.hidden_columns).toContain("Order created timestamp");
    // Who may see no country gets no answer at all, as from any query.
    expect(await refusal(read(limited([]), ORDER_COUNT))).toMatchObject({
      status: 404,
      code: "not_found",
    });
  });
});

describe("a masked value is never told", () => {
  const CUSTOMER = `${ORDERS}.customer_id`;
  const COUNTRY = `${ORDERS}.shipping_country_code`;

  it("shows a hash for a masked column, and the value to who may see it", async () => {
    await tag(CUSTOMER, { mask: "sha256", aggregates: "count_only" });
    const { read } = service();
    const column = (answer: Awaited<ReturnType<typeof read>>) => {
      const at =
        answer.rows?.columns.findIndex(({ field }) => field === CUSTOMER) ?? -1;
      return {
        mask: answer.rows?.columns[at]?.mask,
        values: (answer.rows?.records ?? []).flatMap((record) =>
          typeof record[at] === "string" ? [record[at]] : [],
        ),
      };
    };
    const masked = column(await read(viewer(), ORDER_COUNT));
    const real = column(await read(reader(), ORDER_COUNT));
    expect(real.mask).toBeNull();
    expect(real.values[0]).toMatch(/^cus_/u);
    expect(masked.mask).toBe("sha256");
    expect(masked.values.length).toBeGreaterThan(0);
    expect(masked.values.filter((each) => each.startsWith("cus_"))).toEqual([]);
  });

  it.each(["null", "constant", "deny"])(
    "leaves a column out where its mask, %s, names nothing",
    async (mask) => {
      await tag(COUNTRY, {
        mask,
        // A tag that denies its column denies its totals too.
        aggregates: mask === "deny" ? "deny" : "count_only",
      });
      const { rows } = await service().read(viewer(), ORDER_COUNT);
      expect(rows?.columns.map(({ field }) => field)).not.toContain(COUNTRY);
      expect(rows?.hidden_columns).toHaveLength(1);
    },
  );

  it("lists a plain sum beside a column that is hashed or left out", async () => {
    // Neither is behind the sum, which is refused only for what it reads.
    const channel = `${LINES}.sales_channel`;
    await tag(channel, { mask: "sha256", aggregates: "count_only" });
    await tag(
      `${LINES}.shipping_country_code`,
      { mask: "null", aggregates: "deny" },
      "place",
    );
    const answer = await service().read(viewer(), NET_SALES);
    expect(answer).toMatchObject({ status: "adds_up", reason: null });
    const columns = answer.rows?.columns ?? [];
    expect(columns.find(({ field }) => field === channel)?.mask).toBe("sha256");
    expect(columns.map(({ field }) => field)).not.toContain(
      `${LINES}.shipping_country_code`,
    );
    expect(answer.rows?.hidden_columns).toHaveLength(1);
  });

  it("lists a distinct count of a hashed column by its hashes", async () => {
    await tag(CUSTOMER, { mask: "sha256", aggregates: "count_only" });
    const answer = await service().read(viewer(), CUSTOMER_COUNT);
    expect(answer).toMatchObject({ status: "adds_up", reason: null });
    expect(answer.rows?.columns[0]).toMatchObject({
      field: CUSTOMER,
      role: "key",
      mask: "sha256",
    });
    expect(JSON.stringify(answer.rows?.records)).not.toContain("cus_");
    // The customer's own columns would be joined on the hidden value.
    expect(answer.rows?.columns).toHaveLength(2);
    expect(answer.rows?.hidden_columns.length).toBeGreaterThan(0);
  });

  it("gives no list of a value whose total is open, since a row is one value", async () => {
    await tag(`${LINES}.net_sales_excl_vat_eur`, {
      mask: "null",
      aggregates: "allowed",
    });
    const { read, asked } = service();
    const principal = viewer();
    const answer = await read(principal, NET_SALES);
    expect(answer.value).not.toBeNull();
    expect(answer).toMatchObject({
      status: "none",
      rows: null,
      reason: { code: "masked_value", tag: { name: "pii" } },
    });
    // Only the number was asked for.
    expect(asked).toHaveLength(1);
    expect(await read(reader(), NET_SALES)).toMatchObject({
      status: "adds_up",
    });
  });

  it("gives no list picked by a total over a masked column, which a query may be", async () => {
    // `aggregates: allowed` opens the total, and the proof lets a filter on it
    // pass. One order's total of one line is that line's value.
    await tag(`${LINES}.net_sales_excl_vat_eur`, {
      mask: "null",
      aggregates: "allowed",
    });
    const total = `${LINES}.total_net_sales_before_refunds_excl_vat`;
    for (const filter of [
      { field: total, operator: "is", values: [100] },
      { field: total, operator: "is_not_null" },
    ]) {
      const { read, asked } = service();
      const answer = await read(viewer(), ORDER_COUNT, {
        ...AUGUST,
        filters: [filter],
      });
      expect(answer).toMatchObject({
        status: "none",
        rows: null,
        reason: { code: "conditional" },
      });
      // Only the number was asked for.
      expect(asked).toHaveLength(1);
    }
    // On the column itself the filter is refused as a masked one.
    expect(
      await service().read(viewer(), ORDER_COUNT, {
        ...AUGUST,
        filters: [
          {
            field: `${LINES}.net_sales_excl_vat_eur`,
            operator: "is",
            values: [100],
          },
        ],
      }),
    ).toMatchObject({
      status: "none",
      value: null,
      rows: null,
      reason: { code: "masked_filter", tag: { name: "pii" } },
    });
  });

  describe("a dimension that holds a total over a masked column", () => {
    const METRIC = "ecommerce_customers.cohort_retention_rate";
    const field = `${COHORTS}.${COHORT_TOTAL}`;
    const shown = { model: COHORTS, name: COHORT_TOTAL };
    const open = () => service(undefined, undefined, shown);
    beforeEach(async () => {
      await tag(`${COHORTS}.net_sales_excl_vat_eur`, {
        mask: "sha256_number",
        aggregates: "allowed",
      });
      // The catalog sync gives it the tag of what its measure reads.
      await patch(`dimension:${field}`, { policy_tags: ["pii"] });
    });

    it("is left out of the columns, and shown to who may see it", async () => {
      const fieldsOf = async (who: Principal) =>
        (await open().read(who, METRIC, {})).rows?.columns.map(
          ({ field }) => field,
        );
      expect(await fieldsOf(reader())).toContain(field);
      const columns = await fieldsOf(viewer());
      expect(columns?.length).toBeGreaterThan(0);
      expect(columns).not.toContain(field);
    });

    it("gives no list where its definition does not say it is worked out", async () => {
      await patch(`dimension:${field}`, {
        aql: `{{ #SOURCE.${COHORT_TOTAL} }}`,
        reads: [],
      });
      expect(await open().read(viewer(), METRIC, {})).toMatchObject({
        status: "none",
        rows: null,
        reason: { code: "masked_value", tag: { name: "pii" } },
      });
    });

    it("picks no rows as a filter", async () => {
      const filters = [{ field, operator: "is_not_null" }];
      expect(await open().read(viewer(), METRIC, { filters })).toMatchObject({
        status: "none",
        value: null,
        rows: null,
        reason: { code: "masked_filter", tag: { name: "pii" } },
      });
    });
  });

  it.each([
    [ORDER_COUNT, "a count"],
    ["ecommerce_sales.total_order_value_incl_vat", "a sum"],
  ])("lists %s, %s, by the hash of each row's own key", async (metric) => {
    const KEY = `${ORDERS}.order_id`;
    const real = await service().read(reader(), metric);
    const at = (answer: typeof real) =>
      answer.rows?.columns.findIndex(({ field }) => field === KEY) ?? -1;
    const ids = (real.rows?.records ?? []).map((row) => String(row[at(real)]));
    expect(ids.length).toBeGreaterThan(10);
    await tag(KEY, { mask: "sha256", aggregates: "count_only" });
    const { read, queries } = service();
    const plain = viewer();
    const answer = await read(plain, metric);
    expect(answer).toMatchObject({ status: "adds_up", reason: null });
    expect(answer.value).toBe(real.value);
    expect(answer.rows?.listed).toBe(real.rows?.listed);
    expect(answer.rows?.columns[at(answer)]).toMatchObject({
      role: "key",
      mask: "sha256",
    });
    const hashes = (answer.rows?.records ?? []).map((row) => row[at(answer)]);
    expect(hashes.length).toBe(ids.length);
    expect(new Set(hashes).size).toBe(hashes.length);
    for (const hash of hashes) expect(hash).toMatch(/^h_[0-9a-f]{16}$/u);
    // The CSV is the stored list, so it holds the same hashes and no id.
    const chunks: Uint8Array[] = [];
    for await (const chunk of await queries.downloadQueryResult(
      plain,
      answer.rows?.result_id ?? "",
    ))
      chunks.push(chunk);
    const csv = Buffer.concat(chunks).toString();
    expect(csv).toContain(String(hashes[0]));
    for (const id of ids) expect(csv).not.toContain(id);
  });

  it("gives no list whose rows are named by a key that is masked away", async () => {
    await tag(`${ORDERS}.order_id`, {
      mask: "null",
      aggregates: "count_only",
    });
    expect(await service().read(viewer(), ORDER_COUNT)).toMatchObject({
      status: "none",
      rows: null,
      reason: { tag: { name: "pii" } },
    });
  });

  it("gives no list picked by a field of another model or dataset, whoever names it", async () => {
    // A drawing's number opens these rows with the groups its script names
    // (mb.rows): the one service decides them as it decides a table's click,
    // so a field the dataset does not show the reader picks nothing.
    for (const field of [
      "not_this_dataset.country",
      `${LINES}.no_such_field`,
    ]) {
      const { read } = service();
      // Refused as a query that is no query: one outcome, so a change that
      // answers something else fails here.
      const outcome: unknown = await read(viewer(), ORDER_COUNT, {
        ...AUGUST,
        filters: [{ field, operator: "is", values: ["DK"] }],
      }).catch((error: unknown) => ({ refused: error }));
      expect(outcome, field).toMatchObject({
        refused: { code: "invalid_query" },
      });
      expect(JSON.stringify(outcome), field).not.toContain('"records":[');
    }
  });
  it("gives no list picked by a masked value, and keeps that value out of the audit", async () => {
    const filters = [{ field: COUNTRY, operator: "is", values: ["DK"] }];
    const open = reader();
    await service().read(open, ORDER_COUNT, { ...AUGUST, filters });
    await tag(COUNTRY, { mask: "sha256", aggregates: "count_only" });
    const { read } = service();
    expect(
      await read(viewer(), ORDER_COUNT, { ...AUGUST, filters }),
    ).toMatchObject({
      status: "none",
      rows: null,
      reason: { code: "masked_filter", tag: { name: "pii" } },
    });
    const principal = reader();
    await read(principal, ORDER_COUNT, { ...AUGUST, filters });
    const kept = async (who: Principal) =>
      (await auditOf(who)).flatMap(({ after }) =>
        after?.rows_behind ? [after.rows_behind] : [],
      );
    // Before the tag its value is named; after it, only the field.
    expect(JSON.stringify(await kept(open))).toContain('"DK"');
    const tagged = await kept(principal);
    expect(tagged.length).toBeGreaterThan(0);
    expect(JSON.stringify(tagged)).toContain(COUNTRY);
    expect(JSON.stringify(tagged)).not.toContain('"DK"');
  });
});

describe("a column of another model", () => {
  const TITLE = `${PRODUCTS}.product_title`;
  const NUMBER = `${ORDERS}.order_number`;
  const CHANNEL = `${LINES}.sales_channel`;
  const chosen = { [LINES]: [TITLE, NUMBER, CHANNEL] };
  const page = {
    path: "products/[product]",
    key: `${PRODUCTS}.product_id`,
    label: TITLE,
    audience: "everyone",
  };
  type Answer = Awaited<ReturnType<ReturnType<typeof service>["read"]>>;
  const withChoice = (
    rest: Parameters<typeof service>[3] = {},
    rowRules?: Parameters<typeof service>[0],
  ) =>
    service(rowRules, undefined, undefined, {
      chosen,
      pages: [page],
      ...rest,
    });
  const shown = ({ rows }: Answer) =>
    rows?.columns.flatMap((each) => (each.shown ? [each.field] : []));
  const valuesOf = ({ rows }: Answer, field: string) => {
    const at = rows?.columns.findIndex((each) => each.field === field) ?? -1;
    return at < 0 ? undefined : rows?.records.map((record) => record[at]);
  };
  const column = ({ rows }: Answer, field: string) =>
    rows?.columns.find((each) => each.field === field);

  it("is listed beside rows that still add up, and links to its page", async () => {
    const plain = await service().read(viewer(), NET_SALES);
    const { read, asked } = withChoice();
    const answer = await read(viewer(), NET_SALES);
    expect(answer).toMatchObject({ status: "adds_up", reason: null });
    expect(answer.rows?.listed).toBe(plain.rows?.listed);
    expect(shown(answer)).toEqual([TITLE, NUMBER, CHANNEL, null]);
    expect(answer.rows).toMatchObject({
      hidden_columns: plain.rows?.hidden_columns,
      dropped_columns: [],
      unchecked_columns: [],
    });
    // The ids stay in the records and the CSV.
    expect(answer.rows?.columns.map(({ field }) => field)).toEqual(
      expect.arrayContaining([
        `${LINES}.order_line_id`,
        `${LINES}.order_id`,
        `${LINES}.product_id`,
      ]),
    );
    expect(column(answer, TITLE)?.link).toEqual({
      page: page.path,
      key: column(answer, `${LINES}.product_id`)?.name,
    });
    // The rows before the join are counted with the number's own conditions.
    expect(asked).toHaveLength(2);
    expect(asked[0]).toContain(`rows: count(${LINES}.order_line_id) | where(`);
  });

  it("counts the rows as the list without it has them, whatever they add up to", async () => {
    for (const [metric, model] of [
      [NET_SALES, LINES],
      [`${dataset}.average_order_value_excl_vat`, LINES],
      ["ecommerce_operations.median_time_to_ship_in_hours", ORDERS],
    ] as const) {
      const column = model === LINES ? NUMBER : CITY;
      const made = service(undefined, undefined, undefined, {
        chosen: { [model]: [column] },
      });
      const answer = await made.read(viewer(), metric);
      expect(shown(answer)?.[0]).toBe(column);
      const plain = await service().read(viewer(), metric);
      const figures = await made.queries.queryDataset(viewer(), {
        dataset: metric.split(".", 1)[0] ?? "",
        aql: made.asked[0] ?? "",
        limit: 1,
        page_size: 1,
      });
      const at = figures.result.fields.indexOf("rows");
      expect(Number(figures.result.records[0]?.[at])).toBe(plain.rows?.total);
    }
  });

  it("is the metric's own where it has a choice, for its rows alone", async () => {
    const made = withChoice({
      chosenFor: {
        [REFUNDS]: { [LINES]: [NUMBER], [ORDERS]: [`${ORDERS}.channel`] },
      },
    });
    expect(shown(await made.read(viewer(), REFUNDS))).toEqual([NUMBER, null]);
    expect(shown(await made.read(viewer(), NET_SALES))).toEqual([
      TITLE,
      NUMBER,
      CHANNEL,
      null,
    ]);
    // A choice for other rows leaves the model's in place.
    const other = withChoice({
      chosenFor: { [REFUNDS]: { [ORDERS]: [`${ORDERS}.channel`] } },
    });
    expect(shown(await other.read(viewer(), REFUNDS))).toHaveLength(4);
  });

  it("gives away nothing more where one metric chooses it", async () => {
    const choosing = {
      chosen: { [LINES]: [CHANNEL] },
      chosenFor: { [NET_SALES]: { [LINES]: [TITLE, NUMBER] } },
    };
    const open = await withChoice(choosing).read(viewer(), NET_SALES);
    await tag(TITLE, { mask: "null", aggregates: "count_only" });
    await tag(NUMBER, { mask: "sha256", aggregates: "count_only" }, "place");
    const { read, asked } = withChoice(choosing);
    const answer = await read(viewer(), NET_SALES);
    expect(shown(answer)).toEqual([NUMBER, null]);
    expect(column(answer, NUMBER)?.mask).toBe("sha256");
    expect(asked.join("\n")).not.toContain("product_title");
    const told = JSON.stringify(answer);
    for (const value of [
      ...(valuesOf(open, TITLE) ?? []),
      ...(valuesOf(open, NUMBER) ?? []),
    ])
      expect(told).not.toContain(JSON.stringify(value));
  });

  it("names an id by its entity page where nothing is chosen", async () => {
    const answer = await withChoice({ chosen: undefined }).read(
      viewer(),
      NET_SALES,
    );
    expect(answer.status).toBe("adds_up");
    expect(shown(answer)).toContain(TITLE);
    expect(shown(answer)).not.toContain(`${LINES}.product_id`);
    expect(column(answer, TITLE)?.link).not.toBeNull();
    expect(column(answer, NUMBER)).toBeUndefined();
  });

  it("never fills in a name with a policy tag, not even for who may see it", async () => {
    await tag(TITLE, { mask: "sha256", aggregates: "count_only" });
    const title = TITLE.split(".", 2)[1] ?? "";
    for (const principal of [viewer(), reader()]) {
      const { read, asked } = withChoice({ chosen: undefined });
      const answer = await read(principal, NET_SALES);
      expect(answer.status).toBe("adds_up");
      expect(shown(answer)).toContain(`${LINES}.product_id`);
      // Not in the records, the CSV or the query, and not said to be left out.
      expect(column(answer, TITLE)).toBeUndefined();
      expect(asked.join("\n")).not.toContain(title);
      expect(JSON.stringify(answer)).not.toContain("Product title");
    }
    // A choice is the project's word for it, and the mask still decides.
    const chosen = await withChoice().read(reader(), NET_SALES);
    expect(column(chosen, TITLE)).toMatchObject({ shown: true, mask: null });
  });

  it("links to no page the reader may not open, and does not name it", async () => {
    const answer = await withChoice({
      pages: [{ ...page, audience: ["finance_viewer"] }],
    }).read(viewer(), NET_SALES);
    expect(shown(answer)).toContain(TITLE);
    expect(JSON.stringify(answer)).not.toContain(page.path);
  });

  it("shows a hash where its tag hashes it, with no link", async () => {
    const clear = await withChoice().read(viewer(), NET_SALES);
    await tag(TITLE, { mask: "sha256", aggregates: "count_only" });
    const answer = await withChoice().read(viewer(), NET_SALES);
    expect(answer).toMatchObject({ status: "adds_up", reason: null });
    expect(column(answer, TITLE)).toMatchObject({
      mask: "sha256",
      shown: true,
      link: null,
    });
    const told = JSON.stringify(answer.rows?.records);
    for (const title of new Set(valuesOf(clear, TITLE)))
      expect(told).not.toContain(JSON.stringify(title));
    // Who may see the tag gets the titles and the link.
    const open = await withChoice().read(reader(), NET_SALES);
    expect(valuesOf(open, TITLE)).toEqual(valuesOf(clear, TITLE));
    expect(column(open, TITLE)?.link).not.toBeNull();
    // Without a choice the id stays as it was.
    const unchosen = await withChoice({ chosen: undefined }).read(
      viewer(),
      NET_SALES,
    );
    expect(column(unchosen, TITLE)).toBeUndefined();
    expect(shown(unchosen)).toContain(`${LINES}.product_id`);
  });

  it.each([
    [TITLE, "null", "count_only"],
    [TITLE, "deny", "deny"],
    // The fields it is joined on, at either end.
    [`${LINES}.product_id`, "sha256", "count_only"],
    [`${PRODUCTS}.product_id`, "sha256", "count_only"],
  ])(
    "is left out and named where %s is masked by %s",
    async (field, mask, aggregates) => {
      const clear = await withChoice().read(viewer(), NET_SALES);
      await tag(field, { mask, aggregates });
      const { read, asked } = withChoice();
      const answer = await read(viewer(), NET_SALES);
      expect(answer).toMatchObject({ status: "adds_up", reason: null });
      expect(shown(answer)).toEqual([NUMBER, CHANNEL, null]);
      // A tag that denies every total refuses the count beside the number. The
      // number and its rows stay, and the answer says what was not counted. The
      // refused query never runs: the number and the list are all that did.
      const uncounted = aggregates === "deny";
      expect(asked).toHaveLength(2);
      expect(answer.rows?.unchecked_columns).toEqual(
        uncounted ? [column(clear, NUMBER)?.label] : [],
      );
      expect(answer.rows?.hidden_columns).toContain(
        column(clear, TITLE)?.label,
      );
      expect(answer.rows?.listed).toBe(clear.rows?.listed);
      // It is asked for nowhere: no column, sort, filter or name of a file.
      expect(asked.join("\n")).not.toContain("product_title");
      expect(JSON.stringify(answer)).not.toContain("product_title");
      expect(shown(await withChoice().read(reader(), NET_SALES))).toContain(
        TITLE,
      );
    },
  );

  it("is left out for everyone where its field is locked, and gives nothing away", async () => {
    const clear = await withChoice().read(viewer(), NET_SALES);
    await patch(`dimension:${TITLE}`, {
      policy_tags_lineage_untagged: ["pii"],
      policy_tags_lineage: {
        pii: { code: "policy_tags.lineage_untagged", origin: "a source" },
      },
    });
    for (const principal of [viewer(), reader()]) {
      const { read, asked } = withChoice();
      const answer = await read(principal, NET_SALES);
      expect(answer).toMatchObject({ status: "adds_up", reason: null });
      expect(shown(answer)).toEqual([NUMBER, CHANNEL, null]);
      expect(answer.rows?.listed).toBe(clear.rows?.listed);
      expect(answer.rows?.hidden_columns).toContain(
        column(clear, TITLE)?.label,
      );
      expect(asked.join("\n")).not.toContain("product_title");
      const told = JSON.stringify(answer);
      expect(told).not.toContain("product_title");
      for (const title of new Set(valuesOf(clear, TITLE)))
        expect(told).not.toContain(JSON.stringify(title));
    }
  });

  it("is the counted thing's own, and never one of the row that names it", async () => {
    const customers = "dim_customers_base__customers";
    const country = `${customers}.customer_country_code`;
    // An order has a day and leads to its customer. The customer has no day.
    const made = service(undefined, undefined, undefined, {
      chosen: { [customers]: [country, DAY, `${ORDERS}.order_number`] },
    });
    const answer = await made.read(viewer(), CUSTOMER_COUNT);
    expect(answer).toMatchObject({ status: "adds_up", reason: null });
    expect(shown(answer)).toEqual([country]);
    for (const at of [DAY, `${ORDERS}.order_number`])
      expect(column(answer, at)).toBeUndefined();
  });

  it("is left out and not named where the model is not theirs to see", async () => {
    const clear = await withChoice().read(viewer(), NET_SALES);
    const { rows: nodes } = await migrator.query<{
      id: string;
      datasets: string[];
    }>("select id, datasets from catalog_node where id = any($1::text[])", [
      [`model:${PRODUCTS}`, `dimension:${TITLE}`],
    ]);
    for (const { id, datasets: before } of nodes) {
      await migrator.query(
        "update catalog_node set datasets = '{ecommerce_profit}' where id = $1",
        [id],
      );
      undo.push(() =>
        migrator.query("update catalog_node set datasets = $2 where id = $1", [
          id,
          before,
        ]),
      );
    }
    const { read, asked } = withChoice();
    const answer = await read(viewer(), NET_SALES);
    expect(answer).toMatchObject({ status: "adds_up" });
    expect(shown(answer)).toEqual([NUMBER, CHANNEL, null]);
    expect(JSON.stringify(answer)).not.toContain(
      column(clear, TITLE)?.label ?? "no label",
    );
    expect(JSON.stringify(answer)).not.toContain("product_title");
    expect(asked.join("\n")).not.toContain("product_title");
  });

  describe("under a row rule", () => {
    const ruleOn = (model: string, name: string): RowRule => ({
      field: `${model}.${name}`,
      attribute: "allowed",
      table: `marts.${model}`,
      column: name,
    });
    const limited = (value: string) =>
      caller(["viewer"], "person", { allowed: [value] });
    const scope = async (metric = NET_SALES) => {
      await patch(`dataset:${dataset}`, {
        row_scoped: true,
        semantic_source_digest: fixtureSemanticDigest(),
      });
      const { rows } = await migrator.query<{ values: object | null }>(
        "select attrs->'values' as values from catalog_node where id = $1",
        [`metric:${metric}`],
      );
      await patch(`metric:${metric}`, {
        values: { ...rows[0]?.values, date: `${LINES}.order_created_date` },
      });
    };

    it("is listed where its model leads to the rule's, and left out where not", async () => {
      const clear = await withChoice().read(viewer(), NET_SALES);
      await scope();
      for (const [rule, value, kept, left] of [
        [ruleOn(ORDERS, "shipping_country_code"), "DK", NUMBER, TITLE],
        [
          ruleOn(PRODUCTS, "product_title"),
          String(valuesOf(clear, TITLE)?.[0]),
          TITLE,
          NUMBER,
        ],
      ] as const) {
        const rules = (name: string) => (name === dataset ? [rule] : []);
        const { read, asked } = withChoice({}, rules);
        const answer = await read(limited(value), NET_SALES);
        expect(answer).toMatchObject({ status: "adds_up", reason: null });
        expect(shown(answer)).toEqual([kept, CHANNEL, null]);
        expect(answer.rows?.hidden_columns).toContain(
          column(clear, left)?.label,
        );
        expect(answer.rows?.listed).toBeLessThan(clear.rows?.listed ?? 0);
        expect(answer.rows?.listed).toBeGreaterThan(0);
        // Nothing is said to be unchecked: the rule asks for those rows.
        expect(answer.rows).toMatchObject({
          dropped_columns: [],
          unchecked_columns: [],
        });
        expect(asked).toHaveLength(2);
        if (kept === TITLE)
          expect(new Set(valuesOf(answer, TITLE))).toEqual(new Set([value]));
      }
    });

    it("counts as left out only the rows the rule lets them read", async () => {
      const whole = await withChoice().read(viewer(), REFUNDS);
      await scope(REFUNDS);
      const rule = ruleOn(ORDERS, "shipping_country_code");
      const { read, queries } = withChoice({}, (name) =>
        name === dataset ? [rule] : [],
      );
      const principal = limited("DK");
      const answer = await read(principal, REFUNDS);
      expect(answer).toMatchObject({ status: "adds_up", reason: null });
      const own = await queries.queryDataset(principal, {
        dataset,
        aql: answer.rows?.aql ?? "",
        limit: 50_000,
        page_size: 1,
      });
      expect(answer.rows?.left_out).toBeGreaterThan(0);
      expect(answer.rows?.total).toBe(own.total_rows);
      expect(answer.rows?.left_out).toBe(
        own.total_rows - (answer.rows?.listed ?? 0),
      );
      expect(answer.rows?.left_out).toBeLessThan(whole.rows?.left_out ?? 0);
    });

    it("lists nothing again without it that the rule keeps from them", async () => {
      await scope();
      const rule = ruleOn(ORDERS, "shipping_country_code");
      const rules = (name: string) => (name === dataset ? [rule] : []);
      const whole = await withChoice({}, rules).read(limited("DK"), NET_SALES);
      const { read, asked } = withChoice(
        { joined: (rows) => rows.slice(1) },
        rules,
      );
      const answer = await read(limited("DK"), NET_SALES);
      expect(answer.rows?.listed).toBeLessThan(whole.rows?.listed ?? 0);
      expect(answer.rows).toMatchObject({
        dropped_columns: [],
        unchecked_columns: [],
      });
      expect(asked).toHaveLength(2);
    });

    it("keeps the rows where the proof refuses a column, and says so in the audit", async () => {
      const moment = `${ORDERS}.order_created_timestamp`;
      const rule = ruleOn(ORDERS, "shipping_country_code");
      // Where every order of the period ships to, read without the rule.
      const everywhere = await service().queries.queryDataset(viewer(), {
        dataset,
        aql: `explore { dimensions { ${LINES}.order_id, ${rule.field} } measures { m: count(${LINES}.order_line_id) } filters { ${ORDERS}.order_created_date >= @${AUGUST.from}, ${ORDERS}.order_created_date <= @${AUGUST.to} } }`,
        limit: 50_000,
        page_size: 1000,
      });
      expect(everywhere.next_cursor).toBeNull();
      const countries = new Map(
        everywhere.result.records.map(([order, country]) => [order, country]),
      );
      expect(new Set(countries.values()).size).toBeGreaterThan(1);
      // A time of day is read with a function the proof does not know. One the
      // catalog does not call a time reaches the proof.
      await patch(`dimension:${moment}`, { type: "text" });
      await scope();
      const rules = (name: string) => (name === dataset ? [rule] : []);
      const plain = await service(rules).read(limited("DK"), NET_SALES);
      const { read, asked } = withChoice(
        { chosen: { [LINES]: [moment, CHANNEL] } },
        rules,
      );
      const principal = limited("DK");
      const answer = await read(principal, NET_SALES, {
        ...AUGUST,
        page_size: 1000,
      });
      expect(answer).toMatchObject({ status: "adds_up", reason: null });
      expect(shown(answer)).toEqual([CHANNEL, null]);
      expect(answer.rows?.listed).toBe(plain.rows?.listed);
      expect(asked.filter((aql) => aql.includes(moment))).toEqual([]);
      // The number, the list that is refused, and the list without the column.
      const { rows: audited } = await migrator.query<{ status: string }>(
        "select status from audit_event where principal_id = $1 and action = 'query' and after ? 'rows_behind' order by id",
        [principal.id],
      );
      expect(audited.map(({ status }) => status)).toEqual([
        "ok",
        "forbidden",
        "ok",
      ]);
      // Every line listed is of an order the rule lets them read.
      const orders = valuesOf(answer, `${LINES}.order_id`) ?? [];
      expect(orders.length).toBeGreaterThan(0);
      expect(new Set(orders.map((order) => countries.get(order)))).toEqual(
        new Set(["DK"]),
      );
    });
  });

  it("never says rows add up where its join repeats them", async () => {
    const answer = await withChoice({
      joined: (rows) => [...rows.slice(0, 1), ...rows],
    }).read(viewer(), NET_SALES);
    expect(answer).toMatchObject({
      status: "differs",
      reason: { code: "rows_repeat" },
    });
  });

  it("goes where its join loses a row, and what is listed again is no more than theirs", async () => {
    // A title this reader may not have, and a channel they get a hash of.
    const open = await withChoice().read(viewer(), NET_SALES);
    await tag(TITLE, { mask: "null", aggregates: "count_only" });
    await tag(CHANNEL, { mask: "sha256", aggregates: "count_only" }, "place");
    const plain = await service().read(viewer(), NET_SALES);
    const { read, asked } = withChoice({ joined: (rows) => rows.slice(1) });
    const principal = viewer();
    const answer = await read(principal, NET_SALES);
    expect(answer).toMatchObject({ status: "adds_up", reason: null });
    expect(answer.rows).toMatchObject({
      listed: plain.rows?.listed,
      dropped_columns: [column(open, NUMBER)?.label],
    });
    expect(shown(answer)).toEqual([CHANNEL, null]);
    expect(answer.rows?.hidden_columns).toContain(column(open, TITLE)?.label);
    expect(column(answer, CHANNEL)?.mask).toBe("sha256");
    const told = JSON.stringify(answer);
    for (const value of [
      ...(valuesOf(open, TITLE) ?? []),
      ...(valuesOf(open, CHANNEL) ?? []),
    ])
      expect(told).not.toContain(JSON.stringify(value));
    // The same filters, one join less, and a query of their own: audited.
    const filtersOf = (aql = "") => aql.slice(aql.indexOf(" filters {"));
    expect(asked).toHaveLength(3);
    expect(filtersOf(asked[2])).toBe(filtersOf(asked[1]));
    expect(asked[2]).not.toContain(ORDERS);
    expect(asked.join("\n")).not.toContain("product_title");
    expect(
      (await auditOf(principal)).filter(({ after }) => after?.rows_behind),
    ).toHaveLength(3);
  });
});

it("charges one token and audits both queries with the metric and its filters", async () => {
  const principal = viewer();
  await service().read(principal, NET_SALES);
  const { rows } = await migrator.query<{ tokens: number }>(
    "select sum(count)::int as tokens from query_rate where principal_kind=$1 and principal_id=$2 and bucket='query'",
    [principal.kind, principal.id],
  );
  expect(rows[0]?.tokens).toBe(1);
  const behind = (await auditOf(principal)).filter(
    ({ after }) => after?.rows_behind,
  );
  expect(behind).toHaveLength(2);
  for (const row of behind) {
    expect(row.metrics).toContain("total_net_sales_excl_vat");
    expect(row.after?.rows_behind).toMatchObject({
      metric: "total_net_sales_excl_vat",
      filters: [
        { field: DAY, operator: "between", values: [AUGUST.from, AUGUST.to] },
      ],
    });
  }
});

it("takes field filters and never an expression", async () => {
  const { read, asked } = service();
  for (const filters of [
    [{ field: "sql_text('1')", operator: "is", values: ["x"] }],
    [{ field: COUNT_INJECTION, operator: "is", values: ["x"] }],
    [{ field: DAY, operator: "is", values: ["2026-08-01) or (true"] }],
  ])
    await expect(
      (async () => read(viewer(), ORDER_COUNT, { filters }))(),
    ).rejects.toThrow();
  // A quote in a value stays inside its literal.
  const quoted = await read(viewer(), ORDER_COUNT, {
    ...AUGUST,
    filters: [
      {
        field: `${ORDERS}.sales_channel`,
        operator: "is",
        values: ["web' or 'a' == 'a"],
      },
    ],
  });
  expect(quoted.rows?.listed ?? 0).toBe(0);
  expect(asked.join("\n")).not.toContain("sql_text");
});
const COUNT_INJECTION = `${ORDERS}.order_id } filters { true`;

// A project whose orders name two cities. The dataset joins the one they ship
// to; a metric may join the one they are billed to, which here is always the
// same city, so a name taken over the other join is plainly wrong.
describe("a join the dataset's own ways do not tell of", () => {
  const CITIES = "dim_orders_base__shipping_cities";
  const SHIPPED = `${ORDERS}.shipping_city_id`;
  const BILLED = "DK-Aarhus";
  const SHIP_CITY = `${ORDERS}.ship_city_name`;
  const COUNTRIES = "dim_ecommerce_high_level__countries";
  const MEMBERSHIPS = "fct_orders_base__memberships";
  const operations = "ecommerce_operations";
  const page = {
    path: "cities/[city]",
    key: `${CITIES}.shipping_city_id`,
    label: CITY,
    audience: "everyone",
  };
  let own: AnfraFixture;
  let project: string;
  let before: SemanticEngine;
  const added: string[] = [];
  beforeAll(async () => {
    project = mkdtempSync(
      join(resolve("../../.metrics_book/state"), "metric-rows-joins-"),
    );
    const template = resolve("../../templates/ecommerce");
    cpSync(template, project, { recursive: true });
    const change = (root: string) => {
      const edit = (path: string, from: string, to: string) => {
        const file = join(root, path);
        const text = readFileSync(file, "utf8");
        if (!text.includes(from)) throw new Error(`${path} lacks ${from}`);
        writeFileSync(file, text.replace(from, to));
      };
      const other = (name: string, column: string, value: string) =>
        `  dimension ${name} {
    label: 'Other'
    type: 'text'
    definition: @sql case when {{ #SOURCE.${column} }} is null then null else '${value}' end;;
  }
`;
      edit(
        `models/orders_base/${ORDERS}.model.aml`,
        "  dimension financial_status {",
        `${other("billing_city_id", "shipping_city_id", BILLED)}  dimension financial_status {`,
      );
      edit(
        `models/orders_base/${LINES}.model.aml`,
        "  dimension variant_id {",
        `${other("gift_product_id", "product_id", "none")}  dimension variant_id {`,
      );
      edit(
        "datasets/ecommerce_sales.dataset.aml",
        "relationships: [",
        `relationships: [
    relationship(${LINES}.gift_product_id == ${PRODUCTS}.product_id, true),`,
      );
      const billed = `with_relationships(relationship(${SHIPPED} > ${CITIES}.shipping_city_id, false), relationship(${ORDERS}.billing_city_id > ${CITIES}.shipping_city_id, true))`;
      // As a name is filled in only over a join that loses no row.
      edit(
        `datasets/${operations}.dataset.aml`,
        `relationship(${SHIPPED} > ${CITIES}.shipping_city_id, true)`,
        `relationship(${SHIPPED} > ${CITIES}.shipping_city_id, true, 'one_way')`,
      );
      // Memberships, each of the same one city, are in force on the dates, so
      // the orders lead to the cities past them too. And an interval join stands
      // beside the one to the countries, written first.
      const interval = (
        name: string,
        from: string,
        to: string,
        match: string,
      ) => `Relationship ${name} {
  type: 'many_to_many'
  from: r(${from})
  to: r(${to})
  match: @aql ${match} ;;
}
`;
      const dimension = (
        name: string,
        type: string,
        sql: string,
      ) => `  dimension ${name} {
    label: '${name}'
    type: '${type}'
    ${name === "membership_id" ? "primary_key: true" : ""}
    definition: @sql ${sql};;
  }
`;
      writeFileSync(
        join(root, `models/orders_base/${MEMBERSHIPS}.model.aml`),
        `Model ${MEMBERSHIPS} {
  type: 'table'
  label: 'Memberships'
  data_source_name: 'serve'
  table_name: 'marts.${ORDERS}'

${dimension("membership_id", "text", "{{ #SOURCE.order_id }}")}
${dimension("city_id", "text", `'${BILLED}'`)}
${dimension("in_force_from", "date", "{{ #SOURCE.order_created_date }}")}}
`,
      );
      writeFileSync(
        join(root, "datasets/intervals.aml"),
        interval(
          "membership_on",
          `${MEMBERSHIPS}.membership_id`,
          DAY,
          `${MEMBERSHIPS}.in_force_from <= ${DAY}`,
        ) +
          interval(
            "country_before",
            `${ORDERS}.order_id`,
            `${COUNTRIES}.shipping_country_code`,
            `${COUNTRIES}.shipping_country_code <= ${ORDERS}.shipping_country_code`,
          ),
      );
      edit(
        `datasets/${operations}.dataset.aml`,
        "relationships: [",
        `relationships: [
    relationship(membership_on, true),
    relationship(${MEMBERSHIPS}.city_id > ${CITIES}.shipping_city_id, true, 'one_way'),`,
      );
      edit(
        `datasets/${operations}.dataset.aml`,
        "models: [",
        `models: [
    ${MEMBERSHIPS},`,
      );
      edit(
        "datasets/ecommerce_sales.dataset.aml",
        "relationships: [",
        `relationships: [
    relationship(country_before, true),`,
      );
      // A dimension the dataset declares on the orders, of the other model.
      const named = `  dimension ship_city_name {
    model: ${ORDERS}
    label: 'Ships to'
    type: 'text'
    definition: @aql ${CITY} ;;
  }
`;
      const metric = (name: string, value: string) => `  metric ${name} {
    label: '${name}'
    type: 'number'
    definition: @aql ${value} | ${billed} ;;
  }
`;
      edit(
        `datasets/${operations}.dataset.aml`,
        "relationships: [",
        `relationships: [
    relationship(${ORDERS}.billing_city_id > ${CITIES}.shipping_city_id, false),`,
      );
      // The same of the orders' country, where the interval join is.
      const sales = join(root, "datasets/ecommerce_sales.dataset.aml");
      writeFileSync(
        sales,
        `${readFileSync(sales, "utf8").trimEnd().slice(0, -1)}
  dimension ship_country_code {
    model: ${ORDERS}
    label: 'Ships to country'
    type: 'text'
    definition: @aql ${COUNTRIES}.shipping_country_code ;;
  }
  dimension order_moment {
    model: ${LINES}
    label: 'Ordered at'
    type: 'datetime'
    definition: @aql ${ORDERS}.order_created_timestamp ;;
  }
}
`,
      );
      const file = join(root, `datasets/${operations}.dataset.aml`);
      writeFileSync(
        file,
        `${readFileSync(file, "utf8").trimEnd().slice(0, -1)}
${named}
${metric("billed_value", `sum(${ORDERS}.order_total_incl_vat_eur)`)}
${metric("billed_cities", `count_distinct(${SHIPPED})`)}}
`,
      );
    };
    change(join(project, "semantic"));
    own = await startAnfraFixtureWithSemantics(change);
    before = engine;
    engine = own.engine;
    added.push(
      ...(await seedTemplateGraph(migrator, fixtureSemanticDigest(), project)),
    );
  }, 240_000);
  afterAll(async () => {
    engine = before;
    own.close();
    rmSync(project, { recursive: true, force: true });
    await migrator.query(
      "delete from catalog_node where id = any($1::text[])",
      [added],
    );
    seeded = await seedTemplateGraph(migrator, fixtureSemanticDigest());
  });

  const reading = (chosen?: Record<string, string[]>) =>
    service(undefined, undefined, undefined, {
      ...(chosen && { chosen }),
      pages: [page],
    });
  const fieldsOf = ({
    rows,
  }: Awaited<ReturnType<ReturnType<typeof service>["read"]>>) =>
    rows?.columns.map(({ field }) => field) ?? [];
  const everyCity = { [ORDERS]: [CITY], [CITIES]: [CITY] };

  /** Each city's name by its id, read from the cities alone. */
  const cityNames = async () => {
    const cities = await reading().queries.queryDataset(viewer(), {
      dataset: operations,
      aql: `explore { dimensions { ${CITIES}.shipping_city_id, ${CITY} } }`,
      limit: 1000,
      page_size: 1000,
    });
    return new Map(cities.result.records.map(([id, city]) => [id, city]));
  };
  /** The two values of each row of a list, its city's id and a name. */
  const pairsOf = (
    { rows }: Awaited<ReturnType<ReturnType<typeof service>["read"]>>,
    named: string,
  ) => {
    const [id = -1, name = -1] = [SHIPPED, named].map((field) =>
      rows?.columns.findIndex((each) => each.field === field),
    );
    expect([id, name]).not.toContain(-1);
    const pairs = rows?.records.map((row) => [row[id], row[name]] as const);
    expect(new Set(pairs?.map(([each]) => each)).size).toBeGreaterThan(1);
    return pairs ?? [];
  };

  it("names the city an order ships to where the metric takes the dataset's joins, past an interval join", async () => {
    const names = await cityNames();
    for (const chosen of [everyCity, undefined]) {
      const answer = await reading(chosen).read(
        viewer(),
        `${operations}.median_time_to_ship_in_hours`,
      );
      for (const [id, city] of pairsOf(answer, CITY))
        expect(city).toBe(names.get(id ?? null));
    }
  });

  it("takes no column over a join that an interval join stands beside", async () => {
    const country = `${COUNTRIES}.shipping_country_code`;
    const { read, asked, queries } = reading({
      [ORDERS]: [country, `${ORDERS}.order_number`],
    });
    // The same query with it lists an order under every country before its own.
    const wrong = await queries.queryDataset(viewer(), {
      dataset,
      aql: `explore { dimensions { ${ORDERS}.shipping_country_code, ${country} } measures { m: count(${ORDERS}.order_id) } }`,
      limit: 1000,
      page_size: 1000,
    });
    expect(
      wrong.result.records.filter(([own, other]) => own !== other),
    ).not.toEqual([]);
    const answer = await read(viewer(), ORDER_COUNT);
    expect(answer).toMatchObject({ status: "adds_up", reason: null });
    expect(fieldsOf(answer)).toContain(`${ORDERS}.order_number`);
    expect(fieldsOf(answer)).not.toContain(country);
    // All but the query above.
    expect(asked.slice(1).join("\n")).not.toContain(COUNTRIES);
  });

  it("takes no dimension of the rows' own that is worked out over such a join", async () => {
    const worked = `${ORDERS}.ship_country_code`;
    const { read, asked } = reading({
      [ORDERS]: [worked, `${ORDERS}.order_number`],
    });
    const answer = await read(viewer(), ORDER_COUNT);
    expect(answer).toMatchObject({ status: "adds_up", reason: null });
    expect(fieldsOf(answer)).toContain(`${ORDERS}.order_number`);
    expect(fieldsOf(answer)).not.toContain(worked);
    expect(asked.join("\n")).not.toContain("ship_country_code");
  });

  it("lists only the reader's rows under a row rule beside an active interval join", async () => {
    const own = `${ORDERS}.shipping_country_code`;
    const metric = `metric:${ORDER_COUNT}`;
    const { rows: nodes } = await migrator.query<{ values: object | null }>(
      "select attrs->'values' as values from catalog_node where id = $1",
      [metric],
    );
    // A project with row rules dates its metrics by the row's own date.
    await patch(metric, {
      values: { ...nodes[0]?.values, date: `${ORDERS}.order_created_date` },
    });
    const country = `${COUNTRIES}.shipping_country_code`;
    const chosen = { [ORDERS]: [own, country, `${ORDERS}.order_number`] };
    const all = await reading(chosen).read(viewer(), ORDER_COUNT, AUGUST);
    await patch(`dataset:${dataset}`, {
      row_scoped: true,
      semantic_source_digest: fixtureSemanticDigest(),
    });
    const rule: RowRule = {
      field: own,
      attribute: "countries",
      table: `marts.${ORDERS}`,
      column: "shipping_country_code",
    };
    const { read, asked } = service(
      (name) => (name === dataset ? [rule] : []),
      undefined,
      undefined,
      { chosen, pages: [page] },
    );
    const answer = await read(
      caller(["viewer"], "person", { countries: ["DK"] }),
      ORDER_COUNT,
      { ...AUGUST, page_size: 1000 },
    );
    expect(answer).toMatchObject({ status: "adds_up", reason: null });
    const at = fieldsOf(answer).indexOf(own);
    expect(new Set(answer.rows?.records.map((row) => row[at]))).toEqual(
      new Set(["DK"]),
    );
    expect(Number(answer.value)).toBeGreaterThan(0);
    expect(Number(answer.value)).toBeLessThan(Number(all.value));
    expect(answer.rows?.listed).toBe(Number(answer.value));
    expect(fieldsOf(answer)).not.toContain(country);
    expect(asked.join("\n")).not.toContain(COUNTRIES);
  });

  it("keeps the reader's rows where the proof refuses a dimension of their own", async () => {
    // A time of day is read with a function the proof does not know. One the
    // catalog does not call a time reaches the proof.
    const moment = `${LINES}.order_moment`;
    await patch(`dimension:${moment}`, { type: "text" });
    const metric = `metric:${NET_SALES}`;
    const { rows: nodes } = await migrator.query<{ values: object | null }>(
      "select attrs->'values' as values from catalog_node where id = $1",
      [metric],
    );
    const chosen = { [LINES]: [moment, `${LINES}.product_id`] };
    const clear = await reading(chosen).read(viewer(), NET_SALES);
    expect(fieldsOf(clear)).toContain(moment);
    await patch(metric, {
      values: { ...nodes[0]?.values, date: `${LINES}.order_created_date` },
    });
    await patch(`dataset:${dataset}`, {
      row_scoped: true,
      semantic_source_digest: fixtureSemanticDigest(),
    });
    const rule: RowRule = {
      field: `${ORDERS}.shipping_country_code`,
      attribute: "countries",
      table: `marts.${ORDERS}`,
      column: "shipping_country_code",
    };
    const rules = (name: string) => (name === dataset ? [rule] : []);
    const limited = () => caller(["viewer"], "person", { countries: ["DK"] });
    const plain = await service(rules).read(limited(), NET_SALES);
    expect(plain).toMatchObject({ status: "adds_up", reason: null });
    const { read, asked } = service(rules, undefined, undefined, { chosen });
    const principal = limited();
    const answer = await read(principal, NET_SALES);
    expect(answer).toMatchObject({
      status: "adds_up",
      reason: null,
      value: plain.value,
    });
    expect(answer.rows?.listed).toBe(plain.rows?.listed);
    expect(answer.rows?.listed).toBeLessThan(clear.rows?.listed ?? 0);
    expect(fieldsOf(answer)).not.toContain(moment);
    expect(asked.join("\n")).not.toContain("order_moment");
    // The number, the list that is refused, and the list without the column.
    const { rows: audited } = await migrator.query<{ status: string }>(
      "select status from audit_event where principal_id = $1 and action = 'query' and after ? 'rows_behind' order by id",
      [principal.id],
    );
    expect(audited.map(({ status }) => status)).toEqual([
      "ok",
      "forbidden",
      "ok",
    ]);
  });

  it.each(["billed_value", "billed_cities"])(
    "never names another city beside the one an order ships to: %s",
    async (name) => {
      const { read, queries } = reading();
      // What the same query answers with the name: the billed city's, for all.
      const wrong = await queries.queryDataset(viewer(), {
        dataset: operations,
        aql: `explore { dimensions { ${SHIPPED}, ${CITY} } measures { m: ${name} } }`,
        limit: 1000,
        page_size: 1000,
      });
      const pairs = wrong.result.records.filter(
        ([id, city]) => id !== null && city !== null,
      );
      expect(new Set(pairs.map(([id]) => id)).size).toBeGreaterThan(1);
      expect(new Set(pairs.map(([, city]) => city)).size).toBe(1);
      for (const each of [read, reading(everyCity).read]) {
        const answer = await each(viewer(), `${operations}.${name}`);
        expect(answer).toMatchObject({ status: "adds_up", reason: null });
        expect(fieldsOf(answer)).toContain(SHIPPED);
        expect(fieldsOf(answer)).not.toContain(CITY);
        expect(answer.rows?.columns.filter(({ link }) => link)).toEqual([]);
      }
    },
  );

  it.each(["billed_value", "median_time_to_ship_in_hours"])(
    "names the city an order ships to in a dimension of the dataset's own: %s",
    async (name) => {
      const { read } = reading({ [ORDERS]: [SHIPPED, SHIP_CITY] });
      const names = await cityNames();
      const answer = await read(viewer(), `${operations}.${name}`);
      expect(answer.reason).toBeNull();
      for (const [id, city] of pairsOf(answer, SHIP_CITY))
        expect(city).toBe(names.get(id ?? null));
    },
  );

  it("takes no column over a way that a join with another operator doubles", async () => {
    const title = `${PRODUCTS}.product_title`;
    const number = `${ORDERS}.order_number`;
    const { read, asked } = reading({ [LINES]: [title, number] });
    const answer = await read(viewer(), NET_SALES);
    expect(answer).toMatchObject({ status: "adds_up", reason: null });
    // The way to the order is still the only one.
    expect(fieldsOf(answer)).toContain(number);
    expect(fieldsOf(answer)).not.toContain(title);
    expect(asked.join("\n")).not.toContain("product_title");
  });
});
