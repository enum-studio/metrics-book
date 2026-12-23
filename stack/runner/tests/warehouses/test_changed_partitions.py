"""Which partitions of a mart a copy reads: the whole decision, from made-up readings.
A partition that is missed here is served with an old number and without an error."""

from collections.abc import Mapping
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest

from metrics_book_runner.warehouses import changed_partitions as changes
from metrics_book_runner.warehouses import lake_step
from metrics_book_runner.warehouses.changed_partitions import (
    Layout,
    Read,
    ServedMart,
    decide,
    merged,
    partition_range,
)
from metrics_book_runner.warehouses.cloud_source import (
    Partition,
    SourceColumn,
    SourceTable,
)

NOW = datetime(2026, 12, 23, 3, tzinfo=UTC)
LATER = NOW + timedelta(minutes=9)
KINDS = ["DATE", "TIMESTAMP", "TIMESTAMP WITH TIME ZONE"]
# Four partitions of each grain, the second next to the first.
IDS = {
    "hour": ("2026123123", "2027010100", "2027010105", "2027010106"),
    "day": ("20261231", "20270101", "20270103", "20270104"),
    "month": ("202612", "202701", "202703", "202704"),
    "year": ("2026", "2027", "2029", "2030"),
}


def part(rows: int, size: int | None = None, at: datetime = NOW) -> Partition:
    return Partition(rows, rows * 10 if size is None else size, at)


def layout(kind: str = "DATE", grain: str = "day") -> Layout:
    parts = ("year",) if grain == "year" else ("year", "month")
    return Layout(
        (("id", "BIGINT"), ("day", kind)),
        tuple(("day", each) for each in parts),
        ("day",),
    )


def read(
    served: Mapping[str, int] | None,
    before: Mapping[str, Partition] | None,
    after: Mapping[str, Partition],
    *,
    grain: str = "day",
    kind: str = "DATE",
    rows: int | None = None,
    held: Layout | None = None,
    started: datetime | None = NOW,
    **changed: Any,
) -> Read:
    counted = sum(each.rows for each in after.values()) if rows is None else rows
    table = SourceTable(
        "fct",
        (SourceColumn("id", "INT64", "BIGINT"), SourceColumn("day", kind, kind)),
        counted,
        12345,
        "day",
        grain,
        modified=max((each.modified for each in after.values()), default=NOW),
    )
    wanted = layout(kind, grain)
    return decide(
        replace(table, **changed),
        wanted,
        ServedMart(held or wanted, served),
        before,
        after,
        started,
    )


def dates(partition_id: str, grain: str) -> tuple[datetime, datetime]:
    found = partition_range(partition_id, grain, "TIMESTAMP")
    assert found is not None
    return found


GRAINS = [
    (grain, kind)
    for grain in IDS
    for kind in KINDS
    if (grain, kind) != ("hour", "DATE")
]


@pytest.mark.parametrize(("grain", "kind"), GRAINS)
def test_each_way_a_partition_changes_reads_it_and_no_other(
    grain: str, kind: str
) -> None:
    one, two, three, four = IDS[grain]
    before = {one: part(5), two: part(6), three: part(7)}
    served = {one: 5, two: 6, three: 7}

    def changed(
        after: Mapping[str, Partition], held: Mapping[str, int] = served
    ) -> Read:
        return read(held, before, after, grain=grain, kind=kind)

    assert changed(before) == Read(0)
    assert changed(before).nothing
    cases = {
        "a row was updated": {**before, two: part(6, at=LATER)},
        "the bytes alone differ": {**before, two: part(6, 61)},
        "a row was deleted, which leaves the time": {**before, two: part(5)},
        "rows alone differ": {**before, two: part(5, 60)},
        "a row was added": {**before, two: part(7, at=LATER)},
    }
    for name, after in cases.items():
        assert changed(after) == Read(
            after[two].logical_bytes, partitions=1, ranges=(dates(two, grain),)
        ), name
    # A new one.
    assert changed({**before, four: part(3)}) == Read(
        30, partitions=1, ranges=(dates(four, grain),)
    )
    # One that is gone, or was emptied: nothing to read, and rows to delete.
    for after in ({one: part(5), three: part(7)}, {**before, two: part(0, at=LATER)}):
        assert changed(after) == Read(0, partitions=1, ranges=(dates(two, grain),))
    # Neighbours are one range.
    assert changed(
        {one: part(5, at=LATER), two: part(6, at=LATER), three: part(7)}
    ) == (
        Read(110, partitions=2, ranges=((dates(one, grain)[0], dates(two, grain)[1]),))
    )
    # The lake has drifted from the table this run started from.
    for held in ({**served, two: 9}, {one: 5, three: 7}):
        assert changed(before, held) == Read(
            60, partitions=1, ranges=(dates(two, grain),)
        )
    # In the lake, and expired in BigQuery before the copy.
    assert changed(before, {**served, four: 4}) == Read(
        0, partitions=1, ranges=(dates(four, grain),)
    )


def test_rows_without_a_date_are_a_partition_like_any_other() -> None:
    before = {"20260101": part(5), "__NULL__": part(2)}
    served = {"20260101": 5, "__NULL__": 2}
    assert read(served, before, before).nothing
    updated = {**before, "__NULL__": part(2, at=LATER)}
    assert read(served, before, updated) == Read(20, partitions=1, nulls=True)
    gone = {"20260101": part(5)}
    assert read(served, before, gone) == Read(0, partitions=1, nulls=True)
    assert not read(served, before, gone).nothing
    new = {"20260101": part(5, at=LATER), "__NULL__": part(3)}
    assert read({"20260101": 5}, {"20260101": part(5)}, new) == Read(
        80, partitions=2, ranges=(dates("20260101", "day"),), nulls=True
    )


def test_an_empty_partition_that_a_merge_left_reads_nothing() -> None:
    before = {"20260101": part(5)}
    after = {**before, "__NULL__": part(0), "20260102": part(0)}
    assert read({"20260101": 5}, before, after).nothing


def test_dates_outside_bigquerys_range_read_the_mart_whole_when_they_change() -> None:
    before = {"20260101": part(5), "__UNPARTITIONED__": part(2)}
    served = {"20260101": 5, "__UNPARTITIONED__": 2}
    assert read(served, before, before).nothing
    one = {**before, "20260101": part(5, at=LATER)}
    assert read(served, before, one).partitions == 1
    for after in (
        {**before, "__UNPARTITIONED__": part(2, at=LATER)},
        {"20260101": part(5)},
    ):
        assert read(served, before, after).whole == changes.OUT_OF_RANGE_CHANGED
    drifted = {"20260101": 5, "__UNPARTITIONED__": 3}
    assert read(drifted, before, before).whole == changes.OUT_OF_RANGE_CHANGED


def test_a_reading_that_is_missing_or_incomplete_misses_no_partition() -> None:
    after = {"20260101": part(5), "20260102": part(6)}
    served = {"20260101": 5, "20260102": 6}
    assert read(served, None, after).whole == changes.NOT_COPIED
    assert read(served, {}, after).partitions == 2
    assert read(served, after, {}, rows=11).whole == changes.ROWS_UNKNOWN
    assert read(served, after, {}).partitions == 2
    assert read(None, after, after).whole == changes.NOT_COUNTED
    # The partitions add up to another number than the table's own.
    for rows in (10, 12):
        assert read(served, after, after, rows=rows).whole == changes.ROWS_UNKNOWN


def test_a_mart_the_lake_does_not_hold_the_same_way_is_read_whole() -> None:
    before = {"20260101": part(5)}
    now = layout()
    for held in (
        replace(now, columns=now.columns[:1]),
        replace(now, columns=now.columns[::-1]),
        replace(now, columns=(("id", "INTEGER"), now.columns[1])),
        replace(now, partition=(("day", "year"),)),
        replace(now, partition=(("id", "year"), ("id", "month"))),
        replace(now, partition=()),
        replace(now, sort=()),
        replace(now, sort=("day", "id")),
    ):
        found = read({"20260101": 5}, before, before, held=held)
        assert found == Read(12345, whole=changes.OTHER_LAYOUT)


@pytest.mark.parametrize(
    "unknown",
    [
        "",
        "2026",
        "202601",
        "2026010",
        "20260132",
        "2026010112",
        "19591231",
        "21600101",
        # The digits of another alphabet, which Python reads as a number.
        "2026010\uff11",
        "20260101 ",
        "__OTHER__",
        "-2026010",
    ],
)
@pytest.mark.parametrize("where", ["before", "after"])
def test_an_id_of_no_known_kind_reads_the_mart_whole(unknown: str, where: str) -> None:
    known = {"20260101": part(5)}
    odd = {**known, unknown: part(0)}
    before, after = (odd, known) if where == "before" else (known, odd)
    found = read({"20260101": 5}, before, after)
    assert found.whole == changes.UNKNOWN_PARTITION


def test_a_table_that_changed_after_its_newest_partition_is_read_whole() -> None:
    before = {"20260101": part(5), "20260102": part(6)}
    served = {"20260101": 5, "20260102": 6}
    # An update that keeps the rows, and a record that does not show it yet.
    late = read(served, before, before, modified=LATER)
    assert late == Read(12345, whole=changes.RECORD_BEHIND)
    second = NOW + timedelta(milliseconds=1)
    assert read(served, before, before, modified=second).whole == changes.RECORD_BEHIND
    # Less than the table's time can tell is no difference.
    rounded = NOW + timedelta(microseconds=999)
    assert read(served, before, before, modified=rounded).nothing
    # One write of two is in it: the newest decides.
    half = {**before, "20260102": part(6, at=NOW + timedelta(minutes=1))}
    assert read(served, before, half, modified=LATER).whole == changes.RECORD_BEHIND
    shown = {**before, "20260102": part(6, at=LATER)}
    assert read(served, before, shown, modified=LATER).partitions == 1
    # Nothing was written since the run started, whatever time a copy job left.
    assert read(served, before, before, modified=LATER, started=LATER).nothing
    # A time that BigQuery does not give proves nothing.
    assert read(served, before, before, modified=None).whole == changes.RECORD_BEHIND
    unknown = read(served, before, before, modified=None, started=None)
    assert unknown.whole == changes.RECORD_BEHIND


def test_a_mart_without_a_date_partition_is_read_whole() -> None:
    found = read({}, {}, {}, rows=5, partition_column=None, partition_grain=None)
    assert found == Read(12345, whole=changes.NOT_PARTITIONED)


def test_changes_in_too_many_places_read_the_mart_whole() -> None:
    days = [
        (datetime(2020, 1, 1) + timedelta(days=2 * index)).strftime("%Y%m%d")
        for index in range(changes.MAX_RANGES + 1)
    ]
    before = {day: part(1) for day in days}
    served = dict.fromkeys(days, 1)
    all_but_one = {day: part(1, at=LATER) for day in days[1:]}
    found = read(served, before, {**before, **all_but_one})
    assert len(found.ranges) == found.partitions == changes.MAX_RANGES
    every = {day: part(1, at=LATER) for day in days}
    assert read(served, before, every).whole == changes.TOO_MANY_RANGES
    # As many days without a gap are one range.
    days = [
        (datetime(2020, 1, 1) + timedelta(days=index)).strftime("%Y%m%d")
        for index in range(3000)
    ]
    found = read({}, {}, {day: part(1) for day in days})
    assert (found.partitions, len(found.ranges)) == (3000, 1)


@pytest.mark.parametrize(
    ("grain", "partition_id", "start", "end"),
    [
        ("hour", "2025123123", (2025, 12, 31, 23), (2026, 1, 1, 0)),
        ("hour", "2024022823", (2024, 2, 28, 23), (2024, 2, 29, 0)),
        ("hour", "2024022923", (2024, 2, 29, 23), (2024, 3, 1, 0)),
        # A day that has 23 hours in much of Europe has 24 in UTC.
        ("hour", "2026032901", (2026, 3, 29, 1), (2026, 3, 29, 2)),
        ("day", "20240228", (2024, 2, 28), (2024, 2, 29)),
        ("day", "20240229", (2024, 2, 29), (2024, 3, 1)),
        ("day", "20250228", (2025, 2, 28), (2025, 3, 1)),
        ("day", "20251231", (2025, 12, 31), (2026, 1, 1)),
        ("month", "202412", (2024, 12, 1), (2025, 1, 1)),
        ("month", "202402", (2024, 2, 1), (2024, 3, 1)),
        ("month", "202511", (2025, 11, 1), (2025, 12, 1)),
        ("year", "2024", (2024, 1, 1), (2025, 1, 1)),
        # The first and the last that BigQuery has.
        ("day", "19600101", (1960, 1, 1), (1960, 1, 2)),
        ("year", "1960", (1960, 1, 1), (1961, 1, 1)),
        ("day", "21591231", (2159, 12, 31), (2160, 1, 1)),
        ("month", "215912", (2159, 12, 1), (2160, 1, 1)),
    ],
)
def test_a_partition_is_a_half_open_range_in_utc(
    grain: str, partition_id: str, start: tuple[int, ...], end: tuple[int, ...]
) -> None:
    wanted = (datetime(*start), datetime(*end))  # type: ignore[arg-type]
    for kind in KINDS:
        found = partition_range(partition_id, grain, kind)
        assert found == (None if (grain, kind) == ("hour", "DATE") else wanted)


def test_no_range_for_another_grain_or_type() -> None:
    for grain, partition_id in (("week", "20260101"), (None, "20260101"), ("day", "")):
        assert partition_range(partition_id, grain, "DATE") is None
    assert partition_range("20260101", "day", "BIGINT") is None


def test_only_neighbours_are_merged() -> None:
    day = [datetime(2026, 1, each) for each in range(1, 9)]
    ranges = [(day[4], day[5]), (day[0], day[1]), (day[1], day[2]), (day[6], day[7])]
    assert merged(ranges) == ((day[0], day[2]), (day[4], day[5]), (day[6], day[7]))
    assert merged([]) == ()


def test_the_lake_step_names_the_partitions_as_the_core_does() -> None:
    """It imports nothing but the standard library and DuckDB, so it has its own."""
    assert changes.ID_FORMATS == lake_step.PARTITION_IDS
    assert set(lake_step.DATE_TYPES) == changes.DATE_TYPES
    assert lake_step.MAX_PARTITIONS == changes.MAX_PARTITIONS
    statement = lake_step.count_statement("fct", "day", "day")
    for word in (changes.NO_DATE, changes.OUT_OF_RANGE):
        assert f"'{word}'" in statement
    for edge in (changes.FIRST, changes.END):
        assert f"timestamp '{edge:%Y-%m-%d}'" in statement
