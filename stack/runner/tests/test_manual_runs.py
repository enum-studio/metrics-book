from dataclasses import replace

import psycopg
from runner_support import GIT_SHA, REPOSITORY, wait_until
from testkit.postgres import Database

from metrics_book.project import WarehouseConfig, parse_stack
from metrics_book_runner import records
from metrics_book_runner.manual_runs import due_upkeep

STACK = parse_stack((REPOSITORY / "examples/ecommerce/stack.yml").read_text())


def connect(database: Database) -> records.Connection:
    return psycopg.connect(database.url("jobs_rw"), autocommit=True)


def test_an_idle_worker_closes_a_dead_chain_and_leaves_a_live_one(
    database: Database,
) -> None:
    now = 0.0
    with connect(database) as worker:
        upkeep = due_upkeep(STACK, lambda: now)
        upkeep(worker)
        with connect(database) as died:
            records.request_job(died, "chain", {}, by="test", trigger="manual")
            request = records.take_request(died, GIT_SHA)
            session = died.info.backend_pid
        assert request is not None
        wait_until(
            lambda: (
                worker.execute(
                    "select not exists (select from pg_locks where pid = %s)",
                    (session,),
                ).fetchone()
                == (True,)
            )
        )
        with connect(database) as alive:
            live = records.start_run(
                alive, job="catalog", trigger="deploy", git_sha=GIT_SHA
            )

            def states() -> dict[str, str]:
                rows = worker.execute(
                    "select id::text, status from run where id = any(%s::uuid[])",
                    ([request.run_id, live],),
                ).fetchall()
                return {str(run): str(status) for run, status in rows}

            now = 59.0
            upkeep(worker)
            assert states() == {request.run_id: "running", live: "running"}
            now = 60.0
            upkeep(worker)
            assert states() == {request.run_id: "failed", live: "running"}
        # The request closed with its run, so a new chain is no longer refused.
        assert records.request_job(worker, "chain", {}, by="test", trigger="manual")


def test_a_worker_that_starts_before_the_migration_writes_the_limit_after_it(
    database: Database,
) -> None:
    now = 0.0
    with (
        connect(database) as worker,
        psycopg.connect(database.url("migrator"), autocommit=True) as migrator,
    ):
        upkeep = due_upkeep(STACK, lambda: now)
        migrator.execute("alter table chain_limit rename to chain_limit_later")
        upkeep(worker)
        migrator.execute("alter table chain_limit_later rename to chain_limit")
        now = 60.0
        upkeep(worker)
        assert worker.execute("select manual_runs from chain_limit").fetchall() == [
            (10,)
        ]


def test_a_starting_worker_replaces_the_limit_row(database: Database) -> None:
    # The example runs a chain every hour, so a limit of 24 leaves nothing free.
    metered = replace(
        STACK, warehouse=WarehouseConfig("bigquery", {"max_chain_runs_per_day": 24})
    )
    with connect(database) as connection:
        for stack, expected in (
            (STACK, (10, "manual_runs_per_day")),
            (metered, (0, "max_chain_runs_per_day")),
        ):
            due_upkeep(stack)(connection)
            assert connection.execute(
                "select manual_runs, setting from chain_limit"
            ).fetchall() == [expected]
