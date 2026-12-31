import json
import shutil
from collections.abc import Mapping, Sequence
from dataclasses import replace
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import duckdb
import pytest
import yaml
from jobs_support import Runs, Step, served_net_sales, served_run, set_net_sales, steps
from partial_build_security_test import (
    bundle_of,
    ended,
    killed_run,
    models_built,
    published,
    rewrite_bundle,
    transformed,
    write_model,
)
from runner_support import SECRET_VALUE

from metrics_book.output.refusal import RefusalError
from metrics_book.project import Project
from metrics_book.project.syncs import SyncDefinition
from metrics_book_runner import baseline, disk_floor
from metrics_book_runner.context import JobContext, StepFailed, StepResult
from metrics_book_runner.jobs import (
    chain,
    publish,
    quality_score,
    rollback,
    transform,
)
from metrics_book_runner.refusals import StepRefusal
from metrics_book_runner.warehouses import Warehouse, WarehouseError, WarehouseRefusal
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse

STG_ORDERS = "model.runner_fixture.stg_orders"
FCT_ORDERS = "model.runner_fixture.fct_orders"
# The e-commerce template's strategy, which refuses a removed column.
CHANGED_ROWS = (
    Path(__file__).parents[4]
    / "templates/ecommerce/transform/macros/changed_rows_incremental.sql"
)


def around_dbt(
    build: list[tuple[str, ...]], *, built: bool = True
) -> list[tuple[str, ...]]:
    """The steps a transform records: dbt is asked what the build runs, the lake is
    prepared before dbt and, when dbt passed, compacted after it; these steps are
    kind dbt_build and passed."""
    shape = len(build[0])

    def own_step(name: str) -> tuple[str, ...]:
        full = (name, "dbt_build", "passed")
        return {1: full[:1], 2: (name, "passed"), 3: full}[shape]

    # The compaction follows dbt's own step; the models' steps are recorded after.
    return [
        own_step("dbt select"),
        own_step("lake_prepare"),
        build[0],
        *([own_step("lake_maintain")] if built else []),
        *build[1:],
    ]


def dbt_build(recorded: Sequence[Step]) -> Step:
    return next(step for step in recorded if step.name == "dbt build")


def watched(context: JobContext, arguments: Mapping[str, object]) -> "WatchedContext":
    return WatchedContext(
        connection=context.connection,
        run_id=context.run_id,
        project=context.project,
        warehouse=context.warehouse,
        git_sha=context.git_sha,
        args=arguments,
        secret_values=context.secret_values,
    )


class WatchedContext(JobContext):
    """Keeps the profile dbt read and the flags it ran with, from the run's
    directory, before transform removes it."""

    profile = ""
    dbt_flags: Mapping[str, object] = {}

    def run_watched_step(
        self,
        name: str,
        kind: str,
        argv: Sequence[str],
        env: Mapping[str, str] | None = None,
        **options: Any,
    ) -> StepResult:
        result = super().run_watched_step(name, kind, argv, env, **options)
        if "--profiles-dir" not in argv:
            # A lake step: it runs no dbt.
            return result
        run_dir = Path(argv[argv.index("--profiles-dir") + 1])
        self.profile = (run_dir / "profiles.yml").read_text()
        results = json.loads((run_dir / "target" / "run_results.json").read_text())
        self.dbt_flags = results["args"]
        return result


def test_dbt_reads_what_the_warehouse_gives_it_whichever_warehouse_it_is(
    context: JobContext, tmp_path: Path
) -> None:
    assert transform.dbt_environment(context, tmp_path) == {
        "MB_RUN_ID": context.run_id,
        "MB_RUN_PROFILES_DIR": str(tmp_path / "profiles"),
        "DBT_SEND_ANONYMOUS_USAGE_STATS": "false",
        "PYTHON_DOTENV_DISABLED": "1",
        "MB_STUB_RUN_ID": context.run_id,
    }


def test_a_variable_both_transform_and_the_warehouse_set_is_refused(
    context: JobContext, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(
        context.warehouse, "dbt_environment", lambda run_id: {"MB_RUN_ID": "other"}
    )

    with pytest.raises(WarehouseError, match="sets MB_RUN_ID for dbt"):
        transform.dbt_environment(context, tmp_path)


def test_transform_records_a_step_per_model(runs: Runs, warehouse: Warehouse) -> None:
    context = runs.start("transform")
    transform.run(context)

    recorded = steps(context.run_id)
    assert [(step.name, step.kind, step.status) for step in recorded] == around_dbt(
        [
            ("dbt build", "dbt_build", "passed"),
            (STG_ORDERS, "dbt_model", "passed"),
            (FCT_ORDERS, "dbt_model", "passed"),
        ],
    )
    models = [step for step in recorded if step.kind == "dbt_model"]
    stg_orders, fct_orders = models[0].detail, models[1].detail
    assert stg_orders["dbt_status"] == fct_orders["dbt_status"] == "success"
    # The fixture's two orders. A table has its profile; the mart, a table of the
    # lake, has one too.
    assert [step.rows for step in models] == [2, 2]
    profile = stg_orders["profile"]
    assert isinstance(profile, dict)
    assert profile["cpu_time"] > 0
    assert profile["system_peak_buffer_memory"] > 0
    assert "children" not in profile
    assert isinstance(fct_orders["profile"], dict)


def test_a_profile_of_another_statement_is_not_the_models(runs: Runs) -> None:
    """dbt-duckdb lists the indexes of a table it replaces in the build file, after
    the build. A mart, which is a table of the lake, is dropped before its build."""
    recorded = []
    for _ in range(2):
        context = runs.start("transform")
        transform.run(context)
        recorded.append(
            {
                step.name: "profile" in step.detail
                for step in steps(context.run_id)
                if step.kind == "dbt_model"
            }
        )
    assert recorded == [
        {STG_ORDERS: True, FCT_ORDERS: True},
        {STG_ORDERS: False, FCT_ORDERS: True},
    ]


@pytest.mark.parametrize(
    ("sql", "built"),
    [
        ('/* {"app": "dbt"} */\n\n  create  table a as (select 1)', True),
        ("/* a */ -- select\n /* b */ INSERT INTO a select 1", True),
        ("/* create table a */ select index_name from duckdb_indexes()", False),
        ("-- create table a\ndescribe a", False),
        ("create or replace temporary table a as select 1", True),
        ('create index "i" on "main"."a" ("id")', False),
        ("created", False),
    ],
)
def test_only_a_new_table_or_an_insert_builds_a_model(sql: str, built: bool) -> None:
    assert transform.is_of_a_build({"query": {"sql": sql}}) is built


def test_a_failing_dbt_test_fails_transform_after_recording_its_models(
    runs: Runs,
) -> None:
    set_net_sales(runs.project, "-1")
    context = runs.start("transform")
    with pytest.raises(StepFailed, match="dbt build exited with code 1"):
        transform.run(context)

    recorded = steps(context.run_id)
    assert [(step.name, step.status) for step in recorded] == around_dbt(
        [
            ("dbt build", "failed"),
            (STG_ORDERS, "passed"),
            (FCT_ORDERS, "passed"),
        ],
        built=False,
    )
    build = next(step for step in recorded if step.name == "dbt build")
    assert build.log_tail is not None
    assert "assert_fct_orders_net_sales_not_negative" in build.log_tail
    # A failed build is the latest build too, and says what it read.
    assert build.detail["project_digest"] == transform.project_digest(context)


def test_a_model_error_is_recorded_failed_and_skips_the_models_after_it(
    runs: Runs,
) -> None:
    # Rendered as a column name, so the warehouse refuses stg_orders' SQL.
    set_net_sales(runs.project, "no_such_column")
    context = runs.start("transform")
    with pytest.raises(StepFailed, match="dbt build exited with code 1"):
        transform.run(context)

    recorded = steps(context.run_id)
    assert [(step.name, step.status) for step in recorded] == around_dbt(
        [
            ("dbt build", "failed"),
            (STG_ORDERS, "failed"),
            (FCT_ORDERS, "skipped"),
        ],
        built=False,
    )
    stg_orders = next(step for step in recorded if step.name == STG_ORDERS).detail
    fct_orders = next(step for step in recorded if step.name == FCT_ORDERS).detail
    assert stg_orders["dbt_status"] == "error"
    assert "no_such_column" in str(stg_orders["message"])
    assert fct_orders["dbt_status"] == "skipped"


def test_dbt_runs_as_prod_without_the_evaluator_telemetry_or_a_secret(
    runs: Runs, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("DBT_SEND_ANONYMOUS_USAGE_STATS", "true")
    started = runs.start("transform")
    context = WatchedContext(
        connection=started.connection,
        run_id=started.run_id,
        project=started.project,
        warehouse=started.warehouse,
        git_sha=started.git_sha,
        args=started.args,
        secret_values=started.secret_values,
    )
    transform.run(context)

    assert context.dbt_flags["send_anonymous_usage_stats"] is False
    assert context.dbt_flags["exclude"] == ["package:dbt_project_evaluator"]
    profile = yaml.safe_load(context.profile)["metrics_book"]
    assert profile["target"] == "prod"
    assert set(profile["outputs"]) == {"prod"}
    assert SECRET_VALUE not in context.profile
    for step in steps(context.run_id):
        assert SECRET_VALUE not in f"{step.detail} {step.log_tail}"


@pytest.mark.parametrize(
    "selector",
    [
        "fct_orders+",
        "+fct_orders",
        "stg_orders+,+fct_orders",
        "state:modified+",
        "tag:nightly path:models/marts",
        "2+fct_orders",
        "@stg_orders",
        "fct_*",
    ],
)
def test_a_selector_in_dbt_syntax_passes_as_it_is(selector: str) -> None:
    assert transform.selection({"select": selector, "scale": 2}) == {"select": selector}


@pytest.mark.parametrize(
    "value",
    [
        "fct_orders; touch x",
        "$(id)",
        "--full-refresh",
        "fct_orders --vars x",
        "",
        3,
        "a" * 1025,
        "fct_orders\n",
    ],
)
def test_anything_but_a_dbt_selector_is_refused(value: object) -> None:
    with pytest.raises(RefusalError) as refused:
        transform.selection({"exclude": value})
    assert refused.value.refusals[0].code == "transform_selector_invalid"
    assert refused.value.refusals[0].field == "args.exclude"
    assert refused.value.exit_code == 2


def test_a_benchmark_refuses_a_state_selector() -> None:
    """Its warehouse starts empty and its builds leave nothing to compare with."""
    benchmark = SimpleNamespace(
        build_artifacts_uri="file:///bench", live_build_artifacts_uri="file:///live"
    )
    context = cast(JobContext, benchmark)
    with pytest.raises(RefusalError) as refused:
        transform.find_baseline(context, {"exclude": "state:modified+"})
    assert refused.value.refusals[0].code == "transform_selector_invalid"
    assert refused.value.refusals[0].field == "args.exclude"
    assert transform.find_baseline(context, {"select": "fct_orders+"}) is None


def test_a_refusal_with_a_long_list_names_the_selector_that_holds_all_of_it() -> None:
    views = [f"model.runner_fixture.stg_{n:02}" for n in range(11)]

    def advice(names: list[str]) -> str:
        refused = transform.skipped_views({"select": "fct_people"}, names, None)
        return refused.refusals[0].suggestion or ""

    assert advice(views[:10]).endswith(" stg_08 stg_09.")
    assert advice(views).endswith("add to select: state:modified+.")


@pytest.mark.usefixtures("built_runs")
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_a_partial_build_serves_the_marts_it_skipped_as_they_were_served(
    runs: Runs, warehouse: Warehouse
) -> None:
    before = served_run(warehouse)
    set_net_sales(runs.project, "2")
    context = watched(
        runs.start("chain"), {"select": "stg_orders+", "exclude": "fct_orders"}
    )
    transform.run(context)
    publish.run(context)

    # One argv element each, after the evaluator's own exclude.
    assert context.dbt_flags["select"] == ["stg_orders+"]
    assert context.dbt_flags["exclude"] == [
        "package:dbt_project_evaluator",
        "fct_orders",
    ]
    recorded = steps(context.run_id)
    assert [(step.name, step.status) for step in recorded[:5]] == around_dbt(
        [("dbt build", "passed"), (STG_ORDERS, "passed")]
    )
    assert FCT_ORDERS not in [step.name for step in recorded]
    assert dbt_build(recorded).detail["selection"] == {
        "select": "stg_orders+",
        "exclude": "fct_orders",
    }
    # The mart dbt skipped stays in the lake as it was, so this run's generation
    # serves it, linked to the file of the run before.
    assert served_run(warehouse) == context.run_id != before
    assert served_net_sales(warehouse) == [Decimal(1), Decimal(1)]
    # Measures count the mart as built, and its test as run, where they last ran.
    build = quality_score.latest_build(context)
    assert build is not None and build[1] is not None
    ran = {
        result["unique_id"]: (result["status"], result.get("run_id"))
        for result in build[1]["results"]
    }
    assert ran[STG_ORDERS] == ("success", None)
    assert ran[FCT_ORDERS] == ("success", before)


@pytest.mark.usefixtures("built_runs")
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_a_partial_build_that_skips_a_synced_mart_is_refused(
    runs: Runs, warehouse: Warehouse
) -> None:
    before = served_run(warehouse)
    context = runs.start("chain")
    context.args = {"exclude": "fct_orders"}
    # A sync reads only its mart's model id and the step environment's names.
    synced = cast(
        SyncDefinition,
        SimpleNamespace(model=FCT_ORDERS, destination=SimpleNamespace(secret_names=())),
    )
    context.project = replace(context.project, syncs=(synced,))
    with pytest.raises(RefusalError) as refused:
        transform.run(context)
    assert refused.value.refusals[0].code == "partial_build_synced_mart_skipped"
    assert refused.value.refusals[0].value == FCT_ORDERS
    # The refusal marks the select step, so a later run knows no build has a record.
    (selected,) = steps(context.run_id)
    assert (selected.name, selected.status) == ("dbt select", "failed")
    assert served_run(warehouse) == before


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_a_partial_build_with_no_served_copy_of_a_skipped_mart_is_refused(
    runs: Runs,
) -> None:
    context = runs.start("chain")
    context.args = {"select": "stg_orders"}
    with pytest.raises(WarehouseRefusal) as refused:
        transform.run(context)
    assert refused.value.code == "partial_build_mart_unserved"
    assert refused.value.value == ["fct_orders"]


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_state_selection_before_the_first_publish_is_refused_and_builds_nothing(
    runs: Runs,
) -> None:
    context = runs.start("chain")
    context.args = {"select": "state:modified+"}
    with pytest.raises(RefusalError) as refused:
        transform.run(context)
    assert refused.value.refusals[0].code == "state_baseline_missing"
    assert refused.value.refusals[0].value == "No run has been published yet."
    assert (refused.value.refusals[0].suggestion or "").endswith(": mbr run chain")
    assert steps(context.run_id) == []


@pytest.mark.usefixtures("built_runs")
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_state_selection_builds_what_changed_since_the_last_full_publish(
    runs: Runs, warehouse: Warehouse
) -> None:
    baseline = served_run(warehouse)
    unchanged = runs.start("chain")
    unchanged.args = {"select": "state:modified+"}
    transform.run(unchanged)
    publish.run(unchanged)
    recorded = steps(unchanged.run_id)
    assert [step.name for step in recorded if step.kind == "dbt_model"] == []
    assert dbt_build(recorded).detail["selection"] == {
        "select": "state:modified+",
        "state_run_id": baseline,
    }
    unchanged.connection.execute(
        "update run set status = 'passed', finished_at = now() where id = %s",
        (unchanged.run_id,),
    )

    mart = runs.project.root / "transform" / "models" / "marts" / "fct_orders.sql"
    mart.write_text(mart.read_text() + "\n-- changed\n")
    changed = runs.start("chain")
    changed.args = {"select": "state:modified+"}
    transform.run(changed)

    recorded = steps(changed.run_id)
    assert [step.name for step in recorded if step.kind == "dbt_model"] == [FCT_ORDERS]
    # A state build that left nothing stale is the next one's baseline.
    selection = dbt_build(recorded).detail["selection"]
    assert isinstance(selection, dict)
    assert selection["state_run_id"] == unchanged.run_id


STG_ITEMS = "model.runner_fixture.stg_items"
FCT_ITEMS = "model.runner_fixture.fct_items"
INT_ORDERS = "model.runner_fixture.int_orders"
on_duckdb = pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)


def change(project: Project, path: str) -> None:
    """Another text for the same rows, so only the comparison sees it."""
    file = project.root / "transform" / "models" / f"{path}.sql"
    file.write_text(file.read_text() + "\n-- changed\n")


def add_items(project: Project) -> None:
    """A second staging table and mart, apart from the orders."""
    write_model(project, "staging/stg_items", "select 1 as item_id")
    write_model(project, "marts/fct_items", "select * from {{ ref('stg_items') }}")


CHANGED: Mapping[str, object] = {"select": "state:modified+"}


@on_duckdb
def test_a_named_selection_leaves_the_rest_for_the_next_state_run(
    runs: Runs,
) -> None:
    add_items(runs.project)
    published(runs, {})
    change(runs.project, "staging/stg_orders")
    change(runs.project, "staging/stg_items")
    named = published(runs, {"select": "stg_orders+"})
    assert models_built(named) == {STG_ORDERS, FCT_ORDERS}

    assert models_built(published(runs, CHANGED)) == {STG_ITEMS, FCT_ITEMS}
    assert models_built(published(runs, CHANGED)) == set()


@on_duckdb
def test_a_model_built_without_its_downstream_leaves_it_for_the_next_state_run(
    runs: Runs,
) -> None:
    published(runs, {})
    change(runs.project, "staging/stg_orders")
    assert models_built(published(runs, {"select": "stg_orders"})) == {STG_ORDERS}

    assert models_built(published(runs, CHANGED)) == {FCT_ORDERS}


@on_duckdb
@pytest.mark.parametrize(
    "flags",
    [
        "{warn_error: true}",
        "{warn_error_options: {error: all}}",
        "{warn_error: false}",
    ],
)
def test_a_run_that_changes_nothing_passes_however_warnings_count(
    runs: Runs, flags: str
) -> None:
    published(runs, {})
    with (runs.project.root / "transform/dbt_project.yml").open("a") as file:
        file.write(f"\nflags: {flags}\n")

    assert models_built(published(runs, CHANGED)) == set()


@on_duckdb
def test_an_intermediate_that_failed_with_new_code_is_built_again_after_a_revert(
    runs: Runs,
) -> None:
    add_items(runs.project)
    good = "select * from {{ ref('stg_orders') }}"
    write_model(runs.project, "intermediate/int_orders", good)
    published(runs, {})
    write_model(
        runs.project,
        "intermediate/int_orders",
        "select no_such_column from {{ ref('stg_orders') }}",
    )
    with pytest.raises(StepFailed):
        transformed(runs, CHANGED)

    write_model(runs.project, "intermediate/int_orders", good)
    assert models_built(published(runs, CHANGED)) == {INT_ORDERS}


@on_duckdb
def test_a_mart_over_staging_an_unpublished_build_rewrote_is_built(
    runs: Runs,
) -> None:
    add_items(runs.project)
    published(runs, {})
    change(runs.project, "staging/stg_orders")
    # Passed and never published: the next build restores the served mart, whose
    # own code is unchanged, beside staging built from new code.
    assert models_built(transformed(runs, CHANGED)) == {STG_ORDERS, FCT_ORDERS}

    assert models_built(published(runs, CHANGED)) == {FCT_ORDERS}


@on_duckdb
def test_a_killed_run_leaves_only_what_it_was_building_in_doubt(runs: Runs) -> None:
    add_items(runs.project)
    served = published(runs, {})
    started = killed_run(runs, {"select": "stg_orders+"})

    start = baseline.load(started, transform.project_digest(started))
    assert (start.served, start.built) == (served.run_id, served.run_id)
    # The mart is restored before the next build, so it is not in doubt.
    assert set(start.stale) == {
        STG_ORDERS,
        "test.runner_fixture.assert_fct_orders_net_sales_not_negative",
    }
    assert models_built(published(runs, CHANGED)) == {STG_ORDERS, FCT_ORDERS}


@on_duckdb
def test_a_rollback_brings_back_what_its_marts_were_built_from(
    runs: Runs, warehouse: Warehouse
) -> None:
    add_items(runs.project)
    first = published(runs, {})
    mart = runs.project.root / "transform/models/marts/fct_items.sql"
    before = mart.read_text()
    change(runs.project, "marts/fct_items")
    assert models_built(published(runs, CHANGED)) == {FCT_ITEMS}
    rollback.run(runs.start("rollback"))
    assert served_run(warehouse) == first.run_id

    # The code the served mart came from is not what the project has now.
    assert models_built(transformed(runs, CHANGED)) == {FCT_ITEMS}
    mart.write_text(before)
    assert models_built(published(runs, CHANGED)) == set()


@on_duckdb
def test_a_changed_var_builds_the_models_that_read_it_and_no_other(
    runs: Runs,
) -> None:
    add_items(runs.project)
    macros = runs.project.root / "transform" / "macros"
    (macros / "amounts.sql").write_text(
        "{% macro amount() %}{{ rate() }}{% endmacro %}\n"
        "{% macro rate() %}{{ var('fixture_net_sales') }}{% endmacro %}\n"
    )
    through_macro = "model.runner_fixture.stg_rates"
    write_model(runs.project, "staging/stg_rates", "select {{ amount() }} as rate")
    published(runs, {})
    set_net_sales(runs.project, "2")

    expected = {STG_ORDERS, FCT_ORDERS, through_macro}
    assert models_built(published(runs, CHANGED)) == expected
    assert models_built(published(runs, CHANGED)) == set()


@on_duckdb
def test_a_parse_error_changes_nothing_the_next_state_run_compares_with(
    runs: Runs,
) -> None:
    add_items(runs.project)
    published(runs, {})
    items = runs.project.root / "transform/models/staging/stg_items.sql"
    before = items.read_text()
    items.write_text("select {{ ref( }}")
    with pytest.raises(StepFailed):
        transformed(runs, CHANGED)

    items.write_text(before + "\n-- changed\n")
    assert models_built(published(runs, CHANGED)) == {STG_ITEMS, FCT_ITEMS}


@pytest.mark.usefixtures("built_runs")
@on_duckdb
@pytest.mark.parametrize("broken", ["bundle", "quoting", "on-run-start"])
def test_a_chain_refuses_a_state_run_it_cannot_compare_before_loading(
    runs: Runs, warehouse: Warehouse, broken: str
) -> None:
    served = served_run(warehouse)
    if broken == "bundle":
        bundle_of(served).write_text("{}")
        code, said = "state_baseline_unreadable", "digest disagrees"
    else:
        file = runs.project.root / "transform" / "dbt_project.yml"
        setting = {"quoting": "{identifier: true}", "on-run-start": "select 1"}
        file.write_text(file.read_text() + f"\n{broken}: {setting[broken]}\n")
        code, said = "state_baseline_project_changed", f"{broken} in dbt_project.yml"
    context = runs.start("chain")
    context.args = {"select": "state:modified+ tag:nightly"}
    with pytest.raises(RefusalError) as refused:
        chain.run(context)

    refusal = refused.value.refusals[0]
    assert refusal.code == code
    assert said in str(refusal.value)
    assert (refusal.suggestion or "").endswith("Build everything once: mbr run chain")
    assert steps(context.run_id) == []
    assert served_run(warehouse) == served


@on_duckdb
def test_a_changed_macro_of_a_hook_refuses_a_state_run_and_no_other(
    runs: Runs,
) -> None:
    transform_dir = runs.project.root / "transform"
    hook = transform_dir / "macros" / "started.sql"
    hook.write_text("{% macro started() %}select 1{% endmacro %}\n")
    project_file = transform_dir / "dbt_project.yml"
    project_file.write_text(
        project_file.read_text() + '\non-run-start: "{{ started() }}"\n'
    )
    published(runs, {})
    assert models_built(published(runs, CHANGED)) == set()

    hook.write_text("{% macro started() %}select 2{% endmacro %}\n")
    context = runs.start("chain")
    context.args = CHANGED
    with pytest.raises(RefusalError) as refused:
        transform.run(context)
    refusal = refused.value.refusals[0]
    assert refusal.code == "state_baseline_project_changed"
    assert (refusal.suggestion or "").startswith("Nothing was built. Build everything")
    (selected,) = steps(context.run_id)
    assert (selected.name, selected.status) == ("dbt select", "failed")
    # Any other run goes on, and a whole one starts over.
    assert models_built(transformed(runs, {"select": "fct_orders"})) == {FCT_ORDERS}
    published(runs, {})
    assert models_built(published(runs, CHANGED)) == set()


@on_duckdb
@pytest.mark.parametrize("stopped", ["in dbt", "after dbt"])
def test_a_build_the_disk_floor_stopped_leaves_what_any_failed_build_does(
    runs: Runs, monkeypatch: pytest.MonkeyPatch, stopped: str
) -> None:
    add_items(runs.project)
    published(runs, {})
    change(runs.project, "staging/stg_orders")

    def refuse(*_: object) -> None:
        raise disk_floor.floor_refusal(1, 2)

    context = runs.start("chain")
    context.args = CHANGED
    with monkeypatch.context() as patch:
        if stopped == "in dbt":
            patch.setattr(transform, "FloorWatch", lambda disks, floor: refuse)
        else:
            patch.setattr(type(context.warehouse), "maintain_lake", refuse)
        with pytest.raises(StepRefusal):
            transform.run(context)
    ended(context, "disk floor")

    built = dbt_build(steps(context.run_id))
    assert built.detail["selection"] == {
        "select": "state:modified+",
        "state_run_id": served_run(runs.warehouse),
    }
    assert built.detail["artifact_sha256"]
    finished = {STG_ORDERS, FCT_ORDERS} if stopped == "after dbt" else set()
    assert models_built(context) == finished
    # The mart is restored, so it is behind staging built from new code.
    left = {FCT_ORDERS} if finished else {STG_ORDERS, FCT_ORDERS}
    assert models_built(published(runs, CHANGED)) == left


@pytest.mark.usefixtures("built_runs")
@on_duckdb
def test_a_selection_also_builds_the_marts_a_sync_sends(
    runs: Runs, warehouse: Warehouse
) -> None:
    context = runs.start("chain")
    context.args = CHANGED
    synced = cast(
        SyncDefinition,
        SimpleNamespace(model=FCT_ORDERS, destination=SimpleNamespace(secret_names=())),
    )
    context.project = replace(context.project, syncs=(synced,))
    transform.run(context)

    assert models_built(context) == {FCT_ORDERS}
    recorded = dbt_build(steps(context.run_id)).detail["selection"]
    assert isinstance(recorded, dict)
    assert recorded["synced_marts_added"] == [FCT_ORDERS]
    assert recorded["select"] == "state:modified+"


@on_duckdb
def test_a_changed_incremental_model_is_named_with_its_rebuild_command(
    runs: Runs, capsys: pytest.CaptureFixture[str]
) -> None:
    shutil.copy2(CHANGED_ROWS, runs.project.root / "transform" / "macros")
    incremental_fct_orders(runs.project, "order_id, net_sales_excl_vat_eur")
    first = published(runs, {})
    assert "incremental_code_changed" not in dbt_build(steps(first.run_id)).detail
    incremental_fct_orders(
        runs.project, "order_id, net_sales_excl_vat_eur * 1 as net_sales_excl_vat_eur"
    )
    changed = transformed(runs, CHANGED)

    command = (
        'mbr run chain --args \'{"select": "fct_orders+", "full_refresh": true, '
        '"skip_load": true}\''
    )
    assert dbt_build(steps(changed.run_id)).detail["incremental_code_changed"] == [
        {"model": FCT_ORDERS, "rebuild": command}
    ]
    assert f"Rebuild it: {command}" in capsys.readouterr().out
    # A rebuild from nothing leaves no old rows to name.
    rebuilt = transformed(runs, {"select": "fct_orders+", "full_refresh": True})
    assert "incremental_code_changed" not in dbt_build(steps(rebuilt.run_id)).detail


@on_duckdb
def test_a_full_run_by_an_earlier_core_still_counts(runs: Runs) -> None:
    add_items(runs.project)
    served = published(runs, {})
    rewrite_bundle(served, lambda bundle: bundle.pop("baseline"))
    change(runs.project, "staging/stg_orders")
    change(runs.project, "staging/stg_items")
    # Not published, so the marts still come from the earlier core's run.
    assert models_built(transformed(runs, {"select": "stg_orders"})) == {STG_ORDERS}

    assert models_built(published(runs, CHANGED)) == {STG_ITEMS, FCT_ITEMS, FCT_ORDERS}


@on_duckdb
def test_a_partial_run_by_an_earlier_core_is_no_baseline(runs: Runs) -> None:
    published(runs, {})
    partial = published(runs, {"select": "fct_orders"})
    rewrite_bundle(partial, lambda bundle: bundle.pop("baseline"))
    context = runs.start("chain")
    context.args = CHANGED
    with pytest.raises(RefusalError) as refused:
        transform.run(context)
    assert refused.value.refusals[0].code == "state_baseline_missing"
    assert steps(context.run_id) == []


def incremental_fct_orders(project: Project, columns: str) -> None:
    mart = project.root / "transform" / "models" / "marts" / "fct_orders.sql"
    mart.write_text(
        '{{ config(materialized="incremental", '
        'incremental_strategy="changed_rows", unique_key="order_id", '
        'partitioned_by="order_id", sorted_by="net_sales_excl_vat_eur") }}\n'
        f'select {columns} from {{{{ ref("stg_orders") }}}}\n'
    )


def served_columns(warehouse: Warehouse) -> list[str]:
    run = served_run(warehouse)
    assert isinstance(warehouse, DuckdbWarehouse) and run is not None
    with duckdb.connect() as connection:
        files = warehouse.marts / run / "fct_orders" / "**" / "*.parquet"
        return connection.read_parquet(str(files), hive_partitioning=False).columns


def layout(warehouse: Warehouse) -> tuple[list[object], list[object]]:
    """The partition and sort keys the lake holds for fct_orders."""
    assert isinstance(warehouse, DuckdbWarehouse)
    with duckdb.connect(str(warehouse.lake.catalog), read_only=True) as connection:
        partition = connection.execute(
            "select c.transform from ducklake_partition_column c join "
            "ducklake_partition_info i using (partition_id, table_id) where "
            "table_id in (select table_id from ducklake_table "
            "where table_name = 'fct_orders' and end_snapshot is null) "
            "and i.end_snapshot is null"
        ).fetchall()
        sort = connection.execute(
            "select e.expression from ducklake_sort_expression e join "
            "ducklake_sort_info i using (sort_id, table_id) where "
            "table_id in (select table_id from ducklake_table "
            "where table_name = 'fct_orders' and end_snapshot is null) "
            "and i.end_snapshot is null"
        ).fetchall()
    return partition, sort


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_a_full_refresh_rebuilds_an_incremental_mart_that_lost_a_column(
    runs: Runs, warehouse: Warehouse
) -> None:
    shutil.copy2(CHANGED_ROWS, runs.project.root / "transform" / "macros")
    incremental_fct_orders(
        runs.project, "order_id, net_sales_excl_vat_eur, 1 as dropped_later"
    )
    first = runs.start("transform")
    transform.run(first)
    publish.run(first)
    assert "dropped_later" in served_columns(warehouse)
    partition, sort = layout(warehouse)
    assert partition and sort

    incremental_fct_orders(runs.project, "order_id, net_sales_excl_vat_eur")
    refused = runs.start("transform")
    with pytest.raises(StepFailed, match="dbt build exited with code 1"):
        transform.run(refused)
    tail = dbt_build(steps(refused.run_id)).log_tail
    assert tail is not None and "full_refresh" in tail

    started = runs.start("transform")
    context = watched(started, {"full_refresh": True})
    transform.run(context)
    publish.run(context)
    assert context.dbt_flags["full_refresh"] is True
    assert dbt_build(steps(context.run_id)).detail["full_refresh"] is True
    assert served_run(warehouse) == context.run_id
    assert served_columns(warehouse) == ["order_id", "net_sales_excl_vat_eur"]
    assert layout(warehouse) == (partition, sort)

    # The next run is incremental again, and refused nothing.
    after = watched(runs.start("transform"), {"full_refresh": False})
    transform.run(after)
    assert not after.dbt_flags.get("full_refresh")
    assert "full_refresh" not in dbt_build(steps(after.run_id)).detail


@pytest.mark.parametrize("value", ["true", "fct_orders", 1, None])
def test_full_refresh_is_true_or_false(value: object) -> None:
    with pytest.raises(RefusalError) as refused:
        transform.full_refresh({"full_refresh": value})
    assert refused.value.refusals[0].code == "transform_full_refresh_invalid"
    assert refused.value.refusals[0].field == "args.full_refresh"
    assert refused.value.exit_code == 2
