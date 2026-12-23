import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type AnfraFixture,
  startPostgresWarehouseAnfraFixture,
  warmAnfraFixture,
} from "../../test/anfra-fixture.js";
import { roleUrl, superuserUrl } from "../../test/database.js";
import { MASKS, tagPolicy, type TagPolicy } from "../services/masking.js";
import {
  bindPlan,
  planNames,
  type PlanTags,
  verifyMaskedPlan,
} from "./masked-plan.js";

// Spec decision 4: a column carrying a tag the caller may not unmask may be an
// output value, a breakdown under sha256 or sha256_number, or inside an
// aggregate its tag allows. Everything else is refused before rows exist.
const orders = "fct_orders_base__orders";
const lines = "fct_orders_base__order_lines";
const from = `from marts.${orders} "${orders}"`;
const customer = `"${orders}"."customer_id"`;
const total = `"${orders}"."order_total_incl_vat_eur"`;
const order = `"${orders}"."order_id"`;
const date = `"${orders}"."order_created_date"`;

// Real plans from the anfra fixture, keyed by what they do with the field.
const aql = {
  output: `explore { dimensions { c: ${orders}.customer_id } }`,
  count: `explore { dimensions { k: ${orders}.shipping_country_code } measures { n: count(${orders}.customer_id) } }`,
  count_distinct: `explore { dimensions { k: ${orders}.shipping_country_code } measures { n: count_distinct(${orders}.customer_id) } }`,
  sum: `explore { dimensions { k: ${orders}.shipping_country_code } measures { n: sum(${orders}.order_total_incl_vat_eur) } }`,
  avg: `explore { dimensions { k: ${orders}.shipping_country_code } measures { n: avg(${orders}.order_total_incl_vat_eur) } }`,
  min: `explore { dimensions { k: ${orders}.shipping_country_code } measures { n: min(${orders}.customer_id) } }`,
  max: `explore { dimensions { k: ${orders}.shipping_country_code } measures { n: max(${orders}.order_total_incl_vat_eur) } }`,
  where: `explore { dimensions { k: ${orders}.shipping_country_code } measures { n: count(${orders}.order_id) } filters { ${orders}.customer_id == '1' } }`,
  measure_filter: `explore { dimensions { k: ${orders}.shipping_country_code } measures { n: count(${orders}.customer_id) } filters { n > 3 } }`,
  measure_sort: `explore { dimensions { k: ${orders}.shipping_country_code } measures { n: count(${orders}.customer_id) } sorts { n desc } }`,
  order: `explore { dimensions { c: ${orders}.customer_id } sorts { c desc } }`,
  join: `explore { dimensions { k: ${orders}.shipping_country_code } measures { q: sum(${lines}.quantity) } }`,
  ctes: `explore { dimensions { k: ${orders}.shipping_country_code } measures { n: count_distinct(${orders}.customer_id), q: sum(${lines}.quantity) } }`,
  // anfra compiles max_by and min_by to DuckDB's MAX_BY(value, key).
  pick_value_aql: `explore { measures { c: max_by(${orders}.customer_id, ${orders}.order_created_date) } }`,
  pick_key_aql: `explore { dimensions { k: ${orders}.shipping_country_code } measures { c: ${orders}.order_id | min_by(${orders}.order_total_incl_vat_eur) } }`,
} as const;
// Shapes AQL does not write, as the row-plan tests write them.
const written = {
  having: `select "${orders}"."shipping_country_code" as k, count(${customer}) as n ${from} group by 1 having count(${customer}) > 3`,
  window: `select "${orders}"."shipping_country_code" as k, count(*) over (partition by ${customer}) as n ${from}`,
  window_aggregate: `select sum(${total}) over () as n ${from}`,
  // A partition or a frame's order on a masked value, or on a predicate over one.
  window_partition_predicate: `select count(*) over (partition by ${customer} = '1') as n ${from}`,
  window_frame_order: `select count(*) over (order by ${customer} rows between 1 preceding and current row) as n ${from}`,
  case: `select case when ${customer} = '1' then 'a' else 'b' end as c ${from}`,
  cast: `select cast(${customer} as text) as c ${from}`,
  cast_aggregate: `select count(cast(${customer} as text)) as n ${from}`,
  join_on: `select count(*) as n from marts.${lines} l join marts.${orders} o on l.order_id = o.customer_id`,
  star: `select * ${from}`,
  subquery_filter: `select count(*) as n ${from} where "${orders}"."order_id" in (select o.order_id from marts.${orders} o where o.customer_id = '1')`,
  group_expression: `select lower(${customer}) as c ${from} group by lower(${customer})`,
  // AQL's max_by and min_by, as DuckDB plans them: max_by(value, key).
  pick_value: `select max_by(${customer}, ${date}) as c ${from}`,
  pick_value_min: `select min_by(${customer}, ${date}) as c ${from}`,
  pick_key: `select max_by(${order}, ${total}) as c ${from}`,
  pick_key_min: `select min_by(${order}, ${customer}) as c ${from}`,
  pick_key_arg_max: `select arg_max(${order}, ${total}) as c ${from}`,
  pick_key_arg_min: `select arg_min(${order}, ${total}) as c ${from}`,
  pick_by_count: `select max_by(k, n) as c from (select "${orders}"."shipping_country_code" as k, count(${customer}) as n ${from} group by 1) s`,
  pick_of_count: `select max_by(n, k) as c from (select "${orders}"."shipping_country_code" as k, count(${customer}) as n ${from} group by 1) s`,
  // A tie on a constant key is broken by the call's own ORDER BY.
  pick_ordered_by_count: `select max_by(k, 1 order by n) as c from (select "${orders}"."shipping_country_code" as k, count(${customer}) as n ${from} group by 1) s`,
  pick_filtered_by_count: `select max_by(k, k) filter (where n > 5) as c from (select "${orders}"."shipping_country_code" as k, count(${customer}) as n ${from} group by 1) s`,
} as const;
type Case = keyof typeof aql | keyof typeof written;
const sql = new Map<Case, string>();

beforeAll(async () => {
  const { engine } = await warmAnfraFixture();
  for (const [name, text] of Object.entries(aql))
    sql.set(
      name as Case,
      (await engine.compile({ dataset: "ecommerce_sales", aql: text })).sql,
    );
  for (const [name, text] of Object.entries(written))
    sql.set(name as Case, text);
}, 180_000);

// The join plan tags the orders key it joins on; every other plan the
// customer and the order total.
const tagged = (policy: TagPolicy | undefined, key = false): PlanTags => {
  const tag = policy?.tag ?? "pii";
  const columns = new Map(
    key
      ? [["order_id", [tag]]]
      : [
          ["customer_id", [tag]],
          ["order_total_incl_vat_eur", [tag]],
        ],
  );
  return {
    table: (relation) =>
      relation.name === orders
        ? columns
        : relation.name === lines
          ? new Map()
          : undefined,
    byName: columns,
    masked: new Map(policy ? [[policy.tag, policy]] : []),
  };
};
const check = (name: Case, policy: TagPolicy | undefined) =>
  verifyMaskedPlan(sql.get(name) ?? "", tagged(policy, name === "join"));

type Outcome =
  "pass" | "masked_field_filter" | "masked_field_use" | "masked_field_denied";
function expected(name: Case, policy: TagPolicy): Outcome {
  if (policy.mask === "deny") return "masked_field_denied";
  const groupable = policy.mask === "sha256" || policy.mask === "sha256_number";
  const count = policy.aggregates !== "deny";
  const all = policy.aggregates === "allowed";
  switch (name) {
    case "output":
      return groupable ? "pass" : "masked_field_use";
    case "count":
    case "count_distinct":
    case "ctes":
      return count ? "pass" : "masked_field_use";
    case "sum":
    case "avg":
    case "min":
    case "max":
      return all ? "pass" : "masked_field_use";
    case "where":
    case "subquery_filter":
      return "masked_field_filter";
    // Both also count the field in the select list, which deny refuses first.
    // An `allowed` aggregate may be filtered on: it runs on real values.
    case "measure_filter":
    case "having":
    case "pick_filtered_by_count":
      return all ? "pass" : count ? "masked_field_filter" : "masked_field_use";
    // A sort orders the rows by the real count, which count_only hides.
    // Picking a row by that count is a sort.
    case "measure_sort":
    case "pick_by_count":
    case "pick_ordered_by_count":
      return all ? "pass" : "masked_field_use";
    // One group's count, picked by an unmasked key.
    case "pick_of_count":
      return count ? "pass" : "masked_field_use";
    default:
      return "masked_field_use";
  }
}

const policies = MASKS.flatMap((mask) =>
  (["allowed", "count_only", "deny"] as const).map((aggregates) =>
    tagPolicy("pii", "Identifies or contacts a single person.", {
      mask,
      aggregates,
      round_step: 10,
    }),
  ),
);

describe.each(policies)(
  "a column masked with $mask and aggregates $aggregates",
  (policy) => {
    it.each([...Object.keys(aql), ...Object.keys(written)] as Case[])(
      "%s",
      async (name) => {
        const outcome = expected(name, policy);
        const checked = check(name, policy);
        if (outcome === "pass") await expect(checked).resolves.toBeDefined();
        else
          await expect(checked).rejects.toMatchObject({
            status: 403,
            code: outcome,
            ...(name !== "star"
              ? {
                  field: expect.stringMatching(
                    /customer_id|order_total|order_id/,
                  ) as unknown,
                }
              : {}),
          });
      },
    );
  },
);

describe("max_by and min_by over unmasked fields", () => {
  // The metric shape of a real project: the value at the period's end, as
  // anfra compiles it, then as DuckDB names the same calls.
  const compiled = [
    `explore { measures { v: max_by(${orders}.order_id, ${orders}.order_created_date) } }`,
    `explore { dimensions { c: ${orders}.channel } measures { v: ${orders} | group(${orders}.order_created_date) | select(${orders}.order_created_date, n: count(${orders}.order_id)) | max_by(n, order_created_date) } }`,
  ];
  const plans: string[] = [];
  beforeAll(async () => {
    const { engine } = await warmAnfraFixture();
    for (const text of compiled)
      plans.push(
        (await engine.compile({ dataset: "ecommerce_sales", aql: text })).sql,
      );
  }, 180_000);
  it.each(policies)(
    "pass as anfra compiles them while $mask with aggregates $aggregates is masked on other columns",
    async (policy) => {
      expect(plans).toHaveLength(compiled.length);
      for (const plan of plans) {
        expect(plan).toMatch(/MAX_BY\(/);
        const outputs = await verifyMaskedPlan(plan, tagged(policy));
        expect(outputs.every((each) => each.masked.length === 0)).toBe(true);
      }
    },
  );
  const picks = [
    `select max_by(${order}, ${date}) as c ${from}`,
    `select "${orders}"."shipping_country_code" as k, min_by(${order}, ${date}) as c ${from} group by 1`,
    `select arg_max(${order}, ${date}) as c, arg_min(${order}, ${date}) as d ${from}`,
  ];
  it.each(policies)(
    "pass while $mask with aggregates $aggregates is masked on other columns",
    async (policy) => {
      for (const text of picks)
        await expect(verifyMaskedPlan(text, tagged(policy))).resolves.toEqual([
          expect.objectContaining({ masked: [] }) as unknown,
          ...(text.includes(" as d ") || text.includes(" as k,")
            ? [expect.objectContaining({ masked: [] }) as unknown]
            : []),
        ]);
    },
  );
});

describe("a name over 63 bytes", () => {
  // libpg-query cuts it to 63 bytes and DuckDB reads it whole. A metric of a
  // real project was named with more than 63: its plan labels the answer with it.
  const long =
    "average_order_value_per_returning_customer_as_invoiced_incl_vat_eur";
  const cut = long.slice(0, 63);
  const sha = tagPolicy("pii", "Identifies a person.", {
    mask: "sha256",
    aggregates: "count_only",
  });
  it("is read as a lone label of the outermost select, cut as libpg-query cuts it", async () => {
    for (const text of [
      `with t as (select count(${customer}) as n ${from}) select (t.n / 12) as "${long}" from t`,
      `select count(${customer}) as ${long}, count(${order}) as n ${from}`,
    ]) {
      const names = await planNames(text);
      expect(names.unbindable).toBeUndefined();
      expect(names.tree).toBeDefined();
      const outputs = await verifyMaskedPlan(text, tagged(sha));
      expect(outputs[0]).toMatchObject({ name: cut, masked: [] });
    }
    // The label holds the masked value itself: it is masked, under the cut name.
    await expect(
      verifyMaskedPlan(`select ${customer} as "${long}" ${from}`, tagged(sha)),
    ).resolves.toEqual([
      expect.objectContaining({ name: cut, masked: ["pii"] }),
    ]);
  });
  it("refuses it anywhere else, and a label another name shares", async () => {
    for (const text of [
      // A sort names the label again: DuckDB may bind it elsewhere.
      `select count(${customer}) as "${long}" ${from} order by "${long}"`,
      // A column of the cut name would be read in its place.
      `select "${orders}"."${cut}" as "${long}" ${from}`,
      `select 1 as "${long}", 2 as "${cut}zz" ${from}`,
      `select count(${customer}) as "${long}" ${from} where 'x' <> '${cut}'`,
      // Not a label of the outermost select.
      `select "${orders}"."${long}" as v ${from}`,
      `with c as (select ${customer} as "${long}" ${from}) select c."${long}" as v from c`,
      `select v from (select ${customer} as "${long}" ${from}) s(v)`,
      `select sum("${long}"."order_total_incl_vat_eur") as v from marts.${orders} "${long}"`,
      `select 1 as "${long}" ${from} union all select 2 ${from}`,
    ]) {
      const names = await planNames(text);
      expect(names.unbindable, text).toBe("a name over 63 bytes");
      expect(names.tree, text).toBeUndefined();
      await expect(
        verifyMaskedPlan(text, tagged(sha)),
        text,
      ).rejects.toMatchObject({
        code: "masked_field_use",
        suggestion: "Use names of at most 63 bytes.",
      });
    }
  });
});

describe("the checker", () => {
  const sha = tagPolicy("pii", "Identifies a person.", {
    mask: "sha256",
    aggregates: "count_only",
  });
  it("reads an unknown mask or aggregates value as deny", async () => {
    for (const attrs of [
      { mask: "hash", aggregates: "allowed" },
      { mask: "round", aggregates: "allowed" },
    ])
      for (const name of ["output", "count", "sum"] as const)
        await expect(
          check(name, tagPolicy("pii", "Identifies a person.", attrs)),
        ).rejects.toMatchObject({ code: "masked_field_denied" });
    await expect(
      check(
        "count",
        tagPolicy("pii", null, { mask: "sha256", aggregates: "masked" }),
      ),
    ).rejects.toMatchObject({ code: "masked_field_use" });
  });
  it("names the masked output column and the aggregates behind every column", async () => {
    await expect(check("output", sha)).resolves.toEqual([
      {
        name: "c",
        masked: ["pii"],
        aggregates: [],
        aggregated: [],
        reads: [`${orders}.customer_id`],
        yearKey: false,
        computed: false,
      },
    ]);
    // The outer MAX over each CTE's aggregate carries the inner function only.
    await expect(check("ctes", sha)).resolves.toEqual([
      {
        name: "k",
        masked: [],
        aggregates: [],
        aggregated: [],
        reads: [`${orders}.shipping_country_code`],
        yearKey: false,
        computed: false,
      },
      {
        name: "n",
        masked: [],
        aggregates: ["count"],
        aggregated: ["pii"],
        reads: [`${orders}.customer_id`],
        yearKey: false,
        computed: true,
        // anfra keeps the rows that hold one of the two, so it must be shown.
        kept: true,
      },
      {
        name: "q",
        masked: [],
        aggregates: ["sum"],
        aggregated: [],
        reads: [`${lines}.quantity`],
        yearKey: false,
        computed: true,
      },
    ]);
  });
  it("says which output an aggregate or window made, through a CTE and around it", async () => {
    const from = `from ${orders} as o`;
    const made: [string, boolean][] = [
      [`select o.order_id as c ${from}`, false],
      [`select upper(o.shipping_country_code) as c ${from}`, false],
      [
        `select date_trunc('month', cast(o.order_created_date as timestamp)) as c ${from}`,
        false,
      ],
      [`select sum(o.order_total) * 2 as c ${from}`, true],
      [
        `select percentile_cont(0.5) within group (order by o.order_total) as c ${from}`,
        true,
      ],
      [`select coalesce(median(o.order_total), 0) as c ${from}`, true],
      [`select stddev(o.order_total) as c ${from}`, true],
      [
        `select lag(o.order_total) over (order by o.order_id) as c ${from}`,
        true,
      ],
      [
        `with a as (select median(o.order_total) as m ${from}) select a.m * 1 as c from a`,
        true,
      ],
      [
        `with a as (select median(o.order_total) as m ${from}) select max(a.m) as c from a`,
        true,
      ],
    ];
    for (const [text, computed] of made) {
      const [output] = await verifyMaskedPlan(text, tagged(sha));
      expect(output?.computed, text).toBe(computed);
    }
  });
  it("passes every plan when the caller may unmask the tag", async () => {
    for (const name of sql.keys())
      if (name !== "star")
        await expect(check(name, undefined)).resolves.toBeDefined();
  });
  it("carries the tag, its description and a suggestion that would pass", async () => {
    const refusal: unknown = await check("where", sha).catch(
      (error: unknown) => error,
    );
    expect(refusal).toMatchObject({
      code: "masked_field_filter",
      field: `${orders}.customer_id`,
      value: "pii",
      rule: expect.stringContaining("Identifies a person.") as unknown,
      suggestion: expect.stringContaining("Remove the filter") as unknown,
    });
    const sum: unknown = await check("sum", sha).catch(
      (error: unknown) => error,
    );
    expect(sum).toMatchObject({
      code: "masked_field_use",
      suggestion: expect.stringContaining("count") as unknown,
    });
  });
  it("refuses a plan it cannot read", async () => {
    for (const text of [
      `select ${customer} from marts.${orders} "${orders}"; select 1`,
      `select "${"e".repeat(64)}" ${from}`,
      `with recursive r as (select 1) select ${customer} ${from}`,
    ])
      await expect(verifyMaskedPlan(text, tagged(sha))).rejects.toMatchObject({
        status: 403,
        code: "masked_field_use",
      });
  });
  it("reads a relation the catalog cannot name by its column names", async () => {
    await expect(
      verifyMaskedPlan(
        `select x.customer_id from marts.unknown x where x.customer_id = '1'`,
        tagged(sha),
      ),
    ).rejects.toMatchObject({ code: "masked_field_filter" });
  });
});

// Fix 3a, from the security review's probes (S3a-H1 to H3, M3, L1): shapes
// that reached a masked value without the checker seeing it.
describe("the checker refuses every probe shape", () => {
  const sha = tagPolicy("pii", "Identifies a person.", {
    mask: "sha256",
    aggregates: "count_only",
  });
  const o = `marts.${orders} o`;
  const l = `marts.${lines} l`;
  const probes = {
    natural_join_constant: `select count(*) as n from ${o} natural join (select '1' as customer_id) g`,
    natural_join_table: `select count(*) as n from ${o} natural join ${l}`,
    union_constant: `select o.customer_id as c from ${o} union select '1'`,
    union_all_constant: `select o.customer_id as c from ${o} union all select 'guess@example.com'`,
    intersect_constant: `select o.customer_id as c from ${o} intersect select '1'`,
    except_constant: `select '1' as c except select o.customer_id from ${o}`,
    cte_union_oracle: `with g as (select 'guess' as customer_id) select o.customer_id from ${o} union all select customer_id from g`,
    union_of_unmasked: `select o.order_id as k from ${o} union select 1`,
    union_in_subquery: `select count(*) as n from ${o} where o.order_id in (select 1 union select 2)`,
    correlated_exists: `select count(*) as n from ${o} where exists (select 1 from ${l} where l.order_id = o.order_id and customer_id = '1')`,
    correlated_scalar: `select (select count(*) from ${l} where customer_id = '1') as n from ${o}`,
    lateral_filter: `select x.x from ${o}, lateral (select 1 as x from ${l} where customer_id = '1') x`,
    quoted_column: `select count(*) as n from ${o} where o."CUSTOMER_ID" = '1'`,
    duplicate_output: `select o.customer_id as c, o.order_id as c from ${o}`,
    duplicate_cte_column: `with x as (select o.customer_id as k, 1 as k from ${o}) select count(*) as n from x where x.k = '1'`,
    block_comment: `select o.customer_id /* c */ as c from ${o}`,
  } as const;
  it.each(Object.keys(probes) as (keyof typeof probes)[])(
    "%s",
    async (name) => {
      await expect(
        verifyMaskedPlan(probes[name], tagged(sha)),
      ).rejects.toMatchObject({
        status: 403,
        code: expect.stringMatching(/^masked_field_(use|filter)$/) as unknown,
      });
    },
  );
  it("still passes each shape when no tag is masked", async () => {
    for (const name of [
      "union_of_unmasked",
      "natural_join_table",
      "correlated_exists",
    ] as const)
      await expect(
        verifyMaskedPlan(probes[name], tagged(undefined)),
      ).resolves.toBeDefined();
  });
});

describe("a tag whose mask does not fit the column (S3a-H5)", () => {
  it("denies the column wherever it appears", async () => {
    const last4 = tagPolicy("salary", "Pay.", {
      mask: "last4",
      aggregates: "allowed",
    });
    const columns = new Map([["order_total_incl_vat_eur", ["salary"]]]);
    const tags: PlanTags = {
      table: (relation) => (relation.name === orders ? columns : undefined),
      byName: columns,
      masked: new Map([["salary", last4]]),
      unfit: (_relation, column) =>
        column === "order_total_incl_vat_eur" ? ["salary"] : [],
    };
    for (const text of [
      `select ${total} as t ${from}`,
      `select sum(${total}) as t ${from}`,
    ])
      await expect(verifyMaskedPlan(text, tags)).rejects.toMatchObject({
        code: "masked_field_denied",
        field: `${orders}.order_total_incl_vat_eur`,
        value: "salary",
      });
  });
});

describe("a year-masked date (G3a-M2)", () => {
  const year = tagPolicy("birth", "A person's birth date.", {
    mask: "year",
    aggregates: "count_only",
  });
  const date = `"${orders}"."order_created_date"`;
  const stamp = `"${orders}"."order_created_timestamp"`;
  const columns = new Map([
    ["order_created_date", ["birth"]],
    ["order_created_timestamp", ["birth"]],
  ]);
  const tags: PlanTags = {
    table: (relation) => (relation.name === orders ? columns : undefined),
    byName: columns,
    masked: new Map([["birth", year]]),
  };
  it("passes a breakdown by its year, which equals its mask", async () => {
    for (const text of [
      `select date_trunc('year', ${date}) as y, count(*) as n ${from} group by 1`,
      `select extract(year from ${date}) as y, count(*) as n ${from} group by 1 order by 1`,
      `select date_part('year', ${date}) as y ${from} group by date_part('year', ${date})`,
      // anfra's year grain of a timestamp.
      `SELECT STRFTIME(CAST ( (DATE_TRUNC ( 'year', (CAST ( ${stamp} AS timestamptz )) AT TIME ZONE 'Etc/UTC' )) AT TIME ZONE 'Etc/UTC' AS timestamptz ) AT TIME ZONE 'Etc/UTC', '%c.%f') AS "y", COUNT(*) AS "n" ${from} GROUP BY 1`,
      // The same on Postgres, which formats with to_char.
      `SELECT TO_CHAR(CAST ( (DATE_TRUNC ( 'year', (CAST ( ${stamp} AS timestamptz )) AT TIME ZONE 'Etc/UTC' )) AT TIME ZONE 'Etc/UTC' AS timestamptz ) AT TIME ZONE 'Etc/UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') AS "y", COUNT(*) AS "n" ${from} GROUP BY 1`,
    ]) {
      const checked = await verifyMaskedPlan(text, tags);
      expect(checked[0]).toMatchObject({
        name: "y",
        masked: ["birth"],
        yearKey: true,
      });
    }
  });
  it("refuses a breakdown by anything finer, and suggests the year", async () => {
    for (const text of [
      `select ${date} as d, count(*) as n ${from} group by 1`,
      `select date_trunc('month', ${date}) as d ${from} group by 1`,
      // to_char keeps a year key only when it formats one, with a constant.
      `select to_char(${stamp}, 'YYYY') as d, count(*) as n ${from} group by 1`,
      `select to_char(date_trunc('year', ${stamp}), "${orders}"."order_id"::text) as d ${from} group by 1`,
      `select to_char(date_trunc('month', ${stamp}), 'YYYY-MM') as d ${from} group by 1`,
      `select to_char(timezone('Europe/Copenhagen', date_trunc('year', ${stamp})), 'YYYY') as d ${from} group by 1`,
    ])
      await expect(verifyMaskedPlan(text, tags)).rejects.toMatchObject({
        code: "masked_field_use",
        value: "birth",
      });
    await expect(
      verifyMaskedPlan(
        `select ${date} as d, count(*) as n ${from} group by 1`,
        tags,
      ),
    ).rejects.toMatchObject({
      suggestion: expect.stringContaining("date_trunc('year'") as unknown,
    });
  });
  it("keeps the year of a column carrying another mask refused", async () => {
    const both = new Map([["order_created_date", ["birth", "pii"]]]);
    await expect(
      verifyMaskedPlan(
        `select date_trunc('year', ${date}) as y ${from} group by 1`,
        {
          table: () => both,
          byName: both,
          masked: new Map([
            ["birth", year],
            [
              "pii",
              tagPolicy("pii", null, { mask: "sha256", aggregates: "deny" }),
            ],
          ]),
        },
      ),
    ).rejects.toMatchObject({ code: "masked_field_use" });
  });
});

// On 1 December 2026 every timestamp breakdown on a Postgres warehouse was
// refused for every caller: anfra formats a timestamp with to_char there,
// which the binder's function list, built from DuckDB plans, lacked.
describe("anfra's Postgres plans of a timestamp", () => {
  const timestamp = `${orders}.order_created_timestamp`;
  const plans = {
    output: `explore { dimensions { t: ${timestamp} } measures { n: count(${orders}.order_id) } }`,
    year: `explore { dimensions { y: ${timestamp} | year() } measures { n: count(${orders}.order_id) } }`,
  };
  const compiled = new Map<keyof typeof plans, string>();
  let serving: AnfraFixture | undefined;
  beforeAll(async () => {
    const dbname = new URL(roleUrl("api_rw")).pathname.slice(1);
    const owner = new pg.Client({ connectionString: superuserUrl() });
    await owner.connect();
    try {
      const connected = await owner.query<{ name: string }>(
        "select current_database() as name",
      );
      if (
        !/^api_[a-f0-9]{32}_worker_\d+$/u.test(dbname) ||
        connected.rows[0]?.name !== dbname
      )
        throw new Error("Requires the isolated API worker database");
      await owner.query(
        "do $$ begin execute format('grant connect on database %I to warehouse_reader', current_database()); end $$",
      );
      // The fixture's warm-up counts number_of_orders, so the orders mart
      // needs rows; the columns are row-plan_security_test.ts's and the
      // timestamp under test.
      await owner.query("create schema if not exists marts");
      await owner.query(
        "create table marts.fct_orders_base__orders (order_id int primary key, shipping_country_code text, is_cancelled_order boolean default false, order_created_date date default '2027-01-01', channel text default 'paid_search', order_created_timestamp timestamptz default '2027-01-01T10:00:00Z')",
      );
      await owner.query(
        "insert into marts.fct_orders_base__orders (order_id, shipping_country_code) values (1,'DK'),(2,'SE')",
      );
      await owner.query("grant usage on schema marts to warehouse_reader");
      await owner.query(
        "grant select on all tables in schema marts to warehouse_reader",
      );
    } finally {
      await owner.end();
    }
    serving = await startPostgresWarehouseAnfraFixture(dbname);
    for (const [name, aql] of Object.entries(plans))
      compiled.set(
        name as keyof typeof plans,
        (await serving.engine.compile({ dataset: "ecommerce_sales", aql })).sql,
      );
  }, 180_000);
  afterAll(() => serving?.close());
  const columns = new Map([["order_created_timestamp", ["birth"]]]);
  const tags = (masked: boolean): PlanTags => ({
    table: (relation) => (relation.name === orders ? columns : undefined),
    byName: columns,
    masked: new Map(
      masked
        ? [
            [
              "birth",
              tagPolicy("birth", "A person's birth date.", {
                mask: "year",
                aggregates: "count_only",
              }),
            ],
          ]
        : [],
    ),
  });

  it("formats the timestamp with to_char", () => {
    for (const plan of compiled.values())
      expect(plan).toMatch(/to_char\s*\(/iu);
  });
  it("binds every name, so a caller with nothing masked is served", async () => {
    for (const plan of compiled.values()) {
      const { tree } = await planNames(plan);
      const binding = bindPlan(tree, (relation) =>
        relation.name === orders
          ? {
              mart: orders,
              columns: new Set(["order_created_timestamp", "order_id"]),
            }
          : undefined,
      );
      expect(binding).not.toHaveProperty("unbound");
      await expect(verifyMaskedPlan(plan, tags(false))).resolves.toBeDefined();
    }
  });
  it("passes the year grain as a year key and refuses the timestamp itself", async () => {
    const checked = await verifyMaskedPlan(
      compiled.get("year") ?? "",
      tags(true),
    );
    expect(checked[0]).toMatchObject({
      name: "y",
      masked: ["birth"],
      yearKey: true,
    });
    await expect(
      verifyMaskedPlan(compiled.get("output") ?? "", tags(true)),
    ).rejects.toMatchObject({
      code: "masked_field_use",
      value: "birth",
    });
  });
});

describe("a masked semantic field the api could not place (S3a-H4)", () => {
  const unplaced = (aggregates: "allowed" | "count_only"): PlanTags => ({
    table: (relation) =>
      relation.name === orders || relation.name === lines
        ? new Map()
        : undefined,
    byName: new Map(),
    masked: new Map([
      ["salary", tagPolicy("salary", "Pay.", { mask: "sha256", aggregates })],
    ]),
    unattributed: new Map([["salary", `${orders}.total_pay`]]),
  });
  const tags = unplaced("count_only");
  const sortedSum = `select "${orders}"."shipping_country_code" as k, sum(${total}) as n ${from} group by 1 order by sum(${total}) desc`;
  it("refuses a filter or a sort on any measure", async () => {
    for (const name of ["measure_filter", "having"] as const)
      await expect(
        verifyMaskedPlan(sql.get(name) ?? "", tags),
      ).rejects.toMatchObject({ code: "masked_field_filter", value: "salary" });
    await expect(verifyMaskedPlan(sortedSum, tags)).rejects.toMatchObject({
      code: "masked_field_use",
      value: "salary",
    });
  });
  // A maintainer's decision of 28 November: `allowed` aggregates run on
  // real values, so a filter or sort on one reveals nothing.
  it("passes a filter or a sort when the tag's aggregates are allowed", async () => {
    for (const text of [
      sql.get("measure_filter") ?? "",
      sql.get("having") ?? "",
      sortedSum,
    ])
      await expect(
        verifyMaskedPlan(text, unplaced("allowed")),
      ).resolves.toBeDefined();
  });
  // anfra keeps a row of joined steps only where a measure is present:
  // HAVING (<output>) IS NOT NULL. A null check over a CASE or a NULLIF tells
  // on which side of a threshold each group is, so only that one passes. The
  // measure is a tag's own aggregate on a column, or one no column shows.
  const k = `"${orders}"."shipping_country_code"`;
  const allowed = {
    placed: tagged(
      tagPolicy("pii", "A person.", { mask: "sha256", aggregates: "allowed" }),
    ),
    unplaced: unplaced("allowed"),
  };
  const hidden = {
    placed: tagged(
      tagPolicy("pii", "A person.", {
        mask: "sha256",
        aggregates: "count_only",
      }),
    ),
    unplaced: tags,
  };
  const proofs = [
    { name: "placed", measure: `count(${customer})`, tag: "pii" },
    { name: "unplaced", measure: `sum(${total})`, tag: "salary" },
  ] as const;
  for (const { name, measure, tag } of proofs) {
    const picked = `case when ${measure} > 100 then count(*) end`;
    const nulled = `nullif(${measure}, 100)`;
    const step = (value: string, having = "") =>
      `with t as (select ${k} as k, ${value} as z ${from} group by 1 ${having})`;
    const refused = {
      case_dropped: `select ${k} as k ${from} group by 1 having (${picked}) is not null`,
      nullif_dropped: `select ${k} as k ${from} group by 1 having (${nulled}) is not null`,
      case_is_null: `select ${k} as k, ${picked} as z ${from} group by 1 having (${picked}) is null`,
      nullif_negated: `select ${k} as k, ${nulled} as z ${from} group by 1 having not (${nulled} is not null)`,
      other_threshold: `select ${k} as k, ${picked} as z ${from} group by 1 having (case when ${measure} > 101 then count(*) end) is not null`,
      beside_an_output: `select ${k} as k, ${measure} as z ${from} group by 1 having (${measure}) is not null or (${nulled}) is not null`,
      inside_a_comparison: `select ${k} as k, ${picked} as z ${from} group by 1 having ((${picked}) is not null) = true`,
      // An output of its own step that the answer never shows.
      inner_case: `${step(picked, `having (${picked}) is not null`)} select t.k as k from t group by 1`,
      inner_nullif: `${step(nulled, `having (${nulled}) is not null`)} select t.k as k from t`,
      inner_join: `${step(picked, `having (${picked}) is not null`)} select ${k} as k, count(*) as n ${from} inner join t on ${k} = t.k group by 1`,
      inner_counted: `${step(picked, `having (${picked}) is not null`)} select count(t.z) as n from t`,
      inner_in_expression: `${step(picked, `having (${picked}) is not null`)} select t.k as k, coalesce(t.z, 0) as z from t`,
      two_steps: `${step(picked)}, u as (select t.k as k, max(t.z) as z from t group by 1 having (max(t.z)) is not null) select u.k as k from u`,
      subquery: `select s.k as k from (select ${k} as k, ${picked} as z ${from} group by 1 having (${picked}) is not null) s`,
    };
    const ratio = (list: string) =>
      `case when ${measure} in (${list}) then null else count(*) / ${measure} end`;
    const shown = {
      in_list: `select ${k} as k, ${ratio("0, 1")} as z ${from} group by 1 having (${ratio("0, 1")}) is not null`,
      case: `select ${k} as k, ${picked} as z ${from} group by 1 having (${picked}) is not null`,
      nullif: `select ${k} as k, count(*) / ${nulled} as z ${from} group by 1 having (count(*) / ${nulled}) is not null`,
      any_of: `select ${k} as k, ${measure} as n, ${picked} as z ${from} group by 1 having (${measure}) is not null or (${picked}) is not null`,
      inner: `${step(picked, `having (${picked}) is not null`)} select t.k as k, t.z as z from t where t.k is not null`,
      two_steps: `${step(picked, `having (${picked}) is not null`)}, u as (select t.k as k, t.z as renamed from t) select u.k as k, u.renamed as z from u`,
    };
    it(`refuses a null check that compares a ${name} measure`, async () => {
      for (const [shape, text] of Object.entries(refused)) {
        await expect(
          verifyMaskedPlan(text, hidden[name]),
          shape,
        ).rejects.toMatchObject({ code: "masked_field_filter", value: tag });
        await expect(
          verifyMaskedPlan(text, allowed[name]),
          shape,
        ).resolves.toBeDefined();
      }
      // A bare name in HAVING may be an output or a column.
      await expect(
        verifyMaskedPlan(
          `select ${k} as k, ${picked} as z ${from} group by 1 having z is not null`,
          hidden[name],
        ),
      ).rejects.toMatchObject({ code: "masked_field_use", value: tag });
    });
    it(`keeps rows by a ${name} measure the answer shows`, async () => {
      for (const [shape, text] of Object.entries(shown))
        await expect(
          verifyMaskedPlan(text, hidden[name]),
          shape,
        ).resolves.toBeDefined();
    });
    it(`refuses a breakdown or a join key by a ${name} measure`, async () => {
      for (const text of [
        `${step(measure)} select count(*) as n from t group by t.z`,
        `${step(picked)} select count(*) as n from t group by 1 + t.z`,
        `${step(measure)} select t.z as z, count(*) as n from t group by 1`,
        `${step(measure)} select distinct on (t.z) t.k as k from t`,
        `${step(measure)} select s.k as k from (select distinct t.z as z, 1 as k from t) s`,
        `${step(measure)}, u as (select 1 as z) select t.k as k from t join u using (z)`,
        `${step(measure)}, u as (select t.z as z, count(*) as n from t group by grouping sets ((1))) select u.n as n from u`,
        `${step(measure)}, u as (select t.z as z, count(*) as n from t group by rollup(1)) select u.n as n from u`,
        // A star and VALUES carry no name to follow the measure by.
        `${step(picked)}, u as (select * from t) select u.k as k from u where u.z is not null`,
        `select v.x as x from (values ((select ${measure} ${from}))) v`,
      ]) {
        await expect(
          verifyMaskedPlan(text, hidden[name]),
          text,
        ).rejects.toMatchObject({ code: "masked_field_use", value: tag });
        await expect(
          verifyMaskedPlan(text, allowed[name]),
          text,
        ).resolves.toBeDefined();
      }
    });
  }
  it("follows a masked column from a named step into a subquery in FROM", async () => {
    const step = `with t as (select ${customer} as z ${from})`;
    const text = `${step} select s.z as z from (select t.z as z from t) s`;
    await expect(verifyMaskedPlan(text, hidden.placed)).resolves.toMatchObject([
      { name: "z", masked: ["pii"] },
    ]);
    await expect(
      verifyMaskedPlan(
        `${step} select count(*) as n from (select 1 as one from t where t.z = '1') s`,
        hidden.placed,
      ),
    ).rejects.toMatchObject({ code: "masked_field_filter", value: "pii" });
    for (const renamed of [
      `${step} select x.y as y from t as x(y)`,
      `${step} select x.y as y from (select t.z as z from t) as x(y)`,
    ])
      await expect(
        verifyMaskedPlan(renamed, hidden.placed),
        renamed,
      ).rejects.toMatchObject({ code: "masked_field_use" });
    // DuckDB reads the FROM items before it without LATERAL.
    await expect(
      verifyMaskedPlan(
        `${step} select s.y as y from t, (select t.z as y) s`,
        hidden.placed,
      ),
    ).resolves.toMatchObject([{ name: "y", masked: ["pii"] }]);
  });
  const pickedBySum = `select max_by(k, n) as c from (select "${orders}"."shipping_country_code" as k, sum(${total}) as n ${from} group by 1) s`;
  it("refuses picking a row by any measure, as it refuses a sort", async () => {
    await expect(verifyMaskedPlan(pickedBySum, tags)).rejects.toMatchObject({
      code: "masked_field_use",
      value: "salary",
    });
    await expect(
      verifyMaskedPlan(pickedBySum, unplaced("allowed")),
    ).resolves.toBeDefined();
  });
  // A rank shows the order of the measure, as a sort would.
  const windowed = [
    `select "${orders}"."shipping_country_code" as k, rank() over (order by sum(${total}) desc) as r ${from} group by 1`,
    `select first_value("${orders}"."shipping_country_code") over (order by sum(${total})) as r ${from} group by "${orders}"."shipping_country_code"`,
    `select "${orders}"."shipping_country_code" as k, count(*) over (partition by sum(${total}) > 100) as r ${from} group by 1`,
    `select "${orders}"."shipping_country_code" as k, sum(count(*)) over (order by sum(${total}) rows between unbounded preceding and current row) as r ${from} group by 1`,
  ];
  it("refuses a window ordered or partitioned by any measure, as it refuses a sort", async () => {
    for (const text of windowed) {
      await expect(verifyMaskedPlan(text, tags), text).rejects.toMatchObject({
        code: "masked_field_use",
        value: "salary",
      });
      await expect(
        verifyMaskedPlan(text, unplaced("allowed")),
        text,
      ).resolves.toBeDefined();
    }
  });
  // libpg-query cannot read QUALIFY, DuckDB's filter on a window: refused
  // whatever the tag allows.
  it("refuses QUALIFY", async () => {
    for (const text of [
      `select "${orders}"."shipping_country_code" as k, rank() over (order by sum(${total})) as r ${from} group by 1 qualify r = 1`,
      `select "${orders}"."shipping_country_code" as k ${from} group by 1 qualify row_number() over (order by "${orders}"."shipping_country_code") = 1`,
    ])
      for (const policy of [tags, unplaced("allowed")])
        await expect(
          verifyMaskedPlan(text, policy),
          text,
        ).rejects.toMatchObject({ code: "masked_field_use" });
  });
  it("passes the same measures without a filter or a sort", async () => {
    for (const name of ["sum", "ctes", "count"] as const)
      await expect(
        verifyMaskedPlan(sql.get(name) ?? "", tags),
      ).resolves.toBeDefined();
  });
});

describe("the suggestion of a refusal (G3a-M1)", () => {
  it("never offers an aggregate the tag does not allow", async () => {
    for (const aggregates of ["deny", "count_only", "allowed"] as const) {
      const policy = tagPolicy("pii", null, {
        mask: "round",
        round_step: 10,
        aggregates,
      });
      for (const name of ["output", "case"] as const) {
        const refusal = (await check(name, policy).catch(
          (error: unknown) => error,
        )) as { suggestion: string };
        if (aggregates === "deny")
          expect(refusal.suggestion).not.toMatch(/count|aggregate/i);
        else expect(refusal.suggestion).toContain("aggregate it with count");
      }
    }
  });
});

describe("the reads of each output column", () => {
  it("names the physical columns whose values reach it", async () => {
    const sha = tagPolicy("pii", null, {
      mask: "sha256",
      aggregates: "allowed",
    });
    const checked = await check("sum", sha);
    expect(checked.find((each) => each.name === "n")?.reads).toEqual([
      `${orders}.order_total_incl_vat_eur`,
    ]);
  });
});

// Fix 3c, from the security recheck's probes (R3a-H2, H3, M1, L1).
describe("the checker refuses every recheck probe shape", () => {
  const columns = new Map([
    ["customer_id", ["pii"]],
    ["salary", ["pii"]],
    ["born", ["pii"]],
  ]);
  const tags = (policy: TagPolicy): PlanTags => ({
    table: (relation) =>
      relation.name === "orders"
        ? columns
        : relation.name === "lines"
          ? new Map()
          : undefined,
    byName: columns,
    masked: new Map([["pii", policy]]),
  });
  const O = `marts.orders "orders"`;
  // R3a-H2: DuckDB binds an output name in WHERE, GROUP BY, HAVING and the
  // select list after it; Postgres binds one in GROUP BY.
  const aliases = {
    alias_where: `select "orders"."customer_id" as c from ${O} where c = '1'`,
    alias_where_q: `select "orders"."customer_id" as "c" from ${O} where "c" = '1'`,
    alias_having: `select "orders"."order_id" as k, max("orders"."salary") as m from ${O} group by 1 having m > 100`,
    alias_group: `select "orders"."salary" as s, count(*) as n from ${O} group by s`,
    alias_lateral: `select "orders"."customer_id" as c, c = '1' as hit from ${O}`,
    alias_lateral_salary: `select "orders"."salary" as s, s > 100000 as rich from ${O}`,
    alias_order_expr: `select "orders"."salary" as s from ${O} order by s + 0 limit 1`,
    alias_qualify: `select "orders"."salary" as s from ${O} qualify s > 1`,
    cte_alias_where: `with x as (select "orders"."customer_id" as c from ${O} where c = '1') select count(*) as n from x`,
    agg_alias_count: `select count("orders"."customer_id") as n, n > 0 as h from ${O}`,
  } as const;
  // R3a-H3: a table function makes a relation the catalog cannot name.
  const functions = {
    read_parquet: `select count(*) as n from read_parquet('marts/current/orders.parquet') x where x.customer_id = '1'`,
    read_parquet_noalias: `select count(*) as n from read_parquet('marts/current/orders.parquet') where customer_id = '1'`,
    query_table: `select count(*) as n from query_table('orders') q where q.customer_id = '1'`,
    query_fn: `select count(*) as n from query('select customer_id from marts.orders') q where q.customer_id = '1'`,
    unnest_col: `select count(*) as n from marts.orders o, unnest(array[o.order_id]) u(v) where u.v = 1`,
    sub_func_noalias: `select q.customer_id as c from query_table('orders') q`,
    dyn_string: `select count(*) as n from marts.orders o where (select count(*) from query('select 1 from marts.orders where customer_id = ''1''')) > 0`,
  } as const;
  const sha = tagPolicy("pii", "d", {
    mask: "sha256",
    aggregates: "count_only",
  });
  const round = tagPolicy("pii", "d", {
    mask: "round",
    aggregates: "allowed",
    round_step: 10,
  });
  for (const policy of [sha, round])
    it.each(Object.entries(aliases))(
      `%s under ${policy.mask}`,
      async (_name, text) => {
        await expect(
          verifyMaskedPlan(text, tags(policy)),
        ).rejects.toMatchObject({
          status: 403,
          code: expect.stringMatching(/^masked_field_(use|filter)$/) as unknown,
        });
      },
    );
  it.each(Object.entries(functions))("%s", async (_name, text) => {
    await expect(verifyMaskedPlan(text, tags(sha))).rejects.toMatchObject({
      status: 403,
      code: expect.stringMatching(/^masked_field_(use|filter)$/) as unknown,
    });
  });
  it("still passes an output name that carries no masked tag, and unnest of constants", async () => {
    for (const text of [
      `select "orders"."order_id" as k, count(*) as n from ${O} group by k`,
      `select count(*) as n from ${O}, unnest(array[1, 2]) u(v) where u.v = 1`,
    ])
      await expect(verifyMaskedPlan(text, tags(sha))).resolves.toBeDefined();
  });
});

describe("a column named like a keyword (R3a-M1)", () => {
  const keywords = [
    "year",
    "location",
    "position",
    "value",
    "type",
    "zone",
    "level",
    "data",
    "comment",
    "first",
    "last",
    "day",
    "name",
  ];
  it("is named by the plan, so its tags are decided", async () => {
    const { columns: names } = await planNames(
      `select ${keywords.map((k) => `c.${k}`).join(", ")}, c.email from marts.customers c where c.name = 'Alice'`,
    );
    for (const name of [...keywords, "email"]) expect(names).toContain(name);
  });
  it("is refused when a tag it carries was decided neither way", async () => {
    const columns = new Map([["name", ["pii"]]]);
    await expect(
      verifyMaskedPlan(
        `select count(*) as n from marts.customers c where c.name = 'Alice'`,
        {
          table: () => columns,
          byName: columns,
          masked: new Map([
            [
              "other",
              tagPolicy("other", null, {
                mask: "sha256",
                aggregates: "allowed",
              }),
            ],
          ]),
          unmasked: new Set(),
        },
      ),
    ).rejects.toMatchObject({ status: 403, code: "masked_field_use" });
  });
});

describe("the time zone of a year key (R3a-L1)", () => {
  const born = new Map([["born", ["birth"]]]);
  const tags: PlanTags = {
    table: () => born,
    byName: born,
    masked: new Map([
      [
        "birth",
        tagPolicy("birth", null, { mask: "year", aggregates: "count_only" }),
      ],
    ]),
  };
  it("passes UTC, Etc/UTC or no time zone", async () => {
    for (const zone of ["UTC", "Etc/UTC", "utc"])
      await expect(
        verifyMaskedPlan(
          `select date_trunc('year', timezone('${zone}', o.born)) as y, count(*) as n from marts.orders o group by 1`,
          tags,
        ),
      ).resolves.toBeDefined();
  });
  it("refuses any other time zone, which moves the year", async () => {
    for (const text of [
      `select date_trunc('year', timezone('Pacific/Kiritimati', o.born::timestamptz)) as y, count(*) as n from marts.orders o group by 1`,
      `select timezone('Pacific/Kiritimati', date_trunc('year', o.born)) as y, count(*) as n from marts.orders o group by 1`,
      `select date_trunc('year', o.born at time zone 'America/New_York') as y, count(*) as n from marts.orders o group by 1`,
    ])
      await expect(verifyMaskedPlan(text, tags)).rejects.toMatchObject({
        code: "masked_field_use",
        value: "birth",
      });
  });
});

// The whole-phase review's probes (P-C1, P-L1): a function that reads columns
// a constant names, a relation read as its whole row, or a function off the
// allowlist reached a masked value while the plan named no masked column.
describe("the checker allows only functions that read their arguments", () => {
  const columns = new Map([["customer_id", ["pii"]]]);
  const tags: PlanTags = {
    table: (relation) => (relation.name === "orders" ? columns : undefined),
    byName: columns,
    masked: new Map([
      [
        "pii",
        tagPolicy("pii", "d", { mask: "sha256", aggregates: "count_only" }),
      ],
    ]),
    unmasked: new Set(),
  };
  const O = "marts.orders o";
  const probes = {
    columns_regex: `select count(*) as n from ${O} where starts_with(COLUMNS('^customer_id$'), 'c')`,
    columns_star: `select count(*) as n from ${O} where starts_with(COLUMNS(*)::text, 'c')`,
    columns_lambda: `select count(*) as n from ${O} where COLUMNS(c -> c like 'cust%') = 'x'`,
    columns_output: `select columns('cust.*') from ${O}`,
    columns_in_schema: `select count(*) as n from ${O} where starts_with(main.columns('^customer_id$'), 'c')`,
    columns_concat: `select count(*) as n from ${O} where starts_with(concat(COLUMNS('^customer_id$'), o.order_id), 'c_1')`,
    to_json_relation: `select count(*) as n from ${O} where starts_with(to_json(o)::text, 'x')`,
    row_to_json: `select count(*) as n from ${O} where starts_with(row_to_json(o)::text, 'x')`,
    relation_cast: `select count(*) as n from ${O} where starts_with(o::text, 'x')`,
    relation_output: `select o as r from ${O}`,
    relation_in_schema: `select count(*) as n from marts.orders where starts_with(marts.orders::text, 'x')`,
    field_of_row: `select count(*) as n from ${O} where (o).customer_id = 'c_1'`,
    // DuckDB reads `main.t` for an unqualified t, and catalog.schema.table,
    // as the whole row too.
    relation_default_schema: `select count(*) as n from orders where starts_with(main.orders::text, 'x')`,
    relation_in_catalog: `select count(*) as n from marts.orders where starts_with(memory.marts.orders::text, 'x')`,
    // A field inside a column reads that column.
    field_of_column: `select count(*) as n from ${O} where o.customer_id.x = 'c'`,
    unknown_function: `select count(*) as n from ${O} where getvariable('x') = 1`,
    unknown_scalar: `select my_function(o.order_id) as k, count(*) as n from ${O} group by 1`,
    schema_sum: `select other.sum(o.order_id) as n from ${O}`,
  } as const;
  // Fix 3g: native names no typed AQL function compiles to, which only
  // anfra's SQL passthrough could put in a plan.
  const passthroughOnly = [
    "ifnull",
    "ceiling",
    "char_length",
    "btrim",
    "starts_with",
    "ends_with",
    "datediff",
    "date_add",
    "make_date",
  ];
  it.each(passthroughOnly)(
    "refuses %s, which typed AQL never emits",
    async (fn) => {
      await expect(
        verifyMaskedPlan(
          `select ${fn}(o.order_id, 1) as k, count(*) as n from ${O} group by 1`,
          tags,
        ),
      ).rejects.toMatchObject({ status: 403, code: "masked_field_use" });
    },
  );
  it.each(Object.entries(probes))("%s", async (_name, text) => {
    await expect(verifyMaskedPlan(text, tags)).rejects.toMatchObject({
      status: 403,
      code: expect.stringMatching(/^masked_field_(use|filter)$/) as unknown,
    });
  });
  // Refused before this fix too, since each holds the masked column.
  it("refuses a row value and a star inside an expression", async () => {
    for (const text of [
      `select count(*) as n from ${O} where starts_with(row(o.order_id, o.customer_id)::text, 'x')`,
      `select count(*) as n from ${O} where starts_with(struct_pack(o.*)::text, 'x')`,
      `select count(*) as n from ${O} where starts_with(concat(o.*), 'x')`,
    ])
      await expect(verifyMaskedPlan(text, tags)).rejects.toMatchObject({
        status: 403,
        code: expect.stringMatching(/^masked_field_(use|filter)$/) as unknown,
      });
  });
  it("marks every tag touched by a plan that may read a column it does not name", async () => {
    for (const name of [
      "columns_regex",
      "columns_in_schema",
      "to_json_relation",
      "relation_cast",
      "relation_in_schema",
      "relation_default_schema",
      "relation_in_catalog",
      "unknown_function",
    ] as const)
      expect((await planNames(probes[name])).everything).toBe(true);
    expect(
      (
        await planNames(
          `select count(*) as n, round(avg(o.order_id)) as a from ${O} group by o.order_id`,
        )
      ).everything,
    ).toBe(false);
  });
  it("still passes those plans with no tag masked, and allowed functions with one", async () => {
    for (const name of ["to_json_relation", "unknown_scalar"] as const)
      await expect(
        verifyMaskedPlan(probes[name], { ...tags, masked: new Map() }),
      ).resolves.toBeDefined();
    await expect(
      verifyMaskedPlan(
        `select lower(o.order_id) as k, round(avg(o.amount), 2) as a, pg_catalog.extract('year', o.day) as y, count(*) as n from ${O} group by 1, 3`,
        tags,
      ),
    ).resolves.toBeDefined();
  });
});

// Fix 3e: shapes DuckDB reads as a column the plan does not name. A positional
// reference `#N` reads the Nth column of the FROM relation (M1), an
// unqualified `col.field` or a longer name reads a field inside column `col`
// (L1), and a named window orders by what an inline OVER would (L2).
describe("the checker reads positional references, struct fields and named windows", () => {
  const columns = new Map([
    ["customer_id", ["pii"]],
    ["addr", ["pii"]],
  ]);
  const tags: PlanTags = {
    table: (relation) => (relation.name === "orders" ? columns : undefined),
    byName: columns,
    masked: new Map([
      [
        "pii",
        tagPolicy("pii", "d", { mask: "sha256", aggregates: "count_only" }),
      ],
    ]),
    unmasked: new Set(),
  };
  const O = "marts.orders o";
  const positional = {
    where_like: `select count(*) as n from ${O} where #1 like 'c%'`,
    starts_with: `select count(*) as n from ${O} where starts_with(#1,'c')`,
    spaced: `select count(*) as n from ${O} where (# 1) like 'c%'`,
    order_by: `select o.order_id as k from ${O} order by #1`,
    output: `select #1 as x from ${O}`,
    // Glued to the operator before it, `#` parses as part of one operator
    // name such as `=#`, `||#` or `*#` (fix 3g).
    glued_equals: `select count(*) as n from ${O} where 'cA'=#1`,
    glued_concat: `select count(*) as n from ${O} where 'z'||#1 like 'zc%'`,
    glued_times: `select count(*) as n from ${O} where 2*#2 = 2`,
    glued_output: `select 'cA'=#1 as x from ${O}`,
    glued_order_by: `select o.order_id as k from ${O} order by ''||#1`,
  } as const;
  it.each(Object.entries(positional))("refuses #N: %s", async (_name, text) => {
    await expect(verifyMaskedPlan(text, tags)).rejects.toMatchObject({
      status: 403,
      code: "masked_field_use",
      field: "aql",
    });
    expect((await planNames(text)).everything).toBe(true);
  });
  const fields = {
    two_parts: `select count(*) as n from ${O} where starts_with(addr.street, 'M')`,
    three_parts: `select count(*) as n from ${O} where addr.street.line = 'M'`,
    four_parts: `select count(*) as n from ${O} where addr.street.line.x = 'M'`,
    four_parts_catalog: `select count(*) as n from marts.orders where memory.marts.orders.customer_id = 'c'`,
  } as const;
  it.each(Object.entries(fields))(
    "refuses a field of a masked column: %s",
    async (_name, text) => {
      await expect(verifyMaskedPlan(text, tags)).rejects.toMatchObject({
        status: 403,
        code: expect.stringMatching(/^masked_field_(use|filter)$/) as unknown,
      });
    },
  );
  // Fix 3g: masking the column's value does not mask a field inside it, so
  // the unqualified name is refused as output too, as `o.addr.street` is.
  it("refuses an output field of a masked column, qualified or not", async () => {
    for (const text of [
      `select addr.street as s from ${O}`,
      `select o.addr.street as s from ${O}`,
    ])
      await expect(verifyMaskedPlan(text, tags), text).rejects.toMatchObject({
        status: 403,
        code: "masked_field_use",
      });
    await expect(
      verifyMaskedPlan(`select addr.street as s from ${O}`, tags),
    ).rejects.toMatchObject({ field: "addr.street", value: "pii" });
  });
  const cte = `with t as (select o.order_id, count(o.customer_id) as c from ${O} group by o.order_id)`;
  it("refuses a named window ordered by a masked aggregate, like an inline one", async () => {
    for (const text of [
      `${cte} select order_id, row_number() over w as r from t window w as (order by c)`,
      `${cte} select order_id, row_number() over (order by c) as r from t`,
      `select row_number() over w as r from ${O} window w as (partition by o.customer_id)`,
    ])
      await expect(verifyMaskedPlan(text, tags), text).rejects.toMatchObject({
        status: 403,
        code: "masked_field_use",
      });
  });
  it("still passes each shape with no tag masked, and plain names with one", async () => {
    for (const text of [
      ...Object.values(positional),
      ...Object.values(fields),
      `${cte} select order_id, row_number() over w as r from t window w as (order by c)`,
    ])
      await expect(
        verifyMaskedPlan(text, {
          ...tags,
          masked: new Map(),
          unmasked: new Set(["pii"]),
        }),
        text,
      ).resolves.toBeDefined();
    for (const text of [
      `select o.order_id as k, count(*) as n from ${O} group by 1 order by 1`,
      `select o.order_id as k, row_number() over w as r from ${O} window w as (order by o.order_id)`,
      `select count(*) as n from ${O} where order_id.x = 1`,
    ])
      await expect(verifyMaskedPlan(text, tags), text).resolves.toBeDefined();
  });
});

// Fix 3h: the P-C1 probe, compiled by anfra. The service now refuses a call to
// a passthrough function in caller AQL before anfra compiles, so this keeps
// the second wall proved on anfra's real SQL: a definition in git may call
// sql_text, and the plan it compiles to must still be refused.
describe("the checker refuses anfra's compiled passthrough plan (P-C1)", () => {
  const C = `sql_text('COLUMNS', '^customer_id$')`;
  const passthrough = {
    prefix: `explore { dimensions { c: ${orders}.customer_id } measures { n: count(${orders}.order_id) } filters { sql_truefalse('starts_with', sql_text('concat', ${C}, ${orders}.shipping_country_code), 'c_1') } }`,
    columns_only: `explore { dimensions { k: ${orders}.shipping_country_code } measures { n: count(${orders}.order_id) } filters { sql_truefalse('starts_with', ${C}, 'c_1') } }`,
  } as const;
  const compiled = new Map<string, string>();
  beforeAll(async () => {
    const { engine } = await warmAnfraFixture();
    for (const [name, text] of Object.entries(passthrough))
      compiled.set(
        name,
        (await engine.compile({ dataset: "ecommerce_sales", aql: text })).sql,
      );
  }, 180_000);
  const sha = tagPolicy("pii", "Identifies a person.", {
    mask: "sha256",
    aggregates: "count_only",
  });
  it.each(Object.keys(passthrough))(
    "%s is refused with masked_field_use",
    async (name) => {
      expect(compiled.get(name)).toMatch(/columns/i);
      await expect(
        verifyMaskedPlan(compiled.get(name) ?? "", tagged(sha)),
      ).rejects.toMatchObject({ status: 403, code: "masked_field_use" });
    },
  );
});

describe("a column reference, bound as the warehouse binds it (docs/decisions/masking_binding.md)", () => {
  // The lineage record lists no `phone` for dim_customers; its generation
  // may hold one the record lacks, as the probe's fixture does.
  const recorded = new Map([
    ["dim_customers", ["customer_id", "email", "name"]],
    ["dim_orders", ["order_id", "customer_id", "amount"]],
    ["dim_products", ["sku"]],
    ["dim_other", ["id", "phone"]],
  ]);
  const bound = async (
    sql: string,
    listed: ReadonlyMap<string, readonly string[]> = recorded,
  ) => {
    const { tree } = await planNames(sql);
    if (tree === undefined) return "unreadable";
    const binding = bindPlan(tree, (relation) => {
      const columns = listed.get(relation.name);
      return columns && { mart: relation.name, columns: new Set(columns) };
    });
    return "unbound" in binding ? binding.unbound : "bound";
  };
  const refused = (relation: string, column = "phone") => ({
    reason: "source",
    relation,
    column,
  });

  it("reads a select item's own alias as the base column it names (round 6 general L1, security L2)", async () => {
    for (const sql of [
      "select phone as phone from dim_customers",
      // Inside a CTE or subquery the inner select reads the base relation.
      "with t as (select phone as phone from dim_customers) select phone from t",
      "select phone from (select phone as phone from dim_customers) s",
    ])
      expect(await bound(sql)).toEqual(refused("dim_customers"));
    expect(await bound("select email as email from dim_customers")).toBe(
      "bound",
    );
  });

  it("binds an alias only as a bare ORDER BY item, as both warehouses do (L2-r10)", async () => {
    // DuckDB 1.5.6 and Postgres 18.7 bind the base column in WHERE, GROUP
    // BY, HAVING and inside an ORDER BY expression.
    for (const sql of [
      "select 1 as phone from dim_customers where phone = '1'",
      "select count(*) as phone from dim_customers group by phone",
      "select 1 as phone from dim_customers having max(phone) > '1'",
      "select name as phone from dim_customers order by phone || ''",
      "select lower(email) as phone from dim_customers group by phone order by phone",
    ])
      expect(await bound(sql)).toEqual(refused("dim_customers"));
    // An alias in GROUP BY over a base relation could be a column the
    // record lacks: group by position instead.
    expect(
      await bound(
        "select lower(email) as e from dim_customers group by e order by e",
      ),
    ).toEqual(refused("dim_customers", "e"));
    expect(
      await bound(
        "select lower(email) as e from dim_customers group by 1 order by e",
      ),
    ).toBe("bound");
    expect(
      await bound("select name as phone from dim_customers order by phone"),
    ).toBe("bound");
  });

  it("reads a name inside the select list as the base column whatever alias another item gives (round 7 general L1)", async () => {
    for (const sql of [
      "select phone as x, 1 as phone from dim_customers",
      "select 1 as phone, phone as x from dim_customers",
    ])
      expect(await bound(sql)).toEqual(refused("dim_customers"));
  });

  it("names only the outputs table functions return on both warehouses (round 7 general L1, round 8 security L1)", async () => {
    for (const sql of [
      "select phone from dim_customers, generate_series(1, 2)",
      "select phone from dim_customers, json_each('{}')",
      // Nor does a subquery whose outputs cannot all be named hide it.
      "select phone from dim_customers, (select * from dim_orders) s",
    ])
      expect(await bound(sql)).toEqual(refused("dim_customers"));
    for (const sql of [
      "select generate_series from generate_series(1, 2)",
      "select n from unnest(array[1]) as u(n)",
      "select n, ordinality from unnest(array[1]) with ordinality as u(n)",
      // Every source here names all its columns, so neither may hold the other's.
      "select generate_series, n from generate_series(1, 2), unnest(array[1]) as u(n)",
    ])
      expect(await bound(sql)).toBe("bound");
    // Beside a base relation, which may hold any name, an unqualified name
    // is refused (masking binder round 2 H1).
    expect(
      await bound("select n from dim_customers, unnest(array[1]) as u(n)"),
    ).toEqual(refused("dim_customers", "n"));
    expect(await bound("select key, value, type from json_each('{}')")).toEqual(
      refused("json_each", "type"),
    );
    // A column list renames only the first of DuckDB's outputs.
    expect(
      await bound("select k, v, path from json_each('{}') j(k, v)"),
    ).toEqual(refused("j", "path"));
    // A table function whose outputs are unknown is refused, even alone.
    expect(await bound("select x from json_tree('{}')")).toEqual({
      reason: "function",
      column: "json_tree",
    });
  });

  it("binds a correlated name in the innermost select that may hold it (round 7 general L2, merge security L1, Info-r10)", async () => {
    // dim_orders may hold a phone its record lacks, and SQL binds there
    // first, so an unqualified outer name through it is refused even when
    // the enclosing select lists it.
    const listsPhone = new Map(recorded).set("dim_customers", ["phone"]);
    for (const listed of [recorded, listsPhone])
      for (const sql of [
        "select 1 from dim_customers c where exists (select 1 from dim_orders o where o.customer_id = phone and exists (select 1 from dim_products where sku = phone))",
        "select 1 from dim_customers c, json_each('{}') where exists (select 1 from dim_orders o where o.customer_id = phone)",
        "select (select (select phone) from dim_orders) as x from dim_customers",
      ])
        expect(await bound(sql, listed)).toEqual(refused("dim_orders"));
    // Qualified, it still passes dim_orders, which may hold a column c that
    // DuckDB reads c.phone from as a struct field (masking binder F7).
    expect(
      await bound(
        "select 1 from dim_customers c where exists (select 1 from dim_orders o where o.customer_id = c.phone)",
        listsPhone,
      ),
    ).toEqual(refused("dim_orders", "c"));
    // Through a select whose sources are all named, it binds outward.
    expect(
      await bound(
        "select 1 from dim_customers c where exists (select 1 from (select order_id from dim_orders) o where o.order_id = c.phone)",
        listsPhone,
      ),
    ).toBe("bound");
    // The innermost level that lists it binds it: dim_other, not dim_customers.
    expect(
      await bound(
        "select (select (select phone) from dim_other) as x from dim_customers",
      ),
    ).toBe("bound");
    expect(
      await bound(
        "select (select max(phone) from dim_other) as x from dim_customers",
      ),
    ).toBe("bound");
  });

  it("refuses an outer name a nested, lateral, CTE, EXISTS or FROM-less select would pass through to (round 9 security L1, L1-r10)", async () => {
    // Both warehouses bind phone to dim_customers.phone in each form.
    for (const sql of [
      "select (select phone from (select order_id as k from dim_orders) o) as x from dim_customers",
      "select s.phone as x from dim_customers c, lateral (select phone from (select order_id as k from dim_orders) o) s",
      "select count(*) as x from dim_customers where exists (select 1 from (select order_id as k from dim_orders) o where phone = '1')",
      "with o as (select order_id as k from dim_orders) select (select phone from o) as x from dim_customers",
      "select (select phone) as x from dim_customers",
    ])
      expect(await bound(sql)).toEqual(refused("dim_customers"));
    // An unnamed output (order_id + 1) may hold any name, so each form is
    // refused even where SQL passes on: nested, it names the enclosing
    // relation SQL binds; at the top, the source itself (round 9 security L1).
    for (const sql of [
      "select (select phone from (select order_id + 1 from dim_orders) o) as x from dim_customers",
      "select s.phone as x from dim_customers c, lateral (select phone from (select order_id + 1 from dim_orders) o) s",
      "select 1 from dim_customers where exists (select 1 from (select order_id + 1 from dim_orders) o where phone = '1')",
    ])
      expect(await bound(sql)).toEqual(refused("dim_customers"));
    for (const sql of [
      "with t as (select phone from (select order_id + 1 from dim_orders) o) select 1 from t",
      "select phone from (select order_id + 1 from dim_orders) o",
    ])
      expect(await bound(sql)).toEqual(refused("o"));
    // Nor does an enclosing select that lists the name accept it.
    expect(
      await bound(
        "select (select phone from (select order_id + 1 from dim_orders) o) as x from dim_other",
      ),
    ).toEqual(refused("o"));
    // With the record listing phone where SQL binds it, each passes.
    const listsPhone = new Map(recorded).set("dim_customers", ["phone"]);
    expect(
      await bound(
        "select (select phone from (select order_id as k from dim_orders) o) as x from dim_customers",
        listsPhone,
      ),
    ).toBe("bound");
  });

  it("expands a star from the record, which may hold more (Info-r10, L3-r10)", async () => {
    for (const sql of [
      "select phone as x from (select * from dim_customers) o",
      "select o.phone as x from (select * from dim_customers) o",
      "with m as (select * from dim_customers) select phone as x from m",
    ])
      expect(await bound(sql)).toEqual(refused("dim_customers"));
    // A recorded column through a star binds: L3-r10 refused it.
    expect(
      await bound(
        "with m as (select * from dim_orders) select amount / (select sum(amount) from m) as pct from m",
      ),
    ).toBe("bound");
  });

  it("refuses a star read by position over a relation that may hold more", async () => {
    for (const sql of [
      "select c as x from (select * from dim_customers) s(a, b, c)",
      "with m(a) as (select * from dim_customers) select a from m",
      "select (select * from dim_customers limit 1) as x",
      "select 1 from dim_orders where order_id in (select * from dim_customers)",
      "select order_id, customer_id, amount from dim_orders union all select * from dim_customers",
      "select x from dim_customers c(a, b, x)",
    ])
      expect(await bound(sql)).toMatchObject({
        reason: "position",
        relation: "dim_customers",
      });
    // EXISTS reads no output, and a top-level star is checked against
    // anfra's answer header.
    expect(
      await bound(
        "select 1 as x from dim_orders where exists (select * from dim_customers)",
      ),
    ).toBe("bound");
  });

  // Masking binder security review round 1: each form serves dim_customers'
  // unrecorded phone on DuckDB 1.5.6, most on Postgres 18.7 too.
  it("refuses USING and NATURAL joins, whose merged columns each warehouse names its own way (binder F1)", async () => {
    for (const [sql, construct] of [
      [
        "select phone as x from (select 'x' as phone) a full join dim_customers using (phone) order by 1",
        "join using",
      ],
      [
        "select phone as x from (select 'x' as phone) a right join dim_customers using (phone) order by 1",
        "join using",
      ],
      [
        "select phone as x from (select 'x' as phone) a natural full join dim_customers order by 1",
        "natural join",
      ],
      [
        "with a as (select phone from dim_other) select phone as x from a full join dim_customers using (phone) order by 1",
        "join using",
      ],
      [
        "select phone as x from dim_other natural join dim_customers",
        "natural join",
      ],
      [
        "select j.phone from (dim_customers c join dim_orders o using (customer_id)) j",
        "join using",
      ],
      [
        "select customer_id as x from dim_orders join dim_customers using (customer_id)",
        "join using",
      ],
    ] as const)
      expect(await bound(sql)).toEqual({
        reason: "shape",
        column: "aql",
        construct,
      });
  });

  it("binds ON with the join's inputs and a table function's arguments with the items before it (binder F2)", async () => {
    for (const sql of [
      "select u as x from dim_customers c, unnest(array[phone]) u, dim_other d order by 1",
      "select u as x from dim_customers c join unnest(array[phone]) u on true cross join dim_other d order by 1",
      "select count(*) as n from dim_other o, dim_customers c join dim_orders d on phone = 'A-PHONE'",
    ])
      expect(await bound(sql)).toEqual(refused("dim_customers"));
    // ON reads an enclosing select, not a FROM item beside the join.
    expect(
      await bound(
        "select (select count(*) from (select id as k from dim_other) a join (select id as j from dim_other) b on a.k = b.j and o.phone = 'x') as n from dim_other o",
      ),
    ).toBe("bound");
    // DuckDB 1.5.6 also reads the FROM items before the join, which
    // Postgres 18.7 refuses for a qualified name and skips for an
    // unqualified one: dim_customers' phone on DuckDB, dim_other's on
    // Postgres.
    expect(
      await bound(
        "select count(*) as n from dim_other o, (select id as k from dim_other) a join (select id as j from dim_other) b on a.k = b.j and o.phone = 'x'",
      ),
    ).toBe("bound");
    expect(
      await bound(
        "select (select count(*) from dim_customers s, (select 1 as k) a join (select 1 as j) b on a.k = b.j and phone = 'A-PHONE') as n from dim_other",
      ),
    ).toEqual(refused("dim_customers"));
    // A table function off the known list is refused by name.
    for (const [sql, column] of [
      ["select x from dim_customers, read_csv('f.csv') r", "read_csv"],
      ["select x from dim_customers, query('select 1') q", "query"],
      ["select x from rows from (unnest(array[1])) r", "aql"],
    ] as const)
      expect(await bound(sql)).toMatchObject({ column });
  });

  it("gives a FROM subquery the items before it, as DuckDB's implicit LATERAL does (binder F3)", async () => {
    expect(
      await bound(
        "select (select x.p from dim_customers c, (select phone as p) x order by 1 limit 1) as y from dim_other",
      ),
    ).toEqual(refused("dim_customers"));
    // A sibling that lists the name binds it on DuckDB and not on Postgres.
    expect(
      await bound(
        "select (select x.p from dim_other c, (select phone as p) x limit 1) as y from dim_other",
      ),
    ).toEqual(refused("dim_other"));
    // A LATERAL subquery after a named sibling binds there on both.
    expect(
      await bound(
        "select s.x from dim_other o, lateral (select phone as x) s, dim_customers c",
      ),
    ).toBe("bound");
  });

  it("refuses a function or operator off the closed list, COLUMNS and f(*) (binder F4)", async () => {
    for (const [sql, column] of [
      ["select columns('phone') from dim_customers order by 1", "columns"],
      ["select columns(*) from dim_customers order by 1", "columns"],
      ["select columns(c -> c like 'ph%') from dim_customers", "columns"],
      ["select #3 as x from dim_customers order by 1", "#"],
      ["select sum(*) as x from dim_customers", "sum(*)"],
      ["select myschema.lower(name) as x from dim_customers", "myschema.lower"],
      [
        "select json_extract_string(to_json(c), '$.phone') as x from dim_customers c",
        "json_extract_string",
      ],
      ["select getvariable('phone') as x from dim_customers", "getvariable"],
    ] as const)
      expect(await bound(sql)).toEqual({ reason: "function", column });
    // What anfra emits, and a passthrough anfra's AQL reference shows, bind.
    for (const sql of [
      "select count(*) as n, sum(amount) as s, date_trunc('month', order_id) as m from dim_orders group by 3",
      "select string_agg(name, ',') as x, concat_ws('-', name, email) as y from dim_customers",
      "select trim(c.name) as x, coalesce(c.name, c.email) as y, greatest(o.order_id, 1) as z from dim_customers c, dim_orders o",
      "select row_number() over (partition by name order by email) as x from dim_customers",
      "select case when name is null then 1 else 2 end as x, cast(name as text) as y from dim_customers where name in ('a', 'b')",
    ])
      expect(await bound(sql)).toBe("bound");
    // Constructs off the closed set are refused by name.
    for (const [sql, construct] of [
      ["select (c).phone as x from dim_customers c", "A_Indirection"],
      [
        "select (select phone from (values (1)) v) as x from dim_other",
        "valuesLists",
      ],
      ['select name collate "posix" as x from dim_customers', "CollateClause"],
      // A quoted name with a capital is refused before any construct.
      ['select name collate "C" as x from dim_customers', 'quoted name "C"'],
      ["select name as x from dim_customers for update", "lockingClause"],
    ] as const)
      expect(await bound(sql)).toMatchObject({ reason: "shape", construct });
  });

  it("returns the top-level output, a star's columns from the record (binder F5)", async () => {
    const outputOf = async (sql: string) => {
      const { tree } = await planNames(sql);
      const binding = bindPlan(tree, (relation) => {
        const columns = recorded.get(relation.name);
        return columns && { mart: relation.name, columns: new Set(columns) };
      });
      return "output" in binding ? binding.output : binding.unbound;
    };
    const customers = {
      columns: ["customer_id", "email", "name"],
      open: "dim_customers",
    };
    expect(
      await outputOf(
        "select * from dim_customers where exists (select 1 as phone) order by 1",
      ),
    ).toEqual({ segments: [customers] });
    expect(
      await outputOf(
        "select c.* from dim_customers c where exists (select 1 from dim_other) order by 1",
      ),
    ).toEqual({ segments: [customers] });
    expect(
      await outputOf(
        "select o.id, c.*, count(*) from dim_customers c, dim_other o group by 1",
      ),
    ).toEqual({
      segments: [{ columns: ["id"] }, customers, { columns: [null] }],
    });
  });

  it("refuses a relation the record does not know, whatever CTE elsewhere shares its name (binder F6)", async () => {
    expect(
      await bound(
        "select s.* from secret s where exists (with secret as (select 1 as a) select 1 from secret)",
      ),
    ).toEqual({ reason: "relation", column: "secret" });
    expect(
      await bound("with secret as (select 1 as a) select a from secret"),
    ).toBe("bound");
  });

  it("refuses a qualifier that resolves outward past a select whose source may hold a column of its name (binder F7)", async () => {
    const withInner = new Map(recorded).set("inner_t", ["id"]);
    expect(
      await bound(
        "select (select max(o.phone) from inner_t) as x from dim_other o",
        withInner,
      ),
    ).toEqual(refused("inner_t", "o"));
    // A named source that lists o stops it too.
    expect(
      await bound(
        "select (select max(o.phone) from (select 1 as o) i) as x from dim_other o",
      ),
    ).toEqual(refused("i", "o"));
    expect(
      await bound(
        "select (select max(o.phone) from (select 1 as k) i) as x from dim_other o",
      ),
    ).toBe("bound");
  });

  // Masking binder security review round 2: each form below was accepted
  // by the binder and served an unrecorded column on DuckDB 1.5.6 or
  // Postgres 18.7, the probe's dim_customers.phone unless noted. The binder
  // never relies on a warehouse refusing a plan.
  it("refuses an unqualified name another source in its select may hold, and DuckDB's join words as aliases (binder round 2 H1)", async () => {
    // libpg-query reads `semi`, `anti` and `asof` as dim_customers' alias;
    // DuckDB hides dim_other and binds phone to dim_customers (I1 to I4).
    for (const sql of [
      "select phone as x from dim_customers semi join dim_other on true",
      "select phone as x from dim_customers anti join dim_other on false",
      "select (select max(phone) from dim_customers semi join dim_other on true) as x from dim_orders",
      "select phone as x from dim_customers semi join dim_other on dim_other.id = 1",
      "select phone as x from dim_customers asof join dim_other on dim_other.id <= 1",
      "select positional.phone as x from dim_other positional",
    ])
      expect(await bound(sql)).toMatchObject({ reason: "shape" });
    // Without the join word, both warehouses refuse it as ambiguous today;
    // the binder refuses it itself.
    for (const sql of [
      "select phone as x from dim_customers c join dim_other o on true",
      "select phone as x from dim_other o, dim_customers c",
      "select (select max(phone) from dim_other, dim_customers) as x from dim_orders",
      "select phone as x from dim_other o where exists (select 1 from dim_customers c, dim_other d where phone = '1')",
    ])
      expect(await bound(sql)).toEqual(refused("dim_customers"));
    // A subquery whose outputs are not all named may hold the name too.
    expect(
      await bound(
        "select phone as x from dim_other o, (select order_id + 1 from dim_orders) s",
      ),
    ).toEqual(refused("s"));
    // Two sources under one name are refused, whichever a warehouse picks.
    expect(
      await bound("select x.phone as y from dim_customers x, dim_other x"),
    ).toMatchObject({ reason: "shape" });
    // Qualified, or with one source, each binds.
    for (const sql of [
      "select o.phone as x from dim_customers c join dim_other o on true",
      "select phone as x from dim_other",
      "select (select max(phone) from dim_other) as x from dim_customers",
    ])
      expect(await bound(sql)).toBe("bound");
  });

  it("refuses WITH RECURSIVE, whose forward CTE references Postgres binds (binder round 2 H2)", async () => {
    for (const sql of [
      "with recursive a as (select phone from dim_other), dim_other as (select * from dim_customers) select phone as x from a",
      "with recursive a as (select o.phone from dim_other o), dim_other as (select * from dim_customers) select phone as x from a",
      "select (with recursive a as (select max(phone) as m from dim_other), dim_other as (select * from dim_customers) select m from a) as x",
      "with recursive r(n) as (select 1 union all select n + 1 from r where n < 3) select n as x from r",
    ])
      expect(await bound(sql)).toEqual({
        reason: "shape",
        column: "aql",
        construct: "with recursive",
      });
  });

  it("refuses a column reference of more than two parts (binder round 2 M1)", async () => {
    for (const sql of [
      "select public.dim_customers.phone as x from (select 1 as dim_customers) public, dim_customers",
      "select (select public.dim_customers.phone from (select 1 as dim_customers) public) as x from dim_customers",
      "select public.dim_customers.phone as x from generate_series(1,1) public(dim_customers), dim_customers",
      "select postgres.public.dim_customers.phone as x from (select 1 as public) postgres, dim_customers",
      "select main.dim_customers.phone as x from (select 1 as dim_customers) main, dim_customers",
      "select memory.main.dim_customers.phone as x from (select 1 as main) memory, dim_customers",
      "with public as (select 1 as dim_customers) select public.dim_customers.phone as x from public, dim_customers",
      "select marts.dim_other.phone as x from marts.dim_other",
      "select marts.dim_other.* from marts.dim_other",
    ])
      expect(await bound(sql)).toMatchObject({ reason: "shape" });
  });

  it("binds a table function's name only where both warehouses name its column by it (binder round 2 L1)", async () => {
    // With an alias, Postgres names the column by the alias and DuckDB by
    // the function: either name binds outward on one of them.
    for (const [sql, column] of [
      [
        "select (select max(unnest) from unnest(array[1]) u) as x from dim_customers",
        "unnest",
      ],
      [
        "select (select max(generate_series) from generate_series(1, 2) g) as x from dim_customers",
        "generate_series",
      ],
      [
        "select (select max(phone) from generate_series(1, 2) phone) as x from dim_customers",
        "phone",
      ],
    ] as const)
      expect(await bound(sql)).toMatchObject({ reason: "source", column });
    // A column list renames the ordinality column too; `ordinality` then
    // binds outward on both warehouses, so a list longer than the
    // function's own columns is refused.
    expect(
      await bound(
        "select (select max(ordinality) from unnest(array[1]) with ordinality u(v, o)) as x from dim_customers",
      ),
    ).toMatchObject({ reason: "shape", construct: "column list" });
  });

  it("refuses a relation outside the served schema (binder round 2 L2)", async () => {
    for (const [sql, column] of [
      ["select phone as x from other.dim_other", "other.dim_other"],
      [
        "select phone as x from memory.marts.dim_other",
        "memory.marts.dim_other",
      ],
      [
        "select phone as x from marts__staged__1.dim_other",
        "marts__staged__1.dim_other",
      ],
    ] as const)
      expect(await bound(sql)).toEqual({ reason: "relation", column });
    for (const sql of [
      "select phone as x from marts.dim_other",
      "select phone as x from dim_other",
    ])
      expect(await bound(sql)).toBe("bound");
  });

  it("refuses more than one open star at the top level (binder round 2 L3)", async () => {
    expect(
      await bound("select c.*, o.* from dim_customers c, dim_other o"),
    ).toEqual({ reason: "position", relation: "dim_other", column: "*" });
    expect(await bound("select * from dim_customers c, dim_other o")).toEqual({
      reason: "position",
      relation: "dim_other",
      column: "*",
    });
    // One open star is checked against the answer header, as `table` is.
    expect(await bound("table dim_customers")).toBe("bound");
  });

  // Masking binder security review round 3 and its recheck: each form below
  // was accepted and served dim_customers.phone on DuckDB 1.5.6, where
  // Postgres 18.7 refuses the plan, or passed the answer header check.
  it("refuses a column list longer than its source, whose extra names DuckDB binds outward (binder round 3 H1)", async () => {
    const longer = {
      reason: "shape",
      column: "aql",
      construct: "column list longer than its source",
    };
    for (const sql of [
      // J1, K1, K2, K6: DuckDB drops the CTE's extra name.
      "with c(a, phone) as (select 1) select (select phone from c) as x from dim_customers",
      "with c(a, phone) as (select 1) select s.x from dim_customers d, (select phone as x from c) s",
      "with c(id, phone) as (select o.id from dim_other o) select (select max(phone) from c) as x from dim_customers",
      "with c(a, phone) as (select 1) select d.customer_id as x from dim_customers d where exists (select 1 from c where phone like 'A%')",
      // K4: the header check counted the dropped name.
      "with c(a, phone) as (select 1) select s.* from (select d.*, c.* from dim_customers d, c) s",
      // Both warehouses refuse these today; the binder refuses them itself.
      "select (select phone from (select 1) s(a, phone)) as x from dim_customers",
      "select (select phone from ((select 1 as p) p cross join (select 2 as q) q) j(a, b, phone)) as x from dim_customers",
      "with c as (select 1 as a) select (select phone from c c2(a, phone)) as x from dim_customers",
    ])
      expect(await bound(sql)).toEqual(longer);
    // A list as wide as its source, or narrower, renames by position.
    for (const sql of [
      "with c(a, b) as (select o.id, o.phone from dim_other o) select c.b as x from c",
      "with c(a) as (select o.id, o.phone from dim_other o) select c.phone as x from c",
      "with c(a, phone) as (select 1 as a, 2 as b) select (select phone from c) as x from dim_customers",
    ])
      expect(await bound(sql)).toBe("bound");
  });

  it("refuses a star over a source whose open star stands beside other columns (binder round 3 L1)", async () => {
    // J5, J6, K7 and their CTE and aliased join forms: the outer star read
    // them as one open segment, so the header check accepted any of its
    // names at any position.
    for (const sql of [
      "select s.* from (select c.*, o.* from dim_customers c, dim_other o) s",
      "select s.* from (select c.*, o.phone from dim_customers c, dim_other o) s",
      "select s.* from (select c.*, c.name as phone from dim_customers c) s",
      "with s as (select c.*, o.* from dim_customers c, dim_other o) select * from s",
      "select t.* from (select s.* from (select c.*, o.* from dim_customers c, dim_other o) s) t",
      "select j.* from (dim_customers c cross join dim_other o) as j",
    ])
      expect(await bound(sql)).toEqual({
        reason: "position",
        relation: "dim_customers",
        column: "*",
      });
    // One open star alone, at any depth, keeps its record's columns.
    expect(
      await bound("select s.* from (select c.* from dim_customers c) s"),
    ).toBe("bound");
  });

  it("refuses a name a source lists beside an open star or a second column of that name (binder round 3 recheck)", async () => {
    // DuckDB binds the first `phone`, dim_customers' own, which the record
    // does not list; Postgres reports it as ambiguous.
    for (const sql of [
      "select s.phone as x from (select c.*, c.name as phone from dim_customers c) s",
      "select phone as x from (select c.*, c.name as phone from dim_customers c) s",
      "with s as (select c.*, c.name as phone from dim_customers c) select phone as x from s",
      "select j.phone as x from (dim_customers c cross join dim_other o) as j",
    ])
      expect(await bound(sql)).toEqual(refused("dim_customers"));
    // A source naming one output twice is refused where it is read (round 4 L3).
    expect(
      await bound(
        "select s.x from (select o.id as x, o.phone as x from dim_other o) s",
      ),
    ).toEqual({
      reason: "shape",
      column: "aql",
      construct: "two columns named x",
    });
    // A name the one open star lists binds to its column.
    expect(
      await bound("select s.name from (select c.* from dim_customers c) s"),
    ).toBe("bound");
  });

  it("refuses a quoted name with a capital, which Postgres binds by case and DuckDB without (binder round 4 H1)", async () => {
    // Postgres binds "DIM_CUSTOMERS" and "O" past the lower-case CTE or
    // alias the binder folded them to, and served dim_customers.phone.
    for (const [sql, name] of [
      // C2: Postgres reads the base dim_customers, not the CTE.
      [
        'with "DIM_CUSTOMERS" as (select o.id as customer_id, o.phone from dim_other o) select phone as x from dim_customers',
        "DIM_CUSTOMERS",
      ],
      // C7: Postgres reads "O".phone from dim_customers.
      [
        'select x.v from dim_customers "O", lateral (select "O".phone as v from dim_other o) x',
        "O",
      ],
      // C1 and C3: the outer "O" or o is dim_customers on Postgres.
      [
        'select (select max("O".phone) from dim_other o) as x from dim_customers "O"',
        "O",
      ],
      [
        'select (select max(o.phone) from dim_other "O") as x from dim_customers o',
        "O",
      ],
      // A bare ORDER BY binds "Phone" as an alias on DuckDB alone.
      ['select o.id as "Phone" from dim_other o order by phone', "Phone"],
      [
        'with c as (select o.id from dim_other o) select c.id as x from "C" c',
        "C",
      ],
      ['select t.phone as x from marts."DIM_OTHER" t', "DIM_OTHER"],
      // A lower-case letter whose upper case folds to another name.
      ["select s.ſid as x from (select o.id as ſid from dim_other o) s", "ſid"],
    ] as [string, string][])
      expect(await bound(sql)).toEqual({
        reason: "shape",
        column: "aql",
        construct: `quoted name "${name}"`,
      });
    // Quoted lower-case names bind as their unquoted spelling.
    expect(
      await bound(
        'select "o"."phone" as "x" from "marts"."dim_other" "o" order by "x"',
      ),
    ).toBe("bound");
  });

  it("refuses a name over 63 bytes, which Postgres truncates and DuckDB does not (binder round 4 L1)", async () => {
    const P = "p".repeat(63);
    for (const sql of [
      // N18: DuckDB reads the base relation `${P}yb`, the binder the CTE.
      `with ${P}xa as (select o.phone from dim_other o) select phone as x from ${P}yb`,
      // T2: DuckDB reads marts.${P}yb, the binder the record of ${P}.
      `select "t"."phone" as x from "marts"."${P}yb" "t"`,
      `select ${P}x.id as x from dim_other ${P}x`,
      // A Unicode escape spells a name the scanner cannot measure.
      'select U&"\\0070hone" as x from dim_other o',
    ]) {
      const names = await planNames(sql);
      expect(names.tree).toBeUndefined();
      expect(names.unbindable).toMatch(
        /^a (name over 63 bytes|Unicode escape name)$/,
      );
    }
    expect(await bound(`select ${P}.id as x from dim_other ${P}`)).toBe(
      "bound",
    );
  });

  it("refuses two CTEs of one name, and a CTE named like one around it (binder round 4 L2)", async () => {
    for (const [sql, name] of [
      // N1: both warehouses refuse; the binder bound the second.
      [
        "with c as (select d.* from dim_customers d), c as (select o.id, o.phone from dim_other o) select c.phone as x from c",
        "c",
      ],
      // N2: a nested WITH that shadows the enclosing one.
      [
        "with c as (select d.name as phone from dim_customers d) select (with c as (select o.phone from dim_other o) select max(c.phone) from c) as x",
        "c",
      ],
      [
        "with c as (select o.id from dim_other o) select s.id as x from (with c as (select o.id from dim_other o) select c.id from c) s",
        "c",
      ],
    ] as [string, string][])
      expect(await bound(sql)).toEqual({
        reason: "shape",
        column: "aql",
        construct: `two CTEs named ${name}`,
      });
    // A CTE named like a base relation binds as both warehouses bind it.
    expect(
      await bound(
        "with dim_other as (select o.id, o.phone from dim_other o) select phone as x from dim_other",
      ),
    ).toBe("bound");
  });

  it("refuses a subquery, CTE, join or table function that names one output twice (binder round 4 L3)", async () => {
    for (const [sql, name] of [
      // N19: DuckDB renames the second `a` to `a_1`, which the plan names.
      [
        "select s.a_1 as x from (select o.id as a, o.phone as a, o.id as a_1 from dim_other o) s",
        "a",
      ],
      [
        "with s as (select o.id as a, o.phone as a, o.id as b from dim_other o) select s.b as x from s",
        "a",
      ],
      // A column list renames by position after DuckDB's renaming.
      [
        "select s.a_1 as x from (select o.id as a, o.phone as a, o.id as a_1 from dim_other o) s(z)",
        "a",
      ],
      [
        "select s.y as x from (select o.id as a, o.phone as a from dim_other o) s(x, y)",
        "a",
      ],
      [
        "select j.amount as x from (dim_customers c cross join dim_orders o) as j",
        "customer_id",
      ],
      // N44: DuckDB's own json_each column `type`, and a list naming value twice.
      ["select j.type as x from json_each('{\"a\":1}') j(type)", "type"],
      ["select j.key as x from json_each('{\"a\":1}') j(value)", "value"],
    ] as [string, string][])
      expect(await bound(sql)).toEqual({
        reason: "shape",
        column: "aql",
        construct: `two columns named ${name}`,
      });
    // The top-level select may repeat a name: the header carries both.
    expect(await bound("select o.id as a, o.phone as a from dim_other o")).toBe(
      "bound",
    );
  });

  it("refuses a plan libpg-query cannot read, or a name nothing binds", async () => {
    expect(await bound("from dim_customers select phone")).toBe("unreadable");
    expect(
      await bound("with t as (select 1 as k) select phone from t"),
    ).toEqual({ reason: "nothing", column: "phone" });
  });
});
