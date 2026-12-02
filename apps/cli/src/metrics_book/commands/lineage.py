from typing import Annotated, Literal

import typer

from metrics_book.output import codes
from metrics_book.output.result import emit, refusing
from metrics_book.remote.client import execute_read
from metrics_book.remote.contracts import json_value
from metrics_book.remote.lineage_display import lineage_text
from metrics_book.remote.options import JsonOption, UrlOption


@refusing("lineage", (*codes.REMOTE_CODES, *codes.SHARED))
def command(
    node: Annotated[
        str, typer.Argument(help="Opaque catalog id, including template ids.")
    ],
    direction: Annotated[
        Literal["up", "down", "both"],
        typer.Option("--direction", help="Follow dependencies, dependants, or both."),
    ] = "up",
    level: Annotated[
        Literal["table", "column"],
        typer.Option("--level", help="Trace tables or individual columns."),
    ] = "column",
    depth: Annotated[
        int, typer.Option("--depth", min=1, max=10, help="Hops to trace, from 1 to 10.")
    ] = 3,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Trace the authorized graph, with grouped paths and typed edges.

    Hidden neighbours are counted without naming them. JSON retains the complete
    API graph. Definitions and access declarations change in git.

    Example: mb lineage metric:sales.net --direction up --level column --depth 3 --json

    Refusal codes: remote.not_found for missing or hidden starts; remote.* for
    deployment failures; auth.* for credentials; usage for invalid options.
    """
    result = execute_read(
        "trace_lineage",
        url=url,
        path_parameters={"node": node},
        parameters={"direction": direction, "level": level, "depth": str(depth)},
    )
    emit(
        "lineage",
        result,
        json_output=json_output,
        text="" if json_output else lineage_text(json_value(result.details["data"])),
    )
