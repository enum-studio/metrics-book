import json
import sqlite3
from collections.abc import Callable
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest
from feed_support import COLUMNS, order, page

from metrics_book_runner import feed_read
from metrics_book_runner.feed_page import FeedPage
from metrics_book_runner.feed_read import (
    RULES,
    Budget,
    Feed,
    FeedError,
    Fetched,
    State,
    checked_row,
    fetch,
    goes_on,
    kept_rows,
    parse_page,
    shown_names,
)

FEED = Feed("purchasing", "orders", "/feeds/orders", "id", "weekly", COLUMNS)
ORIGIN = "https://purchasing.example.com"
NOW = datetime(2026, 12, 23, 12, tzinfo=UTC)
STATE = State("7", FEED.digest(ORIGIN), (NOW - timedelta(days=1)).isoformat())

Read = Callable[..., Fetched]


@pytest.fixture
def read(tmp_path: Path) -> Read:
    """fetch() against answers in the order they are given."""

    def run(
        *answers: tuple[int, Any, bytes],
        feed: Feed = FEED,
        base: State | None = None,
        budget: Budget | None = None,
    ) -> Fetched:
        left = list(answers)
        asked: list[str | None] = []

        class Reader:
            def page(self, after: str | None, seconds: float) -> FeedPage:
                asked.append(after)
                return FeedPage("ok", 200, left.pop(0)[2])

        target = tmp_path / "rows.sqlite"
        target.unlink(missing_ok=True)
        found = fetch(feed, ORIGIN, Reader(), base, target, budget or Budget())
        assert asked[0] == (None if base is None else base.after)
        assert left == []
        return found

    return run


def rows(tmp_path: Path, found: Fetched) -> list[dict[str, Any]]:
    path = tmp_path / "rows.sqlite"
    return list(kept_rows(path, found.feed.columns, found.feed.key, whole=found.whole))


def test_every_type_is_kept_as_the_warehouse_takes_it(
    read: Read, tmp_path: Path
) -> None:
    big = "-12345678901234567890123456789.123456789"
    found = read(page([order("1", total=big, units=2**63 - 1, later=1)], after="9"))
    assert (found.whole, found.rows, found.deleted) == (True, 1, 0)
    assert found.state.after == "9"
    assert found.undeclared == ("later",)
    assert rows(tmp_path, found) == [
        {
            "id": "1",
            "supplier": "Acme",
            "units": 2**63 - 1,
            "total": Decimal(big),
            "paid": False,
            "due": date(2026, 12, 31),
            "changed_at": datetime(2026, 12, 23, 8, 30, tzinfo=UTC),
            "_deleted": False,
        }
    ]


@pytest.mark.parametrize(
    ("column", "value"),
    [
        ("supplier", 1),
        ("supplier", "a\0b"),
        ("supplier", "\ud800"),
        ("units", True),
        ("units", 1.0),
        ("units", "1"),
        ("units", 2**63),
        ("total", 12.5),
        ("total", 12),
        ("total", "1e3"),
        ("total", " 1"),
        ("total", "1.0123456789"),
        ("total", "1" * 30),
        ("paid", 0),
        ("paid", "true"),
        ("due", "2026-02-30"),
        ("due", "20261231"),
        ("due", "2026-12-31T00:00:00Z"),
        ("changed_at", "2026-12-23T09:30:00"),
        ("changed_at", "2026-12-23"),
        ("changed_at", "0001-01-01T00:00:00+05:00"),
        ("changed_at", 1),
        ("id", None),
        ("id", ""),
        ("id", "k" * 1025),
    ],
)
def test_one_wrong_value_fails_the_feed_and_is_not_repeated(
    read: Read, column: str, value: Any
) -> None:
    with pytest.raises(FeedError) as refused:
        read(page([order("1"), order("2", **{column: value})]))
    assert column in str(refused.value)
    assert refused.value.detail["column"] == column
    # The error that quotes the value must not hang behind ours either.
    assert refused.value.__context__ is None
    if isinstance(value, str) and len(value) > 2:
        # The rule is our own fixed text, and may give the same value as its example.
        said = str(refused.value)
        for rule in RULES.values():
            said = said.replace(rule, "")
        assert value not in said


def test_null_is_a_value_and_a_column_left_out_is_not(read: Read) -> None:
    assert read(page([order("1", supplier=None, total=None)])).rows == 1
    row = order("1")
    del row["supplier"]
    with pytest.raises(
        FeedError, match=r"feeds\.column_missing: column supplier"
    ) as at:
        read(page([order("2"), row]))
    # Which column, which row, and what to send instead.
    assert "send null" in str(at.value)
    assert "(page 1, row 2)" in str(at.value)
    assert at.value.detail == {"column": "supplier", "page": 1, "row": 2}


def test_the_last_of_a_key_wins_across_pages(read: Read, tmp_path: Path) -> None:
    gone = {"id": "2", "_deleted": True}
    answers = (
        page([order("1", "Old"), order("2"), order("3")], after="8", more=True),
        page([gone, order("1", "New")], after="9"),
    )
    whole = read(*answers)
    assert (whole.rows, whole.deleted, whole.pages) == (2, 1, 2)
    assert [(r["id"], r["supplier"]) for r in rows(tmp_path, whole)] == [
        ("3", "Acme"),
        ("1", "New"),
    ]
    changes = read(*answers, base=STATE)
    assert [(r["id"], r["_deleted"]) for r in rows(tmp_path, changes)] == [
        ("3", False),
        ("2", True),
        ("1", False),
    ]
    assert changes.state == State("9", STATE.digest, STATE.full_at)


def test_a_key_of_another_type_is_one_key_however_it_is_written(
    read: Read, tmp_path: Path
) -> None:
    feed = Feed("purchasing", "orders", "/x", "total", "weekly", {"total": "decimal"})
    found = read(page([{"total": "1.5"}, {"total": "1.50"}]), feed=feed)
    assert [row["total"] for row in rows(tmp_path, found)] == [Decimal("1.50")]
    feed = Feed("purchasing", "orders", "/x", "units", "weekly", {"units": "integer"})
    found = read(page([{"units": 4, "_deleted": True}]), feed=feed, base=STATE)
    assert rows(tmp_path, found) == [{"units": 4, "_deleted": True}]


@pytest.mark.parametrize(
    ("body", "code"),
    [
        (b"private", "feeds.answer_invalid"),
        (b"[1]", "feeds.answer_invalid"),
        (b"\xff\xfe", "feeds.answer_invalid"),
        (b"[" * 100_000, "feeds.answer_invalid"),
        (page([], contract="trial-9")[2], "feeds.contract_unknown"),
        (page([], contract=["trial-1"])[2], "feeds.contract_unknown"),
        (page([], after="")[2], "feeds.answer_invalid"),
        (page([], after="a" * 1025)[2], "feeds.answer_invalid"),
        (page([], after=1)[2], "feeds.answer_invalid"),  # type: ignore[arg-type]
        (page([], more=1)[2], "feeds.answer_invalid"),  # type: ignore[arg-type]
        (page({})[2], "feeds.answer_invalid"),  # type: ignore[arg-type]
        (
            b'{"contract":"trial-1","rows":[NaN],"after":"1","more":false}',
            "feeds.answer_invalid",
        ),
    ],
)
def test_another_envelope_is_refused(body: bytes, code: str) -> None:
    with pytest.raises(FeedError) as refused:
        parse_page(body)
    assert refused.value.code == code
    assert "private" not in str(refused.value)
    assert refused.value.__context__ is None


def test_a_later_key_of_the_envelope_is_left_alone() -> None:
    assert parse_page(page([], after="5", hint="x")[2]) == ([], "5", False)


def test_the_limits_fail_the_feed(read: Read, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(feed_read, "MAX_PAGES", 2)
    with pytest.raises(FeedError, match=r"feeds\.page_limit"):
        read(page([], "1", True), page([], "2", True))
    monkeypatch.setattr(feed_read, "MAX_ROWS", 1)
    with pytest.raises(FeedError, match=r"feeds\.row_limit"):
        read(page([order("1"), order("2")]))
    ticks = iter([0.0, 1.0, 300.0])
    budget = Budget(clock=lambda: next(ticks))
    with pytest.raises(FeedError, match=r"feeds\.time_limit"):
        read(page([], "1", True), budget=budget)


def test_an_app_that_never_gets_further_is_stopped(read: Read) -> None:
    with pytest.raises(FeedError, match=r"feeds\.after_repeated"):
        read(page([], "1", True), page([], "2", True), page([], "1", True))
    with pytest.raises(FeedError, match=r"feeds\.after_repeated"):
        read(page([], STATE.after, True), base=STATE)
    # The same place with nothing more is the usual quiet hour.
    assert read(page([], STATE.after), base=STATE).state == STATE


@pytest.mark.parametrize(
    ("full", "days", "expected"),
    [
        ("daily", 0.9, True),
        ("daily", 1, False),
        ("weekly", 6.9, True),
        ("weekly", 7, False),
        ("monthly", 29, True),
        ("monthly", 30, False),
    ],
)
def test_the_whole_table_is_read_again_in_time(
    full: str, days: float, expected: bool
) -> None:
    feed = Feed("purchasing", "orders", "/x", "id", full, COLUMNS)
    digest = feed.digest(ORIGIN)
    state = State("1", digest, (NOW - timedelta(days=days)).isoformat())
    assert goes_on(feed, state, digest, NOW) is expected
    assert not goes_on(feed, None, digest, NOW)


def test_another_declaration_or_deployment_starts_over() -> None:
    digest = FEED.digest(ORIGIN)
    changed = [
        Feed("purchasing", "orders", "/other", "id", "weekly", COLUMNS),
        Feed("purchasing", "orders", "/feeds/orders", "supplier", "weekly", COLUMNS),
        Feed(
            "purchasing",
            "orders",
            "/feeds/orders",
            "id",
            "weekly",
            {**COLUMNS, "more": "text"},
        ),
    ]
    assert digest not in {feed.digest(ORIGIN) for feed in changed}
    assert digest != FEED.digest("https://purchasing.staging.example.com")
    slower = Feed("purchasing", "orders", "/feeds/orders", "id", "monthly", COLUMNS)
    assert digest == slower.digest(ORIGIN)


@pytest.mark.parametrize(
    "value",
    [
        None,
        [],
        {"after": "1"},
        {"after": 1, "digest": "d", "full_at": NOW.isoformat()},
        {"after": "1", "digest": "d", "full_at": "yesterday"},
        {"after": "1", "digest": "d", "full_at": "2026-12-23T00:00:00"},
    ],
)
def test_a_note_that_cannot_be_read_means_the_whole_table(value: object) -> None:
    assert State.read(value) is None


def test_only_what_reads_as_a_name_is_named() -> None:
    assert shown_names({"later", "anna@example.com", "12 High St"}) == (("later",), 2)


def test_the_file_is_the_workers_to_write(read: Read, tmp_path: Path) -> None:
    read(page([order("1")]))
    path = tmp_path / "rows.sqlite"
    assert path.stat().st_mode & 0o037 == 0
    with sqlite3.connect(path) as kept:
        ((text,),) = kept.execute("select row from rows").fetchall()
    assert json.loads(text)["total"] == "12.50"


def test_a_column_name_of_any_length_is_counted_once_and_not_kept() -> None:
    extra: set[str] = set()
    long = "x" * 100_000
    for name in (long, long, long + "y", "later", "\ud800"):
        checked_row(FEED, order("1", **{name: 1}), extra)
    assert max(map(len, extra)) < 100
    assert shown_names(extra) == (("later",), 3)
