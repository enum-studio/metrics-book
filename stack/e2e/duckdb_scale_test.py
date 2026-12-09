"""Local proofs for the manually scheduled DuckDB scale driver."""

import json
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import TYPE_CHECKING, Any
from uuid import uuid4

import duckdb
import httpx
import psycopg
import pytest
from duckdb_scale import (
    SCALE_REQUEST,
    checkpoint,
    completed,
    failure_summary,
    first_break,
    main,
    multiply,
    percentile,
    prepare,
    same_source,
    workload,
)
from e2e_support import run as run_command
from testkit.projects import project

if TYPE_CHECKING:
    from testkit.postgres import Database


@pytest.mark.parametrize("value", ["nan", "inf", "-inf", "0", "-1"])
@pytest.mark.parametrize("option", ["--scale", "--target-gb"])
def test_invalid_size_refuses_before_setup(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, value: str, option: str
) -> None:
    output = tmp_path / ".metrics_book/state/run.json"
    monkeypatch.setattr("duckdb_scale.CORE_ROOT", tmp_path)
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "duckdb_scale",
            "--mode",
            "multiply",
            "--target-gb=1",
            f"{option}={value}",
            "--output",
            str(output),
        ],
    )
    with pytest.raises(SystemExit) as caught:
        main()
    assert caught.value.code == 2
    assert not output.parent.exists()


def test_failure_summary_omits_response_and_exception_text() -> None:
    request = httpx.Request("GET", "https://example.invalid/private")
    response = httpx.Response(403, text="synthetic-private-value", request=request)
    error = httpx.HTTPStatusError(
        "synthetic-private-value", request=request, response=response
    )
    assert failure_summary(error) == {"code": "http_refused", "status": 403}
    assert failure_summary(RuntimeError("synthetic-private-value")) == {
        "code": "driver_error"
    }


def test_multiply_scope_does_not_claim_pages_or_complete_startup() -> None:
    scope = workload("multiply")
    assert scope["candidate_steps"] == ["transform", "publish", "catalog", "prune"]
    assert scope["excluded_hooks"] == ["load", "record_orphans", "report_previews"]
    assert scope["complete_end_to_end_startup"] is False
    assert scope["bracket_policy_enforcement"].startswith("operator-managed")


def test_resume_requires_exact_source_and_workload() -> None:
    report = {"source_sha": "current", "workload": workload("sample")}
    assert same_source(report, "current", "sample")
    assert not same_source(report, "changed", "sample")
    assert not same_source(report, "current", "multiply")
    assert not same_source({"source_sha": "current"}, "current", "sample")


@pytest.mark.parametrize(
    "key",
    ["break", "driver_error", "diagnostics_error", "cleanup_error", "interrupted"],
)
def test_incomplete_diagnostics_never_become_completed_on_resume(key: str) -> None:
    assert not completed({"complete": True, key: {"code": "failed"}})
    assert completed({"complete": True})


def test_multiply_preserves_keys_joins_and_values() -> None:
    with duckdb.connect() as connection:
        connection.execute("create schema raw_sample_ecommerce")
        connection.execute(
            "create table raw_sample_ecommerce.parents as "
            "select 'a' as parent_id, 'root' as _dlt_id, 7 as amount, "
            "'loc_cph' as location_id, "
            """'[{"line_id":"l1","note":"kept"}]'::json as lines"""
        )
        connection.execute(
            "create table raw_sample_ecommerce.lines as select 'l1' as line_id"
        )
        connection.execute(
            "create table raw_sample_ecommerce.parents__children as "
            "select 10 + item_id as child_id, 'root' as _dlt_parent_id, "
            "'a' as parent_id, item_id, NULL::varchar as optional_id, "
            "'kept' as payload from range(1, 7) items(item_id)"
        )
        # Dense ids: any offset at or below the largest id collides.
        connection.execute(
            "create table raw_sample_ecommerce.items as "
            "select item_id from range(1, 7) items(item_id)"
        )
        connection.execute(
            "create table raw_sample_ecommerce.snapshots as "
            "select DATE '2026-01-01' as day, 'a' as parent_id, 'w1' as warehouse_id"
        )
        connection.execute(
            "create table raw_sample_ecommerce.visits as "
            "select DATE '2026-01-01' as day, 'loc_cph' as location_id"
        )
        connection.execute(
            "create table raw_sample_ecommerce.budget as select 'sales' as metric"
        )
        keys = {
            "parents": "parent_id",
            "lines": "line_id",
            "items": "item_id",
            "snapshots": ("day", "parent_id", "warehouse_id"),
            "visits": ("day", "location_id"),
            "budget": "metric",
        }
        result = multiply(connection, 3, keys)
        assert result["unchanged"] == ["budget", "visits"]
        assert connection.execute(
            "select count(*), count(distinct parent_id), count(distinct _dlt_id), "
            "count(distinct location_id) from raw_sample_ecommerce.parents"
        ).fetchone() == (3, 3, 3, 1)
        # An id inside a JSON list moves with its copy, like the table it names.
        assert connection.execute(
            "select count(distinct l.line_id), count(distinct p.lines ->> '$[0].note') "
            "from raw_sample_ecommerce.parents p join raw_sample_ecommerce.lines l "
            "on p.lines ->> '$[0].line_id' = l.line_id"
        ).fetchone() == (3, 1)
        assert connection.execute(
            "select count(*), count(distinct child_id), min(amount), max(amount), "
            "count(optional_id), count(distinct payload) "
            "from raw_sample_ecommerce.parents p join "
            "raw_sample_ecommerce.parents__children c "
            "on p.parent_id=c.parent_id and p._dlt_id=c._dlt_parent_id"
        ).fetchone() == (18, 6, 7, 7, 0, 1)
        assert connection.execute(
            "select count(*), count(distinct i.item_id) "
            "from raw_sample_ecommerce.parents__children c "
            "join raw_sample_ecommerce.items i using (item_id)"
        ).fetchone() == (18, 18)
        assert connection.execute(
            "select count(*), count(distinct warehouse_id) "
            "from raw_sample_ecommerce.parents p "
            "join raw_sample_ecommerce.snapshots s using (parent_id)"
        ).fetchone() == (3, 1)
        assert (
            connection.execute(
                "select payload from raw_sample_ecommerce.parents__children"
            ).fetchall()
            == [("kept",)] * 18
        )
        assert connection.execute(
            "select count(*) from raw_sample_ecommerce.visits"
        ).fetchone() == (1,)


@pytest.mark.parametrize("exit_code", [-9, 137])
def test_memory_kill(exit_code: int) -> None:
    step = dict(name="load", status="failed", exit_code=exit_code, peak_rss_bytes=99)
    assert first_break([step], 100)["kind"] == "memory_kill"
    step["peak_rss_bytes"] = 10
    assert first_break([step], 100)["kind"] == "failed_chain"


def test_passing_run_keeps_memory_kills_but_not_failed_steps() -> None:
    preview = dict(name="preview", status="failed", exit_code=1)
    # A running run is not failed yet: the job carries on past a failed preview.
    assert first_break([preview], 100, run_passed=True) == {}
    killed = dict(name="preview", status="failed", exit_code=137, peak_rss_bytes=95)
    assert first_break([killed], 100, run_passed=True)["kind"] == "memory_kill"


def test_failed_status() -> None:
    assert (
        first_break([dict(name="transform", status="failed")], 100)["step"]
        == "transform"
    )
    assert first_break([dict(name="load", status="passed")], 100) == {}


def test_percentiles() -> None:
    assert percentile(list(range(1, 21)), 0.5) == 10
    assert percentile(list(range(1, 21)), 0.95) == 19


def test_resume_skips_finished_phase(tmp_path: Path) -> None:
    output = tmp_path / "run.json"
    report: dict[str, Any] = {}
    checkpoint(output, report, "phase", lambda: 42)
    checkpoint(
        output,
        json.loads(output.read_text()),
        "phase",
        lambda: pytest.fail("finished phase repeated"),
    )
    assert "42" in output.read_text()


def sample_arguments(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, output: Path
) -> None:
    monkeypatch.setattr("duckdb_scale.CORE_ROOT", tmp_path)
    monkeypatch.setattr(
        sys, "argv", ["duckdb_scale", "--mode", "sample", "--output", str(output)]
    )


@pytest.mark.parametrize(
    "failure",
    [
        "malformed_volumes",
        "malformed_storage",
        "container_restarted",
        "restart_during_diagnostics",
        "diagnostics_write_error",
        "diagnostic_interrupt",
        "cleanup_interrupt",
        "final_write_interrupt",
        "final_write_invalid_json",
        "enqueue_interrupt",
        "planned_restart",
        None,
    ],
)
def test_measure_commits_success_only_after_verified_finalization(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, failure: str | None
) -> None:
    import duckdb_scale as scale

    root = tmp_path / ".metrics_book/state/project"
    root.mkdir(parents=True)
    output = root.parent / "run.json"
    scale.save(
        output,
        {
            "settings": {"mode": "sample", "scale": 1, "target_gb": None},
            "workload": workload("sample"),
            "source_sha": "fixture",
            "run_id": "fixture",
            "port": 5000,
            "root": str(root),
            "jobs_generation": "jobs original-boot",
            "memory_limit_bytes": 100,
            **(
                {}
                if failure == "enqueue_interrupt"
                else {"base": {}, "work_complete": failure != "planned_restart"}
            ),
            "base_storage": {},
            "previous_number": [12],
            "previous_run": "published",
            "candidate": {},
            "candidate_storage": {},
            "queries": [],
            **({} if failure == "planned_restart" else {"first_start_ms": 1}),
            "rollback": {},
            "rollback_number": [12],
            "rollback_run": "published",
        },
    )
    sample_arguments(monkeypatch, tmp_path, output)

    requests: dict[str, str] = {}
    baseline = {"oom_kills": 0, "peak_bytes": 1, "io_write_bytes": 12}
    observations: list[tuple[object, ...]] = []
    events: list[str] = []
    boot = "original-boot"
    running = True

    class Stack:
        project_name = "fixture"

        def __init__(self, *_args: object) -> None:
            pass

        def close_clients(self) -> None:
            events.append("close_clients")

        def services(self) -> dict[str, dict[str, str]]:
            return {"jobs": {"ID": "jobs"}}

        def served_run(self) -> str:
            return "published"

        def compose(self, *args: str) -> str:
            nonlocal boot, running
            if args == ("restart",):
                assert failure == "planned_restart"
                events.append("restart")
                boot = "planned-boot"
                return ""
            assert args == ("stop",)
            durable = json.loads(output.read_text())
            assert not durable["complete"]
            events.append("stop")
            assert durable["final_diagnostics_generation"] == f"jobs {boot}"
            assert durable["final_storage"]["build_bytes"] == 32
            running = False
            if failure == "cleanup_interrupt":
                raise KeyboardInterrupt
            return ""

        def jobs_python(
            self, script: str, *args: str, worker: bool
        ) -> dict[str, Any] | str:
            nonlocal boot
            assert worker
            if script == scale.SCALE_REQUEST:
                assert args[0] == "chain" and args[2] == ""
                correlation = args[1]
                durable = json.loads(output.read_text())["base_progress"]
                assert durable["request_correlation"] == correlation
                assert durable["container_before"] == baseline
                if not requests:
                    requests[correlation] = "existing-request"
                    raise KeyboardInterrupt
                return requests[correlation]
            if script == scale.CGROUP:
                if boot != "original-boot":
                    return {"oom_kills": 0, "peak_bytes": 900, "io_write_bytes": 2}
                return baseline if not requests else {**baseline, "io_write_bytes": 22}
            assert script == scale.STORAGE
            events.append("storage")
            if failure == "restart_during_diagnostics":
                boot = "new-boot"
            if failure in ("malformed_storage", "container_restarted"):
                return {"raw_bytes": "invalid"}
            return {
                "build_bytes": 32,
                "raw_bytes": 8,
                "marts_bytes": 5,
                "serving_bytes": 4,
                "all_marts_bytes": 10,
                "lake_bytes": 12,
                "all_serving_bytes": 8,
                "disk_free_bytes": 110,
                "published_run": "published",
            }

        def sql(
            self,
            user: str,
            database: str,
            query: str,
            parameters: tuple[object, ...],
        ) -> list[dict[str, Any]]:
            assert (user, database) == ("jobs_rw", "metrics_book")
            if "from job_request" in query:
                observations.append(parameters)
                return [
                    {"id": "run", "status": "passed", "wall_ms": 2, "disk_full": False}
                ]
            assert "from run_step" in query
            return []

    def run(args: list[str], **_kwargs: object) -> str:
        if args[:2] == ["git", "status"]:
            return ""
        if args[:2] == ["git", "rev-parse"]:
            return "fixture"
        assert args[:2] == ["docker", "inspect"]
        if "StartedAt" in args[3]:
            return f"{str(running).lower()} {boot}\n"
        return "100"

    def dev_up(_root: Path) -> None:
        nonlocal boot, running
        events.append("dev_up")
        if not running:
            running = True
            boot = "new-boot"

    class DiagnosticsClient:
        def __init__(self, **_kwargs: object) -> None:
            pass

        def __enter__(self) -> "DiagnosticsClient":
            return self

        def __exit__(self, *_args: object) -> None:
            pass

        def get(self, _path: str) -> httpx.Response:
            if failure == "diagnostic_interrupt":
                raise KeyboardInterrupt
            volume: dict[str, Any] = {
                "Labels": {"com.docker.compose.project": "fixture"}
            }
            if failure != "malformed_volumes":
                volume.update(Name="fixture-marts", UsageData={"Size": 75})
            return httpx.Response(
                200,
                request=httpx.Request("GET", "http://docker/system/df"),
                json={"Volumes": [volume]},
            )

    monkeypatch.setattr(scale, "run", run)
    monkeypatch.setattr(scale, "dev_up", dev_up)
    monkeypatch.setattr(scale, "E2eStack", Stack)
    monkeypatch.setattr(scale, "query", lambda _stack: [12])
    monkeypatch.setattr(scale, "docker_endpoint", lambda: "unix:///fixture")
    monkeypatch.setattr(httpx, "Client", DiagnosticsClient)
    save = scale.save

    def observe_save(path: Path, report: dict[str, Any]) -> None:
        if (
            failure == "diagnostics_write_error"
            and "final_diagnostics_generation" in report
        ):
            raise OSError("cannot persist diagnostic evidence")
        if report.get("complete"):
            durable = json.loads(path.read_text())
            assert durable["cleanup_complete"] is True
            assert not durable["complete"]
            if failure == "final_write_interrupt":
                raise KeyboardInterrupt
            if failure == "final_write_invalid_json":
                report = {**report, "invalid": object()}
            events.append("complete")
        save(path, report)

    monkeypatch.setattr(scale, "save", observe_save)
    if failure == "enqueue_interrupt":
        with pytest.raises(KeyboardInterrupt):
            main()
        interrupted = json.loads(output.read_text())
        assert interrupted["complete"] is False
        assert interrupted["interrupted"] == "base"
        assert "request_id" not in interrupted["base_progress"]
        assert "stop" not in events
        main()
        report = json.loads(output.read_text())
        assert report["complete"] is True
        assert report["base"]["io_write_bytes"] == 10
        assert len(requests) == 1
        assert observations == [("existing-request",)]
    elif failure == "planned_restart":
        main()
        report = json.loads(output.read_text())
        assert report["complete"] is True
        assert report["jobs_generation"] == "jobs planned-boot"
        assert report["final_diagnostics_generation"] == "jobs planned-boot"
        assert report["final_cgroup"]["peak_bytes"] == 900
        assert events.count("restart") == 1
    elif failure is None:
        main()
        assert json.loads(output.read_text())["complete"] is True
        assert events.count("complete") == 1
        with pytest.raises(SystemExit) as caught:
            main()
        assert caught.value.code == 0
        assert events.count("complete") == 1
    else:
        failed_case = failure
        with pytest.raises((KeyboardInterrupt, SystemExit)) as interrupted:
            main()
        assert (
            not isinstance(interrupted.value, SystemExit) or interrupted.value.code == 1
        )
        report = json.loads(output.read_text())
        assert report["complete"] is False
        if failed_case in (
            "malformed_volumes",
            "malformed_storage",
            "container_restarted",
            "restart_during_diagnostics",
            "diagnostics_write_error",
        ):
            assert "diagnostics_error" in report
            assert "final_diagnostics_generation" not in report
        elif failed_case == "diagnostic_interrupt":
            assert report["interrupted"] == "final_diagnostics"
        elif failed_case == "cleanup_interrupt":
            assert report["interrupted"] == "cleanup"
        else:
            assert report["final_storage"]["build_bytes"] == 32
            assert report["cleanup_complete"] is True
            boot = "new-boot"
            running = True
        if failed_case in (
            "malformed_volumes",
            "malformed_storage",
            "container_restarted",
            "restart_during_diagnostics",
            "diagnostics_write_error",
            "diagnostic_interrupt",
        ):
            assert "stop" not in events
            assert running
        failure = None
        if failed_case in ("container_restarted", "restart_during_diagnostics"):
            boot = "new-boot"
            with pytest.raises(SystemExit) as refused:
                main()
            assert refused.value.code == 1
            report = json.loads(output.read_text())
            assert report["diagnostics_error"] == {
                "code": "container_generation_changed"
            }
            assert not report["complete"]
            assert "stop" not in events
        else:
            main()
            report = json.loads(output.read_text())
            assert report["complete"] is True
            assert report["final_cgroup"] == baseline
            assert events.count("storage") == (
                2
                if failed_case in ("malformed_storage", "diagnostics_write_error")
                else 1
            )
            assert events.count("stop") == (
                2 if failed_case == "cleanup_interrupt" else 1
            )
        assert "dev_up" not in events


def test_scale_request_reuses_row_for_concurrent_calls_and_retry(
    tmp_path: Path, testkit_postgres: "Database"
) -> None:
    root = project(tmp_path / "scale")
    prepare(root)
    correlation = f"e2e-scale:{uuid4().hex}"
    url = testkit_postgres.url("jobs_rw")
    names = [f"{correlation}:{index}" for index in range(2)]

    def request(name: str) -> str:
        request_id: str = json.loads(
            run_command(
                [
                    sys.executable,
                    "-c",
                    SCALE_REQUEST,
                    "scale_transform",
                    correlation,
                    "",
                ],
                cwd=root,
                env={"PROJECT_ROOT": str(root), "DATABASE_URL": url, "PGAPPNAME": name},
                timeout=30,
            )
        )
        return request_id

    with (
        ThreadPoolExecutor(max_workers=2) as executor,
        psycopg.connect(url) as blocker,
        psycopg.connect(url, autocommit=True) as observer,
    ):
        with blocker.transaction():
            blocker.execute(
                "select pg_advisory_xact_lock(hashtext(%s))", (correlation,)
            )
            futures = [executor.submit(request, name) for name in names]
            deadline = time.monotonic() + 15
            while time.monotonic() < deadline:
                (waiting,) = observer.execute(
                    "select count(*) from pg_stat_activity "
                    "where application_name = any(%s) and wait_event = 'advisory'",
                    (names,),
                ).fetchall()[0]
                if waiting == len(names):
                    break
                for future in futures:
                    if future.done():
                        future.result()
                        pytest.fail("scale request returned while its lock was held")
                time.sleep(0.05)
            else:
                pytest.fail(
                    "concurrent scale requests did not wait for the advisory lock"
                )

        first, second = [future.result(timeout=30) for future in futures]
        retry = request(f"{correlation}:retry")
        rows = observer.execute(
            "select id::text, job, args, trigger from job_request "
            "where requested_by=%s",
            (correlation,),
        ).fetchall()
    assert first == second == retry
    assert rows == [(first, "scale_transform", {}, "manual")]


def test_measure_refuses_untracked_model_that_testkit_would_copy(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    import subprocess

    from testkit import examples

    checkout = tmp_path / "checkout"
    subprocess.run(["git", "init", "-q", str(checkout)], check=True)
    subprocess.run(
        [
            "git",
            "-C",
            str(checkout),
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "commit",
            "-q",
            "--allow-empty",
            "-m",
            "Fixture",
        ],
        check=True,
    )
    model = Path("examples/ecommerce/transform/models/untracked.sql")
    (checkout / model).parent.mkdir(parents=True)
    (checkout / model).write_text("select 1\n")
    monkeypatch.setattr(examples, "CHECKOUT", checkout)
    copied = examples.example(tmp_path / "copy")
    assert (copied / model.relative_to(examples.EXAMPLE)).read_text() == "select 1\n"
    assert run_command(
        ["git", "status", "--porcelain", "--untracked-files=all"], cwd=checkout
    ).splitlines() == [f"?? {model}"]
    output = checkout / ".metrics_book/state/run.json"
    sample_arguments(monkeypatch, checkout, output)
    with pytest.raises(SystemExit) as caught:
        main()
    assert caught.value.code == 2
    assert not output.exists()
