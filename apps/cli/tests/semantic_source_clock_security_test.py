"""No string an allowed SQL function turns into a clock read keeps a project's
calendar replay, on Postgres or DuckDB.

A project whose semantic source qualifies (`calendar_replay_version`) has its
page answers replayed through a UTC day, and compiled SQL kept across days,
without a compile. Postgres reads 'now', 'today', 'tomorrow' and 'yesterday'
in a date or time string as the clock, so a cast or an implicit conversion of
such a string in a definition gives a different answer on a later day from
the same SQL. Each case here is a string written the ways a definition could
write it: beside every printable ASCII character but a letter (a digit, a
time, punctuation or whitespace), in any case, after a line break that joins
two strings, or behind a Unicode escape.
Each is put through every allowed function that converts a string or passes
one on, and run on both warehouses. Every one that reads the clock, decided by
its value being within a day of the warehouse's date in the same statement,
so a run across midnight decides each case alike, must be refused by
the source check in an SQL and an AQL definition alike.

A string built at run time with || keeps its SQL; the api never keeps that
answer (planFunctionOffList with "replay", masked-plan-functions_security_test).
"""

import datetime as dt
import string
from collections.abc import Iterator
from pathlib import Path

import duckdb
import psycopg
import pytest
from testkit.postgres import Database

from metrics_book.semantic_rules.aml import tokenize
from metrics_book.semantic_source import calendar_refusal

WORDS = ("now", "today", "tomorrow", "yesterday")
TYPES = ("date", "timestamp", "timestamptz")


# Postgres ends a word at any character but a letter: 'today10:00' is today.
BESIDE = [c for c in string.printable if c not in string.ascii_letters]


def spellings() -> Iterator[str]:
    for word in WORDS:
        yield from (word, word.upper(), word.title())
        for time in ("10:00", " 10:00", "1:00"):
            yield word + time
            yield time.strip() + word
        for character in BESIDE:
            yield character + word
            yield word + character


def literal(text: str) -> str:
    return "'" + text.replace("'", "''") + "'"


def cases() -> Iterator[str]:
    for text in spellings():
        quoted = literal(text)
        for kind in TYPES:
            yield f"{quoted}::{kind}"
            yield f"cast({quoted} as {kind})"
            yield f"{kind} {quoted}"
            yield f"greatest({kind} '2001-02-03', {quoted})"
            yield f"least({kind} '2091-02-03', {quoted})"
            yield f"cast(coalesce(nullif({quoted}, 'x'), 'x') as {kind})"
            yield f"date_trunc('day', cast({quoted} as {kind}))"
    for word in WORDS:
        head, tail = word[:2], word[2:]
        for line_break in ("\n", "\r", "\r\n"):
            yield f"cast('{head}'{line_break}  '{tail}' as timestamp)"
        escaped = "".join(f"!{ord(c):04X}" if c == "o" else c for c in word)
        yield f"cast(U&'{escaped}' UESCAPE '!' as timestamp)"


CASES = sorted(set(cases()))
# The detector itself: a clock function reads the clock on each warehouse.
CONTROL = "current_date"


def reads_clock(row: tuple[object, ...] | None) -> bool:
    assert row is not None
    value, today = row
    return (
        isinstance(value, dt.date)
        and isinstance(today, dt.date)
        and abs((value - today).days) <= 1
    )


@pytest.fixture(scope="module")
def postgres_reads(testkit_postgres: Database) -> set[str]:
    found = set()
    with psycopg.connect(testkit_postgres.url("postgres"), autocommit=True) as db:
        db.execute("set timezone = 'UTC'")
        for case in [*CASES, CONTROL]:
            try:
                row = db.execute(f"select ({case})::date, current_date").fetchone()
            except psycopg.Error:
                continue
            if reads_clock(row):
                found.add(case)
    return found


@pytest.fixture(scope="module")
def duckdb_reads() -> set[str]:
    found = set()
    with duckdb.connect() as db:
        db.execute("set TimeZone = 'UTC'")
        for case in [*CASES, CONTROL]:
            try:
                row = db.execute(
                    f"select cast(({case}) as date), current_date"
                ).fetchone()
            except duckdb.Error:
                continue
            if reads_clock(row):
                found.add(case)
    return found


def refused(case: str) -> bool:
    """Refused in an SQL and an AQL definition, and in a plain AML string
    that is not a name, type, format, label or description."""
    quoted = '"' + case.replace("\\", "\\\\").replace('"', '\\"') + '"'
    for definition in (f"@sql {case} ;;", f"@aql {case} ;;", f"{quoted}"):
        aml = (
            "Model m {\n  table_name: 'marts.orders'\n"
            f"  dimension d {{ type: 'date' value: {definition} }}\n}}\n"
        )
        if calendar_refusal(tokenize(aml, Path("m.model.aml")), "m.model.aml") is None:
            return False
    return True


def test_every_string_postgres_reads_as_the_clock_is_refused(
    postgres_reads: set[str],
) -> None:
    assert CONTROL in postgres_reads
    # Not vacuous: each way of writing the string reads the clock somewhere.
    assert {
        "'now'::timestamptz",
        "'_today'::date",
        "cast('tomorrow_' as date)",
        "'today10:00'::date",
        "'10:00today'::timestamp",
        "cast('tomorrow1:00' as date)",
        "greatest(date '2001-02-03', 'yesterday')",
        "cast('no'\n  'w' as timestamp)",
        "cast('no'\r  'w' as timestamp)",
        "cast(U&'n!006Fw' UESCAPE '!' as timestamp)",
    } <= postgres_reads
    assert [
        case for case in sorted(postgres_reads - {CONTROL}) if not refused(case)
    ] == []


def test_every_string_duckdb_reads_as_the_clock_is_refused(
    duckdb_reads: set[str],
) -> None:
    # DuckDB 1.5 reads no spelled clock value; any it learns is refused too.
    assert CONTROL in duckdb_reads
    assert [
        case for case in sorted(duckdb_reads - {CONTROL}) if not refused(case)
    ] == []
