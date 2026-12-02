import json
import os
import stat
from pathlib import Path

from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.remote import JsonValue
from metrics_book.remote.display import cell, literal
from metrics_book.remote.store import credentials_path


def _file_refusal(rule: str, value: int | None = None) -> RefusalError:
    return refuse(
        codes.USAGE,
        rule,
        field="file",
        value=value,
        suggestion="Use --file query.aql, a regular UTF-8 file up to 400,000 bytes.",
        exit_code=2,
    )


def query_file(path: str) -> str:
    if path == "-":
        raise _file_refusal("stdin is not a query file.")
    try:
        resolved = Path(path).resolve()
        if resolved.is_relative_to(credentials_path().parent.resolve()):
            raise _file_refusal(
                "Query files must be outside the private credential directory."
            )
        # Nonblocking open prevents a FIFO substituted for the file from waiting.
        with os.fdopen(os.open(resolved, os.O_RDONLY | os.O_NONBLOCK), "rb") as source:
            opened = os.fstat(source.fileno())
            if not stat.S_ISREG(opened.st_mode):
                raise _file_refusal("Read a regular query file.")
            try:
                private = credentials_path().parent.stat()
            except FileNotFoundError:
                private = None
            # APFS case aliases and firmlinks need filesystem identity, not spelling.
            if private is not None and (
                os.path.samestat(opened, private)
                or any(
                    os.path.samestat(parent.stat(), private)
                    for parent in resolved.parents
                )
            ):
                raise _file_refusal(
                    "Query files must be outside the private credential directory."
                )
            content = source.read(400_001)
    except OSError:
        raise _file_refusal("The query file cannot be read.") from None
    if len(content) > 400_000:
        raise _file_refusal(
            "Query files contain at most 400,000 UTF-8 bytes.", len(content)
        )
    try:
        return content.decode("utf-8")
    except UnicodeError:
        raise _file_refusal("The query file is not UTF-8.") from None


def _query_literal(value: JsonValue) -> str:
    # The shared literal renders both null and empty text as none.
    return '""' if value == "" else literal(value)


def query_text(data: JsonValue) -> str:
    """Preview the validated wire answer without interpreting numeric strings."""
    assert isinstance(data, dict)
    result = data["result"]
    assert isinstance(result, dict)
    fields, records = result["fields"], result["records"]
    assert isinstance(fields, list) and isinstance(records, list)
    lines = [" | ".join(cell(field, table=True) for field in fields)]
    for record in records:
        assert isinstance(record, list)
        # JSON literals distinguish null from empty text and keep nested values.
        lines.append(
            " | ".join(
                cell(
                    json.dumps(value, ensure_ascii=False, separators=(",", ":")),
                    table=True,
                )
                for value in record
            )
        )
    for name in (
        "result_id",
        "request_id",
        "total_rows",
        "next_cursor",
        "has_more",
        "sql_hash",
        "link",
    ):
        if name not in data:
            continue
        rendered = (
            cell(data[name])
            if name in {"sql_hash", "result_id", "request_id"}
            else _query_literal(data[name])
        )
        lines.append(f"{name}: {rendered}")
    if "timings" not in data:
        return "\n".join(lines)
    timings, warnings = data["timings"], data["warnings"]
    assert isinstance(timings, dict) and isinstance(warnings, list)
    steps = timings["steps"]
    assert isinstance(steps, list)
    lines.append(f"timings: end_ms={_query_literal(timings['end_ms'])}")
    for step in steps:
        lines.append(f"timing: {cell(json.dumps(step, ensure_ascii=False))}")
    for warning in warnings:
        assert isinstance(warning, dict)
        lines.extend(
            f"warning.{key}: {_query_literal(value)}" for key, value in warning.items()
        )
    return "\n".join(lines)
