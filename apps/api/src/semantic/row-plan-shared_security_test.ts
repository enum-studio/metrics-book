import { expect, it } from "vitest";
import { verifyRowPlan } from "./row-plan.js";

// Budget plans and actuals share conformed dimensions. The verifier proves a
// country rule on a plan only when every table in the plan reaches the
// country dimension through a declared relationship. A plan that also joins
// the calendar, another dimension or a second aggregate stays refused until a
// reviewed verifier change proves those shapes.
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
  {
    from_table: "marts.plans",
    from_column: "country",
    to_table: "marts.countries",
    to_column: "country",
  },
  {
    from_table: "marts.plans",
    from_column: "day",
    to_table: "marts.dates",
    to_column: "day",
  },
  {
    from_table: "marts.plans",
    from_column: "channel",
    to_table: "marts.channels",
    to_column: "channel",
  },
  {
    from_table: "marts.dates",
    from_column: "day",
    to_table: "marts.cohorts",
    to_column: "day",
  },
];
const scoped =
  "from marts.plans p left join marts.countries c on p.country=c.country";
const actual =
  "select c.country as country,sum(o.amount) as actual from marts.orders o left join marts.countries c on o.country=c.country where c.country='DK' group by c.country";
const plan = `select c.country as country,sum(p.amount) as plan ${scoped} where c.country='DK' group by c.country`;
const combined = (left: string, right: string) =>
  `with actuals as (${left}), plans as (${right}) select coalesce(a.country,p.country) as country,a.actual,p.plan from actuals a full outer join plans p on a.country=p.country`;

it("proves a country-scoped plan whose every table reaches the country dimension", async () => {
  for (const sql of [
    `select sum(p.amount) ${scoped} where c.country='DK'`,
    `select c.country,sum(p.amount) ${scoped} where c.country='DK' group by c.country`,
    `select p.channel,sum(p.amount) ${scoped} where c.country='DK' and p.metric='orders' group by p.channel`,
    actual,
  ])
    await expect(verifyRowPlan(sql, [rule], joins)).resolves.toBeUndefined();
});

it("refuses a scoped plan that also joins the calendar or the channel dimension", async () => {
  for (const sql of [
    `select sum(p.amount) ${scoped} left join marts.dates d on p.day=d.day where c.country='DK' and d.day is not null`,
    `select ch.channel,sum(p.amount) ${scoped} left join marts.channels ch on p.channel=ch.channel where c.country='DK' group by ch.channel`,
    `select sum(d.secret) ${scoped} left join marts.dates d on p.day=d.day where c.country='DK'`,
    `select d.secret ${scoped} left join marts.dates d on p.day=d.day where c.country='DK'`,
    `select sum(h.amount) ${scoped} left join marts.dates d on p.day=d.day left join marts.cohorts h on d.day=h.day where c.country='DK'`,
    `select sum(other.amount) ${scoped} left join marts.plans other on other.country=c.country where c.country='DK'`,
    `select count(*) ${scoped} left join marts.plans other on other.country=c.country where c.country='DK'`,
    `select count(*) ${scoped} left join marts.dates d on p.day=d.day where c.country='DK' and d.secret=1`,
    `select count(*) ${scoped} left join marts.dates d on p.day=d.day where c.country='DK' group by d.secret`,
    `select p.amount ${scoped} left join marts.dates d on p.day=d.day where c.country='DK' order by d.secret`,
  ])
    await expect(verifyRowPlan(sql, [rule], joins)).rejects.toMatchObject({
      status: 403,
    });
});

it("refuses actual and plan aggregates combined in one plan, scoped or not", async () => {
  const unscoped = (sql: string) => sql.replace("where c.country='DK'", "");
  for (const sql of [
    combined(actual, plan),
    `with actuals as (${actual}), plans as (${plan}) select a.actual,p.plan from actuals a cross join plans p`,
    combined(actual, unscoped(plan)),
    combined(unscoped(actual), plan),
    combined(unscoped(actual), plan) + " where a.country='DK'",
    `with actuals as (${actual}) select a.actual from actuals a left join marts.plans p on a.country=p.country`,
    `with actuals as (${actual}) select (select sum(p.amount) from marts.plans p) from actuals a`,
    `with actuals as (${actual}) select pg_read_file(a.country) from actuals a`,
    `with recursive actuals as (${actual}) select a.actual from actuals a`,
    `with actuals as (${actual}) select a.missing from actuals a`,
    `with actuals as (${actual}), actuals as (${actual}) select a.actual from actuals a`,
    `with actuals as (${actual}) select a.actual from marts.actuals a`,
  ])
    await expect(verifyRowPlan(sql, [rule], joins)).rejects.toMatchObject({
      status: 403,
    });
});

it("refuses a plan that proves one rule but not a second", async () => {
  const channels = {
    field: "channels.channel",
    attribute: "channels",
    table: "marts.channels",
    column: "channel",
    values: ["web"],
  };
  await expect(
    verifyRowPlan(
      `select sum(p.amount) ${scoped} where c.country='DK'`,
      [rule, channels],
      joins,
    ),
  ).rejects.toMatchObject({ status: 403 });
});
