import json
import os
import subprocess
import sys
from datetime import UTC, datetime
from pathlib import Path
from uuid import UUID

import psycopg
import pytest
from runner_support import steps
from testkit.postgres import Database

from metrics_book.output import codes
from metrics_book.project import Project, WarehouseConfig
from metrics_book_runner import records
from metrics_book_runner.context import JobContext, LockLost, StepFailed
from metrics_book_runner.lock import BUILD_LOCK
from metrics_book_runner.refusals import StepRefusal
from metrics_book_runner.warehouses import (
    WarehouseChildMonitor,
    WarehouseError,
    WarehouseRefusal,
    load_warehouse,
)
from metrics_book_runner.warehouses.pipeline_receipts import (
    Submission,
    read_submissions,
)
from metrics_book_runner.warehouses.resource_policy import (
    PipelineObservation,
    monitor_provider_child,
)


def test_run_step_records_the_child_s_own_cpu_time_and_peak_memory(
    database: Database,
    project: Project,
) -> None:
    # A fresh interpreter keeps imports from earlier pytest cases out of
    # Linux wait4's pre-exec high-water mark.
    measured = subprocess.run(
        [sys.executable, str(Path(__file__).with_name("context_memory_probe.py"))],
        cwd=project.root,
        env={**os.environ, "MARTS_URI": (project.root / "marts").as_uri()},
        check=True,
        capture_output=True,
        text=True,
    )
    *output, receipt = measured.stdout.splitlines()
    assert output == ["1999999000000", "1"]
    evidence = json.loads(receipt)
    baseline, big, small = evidence["baseline"], evidence["big"], evidence["small"]
    mib = 1024**2
    assert big["exit_code"] == small["exit_code"] == 0
    assert big["cpu_ms"] > 0
    assert [big["output_tail"], small["output_tail"]] == [
        f"{line}\n" for line in output
    ]
    assert baseline + 40 * mib < big["peak_rss_bytes"] < 1024**3
    # A cumulative max would return the first child's peak again.
    assert small["peak_rss_bytes"] > 0
    assert abs(small["peak_rss_bytes"] - baseline) < 16 * mib

    with psycopg.connect(database.url("jobs_rw")) as connection:
        recorded = connection.execute(
            "select name, peak_rss_bytes, cpu_ms, wall_ms, status, log_tail, detail"
            " from run_step where run_id = %s order by id",
            (evidence["run_id"],),
        ).fetchall()
    assert recorded == [
        (
            name,
            sample["peak_rss_bytes"],
            sample["cpu_ms"],
            sample["wall_ms"],
            "passed",
            f"{line}\n",
            {"exit_code": 0},
        )
        for name, sample, line in zip(
            ("allocate", "print"), (big, small), output, strict=True
        )
    ]


def test_run_step_keeps_the_last_200_lines(context: JobContext) -> None:
    script = "for line in range(1, 301): print(f'line {line}')"
    result = context.run_step("print", "dbt_build", [sys.executable, "-c", script])

    lines = result.output_tail.splitlines()
    assert len(lines) == 200
    assert lines[0] == "line 101"
    assert lines[-1] == "line 300"
    assert steps(context)[0]["log_tail"] == result.output_tail


def test_run_step_adds_env_without_inheriting_the_runner_environment(
    context: JobContext,
) -> None:
    script = (
        "import os; print(os.environ['DBT_SEND_ANONYMOUS_USAGE_STATS'], "
        "os.environ.get('GIT_SHA'))"
    )
    result = context.run_step(
        "print",
        "dbt_build",
        [sys.executable, "-c", script],
        env={"DBT_SEND_ANONYMOUS_USAGE_STATS": "false"},
    )

    assert result.output_tail == "false None\n"


def test_a_failing_child_is_recorded_then_raises(context: JobContext) -> None:
    script = "import sys; print('broken'); sys.exit(3)"
    with pytest.raises(StepFailed, match="step transform exited with code 3"):
        context.run_step("transform", "dbt_build", [sys.executable, "-c", script])

    (step,) = steps(context)
    assert step["status"] == "failed"
    assert step["log_tail"] == "broken\n"
    assert step["detail"] == {"exit_code": 3}


def test_record_step_writes_a_step_someone_else_measured(context: JobContext) -> None:
    started_at = datetime(2026, 10, 25, 9, 0, tzinfo=UTC)
    context.record_step(
        "orders",
        "dlt_resource",
        started_at=started_at,
        wall_ms=1500,
        status="passed",
        rows=1200,
        bytes=64_000,
        detail={"extract_ms": 900},
    )

    (step,) = steps(context)
    assert step["started_at"] == started_at
    assert (step["wall_ms"], step["rows"], step["bytes"]) == (1500, 1200, 64_000)
    assert step["detail"] == {"extract_ms": 900}
    assert (step["cpu_ms"], step["peak_rss_bytes"], step["log_tail"]) == (
        None,
        None,
        None,
    )


def test_an_unknown_step_kind_is_refused_in_a_sentence(context: JobContext) -> None:
    with pytest.raises(records.RecordError, match="kind 'dbt' is not one of"):
        context.record_step(
            "orders", "dbt", started_at=datetime.now(UTC), wall_ms=1, status="passed"
        )


@pytest.mark.parametrize(
    "let_go",
    [
        "select pg_advisory_unlock(hashtext(%(build)s))",
        "select pg_advisory_unlock(hashtext(%(lock)s), hashtext(%(run)s))",
    ],
    ids=["the build lock", "its run lock"],
)
def test_no_step_starts_once_the_run_has_let_go_of(
    let_go: str, context: JobContext, tmp_path: Path
) -> None:
    keys = {"build": BUILD_LOCK, "lock": records.RUN_LOCK, "run": context.run_id}
    assert context.connection.execute(let_go, keys).fetchone() == (True,)
    touched = tmp_path / "touched"
    touch = f"open({str(touched)!r}, 'w').close()"

    with pytest.raises(LockLost, match="stopped before step transform"):
        context.run_step("transform", "dbt_build", [sys.executable, "-c", touch])
    with pytest.raises(LockLost, match="stopped before step orders"):
        context.record_step(
            "orders",
            "dlt_resource",
            started_at=datetime.now(UTC),
            wall_ms=1,
            status="passed",
        )

    assert not touched.exists()
    assert steps(context) == []


def test_a_warehouse_type_with_no_module_is_refused_by_name() -> None:
    with pytest.raises(
        WarehouseError, match="warehouse type 'missing_adapter' has no module"
    ):
        load_warehouse(WarehouseConfig(type="missing_adapter", settings={}))


def test_budget_stop_reaps_the_child_before_provider_cancellation(
    context: JobContext, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    marker = tmp_path / "budget-child"
    cancelled = False

    class TestMonitor:
        @property
        def environment(self) -> dict[str, str]:
            return {"MB_TEST_PIPELINE_INVOCATION": "monitor-tag"}

        def poll(self) -> None:
            if marker.exists():
                raise WarehouseRefusal(
                    "warehouse_budget_exhausted",
                    field="warehouse_resources.overall_daily_limit",
                    value="test",
                    rule="The daily allowance is exhausted.",
                    suggestion="Review the allowance in Settings.",
                )

        def finish(self) -> None:
            pytest.fail("A refused child cannot finish normally")

        def cancel(self) -> None:
            nonlocal cancelled
            pid, tag = marker.read_text().split()
            assert tag == "monitor-tag"
            with pytest.raises(ProcessLookupError):
                os.kill(int(pid), 0)
            cancelled = True

    monkeypatch.setattr(
        type(context.warehouse), "monitor_child", lambda *_: TestMonitor()
    )
    script = (
        "import os,time; from pathlib import Path; "
        f"marker=Path({str(marker)!r}); pending=marker.with_suffix('.tmp'); "
        "pending.write_text("
        "f\"{os.getpid()} {os.environ['MB_TEST_PIPELINE_INVOCATION']}\"); "
        "pending.replace(marker); "
        "time.sleep(30)"
    )
    with pytest.raises(WarehouseRefusal, match="warehouse_budget_exhausted"):
        context.run_step(
            "watchdog", "dbt_build", [sys.executable, "-c", script], timeout_seconds=5
        )
    assert cancelled
    (step,) = steps(context)
    assert step["status"] == "failed"
    assert step["detail"]["error"] == "warehouse_budget_exhausted"


def test_a_watch_refusal_stops_the_child_and_is_recorded_by_its_code(
    context: JobContext,
) -> None:
    calls = 0

    def watch() -> None:
        nonlocal calls
        calls += 1
        if calls > 2:
            raise StepRefusal(
                codes.LOAD_SCRATCH_CEILING,
                field="shop",
                value=1,
                rule="r",
                suggestion="s",
            )

    with pytest.raises(StepRefusal):
        context.run_watched_step(
            "shop",
            "dbt_build",
            [sys.executable, "-c", "import time; time.sleep(30)"],
            timeout_seconds=20,
            watch=watch,
        )
    (step,) = steps(context)
    assert step["status"] == "failed"
    assert step["detail"]["error"] == codes.LOAD_SCRATCH_CEILING
    assert step["wall_ms"] < 15_000


def test_warehouse_monitor_recovers_and_accounts_for_an_unsettled_invocation(
    context: JobContext, database: Database
) -> None:
    class TestTelemetry:
        def __init__(self) -> None:
            self.units = 0
            self.cancel_available = False
            self.cancelled = False

        @property
        def environment(self) -> dict[str, str]:
            return {}

        def preflight(self) -> None:
            return None

        def observe(self, *, final: bool) -> PipelineObservation:
            return PipelineObservation(self.units, final and self.cancelled)

        def cancel(self) -> None:
            if not self.cancel_available:
                raise RuntimeError("provider details are private")
            self.cancelled = True

    meters: dict[UUID, TestTelemetry] = {}

    def telemetry(identity: UUID, started_at: datetime) -> TestTelemetry:
        assert started_at.tzinfo is not None
        return meters.setdefault(identity, TestTelemetry())

    def start() -> WarehouseChildMonitor:
        monitor = monitor_provider_child(
            context.connection,
            "snowflake",
            context.run_id,
            telemetry,
            poll_seconds=0,
        )
        assert monitor is not None
        return monitor

    with psycopg.connect(database.url("migrator"), autocommit=True) as owner:
        owner.execute(
            "delete from warehouse_resource_pipeline where warehouse='snowflake'"
        )
        owner.execute(
            "delete from warehouse_resource_usage where warehouse='snowflake'"
        )
        owner.execute(
            "delete from warehouse_resource_policy where warehouse='snowflake'"
        )
        owner.execute(
            "insert into warehouse_resource_policy "
            "values ('snowflake',true,1,64,5,1,0,100,0,80)"
        )
        try:
            first = start()
            (original_id,) = meters
            (original,) = meters.values()
            request = UUID(int=17).hex
            query = str(UUID(int=18))
            assert first.record_submission(Submission(request, "", "", None))
            assert read_submissions(context.connection, "snowflake", original_id) == [
                Submission(request, "", "", None)
            ]
            assert first.record_submission(Submission(request, "", "", query))
            assert not first.record_submission(
                Submission(request, "", "", str(UUID(int=19)))
            )
            assert read_submissions(context.connection, "snowflake", original_id) == [
                Submission(request, "", "", query)
            ]
            original.units = 50
            first.poll()
            with pytest.raises(
                WarehouseRefusal, match="warehouse_pipeline_monitor_unavailable"
            ):
                first.cancel()
            assert not original.cancelled

            original.cancel_available = True
            # A stale running duration can exceed authoritative final
            # status. The replacement monitor preserves the charged floor.
            original.units = 40
            second = start()
            assert original.cancelled
            assert len(meters) == 2
            current = next(meter for meter in meters.values() if meter is not original)
            current.units = 50
            current.cancel_available = True
            with pytest.raises(WarehouseRefusal, match="warehouse_budget_exhausted"):
                second.poll()
            second.cancel()
            assert current.cancelled
            assert owner.execute(
                "select overall,overall_warned from warehouse_resource_usage "
                "where warehouse='snowflake'"
            ).fetchone() == (100, True)
            with pytest.raises(WarehouseRefusal, match="warehouse_budget_exhausted"):
                start()
        finally:
            owner.execute(
                "delete from warehouse_resource_pipeline where warehouse='snowflake'"
            )
            owner.execute(
                "delete from warehouse_resource_usage where warehouse='snowflake'"
            )
            owner.execute(
                "delete from warehouse_resource_policy where warehouse='snowflake'"
            )
