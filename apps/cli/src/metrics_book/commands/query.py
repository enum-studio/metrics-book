from contextlib import nullcontext
from dataclasses import replace
from pathlib import Path
from typing import Annotated

import typer

from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.output.result import emit, refusing
from metrics_book.remote import JsonObject
from metrics_book.remote.client import remote_client
from metrics_book.remote.contracts import validate_request
from metrics_book.remote.options import JsonOption, UrlOption
from metrics_book.remote.query_display import query_file, query_text
from metrics_book.remote.query_results import csv_destination, download_csv, page_result


@refusing("query", (*codes.REMOTE_CODES, *codes.SHARED))
def command(
    dataset: Annotated[str, typer.Option("--dataset", help="Dataset to query.")],
    aql: Annotated[
        str | None, typer.Option("--aql", help="Explicit inline AQL text.")
    ] = None,
    file: Annotated[
        str | None, typer.Option("--file", help="UTF-8 regular AQL file; no stdin.")
    ] = None,
    limit: Annotated[
        int | None,
        typer.Option("--limit", help="Rows: 1..50,000; API default 1,000."),
    ] = None,
    page_size: Annotated[
        int | None,
        typer.Option("--page-size", help="Rows per page: 1..1,000; default 100."),
    ] = None,
    sort: Annotated[
        str | None,
        typer.Option("--sort", help="Result columns, e.g. amount:desc,date:asc."),
    ] = None,
    csv: Annotated[
        Path | None,
        typer.Option("--csv", help="Download the whole stored CSV to a new file."),
    ] = None,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Run one governed AQL query through the API, with authorization and audit.

    Before writing AQL, read `mb help aql`. Supply exactly one of --aql or --file.
    Queries are data reads. JSON retains the page and decimal strings; text
    previews escape and bound cells.
    Read warnings before using the numbers: filter_not_applied and
    breakdown_not_applied name the field and metric it does not affect.
    filter_applied_through_relationship names a filter that keeps whole key values
    rather than the rows that match. Each checked clause names one distinct field;
    multi-field and/or clauses and aggregate filters are not checked.
    warnings_incomplete asks you to repeat while relationships are still being read.
    warnings_not_checked says repeating will not help: only named dataset metrics
    are checked.
    Use --page-size and --sort for the first page and --csv for the whole result.
    CSV reads have a 60 s budget (a 512 MiB CSV needs about 8.5 MiB/s).
    A timeout is never replayed. Definitions and access declarations change in git.

    Example: mb query --dataset ecommerce_sales --file sales.aql --limit 2 --json

    Refusal codes: usage for input misuse; remote.protocol for oversized or invalid
    replies; remote.not_found for missing or hidden datasets; remote.* for API or
    engine refusals; auth.* for credentials; filesystem.error for filesystem errors.
    """
    if (aql is None) == (file is None):
        raise refuse(
            codes.USAGE,
            "Supply exactly one AQL input.",
            field="aql",
            suggestion="Use --aql <text> or --file <path>, exactly one.",
            exit_code=2,
        )
    if file is not None:
        aql = query_file(file)
    assert aql is not None
    for field, text in (("aql", aql), ("dataset", dataset)):
        try:
            text.encode("utf-8")
        except UnicodeError:
            raise refuse(
                codes.USAGE,
                "Use valid UTF-8 text.",
                field=field,
                suggestion="Replace the unpaired surrogate and retry.",
                exit_code=2,
            ) from None
    if not aql.strip():
        raise refuse(
            codes.USAGE,
            "AQL cannot be empty or blank.",
            field="aql",
            value=len(aql),
            suggestion="Supply a nonblank AQL query with --aql or --file.",
            exit_code=2,
        )
    body: JsonObject = {"dataset": dataset, "aql": aql}
    for name, value in (("limit", limit), ("page_size", page_size), ("sort", sort)):
        if value is not None:
            body[name] = value
    try:
        validate_request("query", body=body)
    except RefusalError as error:
        field = error.refusals[0].field
        if field not in {"aql", "limit"}:
            raise
        measured = {"limit": limit, "aql": len(aql)}
        raise refuse(
            codes.USAGE,
            error.refusals[0].rule,
            field=field,
            value=measured[field],
            suggestion=(
                "Use 1..50,000 rows, a dataset name of 1..128 characters "
                "and AQL of 1..100,000 characters."
            ),
            exit_code=2,
        ) from None
    with (
        csv_destination(csv, "--csv")
        if csv is not None
        else nullcontext(None) as target
    ):
        client = remote_client(url)
        reply = client.call("query", body=body)
        result = page_result(reply, client.credential)
        if csv is not None:
            assert isinstance(reply.data, dict) and isinstance(
                reply.data["result_id"], str
            )
            result_id = reply.data["result_id"]
            assert target is not None
            try:
                downloaded = download_csv(client, result_id, csv, target, "--csv")
            except (RefusalError, OSError, KeyboardInterrupt) as caught:
                if isinstance(caught, KeyboardInterrupt):
                    caught = refuse(
                        codes.REMOTE_NETWORK,
                        "The download was interrupted.",
                        field="--csv",
                    )
                csv_error = (
                    caught
                    if isinstance(caught, RefusalError)
                    else refuse(
                        codes.FILESYSTEM,
                        "The CSV output could not be written.",
                        field="--csv",
                        value=str(csv),
                    )
                )
                csv_error.details.update(
                    result_id=result_id, data=result.details["data"]
                )
                csv_error.refusals = [
                    replace(
                        item,
                        suggestion=item.suggestion
                        if item.code == codes.REMOTE_UNAUTHENTICATED
                        or item.code.startswith("auth.")
                        else f"mb query-results csv {result_id} --output <new path>",
                    )
                    for item in csv_error.refusals
                ]
                raise csv_error from None
            result = replace(
                result,
                changed=downloaded.changed,
                details={**result.details, "csv": downloaded.details},
            )
        emit(
            "query",
            result,
            json_output=json_output,
            text="" if json_output else query_text(reply.data),
        )
