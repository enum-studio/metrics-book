"""Exercise every remaining lock boundary with real Postgres lock loss."""

import uuid
from datetime import UTC, datetime

import psycopg
import pytest
from bigquery_support import CONFIG, EffectDriver, EmulatedWarehouse, build, manifest
from bigquery_support import emulator as emulator
from google.cloud.bigquery import Client
from testkit.postgres import Database
from warehouses_support import recorded_run

from metrics_book_runner import records
from metrics_book_runner.context import JobContext
from metrics_book_runner.jobs.publish import publish_built
from metrics_book_runner.lock import take_build_lock
from metrics_book_runner.warehouses import WarehouseError, cloud_sql
from metrics_book_runner.warehouses.bigquery import OWNER_VARIABLE
from metrics_book_runner.warehouses.run_schemas import replay_publications, run_schema


def test_no_extra_view_cannot_hide_lost_lock_before_marker(
    context: JobContext,
    database: Database,
    emulator: Client,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    stale = EmulatedWarehouse(CONFIG, emulator)
    context._warehouse = stale
    assert context.warehouse is stale
    old = recorded_run(context)
    stale_run, next_run = [str(uuid.uuid4()) for _ in range(2)]
    build(stale, old, 1, "fct")
    publish_built(context, old, empty=False, manifest=manifest("fct"))
    build(stale, stale_run, 2, "fct")
    build(stale, next_run, 3, "fct")
    driver = stale._driver(OWNER_VARIABLE)
    query = driver.query
    interleaved = False

    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
        next_holder = EmulatedWarehouse(CONFIG, emulator)
        next_context = JobContext(
            connection=connection,
            run_id=records.start_run(
                connection, job="noop", trigger="manual", git_sha=context.git_sha
            ),
            project=context.project,
            warehouse=next_holder,
            git_sha=context.git_sha,
            args={},
            secret_values=(),
        )
        assert next_context.warehouse is next_holder

        def land_stale_view(sql: str, parameters: tuple = ()) -> list[tuple]:
            nonlocal interleaved
            if not sql.startswith("create or replace view"):
                return query(sql, parameters)
            interleaved = True
            context.connection.execute("select pg_advisory_unlock_all()")
            assert take_build_lock(connection, 0)
            next_holder.publish(next_run, export_models=(), manifest=manifest("fct"))
            next_context.record_step(
                "publish",
                "publish",
                started_at=datetime.now(UTC),
                wall_ms=0,
                status="passed",
                detail={"run_id": next_run, "marts": ["fct"], "empty": False},
            )
            result = query(sql, parameters)
            next_holder.retain(next_run)
            assert not driver.dataset_exists(run_schema(stale_run))
            return result

        monkeypatch.setattr(driver, "query", land_stale_view)
        monkeypatch.setattr(stale, "_driver", lambda variable: driver)
        with pytest.raises(WarehouseError, match=r"^prune_locks$"):
            stale.publish(stale_run, export_models=(), manifest=manifest("fct"))
        assert interleaved
        assert next_holder.current_run() == next_run
        assert [r.run_id for r in replay_publications(connection)] == [next_run, old]
        later = recorded_run(next_context)
        build(next_holder, later, 4, "fct")
        publish_built(next_context, later, empty=False, manifest=manifest("fct"))
        assert next_holder.rollback_target() == (later, next_run)
        assert driver.query(cloud_sql.bigquery_read("marts", "fct")) == [(4,)]


def test_unbound_writer_refuses_before_granting_reader(
    emulator: Client, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book_runner.warehouses.bigquery import BigQueryWarehouse

    run_id = str(uuid.uuid4())
    helper = EmulatedWarehouse(CONFIG, emulator)
    build(helper, run_id, 1, "fct")
    driver = helper._driver(OWNER_VARIABLE)
    warehouse = BigQueryWarehouse(CONFIG)
    monkeypatch.setattr(warehouse, "_driver", lambda variable: driver)
    grants = []
    grant = driver.grant_reader

    def record_grant(dataset: str, member: str | None) -> None:
        grants.append((dataset, member))
        grant(dataset, member)

    monkeypatch.setattr(driver, "grant_reader", record_grant)
    with pytest.raises(WarehouseError, match=r"^prune_locks$"):
        warehouse.publish(run_id, export_models=(), manifest=manifest("fct"))
    assert grants == []


def test_lost_lock_cannot_restore_a_revoked_reader(
    context: JobContext, emulator: Client, monkeypatch: pytest.MonkeyPatch
) -> None:
    warehouse = EmulatedWarehouse(CONFIG, emulator)
    context._warehouse = warehouse
    assert context.warehouse is warehouse
    run_id = str(uuid.uuid4())
    build(warehouse, run_id, 1, "fct")
    driver = warehouse._driver(OWNER_VARIABLE)
    effect = EffectDriver(
        driver,
        "marts",
        lambda: context.connection.execute("select pg_advisory_unlock_all()"),
        method="create_dataset",
    )
    monkeypatch.setattr(warehouse, "_driver", lambda variable: effect)
    with pytest.raises(WarehouseError, match=r"^prune_locks$"):
        warehouse.publish(run_id, export_models=(), manifest=manifest("fct"))
    assert effect.applied
    assert effect.writes_after_effect == []


@pytest.mark.parametrize("operation", ["publish", "rollback", "recovery"])
@pytest.mark.parametrize("boundary", ["switch", "view_drop", "dataset_drop"])
def test_remaining_boundaries_refuse_a_stale_writer(
    context: JobContext,
    emulator: Client,
    monkeypatch: pytest.MonkeyPatch,
    operation: str,
    boundary: str,
) -> None:
    warehouse = EmulatedWarehouse(CONFIG, emulator)
    context._warehouse = warehouse
    assert context.warehouse is warehouse
    a, b = [recorded_run(context) for _ in range(2)]
    c, orphan = [str(uuid.uuid4()) for _ in range(2)]
    build(warehouse, a, 1, "fct")
    publish_built(context, a, empty=False, manifest=manifest("fct"))
    build(warehouse, b, 2, "fct", "extra")
    publish_built(context, b, empty=False, manifest=manifest("fct", "extra"))
    build(warehouse, c, 3, "fct")
    build(warehouse, orphan, 99, "fct")
    driver = warehouse._driver(OWNER_VARIABLE)
    if operation == "recovery":
        driver.query(cloud_sql.bigquery_view(run_schema(c), "fct", "marts"))

    def lose_locks() -> None:
        context.connection.execute("select pg_advisory_unlock_all()")

    method, prefix = {
        "switch": (
            "authorize_dataset",
            run_schema(a if operation == "rollback" else c),
        ),
        "view_drop": ("query", "create or replace view"),
        "dataset_drop": ("dataset_owned", run_schema(orphan)),
    }[boundary]
    effect = EffectDriver(driver, prefix, lose_locks, method=method)
    before = replay_publications(context.connection)
    with monkeypatch.context() as patch:
        patch.setattr(warehouse, "_driver", lambda variable: effect)
        with pytest.raises(WarehouseError, match=r"^prune_locks$"):
            if boundary == "dataset_drop":
                warehouse.retain(b)
            elif operation == "rollback":
                warehouse.rollback(expected=(b, a))
            else:
                warehouse.publish(c, export_models=(), manifest=manifest("fct"))
    assert effect.applied
    assert effect.writes_after_effect == []
    assert driver.dataset_exists(run_schema(orphan))
    assert warehouse.current_run() == b
    assert replay_publications(context.connection) == before
