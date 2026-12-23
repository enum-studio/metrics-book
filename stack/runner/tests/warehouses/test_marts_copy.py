"""What `marts_copy` writes: the rows, types and layout of each mart, in a real
DuckLake, from Arrow batches as BigQuery's Storage Read API sends them."""

import datetime
import os
import time
from collections.abc import Iterator
from decimal import Decimal
from itertools import pairwise
from pathlib import Path

import pyarrow as pa
import pytest
from marts_copy_support import (
    Copier,
    column,
    order_batches,
    orders,
)

from metrics_book.project import Project
from metrics_book.project.bigquery_types import lake_type
from metrics_book_runner.refusals import StepRefusal
from metrics_book_runner.warehouses.cloud_source import SourceTable

UTC = datetime.UTC
MOMENT = datetime.datetime(2025, 12, 31, 23, 30, 0, 123456)
# A BigQuery type, the Arrow type its Storage Read API sends, and a value.
JSON_FIELD = {b"ARROW:extension:name": b"google:sqlType:json"}
TYPES = [
    ("INT64", pa.int64(), -(2**63)),
    ("FLOAT64", pa.float64(), 0.1),
    ("BOOL", pa.bool_(), True),
    ("STRING", pa.string(), "Ærø \x00 'quoted'"),
    ("BYTES", pa.binary(), b"\x00\xff"),
    ("DATE", pa.date32(), datetime.date(1, 1, 1)),
    ("TIME", pa.time64("us"), datetime.time(23, 59, 59, 999999)),
    ("DATETIME", pa.timestamp("us"), MOMENT),
    ("TIMESTAMP", pa.timestamp("us", "UTC"), MOMENT.replace(tzinfo=UTC)),
    ("NUMERIC", pa.decimal128(38, 9), Decimal("12345678901234567890.123456789")),
    ("NUMERIC(10, 2)", pa.decimal128(38, 9), Decimal("99999999.99")),
    ("JSON", pa.string(), '{"a":[1,null]}'),
]


@pytest.fixture
def copier(tmp_path: Path, project: Project, monkeypatch: pytest.MonkeyPatch) -> Copier:
    return Copier(tmp_path, project, monkeypatch)


def test_each_type_keeps_its_value_and_a_null(copier: Copier) -> None:
    columns, arrays, fields = [], [], []
    for index, (declared, arrow, value) in enumerate(TYPES):
        metadata = JSON_FIELD if declared == "JSON" else None
        for name, kind, values in (
            (f"plain_{index}", arrow, [value, None]),
            (
                f"list_{index}",
                pa.list_(pa.field("item", arrow, metadata=metadata)),
                [[value, value], []],
            ),
        ):
            asked = f"ARRAY<{declared}>" if name.startswith("list") else declared
            found = lake_type(asked)
            assert found is not None
            columns.append(column(name, found, asked))
            arrays.append(pa.array(values, kind))
            fields.append(pa.field(name, kind, metadata=metadata))
    batch = pa.RecordBatch.from_arrays(arrays, schema=pa.schema(fields))
    copier.give("fct_types", [batch])

    copier.copy(SourceTable("fct_types", tuple(columns), 2, 100))

    described = copier.rows("describe lake.marts.fct_types")
    assert [(row[0], row[1]) for row in described] == [
        (item.name, item.lake.replace(", ", ",")) for item in columns
    ]
    stored = copier.rows(
        "select * from lake.marts.fct_types order by plain_0 nulls last"
    )
    values = [value for _, _, value in TYPES]
    assert list(stored[0][::2]) == values
    assert list(stored[0][1::2]) == [[value, value] for value in values]
    assert list(stored[1][::2]) == [None] * len(TYPES)
    assert list(stored[1][1::2]) == [[]] * len(TYPES)


@pytest.mark.parametrize(
    ("grain", "folders"),
    [("hour", 36), ("day", 36), ("month", 36), ("year", 3), (None, 1)],
)
def test_files_are_split_by_month_or_year_and_sorted(
    copier: Copier, grain: str | None, folders: int
) -> None:
    copier.give("fct_orders", order_batches(6000))
    partitioned = {} if grain is None else {"partition_column": "ordered_at"}
    copier.copy(
        orders(6000, partition_grain=grain, clustering=("order_id",), **partitioned)
    )
    files = sorted(copier.settings.data.rglob("*.parquet"))
    assert len({file.parent for file in files}) == folders
    sort = "order_id" if grain is None else "ordered_at, order_id"
    for file in files:
        rows = copier.rows(f"select {sort} from read_parquet('{file}')")
        # DuckDB's partitioned write can put one block of a file before the rest.
        breaks = sum(one > two for one, two in pairwise(rows))
        assert breaks <= (0 if grain is None else 1)
    assert copier.rows("select count(*) from lake.marts.fct_orders") == [(6000,)]


def test_sorted_by_comes_before_the_partition_and_the_clustering(
    copier: Copier,
) -> None:
    copier.give("fct_orders", list(reversed(order_batches(2000))))
    copier.copy(
        orders(2000, clustering=("ordered_at",)),
        sorted_by={"fct_orders": ("order_id",)},
    )
    (file,) = copier.settings.data.rglob("*.parquet")
    rows = copier.rows(f"select order_id from read_parquet('{file}')")
    assert rows == [(index,) for index in range(2000)]


def test_a_mart_without_a_row_is_an_empty_table(copier: Copier) -> None:
    empty = order_batches(2)[0].slice(0, 0)
    copier.give("fct_orders", [empty])
    copier.copy(orders(0))
    assert copier.rows("select * from lake.marts.fct_orders") == []


def test_each_mart_is_one_bounded_query_that_names_its_columns(copier: Copier) -> None:
    copier.give("fct_orders", order_batches(10))
    copier.copy(orders(10))
    assert copier.saw["queries"] == [
        {
            "mart": "fct_orders",
            "sql": "select `order_id`, `ordered_at` from `marts__run`.`fct_orders`",
            "maximum_bytes_billed": 10**9,
            "job_timeout_ms": "60000",
            "use_query_cache": True,
            "job_retry": None,
            "result": {"timeout": 60, "job_retry": None},
        }
    ]
    assert copier.saw["streams"] == 2
    assert copier.reserved == [1000]


def test_a_mart_is_never_held_whole(copier: Copier) -> None:
    copier.script(made_batches=60)
    copier.copy(orders(6_000_000))
    assert copier.rows("select count(*) from lake.marts.fct_orders") == [(6_000_000,)]
    # The whole mart is 72 MB as Arrow, and a batch 1.2 MB.
    assert 0 < copier.saw["most_bytes"] < 16_000_000


def test_a_second_run_replaces_what_it_copies_and_leaves_the_rest(
    copier: Copier,
) -> None:
    copier.give("fct_orders", order_batches(10))
    copier.give("dim_days", order_batches(4))
    copier.copy(orders(10), orders(4, "dim_days"))
    copier.give("fct_orders", order_batches(6))
    copier.copy(orders(6))
    counted = "select count(*), max(order_id) from lake.marts."
    assert copier.rows(counted + "fct_orders") == [(6, 5)]
    assert copier.rows(counted + "dim_days") == [(4, 3)]


def test_rows_that_differ_are_read_again_and_then_kept(copier: Copier) -> None:
    copier.give("fct_orders", order_batches(8))
    copier.give("fct_orders", order_batches(10), read=1)
    copier.copy(orders(10))
    assert copier.rows("select count(*) from lake.marts.fct_orders") == [(10,)]
    # The second read is a read of the table, not of the first one's result.
    assert [query["use_query_cache"] for query in copier.saw["queries"]] == [
        True,
        False,
    ]


@pytest.mark.parametrize(("limit", "reads"), [(2000, 2), (1999, 1)])
def test_rows_that_still_differ_drop_every_mart(
    copier: Copier, limit: int, reads: int
) -> None:
    copier.give("dim_days", order_batches(4))
    copier.copy(orders(4, "dim_days"))
    copier.give("dim_days", order_batches(6))
    copier.give("fct_orders", order_batches(8))
    small = SourceTable("dim_days", orders(6).columns, 6, 0)
    with pytest.raises(StepRefusal) as refused:
        copier.copy(small, orders(10), limit=limit)
    assert refused.value.code == "copy.rows_differ"
    assert (refused.value.refused.field, refused.value.refused.value) == (
        "fct_orders",
        10,
    )
    # A second read stays within the limit on what one run copies.
    marts = [query["mart"] for query in copier.saw["queries"]]
    assert marts == ["dim_days", *["fct_orders"] * reads]
    assert copier.rows("select count(*) from lake.marts.dim_days") == [(4,)]
    assert copier.rows(
        "select table_name from duckdb_tables() where schema_name = 'marts'"
    ) == [("dim_days",)]


@pytest.fixture
def far_from_utc(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    with monkeypatch.context() as patch:
        patch.setenv("TZ", "Pacific/Kiritimati")
        time.tzset()
        yield
    time.tzset()


def test_a_server_far_from_utc_splits_the_same_days(
    copier: Copier, far_from_utc: None
) -> None:
    moments = [MOMENT.replace(tzinfo=UTC), datetime.datetime(2026, 1, 1, tzinfo=UTC)]
    batch = pa.record_batch(
        {
            "created_at": pa.array(moments, pa.timestamp("us", "UTC")),
            "local_at": pa.array(
                [moment.replace(tzinfo=None) for moment in moments], pa.timestamp("us")
            ),
        }
    )
    copier.give("fct_events", [batch])
    columns = (
        column("created_at", "TIMESTAMP WITH TIME ZONE"),
        column("local_at", "TIMESTAMP"),
    )
    copier.copy(SourceTable("fct_events", columns, 2, 10, "created_at", "day"))
    assert copier.saw["environment"]["TZ"] == os.environ["TZ"] == "Pacific/Kiritimati"
    folders = {
        str(file.parent.relative_to(copier.settings.data))
        for file in copier.settings.data.rglob("*.parquet")
    }
    assert folders == {
        "marts/fct_events/year=2025/month=12",
        "marts/fct_events/year=2026/month=1",
    }
    assert copier.rows(
        "select epoch_us(created_at), epoch_us(local_at) from lake.marts.fct_events "
        "order by 1"
    ) == [(int(moment.timestamp() * 1_000_000),) * 2 for moment in moments]
