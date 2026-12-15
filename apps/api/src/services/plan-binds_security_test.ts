import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, expect, it } from "vitest";
import { roleUrl } from "../../test/database.js";
import { serveFlaggedRun } from "../../test/lineage-flags.js";
import { readRunsInForce } from "./lineage-flags.js";
import {
  BIND_MAX_BYTES,
  boundPlan,
  createPlacementReader,
  planBinds,
} from "./query-masking.js";

// A plan's binding to the recorded columns is kept with its tag catalog
// (catalog-kept.ts, threat model: "A masked plan's proof is kept with its tag
// catalog"). These prove a kept binding is only ever the answer
// refuseUnrecorded would give again: another plan or another catalog binds
// afresh, a publish or a rollback is another catalog, a refusal is never
// kept, and a kept binding cannot be changed.

type Catalog = Parameters<typeof boundPlan>[0];

/** A catalog whose served run recorded `columns` for each relation. */
const recording = (columns: Record<string, string[]>): Catalog =>
  ({
    lineage: new Map(),
    recorded: {
      run: "run_1",
      relations: new Set(Object.keys(columns)),
      columns: new Map(
        Object.entries(columns).map(([mart, names]) => [mart, new Set(names)]),
      ),
    },
    served: new Map(),
    models: new Map(),
  }) as unknown as Catalog;

const reads = (column: string, relation = "orders") =>
  `select "${relation}"."${column}" as c from marts.${relation} "${relation}"`;

const bind = (catalog: Catalog, sql: string) => boundPlan(catalog, sql);

/** How many bindings `work` made refuseUnrecorded work out. */
async function bindsDuring(work: () => Promise<unknown>) {
  const before = planBinds().bound;
  await work();
  return planBinds().bound - before;
}

it("keeps a binding for the same catalog and plan", async () => {
  const catalog = recording({ orders: ["customer", "total"] });
  const first = await bind(catalog, reads("customer"));
  let again: unknown;
  expect(
    await bindsDuring(async () => {
      again = await bind(catalog, reads("customer"));
    }),
  ).toBe(0);
  expect(again).toBe(first);
});

it("never reuses a binding for another plan", async () => {
  const catalog = recording({ orders: ["customer"] });
  await bind(catalog, reads("customer"));
  // The same catalog: a plan reading a column the record does not list is
  // refused, not answered with the first plan's binding.
  await expect(bind(catalog, reads("secret"))).rejects.toMatchObject({
    status: 503,
    field: "orders.secret",
  });
});

it("never reuses a binding across catalogs", async () => {
  const listed = recording({ orders: ["customer"] });
  await bind(listed, reads("customer"));
  // A publish whose record no longer lists the column is a new catalog.
  await expect(
    bind(recording({ orders: ["total"] }), reads("customer")),
  ).rejects.toMatchObject({ status: 503 });
  // A new catalog with the same record binds afresh too.
  expect(
    await bindsDuring(() =>
      bind(recording({ orders: ["customer"] }), reads("customer")),
    ),
  ).toBe(1);
});

it("never keeps a refusal", async () => {
  const catalog = recording({ orders: ["customer"] });
  expect(
    await bindsDuring(async () => {
      await expect(bind(catalog, reads("secret"))).rejects.toThrow();
      await expect(bind(catalog, reads("secret"))).rejects.toThrow();
    }),
  ).toBe(2);
});

it("hands out a kept binding no caller can change", async () => {
  const catalog = recording({ orders: ["customer"] });
  const output = await bind(catalog, reads("customer"));
  expect(output).toBeDefined();
  expect(() => {
    (output?.segments as unknown[]).push({ columns: [] });
  }).toThrow(TypeError);
  expect(() => {
    (output?.segments[0]?.columns as (string | null)[]).push("secret");
  }).toThrow(TypeError);
  expect(() => {
    (output?.segments[0] as { open?: string }).open = "orders";
  }).toThrow(TypeError);
  expect(await bind(catalog, reads("customer"))).toEqual(output);
});

it("never keeps a binding above BIND_MAX_BYTES", async () => {
  const columns = Array.from({ length: 1500 }, (_, n) => `column_${String(n)}`);
  const catalog = recording({ orders: columns });
  const plan = `select ${columns.map((column) => `"orders"."${column}"`).join(", ")} from marts.orders "orders"`;
  const kept = planBinds().values;
  expect(
    await bindsDuring(async () => {
      await bind(catalog, plan);
      await bind(catalog, plan);
    }),
  ).toBe(2);
  expect(planBinds().values).toBe(kept);
  // 1,500 outputs at 64 bytes a slot at least are above the limit.
  expect(1500 * 64).toBeGreaterThan(BIND_MAX_BYTES);
});

// A name the two warehouses read differently is the query's fault and fails on
// every retry, so the answer is a 400 that names it. It stays refused.
it.each([
  ["tenureMonths", "tenure_months"],
  ["hasAccess", "has_access"],
  ["ARPUByMonth", "arpu_by_month"],
  ["Phone", "phone"],
])("refuses an output named %s as the query's fault", async (name, lower) => {
  const catalog = recording({ orders: ["customer"] });
  const plan = `select "orders"."customer" as "${name}" from marts.orders "orders"`;
  for (let asked = 0; asked < 2; asked++)
    await expect(bind(catalog, plan)).rejects.toMatchObject({
      status: 400,
      code: "invalid_query",
      retryAfter: undefined,
      message: `The query names a column ${name}. Write it in lower case with underscores: ${lower}.`,
      field: name,
      value: name,
      suggestion: expect.stringContaining(lower) as string,
    });
  expect(await bind(catalog, plan.replace(name, lower))).toBeDefined();
});

it("refuses every other name the warehouses read differently, without inventing a spelling", async () => {
  const catalog = recording({ orders: ["customer"] });
  for (const [plan, name] of [
    ['select o.customer as "ſid" from marts.orders o', "ſid"],
    ['select o.customer as "Kr. Total" from marts.orders o', "Kr. Total"],
    ['select "O".customer as x from marts.orders "O"', "O"],
    ['select o.customer as x from marts."ORDERS" o', "ORDERS"],
  ] as const)
    await expect(bind(catalog, plan)).rejects.toMatchObject({
      status: 400,
      field: name,
    });
  await expect(
    bind(catalog, 'select o.customer as "Kr. Total" from marts.orders o'),
  ).rejects.toMatchObject({
    message:
      "The query names a column Kr. Total. Write it in lower case with underscores.",
  });
  await expect(
    bind(catalog, 'select o.customer as "X\n# Heading" from marts.orders o'),
  ).rejects.toMatchObject({ status: 400, value: "X # Heading" });
});

it("keeps the answer of a column the record does not list and of another shape", async () => {
  const catalog = recording({ orders: ["customer"] });
  await expect(bind(catalog, reads("secret"))).rejects.toMatchObject({
    status: 503,
    field: "orders.secret",
  });
  await expect(
    bind(catalog, "select o.customer as x from marts.orders o for update"),
  ).rejects.toMatchObject({ status: 503, field: "aql" });
});

const db = new pg.Pool({ connectionString: roleUrl("migrator") });
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
afterAll(() => Promise.all([db.end(), api.end()]));

it("never serves a binding across a publish or a rollback", async () => {
  const plan =
    'select "binds_mart"."customer" as c from marts.binds_mart "binds_mart"';
  const first = await serveFlaggedRun(
    db,
    {},
    {
      catalogColumns: false,
      columns: { "dbt_column:binds_mart.customer": { tags: [] } },
    },
  );
  const read = createPlacementReader(api);
  const catalogOf = async () => read("orders", await readRunsInForce(api));
  let second: Awaited<ReturnType<typeof serveFlaggedRun>> | undefined;
  const rollback = randomUUID();
  try {
    const before = await catalogOf();
    expect(await bindsDuring(() => bind(before, plan))).toBe(1);
    const again = await catalogOf();
    expect(again).toBe(before);
    expect(await bindsDuring(() => bind(again, plan))).toBe(0);

    // A publish whose lineage record does not list the column: the plan the
    // last generation bound is refused under the new one.
    second = await serveFlaggedRun(
      db,
      {},
      {
        catalogColumns: false,
        columns: { "dbt_column:binds_mart.total": { tags: [] } },
      },
    );
    const published = await catalogOf();
    expect(published).not.toBe(before);
    await expect(bind(published, plan)).rejects.toMatchObject({
      status: 503,
      field: "binds_mart.customer",
    });

    // A rollback to the first generation, as the runner records one: a
    // passed rollback step naming the run it went back to. Its catalog is
    // neither the published one nor the first generation's own, binds by the
    // first generation's record again, and was given no kept refusal.
    await db.query(
      "insert into run (id, job, trigger, git_sha, status) values ($1, 'rollback', 'manual', 'plan-binds-test', 'passed')",
      [rollback],
    );
    await db.query(
      "insert into run_step (run_id, name, kind, started_at, wall_ms, status, detail) values ($1, 'rollback', 'rollback', clock_timestamp(), 1, 'passed', $2::jsonb)",
      [rollback, JSON.stringify({ run_id: first.run })],
    );
    const rolledBack = await catalogOf();
    expect(rolledBack).not.toBe(published);
    expect(rolledBack).not.toBe(before);
    expect(rolledBack.recorded?.run).toBe(first.run);
    expect(
      await bindsDuring(async () => {
        expect(await bind(rolledBack, plan)).toBeDefined();
      }),
    ).toBe(1);
  } finally {
    await db.query("delete from run where id = $1", [rollback]);
    await second?.drop();
    await first.drop();
  }
});
