from typing import Annotated

import typer

from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.output.result import Result, emit, refusing
from metrics_book.remote.catalog_display import search_text
from metrics_book.remote.client import execute_read
from metrics_book.remote.contracts import json_value
from metrics_book.remote.options import JsonOption, UrlOption

KINDS = (
    "metric",
    "dimension",
    "dataset",
    "term",
    "report",
    "page",
    "entity",
    "block",
    "model",
    "column",
    "source",
)


@refusing("search", codes.REMOTE_CODES)
def command(
    query: Annotated[str, typer.Argument(help="Words, name or alias to search for.")],
    kinds: Annotated[
        str | None,
        typer.Option("--kinds", help="Comma-separated kinds: " + ", ".join(KINDS)),
    ] = None,
    include_templates: Annotated[
        bool | None,
        typer.Option(
            "--include-templates/--no-include-templates",
            help="Include library templates even when project items match.",
        ),
    ] = None,
    limit: Annotated[
        int,
        typer.Option(
            "--limit", min=1, max=50, help="Maximum results; no automatic pagination."
        ),
    ] = 10,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Search the authorized catalog with explicit filters and a small preview.

    Example: mb search "net sales" --kinds metric,dataset --url https://mb.test --json
    """
    parameters = {"q": query, "limit": str(limit)}
    if kinds is not None:
        if any(kind not in KINDS for kind in kinds.split(",")):
            raise refuse(
                codes.USAGE,
                "Use one comma-separated list of catalog kinds.",
                field="--kinds",
                value=kinds,
                suggestion="Choose from: " + ", ".join(KINDS),
                exit_code=2,
            )
        parameters["kinds"] = kinds
    if include_templates is not None:
        parameters["include_templates"] = "true" if include_templates else "false"
    result: Result = execute_read("search", url=url, parameters=parameters)
    emit(
        "search",
        result,
        json_output=json_output,
        text="" if json_output else search_text(json_value(result.details["data"])),
    )
