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
