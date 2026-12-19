import json
import re
from dataclasses import replace
from typing import Annotated

import typer

from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.output.result import Result, emit, refusing
from metrics_book.remote import JsonValue
from metrics_book.remote.client import execute_read
from metrics_book.remote.contracts import json_value
from metrics_book.remote.display import cell, literal
from metrics_book.remote.options import JsonOption, UrlOption

app = typer.Typer(help="Read the records people wrote on entities and metrics.")


def orphans_data(report: JsonValue) -> JsonValue:
    assert isinstance(report, dict) and isinstance(report["items"], list)
    for item in report["items"]:
        assert isinstance(item, dict)
        if item["kind"] == "records_orphans":
            values = item["values"]
            assert isinstance(values, dict) and isinstance(values["detail"], str)
            detail = json_value(json.loads(values["detail"]))
            assert isinstance(detail, dict)
            return {"status": values["status"], **detail}
    return None


def orphans_text(data: JsonValue) -> str:
    if data is None:
        return "No orphan check recorded."
    assert isinstance(data, dict) and isinstance(data["types"], dict)
    lines = [f"Check: {cell(data['status'])}"]
    for name, answer in data["types"].items():
        assert isinstance(answer, dict)
        if "not_checked" in answer:
            lines.append(f"{cell(name)}: not checked ({cell(answer['not_checked'])})")
        elif "code" in answer:
            lines.append(f"{cell(name)}: failed ({cell(answer['code'])})")
        else:
            keys = f"; keys: {cell(answer['keys'])}" if "keys" in answer else ""
            lines.append(f"{cell(name)}: {cell(answer['count'])}{keys}")
    if "error" in data:
        lines.append(f"Failure: {cell(data['error'])}")
    return "\n".join(lines)


@app.command()
@refusing("records orphans", (*codes.REMOTE_CODES, *codes.SHARED))
def orphans(url: UrlOption = None, json_output: JsonOption = False) -> None:
    """Read the last passed chain's orphan counts and first 100 keys per type.

    Unpublished types are listed as not checked. Requires ops read permission.
    Example: mb records orphans --json

    Refusal codes: remote.*, auth.*, usage, filesystem.
    """
    result = execute_read("ops_run", url=url, path_parameters={"id": "last_passed"})
    data = orphans_data(json_value(result.details["data"]))
    emit(
        "records orphans",
        replace(result, details={**result.details, "data": data}),
        json_output=json_output,
        text="" if json_output else orphans_text(data),
    )


def author_text(row: dict[str, JsonValue]) -> str:
    """Who wrote a record: the name and the account id, or the id alone."""
    account, name = literal(row["author"]), row.get("author_name")
    return account if name is None else f"{literal(name)} ({account})"


def note_text(row: dict[str, JsonValue]) -> str:
    """One attach record: its date range, narrowing, text and author."""
    first, last = row.get("from"), row.get("to")
    span = cell(first) if last in (None, first) else f"{cell(first)} to {cell(last)}"
    narrow = row.get("narrow")
    narrowing = (
        " [" + ", ".join(f"{cell(k)}={cell(v)}" for k, v in narrow.items()) + "]"
        if isinstance(narrow, dict) and narrow
        else ""
    )
    fields = row.get("fields")
    text = fields.get("text") if isinstance(fields, dict) else None
    shown = cell(text if text is not None else fields)
    return (
        f"Id: {cell(row.get('id'))}\n{span}{narrowing}: {shown}\n"
        f"Author: {author_text(row)}"
    )


def records_text(data: JsonValue) -> str:
    if not isinstance(data, dict) or not isinstance(data.get("records"), list):
        raise TypeError("The records response must hold a records array.")
    rows = data["records"]
    assert isinstance(rows, list)
    if not rows:
        return "No records."
    blocks = []
    for row in rows:
        assert isinstance(row, dict)
        if row.get("metric") is not None:
            blocks.append(note_text(row))
            continue
        marker = " (hidden)" if row["hidden"] else ""
        blocks.append(
            f"Id: {cell(row['id'])}\nVersion: {cell(row['version'])}{marker}\n"
            f"Key: {cell(row['key'])}\nAuthor: {author_text(row)}\n"
            f"Updated: {cell(row['updated_at'])}\nFields: {cell(row['fields'])}"
        )
    text = "\n\n".join(blocks)
    cursor = data.get("next_cursor")
    if isinstance(cursor, str):
        text += f"\n\nNext page: --cursor {cursor}"
    return text


def find_parameters(
    key: list[str] | None,
    metric: str | None,
    from_date: str | None,
    to_date: str | None,
    where: list[str] | None,
    page_size: int | None,
    cursor: str | None,
) -> dict[str, str | list[str]]:
    """The filtered, paged read's query: choice filters, metric and dates or one key."""
    if key and len(key) > 1:
        raise refuse(
            codes.USAGE,
            "A filtered list takes one --key.",
            field="key",
            suggestion="Send one --key, or drop --where, --page-size and --cursor.",
            exit_code=2,
        )
    if (from_date is None) != (to_date is None) or (
        from_date is not None and metric is None
    ):
        raise refuse(
            codes.USAGE,
            "--from and --to go together, with --metric.",
            field="from" if from_date is None else "to",
            suggestion="Add --metric, --from and --to together, or drop them.",
            exit_code=2,
        )
    parameters: dict[str, str | list[str]] = {}
    for entry in where or []:
        name, separator, value = entry.partition("=")
        if not separator or not value or not re.fullmatch(r"[a-z][a-z0-9_]*", name):
            raise refuse(
                codes.USAGE,
                "--where needs field=option.",
                field="where",
                suggestion="Use --where status=open, once per choice field.",
                exit_code=2,
            )
        if f"where.{name}" in parameters:
            raise refuse(
                codes.USAGE,
                "Each field can be filtered once.",
                field="where",
                suggestion=f"Send one --where for {name}.",
                exit_code=2,
            )
        parameters[f"where.{name}"] = value
    for name, chosen in (
        ("key", key[0] if key else None),
        ("metric", metric),
        ("from", from_date),
        ("to", to_date),
        ("page_size", None if page_size is None else str(page_size)),
        ("cursor", cursor),
    ):
        if chosen is not None:
            parameters[name] = chosen
    return parameters


def list_parameters(
    key: list[str] | None,
    metric: str | None,
    from_date: str | None,
    to_date: str | None,
    narrow: list[str] | None,
    include_narrower: bool,
) -> dict[str, str | list[str]]:
    """The read's query: by entity keys, or by metric and date range."""
    if key and metric is not None:
        raise refuse(
            codes.USAGE,
            "--key and --metric cannot be sent together.",
            field="metric",
            suggestion="Send --key for an entity type or --metric for an attach type.",
            exit_code=2,
        )
    if metric is None:
        if from_date or to_date or narrow or include_narrower:
            raise refuse(
                codes.USAGE,
                "--from, --to, --narrow and --include-narrower need --metric.",
                field="metric",
                suggestion="Add --metric with the bare metric name, or drop them.",
                exit_code=2,
            )
        if not key:
            raise refuse(
                codes.USAGE,
                "Name what to read.",
                field="key",
                suggestion="Send --key, or --metric with --from and --to.",
                exit_code=2,
            )
        return {"keys_json": json.dumps(key, ensure_ascii=True)}
    if not from_date or not to_date:
        raise refuse(
            codes.USAGE,
            "--metric needs --from and --to.",
            field="from" if not from_date else "to",
            suggestion="Add --from YYYY-MM-DD --to YYYY-MM-DD.",
            exit_code=2,
        )
    parameters: dict[str, str | list[str]] = {
        "metric": metric,
        "from": from_date,
        "to": to_date,
    }
    for entry in narrow or []:
        dimension, separator, value = entry.partition("=")
        if (
            not separator
            or not value
            or not re.fullmatch(r"[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*", dimension)
        ):
            raise refuse(
                codes.USAGE,
                "--narrow needs dimension=value.",
                field="narrow",
                suggestion="Use --narrow channel=web, once per dimension.",
                exit_code=2,
            )
        if f"narrow.{dimension}" in parameters:
            raise refuse(
                codes.USAGE,
                "Each dimension can be narrowed once.",
                field="narrow",
                suggestion=f"Send one --narrow for {dimension}.",
                exit_code=2,
            )
        parameters[f"narrow.{dimension}"] = value
    if include_narrower:
        parameters["include_narrower"] = "true"
    return parameters


@app.command("list")
@refusing(
    "records list",
    (
        *codes.REMOTE_CODES,
        *codes.SHARED,
        codes.RECORDS_METRIC_QUALIFIED,
        codes.RECORDS_FILTER_FORM,
        codes.RECORDS_FILTER_NOT_CHOICE,
        codes.RECORDS_FILTER_VALUE,
        codes.RECORDS_FIND_PERIOD_TYPE,
        codes.RECORDS_FIND_NEEDS_METRIC,
        codes.RECORDS_CURSOR_INVALID,
    ),
)
def list_records(
    type: str,
    key: Annotated[
        list[str] | None,
        typer.Option(help="An entity key to read; repeat for up to 200 keys."),
    ] = None,
    metric: Annotated[
        str | None,
        typer.Option(help="Bare metric name, for an attach type such as annotation."),
    ] = None,
    from_date: Annotated[
        str | None, typer.Option("--from", help="First date, YYYY-MM-DD.")
    ] = None,
    to_date: Annotated[
        str | None, typer.Option("--to", help="Last date, YYYY-MM-DD.")
    ] = None,
    narrow: Annotated[
        list[str] | None,
        typer.Option(help="dimension=value to narrow on; repeat as needed."),
    ] = None,
    include_narrower: Annotated[
        bool,
        typer.Option(
            "--include-narrower",
            help="Also show records narrowed on a dimension not filtered here.",
        ),
    ] = False,
    where: Annotated[
        list[str] | None,
        typer.Option(help="field=option, a choice field's declared option; up to 4."),
    ] = None,
    page_size: Annotated[
        int | None,
        typer.Option(help="Records per page, 1 to 200; 50 by default."),
    ] = None,
    cursor: Annotated[
        str | None,
        typer.Option(help="The next_cursor of the page before, to read on."),
    ] = None,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """List the current records of an entity type on these keys, newest first.

    A record is shown when your role may read the type and may query the
    dataset of its entity. A hidden or missing type answers remote.not_found.
    Each record says who wrote it: author is the account id and author_name the
    name, null where the caller is told none.
    An attach type, such as annotation, is read by metric and date range
    instead: --metric (the bare name, no dataset), --from and --to, with
    --narrow dimension=value to narrow and --include-narrower to also see
    records narrowed on other dimensions. --key and --metric are exclusive.
    --where, --page-size or --cursor, or no --key and no --metric, lists by
    filter instead, most recently updated first: --where status=open (a choice
    field's declared option, at most 4), --metric with --from and --to for an
    attach type (without --metric, across the metrics you may read), or one
    --key for an entity type. Read on with --cursor from next_cursor until it is
    null; a page can hold fewer than --page-size while it is set.
    Example: mb records list partner_note --key P-1042 --json
    mb records list follow_up --where status=open --page-size 100 --json
    mb records list annotation --metric revenue --from 2026-01-01 --to 2026-12-31

    Refusal codes: remote.not_found for hidden or missing types; remote.* for
    deployment failures, including more than 200 keys; records.metric_qualified
    for a dataset.metric name; records.filter_form, records.filter_not_choice,
    records.filter_value, records.find_period_type, records.find_needs_metric and
    records.cursor_invalid for a filtered list; auth.* for credentials; usage for
    invalid options.
    """
    find = (
        bool(where)
        or page_size is not None
        or cursor is not None
        or (not key and metric is None)
    )
    if find and (narrow or include_narrower):
        raise refuse(
            codes.USAGE,
            "--narrow and --include-narrower do not combine with a filtered list.",
            field="narrow",
            suggestion="Drop them, or read by --metric, --from and --to alone.",
            exit_code=2,
        )
    parameters = (
        find_parameters(key, metric, from_date, to_date, where, page_size, cursor)
        if find
        else list_parameters(key, metric, from_date, to_date, narrow, include_narrower)
    )
    result: Result = execute_read(
        "find_records" if find else "list_records",
        url=url,
        path_parameters={"type": type},
        parameters=parameters,
    )
    emit(
        "records list",
        result,
        json_output=json_output,
        text="" if json_output else records_text(json_value(result.details["data"])),
    )


@app.command()
@refusing("records history", (*codes.REMOTE_CODES, *codes.SHARED))
def history(
    type: str,
    id: str,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """List every version of one record, oldest first, hidden versions marked.

    Each version says who wrote it: author is the account id and author_name
    the name, null where the caller is told none.

    Example: mb records history partner_note 6f1c2d3e-0000-4000-8000-000000000000 --json

    Refusal codes: remote.not_found for hidden or missing records; remote.* for
    deployment failures; auth.* for credentials; usage for invalid options.
    """
    result: Result = execute_read(
        "get_record_history", url=url, path_parameters={"type": type, "id": id}
    )
    emit(
        "records history",
        result,
        json_output=json_output,
        text="" if json_output else records_text(json_value(result.details["data"])),
    )
