import hashlib
import json
import os
import signal
import sys
import threading
import time
from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import AbstractContextManager, suppress
from decimal import Decimal
from pathlib import Path
from types import FrameType, SimpleNamespace
from typing import Any

import duckdb
import psycopg
import pytest
from jobs import jobs_support
from jobs.jobs_support import served_net_sales, served_run
from runner_support import GIT_SHA, SECRET_VALUE
from testkit.dbt import run_dbt
from testkit.postgres import TEST_WAIT_SECONDS, Database
from typer.testing import CliRunner
from warehouses.warehouses_support import warehouse_url

import metrics_book.project
from metrics_book.cli import app
from metrics_book.project import Project, WarehouseConfig
from metrics_book_runner import cli, records
from metrics_book_runner.context import JobContext, LockLost, StepResult
from metrics_book_runner.jobs import bench, transform
from metrics_book_runner.lock import BUILD_LOCK, take_build_lock
from metrics_book_runner.ops.results import record_result
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse


@pytest.fixture
def deadline_give_up() -> Iterator[None]:
    def expired(signum: int, frame: FrameType | None) -> None:
        pytest.fail("deadline proof exceeded its generous give-up")

    previous = signal.signal(signal.SIGUSR1, expired)
    watchdog = threading.Timer(
        TEST_WAIT_SECONDS, os.kill, (os.getpid(), signal.SIGUSR1)
    )
    watchdog.start()
    try:
        yield
    finally:
        watchdog.cancel()
        watchdog.join(TEST_WAIT_SECONDS)
        signal.signal(signal.SIGUSR1, previous)


@pytest.fixture
def benchmark_cleanup(
    database: Database, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> Iterator[Path]:
    from metrics_book_runner.warehouses.postgres import clean_benchmark

    jobs_support.declare_sample_source(tmp_path / "project")

    url = warehouse_url(database, "benchmark_owner").replace(
        "/warehouse", "/warehouse_benchmark"
    )
    monkeypatch.setenv("BENCHMARK_WAREHOUSE_DATABASE_URL", url)
    try:
        yield tmp_path
    finally:
        # A failing timeout assertion must not poison later tests' scratch claim.
        with (
            psycopg.connect(database.url("jobs_rw"), autocommit=True) as locked,
            psycopg.connect(
                url, autocommit=True, connect_timeout=TEST_WAIT_SECONDS
            ) as connection,
        ):
            assert take_build_lock(locked, TEST_WAIT_SECONDS)
            connection.execute(
                "select pg_terminate_backend(pid) from pg_stat_activity "
                "where datname = current_database() and pid <> pg_backend_pid()"
                " and usename = current_user"
            ).fetchall()
            if connection.execute(
                "select to_regclass('benchmark_control.run')"
            ).fetchone() != (None,):
                row = connection.execute(
                    "select run_id::text from benchmark_control.run"
                ).fetchone()
                assert row is not None
                with bench.deadline_guard(time.monotonic() + TEST_WAIT_SECONDS):
                    clean_benchmark(url, row[0])


@pytest.mark.parametrize("job_project", ["postgres"], indirect=True)
def test_sql_timeout_releases_control_and_allows_another_benchmark(
    job_project: Project,
    database: Database,
    benchmark_cleanup: Path,
    monkeypatch: pytest.MonkeyPatch,
    deadline_give_up: None,
) -> None:
    models = job_project.root / "transform/models/staging"
    model = models / "slow.sql"
    model.write_text(
        "{{ config(materialized='table', pre_hook='set statement_timeout = 0') }}\n"
        "select pg_sleep(600) is null as slow "
        "from {{ source('sample_ecommerce', 'orders') }} limit 1"
    )
    (models / "sample.yml").write_text(
        "version: 2\nsources:\n  - name: sample_ecommerce\n"
        "    schema: raw_sample_ecommerce\n    tables:\n      - name: orders\n"
    )
    url = warehouse_url(database, "benchmark_owner").replace(
        "/warehouse", "/warehouse_benchmark"
    )
    from metrics_book_runner.warehouses import diagnostics

    sleeping = threading.Event()
    finished = threading.Event()
    # bench and diagnostics read this clock. When the sleep runs, it jumps to
    # the armed work deadline, so cleanup gets the budget a natural expiry
    # leaves, and a work deadline still set at cleanup refuses it.
    armed: list[float] = []
    timer: list[tuple[float, float]] = []
    skipped = [0.0]
    clock = SimpleNamespace(monotonic=lambda: time.monotonic() + skipped[0])
    arm_deadline = bench.deadline_guard

    def recording_guard(deadline: float) -> AbstractContextManager[None]:
        armed.append(deadline)
        return arm_deadline(deadline)

    def watch_for_the_sleep() -> None:
        with psycopg.connect(url, autocommit=True) as watcher:
            while not finished.is_set():
                if watcher.execute(
                    "select 1 from pg_stat_activity where state = 'active' "
                    "and pid <> pg_backend_pid() and datname = current_database() "
                    "and query like %s",
                    ("%pg_sleep(600)%",),
                ).fetchone():
                    sleeping.set()
                    # Reach the work deadline now, through its own timer and
                    # handler, rather than waiting the cap out.
                    # The real dbt run left the work timer armed and on time.
                    pending = signal.getitimer(signal.ITIMER_REAL)[0]
                    skipped[0] = armed[-1] - time.monotonic()
                    timer.append((pending, skipped[0]))
                    signal.setitimer(signal.ITIMER_REAL, 0.001)
                    return
                finished.wait(0.2)

    watcher_thread = threading.Thread(target=watch_for_the_sleep)
    watcher_thread.start()
    try:
        with monkeypatch.context() as cap:
            # The cap gives setup room on a loaded host. The watcher jumps the
            # clock to the work deadline once pg_sleep runs. Any cap of 120 s
            # or more leaves cleanup the production 60 s before the to_regclass
            # check below; the give-up ends a missed detection at 300 s.
            cap.setattr(bench, "WALL_CAP_SECONDS", 600)
            cap.setattr(bench, "deadline_guard", recording_guard)
            cap.setattr(bench, "time", clock)
            cap.setattr(diagnostics, "time", clock)
            outcome = cli.execute(
                job_project, "bench", trigger="manual", arguments={"scale": 0.05}
            )
    finally:
        finished.set()
        watcher_thread.join(TEST_WAIT_SECONDS)
    assert outcome.status == "failed" and "step_timeout" in (outcome.error or "")
    assert sleeping.is_set(), "the deadline fired before pg_sleep(600) ran"
    assert len(armed) == 2 and armed[0] - armed[1] == pytest.approx(60), armed
    [(pending, remaining)] = timer
    assert remaining > 0 and pending == pytest.approx(remaining, abs=1), timer
    with psycopg.connect(
        warehouse_url(database, "benchmark_owner"), dbname="warehouse_benchmark"
    ) as connection:
        assert connection.execute(
            "select to_regclass('benchmark_control.run')"
        ).fetchone() == (None,)
    assert not list(benchmark_cleanup.glob("benchmark-*"))
    model.unlink()
    second = cli.execute(
        job_project, "bench", trigger="manual", arguments={"scale": 0.05}
    )
    assert second.status == "passed", second.error


def hashes(root: Path) -> dict[str, str]:
    return {
        str(path.relative_to(root)): hashlib.sha256(path.read_bytes()).hexdigest()
        for path in root.rglob("*")
        if path.is_file()
    }


def test_benchmark_preserves_live_numbers_catalog_and_artifacts(
    job_project: Project,
    database: Database,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    monkeypatch.setenv(
        "BENCHMARK_WAREHOUSE_DATABASE_URL",
        warehouse_url(database, "benchmark_owner").replace(
            "/warehouse", "/warehouse_benchmark"
        ),
    )
    sentinel = cli.execute(job_project, "chain", trigger="manual", arguments={})
    assert sentinel.status == "passed"
    from metrics_book_runner.warehouses import load_warehouse

    pipeline = job_project.root / "pipelines/sample_ecommerce"
    pipeline.mkdir(parents=True)
    (pipeline / "__init__.py").write_text("raise RuntimeError('unreviewed source ran')")
    model = job_project.root / "transform/models/staging/stg_orders.sql"
    model.write_text(
        "select order_id, cast(total_price as numeric(18,4)) as "
        "net_sales_excl_vat_eur from {{ source('sample_ecommerce', 'orders') }}"
    )
    (model.parent / "sample.yml").write_text(
        "version: 2\nsources:\n  - name: sample_ecommerce\n"
        "    schema: raw_sample_ecommerce\n    tables:\n      - name: orders\n"
    )
    live = load_warehouse(job_project.stack.warehouse)
    before = (served_run(live), served_net_sales(live), hashes(tmp_path))
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
        catalog = connection.execute(
            "select * from catalog_sync order by id"
        ).fetchall()
        history_query = (
            "select s.run_id, s.detail from run_step s join run r on r.id=s.run_id "
            "where s.kind='publish' and r.trigger <> 'bench' order by s.id"
        )
        history = connection.execute(history_query).fetchall()
        requested = records.request_job(
            connection, "bench", {"scale": 0.05}, by="test", trigger="bench"
        )
        assert cli.take_and_run(connection, job_project, GIT_SHA)
        row = connection.execute(
            "select r.id::text, r.status, r.trigger, r.scale, r.git_sha, r.error "
            "from run r join job_request j on j.run_id = r.id where j.id = %s",
            (requested,),
        ).fetchone()
        assert row is not None and row[1:5] == (
            "passed",
            "bench",
            Decimal("0.05"),
            GIT_SHA,
        ), row
        measured = connection.execute(
            "select name, wall_ms, cpu_ms, peak_rss_bytes from run_step "
            "where run_id = %s and name in ('sample_ecommerce', 'dbt build', "
            "'publish', 'catalog')",
            (row[0],),
        ).fetchall()
        assert {step[0] for step in measured} == {
            "sample_ecommerce",
            "dbt build",
            "publish",
            "catalog",
        }
        assert all(
            all(value is not None and value >= 0 for value in step[1:3])
            and (step[3] is None if step[0] in {"publish", "catalog"} else step[3] > 0)
            for step in measured
        )
        assert connection.execute(
            "select sum(rows) > 0 from run_step where run_id = %s "
            "and kind = 'dlt_resource'",
            (row[0],),
        ).fetchone() == (True,)
        result = connection.execute(
            "select detail->'result' from run_step where run_id = %s "
            "and kind = 'ops' and name = 'result'",
            (row[0],),
        ).fetchone()
        assert result is not None
        assert result[0]["git_sha"] == GIT_SHA
        configuration = result[0]["items"][0]["values"]
        assert configuration == {
            "scale": "0.05",
            "seed": 42,
            "end_date": "2026-10-24",
            "document_embeddings_disabled": True,
        }
        assert (
            connection.execute("select * from catalog_sync order by id").fetchall()
            == catalog
        )
        assert connection.execute(history_query).fetchall() == history
    assert (served_run(live), served_net_sales(live), hashes(tmp_path)) == before


@pytest.mark.parametrize(
    ("job_project", "stage"),
    [("duckdb", 1), ("postgres", 1), ("duckdb", 4)],
    indirect=["job_project"],
)
def test_benchmark_disk_capacity_refuses_and_releases_scratch(
    job_project: Project,
    database: Database,
    monkeypatch: pytest.MonkeyPatch,
    benchmark_cleanup: Path,
    stage: int,
) -> None:
    run_step = JobContext.run_step

    def diagnostic_step(
        scratch: JobContext,
        name: str,
        kind: str,
        argv: Sequence[str],
        env: Mapping[str, str] | None = None,
    ) -> StepResult:
        output = benchmark_cleanup / f"{kind}-output.log"
        script = (
            "import subprocess,sys\n"
            "with open(sys.argv[1], 'wb') as output:\n"
            "    result = subprocess.run(sys.argv[2:], stdout=output, "
            "stderr=subprocess.STDOUT)\n"
            "sys.exit(result.returncode)"
        )
        try:
            return run_step(
                scratch,
                name,
                kind,
                [sys.executable, "-c", script, str(output), *argv],
                env,
            )
        except BaseException:
            if output.exists():
                print(
                    scratch.redact(output.read_text(errors="replace")), file=sys.stderr
                )
            raise

    monkeypatch.setattr(JobContext, "run_step", diagnostic_step)
    original = bench.check_capacity
    checks = 0

    def capacity(scratch: JobContext) -> None:
        nonlocal checks
        checks += 1
        monkeypatch.setattr(
            bench, "MAX_BENCHMARK_BYTES", 1 if checks == stage else 8 * 1024**3
        )
        original(scratch)

    monkeypatch.setattr(bench, "check_capacity", capacity)
    outcome = cli.execute(
        job_project, "bench", trigger="manual", arguments={"scale": 0.05}
    )
    assert outcome.status == "failed"
    assert outcome.error == "WarehouseError: benchmark_disk_capacity"
    names = ["sample_ecommerce", "dbt build", "publish", "catalog"]
    with psycopg.connect(database.url("jobs_rw")) as connection:
        assert connection.execute(
            "select name from run_step where run_id = %s "
            "and name = any(%s) order by id",
            (outcome.run_id, names),
        ).fetchall() == [(name,) for name in names[:stage]]
    assert checks == stage
    assert not list(benchmark_cleanup.glob("benchmark-*"))
    with psycopg.connect(
        warehouse_url(database, "benchmark_owner"), dbname="warehouse_benchmark"
    ) as connection:
        assert connection.execute(
            "select to_regclass('benchmark_control.run')"
        ).fetchone() == (None,)


def test_shared_capacity_guard_refuses_and_unwinds_scratch(
    job_project: Project,
    benchmark_cleanup: Path,
    context: JobContext,
    database: Database,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book_runner.warehouses import WarehouseError, load_warehouse

    live = load_warehouse(job_project.stack.warehouse)
    monkeypatch.setattr(bench, "MAX_BENCHMARK_BYTES", -1)
    reached_guard = False
    with (
        pytest.raises(WarehouseError, match=r"^benchmark_disk_capacity$"),
        live.benchmark_environment(context.run_id) as overrides,
    ):
        config = json.loads(overrides["MB_BENCHMARK_WAREHOUSE_CONFIG"])
        with bench.environment(overrides):
            context._warehouse = load_warehouse(
                WarehouseConfig(config["type"], config["settings"])
            )
            reached_guard = True
            bench.check_capacity(context)
    assert reached_guard
    assert not list(benchmark_cleanup.glob("benchmark-*"))
    with psycopg.connect(
        warehouse_url(database, "benchmark_owner"), dbname="warehouse_benchmark"
    ) as connection:
        assert connection.execute(
            "select to_regclass('benchmark_control.run')"
        ).fetchone() == (None,)


@pytest.mark.parametrize("stage", [1, 2, 3, 4])
def test_each_capacity_refusal_stops_stages_and_releases_scratch(
    job_project: Project,
    benchmark_cleanup: Path,
    context: JobContext,
    database: Database,
    monkeypatch: pytest.MonkeyPatch,
    stage: int,
) -> None:
    from metrics_book_runner.warehouses import WarehouseError, load_warehouse

    context._warehouse = load_warehouse(job_project.stack.warehouse)
    stages: list[str] = []
    checks = 0

    def work(name: str) -> Callable[[JobContext], None]:
        return lambda scratch: stages.append(name)

    def capacity(scratch: JobContext) -> None:
        nonlocal checks
        checks += 1
        if checks == stage:
            raise WarehouseError("benchmark_disk_capacity")

    monkeypatch.setattr(bench, "load_sample", work("load"))
    monkeypatch.setattr(transform, "run", work("transform"))
    monkeypatch.setattr(bench, "catalog", work("catalog"))
    monkeypatch.setattr(
        type(context.warehouse),
        "publish",
        lambda self, run_id, manifest, export_models: stages.append(
            f"publish {list(export_models)}"
        ),
    )
    monkeypatch.setattr(bench, "check_capacity", capacity)
    with pytest.raises(WarehouseError, match="benchmark_disk_capacity"):
        bench.run(context)
    assert checks == stage
    assert stages == ["load", "transform", "publish []", "catalog"][:stage]
    assert not list(benchmark_cleanup.glob("benchmark-*"))
    with psycopg.connect(
        warehouse_url(database, "benchmark_owner"), dbname="warehouse_benchmark"
    ) as connection:
        assert connection.execute(
            "select to_regclass('benchmark_control.run')"
        ).fetchone() == (None,)


def test_wall_cap_kills_the_benchmark_child(
    job_project: Project,
    database: Database,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    benchmark_cleanup: Path,
    deadline_give_up: None,
) -> None:
    marker = tmp_path / "child.pid"
    alarms: list[float] = []

    def arm(which: int, delay: float, interval: float = 0) -> tuple[float, float]:
        assert which == signal.ITIMER_REAL
        assert interval == 0
        alarms.append(delay)
        return (0.0, 0.0)

    cancelled = threading.Event()
    signalled = threading.Event()

    def signal_when_ready() -> None:
        # The child publishes the marker only after starting its own child.
        while not cancelled.wait(0.01):
            if marker.exists():
                signalled.set()
                os.kill(os.getpid(), signal.SIGALRM)
                return

    def slow(scratch: JobContext) -> None:
        assert alarms == [10, 5]
        interrupter = threading.Thread(target=signal_when_ready)
        interrupter.start()
        try:
            scratch.run_step(
                "slow",
                "dlt_pipeline",
                [
                    sys.executable,
                    "-c",
                    "import os,signal,subprocess,json; from pathlib import Path; "
                    "os.close(1); os.close(2); "
                    "child = subprocess.Popen(['sleep', '3600']); "
                    f"ready = Path({str(marker.with_suffix('.ready'))!r}); "
                    "ready.write_text(json.dumps([os.getpid(), child.pid])); "
                    f"ready.rename({str(marker)!r}); signal.pause()",
                ],
            )
        finally:
            cancelled.set()
            interrupter.join(TEST_WAIT_SECONDS)
            assert not interrupter.is_alive()

    from metrics_book_runner.warehouses import diagnostics

    clock = SimpleNamespace(monotonic=lambda: 100.0)
    monkeypatch.setattr(bench, "time", clock)
    monkeypatch.setattr(diagnostics, "time", clock)
    monkeypatch.setattr(signal, "setitimer", arm)
    monkeypatch.setattr(bench, "load_sample", slow)
    monkeypatch.setattr(bench, "WALL_CAP_SECONDS", 10)
    outcome = cli.execute(
        job_project, "bench", trigger="manual", arguments={"scale": 0.05}
    )
    assert outcome.status == "failed"
    assert signalled.is_set()
    assert marker.exists()
    pid, grandchild = json.loads(marker.read_text())
    try:
        with pytest.raises(ProcessLookupError):
            os.kill(grandchild, 0)
    finally:
        with suppress(ProcessLookupError):
            os.kill(grandchild, signal.SIGKILL)
    with pytest.raises(ProcessLookupError):
        os.kill(pid, 0)
    with pytest.raises(ChildProcessError):
        os.waitpid(pid, os.WNOHANG)
    assert not list(benchmark_cleanup.glob("benchmark-*"))
    with psycopg.connect(database.url("jobs_rw")) as connection:
        assert connection.execute(
            "select status, detail->>'error' from run_step where run_id = %s "
            "and name = 'slow'",
            (outcome.run_id,),
        ).fetchone() == ("failed", "step_timeout")
    with psycopg.connect(
        warehouse_url(database, "benchmark_owner"), dbname="warehouse_benchmark"
    ) as connection:
        assert connection.execute(
            "select to_regclass('benchmark_control.run')"
        ).fetchone() == (None,)


def test_sample_children_receive_no_source_or_embedding_credentials(
    job_project: Project,
    database: Database,
    benchmark_cleanup: Path,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    from metrics_book_runner.warehouses import load_warehouse

    names = (
        "DATABASE_URL",
        "WAREHOUSE_DATABASE_URL",
        "OPENAI_API_KEY",
        "GEMINI_API_KEY",
        "SOURCES__SAMPLE_ECOMMERCE__TOKEN",
        "SOURCES__OTHER__TOKEN",
    )
    # Every step goes through run_watched_step, run_step included, so the probe
    # sees the dbt build whichever of the two a job calls.
    original = JobContext.run_watched_step
    observed = []

    def probe(
        scratch: JobContext,
        name: str,
        kind: str,
        argv: Sequence[str],
        env: Mapping[str, str] | None = None,
        **options: Any,
    ) -> StepResult:
        assert scratch.benchmark_environment is not None
        assert not set(names) & scratch.benchmark_environment.keys()
        # Exercise the consumer independently of the producer's allowlist.
        producer = scratch.benchmark_environment
        scratch.benchmark_environment = {
            **producer,
            **dict.fromkeys(names, "synthetic-test-value"),
        }
        forbidden = (
            names
            if kind == "dlt_pipeline"
            else (*names, "BENCHMARK_WAREHOUSE_DATABASE_URL")
        )
        path = tmp_path / f"{kind}.json"
        script = (
            "import os,json,sys; from pathlib import Path; "
            f"Path({str(path)!r}).write_text("
            f"json.dumps([n for n in {forbidden!r} if n in os.environ])); "
            "os.execv(sys.argv[1], sys.argv[1:])"
        )
        try:
            result = original(
                scratch,
                name,
                kind,
                [sys.executable, "-c", script, *argv],
                env,
                **options,
            )
        finally:
            scratch.benchmark_environment = producer
        assert json.loads(path.read_text()) == []
        observed.append((name, kind))
        return result

    capacity_stages = []
    check_capacity = bench.check_capacity

    def observed_capacity(scratch: JobContext) -> None:
        row = scratch.connection.execute(
            "select name from run_step where run_id = %s "
            "and kind in ('dlt_pipeline', 'dbt_build', 'publish', 'lineage') "
            "order by id desc limit 1",
            (scratch.run_id,),
        ).fetchone()
        assert row is not None
        capacity_stages.append(row[0])
        check_capacity(scratch)

    monkeypatch.setattr(bench, "check_capacity", observed_capacity)
    monkeypatch.setattr(JobContext, "run_watched_step", probe)
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
        assert take_build_lock(connection, TEST_WAIT_SECONDS)
        context = JobContext(
            connection=connection,
            run_id=records.start_run(
                connection,
                job="bench",
                trigger="bench",
                git_sha=GIT_SHA,
                scale=Decimal("0.05"),
            ),
            project=job_project,
            warehouse=load_warehouse(job_project.stack.warehouse),
            git_sha=GIT_SHA,
            args={"scale": 0.05},
            secret_values=("synthetic-test-value",),
        )
        for name in names:
            monkeypatch.setenv(name, "synthetic-test-value")
        bench.run(context)
    # A duckdb build restores its lake before dbt and compacts it after, each its
    # own build-kind step. The probe holds them to the credential check the dbt
    # build passes: none of the names, and no warehouse login, reaches them.
    lake_steps = type(context.warehouse).__name__ == "DuckdbWarehouse"
    assert observed == [
        ("sample_ecommerce", "dlt_pipeline"),
        *([("lake_prepare", "dbt_build")] if lake_steps else []),
        ("dbt build", "dbt_build"),
        *([("lake_maintain", "dbt_build")] if lake_steps else []),
        ("dbt docs generate", "lineage"),
    ]
    # The capacity check after the build reads the latest build-kind step, which
    # on a lake is its compaction.
    assert capacity_stages == [
        "sample_ecommerce",
        "lake_maintain" if lake_steps else "dbt build",
        "publish",
        "catalog",
    ]


def test_result_writer_confirms_locks_and_redacts_strings(context: JobContext) -> None:
    item = {
        "kind": "benchmark",
        "name": SECRET_VALUE,
        "values": {"message": SECRET_VALUE, "unknown": None},
    }
    record_result(context, [item])
    row = context.connection.execute(
        "select detail, log_tail, wall_ms from run_step where run_id = %s",
        (context.run_id,),
    ).fetchone()
    assert row is not None and row[1] is None and row[2] >= 0
    assert SECRET_VALUE not in json.dumps(row[0])
    assert row[0]["result"]["items"][0]["values"]["unknown"] is None
    context.connection.execute("select pg_advisory_unlock(hashtext(%s))", (BUILD_LOCK,))
    with pytest.raises(LockLost):
        record_result(context, [item])
    assert context.connection.execute(
        "select count(*) from run_step where run_id = %s",
        (context.run_id,),
    ).fetchone() == (1,)


def test_step_timeout_without_the_benchmark_guard(
    context: JobContext,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    deadline_give_up: None,
) -> None:
    from metrics_book_runner import context as steps

    marker = tmp_path / "step.pid"
    monkeypatch.setattr(
        steps,
        "time",
        SimpleNamespace(
            monotonic=lambda: 0.05 if marker.exists() else 0.0, sleep=time.sleep
        ),
    )
    with pytest.raises(TimeoutError, match="step_timeout"):
        context.run_step(
            "slow",
            "dlt_pipeline",
            [
                sys.executable,
                "-c",
                "import os,time; from pathlib import Path; "
                "os.close(1); os.close(2); "
                f"ready = Path({str(marker.with_suffix('.ready'))!r}); "
                "ready.write_text(str(os.getpid())); "
                f"ready.rename({str(marker)!r}); time.sleep(3600)",
            ],
            timeout_seconds=0.05,
        )
    pid = int(marker.read_text())
    with pytest.raises(ProcessLookupError):
        os.kill(pid, 0)
    with pytest.raises(ChildProcessError):
        os.waitpid(pid, os.WNOHANG)


def test_non_sample_sources_are_refused_before_load(
    context: JobContext,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("MARTS_URI", (tmp_path / "marts").as_uri())
    models = context.project.root / "transform/models"
    models.mkdir(parents=True)
    (models / "live.yml").write_text("sources:\n  - name: live\n    schema: raw_live\n")
    context._warehouse = None
    context.args = {"scale": 0.05}
    with pytest.raises(ValueError, match="only sample"):
        bench.run(context)
    assert context.connection.execute(
        "select count(*) from run_step where run_id = %s",
        (context.run_id,),
    ).fetchone() == (0,)


def test_sample_load_refuses_nonlocal_marts_uri_before_starting_child(
    context: JobContext, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book_runner.warehouses import WarehouseError

    monkeypatch.setenv("MARTS_URI", "s3://bucket/marts")
    with pytest.raises(WarehouseError) as error:
        bench.load_sample(context)
    refusal = json.loads(str(error.value))
    assert refusal["code"] == "local_uri_invalid"
    assert refusal["field"] == "MARTS_URI"
    assert context.connection.execute(
        "select count(*) from run_step where run_id = %s",
        (context.run_id,),
    ).fetchone() == (0,)


def test_absolute_deadline_interrupts_in_memory_work(
    context: JobContext,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    deadline_give_up: None,
) -> None:
    monkeypatch.setenv("MARTS_URI", (tmp_path / "marts").as_uri())
    entered = threading.Event()
    alarms: list[float] = []

    def arm(which: int, delay: float, interval: float = 0) -> tuple[float, float]:
        assert which == signal.ITIMER_REAL
        assert interval == 0
        alarms.append(delay)
        return (0.0, 0.0)

    def blocked(scratch: JobContext) -> None:
        assert alarms == [10, 5]
        blocked_wait = threading.Event()
        cancelled = threading.Event()
        main_thread = threading.get_ident()

        def interrupt_wait() -> None:
            while not cancelled.wait(0.01):
                frame: FrameType | None = sys._current_frames()[main_thread]
                # Observe the real blocking call, not a flag set before it.
                if (
                    frame is None
                    or frame.f_code is not threading.Condition.wait.__code__
                ):
                    continue
                while frame is not None:
                    if (
                        frame.f_code is threading.Event.wait.__code__
                        and frame.f_locals.get("self") is blocked_wait
                    ):
                        entered.set()
                        os.kill(os.getpid(), signal.SIGALRM)
                        return
                    frame = frame.f_back

        interrupter = threading.Thread(target=interrupt_wait)
        interrupter.start()
        try:
            # The event stays unset until the injected alarm interrupts the wait.
            blocked_wait.wait()
            pytest.fail("benchmark deadline did not interrupt the blocking wait")
        finally:
            cancelled.set()
            interrupter.join(TEST_WAIT_SECONDS)
            assert not interrupter.is_alive()

    from metrics_book_runner.warehouses import diagnostics

    clock = SimpleNamespace(monotonic=lambda: 100.0)
    monkeypatch.setattr(bench, "time", clock)
    monkeypatch.setattr(diagnostics, "time", clock)
    monkeypatch.setattr(signal, "setitimer", arm)
    monkeypatch.setattr(bench, "WALL_CAP_SECONDS", 10)
    monkeypatch.setattr(bench, "load_sample", blocked)
    context._warehouse = None
    jobs_support.declare_sample_source(context.project.root)
    with pytest.raises(TimeoutError, match="step_timeout"):
        bench.run(context)
    assert entered.is_set()


def test_removed_sample_is_refused_before_load(
    context: JobContext, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "removed_sample"
    commands = (
        ["init", str(root), "--name", "removed_sample"],
        ["templates", "install", "ecommerce", "--project", str(root)],
        [
            "templates",
            "remove",
            "ecommerce",
            "--project",
            str(root),
            "--sample-only",
            "--keep-data",
        ],
    )
    for command in commands:
        result = CliRunner().invoke(app, command)
        assert result.exit_code == 0, result.output
    monkeypatch.setenv("MARTS_URI", (tmp_path / "marts").as_uri())
    context.project = metrics_book.project.load_project(root)
    context._warehouse = None
    context.args = {"scale": 0.05}
    with pytest.raises(
        ValueError, match=r"^benchmark requires only sample model sources$"
    ):
        bench.run(context)
    assert context.connection.execute(
        "select count(*) from run_step where run_id = %s", (context.run_id,)
    ).fetchone() == (0,)


def test_benchmark_accepts_an_initialized_project_with_package_sources(
    database: Database, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:

    from typer.testing import CliRunner

    from metrics_book.cli import app
    from metrics_book.project import load_project

    root = tmp_path / "sample_project"
    runner = CliRunner()
    made = runner.invoke(app, ["init", str(root)])
    assert made.exit_code == 0, made.output
    installed = runner.invoke(
        app, ["templates", "install", "ecommerce", "--project", str(root)]
    )
    assert installed.exit_code == 0, installed.output
    run_dbt("deps", cwd=root / "transform")
    sources = root / "transform/dbt_packages/dbt_project_evaluator/integration_tests"
    sources.mkdir(exist_ok=True)
    (sources / "bench.yml").write_text("sources:\n  - name: package_source\n")
    monkeypatch.setenv("MARTS_URI", (tmp_path / "marts").as_uri())
    monkeypatch.setenv("GIT_SHA", GIT_SHA)
    # The proof is the real source scan over a fresh project with package sources
    # and the template's published records, and the real load of those record
    # types typed and empty. The other stages are stubbed:
    # test_benchmark_preserves_live_numbers_catalog_and_artifacts runs a real
    # bench on both warehouses.
    stages: list[str] = []
    budget: list[tuple[str, object]] = []

    def build(scratch: JobContext) -> None:
        stages.append("dbt build")
        assert isinstance(scratch.warehouse, DuckdbWarehouse)
        path = scratch.warehouse.build_path
        with duckdb.connect(str(path), read_only=True) as connection:
            budget.extend(
                connection.execute(
                    "select column_name, (select count(*) from raw_records.budget) "
                    "from information_schema.columns where table_schema='raw_records' "
                    "and table_name='budget' and column_name='value'"
                ).fetchall()
            )

    monkeypatch.setattr(bench, "load_sample", lambda _: stages.append("load"))
    monkeypatch.setattr(bench, "check_capacity", lambda _: None)
    monkeypatch.setattr(transform, "run", build)
    monkeypatch.setattr(bench, "measured", lambda _, name, *rest: stages.append(name))
    outcome = cli.execute(
        load_project(root), "bench", trigger="manual", arguments={"scale": 0.05}
    )
    assert outcome.status == "passed", outcome.error
    assert stages == ["load", "dbt build", "publish", "catalog"]
    assert budget == [("value", 0)]
