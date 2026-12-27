"""Reads one declared feed of an app, checks every value and keeps the rows on disk.

Nothing here opens the warehouse or needs the build lock. The app's answers are
data from outside: a value of another type than the declared one fails the feed, and
what is said of it names a column and a rule, never a value, the app's `after` or
the credential (docs/specs/2026-12-23-apps-and-their-contracts.md, D8).
"""

import hashlib
import json
import os
import re
import sqlite3
import time
from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import closing
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from typing import Any, Final, Protocol

from metrics_book.project.app_files import CONTRACTS, AppFile, load_app_files
from metrics_book_runner.feed_page import FeedPage

DELETED: Final = "_deleted"
MAX_PAGES: Final = 2_000
MAX_ROWS: Final = 1_000_000
APP_SECONDS: Final = 300.0
MAX_AFTER: Final = 1024
MAX_KEY: Final = 1024
# How old the last whole table may be.
FULL_EVERY: Final = {
    "daily": timedelta(days=1),
    "weekly": timedelta(days=7),
    "monthly": timedelta(days=30),
}
# An undeclared column is named in the run only when it reads as a name: an app that
# sends a map by customer has values where the names belong.
SHOWN_NAME: Final = re.compile(r"[A-Za-z_][A-Za-z0-9_]{0,62}")
MAX_SHOWN: Final = 20

DECIMAL: Final = re.compile(r"-?[0-9]{1,38}(?:\.[0-9]{1,9})?")
DATE: Final = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")
TIMESTAMP: Final = re.compile(
    r"([0-9]{4}-[0-9]{2}-[0-9]{2})[Tt]([0-9]{2}:[0-9]{2}:[0-9]{2})(\.[0-9]{1,9})?"
    r"([Zz]|[+-][0-9]{2}:[0-9]{2})"
)

RULES: Final = {
    "text": "a string, without the character U+0000",
    "integer": "a JSON whole number of 64 bits",
    "decimal": 'a string such as "12.50", with at most 29 digits before the point '
    "and 9 after it",
    "bool": "true or false",
    "date": 'a string such as "2026-12-23"',
    "timestamp": 'RFC 3339 with an offset, such as "2026-12-23T09:30:00Z"',
}


class FeedError(Exception):
    """Why a feed was not loaded: a code, and words that hold no value of the app's."""

    def __init__(self, code: str, message: str, **detail: str | int | None) -> None:
        super().__init__(f"{code}: {message}")
        self.code = code
        self.message = message
        self.detail = {k: v for k, v in detail.items() if v is not None}


@dataclass(frozen=True)
class Feed:
    app: str
    name: str
    path: str
    key: str
    full: str
    columns: Mapping[str, str]  # each column's declared type

    @property
    def step(self) -> str:
        return f"{self.app}.{self.name}"

    def digest(self, origin: str) -> str:
        """What the rows depend on. The origin is part of it: another deployment of
        the app counts its changes on its own."""
        return hashlib.sha256(
            json.dumps(
                [origin, self.path, self.key, sorted(self.columns.items())]
            ).encode()
        ).hexdigest()


def feeds_of(app: AppFile) -> tuple[Feed, ...]:
    return tuple(
        Feed(
            app.name,
            name,
            feed["path"],
            feed["key"],
            feed.get("full", "weekly"),
            {column: spec["type"] for column, spec in feed["columns"].items()},
        )
        for name, feed in sorted(app.document.get("feeds", {}).items())
    )


def apps_with_feeds(root: Path) -> tuple[AppFile, ...]:
    return tuple(app for app in load_app_files(root) if app.document.get("feeds"))


def token_name(app: str) -> str:
    """The secret the app's feeds are read with, as `mb check` asks for it."""
    return f"SOURCES__{app.upper()}__TOKEN"


@dataclass(frozen=True)
class State:
    """What a load left: where the next one goes on from."""

    after: str
    digest: str
    full_at: str  # ISO 8601, when the last whole table was read

    @classmethod
    def read(cls, value: object) -> "State | None":
        if not isinstance(value, dict) or set(value) != {"after", "digest", "full_at"}:
            return None
        if not all(isinstance(item, str) for item in value.values()):
            return None
        try:
            if datetime.fromisoformat(value["full_at"]).tzinfo is None:
                return None
        except ValueError:
            return None
        return cls(**value)


def goes_on(feed: Feed, state: State | None, digest: str, now: datetime) -> bool:
    """Whether the changes since the last load are enough. Else the whole table."""
    return (
        state is not None
        and state.digest == digest
        and now - datetime.fromisoformat(state.full_at) < FULL_EVERY[feed.full]
    )


@dataclass
class Budget:
    """What one app may take in a run, across its feeds."""

    clock: Callable[[], float] = time.monotonic
    pages: int = 0
    rows: int = 0
    ends: float = field(init=False)

    def __post_init__(self) -> None:
        self.ends = self.clock() + APP_SECONDS

    def left(self) -> float:
        left = self.ends - self.clock()
        if left <= 0:
            raise FeedError(
                "feeds.time_limit",
                f"an app's feeds take at most {APP_SECONDS:g} seconds a run",
            )
        return left


@dataclass(frozen=True)
class Fetched:
    feed: Feed
    whole: bool
    state: State
    # The state the changes follow from; None for the whole table.
    base: State | None
    pages: int
    rows: int
    deleted: int
    undeclared: tuple[str, ...]
    unnamed: int  # undeclared columns whose name is not shown


def _strict(constant: str) -> Any:
    raise ValueError("not JSON")


def parse_page(body: bytes) -> tuple[list[Any], str, bool]:
    """The rows, the app's next `after` and whether there is more. Keys nobody asked
    for are left alone: the contract only grows (D16)."""

    def refuse(rule: str) -> FeedError:
        return FeedError("feeds.answer_invalid", rule)

    document: object = None
    # Outside the handler, so the error that quotes the answer is not kept.
    readable = True
    try:
        document = json.loads(body.decode("utf-8"), parse_constant=_strict)
    except (ValueError, RecursionError):
        readable = False
    if not readable or not isinstance(document, dict):
        raise refuse("the answer is not a JSON object")
    if document.get("contract") not in CONTRACTS:
        raise FeedError(
            "feeds.contract_unknown",
            f"the answer must say contract {' or '.join(CONTRACTS)}",
        )
    rows, following, more = (document.get(key) for key in ("rows", "after", "more"))
    if not isinstance(rows, list):
        raise refuse("rows must be a list")
    if not isinstance(more, bool):
        raise refuse("more must be true or false")
    if (
        not isinstance(following, str)
        or not following
        or len(following) > MAX_AFTER
        or not _storable(following)
    ):
        raise refuse(f"after must be a string of 1 to {MAX_AFTER} characters")
    return rows, following, more


def _storable(value: str) -> bool:
    # A lone surrogate is valid JSON and no text a warehouse holds.
    return "\0" not in value and not any("\ud800" <= c <= "\udfff" for c in value)


def _value(kind: str, value: object) -> object:
    """The value as it is kept, or a ValueError. Nothing is coerced: 1 is no text,
    "1" is no integer and 1.5 is no decimal, since a float already lost digits."""
    if kind == "bool":
        if isinstance(value, bool):
            return value
    elif kind == "integer":
        if type(value) is int and -(2**63) <= value < 2**63:
            return value
    elif isinstance(value, str):
        if kind == "text" and _storable(value):
            return value
        if kind == "decimal" and DECIMAL.fullmatch(value):
            number = Decimal(value)
            if number.is_zero() or number.adjusted() < 29:
                return value
        if kind == "date" and DATE.fullmatch(value):
            return date.fromisoformat(value).isoformat()
        if kind == "timestamp" and (parts := TIMESTAMP.fullmatch(value)):
            day, clock, fraction, offset = parts.groups()
            zone = "+00:00" if offset in "Zz" else offset
            # Warehouses keep microseconds; what is finer is left off.
            read = datetime.fromisoformat(f"{day}T{clock}{(fraction or '')[:7]}{zone}")
            return read.astimezone(UTC).isoformat()
    raise ValueError(kind)


def kept_name(name: str) -> str:
    """What is kept of a column nobody declared, to count it once: a name that may
    be shown as it is, any other as a digest, since an app may send names of
    megabytes."""
    if SHOWN_NAME.fullmatch(name):
        return name
    return "#" + hashlib.sha256(name.encode(errors="surrogatepass")).hexdigest()


def checked_row(
    feed: Feed, row: object, extra: set[str]
) -> tuple[str, dict[str, object] | None]:
    """The row's key as text and its declared values; None for a deleted row."""
    if not isinstance(row, dict):
        raise FeedError("feeds.row_invalid", "each row must be a JSON object")
    deleted = row.get(DELETED, False)
    if not isinstance(deleted, bool):
        raise FeedError("feeds.row_invalid", f"{DELETED} must be true or false")
    extra.update(map(kept_name, row.keys() - feed.columns.keys() - {DELETED}))
    values: dict[str, object] = {}
    for column, kind in feed.columns.items():
        if deleted and column != feed.key:
            continue
        if column not in row:
            raise FeedError(
                "feeds.column_missing",
                f"column {column} is declared and a row leaves it out; send null "
                "where there is no value",
                column=column,
            )
        value = row[column]
        if value is None and column != feed.key:
            values[column] = None
            continue
        fits = True
        try:
            values[column] = _value(kind, value)
        except (ValueError, OverflowError):
            fits = False
        if not fits:
            raise FeedError(
                "feeds.value_invalid",
                f"column {column} must be {RULES[kind]}"
                + (", and never null: it is the key" if column == feed.key else ""),
                column=column,
            )
    key = values[feed.key]
    text = key if isinstance(key, str) else json.dumps(key)
    if feed.columns[feed.key] == "decimal":
        # 1.5 and 1.50 are one key.
        number = Decimal(text)
        text = "0" if number.is_zero() else format(number, ".9f")
    if not text or len(text) > MAX_KEY:
        raise FeedError(
            "feeds.key_invalid",
            f"the key {feed.key} must hold 1 to {MAX_KEY} characters",
            column=feed.key,
        )
    return text, None if deleted else values


def shown_names(extra: set[str]) -> tuple[tuple[str, ...], int]:
    named = sorted(name for name in extra if SHOWN_NAME.fullmatch(name))[:MAX_SHOWN]
    return tuple(named), len(extra) - len(named)


class PageReader(Protocol):
    def page(self, after: str | None, seconds: float) -> FeedPage: ...


# Keeps an app that sends new column names in every row from filling the memory.
MAX_EXTRA: Final = 1000


def fetch(
    feed: Feed,
    origin: str,
    reader: PageReader,
    base: State | None,
    target: Path,
    budget: Budget,
    *,
    before_page: Callable[[], None] = lambda: None,
) -> Fetched:
    """Every page of the feed, checked, in one file at `target`; the changes since
    `base`, or the whole table without it. Fails with nothing to load."""
    started = datetime.now(UTC)
    after = None if base is None else base.after
    seen = set() if after is None else {after}
    extra: set[str] = set()
    pages = 0
    # Readable by the load child and written by nobody else.
    os.close(os.open(target, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o640))
    with closing(sqlite3.connect(target)) as kept:
        kept.execute("pragma journal_mode = off")
        kept.execute("pragma synchronous = off")
        kept.execute("create table rows (key text primary key, row text)")
        while True:
            before_page()
            if budget.pages >= MAX_PAGES:
                raise FeedError(
                    "feeds.page_limit", f"an app sends at most {MAX_PAGES} pages a run"
                )
            budget.pages += 1
            pages += 1
            page = reader.page(after, budget.left())
            if page.reason != "ok":
                raise _unread(page.reason, page.status)
            rows, following, more = parse_page(page.body)
            budget.rows += len(rows)
            if budget.rows > MAX_ROWS:
                raise FeedError(
                    "feeds.row_limit", f"an app sends at most {MAX_ROWS} rows a run"
                )
            for position, row in enumerate(rows, start=1):
                refused: FeedError | None = None
                try:
                    key, values = checked_row(feed, row, extra)
                except FeedError as error:
                    refused = error
                # Raised out here, so nothing that quotes the row hangs behind it.
                if refused is not None:
                    raise FeedError(
                        refused.code,
                        f"{refused.message} (page {pages}, row {position})",
                        **refused.detail,
                        page=pages,
                        row=position,
                    )
                kept.execute(
                    "insert or replace into rows values (?, ?)",
                    (key, None if values is None else json.dumps(values)),
                )
                if len(extra) > MAX_EXTRA:
                    raise FeedError(
                        "feeds.answer_invalid",
                        f"rows hold more than {MAX_EXTRA} columns nobody declared",
                    )
            kept.commit()
            if more and following in seen:
                raise FeedError(
                    "feeds.after_repeated",
                    "the answer says more is true and gives an after it gave before",
                )
            seen.add(following)
            after = following
            # A page that took the last of the time is a whole answer all the same.
            if not more:
                break
        live, deleted = kept.execute(
            "select count(row), count(*) - count(row) from rows"
        ).fetchone()
    digest = feed.digest(origin)
    named, unnamed = shown_names(extra)
    return Fetched(
        feed,
        base is None,
        State(after, digest, started.isoformat() if base is None else base.full_at),
        base,
        pages,
        live,
        deleted,
        named,
        unnamed,
    )


UNREAD: Final = {
    "address": "the app's host has no public address",
    "network": "the app could not be reached over https",
    "timeout": "the app did not answer in time",
    "too_large": "a page may hold at most 5 MiB",
    "redirect": "the app answered with a redirect, and a feed follows none",
    "http": "the app did not answer 200",
}


def _unread(reason: str, status: int | None) -> FeedError:
    words = UNREAD.get(reason, "the app's answer is not valid HTTP")
    said = "" if status is None else f" (HTTP {status})"
    return FeedError(f"feeds.{reason}", words + said, http_status=status)


READERS: Final[Mapping[str, Callable[[Any], Any]]] = {
    "decimal": Decimal,
    "date": date.fromisoformat,
    "timestamp": datetime.fromisoformat,
}


def kept_rows(
    path: Path, columns: Mapping[str, str], key: str, *, whole: bool
) -> Iterator[dict[str, Any]]:
    """The rows of one file as the warehouse gets them. The whole table leaves the
    deleted ones out; changes carry them, marked, for the merge to remove."""
    readers = {
        column: READERS[kind] for column, kind in columns.items() if kind in READERS
    }
    source = f"{path.as_uri()}?mode=ro&immutable=1"
    with closing(sqlite3.connect(source, uri=True)) as kept:
        for text, row in kept.execute("select key, row from rows order by rowid"):
            if row is None:
                if whole:
                    continue
                value: Any = json.loads(text) if columns[key] in PLAIN else text
                values = {key: value}
            else:
                values = json.loads(row)
            for column, read in readers.items():
                if values.get(column) is not None:
                    values[column] = read(values[column])
            values[DELETED] = row is None
            yield values


# Key types whose kept text is JSON: the others are kept as strings.
PLAIN: Final = frozenset({"integer", "bool"})


def undeclared_said(names: Sequence[str], unnamed: int) -> str:
    said = ", ".join(names)
    if unnamed:
        said += f"{' and ' if said else ''}{unnamed} not named here"
    return said
