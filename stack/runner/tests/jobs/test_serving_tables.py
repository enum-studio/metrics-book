"""A large run gets its tables after it is served, from its chain or the worker."""

import psycopg
import pytest
from jobs_support import Runs, served_run, steps
from runner_support import GIT_SHA
from test_publish import build_and_publish
from testkit.postgres import Database
from warehouses.warehouses_support import served_path, tables_path, views_path

from metrics_book_runner import records
from metrics_book_runner.cli import take_and_run
from metrics_book_runner.jobs import serving_tables
from metrics_book_runner.warehouses import Warehouse, serve_tables
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse

pytestmark = pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)


@pytest.fixture
def served(
    runs: Runs, warehouse: Warehouse, monkeypatch: pytest.MonkeyPatch
) -> tuple[DuckdbWarehouse, str]:
    """A run too large for publish to write its tables."""
    assert isinstance(warehouse, DuckdbWarehouse)
    monkeypatch.setattr(serve_tables, "LATER_FROM_BYTES", 1)
    monkeypatch.setattr(serving_tables, "WATCH_SECONDS", 0)
    run = build_and_publish(runs)
    runs.connection.execute("update run set status='passed' where id=%s", (run,))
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
    serving_tables.request_due(runs.connection, warehouse)
    build = serve_tables.built
    asked: list[str] = []

    def asked_meanwhile(*args: object, **kwargs: object) -> object:
        with psycopg.connect(database.url("jobs_rw"), autocommit=True) as other:
            if waiting == "request":
                asked.append(
                    records.request_job(other, "noop", {}, by="api", trigger="manual")
                )
            else:
                records.start_run(other, job="noop", trigger="manual", git_sha=GIT_SHA)
        return build(*args, **kwargs)  # type: ignore[arg-type]

    with monkeypatch.context() as patched:
        patched.setattr(serve_tables, "built", asked_meanwhile)
        assert take_and_run(runs.connection, runs.project, GIT_SHA)
    ((job, status),) = requests(runs.connection)
    assert status == "passed"
    (step,) = steps(job)
    assert (step.status, step.detail["outcome"]) == ("skipped", "gave_way")
    assert served_path(warehouse) == views_path(warehouse, run)
    if asked:
        assert take_and_run(runs.connection, runs.project, GIT_SHA)
    serving_tables.request_due(runs.connection, warehouse)
    assert take_and_run(runs.connection, runs.project, GIT_SHA)
    assert served_path(warehouse) == tables_path(warehouse, run)


def test_a_run_whose_tables_keep_failing_stays_on_its_views(
    runs: Runs, served: tuple[DuckdbWarehouse, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    warehouse, run = served

    def broken(*args: object) -> None:
        raise serve_tables.refused("crashed", "The table writer answers.")

    monkeypatch.setattr(serve_tables, "refuse_other_contents", broken)
    for _ in range(serving_tables.ATTEMPTS + 2):
        serving_tables.request_due(runs.connection, warehouse)
        take_and_run(runs.connection, runs.project, GIT_SHA)
    assert [status for _, status in requests(runs.connection)] == [
        "failed"
    ] * serving_tables.ATTEMPTS
    assert served_run(warehouse) == run
    assert served_path(warehouse) == views_path(warehouse, run)
