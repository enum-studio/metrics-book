"""What BigQuery's table metadata says of a mart, in the shape the copy reads."""

from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from bigquery_support import INSTALLATION, OWNER_EMAIL, RecordedWarehouse

from metrics_book_runner.warehouses import WarehouseRefusal
from metrics_book_runner.warehouses.bigquery import PARTITION_READING_BYTES
from metrics_book_runner.warehouses.cloud_source import (
    Partition,
    SourceColumn,
    SourceTable,
)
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


def test_a_mart_that_requires_a_filter_says_so(warehouse: RecordedWarehouse) -> None:
    add_mart(
        warehouse,
        {"name": "value", "type": "DATE"},
        timePartitioning={"type": "DAY", "field": "value"},
        requirePartitionFilter=True,
    )
    (mart,) = warehouse.source_marts(["fct"])
    assert mart.filter_required
    add_mart(warehouse, {"name": "value", "type": "DATE"})
    (mart,) = warehouse.source_marts(["fct"])
    assert not mart.filter_required


MILLISECOND = timedelta(milliseconds=1)
STAMP = datetime(2026, 12, 23, 3, 0, 0, 123456, tzinfo=UTC)


def record(name: str, partition_id: str, *values: object) -> tuple[str | None, ...]:
    return (name, partition_id, *(None if v is None else str(v) for v in values))


def test_the_check_for_orphans_reserves_what_it_reads_and_not_the_cap_of_any_query(
    warehouse: RecordedWarehouse,
) -> None:
    warehouse.cloud.columns = [("orphans", "INTEGER"), ("keys", "STRING")]
    warehouse.cloud.rows = [("1", "k")]
    warehouse.cloud.reads = 5_000, ("test.raw_records.notes", f"test.{DATASET}.dim")
    admitted: list[int] = []

    def admit(amount: int) -> int:
        admitted.append(amount)
        return amount

    warehouse.driver.admit_query = admit
    warehouse.driver.maximum_bytes_billed = 10**12
    answer = warehouse.orphaned_keys("notes", "dim", "customer_id", 100)
    assert (answer.count, answer.keys) == (1, ("k",))
    # BigQuery bills at least 10 MiB for each of the two tables.
    assert admitted == [5_000 + 2 * 10 * 1024**2]
    (sized,) = warehouse.cloud.sent("POST", "/jobs")
    (ran,) = warehouse.cloud.sent("POST", "/queries")
    assert sized["configuration"]["dryRun"] is True
    planned = sized["configuration"]["query"]
    assert planned["query"] == ran["query"]
    assert planned["queryParameters"] == ran["queryParameters"]
    assert ran["maximumBytesBilled"] == str(admitted[0])
    # The project's own cap still holds where it is lower.
    warehouse.driver.maximum_bytes_billed = 7
    warehouse.orphaned_keys("notes", "dim", "customer_id", 100)
    assert admitted[-1] == 7


def test_the_partitions_of_several_marts_are_one_capped_query(
    warehouse: RecordedWarehouse,
) -> None:
    micros = (STAMP - datetime(1970, 1, 1, tzinfo=UTC)) // timedelta(microseconds=1)
    warehouse.cloud.columns = [
        ("table_name", "STRING"),
        ("partition_id", "STRING"),
        ("total_rows", "INTEGER"),
        ("total_logical_bytes", "INTEGER"),
        ("last_modified_time", "TIMESTAMP"),
    ]
    warehouse.cloud.rows = [
        record("fct", "20260101", 5, 50, micros),
        record("fct", "__NULL__", 0, 0, micros),
        # One row for each storage tier.
        record("fct", "__UNPARTITIONED__", 1, 10, micros + 1),
        record("fct", "__UNPARTITIONED__", 2, 20, micros),
        record("torn", "20260101", 5, 50, micros),
        record("torn", "20260102", 5, None, micros),
    ]
    admitted: list[int] = []

    def admit(amount: int) -> int:
        admitted.append(amount)
        return amount

    warehouse.driver.admit_query = admit
    warehouse.maximum_bytes_billed = 10**12
    warehouse.driver.maximum_bytes_billed = 10**12
    assert warehouse.partitions(["torn", "fct", "empty"]) == {
        "fct": {
            "20260101": Partition(5, 50, STAMP),
            "__NULL__": Partition(0, 0, STAMP),
            "__UNPARTITIONED__": Partition(3, 30, STAMP + timedelta(microseconds=1)),
        },
        # A record without a value: none of the mart's is trusted.
        "torn": {},
        "empty": {},
    }
    (body,) = warehouse.cloud.sent("POST", "/queries")
    assert body["query"] == (
        "select table_name, partition_id, total_rows, total_logical_bytes, "
        f"last_modified_time from `{DATASET}`.INFORMATION_SCHEMA.PARTITIONS "
        "where table_name in unnest(@names) and partition_id is not null"
    )
    (names,) = body["queryParameters"]
    values = names["parameterValue"]["arrayValues"]
    assert [each["value"] for each in values] == ["empty", "fct", "torn"]
    # Not the project's cap for a query, which would spend the day's allowance.
    assert body["maximumBytesBilled"] == str(PARTITION_READING_BYTES)
    assert admitted == [PARTITION_READING_BYTES]
    # The project's own cap still holds where it is lower.
    warehouse.driver.maximum_bytes_billed = 7
    warehouse.cloud.rows = []
    warehouse.partitions(["fct"])
    assert admitted[-1] == 7


def test_a_table_carries_its_own_time(warehouse: RecordedWarehouse) -> None:
    add_mart(
        warehouse,
        {"name": "value", "type": "DATE"},
        lastModifiedTime=str((STAMP - datetime(1970, 1, 1, tzinfo=UTC)) // MILLISECOND),
    )
    (mart,) = warehouse.source_marts(["fct"])
    assert mart.modified == STAMP.replace(microsecond=123000)
    assert warehouse.modified(["fct"]) == {"fct": mart.modified}
    assert warehouse.modified([]) == {}


def test_no_partition_is_asked_of_no_mart_or_another_s_dataset(
    warehouse: RecordedWarehouse,
) -> None:
    assert warehouse.partitions([]) == {}
    assert warehouse.cloud.requests == []
    warehouse.cloud.datasets[DATASET]["labels"]["mb_installation"] = "another"
    with pytest.raises(WarehouseRefusal, match="publish_foreign_marts"):
        warehouse.partitions(["fct"])
    assert warehouse.cloud.sent("POST") == []
