"""A large run gets its tables after it is served, from its chain or the worker."""

import subprocess
import sys
import time

import psycopg
import pytest
from jobs_support import Runs, served_run, steps
from runner_support import GIT_SHA, wait_until
from test_publish import build_and_publish
from testkit.postgres import Database
from warehouses.warehouses_support import served_path, tables_path, views_path

from metrics_book_runner import records
from metrics_book_runner.cli import take_and_run
from metrics_book_runner.jobs import serving_tables
from metrics_book_runner.warehouses import Warehouse, serve_tables
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse

pytestmark = pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)

# The worker, but the lane check passes: on Linux the tests often run as the build
# lane's own uid, and the worker would wait for them for ever. conftest.py does the
# same for a job in this process (build_lane_quiet_on_a_test_host). Entering the lane
# would start another process, without this.
WORKER = """
from metrics_book_runner import cli
from metrics_book_runner.lane_environment import CONSOLE_ENTRY
cli.build_lane_quiet = lambda *, wait=0: True
CONSOLE_ENTRY.set(False)
cli.app()
"""


@pytest.fixture
def served(
    runs: Runs, warehouse: Warehouse, monkeypatch: pytest.MonkeyPatch
) -> tuple[DuckdbWarehouse, str]:
    """A run too large for publish to write its tables."""
    assert isinstance(warehouse, DuckdbWarehouse)
    monkeypatch.setattr(serve_tables, "LATER_FROM_BYTES", 1)
    monkeypatch.setattr(serving_tables, "WATCH_SECONDS", 0)
    run = build_and_publish(runs)
    # Their session lives on here, so an idle worker would wait for them.
    runs.connection.execute("update run set status='passed' where status='running'")
    assert served_path(warehouse) == views_path(warehouse, run)
    return warehouse, run


def requests(connection: records.Connection) -> list[tuple[str, str]]:
    return connection.execute(
        "select r.id::text, r.status from job_request q join run r on r.id=q.run_id"
        " where q.job=%s order by q.requested_at",
        (serving_tables.JOB,),
    ).fetchall()


def test_an_idle_worker_gives_the_served_run_its_tables(
    runs: Runs, served: tuple[DuckdbWarehouse, str]
) -> None:
    warehouse, run = served
    assert serving_tables.request_due(runs.connection, warehouse)
    # A worker whose lane is paused asks again and again, and one request waits.
    assert not serving_tables.request_due(runs.connection, warehouse)
    assert take_and_run(runs.connection, runs.project, GIT_SHA)
    ((job, status),) = requests(runs.connection)
    assert status == "passed"
    (step,) = steps(job)
    assert (step.status, step.detail) == (
        "passed",
        {"run_id": run, "outcome": "written"},
    )
    assert served_run(warehouse) == run
    assert served_path(warehouse) == tables_path(warehouse, run)
    # There is nothing left to ask for.
    assert not serving_tables.request_due(runs.connection, warehouse)
    assert not take_and_run(runs.connection, runs.project, GIT_SHA)


@pytest.mark.parametrize("waiting", ["request", "run"])
def test_it_gives_way_to_a_run_that_waits_and_is_asked_for_again(
    runs: Runs,
    served: tuple[DuckdbWarehouse, str],
    database: Database,
    monkeypatch: pytest.MonkeyPatch,
    waiting: str,
) -> None:
    warehouse, run = served
    assert serving_tables.request_due(runs.connection, warehouse)
    build = serve_tables.built
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as other:

        def asked_meanwhile(*args: object, **kwargs: object) -> object:
            records.request_job(other, "noop", {}, by="api", trigger="manual")
            return build(*args, **kwargs)  # type: ignore[arg-type]

        with monkeypatch.context() as patched:
            if waiting == "request":
                patched.setattr(serve_tables, "built", asked_meanwhile)
            else:
                # Started by hand, and already waiting for the lock.
                records.start_run(other, job="noop", trigger="manual", git_sha=GIT_SHA)
            assert take_and_run(runs.connection, runs.project, GIT_SHA)
        ((job, status),) = requests(runs.connection)
        assert status == "passed"
        (step,) = steps(job)
        assert (step.status, step.detail["outcome"]) == ("skipped", "gave_way")
        assert served_path(warehouse) == views_path(warehouse, run)
        if waiting == "request":
            assert take_and_run(runs.connection, runs.project, GIT_SHA)
        else:
            assert not serving_tables.request_due(runs.connection, warehouse)
    # The run started by hand is over, or died with its session, whose lock Postgres
    # drops a moment after the client is gone.
    wait_until(lambda: serving_tables.request_due(runs.connection, warehouse))
    assert take_and_run(runs.connection, runs.project, GIT_SHA)
    assert served_path(warehouse) == tables_path(warehouse, run)


def test_a_chain_writes_its_tables_whatever_the_idle_worker_asked_for(
    runs: Runs, served: tuple[DuckdbWarehouse, str]
) -> None:
    warehouse, run = served
    records.request_job(
        runs.connection, serving_tables.JOB, {"run_id": run}, by="api", trigger="manual"
    )
    chain = runs.start("chain")
    serving_tables.after_publish(chain)
    (step,) = steps(chain.run_id)
    assert (step.status, step.detail["outcome"]) == ("passed", "written")
    assert served_path(warehouse) == tables_path(warehouse, run)


def test_a_deploy_catalog_held_for_the_chain_stops_no_tables(
    runs: Runs, served: tuple[DuckdbWarehouse, str], database: Database
) -> None:
    warehouse, run = served
    records.request_job(
        runs.connection,
        "catalog",
        {"git_sha": GIT_SHA},
        by="worker",
        trigger="deploy",
    )
    # Past its grace period, so only the chain that asks still holds it.
    with psycopg.connect(database.url("migrator")) as owner:
        owner.execute("update job_request set requested_at=now()-interval '1 hour'")
    chain = runs.start("chain")
    serving_tables.after_publish(chain)
    (step,) = steps(chain.run_id)
    assert (step.status, step.detail["outcome"]) == ("passed", "written")
    assert served_path(warehouse) == tables_path(warehouse, run)


def test_the_idle_worker_writes_tables_while_a_deploy_catalog_is_held(
    runs: Runs, served: tuple[DuckdbWarehouse, str]
) -> None:
    warehouse, run = served
    records.request_job(
        runs.connection,
        "catalog",
        {"git_sha": GIT_SHA},
        by="worker",
        trigger="deploy",
    )
    assert not take_and_run(runs.connection, runs.project, GIT_SHA)
    assert serving_tables.request_due(runs.connection, warehouse)
    assert take_and_run(runs.connection, runs.project, GIT_SHA)
    assert served_path(warehouse) == tables_path(warehouse, run)


def test_nobody_asks_while_a_chain_works(
    runs: Runs, served: tuple[DuckdbWarehouse, str], database: Database
) -> None:
    warehouse, _ = served
    chain = runs.start("chain")
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as worker:
        assert not serving_tables.request_due(worker, warehouse)
        runs.connection.execute(
            "update run set status='passed' where id=%s", (chain.run_id,)
        )
        assert serving_tables.request_due(worker, warehouse)


def test_a_chain_goes_on_and_says_why_its_tables_failed(
    runs: Runs,
    served: tuple[DuckdbWarehouse, str],
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    warehouse, run = served

    def full(*args: object) -> None:
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(serve_tables, "refuse_without_room", full)
    chain = runs.start("chain")
    serving_tables.after_publish(chain)
    (step,) = steps(chain.run_id)
    assert (step.status, step.detail) == (
        "failed",
        {
            "run_id": run,
            "outcome": "failed",
            "error": "[Errno 28] No space left on device",
        },
    )
    assert "No space left on device" in capsys.readouterr().err
    assert served_path(warehouse) == views_path(warehouse, run)


def test_the_idle_worker_asks_by_itself(
    runs: Runs, served: tuple[DuckdbWarehouse, str]
) -> None:
    warehouse, run = served
    # The build lock and the run locks of the run that published.
    runs.connection.execute("select pg_advisory_unlock_all()")
    worker = subprocess.Popen(
        [sys.executable, "-c", WORKER, "worker"],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    tables = tables_path(warehouse, run)
    # It ends as soon as the tables are served. A worker that stops, or waits and does
    # nothing, fails below with what it printed, which wait_until would not show.
    deadline = time.monotonic() + 120
    try:
        while worker.poll() is None and time.monotonic() < deadline:
            if served_path(warehouse) == tables:
                break
            time.sleep(0.2)
    finally:
        worker.terminate()
        output, _ = worker.communicate(timeout=20)
    assert served_path(warehouse) == tables, output
    assert "Traceback" not in output


def test_a_run_whose_tables_keep_failing_stays_on_its_views(
    runs: Runs, served: tuple[DuckdbWarehouse, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    warehouse, run = served

    def broken(*args: object) -> None:
        raise serve_tables.refused("crashed", "The table writer answers.")

    monkeypatch.setattr(serve_tables, "refuse_other_contents", broken)
    assert serving_tables.request_due(runs.connection, warehouse)
    assert take_and_run(runs.connection, runs.project, GIT_SHA)
    # Not again at once: what failed may pass in a while.
    assert not serving_tables.request_due(runs.connection, warehouse)
    monkeypatch.setattr(serving_tables, "RETRY_SECONDS", 0)
    for _ in range(serving_tables.ATTEMPTS + 2):
        serving_tables.request_due(runs.connection, warehouse)
        take_and_run(runs.connection, runs.project, GIT_SHA)
    assert [status for _, status in requests(runs.connection)] == [
        "failed"
    ] * serving_tables.ATTEMPTS
    assert served_run(warehouse) == run
    assert served_path(warehouse) == views_path(warehouse, run)
