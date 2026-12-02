import { VISIBLE } from "./lineage.js";
import { FOLD } from "./model-tests.js";

/** Not hidden by AML: every catalog list leaves hidden nodes out. */
const SHOWN = `not (attrs @> '{"hidden": true}'::jsonb)`;

/**
 * Whether a test on model `model` counts for the caller ($1 the allowed
 * datasets). Only a test whose visibility the catalog row alone decides
 * counts: a generic test with no arguments, on the model or on a column
 * every catalog node of that name (folded as model-tests.ts folds it) is one
 * the caller sees and AML does not hide. model-tests.ts shows every such test,
 * so a count here is never higher than the model's own tests answer, only
 * lower where a test names more than its column. The `shown_columns` CTE
 * holds the folded id of each such column, computed once per statement.
 */
const COUNTED_TEST = (test: string, model: string) => `${test}.kind = 'generic'
       and ${test}.arguments = '{}'::jsonb
       and (${test}.column_name is null or
            ${FOLD(`'dbt_column:' || ${model}.name || '.' || ${test}.column_name`)}
              in (select folded from shown_columns))`;

/**
 * $1 allowed datasets, $2 whether the caller may see build and test results
 * (model-preview-access.ts mayReadModelData, as model-tests.ts decides it).
 * Every dbt model of the project the caller sees, as the catalog tree lists
 * them, with whether the caller may describe every dataset it feeds (which
 * the tree requires before it shows a model's file). The last run is the
 * newest non-bench run with a dbt build step. A model's last build and its
 * counted tests' results in that build are read as model-tests.ts reads them
 * (LATEST_BUILD, IN_BUILDS).
 */
export const MODELS_STATEMENT = `with shown_columns as materialized (
       select ${FOLD("id")} as folded
         from catalog_node
        where kind = 'dbt_column'
        group by 1
       having not coalesce(bool_or(not (${VISIBLE} and ${SHOWN})), false)
     ), models as materialized (
       select id, name, label, layer, description, template, attrs,
              not exists (
                select 1 from unnest(datasets) as membership(name)
                 where name is null or name <> all($1::text[])
              ) as can_describe_all
         from catalog_node
        where ${VISIBLE}
          and kind = 'dbt_model' and id not like 'template:%'
          and ${SHOWN}
     ), last_run as materialized (
       select run.id,
              build.started_at + build.wall_ms * interval '1 millisecond' as finished_at
         from run
         join run_step build on build.run_id = run.id and build.kind = 'dbt_build'
        where $2::boolean and run.trigger <> 'bench'
        order by finished_at desc, run.id desc
        limit 1
     )
     select m.id, m.name, m.label, m.layer, m.description, m.template,
            m.attrs->>'path' as path,
            m.attrs->>'materialization' as materialization,
            m.can_describe_all,
            (select finished_at from last_run) as last_run_at,
            built.finished_at as last_built_at,
            case when exists (select 1 from last_run) then exists (
              select 1 from run_step step, last_run
               where step.run_id = last_run.id and step.kind = 'dbt_model'
                 and step.name = m.attrs->>'unique_id' and step.status = 'passed'
            ) end as built_in_last_run,
            tests.passed, tests.failed
       from models m
       left join lateral (
         select run.id as run_id,
                build.started_at + build.wall_ms * interval '1 millisecond' as finished_at
           from run_step step
           join run on run.id = step.run_id and run.trigger <> 'bench'
           join run_step build on build.run_id = run.id and build.kind = 'dbt_build'
          where $2::boolean and step.kind = 'dbt_model'
            and step.name = m.attrs->>'unique_id' and step.status = 'passed'
          order by finished_at desc, run.id desc
          limit 1
       ) built on true
       left join lateral (
         select count(*) filter (where result.status = 'pass')::int as passed,
                count(*) filter (where result.status in ('fail', 'error'))::int as failed
           from catalog_dbt_test test
           join dbt_test_result result
             on result.test_id = test.id and result.model_id = m.id
            and result.run_id = built.run_id
          where test.model_id = m.id and ${COUNTED_TEST("test", "m")}
       ) tests on built.run_id is not null
      order by m.name collate "C", m.id collate "C"`;

/**
 * $1 allowed datasets, $2 dbt model ids. How many metrics the caller sees
 * read each model: through a semantic model that reads it, by the model or
 * one of its fields.
 */
export const MODEL_METRICS_STATEMENT = `select reads.parent_id as model_id,
            count(distinct metric.id)::int as metrics
       from catalog_edge reads
       join catalog_edge uses
         on uses.edge_type = 'uses'
        and (uses.parent_id = reads.child_id
             or uses.parent_id in (select field.child_id from catalog_edge field
                                    where field.parent_id = reads.child_id
                                      and field.edge_type = 'contains'))
       join (select id from catalog_node
              where ${VISIBLE} and kind = 'metric'
                and id not like 'template:%' and ${SHOWN}) metric
         on metric.id = uses.child_id
      where reads.parent_id = any($2::text[])
        and reads.edge_type = 'reads' and reads.level = 'table'
      group by reads.parent_id`;
