"""Ownership and alias regressions retained after removing the warehouse ledger."""

import uuid

import pytest
from bigquery_support import CONFIG, EmulatedWarehouse, build, manifest
from bigquery_support import emulator as emulator
from google.cloud.bigquery import Client, SchemaField, Table

from metrics_book_runner.context import JobContext
from metrics_book_runner.warehouses import WarehouseRefusal, cloud_sql
from metrics_book_runner.warehouses.bigquery import OWNER_VARIABLE
from metrics_book_runner.warehouses.run_schemas import run_schema


@pytest.fixture
def served(emulator: Client, context: JobContext) -> EmulatedWarehouse:
    warehouse = EmulatedWarehouse(CONFIG, emulator)
    context._warehouse = warehouse
    assert context.warehouse is warehouse
    return warehouse


def test_built_run_dataset_has_ownership_label(served: EmulatedWarehouse) -> None:
    run_id = str(uuid.uuid4())
    build(served, run_id, 1, "fct")
    assert (
        served._driver(OWNER_VARIABLE).dataset_labels(run_schema(run_id))["mb_run"]
        == "true"
    )


@pytest.mark.parametrize(
    "alias,code",
    [("Zed", "warehouse_unsafe_name"), ("_mb_served_run", "publish_manifest_invalid")],
)
def test_unsafe_alias_is_refused_before_switching(
    served: EmulatedWarehouse, alias: str, code: str
) -> None:
    a, b = str(uuid.uuid4()), str(uuid.uuid4())
    build(served, a, 1, "fct")
    served.publish(a, export_models=(), manifest=manifest("fct"))
    build(served, b, 2, "fct", alias)
    with pytest.raises(WarehouseRefusal) as caught:
        served.publish(b, export_models=(), manifest=manifest("fct", alias))
    assert caught.value.code == code
    assert caught.value.value == alias
    driver = served._driver(OWNER_VARIABLE)
    assert served.current_run() == a
    assert driver.query(cloud_sql.bigquery_read("marts", "fct")) == [(1,)]


def test_bound_dbt_prepares_an_owned_run_dataset(
    served: EmulatedWarehouse, context: JobContext, monkeypatch: pytest.MonkeyPatch
) -> None:
    import json

    from bigquery_support import throwaway_service_account

    monkeypatch.setenv(OWNER_VARIABLE, json.dumps(throwaway_service_account()))
    served.bind_run(context.connection, context.run_id)
    served.dbt_environment(context.run_id)
    driver = served._driver(OWNER_VARIABLE)
    assert driver.dataset_labels(run_schema(context.run_id)) == {
        "mb_run": "true",
        "mb_run_id": context.run_id,
    }


def test_retention_preserves_a_foreign_replacement_of_a_registered_dataset(
    served: EmulatedWarehouse,
) -> None:
    abandoned, current = str(uuid.uuid4()), str(uuid.uuid4())
    build(served, abandoned, 1, "fct")
    driver = served._driver(OWNER_VARIABLE)
    dataset = run_schema(abandoned)
    driver.delete_dataset(dataset)
    driver.create_dataset(dataset, "EU", {"owner": "finance"})
    served.client.create_table(
        Table(f"test.{dataset}.ledger", schema=[SchemaField("value", "INT64")])
    )
    build(served, current, 2, "fct")
    served.publish(current, export_models=(), manifest=manifest("fct"))
    served.retain(current)
    assert driver.dataset_exists(dataset)
    assert [table.name for table in driver.list_tables(dataset)] == ["ledger"]


@pytest.mark.parametrize("operation", ["build", "publish"])
def test_run_dataset_requires_the_full_registered_run_id(
    served: EmulatedWarehouse, operation: str
) -> None:
    a = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
    b = "aaaaaaaa-aaaa-4bbb-8bbb-bbbbbbbbbbbb"
    build(served, a, 1, "fct")
    served.publish(a, export_models=(), manifest=manifest("fct"))
    with pytest.raises(WarehouseRefusal, match="publish_foreign_marts"):
        if operation == "build":
            build(served, b, 2, "fct")
        else:
            served.publish(b, export_models=(), manifest=manifest("fct"))
    assert served.current_run() == a
    assert served._driver(OWNER_VARIABLE).query(
        cloud_sql.bigquery_read("marts", "fct")
    ) == [(1,)]
