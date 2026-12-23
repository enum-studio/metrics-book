"""What `marts_copy` writes: the rows, types and layout of each mart, in a real
DuckLake, from Arrow batches as BigQuery's Storage Read API sends them."""

import datetime
import logging
import os
import time
from collections import Counter
from collections.abc import Collection, Iterator, Mapping
from dataclasses import replace
from decimal import Decimal
from itertools import pairwise
from pathlib import Path
from typing import Any

import pyarrow as pa
import pytest
from cloud_build_dbt import partition_id
from marts_copy_support import (
    Copier,
    column,
    order_batches,
    orders,
)

from metrics_book.project import Project
from metrics_book.project.bigquery_types import lake_type
from metrics_book_runner import disk_floor
from metrics_book_runner.refusals import StepRefusal
from metrics_book_runner.warehouses import WarehouseRefusal
from metrics_book_runner.warehouses.cloud_source import Partition, SourceTable
from metrics_book_runner.warehouses.marts_copy import time_limit
from metrics_book_runner.warehouses.marts_copy_child import QUERIES_AHEAD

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
            # What was reserved for it, though a query of the project may bill 10**9.
            "maximum_bytes_billed": 10 * 1024**2,
            "job_timeout_ms": "60000",
            "job_retry": None,
            "result": {"timeout": 60, "job_retry": None},
        }
    ]
    assert copier.saw["streams"] == 2
    # The table holds 1000 bytes, and BigQuery bills a query for 10 MiB or more.
    assert copier.reserved == [10 * 1024**2]
    copier.reserved.clear()
    copier.copy(replace(orders(10), logical_bytes=10 * 1024**2 + 7))
    # Billed by the whole MiB.
    assert copier.reserved == [11 * 1024**2]
    assert copier.saw["queries"][-1]["maximum_bytes_billed"] == 11 * 1024**2
    copier.copy(replace(orders(10), logical_bytes=2 * 10**9), limit=10**10)
    assert copier.saw["queries"][-1]["maximum_bytes_billed"] == 10**9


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


@pytest.mark.parametrize("arrived", [8, 12])
def test_another_number_of_rows_drops_every_mart_after_one_read(
    copier: Copier, arrived: int
) -> None:
    copier.give("dim_days", order_batches(4))
    copier.copy(orders(4, "dim_days"))
    copier.give("dim_days", order_batches(6))
    copier.give("fct_orders", order_batches(arrived))
    with pytest.raises(StepRefusal) as refused:
        copier.copy(orders(6, "dim_days"), orders(10))
    assert refused.value.code == "copy.rows_differ"
    assert (refused.value.refused.field, refused.value.refused.value) == (
        "fct_orders",
        10,
    )
    # No other run writes the dataset, so a second read would say the same.
    marts = [query["mart"] for query in copier.saw["queries"]]
    assert marts == ["dim_days", "fct_orders"]
    assert copier.rows("select count(*) from lake.marts.dim_days") == [(4,)]
    assert copier.rows(
        "select table_name from duckdb_tables() where schema_name = 'marts'"
    ) == [("dim_days",)]


@pytest.mark.parametrize(("gibibytes", "hours"), [(0, 4), (50, 4), (10 * 1024, 291.3)])
def test_a_copy_has_the_time_its_bytes_need(gibibytes: int, hours: float) -> None:
    assert time_limit(gibibytes * 1024**3) / 3600 == pytest.approx(hours, abs=0.1)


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


# Copies of the partitions that changed.

LEAST = 10 * 1024**2
EDGES = [
    datetime.datetime(2023, 12, 31, 23),
    datetime.datetime(2023, 12, 31, 23, 59, 59, 999999),
    datetime.datetime(2024, 1, 1),
    datetime.datetime(2024, 1, 1, 0, 59, 59, 999999),
    datetime.datetime(2024, 1, 1, 1),
    datetime.datetime(2024, 2, 28, 23, 59, 59, 999999),
    datetime.datetime(2024, 2, 29),
    datetime.datetime(2024, 2, 29, 23, 59, 59, 999999),
    datetime.datetime(2024, 3, 1),
    datetime.datetime(2025, 1, 1),
    datetime.datetime(2026, 1, 1),
    None,
]
DATED = {
    "DATE": pa.date32(),
    "TIMESTAMP": pa.timestamp("us"),
    "TIMESTAMP WITH TIME ZONE": pa.timestamp("us", "UTC"),
}


class Dated:
    """A mart partitioned by `day`, as BigQuery holds it: its rows, and the record of
    each partition, which moves when a test writes the partition."""

    def __init__(self, copier: Copier, name: str = "fct_days", **config: Any) -> None:
        self.copier, self.name = copier, name
        self.kind = config.pop("kind", "DATE")
        self.grain = config.pop("grain", "day")
        self.config = config
        self.rows: list[tuple[int, Any, str]] = []
        self.moved: dict[str, int] = {}
        self.clock = 0
        self.copied: dict[str, Partition] = {}

    def value(self, moment: datetime.datetime | None) -> Any:
        if moment is None:
            return None
        if self.kind == "DATE":
            return moment.date()
        return moment if self.kind == "TIMESTAMP" else moment.replace(tzinfo=UTC)

    def hold(self, *rows: tuple[int, datetime.datetime | None, str]) -> None:
        """These rows from now on, which writes each partition that then differs."""
        new = [(id, self.value(moment), note) for id, moment, note in rows]
        changed = set(new) ^ set(self.rows)
        self.clock += 1
        for _, value, _ in changed:
            self.moved[partition_id(value, self.grain)] = self.clock
        self.rows = new

    def give(self, rows: Collection[tuple[int, Any, str]] | None = None) -> None:
        given = self.rows if rows is None else rows
        schema = pa.schema(
            [("id", pa.int64()), ("day", DATED[self.kind]), ("note", pa.string())]
        )
        columns = list(zip(*given, strict=True)) or [(), (), ()]
        arrays = [
            pa.array(values, kind)
            for values, kind in zip(columns, schema.types, strict=True)
        ]
        self.copier.give(self.name, [pa.record_batch(arrays, schema=schema)])

    def partitions(self) -> dict[str, Partition]:
        counted = Counter(partition_id(value, self.grain) for _, value, _ in self.rows)
        start = datetime.datetime(2026, 1, 1, tzinfo=UTC)
        return {
            id: Partition(
                rows, rows * 100, start + datetime.timedelta(seconds=self.moved[id])
            )
            for id, rows in counted.items()
        }

    def table(self) -> SourceTable:
        columns = (
            column("id", "BIGINT"),
            column("day", self.kind),
            column("note", "VARCHAR"),
        )
        size = len(self.rows)
        times = [each.modified for each in self.partitions().values()]
        return SourceTable(
            self.name,
            columns,
            size,
            size * 100,
            "day",
            self.grain,
            modified=max(times, default=None),
            **self.config,
        )

    def served(self) -> list[tuple[Any, ...]]:
        # Compared as moments, so the reader's own time zone says nothing.
        return self.copier.rows(
            "select id, epoch_us(day), note from lake.marts."
            f"{self.name} order by id, note"
        )

    def held(self) -> list[tuple[Any, ...]]:
        return sorted((id, moment(value), note) for id, value, note in self.rows)


def moment(value: Any) -> int | None:
    if value is None:
        return None
    whole = datetime.datetime(value.year, value.month, value.day, tzinfo=UTC)
    if isinstance(value, datetime.datetime):
        whole = value.replace(tzinfo=UTC)
    return (whole - datetime.datetime(1970, 1, 1, tzinfo=UTC)) // datetime.timedelta(
        microseconds=1
    )


def copy_changes(copier: Copier, *marts: Dated, **options: Any) -> None:
    """One run's copy: what the run before copied is what this one started from."""
    before = {mart.name: mart.copied for mart in marts if mart.copied}
    after = {mart.name: mart.partitions() for mart in marts}
    copier.copy(
        *(mart.table() for mart in marts),
        before=before,
        after={name: after[name] for name in before},
        **options,
    )
    for mart in marts:
        mart.copied = after[mart.name]


def copied(copier: Copier) -> Mapping[str, Any]:
    """What the last step's record says of each mart."""
    marts: Mapping[str, Any] = copier.context.steps[-1]["detail"]["marts"]
    return marts


@pytest.mark.parametrize(
    ("kind", "grain"),
    [
        (kind, grain)
        for kind in DATED
        for grain in ("hour", "day", "month", "year")
        if (kind, grain) != ("DATE", "hour")
    ],
)
def test_only_the_rows_of_changed_partitions_are_replaced(
    copier: Copier, far_from_utc: None, kind: str, grain: str
) -> None:
    mart = Dated(copier, kind=kind, grain=grain)
    mart.hold(*((index, edge, "old") for index, edge in enumerate(EDGES)))
    mart.give()
    copy_changes(copier, mart)
    assert mart.served() == mart.held()
    ids = sorted({partition_id(value, grain) for _, value, _ in mart.rows})
    # Every other partition, and then the rest: each edge lies between a partition
    # that is read and one that is not.
    for turn, chosen in enumerate((ids[::2], ids[1::2])):
        moments = dict(enumerate(EDGES))
        mart.hold(
            *(
                (id, moments[id], f"new {turn}")
                if partition_id(value, grain) in chosen
                else (id, moments[id], note)
                for id, value, note in mart.rows
            )
        )
        # A row that was not to be read has a value here that no lake may show.
        mart.give(
            [
                (id, value, note if partition_id(value, grain) in chosen else "unasked")
                for id, value, note in mart.rows
            ]
        )
        copy_changes(copier, mart)
        assert mart.served() == mart.held()
        (query,) = copier.saw["queries"]
        wanted = [v for _, v, _ in mart.rows if partition_id(v, grain) in chosen]
        assert query["rows"] == len(wanted) < len(EDGES)
        assert copied(copier) == {
            "fct_days": {
                "read": "partitions",
                "partitions": len(chosen),
                "bytes": len(wanted) * 100,
            }
        }


DAY = [datetime.datetime(2026, 1, 1) + datetime.timedelta(days=n) for n in range(40)]


def test_the_query_and_the_delete_name_the_same_values(copier: Copier) -> None:
    mart = Dated(copier)
    mart.hold((1, DAY[0], "a"), (2, DAY[1], "a"), (3, DAY[5], "a"), (4, None, "a"))
    mart.give()
    copy_changes(copier, mart)
    # 1 and 2 are neighbours, 3 moves to the next day and 4 is gone.
    mart.hold((1, DAY[0], "b"), (2, DAY[1], "b"), (3, DAY[6], "a"))
    mart.give()
    copy_changes(copier, mart)
    assert mart.served() == mart.held()
    (query,) = copier.saw["queries"]
    assert query["sql"] == (
        "select `id`, `day`, `note` from `marts__run`.`fct_days` where "
        "(`day` >= @edge_0 and `day` < @edge_1) or "
        "(`day` >= @edge_2 and `day` < @edge_3) or `day` is null"
    )
    assert query["parameters"] == [
        ["edge_0", "DATE", "2026-01-01"],
        ["edge_1", "DATE", "2026-01-03"],
        ["edge_2", "DATE", "2026-01-06"],
        ["edge_3", "DATE", "2026-01-08"],
    ]
    assert (query["maximum_bytes_billed"], query["job_retry"]) == (LEAST, None)


def test_a_mart_with_nothing_changed_is_not_queried(copier: Copier) -> None:
    mart, other = Dated(copier), Dated(copier, "fct_others")
    for each in (mart, other):
        each.hold((1, DAY[0], "a"), (2, DAY[1], "a"))
        each.give()
    copy_changes(copier, mart, other)
    copier.reserved.clear()
    other.hold((1, DAY[0], "a"), (2, DAY[1], "b"))
    other.give()
    copy_changes(copier, mart, other)
    assert [query["mart"] for query in copier.saw["queries"]] == ["fct_others"]
    assert copier.reserved == [LEAST]
    # The record names the mart that needed no read.
    assert copied(copier)["fct_days"] == {
        "read": "partitions",
        "partitions": 0,
        "bytes": 0,
    }
    copier.reserved.clear()
    copier.context.steps.clear()
    copy_changes(copier, mart, other)
    assert not copier.started and copier.reserved == []
    assert [step["name"] for step in copier.context.steps] == ["lake_count"]
    assert (mart.served(), other.served()) == (mart.held(), other.held())


def test_the_limits_count_the_partitions_that_are_read(
    copier: Copier, monkeypatch: pytest.MonkeyPatch
) -> None:
    mart = Dated(copier)
    mart.hold(*((index, day, "a") for index, day in enumerate(DAY)))
    mart.give()
    copy_changes(copier, mart)
    before = mart.copied
    mart.hold(*((index, day, "ab"[index < 3]) for index, day in enumerate(DAY)))
    mart.give()
    # Three days of 100 bytes each, of a table far over every limit.
    table = replace(mart.table(), logical_bytes=10**15)
    readings = {
        "before": {"fct_days": before},
        "after": {"fct_days": mart.partitions()},
    }
    copier.reserved.clear()
    with pytest.raises(StepRefusal) as refused:
        copier.copy(table, limit=299, **readings)
    assert refused.value.code == "copy.over_limit"
    assert refused.value.refused.value == 300
    assert "fct_days (300)" in refused.value.refused.rule
    assert copier.reserved == [] and not copier.started
    floor = disk_floor.build_floor_bytes()
    monkeypatch.setattr(disk_floor, "free_bytes", lambda target: floor + 300)
    copier.copy(table, limit=300, **readings)
    assert copier.reserved == [LEAST]
    assert mart.served() == mart.held()


def test_a_mart_with_odd_names_and_types_is_still_copied_in_part(
    copier: Copier,
) -> None:
    columns = (
        column("order", "BIGINT"),
        column("date", "DATE"),
        column("amount", "DECIMAL(10, 2)"),
        column("tags", "VARCHAR[]"),
        column("body", "JSON"),
    )

    def batch(amount: str) -> Any:
        days = [datetime.date(2026, 1, 1), datetime.date(2026, 2, 1)]
        return pa.record_batch(
            {
                "order": pa.array([1, 2], pa.int64()),
                "date": pa.array(days, pa.date32()),
                "amount": pa.array([Decimal("1.5"), Decimal(amount)]).cast(
                    pa.decimal128(38, 9)
                ),
                "tags": pa.array([["a"], []], pa.list_(pa.string())),
                "body": pa.array(["{}", None], pa.string()),
            }
        )

    table = SourceTable(
        "fct_odd", columns, 2, 20, "date", "month", ("order",), modified=MOMENT
    )
    copier.give("fct_odd", [batch("2.5")])
    copier.copy(table)
    copier.give("fct_odd", [batch("3.5")])
    old = Partition(1, 10, MOMENT)
    before = {"202601": old, "202602": old}
    after = {**before, "202602": replace(old, logical_bytes=11)}
    options: dict[str, Any] = {
        "before": {"fct_odd": before},
        "after": {"fct_odd": after},
    }
    copier.copy(table, **options)
    assert copied(copier)["fct_odd"]["read"] == "partitions"
    amounts = "select amount from lake.marts.fct_odd order by amount"
    assert copier.rows(amounts) == [(Decimal("1.50"),), (Decimal("3.50"),)]
    # Another sort key, then another type: made anew.
    copier.copy(table, sorted_by={"fct_odd": ("order",)}, **options)
    assert "sort keys" in copied(copier)["fct_odd"]["reason"]
    wider = replace(columns[2], lake="DECIMAL(12, 2)")
    changed = replace(table, columns=(*columns[:2], wider, *columns[3:]))
    copier.copy(changed, sorted_by={"fct_odd": ("order",)}, **options)
    assert "types" in copied(copier)["fct_odd"]["reason"]
    described = copier.rows("describe lake.marts.fct_odd")
    assert described[2][1] == "DECIMAL(12,2)"


def stale(copier: Copier) -> tuple[Dated, dict[str, Any]]:
    """A mart whose second day lost a row that its record does not show: a copy of
    the first day alone leaves the lake with that row."""
    mart = Dated(copier)
    mart.hold((1, DAY[0], "a"), (2, DAY[1], "a"), (3, DAY[1], "a"))
    mart.give()
    copy_changes(copier, mart)
    before = mart.copied
    mart.hold((1, DAY[0], "b"), (4, DAY[0], "b"), (2, DAY[1], "a"))
    mart.give()
    lying = {"20260101": Partition(1, 50, MOMENT), "20260102": before["20260102"]}
    copier.reserved.clear()
    copier.context.steps.clear()
    return mart, {
        "before": {"fct_days": before},
        "after": {"fct_days": lying},
        "started": {"fct_days": mart.table().modified},
    }


def test_a_mart_whose_rows_differ_is_read_whole_once_and_the_others_again(
    copier: Copier,
) -> None:
    mart, readings = stale(copier)
    copier.give("dim_days", order_batches(4))
    copier.copy(orders(4, "dim_days"), mart.table(), **readings)
    assert mart.served() == mart.held()
    assert copier.rows("select count(*) from lake.marts.dim_days") == [(4,)]
    first, second = copier.runs
    assert [each["mart"] for each in first["queries"]] == ["dim_days", "fct_days"]
    assert [each["mart"] for each in second["queries"]] == ["dim_days", "fct_days"]
    assert " where " in first["queries"][1]["sql"]
    assert " where " not in second["queries"][1]["sql"]
    # Both plans were reserved, each before its step.
    assert copier.reserved == [2 * LEAST, 2 * LEAST]
    steps = [step for step in copier.context.steps if step["name"] == "marts_copy"]
    assert [step["status"] for step in steps] == ["failed", "passed"]
    reasons = [step["detail"]["marts"]["fct_days"].get("reason") for step in steps]
    assert reasons == [
        None,
        "its rows differed after its changed partitions were copied",
    ]


def over_cap(copier: Copier, **script: Any) -> None:
    copier.script(query_error="bytesBilledLimitExceeded", status=400, **script)


def test_partitions_that_bigquery_cannot_read_alone_are_read_with_the_whole_mart(
    copier: Copier, caplog: pytest.LogCaptureFixture
) -> None:
    mart, readings = stale(copier)
    over_cap(copier, failing_in_part=True)
    copier.copy(mart.table(), **readings)
    assert "would have read more of fct_days" in caplog.text
    assert mart.served() == mart.held()
    assert [" where " in run["queries"][0]["sql"] for run in copier.runs] == [
        True,
        False,
    ]
    assert copier.reserved == [LEAST, LEAST]
    steps = [step for step in copier.context.steps if step["name"] == "marts_copy"]
    assert steps[1]["detail"]["marts"]["fct_days"]["reason"] == (
        "BigQuery would have read more than the changed partitions hold"
    )


def test_no_second_step_starts_that_the_projects_own_cap_refuses(
    copier: Copier,
) -> None:
    mart, readings = stale(copier)
    over_cap(copier, failing_in_part=True)
    large = replace(mart.table(), logical_bytes=2 * 10**9)
    with pytest.raises(StepRefusal, match="query_over_cap"):
        copier.copy(large, limit=10**11, **readings)
    assert len(copier.runs) == len(copier.reserved) == 1


def test_a_whole_mart_over_its_cap_is_refused_and_never_read_a_third_time(
    copier: Copier,
) -> None:
    mart, readings = stale(copier)
    over_cap(copier)
    with pytest.raises(StepRefusal, match="query_over_cap"):
        copier.copy(mart.table(), **readings)
    assert len(copier.runs) == len(copier.reserved) == 2
    copier.reserved.clear()
    with pytest.raises(StepRefusal, match="query_over_cap"):
        copier.copy(mart.table())
    assert len(copier.reserved) == 1


def test_the_second_read_and_the_first_fit_one_limit_or_it_is_not_started(
    copier: Copier,
) -> None:
    mart, readings = stale(copier)
    # 50 bytes are read of the first day, and then 300 of the whole mart.
    with pytest.raises(StepRefusal) as refused:
        copier.copy(mart.table(), limit=349, **readings)
    assert refused.value.code == "copy.over_limit"
    assert refused.value.refused.value == 350
    assert len(copier.runs) == len(copier.reserved) == 1
    copier.copy(mart.table(), limit=350, **readings)
    assert mart.served() == mart.held()


def test_a_second_read_the_day_has_no_bytes_for_is_not_started(copier: Copier) -> None:
    mart, readings = stale(copier)
    asked: list[int] = []

    def once(amount: int) -> None:
        asked.append(amount)
        if len(asked) > 1:
            raise WarehouseRefusal("spent", field="", value=0, rule="", suggestion="")

    with pytest.raises(WarehouseRefusal, match="spent"):
        copier.copy(mart.table(), reserve=once, **readings)
    assert (len(asked), len(copier.runs)) == (2, 1)
    # The lake holds what the run before copied.
    assert [row[2] for row in mart.served()] == ["a", "a", "a"]


def test_rows_that_differ_twice_are_refused_and_never_read_a_third_time(
    copier: Copier,
) -> None:
    mart, readings = stale(copier)
    # The table says five rows, and has three.
    readings["after"]["fct_days"]["20260101"] = Partition(3, 50, MOMENT)
    with pytest.raises(StepRefusal) as refused:
        copier.copy(replace(mart.table(), rows=5), **readings)
    assert refused.value.code == "copy.rows_differ"
    assert (refused.value.refused.field, refused.value.refused.value) == ("fct_days", 5)
    assert len(copier.runs) == len(copier.reserved) == 2


def test_a_whole_mart_that_differs_refuses_with_every_name_and_no_second_read(
    copier: Copier,
) -> None:
    mart, readings = stale(copier)
    copier.give("dim_days", order_batches(4))
    copier.give("dim_right", order_batches(4))
    with pytest.raises(StepRefusal) as refused:
        copier.copy(
            orders(6, "dim_days"), orders(4, "dim_right"), mart.table(), **readings
        )
    assert refused.value.code == "copy.rows_differ"
    assert refused.value.refused.field == "dim_days"
    assert "also differs for fct_days" in refused.value.refused.rule
    assert len(copier.runs) == len(copier.reserved) == 1


def test_a_few_queries_run_ahead_of_the_mart_that_is_written(copier: Copier) -> None:
    names = [f"dim_{index}" for index in range(QUERIES_AHEAD + 4)]
    for name in names:
        copier.give(name, order_batches(4))
    copier.copy(*(orders(4, name) for name in names))
    assert QUERIES_AHEAD > 0
    events = copier.saw["events"]
    for position, name in enumerate(names):
        seen = events[: events.index(["read", name])]
        ahead = names[: position + QUERIES_AHEAD + 1]
        assert [mart for event, mart in seen if event == "submitted"] == ahead
    # Each is billed, so each is submitted once.
    assert Counter(mart for event, mart in events if event == "submitted") == (
        Counter(names)
    )


def test_a_query_that_fails_ahead_ends_the_step_and_submits_none_again(
    copier: Copier,
) -> None:
    names = [f"dim_{index}" for index in range(8)]
    for name in names:
        copier.give(name, order_batches(4))
    copier.script(query_error="quotaExceeded", status=403, failing_mart="dim_5")
    with pytest.raises(StepRefusal) as refused:
        copier.copy(*(orders(4, name) for name in names))
    assert (refused.value.refused.field, refused.value.refused.value) == (
        "dim_5",
        "quota_exceeded",
    )
    assert [query["mart"] for query in copier.saw["queries"]] == names[:6]
    assert copier.rows("select count(*) from duckdb_tables()") == [(0,)]


def test_a_mart_that_requires_a_filter_is_read_whole_with_one(copier: Copier) -> None:
    ends = [datetime.datetime(1, 1, 1), datetime.datetime(9999, 12, 31, 23, 59, 59)]
    literals = {
        "DATE": "date '0001-01-01'",
        "TIMESTAMP": "datetime '0001-01-01 00:00:00'",
        "TIMESTAMP WITH TIME ZONE": "timestamp '0001-01-01 00:00:00+00'",
    }
    for kind, first in literals.items():
        mart = Dated(
            copier, f"fct_{kind[-4:].lower()}", kind=kind, filter_required=True
        )
        mart.hold(*((index, edge, "a") for index, edge in enumerate([*ends, *EDGES])))
        mart.give()
        copy_changes(copier, mart)
        assert mart.served() == mart.held()
        (query,) = copier.saw["queries"]
        condition = query["sql"].partition(" where ")[2]
        assert condition == f"`day` >= {first} or `day` is null"


def test_a_filter_the_core_cannot_write_is_refused_before_it_costs(
    copier: Copier,
) -> None:
    with pytest.raises(StepRefusal) as refused:
        copier.copy(replace(orders(1), filter_required=True))
    assert refused.value.code == "copy.plan_refused"
    assert refused.value.refused.field == "fct_orders.require_partition_filter"
    assert copier.reserved == [] and not copier.started


def test_a_large_mart_that_is_copied_whole_gives_a_warning(
    copier: Copier, caplog: pytest.LogCaptureFixture
) -> None:
    copier.give("fct_orders", order_batches(4))
    copier.give("dim_days", order_batches(4))
    size = 1024**3
    with caplog.at_level(logging.WARNING):
        copier.copy(
            replace(orders(4), logical_bytes=size + 1),
            replace(orders(4, "dim_days"), logical_bytes=size),
            limit=10 * size,
        )
    (warning,) = [each for each in caplog.messages if "marts_copy" in each]
    assert "fct_orders" in warning and str(size + 1) in warning
    assert "materialized='incremental'" in warning and "partition_by" in warning
    assert copied(copier)["fct_orders"] == {
        "read": "whole",
        "bytes": size + 1,
        "reason": "it is not partitioned by a date or time column",
    }
