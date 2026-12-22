"""A saved record of a published type asks for one records_refresh run of that
type, once its writer commits and has been quiet, and never one per record."""

from datetime import UTC, datetime
from typing import Any
from uuid import uuid4

import psycopg
import pytest
from psycopg.types.json import Jsonb
from runner_support import GIT_SHA
from testkit.postgres import Database

from metrics_book_runner import records
from metrics_book_runner.jobs import load, records_refresh

Connection = psycopg.Connection[tuple[Any, ...]]


def add_type(connection: Connection, name: str, *, published: bool) -> None:
    connection.execute(
        "insert into record_type(name,entity,key,fields,edit,publish,deployed_at) "
        "values(%s,'customers','customer_id',%s,'own',%s,now())",
        (name, Jsonb([{"name": "text", "type": "text", "max": 280}]), published),
    )


def save(connection: Connection, name: str, count: int) -> None:
    """count new records of the type in the caller's transaction, written as
    record_apply writes them: as the owner of the tables."""
    for _ in range(count):
        record_id = uuid4()
        connection.execute(
            "insert into record(id,type,entity_key,created_by,created_by_kind) "
            "values(%s,%s,'C-1','author','person')",
            (record_id, name),
        )
        connection.execute(
            "insert into record_version(record_id,version,fields,author) "
            "values(%s,1,%s,'author')",
            (record_id, Jsonb({"text": "a target"})),
        )


def serve(connection: Connection) -> None:
    """A chain that published, as a stack has after its first run."""
    run = records.start_run(connection, job="chain", trigger="manual", git_sha=GIT_SHA)
    records.insert_step(
        connection,
        run_id=run,
        name="publish",
        kind="publish",
        started_at=datetime.now(UTC),
        wall_ms=0,
        status="passed",
    )
    records.finish_run(connection, run, "passed", None)


def fresh(connection: Connection) -> None:
    """Nothing waits and nothing is served, so this test's requests are the only
    ones the worker sees."""
    connection.execute("set local role migrator")
    connection.execute("delete from job_request where completed_at is null")
    connection.execute("delete from record_publish_change")
    connection.execute("delete from run_step where kind = 'publish'")


def asked(connection: Connection) -> list[tuple[object, str, str]]:
    return connection.execute(
        "select args, trigger, requested_by from job_request where job=%s "
        "order by requested_at, id",
        (records_refresh.JOB,),
    ).fetchall()


def test_a_batch_asks_for_one_run_of_its_type_and_one_more_after_it(
    testkit_postgres: Database, monkeypatch: pytest.MonkeyPatch
) -> None:
    budget, note = "budget_" + uuid4().hex[:8], "note_" + uuid4().hex[:8]
    with (
        psycopg.connect(testkit_postgres.url("postgres")) as connection,
        connection.transaction(force_rollback=True),
    ):
        fresh(connection)
        add_type(connection, budget, published=True)
        add_type(connection, note, published=False)
        # One batch of 400 targets, beside a type that publishes nothing.
        save(connection, budget, 400)
        save(connection, note, 3)
        assert connection.execute(
            "select type, version, requested_version from record_publish_change"
        ).fetchall() == [(budget, 400, 0)]
        connection.execute("set local role jobs_rw")
        # Still being written: the worker waits for the type to go quiet.
        assert not records_refresh.request_due(connection)
        monkeypatch.setattr(records_refresh, "QUIET_SECONDS", 0)
        # Nothing is served yet, so there is nothing to refresh.
        assert not records_refresh.request_due(connection)
        serve(connection)
        assert records_refresh.request_due(connection)
        assert asked(connection) == [({"type": budget}, "schedule", "records_refresh")]
        # The request waits: an idle worker asks for nothing more.
        assert not records_refresh.request_due(connection)
        # The worker takes it, and more targets are saved while it runs.
        request = records.take_request(connection, GIT_SHA)
        assert request is not None and request.args == {"type": budget}
        connection.execute("set local role migrator")
        save(connection, budget, 2)
        connection.execute("set local role jobs_rw")
        assert not records_refresh.request_due(connection)
        records.finish_run(connection, request.run_id, "passed", None)
        # Those two get one run after it, and nothing after that.
        assert records_refresh.request_due(connection)
        assert not records_refresh.request_due(connection)
        assert [arguments for arguments, *_ in asked(connection)] == [
            {"type": budget},
            {"type": budget},
        ]


def test_a_chain_serves_what_it_loaded_and_asks_for_what_came_after(
    testkit_postgres: Database, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(records_refresh, "QUIET_SECONDS", 0)
    budget = "budget_" + uuid4().hex[:8]
    with (
        psycopg.connect(testkit_postgres.url("postgres")) as connection,
        connection.transaction(force_rollback=True),
    ):
        fresh(connection)
        add_type(connection, budget, published=True)
        save(connection, budget, 3)
        connection.execute("set local role jobs_rw")
        serve(connection)
        # A chain waits: it loads every published type, so nothing is asked.
        chain = records.request_job(connection, "chain", {}, by="e2e", trigger="manual")
        assert not records_refresh.request_due(connection)
        request = records.take_request(connection, GIT_SHA)
        assert request is not None and request.id == chain
        # Its load reads the versions, then the rows; one more save comes after.
        versions = load.read_record_versions(connection, [budget])
        connection.execute("set local role migrator")
        save(connection, budget, 1)
        connection.execute("set local role jobs_rw")
        load.mark_records_loaded(connection, versions)
        assert not records_refresh.request_due(connection)
        records.finish_run(connection, request.run_id, "passed", None)
        # The save the chain did not read asks for one run.
        assert records_refresh.request_due(connection)
        assert [arguments for arguments, *_ in asked(connection)] == [{"type": budget}]
        connection.execute(
            "update job_request set completed_at = now() where job = %s",
            (records_refresh.JOB,),
        )
        # Had the chain read every save, it would ask for none.
        load.mark_records_loaded(
            connection, load.read_record_versions(connection, [budget])
        )
        assert not records_refresh.request_due(connection)


def test_only_a_record_write_raises_a_version(testkit_postgres: Database) -> None:
    with (
        psycopg.connect(testkit_postgres.url("postgres")) as connection,
        connection.transaction(force_rollback=True),
    ):
        for role, statement in (
            ("jobs_rw", "insert into record_publish_change values('x',1,now(),0)"),
            ("jobs_rw", "update record_publish_change set version=version+1"),
            ("api_rw", "select * from record_publish_change"),
            ("api_rw", "update record_publish_change set requested_version=0"),
        ):
            connection.execute(f"set local role {role}".encode())
            with (
                pytest.raises(psycopg.errors.InsufficientPrivilege),
                connection.transaction(),
            ):
                connection.execute(statement.encode())
            connection.execute("reset role")
