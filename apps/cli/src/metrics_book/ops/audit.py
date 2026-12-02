from collections.abc import Mapping
from typing import Annotated

import typer

from metrics_book.output import codes
from metrics_book.output.result import emit, refusing
from metrics_book.remote import JsonValue
from metrics_book.remote.client import execute_read
from metrics_book.remote.contracts import json_value
from metrics_book.remote.display import cell
from metrics_book.remote.options import JsonOption, UrlOption


def audit_parameters(
    *,
    principal: str | None,
    decision: str | None,
    dataset: str | None,
    status: str | None,
    from_time: str | None,
    to_time: str | None,
    cursor: str | None,
    limit: int,
) -> Mapping[str, str]:
    return {
        name: value
        for name, value in {
            "principal": principal,
            "decision": decision,
            "dataset": dataset,
            "status": status,
            "from": from_time,
            "to": to_time,
            "cursor": cursor,
            "limit": str(limit),
        }.items()
        if value is not None
    }


def audit_text(data: JsonValue) -> str:
    assert isinstance(data, dict)
    events = data["events"]
    assert isinstance(events, list)
    lines = ["Audit events, newest first (one page):"]
    for event in events[:37]:
        assert isinstance(event, dict)
        lines.append(
            " | ".join(
                cell(event[name], table=True)
                for name in (
                    "at",
                    "principal_id",
                    "action",
                    "decision",
                    "dataset",
                    "status",
                )
            )
        )
    if len(events) > 37:
        lines.append(f"{len(events) - 37} more events in --json.")
    lines.append(f"Next cursor: {cell(data['next_cursor'])}")
    return "\n".join(lines)


def register(app: typer.Typer) -> None:
    app.command("audit")(audit)


@refusing("ops audit", (*codes.REMOTE_CODES, *codes.SHARED))
def audit(
    principal: Annotated[str | None, typer.Option(help="Exact principal id.")] = None,
    decision: Annotated[
        str | None, typer.Option(help="Decision: allow or deny.")
    ] = None,
    dataset: Annotated[str | None, typer.Option(help="Exact dataset name.")] = None,
    status: Annotated[str | None, typer.Option(help="Exact audit status.")] = None,
    from_time: Annotated[
        str | None, typer.Option("--from", help="Inclusive ISO time with timezone.")
    ] = None,
    to_time: Annotated[
        str | None, typer.Option("--to", help="Exclusive ISO time with timezone.")
    ] = None,
    cursor: Annotated[
        str | None, typer.Option(help="Unchanged next_cursor from the previous page.")
    ] = None,
    limit: Annotated[int, typer.Option(help="Events per page, 1 to 200.")] = 50,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Read one audit page as an admin person; service accounts are refused.

    Example: mb ops audit --decision deny --limit 50 --json

    Refusal codes: remote.*, auth.*, usage.
    """
    result = execute_read(
        "read_audit",
        url=url,
        parameters=audit_parameters(
            principal=principal,
            decision=decision,
            dataset=dataset,
            status=status,
            from_time=from_time,
            to_time=to_time,
            cursor=cursor,
            limit=limit,
        ),
    )
    emit(
        "ops audit",
        result,
        json_output=json_output,
        text="" if json_output else audit_text(json_value(result.details["data"])),
    )
