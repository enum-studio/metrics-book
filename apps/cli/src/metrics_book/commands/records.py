import json
from dataclasses import replace
from typing import Annotated

import typer

from metrics_book.output import codes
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
        marker = " (hidden)" if row["hidden"] else ""
        blocks.append(
            f"Id: {cell(row['id'])}\nVersion: {cell(row['version'])}{marker}\n"
            f"Key: {cell(row['key'])}\nAuthor: {literal(row['author'])}\n"
            f"Updated: {cell(row['updated_at'])}\nFields: {cell(row['fields'])}"
        )
    return "\n\n".join(blocks)


@app.command("list")
@refusing("records list", (*codes.REMOTE_CODES, *codes.SHARED))
def list_records(
    type: str,
    key: Annotated[
        list[str],
        typer.Option(help="An entity key to read; repeat for up to 200 keys."),
    ],
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """List the current records of an entity type on these keys, newest first.

    A record is shown when your role may read the type and may query the
    dataset of its entity. A hidden or missing type answers remote.not_found.
    Example: mb records list partner_note --key P-1042 --json

    Refusal codes: remote.not_found for hidden or missing types; remote.* for
    deployment failures, including more than 200 keys; auth.* for credentials;
    usage for invalid options.
    """
    result: Result = execute_read(
        "list_records",
        url=url,
        path_parameters={"type": type},
        parameters={"keys_json": json.dumps(key, ensure_ascii=True)},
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
