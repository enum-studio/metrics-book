import { expect, it } from "vitest";
import { boundPlan } from "./query-masking.js";

type Catalog = Parameters<typeof boundPlan>[0];

/** A catalog whose served run recorded `columns` and locked `locked`. */
const recording = (
  columns: Record<string, string[]>,
  locked: string[] = [],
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
    },
    served: new Map(),
    models: new Map(),
  }) as unknown as Catalog;

const reads = (column: string, relation = "orders") =>
  `select "${relation}"."${column}" as c from marts.${relation} "${relation}"`;

const bind = (catalog: Catalog, sql: string) => boundPlan(catalog, sql);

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

it("judges a kept binding by the locks of its own catalog", async () => {
  const sql = reads("is_test", "visits");
  await expect(bind(recording(visits), sql)).resolves.toBeDefined();
  await expect(bind(locked, sql)).rejects.toMatchObject(refusal);
});
