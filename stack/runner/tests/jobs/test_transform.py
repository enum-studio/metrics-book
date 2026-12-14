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
from testkit.postgres import PASSWORDS

from metrics_book.output.refusal import RefusalError
from metrics_book.project import Project
from metrics_book.project.syncs import SyncDefinition
from metrics_book_runner.context import JobContext, StepFailed, StepResult
from metrics_book_runner.jobs import publish, quality_score, transform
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
    warehouse: Warehouse, build: list[tuple[str, ...]], *, built: bool = True
) -> list[tuple[str, ...]]:
    """The steps a transform records. On the duckdb warehouse the lake is prepared
    before dbt and, when dbt passed, compacted after it; both steps are kind
    dbt_build and passed."""
    if warehouse.type != "duckdb":
        return build
    shape = len(build[0])

    def lake_step(name: str) -> tuple[str, ...]:
        full = (name, "dbt_build", "passed")
        return {1: full[:1], 2: (name, "passed"), 3: full}[shape]

    # The compaction follows dbt's own step; the models' steps are recorded after.
    return [
        lake_step("lake_prepare"),
        build[0],
        *([lake_step("lake_maintain")] if built else []),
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
        warehouse,
        [
            ("dbt build", "dbt_build", "passed"),
            (STG_ORDERS, "dbt_model", "passed"),
            (FCT_ORDERS, "dbt_model", "passed"),
        ],
    )
    models = [step for step in recorded if step.kind == "dbt_model"]
    stg_orders, fct_orders = models[0].detail, models[1].detail
    assert stg_orders["dbt_status"] == fct_orders["dbt_status"] == "success"
    if warehouse.type == "duckdb":
        # dbt-duckdb reports no rows. A table has its profile; the mart, a table of
        # the lake, has one too.
        assert [step.rows for step in models] == [None, None]
        profile = stg_orders["profile"]
        assert isinstance(profile, dict)
        assert profile["cpu_time"] > 0
        assert profile["system_peak_buffer_memory"] > 0
        assert "children" not in profile
        assert isinstance(fct_orders["profile"], dict)
    else:
        assert [step.rows for step in models] == [2, 2]
        assert "profile" not in stg_orders


def test_a_failing_dbt_test_fails_transform_after_recording_its_models(
    runs: Runs,
) -> None:
    set_net_sales(runs.project, "-1")
    context = runs.start("transform")
    with pytest.raises(StepFailed, match="dbt build exited with code 1"):
        transform.run(context)

    recorded = steps(context.run_id)
    assert [(step.name, step.status) for step in recorded] == around_dbt(
        runs.warehouse,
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
        runs.warehouse,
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


def test_dbt_runs_as_prod_without_the_evaluator_telemetry_or_a_password(
    runs: Runs, warehouse: Warehouse, monkeypatch: pytest.MonkeyPatch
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
    target = profile["outputs"]["prod"]
    password = PASSWORDS["warehouse"]
    assert password not in context.profile
    if warehouse.type == "postgres":
        assert (
            target["password"] == "{{ env_var('DBT_ENV_SECRET_WAREHOUSE_PASSWORD') }}"
        )
    for step in steps(context.run_id):
        assert password not in f"{step.detail} {step.log_tail}"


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


@pytest.mark.parametrize("job_project", ["postgres"], indirect=True)
def test_a_warehouse_that_cannot_keep_skipped_marts_refuses_a_selection_first(
    runs: Runs,
) -> None:
    context = runs.start("transform")
    context.args = {"select": "stg_orders"}
    with pytest.raises(WarehouseRefusal) as refused:
        transform.run(context)
    assert refused.value.code == "partial_build_unsupported"
    assert steps(context.run_id) == []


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
    assert [(step.name, step.status) for step in recorded[:4]] == around_dbt(
        warehouse, [("dbt build", "passed"), (STG_ORDERS, "passed")]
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
def test_state_selection_with_no_published_baseline_builds_all_and_says_why(
    runs: Runs,
) -> None:
    context = runs.start("chain")
    context.args = {"select": "state:modified+"}
    transform.run(context)

    recorded = steps(context.run_id)
    assert [step.name for step in recorded] == [
        step[0]
        for step in around_dbt(
            runs.warehouse, [("dbt build",), (STG_ORDERS,), (FCT_ORDERS,)]
        )
    ]
    assert next(step for step in recorded if step.name == "dbt build").detail[
        "selection"
    ] == {
        "fallback": "no_state_baseline",
        "requested": {"select": "state:modified+"},
    }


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
