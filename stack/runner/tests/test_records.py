import threading
from decimal import Decimal

import psycopg
import pytest
from runner_support import GIT_SHA, wait_until
from testkit.postgres import Database

from metrics_book_runner import records

REQUESTS = 200


def test_pending_chain_raises_a_runner_error_without_cli_text(
    database: Database,
) -> None:
    with connect(database) as connection:
        records.request_job(connection, "chain", {}, by="test", trigger="manual")
        with pytest.raises(records.ChainPendingError) as caught:
            records.request_job(connection, "chain", {}, by="test", trigger="manual")
        assert str(caught.value) == ""


def test_pending_chain_refuses_until_its_run_finishes(database: Database) -> None:
    with connect(database) as connection, connect(database) as worker:
        records.request_job(connection, "chain", {}, by="test", trigger="manual")
        with (
            pytest.raises(records.ChainPendingError) as queued,
            connection.transaction(),
        ):
            records.request_job(connection, "chain", {}, by="test", trigger="manual")
        assert str(queued.value) == ""
        request = records.take_request(worker, GIT_SHA)
        assert request is not None
        with (
            pytest.raises(records.ChainPendingError) as taken,
            connection.transaction(),
        ):
            records.request_job(connection, "chain", {}, by="test", trigger="manual")
        assert str(taken.value) == ""
        records.finish_run(worker, request.run_id, "passed", None)
        assert records.request_job(connection, "chain", {}, by="test", trigger="manual")


def test_queued_bench_preserves_decimal_scale(database: Database) -> None:
    with connect(database) as connection:
        scale = Decimal("0.050000000000000000001")
        connection.execute(
            "insert into job_request(job,args,requested_by,trigger) "
            "values('bench',jsonb_build_object('scale',%s::numeric),'test','bench')",
            (scale,),
        )
        request = records.take_request(connection, GIT_SHA)
        assert request is not None
        assert connection.execute(
            "select trigger, scale, git_sha from run where id = %s",
            (request.run_id,),
        ).fetchone() == ("bench", scale, GIT_SHA)


def connect(database: Database) -> records.Connection:
    return psycopg.connect(database.url("jobs_rw"), autocommit=True)


def test_a_run_finished_while_another_begins_keeps_how_it_finished(
    database: Database,
) -> None:
    with connect(database) as finisher, connect(database) as beginner:
        finished = records.start_run(
            finisher, job="noop", trigger="schedule", git_sha=GIT_SHA
        )
        begun = records.start_run(
            beginner, job="noop", trigger="manual", git_sha=GIT_SHA
        )
        begin = threading.Thread(target=records.begin_run, args=(beginner, begun))
        # Held open, the finisher's transaction has let go of the run lock
        # and not yet committed the skip: begin_run sees the run running with
        # a free lock, and its update waits for the row.
        with finisher.transaction():
            records.finish_run(finisher, finished, "skipped", "the lock was held")
            begin.start()
            wait_until(
                lambda: (
                    finisher.info.backend_pid
                    in blocking_pids(database, beginner.info.backend_pid)
                )
            )
        begin.join()
        row = finisher.execute(
            "select status, error from run where id = %s", (finished,)
        ).fetchone()

    assert row == ("skipped", "the lock was held")


def blocking_pids(database: Database, pid: int) -> list[int]:
    with connect(database) as watcher:
        row = watcher.execute("select pg_blocking_pids(%s)", (pid,)).fetchone()
    assert row is not None
    blocking: list[int] = row[0]
    return blocking


def test_two_takers_never_take_the_same_request(database: Database) -> None:
    with connect(database) as connection:
        requested = {
            records.request_job(
                connection, "noop", {"index": index}, by="test", trigger="manual"
            )
            for index in range(REQUESTS)
        }
    start = threading.Barrier(2)
    taken: list[list[str]] = [[], []]

    def take_all(into: list[str]) -> None:
        with connect(database) as connection:
            start.wait()
            while (request := records.take_request(connection, GIT_SHA)) is not None:
                into.append(request.id)

    takers = [threading.Thread(target=take_all, args=(into,)) for into in taken]
    for taker in takers:
        taker.start()
    for taker in takers:
        taker.join()

    first, second = taken
    assert not set(first) & set(second)
    assert len(first) + len(second) == REQUESTS
    assert set(first) | set(second) == requested
    # Both took some, or the test proved nothing about two at once.
    assert first and second


def test_a_request_is_taken_oldest_first_together_with_its_run(
    database: Database,
) -> None:
    with connect(database) as connection:
        older = records.request_job(
            connection, "load", {"scale": 2}, by="martin", trigger="deploy"
        )
        records.request_job(connection, "chain", {}, by="cron", trigger="schedule")

        request = records.take_request(connection, GIT_SHA)

        assert request is not None
        taken = (request.id, request.job, request.args, request.trigger)
        assert taken == (older, "load", {"scale": 2}, "deploy")
        row = connection.execute(
            "select job_request.taken_at, run.id::text, run.job, run.trigger, "
            "run.status from job_request join run on run.id = job_request.run_id "
            "where job_request.id = %s",
            (older,),
        ).fetchone()
        assert row is not None and row[0] is not None
        assert row[1:] == (request.run_id, "load", "deploy", "running")


def test_rollback_precedes_older_reads_and_reads_keep_fifo(database: Database) -> None:
    with connect(database) as connection:
        first = records.request_job(
            connection, "ops_disk", {}, by="test", trigger="manual"
        )
        second = records.request_job(
            connection, "ops_disk", {}, by="test", trigger="manual"
        )
        rollback = records.request_job(
            connection, "rollback", {}, by="test", trigger="manual"
        )
        taken = [records.take_request(connection, GIT_SHA) for _ in range(3)]
        assert [request.id for request in taken if request is not None] == [
            rollback,
            first,
            second,
        ]


def test_completed_legacy_request_without_taken_at_is_not_replayed(
    database: Database,
) -> None:
    with connect(database) as connection:
        finished = records.start_run(
            connection, job="rollback", trigger="manual", git_sha=GIT_SHA
        )
        records.finish_run(connection, finished, "skipped", None)
        connection.execute(
            "insert into job_request(job,requested_by,run_id) "
            "values('rollback','legacy',%s)",
            (finished,),
        )
        assert records.take_request(connection, GIT_SHA) is None
