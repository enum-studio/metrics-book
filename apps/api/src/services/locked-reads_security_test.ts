import { expect, it } from "vitest";
import { dbtColumnFlags } from "./lineage-flags.js";
import { lineageFlags, nameRefusal } from "./lineage-untagged.js";
import { boundPlan } from "./query-masking.js";

type Catalog = Parameters<typeof boundPlan>[0];

/**
 * A catalog whose served run recorded `columns`, served each model under its
 * name in `served`, its own by default, and locked `locked`.
 */
const recording = (
  columns: Record<string, string[]>,
  locked: string[] = [],
  {
    carried = true,
    served = Object.fromEntries(
      Object.keys(columns).map((model) => [model, model]),
    ),
    unrelated = false,
  }: {
    carried?: boolean;
    served?: Record<string, string>;
    unrelated?: boolean;
  } = {},
): Catalog =>
  ({
    lineage: new Map(
      locked.map((column) => [
        column.slice(column.indexOf(".") + 1),
        [
          {
            column,
            tag: "pii",
            code: "policy_tags.lineage_untagged",
            origin: "raw.id",
            suggestion: "Tag it.",
            relations: [],
            carried,
          },
        ],
      ]),
    ),
    recorded: {
      run: "run_1",
      relations: new Set(Object.keys(columns)),
      columns: new Map(
        Object.entries(columns).map(([mart, names]) => [mart, new Set(names)]),
      ),
      unrelated,
    },
    served: new Map(
      Object.entries(served).map(([name, model]) => [name, new Set([model])]),
    ),
    models: new Map(),
  }) as unknown as Catalog;

const reads = (column: string, relation = "orders") =>
  `select "${relation}"."${column}" as c from marts.${relation} "${relation}"`;

// Refused as it answers a reader who sees every model, so each case below
// checks which column refused it.
const bind = (catalog: Catalog, sql: string) =>
  boundPlan(catalog, sql).catch(async (error: unknown) => {
    throw await nameRefusal(error, () =>
      Promise.resolve({ shows: () => true, namesHidden: () => false }),
    );
  });

// A lock is on one model's column. A plan whose every reference binds is
// judged by the model each one reads, and any other by the column's name.
const visits = { visits: ["id", "is_test"], orders: ["id", "is_test"] };
const locked = recording(visits, ["visits.is_test"]);
const refusal = {
  code: "policy_tags.lineage_untagged",
  field: "visits.is_test",
};

it("answers another model's column of a locked column's name", async () => {
  for (const sql of [
    reads("is_test"),
    'select o."is_test" from marts.orders o where not o.is_test order by 1',
    'with v as (select "visits"."id" as i from marts.visits "visits") select o.is_test, v.i from marts.orders o join v on v.i = o.id',
    "select v.id, o.is_test from marts.visits v join marts.orders o on o.id = v.id",
  ])
    await expect(bind(locked, sql), sql).resolves.toBeDefined();
});

it("refuses a locked column wherever a plan reads it", async () => {
  for (const sql of [
    reads("is_test", "visits"),
    "select v.id from marts.visits v where not v.is_test",
    "select count(*) filter (where v.is_test) from marts.visits v",
    "select v.id from marts.visits v order by v.is_test",
    "select is_test from marts.visits",
    "select o.id from marts.orders o join marts.visits v on v.is_test and v.id = o.id",
    // A CTE, a subquery and a correlated name each read it where they stand.
    "with c as (select v.is_test as x from marts.visits v) select c.x from c",
    "with c as (select v.is_test as x from marts.visits v) select o.id from marts.orders o",
    "select s.x from (select v.is_test as x from marts.visits v) s",
    "select v.id from marts.visits v where exists (select 1 from marts.orders o where v.is_test)",
    // A model served under another name is still that model.
    "select orders.is_test from marts.visits orders",
  ])
    await expect(bind(locked, sql), sql).rejects.toMatchObject(refusal);
});

it("refuses by name where it cannot tell which model a plan reads", async () => {
  for (const sql of [
    // A star may return a column no record lists.
    "select * from marts.orders",
    "select c.id from (select * from marts.orders) c",
    "select * from marts.visits",
    "select is_test from marts.orders, marts.visits",
    "select o.is_test from other.orders o",
    "select o.is_test from marts.unknown o",
    "select j.is_test from (marts.orders o join marts.visits v on v.id = o.id) j",
    "select md5(o.is_test) from marts.orders o",
    "select o.is_test from marts.orders o join marts.visits v using (id)",
    "not a plan",
  ])
    await expect(bind(locked, sql), sql).rejects.toMatchObject(refusal);
});

it("refuses a name DuckDB and Postgres bind to different sources", async () => {
  for (const sql of [
    // Inside a subquery, or in ON, DuckDB reads the FROM items before it and
    // Postgres the outer select: here orders on one and visits on the other.
    "select (select s.v from marts.orders o, (select o.is_test as v) s limit 1) as x from marts.visits o",
    "select o.id from marts.visits o where exists (select 1 from marts.orders o, (select 1 as k) a join (select 1 as j) b on o.is_test = 'x')",
  ])
    await expect(bind(locked, sql), sql).rejects.toMatchObject(refusal);
  // With no source called o further out, Postgres refuses the plan, so only
  // what DuckDB reads counts: the lock on visits.is_test, not its id.
  const join = (column: string) =>
    `select count(*) as n from marts.visits o, (select 1 as k) a join (select 1 as j) b on a.k = b.j and o.${column} = 'x'`;
  await expect(bind(locked, join("id"))).resolves.toBeDefined();
  await expect(bind(locked, join("is_test"))).rejects.toMatchObject(refusal);
});

it("counts a lock the lineage step did not carry down in every model of its name", async () => {
  // dim.email is tagged and reads stg.email, which is not. orders.email reads
  // stg.email too, and nothing flags it: only the name is left to judge by.
  const upstream = recording(
    { stg: ["email"], orders: ["id", "email"] },
    ["stg.email"],
    { carried: false },
  );
  await expect(bind(upstream, reads("email"))).rejects.toMatchObject({
    field: "stg.email",
  });
  await expect(bind(upstream, reads("id"))).resolves.toBeDefined();
});

it("keeps the locks of both runs while a switch is pending", async () => {
  // The served run locks stg.email by name; the pending one, for stg alone.
  const flag = (carried?: string) => ({
    nodeId: "dbt_column:stg.email",
    column: "stg.email",
    flags: lineageFlags("stg.email", ["pii"], { pii: { carried } }),
  });
  for (const runs of [
    [flag(), flag("down")],
    [flag("down"), flag()],
  ]) {
    const both = recording({ stg: ["email"], fct: ["email"] });
    both.lineage.set("email", dbtColumnFlags(runs).get("stg.email") ?? []);
    await expect(bind(both, reads("email", "fct"))).rejects.toMatchObject({
      field: "stg.email",
    });
  }
});

it("reads a relation as the model it is served as, and by name where no run says", async () => {
  const models = { dim_visits: ["id", "is_test"], visits: ["id", "is_test"] };
  const sql = "select v.is_test from marts.visits v";
  const served = { visits: "dim_visits" };
  for (const catalog of [
    recording(models, ["dim_visits.is_test"], { served }),
    // Recorded before the lineage step kept relations.
    recording(models, ["dim_visits.is_test"], { served: {}, unrelated: true }),
  ])
    await expect(bind(catalog, sql)).rejects.toMatchObject({
      field: "dim_visits.is_test",
    });
});

it("judges a kept binding by the locks of its own catalog", async () => {
  const sql = reads("is_test", "visits");
  await expect(bind(recording(visits), sql)).resolves.toBeDefined();
  await expect(bind(locked, sql)).rejects.toMatchObject(refusal);
});
