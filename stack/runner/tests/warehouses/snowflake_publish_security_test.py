import uuid
from datetime import UTC, datetime

import psycopg
import pytest
from psycopg.sql import SQL, Identifier
from runner_support import GIT_SHA
from snowflake_support import (
    PublishingWarehouse,
    built,
    manifest,
    publish,
    rollback,
    staged_rows,
)
from snowflake_support import fakesnow as fakesnow
from snowflake_support import serving as serving
from testkit.postgres import Database

from metrics_book_runner import records
from metrics_book_runner.context import JobContext, LockLost
from metrics_book_runner.lock import take_build_lock
from metrics_book_runner.warehouses import WarehouseError, WarehouseRefusal
from metrics_book_runner.warehouses.run_schemas import (
    ServedRun,
    replay_publications,
    run_schema,
)
from metrics_book_runner.warehouses.snowflake import staged_schema


@pytest.mark.parametrize(
    "foreign", ["owner", "definition", "empty", "multiple", "uuid"]
)
def test_foreign_marker_preserves_every_object(
    serving: PublishingWarehouse, foreign: str
) -> None:
    run = built(serving)
    publish(serving, run)
    driver = serving.driver
    if foreign == "owner":
        driver.schema_owners["MARTS"] = "FOREIGN_OWNER"
    if foreign == "definition":
        driver.execute(
            "create or replace view MARTS._MB_SERVED_RUN "
            "as select %s as RUN_ID from (select 1)",
            (run,),
        )
    if foreign == "empty":
        driver.execute(
            "create or replace view MARTS._MB_SERVED_RUN "
            "as select %s as RUN_ID where false",
            (run,),
        )
    if foreign == "multiple":
        driver.execute(
            "create or replace view MARTS._MB_SERVED_RUN "
            "as select %s as RUN_ID union all select %s",
            (run, run),
        )
    if foreign == "uuid":
        driver.execute(
            "create or replace view MARTS._MB_SERVED_RUN as select %s as RUN_ID",
            ("not-a-run",),
        )
    before = driver.execute(
        "select table_name,view_definition from information_schema.views "
        "where table_schema='MARTS' order by table_name"
    )
    marker = driver.execute("select * from MARTS._MB_SERVED_RUN")
    if foreign == "definition":
        assert serving.current_run() == run
        assert [r.run_id for r in replay_publications(serving.context.connection)] == [
            run
        ]
    else:
        with pytest.raises(WarehouseRefusal, match="publish_foreign_marts"):
            publish(serving, built(serving, 2))
    assert (
        driver.execute(
            "select table_name,view_definition from information_schema.views "
            "where table_schema='MARTS' order by table_name"
        )
        == before
    )
    assert driver.execute("select * from MARTS._MB_SERVED_RUN") == marker
    assert driver.execute("select * from MARTS.FCT") == [(1,)]


def test_grants_bind_only_the_reader_role(serving: PublishingWarehouse) -> None:

    serving.reader_role = "isolated_reader"
    publish(serving, built(serving))
    assert serving.driver.grant_calls == [
        (
            SQL("grant usage on schema {} to role IDENTIFIER(%s)")
            .format(Identifier(staged_schema(serving._run_id)))
            .as_string(),
            ("isolated_reader",),
        ),
        (
            SQL("grant select on all views in schema {} to role IDENTIFIER(%s)")
            .format(Identifier(staged_schema(serving._run_id)))
            .as_string(),
            ("isolated_reader",),
        ),
    ]


def test_retention_preserves_foreign_run_schema(serving: PublishingWarehouse) -> None:
    driver = serving.driver
    driver.execute("create schema MARTS__ABCDEF012345")
    driver.execute("create table MARTS__ABCDEF012345.FOREIGN_TABLE as select 7 as ID")
    driver.schema_owners["MARTS__ABCDEF012345"] = "FOREIGN_OWNER"
    publish(serving, built(serving))
    assert driver.execute("select * from MARTS__ABCDEF012345.FOREIGN_TABLE") == [(7,)]


def test_retention_rechecks_locks_after_swap(
    serving: PublishingWarehouse, context: JobContext, monkeypatch: pytest.MonkeyPatch
) -> None:
    context._warehouse = serving
    assert context.warehouse is serving
    publish(serving, built(serving))
    orphan = built(serving)
    swap = serving.driver.swap_schemas

    def lose_locks(a: str, b: str) -> None:
        swap(a, b)
        context.connection.execute("select pg_advisory_unlock_all()")

    monkeypatch.setattr(serving.driver, "swap_schemas", lose_locks)
    with pytest.raises(LockLost):
        publish(serving, built(serving, 2))
    with pytest.raises(WarehouseError, match=r"^prune_locks$"):
        serving.retain(serving.current_run())
    assert serving.driver.execute(
        "select schema_name from information_schema.schemata where schema_name=%s",
        (run_schema(orphan).upper(),),
    )


@pytest.mark.parametrize("crash", ["before", "after", "history", "lost_lock"])
def test_failed_publish_removes_staged_grants(
    serving: PublishingWarehouse,
    crash: str,
    context: JobContext,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    a = built(serving)
    publish(serving, a)
    b = built(serving, 2)
    if crash == "lost_lock":
        context.connection.execute("select pg_advisory_unlock_all()")
        # The job refuses before recording its intent; the warehouse's own
        # check still refuses a direct publish after staging.
        with pytest.raises(LockLost):
            publish(serving, b)
        with pytest.raises(WarehouseError, match="prune_locks"):
            serving.publish(b, export_models=(), manifest=manifest("fct", "dim"))
    elif crash == "history":
        record = context.record_step

        def stop_record(*args: object, **kwargs: object) -> None:
            if args[0] == "publish":
                raise RuntimeError("history")
            record(*args, **kwargs)

        monkeypatch.setattr(context, "record_step", stop_record)
        with pytest.raises(RuntimeError, match="history"):
            publish(serving, b)
    else:
        serving.driver.crash = crash
        with pytest.raises(RuntimeError, match=crash):
            publish(serving, b)
    remains = serving.driver.execute(
        "select schema_name from information_schema.schemata where schema_name=%s",
        (staged_schema(serving._run_id),),
    )
    # A lost lock or a crash while recording defers cleanup to the next holder.
    assert bool(remains) == (crash in {"lost_lock", "history"})
    assert [r.run_id for r in replay_publications(context.connection)] == [a]


def test_next_session_cleans_replaced_views_after_hard_crash(
    serving: PublishingWarehouse,
    context: JobContext,
) -> None:

    a = built(serving)
    publish(serving, a)
    b = built(serving, 2)
    # Bypass session unwinding to model a process that died after the swap.
    serving._stage(serving.driver, ServedRun(b, False, ("fct", "dim")))
    serving.driver.crash = "after"
    with pytest.raises(RuntimeError, match="after"):
        serving._switch(serving.driver)
    assert staged_rows(serving) == [(1,)]
    serving.driver.crash = ""
    assert serving.current_run() == b
    old_stage = staged_schema(serving._run_id)
    next_job = records.start_run(
        context.connection, job="noop", trigger="manual", git_sha=GIT_SHA
    )
    serving.bind_run(context.connection, next_job)
    with serving._serving_session(write=True):
        assert not serving.driver.execute(
            "select schema_name from information_schema.schemata where schema_name=%s",
            (old_stage,),
        )


def test_read_session_preserves_another_writers_staging(
    serving: PublishingWarehouse,
) -> None:

    a = built(serving)
    publish(serving, a)
    b = built(serving, 2)
    serving._stage(serving.driver, ServedRun(b, False, ("fct", "dim")))
    assert serving.current_run() == a
    assert staged_rows(serving) == [(2,)]


def test_dead_lock_connection_preserves_failure_and_staging(
    serving: PublishingWarehouse, context: JobContext, monkeypatch: pytest.MonkeyPatch
) -> None:
    publish(serving, built(serving))
    swap = serving.driver.swap_schemas
    boundary = 0

    def swap_then_disconnect(a: str, b: str) -> None:
        nonlocal boundary
        swap(a, b)
        context.connection.close()
        boundary = len(serving.driver.statements)
        raise RuntimeError("originating switch failure")

    monkeypatch.setattr(serving.driver, "swap_schemas", swap_then_disconnect)
    with pytest.raises(RuntimeError, match="originating switch failure"):
        serving.publish(
            built(serving, 2), export_models=(), manifest=manifest("fct", "dim")
        )
    assert not any(
        s.lower().startswith(("create", "drop", "grant", "alter"))
        for s in serving.driver.statements[boundary:]
    )
    assert staged_rows(serving) == [(1,)]


@pytest.mark.parametrize("operation", ["publish", "rollback"])
@pytest.mark.parametrize("boundary", ["relations", "columns", "create", "switch"])
def test_lost_writer_cannot_replace_or_extend_next_staging(
    serving: PublishingWarehouse,
    context: JobContext,
    database: Database,
    monkeypatch: pytest.MonkeyPatch,
    operation: str,
    boundary: str,
) -> None:

    a = built(serving, 1)
    publish(serving, a)
    b = built(serving, 2)
    publish(serving, b)
    c = built(serving, 3)
    next_data = built(serving, 42, names=("NEXT_WRITER",))
    execute = serving.driver.execute
    next_schema = ""
    triggered = False
    candidate_schema = run_schema(c if operation == "publish" else a).upper()
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:

        def race(statement: str, parameters: tuple = ()) -> list[tuple]:
            nonlocal triggered, next_schema
            matches = {
                "relations": "information_schema.tables" in statement
                and parameters == (candidate_schema, candidate_schema),
                "columns": "information_schema.columns" in statement,
                "create": statement.startswith(
                    ("create schema ", "create or replace schema ")
                )
                and "MARTS__STAGED" in statement,
                "switch": "information_schema.schemata where schema_name=%s"
                in statement
                and parameters == ("MARTS",)
                and serving.driver.statements[-1].startswith("grant select"),
            }
            if not triggered and matches[boundary]:
                triggered = True
                context.connection.execute("select pg_advisory_unlock_all()")
                assert take_build_lock(connection, 0)
                next_job = records.start_run(
                    connection, job="noop", trigger="manual", git_sha=GIT_SHA
                )
                next_schema = "MARTS__STAGED__" + next_job.replace("-", "").upper()
                next_writer = PublishingWarehouse(serving.driver.connection)
                next_writer.driver = serving.driver
                next_writer.bind_run(connection, next_job)
                next_writer._stage(
                    serving.driver, ServedRun(next_data, False, ("next_writer",))
                )
            return execute(statement, parameters)

        monkeypatch.setattr(serving.driver, "execute", race)
        with pytest.raises(WarehouseError, match=r"^prune_locks$"):
            if operation == "publish":
                serving.publish(c, export_models=(), manifest=manifest("fct", "dim"))
            else:
                serving.rollback(expected=(b, a))
        assert triggered
        if boundary == "switch":
            assert serving.current_run() == b
        assert serving.driver.execute(
            "select table_name from information_schema.views "
            "where table_schema=%s order by table_name",
            (next_schema,),
        ) == [("NEXT_WRITER",), ("_MB_SERVED_RUN",)]
        assert serving.driver.execute(
            SQL("select * from {}.NEXT_WRITER")
            .format(Identifier(next_schema))
            .as_string()
        ) == [(42,)]
        assert all(
            parameters == (serving.reader_role,)
            for _, parameters in serving.driver.grant_calls
        )
        assert [r.run_id for r in replay_publications(context.connection)] == [b, a]


@pytest.mark.parametrize(
    "bad",
    [
        "garbage",
        "empty_id",
        "null_id",
        "null_marts",
        "null_empty",
        "null_time",
        "bad_mart",
        "duplicate",
    ],
)
@pytest.mark.parametrize("operation", ["publish", "rollback", "target"])
def test_planted_history_cannot_change_recorded_history(
    serving: PublishingWarehouse,
    bad: str,
    operation: str,
) -> None:

    a = built(serving)
    publish(serving, a)
    b = built(serving, 2)
    publish(serving, b)
    serving.driver.execute("create schema SERVING")
    serving.driver.execute(
        "create table SERVING.SERVED_RUN "
        "(RUN_ID string,PUBLISHED_AT timestamp_ntz,EMPTY boolean,MARTS array)"
    )
    run_id = {
        "garbage": "garbage",
        "empty_id": "",
        "null_id": None,
        "duplicate": b,
    }.get(bad, str(uuid.uuid4()))
    serving.driver.execute(
        "insert into SERVING.SERVED_RUN select %s,%s::timestamp_ntz,%s,parse_json(%s)",
        (
            run_id,
            None if bad == "null_time" else "2030-01-01",
            None if bad == "null_empty" else False,
            None
            if bad == "null_marts"
            else '["_mb_served_run"]'
            if bad == "bad_mart"
            else '["fct","dim"]',
        ),
    )
    if bad == "duplicate":
        serving.driver.execute(
            "insert into SERVING.SERVED_RUN select * from SERVING.SERVED_RUN"
        )
        assert serving.driver.execute("select count(*) from SERVING.SERVED_RUN") == [
            (2,)
        ]
    if bad == "null_time":
        assert serving.driver.execute(
            "select PUBLISHED_AT is null from SERVING.SERVED_RUN where RUN_ID=%s",
            (run_id,),
        ) == [(True,)]
    before = serving.driver.execute("select * from SERVING.SERVED_RUN order by RUN_ID")
    candidate = built(serving, 3)
    boundary = len(serving.driver.statements)
    if operation == "publish":
        publish(serving, candidate)
        expected, actual = [candidate, b, a], candidate
    elif operation == "rollback":
        assert rollback(serving) == a
        expected, actual = [a], a
    else:
        assert serving.rollback_target() == (b, a)
        expected, actual = [b, a], b
    assert [
        r.run_id for r in replay_publications(serving.context.connection)
    ] == expected
    assert serving.current_run() == actual
    assert not any("SERVING" in sql for sql in serving.driver.statements[boundary:])
    assert (
        serving.driver.execute("select * from SERVING.SERVED_RUN order by RUN_ID")
        == before
    )


def test_foreign_serving_history_is_never_changed(serving: PublishingWarehouse) -> None:
    serving.driver.execute("create schema SERVING")
    serving.driver.execute("create table SERVING.LEDGER as select 7 as ID")
    run = built(serving)
    serving.driver.execute(
        "create table SERVING.SERVED_RUN "
        "(RUN_ID string,PUBLISHED_AT timestamp_ntz,EMPTY boolean,MARTS array)"
    )
    for foreign_id in (run, "finance-row"):
        serving.driver.execute(
            "insert into SERVING.SERVED_RUN select %s,sysdate(),false,parse_json(%s)",
            (foreign_id, '["ledger"]'),
        )
    before = serving.driver.execute("select * from SERVING.SERVED_RUN order by RUN_ID")
    serving.driver.schema_owners["SERVING"] = "FINANCE"
    publish(serving, run)
    assert serving.current_run() == run
    assert [r.run_id for r in replay_publications(serving.context.connection)] == [run]
    assert (
        serving.driver.execute("select * from SERVING.SERVED_RUN order by RUN_ID")
        == before
    )
    assert serving.driver.execute("select * from SERVING.LEDGER") == [(7,)]


@pytest.mark.parametrize(
    "names", [("_mb_served_run",), ("fct", "FCT"), ('bad"alias',), ("bad/name",)]
)
def test_aliases_refuse_before_any_change(
    serving: PublishingWarehouse, names: tuple[str, ...]
) -> None:
    run = built(serving)
    publish(serving, run)
    boundary = len(serving.driver.statements)
    with pytest.raises(WarehouseRefusal, match="publish_manifest_invalid"):
        serving.publish(run, export_models=(), manifest=manifest(*names))
    assert serving.driver.statements[boundary:] == []
    assert serving.current_run() == run


def test_session_start_cleans_only_owned_stale_stages(
    serving: PublishingWarehouse,
) -> None:

    own = "MARTS__STAGED__" + serving._run_id.replace("-", "").upper()
    stale, foreign = ("MARTS__STAGED__" + uuid.uuid4().hex.upper() for _ in range(2))
    near = stale + "_FOREIGN"
    for schema in (own, stale, foreign, near):
        serving.driver.execute(
            SQL("create schema {}").format(Identifier(schema)).as_string()
        )
        serving.driver.execute(
            SQL("create view {}.LEDGER as select 7 as ID")
            .format(Identifier(schema))
            .as_string()
        )
    serving.driver.schema_owners[foreign] = "FINANCE"
    with serving._serving_session(write=True):
        schemas = {
            row[0]
            for row in serving.driver.execute(
                "select schema_name from information_schema.schemata"
            )
        }
        assert stale not in schemas
        assert {own, foreign, near} <= schemas
    for schema in (foreign, near):
        assert serving.driver.execute(
            SQL("select * from {}.LEDGER").format(Identifier(schema)).as_string()
        ) == [(7,)]


@pytest.mark.parametrize(
    "kind", ["publish", "rollback", "reconcile_publish", "reconcile_rollback"]
)
@pytest.mark.parametrize("passed", [False, True])
def test_only_lock_holder_can_record_publication_history(
    serving: PublishingWarehouse,
    context: JobContext,
    kind: str,
    passed: bool,
) -> None:
    run = built(serving)
    publish(serving, run)
    before = replay_publications(context.connection)
    context.connection.execute("select pg_advisory_unlock_all()")
    with pytest.raises(LockLost):
        context.record_step(
            kind,
            kind.removeprefix("reconcile_"),
            started_at=datetime.now(UTC),
            wall_ms=0,
            status="passed" if passed else "failed",
            detail={
                "run_id": str(uuid.uuid4()),
                "marts": ["fct"],
                "reconciled": kind.startswith("reconcile_"),
            },
        )
    assert replay_publications(context.connection) == before


def test_retention_recheck_stops_drop_after_metadata(
    serving: PublishingWarehouse,
    context: JobContext,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    publish(serving, built(serving))
    orphan = built(serving)
    execute = serving.driver.execute
    lost = False

    def lose_after_read(statement: str, parameters: tuple = ()) -> list[tuple]:
        nonlocal lost
        rows = execute(statement, parameters)
        if (
            statement
            == "select schema_name,schema_owner from information_schema.schemata"
        ):
            context.connection.execute("select pg_advisory_unlock_all()")
            lost = True
        return rows

    monkeypatch.setattr(serving.driver, "execute", lose_after_read)
    with pytest.raises(WarehouseError, match=r"^prune_locks$"):
        serving.retain(serving.current_run())
    assert lost
    assert serving.driver.execute(
        "select schema_name from information_schema.schemata where schema_name=%s",
        (run_schema(orphan).upper(),),
    )


def test_lost_worker_preserves_the_next_lock_holders_staging(
    serving: PublishingWarehouse,
    context: JobContext,
    database: Database,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    publish(serving, built(serving))
    lost_stage = staged_schema(serving._run_id)
    swap = serving.driver.swap_schemas
    next_run = next_stage = ""
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as next_writer:

        def swap_then_lose_locks(a: str, b: str) -> None:
            nonlocal next_run, next_stage
            swap(a, b)
            context.connection.execute("select pg_advisory_unlock_all()")
            assert take_build_lock(next_writer, 0)
            next_run = records.start_run(
                next_writer, job="noop", trigger="manual", git_sha=GIT_SHA
            )
            next_stage = staged_schema(next_run)
            serving.driver.execute(
                SQL("create schema {}").format(Identifier(next_stage)).as_string()
            )
            serving.driver.execute(
                SQL("create view {}.NEXT_WRITER as select 42 as ID")
                .format(Identifier(next_stage))
                .as_string()
            )

        monkeypatch.setattr(serving.driver, "swap_schemas", swap_then_lose_locks)
        candidate = built(serving, 2)
        with pytest.raises(LockLost):
            publish(serving, candidate)
        assert [r.run_id for r in replay_publications(context.connection)] != [
            candidate
        ]
        with pytest.raises(WarehouseError, match=r"^prune_locks$"):
            serving.retain(candidate)
        assert serving.driver.execute(
            SQL("select * from {}.NEXT_WRITER")
            .format(Identifier(next_stage))
            .as_string()
        ) == [(42,)]
        assert serving.driver.execute(
            "select schema_name from information_schema.schemata where schema_name=%s",
            (lost_stage,),
        )
        serving.bind_run(next_writer, next_run)
        with serving._serving_session(write=True):
            assert not serving.driver.execute(
                "select schema_name from information_schema.schemata "
                "where schema_name=%s",
                (lost_stage,),
            )
            assert serving.driver.execute(
                "select schema_name from information_schema.schemata "
                "where schema_name=%s",
                (next_stage,),
            )
        records.finish_run(next_writer, next_run, "passed", None)
