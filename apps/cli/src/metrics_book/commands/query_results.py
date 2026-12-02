from pathlib import Path
from typing import Annotated

import typer

from metrics_book.output import codes
from metrics_book.output.result import emit, refusing
from metrics_book.remote.client import remote_client
from metrics_book.remote.contracts import validate_request
from metrics_book.remote.display import cell
from metrics_book.remote.options import JsonOption, UrlOption
from metrics_book.remote.query_display import query_text
from metrics_book.remote.query_results import csv_destination, download_csv, page_result

app = typer.Typer(
    help="Page or download a stored query result without running it again."
)


@app.command()
@refusing("query-results show", (*codes.REMOTE_CODES, *codes.SHARED))
def show(
    id: str,
    cursor: Annotated[
        str | None, typer.Option(help="Opaque next cursor from a page.")
    ] = None,
    page_size: Annotated[
        int | None, typer.Option(help="Rows per page: 1..1,000; default 100.")
    ] = None,
    sort: Annotated[
        str | None,
        typer.Option(
            help="Result columns, e.g. amount:desc,date:asc; keep the cursor's sort."
        ),
    ] = None,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Read one stored page, with a fresh authorization decision and audit.

    Example: mb query-results show <id> --page-size 10 --json

    Refusal codes: remote.not_found for hidden or missing results; remote.* for
    deployment refusals; auth.* for credentials; usage for invalid page options.
    """
    parameters = {
        name: str(value)
        for name, value in (
            ("cursor", cursor),
            ("page_size", page_size),
            ("sort", sort),
        )
        if value is not None
    }
    validate_request("read_query_result", parameters=parameters)
    client = remote_client(url)
    reply = client.call(
        "read_query_result", path_parameters={"id": id}, parameters=parameters
    )
    result = page_result(reply, client.credential)
    emit(
        "query-results show",
        result,
        json_output=json_output,
        text="" if json_output else query_text(reply.data),
    )


@app.command()
@refusing("query-results csv", (*codes.REMOTE_CODES, *codes.SHARED))
def csv(
    id: str,
    output: Annotated[
        Path, typer.Option("--output", help="New CSV file; existing paths are refused.")
    ],
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Stream the entire stored CSV with this credential to a private local file.

    CSV reads have a 60 s budget (a 512 MiB CSV needs about 8.5 MiB/s).
    A failed download removes its temporary file. Download links are never used.
    Example: mb query-results csv <id> --output result.csv --json

    Refusal codes: filesystem.error for existing or unwritable output; auth.* for
    credentials; remote.not_found for hidden or missing results; remote.* for
    deployment failures; usage for invalid input.
    """
    with csv_destination(output) as target:
        result = download_csv(remote_client(url), id, output, target)
    emit(
        "query-results csv",
        result,
        json_output=json_output,
        text=f"Saved {cell(str(output))} ({result.details['bytes']} bytes).",
    )
