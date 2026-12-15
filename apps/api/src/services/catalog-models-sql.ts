import { VISIBLE } from "./lineage.js";
import { FOLD } from "./model-tests.js";

/** Not hidden by AML: every catalog list leaves hidden nodes out. */
const SHOWN = `not (attrs @> '{"hidden": true}'::jsonb)`;

/**
 * $1 allowed datasets. Every dbt model of the project the caller sees, as the
 * catalog tree lists them, with whether the caller may describe every dataset
 * it feeds (which the tree requires before it shows a model's file). Like
 * SHOWN_COLUMNS_STATEMENT it reads catalog_node alone, so its rows are kept
 * with the catalog graph (KEPT_STATEMENTS in catalog.ts).
 */
export const MODELS_STATEMENT = `select id, name, label, layer, description, template,
            attrs->>'path' as path,
            attrs->>'materialization' as materialization,
            attrs->>'unique_id' as unique_id,
            not exists (
              select 1 from unnest(datasets) as membership(name)
               where name is null or name <> all($1::text[])
            ) as can_describe_all
       from catalog_node
      where ${VISIBLE}
        and kind = 'dbt_model' and id not like 'template:%'
        and ${SHOWN}
      order by name collate "C", id collate "C"`;

/**
 * $1 allowed datasets. The folded id of each column whose tests count for the
 * caller: every catalog node of that name (folded as model-tests.ts folds it)
 * is one the caller sees and AML does not hide.
 */
export const SHOWN_COLUMNS_STATEMENT = `select ${FOLD("id")} as folded
       from catalog_node
      where kind = 'dbt_column'
      group by 1
     having not coalesce(bool_or(not (${VISIBLE} and ${SHOWN})), false)`;

/**
 * $1 model ids, $2 their names and $3 their dbt unique ids, in one order, of
 * models the caller sees; $4 the folded ids SHOWN_COLUMNS_STATEMENT gives that
 * caller. Asked only for a caller who may see build and test results
 * (model-preview-access.ts mayReadModelData, as model-tests.ts decides it).
 *
 * The last run is the newest non-bench run with a dbt build step. A model's
 * last build and its tests' results in that build are read as model-tests.ts
 * reads them (LATEST_BUILD, IN_BUILDS). The builds are ranked newest first
 * once, and each model stops at the first that built it: runs are never
 * pruned, so reading every build of every model grows without end.
 *
 * Only a test whose visibility the catalog row alone decides counts: a generic
 * test with no arguments, on the model or on a column in $4. model-tests.ts
 * shows every such test, so a count here is never higher than the model's own
 * tests answer, only lower where a test names more than its column.
 *
 * A run builds only what it must, so a model the last run left out is not a
 * failure: stopped_in_last_run says the run tried it and it failed, or dbt
 * skipped it because something it reads failed.
 *
 * `offset 0` keeps each lookup on its own index: the planner guesses far too
 * few rows and would otherwise read every result ever recorded.
 */
export const MODEL_BUILDS_STATEMENT = `with builds as materialized (
       select run.id,
              build.started_at + build.wall_ms * interval '1 millisecond' as finished_at
         from run
         join run_step build on build.run_id = run.id and build.kind = 'dbt_build'
        where run.trigger <> 'bench'
        order by finished_at desc, run.id desc
     ), ranked as materialized (
       select id, finished_at,
              row_number() over (order by finished_at desc, id desc) as place
         from builds
        order by place
     ), built as materialized (
       select m.id, m.name, m.unique_id, found.place, found.run_id, found.finished_at
         from unnest($1::text[], $2::text[], $3::text[]) as m(id, name, unique_id)
         left join lateral (
           select ranked.place, ranked.id as run_id, ranked.finished_at
             from ranked
            where (
              -- Asked once per model: one that no run ever built, as every
              -- ephemeral model, must not look through every run.
              -- The order makes Postgres use the (kind, name, run) index, where
              -- an exists could read every step.
              select (select step.run_id from run_step step
                       where step.kind = 'dbt_model' and step.name = m.unique_id
                         and step.status = 'passed'
                       order by step.run_id limit 1) is not null
              ) and exists (
              select 1 from run_step step
               where step.kind = 'dbt_model' and step.name = m.unique_id
                 and step.status = 'passed' and step.run_id = ranked.id
              offset 0)
            order by ranked.place
            limit 1
         ) found on true
     ), counted as materialized (
       select built.id, built.run_id, test.id as test_id
         from built
         join catalog_dbt_test test on test.model_id = built.id
        where built.run_id is not null
          and test.kind = 'generic' and test.arguments = '{}'::jsonb
          and (test.column_name is null or
               ${FOLD("'dbt_column:' || built.name || '.' || test.column_name")} = any($4::text[]))
     ), results as (
       select counted.id,
              count(*) filter (where result.status = 'pass')::int as passed,
              count(*) filter (where result.status in ('fail', 'error'))::int as failed
         from counted
         cross join lateral (
           select status from dbt_test_result
            where run_id = counted.run_id and test_id = counted.test_id
              and model_id = counted.id
           offset 0
         ) result
        group by counted.id
     )
     select built.id,
            (select finished_at from ranked where place = 1) as last_run_at,
            built.finished_at as last_built_at,
            case when exists (select 1 from ranked)
                 then built.place is not distinct from 1 end as built_in_last_run,
            exists (
              select 1 from run_step step, ranked
               where ranked.place = 1 and step.run_id = ranked.id
                 and step.kind = 'dbt_model' and step.name = built.unique_id
                 and (step.status = 'failed' or step.detail->>'dbt_status' = 'skipped')
            ) as stopped_in_last_run,
            case when built.run_id is not null then coalesce(results.passed, 0) end as passed,
            case when built.run_id is not null then coalesce(results.failed, 0) end as failed
       from built
       left join results on results.id = built.id`;
