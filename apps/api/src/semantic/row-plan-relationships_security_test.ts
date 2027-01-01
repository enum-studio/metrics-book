import { expect, it } from "vitest";
import { verifyRowPlan } from "./row-plan.js";

// A project may declare an interval-overlap join (many_to_many with a match
// condition) or a composite-key join in AML. The catalog lists neither as a
// row join (docs/decisions/row_permissions.md: only declared many-to-one
// equality joins), so a plan that reaches a table through one stays refused.
const rule = {
  field: "countries.country",
  attribute: "markets",
  table: "marts.countries",
  column: "country",
  values: ["DK"],
};
const joins = [
  {
    from_table: "marts.orders",
    from_column: "country",
    to_table: "marts.countries",
    to_column: "country",
  },
];
const scoped =
  "from marts.orders o left join marts.countries c on o.country=c.country";

it("proves a plan that reaches the country dimension by its declared equality join", async () => {
  await expect(
    verifyRowPlan(
      `select count(*) ${scoped} where c.country='DK'`,
      [rule],
      joins,
    ),
  ).resolves.toBeUndefined();
});

it("refuses a plan that reaches a table through an interval-overlap or a composite-key join", async () => {
  for (const sql of [
    `select sum(r.rate) ${scoped} left join marts.rates r on o.order_date>=r.valid_from and o.order_date<r.valid_to where c.country='DK'`,
    `select count(*) ${scoped} left join marts.rates r on o.order_date>=r.valid_from where c.country='DK'`,
    `select count(*) ${scoped} left join marts.shipments s on o.order_id=s.order_id and o.warehouse_id=s.warehouse_id where c.country='DK'`,
    `select count(*) ${scoped} left join marts.shipments s on o.order_id=s.order_id where c.country='DK'`,
  ])
    await expect(verifyRowPlan(sql, [rule], joins)).rejects.toMatchObject({
      status: 403,
    });
});

/** anfra's week grain, as it compiles it: back to the week's first day. */
const week = (day: string, of = day) =>
  `cast(${day} as date) + ((-mod(cast(extract(dow from ${of}) as integer) - 1 + 7, 7)) * interval '1' day)`;

it("proves a number by week, and still needs the rule on every table it reads", async () => {
  const by = `${week("o.order_date")} as period, count(*)`;
  await expect(
    verifyRowPlan(
      `select ${by} ${scoped} where c.country='DK' group by 1 order by 1`,
      [rule],
      joins,
    ),
  ).resolves.toBeUndefined();
  for (const sql of [
    `select ${by} ${scoped} group by 1`,
    `select ${by} ${scoped} where c.country='SE' group by 1`,
    `select ${by} ${scoped} where c.country='DK' or extract(dow from o.order_date)=1 group by 1`,
    `select ${by} ${scoped} where mod(c.country,1)='DK' group by 1`,
    `select ${by} ${scoped} left join marts.orders other on other.order_date=o.order_date where c.country='DK' group by 1`,
  ])
    await expect(verifyRowPlan(sql, [rule], joins), sql).rejects.toMatchObject({
      status: 403,
    });
});

it("takes the week's own words and nothing else beside them", async () => {
  for (const column of [
    week("o.order_date", "(select max(order_date) from marts.orders)"),
    week("o.order_date", "x.order_date"),
    "extract(epoch from o.order_date)",
    "extract(year from o.order_date)",
    "pg_catalog.extract('dow', o.order_date)",
    "other.extract('dow', o.order_date)",
    "other.mod(o.order_id, 7)",
    "pg_catalog.pg_read_file('x')",
    "cast(o.order_id as varchar(1))",
    "cast(o.order_id as numeric(4, 1))",
    "mod((select count(*) from marts.orders), 7)",
    "mod(o.order_id, 7) over ()",
    "date_part('dow', o.order_date)",
    `o.order_id::"interval"((select 1))`,
    `o.order_id::"interval"(pg_sleep(1))`,
    "o.order_id::interval day[]",
  ])
    await expect(
      verifyRowPlan(
        `select ${column} as x ${scoped} where c.country='DK'`,
        [rule],
        joins,
      ),
      column,
    ).rejects.toMatchObject({ status: 403 });
});
