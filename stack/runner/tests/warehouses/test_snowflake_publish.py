import uuid
from datetime import UTC, datetime

import pytest
import snowflake.connector
import sqlglot
from psycopg.sql import SQL, Identifier
from snowflake_support import PublishingWarehouse, built, manifest, publish, rollback
from snowflake_support import fakesnow as fakesnow
from snowflake_support import serving as serving
from warehouses_support import recorded_run

from metrics_book_runner.warehouses import WarehouseError, WarehouseRefusal
from metrics_book_runner.warehouses.run_schemas import replay_publications, run_schema
from metrics_book_runner.warehouses.snowflake import ConnectorDriver, staged_schema


def assert_served(adapter: PublishingWarehouse, run: str, value: int) -> None:
    assert adapter.current_run() == run
    assert adapter.driver.execute('select RUN_ID from "MARTS"."_MB_SERVED_RUN"') == [
        (run,)
    ]
    views = adapter.driver.execute(
        "select table_name, view_definition from information_schema.views "
        "where table_schema = 'MARTS' and table_name <> '_MB_SERVED_RUN'"
    )
    assert {row[0] for row in views} == {"FCT", "DIM"}
    for name, definition in views:
        assert run_schema(run).upper() in definition
        assert adapter.driver.execute(
            SQL('select "order_id" from "MARTS".{}')
            .format(Identifier(name))
            .as_string()
        ) == [(value,)]


def test_marker_and_every_view_move_together(serving: PublishingWarehouse) -> None:
    a = built(serving)
    publish(serving, a)
    b = built(serving, 2)
    publish(serving, b)
    assert_served(serving, b, 2)
    assert serving.rollback_target() == (b, a)
    assert rollback(serving) == a
    assert_served(serving, a, 1)
    swaps = serving.driver.swaps
    assert rollback(serving, expected=(b, a)) == a
    assert serving.driver.swaps == swaps
    assert [r.run_id for r in replay_publications(serving.context.connection)] == [a]


def test_real_driver_emits_swap() -> None:
    class Capture(ConnectorDriver):
        def __init__(self) -> None:
            self.statements: list[str] = []

        def execute(self, statement: str, parameters: tuple = ()) -> list[tuple]:
            self.statements.append(statement)
            return []

    driver = Capture()
    stage = staged_schema("0f8fad5b-d9cb-469f-a165-70867728950e")
    driver.swap_schemas("MARTS", stage)
    assert driver.statements == [
        'ALTER SCHEMA "MARTS" SWAP WITH '
        '"MARTS__STAGED__0F8FAD5BD9CB469FA16570867728950E"'
    ]
    assert sqlglot.parse_one(driver.statements[0], read="snowflake") is not None


@pytest.mark.parametrize("crash", ["before", "after", "history"])
def test_publish_crash_is_repaired(
    serving: PublishingWarehouse, monkeypatch: pytest.MonkeyPatch, crash: str
) -> None:
    a = built(serving)
    publish(serving, a)
    b = built(serving, 2)
    serving.driver.crash = crash
    record = serving.context.record_step

    def crash_record(*args: object, **kwargs: object) -> None:
        record(*args, **kwargs)
        if args[0] == "publish":
            raise RuntimeError("history")

    with monkeypatch.context() as patch:
        if crash == "history":
            patch.setattr(serving.context, "record_step", crash_record)
        with pytest.raises(RuntimeError, match=crash):
            publish(serving, b)
    assert_served(serving, a if crash == "before" else b, 1 if crash == "before" else 2)
    serving.driver.crash = ""
    if crash != "before":
        assert serving.rollback_target() == (b, a)
    publish(serving, b)
    assert_served(serving, b, 2)
    assert rollback(serving) == a


@pytest.mark.parametrize("crash", ["before", "after"])
def test_rollback_crash_is_repaired(serving: PublishingWarehouse, crash: str) -> None:
    a = built(serving)
    publish(serving, a)
    b = built(serving, 2)
    publish(serving, b)
    serving.driver.crash = crash
    with pytest.raises(RuntimeError, match=crash):
        serving.rollback(expected=(b, a))
    serving.driver.crash = ""
    assert rollback(serving, expected=(b, a)) == a
    assert_served(serving, a, 1)
    assert [r.run_id for r in replay_publications(serving.context.connection)] == [a]


@pytest.mark.parametrize(
    "problem",
    [
        "foreign",
        "foreign_empty",
        "foreign_marker_table",
        "case",
        "missing",
        "empty",
        "no_marts",
    ],
)
def test_publish_refuses_before_switch(
    serving: PublishingWarehouse, problem: str
) -> None:
    a = built(serving)
    if problem.startswith("foreign"):
        serving.driver.execute("create schema MARTS")
        if problem == "foreign":
            serving.driver.execute("create table MARTS.FOREIGN_TABLE as select 7 as ID")
        if problem == "foreign_marker_table":
            serving.driver.execute("create table MARTS._MB_SERVED_RUN (RUN_ID string)")
    else:
        publish(serving, a)
    before = serving.driver.execute(
        "select table_name from information_schema.tables where table_schema='MARTS'"
    )
    contents = {
        name: serving.driver.execute(
            SQL("select * from MARTS.{}").format(Identifier(name)).as_string()
        )
        for (name,) in before
    }
    b = built(serving, 2)
    schema = Identifier(run_schema(b).upper())
    if problem == "case":
        serving.driver.execute(
            SQL('create or replace table {}.FCT ("mixedCase" int)')
            .format(schema)
            .as_string()
        )
    if problem in {"missing", "no_marts"}:
        serving.driver.execute(SQL("drop table {}.FCT").format(schema).as_string())
    if problem == "no_marts":
        serving.driver.execute(SQL("drop table {}.DIM").format(schema).as_string())
    code = {
        "foreign": "publish_foreign_marts",
        "foreign_empty": "publish_foreign_marts",
        "foreign_marker_table": "publish_foreign_marts",
        "case": "publish_column_case",
        "missing": "publish_marts_mismatch",
        "empty": "empty manifest disagrees",
        "no_marts": "publish_no_marts",
    }[problem]
    with pytest.raises(WarehouseError, match=code) as error:
        serving.publish(
            b,
            export_models=(),
            empty=problem == "empty",
            manifest=manifest("fct", "dim"),
        )
    assert isinstance(error.value, WarehouseRefusal)
    assert error.value.code and error.value.field and error.value.value
    assert error.value.rule and error.value.suggestion
    if problem.startswith("foreign"):
        assert (
            serving.driver.execute(
                "select table_name from information_schema.tables "
                "where table_schema='MARTS'"
            )
            == before
        )
        for name, rows in contents.items():
            assert (
                serving.driver.execute(
                    SQL("select * from MARTS.{}").format(Identifier(name)).as_string()
                )
                == rows
            )
        assert serving.driver.execute(
            "select schema_name from information_schema.schemata "
            "where schema_name='MARTS'"
        )
    else:
        assert_served(serving, a, 1)


def test_empty_retention_and_grant_statements(serving: PublishingWarehouse) -> None:
    a = built(serving)
    publish(serving, a)
    for _ in range(4):
        publish(serving, recorded_run(serving.context), empty=True)
    assert len(replay_publications(serving.context.connection)) == 5
    assert serving.rollback_target()[1] == a
    assert rollback(serving) == a
    assert_served(serving, a, 1)
    for _ in range(3):
        publish(serving, built(serving))
    assert not serving.driver.execute(
        "select schema_name from information_schema.schemata where schema_name=%s",
        (run_schema(a).upper(),),
    )
    statements = serving.driver.statements
    stage = Identifier(staged_schema(serving._run_id))
    assert (
        SQL("grant usage on schema {} to role IDENTIFIER(%s)").format(stage).as_string()
        in statements
    )
    assert (
        SQL("grant select on all views in schema {} to role IDENTIFIER(%s)")
        .format(stage)
        .as_string()
        in statements
    )
    assert not any(
        "grant" in s.lower() and "MARTS__" in s and "STAGED" not in s
        for s in statements
    )


def test_failed_retention_drop_logs_only_the_name(
    serving: PublishingWarehouse,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:

    a = built(serving)
    publish(serving, a)
    orphan, b = built(serving), built(serving, 2)
    execute = serving.driver.execute

    def fail_drop(statement: str, parameters: tuple = ()) -> list[tuple]:
        if statement.startswith("drop schema IDENTIFIER") and parameters == (
            run_schema(orphan).upper(),
        ):
            raise snowflake.connector.Error("private driver detail")
        return execute(statement, parameters)

    monkeypatch.setattr(serving.driver, "execute", fail_drop)
    publish(serving, b)
    assert_served(serving, b, 2)
    assert "Warehouse retention failed" in caplog.text
    assert serving.context.connection.execute(
        "select status from run_step where name='retention' order by id desc limit 1"
    ).fetchone() == ("failed",)
    assert "private driver detail" not in caplog.text


def test_serving_checks_guards_then_selects_configured_compute(
    serving: PublishingWarehouse,
) -> None:
    serving.warehouse = "isolated_compute"
    assert serving.current_run() is None
    assert serving.driver.compute == [("isolated_compute",)]
    statements = serving.driver.statements
    assert statements.index("check_guards") < statements.index(
        "USE WAREHOUSE IDENTIFIER(%s)"
    )


def test_retention_pins_served_run_when_clock_goes_backwards(
    serving: PublishingWarehouse,
) -> None:
    # Earlier publishes sit in the past: publish_intent_record refuses an
    # intent not later than the newest passed publish.
    for value in range(4):
        publish(serving, built(serving, value))
        serving.context.connection.execute(
            "update run_step set started_at=%s where name='publish'",
            (datetime(2000, 1, value + 1, tzinfo=UTC),),
        )
    run = built(serving, 9)
    publish(serving, run)
    assert serving.driver.execute(
        "select schema_name from information_schema.schemata where schema_name=%s",
        (run_schema(run).upper(),),
    )
    assert_served(serving, run, 9)
    serving.context.connection.execute(
        "update run_step set started_at=%s where detail->>'run_id'=%s",
        (datetime(1990, 1, 1, tzinfo=UTC), run),
    )
    serving.retain(run)
    assert_served(serving, run, 9)
    assert replay_publications(serving.context.connection)[0].run_id == run


def test_publish_discards_history_abandoned_by_rollback(
    serving: PublishingWarehouse,
) -> None:
    runs = []
    for value in range(3):
        runs.append(built(serving, value))
        publish(serving, runs[-1])
    a, b, c = runs
    serving.driver.crash = "after"
    with pytest.raises(RuntimeError, match="after"):
        serving.rollback(expected=(c, b))
    serving.driver.crash = ""
    d = built(serving, 4)
    publish(serving, d)
    assert serving.rollback_target() == (d, b)
    assert [r.run_id for r in replay_publications(serving.context.connection)] == [
        d,
        b,
        a,
    ]


def test_swap_drop_failure_is_a_separate_failed_retention(
    serving: PublishingWarehouse,
) -> None:
    a = built(serving)
    publish(serving, a)
    b = built(serving, 2, run=serving.context.run_id)
    serving.driver.crash = "swap_drop"
    publish(serving, b)
    assert_served(serving, b, 2)
    assert serving.context.connection.execute(
        "select name,status from run_step "
        "where run_id=%s and detail->>'run_id'=%s order by id",
        (b, b),
    ).fetchall() == [
        ("publish", "passed"),
        ("alert_check", "passed"),
        ("retention", "failed"),
    ]
    serving.retain(b)
    assert serving.rollback_target() == (b, a)


def test_drop_shim_reports_real_success(serving: PublishingWarehouse) -> None:
    serving.driver.execute("create schema MARTS__ABCDEF012345")
    serving.driver.execute(
        "drop schema IDENTIFIER(%s) cascade", ("MARTS__ABCDEF012345",)
    )
    assert not serving.driver.execute(
        "select schema_name from information_schema.schemata "
        "where schema_name='MARTS__ABCDEF012345'"
    )


def test_republish_crash_uses_marker_ahead_of_recorded_history(
    serving: PublishingWarehouse,
) -> None:
    runs = []
    for value in (1, 3, 2):
        runs.append(built(serving, value))
        publish(serving, runs[-1])
    a, c, _b = runs
    serving.driver.crash = "after"
    with pytest.raises(RuntimeError, match="after"):
        publish(serving, c)
    serving.driver.crash = ""
    assert_served(serving, c, 3)
    # A known older marker is interpreted as a landed rollback, not a republish.
    assert serving.rollback_target() == (c, a)
    assert rollback(serving) == a
    assert_served(serving, a, 1)


def test_marker_read_uses_select_not_definition(
    serving: PublishingWarehouse,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    run = built(serving)
    publish(serving, run)
    serving.driver.execute(
        "create or replace view MARTS._MB_SERVED_RUN "
        "as select %s as RUN_ID from (select 1)",
        (run,),
    )
    execute = serving.driver.execute

    def refuse_metadata(statement: str, parameters: tuple = ()) -> list[tuple]:
        assert "view_definition" not in statement
        return execute(statement, parameters)

    monkeypatch.setattr(serving.driver, "execute", refuse_metadata)
    assert serving.current_run() == run


def test_stand_in_refuses_a_missing_swap_stage(serving: PublishingWarehouse) -> None:
    run = built(serving)
    publish(serving, run)
    with pytest.raises(snowflake.connector.ProgrammingError):
        serving.driver.swap_schemas("MARTS", staged_schema(str(uuid.uuid4())))
    assert_served(serving, run, 1)


@pytest.mark.parametrize(
    "marker",
    [
        "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
        "0f8fad5b-d9cb-169f-0165-70867728950e",
        "0f8fad5b-d9cb-969f-a165-70867728950e",
        "0F8FAD5B-D9CB-469F-A165-70867728950E",
    ],
)
def test_non_rfc_marker_refuses_before_reconciliation(
    serving: PublishingWarehouse, marker: str
) -> None:
    a = built(serving)
    publish(serving, a)
    serving.driver.execute(
        "create or replace view MARTS._MB_SERVED_RUN as select %s as RUN_ID", (marker,)
    )
    b = built(serving, 2)
    before = serving.context.connection.execute(
        "select count(*) from run_step"
    ).fetchone()
    with pytest.raises(WarehouseRefusal, match="publish_foreign_marts"):
        serving.current_run()
    with pytest.raises(WarehouseRefusal, match="publish_foreign_marts"):
        publish(serving, b)
    assert (
        serving.context.connection.execute("select count(*) from run_step").fetchone()
        == before
    )
    assert serving.driver.execute("select ORDER_ID from MARTS.FCT") == [(1,)]
    assert serving.driver.execute("select RUN_ID from MARTS._MB_SERVED_RUN") == [
        (marker,)
    ]


def test_export_models_serve_the_same_marts_and_copy_nothing(
    serving: PublishingWarehouse,
) -> None:
    run = built(serving)
    serving.publish(run, manifest=manifest("fct", "dim"), export_models={"fct"})
    assert_served(serving, run, 1)
    tables = serving.driver.execute(
        "select distinct table_name from information_schema.tables "
        "where table_schema <> 'INFORMATION_SCHEMA'"
    )
    assert {row[0] for row in tables} <= {"FCT", "DIM", "_MB_SERVED_RUN"}
