from datetime import UTC, datetime
from decimal import Decimal
from typing import Any

import psycopg
import pytest
from jobs_support import Runs, clear_serving, served_net_sales, set_net_sales
from psycopg.types.json import Jsonb
from rollback_support import (
    UNKNOWN_RUN,
    assert_changed,
    attempt,
    build_run,
    save_intent,
    three_runs,
)
from runner_support import GIT_SHA
from testkit.postgres import Database

from metrics_book_runner import records
from metrics_book_runner.artifacts import read_run_manifest
from metrics_book_runner.cli import take_and_run
from metrics_book_runner.context import JobContext, LockLost
from metrics_book_runner.jobs import (
    load,
    policy_tag_lineage,
    records_refresh,
    rollback,
    transform,
)
from metrics_book_runner.lock import take_build_lock
from metrics_book_runner.warehouses import (
    SwitchOutcomeUnknownError,
    Warehouse,
    WarehouseError,
    WarehouseRefusal,
)
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse, copy_refusal
from metrics_book_runner.warehouses.lake_generation import CATALOG_COPY


@pytest.mark.usefixtures("rollback_runs")
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_unsealed_target_returns_an_actionable_refusal(runs: Runs) -> None:
    _, target, current = three_runs(runs)
    assert isinstance(runs.warehouse, DuckdbWarehouse)
    (runs.warehouse.marts / target).chmod(0o2770)
    status, report, _ = attempt(runs, current)
    assert status == "RollbackError: export_unsealed_generation"
    checks = report["checks"]
    assert isinstance(checks, list) and len(checks) == 1
    assert (
        checks[0].items()
        >= {
            "code": "export_unsealed_generation",
            "field": "source_run_id",
            "value": target,
            "passed": False,
            "evidence": "failed",
        }.items()
    )
    assert checks[0]["rule"] and checks[0]["suggestion"]
    assert runs.warehouse.current_run() == current


@pytest.mark.usefixtures("rollback_runs")
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_a_target_from_before_the_lake_returns_its_refusal_not_an_uncertain_switch(
    runs: Runs, database: Database
) -> None:
    """A generation published before marts moved to DuckLake has no catalog
    copy. The warehouse refuses it before switching, so the job says so, with
    the run, and leaves no intent; it never reports that the switch may have
    landed (ducklake-marts spec, D13)."""
    _, target, current = three_runs(runs)
    assert isinstance(runs.warehouse, DuckdbWarehouse)
    folder = runs.warehouse.marts / target
    mode = folder.stat().st_mode & 0o7777
    folder.chmod(mode | 0o200)
    (folder / CATALOG_COPY).unlink()
    folder.chmod(mode)
    status, report, _ = attempt(runs, current)
    assert status == "RollbackError: rollback_before_upgrade"
    (check,) = report["checks"]
    assert (
        check.items()
        >= {
            "code": "rollback_before_upgrade",
            "field": "source_run_id",
            "value": target,
            "passed": False,
            "evidence": "failed",
        }.items()
    )
    assert "Build and publish a new run" in check["suggestion"]
    assert runs.warehouse.current_run() == current
    assert intents_of(database, target) == 0
    assert pending(database) == []


@pytest.mark.usefixtures("rollback_runs")
def test_completed_rollback_cannot_undo_the_same_run_twice(runs: Runs) -> None:
    published = three_runs(runs)
    expected = published[-1]
    for status in ("passed", "failed"):
        request_id = records.request_job(
            runs.connection,
            "rollback",
            {"expected_run_id": expected},
            by="rollback_test",
            trigger="manual",
        )
        assert take_and_run(runs.connection, runs.project, GIT_SHA)
        row = runs.connection.execute(
            "select r.status,r.error,r.id::text from job_request j "
            "join run r on r.id=j.run_id where j.id=%s",
            (request_id,),
        ).fetchone()
        assert row is not None and row[0] == status, row
        assert runs.warehouse.current_run() == published[1]
        assert served_net_sales(runs.warehouse) == [Decimal(1), Decimal(1)]
        if status == "failed":
            assert row[1] == "RollbackError: rollback_run_changed"
            check = runs.connection.execute(
                "select detail->'result'->'checks'->0 from run_step "
                "where run_id=%s and name='result' and kind='ops'",
                (row[2],),
            ).fetchone()
            assert check is not None
            assert check[0]["code"] == "rollback_run_changed"
            assert check[0]["value"] == published[1]
            assert expected in check[0]["rule"]
            assert check[0]["suggestion"] == (
                f"Decide again, then pass --expect {published[1]} "
                "to undo the served run."
            )


@pytest.mark.parametrize(
    "shape",
    [
        "legacy_empty",
        "null",
        "older_run",
        "unknown_uuid",
        "forged_empty",
        "forged_null",
        "saved_forged_empty",
        "saved_forged_null",
    ],
)
@pytest.mark.usefixtures("rollback_runs")
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_refused_shapes(runs: Runs, shape: str) -> None:
    published = three_runs(runs)[1:]
    if "forged" in shape:
        assert take_build_lock(runs.connection, 0)
        if shape.startswith("saved_"):
            intent = runs.start("rollback")
            intent.record_step(
                "rollback_target",
                "ops",
                started_at=datetime.now(UTC),
                wall_ms=0,
                status="passed",
                detail={"current": published[1], "target": published[0]},
            )
            records.finish_run(
                runs.connection, intent.run_id, "failed", "synthetic lost switch"
            )
            assert take_build_lock(runs.connection, 0)
        forged = runs.start("noop")
        forged.record_step(
            "rollback",
            "rollback",
            started_at=datetime.now(UTC),
            wall_ms=0,
            status="passed",
            detail={},
        )
        records.finish_run(runs.connection, forged.run_id, "passed", None)
    arguments: dict[str, object] = {
        "legacy_empty": {},
        "null": {"expected_run_id": None},
        "older_run": {"expected_run_id": published[0]},
        "unknown_uuid": {"expected_run_id": "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"},
        "forged_empty": {},
        "forged_null": {"expected_run_id": None},
        "saved_forged_empty": {},
        "saved_forged_null": {"expected_run_id": None},
    }[shape]
    assert take_build_lock(runs.connection, 0)
    context = runs.start("rollback")
    context.args = arguments

    with pytest.raises(rollback.RollbackError, match=r"^rollback_run_changed$"):
        rollback.run(context)
    assert runs.warehouse.current_run() == published[1]
    assert served_net_sales(runs.warehouse) == [Decimal(2), Decimal(2)]
    assert runs.connection.execute(
        "select count(*) from run_step where run_id=%s "
        "and name in ('rollback','rollback_target')",
        (context.run_id,),
    ).fetchone() == (0,)


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_no_served_run_refuses_with_publish_suggestion(runs: Runs) -> None:
    check = assert_changed(attempt(runs, UNKNOWN_RUN), None)
    assert check["suggestion"] == (
        "No run is served. Publish a successful run and decide again."
    )
    assert runs.warehouse.current_run() is None
    assert runs.connection.execute(
        "select count(*) from run_step where name in ('rollback','rollback_target')"
    ).fetchone() == (0,)


@pytest.mark.parametrize("stamp", ["old", "null", "unknown", "ahead"])
@pytest.mark.usefixtures("rollback_runs")
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_rollback_state_table(runs: Runs, database: Database, stamp: str) -> None:
    a, b, c = three_runs(runs)
    ahead = records.start_run(
        runs.connection, job="noop", trigger="manual", git_sha=GIT_SHA
    )
    records.finish_run(runs.connection, ahead, "passed", None)
    stamp_value = {"old": a, "null": None, "unknown": UNKNOWN_RUN, "ahead": ahead}[
        stamp
    ]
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
        for expected in (UNKNOWN_RUN, stamp_value)
    ]
    rows.append(((b, a), c, c, "fresh"))
    with psycopg.connect(database.url("migrator"), autocommit=True) as admin:
        for intent, actual, expected, outcome in rows:
            admin.execute(
                "delete from run_step where kind='rollback' or name='rollback_target'"
            )
            assert take_build_lock(runs.connection, 0)
            setup = runs.start("noop")
            setup.warehouse.publish(
                c,
                export_models=frozenset(sync.model for sync in runs.project.syncs),
                manifest=read_run_manifest(setup, c),
            )
            if actual == b:
                setup.warehouse.rollback()
            records.finish_run(runs.connection, setup.run_id, "passed", None)
            admin.execute(
                "insert into run_step"
                "(run_id,name,kind,started_at,wall_ms,status,detail) "
                "values (%s,'rollback','rollback',clock_timestamp(),0,'passed',%s)",
                (ahead, Jsonb({"run_id": stamp_value})),
            )
            old_intent = save_intent(runs, *intent) if intent else None
            result = attempt(runs, expected)
            baseline = intent[0] if intent and actual == intent[1] else actual
            if outcome == "refused":
                check = assert_changed(result, baseline)
                assert runs.warehouse.current_run() == actual
                assert (
                    served_net_sales(runs.warehouse)
                    == [Decimal(1 if actual == b else 2)] * 2
                )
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
                assert runs.warehouse.current_run() == target
                assert (
                    served_net_sales(runs.warehouse)
                    == [Decimal(0 if target == a else 1)] * 2
                )
                saved = runs.connection.execute(
                    "select run_id::text from run_step "
                    "where name='rollback_target' order by id"
                ).fetchall()
                assert len(saved) == (
                    2 if old_intent and outcome in {"fresh", "retry"} else 1
                )
                if outcome == "retry":
                    assert saved == [(old_intent,), (result[2],)]
                    assert result[1]["items"][0]["values"]["outcome"] == "served"
                if outcome == "landed":
                    assert saved == [(old_intent,)]
                    assert result[1]["items"][0]["values"]["outcome"] == (
                        "already_served" if outcome == "landed" else "served"
                    )
                if old_intent and outcome == "fresh":
                    # A completed superseding rollback closes the older intent too.
                    following = attempt(runs, b)
                    assert following[0] == "passed"
                    assert runs.warehouse.current_run() == a
                    assert runs.connection.execute(
                        "select run_id::text from run_step "
                        "where name='rollback_target' order by id desc limit 1"
                    ).fetchone() == (following[2],)
        for intent in (None, (c, b)):
            admin.execute(
                "delete from run_step where kind='rollback' or name='rollback_target'"
            )
            if intent:
                save_intent(runs, *intent)
            clear_serving(runs.warehouse)
            for expected in (None, c, UNKNOWN_RUN, stamp_value):
                assert_changed(attempt(runs, expected), None)


@pytest.mark.usefixtures("rollback_runs")
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_open_intent_cannot_authorize_a_stale_or_forged_stamp(
    runs: Runs, database: Database
) -> None:
    _, b, c = three_runs(runs)
    with psycopg.connect(database.url("migrator")) as admin:
        admin.execute("delete from run_step where kind='publish' and run_id=%s", (c,))
    # Losing the prune lock after intent persistence is a real pre-switch failure.
    with psycopg.connect(database.url("migrator"), autocommit=True) as admin:
        admin.execute(
            "create function lose_rollback_lock() returns trigger language plpgsql "
            "as $$ begin if new.error='rollback_switch_uncertain: "
            "switch may have landed' then perform "
            "pg_advisory_unlock_all(); end if; return new; end $$"
        )
        admin.execute(
            "create trigger lose_rollback_lock after update on run "
            "for each row execute function lose_rollback_lock()"
        )
        try:
            first = attempt(runs, c)
        finally:
            admin.execute("drop trigger lose_rollback_lock on run")
            admin.execute("drop function lose_rollback_lock()")
        assert first[0] == "RollbackError: rollback_locks", first
        assert_changed(attempt(runs, b), c)
        admin.execute(
            "update run_step set detail=%s where kind='publish' and run_id=%s",
            (Jsonb({"run_id": UNKNOWN_RUN}), b),
        )
        admin.execute(
            "insert into run_step"
            "(run_id,name,kind,started_at,wall_ms,status,detail) "
            "values (%s,'rollback','rollback',clock_timestamp(),0,'passed',%s)",
            (b, Jsonb({"run_id": UNKNOWN_RUN})),
        )
        save_intent(runs, c, b)
        assert_changed(attempt(runs, UNKNOWN_RUN), c)
        assert runs.warehouse.current_run() == c
        assert served_net_sales(runs.warehouse) == [Decimal(2)] * 2


@pytest.mark.usefixtures("rollback_runs")
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_unrecorded_publish_supersedes_an_open_intent(runs: Runs) -> None:
    a, b, c = three_runs(runs)
    assert take_build_lock(runs.connection, 0)
    setup = runs.start("noop")
    assert setup.warehouse.rollback() == b
    records.finish_run(runs.connection, setup.run_id, "passed", None)
    save_intent(runs, b, a)
    assert take_build_lock(runs.connection, 0)
    setup = runs.start("noop")
    setup.warehouse.publish(
        c,
        export_models=frozenset(sync.model for sync in runs.project.syncs),
        manifest=read_run_manifest(setup, c),
    )
    records.finish_run(runs.connection, setup.run_id, "passed", None)
    assert_changed(attempt(runs, b), c)
    assert_changed(attempt(runs, a), c)
    assert attempt(runs, c)[0] == "passed"
    assert runs.warehouse.current_run() == b
    following = attempt(runs, b)
    assert following[0] == "passed"
    assert runs.warehouse.current_run() == a
    assert runs.connection.execute(
        "select run_id::text from run_step "
        "where name='rollback_target' order by id desc limit 1"
    ).fetchone() == (following[2],)
    assert served_net_sales(runs.warehouse) == [Decimal(0)] * 2


@pytest.mark.usefixtures("rollback_runs")
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_double_lost_record_confirms_once(runs: Runs, database: Database) -> None:
    _, b, c = three_runs(runs)
    with psycopg.connect(database.url("migrator")) as admin:
        admin.execute("delete from run_step where kind='publish' and run_id=%s", (c,))
    with psycopg.connect(database.url("migrator"), autocommit=True) as admin:
        admin.execute(
            "create function refuse_rollback_record() returns trigger language plpgsql "
            "as $$ begin if new.kind='rollback' then raise exception "
            "'synthetic lost record'; end if; return new; end $$"
        )
        admin.execute(
            "create trigger refuse_rollback_record before insert on run_step "
            "for each row execute function refuse_rollback_record()"
        )
        try:
            first = attempt(runs, c)
        finally:
            admin.execute("drop trigger refuse_rollback_record on run_step")
            admin.execute("drop function refuse_rollback_record()")
        assert first[0] == f"RollbackError: {records.ROLLBACK_SWITCH_UNCERTAIN}", first
    check = assert_changed(attempt(runs, b), c)
    assert f"--expect {c}" in str(check["suggestion"])
    assert attempt(runs, c)[0] == "passed"
    assert_changed(attempt(runs, c), b)
    assert runs.warehouse.current_run() == b
    assert served_net_sales(runs.warehouse) == [Decimal(1)] * 2


@pytest.mark.usefixtures("rollback_runs")
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
@pytest.mark.parametrize("left", ["switch_and_intent", "switch", "intent"])
def test_a_saved_target_never_publishes_over_an_unrecorded_rollback(
    runs: Runs, database: Database, monkeypatch: pytest.MonkeyPatch, left: str
) -> None:
    """The switch landed and its record was lost, so the last record still names
    the publish the person rolled back. Either trace is enough to refuse: the
    warehouse serves another run than the record names, or an intent is later
    than the record while the warehouse still serves that run."""
    _, b, c = three_runs(runs)
    assert runs.warehouse.current_run() == c
    # The run is stopped where it would start to load, and says how far it got.
    monkeypatch.setattr(records_refresh, "record_type", lambda *_: "budget")
    monkeypatch.setattr(load, "refuse_unless_complete", lambda *_, **__: None)

    def reached(*_: object) -> None:
        raise AssertionError("the refresh began to load")

    monkeypatch.setattr(load, "load_records", reached)

    def refresh() -> None:
        assert take_build_lock(runs.connection, 0)
        context = runs.start(records_refresh.JOB)
        try:
            records_refresh.run(context)
        finally:
            records.finish_run(runs.connection, context.run_id, "failed", "stopped")

    with pytest.raises(AssertionError, match="began to load"):
        refresh()
    with psycopg.connect(database.url("migrator"), autocommit=True) as admin:
        if left == "intent":
            admin.execute(
                "insert into publish_intent (run_id, requested_at) values (%s, %s)",
                (b, datetime.now(UTC)),
            )
        else:
            admin.execute(
                "create function refuse_rollback_record() returns trigger "
                "language plpgsql as $$ begin if new.kind='rollback' then "
                "raise exception 'synthetic lost record'; end if; return new; end $$"
            )
            admin.execute(
                "create trigger refuse_rollback_record before insert on run_step "
                "for each row execute function refuse_rollback_record()"
            )
            try:
                lost = attempt(runs, c)
            finally:
                admin.execute("drop trigger refuse_rollback_record on run_step")
                admin.execute("drop function refuse_rollback_record()")
            uncertain = f"RollbackError: {records.ROLLBACK_SWITCH_UNCERTAIN}"
            assert lost[0] == uncertain, lost
        if left == "switch":
            admin.execute("delete from publish_intent")
    served = c if left == "intent" else b
    assert runs.warehouse.current_run() == served
    with pytest.raises(ValueError, match="the next chain that loads serves the save"):
        refresh()
    assert runs.warehouse.current_run() == served


def save_a_target(runs: Runs, monkeypatch: pytest.MonkeyPatch, value: str) -> str:
    """A records_refresh that serves value. The fixture has no record type, so
    its load is left out and its build is the project's own."""
    set_net_sales(runs.project, value)
    build = transform.run

    def whole(context: JobContext) -> None:
        context.args = {}
        build(context)

    with monkeypatch.context() as patched:
        patched.setattr(records_refresh, "record_type", lambda *_: "budget")
        patched.setattr(load, "refuse_unless_complete", lambda *_, **__: None)
        patched.setattr(load, "load_records", lambda *_: None)
        patched.setattr(transform, "run", whole)
        patched.setattr(policy_tag_lineage, "run", lambda *_: None)
        assert take_build_lock(runs.connection, 0)
        context = runs.start(records_refresh.JOB)
        records_refresh.run(context)
    records.finish_run(runs.connection, context.run_id, "passed", None)
    assert runs.warehouse.current_run() == context.run_id
    assert served_net_sales(runs.warehouse) == [Decimal(value)] * 2
    return context.run_id


@pytest.mark.usefixtures("rollback_runs")
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
@pytest.mark.parametrize("saves", [1, 3])
def test_a_rollback_undoes_a_chain_and_the_targets_saved_after_it(
    runs: Runs, monkeypatch: pytest.MonkeyPatch, saves: int
) -> None:
    """A saved target's generation is the last chain's with new targets, so it
    takes that chain's place among the kept runs, whatever number is saved."""
    _, good, _undone = three_runs(runs)
    for value in range(5, 5 + saves):
        latest = save_a_target(runs, monkeypatch, str(value))
    assert attempt(runs, latest)[0] == "passed"
    assert runs.warehouse.current_run() == good
    assert served_net_sales(runs.warehouse) == [Decimal(1)] * 2
    # Its manifest was kept too, which the next build of part of it reads.
    assert read_run_manifest(runs.start("noop"), good)["nodes"]


@pytest.mark.usefixtures("rollback_runs")
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_a_rollback_keeps_the_targets_saved_before_the_chain_it_undoes(
    runs: Runs, monkeypatch: pytest.MonkeyPatch
) -> None:
    three_runs(runs)
    saved = save_a_target(runs, monkeypatch, "5")
    chain = build_run(runs, "9")
    assert attempt(runs, chain)[0] == "passed"
    assert runs.warehouse.current_run() == saved
    assert served_net_sales(runs.warehouse) == [Decimal(5)] * 2


@pytest.mark.usefixtures("rollback_runs")
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_a_saved_target_never_builds_on_rows_a_failed_build_left(
    runs: Runs, database: Database, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The worker asks for no run after a failed build. One asked for before it,
    which starts after it, refuses too."""
    _, _, served = three_runs(runs)
    chain = runs.start("chain")
    for name, status in (("dbt select", "passed"), ("dbt build", "failed")):
        chain.record_step(
            name,
            "dbt_build",
            started_at=datetime.now(UTC),
            wall_ms=0,
            status=status,
            detail={"building": []},
        )
    records.finish_run(runs.connection, chain.run_id, "failed", "dbt failed")
    with psycopg.connect(database.url("migrator"), autocommit=True) as admin:
        admin.execute(
            "insert into record_publish_change"
            "(type,version,changed_at,requested_version,served_version) "
            "values ('budget',3,now(),3,2) on conflict (type) do update set "
            "version=3,requested_version=3,served_version=2"
        )
    with pytest.raises(ValueError, match="the next good chain serves the save"):
        save_a_target(runs, monkeypatch, "5")
    # It answered nothing, so the save is asked for again after that chain.
    assert runs.connection.execute(
        "select requested_version from record_publish_change where type='budget'"
    ).fetchone() == (2,)
    assert runs.warehouse.current_run() == served


@pytest.mark.usefixtures("rollback_runs")
def test_publish_inside_target_selection_is_refused(
    runs: Runs, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, b, c = three_runs(runs)
    assert take_build_lock(runs.connection, 0)
    setup = runs.start("noop")
    assert setup.warehouse.rollback() == b
    records.finish_run(runs.connection, setup.run_id, "passed", None)
    warehouse_type = type(runs.warehouse)
    select_target = warehouse_type.rollback_target

    def publish_before_selection(warehouse: Warehouse) -> tuple[str, str]:
        warehouse.publish(
            c,
            export_models=frozenset(sync.model for sync in runs.project.syncs),
            manifest=read_run_manifest(setup, c),
        )
        return select_target(warehouse)

    monkeypatch.setattr(warehouse_type, "rollback_target", publish_before_selection)
    result = attempt(runs, b)
    check = assert_changed(result, c)
    assert check["suggestion"] == (
        f"Decide again, then pass --expect {c} to undo the served run."
    )
    assert runs.warehouse.current_run() == c
    assert served_net_sales(runs.warehouse) == [Decimal(2)] * 2
    assert runs.connection.execute(
        "select count(*) from run_step where run_id=%s "
        "and name in ('rollback','rollback_target')",
        (result[2],),
    ).fetchone() == (0,)


@pytest.mark.usefixtures("rollback_runs")
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_absent_warehouse_error_stays_unavailable(
    runs: Runs, monkeypatch: pytest.MonkeyPatch
) -> None:
    published = three_runs(runs)[-1]
    clear_serving(runs.warehouse)
    warehouse_type = type(runs.warehouse)
    read_current = warehouse_type.current_run

    def absent_raises(warehouse: Warehouse) -> str | None:
        current = read_current(warehouse)
        if current is None:
            raise WarehouseError("rollback_unavailable")
        return current

    with monkeypatch.context() as fault:
        fault.setattr(warehouse_type, "current_run", absent_raises)
        result = attempt(runs, published)
    assert result[0] == "RollbackError: rollback_unavailable", result
    assert runs.warehouse.current_run() is None
    assert runs.connection.execute(
        "select count(*) from run_step where run_id=%s",
        (result[2],),
    ).fetchone() == (0,)


@pytest.mark.parametrize("bench_stamp", [False, True])
@pytest.mark.usefixtures("rollback_runs")
def test_physical_publishes_need_no_recorded_stamp(
    runs: Runs, database: Database, bench_stamp: bool
) -> None:
    a, b, _ = three_runs(runs)
    with psycopg.connect(database.url("migrator")) as admin:
        admin.execute("delete from run_step where kind='publish'")
    clear_serving(runs.warehouse)
    context = runs.start("noop")
    for run_id in (a, b):
        runs.warehouse.publish(
            run_id,
            export_models=frozenset(sync.model for sync in runs.project.syncs),
            manifest=read_run_manifest(context, run_id),
        )
    records.finish_run(runs.connection, context.run_id, "passed", None)
    if bench_stamp:
        stamp = records.start_run(
            runs.connection,
            job="bench",
            trigger="bench",
            git_sha=GIT_SHA,
            scale=Decimal(1),
        )
        runs.connection.execute(
            "insert into run_step(run_id,name,kind,started_at,wall_ms,status) "
            "values (%s,'publish','publish',clock_timestamp(),0,'passed')",
            (stamp,),
        )
        records.finish_run(runs.connection, stamp, "passed", None)
    assert_changed(attempt(runs, UNKNOWN_RUN), b)
    result = attempt(runs, b)
    assert result[0] == "passed", result
    assert result[1]["items"][0]["values"] == {"run_id": a, "outcome": "served"}
    assert runs.warehouse.current_run() == a
    assert served_net_sales(runs.warehouse) == [Decimal(0)] * 2
    assert_changed(attempt(runs, b), a)


@pytest.mark.parametrize("forgery", ["unknown_target", "skipped_target", "equal_pair"])
@pytest.mark.usefixtures("rollback_runs")
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_unlanded_forged_intent_takes_the_real_previous_run(
    runs: Runs, forgery: str
) -> None:
    a, b, c = three_runs(runs)
    if forgery == "equal_pair":
        assert take_build_lock(runs.connection, 0)
        setup = runs.start("noop")
        setup.warehouse.rollback(expected=(c, b))
        records.finish_run(runs.connection, setup.run_id, "passed", None)
    current, forged_target, previous = {
        "unknown_target": (c, UNKNOWN_RUN, b),
        "skipped_target": (c, a, b),
        "equal_pair": (b, b, a),
    }[forgery]
    old = save_intent(runs, current, forged_target)
    result = attempt(runs, current)
    assert result[0] == "passed", result
    assert result[1]["items"][0]["values"] == {"run_id": previous, "outcome": "served"}
    assert runs.connection.execute(
        "select run_id::text,detail from run_step "
        "where name='rollback_target' order by id"
    ).fetchall() == [
        (old, {"current": current, "target": forged_target}),
        (result[2], {"current": current, "target": previous}),
    ]
    assert runs.warehouse.current_run() == previous
    assert served_net_sales(runs.warehouse) == [Decimal(0 if previous == a else 1)] * 2
    assert_changed(attempt(runs, current), previous)


@pytest.mark.parametrize("trigger", ["bench", "manual"])
@pytest.mark.usefixtures("rollback_runs")
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_only_live_completion_closes_a_landed_intent(runs: Runs, trigger: str) -> None:
    a, b, c = three_runs(runs)
    intent = save_intent(runs, c, b)
    assert take_build_lock(runs.connection, 0)
    setup = runs.start("noop")
    setup.warehouse.rollback(expected=(c, b))
    records.finish_run(runs.connection, setup.run_id, "passed", None)
    forged = records.start_run(
        runs.connection,
        job="bench" if trigger == "bench" else "noop",
        trigger=trigger,
        git_sha=GIT_SHA,
        scale=Decimal(1) if trigger == "bench" else None,
    )
    runs.connection.execute(
        "insert into run_step(run_id,name,kind,started_at,wall_ms,status,detail) "
        "values (%s,'rollback','rollback',clock_timestamp(),0,'passed',%s)",
        (forged, Jsonb({"run_id": UNKNOWN_RUN})),
    )
    records.finish_run(runs.connection, forged, "passed", None)
    if trigger == "bench":
        assert_changed(attempt(runs, b), c)
        assert runs.warehouse.current_run() == b
        assert served_net_sales(runs.warehouse) == [Decimal(1)] * 2
        confirmed = attempt(runs, c)
        assert confirmed[0] == "passed", confirmed
        assert confirmed[1]["items"][0]["values"]["outcome"] == "already_served"
        assert runs.connection.execute(
            "select run_id::text from run_step where name='rollback_target'"
        ).fetchall() == [(intent,)]
        assert_changed(attempt(runs, c), b)
    else:
        # A forged live completion closes intent; the caller still names what moves.
        result = attempt(runs, b)
        assert result[0] == "passed", result
        assert result[1]["items"][0]["values"] == {"run_id": a, "outcome": "served"}
        assert runs.warehouse.current_run() == a
        assert served_net_sales(runs.warehouse) == [Decimal(0)] * 2


@pytest.mark.usefixtures("rollback_runs")
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_recorded_publish_clears_a_malformed_intent(
    runs: Runs, database: Database
) -> None:
    a, b, _ = three_runs(runs)
    assert take_build_lock(runs.connection, 0)
    setup = runs.start("noop")
    assert setup.warehouse.rollback() == b
    records.finish_run(runs.connection, setup.run_id, "passed", None)
    malformed = save_intent(runs, b, a)
    with psycopg.connect(database.url("migrator"), autocommit=True) as admin:
        admin.execute(
            "update run_step set detail=%s where run_id=%s and name='rollback_target'",
            (Jsonb({}), malformed),
        )
    assert attempt(runs, b)[0] == "RollbackError: rollback_intent"
    assert runs.warehouse.current_run() == b
    assert served_net_sales(runs.warehouse) == [Decimal(1)] * 2
    c = build_run(runs, "2")
    result = attempt(runs, c)
    assert result[0] == "passed", result
    assert result[1]["items"][0]["values"] == {"run_id": b, "outcome": "served"}
    assert runs.warehouse.current_run() == b


# The runs whose switch may have landed before the ledger recorded it, as
# apps/api/src/services/lineage-flags.ts RUNS_IN_FORCE reads the pending ones.
PENDING = """select i.run_id::text from publish_intent i join run r on r.id=i.run_id
    where r.trigger <> 'bench' and i.requested_at > coalesce((select max(s.started_at)
      from run_step s join run sr on sr.id=s.run_id where sr.trigger <> 'bench'
        and s.status='passed' and s.kind in ('publish','rollback')), '-infinity')
    order by i.requested_at, i.run_id"""


def pending(database: Database) -> list[str]:
    with psycopg.connect(database.url("migrator")) as db:
        return [str(row[0]) for row in db.execute(PENDING).fetchall()]


def intents_of(database: Database, run: str) -> int:
    with psycopg.connect(database.url("migrator")) as db:
        row = db.execute(
            "select count(*) from publish_intent where run_id::text=%s", (run,)
        ).fetchone()
    return int(row[0]) if row else 0


@pytest.mark.parametrize("record_fails", [False, True])
@pytest.mark.usefixtures("rollback_runs")
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_rollback_records_its_intent_before_the_switch_and_resolves_it(
    runs: Runs,
    database: Database,
    monkeypatch: pytest.MonkeyPatch,
    record_fails: bool,
) -> None:
    """Round 6 general L4: the rollback writes its target's intent before the
    warehouse switches, with the rollback step's own started_at, so a passed
    step resolves it; a record that fails after the switch leaves it pending."""
    _, target, current = three_runs(runs)
    warehouse_type = type(runs.warehouse)
    switch = warehouse_type.rollback
    seen: list[list[str]] = []

    def observe(warehouse: Warehouse, **kwargs: object) -> str:
        seen.append(pending(database))
        return switch(warehouse, **kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr(warehouse_type, "rollback", observe)
    if record_fails:
        from metrics_book_runner.context import JobContext

        record = JobContext.record_step

        def refuse(context: JobContext, name: str, *args: object, **kw: object) -> None:
            if name == "rollback":
                raise OSError("rollback record unavailable")
            record(context, name, *args, **kw)  # type: ignore[arg-type]

        monkeypatch.setattr(JobContext, "record_step", refuse)
    result = attempt(runs, current)
    assert seen == [[target]]
    assert runs.warehouse.current_run() == target
    if record_fails:
        assert result[0] != "passed"
        assert pending(database) == [target]
        return
    assert result[0] == "passed", result
    assert pending(database) == []
    with psycopg.connect(database.url("migrator")) as db:
        assert db.execute(
            "select i.requested_at = s.started_at from publish_intent i "
            "join run_step s on s.kind='rollback' and s.status='passed' "
            "and s.run_id::text=%s where i.run_id::text=%s",
            (result[2], target),
        ).fetchall() == [(True,)]


@pytest.mark.parametrize("ledger", ["unrecorded", "missing"])
@pytest.mark.usefixtures("rollback_runs")
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_rollback_to_a_target_with_no_lineage_record_is_refused_before_any_switch(
    runs: Runs, database: Database, ledger: str
) -> None:
    """Round 6 security L1 and general L2: in a project that declares a tag,
    a target the policy_tag_lineage step never recorded, or one the run
    ledger lost, would refuse every data exit once served. The rollback
    refuses it before writing an intent or switching."""
    _, target, current = three_runs(runs)
    with psycopg.connect(database.url("migrator"), autocommit=True) as admin:
        # The served run's record declares a tag; the target has none.
        admin.execute(
            "insert into policy_tag_lineage (run_id, declares_tags, flagged) "
            "values (%s, true, 0)",
            (current,),
        )
        if ledger == "missing":
            # The generation outlived its run row, as after an app database
            # restore to an older backup.
            admin.execute("delete from run where id::text=%s", (target,))
    status, report, _ = attempt(runs, current)
    assert status == "RollbackError: policy_tags.rollback_unrecorded"
    checks = report["checks"]
    assert isinstance(checks, list) and len(checks) == 1
    assert (
        checks[0].items()
        >= {
            "code": "policy_tags.rollback_unrecorded",
            "field": "target_run_id",
            "value": target,
            "passed": False,
        }.items()
    )
    assert runs.warehouse.current_run() == current
    assert intents_of(database, target) == 0
    assert pending(database) == []


@pytest.mark.usefixtures("rollback_runs")
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_a_declared_policy_tag_alone_refuses_an_unrecorded_target(
    runs: Runs, database: Database
) -> None:
    """A policy tag in the catalog is enough: with no lineage record saying a
    column declares one, the api still refuses an unrecorded run, so the
    rollback refuses it before writing an intent or switching."""
    _, target, current = three_runs(runs)
    with psycopg.connect(database.url("migrator"), autocommit=True) as admin:
        tag = {
            "name": "alone",
            "mask": "deny",
            "aggregates": "deny",
            "description": "alone",
            "applies_when": "alone",
            "examples": [],
        }
        admin.execute(
            "insert into catalog_node (id, kind, layer, name, attrs) "
            "values ('policy_tag:alone', 'policy_tag', 'semantic', 'alone', %s)",
            (Jsonb(tag),),
        )
        admin.execute("update policy_tag_lineage set declares_tags = false")
        assert admin.execute(
            "select count(*) from policy_tag_lineage where run_id::text = %s",
            (target,),
        ).fetchone() == (0,)
    status, report, _ = attempt(runs, current)
    assert status == "RollbackError: policy_tags.rollback_unrecorded"
    checks = report["checks"]
    assert isinstance(checks, list) and len(checks) == 1
    assert checks[0]["value"] == target
    # The lineage refusal, not the run ledger's: both carry the same code.
    assert "policy_tag_lineage" in checks[0]["rule"]
    assert runs.warehouse.current_run() == current
    assert intents_of(database, target) == 0
    assert pending(database) == []


@pytest.mark.usefixtures("rollback_runs")
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_a_tagless_rollback_to_a_target_the_ledger_lacks_is_refused_with_a_check(
    runs: Runs, database: Database
) -> None:
    """Round 7 general L3: in a project that declares no tag, a target the
    run ledger lacks, as after an app database restore to an older backup,
    cannot record its intent. The rollback refuses it before any switch with
    the stable code, a rule and a suggestion, not a bare rollback_failed."""
    _, target, current = three_runs(runs)
    with psycopg.connect(database.url("migrator"), autocommit=True) as admin:
        admin.execute("delete from catalog_node where kind = 'policy_tag'")
        admin.execute("update policy_tag_lineage set declares_tags = false")
        admin.execute("delete from run where id::text=%s", (target,))
    status, report, _ = attempt(runs, current)
    assert status == "RollbackError: policy_tags.rollback_unrecorded"
    checks = report["checks"]
    assert isinstance(checks, list) and len(checks) == 1
    check = checks[0]
    assert (
        check.items()
        >= {
            "code": "policy_tags.rollback_unrecorded",
            "field": "target_run_id",
            "value": target,
            "passed": False,
        }.items()
    )
    assert "run ledger" in check["rule"]
    assert "mb run chain" in check["suggestion"]
    assert runs.warehouse.current_run() == current
    assert pending(database) == []


@pytest.mark.usefixtures("rollback_runs")
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_a_rollback_the_warehouse_refuses_without_switching_clears_its_intent(
    runs: Runs, database: Database
) -> None:
    """Round 6 general L2: a refused rollback that never switched leaves no
    pending intent behind, so data exits do not stay refused until the next
    run."""
    _, target, current = three_runs(runs)
    assert isinstance(runs.warehouse, DuckdbWarehouse)
    (runs.warehouse.marts / target).chmod(0o2770)
    status, _, _ = attempt(runs, current)
    assert status == "RollbackError: export_unsealed_generation"
    assert runs.warehouse.current_run() == current
    assert intents_of(database, target) == 0
    assert pending(database) == []


@pytest.mark.usefixtures("rollback_runs")
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_a_rollback_whose_copy_fails_before_the_switch_clears_its_intent(
    runs: Runs, database: Database, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#565: a failed copy is a plain WarehouseError, not a refusal. It never
    switched, so it leaves no pending intent behind."""
    _, target, current = three_runs(runs)

    def fail(warehouse: Warehouse, **kwargs: object) -> str:
        raise copy_refusal("export_disk_full", "copy_bytes", 1)

    monkeypatch.setattr(type(runs.warehouse), "rollback", fail)
    status, _, _ = attempt(runs, current)
    # It never switched, so it failed: it cannot have landed.
    assert status == "RollbackError: rollback_failed", status
    assert runs.warehouse.current_run() == current
    assert intents_of(database, target) == 0
    assert pending(database) == []


# What BigQuery's driver raises for a view job past its deadline.
QUERY_TIMED_OUT = WarehouseRefusal(
    "warehouse_query_timeout",
    field="warehouse.settings.job_timeout_seconds",
    value=300,
    rule="The warehouse query exceeded its deadline.",
    suggestion="Narrow the query or raise job_timeout_seconds.",
)


@pytest.mark.parametrize(
    "failure",
    [
        SwitchOutcomeUnknownError("prune_locks"),
        SwitchOutcomeUnknownError(
            "switch_outcome_unknown: OSError",
            field="served_run",
            rule="A switch that failed part way may have landed.",
            suggestion="Read the served run before another switch.",
        ),
    ],
    ids=["lock_lost", "write_failed"],
)
@pytest.mark.usefixtures("rollback_runs")
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_a_rollback_that_failed_part_way_through_its_switch_keeps_its_intent(
    runs: Runs,
    database: Database,
    monkeypatch: pytest.MonkeyPatch,
    failure: SwitchOutcomeUnknownError,
) -> None:
    """A switch that failed part way can serve the target while the warehouse
    still reports the current run. Its intent stays pending."""
    _, target, current = three_runs(runs)

    def fail(warehouse: Warehouse, **kwargs: object) -> str:
        raise failure

    monkeypatch.setattr(type(runs.warehouse), "rollback", fail)
    status, _, _ = attempt(runs, current)
    assert status == f"RollbackError: {records.ROLLBACK_SWITCH_UNCERTAIN}", status
    assert runs.warehouse.current_run() == current
    assert intents_of(database, target) == 1
    assert pending(database) == [target]


@pytest.mark.usefixtures("rollback_runs")
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_a_rollback_refused_before_its_switch_never_says_it_may_have_landed(
    runs: Runs, database: Database, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, target, current = three_runs(runs)

    def refuse(warehouse: Warehouse, **kwargs: object) -> str:
        raise QUERY_TIMED_OUT

    monkeypatch.setattr(type(runs.warehouse), "rollback", refuse)
    status, _, _ = attempt(runs, current)
    assert status == "RollbackError: rollback_failed", status
    assert runs.warehouse.current_run() == current
    assert intents_of(database, target) == 0


@pytest.mark.usefixtures("rollback_runs")
@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_a_lock_lost_after_a_cleared_refusal_is_reported_as_a_lost_lock(
    runs: Runs, database: Database, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The refusal's result confirms the locks again. The intent is cleared by
    then, so nothing switched and nothing may have landed."""
    _, target, current = three_runs(runs)
    assert isinstance(runs.warehouse, DuckdbWarehouse)
    (runs.warehouse.marts / target).chmod(0o2770)
    abandon = rollback.abandon_unless_switched
    cleared: list[bool] = []

    def then_lose_the_lock(context: JobContext, *rest: Any) -> bool:
        cleared.append(abandon(context, *rest))
        context.connection.execute("select pg_advisory_unlock_all()")
        return cleared[-1]

    monkeypatch.setattr(rollback, "abandon_unless_switched", then_lose_the_lock)
    status, _, _ = attempt(runs, current)
    assert cleared == [True]
    assert status == str(LockLost("result")), status
    assert runs.warehouse.current_run() == current
    assert intents_of(database, target) == 0
