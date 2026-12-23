"""Escape backslash, table pipes and Cc/Cf/Cs/Co/Cn/Zl/Zp.

Render null and empty as none. Cap cells at 1,000 characters with
"[truncated; full text in --json]". A literal is text in double quotes
with the quote escaped, so a remote value inside a structured line cannot
end early or forge the line's separators; numbers and booleans stay bare.
"""

import json
import re
import unicodedata
from collections.abc import Iterator

from metrics_book.remote import JsonValue

_MAX_CELL_CHARS = 1000
_TRUNCATION_MARKER = "[truncated; full text in --json]"
_ESCAPED_CATEGORIES = {"Cc", "Cf", "Cs", "Co", "Cn", "Zl", "Zp"}
# Characters outside those categories that a terminal draws as nothing: fillers
# and variation selectors.
_DRAWN_AS_NOTHING = re.compile(
    "[\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f\u2800\u3164\ufe00-\ufe0f\uffa0"
    "\U000e0100-\U000e01ef]"
)


def _characters(value: str, *, table: bool, quoted: bool) -> Iterator[str]:
    for char in value:
        if char == "\\":
            yield "\\\\"
        elif quoted and char == '"':
            yield '\\"'
        elif table and char == "|":
            yield "\\|"
        elif unicodedata.category(char) in _ESCAPED_CATEGORIES:
            yield json.dumps(char, ensure_ascii=True)[1:-1]
        else:
            yield char


def _parts(value: JsonValue, *, table: bool, quoted: bool) -> Iterator[str]:
    if value is None or value == "" or value == [] or value == {}:
        yield "none"
    elif isinstance(value, list):
        for index, item in enumerate(value):
            if index:
                yield ", "
            yield from _parts(item, table=table, quoted=quoted)
    elif isinstance(value, dict):
        serialized = json.dumps(
            value, ensure_ascii=True, sort_keys=True, separators=(",", ":")
        )
        yield from _characters(serialized, table=table, quoted=quoted)
    elif isinstance(value, bool):
        yield "true" if value else "false"
    elif isinstance(value, str | int | float):
        yield from _characters(str(value), table=table, quoted=quoted)
    else:
        raise TypeError("Display cells accept JSON values only.")


def _bounded(parts: Iterator[str], maximum: int) -> str:
    kept: list[str] = []
    length = 0
    overflow = False
    for part in parts:
        if length + len(part) > maximum:
            overflow = True
            break
        kept.append(part)
        length += len(part)
    if not overflow:
        return "".join(kept)

    limit = maximum - len(_TRUNCATION_MARKER)
    prefix: list[str] = []
    length = 0
    for part in kept:
        if length + len(part) > limit:
            break
        prefix.append(part)
        length += len(part)
    return "".join(prefix) + _TRUNCATION_MARKER


def visible(text: str, *, keep: str = "\n\t") -> str:
    """The whole text for a terminal, each character that could hide or move
    other text written as an escape. Those in keep stay."""
    return "".join(
        json.dumps(char)[1:-1]
        if char not in keep
        and (
            unicodedata.category(char) in _ESCAPED_CATEGORIES
            or _DRAWN_AS_NOTHING.match(char)
        )
        else char
        for char in text
    )


def cell(value: JsonValue, *, table: bool = False) -> str:
    """Format one deterministic, bounded plain-terminal cell."""
    return _bounded(_parts(value, table=table, quoted=False), _MAX_CELL_CHARS)


def literal(value: JsonValue) -> str:
    """Format one value as a bounded literal: text quoted, numbers and none bare."""
    if value is None or value == "" or value == [] or value == {}:
        return "none"
    if isinstance(value, bool | int | float):
        return cell(value)
    body = _bounded(_parts(value, table=False, quoted=True), _MAX_CELL_CHARS - 2)
    return f'"{body}"'
