"""Compares marts by value: the served ones with BigQuery's, and with DuckDB's own
build of the same project."""

import json
from collections import Counter, defaultdict
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from decimal import Context, Decimal, InvalidOperation
from typing import Any

from metrics_book.template_semantics import check

# More digits than any type of the lake has, so that nothing is rounded here.
DIGITS = Context(prec=100)
# Between the two engines money may differ by this much in one value: BigQuery divides
# in nine decimals and DuckDB rounds to the contract's four. The larger one counts.
MONEY_ABSOLUTE = Decimal("0.001")
MONEY_RELATIVE = Decimal("0.00000001")
ROUNDING = (
    "BigQuery's NUMERIC keeps nine decimals where the DuckDB contract keeps four, so a "
    "divided amount differs in its last decimals"
)
EXAMPLES = 3


@dataclass(frozen=True)
class Rows:
    """One table. json names the columns that hold a JSON document, as text or read. One
    side of a comparison is enough: DuckDB serves them as text."""

    columns: tuple[str, ...]
    rows: Sequence[tuple[Any, ...]]
    json: frozenset[str] = frozenset()


@dataclass
class Difference:
    """What differs between two versions of a mart. Nothing: they are equal."""

    problems: list[str] = field(default_factory=list)
    # The largest difference of each amount that is within the rounding rule.
    rounded: dict[str, str] = field(default_factory=dict)


def canonical(value: Any, *, is_json: bool = False) -> Any:
    """The value in one form, whichever client read it."""
    if value is None:
        return None
    if is_json:
        document = json.loads(value) if isinstance(value, str) else value
        return json.dumps(document, sort_keys=True)
    if isinstance(value, Decimal):
        # Python's own arithmetic would round to 28 digits.
        return DIGITS.normalize(value) if value else Decimal(0)
    if isinstance(value, datetime) and value.tzinfo is not None:
        return value.astimezone(UTC)
    if isinstance(value, list | tuple):
        return tuple(canonical(each) for each in value)
    if isinstance(value, bytearray | memoryview):
        return bytes(value)
    return value


def canonical_rows(table: Rows, json_columns: frozenset[str]) -> list[tuple[Any, ...]]:
    documents = [name in json_columns for name in table.columns]
    return [
        tuple(
            canonical(value, is_json=is_json)
            for value, is_json in zip(row, documents, strict=True)
        )
        for row in table.rows
    ]


def equal(served: Rows, source: Rows) -> Difference:
    """Every row, value by value, in any order."""
    found = Difference()
    if served.columns != source.columns:
        found.problems.append(f"columns {served.columns} and {source.columns}")
        return found
    # A bool equals 1 and a whole Decimal an int, so the type is part of the value.
    mine, theirs = (
        Counter(
            tuple((type(value).__name__, value) for value in row)
            for row in canonical_rows(table, served.json | source.json)
        )
        for table in (served, source)
    )
    for name, rows in (("served", mine - theirs), ("source", theirs - mine)):
        if rows:
            shown = [
                dict(zip(served.columns, (str(value) for _, value in row), strict=True))
                for row in list(rows)[:EXAMPLES]
            ]
            found.problems.append(
                f"{rows.total()} rows only in {name}, such as {shown}"
            )
    return found


def close(served: Rows, reference: Rows) -> Difference:
    """As equal, but an amount or a fraction may differ by the rounding rule. The
    difference is then named, and never passed over."""
    exact = equal(served, reference)
    if not exact.problems or served.columns != reference.columns:
        return exact
    documents = served.json | reference.json
    mine, theirs = (canonical_rows(each, documents) for each in (served, reference))
    soft = [
        position
        for position in range(len(served.columns))
        if any(isinstance(row[position], Decimal | float) for row in (*mine, *theirs))
    ]
    groups: dict[Any, tuple[list[Any], list[Any]]] = defaultdict(lambda: ([], []))
    for side, rows in enumerate((mine, theirs)):
        for row in rows:
            key = tuple(v for position, v in enumerate(row) if position not in soft)
            groups[key][side].append(tuple(row[position] for position in soft))
    found = Difference()
    largest: dict[str, Decimal] = {}

    def order(amounts: tuple[Any, ...]) -> list[tuple[bool, Any]]:
        return [(value is None, 0 if value is None else value) for value in amounts]

    for key, (ours, others) in groups.items():
        if len(ours) != len(others):
            found.problems.append(
                f"{len(ours)} served rows and {len(others)} of the reference with "
                f"{key!r:.300}"
            )
            continue
        for one, other in zip(
            sorted(ours, key=order), sorted(others, key=order), strict=True
        ):
            for position, a, b in zip(soft, one, other, strict=True):
                if a == b:
                    continue
                name = served.columns[position]
                if a is None or b is None or not within(a, b):
                    found.problems.append(f"{name} is {a} and {b} with {key!r:.300}")
                    continue
                gap = abs(Decimal(a) - Decimal(b))
                largest[name] = max(gap, largest.get(name, gap))
    found.problems = summed(found.problems)
    found.rounded = {name: f"{gap:.10f}" for name, gap in largest.items()}
    return found


def within(a: Decimal | float, b: Decimal | float) -> bool:
    one, other = Decimal(a), Decimal(b)
    allowed = max(MONEY_ABSOLUTE, MONEY_RELATIVE * max(abs(one), abs(other)))
    return abs(one - other) <= allowed


def summed(problems: list[str]) -> list[str]:
    more = len(problems) - EXAMPLES
    return [*problems[:EXAMPLES], *([f"and {more} more"] if more > 0 else [])]


def all_equal(served: Mapping[str, Rows], source: Mapping[str, Rows]) -> list[str]:
    """What differs between every served mart and its source; empty when nothing."""
    problems = [
        f"{name} is only {'served' if name in served else 'in the source'}"
        for name in sorted(served.keys() ^ source.keys())
    ]
    for name in sorted(served.keys() & source.keys()):
        problems += [
            f"{name}: {each}" for each in equal(served[name], source[name]).problems
        ]
    return problems


def answers_agree(
    expected: list[list[Any]],
    actual: list[list[Any]],
    columns: list[dict[str, Any]],
    tolerance: Decimal,
    share: Decimal,
) -> bool:
    """Whether each value is the expected one, dates by their day, or a number within
    the question's own tolerance or this share of itself."""

    def allowed(want: Any) -> Decimal:
        try:
            return max(tolerance, abs(Decimal(want)) * share)
        except (InvalidOperation, TypeError, ValueError):
            return tolerance

    return len(expected) == len(actual) and all(
        len(wanted) == len(got) == len(columns)
        and all(
            check.close([one], [other], allowed(one), [column])
            for one, other, column in zip(wanted, got, columns, strict=True)
        )
        for wanted, got in zip(expected, actual, strict=True)
    )
