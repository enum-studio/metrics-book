"""What an action gives back, held to the result its file declares.

Pure: it opens nothing and knows no secret by itself. Only declared columns leave,
each in its declared type, with the values of the run's credentials taken out. An
answer that does not fit is refused whole: a cut list would read as the full one.
"""

import json
import re
from collections.abc import Callable, Iterable, Mapping, Sequence
from datetime import date, datetime
from decimal import Decimal
from typing import Any, NoReturn
from urllib.parse import urlsplit

from metrics_book.secrets import written_redactor

MAX_ROWS = 1000
# Of the result as it is kept, in UTF-8. The sender takes no answer over 64 KiB, and a
# row without its empty columns is shorter there than here.
MAX_RESULT_BYTES = 1024 * 1024
_MAX_DIGITS = 38
_DECIMAL = re.compile(r"-?[0-9]{1,38}(?:\.[0-9]{1,38})?")
_DATE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")
# The largest whole number every reader of JSON keeps exactly.
_MAX_INTEGER = 2**53 - 1


class ResultRefusedError(ValueError):
    """The answer is not the declared result. It names a rule, never a value."""


class ResultTooLargeError(ResultRefusedError):
    """More rows or bytes than a result may have."""


def service_refused(status: int | None) -> bool:
    """Whether the answer says that the service did nothing. Only a 4xx does: after a
    5xx, a redirect or no answer, a repeat could write twice."""
    return status is not None and 400 <= status < 500


def _not_a_number(_: str) -> NoReturn:
    raise ResultRefusedError("result_not_json")


def _decimal(value: object) -> str:
    if isinstance(value, str) and _DECIMAL.fullmatch(value):
        return value
    if isinstance(value, bool) or not isinstance(value, (int, Decimal)):
        raise ResultRefusedError("result_type")
    number = Decimal(value)
    _, digits, exponent = number.as_tuple()
    # Checked before it is written out: 1e999999999 is ten characters here.
    if (
        not isinstance(exponent, int)
        or len(digits) > _MAX_DIGITS
        or abs(exponent) > _MAX_DIGITS
    ):
        raise ResultRefusedError("result_type")
    return format(number, "f")


def _cell(kind: str, value: object) -> Any:
    if value is None:
        return None
    if kind == "decimal":
        return _decimal(value)
    if kind == "bool" and isinstance(value, bool):
        return value
    if (
        kind == "integer"
        and isinstance(value, int)
        and not isinstance(value, bool)
        and abs(value) <= _MAX_INTEGER
    ):
        return value
    # Postgres keeps no NUL in text, and a lone surrogate is no UTF-8.
    if isinstance(value, str) and "\0" not in value:
        try:
            value.encode()
            if kind == "text":
                return value
            if kind == "date" and _DATE.fullmatch(value):
                return date.fromisoformat(value).isoformat()
            if kind == "timestamp":
                read = datetime.fromisoformat(value)
                if read.tzinfo is not None:
                    return read.isoformat()
        except ValueError:
            pass
    raise ResultRefusedError("result_type")


type Redact = Callable[[str], str]


def _without_secrets(kind: str, value: Any, clean: Redact) -> Any:
    if value is None or isinstance(value, bool):
        return value
    text = str(value)
    cleaned = clean(text)
    if cleaned == text:
        return value
    # Only text can say that something was taken out.
    return cleaned if kind == "text" else None


def read_result(
    declared: Mapping[str, Any], answer: bytes, secrets: Iterable[str]
) -> dict[str, list[dict[str, Any]]]:
    """The declared table's rows out of a JSON answer, under the table's name.

    The answer is the list of rows itself, or an object that holds it under the
    result's name; what else the object holds is left behind. Every row has every
    declared column, null where the service gave none.
    """
    try:
        document = json.loads(
            answer.decode("utf-8"), parse_float=Decimal, parse_constant=_not_a_number
        )
    except (ValueError, RecursionError):
        # The parser's message quotes the answer.
        raise ResultRefusedError("result_not_json") from None
    name = declared["name"]
    rows = document.get(name) if isinstance(document, dict) else document
    return _bounded({name: _table(declared, rows, written_redactor(secrets))})


def _table(declared: Mapping[str, Any], rows: object, clean: Redact) -> list[Any]:
    if not isinstance(rows, list):
        raise ResultRefusedError("result_not_a_table")
    if len(rows) > MAX_ROWS:
        raise ResultTooLargeError("result_rows")
    columns = {column["name"]: column["type"] for column in declared["columns"]}
    read: list[dict[str, Any]] = []
    for row in rows:
        if not isinstance(row, dict):
            raise ResultRefusedError("result_not_a_table")
        if not row.keys() <= columns.keys():
            raise ResultRefusedError("result_column_undeclared")
        read.append(
            {
                column: _without_secrets(kind, _cell(kind, row.get(column)), clean)
                for column, kind in columns.items()
            }
        )
    return read


def _bounded(result: dict[str, Any]) -> dict[str, Any]:
    if len(json.dumps(result, ensure_ascii=False).encode()) > MAX_RESULT_BYTES:
        raise ResultTooLargeError("result_bytes")
    return result


def read_values(
    declared: Sequence[Mapping[str, Any]],
    values: object,
    origins: Iterable[str],
    secrets: Iterable[str],
) -> dict[str, Any]:
    """What a handler gives back, by name: every declared value, null where it gave
    none, and nothing it did not declare. A `url` is on a service the action uses."""
    if not isinstance(values, dict):
        raise ResultRefusedError("result_not_values")
    try:
        # Read again from its text, so a number is as exact here as in a table.
        given: dict[str, Any] = json.loads(
            json.dumps(values), parse_float=Decimal, parse_constant=_not_a_number
        )
    except (ValueError, RecursionError):
        raise ResultRefusedError("result_not_json") from None
    if not given.keys() <= {each["name"] for each in declared}:
        raise ResultRefusedError("result_value_undeclared")
    clean = written_redactor(secrets)
    hosts = {urlsplit(origin).netloc for origin in origins}
    read: dict[str, Any] = {}
    for each in declared:
        name, kind = each["name"], each["type"]
        value = given.get(name)
        if kind == "table":
            read[name] = _table(each, [] if value is None else value, clean)
            continue
        value = _without_secrets(
            kind,
            _cell(_CELL_KINDS.get(kind, kind), value),
            clean,
        )
        if kind == "text" and value is not None and len(value) > each["max"]:
            raise ResultRefusedError("result_text_length")
        if kind == "url" and value is not None:
            _own_address(value, hosts)
        read[name] = value
    return _bounded(read)


# A value of a handler takes the names an action's fields have.
_CELL_KINDS = {"number": "decimal", "url": "text"}


def _own_address(value: str, hosts: set[str]) -> None:
    if len(value) > 2000 or not value.isascii() or not value.isprintable():
        raise ResultRefusedError("result_url")
    try:
        parts = urlsplit(value)
    except ValueError:
        raise ResultRefusedError("result_url") from None
    if (
        parts.scheme != "https"
        or parts.netloc not in hosts
        or any(sign in value for sign in ' "<>\\^`{|}')
    ):
        raise ResultRefusedError("result_url")
