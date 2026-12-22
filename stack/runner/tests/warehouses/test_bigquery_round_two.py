"""Retain the emulator limits and recovery cases that remain in slim publish."""

import uuid

import pytest
from bigquery_support import CONFIG, EmulatedWarehouse, FailingDriver, build, manifest
from bigquery_support import emulator as emulator
from google.api_core.exceptions import ServiceUnavailable
from google.cloud.bigquery import Client, SchemaField, Table
from warehouses_support import recorded_run

from metrics_book_runner.context import JobContext
from metrics_book_runner.jobs.publish import publish_built
from metrics_book_runner.warehouses import (
    SwitchOutcomeUnknownError,
    WarehouseError,
    cloud_sql,
)
from metrics_book_runner.warehouses.bigquery import OWNER_VARIABLE, GoogleBigQueryDriver
from metrics_book_runner.warehouses.run_schemas import run_schema


@pytest.mark.parametrize("method", ["dataset_labels", "list_datasets"])
def test_retention_read_failure_does_not_fail_a_landed_publish(
    context: JobContext,
    emulator: Client,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    method: str,
) -> None:
    warehouse = EmulatedWarehouse(CONFIG, emulator)
    context._warehouse = warehouse
    assert context.warehouse is warehouse
    orphan, run = str(uuid.uuid4()), recorded_run(context)
    build(warehouse, orphan, 0, "fct")
    build(warehouse, run, 1, "fct")
    retain = warehouse.retain
    driver = warehouse._driver(OWNER_VARIABLE)
    failing = FailingDriver(
        driver, method, 1, failure=ServiceUnavailable("retention read failure")
    )

    def cleanup(run_id: str) -> None:
        with monkeypatch.context() as patch:
            patch.setattr(warehouse, "_driver", lambda variable: failing)
            retain(run_id)

    monkeypatch.setattr(warehouse, "retain", cleanup)
    publish_built(context, run, empty=False, manifest=manifest("fct"))
    assert warehouse.current_run() == run
    assert context.connection.execute(
        "select name,status from run_step "
        "where name in ('publish','retention') order by id"
    ).fetchall() == [("publish", "passed"), ("retention", "failed")]
    assert "retention" in caplog.text
    retain(run)
    assert not driver.dataset_exists(run_schema(orphan))


@pytest.mark.parametrize("operation", ["publish", "rollback"])
def test_complete_publish_recovers_a_crash_with_a_lost_old_mart(
    context: JobContext,
    emulator: Client,
    monkeypatch: pytest.MonkeyPatch,
    operation: str,
) -> None:
    warehouse = EmulatedWarehouse(CONFIG, emulator)
    context._warehouse = warehouse
    assert context.warehouse is warehouse
    a, b, c = [recorded_run(context) for _ in range(3)]
    for value, run in enumerate((a, b)):
        build(warehouse, run, value, "fct", "dim")
        publish_built(context, run, empty=False, manifest=manifest("fct", "dim"))
    build(warehouse, c, 3, "fct", "dim")
    driver = warehouse._driver(OWNER_VARIABLE)
    failure = FailingDriver(driver, "query", 2, "create or replace view")
    with monkeypatch.context() as patch:
        patch.setattr(warehouse, "_driver", lambda variable: failure)
        # Past the first view the switch's outcome is unknown.
        with pytest.raises(
            SwitchOutcomeUnknownError, match=r"^switch_outcome_unknown: RuntimeError$"
        ) as raised:
            if operation == "publish":
                warehouse.publish(c, export_models=(), manifest=manifest("fct", "dim"))
            else:
                warehouse.rollback(expected=(b, a))
    assert str(raised.value.__cause__) == "injected crash"
    emulator.delete_table(f"test.{run_schema(a if operation == 'rollback' else b)}.fct")
    if operation == "rollback":
        with pytest.raises(WarehouseError, match=r"^rollback_empty_target$"):
            warehouse.rollback(expected=(b, a))
    publish_built(context, c, empty=False, manifest=manifest("fct", "dim"))
    assert warehouse.current_run() == c
    for name in ("fct", "dim"):
        assert driver.query(cloud_sql.bigquery_read("marts", name)) == [(3,)]


def test_production_recursive_delete_removes_a_queried_dataset(
    emulator: Client,
) -> None:
    driver = GoogleBigQueryDriver(
        emulator, maximum_bytes_billed=123456, owner_email="owner@test"
    )
    dataset = "marts__aaaaaaaaaaaa"
    driver.create_dataset(dataset, "EU", {})
    table = emulator.create_table(
        Table(f"test.{dataset}.fct", schema=[SchemaField("value", "INT64")])
    )
    assert emulator.insert_rows_json(table, [{"value": 1}]) == []
    assert driver.query(cloud_sql.bigquery_read(dataset, "fct")) == [(1,)]
    driver.delete_dataset(dataset)
    assert not driver.dataset_exists(dataset)


def test_emulator_cannot_replace_the_same_view_twice(emulator: Client) -> None:
    from google.api_core.exceptions import BadRequest

    driver = GoogleBigQueryDriver(
        emulator, maximum_bytes_billed=123456, owner_email="owner@test"
    )
    for name in ("source", "marts"):
        driver.create_dataset(name, "EU", {})
    emulator.create_table(
        Table("test.source.fct", schema=[SchemaField("value", "INT64")])
    )
    driver.query(cloud_sql.bigquery_view("source", "fct", "marts"))
    with pytest.raises(BadRequest, match="duplicate: table fct"):
        driver.query(cloud_sql.bigquery_view("source", "fct", "marts"))
