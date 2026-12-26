"""An app's feed, read and loaded by the runner's own code. The same loads go to the
cloud and to a DuckDB file, so the two tables can be compared row by row."""

import json
from collections.abc import Mapping
from datetime import date, datetime
from decimal import Decimal
from pathlib import Path
from typing import Any, Protocol

from e2e_compare import Rows

from metrics_book_runner.context import JobContext
from metrics_book_runner.feed_page import FeedPage
from metrics_book_runner.feed_read import (
    DELETED,
    Budget,
    Feed,
    Fetched,
    State,
    fetch,
)
from metrics_book_runner.jobs import feeds, load

FEED = Feed(
    app="e2e_orders",
    name="orders",
    path="/feeds/orders",
    key="id",
    full="weekly",
    columns={
        "id": "text",
        "units": "integer",
        "total": "decimal",
        "paid": "bool",
        "due": "date",
        "saved_at": "timestamp",
        "supplier": "text",
    },
)
DATASET = f"raw_{FEED.app}"
ORIGIN = "https://orders.example.com"
PAGE_ROWS = 100
# What a value of the feed is once it is in a table.
READ = {
    "decimal": Decimal,
    "date": date.fromisoformat,
    "timestamp": datetime.fromisoformat,
}


class Runner(Protocol):
    def context(self, **arguments: object) -> JobContext: ...


def order(number: int, **changed: object) -> dict[str, object]:
    """One order. Every type has empty values, and amounts use all nine decimals."""
    row: dict[str, object] = {
        "id": f"o-{number}",
        "units": number - 5,
        "total": f"{number * 7}.{number:09d}",
        "paid": number % 2 == 0,
        "due": f"2026-12-{number % 28 + 1:02d}",
        "saved_at": f"2026-10-25T01:59:59.{number:06d}+02:00",
        "supplier": f'Søren & "Åse" \\ {number}\n',
    }
    empty = list(row)[1:][number % 12 : number % 12 + 1]
    return {**row, **dict.fromkeys(empty), **changed}


class Orders:
    """The app: what it holds, and every change under a number of its own."""

    def __init__(self) -> None:
        self.held: dict[str, dict[str, object] | None] = {}
        self.changes: list[str] = []

    def save(self, *rows: dict[str, object]) -> None:
        for row in rows:
            self.held[str(row["id"])] = row
            self.changes.append(str(row["id"]))

    def delete(self, *keys: str) -> None:
        for key in keys:
            self.held[key] = None
            self.changes.append(key)

    def page(self, after: str | None, seconds: float) -> FeedPage:
        begin = int(after or 0)
        end = min(begin + PAGE_ROWS, len(self.changes))
        rows = [
            self.held[key] or {"id": key, DELETED: True}
            for key in self.changes[begin:end]
        ]
        document = {
            "contract": "trial-1",
            "rows": rows,
            "after": str(end),
            "more": end < len(self.changes),
        }
        return FeedPage("ok", 200, json.dumps(document).encode())

    def rows(self) -> Rows:
        """The table as it must be: what is held, and nothing that was deleted."""
        return Rows(
            tuple(FEED.columns),
            [
                tuple(
                    READ[kind](row[column])  # type: ignore[operator]
                    if kind in READ and row[column] is not None
                    else row[column]
                    for column, kind in FEED.columns.items()
                )
                for row in self.held.values()
                if row is not None
            ],
        )


def load_feed(
    runner: Runner, orders: Orders, base: State | None
) -> tuple[Fetched, Mapping[str, Any]]:
    """What the feeds job does with one app: reads the changes since base, or the whole
    table without it, and loads them in the load child. What was read, and what the
    child answered."""
    context = runner.context()
    with load.load_folder(None, load.FEEDS_PREFIX) as (work, work_fd):
        folder = work / "read"
        folder.mkdir()
        target = folder / f"{FEED.name}.sqlite"
        fetched = fetch(FEED, ORIGIN, orders, base, target, Budget())
        feeds.write_input(folder, FEED.app, [fetched])
        context.warehouse.refuse_unsafe_build_file()
        context.warehouse.prepare_load([DATASET])
        result = load.run_load_child(
            context,
            FEED.app,
            (work, work_fd),
            ["--feeds-input", str(folder)],
            floor=0,
            ceiling=load.scratch_ceiling(work_fd, 0, None),
        )
        answer: dict[str, Any] = json.loads(Path(result).read_text())
    return fetched, answer


def feed_rows(table: Rows) -> Rows:
    """The feed's own columns, without those that dlt adds. No row that is still there
    is marked as deleted."""
    marks = {row[table.columns.index(DELETED)] for row in table.rows}
    assert marks <= {False}, marks
    places = [table.columns.index(column) for column in FEED.columns]
    return Rows(
        tuple(FEED.columns),
        [tuple(row[place] for place in places) for row in table.rows],
    )
