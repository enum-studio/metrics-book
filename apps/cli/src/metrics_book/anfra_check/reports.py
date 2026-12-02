"""The queries and filters a report declares, read out of its HTML.

A report is one HTML file that calls `app.createQuery(name, { dataset, aql })`
and `app.createFilter(name, { dataset, field })`. The check can only judge what
is written out, so every name, dataset, aql and field must be a literal. This is
a scanner for those calls, not a JavaScript parser: it skips strings and
comments so a brace inside one does not end an object early.
"""

import re
from dataclasses import dataclass
from typing import Literal

CALL = re.compile(r"\.create(Query|Filter)\s*\(")
SEPARATOR = re.compile(r"\s*,\s*\{")
KEY = re.compile(r"([A-Za-z_]\w*)\s*:\s*")
QUOTES = "'\"`"
# What may follow a value that is only a literal, not the start of an expression.
VALUE_ENDS = ",})"
LITERALS = "a report's queries must be literals, so mb check can validate them"


@dataclass(frozen=True)
class Declaration:
    kind: Literal["query", "filter"]
    name: str
    dataset: str
    text: str
    """The aql of a query, or the field of a filter."""
    line: int
    """Where text starts in the report, which anfra's own line numbers count from."""


@dataclass(frozen=True)
class Problem:
    line: int
    message: str


@dataclass(frozen=True)
class StringLiteral:
    value: str
    start: int
    end: int


def declarations(html: str) -> tuple[list[Declaration], list[Problem]]:
    """Every query and filter of html that names a field, and what cannot be read.

    A filter with no `field` is a manual one (a fixed list of options) and
    reads no data, so there is nothing to check.
    """
    found: list[Declaration] = []
    problems: list[Problem] = []
    for call in CALL.finditer(html):
        kind: Literal["query", "filter"] = (
            "query" if call.group(1) == "Query" else "filter"
        )
        line = html.count("\n", 0, call.start()) + 1
        name = _literal(html, call.end())
        opening = SEPARATOR.match(html, name.end) if name else None
        properties = _properties(html, opening.end() - 1) if opening else {}
        if kind == "filter" and opening and "field" not in properties:
            continue
        dataset = _property(html, properties, "dataset")
        text = _property(html, properties, "aql" if kind == "query" else "field")
        if name is None or dataset is None or text is None:
            label = f"{kind} '{name.value}'" if name else kind
            problems.append(Problem(line, f"{label}: {LITERALS}"))
        else:
            starts_on = html.count("\n", 0, text.start) + 1
            found.append(
                Declaration(kind, name.value, dataset.value, text.value, starts_on)
            )
    return found, problems


def _property(html: str, properties: dict[str, int], key: str) -> StringLiteral | None:
    return _literal(html, properties[key]) if key in properties else None


def _literal(html: str, start: int) -> StringLiteral | None:
    """The string at start, if it is one with nothing interpolated or joined to it."""
    start = _after_space(html, start)
    if html[start : start + 1] not in tuple(QUOTES):
        return None
    end = _end_of_string(html, start)
    if end is None or (html[start] == "`" and "${" in html[start:end]):
        return None
    if html[_after_space(html, end) :][:1] not in tuple(VALUE_ENDS):
        return None
    return StringLiteral(html[start + 1 : end - 1], start, end)


def _properties(html: str, brace: int) -> dict[str, int]:
    """Where the value of each key of the object opening at brace starts."""
    found: dict[str, int] = {}
    depth = 0
    i = brace
    while i < len(html):
        char = html[i]
        if char in QUOTES:
            end = _end_of_string(html, i)
            if end is None:
                break
            i = end
            continue
        if html.startswith(("//", "/*"), i):
            i = _end_of_comment(html, i)
            continue
        if char in "{[(":
            depth += 1
        elif char in "}])":
            depth -= 1
            if depth == 0:
                break
        elif depth == 1 and (key := KEY.match(html, i)):
            found.setdefault(key.group(1), key.end())
            i = key.end()
            continue
        i += 1
    return found


def _end_of_string(html: str, start: int) -> int | None:
    i = start + 1
    while i < len(html):
        if html[i] == "\\":
            i += 2
        elif html[i] == html[start]:
            return i + 1
        else:
            i += 1
    return None


def _end_of_comment(html: str, start: int) -> int:
    closing = "\n" if html.startswith("//", start) else "*/"
    end = html.find(closing, start + 2)
    return len(html) if end == -1 else end + len(closing)


def _after_space(html: str, start: int) -> int:
    while html[start : start + 1].isspace():
        start += 1
    return start
