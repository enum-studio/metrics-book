"""What BigQuery's table metadata says of a mart, in the shape the copy reads."""

from typing import Any

import pytest
from bigquery_support import INSTALLATION, OWNER_EMAIL, RecordedWarehouse

from metrics_book_runner.warehouses import WarehouseRefusal
from metrics_book_runner.warehouses.cloud_source import SourceColumn, SourceTable
from metrics_book_runner.warehouses.run_schemas import run_schema

RUN = "22222222-2222-4222-8222-222222222222"
DATASET = run_schema(RUN)


@pytest.fixture
def warehouse() -> RecordedWarehouse:
    made = RecordedWarehouse(RUN)
    made.cloud.add_dataset(
        DATASET,
        {"mb_run": "true", "mb_run_id": RUN, "mb_installation": INSTALLATION},
        [{"role": "OWNER", "userByEmail": OWNER_EMAIL}],
    )
    return made


def add_mart(
    warehouse: RecordedWarehouse, *fields: dict[str, Any], **more: Any
) -> None:
    warehouse.cloud.add_table(DATASET, "fct", schema={"fields": list(fields)}, **more)


def test_a_mart_is_described_from_its_metadata(warehouse: RecordedWarehouse) -> None:
    add_mart(
        warehouse,
        {"name": "ordered_on", "type": "DATE"},
        {"name": "amount", "type": "NUMERIC", "precision": "10", "scale": "2"},
        numRows="1200",
        numBytes="48000",
        timePartitioning={"type": "MONTH", "field": "ordered_on"},
        clustering={"fields": ["amount"]},
    )
    warehouse.cloud.add_table(DATASET, "dim")
    assert warehouse.source_marts({"fct", "dim"}) == (
        SourceTable("dim", (SourceColumn("value", "INTEGER", "BIGINT"),), 3, 24),
        SourceTable(
            "fct",
            (
                SourceColumn("ordered_on", "DATE", "DATE"),
                SourceColumn("amount", "NUMERIC(10, 2)", "DECIMAL(10, 2)"),
            ),
            1200,
            48000,
            partition_column="ordered_on",
            partition_grain="month",
            clustering=("amount",),
        ),
    )
    assert {verb for verb, _, _ in warehouse.cloud.requests} == {"GET"}


@pytest.mark.parametrize(
    "partitioning",
    [
        {"timePartitioning": {"type": "DAY"}},
        {
            "rangePartitioning": {
                "field": "value",
                "range": {"start": "0", "end": "9", "interval": "1"},
            }
        },
    ],
)
def test_a_mart_partitioned_by_no_date_column_has_no_partition(
    warehouse: RecordedWarehouse, partitioning: dict[str, Any]
) -> None:
    add_mart(warehouse, {"name": "value", "type": "INTEGER"}, **partitioning)
    (mart,) = warehouse.source_marts(["fct"])
    assert (mart.partition_column, mart.partition_grain) == (None, None)


@pytest.mark.parametrize(
    ("field", "declared", "lake"),
    [
        ({"type": "INTEGER"}, "INTEGER", "BIGINT"),
        ({"type": "FLOAT"}, "FLOAT", "DOUBLE"),
        ({"type": "BOOLEAN"}, "BOOLEAN", "BOOLEAN"),
        ({"type": "STRING"}, "STRING", "VARCHAR"),
        ({"type": "STRING", "maxLength": "20"}, "STRING(20)", "VARCHAR"),
        ({"type": "BYTES", "maxLength": "16"}, "BYTES(16)", "BLOB"),
        ({"type": "TIME"}, "TIME", "TIME"),
        ({"type": "DATETIME"}, "DATETIME", "TIMESTAMP"),
        ({"type": "TIMESTAMP"}, "TIMESTAMP", "TIMESTAMP WITH TIME ZONE"),
        ({"type": "NUMERIC"}, "NUMERIC", "DECIMAL(38, 9)"),
        ({"type": "NUMERIC", "precision": "12"}, "NUMERIC(12)", "DECIMAL(12, 0)"),
        ({"type": "JSON"}, "JSON", "JSON"),
        ({"type": "STRING", "mode": "REPEATED"}, "ARRAY<STRING>", "VARCHAR[]"),
        (
            {
                "type": "NUMERIC",
                "precision": "10",
                "scale": "2",
                "mode": "REPEATED",
            },
            "ARRAY<NUMERIC(10, 2)>",
            "DECIMAL(10, 2)[]",
        ),
    ],
)
def test_a_column_keeps_its_declared_type(
    warehouse: RecordedWarehouse, field: dict[str, Any], declared: str, lake: str
) -> None:
    add_mart(warehouse, {"name": "value", "mode": "REQUIRED", **field})
    (mart,) = warehouse.source_marts(["fct"])
    assert mart.columns == (SourceColumn("value", declared, lake),)


@pytest.mark.parametrize(
    ("field", "declared", "cast"),
    [
        ({"type": "BIGNUMERIC"}, "BIGNUMERIC", "cast(value as numeric)"),
        (
            {"type": "BIGNUMERIC", "precision": "40", "scale": "10"},
            "BIGNUMERIC(40, 10)",
            "cast(value as numeric)",
        ),
        (
            {"type": "BIGNUMERIC", "mode": "REPEATED"},
            "ARRAY<BIGNUMERIC>",
            "array(select cast(item as numeric) from unnest(value) as item)",
        ),
        (
            {"type": "RECORD", "fields": [{"name": "a", "type": "INTEGER"}]},
            "RECORD",
            "to_json(value)",
        ),
        (
            {
                "type": "RECORD",
                "mode": "REPEATED",
                "fields": [{"name": "a", "type": "INTEGER"}],
            },
            "ARRAY<RECORD>",
            "array(select to_json(item) from unnest(value) as item)",
        ),
        ({"type": "GEOGRAPHY"}, "GEOGRAPHY", "st_astext(value)"),
        ({"type": "INTERVAL"}, "INTERVAL", "cast(value as string)"),
        (
            {"type": "RANGE", "rangeElementType": {"type": "DATE"}},
            "RANGE",
            "range_start(value)",
        ),
    ],
)
def test_a_type_the_lake_cannot_hold_names_the_cast(
    warehouse: RecordedWarehouse, field: dict[str, Any], declared: str, cast: str
) -> None:
    add_mart(warehouse, {"name": "value", **field})
    with pytest.raises(WarehouseRefusal) as caught:
        warehouse.source_marts(["fct"])
    assert caught.value.code == "copy.type_refused"
    assert caught.value.field == "fct.value"
    assert caught.value.value == declared
    assert cast in str(caught.value)


@pytest.mark.parametrize("kind", [None, "VIEW", "EXTERNAL"])
def test_a_mart_that_is_no_table_refuses(
    warehouse: RecordedWarehouse, kind: str | None
) -> None:
    if kind:
        add_mart(warehouse, {"name": "value", "type": "INTEGER"}, type=kind)
    with pytest.raises(WarehouseRefusal) as caught:
        warehouse.source_marts(["fct"])
    assert caught.value.code == "copy.mart_missing"
    assert caught.value.value == "fct"


def test_a_dataset_another_can_read_is_not_described(
    warehouse: RecordedWarehouse,
) -> None:
    add_mart(warehouse, {"name": "value", "type": "INTEGER"})
    warehouse.cloud.datasets[DATASET]["access"].append(
        {"role": "READER", "specialGroup": "projectReaders"}
    )
    with pytest.raises(WarehouseRefusal, match="publish_foreign_marts"):
        warehouse.source_marts(["fct"])
