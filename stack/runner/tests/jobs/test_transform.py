import json
from collections.abc import Mapping, Sequence
from pathlib import Path

import pytest
import yaml
from jobs_support import Runs, set_net_sales, steps
from testkit.postgres import PASSWORDS

from metrics_book_runner.context import JobContext, StepFailed, StepResult
from metrics_book_runner.jobs import transform
from metrics_book_runner.warehouses import Warehouse, WarehouseError

STG_ORDERS = "model.runner_fixture.stg_orders"
FCT_ORDERS = "model.runner_fixture.fct_orders"


class WatchedContext(JobContext):
    """Keeps the profile dbt read and the flags it ran with, from the run's
    directory, before transform removes it."""

    profile = ""
    dbt_flags: Mapping[str, object] = {}

    def run_step(
        self,
        name: str,
        kind: str,
        argv: Sequence[str],
        env: Mapping[str, str] | None = None,
    ) -> StepResult:
        result = super().run_step(name, kind, argv, env)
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
    assert [(step.name, step.kind, step.status) for step in recorded] == [
        ("dbt build", "dbt_build", "passed"),
        (STG_ORDERS, "dbt_model", "passed"),
        (FCT_ORDERS, "dbt_model", "passed"),
    ]
    stg_orders, fct_orders = recorded[1].detail, recorded[2].detail
    assert stg_orders["dbt_status"] == fct_orders["dbt_status"] == "success"
    if warehouse.type == "duckdb":
        # dbt-duckdb reports no rows. A table has its profile; an external
        # model's copy to Parquet would overwrite it, so it has none.
        assert [step.rows for step in recorded[1:]] == [None, None]
        profile = stg_orders["profile"]
        assert isinstance(profile, dict)
        assert profile["cpu_time"] > 0
        assert profile["system_peak_buffer_memory"] > 0
        assert "children" not in profile
        assert "profile" not in fct_orders
    else:
        assert [step.rows for step in recorded[1:]] == [2, 2]
        assert "profile" not in stg_orders


def test_a_failing_dbt_test_fails_transform_after_recording_its_models(
    runs: Runs,
) -> None:
    set_net_sales(runs.project, "-1")
    context = runs.start("transform")
    with pytest.raises(StepFailed, match="dbt build exited with code 1"):
        transform.run(context)

    recorded = steps(context.run_id)
    assert [(step.name, step.status) for step in recorded] == [
        ("dbt build", "failed"),
        (STG_ORDERS, "passed"),
        (FCT_ORDERS, "passed"),
    ]
    assert recorded[0].log_tail is not None
    assert "assert_fct_orders_net_sales_not_negative" in recorded[0].log_tail


def test_a_model_error_is_recorded_failed_and_skips_the_models_after_it(
    runs: Runs,
) -> None:
    # Rendered as a column name, so the warehouse refuses stg_orders' SQL.
    set_net_sales(runs.project, "no_such_column")
    context = runs.start("transform")
    with pytest.raises(StepFailed, match="dbt build exited with code 1"):
        transform.run(context)

    recorded = steps(context.run_id)
    assert [(step.name, step.status) for step in recorded] == [
        ("dbt build", "failed"),
        (STG_ORDERS, "failed"),
        (FCT_ORDERS, "skipped"),
    ]
    stg_orders, fct_orders = recorded[1].detail, recorded[2].detail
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
