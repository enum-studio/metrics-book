from datetime import UTC, datetime

import psycopg
import pytest
from jobs_support import Runs
from psycopg.types.json import Jsonb
from rollback_support import UNKNOWN_RUN, assert_changed, attempt, save_intent
from runner_support import GIT_SHA
from testkit.postgres import Database
from warehouses.snowflake_support import PublishingWarehouse, built, manifest
from warehouses.snowflake_support import fakesnow as fakesnow
from warehouses.snowflake_support import serving as serving

from metrics_book.project import Project
from metrics_book_runner import records
from metrics_book_runner.context import JobContext
from metrics_book_runner.jobs.publish import publish_built
from metrics_book_runner.lock import take_build_lock
from metrics_book_runner.warehouses import WarehouseError
from metrics_book_runner.warehouses.run_schemas import replay_publications


@pytest.fixture
def cloud_runs(
    project: Project,
    serving: PublishingWarehouse,
    context: JobContext,
    monkeypatch: pytest.MonkeyPatch,
) -> Runs:
    adapter = serving
    monkeypatch.setattr(
        "metrics_book_runner.context.load_warehouse", lambda config: adapter
    )
    return Runs(context.connection, project, adapter)


def test_rollback_state_table(cloud_runs: Runs, database: Database) -> None:
    runs = cloud_runs
    adapter = runs.warehouse
    assert isinstance(adapter, PublishingWarehouse)
    marts = manifest("fct")

    def republish(run: str, value: int) -> None:
        built(adapter, value, run=run, names=("FCT",))
        publish_built(context, run, empty=False, manifest=marts)

    published = []
    for value in range(3):
        assert take_build_lock(runs.connection, 0)
        context = runs.start("noop")
        assert context.warehouse is adapter
        republish(context.run_id, value)
        records.finish_run(runs.connection, context.run_id, "passed", None)
        published.append(context.run_id)
    a, b, c = published
    ahead = records.start_run(
        runs.connection, job="noop", trigger="manual", git_sha=GIT_SHA
    )
    records.finish_run(runs.connection, ahead, "passed", None)
    with psycopg.connect(database.url("migrator"), autocommit=True) as admin:
        # jobs/rollback_test.py proves all four stamps on DuckDB. The stamp row
        # is failed; replay_publications reads only passed rows, so warehouse
        # code never sees the stamp.
        rows = [
            (None, c, c, "fresh"),
            (None, c, b, "refused"),
            ((c, b), c, c, "retry"),
            ((c, b), c, b, "refused"),
            ((c, b), b, c, "landed"),
            ((c, b), b, b, "refused"),
            ((b, a), c, b, "refused"),
            ((b, a), c, a, "refused"),
        ]
        rows += [
            (intent, actual, expected, "refused")
            for intent, actual in ((None, c), ((c, b), c), ((c, b), b), ((b, a), c))
            for expected in (UNKNOWN_RUN, a)
        ]
        rows.append(((b, a), c, c, "fresh"))
        for intent, actual, expected, outcome in rows:
            admin.execute(
                "delete from run_step where kind='rollback' or name='rollback_target'"
            )
            assert take_build_lock(runs.connection, 0)
            setup = runs.start("noop")
            assert setup.warehouse is adapter
            # Republish A/B/C to reset history without relying on stamps.
            context = setup
            for value, run in enumerate(published):
                republish(run, value)
            if actual == b:
                target = adapter.rollback()
                setup.record_step(
                    "rollback",
                    "rollback",
                    started_at=datetime.now(UTC),
                    wall_ms=0,
                    status="passed",
                    detail={"run_id": target},
                )
            records.finish_run(runs.connection, setup.run_id, "passed", None)
            admin.execute(
                "insert into run_step"
                "(run_id,name,kind,started_at,wall_ms,status,detail) "
                "values (%s,'rollback','rollback',clock_timestamp(),0,'failed',%s)",
                (ahead, Jsonb({"run_id": a})),
            )
            old = save_intent(runs, *intent) if intent else None
            result = attempt(runs, expected)
            baseline = intent[0] if intent and actual == intent[1] else actual
            if outcome == "refused":
                check = assert_changed(result, baseline)
                assert adapter.current_run() == actual
                assert adapter.driver.execute("select ORDER_ID from MARTS.FCT") == [
                    (1 if actual == b else 2,)
                ]
                if intent and actual == intent[1]:
                    assert intent[0] in str(check["rule"]) and intent[1] in str(
                        check["rule"]
                    )
                    assert f"--expect {intent[0]}" in str(check["suggestion"])
                else:
                    assert check["suggestion"] == (
                        f"Decide again, then pass --expect {baseline} "
                        "to undo the served run."
                    )
            else:
                assert result[0] == "passed", result
                target = (
                    intent[1]
                    if outcome in {"retry", "landed"}
                    else a
                    if actual == b
                    else b
                )
                assert adapter.current_run() == target
                assert adapter.driver.execute("select ORDER_ID from MARTS.FCT") == [
                    (0 if target == a else 1,)
                ]
                saved = runs.connection.execute(
                    "select run_id::text from run_step "
                    "where name='rollback_target' order by id"
                ).fetchall()
                assert len(saved) == (2 if old and outcome in {"fresh", "retry"} else 1)
                assert result[1]["items"][0]["values"]["outcome"] == (
                    "already_served" if outcome == "landed" else "served"
                )
                if outcome == "retry":
                    assert saved == [(old,), (result[2],)]
                if outcome == "landed":
                    assert saved == [(old,)]
                if old and outcome == "fresh":
                    assert attempt(runs, b)[0] == "passed"
                    assert adapter.current_run() == a
        for intent in (None, (c, b)):
            admin.execute(
                "delete from run_step where kind='rollback' or name='rollback_target'"
            )
            if intent:
                save_intent(runs, *intent)
            adapter.driver.execute("drop schema if exists MARTS cascade")
            for expected in (None, c, UNKNOWN_RUN, a):
                assert_changed(attempt(runs, expected), None)


def test_publish_rechecks_real_locks_before_switch(cloud_runs: Runs) -> None:
    adapter = cloud_runs.warehouse
    assert isinstance(adapter, PublishingWarehouse)
    context = cloud_runs.start("noop")
    assert context.warehouse is adapter
    context.connection.execute("select pg_advisory_unlock_all()")
    with pytest.raises(WarehouseError, match=r"^prune_locks$"):
        adapter.publish(context.run_id, export_models=(), empty=True)
    assert adapter.current_run() is None
    assert adapter.driver.swaps == 0


@pytest.mark.parametrize("crash", [False, True])
def test_publish_reconciles_landed_rollback_before_next_flip(
    serving: PublishingWarehouse,
    context: JobContext,
    monkeypatch: pytest.MonkeyPatch,
    crash: bool,
) -> None:

    values = []
    for value in (1, 2, 3):
        run = built(serving, value)
        publish_built(context, run, empty=False, manifest=manifest("fct", "dim"))
        values.append(run)
    a, b, c = values
    # The real saved intent survives a crash after the physical switch.
    context.record_step(
        "rollback_target",
        "ops",
        started_at=datetime.now(UTC),
        wall_ms=0,
        status="passed",
        detail={"current": c, "target": b},
    )
    assert serving.rollback(expected=(c, b)) == b
    d = built(serving, 4)
    if crash:

        def stopped(*args: object, **kwargs: object) -> None:
            raise RuntimeError("after reconciliation")

        with monkeypatch.context() as patch:
            patch.setattr(serving, "publish", stopped)
            with pytest.raises(RuntimeError, match="after reconciliation"):
                publish_built(context, d, empty=False, manifest=manifest("fct", "dim"))
        assert serving.current_run() == b
    publish_built(context, d, empty=False, manifest=manifest("fct", "dim"))
    assert [run.run_id for run in replay_publications(context.connection)] == [d, b, a]
    assert serving.rollback_target() == (d, b)
    reconciled = context.connection.execute(
        "select kind,detail from run_step where detail->>'reconciled'='true'"
    ).fetchall()
    assert len(reconciled) == 1 and reconciled[0][0] == "rollback"
    assert reconciled[0][1]["run_id"] == b
    # A reconciled rollback closes the saved intent even before D switches.
    assert context.connection.execute(
        "select count(*) from run_step intent where intent.name='rollback_target' "
        "and not exists (select 1 from run_step done where done.kind='rollback' "
        "and done.status='passed' and done.id>intent.id)"
    ).fetchone() == (0,)


def test_retention_failure_keeps_publish_passed(
    serving: PublishingWarehouse,
    context: JobContext,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:

    built(serving)
    run = built(serving, 2)
    execute = serving.driver.execute

    def fail_drop(statement: str, parameters: tuple = ()) -> list[tuple]:
        if statement.startswith("drop schema IDENTIFIER"):
            raise RuntimeError("retention drop failed")
        return execute(statement, parameters)

    monkeypatch.setattr(serving.driver, "execute", fail_drop)
    publish_built(context, run, empty=False, manifest=manifest("fct", "dim"))
    assert serving.current_run() == run
    steps = context.connection.execute(
        "select name,status from run_step "
        "where name in ('publish','retention') order by id"
    ).fetchall()
    assert steps == [("publish", "passed"), ("retention", "failed")]
    assert "retention" in caplog.text.lower()


def test_publish_reconciles_unknown_marker_using_relations(
    serving: PublishingWarehouse,
    context: JobContext,
) -> None:
    a = records.start_run(
        context.connection, job="noop", trigger="manual", git_sha=GIT_SHA
    )
    records.insert_step(
        context.connection,
        run_id=a,
        name="dbt build",
        kind="dbt_build",
        started_at=datetime.now(UTC),
        wall_ms=0,
        status="passed",
    )
    built(serving, run=a)
    serving.publish(a, export_models=(), manifest=manifest("fct", "dim"))
    assert replay_publications(context.connection) == []
    b = built(serving, 2)
    publish_built(context, b, empty=False, manifest=manifest("fct", "dim"))
    history = replay_publications(context.connection)
    assert [run.run_id for run in history] == [b, a]
    assert history[1].marts == ("dim", "fct")
    assert serving.rollback_target() == (b, a)
    row = context.connection.execute(
        "select run_id::text,kind,detail from run_step "
        "where detail->>'reconciled'='true'"
    ).fetchone()
    assert row == (
        context.run_id,
        "publish",
        {
            "run_id": a,
            "marts": ["dim", "fct"],
            "empty": False,
            "reconciled": True,
        },
    )
    assert context.run_id != a
