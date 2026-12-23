"""Runs of a project with a mart that is copied by its changed partitions, from the
cloud's table to what is served (D5 of the spec): real builds, a real DuckLake, real
publishes, and a folder for BigQuery (cloud_build_support).

What is served is compared with the run's own table in BigQuery row by row, since a
missed partition leaves the number of rows right and a value wrong."""

import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest
from cloud_build_dbt import visit_schema, write_table
from cloud_build_support import Shop, run_schema

from metrics_book_runner.context import JobContext, StepFailed
from metrics_book_runner.refusals import StepRefusal

# Nine days of three months, the last with no date.
VISITS: list[tuple[int, str | None, str]] = [
    (1, "2026-01-05", "north"),
    (2, "2026-01-05", "south"),
    (3, "2026-01-06", "north"),
    (4, "2026-01-20", "north"),
    (5, "2026-02-01", "north"),
    (6, "2026-02-28", "south"),
    (7, "2026-03-01", "north"),
    (8, "2026-03-31", "south"),
    (9, None, "north"),
]


@pytest.fixture
def shop(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Shop:
    made = Shop(tmp_path, monkeypatch)
    made.cloud.source([(1, "ann")])
    return made


def run(shop: Shop, **arguments: object) -> JobContext:
    """One run, whose served visits are its own table's."""
    context = shop.build(**arguments)
    shop.publish(context)
    assert shop.served_visits() == shop.cloud.visit_rows(context.run_id)
    return context


def read_days(shop: Shop) -> list[tuple[str, str]]:
    """The ranges the last copy asked BigQuery for."""
    (query,) = shop.visit_queries()
    values = [value for _, _, value in query.get("parameters", [])]
    return list(zip(values[::2], values[1::2], strict=True))


def served_files(shop: Shop, folder: Path, run_id: str) -> dict[int, float]:
    """The inode of each served file of the mart, and when it was written."""
    files = (folder / "marts" / run_id / "fct_visits").glob("*.parquet")
    return {file.stat().st_ino: file.stat().st_mtime for file in files}


def test_a_run_copies_the_partitions_it_changed_and_no_other(
    shop: Shop, tmp_path: Path
) -> None:
    shop.add_visits()
    shop.cloud.visits(VISITS)
    first = run(shop)
    assert shop.visits_read(first)["reason"].startswith("it is not incremental, is new")
    # No mart was there to start from, so there was no partition to ask for.
    assert shop.cloud.readings == []

    # A changed old row, a deleted one, a new day, a row that moves to another day,
    # and a day that is then empty.
    shop.cloud.visits(
        [
            (1, "2026-01-05", "west"),
            (4, "2026-01-07", "north"),
            (10, "2026-04-01", "east"),
        ],
        delete=[6],
    )
    second = run(shop)
    dataset = run_schema(second.run_id)
    assert shop.cloud.readings == [
        # What this run copied from the served one, then what dbt left of it.
        (dataset, ("fct_orders", "fct_visits")),
        (dataset, ("fct_visits",)),
    ]
    assert shop.visits_read(second) == {
        "read": "partitions",
        # 5, 7 and 20 January, 28 February and 1 April.
        "partitions": 5,
        "bytes": 400,
    }
    assert read_days(shop) == [
        ("2026-01-05", "2026-01-06"),
        ("2026-01-07", "2026-01-08"),
        ("2026-01-20", "2026-01-21"),
        ("2026-02-28", "2026-03-01"),
        ("2026-04-01", "2026-04-02"),
    ]
    assert shop.visit_queries()[0]["rows"] == 4
    # Two were deleted from and never read: nothing was asked of March or of the
    # rows without a date, and publish linked their files.
    old = served_files(shop, tmp_path, first.run_id)
    new = served_files(shop, tmp_path, second.run_id)
    assert (len(old), len(new), len(old.keys() & new.keys())) == (4, 5, 2)

    # The rows without a date, and a merge that matches nothing.
    shop.cloud.visits([(9, None, "south")])
    third = run(shop)
    assert shop.visits_read(third)["partitions"] == 1
    assert shop.visit_queries()[0]["sql"].endswith(" where `visited_at` is null")
    shop.cloud.visits([])
    fourth = run(shop)
    assert shop.visits_read(fourth) == {
        "read": "partitions",
        "partitions": 0,
        "bytes": 0,
    }
    assert shop.visit_queries() == []
    assert served_files(shop, tmp_path, fourth.run_id) == served_files(
        shop, tmp_path, third.run_id
    )


def test_an_update_the_record_of_partitions_does_not_show_yet_is_served(
    shop: Shop,
) -> None:
    shop.add_visits()
    shop.cloud.visits(VISITS)
    run(shop)
    shop.cloud.late = True
    shop.cloud.visits([(1, "2026-01-05", "west")])
    late = shop.visits_read(run(shop))
    assert late["read"] == "whole"
    assert late["reason"].startswith("the table changed after its newest partition")
    # A run that writes nothing has nothing to miss.
    shop.cloud.visits([])
    assert shop.visits_read(run(shop))["partitions"] == 0


def test_a_lake_file_that_project_code_changed_is_never_served(
    shop: Shop, tmp_path: Path
) -> None:
    shop.add_visits()
    shop.cloud.visits(VISITS)
    run(shop)
    changed = 0
    for file in (tmp_path / "build").rglob("*.parquet"):
        held = file.read_bytes()
        if b"south" in held:
            # The same size, so nothing but its bytes tells.
            file.chmod(0o640)
            file.write_bytes(held.replace(b"south", b"zouth"))
            changed += 1
    assert changed
    # Another day of the same months, whose files are then written again.
    shop.cloud.visits([(3, "2026-01-06", "west"), (7, "2026-03-01", "west")])
    context = run(shop)
    assert shop.visits_read(context)["partitions"] == 2


def test_after_a_failed_run_and_a_rollback_the_next_copy_is_right(shop: Shop) -> None:
    shop.add_visits()
    shop.cloud.visits(VISITS)
    first = run(shop).run_id
    # A run whose test fails writes 5 January in BigQuery alone.
    shop.cloud.visits([(1, "2026-01-05", "wrong"), (11, "2026-01-05", "wrong")])
    shop.cloud.script(fail_test=True)
    shop.failed(StepFailed)
    shop.cloud.script()
    shop.cloud.visits([(7, "2026-03-01", "east")])
    second = run(shop)
    assert read_days(shop) == [("2026-03-01", "2026-03-02")]
    # Back to the first: what the second changed is not served, nor built upon.
    assert shop.roll_back() == first
    assert shop.served_visits() == shop.cloud.visit_rows(first)
    shop.cloud.visits([(3, "2026-01-06", "east")])
    third = run(shop)
    assert read_days(shop) == [("2026-01-06", "2026-01-07")]
    assert third.run_id != second.run_id
    assert (7, "north") in {(row[0], row[2]) for row in shop.served_visits()}


def test_after_a_full_refresh_the_next_copy_is_by_partitions_again(shop: Shop) -> None:
    shop.add_visits()
    shop.cloud.visits(VISITS)
    run(shop)
    shop.cloud.visits([(1, "2026-05-01", "new"), (2, "2026-05-02", "new")])
    whole = run(shop, full_refresh=True)
    assert shop.visits_read(whole)["read"] == "whole"
    assert len(shop.served_visits()) == 2
    shop.cloud.visits([(2, "2026-05-02", "newer")])
    after = run(shop)
    assert shop.visits_read(after) == {
        "read": "partitions",
        "partitions": 1,
        "bytes": 100,
    }


def test_a_copy_that_failed_leaves_the_next_one_nothing_to_miss(shop: Shop) -> None:
    shop.add_visits()
    shop.cloud.visits(VISITS)
    first = run(shop)
    shop.cloud.visits([(1, "2026-01-05", "west")])
    shop.cloud.script(stream_error="cut")
    shop.failed(StepRefusal)
    assert shop.served_visits() == shop.cloud.visit_rows(first.run_id)
    # The next one merges nothing, so only the served rows are left.
    shop.cloud.script()
    shop.cloud.visits([])
    after = run(shop)
    assert shop.visits_read(after)["partitions"] == 0


def test_partitions_that_expired_in_bigquery_leave_the_lake(shop: Shop) -> None:
    """`partition_expiration_days` drops them between the runs, without a write."""
    shop.add_visits()
    shop.cloud.visits(VISITS)
    first = run(shop)
    table = shop.cloud.folder / run_schema(first.run_id) / "fct_visits.arrow"
    kept = [row for row in shop.cloud.visit_rows(first.run_id) if row[0] > 4]
    names = visit_schema("date").names
    rows = [dict(zip(names, row, strict=True)) for row in kept]
    write_table(table, rows, visit_schema("date"))
    shop.cloud.visits([])
    after = run(shop)
    assert len(shop.served_visits()) == 5
    assert shop.visits_read(after) == {
        "read": "partitions",
        "partitions": 3,
        "bytes": 0,
    }


def test_a_changed_layout_reads_the_mart_whole_and_the_next_run_does_not(
    shop: Shop,
) -> None:
    shop.add_visits()
    shop.cloud.visits(VISITS)
    run(shop)
    shop.edit("marts/fct_visits.sql", "unique_key=", "sorted_by='shop', unique_key=")
    shop.cloud.visits([(1, "2026-01-05", "west")])
    after = run(shop)
    assert "sort keys" in shop.visits_read(after)["reason"]
    shop.cloud.visits([(1, "2026-01-05", "east")])
    assert shop.visits_read(run(shop))["partitions"] == 1


@pytest.fixture
def far_from_utc(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    with monkeypatch.context() as patch:
        patch.setenv("TZ", "Pacific/Kiritimati")
        time.tzset()
        yield
    time.tzset()


@pytest.mark.parametrize(
    ("kind", "grain"), [("timestamp", "hour"), ("datetime", "month")]
)
def test_a_server_far_from_utc_replaces_the_same_partitions(
    shop: Shop, far_from_utc: None, kind: str, grain: str
) -> None:
    """Fourteen hours ahead, where the last evening of a month is in the next one."""
    edges = [
        "2026-01-31T22:59:59.999999",
        "2026-01-31T23:00:00",
        "2026-01-31T23:59:59.999999",
        "2026-02-01T00:00:00",
        "2026-02-28T23:59:59.999999",
        "2026-03-01T00:00:00",
        None,
    ]
    shop.add_visits(kind, grain)
    shop.cloud.visits([(id, edge, "old") for id, edge in enumerate(edges)])
    run(shop)
    for id in (2, 3, 5):
        shop.cloud.visits([(id, edges[id], f"new {id}")])
        after = run(shop)
        assert shop.visits_read(after)["partitions"] == 1
        asked: list[Any] = [
            edge
            for edge in edges
            if edge is not None and same_partition(edge, str(edges[id]), grain)
        ]
        assert shop.visit_queries()[0]["rows"] == len(asked)
    # A row that crosses the edge of a month, and an hour that is then empty.
    shop.cloud.visits([(2, "2026-02-01T00:30:00", "moved")], delete=[1])
    run(shop)


def same_partition(one: str, two: str, grain: str) -> bool:
    length = {"month": 7, "hour": 13}[grain]
    return one[:length] == two[:length]


def test_a_partial_copy_of_a_mart_that_requires_a_filter(shop: Shop) -> None:
    shop.add_visits()
    shop.edit(
        "marts/fct_visits.sql",
        "unique_key=",
        "require_partition_filter=true, unique_key=",
    )
    shop.cloud.visits(VISITS)
    run(shop)
    assert "date '0001-01-01'" in shop.visit_queries()[0]["sql"]
    shop.cloud.visits([(1, "2026-01-05", "west")])
    run(shop)
    assert read_days(shop) == [("2026-01-05", "2026-01-06")]


def test_a_served_lake_that_lacks_a_row_is_put_right(shop: Shop) -> None:
    """The lake and BigQuery drifted apart between two runs that both passed."""
    shop.add_visits()
    shop.cloud.visits(VISITS)
    first = run(shop)
    # BigQuery's served table gained a row that no run of this server wrote.
    table = shop.cloud.folder / run_schema(first.run_id) / "fct_visits.arrow"
    names = visit_schema("date").names
    rows = [
        dict(zip(names, row, strict=True))
        for row in shop.cloud.visit_rows(first.run_id)
    ]
    write_table(table, [*rows, {**rows[0], "visit_id": 99}], visit_schema("date"))
    shop.cloud.visits([])
    after = run(shop)
    assert shop.visits_read(after)["partitions"] == 1
    assert 99 in {row[0] for row in shop.served_visits()}


def test_a_reading_that_missed_a_change_is_put_right_and_published(
    shop: Shop, monkeypatch: pytest.MonkeyPatch
) -> None:
    """BigQuery's record of 28 February is late, so its row is still in the lake after
    the first copy. The second one reads the mart whole, and publish takes the lake."""
    shop.add_visits()
    shop.cloud.visits(VISITS)
    first = run(shop)
    shop.cloud.visits([(10, "2026-01-05", "east")], delete=[6])
    query = shop.cloud.query

    def late(sql: str, *given: Any, **options: Any) -> list[tuple[Any, ...]]:
        rows = query(sql, *given, **options)
        if len(shop.cloud.readings) == 1:
            early.extend(row for row in rows if row[1] == "20260228")
            return rows
        # As many rows as the table has, or the mart would be read whole at once.
        kept = [
            (*row[:2], 2, *row[3:]) if row[1] == "20260105" else row for row in rows
        ]
        return [*kept, *early]

    early: list[tuple[Any, ...]] = []
    monkeypatch.setattr(shop.cloud, "query", late)
    after = run(shop)
    copies = [
        step
        for step in shop.ledger.steps
        if step["run_id"] == after.run_id and step["name"] == "marts_copy"
    ]
    assert [step["status"] for step in copies] == ["failed", "passed"]
    assert "rows differed" in shop.visits_read(after)["reason"]
    assert shop.served_visits() != shop.cloud.visit_rows(first.run_id)
    # The run after it starts from what is served, by partitions again.
    monkeypatch.setattr(shop.cloud, "query", query)
    shop.cloud.visits([(1, "2026-01-05", "west")])
    assert shop.visits_read(run(shop))["partitions"] == 1
