import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { alertFixture } from "../../test/alerts-fixture.js";
import {
  fixtureSemanticDigest,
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
import { createMetricRows } from "./metric-rows.js";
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
const DAY = "dim_ecommerce_high_level__dates.calendar_date";
const NET_SALES = `${dataset}.total_net_sales_excl_vat`;
const ORDER_COUNT = `${dataset}.number_of_orders`;
const CUSTOMER_COUNT = "ecommerce_customers.number_of_ordering_customers";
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
) {
  const asked: string[] = [];
  const counted = eachRun(engine, (run, principal, input, onBatch) => {
    asked.push(input.aql);
    return run(principal, input, onBatch);
  });
  const serving = {
    ...datasets,
    semanticSourceDigest: fixtureSemanticDigest(),
    fixedCalendarSource: false,
    rowRules,
    // As the build writes them from the dataset's relationships.
    rowJoins: () => [
      {
        from_table: `marts.${ORDERS}`,
        from_column: "order_created_date",
        to_table: "marts.dim_ecommerce_high_level__dates",
        to_column: "calendar_date",
      },
    ],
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
    expect(own.total_rows).toBe(answer.rows?.listed);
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
