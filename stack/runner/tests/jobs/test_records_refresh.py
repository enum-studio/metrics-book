"""A saved record of a published type asks for one records_refresh run of that
type, once its writer commits and has been quiet, and never one per record. A
save counts as answered once a publish served it, never before."""

import signal
from collections.abc import Callable, Mapping
from datetime import UTC, datetime
from decimal import Decimal
from typing import Any
from uuid import uuid4

import psycopg
import pytest
from psycopg.types.json import Jsonb
from runner_support import GIT_SHA
from testkit.postgres import Database

from metrics_book_runner import records
from metrics_book_runner.cli import Stopped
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
    record_apply writes them: as the owner of the tables. Leaves jobs_rw on."""
    connection.execute("set local role migrator")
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
    connection.execute("set local role jobs_rw")


def step(
    connection: Connection,
    run: str,
    name: str,
    kind: str,
    status: str = "passed",
    **detail: Any,
) -> None:
    records.insert_step(
        connection,
        run_id=run,
        name=name,
        kind=kind,
        started_at=datetime.now(UTC),
        wall_ms=0,
        status=status,
        detail=detail or None,
    )


def loaded(connection: Connection, run: str, versions: Mapping[str, int]) -> None:
    """The run's records load, which read these versions."""
    detail: dict[str, Any] = {load.VERSIONS_DETAIL: dict(versions)}
    step(connection, run, load.RECORDS_READ_STEP, "dlt_pipeline", **detail)


def published(connection: Connection, run: str) -> None:
    """The run's publish passed, and what it loaded is served."""
    step(connection, run, "publish", "publish")
    connection.execute(load.MARK_SERVED, (run,))


def serve(connection: Connection, *, git_sha: str = GIT_SHA) -> str:
    """A chain that published, as a stack has after its first run."""
    run = records.start_run(connection, job="chain", trigger="manual", git_sha=git_sha)
    published(connection, run)
    records.finish_run(connection, run, "passed", None)
    return run


def start(connection: Connection, job: str, trigger: records.Trigger = "manual") -> str:
    return records.start_run(
        connection,
        job=job,
        trigger=trigger,
        git_sha=GIT_SHA,
        scale=Decimal("0.05") if trigger == "bench" else None,
    )


def build(connection: Connection, run: str, status: str | None, **detail: Any) -> None:
    """The run's dbt build. status None: the worker died while dbt was writing."""
    step(connection, run, "dbt select", "dbt_build", building=[])
    if status is not None:
        step(
            connection,
            run,
            "dbt build",
            "dbt_build",
            status,
            project_digest="d",
            **detail,
        )


def fresh(connection: Connection) -> None:
    """Nothing waits and nothing is served, so this test's requests are the only
    ones the worker sees."""
    connection.execute("set local role migrator")
    connection.execute("delete from job_request where completed_at is null")
    connection.execute("delete from record_publish_change")
    connection.execute(
        "delete from run_step where kind in ('publish', 'rollback', 'dbt_build') "
        "or name in ('load_started', 'records_load_started')"
    )
    # A refresh another test just ran on this database is not within the gap.
    connection.execute(
        "update run set started_at = started_at - interval '1 hour' where job = %s",
        (records_refresh.JOB,),
    )


def asked(connection: Connection) -> list[tuple[object, str, str]]:
    return connection.execute(
        "select args, trigger, requested_by from job_request where job=%s "
        "order by requested_at, id",
        (records_refresh.JOB,),
    ).fetchall()


def due(connection: Connection) -> bool:
    """The idle worker's ask. Each request commits in its own transaction on a
    stack, so it is later than the ones before it; in this test's one
    transaction now() is the same for all, so the earlier ones move back."""
    connection.execute("set local role migrator")
    connection.execute(
        "update job_request set requested_at = requested_at - interval '1 second'"
    )
    connection.execute("set local role jobs_rw")
    return records_refresh.request_due(connection, GIT_SHA)


def take(connection: Connection) -> records.Request:
    request = records.take_request(connection, GIT_SHA)
    assert request is not None
    return request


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
            "select type, version, requested_version, served_version "
            "from record_publish_change"
        ).fetchall() == [(budget, 400, 0, 0)]
        # Still being written: the worker waits for the type to go quiet.
        monkeypatch.setattr(records_refresh, "QUIET_SECONDS", 60)
        assert not due(connection)
        monkeypatch.setattr(records_refresh, "QUIET_SECONDS", 0)
        # Nothing is served yet, so there is nothing to refresh.
        assert not due(connection)
        serve(connection)
        assert due(connection)
        assert asked(connection) == [({"type": budget}, "schedule", "records_refresh")]
        # The request waits: an idle worker asks for nothing more.
        assert not due(connection)
        # The worker takes it before older work, and its load reads version
        # 400. Two more targets are saved while it runs.
        connection.execute("set local role migrator")
        connection.execute(
            "update job_request set requested_at = requested_at + interval '1 hour' "
            "where job = %s",
            (records_refresh.JOB,),
        )
        connection.execute("set local role jobs_rw")
        records.request_job(connection, "transform", {}, by="t", trigger="manual")
        request = take(connection)
        assert request.args == {"type": budget}
        loaded(connection, request.run_id, {budget: 400})
        save(connection, budget, 2)
        assert not due(connection)
        published(connection, request.run_id)
        records.finish_run(connection, request.run_id, "passed", None)
        connection.execute("set local role migrator")
        connection.execute(
            "delete from job_request where job = 'transform' and completed_at is null"
        )
        connection.execute("set local role jobs_rw")
        # Those two get one run after it, once the gap since its start is over,
        # and nothing after that.
        assert not due(connection)
        monkeypatch.setattr(records_refresh, "GAP_SECONDS", 0)
        assert due(connection)
        assert not due(connection)
        assert [arguments for arguments, *_ in asked(connection)] == [
            {"type": budget},
            {"type": budget},
        ]


def test_a_save_is_answered_once_it_is_served(
    testkit_postgres: Database, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(records_refresh, "QUIET_SECONDS", 0)
    monkeypatch.setattr(records_refresh, "GAP_SECONDS", 0)
    budget = "budget_" + uuid4().hex[:8]
    with (
        psycopg.connect(testkit_postgres.url("postgres")) as connection,
        connection.transaction(force_rollback=True),
    ):
        fresh(connection)
        add_type(connection, budget, published=True)
        save(connection, budget, 3)
        serve(connection)

        # A chain waits: it loads every published type, so nothing is asked.
        chain = records.request_job(connection, "chain", {}, by="t", trigger="manual")
        assert not due(connection)
        request = take(connection)
        assert request.id == chain
        # It read version 3, then its build failed. The rows it left are the
        # ones its tests refused, so the save waits for a chain that passes. That
        # chain loaded no records, so the save is asked for after it.
        step(connection, request.run_id, load.LOAD_STARTED, "ops")
        loaded(connection, request.run_id, {budget: 3})
        build(connection, request.run_id, "failed")
        records.finish_run(connection, request.run_id, "failed", "dbt failed")
        assert not due(connection)
        good = start(connection, "chain")
        build(connection, good, "passed")
        published(connection, good)
        records.finish_run(connection, good, "passed", None)
        assert due(connection)

        # A refresh that was skipped is asked for again; one that failed is
        # not, until the next save.
        request = take(connection)
        records.finish_run(connection, request.run_id, "skipped", "lock held")
        assert due(connection)
        request = take(connection)
        loaded(connection, request.run_id, {budget: 3})
        records.finish_run(connection, request.run_id, "failed", "dbt failed")
        assert not due(connection)
        save(connection, budget, 1)
        assert due(connection)

        # A chain that read every save and published leaves nothing to ask.
        request = take(connection)
        records.finish_run(connection, request.run_id, "skipped", "lock held")
        run = records.start_run(
            connection, job="chain", trigger="manual", git_sha=GIT_SHA
        )
        loaded(connection, run, {budget: 4})
        published(connection, run)
        records.finish_run(connection, run, "passed", None)
        assert connection.execute(
            "select version, served_version from record_publish_change"
        ).fetchall() == [(4, 4)]
        assert not due(connection)


def test_a_save_is_asked_for_again_after_a_restart_stopped_its_run(
    testkit_postgres: Database, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(records_refresh, "QUIET_SECONDS", 0)
    monkeypatch.setattr(records_refresh, "GAP_SECONDS", 0)
    budget = "budget_" + uuid4().hex[:8]
    with (
        psycopg.connect(testkit_postgres.url("postgres")) as connection,
        connection.transaction(force_rollback=True),
    ):
        fresh(connection)
        add_type(connection, budget, published=True)
        serve(connection)
        save(connection, budget, 1)
        assert due(connection)
        # The worker was told to stop while the run built, as a restart does.
        request = take(connection)
        step(connection, request.run_id, load.RECORDS_LOAD_STARTED, "ops")
        loaded(connection, request.run_id, {budget: 1})
        step(connection, request.run_id, "records", "dlt_pipeline")
        build(connection, request.run_id, None)
        stopped = str(Stopped(signal.SIGTERM))
        records.finish_run(connection, request.run_id, "failed", stopped)
        assert due(connection)
        # Stopped in its load it is not: its rows may be half loaded.
        with connection.transaction(force_rollback=True):
            request = take(connection)
            step(connection, request.run_id, load.RECORDS_LOAD_STARTED, "ops")
            loaded(connection, request.run_id, {budget: 1})
            records.finish_run(connection, request.run_id, "failed", stopped)
            assert not due(connection)
        # One that was killed is not: its build may be what the container died
        # of, and would take the worker down each time it came back.
        request = take(connection)
        step(connection, request.run_id, load.RECORDS_LOAD_STARTED, "ops")
        loaded(connection, request.run_id, {budget: 1})
        step(connection, request.run_id, "records", "dlt_pipeline")
        build(connection, request.run_id, None)
        killed = records.STOPPED_MID_RUN
        records.finish_run(connection, request.run_id, "failed", killed)
        assert not due(connection)
        save(connection, budget, 1)
        assert due(connection)


def chain_failed_a_test(connection: Connection) -> None:
    run = start(connection, "chain", "schedule")
    step(connection, run, load.LOAD_STARTED, "ops")
    build(connection, run, "failed")
    records.finish_run(connection, run, "failed", "dbt failed")


def chain_died_in_its_build(connection: Connection) -> None:
    run = start(connection, "chain", "schedule")
    step(connection, run, load.LOAD_STARTED, "ops")
    build(connection, run, None)
    records.finish_run(connection, run, "failed", "runner stopped")


def chain_failed_in_its_load(connection: Connection) -> None:
    run = start(connection, "chain", "schedule")
    step(connection, run, load.LOAD_STARTED, "ops")
    records.finish_run(connection, run, "failed", "a source failed")


def load_passed_on_its_own(connection: Connection) -> None:
    """New rows of every source, which no build has tested or served."""
    run = start(connection, "load")
    step(connection, run, load.LOAD_STARTED, "ops")
    records.finish_run(connection, run, "passed", None)


def chain_failed_in_its_publish(connection: Connection) -> None:
    run = start(connection, "chain", "schedule")
    step(connection, run, load.LOAD_STARTED, "ops")
    build(connection, run, "passed")
    step(connection, run, "publish", "publish", "failed")
    records.finish_run(connection, run, "failed", "disk is full")


def chain_recorded_only_an_earlier_switch(connection: Connection) -> None:
    """It wrote down a switch that had landed unrecorded; its own was refused."""
    run = start(connection, "chain", "schedule")
    step(connection, run, load.LOAD_STARTED, "ops")
    build(connection, run, "passed")
    step(connection, run, "reconcile_publish", "publish")
    step(connection, run, "publish", "publish", "failed")
    records.finish_run(connection, run, "failed", "refused")


def transform_failed_a_test(connection: Connection) -> None:
    run = start(connection, "transform")
    build(connection, run, "failed")
    records.finish_run(connection, run, "failed", "dbt failed")


@pytest.mark.parametrize(
    "failed",
    [
        chain_failed_a_test,
        chain_died_in_its_build,
        chain_failed_in_its_load,
        chain_failed_in_its_publish,
        chain_recorded_only_an_earlier_switch,
        load_passed_on_its_own,
        transform_failed_a_test,
    ],
)
def test_a_save_waits_until_the_whole_project_built_and_was_served(
    testkit_postgres: Database,
    monkeypatch: pytest.MonkeyPatch,
    failed: Callable[[Connection], None],
) -> None:
    monkeypatch.setattr(records_refresh, "QUIET_SECONDS", 0)
    budget = "budget_" + uuid4().hex[:8]
    with (
        psycopg.connect(testkit_postgres.url("postgres")) as connection,
        connection.transaction(force_rollback=True),
    ):
        fresh(connection)
        add_type(connection, budget, published=True)
        serve(connection)
        save(connection, budget, 1)
        with connection.transaction(force_rollback=True):
            assert due(connection)
        failed(connection)
        assert not due(connection)
        # A run that built part of the project says nothing of the rest.
        part = start(connection, "chain")
        build(connection, part, "passed", selection={"select": "fct_orders"})
        published(connection, part)
        records.finish_run(connection, part, "passed", None)
        assert not due(connection)
        # Nor does a whole build nobody was served.
        built = start(connection, "transform")
        build(connection, built, "passed")
        records.finish_run(connection, built, "passed", None)
        assert not due(connection)
        # The save was kept all along: it is asked for after the good chain.
        good = start(connection, "chain")
        build(connection, good, "passed")
        published(connection, good)
        records.finish_run(connection, good, "passed", None)
        assert due(connection)


def chain_refused_before_it_built(connection: Connection) -> None:
    """Such as a selector with a typo: dbt wrote nothing."""
    run = start(connection, "chain")
    step(connection, run, "dbt select", "dbt_build")
    records.finish_run(connection, run, "failed", "no such model")


def bench_failed(connection: Connection) -> None:
    """A benchmark builds a schema of its own."""
    run = start(connection, "bench", "bench")
    build(connection, run, "failed")
    records.finish_run(connection, run, "failed", "dbt failed")


def chain_failed_once_served(connection: Connection) -> None:
    run = start(connection, "chain")
    step(connection, run, load.LOAD_STARTED, "ops")
    build(connection, run, "passed")
    published(connection, run)
    records.finish_run(connection, run, "failed", "catalog failed")


def part_was_served(connection: Connection) -> None:
    run = start(connection, "chain")
    step(connection, run, load.LOAD_STARTED, "ops")
    build(connection, run, "passed", selection={"select": "fct_orders"})
    published(connection, run)
    records.finish_run(connection, run, "passed", None)


@pytest.mark.parametrize(
    "ran",
    [
        chain_refused_before_it_built,
        bench_failed,
        chain_failed_once_served,
        part_was_served,
    ],
)
def test_a_save_does_not_wait_for_a_run_that_left_nothing_unserved(
    testkit_postgres: Database,
    monkeypatch: pytest.MonkeyPatch,
    ran: Callable[[Connection], None],
) -> None:
    monkeypatch.setattr(records_refresh, "QUIET_SECONDS", 0)
    budget = "budget_" + uuid4().hex[:8]
    with (
        psycopg.connect(testkit_postgres.url("postgres")) as connection,
        connection.transaction(force_rollback=True),
    ):
        fresh(connection)
        add_type(connection, budget, published=True)
        serve(connection)
        save(connection, budget, 1)
        ran(connection)
        assert due(connection)


def test_a_failed_refresh_holds_back_other_types_and_not_its_own(
    testkit_postgres: Database, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A refresh builds every model that reads its type, so the next one of that
    type replaces what a failed one left. One of another type may read it."""
    monkeypatch.setattr(records_refresh, "QUIET_SECONDS", 0)
    monkeypatch.setattr(records_refresh, "GAP_SECONDS", 0)
    budget, note = "budget_" + uuid4().hex[:8], "note_" + uuid4().hex[:8]
    with (
        psycopg.connect(testkit_postgres.url("postgres")) as connection,
        connection.transaction(force_rollback=True),
    ):
        fresh(connection)
        add_type(connection, budget, published=True)
        add_type(connection, note, published=True)
        serve(connection)
        save(connection, note, 1)
        assert due(connection)
        request = take(connection)
        step(connection, request.run_id, load.RECORDS_LOAD_STARTED, "ops")
        loaded(connection, request.run_id, {note: 1})
        with connection.transaction(force_rollback=True):
            # Killed while it loaded: its own next run would refuse those rows.
            records.finish_run(connection, request.run_id, "failed", "stopped")
            save(connection, note, 1)
            assert not due(connection)
        step(connection, request.run_id, "records", "dlt_pipeline")
        build(connection, request.run_id, "failed", selection={"select": "n+"})
        records.finish_run(connection, request.run_id, "failed", "dbt failed")
        save(connection, budget, 1)
        assert not due(connection)
        # The person corrects the record: its own type is asked for at once.
        save(connection, note, 1)
        assert due(connection)
        request = take(connection)
        assert request.args == {"type": note}
        step(connection, request.run_id, load.RECORDS_LOAD_STARTED, "ops")
        loaded(connection, request.run_id, {note: 2})
        step(connection, request.run_id, "records", "dlt_pipeline")
        build(connection, request.run_id, "passed", selection={"select": "n+"})
        published(connection, request.run_id)
        records.finish_run(connection, request.run_id, "passed", None)
        # Nothing refused is left, so the other type is no longer held back.
        assert due(connection)
        assert take(connection).args == {"type": budget}


def test_nothing_is_asked_over_a_rollback_or_other_code(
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
        # Served by code the worker does not run: a deploy waits for its chain.
        serve(connection, git_sha="0" * 40)
        save(connection, budget, 1)
        assert not due(connection)
        # Served by this code, it is asked for.
        serve(connection)
        with connection.transaction(force_rollback=True):
            assert due(connection)
        # A person rolled back to an older run: a save does not publish over it.
        rollback = records.start_run(
            connection, job="rollback", trigger="manual", git_sha=GIT_SHA
        )
        step(connection, rollback, "rollback", "rollback")
        records.finish_run(connection, rollback, "passed", None)
        assert not due(connection)


def test_nothing_is_asked_while_a_switch_waits_for_its_record(
    testkit_postgres: Database, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A rollback writes its intent, switches and records it. A worker that died
    before the record leaves the intent, and the publish as the last record."""
    monkeypatch.setattr(records_refresh, "QUIET_SECONDS", 0)
    budget = "budget_" + uuid4().hex[:8]
    with (
        psycopg.connect(testkit_postgres.url("postgres")) as connection,
        connection.transaction(force_rollback=True),
    ):
        fresh(connection)
        add_type(connection, budget, published=True)
        older, _served = serve(connection), serve(connection)
        save(connection, budget, 1)

        def intend(run: str) -> None:
            connection.execute("set local role migrator")
            connection.execute(
                "insert into publish_intent (run_id, requested_at) values (%s, %s)",
                (run, datetime.now(UTC)),
            )
            connection.execute("set local role jobs_rw")

        with connection.transaction(force_rollback=True):
            assert due(connection)
        # A benchmark's intent says nothing of what people are served.
        with connection.transaction(force_rollback=True):
            intend(
                records.start_run(
                    connection,
                    job="bench",
                    trigger="bench",
                    git_sha=GIT_SHA,
                    scale=Decimal("0.05"),
                )
            )
            assert due(connection)
        intend(older)
        assert not due(connection)
        # The next publish that is recorded ends the doubt.
        serve(connection)
        assert due(connection)


def test_a_refresh_killed_in_its_load_leaves_the_last_load_incomplete(
    testkit_postgres: Database,
) -> None:
    with (
        psycopg.connect(testkit_postgres.url("postgres")) as connection,
        connection.transaction(force_rollback=True),
    ):
        fresh(connection)
        connection.execute("set local role jobs_rw")
        chain = records.start_run(
            connection, job="chain", trigger="manual", git_sha=GIT_SHA
        )
        step(connection, chain, load.LOAD_STARTED, "ops")
        step(connection, chain, "records", "dlt_pipeline")
        records.finish_run(connection, chain, "passed", None)

        def followed() -> bool:
            row = connection.execute(load.LAST_LOAD, (load.LOAD_STARTED,)).fetchone()
            assert row is not None
            return bool(row[3])

        assert not followed()
        refresh = records.start_run(
            connection, job=records_refresh.JOB, trigger="schedule", git_sha=GIT_SHA
        )
        step(connection, refresh, load.RECORDS_LOAD_STARTED, "ops")
        loaded(connection, refresh, {})
        # Killed during the dlt child: the records step was never recorded.
        records.finish_run(connection, refresh, "failed", "worker stopped")
        assert followed()
        # Its records step passed and its build failed: the rows are whole.
        step(connection, refresh, "records", "dlt_pipeline")
        assert not followed()
