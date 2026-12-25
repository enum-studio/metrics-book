"""Which partitions of a mart the copy into the lake reads (D5 of
docs/specs/2026-12-23-build-in-cloud-serve-duckdb.md).

Three readings are compared: the served lake's rows for each partition, the
warehouse's record of each partition before dbt built, and the same record after
dbt's tests. Nothing here reads anything. In doubt the answer is the whole mart:
reading too much costs money, and reading too little serves a wrong number.
"""

from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from datetime import datetime, timedelta

from metrics_book_runner.warehouses.cloud_source import Partition, SourceTable

NO_DATE = "__NULL__"
OUT_OF_RANGE = "__UNPARTITIONED__"
ID_FORMATS = {"hour": "%Y%m%d%H", "day": "%Y%m%d", "month": "%Y%m", "year": "%Y"}
# A date outside these is in BigQuery's partition of out-of-range dates.
FIRST, END = datetime(1960, 1, 1), datetime(2160, 1, 1)
DATE = "DATE"
# The lake's types a mart can be partitioned by.
DATE_TYPES = frozenset({DATE, "TIMESTAMP", "TIMESTAMP WITH TIME ZONE"})
# BigQuery takes 1 MB of query text. A range names its column twice, at up to 300
# characters each, so this many stay under a third of that.
MAX_RANGES = 500
# BigQuery holds at most 10,000 partitions of a table and the two special ones.
MAX_PARTITIONS = 20_000

NOT_PARTITIONED = "it is not partitioned by a date or time column"
NOT_COPIED = "it is not incremental, is new, or was built in full"
NOT_COUNTED = "the served lake's rows could not be counted by partition"
OTHER_LAYOUT = (
    "the served lake holds it with other columns, types, partitioning or sort keys"
)
ROWS_UNKNOWN = "its partitions do not add up to its rows"
RECORD_BEHIND = (
    "the table changed after its newest partition: the record of its partitions is "
    "late, or its last change was none of a partition's rows, such as persist_docs "
    "or a delete of whole partitions"
)
UNKNOWN_PARTITION = "it has a partition the core does not know"
OUT_OF_RANGE_CHANGED = "rows with a date before 1960 or after 2159 changed"
TOO_MANY_RANGES = f"it changed in more than {MAX_RANGES} separate ranges of dates"
ROWS_DIFFERED = "its rows differed after its changed partitions were copied"
OVER_ITS_PARTITIONS = "BigQuery would have read more than the changed partitions hold"

type Range = tuple[datetime, datetime]


@dataclass(frozen=True)
class Layout:
    """How the lake holds a mart: its columns with their types, the parts of a
    column that split its files, and its sort keys."""

    columns: tuple[tuple[str, str], ...]
    partition: tuple[tuple[str, str], ...]
    sort: tuple[str, ...]


@dataclass(frozen=True)
class ServedMart:
    """What the restored lake holds of a mart. No rows for one with more partitions
    than the warehouse can have."""

    layout: Layout
    rows: Mapping[str, int] | None


@dataclass(frozen=True)
class Read:
    """What to read of one mart. `whole` says why all of it. Without it, only the
    rows in the half-open UTC ranges, and those with no date where `nulls` says so."""

    logical_bytes: int
    whole: str | None = None
    partitions: int = 0
    ranges: tuple[Range, ...] = ()
    nulls: bool = False

    @property
    def nothing(self) -> bool:
        return self.whole is None and not self.partitions


def partition_range(partition_id: str, grain: str | None, kind: str) -> Range | None:
    """The dates of one partition, or None for an id that is not one of the grain."""
    form = ID_FORMATS.get(grain or "")
    if form is None or kind not in DATE_TYPES or (grain, kind) == ("hour", DATE):
        return None
    try:
        start = datetime.strptime(partition_id, form)
    except ValueError:
        return None
    if start.strftime(form) != partition_id or not FIRST <= start < END:
        return None
    if grain == "hour":
        return start, start + timedelta(hours=1)
    if grain == "day":
        return start, start + timedelta(days=1)
    if grain == "month" and start.month < 12:
        return start, start.replace(month=start.month + 1)
    return start, start.replace(year=start.year + 1, month=1)


def merged(ranges: Iterable[Range]) -> tuple[Range, ...]:
    """The ranges in order, each run of neighbours as one."""
    joined: list[Range] = []
    for start, end in sorted(ranges):
        if joined and joined[-1][1] == start:
            joined[-1] = joined[-1][0], end
        else:
            joined.append((start, end))
    return tuple(joined)


def rows_of(reading: Mapping[str, Partition], partition_id: str) -> int:
    return reading[partition_id].rows if partition_id in reading else 0


def record_behind(
    table: SourceTable, started: datetime | None, after: Mapping[str, Partition]
) -> bool:
    """Whether a write of the table may be missing from the record of its partitions.
    A write gives the table and each partition it touches one time. `started` is the
    table's time before dbt: with the same one now, nothing was written."""
    if table.modified is None:
        return True
    if table.modified == started:
        return False
    # The table's time has milliseconds and a partition's can have more.
    return all(
        table.modified - partition.modified >= timedelta(milliseconds=1)
        for partition in after.values()
    )


def decide(
    table: SourceTable,
    layout: Layout,
    served: ServedMart | None,
    before: Mapping[str, Partition] | None,
    after: Mapping[str, Partition],
    started: datetime | None,
) -> Read:
    """What the copy reads of a mart that it will hold as `layout`. `before` is None
    for a mart that this run did not start from the served run's, and `started` is
    that table's time then."""

    def whole(reason: str) -> Read:
        return Read(table.logical_bytes, whole=reason)

    if table.partition_column is None:
        return whole(NOT_PARTITIONED)
    if before is None:
        return whole(NOT_COPIED)
    if served is None or served.rows is None:
        return whole(NOT_COUNTED)
    if served.layout != layout:
        return whole(OTHER_LAYOUT)
    if sum(partition.rows for partition in after.values()) != table.rows:
        return whole(ROWS_UNKNOWN)
    if record_behind(table, started, after):
        return whole(RECORD_BEHIND)
    kind = dict(layout.columns)[table.partition_column]
    changed: list[str] = []
    ranges: list[Range] = []
    for partition_id in sorted({*served.rows, *before, *after}):
        special = partition_id in (NO_DATE, OUT_OF_RANGE)
        dates = partition_range(partition_id, table.partition_grain, kind)
        if dates is None and not special:
            return whole(UNKNOWN_PARTITION)
        held, now = served.rows.get(partition_id, 0), rows_of(after, partition_id)
        if held == rows_of(before, partition_id) and (
            before.get(partition_id) == after.get(partition_id)
        ):
            continue
        # A merge that matches nothing leaves an empty partition: no row to move.
        if held == now == 0:
            continue
        if partition_id == OUT_OF_RANGE:
            return whole(OUT_OF_RANGE_CHANGED)
        changed.append(partition_id)
        if dates is not None:
            ranges.append(dates)
    joined = merged(ranges)
    if len(joined) > MAX_RANGES:
        return whole(TOO_MANY_RANGES)
    return Read(
        sum(after[each].logical_bytes for each in changed if each in after),
        partitions=len(changed),
        ranges=joined,
        nulls=NO_DATE in changed,
    )
