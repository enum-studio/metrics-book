import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { roleUrl } from "../../test/database.js";
import {
  DATA_FRESHNESS_STATEMENT,
  freshnessRows,
} from "./catalog-data-freshness.js";
import { catalogGraph, type CatalogGraph } from "./catalog-graph.js";

// The statement as it was before it judged every node's datasets in one hash
// join. It stays here as the reference: the rewrite must answer exactly as it
// did.
const REFERENCE_STATEMENT = `with recursive visible as materialized (
    select id,kind,name,label,attrs,datasets
      from catalog_node
     where ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
       and not (kind = 'report' and id <> all($2::text[]))
       and kind in ('metric','dataset','model','dimension','dbt_model','dbt_column',
                    'source','resource','raw_table','raw_column')
       and not (attrs @> '{"hidden": true}'::jsonb)
  ), eligible as materialized (
    select v.* from visible v
     where cardinality(v.datasets) > 0
       and exists (select 1 from visible where attrs->>'freshness_run_id' = $6)
       and not exists (
         select 1 from unnest(v.datasets) as membership(name)
           left join visible policy on policy.id = 'dataset:' || membership.name
          where membership.name is null or membership.name <> all($4::text[])
             or policy.kind is distinct from 'dataset'
             or policy.name is distinct from membership.name
             or policy.attrs->'row_scoped' is distinct from 'false'::jsonb
       )
  ), dependencies as materialized (
    select e.child_id as node_id, e.parent_id as input_id
      from catalog_edge e
      join eligible n on n.id = e.child_id
     where (n.kind = 'dbt_model' and e.edge_type = 'depends_on' and e.level = 'table')
        or (n.kind = 'model' and e.edge_type = 'reads' and e.level = 'table')
        or (n.kind = 'dataset' and e.edge_type = 'contains' and e.level = 'table')
        or (n.kind in ('dimension','dbt_column','raw_column') and e.edge_type = 'contains' and e.level = 'column')
        or (n.kind = 'metric' and e.edge_type in ('uses','built_from'))
    union
    select e.parent_id, e.child_id
      from catalog_edge e
      join eligible n on n.id = e.parent_id
     where e.level = 'table'
       and ((n.kind = 'source' and e.edge_type = 'contains')
         or (n.kind = 'resource' and e.edge_type = 'loads'))
  ), upstream(id) as (
    select id from eligible where id = any($3::text[])
    union
    select eligible.id from upstream
      join dependencies d on d.node_id = upstream.id
      join eligible on eligible.id = d.input_id
  ), reached as materialized (
    select id from upstream limit $5
  )
  select n.id, n.kind, coalesce(n.label,n.name) as label,
         jsonb_strip_nulls(jsonb_build_object(
           'freshness_run_id', n.attrs->'freshness_run_id',
           'transformed_at', n.attrs->'transformed_at',
           'ingested_at', n.attrs->'ingested_at',
           'read_at', n.attrs->'read_at',
           'checked_at', n.attrs->'checked_at',
           'freshness_inputs_incomplete', n.attrs->'freshness_inputs_incomplete',
           'frozen', n.attrs->'frozen'
         )) as evidence,
         coalesce(array_agg(reached_input.id order by reached_input.id)
           filter (where reached_input.id is not null), '{}') as parents,
         coalesce(bool_or(d.input_id is not null and reached_input.id is null), false) as withheld
    from reached
    join eligible n on n.id = reached.id
    left join dependencies d on d.node_id = n.id
    left join reached reached_input on reached_input.id = d.input_id
   group by n.id, n.kind, n.label, n.name, n.attrs`;

// The membership check of DATA_FRESHNESS_STATEMENT, and the `not in` form it
// replaced (#3), for the hash memory case below.
const CLEARED = `), cleared as materialized (
    select v.id
      from visible v
      cross join unnest(v.datasets) as membership(name)
      left join visible policy on policy.id = 'dataset:' || membership.name
     group by v.id
    having bool_and(membership.name is not null
                    and coalesce(membership.name = any($4::text[]), false)
                    and policy.kind is not distinct from 'dataset'
                    and policy.name is not distinct from membership.name
                    and policy.attrs->'row_scoped' is not distinct from 'false'::jsonb)
  ), eligible as materialized (
    select v.* from visible v
      join cleared using (id)
     where exists (select 1 from visible where attrs->>'freshness_run_id' = $6)
  ),`;
const NOT_IN = `), blocked as materialized (
    select v.id
      from visible v
      cross join unnest(v.datasets) as membership(name)
      left join visible policy on policy.id = 'dataset:' || membership.name
     where membership.name is null or membership.name <> all($4::text[])
        or policy.kind is distinct from 'dataset'
        or policy.name is distinct from membership.name
        or policy.attrs->'row_scoped' is distinct from 'false'::jsonb
  ), eligible as materialized (
    select v.* from visible v
     where cardinality(v.datasets) > 0
       and exists (select 1 from visible where attrs->>'freshness_run_id' = $6)
       and v.id not in (select id from blocked)
  ),`;

const RUN = "run-current";

// One dataset's lineage per k, with the shapes the statement must judge:
// datasets that are row-scoped (k % 5), without a row_scoped flag (k % 13),
// named unlike their id (k % 11), hidden (k % 17) or missing (k % 19); nodes
// in two datasets (k % 3); template nodes (k % 4); metrics built from another
// dataset's metric (k % 6); and inputs flagged incomplete (k % 7). Each
// dataset has `columns` dimensions, dbt columns and raw columns.
const SEED = [
  `insert into catalog_node (id, kind, layer, name, label, dataset, datasets, attrs)
   select 'dataset:d' || k, 'dataset', 'semantic', case when k % 11 = 0 then 'D' || k else 'd' || k end,
          null, 'd' || k, array['d' || k],
          jsonb_strip_nulls(jsonb_build_object(
            'row_scoped', case when k % 13 = 0 then null else to_jsonb(k % 5 = 0) end,
            'hidden', case when k % 17 = 0 then true end,
            'freshness_run_id', $2::text,
            'transformed_at', '2026-11-01T00:00:00Z'))
     from generate_series(1, $1::int) k where k % 19 <> 0`,
  `insert into catalog_node (id, kind, layer, name, label, dataset, datasets, attrs)
   select 'metric:m' || k, 'metric', 'semantic', 'm' || k, 'Metric ' || k, 'd' || k, array['d' || k], '{}'
     from generate_series(1, $1::int) k
   union all
   select 'model:m' || k, 'model', 'semantic', 'm' || k, null, null, array['d' || k],
          jsonb_build_object('freshness_run_id', $2::text)
     from generate_series(1, $1::int) k
   union all
   select 'dbt_model:fct_' || k, 'dbt_model', 'mart', 'fct_' || k, null, null,
          case when k % 3 = 0 then array['d' || k, 'd' || (k % $1::int + 1)] else array['d' || k] end,
          jsonb_build_object('freshness_run_id', $2::text,
            'transformed_at', '2026-11-' || lpad((k % 28 + 1)::text, 2, '0') || 'T06:00:00Z')
     from generate_series(1, $1::int) k
   union all
   select 'dbt_model:stg_' || k, 'dbt_model', 'staging', 'stg_' || k, null, null, array['d' || k],
          case when k % 8 = 0 then '{}'::jsonb else jsonb_build_object('freshness_run_id', $2::text,
            'transformed_at', '2026-11-' || lpad((k % 27 + 1)::text, 2, '0') || 'T05:00:00Z') end
     from generate_series(1, $1::int) k
   union all
   select 'raw_table:raw.t_' || k, 'raw_table', 'raw', 't_' || k, 'Table ' || k, null,
          case when k % 3 = 1 then array['d' || k, 'd' || ((k + $1::int - 2) % $1::int + 1)] else array['d' || k] end,
          jsonb_strip_nulls(jsonb_build_object('freshness_run_id', $2::text,
            'ingested_at', '2026-11-' || lpad((k % 26 + 1)::text, 2, '0') || 'T04:00:00Z',
            'read_at', '2026-11-' || lpad((k % 26 + 1)::text, 2, '0') || 'T03:00:00Z',
            'checked_at', case when k % 10 = 0 then '2026-11-28T03:00:00Z' end,
            'freshness_inputs_incomplete', case when k % 7 = 0 then true end,
            'frozen', case when k % 9 = 0 then true end))
     from generate_series(1, $1::int) k
   union all
   select 'source:s_' || k, 'source', 'source', 's_' || k, null, null, array['d' || k], '{}'
     from generate_series(1, $1::int) k
   union all
   select 'resource:r_' || k, 'resource', 'raw', 'r_' || k, null, null, array['d' || k],
          jsonb_build_object('freshness_run_id', $2::text)
     from generate_series(1, $1::int) k
   union all
   select 'template:ecommerce/dbt_model:tpl_' || k, 'dbt_model', 'intermediate', 'tpl_' || k, null, null,
          case when k % 8 = 0 then '{}'::text[] else array['d' || k] end,
          jsonb_build_object('freshness_run_id', $2::text, 'transformed_at', '2026-10-01T00:00:00Z')
     from generate_series(1, $1::int) k where k % 4 = 0
   union all
   select 'dimension:m' || k || '.c' || c, 'dimension', 'semantic', 'c' || c, null, null, array['d' || k], '{}'
     from generate_series(1, $1::int) k, generate_series(1, $3::int) c
   union all
   select 'dbt_column:fct_' || k || '.c' || c, 'dbt_column', 'mart', 'c' || c, null, null, array['d' || k],
          case when c % 2 = 0 then '{"hidden": true}'::jsonb else '{}'::jsonb end
     from generate_series(1, $1::int) k, generate_series(1, $3::int) c
   union all
   select 'raw_column:raw.t_' || k || '.c' || c, 'raw_column', 'raw', 'c' || c, null, null, array['d' || k], '{}'
     from generate_series(1, $1::int) k, generate_series(1, $3::int) c`,
  `insert into catalog_edge (child_id, parent_id, level, edge_type)
   select 'metric:m' || k, 'model:m' || k, 'table', 'uses' from generate_series(1, $1::int) k
   union all
   select 'metric:m' || k, 'metric:m' || (k - 1), 'table', 'built_from' from generate_series(2, $1::int) k where k % 6 = 0
   union all
   select 'dataset:d' || k, 'model:m' || k, 'table', 'contains' from generate_series(1, $1::int) k where k % 19 <> 0
   union all
   select 'model:m' || k, 'dbt_model:fct_' || k, 'table', 'reads' from generate_series(1, $1::int) k
   union all
   select 'dbt_model:fct_' || k, 'dbt_model:stg_' || k, 'table', 'depends_on' from generate_series(1, $1::int) k
   union all
   select 'dbt_model:fct_' || k, 'template:ecommerce/dbt_model:tpl_' || k, 'table', 'depends_on' from generate_series(1, $1::int) k where k % 4 = 0
   union all
   select 'dbt_model:stg_' || k, 'raw_table:raw.t_' || k, 'table', 'depends_on' from generate_series(1, $1::int) k
   union all
   select 'dbt_model:stg_' || k, 'raw_table:raw.t_' || (k - 1), 'table', 'depends_on' from generate_series(2, $1::int) k where k % 3 = 2
   union all
   select 'raw_table:raw.t_' || k, 'source:s_' || k, 'table', 'contains' from generate_series(1, $1::int) k
   union all
   select 'raw_table:raw.t_' || k, 'resource:r_' || k, 'table', 'loads' from generate_series(1, $1::int) k
   union all
   select 'dimension:m' || k || '.c' || c, 'dbt_column:fct_' || k || '.c' || c, 'column', 'contains'
     from generate_series(1, $1::int) k, generate_series(1, $2::int) c
   union all
   select 'dbt_column:fct_' || k || '.c' || c, 'raw_column:raw.t_' || k || '.c' || c, 'column', 'contains'
     from generate_series(1, $1::int) k, generate_series(1, $2::int) c
   union all
   select 'raw_column:raw.t_' || k || '.c' || c, 'raw_table:raw.t_' || k, 'column', 'contains'
     from generate_series(1, $1::int) k, generate_series(1, $2::int) c`,
];

const pool = new pg.Pool({ connectionString: roleUrl("migrator") });
let client: pg.PoolClient;

// Each catalog lives in a transaction that is rolled back, so the test reads
// exactly the nodes it seeded and leaves the worker's database as it was.
async function withCatalog<T>(
  datasets: number,
  columns: number,
  work: () => Promise<T>,
): Promise<T> {
  await client.query("begin");
  try {
    await client.query("delete from catalog_node");
    for (const statement of SEED)
      await client.query(
        statement,
        statement.includes("catalog_edge")
          ? [datasets, columns]
          : [datasets, RUN, columns].slice(0, statement.includes("$3") ? 3 : 2),
      );
    await client.query("analyze catalog_node, catalog_edge");
    return await work();
  } finally {
    await client.query("rollback");
  }
}

type Parameters = [string[], string[], string[], string[], number, string];
type Row = {
  id: string;
  kind: string;
  label: string;
  evidence: unknown;
  parents: string[];
  withheld: boolean;
};

// The statement has no order by and the caller reads its rows into a map, so
// rows are compared in id order, the one order both statements can be held to.
async function answers(statement: string, parameters: Parameters) {
  const { rows } = await client.query<Row>(statement, parameters);
  return rows.sort((left, right) =>
    left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
  );
}

const asSets = (rows: Row[]) =>
  rows.map((row) => ({ ...row, parents: [...row.parents].sort() }));
function walked(
  graph: CatalogGraph,
  [allowed, reports, roots, unrestricted, limit]: Parameters,
  publication: string | null,
) {
  return asSets(
    freshnessRows(
      graph,
      [allowed, reports],
      roots,
      unrestricted,
      limit,
      publication,
    ),
  ).sort((left, right) =>
    left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
  );
}

beforeAll(async () => {
  client = await pool.connect();
});
afterAll(async () => {
  client.release();
  await pool.end();
});

const range = (from: number, to: number) =>
  Array.from(
    { length: to - from + 1 },
    (_, index) => `d${String(from + index)}`,
  );

describe("the data freshness statement", () => {
  it("answers exactly as the reference statement, for every viewer and target", async () => {
    const datasets = 60;
    const all = range(1, datasets);
    const viewers: Record<string, [string[], string[], string[]]> = {
      admin: [all, [], all],
      "admin, every dataset row-scoped": [all, [], []],
      "first half": [range(1, 30), [], range(1, 30)],
      "first half, some row rules": [
        range(1, 30),
        ["report:sales"],
        range(1, 30).filter((name) => Number(name.slice(1)) % 4 !== 0),
      ],
      "unrestricted beyond what is visible": [range(10, 20), [], all],
      "one dataset": [["d7"], [], ["d7"]],
      "one row-scoped dataset": [["d10"], [], ["d10"]],
      "no dataset": [[], [], all],
    };
    const metrics = (...ks: number[]) => ks.map((k) => `metric:m${String(k)}`);
    const targets: Record<string, string[]> = {
      ...Object.fromEntries(
        [1, 3, 6, 7, 10, 11, 12, 13, 17, 19, 24, 31, 60].map((k) => [
          `metric m${String(k)}`,
          metrics(k),
        ]),
      ),
      ...Object.fromEntries(
        [1, 3, 5, 7, 11, 12, 13, 17, 24, 38].map((k) => [
          `dataset d${String(k)}`,
          [`dataset:d${String(k)}`],
        ]),
      ),
      "page of metrics": metrics(1, 2, 3, 4, 6, 7, 9, 12, 14, 18, 24, 33),
      "page across visibility": metrics(5, 10, 11, 17, 19, 25, 40, 59),
      "model walk": [
        "metric:m8",
        "model:m8",
        "dbt_model:fct_8",
        "dbt_model:stg_8",
        "template:ecommerce/dbt_model:tpl_8",
        "raw_table:raw.t_8",
        "source:s_8",
        "resource:r_8",
        "dimension:m8.c1",
        "dbt_column:fct_8.c1",
        "raw_column:raw.t_8.c2",
      ],
    };
    const seen = { rows: 0, withheld: 0, parents: 0, empty: 0 };
    await withCatalog(datasets, 3, async () => {
      const graph = await catalogGraph(client);
      for (const [viewer, [allowed, reports, unrestricted]] of Object.entries(
        viewers,
      )) {
        for (const publication of [RUN, "run-stale"]) {
          for (const [target, roots] of Object.entries(targets)) {
            const parameters: Parameters = [
              allowed,
              reports,
              roots,
              unrestricted,
              3_001,
              publication,
            ];
            const expected = await answers(REFERENCE_STATEMENT, parameters);
            expect(
              await answers(DATA_FRESHNESS_STATEMENT, parameters),
              `${viewer}, ${target}, ${publication}`,
            ).toEqual(expected);
            // The walk on the kept graph answers the same rows; parents
            // compare as sets, as the caller reads them.
            expect(
              walked(graph, parameters, publication),
              `graph: ${viewer}, ${target}, ${publication}`,
            ).toEqual(asSets(expected));
            // Every viewer here sees a node of RUN, so the walk that asks for
            // no evidence, which the service uses, keeps to the same access.
            if (publication === RUN)
              expect(
                walked(graph, parameters, null),
                `graph: ${viewer}, ${target}, no evidence asked`,
              ).toEqual(asSets(expected));
            seen.rows += expected.length;
            seen.withheld += expected.filter((row) => row.withheld).length;
            seen.parents += expected.filter((row) => row.parents.length).length;
            if (expected.length === 0) seen.empty += 1;
          }
        }
        // A walk beyond the limit keeps as many rows as the reference does.
        const limited: Parameters = [
          allowed,
          reports,
          targets["page of metrics"] ?? [],
          unrestricted,
          4,
          RUN,
        ];
        expect(
          (await answers(DATA_FRESHNESS_STATEMENT, limited)).length,
          `${viewer}, limited`,
        ).toBe((await answers(REFERENCE_STATEMENT, limited)).length);
        expect(
          walked(graph, limited, RUN).length,
          `graph: ${viewer}, limited`,
        ).toBe((await answers(REFERENCE_STATEMENT, limited)).length);
      }
    });
    // The comparison covers answers with rows, withheld inputs, parents and
    // nothing at all, not only empty ones.
    expect(seen.rows).toBeGreaterThan(250);
    expect(seen.withheld).toBeGreaterThan(40);
    expect(seen.parents).toBeGreaterThan(150);
    expect(seen.empty).toBeGreaterThan(100);
  });

  // Rows each plan node read or produced, summed over its loops, as EXPLAIN
  // ANALYZE counts them. It depends on the plan, not on the machine's load.
  const planNode = z.object({
    "Actual Rows": z.number(),
    "Actual Loops": z.number(),
    "Rows Removed by Filter": z.number().optional(),
    "Rows Removed by Join Filter": z.number().optional(),
    get Plans() {
      return z.array(planNode).optional();
    },
  });
  type PlanNode = z.infer<typeof planNode>;
  const rowsTouched = (node: PlanNode): number =>
    node["Actual Loops"] *
      (node["Actual Rows"] +
        (node["Rows Removed by Filter"] ?? 0) +
        (node["Rows Removed by Join Filter"] ?? 0)) +
    (node.Plans ?? []).reduce((sum, child) => sum + rowsTouched(child), 0);
  async function work(statement: string, datasets: number, lowMemory = false) {
    return withCatalog(datasets, 4, async () => {
      // Postgres's smallest hash memory, for this transaction only: a hashed
      // subplan is planned only while its estimate fits here.
      if (lowMemory)
        await client.query(
          "set local work_mem = '64kB'; set local hash_mem_multiplier = 1",
        );
      const { rows } = await client.query<{ "QUERY PLAN": unknown }>(
        `explain (analyze, format json) ${statement}`,
        [
          range(1, datasets),
          [],
          ["metric:m1", "metric:m2", "metric:m3", "metric:m4", "metric:m6"],
          range(1, datasets),
          3_001,
          RUN,
        ],
      );
      const plan = z
        .array(z.object({ Plan: planNode }))
        .parse(rows[0]?.["QUERY PLAN"])[0]?.Plan;
      if (plan === undefined) throw new Error("EXPLAIN returned no plan");
      return rowsTouched(plan);
    });
  }

  it("reads a number of rows that grows linearly with the catalog", async () => {
    // 25 and 200 datasets seed about 450 and 3,600 nodes.
    const scale = 8;
    const small = await work(DATA_FRESHNESS_STATEMENT, 25);
    const large = await work(DATA_FRESHNESS_STATEMENT, 25 * scale);
    expect(large / small).toBeLessThan(2 * scale);
    // The same measure refuses the reference statement's quadratic plan, so
    // the bound above would catch a return to it.
    const referenceSmall = await work(REFERENCE_STATEMENT, 25);
    const referenceLarge = await work(REFERENCE_STATEMENT, 25 * scale);
    expect(referenceLarge / referenceSmall).toBeGreaterThan(2 * scale);
  });

  it("stays near linear when the blocked memberships outgrow Postgres's hash memory", async () => {
    const scale = 8;
    const small = await work(DATA_FRESHNESS_STATEMENT, 25, true);
    const large = await work(DATA_FRESHNESS_STATEMENT, 25 * scale, true);
    expect(large / small).toBeLessThan(2 * scale);
    // The `not in` form it replaced, in the same memory, rescans the blocked
    // list for every node: the case reaches the plan it guards against.
    const notIn = DATA_FRESHNESS_STATEMENT.replace(CLEARED, NOT_IN);
    expect(notIn).not.toBe(DATA_FRESHNESS_STATEMENT);
    const notInSmall = await work(notIn, 25, true);
    const notInLarge = await work(notIn, 25 * scale, true);
    expect(notInLarge / notInSmall).toBeGreaterThan(2 * scale);
  });
});
